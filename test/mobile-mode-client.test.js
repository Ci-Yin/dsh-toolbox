import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { createMobileModeClient, isPhoneBrowser } from '../src/mobile-mode/client.js'
import { MOBILE_HEARTBEAT_MS, MOBILE_MODE_ROUTE } from '../src/mobile-mode/shared.js'

const phoneUserAgent = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1'
const desktopUserAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36'

async function flushMicrotasks() {
  for (let index = 0; index < 10; index += 1) await Promise.resolve()
}

// Only the isolated window owns these timers; React/Node and other tests keep theirs.
function installClock(win) {
  let now = 0
  let nextId = 0
  const tasks = new Map()
  const schedule = (callback, delay, repeat) => {
    const id = ++nextId
    tasks.set(id, { callback, due: now + delay, repeat })
    return id
  }
  win.setTimeout = (callback, delay) => schedule(callback, delay, 0)
  win.setInterval = (callback, delay) => schedule(callback, delay, delay)
  win.clearTimeout = win.clearInterval = id => tasks.delete(id)
  return {
    tasks,
    async tick(milliseconds) {
      const end = now + milliseconds
      while (true) {
        const next = [...tasks].sort((a, b) => a[1].due - b[1].due).find(([, task]) => task.due <= end)
        if (!next) break
        const [id, task] = next
        now = task.due
        if (task.repeat) task.due += task.repeat
        else tasks.delete(id)
        task.callback()
        await flushMicrotasks()
      }
      now = end
      await flushMicrotasks()
    },
  }
}

function hostSnapshot(patch = {}) {
  return {
    available: true, writable: true, revision: 1, instanceId: 'host-instance-a',
    config: { enabled: false, targets: [], timeoutSeconds: 120 },
    status: 'disabled', onlineCount: 0, plugins: [], pending: [], issues: [],
    ...patch,
  }
}

function response(value = hostSnapshot()) {
  return { ok: true, status: 200, json: async () => ({ ok: true, value }) }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

async function createBrowser(t, { userAgent = phoneUserAgent, userAgentData, hidden = false, transport, crypto = true } = {}) {
  // No resources or scripts are loaded. Every request is handled in memory.
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://mobile-mode.test/', pretendToBeVisual: true })
  const win = dom.window
  Object.defineProperty(win.navigator, 'userAgent', { configurable: true, value: userAgent })
  Object.defineProperty(win.navigator, 'userAgentData', { configurable: true, value: userAgentData })
  let visibility = hidden ? 'hidden' : 'visible'
  Object.defineProperty(win.document, 'visibilityState', { configurable: true, get: () => visibility })
  if (!crypto) Object.defineProperty(win, 'crypto', { configurable: true, value: undefined })
  const clock = installClock(win)
  const calls = []
  const fetchImpl = (url, init) => {
    const call = { url, init, body: JSON.parse(init.body) }
    calls.push(call)
    return transport ? transport(call) : Promise.resolve(response())
  }
  // Drain JSDOM's initial load/pageshow before exercising explicit lifecycle events.
  await flushMicrotasks()
  const client = createMobileModeClient({ window: win, fetchImpl })
  t.after(async () => {
    client.stop()
    await flushMicrotasks()
    dom.window.close()
  })
  return {
    win, client, calls, clock,
    async event(type) {
      win.dispatchEvent(new win.Event(type))
      await flushMicrotasks()
    },
    async setVisibility(value) {
      visibility = value
      win.document.dispatchEvent(new win.Event('visibilitychange'))
      await flushMicrotasks()
    },
  }
}

test('phone detection accepts phone UAs and mobile client hints, not desktop or tablet UAs', () => {
  const cases = [
    [phoneUserAgent, true],
    ['Mozilla/5.0 (iPod touch; CPU iPhone OS 15_0 like Mac OS X) Mobile/15E148', true],
    ['Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36', true],
    ['Mozilla/5.0 (Windows Phone 10.0; Android 6.0.1) Mobile Safari/537.36', true],
    [desktopUserAgent, false],
    ['Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1', false],
    ['Mozilla/5.0 (Linux; Android 14; SM-X910) AppleWebKit/537.36 Chrome/130.0 Safari/537.36', false],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15', false],
    ['', false],
  ]
  for (const [userAgent, expected] of cases) assert.equal(isPhoneBrowser({ userAgent, maxTouchPoints: 5 }), expected, userAgent)
  assert.equal(isPhoneBrowser({ userAgent: desktopUserAgent, userAgentData: { mobile: true } }), true)
  assert.equal(isPhoneBrowser({ userAgent: desktopUserAgent, userAgentData: { mobile: false } }), false)
  assert.equal(isPhoneBrowser(undefined), false)
})

test('initial snapshot is off with an empty selection and never starts transport implicitly', async t => {
  const { client, calls, clock } = await createBrowser(t)
  assert.deepEqual(client.getSnapshot(), {
    available: false, writable: false, revision: 0,
    config: { enabled: false, targets: [], timeoutSeconds: 120 },
    status: 'unavailable', onlineCount: 0, plugins: [], pending: [], issues: [], mobile: true, error: null,
  })
  assert.equal(calls.length, 0)
  assert.equal(clock.tasks.size, 0)
})

test('desktop, tablet, and missing secure identity never acquire a phone lease', async t => {
  for (const options of [
    { userAgent: desktopUserAgent },
    { userAgent: 'Mozilla/5.0 (iPad; CPU OS 18_0) Mobile/15E148 Safari/604.1' },
    { userAgent: 'Mozilla/5.0 (Linux; Android 14; SM-X910) Chrome/130.0 Safari/537.36' },
    { crypto: false },
  ]) {
    await t.test(JSON.stringify(options), async subtest => {
      const { client, calls, clock, win, event, setVisibility } = await createBrowser(subtest, options)
      Object.defineProperty(win, 'innerWidth', { value: 360 })
      Object.defineProperty(win.navigator, 'maxTouchPoints', { value: 5 })
      client.start()
      await event('pageshow')
      await event('online')
      await setVisibility('visible')
      await clock.tick(MOBILE_HEARTBEAT_MS * 3)
      assert.equal(calls.length, 0)
      assert.equal(clock.tasks.size, 0)
      await client.refresh()
      assert.deepEqual(calls.map(call => call.body), [{ action: 'status' }])
      client.stop()
      assert.equal(calls.length, 1)
    })
  }
})

test('each document has a distinct stable lease id and sends only authenticated same-origin JSON', async t => {
  const first = await createBrowser(t)
  const second = await createBrowser(t)
  first.client.start()
  second.client.start()
  await flushMicrotasks()
  assert.equal(first.calls.length, 1)
  assert.equal(second.calls.length, 1)
  const firstId = first.calls[0].body.pageId
  const secondId = second.calls[0].body.pageId
  assert.equal(typeof firstId, 'string')
  assert.ok(firstId.length >= 32)
  assert.notEqual(firstId, secondId)
  first.client.start()
  await first.clock.tick(MOBILE_HEARTBEAT_MS)
  assert.equal(first.calls.length, 2, 'start is idempotent and creates only one interval')
  await first.event('pagehide')
  await first.event('pageshow')
  assert.deepEqual(first.calls.map(call => call.body.action), ['heartbeat', 'heartbeat', 'leave', 'heartbeat'])
  for (const call of first.calls) {
    assert.equal(call.url, MOBILE_MODE_ROUTE)
    assert.equal(call.init.method, 'POST')
    assert.equal(call.init.credentials, 'same-origin')
    assert.equal(call.init.cache, 'no-store')
    assert.deepEqual(call.init.headers, { 'content-type': 'application/json' })
    assert.equal(call.body.pageId, firstId)
    assert.equal(call.body.mobile, true)
    assert.ok(call.init.signal instanceof AbortSignal)
  }
  assert.deepEqual(first.calls.map(call => call.body.sequence), [1, 2, 3, 4])
  assert.equal(second.calls[0].body.sequence, 1, 'each document owns its sequence')
  assert.equal(first.calls[2].init.keepalive, true)
  assert.equal(first.calls[3].init.keepalive, false)
})

test('secure random bytes provide a document id when randomUUID is unavailable', async t => {
  const { win, clock } = await createBrowser(t)
  let randomCalls = 0
  Object.defineProperty(win, 'crypto', {
    configurable: true,
    value: { getRandomValues(bytes) { randomCalls += 1; bytes.fill(0xab); return bytes } },
  })
  const calls = []
  const client = createMobileModeClient({ window: win, fetchImpl: async (url, init) => {
    calls.push(JSON.parse(init.body))
    return response()
  } })
  t.after(() => client.stop())
  client.start()
  await flushMicrotasks()
  await clock.tick(MOBILE_HEARTBEAT_MS)
  assert.equal(randomCalls, 1)
  assert.deepEqual(calls.map(call => call.pageId), ['ab'.repeat(16), 'ab'.repeat(16)])
  client.stop()
  await flushMicrotasks()
})

test('hidden documents suppress heartbeats until visible, including initial hidden startup', async t => {
  const { client, calls, clock, setVisibility, event } = await createBrowser(t, { hidden: true })
  client.start()
  await clock.tick(MOBILE_HEARTBEAT_MS * 3)
  await event('online')
  await event('pageshow')
  assert.equal(calls.length, 0)
  await setVisibility('visible')
  assert.equal(calls.length, 1)
  await clock.tick(MOBILE_HEARTBEAT_MS)
  assert.equal(calls.length, 2)
  await setVisibility('hidden')
  await clock.tick(MOBILE_HEARTBEAT_MS * 3)
  assert.equal(calls.length, 2)
  await setVisibility('visible')
  assert.equal(calls.length, 3)
  assert.ok(calls.every(call => call.body.action === 'heartbeat'))
})

test('pagehide releases the lease and suspends heartbeats; pageshow resumes the same document', async t => {
  const { client, calls, clock, event, setVisibility } = await createBrowser(t)
  client.start()
  await flushMicrotasks()
  const pageId = calls[0].body.pageId
  await event('pagehide')
  assert.deepEqual(calls[1].body, { action: 'leave', pageId, mobile: true, sequence: 2 })
  assert.equal(calls[1].init.keepalive, true)
  await clock.tick(MOBILE_HEARTBEAT_MS * 2)
  await setVisibility('visible')
  assert.equal(calls.length, 2)
  await event('pageshow')
  assert.deepEqual(calls[2].body, { action: 'heartbeat', pageId, mobile: true, sequence: 3 })
  await clock.tick(MOBILE_HEARTBEAT_MS)
  assert.equal(calls.length, 4)
})

test('a slow heartbeat cannot overlap with visibility, pageshow, online, or interval callbacks', async t => {
  const pending = deferred()
  let count = 0
  const { client, calls, clock, event, setVisibility } = await createBrowser(t, {
    // Intentionally ignore abort until explicitly resolved to stress the in-flight guard.
    transport: call => call.body.action === 'heartbeat' && count++ === 0 ? pending.promise : Promise.resolve(response()),
  })
  client.start()
  await event('pageshow')
  await event('online')
  await setVisibility('visible')
  await clock.tick(MOBILE_HEARTBEAT_MS * 2)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].init.signal.aborted, true)
  pending.resolve(response())
  await flushMicrotasks()
  await clock.tick(MOBILE_HEARTBEAT_MS)
  assert.equal(calls.length, 2)
})

test('a ten-second transport timeout aborts the request, publishes failure, and permits retry', async t => {
  let first = true
  const { client, calls, clock } = await createBrowser(t, {
    transport: call => {
      if (!first) return Promise.resolve(response())
      first = false
      return new Promise((resolve, reject) => call.init.signal.addEventListener('abort', () => reject(new Error('request-timeout')), { once: true }))
    },
  })
  client.start()
  await clock.tick(9999)
  assert.equal(calls[0].init.signal.aborted, false)
  assert.equal(client.getSnapshot().error, null)
  await clock.tick(1)
  assert.equal(calls[0].init.signal.aborted, true)
  assert.equal(client.getSnapshot().error, 'request-timeout')
  assert.equal(client.getSnapshot().writable, false)
  await clock.tick(MOBILE_HEARTBEAT_MS - 10000)
  assert.equal(calls.length, 2)
  assert.equal(client.getSnapshot().error, null)
  assert.equal(client.getSnapshot().available, true)
})

test('stop aborts in-flight requests, releases once, removes listeners and timers, and forbids restart', async t => {
  const { client, calls, clock, event, setVisibility } = await createBrowser(t, {
    transport: call => call.body.action === 'leave' ? Promise.resolve(response()) : new Promise((resolve, reject) => {
      call.init.signal.addEventListener('abort', () => reject(new Error('disposed')), { once: true })
    }),
  })
  let notifications = 0
  client.subscribe(() => { notifications += 1 })
  client.start()
  const before = client.getSnapshot()
  client.stop()
  await flushMicrotasks()
  assert.equal(calls[0].init.signal.aborted, true)
  assert.deepEqual(calls.map(call => call.body.action), ['heartbeat', 'leave'])
  assert.equal(calls[1].init.keepalive, true)
  assert.equal(clock.tasks.size, 0)
  assert.equal(notifications, 0)
  assert.equal(client.getSnapshot(), before)
  client.stop()
  client.start()
  await event('pagehide')
  await event('pageshow')
  await event('online')
  await setVisibility('visible')
  await clock.tick(MOBILE_HEARTBEAT_MS * 3)
  assert.equal(calls.length, 2)
  assert.equal(clock.tasks.size, 0)
})

test('transport and malformed response failures remain visible until a successful refresh', async t => {
  const cases = [
    ['offline', () => Promise.reject(new Error('offline'))],
    ['not-authorized', async () => ({ ok: false, status: 403, json: async () => ({ ok: false, error: { message: 'not-authorized' } }) })],
    ['mobile-mode-http-503', async () => ({ ok: false, status: 503, json: async () => ({}) })],
    ['host-rejected', async () => ({ ok: true, status: 200, json: async () => ({ ok: false, error: { message: 'host-rejected' } }) })],
    ['mobile-mode-invalid-response', async () => ({ ok: true, status: 200, json: async () => ({ ok: true, value: {} }) })],
    ['invalid-json', async () => ({ ok: true, status: 200, json: async () => { throw new Error('invalid-json') } })],
  ]
  for (const [message, failure] of cases) {
    await t.test(message, async subtest => {
      let fail = true
      const { client, clock } = await createBrowser(subtest, { transport: call => fail ? failure(call) : Promise.resolve(response()) })
      let notifications = 0
      const unsubscribe = client.subscribe(() => { notifications += 1 })
      await assert.rejects(client.refresh(), { message })
      assert.equal(client.getSnapshot().error, message)
      assert.equal(client.getSnapshot().available, false)
      assert.equal(client.getSnapshot().writable, false)
      assert.equal(clock.tasks.size, 0)
      assert.equal(notifications, 1)
      fail = false
      await client.refresh()
      assert.equal(client.getSnapshot().error, null)
      assert.equal(client.getSnapshot().available, true)
      assert.equal(notifications, 2)
      unsubscribe()
      await client.refresh()
      assert.equal(notifications, 2)
    })
  }
})

test('missing transport rejects explicitly without contacting a live endpoint', async () => {
  const client = createMobileModeClient()
  client.start()
  await assert.rejects(client.refresh(), { message: 'mobile-mode-transport-unavailable' })
  assert.equal(client.getSnapshot().error, 'mobile-mode-transport-unavailable')
  assert.equal(client.getSnapshot().mobile, false)
  client.stop()
})

test('late success or failure from an older request cannot replace a newer snapshot', async t => {
  for (const failOlder of [false, true]) {
    await t.test(failOlder ? 'older failure' : 'older success', async subtest => {
      const older = deferred()
      const newer = deferred()
      let count = 0
      const { client } = await createBrowser(subtest, { transport: () => ++count === 1 ? older.promise : newer.promise })
      const first = client.refresh()
      const firstResult = failOlder ? assert.rejects(first, { message: 'stale-failure' }) : first
      const second = client.refresh()
      newer.resolve(response(hostSnapshot({ revision: 9, onlineCount: 2 })))
      await second
      if (failOlder) older.reject(new Error('stale-failure'))
      else older.resolve(response(hostSnapshot({ revision: 2, onlineCount: 1 })))
      await firstResult
      assert.equal(client.getSnapshot().revision, 9)
      assert.equal(client.getSnapshot().onlineCount, 2)
      assert.equal(client.getSnapshot().error, null)
    })
  }
})

test('same-revision status responses still honor the newer request order', async t => {
  const older = deferred()
  const newer = deferred()
  let count = 0
  const { client } = await createBrowser(t, { transport: () => ++count === 1 ? older.promise : newer.promise })
  const first = client.refresh()
  const second = client.refresh()
  newer.resolve(response(hostSnapshot({ revision: 7, onlineCount: 2, status: 'active' })))
  await second
  older.resolve(response(hostSnapshot({ revision: 7, onlineCount: 0, status: 'idle' })))
  await first
  assert.equal(client.getSnapshot().revision, 7)
  assert.equal(client.getSnapshot().onlineCount, 2)
  assert.equal(client.getSnapshot().status, 'active')
})

test('a configure response is not discarded when a later poll returned an older configuration', async t => {
  const saveResponse = deferred()
  const pollResponse = deferred()
  const { client } = await createBrowser(t, {
    transport: call => call.body.action === 'configure' ? saveResponse.promise : pollResponse.promise,
  })
  const savedConfig = { enabled: true, targets: ['plugin-a'], timeoutSeconds: 180 }
  const save = client.configure(savedConfig, 7)
  const poll = client.refresh()
  // Request delivery may reorder: the later poll can observe the server before save commits.
  pollResponse.resolve(response(hostSnapshot({ revision: 7 })))
  await poll
  saveResponse.resolve(response(hostSnapshot({ revision: 8, config: savedConfig })))
  await save
  assert.equal(client.getSnapshot().revision, 8)
  assert.deepEqual(client.getSnapshot().config, savedConfig)
})

test('a later stale poll cannot overwrite a configure response with a newer revision', async t => {
  const saveResponse = deferred()
  const pollResponse = deferred()
  const { client } = await createBrowser(t, {
    transport: call => call.body.action === 'configure' ? saveResponse.promise : pollResponse.promise,
  })
  const savedConfig = { enabled: true, targets: ['plugin-a'], timeoutSeconds: 180 }
  const save = client.configure(savedConfig, 7)
  const poll = client.refresh()
  saveResponse.resolve(response(hostSnapshot({ revision: 8, config: savedConfig })))
  await save
  pollResponse.resolve(response(hostSnapshot({ revision: 7 })))
  await poll
  assert.equal(client.getSnapshot().revision, 8)
  assert.deepEqual(client.getSnapshot().config, savedConfig)
})

test('dependency loss publishes unavailable state without discarding the last saved configuration or revision', async t => {
  const config = { enabled: true, targets: ['plugin-a'], timeoutSeconds: 180 }
  const values = [
    hostSnapshot({ revision: 7, config, status: 'active' }),
    hostSnapshot({ available: false, writable: false, revision: 0, status: 'unavailable', issues: [{ code: 'host-unavailable', message: 'required-services-unavailable' }] }),
    hostSnapshot({ revision: 7, config, status: 'idle' }),
  ]
  const { client } = await createBrowser(t, { transport: async () => response(values.shift()) })
  await client.refresh()
  await client.refresh()
  assert.equal(client.getSnapshot().available, false)
  assert.equal(client.getSnapshot().writable, false)
  assert.equal(client.getSnapshot().status, 'unavailable')
  assert.equal(client.getSnapshot().revision, 7)
  assert.equal(client.getSnapshot().instanceId, 'host-instance-a')
  assert.deepEqual(client.getSnapshot().config, config)
  assert.deepEqual(client.getSnapshot().issues, [{ code: 'host-unavailable', message: 'required-services-unavailable' }])
  await client.refresh()
  assert.equal(client.getSnapshot().available, true)
  assert.equal(client.getSnapshot().writable, true)
  assert.equal(client.getSnapshot().status, 'idle')
})

test('a new host instance may reset its settings revision after an unavailable transition', async t => {
  const oldConfig = { enabled: true, targets: ['plugin-a'], timeoutSeconds: 180 }
  const newConfig = { enabled: false, targets: ['plugin-b'], timeoutSeconds: 240 }
  const values = [
    hostSnapshot({ revision: 17, config: oldConfig }),
    hostSnapshot({ instanceId: 'host-instance-b', available: false, writable: false, revision: 0, status: 'unavailable' }),
    hostSnapshot({ instanceId: 'host-instance-b', revision: 1, config: newConfig }),
  ]
  const { client } = await createBrowser(t, { transport: async () => response(values.shift()) })
  await client.refresh()
  await client.refresh()
  assert.equal(client.getSnapshot().available, false)
  assert.equal(client.getSnapshot().revision, 17)
  assert.deepEqual(client.getSnapshot().config, oldConfig)
  await client.refresh()
  assert.equal(client.getSnapshot().instanceId, 'host-instance-b')
  assert.equal(client.getSnapshot().revision, 1)
  assert.equal(client.getSnapshot().available, true)
  assert.deepEqual(client.getSnapshot().config, newConfig)
})

test('an older response from the retired instance cannot undo the new instance revision reset', async t => {
  const oldResponse = deferred()
  const newResponse = deferred()
  let count = 0
  const { client } = await createBrowser(t, { transport: () => {
    count += 1
    if (count === 1) return Promise.resolve(response(hostSnapshot({ revision: 17 })))
    return count === 2 ? oldResponse.promise : newResponse.promise
  } })
  await client.refresh()
  const oldRequest = client.refresh()
  const newRequest = client.refresh()
  newResponse.resolve(response(hostSnapshot({ instanceId: 'host-instance-b', revision: 1, onlineCount: 2 })))
  await newRequest
  oldResponse.resolve(response(hostSnapshot({ revision: 18, onlineCount: 1 })))
  await oldRequest
  assert.equal(client.getSnapshot().instanceId, 'host-instance-b')
  assert.equal(client.getSnapshot().revision, 1)
  assert.equal(client.getSnapshot().onlineCount, 2)
})

test('a delayed unavailable response cannot hide a newer successful status', async t => {
  const oldResponse = deferred()
  const newResponse = deferred()
  let count = 0
  const { client } = await createBrowser(t, { transport: () => ++count === 1 ? oldResponse.promise : newResponse.promise })
  const oldRequest = client.refresh()
  const newRequest = client.refresh()
  newResponse.resolve(response(hostSnapshot({ revision: 7 })))
  await newRequest
  oldResponse.resolve(response(hostSnapshot({ available: false, writable: false, revision: 0, status: 'unavailable' })))
  await oldRequest
  assert.equal(client.getSnapshot().available, true)
  assert.equal(client.getSnapshot().writable, true)
  assert.equal(client.getSnapshot().revision, 7)
})

test('configure validates and normalizes values before transport and forwards the CAS revision', async t => {
  const { client, calls } = await createBrowser(t)
  const invalid = [
    [null, 'config'], [[], 'config'], ['enabled', 'config'],
    [{ enabled: 'false' }, 'enabled'], [{ enabled: 1 }, 'enabled'],
    [{ targets: 'plugin-a' }, 'targets'], [{ targets: [42] }, 'targets'],
    [{ targets: [' '] }, 'targets'], [{ targets: ['x'.repeat(257)] }, 'targets'],
    [{ targets: Array.from({ length: 101 }, (_, index) => `plugin-${index}`) }, 'targets'],
    ...[59, 601, 120.5, '120', '', NaN].map(timeoutSeconds => [{ timeoutSeconds }, 'timeout']),
  ]
  for (const [value, kind] of invalid) {
    await assert.rejects(async () => client.configure(value, 7), { message: `invalid-mobile-mode-${kind}` })
  }
  assert.equal(calls.length, 0, 'invalid input must not cross the transport boundary')
  const value = { enabled: true, targets: ['plugin-a', 'plugin-a', 'plugin-b'], timeoutSeconds: 60 }
  await client.configure(value, 7)
  assert.deepEqual(calls[0].body, { action: 'configure', value: { enabled: true, targets: ['plugin-a', 'plugin-b'], timeoutSeconds: 60 }, revision: 7 })
  assert.deepEqual(value.targets, ['plugin-a', 'plugin-a', 'plugin-b'], 'normalization does not mutate the caller draft')
  await client.configure({ timeoutSeconds: 600 }, 8)
  assert.deepEqual(calls[1].body, { action: 'configure', value: { enabled: false, targets: [], timeoutSeconds: 600 }, revision: 8 })
  await client.configure({}, 9)
  assert.deepEqual(calls[2].body.value, { enabled: false, targets: [], timeoutSeconds: 120 })
})
