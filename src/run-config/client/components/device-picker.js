import { deviceContextKey, EMPTY_DEVICES } from '../android.js'
import { classes } from '../styles.js'

export function createDevicePicker(runtime) {
  const { React, taskRunnerStore, SearchPickerMenu } = runtime
  const { useEffect, useRef, useState, useSyncExternalStore } = React
  const h = React.createElement
  const css = classes.RunCombo
  const { Tooltip } = runtime.primitives
  return function DevicePicker({ client = runtime.androidClient, context, value = '', onChange, active = true, disabled = false, t, label, lockedModel }) {
    const snap = useSyncExternalStore(taskRunnerStore.subscribe, taskRunnerStore.getSnapshot)
    const [open, setOpen] = useState(false)
    const triggerRef = useRef(null)
    const knownModels = useRef({ key: null, models: new Map() })
    const key = deviceContextKey(context)
    const snapshot = snap.deviceSnapshots?.[key] ?? EMPTY_DEVICES
    if (knownModels.current.key !== key) knownModels.current = { key, models: new Map() }
    for (const device of snapshot.devices) {
      if (device.model?.trim()) knownModels.current.models.set(device.serial, device.model.trim())
    }
    const modelLabel = device => device.model?.trim() || knownModels.current.models.get(device.serial) || t('deviceUnknownModel')
    const validContext = Boolean(context?.sessionId || context?.workspacePath)
    const refresh = () => client?.refreshDevices?.({ ...context, force: true }).catch(() => {})
    useEffect(() => {
      if (!active || !client || !validContext) return
      let stopped = false
      let timer
      const tick = async () => {
        if (stopped) return
        if (!globalThis.document?.hidden) await client.refreshDevices({ ...context, force: true }).catch(() => {})
        if (!stopped) timer = setTimeout(tick, 3000)
      }
      const visibility = () => {
        clearTimeout(timer)
        client.invalidateDevices(context)
        if (!globalThis.document?.hidden) void tick()
      }
      void tick()
      globalThis.document?.addEventListener('visibilitychange', visibility)
      return () => { stopped = true; clearTimeout(timer); globalThis.document?.removeEventListener('visibilitychange', visibility); client.invalidateDevices(context) }
    }, [active, client, key, validContext])
    useEffect(() => { if (disabled || !active) setOpen(false) }, [disabled, active])
    if (!active) return null
    const selected = snapshot.devices.find(device => device.serial === value)
    const stateLabel = status => status === 'unauthorized' ? t('deviceUnauthorized') : status === 'offline' ? t('deviceOffline') : ''
    const name = value && disabled && lockedModel ? lockedModel : value ? selected ? modelLabel(selected) : knownModels.current.models.get(value) || t('deviceUnknownModel') : t('chooseDevice')
    const detail = snapshot.status === 'error' ? [t('deviceFailure'), snapshot.error].filter(Boolean).join(': ') : value ? selected ? stateLabel(selected.status) : t('deviceMissing') : ''
    const items = [{ id: '::none', label: t('chooseDevice') }, ...snapshot.devices.map(device => ({ id: device.serial, label: modelLabel(device) + (device.selectable ? '' : ' · ' + stateLabel(device.status)), disabled: !device.selectable }))]
    return h(React.Fragment, null, h('div', { className: 'dsh-toolbox-run-config-device' },
      h(Tooltip, { label: [name, detail].filter(Boolean).join(' · '), portal: true, side: 'bottom', maxWidth: 360 },
      h('span', { className: 'dsh-toolbox-run-config-device-anchor', tabIndex: disabled || !validContext ? 0 : undefined, 'aria-label': detail || undefined }, h('button', { ref: triggerRef, type: 'button', className: css.pick, disabled: disabled || !validContext, 'aria-label': label ?? t('device'), 'aria-expanded': open,
        onClick: () => { if (!open) void refresh(); setOpen(!open) } }, h('span', { 'aria-hidden': true }, '▯'), h('span', { className: css.name, title: name }, name), h('span', { 'aria-hidden': true }, '⌄'))))),
      h(SearchPickerMenu, { open, getAnchorRect: () => triggerRef.current?.getBoundingClientRect() ?? null, triggerRef, items, selectedId: value, onSelect: id => {
        if (id === '::none') onChange('')
        else if (snapshot.status === 'ready' && snapshot.devices.some(device => device.serial === id && device.selectable)) onChange(id)
        setOpen(false)
      }, onClose: () => setOpen(false), footerExtra: open && detail ? h('div', { className: 'dsh-toolbox-run-config-diagnostics', role: 'status' }, detail) : null, searchAction: h('button', { type: 'button', className: css.run, disabled: disabled || !validContext || snapshot.status === 'loading', onClick: () => { void refresh() }, 'aria-label': t('deviceRefresh'), title: t('deviceRefresh') }, '↻'), searchPlaceholder: t('device'), emptyText: snapshot.status === 'loading' ? t('deviceLoading') : snapshot.status === 'error' ? t('deviceFailure') : t('deviceNone'), dense: true }))
  }
}
