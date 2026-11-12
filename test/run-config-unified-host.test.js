import test from 'node:test'
import assert from 'node:assert/strict'
import { installRunConfigHost } from '../src/run-config/host/index.js'
import { openTaskStore } from '../src/run-config/host/tasks.js'
import { openAndroidStore } from '../src/run-config/host/android/tasks.js'
import { openConfigViewStore } from '../src/run-config/host/view-store.js'
import { createConfigRepository } from '../src/run-config/host/repository.js'
import { registerConfigViewRpc } from '../src/run-config/host/view-rpc.js'
import { registerTaskRunnerRpc } from '../src/run-config/host/rpc.js'
import { registerAndroidRpc } from '../src/run-config/host/android/rpc.js'
import { configViewEndpointName, configViewRoutePath, RUN_CONFIG_STATUS_ROUTE } from '../src/run-config/shared/contract.js'

const clone = value => JSON.parse(JSON.stringify(value))
function host(options = {}) {
  const media = new Map()
  const domains = new Map()
  const routes = new Map()
  const scopes = []
  const events = new Map()
  const starts = []
  const config = { enabled: false, toolEnabled: false, androidEnabled: true }
  const services = {
    storageDomain: {
      get: name => domains.get(name),
      async open(spec) {
        if (options.failDomain === spec.name) throw new Error('stored record invalid')
        if (domains.has(spec.name)) throw Object.assign(new Error('already open'), { code: 'already-open' })
        assert.ok(spec.tables && typeof spec.tables === 'object')
        const data = media.get(spec.name) ?? { global: clone(spec.global.initial), tasks: new Map() }
        media.set(spec.name, data)
        for (const item of data.tasks.values()) spec.tables.tasks?.valueSchema.parse(item)
        const domain = {
          global: { get: () => clone(data.global), set: async value => { data.global = clone(value) } },
          table: () => ({ entries: () => [...data.tasks].map(([id, task]) => [id, clone(task)]), get: id => data.tasks.has(id) ? clone(data.tasks.get(id)) : undefined,
            put: async (id, task) => { data.tasks.set(id, clone(task)) }, delete: async id => data.tasks.delete(id) }),
          async close() { if (domains.get(spec.name) === domain) domains.delete(spec.name) },
        }
        domains.set(spec.name, domain)
        return domain
      },
    },
    connection: { fetch: { register(route) {
      if (options.failRoute === route.path) throw new Error('registration failed')
      assert.equal(routes.has(route.path), false)
      routes.set(route.path, route)
      return () => { routes.delete(route.path) }
    } } },
    tools: { get() {}, register() {} }, skills: { register() {} },
    loader: { entries: () => [] }, agents: { get: id => id === 's1' ? { id, session: { header: { cwd: process.cwd() } } } : undefined },
    workspaceRegistry: { list: () => [{ path: process.cwd() }] },
    jobs: { attachController: () => () => {}, start() {}, wait() {} },
    shell: { resolve() {}, execute() {} },
  }
  function child(names) {
    const effects = []
    const raw = { get: name => services[name], logger: { warn() {} }, effect: callback => { effects.push(callback()) } }
    const context = new Proxy(raw, { get(target, key) {
      if (key in services) { assert.ok(names.includes(key), 'undeclared direct service ' + key); return services[key] }
      return target[key]
    } })
    return { context, async dispose() { for (const fn of effects.splice(0).reverse()) await fn?.() } }
  }
  const ctx = {
    get: name => services[name], logger: { warn() {} }, effect() {},
    on(name, fn) { events.set(name, fn); return () => events.delete(name) },
    inject(names, setup) { const scope = child(names); scopes.push(scope); setup(scope.context); return scope },
  }
  for (const key of Object.keys(services)) Object.defineProperty(ctx, key, { get() { throw new Error('root service access without inject') } })
  const runtime = {
    openTaskStore, openAndroidStore, openConfigViewStore, createConfigRepository, registerConfigViewRpc, registerTaskRunnerRpc, registerAndroidRpc,
    getAndroidCapabilities: () => ({ devices: true, run: true }),
    discoverAndroidDevices: async (_ctx, input) => { starts.push(['devices', input]); return [{ serial: 'online', status: 'device', selectable: true }] },
    startAndroidJob: async (_ctx, task, input) => { starts.push(['run', typeof task === 'function' ? await task() : task, input]); return { runId: 'r1', jobId: 'j1', configId: input.id, phase: 'deploying', revision: 1, generation: 1 } },
    stopAndroidRun: async () => ({ accepted: true, run: { runId: 'r1', phase: 'stopping', revision: 2, generation: 1 } }),
    rerunAndroidRun: async () => ({ accepted: true, run: { runId: 'r2', phase: 'deploying', revision: 1, generation: 2 } }),
    listAndroidRuns: async () => ({ runs: [] }),
    getAndroidJob: (_ctx, input) => ({ jobId: input.jobId, status: 'running', stage: 'build' }),
    cancelAndroidJob: () => ({ cancelled: true }),
  }
  const controller = installRunConfigHost(ctx, { readConfig: () => config, loadRuntime: async () => runtime })
  const callPath = async (path, method, payload = {}) => {
    const route = routes.get(path)
    assert.ok(route, 'route is registered: ' + path)
    const response = await route.fetch(new Request('http://localhost' + path, { method: 'POST', body: JSON.stringify({ type: 'client-request', rpcId: 'test', method, payload }) }))
    return (await response.json()).result
  }
  const call = (endpoint, payload) => callPath(configViewRoutePath(endpoint), configViewEndpointName(endpoint), payload)
  return { controller, config, routes, domains, media, scopes, events, services, starts, call, callPath }
}
const android = { name: 'android', type: 'android', scope: 'global', gradleTask: ':app:assembleDebug', apkPath: 'app.apk', applicationId: 'com.example.app', launchActivity: '.MainActivity' }

test('one enabled flag governs legacy and Android; deprecated androidEnabled cannot start anything', async () => {
  const h = host()
  await h.controller.refresh()
  assert.deepEqual([...h.routes.keys()], [RUN_CONFIG_STATUS_ROUTE])
  assert.equal(h.domains.size, 0)
  h.config.enabled = true
  await h.controller.refresh()
  assert.equal(h.controller.getStatus().capabilities.unified, true)
  assert.equal(h.controller.getStatus().capabilities.androidTasks, true)
  assert.equal(h.domains.size, 3)
  h.config.enabled = false
  await h.controller.refresh()
  assert.equal(h.domains.size, 0)
  assert.deepEqual([...h.routes.keys()], [RUN_CONFIG_STATUS_ROUTE])
  await h.controller.close()
  assert.equal(h.routes.size, 0)
  assert.equal(h.events.size, 0)
})

test('unified UI creates three types and preserves legacy raw IDs and independent storage', async () => {
  const h = host()
  h.config.enabled = true
  await h.controller.refresh()
  const llm = (await h.call('configs/create', { name: 'review', type: 'llm', scope: 'global', llmPrompt: 'review' })).value.task
  const command = (await h.call('configs/create', { name: 'android [beta]', type: 'command', scope: 'global', command: 'echo placeholder' })).value.task
  const app = (await h.call('configs/create', { ...android, description: 'retained', adbPath: 'adb', apkAnalyzerPath: 'aapt', deviceSerial: 'online' })).value.task
  assert.equal(llm.source, 'task')
  assert.equal(command.type, 'command')
  assert.equal(app.source, 'android')
  const list = (await h.call('configs/list')).value
  assert.equal(list.tasks.length, 3)
  const sorted = await h.call('configs/reorder', { groupKey: 'global', ids: [app.id, command.id, llm.id], revision: list.revision })
  assert.equal(sorted.ok, true)
  assert.deepEqual((await h.call('configs/list')).value.tasks.map(task => task.id), [app.id, command.id, llm.id])
  const legacy = await h.callPath('/api/task-runner/tasks/list', 'task-runner/tasks/list')
  assert.equal(legacy.value.tasks.length, 2)
  assert.equal(legacy.value.tasks[0].id, llm.recordId)
  assert.equal(legacy.value.tasks.some(task => task.type === 'android'), false)
  const incompatible = await h.call('configs/update', { id: command.id, patch: { ...android } })
  assert.equal(incompatible.error.code, 'copy-required')
  assert.equal((await h.call('configs/list')).value.tasks.length, 3)
  const cleared = await h.call('configs/update', { id: app.id, patch: { deviceSerial: null } })
  assert.equal(cleared.value.task.deviceSerial, undefined)
  assert.equal(cleared.value.task.description, 'retained')
  assert.equal(cleared.value.task.adbPath, 'adb')
  await h.controller.close()
})

test('Android storage failure is partial availability, not an empty library or parent failure', async () => {
  const h = host({ failDomain: 'toolbox_android_run_configs' })
  h.config.enabled = true
  await h.controller.refresh()
  assert.equal(h.controller.getStatus().status, 'ready')
  assert.equal(h.controller.getStatus().capabilities.androidTasks, false)
  const list = (await h.call('configs/list')).value
  assert.equal(list.sources.android.status, 'unavailable')
  assert.equal((await h.call('configs/create', android)).ok, false)
  assert.equal((await h.call('configs/create', { name: 'ok', type: 'llm', scope: 'global' })).ok, true)
  await h.controller.close()
})

test('unified run requires session and exact target, rejects LLM host runs and unregistered hero workspaces', async () => {
  const h = host()
  h.config.enabled = true
  await h.controller.refresh()
  const app = (await h.call('configs/create', android)).value.task
  assert.equal((await h.call('configs/run', { id: app.id, deviceSerial: 'online', requestId: 'r1' })).ok, false)
  assert.equal((await h.call('configs/run', { id: app.id, sessionId: 's1', requestId: 'r1' })).ok, false)
  assert.equal(h.starts.length, 0)
  assert.equal((await h.call('configs/run', { id: app.id, sessionId: 's1', deviceSerial: 'online', requestId: 'r1' })).value.jobId, 'j1')
  assert.equal((await h.call('configs/devices', { workspacePath: process.cwd() })).value.devices[0].serial, 'online')
  assert.equal((await h.call('configs/devices', { workspacePath: '/not-registered' })).ok, false)
  assert.equal((await h.call('configs/job', { sessionId: 's1', jobId: 'j1' })).value.stage, 'build')
  assert.equal((await h.call('configs/cancel', { sessionId: 's1', jobId: 'j1' })).value.cancelled, true)
  const legacyRun = await h.callPath('/api/android/tasks/run', 'android/tasks/run', { id: app.recordId, deviceSerial: 'online' })
  assert.equal(legacyRun.ok, false)
  await h.controller.close()
})

test('unified route registration failure closes acquired stores and removes partial routes', async () => {
  const h = host({ failRoute: configViewRoutePath('configs/run') })
  h.config.enabled = true
  await h.controller.refresh()
  assert.equal(h.controller.getStatus().status, 'error')
  assert.equal(h.domains.size, 0)
  assert.deepEqual([...h.routes.keys()], [RUN_CONFIG_STATUS_ROUTE])
  await h.controller.close()
})

test('optional Android source recovers without releasing the healthy legacy store', async () => {
  const options = { failDomain: 'toolbox_android_run_configs' }
  const h = host(options)
  h.config.enabled = true
  await h.controller.refresh()
  const before = h.domains.get('task_runner')
  assert.equal((await h.call('configs/list')).value.sources.android.status, 'unavailable')
  options.failDomain = undefined
  await h.controller.refresh()
  assert.equal(h.domains.get('task_runner'), before)
  assert.equal((await h.call('configs/list')).value.sources.android.status, 'ready')
  assert.equal((await h.call('configs/create', android)).ok, true)
  await h.controller.close()
})

test('main shutdown during optional store open cannot publish routes or leak owned handles', async () => {
  const h = host()
  let release
  let opened
  const start = new Promise(resolve => { opened = resolve })
  const original = h.services.storageDomain.open
  h.services.storageDomain.open = async spec => {
    const domain = await original(spec)
    if (spec.name === 'toolbox_android_run_configs') { opened(); await new Promise(resolve => { release = resolve }) }
    return domain
  }
  h.config.enabled = true
  const loading = h.controller.refresh()
  await start
  const closing = h.controller.close()
  release()
  await Promise.all([loading, closing])
  assert.equal(h.domains.size, 0)
  assert.equal(h.routes.size, 0)
})

test('CAS timestamps advance with a frozen clock for both persistent source types', async () => {
  const h = host()
  h.config.enabled = true
  await h.controller.refresh()
  const now = Date.now
  Date.now = () => 1794320000000
  try {
    for (const input of [android, { name: 'LLM', type: 'llm', scope: 'global' }]) {
      const task = (await h.call('configs/create', input)).value.task
      const first = await h.call('configs/update', { id: task.id, patch: { name: 'first' }, expectedUpdatedAt: task.updatedAt })
      assert.equal(first.ok, true)
      assert.notEqual(first.value.task.updatedAt, task.updatedAt)
      const stale = await h.call('configs/update', { id: task.id, patch: { name: 'stale' }, expectedUpdatedAt: task.updatedAt })
      assert.equal(stale.error.code, 'conflict')
      const second = await h.call('configs/update', { id: task.id, patch: { name: 'second' }, expectedUpdatedAt: first.value.task.updatedAt })
      assert.ok(Date.parse(second.value.task.updatedAt) > Date.parse(first.value.task.updatedAt))
    }
  } finally { Date.now = now; await h.controller.close() }
})

test('failed store release preserves its handle and retries instead of orphaning ownership', async () => {
  const h = host()
  h.config.enabled = true
  await h.controller.refresh()
  const owned = h.domains.get('task_runner')
  const close = owned.close
  let attempts = 0
  owned.close = async () => {
    if (++attempts === 1) throw new Error('temporary backend close failure')
    await close()
  }
  h.config.enabled = false
  await h.controller.refresh()
  assert.equal(attempts, 1)
  assert.equal(h.domains.get('task_runner'), owned)
  await h.controller.refresh()
  assert.equal(attempts, 2)
  assert.equal(h.domains.size, 0)
  h.config.enabled = true
  await h.controller.refresh()
  assert.equal(h.controller.getStatus().status, 'ready')
  await h.controller.close()
})

test('fresh traceable jobs proxies do not disable or repeatedly attach the run capability', async () => {
  const h = host()
  const original = h.services.jobs
  let attaches = 0
  original.attachController = () => { attaches++; return () => {} }
  Object.defineProperty(h.services, 'jobs', { get: () => new Proxy(original, {}) })
  h.config.enabled = true
  await h.controller.refresh()
  assert.equal(h.controller.getStatus().capabilities.androidRun, true)
  const first = attaches
  await h.controller.refresh()
  assert.equal(attaches, first)
  assert.equal(h.controller.getStatus().capabilities.androidRun, true)
  await h.controller.close()
})

test('session-bound device discovery rejects stale workspace paths before invoking the executor', async () => {
  const h = host()
  h.config.enabled = true
  await h.controller.refresh()
  try {
    const stale = await h.call('configs/devices', { sessionId: 's1', workspacePath: process.cwd() + '/changed-workspace' })
    assert.equal(stale.ok, false)
    assert.equal(stale.error.code, 'android-workspace-mismatch')
    assert.equal(h.starts.length, 0)
    const ready = await h.call('configs/devices', { sessionId: 's1', workspacePath: process.cwd() })
    assert.equal(ready.ok, true)
    assert.equal(h.starts[0][1].sessionId, 's1')
    assert.equal(typeof h.starts[0][1].workspacePath, 'string')
    const legacy = await h.call('configs/devices', { sessionId: 's1' })
    assert.equal(legacy.ok, true)
    assert.equal(h.starts[1][1].workspacePath, h.starts[0][1].workspacePath)
    const missing = await h.call('configs/devices', { sessionId: 'no-live-agent', workspacePath: process.cwd() })
    assert.equal(missing.ok, false)
    assert.equal(h.starts.length, 2)
  } finally { await h.controller.close() }
})

test('both Android write paths reject malformed task fields before persisting', async () => {
  const h = host()
  h.config.enabled = true
  await h.controller.refresh()
  try {
    for (const patch of [{ gradleTask: 'assembleDebug && other' }, { applicationId: 'invalid package' }, { launchActivity: 'other.app/.Main' }, { apkPath: '*.apk' }, { apkPath: 'bundle.aab' }]) {
      assert.equal((await h.call('configs/create', { ...android, ...patch })).ok, false)
      assert.equal((await h.callPath('/api/android/tasks/create', 'android/tasks/create', { ...android, ...patch })).ok, false)
    }
    assert.equal((await h.call('configs/list')).value.tasks.length, 0)
  } finally { await h.controller.close() }
})
