import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createMobileModeController } from '../src/mobile-mode/controller.js'

function fixture({ config, stored, parentFails = false, childInitiallyOff = false } = {}) {
  const own = new Map([['parent', true], ['child', !childInitiallyOff], ['other', true]])
  const calls = []
  let saved = stored ?? { version: 1, entries: [] }
  let clock = 0
  let controller
  const rows = () => [...own.keys()].filter(id => id !== 'child' || own.get('parent')).map(id => ({
    entryId: id, moduleName: `third-party-${id}`, enabled: own.get(id), patchId: id,
  }))
  const graph = () => ({ source: 'loader', dependenciesKnown: false, entries: rows().map(row => ({
    ...row, parentId: row.entryId === 'child' ? 'parent' : null,
    ancestorIds: row.entryId === 'child' ? ['parent'] : [], ownEnabled: own.get(row.entryId),
    effectiveEnabled: row.enabled, isGroup: false,
  })) })
  const bundles = [{ name: 'fixture-bundle', official: false, availability: 'profile', installed: true,
    rows: ['parent', 'child', 'other'].map(id => ({ entryId: id, moduleName: `third-party-${id}` })) }]
  controller = createMobileModeController({
    config: config ?? { enabled: true, targets: ['parent', 'child'], timeoutSeconds: 60 },
    writable: true, startupGraceMs: 0,
    listPlugins: async () => rows(), listBundles: async () => bundles, readTopology: graph,
    setPluginEnabled: async (id, enabled) => {
      calls.push([id, enabled])
      controller.notifyManagerOperation({ phase: 'started', reason: 'plugin', target: id, enabled }, true)
      if (id === 'parent' && enabled && parentFails) return { application: 'failed' }
      own.set(id, enabled)
      return { application: 'applied', changed: true }
    },
    journal: { load: async () => saved, save: async value => { saved = structuredClone(value) }, close: async () => {} },
    now: () => clock, setTimer: () => 1, clearTimer() {},
  })
  return { controller, calls, own, rows, saved: () => saved, async start() { await controller.start() },
    async offline() { clock += 61000; await controller.refreshInventory() },
    async close() { await controller.close(); await controller.drain() },
  }
}

test('parent and child selection changes only the parent, preserving hidden children through restore', async t => {
  const f = fixture()
  t.after(() => f.close())
  await f.start()
  await f.controller.heartbeat('phone-page', true, 1)
  assert.deepEqual(f.calls, [['parent', false]])
  assert.equal(f.own.get('child'), true)
  const child = f.controller.snapshot().plugins.find(row => row.entryId === 'child')
  assert.equal(child.suspendedBy, 'parent')
  assert.equal(child.ownEnabled, true)
  assert.deepEqual(f.controller.snapshot().plan.directEntryIds, ['parent'])
  await f.controller.heartbeat('phone-page', true, 2)
  assert.equal(f.calls.length, 1)
  await f.offline()
  assert.deepEqual(f.calls, [['parent', false], ['parent', true]])
  assert.equal(f.controller.snapshot().pending.length, 0)
})

test('child-only selection leaves parent and siblings untouched', async t => {
  const f = fixture({ config: { enabled: true, targets: ['child'], timeoutSeconds: 60 } })
  t.after(() => f.close())
  await f.start()
  await f.controller.heartbeat('phone-page', true, 1)
  assert.deepEqual(f.calls, [['child', false]])
  assert.equal(f.own.get('parent'), true)
  assert.equal(f.own.get('other'), true)
  await f.offline()
  assert.deepEqual(f.calls, [['child', false], ['child', true]])
})

test('turning off parent rule never enables originally disabled child', async t => {
  const f = fixture({ childInitiallyOff: true })
  t.after(() => f.close())
  await f.start()
  await f.controller.heartbeat('phone-page', true, 1)
  await f.controller.applyConfig({ enabled: false, targets: ['parent', 'child'], timeoutSeconds: 60 }, 1)
  assert.deepEqual(f.calls, [['parent', false], ['parent', true]])
  assert.equal(f.own.get('child'), false)
})

test('restoration orders parent before recorded child and re-reads inventory after parent returns', async t => {
  const stored = { version: 1, entries: [
    { entryId: 'child', moduleName: 'third-party-child', bundleName: 'fixture-bundle', wasEnabled: true, state: 'disabled', ancestorIds: ['parent'] },
    { entryId: 'parent', moduleName: 'third-party-parent', bundleName: 'fixture-bundle', wasEnabled: true, state: 'disabled', ancestorIds: [] },
  ] }
  const f = fixture({ stored, config: { enabled: false, targets: [], timeoutSeconds: 60 } })
  f.own.set('parent', false)
  f.own.set('child', false)
  t.after(() => f.close())
  await f.start()
  assert.deepEqual(f.calls, [['parent', true], ['child', true]])
  assert.equal(f.controller.snapshot().pending.length, 0)
})

test('legacy journals without ancestor metadata restore visible parent before missing child', async t => {
  const stored = { version: 1, entries: [
    { entryId: 'child', moduleName: 'third-party-child', bundleName: 'fixture-bundle', wasEnabled: true, state: 'disabled' },
    { entryId: 'parent', moduleName: 'third-party-parent', bundleName: 'fixture-bundle', wasEnabled: true, state: 'disabled' },
  ] }
  const f = fixture({ stored, config: { enabled: false, targets: [], timeoutSeconds: 60 } })
  f.own.set('parent', false)
  f.own.set('child', false)
  t.after(() => f.close())
  await f.start()
  assert.deepEqual(f.calls, [['parent', true], ['child', true]])
  assert.equal(f.controller.snapshot().pending.length, 0)
})

test('failed parent recovery leaves child waiting without changing its switch', async t => {
  const stored = { version: 1, entries: [
    { entryId: 'child', moduleName: 'third-party-child', bundleName: 'fixture-bundle', wasEnabled: true, state: 'disabled', ancestorIds: ['parent'] },
    { entryId: 'parent', moduleName: 'third-party-parent', bundleName: 'fixture-bundle', wasEnabled: true, state: 'disabled', ancestorIds: [] },
  ] }
  const f = fixture({ stored, parentFails: true, config: { enabled: false, targets: [], timeoutSeconds: 60 } })
  f.own.set('parent', false)
  f.own.set('child', false)
  t.after(() => f.close())
  await f.start()
  assert.deepEqual(f.calls, [['parent', true]])
  assert.ok(f.controller.snapshot().issues.some(row => row.entryId === 'child' && row.code === 'waiting-for-parent'))
  assert.equal(f.controller.snapshot().pending.length, 2)
})

test('human parent operation yields descendant restoration ownership', async t => {
  const f = fixture({ config: { enabled: true, targets: ['child'], timeoutSeconds: 60 } })
  t.after(() => f.close())
  await f.start()
  await f.controller.heartbeat('phone-page', true, 1)
  f.controller.notifyManagerOperation({ phase: 'started', reason: 'plugin', target: 'parent', enabled: false }, false)
  f.own.set('parent', false)
  await f.offline()
  assert.deepEqual(f.calls, [['child', false]])
  assert.equal(f.saved().entries[0].state, 'surrendered')
})

test('removing parent from selection restores it before disabling newly independent child', async t => {
  const f = fixture()
  t.after(() => f.close())
  await f.start()
  await f.controller.heartbeat('phone-page', true, 1)
  await f.controller.applyConfig({ enabled: true, targets: ['child'], timeoutSeconds: 60 }, 1)
  assert.deepEqual(f.calls, [['parent', false], ['parent', true], ['child', false]])
})
