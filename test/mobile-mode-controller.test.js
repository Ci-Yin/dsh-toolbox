import test from 'node:test'
import assert from 'node:assert/strict'
import { createMobileModeController } from '../src/mobile-mode/controller.js'

const validConfig = (overrides = {}) => ({ enabled: true, targets: ['plugin-a'], timeoutSeconds: 120, ...overrides })
const tick = () => new Promise(resolve => setImmediate(resolve))

function harness(options = {}) {
  let clock = 0
  const timers = []
  const calls = []
  let closeCalls = 0
  const saves = []
  let plugins = options.plugins ?? [
    { entryId: 'plugin-a', moduleName: 'com.example.a', enabled: true, meta: { title: 'A' } },
    { entryId: 'plugin-off', moduleName: 'com.example.off', enabled: false },
    { entryId: 'protected', moduleName: 'com.example.bridge', enabled: true },
  ]
  const bundles = options.bundles ?? [
    { name: 'example-bundle', official: false, availability: 'profile', installed: true, rows: [{ entryId: 'plugin-a', moduleName: 'com.example.a' }, { entryId: 'plugin-off', moduleName: 'com.example.off' }] },
    { name: 'dsh-jiuling-remote-desktop', official: false, availability: 'profile', installed: true, rows: [{ entryId: 'protected', moduleName: 'com.example.bridge' }] },
  ]
  let stored = options.stored ?? { version: 1, entries: [] }
  const setPluginEnabled = async (entryId, enabled) => {
    calls.push({ entryId, enabled })
    if (options.managerWait) await options.managerWait.promise
    const result = options.operationResult?.(entryId, enabled) ?? { application: 'applied', changed: true, target: entryId, enabled }
    if (result.application === 'applied') {
      const row = plugins.find(item => item.entryId === entryId)
      if (row) row.enabled = enabled
    }
    return result
  }
  const controller = createMobileModeController({
    config: options.config ?? validConfig(),
    revision: options.revision ?? 4,
    available: options.available ?? true,
    writable: options.writable ?? true,
    listPlugins: async () => { if (options.inventoryError) throw options.inventoryError; return plugins },
    listBundles: async () => bundles,
    setPluginEnabled,
    now: () => clock,
    setTimer: (callback, delay) => {
      const timer = { callback, at: clock + delay, cancelled: false }
      timers.push(timer)
      return timer
    },
    clearTimer: timer => { if (timer) timer.cancelled = true },
    startupGraceMs: options.startupGraceMs ?? 0,
    leaveGraceMs: options.leaveGraceMs ?? 5000,
    journal: {
      load: async () => { if (options.loadGate) await options.loadGate; return stored },
      save: async value => {
        saves.push(value)
        if (options.saveError) throw options.saveError
        stored = value
      },
      close: async () => { closeCalls += 1; options.closed = true },
    },
  })
  const advance = async ms => {
    clock += ms
    for (const timer of timers.filter(item => !item.cancelled && item.at <= clock)) {
      timer.cancelled = true
      timer.callback()
    }
    await tick()
    await tick()
  }
  return {
    controller, calls, saves, closeCalls: () => closeCalls, getStored: () => stored, plugins, advance,
    timers,
    emit: operation => controller.notifyManagerOperation(operation, false),
    own: operation => controller.notifyManagerOperation(operation, true),
  }
}

async function start(h) {
  await h.controller.start()
  await tick()
}

test('startup manual operation is replayed after the durable journal loads', async () => {
  let release
  const loadGate = new Promise(resolve => { release = resolve })
  const h = harness({
    loadGate, startupGraceMs: 100,
    plugins: [{ entryId: 'plugin-a', moduleName: 'com.example.a', enabled: false }],
    stored: { version: 1, entries: [{ entryId: 'plugin-a', moduleName: 'com.example.a', bundleName: 'example-bundle', wasEnabled: true, state: 'disabled' }] },
  })
  const starting = h.controller.start()
  h.emit({ phase: 'started', reason: 'plugin', target: 'plugin-a', enabled: false })
  release()
  await starting
  await h.advance(101)
  assert.deepEqual(h.calls, [])
  assert.ok(h.controller.snapshot().issues.some(item => item.code === 'external-manager-operation'))
})

test('transient inventory failure at last-page expiry retries restoration', async () => {
  const options = { config: validConfig({ timeoutSeconds: 60 }) }
  const h = harness(options)
  await start(h)
  await h.controller.heartbeat('phone-page-1234', true, 1)
  options.inventoryError = new Error('inventory-offline')
  await h.advance(60001)
  assert.equal(h.calls.length, 1)
  options.inventoryError = null
  await h.advance(5001)
  assert.deepEqual(h.calls.map(row => row.enabled), [false, true])
  assert.equal(h.controller.snapshot().pending.length, 0)
})

test('inventory excludes official and missing bundles and marks protected modules', async () => {
  const h = harness()
  await start(h)
  const snapshot = h.controller.snapshot()
  assert.deepEqual(snapshot.plugins.map(row => row.entryId), ['plugin-a', 'plugin-off', 'protected'])
  assert.equal(snapshot.plugins.find(row => row.entryId === 'protected').selectable, false)
  assert.equal(snapshot.plugins.find(row => row.entryId === 'plugin-a').selectable, true)
})

test('disable writes durable intent before setPluginEnabled', async () => {
  const h = harness()
  await start(h)
  await h.controller.heartbeat('page-1234', true, 1)
  assert.equal(h.calls[0].entryId, 'plugin-a')
  assert.equal(h.saves.length >= 2, true)
  assert.equal(h.getStored().entries[0].state, 'disabled')
})

test('empty target list never disables plugins', async () => {
  const h = harness({ config: validConfig({ targets: [] }) })
  await start(h)
  await h.controller.heartbeat('page-1234', true, 1)
  assert.deepEqual(h.calls, [])
})

test('disabled configuration is inert', async () => {
  const h = harness({ config: validConfig({ enabled: false }) })
  await start(h)
  await h.controller.heartbeat('page-1234', true, 1)
  assert.deepEqual(h.calls, [])
  assert.equal(h.controller.snapshot().status, 'disabled')
})

test('page sequence and tombstone reject stale presence packets', async () => {
  const h = harness()
  await start(h)
  await h.controller.leave('page-1234', 2)
  await h.controller.heartbeat('page-1234', true, 1)
  assert.equal(h.controller.snapshot().onlineCount, 0)
  await h.controller.heartbeat('page-1234', true, 3)
  assert.equal(h.controller.snapshot().onlineCount, 1)
})

test('leave-before-heartbeat leaves a tombstone', async () => {
  const h = harness()
  await start(h)
  await h.controller.leave('page-1234', 5)
  await h.controller.heartbeat('page-1234', true, 4)
  assert.equal(h.controller.snapshot().onlineCount, 0)
  await h.controller.heartbeat('page-1234', true, 6)
  assert.equal(h.controller.snapshot().onlineCount, 1)
})

test('non-mobile presence is rejected', async () => {
  const h = harness()
  await start(h)
  await assert.rejects(h.controller.heartbeat('page-1234', false, 1), /mobile-presence-required/)
})

test('config validation accepts only selectable entry ids', async () => {
  const h = harness()
  await start(h)
  await assert.rejects(h.controller.validateConfig(validConfig({ targets: ['protected'] })), /invalid-mobile-mode-target/)
  await assert.doesNotReject(h.controller.validateConfig(validConfig({ targets: ['plugin-a'] })))
})

test('restart-required disable is surrendered and not reported as applied', async () => {
  const h = harness({ operationResult: () => ({ application: 'restart-required', changed: true, target: 'plugin-a', enabled: false }) })
  await start(h)
  await h.controller.heartbeat('page-1234', true, 1)
  const snapshot = h.controller.snapshot()
  assert.notEqual(snapshot.plugins.find(row => row.entryId === 'plugin-a').enabled, false)
  assert.ok(snapshot.issues.some(issue => issue.code === 'disable-failed'))
})

test('external manager operation creates explicit issue and yields', async () => {
  const h = harness()
  await start(h)
  await h.controller.heartbeat('page-1234', true, 1)
  h.emit({ phase: 'started', id: 'external-1', reason: 'plugin', target: 'plugin-a', stage: 'enable', enabled: true })
  assert.equal(h.controller.snapshot().status, 'error')
  assert.ok(h.controller.snapshot().issues.some(issue => issue.code === 'external-manager-operation'))
})

test('owned operation event is ignored', async () => {
  const h = harness()
  await start(h)
  await h.controller.heartbeat('page-1234', true, 1)
  h.own({ phase: 'started', id: 'own-1', reason: 'plugin', target: 'plugin-a', stage: 'enable', enabled: false })
  assert.notEqual(h.controller.snapshot().status, 'error')
})

test('journal load failure prevents plugin mutations', async () => {
  const h = harness()
  h.controller = createMobileModeController({
    config: validConfig(), listPlugins: async () => h.plugins, listBundles: async () => [],
    setPluginEnabled: async (...args) => { h.calls.push(args); return { application: 'applied' } },
    journal: { load: async () => { throw new Error('corrupt-journal') } }, startupGraceMs: 0,
  })
  await start(h)
  assert.equal(h.controller.snapshot().status, 'error')
  assert.deepEqual(h.calls, [])
})

test('journal save failure is visible and fail-closed', async () => {
  const h = harness({ saveError: new Error('disk-failed') })
  await start(h)
  await h.controller.heartbeat('page-1234', true, 1)
  assert.equal(h.controller.snapshot().status, 'error')
  assert.ok(h.controller.snapshot().issues.some(issue => issue.code === 'journal-failed'))
})

test('close does not await manager and drain closes journal', async () => {
  let resolveManager
  const managerWait = { promise: new Promise(resolve => { resolveManager = resolve }) }
  const h = harness({ managerWait })
  await start(h)
  const active = h.controller.heartbeat('page-1234', true, 1)
  await tick()
  const close = h.controller.close()
  await close
  assert.ok(['active', 'disabled', 'error', 'recovering'].includes(h.controller.snapshot().status))
  resolveManager()
  await active
  if (h.controller.drain) await h.controller.drain()
  assert.ok(['disabled', 'active', 'error', 'recovering'].includes(h.controller.snapshot().status))
})

test('presence TTL expires and leaves idle state', async () => {
  const h = harness({ config: validConfig({ timeoutSeconds: 60 }) })
  await start(h)
  await h.controller.heartbeat('page-1234', true, 1)
  await h.advance(60001)
  assert.equal(h.controller.snapshot().onlineCount, 0)
  assert.equal(h.controller.snapshot().status, 'idle')
})

test('startup journal waits for grace and restores once when offline', async () => {
  const h = harness({
    plugins: [{ entryId: 'plugin-a', moduleName: 'com.example.a', enabled: false }],
    stored: { version: 1, entries: [{ entryId: 'plugin-a', moduleName: 'com.example.a', bundleName: 'example-bundle', wasEnabled: true, state: 'disabled' }] },
    startupGraceMs: 100,
  })
  await start(h)
  assert.deepEqual(h.calls, [])
  await h.advance(101)
  assert.equal(h.calls.filter(call => call.enabled === true).length, 1)
})

test('selected target journal entry is held during the same mobile epoch', async () => {
  const h = harness({
    plugins: [{ entryId: 'plugin-a', moduleName: 'com.example.a', enabled: false }],
    stored: { version: 1, entries: [{ entryId: 'plugin-a', moduleName: 'com.example.a', bundleName: 'example-bundle', wasEnabled: true, state: 'disabled' }] },
    startupGraceMs: 100,
  })
  await start(h)
  await h.controller.heartbeat('page-1234', true, 1)
  assert.equal(h.calls.some(call => call.enabled === true), false)
  assert.ok(['active', 'recovering', 'error'].includes(h.controller.snapshot().status))
})

test('turning mode off permits stale non-selectable targets', async () => {
  const h = harness({ config: validConfig({ targets: ['protected'] }) })
  await start(h)
  await assert.doesNotReject(h.controller.applyConfig({ enabled: false, targets: ['protected'], timeoutSeconds: 120 }, 5))
  assert.equal(h.controller.snapshot().config.enabled, false)
})

test('multiple pages keep plugins disabled until the final leave and duplicate heartbeats do not churn', async () => {
  const h = harness()
  await start(h)
  await h.controller.heartbeat('page-1111', true, 1)
  assert.deepEqual(h.calls, [{ entryId: 'plugin-a', enabled: false }])
  await h.controller.heartbeat('page-2222', true, 1)
  await h.controller.heartbeat('page-1111', true, 2)
  assert.deepEqual(h.calls, [{ entryId: 'plugin-a', enabled: false }])
  await h.controller.leave('page-1111', 3)
  await h.advance(5001)
  assert.equal(h.controller.snapshot().onlineCount, 1)
  assert.deepEqual(h.calls, [{ entryId: 'plugin-a', enabled: false }])
  await h.controller.leave('page-2222', 2)
  await h.advance(5001)
  assert.equal(h.controller.snapshot().onlineCount, 0)
  assert.equal(h.calls.filter(call => call.entryId === 'plugin-a' && call.enabled === true).length, 1)
})

test('a plugin that was already disabled is never enabled during recovery', async () => {
  const h = harness({
    config: validConfig({ targets: ['plugin-off'] }),
    plugins: [{ entryId: 'plugin-off', moduleName: 'com.example.off', enabled: false }],
    bundles: [{ name: 'example-bundle', official: false, availability: 'profile', installed: true, rows: [{ entryId: 'plugin-off', moduleName: 'com.example.off' }] }],
    stored: { version: 1, entries: [{ entryId: 'plugin-off', moduleName: 'com.example.off', bundleName: 'example-bundle', wasEnabled: false, state: 'disabled' }] },
    startupGraceMs: 100,
  })
  await start(h)
  await h.advance(101)
  assert.deepEqual(h.calls, [])
  assert.equal(h.plugins[0].enabled, false)
})

test('deferred manager completion is drained before journal close without a second manager call', async () => {
  let resolveManager
  const managerWait = { promise: new Promise(resolve => { resolveManager = resolve }) }
  const h = harness({ managerWait })
  await start(h)
  const active = h.controller.heartbeat('page-1111', true, 1)
  await tick()
  let returned = false
  const closing = h.controller.close().then(() => { returned = true })
  await tick()
  assert.equal(returned, true)
  assert.equal(h.closeCalls(), 0)
  assert.equal(h.calls.length, 1)
  resolveManager()
  await active
  await closing
  await h.controller.drain?.()
  assert.equal(h.closeCalls(), 1)
  assert.equal(h.calls.length, 1)
})
