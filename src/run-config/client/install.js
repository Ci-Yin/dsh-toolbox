import { createTaskRunnerStore } from './core/store.js'
import { createUnifiedRunConfigRpc, callUnifiedStatus } from './core/unified-rpc.js'
import { createComponents } from './components.js'
import { createRunConfigSettings, EMPTY_SETTINGS } from './settings.js'
import { translator, safeReasonKey } from './settings-copy.js'
import { NS, en, zh } from './core/locales.js'
import { acquireStyles } from './styles.js'
import { createAndroidClient } from './android.js'


export const RUN_CONFIG_SLOTS = ['conversation.session.header.utilities', 'shell.overlay', 'conversation.hero.workspace']
const OWN_IDS = ['dsh-toolbox-run-config', 'dsh-toolbox-run-config-dialog', 'dsh-toolbox-run-config-hero']
const STATES = ['disabled', 'starting', 'ready', 'conflict', 'unavailable', 'error']
const NO_CAPABILITIES = Object.freeze({ tasks: false, command: false, commandLifecycle: false, tool: false, skill: false, unified: false, androidTasks: false, androidDevices: false, androidRun: false, androidLifecycle: false, reorder: false })
const unavailable = (reason = 'missing-services') => ({ provider: 'dsh-toolbox', status: 'unavailable', reason, capabilities: NO_CAPABILITIES })

export function normalizeStatus(value) {
  if (value?.provider !== 'dsh-toolbox' || !STATES.includes(value?.status)) return unavailable('ownership-unverifiable')
  if (value.status === 'ready' && value.capabilities?.unified !== true) return unavailable('backend-update-required')
  return {
    provider: 'dsh-toolbox', status: value.status, reason: typeof value.reason === 'string' ? value.reason : '',
    capabilities: Object.fromEntries(Object.keys(NO_CAPABILITIES).map(key => [key, value.status === 'ready' && value.capabilities?.[key] === true])),
  }
}

/** Public slot registry only. Unknown registry shapes fail closed. Lowest priority wins. */
export function slotBlocker(slots) {
  if (typeof slots?.entriesOfSlot !== 'function') return 'ownership-unverifiable'
  for (const name of RUN_CONFIG_SLOTS) {
    const entries = slots.entriesOfSlot(name)
    if (!Array.isArray(entries)) return 'ownership-unverifiable'
    for (const entry of entries) {
      const id = entry?.id ?? entry?.options?.id
      const locale = entry?.locale ?? entry?.options?.locale
      if (OWN_IDS.includes(id)) continue
      if (id === 'task-runner' || id === 'task-runner-dialog' || locale === 'task-runner') return 'legacy-slots'
      const priority = entry?.priority ?? entry?.options?.priority ?? 0
      if (name === RUN_CONFIG_SLOTS[2] && priority <= -10) return 'priority-owned'
    }
  }
  return null
}

function dispose(value) {
  try {
    if (typeof value === 'function') value()
    else value?.dispose?.()
  } catch {
    // A failing host disposer must not leave the other owned resources alive.
  }
}
function once(callback) {
  let done = false
  return () => {
    if (done) return
    done = true
    callback()
  }
}
function service(ctx, key) { return ctx[key] ?? ctx.get?.(key) }

/** React and all host-only modules arrive here; importing this file has no side effects. */
export function createRunConfigClient({ React, getPrimitives }) {
  const taskRunnerStore = createTaskRunnerStore()
  const listeners = new Set()
  let snapshot = { settings: EMPTY_SETTINGS, host: unavailable(), locale: 'en', mounted: false }
  let settings
  let activeCleanup
  let refreshStatus = async () => { }
  let runtimeActive = false
  const publish = (patch) => {
    snapshot = { ...snapshot, ...patch }
    for (const listener of [...listeners]) listener()
  }
  const subscribe = (listener) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  const getSnapshot = () => snapshot

  function apply(ctx) {
    activeCleanup?.()
    const cleanups = []
    if (typeof ctx?.inject !== 'function') {
      publish({ host: unavailable(), mounted: false })
      return () => { }
    }
    const bind = (keys, setup) => {
      try {
        const scope = ctx.inject(keys, child => {
          try {
            const owned = []
            const cleanup = once(() => { for (const off of owned.reverse()) dispose(off) })
            cleanups.push(cleanup)
            try {
              const finalCleanup = setup(child, off => owned.push(off))
              owned.push(finalCleanup)
              child.effect?.(() => cleanup)
              return cleanup
            } catch {
              cleanup()
              throw new Error('missing-services')
            }
          } catch {
            publish({ host: unavailable(), mounted: false })
            return () => { }
          }
        })
        cleanups.push(() => dispose(scope))
      } catch { publish({ host: unavailable(), mounted: false }) }
    }
    bind(['configForms', 'locale'], (child, own) => {
      settings = createRunConfigSettings(service(child, 'configForms').get('dsh-toolbox'))
      const form = settings
      const locale = service(child, 'locale')
      const update = () => publish({ settings: form.getSnapshot(), locale: locale.getLocale().active })
      update()
      const offSettings = form.subscribe(update)
      own(offSettings)
      const offLocale = locale.subscribe(update)
      own(offLocale)
      return () => {
        if (settings === form) {
          settings = undefined
          publish({ settings: EMPTY_SETTINGS })
        }
      }
    })
    bind(['connection', 'slots', 'locale', 'configForms', 'conversation', 'sessions', 'workspaces', 'uiWorkspace'], (child, own) => {
      const connection = service(child, 'connection')
      const slots = service(child, 'slots')
      const locale = service(child, 'locale')
      const form = createRunConfigSettings(service(child, 'configForms').get('dsh-toolbox'))
      let closed = false
      let generation = 0
      let timer
      let mountCleanup
      let hostStatus = unavailable()
      let reconciling = false
      const unmount = () => {
        runtimeActive = false
        taskRunnerStore.suspend()
        const cleanup = mountCleanup
        mountCleanup = undefined
        dispose(cleanup)
      }
      const reconcile = () => {
        if (closed || reconciling) return
        reconciling = true
        try {
          const enabled = form.getSnapshot().value.enabled
          const blocker = slotBlocker(slots)
          let effective = hostStatus
          if (!enabled) {
            effective = { ...hostStatus, status: 'disabled', reason: 'disabled', capabilities: NO_CAPABILITIES }
          } else if (blocker) {
            effective = { ...hostStatus, status: 'conflict', reason: blocker, capabilities: NO_CAPABILITIES }
          }
          if (effective.status !== 'ready') {
            unmount()
            publish({ host: effective, mounted: false })
            return
          }
          if (!mountCleanup) {
            const owned = []
            let leaseActive = true
            const rpc = createUnifiedRunConfigRpc(connection, () => leaseActive && runtimeActive && !closed)
            const androidClient = createAndroidClient({ rpc, store: taskRunnerStore, isLifecycleSupported: () => hostStatus.capabilities.androidLifecycle === true, isCommandLifecycleSupported: () => hostStatus.capabilities.commandLifecycle === true })
            try {
              const primitives = getPrimitives?.()
              if (!primitives?.Modal || !primitives?.Button || !primitives?.Toast || !primitives?.Tooltip) throw new Error('missing-primitives')
              const runtime = { React, primitives, taskRunnerStore, androidClient, isActive: () => leaseActive && runtimeActive && !closed, canRunCommand: () => hostStatus.capabilities.command === true, canControlCommand: () => hostStatus.capabilities.commandLifecycle === true, canRunAndroid: () => hostStatus.capabilities.androidRun === true, canControlAndroid: () => hostStatus.capabilities.androidLifecycle === true, subscribeStatus: subscribe, getStatus: getSnapshot }
              const components = createComponents(runtime)
              owned.push(acquireStyles())
              owned.push(locale.register(NS, { en, zh }))
              const deliverLlmTask = (sessionId, prompt, autoSend) => {
                if (!leaseActive || !runtimeActive || closed) throw new Error('run-config-inactive')
                let input
                try {
                  const binding = service(child, 'sessions').binding(sessionId)
                  if (!binding) throw new Error('unretained-session')
                  input = service(child, 'conversation').input.for(binding.ctx)
                } catch (error) {
                  const retryable = new Error('composer-unavailable')
                  retryable.runConfigRetryable = true
                  throw retryable
                }
                input.setDraft(prompt)
                if (autoSend) input.submit()
              }
              const injections = [
                { rpc, androidClient }, { rpc, settings: form, androidClient },
                {
                  rpc, androidClient, deliverLlmTask,
                  openWorkspace: (id, beforeOpen) => {
                    if (!leaseActive || !runtimeActive || closed) return Promise.reject(new Error('run-config-inactive'))
                    return service(child, 'uiWorkspace').openWorkspace(id, beforeOpen)
                  },
                  createWorkspace: path => {
                    if (!leaseActive || !runtimeActive || closed) return Promise.reject(new Error('run-config-inactive'))
                    return service(child, 'workspaces').create({ path })
                  },
                },
              ]
              const views = [components.RunControl, components.RunConfigDialog, components.HeroRunControl]
              runtimeActive = true
              for (let index = 0;index < RUN_CONFIG_SLOTS.length;index++) {
                const name = RUN_CONFIG_SLOTS[index]
                owned.push(slots.inject(name, () => slots.register({
                  name, id: OWN_IDS[index], locale: NS,
                  ...(index === 2 ? { priority: -10 } : { order: index === 0 ? -10 : 100 }),
                  inject: () => injections[index],
                }, views[index])))
              }
              mountCleanup = once(() => {
                leaseActive = false
                androidClient.dispose()
                for (const off of owned.reverse()) dispose(off)
              })
              const report = () => { void rpc.call('client/locale', { locale: locale.getLocale().active }).catch(() => { }) }
              owned.push(locale.subscribe(report))
              report()
            } catch {
              leaseActive = false
              runtimeActive = false
              for (const off of owned.reverse()) dispose(off)
              androidClient.dispose()
              effective = unavailable('missing-primitives')
            }
          }
          publish({ host: effective, mounted: Boolean(mountCleanup) })
        } catch {
          unmount()
          publish({ host: unavailable('ownership-unverifiable'), mounted: false })
        } finally { reconciling = false }
      }
      const refresh = async () => {
        const epoch = ++generation
        clearTimeout(timer)
        try {
          const next = normalizeStatus(await callUnifiedStatus(connection))
          if (closed || epoch !== generation) return
          hostStatus = next
        } catch {
          if (closed || epoch !== generation) return
          hostStatus = unavailable('status-unavailable')
        }
        reconcile()
        // Host status has no push event. Poll only while takeover is requested;
        // this also observes a late legacy-provider start without real UI actions.
        if (!closed && form.getSnapshot().value.enabled) timer = setTimeout(refresh, hostStatus.status === 'starting' ? 600 : 5000)
      }
      refreshStatus = refresh
      own(() => {
        closed = true
        generation++
        clearTimeout(timer)
        unmount()
        if (refreshStatus === refresh) refreshStatus = async () => { }
      })
      let wasEnabled = form.getSnapshot().value.enabled
      const offSettings = form.subscribe(() => {
        const enabled = form.getSnapshot().value.enabled
        if (enabled !== wasEnabled) {
          wasEnabled = enabled
          hostStatus = { ...unavailable(), status: enabled ? 'starting' : 'disabled', reason: enabled ? 'starting' : 'disabled' }
        }
        reconcile()
        void refresh()
      })
      own(offSettings)
      RUN_CONFIG_SLOTS.forEach(name => {
        const off = slots.subscribe(name, reconcile)
        own(off)
      })
      const offEvent = child.on?.('slots/changed', reconcile)
      own(offEvent)
      void refresh()
      return () => {
        closed = true
        generation++
        clearTimeout(timer)
        unmount()
        if (refreshStatus === refresh) refreshStatus = async () => { }
        publish({ host: unavailable(), mounted: false })
      }
    })
    const cleanup = once(() => { for (const off of cleanups.reverse()) dispose(off) })
    activeCleanup = cleanup
    return cleanup
  }

  function SettingsSection({ active = true } = {}) {
    const state = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
    const [busy, setBusy] = React.useState(false)
    const [error, setError] = React.useState(false)
    const gate = React.useRef(false)
    React.useEffect(() => { if (active) void refreshStatus() }, [active])
    const t = translator(state.locale)
    const update = async (field, value) => {
      if (!settings || gate.current) return
      gate.current = true
      setBusy(true)
      setError(false)
      try { if (!await settings.set(field, value)) setError(true) } catch { setError(true) } finally {
        gate.current = false
        setBusy(false)
      }
    }
    const h = React.createElement
    if (!active) return null
    const writable = state.settings.status === 'ready' && state.settings.writable
    const checkbox = (field, label) => h('label', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
      h('input', {
        type: 'checkbox', checked: state.settings.value[field], disabled: busy || !writable,
        onChange: event => { void update(field, event.target.checked) }
      }), label)
    return h('section', { className: 'dsh-toolbox-run-config-settings', 'aria-label': t('config'), style: { display: 'grid', gap: 12 } },
      h('h3', null, t('config')),
      checkbox('enabled', t('takeover')),
      checkbox('toolEnabled', t('tool')),
      h('p', null, t('independent')),
      h('div', { role: 'status', 'data-status': state.host.status }, t(state.host.status)),
      h('p', null, t(safeReasonKey(state.host.reason))),
      error ? h('p', { role: 'alert' }, t('saveError')) : null,
      h('div', { style: { display: 'flex', gap: 8 } },
        h('button', {
          type: 'button', disabled: !state.mounted || state.host.status !== 'ready', onClick: () => {
            if (!runtimeActive) return
            taskRunnerStore.bumpRevision()
            taskRunnerStore.setDialogOpen(true)
          }
        }, t('manage')),
        h('button', { type: 'button', onClick: () => { void refreshStatus() } }, t('refresh'))),
      h('p', null, t('backup')))
  }
  return { apply, SettingsSection, getSnapshot, subscribe, taskRunnerStore, refresh: () => refreshStatus() }
}
