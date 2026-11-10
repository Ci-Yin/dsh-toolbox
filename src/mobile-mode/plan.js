/** Pure selection planning, shared by Host admission and the settings preview. */
export function buildStopPlan(plugins = [], targets = []) {
  const byId = new Map(plugins.map(row => [row.entryId, row]))
  const selected = new Set(targets)
  const blockers = []
  const blocked = new Set()
  const addBlocker = (entryId, reason) => {
    if (blocked.has(entryId)) return
    blocked.add(entryId)
    blockers.push({ entryId, reason })
  }
  for (const id of selected) {
    const row = byId.get(id)
    if (!row) { addBlocker(id, 'missing-entry'); continue }
    if (!row.selectable) addBlocker(id, row.reason ?? 'not-manageable')
    if (row.topologyKnown && (row.ancestorIds ?? []).includes(id)) addBlocker(id, 'invalid-topology')
    if (plugins.some(child => child.protected && child.topologyKnown && child.ancestorIds?.includes(id))) addBlocker(id, 'protected-descendant')
  }
  const ancestorsOf = row => row?.topologyKnown ? row.ancestorIds ?? [] : []
  const directEntryIds = [...selected].filter(id => !blocked.has(id) && !ancestorsOf(byId.get(id)).some(parent => selected.has(parent) && !blocked.has(parent)))
  const direct = new Set(directEntryIds)
  const indirectEffects = []
  for (const row of plugins) {
    if (direct.has(row.entryId)) continue
    // ancestorIds are nearest first; the selected outermost owner is the one
    // whose switch we actually change, not the nearest visual bundle heading.
    const causedBy = ancestorsOf(row).find(id => direct.has(id))
    if (causedBy) indirectEffects.push({ entryId: row.entryId, causedBy })
  }
  return {
    selectedEntryIds: [...selected], directEntryIds, indirectEffects, blockers,
    warnings: ['dependencies-unverified', ...(plugins.some(row => selected.has(row.entryId) && !row.topologyKnown) ? ['topology-unavailable'] : [])],
  }
}

export function isProtectedPlugin(moduleName = '', bundleName = '') {
  return moduleName === 'dsh-toolbox' || bundleName === 'dsh-toolbox'
    || moduleName.startsWith('@deepseek-ai/') || moduleName.startsWith('@agents-anywhere/')
    || moduleName === 'dsh-jiuling-remote-desktop' || bundleName === 'dsh-jiuling-remote-desktop'
    || /^@linxin666\/dsh-(?:remote-bridge|task-board-remote|ssh)$/u.test(moduleName)
    || /(?:remote.*bridge|connection|tunnel)/iu.test(moduleName)
}

/** Join membership with verified Loader ownership; never infer from name or ':'. */
export function projectPluginInventory(plugins, bundles, topology) {
  const ownership = new Map()
  for (const bundle of bundles) for (const row of bundle.rows ?? []) {
    if (!row.entryId) continue
    // An ambiguous bundle attribution is not safe for persistent restoration.
    if (ownership.has(row.entryId)) ownership.set(row.entryId, null)
    else ownership.set(row.entryId, bundle)
  }
  const nodes = new Map((topology?.source === 'loader' ? topology.entries : []).map(row => [row.entryId, row]))
  const items = new Map(plugins.map(plugin => [plugin.entryId, plugin]))
  for (const node of nodes.values()) if (!items.has(node.entryId)) items.set(node.entryId, { entryId: node.entryId, moduleName: node.moduleName, enabled: node.effectiveEnabled, readOnlyReason: 'unaddressable' })
  const rows = [...items.values()].map(plugin => {
    const node = nodes.get(plugin.entryId)
    let bundle = ownership.get(plugin.entryId)
    let inheritedBundle = false
    if (!ownership.has(plugin.entryId) && node) {
      for (const ancestor of node.ancestorIds) {
        const candidate = ownership.get(ancestor)
        if (candidate) { bundle = candidate; inheritedBundle = true; break }
      }
    }
    const thirdParty = bundle?.official === false && bundle.availability === 'profile' && bundle.installed === true
    const protectedPlugin = isProtectedPlugin(plugin.moduleName, bundle?.name) || plugin.readOnlyReason === 'management-required'
    let reason = protectedPlugin ? 'protected-plugin' : plugin.readOnlyReason
    if (!reason && !thirdParty) reason = 'not-profile-installed'
    if (!reason && inheritedBundle) reason = 'parent-managed'
    if (!reason && node?.ownEnabled === null) reason = 'conditional-enable'
    return {
      entryId: plugin.entryId, moduleName: plugin.moduleName, title: plugin.meta?.title,
      bundleName: bundle?.name ?? '', bundleTitle: bundle?.meta?.title,
      enabled: plugin.enabled === true, ownEnabled: node ? node.ownEnabled : plugin.enabled === true,
      fiberPhase: plugin.fiberPhase ?? null, selectable: !reason, ...(reason ? { reason } : {}),
      protected: protectedPlugin, visible: thirdParty === true,
      topologyKnown: !!node, parentId: node?.parentId ?? null, ancestorIds: node?.ancestorIds ?? [],
      isGroup: node?.isGroup === true,
    }
  })
  for (const row of rows) {
    if (!row.selectable) continue
    if (rows.some(child => child.protected && child.topologyKnown && child.ancestorIds.includes(row.entryId))) {
      row.selectable = false
      row.reason = 'protected-descendant'
    }
  }
  return rows
}
