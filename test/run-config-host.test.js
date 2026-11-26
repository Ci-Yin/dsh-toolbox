import test from 'node:test'
import assert from 'node:assert/strict'
import { installRunConfigHost } from '../src/run-config/host/index.js'
import { isEnabledLegacyEntry } from '../src/run-config/host/ownership.js'
import { openTaskStore, TaskStore, TASK_STORE_SPEC } from '../src/run-config/host/tasks.js'
import { registerTaskRunnerRpc } from '../src/run-config/host/rpc.js'
import { registerTaskRunnerTool } from '../src/run-config/host/tool/tool.js'
import { registerTaskRunnerApprovalGate, decideTaskRunnerApproval } from '../src/run-config/host/tool/approval.js'
import { registerRunConfigurationSkill } from '../src/run-config/host/skill.js'
import { TASK_RUNNER_ENDPOINTS, RUN_CONFIG_STATUS_ROUTE, RUN_CONFIG_STATUS_ENDPOINT } from '../src/run-config/shared/contract.js'

const deferred = () => {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}
const tick = () => new Promise((resolve) => setImmediate(resolve))
const runtime = {
  openTaskStore, registerTaskRunnerRpc, registerTaskRunnerTool,
  registerTaskRunnerApprovalGate, registerRunConfigurationSkill,
  defineTool: (definition) => definition,
  createUserMessage: (message) => message,
  boundContextSummary: (value) => value,
}

function harness(options = {}) {
  const routes = new Map()
  const tools = new Map()
  const skills = new Map()
  const listeners = new Map()
  const children = []
  const records = new Map()
  let global = { taskOrder: [] }
  let domain
  let opens = 0
  let closes = 0
  let loads = 0
  let reads = 0
  let config = options.config ?? { enabled: false, toolEnabled: false }
  let legacy = options.legacy ?? []
  const services = {
    loader: { entries: () => legacy },
    storageDomain: {
      get() { reads += 1; return domain },
      async open(spec) {
        assert.equal(spec.name, 'task_runner')
        assert.equal(spec.version, 1)
        opens += 1
        if (options.openError) throw options.openError
        if (domain) throw Object.assign(new Error('already open'), { code: 'already-open' })
        if (options.openWait) await options.openWait.promise
        const owned = {
          table: () => ({
            entries: () => records.entries(), get: (id) => records.get(id),
            put: async (id, value) => {
              if (options.putWait) await options.putWait.promise
              records.set(id, value)
            },
            delete: async (id) => records.delete(id),
          }),
          global: { get: () => global, set: async (value) => { global = value } },
          async close() {
            if (options.closeWait) await options.closeWait.promise
            closes += 1
            if (domain === owned) domain = undefined
          },
        }
        domain = owned
        return owned
      },
    },
    tools: {
      get: (name) => tools.get(name),
      register(definition) {
        assert.equal(tools.has(definition.name), false)
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
    skills: {
      register(definition) {
        if (options.skillError) throw new Error('skill failed')
        skills.set(definition.name, definition)
        return () => skills.delete(definition.name)
      },
    },
    agents: { get: () => undefined },
    connection: { fetch: { register(route) {
      if (options.routeError === route.path) throw new Error('route failed')
      assert.equal(routes.has(route.path), false)
      routes.set(route.path, route)
      return async () => routes.delete(route.path)
    } } },
  }
  const makeContext = () => {
    const effects = []
    return {
      ...services,
      logger: { warn() {} },
      get: (name) => services[name],
      on(event, callback) {
        const values = listeners.get(event) ?? new Set()
        values.add(callback)
        listeners.set(event, values)
        const dispose = () => values.delete(callback)
        effects.push(dispose)
        return dispose
      },
      effect(install) { const dispose = install(); effects.push(dispose); return dispose },
      async dispose() { for (const dispose of effects.splice(0).reverse()) await dispose?.() },
    }
  }
  const ctx = makeContext()
  ctx.inject = (names, callback) => {
    const child = makeContext()
    children.push({ names, child, callback })
    callback(child)
    return { dispose: () => child.dispose() }
  }
  const controller = installRunConfigHost(ctx, {
    readConfig: () => config,
    loadRuntime: async () => {
      loads += 1
      if (options.loadError) throw options.loadError
      return options.runtime ?? runtime
    },
  })
  return {
    controller, services, routes, tools, skills, children, records,
    counts: () => ({ opens, closes, loads, reads }),
    emit: async (event) => { for (const callback of listeners.get(event) ?? []) await callback() },
    setConfig: async (value) => { config = value; await controller.refresh() },
    setLegacy: async (value) => { legacy = value; await controller.refresh() },
    rpc: async (endpoint, payload = {}, override = {}) => {
      const path = endpoint === RUN_CONFIG_STATUS_ENDPOINT ? RUN_CONFIG_STATUS_ROUTE : '/api/task-runner/' + endpoint
      const route = routes.get(path)
      assert.ok(route, path)
      return route.fetch(new Request('http://localhost' + path, {
        method: 'POST', body: JSON.stringify({ type: 'client-request', rpcId: 'rpc-1',
          method: endpoint === RUN_CONFIG_STATUS_ENDPOINT ? endpoint : 'task-runner/' + endpoint, payload, ...override }),
      }))
    },
  }
}

test('disabled host serves standard status without reading storage or loading peers', async () => {
  const h = harness()
  await h.controller.refresh()
  assert.deepEqual(h.counts(), { opens: 0, closes: 0, loads: 0, reads: 0 })
  const response = await (await h.rpc(RUN_CONFIG_STATUS_ENDPOINT)).json()
  assert.deepEqual(response, { type: 'server-response', rpcId: 'rpc-1', result: { ok: true, value: {
    provider: 'dsh-toolbox', status: 'disabled', reason: 'disabled',
    capabilities: { tasks: false, command: false, commandLifecycle: false, tool: false, skill: false, unified: false, androidTasks: false, androidDevices: false, androidRun: false, androidLifecycle: false, reorder: false },
  } } })
  assert.equal(h.routes.size, 1)
  await h.controller.close()
  assert.equal(h.routes.size, 0)
})

test('legacy config blocks activation even without tool registration and honors parent disabled', async () => {
  const row = { options: { name: '@xiaoso/dsh-run-config', disabled: false }, disabled: false }
  const h = harness({ config: { enabled: true }, legacy: [row] })
  await h.controller.refresh()
  assert.equal(h.controller.getStatus().reason, 'legacy-enabled')
  assert.equal(h.counts().opens, 0)
  row.disabled = true
  await h.controller.refresh()
  assert.equal(h.controller.getStatus().status, 'ready')
  assert.equal(h.counts().opens, 1)
  await h.controller.close()
  assert.equal(isEnabledLegacyEntry({ options: { name: '@xiaoso/dsh-run-config' }, parent: { entry: { disabled: true } } }), false)
})

test('occupied tools and domains are not borrowed or disposed', async () => {
  const h = harness()
  const peer = { name: 'task_run_config' }
  h.tools.set(peer.name, peer)
  await h.setConfig({ enabled: true })
  assert.equal(h.controller.getStatus().reason, 'tool-owned')
  assert.equal(h.counts().opens, 0)
  await h.controller.close()
  assert.equal(h.tools.get(peer.name), peer)
  const other = harness({ openError: Object.assign(new Error('reserved pending open'), { code: 'already-open' }) })
  await other.setConfig({ enabled: true })
  assert.equal(other.controller.getStatus().reason, 'domain-owned')
  assert.equal(other.counts().closes, 0)
  await other.controller.close()
})

test('ready routes preserve CRUD, tool schema, skill and shutdown ownership', async () => {
  const h = harness()
  await h.setConfig({ enabled: true, toolEnabled: true })
  assert.equal(h.controller.getStatus().status, 'ready')
  assert.equal(h.routes.size, 9)
  assert.equal(h.skills.get('run-configuration').source, 'runtime')
  const create = await (await h.rpc('tasks/create', { name: ' hello ', type: 'llm', scope: 'global', llmPrompt: 'Hi', autoSend: false })).json()
  const task = create.result.value.task
  assert.equal(task.name, 'hello')
  const listed = await h.tools.get('task_run_config').execute({ action: 'list' })
  assert.deepEqual(listed.tasks, [task])
  const updated = await (await h.rpc('tasks/update', { id: task.id, patch: { type: 'command', command: 'echo hello' } })).json()
  assert.equal(updated.result.value.task.llmPrompt, undefined)
  assert.equal(updated.result.value.task.autoSend, undefined)
  assert.equal(updated.result.value.task.command, 'echo hello')
  const copy = await (await h.rpc('tasks/duplicate', { id: task.id })).json()
  await h.rpc('tasks/reorder', { ids: [copy.result.value.task.id, task.id] })
  const list = await (await h.rpc('tasks/list')).json()
  assert.deepEqual(list.result.value.tasks.map((item) => item.id), [copy.result.value.task.id, task.id])
  assert.equal((await (await h.rpc('tasks/delete', { id: task.id })).json()).result.value.deleted, true)
  await h.rpc('client/locale', { locale: 'zh' })
  await h.setConfig({ enabled: false })
  assert.equal(h.routes.size, 1)
  assert.equal(h.tools.size, 0)
  assert.equal(h.skills.size, 0)
  assert.equal(h.counts().closes, 1)
  await h.controller.close()
  assert.equal(h.counts().closes, 1)
})

test('malformed envelopes are rejected and method mismatch uses channel error', async () => {
  const h = harness()
  assert.equal((await h.rpc(RUN_CONFIG_STATUS_ENDPOINT, {}, { type: 'bad' })).status, 400)
  const wrong = await (await h.rpc(RUN_CONFIG_STATUS_ENDPOINT, {}, { method: 'task-runner/tasks/list' })).json()
  assert.equal(wrong.result.error.code, 'bad-request')
  await h.controller.close()
})

test('route and skill failures rollback every owned registration and domain', async () => {
  for (const failure of [{ routeError: '/api/task-runner/tasks/update' }, { skillError: true }]) {
    const h = harness(failure)
    await h.setConfig({ enabled: true, toolEnabled: true })
    assert.equal(h.controller.getStatus().reason, 'initialization-failed')
    assert.equal(h.routes.size, 1)
    assert.equal(h.tools.size, 0)
    assert.equal(h.skills.size, 0)
    assert.equal(h.counts().opens, h.counts().closes)
    await h.controller.close()
  }
})

test('disable during initialization cancels publishing and waits for owned close', async () => {
  const openWait = deferred()
  const closeWait = deferred()
  const h = harness({ openWait, closeWait })
  const starting = h.setConfig({ enabled: true, toolEnabled: true })
  await tick()
  assert.equal(h.controller.getStatus().status, 'starting')
  const disabled = h.setConfig({ enabled: false })
  openWait.resolve()
  await tick()
  assert.equal(h.routes.size, 1)
  let finished = false
  disabled.then(() => { finished = true })
  await tick()
  assert.equal(finished, false)
  closeWait.resolve()
  await starting
  await disabled
  assert.equal(h.controller.getStatus().status, 'disabled')
  assert.equal(h.counts().closes, 1)
  await h.controller.close()
})

test('close during initialization prevents late registration', async () => {
  const openWait = deferred()
  const h = harness({ openWait })
  const starting = h.setConfig({ enabled: true })
  await tick()
  const closing = h.controller.close()
  openWait.resolve()
  await starting
  await closing
  assert.equal(h.routes.size, 0)
  assert.equal(h.counts().opens, h.counts().closes)
})

test('tool-only toggle, repeated enable and service replacement do not overlap stores', async () => {
  const h = harness()
  await h.setConfig({ enabled: true })
  await h.setConfig({ enabled: true, toolEnabled: true })
  assert.equal(h.counts().opens - h.counts().closes, 1)
  const prior = h.counts().opens
  await h.controller.refresh()
  assert.equal(h.counts().opens, prior)
  const scope = h.children.find((entry) => entry.names.includes('storageDomain'))
  await scope.child.dispose()
  await h.controller.refresh()
  assert.equal(h.controller.getStatus().status, 'unavailable')
  scope.callback(scope.child)
  await h.controller.refresh()
  assert.equal(h.controller.getStatus().status, 'ready')
  await h.controller.close()
  assert.equal(h.counts().opens, h.counts().closes)
})

test('partial fake context and missing ownership services fail closed without throwing', async () => {
  const fake = { inject(_names, callback) { callback({ webServer: {} }) }, effect() {} }
  const controller = installRunConfigHost(fake)
  await controller.refresh()
  assert.equal(controller.getStatus().status, 'disabled')
  await controller.close()
  const h = harness()
  h.services.loader = undefined
  await h.setConfig({ enabled: true })
  assert.equal(h.controller.getStatus().reason, 'ownership-unverifiable')
  assert.equal(h.counts().opens, 0)
  await h.controller.close()
})

test('TaskStore domain v1 and serialized concurrent writes retain order and validate enums', async () => {
  const h = harness()
  const store = await openTaskStore(h.services)
  const records = await Promise.all(Array.from({ length: 6 }, (_, id) => store.create({ name: String(id), type: 'llm', scope: 'global' })))
  assert.deepEqual(store.list().map((entry) => entry.id), records.map((entry) => entry.id))
  await assert.rejects(store.create({ name: 'bad', type: 'unknown', scope: 'global' }))
  assert.equal(TASK_STORE_SPEC.version, 1)
  assert.deepEqual(Object.keys(TASK_STORE_SPEC.tables), ['tasks'])
  assert.deepEqual(TASK_STORE_SPEC.global.initial, { taskOrder: [] })
  await store.close()
  await assert.rejects(store.create({ name: 'late', type: 'llm', scope: 'global' }), /closed/)
})

test('rapid off and on before reconciliation restores admission without another store', async () => {
  const h = harness()
  await h.setConfig({ enabled: true })
  const off = h.setConfig({ enabled: false })
  const on = h.setConfig({ enabled: true })
  await off
  await on
  assert.equal(h.controller.getStatus().status, 'ready')
  assert.equal(h.controller.getStatus().capabilities.tasks, true)
  assert.equal((await (await h.rpc('tasks/list')).json()).result.ok, true)
  assert.equal(h.counts().opens, 1)
  await h.controller.close()
})

test('task store can reopen original v1 records and rollback-compatible order', async () => {
  const h = harness()
  const original = { id: 'old-id', name: 'Old', type: 'command', scope: 'global', command: 'echo old',
    notifyLlm: false, createdAt: '2024-01-01T00:00:00Z', updatedAt: '2024-01-01T00:00:00Z' }
  h.records.set(original.id, original)
  const store = await openTaskStore(h.services)
  assert.deepEqual(store.list(), [original])
  await store.reorder(['old-id'])
  await store.close()
  const oldStyleConsumer = new TaskStore(await h.services.storageDomain.open(TASK_STORE_SPEC))
  assert.deepEqual(oldStyleConsumer.list(), [original])
  await oldStyleConsumer.close()
  await h.controller.close()
})

test('disable waits for admitted tool writes before closing the domain', async () => {
  const putWait = deferred()
  const h = harness({ putWait })
  await h.setConfig({ enabled: true, toolEnabled: true })
  const tool = h.tools.get('task_run_config')
  const write = tool.execute({ action: 'create', name: 'Slow', type: 'llm', scope: 'global' })
  await tick()
  let finished = false
  const disable = h.setConfig({ enabled: false }).then(() => { finished = true })
  await tick()
  assert.equal(finished, false)
  assert.equal(h.counts().closes, 0)
  await assert.rejects(tool.execute({ action: 'list' }), /unavailable/)
  putWait.resolve()
  const record = await write
  await disable
  assert.equal(h.records.get(record.task.id).name, 'Slow')
  assert.equal(h.counts().closes, 1)
  await h.controller.close()
})

test('existing command survives disable and keeps the original completion notification', async () => {
  const h = harness()
  const processDone = deferred()
  let hooks
  let killed = 0
  const messages = []
  const agent = { id: 'session-command', status: 'idle', session: { header: { cwd: '/session-root' } },
    followup: (message) => messages.push(message), inject: () => assert.fail('not busy') }
  h.services.agents.get = () => agent
  let controllers = 0
  h.services.jobs = {
    attachController() { controllers += 1; return () => { controllers -= 1 } },
    start(spec) { assert.equal(controllers, 1); hooks = spec.run(); return 'task-running' },
    wait: async () => ({ id: 'task-running', label: 'Long command', kind: 'task', ...await hooks.done }),
    kill: () => { killed += 1 },
  }
  h.services.shell = {
    resolve: (spec) => { assert.equal(spec.workdir, '/session-root'); return spec },
    execute: async () => ({
      done: processDone.promise, exitCode: 0, status: 'completed', signal: null,
      readOutput: () => ({ delta: 'done', lossy: false }), kill: () => { killed += 1 },
    }),
  }
  await h.setConfig({ enabled: true })
  assert.equal(h.controller.getStatus().capabilities.command, true)
  const created = await (await h.rpc('tasks/create', { name: 'Long command', type: 'command', scope: 'global', command: 'echo done' })).json()
  const run = await (await h.rpc('tasks/run', { id: created.result.value.task.id, sessionId: agent.id })).json()
  assert.equal(run.result.value.jobId, 'task-running')
  await h.setConfig({ enabled: false })
  assert.equal(controllers, 0)
  assert.equal(killed, 0)
  processDone.resolve()
  await hooks.done
  await tick()
  assert.equal(messages.length, 1)
  assert.equal(messages[0].source.kind, 'task-runner')
  await h.controller.close()
  assert.equal(killed, 0)
})

test('old plugin enabled during operation causes voluntary release without touching peer tool', async () => {
  const h = harness()
  await h.setConfig({ enabled: true, toolEnabled: true })
  await h.setLegacy([{ options: { name: '@xiaoso/dsh-run-config' }, disabled: false }])
  assert.equal(h.controller.getStatus().status, 'conflict')
  assert.equal(h.routes.size, 1)
  assert.equal(h.counts().closes, 1)
  await h.controller.close()
})

test('LLM tasks cannot reach shell and tool workspace defaults never leak to global', async () => {
  const h = harness()
  await h.setConfig({ enabled: true, toolEnabled: true })
  const tool = h.tools.get('task_run_config')
  await assert.rejects(tool.execute({ action: 'create', name: 'Default' }), /no session workspace/)
  const created = await tool.execute({ action: 'create', name: 'Workspace', llmPrompt: 'Hello' },
    { agent: { session: { header: { cwd: process.cwd() } } } })
  assert.equal(created.task.scope, 'workspace')
  assert.equal(created.task.workspacePath, process.cwd())
  const result = await (await h.rpc('tasks/run', { id: created.task.id, sessionId: 'irrelevant' })).json()
  assert.equal(result.result.ok, false)
  assert.match(result.result.error.message, /not a command task/)
  await h.controller.close()
})

test('missing peers and broken public entry inspection fail closed with stable status', async () => {
  const missing = harness({ loadError: Object.assign(new Error('private path must not leak'), { code: 'ERR_MODULE_NOT_FOUND' }) })
  await missing.setConfig({ enabled: true })
  assert.equal(missing.controller.getStatus().reason, 'missing-dependency')
  assert.equal(missing.counts().opens, 0)
  assert.equal(JSON.stringify(missing.controller.getStatus()).includes('private path'), false)
  await missing.controller.close()
  const h = harness()
  await h.setConfig({ enabled: true })
  h.services.loader.entries = () => { throw new Error('loader failed') }
  await h.controller.refresh()
  assert.equal(h.controller.getStatus().status, 'error')
  assert.equal(h.routes.size, 1)
  assert.equal(h.counts().closes, 1)
  await h.controller.close()
})

test('already-open get handle is not borrowed or closed', async () => {
  const h = harness()
  let closed = 0
  h.services.storageDomain.get = () => ({ close() { closed += 1 } })
  await h.setConfig({ enabled: true })
  assert.equal(h.controller.getStatus().reason, 'domain-owned')
  assert.equal(h.counts().opens, 0)
  await h.controller.close()
  assert.equal(closed, 0)
})

test('controller attachment failure disables only command capability', async () => {
  const h = harness()
  h.services.jobs = {
    attachController() { throw new Error('unavailable controller') },
    start() {}, wait() {},
  }
  h.services.shell = { resolve() {}, execute() {} }
  await h.setConfig({ enabled: true })
  assert.equal(h.controller.getStatus().status, 'ready')
  assert.equal(h.controller.getStatus().capabilities.command, false)
  assert.equal(h.controller.getStatus().capabilities.tasks, true)
  await h.controller.close()
})

test('approval list bypass and writes use owning session policy with fail-closed ask', () => {
  assert.equal(decideTaskRunnerApproval('task_run_config', 'list', {}, undefined), undefined)
  for (const action of ['create', 'update', 'delete', 'duplicate']) {
    assert.equal(decideTaskRunnerApproval('task_run_config', action, {}, undefined).kind, 'ask')
    assert.equal(decideTaskRunnerApproval('task_run_config', action, {}, 'workspace-write').kind, 'ask')
    assert.equal(decideTaskRunnerApproval('task_run_config', action, {}, 'danger-full-access').kind, 'allow')
  }
  assert.equal(TASK_RUNNER_ENDPOINTS.length, 8)
})
