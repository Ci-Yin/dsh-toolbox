import {
  RUN_CONFIG_PROVIDER,
  RUN_CONFIG_STATUS_ENDPOINT,
  RUN_CONFIG_STATUS_ROUTE,
} from '../shared/contract.js'
import { ok, serveEnvelope } from './envelope.js'
import { inspectOwnership, service } from './ownership.js'

const NO_CAPABILITIES = { tasks: false, command: false, commandLifecycle: false, tool: false, skill: false, unified: false, androidTasks: false, androidDevices: false, androidRun: false, androidLifecycle: false, reorder: false }
const REQUIREMENTS = ['storageDomain', 'tools', 'connection', 'agents', 'skills']

function hasServices(ctx) {
  return typeof service(ctx, 'storageDomain')?.open === 'function'
    && typeof service(ctx, 'tools')?.register === 'function'
    && typeof service(ctx, 'connection')?.fetch?.register === 'function'
    && typeof service(ctx, 'agents')?.get === 'function'
    && typeof service(ctx, 'skills')?.register === 'function'
}

/**
 * Independent host lifecycle. The parent needs no host-package static imports.
 * readConfig returns a plain { enabled, toolEnabled }; both default to false.
 * Optional loadRuntime/entries dependencies provide hermetic integration tests.
 * refresh() and close() await initialization, rollback, active requests and domain close.
 */
export function installRunConfigHost(ctx, {
  readConfig = () => ({}),
  loadRuntime = async (config) => (await import('./runtime.js')).loadRunConfigRuntime(config),
  entries,
} = {}) {
  let state = { status: 'disabled', reason: 'disabled' }
  let binding
  let active
  let closed = false
  let epoch = 0
  let queue = Promise.resolve()
  let closePromise
  let androidJobLedger
  let commandJobLedger
  let lifecycleRuntime
  let jobsGeneration = 0
  const scopes = []
  const rootDisposers = []
  const statusDisposers = new Set()
  const pendingCleanup = new Set()
  const log = (error) => ctx.logger?.warn?.('[dsh-toolbox] run-config lifecycle: ' + String(error))
  const config = () => {
    const value = readConfig() ?? {}
    return { enabled: value.enabled === true, toolEnabled: value.toolEnabled === true }
  }
  const enqueue = (run) => {
    const result = queue.then(run)
    queue = result.catch((error) => {
      log(error)
      state = { status: 'error', reason: 'close-failed' }
    })
    return queue
  }
  const snapshot = () => {
    const ready = state.status === 'ready' && active?.accepting
    const current = ready ? active.context : undefined
    return {
      provider: RUN_CONFIG_PROVIDER,
      ...state,
      sources: ready ? active.sourceStatus : undefined,
      capabilities: ready ? {
        tasks: true,
        command: active.commandAvailable && active.jobsGeneration === jobsGeneration
          && typeof active.detachController === 'function'
          && typeof service(current, 'jobs')?.start === 'function'
          && typeof service(current, 'jobs')?.wait === 'function'
          && typeof service(current, 'shell')?.resolve === 'function'
          && typeof service(current, 'shell')?.execute === 'function',
        commandLifecycle: active.commandAvailable && active.jobsGeneration === jobsGeneration
          && typeof active.detachController === 'function' && Boolean(active.runtime?.commandJobLedger)
          && typeof active.runtime?.startCommandRun === 'function'
          && ['start', 'get', 'wait', 'kill'].every(name => typeof service(current, 'jobs')?.[name] === 'function')
          && typeof service(current, 'shell')?.resolve === 'function'
          && typeof service(current, 'shell')?.execute === 'function',
        tool: active.toolEnabled,
        skill: active.skillEnabled,
        unified: Boolean(active.repository),
        androidTasks: Boolean(active.androidStore),
        androidDevices: active.runtime?.getAndroidCapabilities?.(current)?.devices === true,
        androidRun: Boolean(active.androidStore) && active.jobsGeneration === jobsGeneration && typeof active.detachController === 'function'
          && active.runtime?.getAndroidCapabilities?.(current)?.run === true,
        androidLifecycle: Boolean(active.androidStore) && active.jobsGeneration === jobsGeneration
          && typeof active.detachController === 'function' && active.runtime?.getAndroidCapabilities?.(current)?.run === true
          && typeof active.runtime?.listAndroidRuns === 'function' && typeof active.runtime?.stopAndroidRun === 'function'
          && typeof active.runtime?.rerunAndroidRun === 'function',
        reorder: Boolean(active.viewStore),
      } : { ...NO_CAPABILITIES },
    }
  }
  const syncController = (record) => {
    const jobs = service(record.context, 'jobs')
    if (record.jobsGeneration === jobsGeneration && record.detachController) return
    record.detachController?.()
    record.detachController = undefined
    record.jobs = jobs
    record.jobsGeneration = jobsGeneration
    if (typeof jobs?.attachController !== 'function' || (!record.commandAvailable && !record.repository)) return
    try {
      // A controller admits starts; detaching it never cancels existing jobs.
      // Jobs remain owned by their session, not by this plugin fiber.
      record.detachController = jobs.attachController('task-runner')
    } catch (error) {
      log(error)
    }
  }
  const stop = async (record) => {
    if (!record) return
    pendingCleanup.add(record)
    record.accepting = false
    if (active === record) active = undefined
    const errors = []
    if (record.detachController) {
      try { await record.detachController(); record.detachController = undefined } catch (error) { errors.push(error) }
    }
    const failedDisposers = []
    for (const dispose of record.disposers.splice(0).reverse()) {
      try { await dispose() } catch (error) { failedDisposers.push(dispose); errors.push(error) }
    }
    record.disposers.push(...failedDisposers.reverse())
    await Promise.allSettled([...record.operations])
    try { await record.repository?.close?.() } catch (error) { errors.push(error) }
    for (const key of ['viewStore', 'androidStore', 'store']) {
      try { await record[key]?.close(); record[key] = undefined } catch (error) { errors.push(error) }
    }
    if (errors.length) throw new AggregateError(errors, 'run-config cleanup failed')
    pendingCleanup.delete(record)
  }
  const reconcile = async () => {
    for (const record of [...pendingCleanup]) await stop(record)
    const target = config()
    const ownEpoch = epoch
    const current = binding
    const cancelled = () => closed || epoch !== ownEpoch || binding !== current || current?.dead
    if (closed || !target.enabled) {
      await stop(active)
      state = { status: 'disabled', reason: closed ? 'closed' : 'disabled' }
      return
    }
    if (!current || !hasServices(current.context)) {
      await stop(active)
      state = { status: 'unavailable', reason: 'missing-services' }
      return
    }
    const context = current.context
    const conflict = inspectOwnership(context, { entries, owned: active })
    if (conflict) {
      await stop(active)
      state = conflict
      return
    }
    if (active?.binding === current && active.toolEnabled === target.toolEnabled) {
      // A queued off→on may reuse this still-owned instance after refresh cut
      // admission off synchronously. Reopen admission, not another domain.
      if (active.repository) {
        for (const [source, key, open] of [['android', 'androidStore', active.runtime.openAndroidStore], ['view', 'viewStore', active.runtime.openConfigViewStore]]) {
          if (active[key]) continue
          try {
            const store = await open(context)
            if (cancelled()) { await store.close(); return }
            active[key] = store
            active.sourceStatus[source] = { status: 'ready' }
            await active.repository.setSource(source, store, { status: 'ready' })
          } catch (error) {
            log(error)
            active.sourceStatus[source] = { status: 'unavailable', reason: error?.code === 'already-open' ? 'domain-owned' : 'storage-unavailable' }
          }
        }
      }
      syncController(active)
      active.accepting = true
      state = { status: 'ready', reason: 'ready' }
      return
    }
    await stop(active)
    if (cancelled()) return
    state = { status: 'starting', reason: 'starting' }
    const record = {
      binding: current, context, accepting: false, operations: new Set(), disposers: [],
      toolEnabled: false, skillEnabled: false,
    }
    const withOperation = (run) => {
      if (!record.accepting || !config().enabled) return Promise.reject(new Error('run configurations are unavailable'))
      const operation = Promise.resolve().then(run)
      record.operations.add(operation)
      operation.then(() => record.operations.delete(operation), () => record.operations.delete(operation))
      return operation
    }
    try {
      const loaded = await loadRuntime(target)
      if (!androidJobLedger && typeof loaded.createAndroidJobLedger === 'function') androidJobLedger = loaded.createAndroidJobLedger()
      if (!commandJobLedger && typeof loaded.createCommandJobLedger === 'function') commandJobLedger = loaded.createCommandJobLedger()
      const runtime = { ...loaded, androidJobLedger, commandJobLedger }
      lifecycleRuntime = runtime
      record.runtime = runtime
      record.commandAvailable = typeof runtime.createUserMessage === 'function'
        && typeof runtime.boundContextSummary === 'function'
      if (cancelled()) return
      const secondCheck = inspectOwnership(context, { entries })
      if (secondCheck) { state = secondCheck; return }
      record.store = await runtime.openTaskStore(context)
      if (cancelled()) { await stop(record); return }
      // Recheck the public loader and tool registry after the asynchronous open.
      const acquiredCheck = inspectOwnership(context, { entries, owned: record })
      if (acquiredCheck) { await stop(record); state = acquiredCheck; return }
      let legacyStore = record.store
      if (typeof runtime.createConfigRepository === 'function') {
        record.sourceStatus = { task: { status: 'ready' }, android: { status: 'unavailable', reason: 'missing-services' }, view: { status: 'unavailable', reason: 'missing-services' } }
        for (const [source, key, open] of [['android', 'androidStore', runtime.openAndroidStore], ['view', 'viewStore', runtime.openConfigViewStore]]) {
          try {
            record[key] = await open(context)
            record.sourceStatus[source] = { status: 'ready' }
          } catch (error) {
            log(error)
            record.sourceStatus[source] = { status: 'unavailable', reason: error?.code === 'already-open' ? 'domain-owned' : 'storage-unavailable' }
          }
          if (cancelled()) { await stop(record); return }
        }
        record.repository = runtime.createConfigRepository({ taskStore: record.store, androidStore: record.androidStore, viewStore: record.viewStore, sourceStatus: record.sourceStatus })
        legacyStore = record.repository.source('task')
        record.disposers.push(await runtime.registerConfigViewRpc(context, record.repository, runtime, withOperation, { capabilities: () => snapshot().capabilities }))
        record.disposers.push(await runtime.registerAndroidRpc(context, record.repository.source('android'), {
          withOperation,
          discover: (child, input) => runtime.discoverAndroidDevices(child, input),
          run: (child, task, input) => runtime.startAndroidJob(child, task, input, runtime),
        }))
      }
      record.disposers.push(await runtime.registerTaskRunnerRpc(context, legacyStore, runtime, withOperation))
      if (cancelled()) { await stop(record); return }
      if (target.toolEnabled) {
        // Register the gate before the tool; failure rolls both back atomically.
        record.disposers.push(runtime.registerTaskRunnerApprovalGate(context))
        record.disposers.push(runtime.registerTaskRunnerTool(context, legacyStore, { ...runtime, withOperation }))
        record.tool = service(context, 'tools').get('task_run_config')
        record.toolEnabled = true
        record.disposers.push(runtime.registerRunConfigurationSkill(context))
        record.skillEnabled = true
      }
      if (cancelled()) { await stop(record); return }
      syncController(record)
      record.accepting = true
      active = record
      state = { status: 'ready', reason: 'ready' }
    } catch (error) {
      await stop(record)
      if (cancelled()) return
      log(error)
      state = error?.code === 'already-open'
        ? { status: 'conflict', reason: 'domain-owned' }
        : error?.code === 'ERR_MODULE_NOT_FOUND' || error?.code === 'MODULE_NOT_FOUND'
          ? { status: 'unavailable', reason: 'missing-dependency' }
          : { status: 'error', reason: 'initialization-failed' }
    }
  }
  const reconcileSafely = async () => {
    try {
      await reconcile()
    } catch (error) {
      // A failed public-entry inspection must not leave previously active
      // mutations available while status reports an error.
      log(error)
      await stop(active)
      state = { status: 'error', reason: 'initialization-failed' }
    }
  }
  const refresh = () => {
    if (closed) return closePromise ?? queue
    epoch += 1
    // Cut off new work immediately; cleanup still waits on the serialized queue.
    try {
      if (!config().enabled && active) active.accepting = false
    } catch (error) {
      log(error)
      state = { status: 'error', reason: 'initialization-failed' }
      if (active) active.accepting = false
      return enqueue(() => stop(active))
    }
    return enqueue(reconcileSafely)
  }
  const close = () => {
    if (closePromise) return closePromise
    closed = true
    epoch += 1
    if (active) active.accepting = false
    closePromise = enqueue(async () => {
      const errors = []
      const attempt = async (run) => {
        try { await run() } catch (error) { errors.push(error) }
      }
      await attempt(() => lifecycleRuntime?.disposeCommandLifecycle?.(lifecycleRuntime))
      await attempt(() => lifecycleRuntime?.disposeAndroidLifecycle?.(lifecycleRuntime))
      await attempt(() => stop(active))
      for (const record of [...pendingCleanup]) await attempt(() => stop(record))
      for (const dispose of statusDisposers) await attempt(dispose)
      statusDisposers.clear()
      for (const dispose of rootDisposers.reverse()) await attempt(() => dispose?.())
      // Child effects see closed and never await this same queue.
      for (const scope of scopes.reverse()) await attempt(() => scope?.dispose?.())
      if (errors.length) throw new AggregateError(errors, 'run-config close failed')
      state = { status: 'disabled', reason: 'closed' }
    })
    return closePromise
  }
  if (typeof ctx.inject === 'function') {
    try {
      scopes.push(ctx.inject(['connection'], (child) => {
        const connection = service(child, 'connection')
        if (closed || typeof connection?.fetch?.register !== 'function') return
        const unregister = connection.fetch.register({
          path: RUN_CONFIG_STATUS_ROUTE,
          methods: ['POST'],
          requestBody: 'buffered',
          fetch: (request) => serveEnvelope(request, RUN_CONFIG_STATUS_ENDPOINT, () => ok(snapshot())),
        })
        let disposal
        const dispose = () => {
          if (!disposal) disposal = Promise.resolve().then(() => unregister())
          return disposal
        }
        statusDisposers.add(dispose)
        child.effect?.(() => () => {
          statusDisposers.delete(dispose)
          return dispose()
        }, 'dsh-toolbox: run-config status')
      }))
      // Optional job-service appearance/disappearance changes only command capability.
      scopes.push(ctx.inject(['jobs'], (child) => {
        if (closed || !service(child, 'jobs')) return
        jobsGeneration++
        child.effect?.(() => () => { jobsGeneration++; if (!closed) return refresh() }, 'dsh-toolbox: run-config jobs availability')
        void refresh()
      }))
      scopes.push(ctx.inject(REQUIREMENTS, (child) => {
        if (closed || !hasServices(child)) return
        const own = { context: child, dead: false }
        binding = own
        child.effect?.(() => () => {
          own.dead = true
          if (binding === own) binding = undefined
          epoch += 1
          if (active?.binding === own) active.accepting = false
          if (closed) return
          return enqueue(async () => {
            if (active?.binding === own) await stop(active)
            await reconcileSafely()
          })
        }, 'dsh-toolbox: run-config child lifecycle')
        void refresh()
      }))
    } catch (error) {
      log(error)
      state = { status: 'unavailable', reason: 'missing-services' }
    }
  }
  if (typeof ctx.on === 'function') {
    for (const event of ['settings/document-updated', 'loader/config-update', 'loader/entry-init', 'loader/partial-dispose', 'loader/volatile-update']) {
      rootDisposers.push(ctx.on(event, () => { void refresh() }))
    }
  }
  ctx.effect?.(() => close, 'dsh-toolbox: run-config host')
  void refresh()
  return { refresh, close, getStatus: snapshot }
}
