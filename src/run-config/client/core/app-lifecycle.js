import { ANDROID_APP_PHASES, isAndroidAppTerminal } from '../../shared/app-lifecycle.js'
import { COMMAND_RUN_PHASES, COMMAND_RUN_TERMINAL_PHASES } from '../../shared/contract.js'
import { CONFIG_ENDPOINTS, requestId } from './unified-rpc.js'

export const EMPTY_RUN_HYDRATION = Object.freeze({ status: 'idle' })
export function appRunKey(configId, sessionId) { return JSON.stringify([sessionId, configId]) }
export function appRunPhase(run) { return run?.observationError ? 'unknown' : run?.phase }
export function activeAppRun(run) { return Boolean(run && !terminalRunPhase(run, appRunPhase(run))) }
function terminalRunPhase(run, phase) { return runConfigType(run) === 'command' ? COMMAND_RUN_TERMINAL_PHASES.includes(phase) : isAndroidAppTerminal(phase) }
export function runConfigType(run) { return run?.type === 'command' || (run?.configId ?? run?.id ?? '').startsWith('task:') ? 'command' : 'android' }

export function validateRunSnapshot(run, sessionId, runId) {
  if (!run || typeof run.runId !== 'string' || !run.runId || typeof run.configId !== 'string' ||
      run.sessionId !== sessionId || (runId && run.runId !== runId) ||
      !(runConfigType(run) === 'command' ? run.type === 'command' && COMMAND_RUN_PHASES.includes(run.phase) : ANDROID_APP_PHASES.includes(run.phase)) ||
      !Number.isSafeInteger(run.generation) || run.generation < 0 || !Number.isSafeInteger(run.revision) || run.revision < 0 ||
      !Number.isSafeInteger(run.slotRevision) || run.slotRevision < 0 ||
      !(run.currentRunId === null || typeof run.currentRunId === 'string' && run.currentRunId.length > 0)) {
    throw new Error('invalid-run-snapshot')
  }
  return run
}

/** Browser mirrors the host ledger. Timers poll snapshots, never ADB or jobs APIs. */
export function createAppLifecycleClient({ call, store, getDeviceSnapshot, isActive, isSupported, isCommandSupported = () => false, pollIntervalMs }) {
  const sessions = new Map()
  const operations = new Map()
  const receipts = new Map()
  const requestedOwners = new Set()
  let disposed = false
  // A new browser lease may inherit a lost mutation receipt, never its old
  // in-flight UI lock. Explicit retry reuses the exact idempotency request.
  for (const [key, operation] of Object.entries(store.getSnapshot().runOperations)) {
    if (operation.args && (operation.pending || operation.uncertain)) {
      receipts.set(key, { kind: operation.kind, args: operation.args })
      store.setRunOperation(key, { ...operation, pending: false, uncertain: true })
    }
  }
  const usable = () => !disposed && isActive() && (isSupported() || isCommandSupported())
  const assertUsable = () => { if (!usable()) throw new Error('run-lifecycle-unavailable') }
  const assertTypeSupported = type => {
    assertUsable()
    if (!(type === 'command' ? isCommandSupported() : isSupported())) throw new Error(type + '-lifecycle-unavailable')
  }
  const current = (configId, sessionId) => store.getSnapshot().runStatus[appRunKey(configId, sessionId)]
  const session = id => {
    if (!sessions.has(id)) sessions.set(id, { refs: 0, epoch: 0, timer: undefined, loading: undefined, sequence: 0 })
    return sessions.get(id)
  }
  const accept = (run, sessionId, runId, configId) => {
    assertUsable()
    validateRunSnapshot(run, sessionId, runId)
    if (configId && run.configId !== configId) throw new Error('invalid-run-configuration')
    store.acceptAppRun(run)
    const owner = store.getSnapshot().appSlots[appRunKey(run.configId, sessionId)]?.currentRunId
    if (owner && !store.getSnapshot().appRuns[owner] && !requestedOwners.has(owner)) {
      requestedOwners.add(owner)
      queueMicrotask(() => { if (usable()) void hydrate(sessionId, { force: true, configs: false }).catch(() => {}) })
    }
    return run
  }
  const hydrate = (sessionId, { force = false, configs = true } = {}) => {
    try { assertUsable() } catch (error) { return Promise.reject(error) }
    if (!sessionId) return Promise.reject(new Error('session-required'))
    const state = session(sessionId)
    if (state.loading) return state.loading
    if (!force && store.getSnapshot().runHydration[sessionId]?.status === 'ready') return Promise.resolve()
    const epoch = state.epoch
    const sequence = ++state.sequence
    const previousRuns = Object.values(store.getSnapshot().runStatus).filter(run => run.sessionId === sessionId && activeAppRun(run))
    if (configs) store.setRunHydration(sessionId, { status: 'loading' })
    const valid = () => usable() && epoch === state.epoch && sequence === state.sequence
    const pending = Promise.all([
      configs ? call(CONFIG_ENDPOINTS.list, {}) : Promise.resolve(null),
      call(CONFIG_ENDPOINTS.runs, { sessionId }),
    ]).then(([configResult, result]) => {
      if (!valid()) return
      if (!Array.isArray(result?.runs)) throw new Error('invalid-runs-response')
      for (const run of result.runs) validateRunSnapshot(run, sessionId)
      if (configs) {
        if (!Array.isArray(configResult?.tasks)) throw new Error('invalid-configuration-response')
        store.setTasks(configResult.tasks)
        if (configResult.sources !== undefined) store.setSources(configResult.sources)
        if (configResult.revision !== undefined) store.setViewRevision(configResult.revision)
      }
      // Missing host records are unknown, never a fabricated exit. Only mark
      // records that were unchanged since this request began; a new start ack
      // must not be invalidated by an older in-flight list response.
      for (const previous of previousRuns) {
        if (!result.runs.some(run => run.runId === previous.runId) && current(previous.configId, sessionId) === previous) {
          store.markRunObservationError(previous.runId, 'run-record-missing')
        }
      }
      for (const run of result.runs) accept(run, sessionId)
      store.setRunHydration(sessionId, { status: 'ready' })
      return result.runs
    }).catch(error => {
      if (valid()) {
        store.setRunHydration(sessionId, { status: 'error', error: error.message })
        for (const run of Object.values(store.getSnapshot().runStatus)) {
          if (run.sessionId === sessionId && activeAppRun(run)) store.markRunObservationError(run.runId, error.message)
        }
      }
      throw error
    }).finally(() => { if (state.loading === pending) state.loading = undefined })
    state.loading = pending
    return pending
  }
  const refreshRun = async run => {
    assertUsable()
    if (!run?.runId || !run.sessionId) throw new Error('run-invalid')
    const before = current(run.configId, run.sessionId)
    try {
      return accept(await call(CONFIG_ENDPOINTS.job, { sessionId: run.sessionId, runId: run.runId }), run.sessionId, run.runId, run.configId)
    } catch (error) {
      if (usable() && current(run.configId, run.sessionId) === before) store.markRunObservationError(run.runId, error.message)
      throw error
    }
  }
  const perform = (key, kind, args, operation) => {
    const type = runConfigType({ configId: JSON.parse(key)[1] })
    if (operations.has(key)) return Promise.reject(new Error(type + '-control-in-progress'))
    const record = { kind, pending: true, requestId: args.requestId, args }
    store.setRunOperation(key, record)
    const ownsRecord = () => store.getSnapshot().runOperations[key] === record
    const clearReceipt = () => {
      if (receipts.get(key)?.args.requestId === args.requestId) receipts.delete(key)
    }
    const promise = Promise.resolve().then(() => { assertTypeSupported(type); return operation() }).catch(error => {
      // Local request completion must settle even while the Host capability is
      // temporarily unavailable. Identity, not readiness, owns this UI lock:
      // a replacement client clones inherited records and cannot be overwritten.
      if (ownsRecord()) {
        const uncertain = !error.code
        if (uncertain) receipts.set(key, { kind, args })
        else clearReceipt()
        store.setRunOperation(key, { ...record, pending: false, uncertain, error: error.message })
      }
      throw error
    }).then(result => {
      clearReceipt()
      if (ownsRecord()) store.setRunOperation(key, undefined)
      return result
    }).finally(() => { if (operations.get(key) === promise) operations.delete(key) })
    operations.set(key, promise)
    return promise
  }
  const start = (task, serial, options = {}) => {
    try {
      const type = task?.type
      assertTypeSupported(type)
      const { sessionId, workspacePath } = options
      if (!sessionId || !['android', 'command'].includes(type) || type === 'android' && !serial || !task.id || task.id.startsWith('local:')) throw new Error(type + '-run-invalid')
      if (store.getSnapshot().runHydration[sessionId]?.status !== 'ready') throw new Error(type + '-runs-not-ready')
      if (activeAppRun(current(task.id, sessionId))) throw new Error(type + '-run-in-progress')
      const key = appRunKey(task.id, sessionId)
      if (receipts.has(key)) throw new Error(type + '-request-uncertain')
      if (type === 'android') {
        const devices = getDeviceSnapshot({ sessionId, workspacePath, adbPath: task.adbPath })
        if (devices.status !== 'ready' || Date.now() - devices.fetchedAt > 4000 || !devices.devices.some(device => device.serial === serial && device.selectable)) throw new Error('android-devices-stale')
      }
      const args = { id: task.id, sessionId, ...(type === 'android' ? { deviceSerial: serial } : {}), requestId: options.requestId ?? requestId(type), ...(task.updatedAt !== undefined ? { expectedUpdatedAt: task.updatedAt } : {}) }
      return perform(key, 'start', args, async () => {
        const run = await call(CONFIG_ENDPOINTS.run, args)
        assertTypeSupported(type)
        return accept(type === 'android' ? { ...run, deviceSerial: run.deviceSerial ?? serial } : run, sessionId, undefined, task.id)
      })
    } catch (error) { return Promise.reject(error) }
  }
  const control = (kind, run, options = {}) => {
    try {
      const type = runConfigType(run)
      assertTypeSupported(type)
      const sessionId = options.sessionId ?? run?.sessionId
      validateRunSnapshot(run, sessionId)
      const latest = current(run.configId, sessionId)
      const owner = store.getSnapshot().appSlots[appRunKey(run.configId, sessionId)]
      if (!latest || latest.runId !== run.runId || owner?.currentRunId && owner.currentRunId !== run.runId) throw new Error(type + '-run-superseded')
      const phase = appRunPhase(latest)
      if (kind === 'rerun') {
        if (latest.mutationUnknown || latest.error?.mutationUnknown || !['running', 'exited', 'stopped', 'failed'].includes(phase)) throw new Error(type + '-rerun-unavailable')
        if (!store.getSnapshot().tasks?.some(task => task.id === run.configId && task.type === type)) throw new Error(type + '-config-missing')
        if (store.getSnapshot().runHydration[sessionId]?.status !== 'ready') throw new Error(type + '-runs-not-ready')
      } else if (terminalRunPhase(run, phase)) return Promise.resolve({ accepted: true, run: latest })
      const key = appRunKey(run.configId, sessionId)
      const priorReceipt = receipts.get(key)
      if (priorReceipt && priorReceipt.kind !== kind) throw new Error(type + '-request-uncertain')
      const args = priorReceipt?.args ?? { sessionId, runId: run.runId, requestId: options.requestId ?? requestId(type + '-' + kind),
        ...(options.expectedUpdatedAt !== undefined ? { expectedUpdatedAt: options.expectedUpdatedAt } : {}),
      }
      return perform(key, kind, args, async () => {
        const result = await call(CONFIG_ENDPOINTS[kind], args)
        assertTypeSupported(type)
        if (result?.accepted !== true) throw Object.assign(new Error(type + '-control-refused'), { code: 'refused' })
        accept(result.run, sessionId, kind === 'stop' ? run.runId : undefined, run.configId)
        return result
      })
    } catch (error) { return Promise.reject(error) }
  }
  return {
    hydrateRuns: hydrate,
    refreshRun,
    run: start,
    stop: (run, options) => control('stop', run, options),
    rerun: (run, options) => control('rerun', run, options),
    recoverStart(configId, sessionId) {
      const key = appRunKey(configId, sessionId)
      const receipt = receipts.get(key)
      if (!receipt) return hydrate(sessionId, { force: true })
      return perform(key, receipt.kind, receipt.args, async () => {
        const result = await call(CONFIG_ENDPOINTS[receipt.kind === 'start' ? 'run' : receipt.kind], receipt.args)
        assertTypeSupported(runConfigType({ configId }))
        accept(receipt.kind === 'start' ? result : result.run, sessionId, undefined, configId)
        return result
      })
    },
    retainSession(sessionId) {
      if (!usable() || !sessionId) return () => {}
      const state = session(sessionId)
      state.refs++
      if (state.refs === 1) {
        state.epoch++
        const epoch = state.epoch
        const tick = async (initial = false) => {
          try { await hydrate(sessionId, { force: true, configs: initial || store.getSnapshot().runHydration[sessionId]?.status !== 'ready' }) } catch {}
          if (usable() && state.refs > 0 && epoch === state.epoch) state.timer = setTimeout(() => { void tick() }, pollIntervalMs)
        }
        void tick(true)
      }
      let released = false
      return () => {
        if (released) return
        released = true
        if (--state.refs === 0) {
          state.epoch++
          clearTimeout(state.timer)
          state.loading = undefined
          store.setRunHydration(sessionId, { status: 'idle' })
        }
      }
    },
    dispose() {
      disposed = true
      for (const [id, state] of sessions) {
        state.epoch++
        clearTimeout(state.timer)
        store.setRunHydration(id, { status: 'idle' })
      }
      // No stop/cancel RPC: browser lifetimes never own remote applications.
    },
  }
}
