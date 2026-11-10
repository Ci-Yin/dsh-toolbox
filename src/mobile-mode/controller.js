import { MOBILE_LEAVE_GRACE_MS, MOBILE_MODE_DEFAULTS, normalizeMobileModeConfig } from './shared.js'
import { buildStopPlan, projectPluginInventory } from './plan.js'

const copy = value => structuredClone(value)
const sameIdentity = (row, entry) => row && row.entryId === entry.entryId && row.moduleName === entry.moduleName && row.bundleName === entry.bundleName
const states = new Set(['intent', 'disabled', 'surrendered', 'restore-pending'])

/** Serial policy engine. The durable journal is written BEFORE any plugin change. */
export function createMobileModeController({
  config = MOBILE_MODE_DEFAULTS, revision = 0, available = true, writable = false,
  journal = {}, listPlugins = async () => [], listBundles = async () => [],
  setPluginEnabled = async () => ({ application: 'failed' }),
  readTopology = () => ({ source: 'unavailable', dependenciesKnown: false, entries: [] }),
  now = () => Date.now(), setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = id => clearTimeout(id),
  leaveGraceMs = MOBILE_LEAVE_GRACE_MS, startupGraceMs = 5000, logger,
} = {}) {
  let current = normalizeMobileModeConfig(config)
  let currentRevision = revision
  let closed = false
  let started = false
  let broken = false
  let queue = Promise.resolve()
  let writes = Promise.resolve()
  let draining
  let timer
  let graceUntil = 0
  let retryAt = 0
  let inventoryFailures = 0
  let entries = []
  let inventory = []
  let topology = { source: 'unavailable', dependenciesKnown: false }
  let stopPlan = buildStopPlan([], current.targets)
  let status = available ? (current.enabled ? 'idle' : 'disabled') : 'unavailable'
  let recoveryAttempted = false
  let initialized = false
  const earlyOperations = []
  const pages = new Map()
  const tombstones = new Map()
  const surrendered = new Set()
  const issues = new Map()
  const blockedRetry = new Set()
  const issue = (code, entryId = '', message = code) => {
    issues.set(`${code}:${entryId}`, { ...(entryId ? { entryId } : {}), code, message })
  }
  const log = error => { try { logger?.(error) } catch {} }
  const snapshot = () => ({
    available, writable, revision: currentRevision, config: copy(current), status,
    onlineCount: [...pages.values()].filter(page => page.expiresAt > now()).length,
    plugins: copy(inventory.filter(row => row.visible !== false)), pending: copy(entries.filter(entry => entry.state !== 'surrendered')),
    topology: copy(topology), plan: copy(stopPlan), issues: copy([...issues.values()]),
  })
  const enqueue = fn => {
    const result = queue.then(async () => {
      if (closed) throw new Error('mobile-mode-closed')
      return fn()
    })
    queue = result.catch(error => { if (!closed) { status = 'error'; issue('operation-failed', '', error.message ?? String(error)); log(error) } })
    return result
  }
  const persist = async () => {
    if (broken || typeof journal.save !== 'function') { broken = true; throw new Error('journal-unavailable') }
    const value = { version: 1, entries: copy(entries) }
    const write = writes.then(() => journal.save(value))
    writes = write.catch(error => { broken = true; status = 'error'; issue('journal-failed', '', String(error)); log(error) })
    try { await write } catch (error) { broken = true; throw error }
  }
  const storeEntry = async value => {
    entries = entries.filter(entry => entry.entryId !== value.entryId)
    entries.push(value)
    await persist()
  }
  const removeEntry = async id => { entries = entries.filter(entry => entry.entryId !== id); await persist() }
  const loadInventory = async () => {
    const [plugins, bundles, graph] = await Promise.all([listPlugins(), listBundles(), readTopology()])
    topology = { source: graph?.source ?? 'unavailable', dependenciesKnown: false }
    inventory = projectPluginInventory(plugins, bundles, graph)
    // A parent can remove its child entries from Loader. Keep only the exact
    // child snapshots captured before OUR disable, and only while that owner is
    // still held. These are diagnostic rows, never fresh mutation targets.
    const ids = new Set(inventory.map(row => row.entryId))
    for (const entry of entries) {
      if (entry.state === 'surrendered') continue
      const owner = inventory.find(row => row.entryId === entry.entryId)
      if (owner?.enabled !== false) continue
      for (const child of entry.affectedRows ?? []) {
        const live = inventory.find(row => row.entryId === child.entryId)
        if (live) {
          // Some inventories retain a disabled child while Loader no longer
          // exposes its relationship. Preserve only our captured identity.
          if (!live.topologyKnown && sameIdentity(live, child)) {
            Object.assign(live, { parentId: child.parentId, ancestorIds: [...child.ancestorIds], topologyKnown: true,
              ownEnabled: child.ownEnabled, suspendedBy: entry.entryId, observed: false })
          }
          continue
        }
        inventory.push({ ...copy(child), enabled: false, suspendedBy: entry.entryId, observed: false })
        ids.add(child.entryId)
      }
    }
    stopPlan = buildStopPlan(inventory, current.targets)
  }
  const rememberSequence = (id, sequence) => {
    tombstones.set(id, { sequence, expiresAt: now() + 1200000 })
    while (tombstones.size > 1024) tombstones.delete(tombstones.keys().next().value)
  }
  const expire = () => {
    for (const [id, page] of pages) if (page.expiresAt <= now()) { pages.delete(id); rememberSequence(id, page.sequence) }
    for (const [id, value] of tombstones) if (value.expiresAt <= now()) tombstones.delete(id)
  }
  const schedule = () => {
    if (timer !== undefined) clearTimer(timer)
    timer = undefined
    if (closed) return
    const times = [...pages.values()].map(page => page.expiresAt)
    if (retryAt > now()) times.push(retryAt)
    if (entries.some(entry => entry.state !== 'surrendered') && graceUntil > now()) times.push(graceUntil)
    if (times.length) timer = setTimer(() => { timer = undefined; return enqueue(reconcile).catch(log) }, Math.max(0, Math.min(...times) - now()))
  }
  const surrenderedEntry = id => surrendered.has(id) || entries.some(entry => entry.entryId === id && entry.state === 'surrendered')
  const callManager = async (id, enabled) => {
    if (closed || broken || surrenderedEntry(id)) return { application: 'cancelled' }
    try { return await setPluginEnabled(id, enabled) }
    catch (error) { return { application: 'failed', error: { diagnostic: error.message ?? String(error) } } }
  }
  const reasonOf = result => result?.error?.diagnostic ?? result?.error?.code ?? result?.application ?? 'unknown-result'
  const restore = async entry => {
    if (closed || broken || surrenderedEntry(entry.entryId) || blockedRetry.has(entry.entryId)) return
    const row = inventory.find(item => item.entryId === entry.entryId)
    const ancestors = row?.ancestorIds ?? entry.ancestorIds ?? []
    const unavailableParent = ancestors.find(id => {
      const parent = inventory.find(item => item.entryId === id)
      return parent && parent.enabled === false
    })
    if (row?.suspendedBy || unavailableParent) {
      issue('waiting-for-parent', entry.entryId, `Waiting for parent ${row?.suspendedBy ?? unavailableParent}.`)
      return
    }
    if (!sameIdentity(row, entry) || !row.selectable) {
      issue('identity-changed', entry.entryId, 'Plugin identity or manageability changed; restore skipped.')
      await storeEntry({ ...entry, state: 'restore-pending', reason: 'identity-changed' })
      blockedRetry.add(entry.entryId)
      return
    }
    if (!entry.wasEnabled || row.ownEnabled === true) { await removeEntry(entry.entryId); return }
    recoveryAttempted = true
    await storeEntry({ ...entry, state: 'restore-pending' })
    if (closed || surrenderedEntry(entry.entryId)) return
    const result = await callManager(entry.entryId, true)
    if (surrenderedEntry(entry.entryId)) return
    if (result?.application === 'applied') {
      await removeEntry(entry.entryId)
      issues.delete(`waiting-for-parent:${entry.entryId}`)
      await loadInventory()
    } else {
      issue('restore-failed', entry.entryId, String(reasonOf(result)))
      await storeEntry({ ...entry, state: 'restore-pending', reason: String(reasonOf(result)) })
      blockedRetry.add(entry.entryId)
    }
  }
  const disable = async row => {
    const existing = entries.find(entry => entry.entryId === row.entryId)
    if (!row.enabled || existing || surrenderedEntry(row.entryId) || blockedRetry.has(row.entryId) || closed || broken) return
    const affectedRows = row.topologyKnown ? inventory.filter(child => child.ancestorIds?.includes(row.entryId)).map(copy) : []
    const entry = { entryId: row.entryId, moduleName: row.moduleName, bundleName: row.bundleName,
      wasEnabled: row.ownEnabled !== false, state: 'intent', ancestorIds: [...(row.ancestorIds ?? [])], affectedRows }
    try { await storeEntry(entry) } catch { return }
    if (closed || surrenderedEntry(row.entryId)) return
    const result = await callManager(row.entryId, false)
    if (surrenderedEntry(row.entryId)) return
    if (result?.application === 'applied') {
      await storeEntry({ ...entry, state: 'disabled' })
      await loadInventory()
      return
    }
    issue('disable-failed', row.entryId, String(reasonOf(result)))
    // Persisted intent may have changed even on failure. Roll it back instead
    // of claiming success or silently leaving it disabled on the next restart.
    await storeEntry({ ...entry, state: 'restore-pending', reason: String(reasonOf(result)) })
    const rollback = await callManager(row.entryId, true)
    if (surrenderedEntry(row.entryId)) return
    if (rollback?.application === 'applied' || rollback?.application === 'restart-required') {
      // Desired-on has been persisted; do not immediately disable it again.
      await storeEntry({ ...entry, state: 'surrendered', reason: String(reasonOf(result)) })
      surrendered.add(row.entryId)
    } else {
      issue('restore-failed', row.entryId, String(reasonOf(rollback)))
      await storeEntry({ ...entry, state: 'restore-pending', reason: String(reasonOf(rollback)) })
      blockedRetry.add(row.entryId)
    }
  }

  async function reconcile() {
    if (closed) return snapshot()
    expire()
    try {
      if (!available) { status = 'unavailable'; return snapshot() }
      if (broken) { status = 'error'; return snapshot() }
      try {
        await loadInventory()
        retryAt = 0
        inventoryFailures = 0
        issues.delete('inventory-failed:')
      } catch (error) {
        status = 'error'
        issue('inventory-failed', '', String(error))
        inventoryFailures += 1
        if (inventoryFailures <= 3 && entries.some(entry => entry.state !== 'surrendered')) retryAt = now() + 5000
        return snapshot()
      }
      if (closed) return snapshot()
      const desired = current.enabled && pages.size > 0
      // Recorded ownership survives a missing child. Restore outer owners first,
      // then rediscover their children before considering the next mutation.
      const restoreDepth = entry => {
        const row = inventory.find(item => item.entryId === entry.entryId)
        return row?.ancestorIds?.length ?? entry.ancestorIds?.length ?? (row ? 0 : Infinity)
      }
      const ordered = [...entries].sort((a, b) => restoreDepth(a) - restoreDepth(b))
      for (const entry of ordered) {
        if (closed || broken) break
        if (surrenderedEntry(entry.entryId)) continue
        const row = inventory.find(item => item.entryId === entry.entryId)
        const directlyWanted = desired && stopPlan.directEntryIds.includes(entry.entryId)
        const held = directlyWanted && sameIdentity(row, entry) && row.selectable && row.ownEnabled === false
        if (held && entry.state !== 'restore-pending') continue
        if (directlyWanted && row?.ownEnabled === true && entry.state === 'disabled') {
          surrendered.add(entry.entryId)
          await storeEntry({ ...entry, state: 'surrendered', reason: 'external-change' })
          issue('external-change', entry.entryId)
          continue
        }
        if (now() >= graceUntil) await restore(entry)
      }
      if (desired && !closed && !broken && !stopPlan.blockers.length) {
        for (const id of [...stopPlan.directEntryIds]) {
          // Re-read after each manager operation; a previous parent teardown can
          // remove entries or change whether a protected descendant is present.
          await loadInventory()
          if (closed || broken || stopPlan.blockers.length) break
          const row = inventory.find(item => item.entryId === id)
          if (row && stopPlan.directEntryIds.includes(id) && row.selectable) await disable(row)
        }
      }
      const pending = entries.some(entry => entry.state !== 'surrendered' && (!desired || !stopPlan.directEntryIds.includes(entry.entryId) || entry.state === 'restore-pending'))
      status = closed ? 'disabled' : broken || blockedRetry.size || (desired && stopPlan.blockers.length) ? 'error' : pending ? 'recovering' : !current.enabled ? 'disabled' : desired ? 'active' : 'idle'
      return snapshot()
    } finally { schedule() }
  }
  const validateConfig = async value => {
    if (closed) throw new Error('mobile-mode-closed')
    const next = normalizeMobileModeConfig(value)
    if (next.enabled || next.targets.some(id => !current.targets.includes(id))) {
      await loadInventory()
      if (closed) throw new Error('mobile-mode-closed')
      const plan = buildStopPlan(inventory, next.targets)
      if (plan.blockers.length) throw Object.assign(new Error('invalid-mobile-mode-target:' + plan.blockers.map(row => `${row.entryId} (${row.reason})`).join(',')), { code: 'invalid-target' })
    }
    return next
  }
  const start = () => {
    if (started) return queue
    started = true
    return enqueue(async () => {
      try {
        if (typeof journal.load !== 'function' || typeof journal.save !== 'function') throw new Error('journal-unavailable')
        const saved = await journal.load()
        if (saved?.version !== 1 || !Array.isArray(saved.entries) || saved.entries.some(entry => !states.has(entry.state) || typeof entry.entryId !== 'string' || typeof entry.wasEnabled !== 'boolean')) throw new Error('invalid-journal')
        entries = copy(saved.entries)
        for (const entry of entries) if (entry.state === 'surrendered') surrendered.add(entry.entryId)
        await loadInventory()
        initialized = true
        for (const operation of earlyOperations.splice(0)) notifyManagerOperation(operation)
        await writes
        // Only recovered entries need the reconnect window; fresh disables do not.
        graceUntil = entries.some(entry => entry.state !== 'surrendered') ? now() + startupGraceMs : 0
      } catch (error) { broken = true; issue('journal-failed', '', String(error)); status = 'error'; return snapshot() }
      return reconcile()
    })
  }
  const applyConfig = (value, nextRevision = currentRevision) => enqueue(async () => {
    // Validation of new user selections is separate. Already persisted config
    // may reference a removed plugin; it must still let users turn the rule off.
    const next = normalizeMobileModeConfig(value)
    const changed = JSON.stringify(next) !== JSON.stringify(current)
    current = next
    currentRevision = nextRevision
    if (changed && !broken) {
      blockedRetry.clear()
      // Retain surrendered records until a new mobile visit; edits do not
      // silently reacquire a plugin the user explicitly changed this visit.
      if (!next.enabled) graceUntil = 0
    }
    return reconcile()
  })
  const heartbeat = (pageId, mobile, sequence) => enqueue(async () => {
    if (mobile !== true) throw new Error('mobile-presence-required')
    validatePage(pageId, sequence)
    expire()
    const previous = pages.get(pageId)
    if (sequence <= Math.max(previous?.sequence ?? 0, tombstones.get(pageId)?.sequence ?? 0)) return snapshot()
    if (!previous && pages.size >= 256) throw new Error('mobile-page-limit')
    const newVisit = pages.size === 0
    pages.set(pageId, { sequence, expiresAt: now() + current.timeoutSeconds * 1000 })
    tombstones.delete(pageId)
    if (newVisit && graceUntil <= now() && !broken) {
      // A new visit can honor the latest human state, but never turns an
      // already-off plugin on just because an older visit selected it.
      surrendered.clear()
      const previousLength = entries.length
      entries = entries.filter(entry => entry.state !== 'surrendered')
      if (entries.length !== previousLength) await persist()
    }
    return reconcile()
  })
  function validatePage(id, sequence) {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9-]{8,128}$/u.test(id)) throw new Error('invalid-page-id')
    if (!Number.isSafeInteger(sequence) || sequence <= 0) throw new Error('invalid-page-sequence')
  }
  const leave = (pageId, sequence) => enqueue(async () => {
    validatePage(pageId, sequence)
    expire()
    const page = pages.get(pageId)
    if (sequence <= Math.max(page?.sequence ?? 0, tombstones.get(pageId)?.sequence ?? 0)) return snapshot()
    rememberSequence(pageId, sequence)
    if (page) { page.sequence = sequence; page.expiresAt = Math.min(page.expiresAt, now() + leaveGraceMs) }
    schedule()
    return snapshot()
  })
  const notifyManagerOperation = (operation, owned = false) => {
    if (closed || owned || !operation || !['started', 'unknown'].includes(operation.phase)) return
    if (!initialized) { earlyOperations.push(copy(operation)); return }
    const affected = new Set()
    for (const row of inventory) {
      if (operation.target == null || (operation.reason === 'plugin' ? row.entryId === operation.target || row.ancestorIds?.includes(operation.target) : row.bundleName === operation.target)) affected.add(row.entryId)
    }
    for (const entry of entries) {
      if (operation.target == null || operation.target === entry.entryId || operation.target === entry.bundleName
        || entry.ancestorIds?.includes(operation.target)
        || entry.affectedRows?.some(child => child.entryId === operation.target || child.bundleName === operation.target || child.ancestorIds?.includes(operation.target))) affected.add(entry.entryId)
    }
    let changed = false
    for (const id of affected) {
      if (!current.targets.includes(id) && !entries.some(entry => entry.entryId === id)) continue
      surrendered.add(id)
      const entry = entries.find(item => item.entryId === id)
      if (entry) { entry.state = 'surrendered'; entry.reason = 'external-manager-operation'; changed = true }
      issue('external-manager-operation', id, 'External plugin management took ownership; automatic restore skipped.')
      status = 'error'
    }
    if (changed) void persist().catch(log)
  }
  const close = () => {
    closed = true
    status = 'disabled'
    if (timer !== undefined) clearTimer(timer)
    timer = undefined
    return Promise.resolve()
  }
  const drain = () => {
    if (!draining) draining = (async () => { await queue; await writes; await journal.close?.() })()
    return draining
  }
  const refreshInventory = () => enqueue(async () => {
    // Read-only refresh can resume a transient inventory failure, but manager
    // failures remain explicitly blocked until configuration is changed.
    inventoryFailures = 0
    return reconcile()
  })
  return {
    start, applyConfig, validateConfig, heartbeat, leave, snapshot, close, drain,
    refreshInventory, refresh: refreshInventory, notifyManagerOperation, notifyManagerChanged() {},
    setAvailability(nextAvailable, nextWritable) { available = nextAvailable; writable = nextWritable; if (!available) status = 'unavailable' },
    getConfig: () => copy(current), getRevision: () => currentRevision, getRecoveryAttempted: () => recoveryAttempted,
  }
}
