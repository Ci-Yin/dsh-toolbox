import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { MOBILE_MODE_ROUTE, MOBILE_MODE_DEFAULTS, normalizeMobileModeConfig } from './shared.js'
import { createMobileModeController } from './controller.js'
import { readLoaderTopology } from './topology.js'

const NAMESPACE = 'dsh-toolbox'
const REQUIRED = ['pluginManager', 'settings', 'storageDomain']
export const MOBILE_JOURNAL_SPEC = {
  name: 'dsh_toolbox_mobile_mode', version: 1, layout: 'single',
  global: {
    schema: z.object({
      version: z.literal(1),
      entries: z.array(z.object({
        entryId: z.string(), moduleName: z.string(), bundleName: z.string(),
        wasEnabled: z.boolean(), state: z.string(), reason: z.string().optional(),
      }).passthrough()),
    }).passthrough(),
    initial: { version: 1, entries: [] },
  },
  tables: {},
}
const service = (ctx, key) => ctx.get?.(key) ?? ctx[key]
const cloneDefaults = () => ({ ...MOBILE_MODE_DEFAULTS, targets: [] })
const unavailable = (message = 'required-services-unavailable') => ({
  available: false, writable: false, revision: 0, config: cloneDefaults(),
  status: 'unavailable', onlineCount: 0, plugins: [], pending: [],
  issues: [{ code: 'host-unavailable', message }],
})
function response(body, status = 200) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
}
function failure(code, status = 400) { return Object.assign(new Error(code), { code, status }) }

/** Host-owned policy. No process-global patches and no raw profile-file writes. */
export function installMobileModeHost(ctx, { readConfig = () => cloneDefaults(), createController = createMobileModeController } = {}) {
  let closed = false
  let active
  let cleanupBarrier = Promise.resolve()
  let routeDrainBarrier = Promise.resolve()
  const routeCleanups = new Set()
  const ownOperation = new AsyncLocalStorage()
  let instanceId = randomUUID()
  const stamp = (value, id = instanceId) => ({ ...value, instanceId: id })
  const log = error => ctx.logger?.warn?.('[dsh-toolbox] mobile mode: ' + String(error))
  const getStatus = () => stamp(active?.controller?.snapshot() ?? unavailable(active?.error))

  const readSettings = record => {
    const descriptor = record.settings.describe({ redactSecrets: true }).find(row => row.ns === NAMESPACE)
    const config = normalizeMobileModeConfig(descriptor?.value?.mobileMode ?? readConfig())
    return { config, revision: descriptor?.revision ?? 0, writable: !!descriptor && typeof record.settings.update === 'function' }
  }
  const syncSettings = async record => {
    if (record.dead || closed || !record.controller) return
    const next = readSettings(record)
    record.controller.setAvailability(true, next.writable)
    if (record.revision !== next.revision || record.configKey !== JSON.stringify(next.config)) {
      await record.controller.applyConfig(next.config, next.revision)
      record.revision = next.revision
      record.configKey = JSON.stringify(next.config)
    }
  }
  const enqueue = (record, run) => {
    const result = record.queue.then(async () => {
      if (closed || record.dead) throw failure('mobile-mode-unavailable', 503)
      await record.ready
      if (closed || record.dead) throw failure('mobile-mode-unavailable', 503)
      if (!record.controller || record.error) throw failure(record.error ?? 'mobile-mode-unavailable', 503)
      return run()
    })
    record.queue = result.catch(() => {})
    return result
  }
  const refresh = async () => {
    const record = active
    if (!record || record.dead || closed) return getStatus()
    return enqueue(record, async () => {
      await syncSettings(record)
      await record.controller.refreshInventory()
      return stamp(record.controller.snapshot(), record.instanceId)
    })
  }

  const deactivate = record => {
    if (record.dead) return
    record.dead = true
    if (active === record) active = undefined
    // Cut admission synchronously. Never return a promise waiting on Loader from
    // a Loader disposer: an in-flight manager call may itself await that Loader.
    record.controller?.close()
    const cleanup = Promise.resolve(record.ready).catch(() => {}).then(async () => {
      record.controller?.close()
      await record.queue
      await record.controller?.drain?.()
      // Controller owns journal.close; fallback is for initialization failures.
      if (record.domain && !record.controller) await record.domain.close()
    }).catch(log)
    cleanupBarrier = Promise.all([cleanupBarrier, cleanup]).then(() => {})
  }

  const activate = owner => {
    const manager = service(owner, 'pluginManager')
    const settings = service(owner, 'settings')
    const storage = service(owner, 'storageDomain')
    if (closed || !manager?.listPlugins || !manager?.listBundles || !manager?.setPluginEnabled || !settings?.describe || !storage?.open) return
    if (active) deactivate(active)
    instanceId = randomUUID()
    const record = { owner, manager, settings, instanceId, earlyOperations: [], controller: null, domain: null, dead: false, queue: Promise.resolve(), error: null }
    active = record
    owner.effect?.(() => () => deactivate(record), 'dsh-toolbox: mobile-mode dependencies')
    record.ready = (async () => {
      await cleanupBarrier
      if (record.dead || closed) return
      const next = readSettings(record)
      record.domain = await storage.open(MOBILE_JOURNAL_SPEC)
      if (record.dead || closed) { await record.domain.close(); record.domain = null; return }
      record.revision = next.revision
      record.configKey = JSON.stringify(next.config)
      const domain = record.domain
      record.controller = createController({
        config: next.config, revision: next.revision, writable: next.writable,
        journal: {
          load: () => domain.global.get(),
          save: value => domain.global.set(value),
          close: async () => { await domain.close(); record.domain = null },
        },
        listPlugins: () => manager.listPlugins(),
        listBundles: () => manager.listBundles(),
        readTopology: () => readLoaderTopology(owner),
        setPluginEnabled: (id, enabled) => ownOperation.run(record, () => manager.setPluginEnabled(id, enabled)),
        logger: log,
      })
      for (const operation of record.earlyOperations.splice(0)) record.controller.notifyManagerOperation(operation, false)
      await record.controller.start()
    })().catch(error => { record.error = String(error?.message ?? error); log(error) })
  }

  const handle = async (request, isDead = () => false) => {
    if (closed || isDead()) return response({ ok: false, error: { code: 'mobile-mode-closed', message: 'mobile-mode-closed' } }, 503)
    try {
      if (request.method !== 'POST') throw failure('method-not-allowed', 405)
      if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) throw failure('json-required', 415)
      const raw = await request.text()
      if (closed || isDead()) throw failure('mobile-mode-closed', 503)
      if (raw.length > 32768) throw failure('request-too-large', 413)
      let body
      try { body = JSON.parse(raw) } catch { throw failure('invalid-json') }
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw failure('invalid-request')
      if (body.action === 'status') return response({ ok: true, value: await refresh() })
      const record = active
      if (!record || record.dead) throw failure('mobile-mode-unavailable', 503)
      const value = await enqueue(record, async () => {
        await syncSettings(record)
        const controller = record.controller
        if (body.action === 'configure') {
          const before = readSettings(record)
          if (!before.writable) throw failure('settings-not-writable', 503)
          if (!Number.isSafeInteger(body.revision) || body.revision !== before.revision) throw failure('stale-revision', 409)
          const candidate = normalizeMobileModeConfig(body.value)
          await controller.validateConfig(candidate)
          if (closed || record.dead) throw failure('mobile-mode-unavailable', 503)
          // User-only policy authorization; only this section is merged. The
          // Settings CAS is rechecked at the actual write, not just above.
          await settingsUpdate(record, candidate, body.revision)
          await syncSettings(record)
          return controller.snapshot()
        }
        if (!['heartbeat', 'leave'].includes(body.action)) throw failure('unknown-action')
        if (body.mobile !== true || typeof body.pageId !== 'string' || !/^[a-zA-Z0-9-]{8,128}$/u.test(body.pageId)
          || !Number.isSafeInteger(body.sequence) || body.sequence <= 0) throw failure('invalid-presence')
        if (body.action === 'heartbeat') return controller.heartbeat(body.pageId, true, body.sequence)
        return controller.leave(body.pageId, body.sequence)
      })
      return response({ ok: true, value: stamp(value, record.instanceId) })
    } catch (error) {
      return response({ ok: false, error: { code: error.code ?? 'operation-failed', message: error.message ?? String(error) } }, error.status ?? 400)
    }
  }
  const settingsUpdate = (record, value, revision) => record.settings.update(NAMESPACE, { mobileMode: value }, revision)

  const bindConnection = owner => {
    const connection = service(owner, 'connection')
    if (closed || !connection?.fetch?.register) return
    let dead = false
    const off = connection.fetch.register({
      path: MOBILE_MODE_ROUTE, methods: ['POST'], requestBody: 'buffered',
      // Trusted-host / Origin / authentication are enforced by Connection.
      fetch: request => handle(request, () => dead),
    })
    const cleanup = () => {
      if (dead) return
      dead = true
      routeCleanups.delete(cleanup)
      // A native connection disposer can drain requests; do not block Loader.
      routeDrainBarrier = Promise.all([routeDrainBarrier, Promise.resolve().then(off).catch(log)]).then(() => {})
    }
    routeCleanups.add(cleanup)
    owner.effect?.(() => cleanup, 'dsh-toolbox: mobile-mode route')
  }
  const offSettings = ctx.on?.('settings/document-updated', ns => {
    const record = active
    if (ns === NAMESPACE && record && !record.dead) void enqueue(record, () => syncSettings(record)).catch(log)
  })
  const offOperations = ctx.on?.('plugin-manager/operation', operation => {
    const record = active
    if (record?.controller) record.controller.notifyManagerOperation(operation, ownOperation.getStore() === record)
    else if (record && !record.dead) record.earlyOperations.push(operation)
  })
  if (typeof ctx.inject === 'function') {
    ctx.inject(['connection'], bindConnection)
    ctx.inject(REQUIRED, activate)
  } else {
    bindConnection(ctx)
    activate(ctx)
  }
  const close = () => {
    if (closed) return
    closed = true
    offSettings?.()
    offOperations?.()
    if (active) deactivate(active)
    for (const cleanup of [...routeCleanups]) cleanup()
  }
  ctx.effect?.(() => close, 'dsh-toolbox: mobile-mode host')
  return { refresh, close, getStatus, drain: () => Promise.all([cleanupBarrier, routeDrainBarrier]) }
}
