import test from 'node:test'
import assert from 'node:assert/strict'
import { registerConfigViewRpc } from '../src/run-config/host/view-rpc.js'
import { registerAndroidRpc } from '../src/run-config/host/android/rpc.js'
import { configViewEndpointName, configViewRoutePath } from '../src/run-config/shared/contract.js'
import { errorResponse } from '../src/run-config/host/envelope.js'
import * as commandLifecycle from '../src/run-config/host/command-lifecycle.js'
import { runCommandTask } from '../src/run-config/host/command.js'

function fixture(runtime = {}, repository = {}) {
  const routes = new Map()
  const connection = { fetch: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } } }
  const ctx = { get: name => name === 'connection' ? connection : undefined }
  return {
    ctx, routes,
    install: () => registerConfigViewRpc(ctx, repository, runtime, run => run(), { capabilities: () => ({ androidLifecycle: true, androidRun: true }) }),
    async call(path, method, payload) {
      const response = await routes.get(path).fetch(new Request('http://localhost' + path, { method: 'POST', body: JSON.stringify({ type: 'client-request', rpcId: 'request', method, payload }) }))
      return (await response.json()).result
    },
    view(endpoint, payload) { return this.call(configViewRoutePath(endpoint), configViewEndpointName(endpoint), payload) },
  }
}
const record = { id: 'android:a%3Ab', recordId: 'a:b', source: 'android', name: 'App', type: 'android', applicationId: 'com.example.app' }

test('start receipt replay occurs before reading edited or deleted configuration', async () => {
  const receipts = new Map()
  let reads = 0, starts = 0, deleted = false
  const runtime = { async startAndroidJob(_ctx, resolver, input) {
    const key = JSON.stringify([input.sessionId, input.requestId])
    if (receipts.has(key)) return receipts.get(key)
    const task = await resolver()
    assert.equal(task.id, record.id)
    starts++
    const snapshot = { runId: 'r1', jobId: 'j1', configId: input.id, phase: 'deploying', revision: 1, generation: 1 }
    receipts.set(key, snapshot)
    return snapshot
  } }
  const h = fixture(runtime, { get: async () => { reads++; if (deleted) throw new Error('deleted'); return record } })
  const dispose = await h.install()
  const args = { id: record.id, sessionId: 's1', deviceSerial: 'serial', requestId: 'intent1' }
  assert.equal((await h.view('configs/run', args)).value.runId, 'r1')
  deleted = true
  assert.equal((await h.view('configs/run', args)).value.runId, 'r1')
  assert.equal(reads, 1)
  assert.equal(starts, 1)
  await dispose()
})

test('legacy Android and unified UI use the same canonical identity and lazy receipt boundary', async () => {
  let reads = 0
  const seen = []
  const receipts = new Map()
  const start = async (_ctx, resolver, input) => {
    seen.push(input)
    const key = JSON.stringify([input.sessionId, input.requestId])
    if (receipts.has(key)) return receipts.get(key)
    await resolver()
    const value = { accepted: true, run: { runId: 'run', jobId: 'job', configId: input.id, phase: 'deploying', revision: 1, generation: 1 } }
    receipts.set(key, value)
    return value
  }
  const h = fixture({ startAndroidJob: start }, { get: async () => { reads++; return record } })
  const offView = await h.install()
  const offLegacy = await registerAndroidRpc(h.ctx, { get: () => { reads++; return { ...record, id: 'a:b' } } }, { run: start })
  const shared = { sessionId: 's1', deviceSerial: 'serial', requestId: 'one-intent' }
  assert.equal((await h.view('configs/run', { ...shared, id: record.id })).value.runId, 'run')
  assert.equal((await h.call('/api/android/tasks/run', 'android/tasks/run', { ...shared, id: 'a:b' })).value.runId, 'run')
  assert.equal(reads, 1)
  assert.equal(seen[0].id, seen[1].id)
  await offLegacy(); await offView()
})

test('stop/rerun ignore client device targets and keep configuration lookup inside the ledger', async () => {
  const calls = []
  let readCount = 0
  const h = fixture({
    stopAndroidRun: async (_ctx, input) => { calls.push(['stop', input]); return { accepted: true, run: { runId: input.runId, phase: 'stopping' } } },
    rerunAndroidRun: async (_ctx, input, runtime) => { calls.push(['rerun', input]); assert.equal(typeof runtime.resolveConfig, 'function'); return { accepted: true, run: { runId: 'new', phase: 'deploying' } } },
    listAndroidRuns: async (_ctx, input) => { calls.push(['runs', input]); return { runs: [{ runId: 'old', phase: 'running' }] } },
    getAndroidJob: async (_ctx, input) => { calls.push(['get', input]); return { runId: input.runId, phase: 'running' } },
    cancelAndroidJob: async (_ctx, input) => { calls.push(['cancel', input]); return { accepted: true, run: { runId: 'old', phase: 'stopping' } } },
  }, { get: async () => { readCount++; return record } })
  const dispose = await h.install()
  const targetOverride = { deviceSerial: 'wrong', applicationId: 'another.package', userId: 10 }
  const request = { sessionId: 's1', runId: 'old', requestId: 'op1' }
  assert.equal((await h.view('configs/stop', { ...request, ...targetOverride })).value.run.phase, 'stopping')
  assert.deepEqual(calls[0][1], request)
  assert.equal((await h.view('configs/rerun', { ...request, expectedUpdatedAt: 'revision', ...targetOverride })).value.run.runId, 'new')
  assert.equal(readCount, 0)
  assert.equal((await h.view('configs/runs', { sessionId: 's1' })).value.runs[0].phase, 'running')
  assert.equal((await h.view('configs/job', { sessionId: 's1', runId: 'old' })).value.phase, 'running')
  assert.equal((await h.view('configs/cancel', { sessionId: 's1', jobId: 'j1' })).value.run.phase, 'stopping')
  assert.equal((await h.view('configs/stop', { sessionId: 's1', runId: 'old' })).ok, false)
  assert.equal((await h.view('configs/rerun', { runId: 'old', requestId: 'missing-session' })).ok, false)
  await dispose()
})

test('lifecycle error envelopes preserve observe/stop stage without leaking arbitrary data', () => {
  const result = errorResponse(Object.assign(new Error('cannot confirm stop'), { code: 'android-stop-unknown', stage: 'stop', stack: 'private-stack', token: 'secret', exitCode: 1 }))
  assert.equal(result.error.details.stage, 'stop')
  assert.equal(result.error.details.exitCode, 1)
  assert.equal(JSON.stringify(result).includes('private-stack'), false)
  assert.equal(JSON.stringify(result).includes('secret'), false)
})

test('real unified routes connect deploy, process confirmation, stop and rerun using API-shaped subprocesses', async t => {
  const { fixture: processFixture } = await import('./run-config-android-process-fixture.test.js')
  const jobs = await import('../src/run-config/host/android/job.js')
  const { setImmediate: turn } = await import('node:timers/promises')
  let processRunning = false
  const f = await processFixture(t, { result(argv) {
    if (argv.includes('force-stop')) { processRunning = false; return { exitCode: 0, stdout: '' } }
    if (argv.includes('ps')) return { exitCode: 0, stdout: 'UID PID NAME\n0 1 init\n' + (processRunning ? '1010123 123 custom.process\n' : '') }
    if (argv.includes('am') && argv.includes('start')) { processRunning = true; return { exitCode: 0, stdout: 'Status: ok\n' } }
  } })
  const config = { ...f.task, id: 'android:config', recordId: 'config', source: 'android', updatedAt: 'v1' }
  const runtime = { ...jobs, androidJobLedger: jobs.createAndroidJobLedger(), androidWatchIntervalMs: 60000 }
  const h = fixture(runtime, { get: async id => { assert.equal(id, config.id); return config } })
  const ctx = { get: name => name === 'connection' ? h.ctx.get(name) : f.ctx.get(name) }
  const dispose = await registerConfigViewRpc(ctx, { get: async () => config }, runtime, fn => fn(), { capabilities: () => ({ androidLifecycle: true, androidRun: true }) })
  const payload = { id: config.id, sessionId: 'session-one', requestId: 'unified-start', deviceSerial: 'SERIAL-1' }
  const until = async (runId, phase) => {
    const end = Date.now() + 2500
    for (;;) {
      const result = await h.view('configs/job', { sessionId: payload.sessionId, runId })
      assert.equal(result.ok, true)
      if (result.value.phase === phase) return result.value
      if (Date.now() > end) assert.fail(JSON.stringify(result.value))
      await turn()
    }
  }
  try {
    const start = await h.view('configs/run', payload)
    assert.equal(start.ok, true)
    assert.ok(start.value.runId && start.value.jobId)
    const running = await until(start.value.runId, 'running')
    assert.equal(running.target.userId, 10)
    assert.equal(running.currentRunId, running.runId)
    const recovered = await h.view('configs/runs', { sessionId: payload.sessionId })
    assert.equal(recovered.value.runs[0].phase, 'running')
    const restarted = await h.view('configs/rerun', { sessionId: payload.sessionId, runId: running.runId, requestId: 'unified-rerun', expectedUpdatedAt: 'v1' })
    assert.equal(restarted.value.accepted, true)
    const runningAgain = await until(restarted.value.run.runId, 'running')
    assert.equal(runningAgain.generation, running.generation + 1)
    assert.equal(runningAgain.target.userId, 10)
    assert.equal(f.calls.filter(call => call.argv.includes('get-current-user')).length, 1)
    const stopped = await h.view('configs/stop', { sessionId: payload.sessionId, runId: runningAgain.runId, requestId: 'unified-stop', deviceSerial: 'WRONG', applicationId: 'other.package' })
    assert.equal(stopped.value.run.phase, 'stopping')
    const final = await until(runningAgain.runId, 'stopped')
    assert.equal(final.currentRunId, null)
    const effects = f.calls.filter(call => call.argv.includes('force-stop'))
    assert.equal(effects.length, 2)
    for (const call of effects) assert.deepEqual(call.argv.slice(1), ['-s', 'SERIAL-1', 'shell', 'am', 'force-stop', '--user', '10', 'org.example.app'])
  } finally { await jobs.disposeAndroidLifecycle(runtime); await dispose() }
})

const deferred = () => {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}
const commandTurn = () => new Promise(resolve => setImmediate(resolve))
async function commandUntil(read, phase) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const value = await read()
    if (value.phase === phase) return value
    await commandTurn()
  }
  assert.fail('Command did not reach ' + phase)
}

async function commandFixture(t, options = {}) {
  const jobs = new Map()
  const processes = []
  const notifications = []
  const calls = { reads: 0, kills: 0 }
  const agents = new Map()
  const agent = { id: 'command-session', status: 'idle', session: { header: { cwd: process.cwd() } },
    followup: value => notifications.push(value), inject: value => notifications.push(value) }
  agents.set(agent.id, agent)
  const task = { id: 'task:command', type: 'command', scope: 'global', name: 'Command', command: 'echo hello', updatedAt: 'v1' }
  const services = {
    agents: { get: id => agents.get(id) },
    jobs: {
      start(spec) {
        const id = 'task-' + (jobs.size + 1)
        const hooks = spec.run()
        const settled = deferred()
        const view = { id, kind: spec.kind, label: spec.label, status: 'running', owner: spec.owner }
        jobs.set(id, { view, hooks, settled })
        hooks.done.then(outcome => { Object.assign(view, outcome); settled.resolve({ ...view }) }, failure => {
          Object.assign(view, { status: 'failed', detail: failure.message }); settled.resolve({ ...view })
        })
        return id
      },
      get(id, sessionId) {
        const job = jobs.get(id)
        if (!job || job.view.owner !== sessionId) throw new Error('foreign or missing job')
        if (options.observationError) throw new Error('job observation unavailable')
        return { ...job.view }
      },
      wait(id, _timeout, sessionId) {
        const job = jobs.get(id)
        assert.equal(job.view.owner, sessionId)
        return job.settled.promise
      },
      kill(id, sessionId) {
        const job = jobs.get(id)
        assert.equal(job.view.owner, sessionId)
        calls.kills += 1
        job.hooks.cancel('user stop')
        job.view.status = 'stopping'
        return 'requested'
      },
    },
    shell: {
      resolve: spec => spec,
      execute: async spec => {
        const done = deferred()
        const proc = { done: done.promise, exitCode: null, status: 'running', signal: null,
          readOutput: () => ({ delta: 'command output', lossy: false }),
          kill() { proc.status = 'killed' },
        }
        processes.push({ proc, done, spec })
        return proc
      },
    },
  }
  const runtime = { ...commandLifecycle, commandJobLedger: commandLifecycle.createCommandJobLedger(),
    createUserMessage: value => value, boundContextSummary: value => value }
  const base = fixture(runtime, { get: async () => { calls.reads += 1; if (options.resolveWait) await options.resolveWait.promise; return options.deleted ? undefined : { ...task } } })
  const ctx = { agents: services.agents, logger: { warn() {} }, get: name => services[name] ?? base.ctx.get(name) }
  const install = () => registerConfigViewRpc(ctx, { get: async () => {
    calls.reads += 1
    if (options.resolveWait) await options.resolveWait.promise
    return options.deleted ? undefined : { ...task }
  } }, runtime, fn => fn(), { capabilities: () => ({ command: true, commandLifecycle: options.available !== false }) })
  let dispose = await install()
  const finish = async (index = 0, status = 'completed') => {
    const item = processes[index]
    if (!item) return
    item.proc.status = status
    item.proc.exitCode = status === 'completed' ? 0 : status === 'failed' ? 2 : null
    item.done.resolve()
    await commandTurn()
  }
  t.after(async () => {
    commandLifecycle.disposeCommandLifecycle(runtime)
    for (let i = 0; i < processes.length; i += 1) await finish(i)
    await dispose()
  })
  return { ...base, ctx, runtime, agents, agent, task, jobs, processes, notifications, calls, finish,
    reopen: async () => { await dispose(); dispose = await install() },
    run: (extra = {}) => base.view('configs/run', { id: task.id, sessionId: agent.id, requestId: 'start', ...extra }),
    get: run => base.view('configs/job', { sessionId: agent.id, runId: run.runId }),
    control: (endpoint, run, extra = {}) => base.view(endpoint, { sessionId: agent.id, runId: run.runId, requestId: endpoint, ...extra }),
  }
}

test('command run snapshots recover across route remount and keep legacy launches independent', async t => {
  const h = await commandFixture(t)
  const start = await h.run()
  assert.equal(start.ok, true)
  const run = start.value
  assert.equal(run.type, 'command')
  assert.equal(run.phase, 'running')
  assert.equal(run.currentRunId, run.runId)
  assert.equal(run.generation, 1)
  await h.reopen()
  assert.equal((await h.view('configs/runs', { sessionId: h.agent.id })).value.runs[0].runId, run.runId)
  assert.equal((await h.view('configs/job', { sessionId: h.agent.id, jobId: run.jobId })).value.runId, run.runId)
  const legacyJob = runCommandTask(h.ctx, h.task, h.agent, process.cwd(), h.runtime)
  assert.notEqual(legacyJob, run.jobId)
  assert.equal((await h.view('configs/runs', { sessionId: h.agent.id })).value.runs.length, 1)
  await h.finish(0)
  const ended = (await h.get(run)).value
  assert.equal(ended.phase, 'exited')
  assert.equal(ended.currentRunId, null)
  assert.ok(ended.revision > run.revision)
})

test('command same request is coalesced before config read and replays after delete', async t => {
  const wait = deferred()
  const options = { resolveWait: wait }
  const h = await commandFixture(t, options)
  const one = h.run()
  const duplicate = h.run()
  await commandTurn()
  assert.equal(h.calls.reads, 1)
  const busy = await h.run({ requestId: 'another' })
  assert.equal(busy.error.code, 'command-run-busy')
  wait.resolve()
  const [first, second] = await Promise.all([one, duplicate])
  assert.deepEqual(first, second)
  assert.equal(h.processes.length, 1)
  options.deleted = true
  assert.deepEqual(await h.run(), first)
  assert.equal(h.calls.reads, 1)
  assert.equal((await h.run({ id: 'task:other' })).error.code, 'command-request-conflict')
})

test('command stop is idempotent and reports stopping until actual job settlement', async t => {
  const h = await commandFixture(t)
  const run = (await h.run()).value
  const stopped = await h.control('configs/stop', run)
  assert.equal(stopped.value.run.phase, 'stopping')
  assert.equal(h.calls.kills, 1)
  assert.deepEqual(await h.control('configs/stop', run), stopped)
  assert.equal(h.calls.kills, 1)
  assert.equal((await h.get(run)).value.currentRunId, run.runId)
  await h.finish(0, 'killed')
  assert.equal((await h.get(run)).value.phase, 'stopped')
  assert.equal((await h.get(run)).value.currentRunId, null)
  assert.equal((await h.view('configs/cancel', { sessionId: h.agent.id, jobId: run.jobId })).value.accepted, true)
})

test('command rerun waits for predecessor terminal and protects the next generation slot', async t => {
  const h = await commandFixture(t)
  const old = (await h.run()).value
  const receipt = await h.control('configs/rerun', old, { expectedUpdatedAt: 'v1' })
  const next = receipt.value.run
  assert.equal(next.phase, 'starting')
  assert.equal(next.generation, old.generation + 1)
  assert.equal(next.currentRunId, next.runId)
  await commandUntil(async () => (await h.get(old)).value, 'stopping')
  assert.equal(h.processes.length, 1)
  assert.deepEqual(await h.control('configs/rerun', old, { expectedUpdatedAt: 'v1' }), receipt)
  await h.finish(0, 'killed')
  const running = await commandUntil(async () => (await h.get(next)).value, 'running')
  assert.equal(h.processes.length, 2)
  assert.equal(running.currentRunId, next.runId)
  assert.equal((await h.get(old)).value.currentRunId, next.runId)
  assert.equal((await h.control('configs/rerun', old, { requestId: 'stale-rerun' })).error.code, 'command-rerun-conflict')
})

test('command stale config rerun fails without stopping original and restores slot', async t => {
  const h = await commandFixture(t)
  const old = (await h.run()).value
  const next = (await h.control('configs/rerun', old, { expectedUpdatedAt: 'stale' })).value.run
  const failed = await commandUntil(async () => (await h.get(next)).value, 'failed')
  assert.equal(failed.error.code, 'command-config-conflict')
  assert.equal(failed.currentRunId, old.runId)
  assert.equal(h.calls.kills, 0)
  assert.equal((await h.get(old)).value.phase, 'running')
})

test('command receipt and controls cannot transfer to another owner agent or session', async t => {
  const h = await commandFixture(t)
  const run = (await h.run()).value
  const foreign = { ...h.agent, id: 'foreign-session' }
  h.agents.set(foreign.id, foreign)
  const denied = await h.view('configs/stop', { sessionId: foreign.id, runId: run.runId, requestId: 'steal' })
  assert.equal(denied.error.code, 'command-run-not-found')
  h.agents.set(h.agent.id, { ...h.agent })
  assert.equal((await h.run()).error.code, 'command-owner-changed')
  assert.equal((await h.get(run)).error.code, 'command-owner-changed')
  assert.equal((await h.control('configs/stop', run)).error.code, 'command-owner-changed')
  assert.equal(h.calls.kills, 0)
})

test('command observation unknown retains slot and does not authorize a rerun', async t => {
  const options = {}
  const h = await commandFixture(t, options)
  const run = (await h.run()).value
  options.observationError = true
  const unknown = (await h.get(run)).value
  assert.equal(unknown.phase, 'unknown')
  assert.equal(unknown.currentRunId, run.runId)
  assert.equal((await h.control('configs/rerun', run)).error.code, 'command-rerun-conflict')
  options.observationError = false
  assert.equal((await h.get(run)).value.phase, 'running')
  await h.finish(0, 'failed')
  assert.equal((await h.get(run)).value.phase, 'failed')
})

test('host unload does not kill a command or launch its pending rerun', async t => {
  const h = await commandFixture(t)
  const old = (await h.run()).value
  const next = (await h.control('configs/rerun', old)).value.run
  await commandUntil(async () => (await h.get(old)).value, 'stopping')
  const kills = h.calls.kills
  commandLifecycle.disposeCommandLifecycle(h.runtime)
  assert.equal(h.calls.kills, kills)
  await h.finish(0, 'killed')
  assert.equal(h.processes.length, 1)
  assert.equal((await h.get(next)).value.phase, 'failed')
})

test('stopping a pending command rerun prevents a late shell launch', async t => {
  const h = await commandFixture(t)
  const old = (await h.run()).value
  const next = (await h.control('configs/rerun', old)).value.run
  await commandUntil(async () => (await h.get(old)).value, 'stopping')
  const stop = await h.control('configs/stop', next, { requestId: 'cancel-next' })
  assert.equal(stop.value.run.phase, 'stopped')
  assert.equal(stop.value.run.currentRunId, old.runId)
  await h.finish(0, 'killed')
  assert.equal(h.processes.length, 1)
  assert.equal((await h.get(next)).value.currentRunId, null)
})

test('command capability loss preserves receipts but blocks pending rerun spawn and new starts', async t => {
  const options = {}
  const h = await commandFixture(t, options)
  const first = await h.run()
  const next = (await h.control('configs/rerun', first.value)).value.run
  await commandUntil(async () => (await h.get(first.value)).value, 'stopping')
  options.available = false
  assert.deepEqual(await h.run(), first)
  assert.equal((await h.run({ requestId: 'late-new' })).error.code, 'command-unavailable')
  await h.finish(0, 'killed')
  const failed = await commandUntil(async () => (await h.get(next)).value, 'failed')
  assert.equal(failed.error.code, 'command-unavailable')
  assert.equal(h.processes.length, 1)
})
