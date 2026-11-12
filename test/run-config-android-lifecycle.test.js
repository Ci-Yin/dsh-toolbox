import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as turn, setTimeout as delay } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { fixture as processFixture } from './run-config-android-process-fixture.test.js'
import { createAndroidJobLedger, startAndroidJob, getAndroidJob, stopAndroidRun, rerunAndroidRun, listAndroidRuns, disposeAndroidLifecycle } from '../src/run-config/host/android/job.js'

function deferred() { let resolve; let reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
const input = { id: 'android:config', sessionId: 's1', deviceSerial: 'EXACT', requestId: 'start-1' }
async function until(predicate) {
  const end = Date.now() + 1500
  while (!predicate()) { if (Date.now() > end) assert.fail('condition did not settle'); await turn() }
}
function fixture(t, options = {}) {
  const agent = { id: 's1', session: { header: { cwd: tmpdir() } } }
  const agent2 = { id: 's2', session: { header: { cwd: tmpdir() } } }
  const agents = new Map([['s1', agent], ['s2', agent2]])
  const jobs = new Map()
  const events = []
  const f = { agent, agents, jobs, events, observations: [], stops: [], deploys: [], resolutions: 0, mode: 'running', defaultNotices: 0 }
  f.task = { id: 'config', type: 'android', scope: 'global', name: 'Saved App', updatedAt: 'v1', gradleTask: ':app:assembleBeta', apkPath: 'app.apk', applicationId: 'org.example.app', launchActivity: '.Main' }
  let seq = 0
  const services = {
    agents: { get: id => agents.get(id) },
    subprocess: { resolveExecutable() {}, spawn() { assert.fail('Lifecycle tests never execute subprocesses') } },
    sandbox: { confine() {} }, sandboxPolicy: { resolve() {} },
    jobs: {
      start(spec) {
        const id = 'android-' + ++seq
        const row = { id, kind: spec.kind, status: 'running', owner: spec.owner, waiters: new Set() }
        const hooks = spec.run({ id, append() {}, updateProgress(line) { events.push(line) } })
        assert.equal(typeof hooks.then, 'undefined')
        jobs.set(id, row)
        row.hooks = hooks
        row.done = hooks.done.then(outcome => { row.awaited = row.waiters.size > 0; if (!row.awaited) f.defaultNotices++; Object.assign(row, outcome); return outcome })
        return id
      },
      get(id, owner) { const row = jobs.get(id); assert.equal(row.owner, owner); return { ...row } },
      async wait(id, _timeout, owner) {
        const row = jobs.get(id); assert.equal(row.owner, owner)
        const waiter = {}; row.waiters.add(waiter); events.push('wait')
        try { await row.done; return { ...row } } finally { row.waiters.delete(waiter) }
      },
      kill(id, owner, reason) { const row = jobs.get(id); assert.equal(row.owner, owner); row.hooks.cancel(reason); row.status = 'stopping' },
    },
  }
  f.ctx = { get: key => new Proxy(services[key], {}) }
  f.services = services
  f.runtime = {
    androidJobLedger: createAndroidJobLedger(), androidWatchIntervalMs: options.watchInterval ?? 1000000,
    androidTimeoutMs: options.timeout ?? 1000,
    resolveConfig: async id => { f.resolutions += 1; assert.equal(id, input.id); return options.resolve ? options.resolve(f) : f.task },
    androidLifecycleOperations: {
      async createExecution(ctx, req) {
        const owner = agents.get(req.sessionId)
        return { ctx, agent: owner, sessionId: req.sessionId, cwd: owner.session.header.cwd, signal: req.signal }
      },
      async prepare(ctx, task, req, hooks) {
        const owner = agents.get(req.sessionId)
        const execution = { ctx, agent: owner, sessionId: req.sessionId, cwd: owner.session.header.cwd, signal: req.signal }
        const target = { sessionId: req.sessionId, cwd: execution.cwd, serial: req.deviceSerial, adbPath: tmpdir() + '/adb.exe', userId: 10, applicationId: task.applicationId, component: task.applicationId + '/' + task.applicationId + task.launchActivity, uniqueUid: 1012345 }
        await hooks.onTarget(target)
        if (options.prepare) await options.prepare(f, req, hooks)
        return { execution, target }
      },
      async deploy(ctx, task, req, hooks) {
        f.deploys.push({ task, req }); events.push('deploy')
        if (options.deploy) return options.deploy(f, req, hooks)
        await hooks.onStage('build')
        await hooks.onMutationStart({ stage: 'install', target: req.prepared.target })
        await hooks.onMutationSettled({ stage: 'install', outcome: 'confirmed', spawned: true })
        await hooks.onStage('launch')
        await hooks.onMutationStart({ stage: 'launch', target: req.prepared.target })
        await hooks.onMutationSettled({ stage: 'launch', outcome: 'confirmed', spawned: true })
        return { target: req.prepared.target }
      },
      async observe(execution, target) {
        f.observations.push({ execution, target }); events.push('observe')
        return options.observe ? options.observe(f, execution, target) : { state: f.mode, target, processes: f.mode === 'running' ? [{ pid: 1, uid: target.uniqueUid }] : [] }
      },
      async stop(execution, target) {
        assert.equal(execution.signal.aborted, false)
        f.stops.push({ execution, target }); events.push('force-stop')
        return options.stop ? options.stop(f, execution, target) : { state: 'exited', target, processes: [] }
      },
    },
  }
  t.after(async () => { await disposeAndroidLifecycle(f.runtime) })
  f.start = (patch = {}) => startAndroidJob(f.ctx, () => f.runtime.resolveConfig(input.id), { ...input, ...patch }, { ...f.runtime })
  f.get = run => getAndroidJob(f.ctx, { sessionId: run.sessionId, runId: run.runId }, { ...f.runtime })
  f.phase = (run, phase) => until(() => f.get(run).phase === phase)
  f.stop = (run, id = 'stop-1') => stopAndroidRun(f.ctx, { sessionId: run.sessionId, runId: run.runId, requestId: id }, { ...f.runtime })
  return f
}

test('start receipt is reserved before resolver and remains identical after edits/deletion', async t => {
  const resolveGate = deferred()
  const f = fixture(t, { resolve: () => resolveGate.promise })
  const started = await f.start()
  assert.equal(started.phase, 'deploying')
  assert.ok(started.jobId && started.runId)
  assert.equal(f.resolutions, 1)
  const duplicate = await f.start()
  assert.deepEqual(duplicate, started)
  assert.equal(f.resolutions, 1)
  f.task = undefined
  resolveGate.resolve(undefined)
  await f.phase(started, 'failed')
  assert.deepEqual(await f.start(), started)
  assert.equal(f.resolutions, 1)
  assert.equal(f.deploys.length, 0)
})

test('running App retains long job past deployment deadline until two complete absences', async t => {
  const f = fixture(t, { watchInterval: 2, timeout: 20 })
  const run = await f.start()
  await f.phase(run, 'running')
  await delay(40)
  assert.equal(f.get(run).phase, 'running')
  assert.equal(f.jobs.get(run.jobId).status, 'running')
  const before = f.observations.length
  f.mode = 'exited'
  await f.phase(run, 'exited')
  assert.ok(f.observations.length >= before + 2)
  await f.jobs.get(run.jobId).done
  assert.equal(f.jobs.get(run.jobId).status, 'completed')
})

test('slot and target leases reject concurrent requests across configs sessions and Android users', async t => {
  const hold = deferred()
  const f = fixture(t, { prepare: () => hold.promise })
  const run = await f.start()
  await until(() => f.get(run).target)
  await assert.rejects(f.start({ requestId: 'start-same-slot' }), /active Android run/)
  const other = await startAndroidJob(f.ctx, () => f.task, { ...input, id: 'android:other', sessionId: 's2', requestId: 'start-other' }, f.runtime)
  await f.phase(other, 'failed')
  assert.equal(f.get(other).error.code, 'android-target-busy')
  assert.equal(f.deploys.length, 0)
  hold.resolve()
  await f.phase(run, 'running')
})

test('stop while resolving returns immediately, latches, and prevents preparation or build', async t => {
  const gate = deferred()
  const f = fixture(t, { resolve: () => gate.promise })
  const run = await f.start()
  const receipt = await f.stop(run)
  assert.equal(receipt.accepted, true)
  assert.equal(receipt.run.phase, 'stopping')
  assert.deepEqual(await f.stop(run), receipt)
  gate.resolve(f.task)
  await f.phase(run, 'stopped')
  assert.equal(f.deploys.length, 0)
  assert.equal(f.stops.length, 0)
})

test('stop waits remote install settlement rather than lifecycle done and forbids late launch', async t => {
  const entered = deferred(); const settle = deferred()
  const f = fixture(t, { async deploy(fake, req, hooks) {
    await hooks.onMutationStart({ stage: 'install', target: req.prepared.target }); entered.resolve()
    await settle.promise
    await hooks.onMutationSettled({ stage: 'install', outcome: 'confirmed', spawned: true })
    if (hooks.isStopRequested()) throw new Error('stopped before launch')
    assert.fail('must not launch after stop')
  } })
  const run = await f.start(); await entered.promise
  const stop = await f.stop(run)
  assert.equal(stop.run.phase, 'stopping')
  assert.equal(f.stops.length, 0)
  settle.resolve()
  await f.phase(run, 'stopped')
  assert.equal(f.stops.length, 1)
  assert.equal(f.stops[0].target.userId, 10)
  await f.jobs.get(run.jobId).done
})

test('mutation timeout is sticky unknown even after successful force-stop and blocks replay', async t => {
  const f = fixture(t, { async deploy(fake, req, hooks) {
    await hooks.onMutationStart({ stage: 'launch', target: req.prepared.target })
    await hooks.onMutationSettled({ stage: 'launch', outcome: 'unknown', spawned: true, error: new Error('remote deadline') })
    throw new Error('remote deadline')
  } })
  const run = await f.start(); await f.phase(run, 'unknown')
  assert.equal(f.get(run).mutationUnknown, true)
  await f.stop(run); await until(() => f.stops.length === 1); await f.phase(run, 'unknown')
  await f.stop(run, 'retry-stop'); await until(() => f.stops.length === 2); await f.phase(run, 'unknown')
  await assert.rejects(rerunAndroidRun(f.ctx, { sessionId: 's1', runId: run.runId, requestId: 'rerun' }, f.runtime), /unknown/)
  const other = await startAndroidJob(f.ctx, f.task, { ...input, id: 'android:other', requestId: 'other' }, f.runtime)
  await f.phase(other, 'failed')
  assert.equal(f.get(other).error.code, 'android-target-busy')
})

test('disconnected observation is unknown, never absence, and can recover', async t => {
  const f = fixture(t, { watchInterval: 2 })
  const run = await f.start(); await f.phase(run, 'running')
  f.mode = 'disconnected'; await f.phase(run, 'unknown')
  assert.equal(f.jobs.get(run.jobId).status, 'running')
  f.mode = 'running'; await f.phase(run, 'running')
  assert.equal(f.get(run).error, undefined)
})

test('ordinary stop failure retains target and can be retried with a new request', async t => {
  const f = fixture(t, { stop: (fake, execution, target) => ({ state: fake.stops.length === 1 ? 'unknown' : 'exited', target, processes: [] }) })
  const run = await f.start(); await f.phase(run, 'running')
  await f.stop(run); await f.phase(run, 'unknown')
  const oldReceipt = await f.stop(run)
  assert.equal(oldReceipt.run.phase, 'stopping')
  assert.equal(f.stops.length, 1)
  await f.stop(run, 'stop-retry'); await f.phase(run, 'stopped')
  assert.equal(f.stops.length, 2)
})

test('rerun resolves and validates latest config before stopping, then reuses original user and device', async t => {
  const f = fixture(t)
  const run = await f.start(); await f.phase(run, 'running')
  f.task = { ...f.task, updatedAt: 'v2', launchActivity: '.Second', name: 'Updated App' }
  const receipt = await rerunAndroidRun(f.ctx, { sessionId: 's1', runId: run.runId, requestId: 'rerun-1', expectedUpdatedAt: 'v2' }, f.runtime)
  assert.equal(receipt.run.generation, run.generation + 1)
  await f.phase(receipt.run, 'running')
  assert.equal(f.get(run).phase, 'stopped')
  assert.equal(f.deploys.length, 2)
  const target = f.deploys[1].req.prepared.target
  assert.equal(target.userId, 10)
  assert.equal(target.serial, 'EXACT')
  assert.equal(target.component, 'org.example.app/org.example.app.Second')
  assert.ok(f.events.indexOf('force-stop') < f.events.lastIndexOf('deploy'))
  const resolutions = f.resolutions
  f.task = undefined
  assert.deepEqual(await rerunAndroidRun(f.ctx, { sessionId: 's1', runId: run.runId, requestId: 'rerun-1', expectedUpdatedAt: 'v2' }, f.runtime), receipt)
  assert.equal(f.resolutions, resolutions)
  await assert.rejects(rerunAndroidRun(f.ctx, { sessionId: 's1', runId: run.runId, requestId: 'rerun-other' }, f.runtime), /busy/)
})

test('rerun deleted or package-changed config leaves original App running', async t => {
  for (const changed of [undefined, { applicationId: 'org.other.app' }]) {
    const f = fixture(t)
    const run = await f.start(); await f.phase(run, 'running')
    f.task = changed ? { ...f.task, ...changed } : undefined
    const receipt = await rerunAndroidRun(f.ctx, { sessionId: 's1', runId: run.runId, requestId: 'rerun' }, f.runtime)
    await f.phase(receipt.run, 'failed')
    assert.equal(f.get(run).phase, 'running')
    assert.equal(f.stops.length, 0)
  }
})

test('owner epoch rejects controls after replacement and list still restores App state', async t => {
  const f = fixture(t, { watchInterval: 2 })
  const run = await f.start(); await f.phase(run, 'running')
  f.agents.set('s1', { id: 's1', session: { header: { cwd: tmpdir() } } })
  await assert.rejects(f.stop(run), /Original Android owner/)
  await f.phase(run, 'unknown')
  await f.jobs.get(run.jobId).done
  assert.equal(f.stops.length, 0)
  assert.equal(listAndroidRuns(f.ctx, { sessionId: 's1' }, f.runtime).runs[0].phase, 'unknown')
  assert.throws(() => getAndroidJob(f.ctx, { sessionId: 's2', runId: run.runId }, f.runtime), /not found/)
})

test('registry job kill invokes App stop and registry terminal status never manufactures stopped', async t => {
  const f = fixture(t, { stop: (fake, execution, target) => ({ state: 'unknown', target, reason: 'offline' }) })
  const run = await f.start(); await f.phase(run, 'running')
  f.services.jobs.kill(run.jobId, 's1', 'job_kill')
  await f.phase(run, 'unknown')
  await f.jobs.get(run.jobId).done
  assert.equal(f.get(run).phase, 'unknown')
  assert.equal(f.stops.length, 1)
})

test('true host unload stops watcher without touching remote App and promptly settles jobs', async t => {
  const f = fixture(t, { watchInterval: 2 })
  const run = await f.start(); await f.phase(run, 'running')
  await disposeAndroidLifecycle(f.runtime)
  await f.jobs.get(run.jobId).done
  const count = f.observations.length
  await delay(10)
  assert.equal(f.observations.length, count)
  assert.equal(f.stops.length, 0)
  assert.equal(f.get(run).phase, 'unknown')
  await assert.rejects(f.start({ requestId: 'after-close' }), /closed/)
})

test('receipt request reuse with changed wire arguments fails without another resolver', async t => {
  const f = fixture(t)
  const run = await f.start(); await f.phase(run, 'running')
  const count = f.resolutions
  await assert.rejects(f.start({ deviceSerial: 'OTHER' }), /different operation/)
  await assert.rejects(stopAndroidRun(f.ctx, { sessionId: 's1', runId: run.runId, requestId: input.requestId }, f.runtime), /different operation/)
  assert.equal(f.resolutions, count)
})


test('stopping during local build does not force-stop a pre-existing App', async t => {
  const entered = deferred()
  const f = fixture(t, { async deploy(fake, req, hooks) {
    await hooks.onStage('build'); entered.resolve()
    await new Promise((resolve, reject) => req.signal.addEventListener('abort', () => reject(req.signal.reason), { once: true }))
  } })
  const run = await f.start(); await entered.promise
  await f.stop(run); await f.phase(run, 'stopped')
  assert.equal(f.stops.length, 0)
})

test('mutation hook before spawn is not mistaken for a touched device', async t => {
  const entered = deferred(); const leave = deferred()
  const f = fixture(t, { async deploy(fake, req, hooks) {
    await hooks.onMutationStart({ stage: 'install', target: req.prepared.target }); entered.resolve()
    await leave.promise
    await hooks.onMutationSettled({ stage: 'install', outcome: 'failed', spawned: false })
    throw new Error('stopped before spawn')
  } })
  const run = await f.start(); await entered.promise
  await f.stop(run); leave.resolve(); await f.phase(run, 'stopped')
  assert.equal(f.stops.length, 0)
})

test('startup grace distinguishes startup-exited failure from running App exit', async t => {
  const f = fixture(t, { observe: (fake, execution, target) => ({ state: 'exited', target, processes: [] }) })
  f.runtime.androidStartupPollMs = 1
  const run = await f.start(); await f.phase(run, 'failed')
  assert.equal(f.get(run).error.code, 'android-startup-exited')
  assert.equal(f.observations.length, 3)
  assert.equal(f.get(run).stage, 'observe')
})

test('startup process may appear within bounded grace', async t => {
  const f = fixture(t, { observe: (fake, execution, target) => ({ state: fake.observations.length < 3 ? 'exited' : 'running', target, processes: [] }) })
  f.runtime.androidStartupPollMs = 1
  const run = await f.start(); await f.phase(run, 'running')
  assert.equal(f.observations.length, 3)
})

test('failed rerun validation releases claim safely for a later request, not a concurrent request', async t => {
  const f = fixture(t)
  const run = await f.start(); await f.phase(run, 'running')
  const gate = deferred(); const original = f.runtime.resolveConfig
  f.runtime.resolveConfig = () => gate.promise
  const bad = await rerunAndroidRun(f.ctx, { sessionId: 's1', runId: run.runId, requestId: 'bad' }, f.runtime)
  await assert.rejects(rerunAndroidRun(f.ctx, { sessionId: 's1', runId: run.runId, requestId: 'competing' }, f.runtime), /busy/)
  gate.resolve(undefined); await f.phase(bad.run, 'failed')
  f.runtime.resolveConfig = original
  const good = await rerunAndroidRun(f.ctx, { sessionId: 's1', runId: run.runId, requestId: 'good' }, f.runtime)
  await f.phase(good.run, 'running')
  assert.equal(f.stops.length, 1)
})

test('cancelled rerun during resolver leaves old App and slot owned, permits explicit retry', async t => {
  const f = fixture(t)
  const run = await f.start(); await f.phase(run, 'running')
  const gate = deferred(); const original = f.runtime.resolveConfig
  f.runtime.resolveConfig = () => gate.promise
  const rerun = await rerunAndroidRun(f.ctx, { sessionId: 's1', runId: run.runId, requestId: 'rerun' }, f.runtime)
  await f.stop(rerun.run, 'cancel-rerun')
  gate.resolve(f.task); await f.phase(rerun.run, 'stopped')
  assert.equal(f.get(run).phase, 'running')
  assert.equal(f.stops.length, 0)
  await assert.rejects(f.start({ requestId: 'new-start' }), /active Android run/)
  f.runtime.resolveConfig = original
  const retry = await rerunAndroidRun(f.ctx, { sessionId: 's1', runId: run.runId, requestId: 'retry' }, f.runtime)
  await f.phase(retry.run, 'running')
})

test('external current agents registry cannot impersonate original owner with the same session id', async t => {
  const f = fixture(t)
  const run = await f.start(); await f.phase(run, 'running')
  const different = { id: 's1', session: { header: { cwd: tmpdir() } } }
  const otherCtx = { get: key => key === 'agents' ? { get: () => different } : f.ctx.get(key) }
  await assert.rejects(stopAndroidRun(otherCtx, { sessionId: 's1', runId: run.runId, requestId: 'stop' }, f.runtime), /owner agent/)
  assert.equal(f.stops.length, 0)
  assert.equal(listAndroidRuns(otherCtx, { sessionId: 's1' }, f.runtime).runs[0].phase, 'running')
})

test('actual pipeline and subprocess-shaped fake cover physical cwd aliases, receipts, and fixed-user stop', async t => {
  let stopped = false
  const f = await processFixture(t, { freshProxy: true, result(argv) {
    if (argv.includes('force-stop')) { stopped = true; return { stdout: '' } }
    if (argv.includes('ps') && stopped) return { stdout: 'UID PID NAME\n0 1 init\n' }
  } })
  const alias = path.join(f.root, 'workspace-alias')
  await fs.symlink(f.cwd, alias, process.platform === 'win32' ? 'junction' : 'dir')
  f.agent.session.header.cwd = alias
  const runtime = { androidJobLedger: createAndroidJobLedger(), androidWatchIntervalMs: 1000000 }
  const req = { id: 'android:real', sessionId: f.agent.id, deviceSerial: 'SERIAL-1', requestId: 'real-start' }
  try {
    const run = await startAndroidJob(f.ctx, () => f.task, req, runtime)
    const get = () => getAndroidJob(f.ctx, { sessionId: req.sessionId, runId: run.runId }, runtime)
    await until(() => get().phase !== 'deploying')
    assert.equal(get().phase, 'running', JSON.stringify(get().error))
    assert.equal(get().target.cwd, f.cwd)
    assert.equal(get().target.userId, 10)
    assert.deepEqual(await startAndroidJob(f.ctx, () => { assert.fail('duplicate must not resolve') }, req, { ...runtime }), run)
    await stopAndroidRun(f.ctx, { sessionId: req.sessionId, runId: run.runId, requestId: 'real-stop' }, runtime)
    await until(() => get().phase === 'stopped')
    assert.ok(f.calls.some(item => item.argv.includes('force-stop') && item.argv.includes('10')))
  } finally { await disposeAndroidLifecycle(runtime) }
})


test('late watcher result cannot overwrite a newer stopping revision', async t => {
  const observeGate = deferred(); const observeEntered = deferred(); const stopGate = deferred()
  const f = fixture(t, { watchInterval: 2,
    async observe(fake, execution, target) {
      if (fake.observations.length === 1) return { state: 'running', target, processes: [] }
      observeEntered.resolve(); await observeGate.promise
      return { state: 'running', target, processes: [] }
    },
    async stop(fake, execution, target) { await stopGate.promise; return { state: 'exited', target, processes: [] } },
  })
  const run = await f.start(); await f.phase(run, 'running'); await until(() => f.observations.length === 2)
  const receipt = await f.stop(run)
  const revision = receipt.run.revision
  observeGate.resolve(); await turn()
  assert.equal(f.get(run).phase, 'stopping')
  assert.equal(f.get(run).revision, revision)
  stopGate.resolve(); await f.phase(run, 'stopped')
})

test('owner disposal while resolver is pending settles registry job without force-stop', async t => {
  const gate = deferred()
  const f = fixture(t, { resolve: () => gate.promise })
  const run = await f.start()
  f.agents.delete('s1')
  f.services.jobs.kill(run.jobId, 's1', 'owner disposed')
  await f.jobs.get(run.jobId).done
  assert.equal(f.jobs.get(run.jobId).status, 'failed')
  assert.equal(f.stops.length, 0)
  gate.resolve(f.task); await turn()
  assert.equal(f.deploys.length, 0)
})

test('new jobs registry and fresh proxies cannot lose existing run controls or replay receipts', async t => {
  const f = fixture(t)
  const run = await f.start(); await f.phase(run, 'running')
  f.services.jobs = {
    start() { assert.fail('same request cannot start replacement job') },
    get() { assert.fail('metadata reads do not query replacement registry') },
    kill() { assert.fail('stop uses original App controller, not replacement job kill') },
  }
  assert.deepEqual(await f.start(), run)
  assert.equal(f.get(run).phase, 'running')
  await f.stop(run); await f.phase(run, 'stopped')
  assert.equal(f.stops.length, 1)
})

test('stop failure blocks rerun build, then verified retry permits another rerun', async t => {
  let fail = true
  const f = fixture(t, { stop: (fake, execution, target) => ({ state: fail ? 'unknown' : 'exited', target, processes: [] }) })
  const run = await f.start(); await f.phase(run, 'running')
  const attempt = await rerunAndroidRun(f.ctx, { sessionId: 's1', runId: run.runId, requestId: 'rerun-fails-stop' }, f.runtime)
  await f.phase(attempt.run, 'failed')
  assert.equal(f.get(run).phase, 'unknown')
  assert.equal(f.deploys.length, 1)
  fail = false
  await f.stop(run, 'retry-verified-stop'); await f.phase(run, 'stopped')
  const retry = await rerunAndroidRun(f.ctx, { sessionId: 's1', runId: run.runId, requestId: 'rerun-after-stop' }, f.runtime)
  await f.phase(retry.run, 'running')
  assert.equal(f.deploys.length, 2)
})

test('start expected revision mismatch retains failed receipt without touching target', async t => {
  const f = fixture(t)
  const run = await f.start({ expectedUpdatedAt: 'stale' })
  await f.phase(run, 'failed')
  assert.equal(f.get(run).error.code, 'android-config-conflict')
  assert.equal(f.deploys.length, 0)
  f.task.updatedAt = 'stale'
  assert.deepEqual(await f.start({ expectedUpdatedAt: 'stale' }), run)
  assert.equal(f.resolutions, 1)
})

test('host unload while a resolver rejects later never reports safe termination or releases target', async t => {
  const gate = deferred()
  const f = fixture(t, { resolve: () => gate.promise })
  const run = await f.start()
  await disposeAndroidLifecycle(f.runtime)
  gate.reject(new Error('late resolver failure')); await turn()
  assert.equal(f.get(run).phase, 'unknown')
  assert.equal(f.get(run).error.code, 'android-host-unloaded')
})


test('failed rerun restores authoritative old active slot with a newer slot revision', async t => {
  const f = fixture(t)
  const old = await f.start(); await f.phase(old, 'running')
  const before = f.get(old)
  assert.equal(before.currentRunId, old.runId)
  const gate = deferred(); f.runtime.resolveConfig = () => gate.promise
  const rerun = await rerunAndroidRun(f.ctx, { sessionId: 's1', runId: old.runId, requestId: 'bad-rerun' }, f.runtime)
  assert.equal(rerun.run.currentRunId, rerun.run.runId)
  assert.ok(rerun.run.slotRevision > before.slotRevision)
  gate.resolve(undefined)
  await f.phase(rerun.run, 'failed')
  const failed = f.get(rerun.run)
  assert.equal(failed.currentRunId, old.runId)
  assert.ok(failed.slotRevision > rerun.run.slotRevision)
  const restored = f.get(old)
  assert.equal(restored.currentRunId, old.runId)
  assert.equal(restored.phase, 'running')
  assert.equal(restored.slotRevision, failed.slotRevision)
  const listed = listAndroidRuns(f.ctx, { sessionId: 's1' }, f.runtime).runs
  assert.ok(listed.every(run => run.currentRunId === old.runId && run.slotRevision === restored.slotRevision))
  // Receipts are immutable; a late receipt is identifiable as old slot authority.
  assert.deepEqual(await rerunAndroidRun(f.ctx, { sessionId: 's1', runId: old.runId, requestId: 'bad-rerun' }, f.runtime), rerun)
  await f.stop(old, 'stop-restored'); await f.phase(old, 'stopped')
  const stopped = f.get(old)
  assert.equal(stopped.currentRunId, null)
  assert.ok(stopped.slotRevision > restored.slotRevision)
})

test('successful next generation keeps authority even when querying an older run', async t => {
  const f = fixture(t)
  const old = await f.start(); await f.phase(old, 'running')
  const oldAuthority = f.get(old)
  const next = await rerunAndroidRun(f.ctx, { sessionId: 's1', runId: old.runId, requestId: 'good-rerun' }, f.runtime)
  await f.phase(next.run, 'running')
  const current = f.get(next.run)
  const historical = f.get(old)
  assert.equal(historical.currentRunId, next.run.runId)
  assert.equal(historical.slotRevision, current.slotRevision)
  assert.ok(current.slotRevision > oldAuthority.slotRevision)
  assert.equal(oldAuthority.currentRunId, old.runId)
  assert.equal(historical.phase, 'stopped')
})


test('polling list retains only latest terminal per configuration and omits large output', async t => {
  const f = fixture(t)
  const baseDeploy = f.runtime.androidLifecycleOperations.deploy
  f.runtime.androidLifecycleOperations.deploy = async (...args) => {
    args[3].onResult({ output: 'large-log-'.repeat(50000), exitCode: 0, signal: null })
    return baseDeploy(...args)
  }
  const history = []
  for (let index = 0; index < 4; index += 1) {
    const run = await f.start({ requestId: 'history-start-' + index })
    await f.phase(run, 'running')
    await f.stop(run, 'history-stop-' + index)
    await f.phase(run, 'stopped')
    history.push(run)
  }
  const other = await startAndroidJob(f.ctx, f.task, { ...input, id: 'android:other-history', requestId: 'other-history' }, f.runtime)
  await f.phase(other, 'running'); await f.stop(other, 'other-history-stop'); await f.phase(other, 'stopped')
  const listed = listAndroidRuns(f.ctx, { sessionId: 's1' }, f.runtime)
  assert.deepEqual(new Set(listed.runs.map(run => run.runId)), new Set([history.at(-1).runId, other.runId]))
  assert.ok(listed.runs.every(run => !Object.hasOwn(run, 'output')))
  assert.ok(JSON.stringify(listed).length < 5000)
  const detailed = f.get(history[0])
  assert.ok(detailed.output.length > 200000 && detailed.output.length <= 262144)
  assert.equal(detailed.phase, 'stopped', 'history remains available through explicit run detail')
})

test('bounded polling list preserves rollback active App and latest failed rerun together', async t => {
  const f = fixture(t)
  const old = await f.start(); await f.phase(old, 'running')
  f.runtime.resolveConfig = () => undefined
  const failedRuns = []
  for (let index = 0; index < 3; index += 1) {
    const receipt = await rerunAndroidRun(f.ctx, { sessionId: 's1', runId: old.runId, requestId: 'failed-rerun-' + index }, f.runtime)
    await f.phase(receipt.run, 'failed')
    failedRuns.push(receipt.run)
  }
  const listed = listAndroidRuns(f.ctx, { sessionId: 's1' }, f.runtime).runs
  assert.deepEqual(new Set(listed.map(run => run.runId)), new Set([old.runId, failedRuns.at(-1).runId]))
  assert.ok(listed.every(run => run.currentRunId === old.runId))
  assert.ok(listed.every(run => !Object.hasOwn(run, 'output')))
})

test('polling list keeps unknown and deploying runs without leaking another session', async t => {
  const f = fixture(t, { watchInterval: 2 })
  const unknown = await f.start(); await f.phase(unknown, 'running')
  f.mode = 'disconnected'; await f.phase(unknown, 'unknown')
  const never = deferred()
  const deploying = await startAndroidJob(f.ctx, () => never.promise, { ...input, id: 'android:pending', requestId: 'pending' }, f.runtime)
  const hidden = await startAndroidJob(f.ctx, () => undefined, { ...input, sessionId: 's2', id: 'android:hidden', requestId: 'hidden' }, f.runtime)
  await f.phase(hidden, 'failed')
  const listed = listAndroidRuns(f.ctx, { sessionId: 's1' }, f.runtime).runs
  assert.deepEqual(new Set(listed.map(run => run.runId)), new Set([unknown.runId, deploying.runId]))
  assert.equal(listed.find(run => run.runId === unknown.runId).phase, 'unknown')
  assert.equal(listed.find(run => run.runId === deploying.runId).phase, 'deploying')
  assert.ok(listed.every(run => !Object.hasOwn(run, 'output')))
  never.resolve(undefined)
  await f.phase(deploying, 'failed')
})


test('prepared build failure can rerun safely without force-stopping an untouched App', async t => {
  const f = fixture(t)
  const deployed = f.runtime.androidLifecycleOperations.deploy
  f.runtime.androidLifecycleOperations.deploy = async (...args) => {
    await args[3].onStage('build')
    throw new Error('build failed before install')
  }
  const run = await f.start(); await f.phase(run, 'failed')
  assert.ok(f.get(run).target)
  f.runtime.androidLifecycleOperations.deploy = deployed
  const rerun = await rerunAndroidRun(f.ctx, { sessionId: 's1', runId: run.runId, requestId: 'retry-build' }, f.runtime)
  await f.phase(rerun.run, 'running')
  assert.equal(f.stops.length, 0)
  assert.equal(f.get(rerun.run).target.userId, f.get(run).target.userId)
})

test('confirmed startup-exited failure can rerun while unknown failure cannot', async t => {
  const f = fixture(t)
  f.runtime.androidStartupPollMs = 1
  f.mode = 'exited'
  const run = await f.start(); await f.phase(run, 'failed')
  assert.equal(f.get(run).error.code, 'android-startup-exited')
  f.mode = 'running'
  const rerun = await rerunAndroidRun(f.ctx, { sessionId: 's1', runId: run.runId, requestId: 'retry-startup' }, f.runtime)
  await f.phase(rerun.run, 'running')
  assert.equal(f.stops.length, 0)
  assert.equal(f.get(rerun.run).generation, run.generation + 1)
  f.runtime.androidLifecycleOperations.stop = async (execution, target) => ({ state: 'unknown', target, reason: 'disconnected' })
  // The record captured its operations; use a new runtime-driven run to exercise unknown.
  await f.stop(rerun.run, 'cleanup-retry'); await f.phase(rerun.run, 'stopped')
  const next = await f.start({ requestId: 'will-be-unknown' }); await f.phase(next, 'running')
  await f.stop(next, 'offline-stop'); await f.phase(next, 'unknown')
  await assert.rejects(rerunAndroidRun(f.ctx, { sessionId: 's1', runId: next.runId, requestId: 'unsafe-retry' }, f.runtime), /unknown/)
})


test('accepted stop receipt replays after same owner cwd changes without another device operation', async t => {
  const f = fixture(t)
  const run = await f.start(); await f.phase(run, 'running')
  const receipt = await f.stop(run, 'stop-replay')
  await f.phase(run, 'stopped')
  const stops = f.stops.length
  const jobs = f.jobs.size
  f.agent.session.header.cwd = path.join(tmpdir(), 'moved-cwd')
  assert.deepEqual(await f.stop(run, 'stop-replay'), receipt)
  assert.equal(f.stops.length, stops)
  assert.equal(f.jobs.size, jobs)
  await assert.rejects(f.stop(run, 'stop-new-after-move'), error => error.code === 'android-owner-changed')
  assert.equal(f.stops.length, stops)
})

test('accepted rerun receipt replays after cwd changes without resolving config or redeploying', async t => {
  const f = fixture(t)
  const run = await f.start(); await f.phase(run, 'running')
  const req = { sessionId: 's1', runId: run.runId, requestId: 'rerun-replay' }
  const receipt = await rerunAndroidRun(f.ctx, req, f.runtime)
  await f.phase(receipt.run, 'running')
  const counts = [f.resolutions, f.deploys.length, f.stops.length, f.jobs.size]
  f.agent.session.header.cwd = path.join(tmpdir(), 'moved-cwd')
  assert.deepEqual(await rerunAndroidRun(f.ctx, req, f.runtime), receipt)
  assert.deepEqual([f.resolutions, f.deploys.length, f.stops.length, f.jobs.size], counts)
  await assert.rejects(rerunAndroidRun(f.ctx, { ...req, requestId: 'rerun-new-after-move' }, f.runtime), error => error.code === 'android-owner-changed')
  assert.deepEqual([f.resolutions, f.deploys.length, f.stops.length, f.jobs.size], counts)
})

test('replacement same-session agents cannot replay accepted stop or rerun receipts', async t => {
  const f = fixture(t)
  const run = await f.start(); await f.phase(run, 'running')
  const req = { sessionId: 's1', runId: run.runId, requestId: 'accepted-rerun' }
  const rerun = await rerunAndroidRun(f.ctx, req, f.runtime)
  await f.phase(rerun.run, 'running')
  await f.stop(rerun.run, 'accepted-stop'); await f.phase(rerun.run, 'stopped')
  f.agents.set('s1', { id: 's1', session: { header: { cwd: tmpdir() } } })
  await assert.rejects(rerunAndroidRun(f.ctx, req, f.runtime), error => error.code === 'android-owner-changed')
  await assert.rejects(f.stop(rerun.run, 'accepted-stop'), error => error.code === 'android-owner-changed')
})

for (const ending of ['resolver-failed', 'build-failed', 'stopped', 'exited']) {
  for (const notifyLlm of [undefined, false, true]) test('manual Android is silent: ' + ending + ', legacy notify=' + notifyLlm, async t => {
    const f = fixture(t, {
      watchInterval: 2,
      resolve: fake => { assert.ok(fake.events.includes('wait'), 'wait is registered before asynchronous config lookup'); if (ending === 'resolver-failed') throw new Error('configuration unavailable'); return fake.task },
      ...(ending === 'build-failed' ? { deploy: () => { throw new Error('aapt unavailable') } } : {}),
    })
    f.task = { ...f.task, notifyLlm }
    let messages = 0
    f.agent.status = 'idle'
    f.agent.followup = () => { messages++ }
    f.agent.inject = () => { messages++ }
    // The observer must not depend on these helpers, and must never invoke them.
    if (notifyLlm !== undefined) {
      f.runtime.createUserMessage = () => { messages++; return {} }
      f.runtime.boundContextSummary = value => value
    }
    const run = await f.start()
    assert.equal(f.jobs.get(run.jobId).waiters.size, 1)
    if (ending === 'stopped' || ending === 'exited') {
      await f.phase(run, 'running')
      f.agent.status = 'running'
      if (ending === 'stopped') { await f.stop(run); await f.phase(run, 'stopped') }
      else { f.mode = 'exited'; await f.phase(run, 'exited') }
    } else await f.phase(run, 'failed')
    await f.jobs.get(run.jobId).done
    await turn()
    assert.equal(f.jobs.get(run.jobId).awaited, true)
    assert.equal(f.defaultNotices, 0)
    assert.equal(messages, 0)
    assert.equal(f.jobs.get(run.jobId).waiters.size, 0)
  })
}

test('Android admission fails closed without the registry wait API', async t => {
  const f = fixture(t)
  delete f.services.jobs.wait
  await assert.rejects(f.start(), { code: 'android-unavailable' })
  assert.equal(f.jobs.size, 0)
  assert.equal(f.resolutions, 0)
  assert.equal(f.deploys.length, 0)
})

test('a nonterminal wait snapshot immediately renews the silent completion observer', async t => {
  const gate = deferred()
  const f = fixture(t, { resolve: () => gate.promise })
  const originalWait = f.services.jobs.wait
  let polls = 0
  f.services.jobs.wait = (...args) => ++polls === 1 ? Promise.resolve({ status: 'running' }) : originalWait(...args)
  const run = await f.start()
  await until(() => polls === 2)
  gate.resolve(undefined)
  await f.phase(run, 'failed')
  await f.jobs.get(run.jobId).done
  assert.equal(f.jobs.get(run.jobId).awaited, true)
  assert.equal(f.defaultNotices, 0)
})
