import { MOBILE_MODE_ROUTE, MOBILE_HEARTBEAT_MS, normalizeMobileModeConfig } from './shared.js'

export function isPhoneBrowser(navigator) {
  if (navigator?.userAgentData?.mobile === true) return true
  return /iPhone|iPod|Android[^\n]*Mobile|Windows Phone/iu.test(navigator?.userAgent ?? '')
}

function pageIdentity(win) {
  if (win?.crypto?.randomUUID) return win.crypto.randomUUID()
  if (win?.crypto?.getRandomValues) {
    const bytes = win.crypto.getRandomValues(new Uint8Array(16))
    return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  }
  return null
}

/** One lease per document, not per localStorage key (tabs must not overwrite each other). */
export function createMobileModeClient({ window: win, fetchImpl = win?.fetch?.bind(win) } = {}) {
  const listeners = new Set()
  const mobile = isPhoneBrowser(win?.navigator)
  const pageId = pageIdentity(win)
  let snapshot = {
    available: false, writable: false, revision: 0,
    config: normalizeMobileModeConfig(), status: 'unavailable', onlineCount: 0,
    plugins: [], pending: [], issues: [], mobile, error: null,
  }
  let closed = false
  let started = false
  let pageActive = true
  let interval
  let heartbeatInFlight = false
  let lastApplied = 0
  let serial = 0
  let presenceSequence = 0
  const requests = new Set()
  const publish = value => {
    snapshot = { ...snapshot, ...value, mobile }
    for (const listener of [...listeners]) listener()
  }

  const request = async (action, input = {}, { keepalive = false } = {}) => {
    if (typeof fetchImpl !== 'function') throw new Error('mobile-mode-transport-unavailable')
    const controller = new AbortController()
    requests.add(controller)
    const timer = win?.setTimeout?.(() => controller.abort(), 10000)
    try {
      const response = await fetchImpl(MOBILE_MODE_ROUTE, {
        method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action, ...input }), signal: controller.signal, keepalive,
      })
      if (response.status === 404) throw new Error('mobile-mode-host-not-loaded: restart DSH to load the updated Toolbox host')
      const body = await response.json()
      if (!response.ok || !body?.ok) throw new Error(body?.error?.message ?? `mobile-mode-http-${response.status}`)
      if (!body.value || typeof body.value !== 'object' || !body.value.config) throw new Error('mobile-mode-invalid-response')
      return body.value
    } finally {
      win?.clearTimeout?.(timer)
      requests.delete(controller)
    }
  }
  const update = async (action, input) => {
    const own = ++serial
    try {
      const value = await request(action, input)
      const newInstance = typeof value.instanceId === 'string' && value.instanceId !== snapshot.instanceId
      const newerRevision = Number.isSafeInteger(value.revision) && value.revision > snapshot.revision
      const notOlderRevision = !Number.isSafeInteger(value.revision) || value.revision >= snapshot.revision
      if (!closed && value.available === false && own >= lastApplied) {
        // Availability is not configuration. Losing dependencies must remain
        // visible even when the unavailable snapshot has no revision/document.
        lastApplied = own
        publish({ ...value, instanceId: snapshot.instanceId, config: snapshot.config, revision: snapshot.revision, error: null })
      } else if (!closed && (newInstance ? own >= lastApplied : newerRevision || (notOlderRevision && own >= lastApplied))) {
        lastApplied = Math.max(lastApplied, own)
        publish({ ...value, error: null })
      }
      return value
    } catch (error) {
      if (!closed && own >= lastApplied) {
        lastApplied = own
        publish({ available: false, writable: false, error: error?.message ?? String(error) })
      }
      throw error
    }
  }
  const heartbeat = async () => {
    if (closed || !mobile || !pageId || !pageActive || win?.document?.visibilityState === 'hidden' || heartbeatInFlight) return
    heartbeatInFlight = true
    try { await update('heartbeat', { pageId, mobile: true, sequence: ++presenceSequence }) } catch { /* UI shows the failure; TTL recovers offline leases. */ }
    finally { heartbeatInFlight = false }
  }
  const leave = () => {
    if (!mobile || !pageId || !started) return
    // keepalive is best effort; the server's TTL is the authoritative fallback.
    void request('leave', { pageId, mobile: true, sequence: ++presenceSequence }, { keepalive: true }).catch(() => {})
  }
  const pagehide = () => { pageActive = false; leave() }
  const pageshow = () => { pageActive = true; void heartbeat() }
  const visibility = () => { if (win?.document?.visibilityState !== 'hidden') void heartbeat() }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    refresh: () => update('status'),
    configure: (value, revision) => update('configure', { value: normalizeMobileModeConfig(value), revision }),
    start() {
      if (started || closed || !win) return
      started = true
      if (!mobile || !pageId) return
      win.addEventListener?.('pagehide', pagehide)
      win.addEventListener?.('pageshow', pageshow)
      win.addEventListener?.('online', pageshow)
      win.document?.addEventListener?.('visibilitychange', visibility)
      interval = win.setInterval?.(() => { void heartbeat() }, MOBILE_HEARTBEAT_MS)
      void heartbeat()
    },
    stop() {
      if (closed) return
      closed = true
      win?.clearInterval?.(interval)
      win?.removeEventListener?.('pagehide', pagehide)
      win?.removeEventListener?.('pageshow', pageshow)
      win?.removeEventListener?.('online', pageshow)
      win?.document?.removeEventListener?.('visibilitychange', visibility)
      for (const controller of requests) controller.abort()
      leave()
      listeners.clear()
    },
  }
}
