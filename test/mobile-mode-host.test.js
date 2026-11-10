import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installMobileModeHost, MOBILE_JOURNAL_SPEC } from '../src/mobile-mode/host.js'
import { MOBILE_MODE_ROUTE } from '../src/mobile-mode/shared.js'
import { createMobileModeController } from '../src/mobile-mode/controller.js'

function fixture({ late = false, missingDocument = false, openFails = false, realController = false } = {}) {
  const events = new Map()
  const routes = new Map()
  const effects = []
  const injections = []
  const calls = []
  let revision = 7
  let mobileMode = { enabled: false, targets: [], timeoutSeconds: 120 }
  let stored = { version: 1, entries: [] }
  let controller
  const services = {
    connection: { fetch: { register(route) { routes.set(route.path, route); return async () => { routes.delete(route.path) } } } },
    pluginManager: {
      async listPlugins() { return [] }, listBundles() { return [] },
      async setPluginEnabled(id, enabled) { emit('plugin-manager/operation', { id: 'own-operation', phase: 'started', reason: 'plugin', target: id, enabled }); return { application: 'applied', changed: true } },
    },
    settings: {
      describe() { return missingDocument ? [] : [{ ns: 'dsh-toolbox', revision, value: { identity: { enabled: true }, mobileMode } }] },
      async update(ns, patch, expected) {
        assert.equal(ns, 'dsh-toolbox')
        assert.equal(expected, revision)
        assert.deepEqual(Object.keys(patch), ['mobileMode'])
        calls.push(['save', expected, patch])
        mobileMode = patch.mobileMode
        revision += 1
        emit('settings/document-updated', ns, revision)
      },
    },
    storageDomain: {
      async open(spec) {
        calls.push(['open', spec.name])
        if (openFails) throw new Error('journal-failed')
        return { global: { get: () => stored, set: async value => { stored = value } }, async close() { calls.push(['domain-close']) } }
      },
    },
  }
  const emit = (name, ...args) => { for (const callback of events.get(name) ?? []) callback(...args) }
  const ctx = {
    get: key => late ? undefined : services[key],
    logger: { warn() {} },
    on(name, callback) { if (!events.has(name)) events.set(name, new Set()); events.get(name).add(callback); return () => events.get(name).delete(callback) },
    effect(setup) { effects.push(setup()) },
    inject(keys, setup) { injections.push({ keys, setup }); if (!late) setup(ctx) },
  }
  const createController = deps => {
    let config = deps.config
    let currentRevision = deps.revision
    let writable = deps.writable
    let dead = false
    const snapshot = () => ({ available: true, writable, revision: currentRevision, config, status: config.enabled ? 'idle' : 'disabled', onlineCount: 0, plugins: [], pending: [], issues: [] })
    controller = {
      deps,
      start: async () => { calls.push(['start']); await deps.journal.load() },
      validateConfig: async value => { if (value.targets.includes('include:core')) throw new Error('protected-target'); return value },
      applyConfig: async (value, nextRevision) => { await controller.validateConfig(value); config = value; currentRevision = nextRevision; calls.push(['apply', value, nextRevision]); return snapshot() },
      refreshInventory: async () => { calls.push(['inventory']); return snapshot() },
      heartbeat: async (...args) => { calls.push(['heartbeat', ...args]); return snapshot() },
      leave: async (...args) => { calls.push(['leave', ...args]); return snapshot() },
      notifyManagerOperation: (operation, owned) => { calls.push(['operation', owned, operation]) },
      setAvailability: (_available, nextWritable) => { writable = nextWritable },
      snapshot,
      close: () => { dead = true; calls.push(['close']) },
      drain: async () => { assert.equal(dead, true); await deps.journal.close() },
    }
    return controller
  }
  const host = installMobileModeHost(ctx, { readConfig: () => mobileMode, createController: realController ? createMobileModeController : createController })
  const request = async body => {
    const route = routes.get(MOBILE_MODE_ROUTE)
    assert.ok(route)
    const res = await route.fetch(new Request('http://192.168.0.2:49296' + MOBILE_MODE_ROUTE, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }))
    return { status: res.status, body: await res.json() }
  }
  return { host, request, ctx, services, routes, injections, calls, emit, get controller() { return controller },
    externalConfig(value) { mobileMode = value; revision += 1; emit('settings/document-updated', 'dsh-toolbox', revision) },
    async dispose() { host.close(); await host.drain() },
  }
}

test('host uses authenticated Connection route, plain config and actual settings revision without raw web routes', async t => {
  const f = fixture()
  t.after(() => f.dispose())
  const result = await f.request({ action: 'status' })
  assert.equal(result.status, 200)
  assert.equal(result.body.value.revision, 7)
  assert.deepEqual(result.body.value.config, { enabled: false, targets: [], timeoutSeconds: 120 })
  assert.equal(result.body.value.writable, true)
  assert.deepEqual(f.routes.get(MOBILE_MODE_ROUTE).methods, ['POST'])
  assert.equal(f.routes.get(MOBILE_MODE_ROUTE).requestBody, 'buffered')
  assert.deepEqual(f.calls.filter(row => row[0] === 'save'), [])
})

test('configuration uses section-only Settings CAS and rejects stale or protected targets', async t => {
  const f = fixture()
  t.after(() => f.dispose())
  await f.host.refresh()
  const config = { enabled: false, targets: [], timeoutSeconds: 180 }
  assert.equal((await f.request({ action: 'configure', revision: 6, value: config })).status, 409)
  assert.equal((await f.request({ action: 'configure', revision: 7, value: { ...config, enabled: 'true' } })).status, 400)
  assert.equal((await f.request({ action: 'configure', revision: 7, value: { ...config, targets: ['include:core'] } })).status, 400)
  const result = await f.request({ action: 'configure', revision: 7, value: config })
  assert.equal(result.body.value.revision, 8)
  assert.equal(result.body.value.config.timeoutSeconds, 180)
  assert.equal(f.calls.filter(row => row[0] === 'save').length, 1)
  f.externalConfig({ ...config, timeoutSeconds: 200 })
  const next = await f.request({ action: 'status' })
  assert.equal(next.body.value.revision, 9)
  assert.equal(next.body.value.config.timeoutSeconds, 200)
})

test('phone leases require explicit mobile flag, bounded id, and positive monotonic sequence data', async t => {
  const f = fixture()
  t.after(() => f.dispose())
  const good = { action: 'heartbeat', pageId: 'phone-id-1234', mobile: true, sequence: 1 }
  for (const patch of [{ mobile: false }, { mobile: undefined }, { sequence: 0 }, { sequence: 1.1 }, { pageId: 'x' }, { pageId: 'a'.repeat(129) }]) {
    assert.equal((await f.request({ ...good, ...patch })).status, 400)
  }
  assert.equal((await f.request(good)).status, 200)
  assert.deepEqual(f.calls.find(row => row[0] === 'heartbeat'), ['heartbeat', 'phone-id-1234', true, 1])
  assert.equal((await f.request({ ...good, action: 'leave', sequence: 2 })).status, 200)
})

test('manager operation ownership uses async context rather than matching target and enabled', async t => {
  const f = fixture()
  t.after(() => f.dispose())
  await f.host.refresh()
  await f.controller.deps.setPluginEnabled('include:third-party', false)
  f.emit('plugin-manager/operation', { id: 'external-operation', phase: 'started', reason: 'plugin', target: 'include:third-party', enabled: false })
  assert.deepEqual(f.calls.filter(row => row[0] === 'operation').map(row => row[1]), [true, false])
})

test('late optional dependencies activate without preventing other Toolbox features', async t => {
  const f = fixture({ late: true })
  t.after(() => f.dispose())
  assert.equal(f.host.getStatus().status, 'unavailable')
  f.ctx.get = key => f.services[key]
  for (const injection of f.injections) injection.setup(f.ctx)
  assert.equal((await f.request({ action: 'status' })).body.value.available, true)
})

test('missing settings descriptor is read-only, while journal failure prevents lease admission', async t => {
  const f = fixture({ missingDocument: true })
  const broken = fixture({ openFails: true })
  t.after(async () => { await f.dispose(); await broken.dispose() })
  assert.equal((await f.request({ action: 'status' })).body.value.writable, false)
  assert.equal((await f.request({ action: 'configure', value: {}, revision: 0 })).status, 503)
  const result = await broken.request({ action: 'heartbeat', mobile: true, pageId: 'phone-id-1234', sequence: 1 })
  assert.equal(result.status, 503)
  assert.equal(broken.controller, undefined)
})

test('shutdown cuts admission synchronously and closes its journal without plugin-manager restoration', async () => {
  const f = fixture()
  await f.host.refresh()
  const route = f.routes.get(MOBILE_MODE_ROUTE)
  assert.equal(f.host.close(), undefined)
  const result = await route.fetch(new Request('http://localhost' + MOBILE_MODE_ROUTE, { method: 'POST' }))
  assert.equal(result.status, 503)
  await f.host.drain()
  assert.ok(f.calls.some(row => row[0] === 'domain-close'))
  assert.equal(f.calls.some(row => row[0] === 'operation'), false)
  assert.equal(f.routes.size, 0)
})

test('real controller and adapter round-trip disabled settings without changing any plugin', async t => {
  const f = fixture({ realController: true })
  t.after(() => f.dispose())
  const first = await f.request({ action: 'status' })
  assert.equal(first.body.value.status, 'disabled')
  const result = await f.request({ action: 'configure', revision: 7, value: { enabled: false, targets: [], timeoutSeconds: 180 } })
  assert.equal(result.status, 200)
  assert.equal(result.body.value.config.timeoutSeconds, 180)
  assert.equal(result.body.value.revision, 8)
  const phone = await f.request({ action: 'heartbeat', mobile: true, pageId: 'phone-id-1234', sequence: 1 })
  assert.equal(phone.body.value.status, 'disabled')
  assert.equal(f.calls.some(row => row[0] === 'operation'), false)
})

test('journal schema accepts recovery records but fails malformed durable ownership', () => {
  assert.deepEqual(MOBILE_JOURNAL_SPEC.global.schema.parse({ version: 1, entries: [] }), { version: 1, entries: [] })
  assert.throws(() => MOBILE_JOURNAL_SPEC.global.schema.parse({ version: 1, entries: [{ entryId: 'x' }] }))
})

test('dependency rebind does not wait on an old Connection route draining a buffered request', async t => {
  const deferred = () => {
    let resolve
    const promise = new Promise(done => { resolve = done })
    return { promise, resolve }
  }
  const bodyGate = deferred()
  const requestFinished = deferred()
  const drainGate = deferred()
  const injections = []
  const warnings = []
  const controllers = []
  let oldRoute
  let starts = 0
  let domainsClosed = 0
  let routeDrainStarted = false
  let settledResponse
  const makeOwner = services => ({
    effects: [],
    get(key) { return services[key] },
    effect(setup) { this.effects.push(setup()) },
  })
  const root = {
    inject(keys, setup) { injections.push({ keys, setup }) },
    on() { return () => {} },
    effect() {},
    logger: { warn(message) { warnings.push(message) } },
  }
  const services = {
    pluginManager: { listPlugins() { return [] }, listBundles() { return [] }, setPluginEnabled() { assert.fail('must not call plugin manager') } },
    settings: {
      describe() { return [{ ns: 'dsh-toolbox', revision: 7, value: { mobileMode: { enabled: false, targets: [], timeoutSeconds: 120 } } }] },
      update() { assert.fail('must not change configuration') },
    },
    storageDomain: {
      async open() {
        return { global: { get: () => ({ version: 1, entries: [] }), set() {} }, async close() { domainsClosed += 1 } }
      },
    },
  }
  const host = installMobileModeHost(root, {
    createController(deps) {
      const snapshot = () => ({ available: true, writable: deps.writable, revision: deps.revision, config: deps.config, status: 'disabled' })
      const controller = {
        async start() { starts += 1 },
        snapshot,
        setAvailability() {},
        async refreshInventory() {},
        close() {},
        async drain() { await deps.journal.close() },
      }
      controllers.push(controller)
      return controller
    },
  })
  t.after(async () => {
    bodyGate.resolve('{"action":"status"}')
    requestFinished.resolve()
    drainGate.resolve()
    host.close()
    await host.drain()
  })
  const connectionOwner = makeOwner({ connection: { fetch: { register(route) {
    oldRoute = route
    return async () => {
      routeDrainStarted = true
      await requestFinished.promise
      await drainGate.promise
    }
  } } } })
  const oldOwner = makeOwner(services)
  injections.find(entry => entry.keys[0] === 'connection').setup(connectionOwner)
  const activate = injections.find(entry => entry.keys[0] === 'pluginManager').setup
  activate(oldOwner)
  const first = await host.refresh()
  assert.equal(starts, 1)
  assert.equal(typeof first.instanceId, 'string')
  // The carrier has buffered the request, but request.text() has not completed yet.
  const pending = oldRoute.fetch({
    method: 'POST', headers: new Headers({ 'content-type': 'application/json' }),
    text: () => bodyGate.promise,
  })
  void pending.then(result => { settledResponse = result; requestFinished.resolve() })
  for (const cleanup of connectionOwner.effects) cleanup()
  for (const cleanup of oldOwner.effects) cleanup()
  activate(makeOwner(services))
  // Do not release the old body or route drain. A new controller must start anyway.
  for (let index = 0; index < 100; index += 1) await Promise.resolve()
  assert.equal(routeDrainStarted, true)
  assert.equal(starts, 2, 'controller startup must not depend on Connection request drain')
  assert.equal(controllers.length, 2)
  assert.equal(domainsClosed, 1, 'the old journal closes before the new controller starts')
  bodyGate.resolve('{"action":"status"}')
  for (let index = 0; index < 100; index += 1) await Promise.resolve()
  assert.ok(settledResponse, 'the old route must settle without waiting on its own drain')
  assert.equal(settledResponse.status, 503, 'a retired route cannot admit a request after reading its body')
  assert.equal((await settledResponse.json()).ok, false)
  const next = await host.refresh()
  assert.equal(next.available, true)
  assert.equal(next.revision, 7)
  assert.notEqual(next.instanceId, first.instanceId, 'a rebound settings generation owns a fresh revision epoch')
  host.close()
  let drained = false
  const allDrained = host.drain().then(() => { drained = true })
  for (let index = 0; index < 100; index += 1) await Promise.resolve()
  assert.equal(drained, false, 'explicit final drain still waits for Connection cleanup')
  drainGate.resolve()
  await allDrained
  assert.equal(domainsClosed, 2)
  assert.deepEqual(warnings, [])
})
