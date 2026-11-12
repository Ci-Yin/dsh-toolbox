import test from 'node:test'
import assert from 'node:assert/strict'
import * as path from 'node:path'
import { TaskStore, TASK_STORE_SPEC } from '../src/run-config/host/tasks.js'
import { AndroidStore, ANDROID_STORE_SPEC } from '../src/run-config/host/android/tasks.js'
import { createConfigRepository } from '../src/run-config/host/repository.js'
import { ConfigViewStore, CONFIG_VIEW_STORE_SPEC, openConfigViewStore } from '../src/run-config/host/view-store.js'
import {
  qualifyConfigId, parseConfigId, configGroup, configGroupKey, groupConfigs,
  orderConfigs, payloadForType, sameConfigGroup,
} from '../src/run-config/shared/config-view.js'

function domain(initial, values = []) {
  let global = structuredClone(initial)
  const records = new Map(values.map(record => [record.id, structuredClone(record)]))
  const writes = []
  let closed = 0
  return {
    records, writes,
    global: {
      get: () => structuredClone(global),
      set: async value => { writes.push(['global', structuredClone(value)]); global = structuredClone(value) },
    },
    table: () => ({
      entries: () => [...records].map(([id, value]) => [id, structuredClone(value)]),
      get: id => { const value = records.get(id); return value === undefined ? undefined : structuredClone(value) },
      put: async (id, value) => { writes.push(['put', id, structuredClone(value)]); records.set(id, structuredClone(value)) },
      delete: async id => { writes.push(['delete', id]); return records.delete(id) },
    }),
    close: async () => { closed += 1 },
    closes: () => closed,
  }
}

function record(id, patch = {}) {
  return { id, name: id, type: 'command', scope: 'global', command: 'echo hello',
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...patch }
}
const androidInput = { name: 'Android', type: 'android', scope: 'global', gradleTask: ':app:assembleDebug',
  apkPath: 'app/build/outputs/apk/debug/app-debug.apk', applicationId: 'dev.example.app', launchActivity: '.MainActivity', deviceSerial: 'exact-serial' }
const androidRecord = (id, patch = {}) => record(id, { ...androidInput, command: undefined, ...patch })
const commandInput = { name: 'Command', type: 'command', scope: 'global', command: 'echo hello' }
const q = qualifyConfigId

function harness({ tasks = [], android = [], order = [], revision = 0, sourceStatus, noView = false } = {}) {
  const taskDomain = domain({ taskOrder: tasks.map(task => task.id) }, tasks)
  const androidDomain = domain({ taskOrder: android.map(task => task.id) }, android)
  const viewDomain = domain({ order, revision })
  const taskStore = new TaskStore(taskDomain)
  const androidStore = new AndroidStore(androidDomain)
  const viewStore = noView ? undefined : new ConfigViewStore(viewDomain)
  const repo = createConfigRepository({ taskStore, androidStore, viewStore, sourceStatus })
  return { repo, taskStore, androidStore, viewStore, taskDomain, androidDomain, viewDomain }
}

const deferred = () => {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

test('qualified ids round-trip exact raw ids and reject ambiguous or invalid forms', () => {
  for (const raw of ['same', 'a:b/c', '百分比 % space', 'task:android:%2F', '😀']) {
    for (const source of ['task', 'android']) assert.deepEqual(parseConfigId(q(source, raw)), { source, recordId: raw })
  }
  assert.notEqual(q('task', 'same'), q('android', 'same'))
  for (const id of ['same', 'other:a', 'task:', 'task:%', 'android:a/b', 'task:%61', 'task:a%2fb', 'task:%ED%A0%80', null]) {
    assert.throws(() => parseConfigId(id), { code: 'invalid-input' })
  }
  assert.throws(() => q('task', ''), { code: 'invalid-input' })
})

test('public groups compare Windows drive and UNC paths without lowercasing POSIX paths', () => {
  const slash = String.fromCharCode(92)
  const windows = ['C:', 'Work', 'Repo'].join(slash)
  const unc = slash + slash + ['Server', 'Share', 'Repo'].join(slash)
  const tasks = [record('current', { scope: 'workspace', workspacePath: windows }), record('global'),
    record('other', { scope: 'workspace', workspacePath: 'D:/Other' })]
  assert.deepEqual(Object.fromEntries(Object.entries(groupConfigs(tasks, 'c:/work/repo/')).map(([key, values]) => [key, values.map(value => value.id)])), {
    current: ['current'], global: ['global'], other: ['other'],
  })
  assert.equal(configGroupKey(tasks[0]), 'workspace:c:/work/repo')
  assert.equal(configGroup(record('unc', { scope: 'workspace', workspacePath: unc }), '//server/share/repo/'), 'current')
  assert.equal(configGroup(record('p', { scope: 'workspace', workspacePath: '/Work/Repo' }), '/work/repo'), 'other')
  assert.equal(configGroup(tasks[0]), 'other')
  assert.equal(sameConfigGroup('workspace:' + windows, 'workspace:c:/work/repo/'), true)
  assert.equal(sameConfigGroup('workspace:/work', 'workspace:/Work'), false)
  assert.equal(sameConfigGroup('workspace:', 'workspace:'), false)
})

test('payload for type preserves shared description but drops previous type and view fields', () => {
  const original = { ...commandInput, id: 'task:raw', recordId: 'raw', source: 'task', description: 'note',
    workspacePath: '/stale', llmPrompt: 'prompt', autoSend: true, ...androidInput, adbPath: '/sdk/adb', apkAnalyzerPath: '/sdk/apkanalyzer' }
  assert.deepEqual(payloadForType(original, 'llm'), { name: 'Android', description: 'note', scope: 'global', type: 'llm', llmPrompt: 'prompt', autoSend: true })
  const android = payloadForType(original, 'android')
  assert.equal(android.description, 'note')
  assert.equal(android.gradleTask, ':app:assembleDebug')
  assert.equal(android.adbPath, '/sdk/adb')
  assert.equal(android.apkAnalyzerPath, '/sdk/apkanalyzer')
  for (const key of ['command', 'llmPrompt', 'id', 'recordId', 'source', 'workspacePath']) assert.equal(key in android, false)
  assert.throws(() => payloadForType(original, 'future'), { code: 'invalid-input' })
})

test('list is async, joins colliding raw ids, retains Android fields and never changes v1 domains', async () => {
  const h = harness({ tasks: [record('shared', { description: 'task note' })], android: [androidRecord('shared', { description: 'android note' })] })
  const before = [h.taskDomain.global.get(), h.androidDomain.global.get(), h.viewDomain.global.get()]
  const listing = h.repo.list()
  assert.equal(typeof listing.then, 'function')
  const result = await listing
  assert.deepEqual(result.tasks.map(task => [task.id, task.recordId, task.source]), [['task:shared', 'shared', 'task'], ['android:shared', 'shared', 'android']])
  assert.equal(result.tasks[1].description, 'android note')
  assert.equal(result.tasks[1].deviceSerial, 'exact-serial')
  assert.deepEqual(result.sources, { task: { status: 'ready' }, android: { status: 'ready' }, view: { status: 'ready' } })
  assert.equal(result.revision, 0)
  assert.deepEqual([h.taskDomain.global.get(), h.androidDomain.global.get(), h.viewDomain.global.get()], before)
  assert.equal(h.taskDomain.writes.length + h.androidDomain.writes.length + h.viewDomain.writes.length, 0)
  assert.equal(TASK_STORE_SPEC.name, 'task_runner')
  assert.equal(TASK_STORE_SPEC.version, 1)
  assert.equal(ANDROID_STORE_SPEC.name, 'toolbox_android_run_configs')
})

test('CRUD routes by source, preserves canonical scopes, and rejects in-place cross-source conversion', async () => {
  const h = harness({ tasks: [record('shared')], android: [androidRecord('shared')] })
  await assert.rejects(h.repo.update('task:shared', androidInput), { code: 'copy-required' })
  await assert.rejects(h.repo.update('android:shared', { type: 'command' }), { code: 'copy-required' })
  await assert.rejects(h.repo.update('task:shared', { source: 'android' }), { code: 'copy-required' })
  assert.equal(h.taskDomain.writes.length + h.androidDomain.writes.length, 0)
  const copy = await h.repo.create({ ...androidInput, description: 'Android note' })
  assert.equal(copy.source, 'android')
  assert.equal(copy.description, 'Android note')
  assert.equal((await h.repo.update(copy.id, { description: 'Updated Android note' })).description, 'Updated Android note')
  assert.equal(h.taskStore.get('shared').type, 'command')
  assert.equal(h.androidStore.list().length, 2)
  const changed = await h.repo.update('task:shared', { type: 'llm', llmPrompt: 'prompt', description: 'kept' })
  assert.equal(changed.type, 'llm')
  assert.equal(changed.description, 'kept')
  assert.equal('command' in changed, false)
  const created = await h.repo.create({ ...commandInput, scope: 'workspace', workspacePath: './repository-only-test' })
  assert.equal(created.workspacePath, path.resolve('./repository-only-test'))
  const moved = await h.repo.update(created.id, { scope: 'global' })
  assert.equal('workspacePath' in moved, false)
  const duplicated = await h.repo.duplicate('android:shared')
  assert.notEqual(duplicated.id, 'android:shared')
  assert.equal(duplicated.applicationId, androidInput.applicationId)
  assert.equal(await h.repo.delete('task:shared'), true)
  assert.equal(await h.repo.delete('task:shared'), false)
  assert.equal((await h.repo.get('android:shared')).recordId, 'shared')
  assert.equal(await h.repo.get('task:shared'), undefined)
  assert.deepEqual(h.viewDomain.writes, [])
})

test('update timestamp CAS and failed inputs do not poison the repository queue', async () => {
  const h = harness({ tasks: [record('a')] })
  await assert.rejects(h.repo.update('task:a', { name: 'lost update' }, { expectedUpdatedAt: 'stale' }), { code: 'conflict' })
  assert.equal(h.taskStore.get('a').name, 'a')
  await assert.rejects(h.repo.create(null), { code: 'invalid-input' })
  await assert.rejects(h.repo.update('task:a', null), { code: 'invalid-input' })
  await assert.rejects(h.repo.get('a'), { code: 'invalid-input' })
  const value = await h.repo.update('task:a', { name: 'fresh' }, { expectedUpdatedAt: '2026-01-01T00:00:00.000Z' })
  assert.equal(value.name, 'fresh')
})

test('unified reorder commits only view metadata; legacy facade reorder commits only its original source', async () => {
  const h = harness({ tasks: [record('a'), record('b')], android: [androidRecord('x')] })
  assert.deepEqual(await h.repo.reorder({ groupKey: 'global', ids: ['android:x', 'task:b', 'task:a'], revision: 0 }), { revision: 1 })
  assert.deepEqual(h.viewDomain.global.get(), { order: ['android:x', 'task:b', 'task:a'], revision: 1 })
  assert.deepEqual(h.taskDomain.writes, [])
  assert.deepEqual(h.androidDomain.writes, [])
  assert.deepEqual((await h.repo.list()).tasks.map(task => task.id), ['android:x', 'task:b', 'task:a'])
  const facade = h.repo.source('task')
  assert.equal(Array.isArray(facade.list()), true)
  assert.equal(facade.get('a').id, 'a')
  await facade.reorder(['b', 'a'])
  assert.deepEqual(h.taskDomain.global.get(), { taskOrder: ['b', 'a'] })
  assert.equal(h.viewDomain.writes.length, 1)
  assert.deepEqual(facade.list().map(task => task.id), ['b', 'a'])
  assert.deepEqual((await h.repo.list()).tasks.map(task => task.id), ['android:x', 'task:b', 'task:a'])
})

test('group reorder validates complete permutation and rejects mixed workspaces, unknowns and stale revisions', async () => {
  const h = harness({ tasks: [record('global'), record('a', { scope: 'workspace', workspacePath: 'C:/Work' }), record('other', { scope: 'workspace', workspacePath: 'D:/Other' })],
    android: [androidRecord('b', { scope: 'workspace', workspacePath: 'c:/work/' })], order: ['task:global', 'task:a', 'task:other', 'android:b'] })
  for (const ids of [['task:a'], ['task:a', 'task:a'], ['task:a', 'task:other'], ['task:a', 'task:missing']]) {
    await assert.rejects(h.repo.reorder({ groupKey: 'workspace:c:/work', ids, revision: 0 }))
  }
  assert.equal(h.viewDomain.writes.length, 0)
  await h.repo.reorder({ groupKey: 'workspace:C:/WORK', ids: ['android:b', 'task:a'], revision: 0 })
  assert.deepEqual(h.viewDomain.global.get(), { order: ['task:global', 'android:b', 'task:other', 'task:a'], revision: 1 })
  await assert.rejects(h.repo.reorder({ groupKey: 'global', ids: ['task:global'], revision: 0 }), { code: 'conflict' })
  assert.equal(h.viewDomain.writes.length, 1)
})

test('concurrent CAS orders cannot overwrite each other', async () => {
  const h = harness({ tasks: [record('a'), record('b')] })
  const results = await Promise.allSettled([
    h.repo.reorder({ groupKey: 'global', ids: ['task:b', 'task:a'], revision: 0 }),
    h.repo.reorder({ groupKey: 'global', ids: ['task:a', 'task:b'], revision: 0 }),
  ])
  assert.equal(results[0].status, 'fulfilled')
  assert.equal(results[1].reason.code, 'conflict')
  assert.equal(h.viewDomain.writes.length, 1)
})

test('unavailable Android is explicit, its order survives edits and reorder, and recovery restores it', async () => {
  const sourceStatus = { current: { android: { status: 'unavailable', reason: 'already-open' } } }
  const h = harness({ tasks: [record('a'), record('b')], android: [androidRecord('x')], order: ['task:a', 'android:x', 'task:b'], sourceStatus })
  const initial = await h.repo.list()
  assert.deepEqual(initial.sources.android, { status: 'unavailable', reason: 'already-open' })
  assert.deepEqual(initial.tasks.map(task => task.id), ['task:a', 'task:b'])
  await assert.rejects(h.repo.get('android:x'), { code: 'source-unavailable' })
  await assert.rejects(h.repo.create(androidInput), { code: 'source-unavailable' })
  await assert.rejects(h.repo.reorder({ groupKey: 'global', ids: ['android:x', 'task:b', 'task:a'], revision: 0 }), { code: 'source-unavailable' })
  await h.repo.reorder({ groupKey: 'global', ids: ['task:b', 'task:a'], revision: 0 })
  assert.deepEqual(h.viewDomain.global.get().order, ['task:b', 'android:x', 'task:a'])
  await h.repo.update('task:a', { name: 'works' })
  sourceStatus.current.android = { status: 'ready' }
  assert.deepEqual((await h.repo.list()).tasks.map(task => task.id), ['task:b', 'android:x', 'task:a'])
  assert.deepEqual(h.androidDomain.writes, [])
})

test('read exceptions report unavailable rather than healthy empty and do not delete metadata', async () => {
  const h = harness({ tasks: [record('a')], android: [androidRecord('x')], order: ['android:x', 'task:a'] })
  const list = h.androidStore.list.bind(h.androidStore)
  h.androidStore.list = () => { throw Object.assign(new Error('read failed'), { code: 'invalid-record' }) }
  const failed = await h.repo.list()
  assert.deepEqual(failed.sources.android, { status: 'unavailable', reason: 'invalid-record' })
  assert.deepEqual(h.viewDomain.writes, [])
  h.androidStore.list = list
  assert.deepEqual((await h.repo.list()).tasks.map(task => task.id), ['android:x', 'task:a'])
})

test('view unavailable disables only reorder, not source CRUD or raw facades', async () => {
  const h = harness({ noView: true, tasks: [record('a')], sourceStatus: { view: { status: 'unavailable', reason: 'view-open-failed' } } })
  const initial = await h.repo.list()
  assert.equal(initial.revision, null)
  assert.deepEqual(initial.sources.view, { status: 'unavailable', reason: 'view-open-failed' })
  await assert.rejects(h.repo.reorder({ groupKey: 'global', ids: ['task:a'], revision: 0 }), { code: 'view-unavailable' })
  const created = await h.repo.create(commandInput)
  await h.repo.update(created.id, { description: 'still writable' })
  await h.repo.duplicate(created.id)
  await h.repo.delete(created.id)
  await h.repo.source('task').reorder(['a'])
  assert.equal((await h.repo.get('task:a')).id, 'task:a')
  await h.repo.setSource('view', new ConfigViewStore(h.viewDomain))
  assert.equal((await h.repo.list()).revision, 0)
  const view = h.repo.stores.view
  view.get = () => { throw new Error('view read failed') }
  const failed = await h.repo.list()
  assert.equal(failed.sources.view.status, 'unavailable')
  assert.equal(failed.revision, null)
  assert.equal(failed.tasks.length, 2)
})

test('all legacy and unified mutations share one queue even across sources', async () => {
  const entered = deferred()
  const release = deferred()
  const operations = []
  let raw = record('a')
  const store = {
    list: () => [raw], get: () => raw,
    update: async (id, patch) => {
      operations.push('update-start')
      const snapshot = raw
      entered.resolve()
      await release.promise
      raw = { ...snapshot, ...patch }
      operations.push('update-end')
      return raw
    },
    create: async value => { operations.push('task-create'); return { ...record('new'), ...value } },
  }
  const android = { create: async value => { operations.push('android-create'); return { ...androidRecord('new'), ...value } } }
  const repo = createConfigRepository({ taskStore: store, androidStore: android })
  const old = repo.source('task').update('a', { name: 'legacy' })
  await entered.promise
  const create = repo.create(androidInput)
  const updated = repo.update('task:a', { description: 'unified' })
  assert.deepEqual(operations, ['update-start'])
  release.resolve()
  const results = await Promise.all([old, create, updated])
  assert.equal(results[0].id, 'a')
  assert.equal(results[1].id, 'android:new')
  assert.equal(results[2].name, 'legacy')
  assert.equal(results[2].description, 'unified')
  assert.deepEqual(operations, ['update-start', 'update-end', 'android-create', 'update-start', 'update-end'])
})

test('queued create and reorder membership validation cannot lose a concurrent new record', async () => {
  const h = harness({ tasks: [record('a')] })
  const created = h.repo.source('task').create(commandInput)
  const order = h.repo.reorder({ groupKey: 'global', ids: ['task:a'], revision: 0 })
  assert.equal((await created).type, 'command')
  await assert.rejects(order, { code: 'invalid-order' })
  assert.equal(h.viewDomain.writes.length, 0)
})

test('view spec stores only order/revision and exclusive open never borrows another domain', async () => {
  assert.equal(CONFIG_VIEW_STORE_SPEC.name, 'toolbox_run_config_view')
  assert.equal(CONFIG_VIEW_STORE_SPEC.version, 1)
  assert.deepEqual(CONFIG_VIEW_STORE_SPEC.global.initial, { order: [], revision: 0 })
  assert.deepEqual(Object.keys(CONFIG_VIEW_STORE_SPEC.tables), [])
  assert.throws(() => CONFIG_VIEW_STORE_SPEC.global.schema.parse({ order: [], revision: 0, tasks: [] }))
  const d = domain({ order: [], revision: 0 })
  let opens = 0
  await assert.rejects(openConfigViewStore({ storageDomain: { get: () => d, open: async () => { opens += 1; return d } } }), { code: 'already-open' })
  assert.equal(opens, 0)
  assert.equal(d.closes(), 0)
  const store = await openConfigViewStore({ storageDomain: { get: () => undefined, open: async spec => { assert.equal(spec, CONFIG_VIEW_STORE_SPEC); assert.deepEqual(Object.keys(spec.tables), []); spec.global.schema.parse(spec.global.initial); return d } } })
  await store.close()
  await store.close()
  assert.equal(d.closes(), 1)
  const bad = domain({ order: [], revision: 'bad' })
  await assert.rejects(openConfigViewStore({ storageDomain: { get: () => undefined, open: async () => bad } }))
  assert.equal(bad.closes(), 1)
})

test('view store atomic CAS failures retain old state and close drains accepted writes', async () => {
  const d = domain({ order: [], revision: 0 })
  const store = new ConfigViewStore(d)
  const set = d.global.set
  d.global.set = async () => { throw new Error('durable set failed') }
  await assert.rejects(store.reorder(['task:a'], 0), /durable set failed/)
  assert.deepEqual(store.get(), { order: [], revision: 0 })
  d.global.set = set
  const ids = ['task:a']
  const saving = store.reorder(ids, 0)
  ids.push('task:b')
  const closing = store.close()
  await assert.rejects(store.reorder(['task:b'], 0), { code: 'view-unavailable' })
  await saving
  await closing
  assert.deepEqual(d.global.get(), { order: ['task:a'], revision: 1 })
  assert.equal(d.closes(), 1)
})

test('view close retries a failed owned-domain close while writes remain closed', async () => {
  const d = domain({ order: [], revision: 0 })
  const store = new ConfigViewStore(d)
  const released = deferred()
  let attempts = 0
  const close = d.close
  d.close = async () => {
    attempts += 1
    if (attempts === 1) {
      await released.promise
      throw new Error('close failed once')
    }
    return close()
  }
  const first = store.close()
  assert.equal(store.close(), first)
  await assert.rejects(store.reorder(['task:a'], 0), { code: 'view-unavailable' })
  released.resolve()
  await assert.rejects(first, /close failed once/)
  assert.equal(attempts, 1)
  assert.equal(d.closes(), 0)
  assert.throws(() => store.get(), { code: 'view-unavailable' })
  await assert.rejects(store.reorder(['task:a'], 0), { code: 'view-unavailable' })
  const retry = store.close()
  assert.notEqual(retry, first)
  assert.equal(store.close(), retry)
  await retry
  await store.close()
  assert.equal(attempts, 2)
  assert.equal(d.closes(), 1)
  assert.deepEqual(d.writes, [])
})

test('repository close drains accepted operations without closing stores owned by the host', async () => {
  const h = harness()
  const create = h.repo.create(commandInput)
  const closing = h.repo.close()
  const created = await create
  assert.equal(created.source, 'task')
  await closing
  await assert.rejects(h.repo.list(), { code: 'repository-closed' })
  assert.throws(() => h.repo.source('task').list(), { code: 'repository-closed' })
  assert.equal(h.taskDomain.closes() + h.androidDomain.closes() + h.viewDomain.closes(), 0)
})

test('source get failures and unknown explicit statuses cannot masquerade as healthy records', async () => {
  const h = harness({ android: [androidRecord('a')] })
  const get = h.androidStore.get.bind(h.androidStore)
  h.androidStore.get = () => { throw new Error('source read failed') }
  await assert.rejects(h.repo.get('android:a'), { code: 'source-unavailable', source: 'android' })
  h.androidStore.get = get
  assert.equal((await h.repo.get('android:a')).recordId, 'a')
  for (const status of ['unknown', 'available', { status: 'starting' }, {}, null, false]) {
    const repo = createConfigRepository({ taskStore: h.taskStore, androidStore: h.androidStore, sourceStatus: { android: status } })
    const result = await repo.list()
    assert.equal(result.sources.android.status, 'unavailable')
    assert.equal(result.tasks.length, 0)
  }
})

test('legacy facade CRUD stays raw while rejecting source conversion and recovering failed writes', async () => {
  const h = harness()
  const facade = h.repo.source('android')
  assert.equal(facade, h.repo.source('android'))
  const raw = await facade.create(androidInput)
  assert.equal(raw.id.includes('android:'), false)
  assert.equal(raw.source, undefined)
  await assert.rejects(facade.update(raw.id, { type: 'command' }), { code: 'copy-required' })
  await assert.rejects(facade.create(null), { code: 'invalid-input' })
  const updated = await facade.update(raw.id, { description: 'raw shape' })
  assert.equal(updated.description, 'raw shape')
  assert.equal(updated.recordId, undefined)
  const copy = await facade.duplicate(raw.id)
  assert.notEqual(copy.id, raw.id)
  assert.equal(await facade.delete(raw.id), true)
  assert.equal(facade.get(raw.id), undefined)
  assert.deepEqual(h.viewDomain.writes, [])
})

test('invalid view metadata degrades sorting only and valid order cannot contain duplicate or raw ids', async () => {
  const schema = CONFIG_VIEW_STORE_SPEC.global.schema
  for (const order of [['raw'], ['task:a', 'task:a'], ['task:%61']]) assert.equal(schema.safeParse({ order, revision: 0 }).success, false)
  const h = harness({ tasks: [record('a')] })
  await h.viewDomain.global.set({ order: ['raw'], revision: 0 })
  const listing = await h.repo.list()
  assert.equal(listing.sources.view.status, 'unavailable')
  assert.equal(listing.revision, null)
  assert.equal(listing.tasks[0].id, 'task:a')
  const updated = await h.repo.update('task:a', { name: 'not blocked' })
  assert.equal(updated.name, 'not blocked')
})

test('ordering never drops unknown current records and ignores missing metadata ids', () => {
  const records = [record('task:a'), record('android:b'), record('task:c')]
  assert.deepEqual(orderConfigs(records, ['android:missing', 'android:b', 'android:b']).map(value => value.id), ['android:b', 'task:a', 'task:c'])
})
