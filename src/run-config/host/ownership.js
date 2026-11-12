/** Public service lookup, also safe on a partially provisioned context. */
export function service(ctx, name) {
  return typeof ctx?.get === 'function' ? ctx.get(name) : ctx?.[name]
}

const LEGACY_PACKAGE = '@xiaoso/dsh-run-config'

/** Loader Entry.disabled includes disabled parents and !!js expressions. */
export function isEnabledLegacyEntry(candidate) {
  const entry = Array.isArray(candidate) ? candidate[1] : candidate
  if (!entry) return false
  const name = entry.options?.name ?? entry.name
  if (name !== LEGACY_PACKAGE && !name?.startsWith(LEGACY_PACKAGE + '/')) return false
  if (typeof entry.disabled === 'boolean') return !entry.disabled
  // Fallback for config snapshots. Do not treat raw expressions as false.
  let node = entry
  const seen = new Set()
  while (node && !seen.has(node)) {
    seen.add(node)
    if (node.disabled === true || node.options?.disabled === true) return false
    node = node.parent?.entry ?? node.parent?.owner ?? node.parent
  }
  return true
}

export function publicEntries(ctx) {
  const loader = service(ctx, 'loader')
  if (typeof loader?.entries === 'function') return loader.entries()
  const editor = service(ctx, 'configEditor')
  if (typeof editor?.entries === 'function') return editor.entries()
  return undefined
}

/** No record reads, imports, domain borrowing, or peer reconfiguration here. */
export function inspectOwnership(ctx, { entries = publicEntries, owned } = {}) {
  const configured = entries(ctx)
  if (configured === undefined) return { status: 'unavailable', reason: 'ownership-unverifiable' }
  for (const entry of configured) {
    if (isEnabledLegacyEntry(entry)) return { status: 'conflict', reason: 'legacy-enabled' }
  }
  const storage = service(ctx, 'storageDomain')
  const tools = service(ctx, 'tools')
  if (typeof storage?.get !== 'function' || typeof tools?.get !== 'function') {
    return { status: 'unavailable', reason: 'ownership-unverifiable' }
  }
  const domain = storage.get('task_runner')
  if (domain !== undefined && domain !== owned?.store?.domain) {
    return { status: 'conflict', reason: 'domain-owned' }
  }
  const tool = tools.get('task_run_config')
  if (tool !== undefined && tool !== owned?.tool) return { status: 'conflict', reason: 'tool-owned' }
  return undefined
}
