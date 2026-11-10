import { buildStopPlan } from './plan.js'

function titleOf(value, fallback, language) {
  if (typeof value === 'string') return value
  return value?.[language] ?? value?.[language?.split('-')[0]] ?? value?.en ?? fallback
}

// Only explicit Loader relationships count; bundle and module names imply no ancestry.
function ancestorsOf(row, byId) {
  if (!row.topologyKnown) return []
  const ids = new Set((row.ancestorIds ?? []).filter(id => id !== row.entryId))
  const seen = new Set([row.entryId])
  let parentId = row.parentId
  while (parentId && !seen.has(parentId)) {
    seen.add(parentId)
    ids.add(parentId)
    parentId = byId.get(parentId)?.parentId
  }
  return [...ids]
}

export function createMobileModeSettings(React) {
  const h = React.createElement
  const { useEffect, useState } = React
  const checkRef = mixed => node => { if (node) node.indeterminate = mixed }
  return function MobileModeSettings({ client, active, t, win }) {
    const [snapshot, setSnapshot] = useState(() => client?.getSnapshot())
    const [draft, setDraft] = useState(null)
    const [revision, setRevision] = useState(null)
    const [busy, setBusy] = useState(false)
    const [notice, setNotice] = useState(null)
    const [query, setQuery] = useState('')
    const [expanded, setExpanded] = useState({})
    useEffect(() => {
      if (!client) return
      setSnapshot(client.getSnapshot())
      return client.subscribe(() => setSnapshot(client.getSnapshot()))
    }, [client])
    useEffect(() => {
      if (!active || !client) return
      void client.refresh().catch(() => {})
      const timer = win?.setInterval?.(() => { void client.refresh().catch(() => {}) }, 10000)
      return () => win?.clearInterval?.(timer)
    }, [active, client, win])
    const saved = snapshot?.config ?? { enabled: false, targets: [], timeoutSeconds: 120 }
    const value = draft ?? saved
    const targets = value.targets ?? []
    const blocked = busy || !snapshot?.writable || !snapshot?.available
    const allPlugins = snapshot?.plugins ?? []
    const language = win?.document?.documentElement?.lang || win?.navigator?.language || 'en'
    const byId = new Map(allPlugins.map(row => [row.entryId, row]))
    const labelOf = row => titleOf(row?.title, row?.moduleName || row?.entryId || '', language)
    const nameOf = id => byId.has(id) ? labelOf(byId.get(id)) : id
    const ancestorMap = new Map(allPlugins.map(row => [row.entryId, ancestorsOf(row, byId)]))
    const plan = buildStopPlan(allPlugins, targets)
    const effects = new Map(plan.indirectEffects.map(effect => [effect.entryId, effect.causedBy]))
    const inheritedBy = row => effects.get(row.entryId)
    const reasonKeys = new Set(['protected-plugin', 'protected-descendant', 'parent-managed', 'conditional-enable', 'missing-entry', 'not-manageable', 'not-profile-installed', 'invalid-topology', 'unaddressable', 'management-required'])
    const reasonText = reason => reasonKeys.has(reason) ? t(`mobile.reason.${reason}`) : reason
    const phases = new Set(['pending', 'loading', 'active', 'failed', 'unloading'])
    const phaseText = phase => t(`mobile.phase.${phases.has(phase) ? phase : phase === null ? 'inactive' : 'unknown'}`)
    const enablementText = row => {
      if (row.ownEnabled === null) return t('mobile.ownConditional')
      if (!(row.ownEnabled ?? row.enabled)) return t('mobile.ownOff')
      if (!row.enabled) return t(ancestorMap.get(row.entryId)?.length ? 'mobile.stoppedWithParent' : 'mobile.ownOnInactive')
      return t('mobile.ownOn')
    }
    const search = query.trim().toLocaleLowerCase()
    const matches = new Set(allPlugins.filter(row => !search || `${labelOf(row)} ${row.moduleName} ${row.entryId} ${titleOf(row.bundleTitle, row.bundleName ?? '', language)}`.toLocaleLowerCase().includes(search)).map(row => row.entryId))
    const visible = new Set(matches)
    for (const id of matches) for (const ancestorId of ancestorMap.get(id) ?? []) if (byId.has(ancestorId)) visible.add(ancestorId)
    const groups = new Map()
    const bundleSizes = new Map()
    for (const row of allPlugins) {
      const key = row.bundleName ?? ''
      bundleSizes.set(key, (bundleSizes.get(key) ?? 0) + 1)
      if (!visible.has(row.entryId)) continue
      if (!groups.has(key)) groups.set(key, { key, title: titleOf(row.bundleTitle, key || t('mobile.groupUnknown'), language), rows: [] })
      groups.get(key).rows.push(row)
    }
    useEffect(() => {
      setExpanded(previous => {
        const additions = allPlugins.filter(row => (targets.includes(row.entryId) || effects.has(row.entryId)) && !Object.hasOwn(previous, row.bundleName ?? ''))
        return additions.length ? { ...previous, ...Object.fromEntries(additions.map(row => [row.bundleName ?? '', true])) } : previous
      })
    }, [allPlugins, targets])
    const edit = patch => {
      if (!draft) setRevision(snapshot?.revision)
      setDraft({ ...value, ...patch })
      setNotice(null)
    }
    const toggle = id => edit({ targets: targets.includes(id) ? targets.filter(item => item !== id) : [...targets, id] })
    const save = async () => {
      if (!client || blocked || (value.enabled && plan.blockers.length)) return
      // This toggle delegates authority to change other plugins; it remains user-only.
      if (value.enabled && (!saved.enabled || targets.some(id => !saved.targets.includes(id)))) {
        if (typeof win?.confirm !== 'function' || !win.confirm(t('mobile.confirm'))) return
      }
      setBusy(true)
      setNotice(null)
      try {
        await client.configure(value, revision ?? snapshot.revision)
        setDraft(null)
        setRevision(null)
        setNotice({ text: t('mobile.saved'), kind: 'ok' })
      } catch (error) {
        setNotice({ text: t('mobile.error', { message: error.message }), kind: 'error' })
      } finally { setBusy(false) }
    }
    const refresh = async () => {
      if (!client || busy) return
      setBusy(true)
      try {
        await client.refresh()
        setDraft(null)
        setRevision(null)
        setNotice(null)
      } catch (error) { setNotice({ text: t('mobile.error', { message: error.message }), kind: 'error' }) }
      finally { setBusy(false) }
    }
    const missing = targets.filter(id => !byId.has(id))
    const status = snapshot?.status ?? 'unavailable'
    const renderGroup = group => {
      const hasSelection = group.rows.some(row => targets.includes(row.entryId) || inheritedBy(row))
      const open = search ? true : expanded[group.key] ?? hasSelection
      // Bulk selection is an explicit snapshot of currently editable matches,
      // never a bundle rule and never an implicit subscription to future rows.
      const candidates = group.rows.filter(row => matches.has(row.entryId) && row.selectable && !inheritedBy(row))
      const selectableMatches = group.rows.filter(row => matches.has(row.entryId) && row.selectable)
      const selectedCount = selectableMatches.filter(row => targets.includes(row.entryId)).length
      const coveredCount = selectableMatches.filter(row => targets.includes(row.entryId) || inheritedBy(row)).length
      const checked = selectableMatches.length > 0 && coveredCount === selectableMatches.length
      const mixed = coveredCount > 0 && !checked
      const changeableCount = checked ? selectedCount : candidates.length
      const toggleGroup = () => {
        const ids = new Set((checked ? selectableMatches : candidates).map(row => row.entryId))
        edit({ targets: checked ? targets.filter(id => !ids.has(id)) : [...new Set([...targets, ...ids])] })
      }
      const rendered = new Set()
      const renderRow = row => {
        if (rendered.has(row.entryId)) return null
        rendered.add(row.entryId)
        const inherited = inheritedBy(row)
        const selected = targets.includes(row.entryId)
        const rowChecked = selected || !!inherited
        const partial = !rowChecked && allPlugins.some(child => ancestorMap.get(child.entryId)?.includes(row.entryId) && (targets.includes(child.entryId) || inheritedBy(child)))
        // Only known plugin ancestors are user-facing. Loader roots such as
        // 'include' are structural implementation details, not useful labels.
        const ancestorLabels = (ancestorMap.get(row.entryId) ?? []).filter(id => byId.has(id) && !byId.get(id).isGroup && byId.get(id).bundleName !== row.bundleName).reverse().map(nameOf)
        const children = group.rows.filter(child => child.topologyKnown && child.parentId === row.entryId)
        const cause = Array.isArray(inherited) ? inherited.map(nameOf).join(', ') : nameOf(inherited)
        const label = labelOf(row)
        const showModule = row.moduleName && row.moduleName !== label && !(bundleSizes.get(group.key) > 1 && row.moduleName === group.key && group.title !== group.key)
        const own = row.ownEnabled ?? row.enabled
        const normalRunning = row.ownEnabled !== null && own === true && row.enabled && row.fiberPhase === 'active'
        const normalOff = row.ownEnabled !== null && own === false && row.fiberPhase === null
        const stateLabel = normalOff ? t('mobile.off') : phaseText(row.fiberPhase)
        const stateDetail = `${enablementText(row)} · ${t('mobile.runtimeState', { state: phaseText(row.fiberPhase) })}`
        return h('li', { key: row.entryId, 'data-mobile-node': row.entryId },
          h('label', { className: 'dsh-toolbox-mobile-row', 'data-selected': rowChecked ? 'true' : undefined, 'data-context-only': search && !matches.has(row.entryId) ? true : undefined },
            h('input', { type: 'checkbox', checked: rowChecked, ref: checkRef(partial), 'aria-checked': partial ? 'mixed' : rowChecked,
              'data-mobile-target': row.entryId, 'data-explicit': selected, 'data-inherited': !!inherited,
              disabled: blocked || !!inherited || (!row.selectable && !selected), onChange: () => toggle(row.entryId) }),
            h('span', { className: 'dsh-toolbox-mobile-copy' },
              h('span', { className: 'dsh-toolbox-mobile-titleline' },
                h('strong', { className: 'dsh-toolbox-mobile-name', title: row.moduleName }, label),
                h('span', { className: 'dsh-toolbox-mobile-badge', 'data-phase': normalOff ? 'off' : row.fiberPhase ?? 'unknown',
                  'data-mobile-runtime': true, title: stateDetail, 'aria-label': stateDetail }, stateLabel)),
              showModule ? h('span', { className: 'dsh-toolbox-mobile-module', title: row.moduleName }, row.moduleName) : null,
              ancestorLabels.length ? h('span', { className: 'dsh-toolbox-muted', 'data-mobile-ancestor': true }, t('mobile.ancestorPath', { path: ancestorLabels.join(' / ') })) : null,
              inherited ? h('span', { className: 'dsh-toolbox-mobile-inherited' }, t(selected ? 'mobile.inheritedExplicit' : 'mobile.inherited', { parent: cause })) : null,
              !row.selectable ? h('span', { className: 'dsh-toolbox-mobile-reason' }, t('mobile.protected', { reason: reasonText(row.reason ?? 'protected') })) : null,
              !normalRunning && !normalOff ? h('span', { className: 'dsh-toolbox-muted', 'data-mobile-enablement': true }, enablementText(row)) : null)),
          children.length ? h('ul', { className: 'dsh-toolbox-mobile-tree' }, children.map(renderRow)) : null)
      }
      const roots = group.rows.filter(row => !row.topologyKnown || !group.rows.some(parent => parent.entryId === row.parentId))
      const tree = roots.map(renderRow)
      // Malformed cyclic topology must not hide rows or recurse forever.
      for (const row of group.rows) if (!rendered.has(row.entryId)) tree.push(renderRow(row))
      // A singleton needs only its own checkbox and details. Count the complete
      // inventory, not search matches, so filtering never changes group meaning.
      if (bundleSizes.get(group.key) === 1) {
        return h('div', { key: group.key, className: 'dsh-toolbox-mobile-group', 'data-mobile-single': group.key },
          h('ul', { className: 'dsh-toolbox-mobile-tree dsh-toolbox-mobile-tree-root' }, tree))
      }
      return h('section', { key: group.key, className: 'dsh-toolbox-mobile-group', 'data-mobile-group': group.key },
        h('div', { className: 'dsh-toolbox-mobile-group-head' },
          h('input', { type: 'checkbox', checked, ref: checkRef(mixed), 'aria-checked': mixed ? 'mixed' : checked,
            'aria-label': t(checked ? (search ? 'mobile.groupClearMatches' : 'mobile.groupClear') : (search ? 'mobile.groupSelectMatches' : 'mobile.groupSelect'), { name: group.title, count: changeableCount }),
            'data-mobile-group-select': group.key, disabled: blocked || !changeableCount, onChange: toggleGroup }),
          h('button', { type: 'button', className: 'dsh-toolbox-mobile-group-toggle', 'data-mobile-group-toggle': group.key, 'aria-expanded': open,
            onClick: () => setExpanded({ ...expanded, [group.key]: !open }), disabled: busy || !!search },
          h('span', { 'aria-hidden': true }, open ? '▾' : '▸'),
          h('span', { className: 'dsh-toolbox-mobile-copy' }, h('strong', null, group.title), group.title !== group.key && group.key ? h('span', { className: 'dsh-toolbox-muted' }, group.key) : null),
          h('span', { className: 'dsh-toolbox-mobile-group-counts' },
            h('span', null, t('mobile.groupCounts', { selected: selectedCount, total: selectableMatches.length })),
            coveredCount > selectedCount ? h('span', { className: 'dsh-toolbox-muted' }, t('mobile.groupCovered', { count: coveredCount })) : null))),
        open ? h('ul', { className: 'dsh-toolbox-mobile-tree dsh-toolbox-mobile-tree-root' }, tree) : null)
    }
    return h('div', { className: 'dsh-toolbox-mobile', 'data-mobile-mode': true },
      h('div', { className: 'dsh-toolbox-card' },
        h('h3', { className: 'dsh-toolbox-card-title' }, t('mobile.title')),
        h('p', { className: 'dsh-toolbox-muted' }, t('mobile.scope')),
        h('label', { className: 'dsh-toolbox-pref' },
          h('span', { className: 'dsh-toolbox-pref-title' }, t('mobile.enabled')),
          h('input', { type: 'checkbox', role: 'switch', 'aria-checked': value.enabled, 'data-mobile-enabled': true,
            className: 'dsh-toolbox-switch', checked: value.enabled, disabled: blocked,
            onChange: event => edit({ enabled: event.target.checked }) })),
        h('label', { className: 'dsh-toolbox-pref' },
          h('span', null, t('mobile.timeout')),
          h('input', { type: 'number', min: 60, max: 600, step: 1, className: 'dsh-toolbox-input',
            style: { width: 110 }, value: value.timeoutSeconds, disabled: blocked, 'data-mobile-timeout': true,
            onChange: event => edit({ timeoutSeconds: event.target.value === '' ? '' : Number(event.target.value) }) })),
        h('p', { className: 'dsh-toolbox-muted' }, t('mobile.timeoutHint')),
        h('p', { className: 'dsh-toolbox-muted' }, t(snapshot?.mobile ? 'mobile.devicePhone' : 'mobile.deviceDesktop'))),
      h('div', { className: 'dsh-toolbox-card' },
        h('div', { className: 'dsh-toolbox-card-head' }, h('h3', { className: 'dsh-toolbox-card-title' }, t('mobile.list')),
          h('span', { className: 'dsh-toolbox-count' }, t('mobile.count', { count: targets.length }))),
        h('p', { className: 'dsh-toolbox-muted' }, t('mobile.listHint')),
        h('input', { type: 'search', className: 'dsh-toolbox-input dsh-toolbox-mobile-search', value: query,
          placeholder: t('mobile.search'), 'aria-label': t('mobile.search'), onChange: event => setQuery(event.target.value) }),
        h('p', { className: 'dsh-toolbox-muted', 'data-mobile-selection-scope': true }, t(search ? 'mobile.searchScope' : 'mobile.groupScope')),
        !snapshot?.available || (!allPlugins.length && (snapshot?.error || status === 'error')) ? h('p', { className: 'dsh-toolbox-mobile-state', 'data-mobile-inventory-state': 'unavailable' }, t('mobile.inventoryUnavailable'))
          : !snapshot?.writable ? h('p', { className: 'dsh-toolbox-mobile-state', 'data-mobile-inventory-state': 'readonly' }, t('mobile.inventoryReadOnly')) : null,
        snapshot?.topology?.source !== 'loader' ? h('p', { className: 'dsh-toolbox-identity-warn' }, t('mobile.topologyUnavailable')) : null,
        h('div', { className: 'dsh-toolbox-mobile-list' },
          [...groups.values()].map(renderGroup),
          groups.size === 0 && snapshot?.available && snapshot?.writable && !snapshot?.error && status !== 'error' ? h('p', { className: 'dsh-toolbox-muted', 'data-mobile-empty': true }, t('mobile.empty')) : null,
          missing.map(id => h('div', { key: id, className: 'dsh-toolbox-mobile-row' },
            h('span', { className: 'dsh-toolbox-mobile-copy' }, t('mobile.missing', { id })),
            h('button', { type: 'button', className: 'dsh-toolbox-button', disabled: blocked, onClick: () => toggle(id) }, t('mobile.remove')))))),
      h('div', { className: 'dsh-toolbox-card dsh-toolbox-mobile-preview', 'data-mobile-preview': true },
        h('h3', { className: 'dsh-toolbox-card-title' }, t('mobile.preview')),
        h('p', null, t('mobile.previewDirect', { count: plan.directEntryIds.length })),
        plan.directEntryIds.length ? h('ul', null, plan.directEntryIds.map(id => h('li', { key: id, 'data-mobile-direct': id }, nameOf(id)))) : null,
        h('p', null, t('mobile.previewIndirect', { count: plan.indirectEffects.length })),
        plan.indirectEffects.length ? h('ul', null, plan.indirectEffects.map(effect => h('li', { key: effect.entryId, 'data-mobile-indirect': effect.entryId }, t('mobile.previewEffect', { name: nameOf(effect.entryId), parent: Array.isArray(effect.causedBy) ? effect.causedBy.map(nameOf).join(', ') : nameOf(effect.causedBy) })))) : null,
        plan.blockers.length ? h('div', { className: 'dsh-toolbox-mobile-state', 'data-mobile-blockers': true },
          h('strong', null, t('mobile.previewBlocked')),
          h('ul', null, plan.blockers.map((item, index) => h('li', { key: `${item.entryId}:${index}` }, t('mobile.previewBlocker', { name: nameOf(item.entryId), reason: reasonText(item.reason) }))))) : null,
        snapshot?.topology?.dependenciesKnown !== true ? h('p', { className: 'dsh-toolbox-identity-warn' }, t('mobile.dependenciesUnknown')) : null,
        plan.warnings.filter(warning => warning !== 'dependencies-unverified' && (warning !== 'topology-unavailable' || snapshot?.topology?.source === 'loader')).map((warning, index) => h('p', { key: index, className: 'dsh-toolbox-identity-warn' }, warning === 'topology-unavailable' ? t('mobile.topologyUnavailable') : t('mobile.previewWarning', { warning })))),
      h('div', { className: 'dsh-toolbox-row' },
        h('button', { type: 'button', className: 'dsh-toolbox-button', 'data-variant': 'primary', 'data-mobile-save': true,
          disabled: blocked || !draft || (value.enabled && plan.blockers.length > 0), onClick: save }, t('mobile.save')),
        h('button', { type: 'button', className: 'dsh-toolbox-button', disabled: busy || !client, onClick: refresh }, t('mobile.refresh'))),
      notice ? h('p', { className: 'dsh-toolbox-notice', 'data-kind': notice.kind, role: 'status' }, notice.text) : null,
      snapshot?.error ? h('p', { className: 'dsh-toolbox-notice', 'data-kind': 'error', role: 'alert' }, t('mobile.error', { message: snapshot.error })) : null,
      h('div', { className: 'dsh-toolbox-card', role: 'status' },
        h('p', null, t('mobile.status', { status: t(`mobile.status.${status}`), count: snapshot?.onlineCount ?? 0 })),
        h('h4', null, t('mobile.pending', { count: snapshot?.pending?.length ?? 0 })),
        (snapshot?.pending ?? []).map(row => h('p', { key: row.entryId, className: 'dsh-toolbox-mobile-detail' }, `${row.moduleName ?? row.entryId}: ${row.reason ?? row.state ?? ''}`)),
        (snapshot?.issues?.length ?? 0) > 0 ? h('h4', null, t('mobile.issues')) : null,
        (snapshot?.issues ?? []).map((issue, index) => h('p', { key: index, className: 'dsh-toolbox-mobile-detail' }, `${issue.entryId ?? ''} ${issue.message ?? issue.code}`))),
      h('p', { className: 'dsh-toolbox-identity-warn' }, t('mobile.lifecycle')),
      h('p', { className: 'dsh-toolbox-muted' }, t('mobile.backup')))
  }
}
