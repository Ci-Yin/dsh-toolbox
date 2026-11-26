import test from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createRunConfigClient, RUN_CONFIG_SLOTS, normalizeStatus, slotBlocker } from '../src/run-config/client/install.js'
import { createRunConfigSettings } from '../src/run-config/client/settings.js'
import { createTaskRunnerStore } from '../src/run-config/client/core/store.js'
import { consumePendingRun } from '../src/run-config/client/core/pending-run.js'
import { heroWorkspace, heroVisibleTasks } from '../src/run-config/client/core/hero-run.js'
import { nextCreateInput } from '../src/run-config/client/core/create-input.js'
import { toDraft, sameAsTask, draftSignature } from '../src/run-config/client/core/draft.js'
import { cssText } from '../src/run-config/client/styles.js'

const tick = async () => { for (let i = 0; i < 8; i++) await Promise.resolve() }
const ready = () => ({ provider: 'dsh-toolbox', status: 'ready', reason: 'ready', capabilities: { tasks: true, command: true, tool: false, skill: false, unified: true, androidTasks: true, androidDevices: true, androidRun: true, reorder: true } })
const primitive = props => React.createElement('span', null, props.children)
const primitives = new Proxy({ Modal: primitive, Button: primitive, Tooltip: primitive, Toast: primitive }, { get: (target, key) => target[key] ?? primitive })

function fakeHost({ enabled = true, status = ready(), missing = [], legacy = false } = {}) {
  let formSnapshot = { status: 'ready', writable: true, revision: 1, value: { identity: { secret: 'keep' }, runConfig: { enabled, toolEnabled: false } } }
  const formListeners = new Set()
  const slotsListeners = new Map(RUN_CONFIG_SLOTS.map(name => [name, new Set()]))
  const entries = new Map(RUN_CONFIG_SLOTS.map(name => [name, []]))
  if (legacy) entries.get(RUN_CONFIG_SLOTS[0]).push({ id: 'task-runner' })
  const calls = []
  const effects = []
  const mutations = []
  const localeListeners = new Set()
  const form = {
    getSnapshot: () => formSnapshot,
    subscribe: fn => { formListeners.add(fn); return () => formListeners.delete(fn) },
    mutate: async ops => {
      mutations.push(ops)
      const config = { ...formSnapshot.value.runConfig }
      for (const op of ops) config[op.path[1]] = op.value
      formSnapshot = { ...formSnapshot, revision: formSnapshot.revision + 1, value: { ...formSnapshot.value, runConfig: config } }
      for (const fn of [...formListeners]) fn()
      return true
    },
  }
  const slots = {
    entriesOfSlot: name => entries.get(name),
    subscribe: (name, fn) => { slotsListeners.get(name).add(fn); return () => slotsListeners.get(name).delete(fn) },
    inject: (_, fn) => fn(),
    register: (options, Component) => {
      const entry = { ...options, Component }
      entries.get(options.name).push(entry)
      emit(options.name)
      return () => { entries.set(options.name, entries.get(options.name).filter(item => item !== entry)); emit(options.name) }
    },
  }
  function emit(name) { for (const fn of [...slotsListeners.get(name)]) fn() }
  const connection = { rpc: { call: async (channel, endpoint, args) => {
    calls.push({ channel, endpoint, args })
    if (endpoint === 'dsh-toolbox/run-config/status') return { ok: true, value: status }
    if (endpoint === 'task-runner/client/locale') return { ok: true, value: {} }
    if (endpoint === 'dsh-toolbox/run-config/configs/list') return { ok: true, value: { tasks: [] } }
    throw new Error('Unexpected fake RPC: ' + endpoint)
  } } }
  const services = {
    configForms: { get: namespace => { assert.equal(namespace, 'dsh-toolbox'); return form } },
    locale: { getLocale: () => ({ active: 'en' }), subscribe: fn => { localeListeners.add(fn); return () => localeListeners.delete(fn) }, register: () => () => {} },
    slots, connection, conversation: {}, sessions: {}, workspaces: {}, uiWorkspace: {},
  }
  const ctx = {
    ...services, get: name => services[name],
    effect: fn => { const off = fn(); effects.push(off); return off },
    inject: (keys, fn) => {
      if (keys.some(key => missing.includes(key))) return { dispose() {} }
      const cleanup = fn(ctx)
      return { dispose: () => cleanup?.() }
    },
    on: () => () => {},
  }
  return { ctx, form, slots, entries, calls, mutations, emit,
    setStatus: value => { status = value },
    setLegacy: value => { entries.get(RUN_CONFIG_SLOTS[0]).push(value); emit(RUN_CONFIG_SLOTS[0]) },
    remove: (name, id) => { entries.set(name, entries.get(name).filter(item => item.id !== id)); emit(name) },
    subscriptions: () => formListeners.size + localeListeners.size + [...slotsListeners.values()].reduce((sum, set) => sum + set.size, 0),
  }
}

test('disabled never resolves primitives, mounts slots, or reads task library', async () => {
  const host = fakeHost({ enabled: false })
  let loads = 0
  const client = createRunConfigClient({ React, getPrimitives: () => { loads++; return primitives } })
  const off = client.apply(host.ctx)
  await tick()
  assert.equal(loads, 0)
  assert.equal(client.getSnapshot().host.status, 'disabled')
  assert.equal(host.calls.filter(call => call.endpoint.includes('tasks/')).length, 0)
  assert.equal([...host.entries.values()].flat().length, 0)
  const html = renderToStaticMarkup(React.createElement(client.SettingsSection))
  assert.match(html, /Enable run-configuration takeover/)
  assert.match(html, /not included/)
  assert.equal(loads, 0)
  off(); off()
  assert.equal(host.subscriptions(), 0)
})

test('status ready mounts original three slots; late legacy registration releases all and removal remounts', async () => {
  const host = fakeHost()
  const client = createRunConfigClient({ React, getPrimitives: () => primitives })
  const off = client.apply(host.ctx)
  try {
    await tick()
    assert.equal(client.getSnapshot().mounted, true)
    assert.deepEqual([...host.entries.values()].map(items => items.length), [1, 1, 1])
    assert.equal(host.entries.get(RUN_CONFIG_SLOTS[2])[0].priority, -10)
    host.setLegacy({ id: 'task-runner' })
    assert.equal(client.getSnapshot().mounted, false)
    assert.equal(client.getSnapshot().host.reason, 'legacy-slots')
    assert.deepEqual([...host.entries.values()].map(items => items.length), [1, 0, 0])
    host.remove(RUN_CONFIG_SLOTS[0], 'task-runner')
    assert.equal(client.getSnapshot().mounted, true)
    assert.ok(host.calls.every(call => call.channel === '/api'))
  } finally { off() }
  assert.equal([...host.entries.values()].flat().length, 0)
  assert.equal(host.subscriptions(), 0)
})

test('non-ready or wrong provider cannot mount; missing optional services do not break settings', async () => {
  for (const status of ['disabled', 'starting', 'conflict', 'unavailable', 'error']) {
    const host = fakeHost({ status: { ...ready(), status } })
    const client = createRunConfigClient({ React, getPrimitives: () => { throw new Error('must not load') } })
    const off = client.apply(host.ctx)
    await tick()
    assert.equal(client.getSnapshot().mounted, false)
    off()
  }
  assert.equal(normalizeStatus({ ...ready(), provider: 'legacy' }).status, 'unavailable')
  const host = fakeHost({ missing: ['conversation'] })
  const client = createRunConfigClient({ React, getPrimitives: () => { throw new Error('must not load') } })
  const off = client.apply(host.ctx)
  assert.equal(client.getSnapshot().settings.status, 'ready')
  assert.equal(client.getSnapshot().mounted, false)
  off()
  const noInject = client.apply({})
  assert.equal(typeof noInject, 'function')
  noInject()
})

test('settings uses narrow mutate paths, preserves identity and independent tool preference', async () => {
  const host = fakeHost({ enabled: false })
  const adapter = createRunConfigSettings(host.form)
  const initial = adapter.getSnapshot()
  assert.equal(adapter.getSnapshot(), initial)
  await adapter.set('toolEnabled', true)
  assert.deepEqual(host.mutations, [[{ op: 'set', path: ['runConfig', 'toolEnabled'], value: true }]])
  assert.deepEqual(adapter.getSnapshot().value, { enabled: false, toolEnabled: true })
  assert.deepEqual(host.form.getSnapshot().value.identity, { secret: 'keep' })
  await adapter.set('enabled', true)
  await adapter.set('enabled', false)
  assert.equal(adapter.getSnapshot().value.toolEnabled, true)
  assert.equal(await adapter.set('identity', true), false)
})

test('slot ownership does not supersede higher priority and understands original locale marker', () => {
  const slots = entry => ({ entriesOfSlot: name => name === RUN_CONFIG_SLOTS[2] ? [entry] : [] })
  assert.equal(slotBlocker(slots({ id: 'other', priority: -20 })), 'priority-owned')
  assert.equal(slotBlocker(slots({ locale: 'task-runner', priority: 0 })), 'legacy-slots')
  assert.equal(slotBlocker(slots({ id: 'native', priority: 0 })), null)
})

test('pending handoff claims exactly once, only for addressed session and after load', () => {
  const store = createTaskRunnerStore()
  const pending = { sessionId: 's1', taskId: 't1' }
  store.requestPendingRun(pending)
  let starts = 0
  const handoff = { pending, sessionId: 's2', tasksLoaded: true, canStart: true, visible: [{ id: 't1', type: 'llm' }], clearPendingRun: store.clearPendingRun, start: () => starts++, reportUnavailable: () => {} }
  assert.equal(consumePendingRun(handoff).kind, 'ignored')
  handoff.sessionId = 's1'; handoff.tasksLoaded = false
  assert.equal(consumePendingRun(handoff).kind, 'deferred')
  handoff.tasksLoaded = true
  assert.equal(consumePendingRun(handoff).kind, 'started')
  assert.equal(consumePendingRun(handoff).kind, 'ignored')
  assert.equal(starts, 1)
})

test('hero requires explicit workspace and only shows LLM; draft values survive reorder', () => {
  const workspaces = [{ workspaceId: 'w1', path: '/w1' }]
  assert.equal(heroWorkspace(workspaces, undefined), undefined)
  const tasks = [{ id: 'global', type: 'llm', scope: 'global' }, { id: 'command', type: 'command', scope: 'global' }, { id: 'other', type: 'llm', scope: 'workspace', workspacePath: '/w2' }]
  assert.deepEqual(heroVisibleTasks(tasks, '/w1').map(task => task.id), ['global'])
  assert.equal(nextCreateInput({ workspaces: [], currentCwd: undefined }).kind, 'refuse')
  const task = { ...tasks[0], name: 'Task' }
  assert.equal(sameAsTask(toDraft(task), task), true)
  assert.equal(draftSignature(task), draftSignature({ ...task, order: 99 }))
  const store = createTaskRunnerStore()
  store.saveDraft('global', { name: 'unsaved' })
  store.suspend(); store.bumpRevision()
  assert.equal(store.getDraft('global').name, 'unsaved')
  assert.equal(createTaskRunnerStore().getDraft('global'), undefined)
  assert.match(cssText, /dsh-toolbox-run-config-run-config-dialog-dialog/)
})

test('late status response after cleanup cannot mount, and old RPC lease never revives', async () => {
  const host = fakeHost()
  const client = createRunConfigClient({ React, getPrimitives: () => primitives })
  let resolveStatus
  host.ctx.connection.rpc.call = () => new Promise(resolve => { resolveStatus = resolve })
  const off = client.apply(host.ctx)
  off()
  resolveStatus({ ok: true, value: ready() })
  await tick()
  assert.equal(client.getSnapshot().mounted, false)
  assert.equal(host.subscriptions(), 0)

  const host2 = fakeHost()
  const off2 = client.apply(host2.ctx)
  try {
    await tick()
    const oldRpc = host2.entries.get(RUN_CONFIG_SLOTS[0])[0].inject().rpc
    const originalCall = host2.ctx.connection.rpc.call
    let resolveMutation
    host2.ctx.connection.rpc.call = () => new Promise(resolve => { resolveMutation = resolve })
    const pendingMutation = oldRpc.call('tasks/update', { id: 'old', patch: { name: 'late' } })
    host2.ctx.connection.rpc.call = originalCall
    host2.setLegacy({ id: 'task-runner' })
    host2.remove(RUN_CONFIG_SLOTS[0], 'task-runner')
    assert.equal(client.getSnapshot().mounted, true)
    resolveMutation({ ok: true, value: { task: { id: 'old', name: 'late' } } })
    await assert.rejects(pendingMutation, /inactive/)
    await assert.rejects(oldRpc.call('tasks/run', { id: 'never', sessionId: 's1' }), /inactive/)
    assert.equal(host2.calls.filter(call => call.endpoint === 'task-runner/tasks/run').length, 0)
    await host2.form.mutate([{ op: 'set', path: ['runConfig', 'enabled'], value: false }])
    await tick()
    let resolveNext
    host2.ctx.connection.rpc.call = () => new Promise(resolve => { resolveNext = resolve })
    await host2.form.mutate([{ op: 'set', path: ['runConfig', 'enabled'], value: true }])
    assert.equal(client.getSnapshot().mounted, false)
    assert.equal(client.getSnapshot().host.status, 'starting')
    resolveNext({ ok: true, value: { ...ready(), status: 'conflict' } })
    await tick()
    assert.equal(client.getSnapshot().mounted, false)
  } finally { off2() }
})

test('partial service setup rollback releases earlier subscriptions and keeps settings usable', () => {
  const host = fakeHost()
  const original = host.slots.subscribe
  let subscriptions = 0
  host.slots.subscribe = (name, fn) => {
    if (++subscriptions === 2) throw new Error('fake service failure')
    return original(name, fn)
  }
  const client = createRunConfigClient({ React, getPrimitives: () => primitives })
  const off = client.apply(host.ctx)
  assert.equal(client.getSnapshot().settings.status, 'ready')
  assert.equal(client.getSnapshot().mounted, false)
  // The surviving settings/locale observers belong to the independent settings scope.
  assert.equal(host.subscriptions(), 2)
  off()
  assert.equal(host.subscriptions(), 0)
})

test('pending LLM handoff cannot turn into a shell command after a concurrent task edit', () => {
  const store = createTaskRunnerStore()
  const pending = { sessionId: 's1', taskId: 'edited' }
  store.requestPendingRun(pending)
  let unavailable = 0
  const outcome = consumePendingRun({ pending, sessionId: 's1', tasksLoaded: true, canStart: true,
    visible: [{ id: 'edited', type: 'command' }], clearPendingRun: store.clearPendingRun,
    reportUnavailable: () => unavailable++, start: () => assert.fail('must not run changed command'),
  })
  assert.equal(outcome.kind, 'unavailable')
  assert.equal(unavailable, 1)
})

test('command lifecycle capability is independently normalized without assuming old host support', () => {
  assert.equal(normalizeStatus(ready()).capabilities.commandLifecycle, false)
  const supported = normalizeStatus({ ...ready(), capabilities: { ...ready().capabilities, commandLifecycle: true, androidLifecycle: false } })
  assert.equal(supported.capabilities.commandLifecycle, true)
  assert.equal(supported.capabilities.androidLifecycle, false)
})
