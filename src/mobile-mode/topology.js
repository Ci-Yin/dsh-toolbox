/**
 * Read-only projection of the live Cordis Loader entry tree.
 *
 * This adapter intentionally depends only on the public loader shape. It never
 * resolves config-editor rows or mutates entries, because those are an
 * addressable subset and do not describe the complete topology.
 */

const unavailableResult = () => ({
  source: 'unavailable',
  dependenciesKnown: false,
  entries: [],
})

function service(ctx, name) {
  try {
    return ctx?.get?.(name) ?? ctx?.[name]
  } catch {
    return undefined
  }
}

function ownEnabled(options) {
  const disabled = options?.disabled
  if (disabled === undefined || disabled === false) return true
  if (disabled === true) return false
  // Loader's !!js expression is intentionally not evaluated here.
  if (disabled && typeof disabled === 'object' && typeof disabled.__jsExpr === 'string') return null
  return null
}

function readOptions(entry) {
  const options = entry?.options
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('invalid-loader-entry-options')
  const moduleName = options.name === undefined ? '' : options.name
  if (typeof moduleName !== 'string') throw new Error('invalid-loader-entry-name')
  return { options, moduleName }
}

function readId(entry) {
  const id = entry?.id
  if (typeof id !== 'string' || id.length === 0) throw new Error('invalid-loader-entry-id')
  return id
}

function readParent(entry) {
  const parent = entry?.parent
  if (parent === undefined || parent === null) return undefined
  if (!parent || typeof parent !== 'object') throw new Error('invalid-loader-entry-parent')
  const context = parent.ctx
  if (!context || typeof context !== 'object') throw new Error('incomplete-loader-entry-parent')
  const fiber = context.fiber
  if (!fiber || typeof fiber !== 'object') throw new Error('incomplete-loader-entry-parent')
  const owner = fiber.entry
  if (owner === undefined || owner === null) return undefined
  if (!owner || typeof owner !== 'object') throw new Error('invalid-loader-entry-owner')
  return owner
}

function recordFor(entry, synthetic = false) {
  const { options, moduleName } = readOptions(entry)
  const entryId = readId(entry)
  const disabled = entry.disabled
  if (typeof disabled !== 'boolean') throw new Error('invalid-loader-entry-disabled')
  const effectiveEnabled = !disabled
  return {
    entry,
    entryId,
    moduleName,
    parentId: null,
    ancestorIds: [],
    ownEnabled: ownEnabled(options),
    effectiveEnabled,
    isGroup: options.group === true,
    ...(synthetic ? { synthetic: true } : {}),
  }
}

/**
 * Return the current loader tree, or a conservative unavailable projection.
 * `dependenciesKnown` remains false because Loader entries are a live dynamic
 * fiber graph and cannot prove the full dependency closure.
 */
export function readLoaderTopology(ctx) {
  try {
    const loader = service(ctx, 'loader')
    if (!loader || typeof loader.entries !== 'function') return unavailableResult()
    const listed = loader.entries()
    if (listed === null || listed === undefined || typeof listed[Symbol.iterator] !== 'function') return unavailableResult()
    const sourceEntries = [...listed]
    const byId = new Map()
    const records = []
    for (const entry of sourceEntries) {
      const record = recordFor(entry)
      if (byId.has(record.entryId)) return unavailableResult()
      byId.set(record.entryId, record)
      records.push(record)
    }

    const synthetic = new Map()
    const visiting = new Set()
    const resolveChain = (record) => {
      if (visiting.has(record.entryId)) throw new Error('loader-entry-cycle')
      visiting.add(record.entryId)
      try {
        const owner = readParent(record.entry)
        if (!owner) {
          record.parentId = null
          record.ancestorIds = []
          return
        }
        const ownerId = readId(owner)
        record.parentId = ownerId
        let ownerRecord = byId.get(ownerId) ?? synthetic.get(ownerId)
        if (ownerRecord && ownerRecord.entry !== owner) throw new Error('ambiguous-loader-entry-owner')
        if (!ownerRecord) {
          ownerRecord = recordFor(owner, true)
          synthetic.set(ownerId, ownerRecord)
        }
        if (ownerRecord.entryId === record.entryId) throw new Error('loader-entry-cycle')
        resolveChain(ownerRecord)
        record.ancestorIds = [ownerRecord.entryId, ...ownerRecord.ancestorIds]
      } finally {
        visiting.delete(record.entryId)
      }
    }
    for (const record of records) resolveChain(record)
    // Synthetic ancestors are structural only; they make a nested child
    // addressable without pretending that an omitted root was independently
    // enumerated by Loader.entries().
    for (const record of synthetic.values()) records.push(record)
    return {
      source: 'loader',
      dependenciesKnown: false,
      entries: records.map(({ entry, ...projection }) => projection),
    }
  } catch {
    return unavailableResult()
  }
}
