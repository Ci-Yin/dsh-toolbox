import test from 'node:test'
import assert from 'node:assert/strict'
import { createAndroidClient, deviceContextKey, configRunKey, normalizeAndroidDevice } from '../src/run-config/client/android.js'
import { appRunPhase } from '../src/run-config/client/core/app-lifecycle.js'
import { createTaskRunnerStore } from '../src/run-config/client/core/store.js'
import { createUnifiedRunConfigRpc } from '../src/run-config/client/core/unified-rpc.js'
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve() }
const device = serial => ({ serial, model: 'Model ' + serial, status: 'device', selectable: true })
const task = { id: 'android:a', type: 'android', name: 'app', scope: 'global', updatedAt: '7' }
const run = (patch = {}) => ({ runId: 'r1', jobId: 'j1', configId: task.id, name: task.name, sessionId: 's', phase: 'running', stage: 'observe', revision: 1, generation: 1,
  currentRunId: ['exited', 'stopped', 'failed'].includes(patch.phase) ? null : patch.runId ?? 'r1',
  slotRevision: (patch.generation ?? 1) * 2 - (['exited', 'stopped', 'failed'].includes(patch.phase) ? 0 : 1),
  target: { serial: 'A', userId: 0, applicationId: 'test.app', component: 'test.app/.Main', adbPath: 'adb' }, ...patch })
function setup(handler = () => undefined) {
  const calls = []
  const store = createTaskRunnerStore()
  const rpc = { async call(endpoint, args = {}) {
    calls.push({ endpoint, args })
    const result = handler(endpoint, args)
    if (result !== undefined) return result
    if (endpoint === 'configs/list') return { tasks: [task], revision: 1 }
    if (endpoint === 'configs/runs') return { runs: [] }
    if (endpoint === 'configs/devices') return { devices: [device('A')] }
    throw new Error('Unexpected fake endpoint ' + endpoint)
  } }
  const client = createAndroidClient({ rpc, store, pollIntervalMs: 20 })
  return { client, store, calls, context: { sessionId: 's', workspacePath: '/w' } }
}

test('device contexts isolate out-of-order responses and exact workspace/tool keys', async () => {
  const a = deferred(), b = deferred()
  const state = setup((endpoint, args) => endpoint === 'configs/devices' ? args.sessionId === 'a' ? a.promise : b.promise : undefined)
  const { client } = state
  const ca = { sessionId: 'a', workspacePath: '/a', adbPath: 'adb' }
  const cb = { sessionId: 'b', workspacePath: '/b', adbPath: 'adb' }
  try {
    const pa = client.refreshDevices(ca), pb = client.refreshDevices(cb)
    b.resolve({ devices: [device('B')] }); await pb
    a.resolve({ devices: [device('A')] }); await pa
    assert.equal(client.getDeviceSnapshot(ca).devices[0].serial, 'A')
    assert.equal(client.getDeviceSnapshot(cb).devices[0].serial, 'B')
    assert.notEqual(deviceContextKey(ca), deviceContextKey({ ...ca, workspacePath: '/elsewhere' }))
    assert.notEqual(deviceContextKey(ca), deviceContextKey({ ...ca, adbPath: 'other-adb' }))
    await client.hydrateRuns('b')
    await assert.rejects(client.run({ ...task, adbPath: 'adb' }, 'A', cb), /stale/)
    assert.equal(normalizeAndroidDevice({ serial: 'x', status: 'offline' }).selectable, false)
  } finally { client.dispose() }
})

test('discovery coalesces and disposed replies never write or stop remote runs', async () => {
  const response = deferred()
  const { client, store, context, calls } = setup(endpoint => endpoint === 'configs/devices' ? response.promise : undefined)
  const one = client.refreshDevices(context), two = client.refreshDevices(context)
  assert.equal(one, two)
  client.dispose()
  response.resolve({ devices: [device('late')] })
  await assert.rejects(one, /inactive/)
  assert.equal(store.getSnapshot().deviceSnapshots[deviceContextKey(context)].status, 'loading')
  assert.equal(calls.some(call => /stop|cancel/.test(call.endpoint)), false)
})

test('hydrate configs and runs before start, offline blocks and same-tick starts coalesce by synchronous gate', async () => {
  const start = deferred()
  const { client, context, calls, store } = setup(endpoint => endpoint === 'configs/run' ? start.promise : undefined)
  try {
    await client.refreshDevices(context)
    await assert.rejects(client.run(task, 'A', context), /not-ready/)
    await client.hydrateRuns('s')
    await assert.rejects(client.run(task, 'missing', context), /stale/)
    const running = client.run(task, 'A', context)
    await assert.rejects(client.run(task, 'A', context), /in-progress/)
    start.resolve(run({ phase: 'deploying', stage: 'preflight', jobId: undefined, target: undefined }))
    await running
    assert.equal(calls.filter(call => call.endpoint === 'configs/run').length, 1)
    assert.equal(calls.find(call => call.endpoint === 'configs/run').args.expectedUpdatedAt, '7')
    assert.equal(store.getSnapshot().runStatus[configRunKey(task.id, 's')].phase, 'deploying')
    assert.equal(store.getSnapshot().runStatus[configRunKey(task.id, 's')].deviceSerial, 'A')
  } finally { client.dispose() }
})

test('phase remains authoritative even when host job status says completed; stop acceptance is not terminal', async () => {
  const { client, store, calls } = setup(endpoint => {
    if (endpoint === 'configs/runs') return { runs: [run({ status: 'completed' })] }
    if (endpoint === 'configs/stop') return { accepted: true, run: run({ phase: 'stopping', revision: 2, stage: 'stop' }) }
    if (endpoint === 'configs/job') return run({ phase: 'stopped', revision: 3, stage: 'stop' })
  })
  try {
    await client.hydrateRuns('s')
    let current = store.getSnapshot().runStatus[configRunKey(task.id, 's')]
    assert.equal(current.phase, 'running')
    await client.stop(current)
    current = store.getSnapshot().runStatus[configRunKey(task.id, 's')]
    assert.equal(current.phase, 'stopping')
    await client.refreshRun(current)
    assert.equal(store.getSnapshot().runStatus[configRunKey(task.id, 's')].phase, 'stopped')
    const stop = calls.find(call => call.endpoint === 'configs/stop')
    assert.equal(stop.args.runId, 'r1')
    assert.equal(Object.hasOwn(stop.args, 'deviceSerial'), false)
  } finally { client.dispose() }
})

test('rejected stop never fabricates stopping or stopped; unknown refresh recovers same run', async () => {
  let failPoll = true
  const { client, store } = setup(endpoint => {
    if (endpoint === 'configs/runs') return { runs: [run()] }
    if (endpoint === 'configs/stop') throw Object.assign(new Error('stop refused'), { code: 'refused' })
    if (endpoint === 'configs/job') {
      if (failPoll) throw new Error('transport disconnected')
      return run({ revision: 2 })
    }
  })
  try {
    await client.hydrateRuns('s')
    await assert.rejects(client.stop(run()), /refused/)
    assert.equal(store.getSnapshot().runStatus[configRunKey(task.id, 's')].phase, 'running')
    await assert.rejects(client.refreshRun(run()), /disconnected/)
    assert.equal(appRunPhase(store.getSnapshot().runStatus[configRunKey(task.id, 's')]), 'unknown')
    await assert.rejects(client.rerun(run()), /unavailable/)
    failPoll = false
    await client.refreshRun(run())
    assert.equal(appRunPhase(store.getSnapshot().runStatus[configRunKey(task.id, 's')]), 'running')
  } finally { client.dispose() }
})

test('rerun rejects concurrent controls and old revision/generation/run responses', async () => {
  const pending = deferred(), oldPoll = deferred()
  const { client, store, calls } = setup(endpoint => {
    if (endpoint === 'configs/runs') return { runs: [run()] }
    if (endpoint === 'configs/job') return oldPoll.promise
    if (endpoint === 'configs/rerun') return pending.promise
  })
  try {
    await client.hydrateRuns('s')
    const refresh = client.refreshRun(run())
    const rerun = client.rerun(run(), { expectedUpdatedAt: '7' })
    await assert.rejects(client.rerun(run()), /in-progress/)
    await assert.rejects(client.stop(run()), /in-progress/)
    pending.resolve({ accepted: true, run: run({ runId: 'r2', generation: 2, revision: 1, phase: 'deploying' }) })
    await rerun
    oldPoll.resolve(run({ revision: 99, phase: 'stopped' }))
    await refresh
    assert.equal(store.getSnapshot().runStatus[configRunKey(task.id, 's')].runId, 'r2')
    assert.equal(store.getSnapshot().runStatus[configRunKey(task.id, 's')].phase, 'deploying')
    assert.equal(calls.filter(call => call.endpoint === 'configs/rerun').length, 1)
  } finally { client.dispose() }
})

test('lost start response retries exact receipt instead of new launch intent', async () => {
  const starts = []
  const { client, context, store } = setup((endpoint, args) => {
    if (endpoint === 'configs/run') { starts.push(args); if (starts.length === 1) throw new Error('reply lost'); return run() }
  })
  try {
    await client.hydrateRuns('s')
    await client.refreshDevices(context)
    await assert.rejects(client.run(task, 'A', context), /reply lost/)
    await assert.rejects(client.run(task, 'A', context), /uncertain/)
    await client.recoverStart(task.id, 's')
    assert.deepEqual(starts[1], starts[0])
    assert.equal(store.getSnapshot().runStatus[configRunKey(task.id, 's')].phase, 'running')
  } finally { client.dispose() }
})

test('missing host ledger run becomes unknown; stale list cannot invalidate a newer start acknowledgement', async () => {
  const response = deferred()
  let lists = 0
  const { client, store } = setup(endpoint => endpoint === 'configs/runs' ? ++lists === 1 ? { runs: [run()] } : response.promise : undefined)
  try {
    await client.hydrateRuns('s')
    const next = client.hydrateRuns('s', { force: true })
    store.acceptAppRun(run({ revision: 2 }))
    response.resolve({ runs: [] })
    await next
    assert.equal(appRunPhase(store.getSnapshot().runStatus[configRunKey(task.id, 's')]), 'running')
    await client.hydrateRuns('s', { force: true })
    assert.equal(appRunPhase(store.getSnapshot().runStatus[configRunKey(task.id, 's')]), 'unknown')
  } finally { client.dispose() }
})

test('browser retain/dispose is reference counted and only polls snapshots', async () => {
  const { client, store, calls } = setup(endpoint => endpoint === 'configs/runs' ? { runs: [run()] } : undefined)
  const releaseA = client.retainSession('s')
  const releaseB = client.retainSession('s')
  await flush()
  assert.equal(store.getSnapshot().runHydration.s.status, 'ready')
  assert.equal(calls.filter(call => call.endpoint === 'configs/runs').length, 1)
  releaseA()
  assert.equal(store.getSnapshot().runHydration.s.status, 'ready')
  releaseB()
  assert.equal(store.getSnapshot().runHydration.s.status, 'idle')
  client.dispose()
  assert.equal(calls.some(call => /stop|cancel|run$/.test(call.endpoint)), false)
})

test('single shared config store keeps all types and unsaved drafts through reload', () => {
  const store = createTaskRunnerStore()
  store.setTasks([{ id: 'task:x', type: 'llm' }, task])
  store.upsertTask({ id: 'local:new', type: 'android' })
  store.saveDraft('local:new', { name: 'draft' })
  store.setTasks([{ id: 'task:x', type: 'llm' }, task])
  assert.equal(store.getSnapshot().tasks.length, 3)
  store.clearDrafts()
  assert.equal(store.getSnapshot().tasks.length, 2)
})

test('unified RPC preserves structured errors and rejects replies after lease disposal', async () => {
  const pending = deferred()
  let active = true
  const rpc = createUnifiedRunConfigRpc({ rpc: { call: async (channel, endpoint) => { assert.equal(channel, '/api'); assert.equal(endpoint, 'dsh-toolbox/run-config/configs/runs'); return pending.promise } } }, () => active)
  const result = rpc.call('configs/runs', { sessionId: 's' })
  active = false
  pending.resolve({ ok: true, value: { runs: [] } })
  await assert.rejects(result, /inactive/)
  const failed = createUnifiedRunConfigRpc({ call: async () => ({ ok: false, error: { code: 'android-run-failed', message: 'install refused', details: { stage: 'install' } } }) })
  await assert.rejects(failed.call('configs/run'), { stage: 'install', code: 'android-run-failed' })
})

test('lifecycle-capable wire rejects missing or malformed slot authority before enabling run', async () => {
  for (const patch of [{ currentRunId: undefined }, { currentRunId: '' }, { currentRunId: 7 }, { slotRevision: undefined }, { slotRevision: -1 }, { slotRevision: 1.5 }]) {
    const { client, store, context, calls } = setup(endpoint => endpoint === 'configs/runs' ? { runs: [run(patch)] } : undefined)
    try {
      await assert.rejects(client.hydrateRuns('s'), /invalid-run-snapshot/)
      assert.equal(store.getSnapshot().runHydration.s.status, 'error')
      assert.equal(Object.keys(store.getSnapshot().runStatus).length, 0)
      await client.refreshDevices(context)
      await assert.rejects(client.run(task, 'A', context), /not-ready/)
      assert.equal(calls.some(call => call.endpoint === 'configs/run'), false)
    } finally { client.dispose() }
  }
})

for (const kind of ['start', 'stop']) test('capability loss settles pending ' + kind + ' and retains only explicit retry receipt', async () => {
  let supported = true
  let ledger = kind === 'stop' ? [run()] : []
  const response = deferred()
  const controls = []
  const store = createTaskRunnerStore()
  const endpoint = kind === 'stop' ? 'configs/stop' : 'configs/run'
  const rpc = { async call(name, args) {
    if (name === 'configs/list') return { tasks: [task] }
    if (name === 'configs/runs') return { runs: ledger }
    if (name === 'configs/devices') return { devices: [device('A')] }
    assert.equal(name, endpoint)
    controls.push(args)
    if (controls.length === 1) return response.promise
    return kind === 'stop' ? { accepted: true, run: ledger[0] } : ledger[0]
  } }
  const client = createAndroidClient({ rpc, store, isLifecycleSupported: () => supported })
  const context = { sessionId: 's', workspacePath: '/w' }
  const key = configRunKey(task.id, 's')
  try {
    await client.hydrateRuns('s')
    await client.refreshDevices(context)
    const operation = kind === 'stop' ? client.stop(run()) : client.run(task, 'A', context)
    await flush()
    assert.equal(store.getSnapshot().runOperations[key].pending, true)
    supported = false
    ledger = [run({ phase: kind === 'stop' ? 'stopping' : 'deploying', revision: 2 })]
    response.resolve(kind === 'stop' ? { accepted: true, run: ledger[0] } : ledger[0])
    await assert.rejects(operation, /unavailable/)
    assert.equal(store.getSnapshot().runOperations[key].pending, false)
    assert.equal(store.getSnapshot().runOperations[key].uncertain, true)
    supported = true
    await client.hydrateRuns('s', { force: true })
    assert.equal(store.getSnapshot().runOperations[key].pending, false)
    assert.equal(controls.length, 1)
    await client.recoverStart(task.id, 's')
    assert.equal(controls.length, 2)
    assert.deepEqual(controls[1], controls[0])
    assert.equal(store.getSnapshot().runOperations[key], undefined)
  } finally { client.dispose() }
})

test('explicit refusal of a lost-request retry clears receipt and permits a new intent', async () => {
  const requests = []
  const { client, store, context } = setup((endpoint, args) => {
    if (endpoint === 'configs/run') {
      requests.push(args)
      if (requests.length === 1) throw new Error('reply lost')
      if (requests.length === 2) throw Object.assign(new Error('config changed'), { code: 'conflict' })
      return run()
    }
  })
  try {
    await client.hydrateRuns('s')
    await client.refreshDevices(context)
    await assert.rejects(client.run(task, 'A', context), /reply lost/)
    await assert.rejects(client.recoverStart(task.id, 's'), { code: 'conflict' })
    const key = configRunKey(task.id, 's')
    assert.equal(store.getSnapshot().runOperations[key].pending, false)
    assert.equal(store.getSnapshot().runOperations[key].uncertain, false)
    await client.run(task, 'A', context)
    assert.equal(requests.length, 3)
    assert.equal(requests[1].requestId, requests[0].requestId)
    assert.notEqual(requests[2].requestId, requests[0].requestId)
  } finally { client.dispose() }
})

test('disposed old client completion cannot settle a replacement client operation', async () => {
  const responses = [deferred(), deferred()]
  const store = createTaskRunnerStore()
  let count = 0
  const rpc = { async call(endpoint) {
    if (endpoint === 'configs/list') return { tasks: [task] }
    if (endpoint === 'configs/runs') return { runs: [] }
    if (endpoint === 'configs/devices') return { devices: [device('A')] }
    assert.equal(endpoint, 'configs/run')
    return responses[count++].promise
  } }
  const first = createAndroidClient({ rpc, store })
  let second
  try {
    await first.hydrateRuns('s')
    await first.refreshDevices({ sessionId: 's', workspacePath: '/w' })
    const oldPending = first.run(task, 'A', { sessionId: 's', workspacePath: '/w' })
    await flush()
    first.dispose()
    second = createAndroidClient({ rpc, store })
    await second.hydrateRuns('s')
    const newPending = second.recoverStart(task.id, 's')
    await flush()
    const key = configRunKey(task.id, 's')
    const replacementRecord = store.getSnapshot().runOperations[key]
    responses[0].resolve(run())
    await assert.rejects(oldPending, /inactive/)
    assert.equal(store.getSnapshot().runOperations[key], replacementRecord)
    assert.equal(replacementRecord.pending, true)
    responses[1].resolve(run())
    await newPending
    assert.equal(store.getSnapshot().runOperations[key], undefined)
  } finally { first.dispose(); second?.dispose() }
})
