/** In-memory App lifecycle: receipts, session slots and cross-session target leases. */
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { ANDROID_FILE_POLICY_NOTICE, ANDROID_OUTPUT_BYTES, ANDROID_TIMEOUT_MS, androidError, contextService, createAndroidExecution, getAndroidCapabilities, requireAndroidAgent } from './execution.js'
import { requireDeviceSerial } from './devices.js'
import * as pipeline from './run.js'
import { observeAndroidTarget, stopAndroidTarget } from './process.js'

export { getAndroidCapabilities } from './execution.js'
const ledgers = new WeakMap()
const finished = phase => ['exited', 'stopped', 'failed'].includes(phase)
const deferred = () => { let resolve; let reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no }); void promise.catch(() => {}); return { promise, resolve, reject } }
const clone = value => structuredClone(value)

/** Create once per host installer, not per service Proxy, request or enabled scope. */
export function createAndroidJobLedger() {
  const ledger = Object.freeze({})
  ledgers.set(ledger, { receipts: new Map(), runs: new Map(), jobs: new Map(), slots: new Map(), slotRevisions: new Map(), generations: new Map(), leases: new Map(), closed: false })
  return ledger
}

function ledgerOf(runtime) {
  const ledger = ledgers.get(runtime?.androidJobLedger)
  if (!ledger) throw androidError('Android job ledger unavailable', 'android-ledger-required')
  return ledger
}
function required(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > 1024) throw androidError('Android requires ' + label, 'android-invalid-request')
  return value
}
function requestId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/.test(value)) throw androidError('Android requires a bounded requestId', 'android-request-id-required')
  return value
}
function open(ledger) {
  if (ledger.closed) throw androidError('Android lifecycle host is closed', 'android-unavailable')
}
function borrow(ctx) {
  const services = Object.fromEntries(['agents', 'subprocess', 'sandbox', 'sandboxPolicy', 'jobs'].map(key => [key, contextService(ctx, key)]))
  return { ...services, logger: ctx.logger, get: key => services[key] }
}
function ownerIdentityIsCurrent(record, currentContext = record.liveCtx) {
  return contextService(currentContext, 'agents')?.get(record.sessionId) === record.ownerAgent
    && contextService(record.liveCtx, 'agents')?.get(record.sessionId) === record.ownerAgent
    && contextService(record.ctx, 'agents')?.get(record.sessionId) === record.ownerAgent
}
function ownerIsCurrent(record, currentContext = record.liveCtx) {
  return ownerIdentityIsCurrent(record, currentContext)
    && record.ownerAgent.session.header?.cwd === record.originalCwd
}
function requireReceiptOwner(record, ctx) {
  // A replay performs no device operation. Mutable cwd/policy must not hide an
  // already accepted receipt, but a replacement agent may not inherit it.
  if (!ownerIdentityIsCurrent(record, ctx)) throw androidError('Original Android owner agent is no longer current', 'android-owner-changed')
}
function requireOwner(record) {
  if (!ownerIsCurrent(record)) throw androidError('Original Android owner agent is no longer live', 'android-owner-changed')
}
function operations(runtime) {
  // Trusted host/test seam only, never populated from RPC input.
  return {
    createExecution: createAndroidExecution,
    prepare: pipeline.prepareAndroidTarget,
    deploy: pipeline.executeAndroidTask,
    observe: observeAndroidTarget,
    stop: stopAndroidTarget,
    ...runtime.androidLifecycleOperations,
  }
}
function reserveReceipt(ledger, sessionId, id, signature) {
  const key = JSON.stringify([sessionId, requestId(id)])
  const previous = ledger.receipts.get(key)
  if (previous) {
    if (previous.signature !== signature) throw androidError('Android requestId already identifies a different operation', 'android-request-conflict')
    return { receipt: previous, reused: true }
  }
  if (ledger.receipts.size >= 4096) throw androidError('Android request receipt history is full', 'android-request-limit')
  const receipt = { ...deferred(), signature }
  ledger.receipts.set(key, receipt)
  return { receipt, reused: false }
}
function setSlot(ledger, slot, runId) {
  if ((ledger.slots.get(slot) ?? null) === (runId ?? null)) return
  if (runId === undefined) ledger.slots.delete(slot)
  else ledger.slots.set(slot, runId)
  ledger.slotRevisions.set(slot, (ledger.slotRevisions.get(slot) ?? 0) + 1)
}
function snapshot(record, { includeOutput = true } = {}) {
  const status = record.phase === 'failed' ? 'failed' : record.phase === 'stopped' ? 'killed'
    : record.phase === 'exited' ? 'completed' : record.jobSettled ? 'failed' : 'running'
  return clone({
    runId: record.runId, ...(record.jobId ? { jobId: record.jobId } : {}),
    configId: record.configId, name: record.name, sessionId: record.sessionId, deviceSerial: record.deviceSerial,
    generation: record.generation, revision: record.revision, phase: record.phase, stage: record.stage,
    currentRunId: record.ledger.slots.get(record.slot) ?? null, slotRevision: record.ledger.slotRevisions.get(record.slot) ?? 0,
    status, ...(includeOutput ? { output: record.output } : {}), ...(record.cwd ? { cwd: record.cwd } : {}),
    ...(record.target ? { target: record.target } : {}),
    ...(record.error ? { error: record.error } : {}),
    ...(record.observedAt ? { observedAt: record.observedAt } : {}),
    ...(record.mutationUnknown ? { mutationUnknown: true } : {}),
  })
}
function update(record, patch) {
  Object.assign(record, patch)
  record.revision += 1
  record.handle?.updateProgress(record.phase + ': ' + record.stage)
}
function append(record, text) {
  record.output = (record.output + text).slice(-ANDROID_OUTPUT_BYTES)
  record.handle?.append(text)
}
function recordError(record, error) {
  return { ...pipeline.androidRunError(error), stage: record.stage, details: { stage: record.stage } }
}
function stopWatcher(record) {
  record.watchEpoch += 1
  if (record.watchTimer) clearTimeout(record.watchTimer)
  record.watchTimer = undefined
}
function release(record, preserveLease = false) {
  const { ledger } = record
  if (ledger.slots.get(record.slot) === record.runId) setSlot(ledger, record.slot, undefined)
  if (!preserveLease && record.leaseKey && ledger.leases.get(record.leaseKey) === record.runId) ledger.leases.delete(record.leaseKey)
}
function settleJob(record, status, detail) {
  if (record.jobSettled) return
  record.jobSettled = true
  record.done.resolve({ status, detail, result: record.output })
}
function finish(record, phase, error, { preserveLease = false } = {}) {
  stopWatcher(record)
  update(record, { phase, ...(error ? { error: recordError(record, error) } : { error: undefined }) })
  release(record, preserveLease)
  if (record.predecessor) recoverRerunClaim(record.predecessor, record)
  settleJob(record, phase === 'failed' ? 'failed' : phase === 'stopped' ? 'killed' : 'completed', 'Android App ' + phase)
}
function unknown(record, error, { settle = false } = {}) {
  update(record, { phase: 'unknown', error: recordError(record, error) })
  if (settle) { stopWatcher(record); settleJob(record, 'failed', record.error.message) }
}
function lease(record, serial, applicationId, predecessor) {
  const key = JSON.stringify([serial, applicationId]) // Deliberately spans Android users, sessions and configs.
  const occupant = record.ledger.leases.get(key)
  if (occupant && occupant !== record.runId && occupant !== predecessor?.runId) throw androidError('Android target is leased by another run', 'android-target-busy')
  record.ledger.leases.set(key, record.runId)
  record.leaseKey = key
}
function acceptTarget(record, target) {
  requireOwner(record)
  if (!target || target.serial !== record.deviceSerial || target.applicationId !== record.task.applicationId
    || target.sessionId !== record.sessionId || target.cwd !== record.cwd) throw androidError('Android target differs from immutable run snapshot', 'android-target-changed')
  if (record.target) {
    for (const key of ['serial', 'applicationId', 'userId', 'adbPath', 'cwd', 'sessionId', 'component']) {
      if (record.target[key] !== target[key]) throw androidError('Android fixed target changed: ' + key, 'android-target-changed')
    }
    if (record.target.uniqueUid !== null && record.target.uniqueUid !== target.uniqueUid) throw androidError('Android package UID changed', 'android-target-changed')
  }
  update(record, { target: Object.freeze({ ...target }) })
}
function newRecord(ctx, configId, deviceSerial, runtime, ledger, { predecessor } = {}) {
  const captured = borrow(ctx)
  const ownerAgent = requireAndroidAgent(captured, runtime.sessionId)
  const sessionId = ownerAgent.id
  const slot = JSON.stringify([sessionId, configId])
  if (!predecessor && ledger.slots.has(slot)) throw androidError('This session configuration already has an active Android run', 'android-run-busy')
  if (!getAndroidCapabilities(captured).run) throw androidError('Android execution unavailable', 'android-unavailable')
  const generation = (ledger.generations.get(slot) ?? 0) + 1
  const record = {
    ledger, ctx: captured, liveCtx: ctx, runtime, ops: operations(runtime), ownerAgent, sessionId, slot, configId, deviceSerial,
    runId: 'android-run-' + randomUUID(), generation, revision: 1, name: configId,
    phase: 'deploying', stage: predecessor ? 'stop' : 'preflight', output: '',
    originalCwd: ownerAgent.session.header?.cwd, cwd: ownerAgent.session.header?.cwd, controller: new AbortController(), done: deferred(), deployDone: deferred(),
    stopRequested: false, mutationUnknown: false, mutationOccurred: false, watchEpoch: 0, noPidCount: 0,
    predecessor,
  }
  ledger.runs.set(record.runId, record)
  setSlot(ledger, slot, record.runId)
  ledger.generations.set(slot, generation)
  return record
}
function startRegistryJob(record, work) {
  try {
    const jobId = record.ctx.jobs.start({
      kind: 'android', owner: record.sessionId, label: record.name, outputLimitBytes: ANDROID_OUTPUT_BYTES,
      run: handle => {
        if (record.ledger.jobs.has(handle.id)) throw androidError('Android job id collision', 'android-job-conflict')
        record.handle = handle
        // Reserve all ledger coordinates before the first resolver or process await.
        queueMicrotask(() => { void work().catch(error => {
          if (!record.ledger.closed && !finished(record.phase)) finish(record, 'failed', error)
          record.deployDone.resolve()
        }) })
        return { done: record.done.promise, cancel: reason => { void requestStop(record, reason).catch(() => {}) } }
      },
    })
    record.jobId = jobId
    record.ledger.jobs.set(jobId, record.runId)
    monitorCompletion(record)
  } catch (error) {
    finish(record, 'failed', error)
    record.deployDone.resolve()
    throw error
  }
}
function deploymentHooks(record) {
  return {
    ...record.runtime,
    isStopRequested: () => record.stopRequested || record.ledger.closed || !ownerIsCurrent(record),
    onStage: stage => { update(record, { stage: record.stopRequested ? 'stop' : stage }); append(record, '\n[' + stage + ']\n') },
    onTarget: target => acceptTarget(record, target),
    onMutationStart: ({ stage, target }) => {
      requireOwner(record)
      if (record.stopRequested || record.ledger.closed) throw androidError('Android stop requested', 'android-cancelled')
      acceptTarget(record, target)
      record.mutationInFlight = stage
    },
    onMutationSettled: ({ outcome, error, spawned }) => {
      if (spawned !== false) record.mutationOccurred = true
      record.mutationInFlight = undefined
      if (outcome === 'unknown') {
        record.mutationUnknown = true
        record.mutationError = error ?? androidError('Remote Android mutation completion is unknown', 'android-mutation-unknown')
      }
    },
    onResult: result => {
      append(record, (result.output ?? '') + '\n[exit code: ' + result.exitCode + ', signal: ' + result.signal + ']\n')
      if (result.sandbox) append(record, '[file policy: ' + result.sandbox.mode + ', enforcement: ' + (result.sandbox.enforcement ?? 'none') + ']\n')
    },
  }
}
function checkSavedTask(record, task, expectedUpdatedAt) {
  if (!task || task.type !== 'android') throw androidError('Saved Android configuration no longer exists', 'android-config-not-found')
  if (expectedUpdatedAt !== undefined && task.updatedAt !== expectedUpdatedAt) throw androidError('Android configuration changed since this request', 'android-config-conflict')
  pipeline.activityComponent(task)
  pipeline.androidGradleTask(task.gradleTask)
  return { ...task }
}
async function deploy(record, resolveTask, expectedUpdatedAt, reusedPrepared) {
  let timer
  try {
    requireOwner(record)
    if (record.stopRequested || record.ledger.closed) return
    record.task = checkSavedTask(record, await resolveTask(), expectedUpdatedAt)
    update(record, { name: record.task.name })
    if (record.stopRequested || record.ledger.closed) return
    requireOwner(record)
    lease(record, record.deviceSerial, record.task.applicationId)
    const timeoutMs = record.runtime.androidTimeoutMs ?? ANDROID_TIMEOUT_MS
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 86400000) throw androidError('Invalid Android deployment timeout')
    timer = setTimeout(() => record.controller.abort(androidError('Android deployment timed out', 'android-timeout')), timeoutMs)
    const hooks = deploymentHooks(record)
    if (reusedPrepared) {
      record.cwd = reusedPrepared.execution.cwd
      record.prepared = { ...reusedPrepared, execution: { ...reusedPrepared.execution, onResult: hooks.onResult } }
      acceptTarget(record, reusedPrepared.target)
    } else {
      const execution = await record.ops.createExecution(record.ctx, { sessionId: record.sessionId, deviceSerial: record.deviceSerial, signal: record.controller.signal }, hooks, record.task)
      if (execution.agent !== record.ownerAgent) throw androidError('Android owner changed during admission', 'android-owner-changed')
      record.cwd = execution.cwd
      record.prepared = await record.ops.prepare(record.ctx, record.task, { sessionId: record.sessionId, deviceSerial: record.deviceSerial, signal: record.controller.signal }, hooks)
      acceptTarget(record, record.prepared.target)
    }
    if (record.stopRequested || record.ledger.closed) return
    append(record, ANDROID_FILE_POLICY_NOTICE + '\n')
    const result = await record.ops.deploy(record.ctx, record.task, {
      sessionId: record.sessionId, deviceSerial: record.deviceSerial, signal: record.controller.signal, prepared: record.prepared,
    }, hooks)
    if (result?.target) acceptTarget(record, result.target)
    if (record.stopRequested || record.ledger.closed) return
    if (record.mutationUnknown) throw record.mutationError
    requireOwner(record)
    update(record, { stage: 'observe' })
    const attempts = 3
    let absent = 0
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const observed = await record.ops.observe({ ...record.prepared.execution, signal: new AbortController().signal, commandTimeoutMs: 2000 }, record.target)
      if (record.stopRequested || record.ledger.closed) return
      requireOwner(record)
      applyObservationTarget(record, observed)
      if (observed.state === 'running') {
        record.confirmedRunning = true
        update(record, { phase: 'running', stage: 'observe', error: undefined })
        return
      }
      if (observed.state !== 'exited') {
        unknown(record, androidError('App process observation unavailable after launch: ' + (observed.reason ?? observed.state), 'android-process-unconfirmed'))
        return
      }
      absent += 1
      if (attempt + 1 < attempts) await delay(record.runtime.androidStartupPollMs ?? 500, undefined, { signal: record.controller.signal })
    }
    if (absent === attempts) finish(record, 'failed', androidError('App exited during startup grace', 'android-startup-exited'))
  } catch (error) {
    if (record.controller.signal.reason?.code === 'android-timeout') error = record.controller.signal.reason
    if (record.mutationInFlight) record.mutationUnknown = true
    if (!record.stopRequested && !record.ledger.closed) {
      if (record.mutationUnknown || record.mutationOccurred) unknown(record, error, { settle: record.mutationUnknown })
      else finish(record, 'failed', error)
    }
  } finally {
    if (timer) clearTimeout(timer) // The 10-minute deadline NEVER bounds App running time.
    record.deployDone.resolve()
    if (!record.stopRequested && !record.ledger.closed && !record.mutationUnknown && ['running', 'unknown'].includes(record.phase)) scheduleWatch(record)
  }
}
function applyObservationTarget(record, observed) {
  if (observed.target) acceptTarget(record, observed.target)
  update(record, { observedAt: new Date().toISOString() })
}
function scheduleWatch(record) {
  if (record.watchTimer || record.watchActive || record.stopRequested || record.ledger.closed || record.mutationUnknown || finished(record.phase)) return
  const interval = record.runtime.androidWatchIntervalMs ?? 2000
  record.watchTimer = setTimeout(() => {
    record.watchTimer = undefined
    void watch(record)
  }, Math.max(1, interval))
  record.watchTimer.unref?.()
}
async function watch(record) {
  if (record.watchActive || record.stopRequested || record.ledger.closed) return
  const epoch = record.watchEpoch
  record.watchActive = true
  try {
    requireOwner(record)
    const observed = await record.ops.observe({ ...record.prepared.execution, signal: new AbortController().signal, commandTimeoutMs: 2000 }, record.target)
    if (epoch !== record.watchEpoch || record.stopRequested || record.ledger.closed) return
    requireOwner(record)
    applyObservationTarget(record, observed)
    if (observed.state === 'running') {
      record.noPidCount = 0
      record.confirmedRunning = true
      update(record, { phase: 'running', stage: 'observe', error: undefined })
    } else if (observed.state === 'exited') {
      record.noPidCount += 1
      if (record.noPidCount >= 2) {
        if (record.confirmedRunning) finish(record, 'exited')
        else finish(record, 'failed', androidError('App exited before any process was confirmed', 'android-startup-exited'))
      }
    } else {
      record.noPidCount = 0
      unknown(record, androidError(observed.reason ?? 'Android process observation unavailable', 'android-observation-unknown'))
    }
  } catch (error) {
    if (epoch !== record.watchEpoch || record.stopRequested || record.ledger.closed) return
    record.noPidCount = 0
    unknown(record, error, { settle: !ownerIsCurrent(record) })
  } finally {
    record.watchActive = false
    if (ownerIsCurrent(record)) scheduleWatch(record)
  }
}
function requestStop(record, reason = 'Android App stop requested', { preserveLease = false } = {}) {
  if (finished(record.phase)) return Promise.resolve(record)
  if (!ownerIsCurrent(record)) {
    record.stopRequested = true
    record.controller.abort(androidError('Original Android owner unavailable', 'android-owner-changed'))
    unknown(record, androidError('Original Android owner unavailable; remote App state unknown', 'android-owner-changed'), { settle: true })
    return Promise.resolve(record)
  }
  if (record.stopPromise && record.phase === 'stopping') return record.stopPromise
  record.stopRequested = true // Synchronous latch before deploy/observe can advance.
  stopWatcher(record)
  update(record, { phase: 'stopping', stage: 'stop' })
  record.controller.abort(androidError(String(reason), 'android-cancelled'))
  const promise = Promise.resolve().then(async () => {
    if (!ownerIsCurrent(record)) {
      unknown(record, androidError('Original Android owner is unavailable; App state unknown', 'android-owner-changed'), { settle: true })
      return record
    }
    await record.deployDone.promise // NOT lifecycle done: avoids stop/deploy self-deadlock.
    if (record.ledger.closed) return record
    try {
      requireOwner(record)
      if (!record.mutationOccurred && !record.mutationUnknown) {
        finish(record, 'stopped', undefined, { preserveLease })
        return record
      }
      if (!record.prepared || !record.target) {
        if (record.mutationOccurred) throw androidError('Android target unavailable after remote mutation', 'android-stop-unknown')
        finish(record, 'stopped', undefined, { preserveLease })
        return record
      }
      const observed = await record.ops.stop({ ...record.prepared.execution, signal: new AbortController().signal, commandTimeoutMs: 2000 }, record.target)
      if (record.ledger.closed) return record
      requireOwner(record)
      applyObservationTarget(record, observed)
      // A local timeout cannot rule out a remote command arriving AFTER force-stop.
      if (record.mutationUnknown) throw androidError('Remote mutation completion remains unknown; target lease retained', 'android-mutation-unknown')
      if (observed.state !== 'exited') throw androidError(observed.reason ?? 'Android App stop was not verified', 'android-stop-unknown')
      finish(record, 'stopped', undefined, { preserveLease })
    } catch (error) {
      unknown(record, error, { settle: true })
    }
    return record
  })
  record.stopPromise = promise
  void promise.finally(() => { if (record.stopPromise === promise) record.stopPromise = undefined }).catch(() => {})
  return promise
}
function findRun(ctx, input, runtime, control = false) {
  requireAndroidAgent(ctx, required(input.sessionId, 'sessionId'))
  const ledger = ledgerOf(runtime)
  const runId = input.runId ?? ledger.jobs.get(input.jobId)
  const record = ledger.runs.get(runId)
  if (!record || record.sessionId !== input.sessionId) throw androidError('Android run not found for this session', 'android-job-not-found')
  if (control) {
    requireOwner(record)
    if (!ownerIsCurrent(record, ctx)) throw androidError('Original Android owner agent is no longer current', 'android-owner-changed')
  }
  return record
}

export async function startAndroidJob(ctx, taskOrResolver, input = {}, runtime = {}) {
  const ledger = ledgerOf(runtime)
  const sessionId = required(input.sessionId, 'sessionId')
  requireAndroidAgent(ctx, sessionId)
  const configId = required(input.id ?? input.configId ?? taskOrResolver?.id, 'configId')
  const deviceSerial = requireDeviceSerial(input.deviceSerial)
  const signature = JSON.stringify(['start', configId, deviceSerial, input.expectedUpdatedAt ?? null])
  const { receipt, reused } = reserveReceipt(ledger, sessionId, input.requestId, signature)
  if (reused) return clone(await receipt.promise)
  try {
    open(ledger)
    const record = newRecord(ctx, configId, deviceSerial, { ...runtime, sessionId }, ledger)
    const resolveTask = typeof taskOrResolver === 'function' ? taskOrResolver : () => taskOrResolver
    startRegistryJob(record, () => deploy(record, resolveTask, input.expectedUpdatedAt))
    receipt.resolve(snapshot(record))
  } catch (error) { receipt.reject(error) }
  return clone(await receipt.promise)
}

export async function stopAndroidRun(ctx, input = {}, runtime = {}) {
  const record = findRun(ctx, input, runtime)
  requireReceiptOwner(record, ctx)
  const { receipt, reused } = reserveReceipt(record.ledger, record.sessionId, input.requestId, JSON.stringify(['stop', record.runId]))
  if (!reused) {
    try {
      findRun(ctx, input, runtime, true)
      open(record.ledger)
      void requestStop(record).catch(() => {})
      receipt.resolve({ accepted: true, run: snapshot(record) })
    } catch (error) { receipt.reject(error) }
  }
  return clone(await receipt.promise)
}

export async function rerunAndroidRun(ctx, input = {}, runtime = {}) {
  const old = findRun(ctx, input, runtime)
  requireReceiptOwner(old, ctx)
  const { receipt, reused } = reserveReceipt(old.ledger, old.sessionId, input.requestId, JSON.stringify(['rerun', old.runId, input.expectedUpdatedAt ?? null]))
  if (reused) return clone(await receipt.promise)
  let next
  try {
    findRun(ctx, input, runtime, true)
    open(old.ledger)
    if (old.rerunClaim || old.mutationUnknown || old.phase === 'unknown' || old.phase === 'stopping') throw androidError('Android rerun is busy or target state is unknown', 'android-rerun-conflict')
    if (!old.prepared || !old.target) throw androidError('Android rerun requires a fixed prepared target', 'android-rerun-conflict')
    if (typeof runtime.resolveConfig !== 'function') throw androidError('Android rerun configuration resolver unavailable')
    const current = old.ledger.slots.get(old.slot)
    if (current && current !== old.runId) throw androidError('A newer Android generation occupies this configuration', 'android-rerun-conflict')
    const record = newRecord(ctx, old.configId, old.deviceSerial, { ...runtime, sessionId: old.sessionId }, old.ledger, { predecessor: old })
    next = record
    old.rerunClaim = record.runId
    startRegistryJob(record, async () => {
      try {
        const task = checkSavedTask(record, await runtime.resolveConfig(old.configId), input.expectedUpdatedAt)
        requireOwner(old)
        if (record.stopRequested || record.ledger.closed) return
        if (task.applicationId !== old.target.applicationId) throw androidError('Rerun cannot change Android package', 'android-target-changed')
        const execution = await record.ops.createExecution(record.ctx, { sessionId: record.sessionId, deviceSerial: record.deviceSerial, signal: record.controller.signal }, runtime, task)
        if (execution.agent !== old.ownerAgent || execution.cwd !== old.cwd) throw androidError('Rerun cannot change owner or cwd', 'android-target-changed')
        const held = old.ledger.leases.get(old.leaseKey)
        if (held && held !== old.runId) throw androidError('Android target was leased by another run', 'android-target-busy')
        await requestStop(old, 'Android rerun requested', { preserveLease: true })
        const safelyFailed = old.phase === 'failed' && !old.mutationUnknown
          && (!old.mutationOccurred || old.error?.code === 'android-startup-exited')
        if (old.phase !== 'stopped' && old.phase !== 'exited' && !safelyFailed) throw androidError('Previous Android App stop was not verified', 'android-rerun-stop-unknown')
        if (record.stopRequested || record.ledger.closed) return
        lease(record, old.target.serial, old.target.applicationId, old)
        const prepared = {
          execution: { ...old.prepared.execution, signal: record.controller.signal },
          target: Object.freeze({ ...old.target, component: pipeline.activityComponent(task) }),
        }
        await deploy(record, () => task, input.expectedUpdatedAt, prepared)
      } catch (error) {
        if (!record.ledger.closed) finish(record, 'failed', error)
      } finally {
        record.deployDone.resolve()
        recoverRerunClaim(old, record)
        if (record.stopRequested && !record.mutationOccurred && old.phase === 'stopped' && old.ledger.leases.get(old.leaseKey) === old.runId) old.ledger.leases.delete(old.leaseKey)
      }
    })
    receipt.resolve({ accepted: true, run: snapshot(record) })
  } catch (error) {
    if (next) recoverRerunClaim(old, next)
    receipt.reject(error)
  }
  return clone(await receipt.promise)
}

function recoverRerunClaim(old, next) {
  if (!finished(next.phase) || next.mutationOccurred || next.mutationUnknown) return
  const occupant = old.ledger.slots.get(old.slot)
  if (occupant && occupant !== next.runId && occupant !== old.runId) return
  if (!finished(old.phase)) setSlot(old.ledger, old.slot, old.runId)
  if (old.rerunClaim === next.runId) old.rerunClaim = undefined
}

export function getAndroidJob(ctx, input = {}, runtime = {}) {
  return snapshot(findRun(ctx, input, runtime)) // Job registry terminal status NEVER overwrites App phase.
}
export function listAndroidRuns(ctx, { sessionId } = {}, runtime = {}) {
  requireAndroidAgent(ctx, required(sessionId, 'sessionId'))
  const active = []
  const latestTerminal = new Map()
  for (const record of ledgerOf(runtime).runs.values()) {
    if (record.sessionId !== sessionId) continue
    if (!finished(record.phase)) active.push(record)
    else {
      const previous = latestTerminal.get(record.configId)
      if (!previous || record.generation > previous.generation) latestTerminal.set(record.configId, record)
    }
  }
  // Polling is a status projection, not a log download or an unbounded history API.
  // Keep rollback's older active App alongside the newest failed rerun receipt.
  return { runs: [...active, ...latestTerminal.values()].map(record => snapshot(record, { includeOutput: false })) }
}
export async function cancelAndroidJob(ctx, input = {}, runtime = {}) {
  const record = findRun(ctx, input, runtime)
  return stopAndroidRun(ctx, { sessionId: record.sessionId, runId: record.runId, requestId: input.requestId ?? 'legacy-stop:' + record.runId }, runtime)
}

/** Actual host unload only. Never force-stop a device or wait indefinitely on a resolver. */
export async function disposeAndroidLifecycle(runtime = {}) {
  const ledger = ledgerOf(runtime)
  if (ledger.closed) return
  ledger.closed = true
  for (const record of ledger.runs.values()) {
    stopWatcher(record)
    record.controller.abort(androidError('Android lifecycle host unloaded', 'android-host-unloaded'))
    if (!finished(record.phase)) {
      unknown(record, androidError('Host unloaded; App state is unmanaged', 'android-host-unloaded'), { settle: true })
    }
  }
}

/** Keep the registry settlement awaited so its default tool notification is suppressed.
 * Android Run is a manual IDE action: never followup/inject the owning conversation.
 * Register immediately after jobs.start, even when config resolution later fails.
 */
function monitorCompletion(record) {
  const { ctx, sessionId, jobId } = record
  void (async () => {
    try {
      let view = await ctx.jobs.wait(jobId, 86400000, sessionId)
      while (!['completed', 'failed', 'killed'].includes(view.status)) view = await ctx.jobs.wait(jobId, 86400000, sessionId)
    } catch (error) { ctx.logger?.warn?.('Android completion observer failed: ' + String(error)) }
  })()
}
