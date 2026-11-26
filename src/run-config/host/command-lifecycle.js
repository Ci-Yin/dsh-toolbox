/** Unified command runs. The legacy task-runner run route deliberately stays independent. */
import { randomUUID } from 'node:crypto'
import { configGroupKey, parseConfigId } from '../shared/config-view.js'
import { service } from './ownership.js'
import { canonicalizeWorkspacePath } from './tasks.js'
import { runCommandTask } from './command.js'

const ledgers = new WeakMap()
const terminal = phase => ['exited', 'stopped', 'failed'].includes(phase)
const jobTerminal = status => ['completed', 'killed', 'failed'].includes(status)
const clone = value => structuredClone(value)
const error = (code, message) => Object.assign(new Error(message), { code })
const deferred = () => {
  let resolve
  let reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  void promise.catch(() => {})
  return { promise, resolve, reject }
}

/** Owned by the installer, not by a transient RPC/service scope. */
export function createCommandJobLedger() {
  const key = Object.freeze({})
  ledgers.set(key, { runs: new Map(), jobs: new Map(), receipts: new Map(), slots: new Map(), generations: new Map(), slotRevisions: new Map(), closed: false })
  return key
}
function ledgerOf(runtime) {
  const ledger = ledgers.get(runtime?.commandJobLedger)
  if (!ledger) throw error('command-unavailable', 'Command lifecycle is unavailable')
  return ledger
}
function required(value, name, max = 1024) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw error('command-invalid-request', name + ' is required')
  return value
}
function owner(ctx, sessionId) {
  const agent = service(ctx, 'agents')?.get(required(sessionId, 'sessionId'))
  if (!agent) throw error('command-owner-changed', 'A live command session is required')
  return agent
}
function currentOwner(record, ctx = record.liveCtx, checkCwd = false) {
  if (owner(ctx, record.sessionId) !== record.ownerAgent || owner(record.captured, record.sessionId) !== record.ownerAgent
    || (checkCwd && record.ownerAgent.session?.header?.cwd !== record.originalCwd)) {
    throw error('command-owner-changed', 'The original command owner or workspace changed')
  }
}
function open(ledger) {
  if (ledger.closed) throw error('command-unavailable', 'Command lifecycle host is closed')
}
function reserve(ledger, agent, requestId, signature) {
  required(requestId, 'requestId', 200)
  const key = JSON.stringify([agent.id, requestId])
  const existing = ledger.receipts.get(key)
  if (existing) {
    if (existing.agent !== agent) throw error('command-owner-changed', 'The command receipt belongs to a previous session owner')
    if (existing.signature !== signature) throw error('command-request-conflict', 'requestId already identifies another command operation')
    return { receipt: existing, reused: true }
  }
  if (ledger.receipts.size >= 4096) throw error('command-request-limit', 'Command request history is full; restart the host after jobs finish')
  const receipt = { ...deferred(), agent, signature }
  ledger.receipts.set(key, receipt)
  return { receipt, reused: false }
}
function setSlot(ledger, slot, runId) {
  if ((ledger.slots.get(slot) ?? null) === (runId ?? null)) return
  if (runId === undefined) ledger.slots.delete(slot)
  else ledger.slots.set(slot, runId)
  ledger.slotRevisions.set(slot, (ledger.slotRevisions.get(slot) ?? 0) + 1)
}
function update(record, patch) {
  if (Object.entries(patch).every(([key, value]) => record[key] === value)) return
  Object.assign(record, patch)
  record.revision += 1
}
function snapshot(record) {
  return clone({
    type: 'command', runId: record.runId, ...(record.jobId ? { jobId: record.jobId } : {}),
    configId: record.configId, sessionId: record.sessionId, name: record.name,
    generation: record.generation, revision: record.revision,
    currentRunId: record.ledger.slots.get(record.slot) ?? null,
    slotRevision: record.ledger.slotRevisions.get(record.slot) ?? 0,
    phase: record.phase, stage: record.stage, status: record.status,
    ...(record.cwd ? { cwd: record.cwd } : {}),
    ...(record.detail ? { detail: record.detail } : {}),
    ...(record.error ? { error: record.error } : {}),
  })
}
function finish(record, phase, failure) {
  if (terminal(record.phase)) return
  update(record, { phase, stage: 'command', status: phase === 'exited' ? 'completed' : phase === 'stopped' ? 'killed' : 'failed',
    error: failure ? { code: failure.code ?? 'command-failed', message: failure.message ?? String(failure) } : undefined })
  if (record.ledger.slots.get(record.slot) === record.runId) setSlot(record.ledger, record.slot, undefined)
  const old = record.predecessor
  if (old && !record.jobId) {
    const occupied = record.ledger.slots.get(record.slot)
    if (!occupied && !terminal(old.phase)) setSlot(record.ledger, record.slot, old.runId)
    if (old.rerunClaim === record.runId) old.rerunClaim = undefined
  }
  record.settled.resolve(record)
}
function unknown(record, failure) {
  if (terminal(record.phase)) return
  update(record, { phase: 'unknown', error: { code: failure.code ?? 'command-observation-unknown', message: failure.message ?? String(failure) } })
}
function applyJob(record, job) {
  if (!job || job.id !== record.jobId || !['running', 'stopping', 'completed', 'killed', 'failed'].includes(job.status)) {
    throw error('command-observation-unknown', 'Command job state is unavailable')
  }
  if (terminal(record.phase)) return
  update(record, { status: job.status, detail: job.detail })
  if (jobTerminal(job.status)) finish(record, job.status === 'completed' ? 'exited' : job.status === 'killed' ? 'stopped' : 'failed')
  else update(record, { phase: record.stopRequested || job.status === 'stopping' ? 'stopping' : 'running', error: undefined })
}
function observe(record) {
  if (!record.jobId || terminal(record.phase) || record.ledger.closed) return
  try { applyJob(record, record.jobs.get(record.jobId, record.sessionId)) } catch (failure) { unknown(record, failure) }
}
function monitor(record) {
  void (async () => {
    try {
      while (!record.ledger.closed && !terminal(record.phase)) {
        const job = await record.jobs.wait(record.jobId, 86400000, record.sessionId, record.observer.signal)
        if (record.ledger.closed) return
        applyJob(record, job)
      }
    } catch (failure) {
      if (!record.ledger.closed) unknown(record, failure)
    }
  })()
}
function newRecord(ctx, configId, runtime, ledger, agent, predecessor) {
  const slot = JSON.stringify([agent.id, configId])
  if (!predecessor && ledger.slots.has(slot)) throw error('command-run-busy', 'This session configuration already has an active command run')
  const jobs = service(ctx, 'jobs')
  if (!['start', 'get', 'wait', 'kill'].every(name => typeof jobs?.[name] === 'function')) throw error('command-unavailable', 'Command job control is unavailable')
  const captured = Object.fromEntries(['agents', 'jobs', 'shell', 'sandboxPolicy'].map(name => [name, service(ctx, name)]))
  captured.get = name => captured[name]
  captured.logger = ctx.logger
  const originalCwd = agent.session?.header?.cwd
  required(originalCwd, 'session workspace')
  const generation = (ledger.generations.get(slot) ?? 0) + 1
  const record = {
    ledger, liveCtx: ctx, captured, jobs, runtime, ownerAgent: agent, sessionId: agent.id, originalCwd,
    slot, configId, name: configId, runId: 'command-run-' + randomUUID(), generation, revision: 1,
    phase: 'starting', stage: predecessor ? 'stop' : 'command', status: 'running', predecessor,
    stopRequested: false, observer: new AbortController(), settled: deferred(),
  }
  ledger.runs.set(record.runId, record)
  ledger.generations.set(slot, generation)
  setSlot(ledger, slot, record.runId)
  return record
}
async function savedTask(record, resolveTask, expectedUpdatedAt) {
  currentOwner(record, record.liveCtx, true)
  const task = await resolveTask()
  if (!task || task.type !== 'command') throw error('command-config-not-found', 'Saved command configuration no longer exists')
  if (expectedUpdatedAt !== undefined && task.updatedAt !== expectedUpdatedAt) throw error('command-config-conflict', 'Command configuration changed since this request')
  const cwd = await canonicalizeWorkspacePath(record.originalCwd)
  if (task.scope === 'workspace' && configGroupKey(task) !== configGroupKey({ scope: 'workspace', workspacePath: cwd })) {
    throw error('command-workspace-mismatch', 'Command configuration belongs to another workspace')
  }
  currentOwner(record, record.liveCtx, true)
  update(record, { name: task.name, cwd })
  return { ...task }
}
function launch(record, task) {
  open(record.ledger)
  if (record.runtime.commandCanStart && !record.runtime.commandCanStart()) throw error('command-unavailable', 'Command lifecycle execution is unavailable')
  currentOwner(record, record.liveCtx, true)
  if (record.stopRequested || terminal(record.phase)) return
  const jobId = runCommandTask(record.captured, task, record.ownerAgent, record.cwd, record.runtime)
  record.jobId = jobId
  record.ledger.jobs.set(jobId, record.runId)
  update(record, { phase: 'running', stage: 'command' })
  monitor(record)
}
function find(ctx, input, runtime) {
  const agent = owner(ctx, input.sessionId)
  const ledger = ledgerOf(runtime)
  const id = input.runId ?? ledger.jobs.get(input.jobId)
  const record = ledger.runs.get(id)
  if (!record || record.sessionId !== agent.id) throw error('command-run-not-found', 'Command run not found for this session')
  currentOwner(record, ctx)
  return record
}
function requestStop(record) {
  currentOwner(record)
  observe(record)
  if (terminal(record.phase)) return
  if (record.stopRequested && record.phase === 'stopping') return
  record.stopRequested = true
  if (!record.jobId) { finish(record, 'stopped'); return }
  update(record, { phase: 'stopping', stage: 'stop' })
  try {
    record.jobs.kill(record.jobId, record.sessionId, 'Run configuration stop requested')
    observe(record)
  } catch (failure) {
    unknown(record, failure)
    throw failure
  }
}

export function isCommandRun(input, runtime = {}) {
  const ledger = ledgers.get(runtime.commandJobLedger)
  return typeof input.runId === 'string' && input.runId.startsWith('command-run-')
    || Boolean(input.jobId && ledger?.jobs.has(input.jobId))
}

export async function startCommandRun(ctx, resolveTask, input = {}, runtime = {}) {
  const ledger = ledgerOf(runtime)
  const agent = owner(ctx, input.sessionId)
  const configId = required(input.id, 'configId')
  if (parseConfigId(configId).source !== 'task') throw error('command-invalid-request', 'Expected a task configuration')
  const { receipt, reused } = reserve(ledger, agent, input.requestId, JSON.stringify(['start', configId, input.expectedUpdatedAt ?? null]))
  if (!reused) {
    let record
    try {
      open(ledger)
      if (runtime.commandCanStart && !runtime.commandCanStart()) throw error('command-unavailable', 'Command lifecycle execution is unavailable')
      record = newRecord(ctx, configId, runtime, ledger, agent)
      const task = await savedTask(record, resolveTask, input.expectedUpdatedAt)
      if (record.stopRequested || terminal(record.phase)) receipt.resolve(snapshot(record))
      else { launch(record, task); receipt.resolve(snapshot(record)) }
    } catch (failure) {
      if (record) finish(record, 'failed', failure)
      receipt.reject(failure)
    }
  }
  return clone(await receipt.promise)
}
export function getCommandRun(ctx, input = {}, runtime = {}) {
  const record = find(ctx, input, runtime)
  observe(record)
  return snapshot(record)
}
export function listCommandRuns(ctx, { sessionId } = {}, runtime = {}) {
  const agent = owner(ctx, sessionId)
  const active = []
  const latestTerminal = new Map()
  for (const record of ledgerOf(runtime).runs.values()) {
    if (record.sessionId !== sessionId || record.ownerAgent !== agent) continue
    observe(record)
    if (!terminal(record.phase)) active.push(record)
    else if ((latestTerminal.get(record.configId)?.generation ?? -1) < record.generation) latestTerminal.set(record.configId, record)
  }
  return { runs: [...active, ...latestTerminal.values()].map(snapshot) }
}
export async function stopCommandRun(ctx, input = {}, runtime = {}) {
  const record = find(ctx, input, runtime)
  const { receipt, reused } = reserve(record.ledger, record.ownerAgent, input.requestId, JSON.stringify(['stop', record.runId]))
  if (!reused) {
    try { open(record.ledger); requestStop(record); receipt.resolve({ accepted: true, run: snapshot(record) }) }
    catch (failure) { receipt.reject(failure) }
  }
  return clone(await receipt.promise)
}
export async function rerunCommandRun(ctx, input = {}, runtime = {}) {
  const old = find(ctx, input, runtime)
  const { receipt, reused } = reserve(old.ledger, old.ownerAgent, input.requestId, JSON.stringify(['rerun', old.runId, input.expectedUpdatedAt ?? null]))
  if (reused) return clone(await receipt.promise)
  let next
  try {
    open(old.ledger)
    currentOwner(old, ctx, true)
    observe(old)
    const current = old.ledger.slots.get(old.slot)
    if (old.rerunClaim || current && current !== old.runId || ['starting', 'stopping', 'unknown'].includes(old.phase)) {
      throw error('command-rerun-conflict', 'The command run is superseded, busy or unconfirmed')
    }
    if (typeof runtime.resolveConfig !== 'function') throw error('command-unavailable', 'Command configuration resolver is unavailable')
    next = newRecord(ctx, old.configId, runtime, old.ledger, old.ownerAgent, old)
    old.rerunClaim = next.runId
    // Claim the next generation before returning. Its shell may only start
    // after the predecessor is confirmed terminal by the job registry.
    void (async () => {
      try {
        const task = await savedTask(next, () => runtime.resolveConfig(old.configId), input.expectedUpdatedAt)
        if (next.stopRequested || next.ledger.closed) return
        requestStop(old)
        await old.settled.promise
        if (next.stopRequested || next.ledger.closed) return
        launch(next, task)
      } catch (failure) { finish(next, 'failed', failure) }
    })()
    receipt.resolve({ accepted: true, run: snapshot(next) })
  } catch (failure) {
    if (next) finish(next, 'failed', failure)
    receipt.reject(failure)
  }
  return clone(await receipt.promise)
}
export async function cancelCommandRun(ctx, input = {}, runtime = {}) {
  const record = find(ctx, input, runtime)
  return stopCommandRun(ctx, { sessionId: record.sessionId, runId: record.runId, requestId: input.requestId ?? 'legacy-stop:' + record.runId }, runtime)
}

/** Unload stops observation/preparation, never kills an already admitted user job. */
export function disposeCommandLifecycle(runtime = {}) {
  const ledger = ledgerOf(runtime)
  ledger.closed = true
  for (const record of ledger.runs.values()) {
    record.observer.abort()
    if (terminal(record.phase)) continue
    const failure = error('command-host-unloaded', 'Command lifecycle host unloaded; job may still be running')
    if (!record.jobId) finish(record, 'failed', failure)
    else unknown(record, failure)
    // Release local rerun waiters; their closed guard prevents any new launch.
    record.settled.resolve(record)
  }
}
