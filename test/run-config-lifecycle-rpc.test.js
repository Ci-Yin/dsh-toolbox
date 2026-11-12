import test from 'node:test'
import assert from 'node:assert/strict'
import { registerConfigViewRpc } from '../src/run-config/host/view-rpc.js'
import { registerAndroidRpc } from '../src/run-config/host/android/rpc.js'
import { configViewEndpointName, configViewRoutePath } from '../src/run-config/shared/contract.js'
import { errorResponse } from '../src/run-config/host/envelope.js'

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
