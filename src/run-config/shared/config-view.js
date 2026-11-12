/** Shared, storage-independent view of the two run-configuration sources. */
export const CONFIG_SOURCES = Object.freeze(['task', 'android'])
export const CONFIG_TYPES = Object.freeze(['llm', 'command', 'android'])
export const CONFIG_GROUPS = Object.freeze(['current', 'global', 'other'])

function invalid(message) {
  return Object.assign(new Error(message), { code: 'invalid-input' })
}

export function sourceForConfigType(type) {
  if (!CONFIG_TYPES.includes(type)) throw invalid('unknown configuration type')
  return type === 'android' ? 'android' : 'task'
}

export function qualifyConfigId(source, recordId) {
  if (!CONFIG_SOURCES.includes(source) || typeof recordId !== 'string' || !recordId.length) {
    throw invalid('configuration id requires a known source and a non-empty record id')
  }
  try { return source + ':' + encodeURIComponent(recordId) } catch { throw invalid('invalid record id') }
}

export function parseConfigId(id) {
  if (typeof id !== 'string') throw invalid('configuration id must be qualified')
  const separator = id.indexOf(':')
  const source = id.slice(0, separator)
  const encoded = id.slice(separator + 1)
  if (separator < 0 || !CONFIG_SOURCES.includes(source) || !encoded) throw invalid('configuration id must be qualified')
  let recordId
  try { recordId = decodeURIComponent(encoded) } catch { throw invalid('invalid encoded configuration id') }
  // One spelling per identity prevents aliases in persisted order and CAS requests.
  if (qualifyConfigId(source, recordId) !== id) throw invalid('configuration id must use canonical encoding')
  return { source, recordId }
}

function comparablePath(value) {
  if (typeof value !== 'string' || !value) return undefined
  const slash = String.fromCharCode(92)
  const windows = /^[a-z]:/i.test(value) || value.startsWith(slash + slash) || value.startsWith('//')
  let normalized = windows ? value.split(slash).join('/').toLowerCase() : value
  // Canonicalization belongs to the source store; compare representations only.
  while (normalized.length > 1 && normalized.endsWith('/')) normalized = normalized.slice(0, -1)
  return normalized
}

export function configGroupKey(record) {
  if (record.scope === 'global') return 'global'
  if (record.scope !== 'workspace' || typeof record.workspacePath !== 'string' || !record.workspacePath) {
    throw invalid('workspace configuration requires a canonical workspace path')
  }
  return 'workspace:' + comparablePath(record.workspacePath)
}

export function configGroup(record, workspacePath) {
  if (record.scope === 'global') return 'global'
  const current = comparablePath(workspacePath)
  return current !== undefined && comparablePath(record.workspacePath) === current ? 'current' : 'other'
}

export function sameConfigGroup(left, right) {
  if (left === 'global' || right === 'global') return left === right
  if (typeof left !== 'string' || typeof right !== 'string' || !left.startsWith('workspace:') || !right.startsWith('workspace:')) return false
  const path = comparablePath(left.slice(10))
  return path !== undefined && path === comparablePath(right.slice(10))
}

export function toConfigView(source, record) {
  return { ...record, id: qualifyConfigId(source, record.id), recordId: record.id, source }
}

/** Unknown persisted ids stay metadata only; unknown records append stably. */
export function orderConfigs(records, order = []) {
  const remaining = new Map(records.map(record => [record.id, record]))
  const result = []
  for (const id of order) {
    if (!remaining.has(id)) continue
    result.push(remaining.get(id))
    remaining.delete(id)
  }
  return result.concat([...remaining.values()])
}

export function groupConfigs(records, workspacePath) {
  const groups = { current: [], global: [], other: [] }
  for (const record of records) groups[configGroup(record, workspacePath)].push(record)
  return groups
}

/** Strip view identity and fields owned by the previous type when saving a copy. */
export function payloadForType(record, type = record.type) {
  sourceForConfigType(type)
  const fields = ['name', 'description', 'scope']
  if (record.scope === 'workspace') fields.push('workspacePath')
  if (type === 'llm') fields.push('llmPrompt', 'autoSend')
  if (type === 'command') fields.push('command', 'notifyLlm')
  if (type === 'android') fields.push('gradleTask', 'apkPath', 'applicationId', 'launchActivity', 'adbPath', 'apkAnalyzerPath')
  const result = { type }
  for (const field of fields) if (record[field] !== undefined) result[field] = record[field]
  return result
}
