import { test } from 'node:test'
import assert from 'node:assert/strict'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { Simulate } from 'react-dom/test-utils'
import { JSDOM } from 'jsdom'
import { createMobileModeSettings } from '../src/mobile-mode/settings.js'
import { createMobileModeClient } from '../src/mobile-mode/client.js'
import { enMobile, zhMobile } from '../src/mobile-mode/locales.js'
import { MOBILE_MODE_ROUTE } from '../src/mobile-mode/shared.js'

const Settings = createMobileModeSettings(React)
const plugins = [
  { entryId: 'third-party-a', moduleName: 'fixture-plugin-a', title: { en: 'Plugin Alpha', zh: '插件甲' }, selectable: true, enabled: true },
  { entryId: 'third-party-b', moduleName: 'fixture-plugin-b', title: 'Plugin Beta', selectable: true, enabled: false },
  { entryId: 'protected-toolbox', moduleName: 'dsh-toolbox', title: 'Toolbox', selectable: false, enabled: true, reason: 'self' },
  { entryId: 'protected-bridge', moduleName: 'fixture-remote-bridge', title: 'Remote bridge', selectable: false, enabled: true, reason: 'connection' },
  { entryId: 'protected-core', moduleName: '@deepseek-ai/fixture-core', title: 'Core service', selectable: false, enabled: true, reason: 'core' },
].map(row => ({ ...row, bundleName: 'fixture-bundle', bundleTitle: { en: 'Fixture bundle', zh: '测试插件包' }, topologyKnown: true, parentId: null, ancestorIds: [], ownEnabled: row.enabled, fiberPhase: row.enabled ? 'active' : null }))

function hostSnapshot(patch = {}) {
  return {
    available: true, writable: true, revision: 7,
    config: { enabled: false, targets: [], timeoutSeconds: 120 },
    status: 'disabled', onlineCount: 0, plugins: structuredClone(plugins),
    pending: [], issues: [], mobile: false, error: null,
    topology: { source: 'loader', dependenciesKnown: false },
    ...patch,
  }
}

function translate(dictionary = enMobile) {
  return (key, values = {}) => {
    assert.ok(Object.hasOwn(dictionary, key), `missing translation: ${key}`)
    return dictionary[key].replace(/\{(\w+)\}/gu, (match, name) => String(values[name] ?? match))
  }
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

// A test-local clock avoids wall-clock waits and never replaces host/Node timers.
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
        for (let index = 0; index < 10; index += 1) await Promise.resolve()
      }
      now = end
    },
  }
}

function createClient(initial = hostSnapshot()) {
  let snapshot = structuredClone(initial)
  const listeners = new Set()
  const refreshCalls = []
  const configureCalls = []
  const publish = patch => {
    snapshot = { ...snapshot, ...structuredClone(patch) }
    for (const listener of [...listeners]) listener()
  }
  const client = {
    getSnapshot: () => snapshot,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    async refresh() {
      refreshCalls.push({})
      return client.onRefresh ? client.onRefresh() : snapshot
    },
    async configure(value, revision) {
      const call = { value: structuredClone(value), revision }
      configureCalls.push(call)
      if (client.onConfigure) return client.onConfigure(call)
      publish({ config: value, revision: snapshot.revision + 1 })
      return snapshot
    },
  }
  return { client, publish, listeners, refreshCalls, configureCalls }
}

async function mount(t, { initial, active = true, dictionary = enMobile, lang = 'en', confirm, realClient = false, expandGroups = true } = {}) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'https://mobile-mode.test/' })
  const win = dom.window
  const previous = new Map(['window', 'document', 'IS_REACT_ACT_ENVIRONMENT'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  globalThis.window = win
  globalThis.document = win.document
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  win.document.documentElement.lang = lang
  const clock = installClock(win)
  const confirmationCalls = []
  win.confirm = message => {
    confirmationCalls.push(message)
    return confirm ? confirm(message) : true
  }
  // No default network transport, no host context, and no plugin manager is used.
  win.fetch = () => { throw new Error('unexpected-network-request') }
  let harness = createClient(initial)
  const wireCalls = []
  if (realClient) {
    let snapshot = hostSnapshot(initial)
    const client = createMobileModeClient({
      window: win,
      fetchImpl: async (url, init) => {
        assert.equal(url, MOBILE_MODE_ROUTE)
        const body = JSON.parse(init.body)
        wireCalls.push(body)
        if (body.action === 'configure') snapshot = { ...snapshot, config: body.value, revision: snapshot.revision + 1 }
        else assert.equal(body.action, 'status')
        return { ok: true, status: 200, json: async () => ({ ok: true, value: snapshot }) }
      },
    })
    harness = { client }
  }
  const { client } = harness
  const root = createRoot(win.document.getElementById('root'))
  const tText = translate(dictionary)
  let mounted = true
  const unmount = async () => {
    if (!mounted) return
    await act(async () => root.unmount())
    mounted = false
  }
  t.after(async () => {
    try {
      await unmount()
      client.stop?.()
      dom.window.close()
    } finally {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor)
        else delete globalThis[key]
      }
    }
  })
  const render = async nextActive => {
    await act(async () => root.render(React.createElement(Settings, { client, active: nextActive, t: tText, win })))
  }
  await render(active)
  // Legacy row-interaction cases deliberately open the groups first. Dedicated
  // tree tests opt out to verify the collapsed default itself.
  if (expandGroups) {
    for (const toggle of win.document.querySelectorAll('[data-mobile-group-toggle][aria-expanded="false"]')) {
      await act(async () => toggle.click())
    }
  }
  const query = selector => {
    const node = win.document.querySelector(selector)
    assert.ok(node, `missing node: ${selector}`)
    return node
  }
  const button = key => {
    const node = [...win.document.querySelectorAll('button')].find(element => element.textContent === tText(key))
    assert.ok(node, `missing button: ${key}`)
    return node
  }
  return {
    ...harness, win, clock, query, button, render, unmount, confirmationCalls, wireCalls,
    text: () => win.document.body.textContent,
    click: async element => { await act(async () => element.click()) },
    change: async (element, target) => { await act(async () => Simulate.change(element, { target })) },
    tick: async milliseconds => { await act(async () => clock.tick(milliseconds)) },
  }
}

test('defaults remain off with no selections; protected inventory cannot be selected or saved implicitly', async t => {
  const view = await mount(t)
  assert.equal(view.query('[data-mobile-enabled]').checked, false)
  assert.equal(view.query('[data-mobile-enabled]').getAttribute('aria-checked'), 'false')
  assert.equal(view.query('[data-mobile-timeout]').value, '120')
  assert.equal(view.query('[data-mobile-timeout]').min, '60')
  assert.equal(view.query('[data-mobile-timeout]').max, '600')
  assert.equal(view.query('[data-mobile-save]').disabled, true)
  assert.equal(view.refreshCalls.length, 1)
  assert.equal(view.configureCalls.length, 0)
  assert.equal(view.confirmationCalls.length, 0)
  for (const row of plugins) {
    const checkbox = view.query(`[data-mobile-target="${row.entryId}"]`)
    assert.equal(checkbox.checked, false)
    assert.equal(checkbox.disabled, !row.selectable)
    if (!row.selectable) {
      await view.click(checkbox)
      assert.equal(checkbox.checked, false)
      assert.ok(checkbox.closest('label').textContent.includes(row.reason))
    }
  }
  assert.equal(view.query('[data-mobile-save]').disabled, true)
  assert.match(view.text(), /Off by default; an empty selection changes nothing/u)
  assert.match(view.text(), /not recognized as a phone/u)
  assert.equal(view.configureCalls.length, 0, 'render and polling never modify plugins or configuration')
})

test('only active settings poll, and deactivation/unmount clean up timers and subscriptions', async t => {
  const view = await mount(t, { active: false })
  assert.equal(view.refreshCalls.length, 0)
  assert.equal(view.clock.tasks.size, 0)
  assert.equal(view.listeners.size, 1)
  await view.tick(30000)
  assert.equal(view.refreshCalls.length, 0)
  await view.render(true)
  assert.equal(view.refreshCalls.length, 1)
  assert.equal(view.clock.tasks.size, 1)
  await view.tick(9999)
  assert.equal(view.refreshCalls.length, 1)
  await view.tick(1)
  assert.equal(view.refreshCalls.length, 2)
  await view.render(false)
  assert.equal(view.clock.tasks.size, 0)
  await view.tick(30000)
  assert.equal(view.refreshCalls.length, 2)
  await view.render(true)
  assert.equal(view.refreshCalls.length, 3)
  await view.unmount()
  assert.equal(view.listeners.size, 0)
  assert.equal(view.clock.tasks.size, 0)
  await view.tick(30000)
  assert.equal(view.refreshCalls.length, 3)
})

test('enabling requires explicit confirmation, cancellation preserves the draft, and save forwards its revision', async t => {
  let approved = false
  const view = await mount(t, { confirm: () => approved })
  await view.click(view.query('[data-mobile-target="third-party-a"]'))
  await view.click(view.query('[data-mobile-enabled]'))
  assert.equal(view.configureCalls.length, 0)
  assert.equal(view.confirmationCalls.length, 0, 'editing alone does not ask for or grant authorization')
  await view.click(view.query('[data-mobile-save]'))
  assert.deepEqual(view.confirmationCalls, [enMobile['mobile.confirm']])
  assert.equal(view.configureCalls.length, 0)
  assert.equal(view.query('[data-mobile-enabled]').checked, true)
  assert.equal(view.query('[data-mobile-target="third-party-a"]').checked, true)
  assert.equal(view.query('[data-mobile-save]').disabled, false)
  approved = true
  await view.click(view.query('[data-mobile-save]'))
  assert.equal(view.confirmationCalls.length, 2)
  assert.deepEqual(view.configureCalls, [{ value: { enabled: true, targets: ['third-party-a'], timeoutSeconds: 120 }, revision: 7 }])
  assert.equal(view.query('[data-mobile-save]').disabled, true)
  assert.equal(view.query('.dsh-toolbox-notice[data-kind="ok"]').textContent, enMobile['mobile.saved'])
})

test('a missing confirm function cannot authorize enabling', async t => {
  const view = await mount(t)
  view.win.confirm = undefined
  await view.click(view.query('[data-mobile-enabled]'))
  await view.click(view.query('[data-mobile-save]'))
  assert.equal(view.configureCalls.length, 0)
  assert.equal(view.query('[data-mobile-enabled]').checked, true)
  assert.equal(view.query('[data-mobile-save]').disabled, false)
})

test('adding targets while enabled asks for authorization; removing targets, timeout changes, and disabling do not', async t => {
  const view = await mount(t, { initial: hostSnapshot({ config: { enabled: true, targets: ['third-party-a'], timeoutSeconds: 120 } }) })
  await view.click(view.query('[data-mobile-target="third-party-b"]'))
  await view.click(view.query('[data-mobile-save]'))
  assert.equal(view.confirmationCalls.length, 1)
  assert.deepEqual(view.configureCalls[0].value.targets, ['third-party-a', 'third-party-b'])
  await view.click(view.query('[data-mobile-target="third-party-a"]'))
  await view.click(view.query('[data-mobile-save]'))
  assert.equal(view.confirmationCalls.length, 1)
  assert.deepEqual(view.configureCalls[1].value.targets, ['third-party-b'])
  await view.change(view.query('[data-mobile-timeout]'), { value: '180' })
  await view.click(view.query('[data-mobile-save]'))
  assert.equal(view.configureCalls[2].value.timeoutSeconds, 180)
  assert.equal(view.confirmationCalls.length, 1)
  await view.click(view.query('[data-mobile-enabled]'))
  await view.click(view.query('[data-mobile-save]'))
  assert.equal(view.configureCalls[3].value.enabled, false)
  assert.equal(view.confirmationCalls.length, 1)
})

test('background snapshots do not overwrite a draft or its original CAS revision; conflict remains visible', async t => {
  const view = await mount(t)
  await view.click(view.query('[data-mobile-target="third-party-a"]'))
  await view.change(view.query('[data-mobile-timeout]'), { value: '180' })
  view.client.onRefresh = async () => {
    view.publish({ revision: 8, config: { enabled: true, targets: ['third-party-b'], timeoutSeconds: 240 }, onlineCount: 3, status: 'active' })
    return view.client.getSnapshot()
  }
  await view.tick(10000)
  assert.equal(view.refreshCalls.length, 2)
  assert.equal(view.query('[data-mobile-enabled]').checked, false)
  assert.equal(view.query('[data-mobile-target="third-party-a"]').checked, true)
  assert.equal(view.query('[data-mobile-target="third-party-b"]').checked, false)
  assert.equal(view.query('[data-mobile-timeout]').value, '180')
  assert.match(view.text(), /3 phone pages online/u)
  view.client.onConfigure = async () => { throw new Error('mobile-mode-revision-conflict') }
  await view.click(view.query('[data-mobile-save]'))
  assert.deepEqual(view.configureCalls[0], { value: { enabled: false, targets: ['third-party-a'], timeoutSeconds: 180 }, revision: 7 })
  assert.equal(view.query('[data-mobile-save]').disabled, false)
  assert.match(view.query('.dsh-toolbox-notice[data-kind="error"]').textContent, /mobile-mode-revision-conflict/u)
  assert.equal(view.query('[data-mobile-timeout]').value, '180')
  await view.click(view.button('mobile.refresh'))
  assert.equal(view.query('[data-mobile-enabled]').checked, true)
  assert.equal(view.query('[data-mobile-target="third-party-a"]').checked, false)
  assert.equal(view.query('[data-mobile-target="third-party-b"]').checked, true)
  assert.equal(view.query('[data-mobile-timeout]').value, '240')
  assert.equal(view.win.document.querySelector('.dsh-toolbox-notice'), null)
  assert.equal(view.query('[data-mobile-save]').disabled, true)
  view.client.onConfigure = null
  await view.change(view.query('[data-mobile-timeout]'), { value: '300' })
  await view.click(view.query('[data-mobile-save]'))
  assert.equal(view.configureCalls[1].revision, 8, 'explicit refresh establishes a new edit base')
})

test('unmodified settings follow host snapshots, and an in-flight save disables all mutation controls', async t => {
  const view = await mount(t)
  await act(async () => view.publish({ revision: 12, config: { enabled: false, targets: ['third-party-b'], timeoutSeconds: 200 } }))
  assert.equal(view.query('[data-mobile-target="third-party-b"]').checked, true)
  assert.equal(view.query('[data-mobile-timeout]').value, '200')
  const pending = deferred()
  view.client.onConfigure = () => pending.promise
  await view.change(view.query('[data-mobile-timeout]'), { value: '201' })
  await view.click(view.query('[data-mobile-save]'))
  assert.equal(view.configureCalls.length, 1)
  assert.equal(view.configureCalls[0].revision, 12)
  for (const node of view.win.document.querySelectorAll('[data-mobile-enabled], [data-mobile-timeout], [data-mobile-target], button')) assert.equal(node.disabled, true)
  await view.click(view.query('[data-mobile-save]'))
  assert.equal(view.configureCalls.length, 1, 'a second click cannot duplicate the pending save')
  await act(async () => {
    view.publish({ revision: 13, config: view.configureCalls[0].value })
    pending.resolve(view.client.getSnapshot())
  })
  assert.equal(view.query('[data-mobile-enabled]').disabled, false)
  assert.equal(view.query('[data-mobile-timeout]').disabled, false)
  assert.equal(view.query('[data-mobile-save]').disabled, true)
  assert.equal(view.query('.dsh-toolbox-notice[data-kind="ok"]').textContent, enMobile['mobile.saved'])
})

test('host failures, recovery records and issues are visible while unavailable/read-only state blocks saves', async t => {
  const view = await mount(t, { initial: hostSnapshot({
    available: false, writable: false, status: 'recovering', onlineCount: 2,
    config: { enabled: true, targets: ['third-party-a'], timeoutSeconds: 120 },
    error: 'connection-unavailable',
    pending: [{ entryId: 'third-party-a', moduleName: 'fixture-plugin-a', reason: 'waiting-for-offline' }],
    issues: [{ entryId: 'third-party-b', message: 'manual-conflict' }, { entryId: 'missing-entry', code: 'missing-plugin' }],
    mobile: true,
  }) })
  assert.match(view.query('[role="alert"]').textContent, /connection-unavailable/u)
  assert.match(view.text(), /Recovery records \(1\)/u)
  assert.match(view.text(), /fixture-plugin-a: waiting-for-offline/u)
  assert.match(view.text(), /manual-conflict/u)
  assert.match(view.text(), /missing-entry missing-plugin/u)
  assert.match(view.text(), /Waiting for or processing recovery · 2 phone pages online/u)
  assert.match(view.text(), /recognized as a phone; visible pages/u)
  for (const node of view.win.document.querySelectorAll('[data-mobile-enabled], [data-mobile-timeout], [data-mobile-target], [data-mobile-save]')) assert.equal(node.disabled, true)
  assert.equal(view.button('mobile.refresh').disabled, false)
  await view.click(view.query('[data-mobile-save]'))
  assert.equal(view.configureCalls.length, 0)
  await act(async () => view.publish({ available: true, writable: false, error: null }))
  assert.equal(view.query('[data-mobile-enabled]').disabled, true)
  assert.equal(view.win.document.querySelector('[role="alert"]'), null)
  await act(async () => view.publish({ writable: true }))
  assert.equal(view.query('[data-mobile-enabled]').disabled, false)
})

test('a failed explicit refresh preserves the draft and reports the error without saving', async t => {
  const view = await mount(t)
  await view.change(view.query('[data-mobile-timeout]'), { value: '180' })
  view.client.onRefresh = async () => { throw new Error('refresh-offline') }
  await view.click(view.button('mobile.refresh'))
  assert.match(view.query('.dsh-toolbox-notice[data-kind="error"]').textContent, /refresh-offline/u)
  assert.equal(view.query('[data-mobile-timeout]').value, '180')
  assert.equal(view.query('[data-mobile-save]').disabled, false)
  assert.equal(view.configureCalls.length, 0)
})

test('previously selected protected and missing entries can be removed but cannot be newly selected', async t => {
  const view = await mount(t, { initial: hostSnapshot({ config: { enabled: false, targets: ['protected-toolbox', 'removed-entry'], timeoutSeconds: 120 } }) })
  const selectedProtected = view.query('[data-mobile-target="protected-toolbox"]')
  assert.equal(selectedProtected.checked, true)
  assert.equal(selectedProtected.disabled, false, 'an obsolete selection must remain removable')
  await view.click(selectedProtected)
  assert.equal(selectedProtected.checked, false)
  assert.equal(selectedProtected.disabled, true)
  await view.click(selectedProtected)
  assert.equal(selectedProtected.checked, false)
  assert.match(view.text(), /Selected entry currently unavailable: removed-entry/u)
  await view.click(view.button('mobile.remove'))
  assert.doesNotMatch(view.text(), /Selected entry currently unavailable: removed-entry/u)
  await view.click(view.query('[data-mobile-save]'))
  assert.deepEqual(view.configureCalls[0].value.targets, [])
  assert.equal(view.confirmationCalls.length, 0)
})

test('localized inventory search filters labels without changing a hidden selection', async t => {
  const view = await mount(t, { dictionary: zhMobile, lang: 'zh-CN' })
  assert.match(view.query('[data-mobile-target="third-party-a"]').closest('label').textContent, /插件甲/u)
  await view.click(view.query('[data-mobile-target="third-party-a"]'))
  await view.change(view.query('input[type="search"]'), { value: 'FIXTURE-PLUGIN-B' })
  assert.equal(view.win.document.querySelectorAll('[data-mobile-target]').length, 1)
  assert.equal(view.query('[data-mobile-target="third-party-b"]').checked, false)
  assert.match(view.text(), /已选 1 项/u)
  await view.change(view.query('input[type="search"]'), { value: 'no-match' })
  assert.match(view.text(), /没有匹配的插件条目/u)
  await view.change(view.query('input[type="search"]'), { value: '插件甲' })
  assert.equal(view.query('[data-mobile-target="third-party-a"]').checked, true)
  await view.click(view.query('[data-mobile-save]'))
  assert.deepEqual(view.configureCalls[0].value.targets, ['third-party-a'])
  assert.equal(view.confirmationCalls.length, 0, 'editing an inactive selection does not enable it')
})

function treePlugins() {
  const row = (entryId, patch = {}) => ({
    entryId, moduleName: `fixture-${entryId}`, title: entryId, bundleName: 'bundle-a', bundleTitle: 'Bundle A',
    enabled: true, ownEnabled: true, selectable: true, topologyKnown: true, parentId: null, ancestorIds: [], fiberPhase: 'active',
    ...patch,
  })
  return [
    row('parent', { title: 'Parent entry' }),
    row('child', { title: 'Child entry', parentId: 'parent', ancestorIds: ['parent'] }),
    row('sibling', { title: 'Sibling entry', parentId: 'parent', ancestorIds: ['parent'] }),
    row('independent', { title: 'Independent entry' }),
    row('cross-child', { title: 'Cross bundle child', bundleName: 'bundle-b', bundleTitle: 'Bundle B', parentId: 'parent', ancestorIds: ['parent'] }),
    row('single', { title: 'Single entry', bundleName: 'bundle-single', bundleTitle: 'Single bundle' }),
  ]
}

test('multi-entry bundles start collapsed while singletons render directly and selected groups open automatically', async t => {
  const rows = treePlugins()
  const view = await mount(t, { initial: hostSnapshot({ plugins: rows }), expandGroups: false })
  assert.equal(view.win.document.querySelectorAll('[data-mobile-group]').length, 1)
  assert.equal(view.win.document.querySelectorAll('[data-mobile-single]').length, 2)
  assert.equal(view.win.document.querySelectorAll('[data-mobile-target]').length, 2)
  for (const toggle of view.win.document.querySelectorAll('[data-mobile-group-toggle]')) assert.equal(toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(view.win.document.querySelector('[data-mobile-group-toggle="bundle-single"]'), null)
  assert.equal(view.win.document.querySelector('[data-mobile-group-select="bundle-single"]'), null)
  assert.equal(view.query('[data-mobile-target="single"]').checked, false)
  await act(async () => view.publish({ config: { enabled: false, targets: ['child'], timeoutSeconds: 120 } }))
  assert.equal(view.query('[data-mobile-group-toggle="bundle-a"]').getAttribute('aria-expanded'), 'true')
  assert.equal(view.query('[data-mobile-target="child"]').checked, true)
  await view.click(view.query('[data-mobile-group-toggle="bundle-a"]'))
  assert.equal(view.query('[data-mobile-group-toggle="bundle-a"]').getAttribute('aria-expanded'), 'false')
  await view.tick(10000)
  assert.equal(view.query('[data-mobile-group-toggle="bundle-a"]').getAttribute('aria-expanded'), 'false', 'polling respects a deliberate collapse')
})

test('protected singleton has one title and checkbox without duplicate bundle controls', async t => {
  const row = { ...treePlugins()[5], entryId: 'toolbox', moduleName: 'dsh-toolbox', title: 'DSH Toolbox',
    bundleName: 'dsh-toolbox', bundleTitle: 'DSH Toolbox', selectable: false, reason: 'protected-plugin' }
  const view = await mount(t, { initial: hostSnapshot({ plugins: [row] }), expandGroups: false })
  const single = view.query('[data-mobile-single="dsh-toolbox"]')
  assert.equal(single.querySelectorAll('strong').length, 1)
  assert.equal(single.querySelectorAll('input[type="checkbox"]').length, 1)
  assert.equal(single.querySelector('input').disabled, true)
  assert.equal(single.querySelector('button'), null)
  assert.equal(single.querySelector('[data-mobile-group]'), null)
  assert.match(single.textContent, /Protected plugin/u)
})

test('selectable singleton retains its normal selection and save behavior', async t => {
  const view = await mount(t, { initial: hostSnapshot({ plugins: [treePlugins()[5]] }), expandGroups: false })
  await view.click(view.query('[data-mobile-target="single"]'))
  assert.equal(view.query('[data-mobile-target="single"]').checked, true)
  await view.click(view.query('[data-mobile-save]'))
  assert.deepEqual(view.configureCalls[0].value.targets, ['single'])
})

test('one search match in a multi-entry bundle retains the group header', async t => {
  const view = await mount(t, { initial: hostSnapshot({ plugins: treePlugins() }), expandGroups: false })
  await view.change(view.query('input[type="search"]'), { value: 'Independent entry' })
  const group = view.query('[data-mobile-group="bundle-a"]')
  assert.equal(group.querySelectorAll('[data-mobile-target]').length, 1)
  assert.ok(group.querySelector('[data-mobile-group-toggle]'))
  assert.ok(group.querySelector('[data-mobile-group-select]'))
  assert.equal(view.win.document.querySelector('[data-mobile-single="bundle-a"]'), null)
})

test('parent selection covers real descendants and preserves an earlier explicit child selection', async t => {
  const view = await mount(t, { initial: hostSnapshot({ plugins: treePlugins() }) })
  await view.click(view.query('[data-mobile-target="child"]'))
  const parent = view.query('[data-mobile-target="parent"]')
  assert.equal(parent.checked, false)
  assert.equal(parent.indeterminate, true)
  assert.equal(parent.getAttribute('aria-checked'), 'mixed')
  const group = view.query('[data-mobile-group-select="bundle-a"]')
  assert.equal(group.indeterminate, true)
  await view.click(parent)
  const child = view.query('[data-mobile-target="child"]')
  assert.equal(child.checked, true)
  assert.equal(child.disabled, true)
  assert.equal(child.dataset.explicit, 'true')
  assert.equal(view.query('[data-mobile-target="sibling"]').disabled, true)
  assert.equal(view.query('[data-mobile-target="sibling"]').dataset.explicit, 'false')
  assert.equal(view.query('[data-mobile-target="cross-child"]').checked, true)
  assert.equal(view.query('[data-mobile-target="cross-child"]').disabled, true)
  assert.match(child.closest('label').textContent, /previous explicit selection is retained/u)
  assert.ok(view.query('[data-mobile-node="child"]').parentElement.closest('[data-mobile-node="parent"]'))
  assert.match(view.query('[data-mobile-target="cross-child"]').closest('label').textContent, /Ancestor path: Parent entry/u)
  assert.deepEqual([...view.win.document.querySelectorAll('[data-mobile-direct]')].map(node => node.dataset.mobileDirect), ['parent'])
  assert.deepEqual([...view.win.document.querySelectorAll('[data-mobile-indirect]')].map(node => node.dataset.mobileIndirect), ['child', 'sibling', 'cross-child'])
  await view.click(child)
  await view.click(parent)
  assert.equal(view.query('[data-mobile-target="child"]').checked, true)
  assert.equal(view.query('[data-mobile-target="child"]').disabled, false)
  assert.equal(view.query('[data-mobile-target="sibling"]').checked, false)
  assert.equal(view.query('[data-mobile-target="cross-child"]').checked, false)
  await view.click(view.query('[data-mobile-save]'))
  assert.deepEqual(view.configureCalls[0].value.targets, ['child'])
})

test('group tri-state bulk selection snapshots existing editable entries and never selects future additions', async t => {
  const rows = treePlugins()
  const view = await mount(t, { initial: hostSnapshot({ plugins: rows }) })
  const group = view.query('[data-mobile-group-select="bundle-a"]')
  assert.equal(group.checked, false)
  assert.equal(group.indeterminate, false)
  await view.click(view.query('[data-mobile-target="independent"]'))
  assert.equal(group.getAttribute('aria-checked'), 'mixed')
  await view.click(group)
  assert.equal(group.checked, true)
  assert.equal(group.indeterminate, false)
  assert.match(view.query('[data-mobile-group="bundle-a"]').textContent, /4 \/ 4 selected/u)
  await act(async () => view.publish({ plugins: [...rows, { ...rows[3], entryId: 'future-entry', title: 'Added later' }] }))
  assert.equal(view.query('[data-mobile-target="future-entry"]').checked, false)
  assert.equal(group.indeterminate, true)
  await view.click(view.query('[data-mobile-save]'))
  assert.deepEqual(view.configureCalls[0].value.targets, ['independent', 'parent', 'child', 'sibling'])
  assert.equal(view.configureCalls[0].value.targets.includes('future-entry'), false)
  assert.equal(view.configureCalls[0].value.targets.includes('cross-child'), false, 'a covered cross-bundle child is not implicitly added to explicit selection')
})

test('clearing a covered group removes all its selectable explicit choices including inherited children', async t => {
  const rows = treePlugins()
  const view = await mount(t, { initial: hostSnapshot({ plugins: rows, config: { enabled: false, targets: ['child'], timeoutSeconds: 120 } }) })
  await view.click(view.query('[data-mobile-target="parent"]'))
  await view.click(view.query('[data-mobile-target="independent"]'))
  const group = view.query('[data-mobile-group-select="bundle-a"]')
  assert.equal(group.checked, true)
  assert.match(view.query('[data-mobile-group="bundle-a"]').textContent, /4 covered including parent effects/u)
  assert.equal(view.win.document.querySelector('[data-mobile-group-select="bundle-b"]'), null)
  const crossChild = view.query('[data-mobile-target="cross-child"]')
  assert.equal(crossChild.checked, true)
  assert.equal(crossChild.disabled, true)
  await view.click(group)
  assert.equal(view.query('[data-mobile-target="parent"]').checked, false)
  assert.equal(view.query('[data-mobile-target="independent"]').checked, false)
  assert.equal(view.query('[data-mobile-target="child"]').checked, false)
  assert.equal(view.query('[data-mobile-target="child"]').disabled, false)
  assert.equal(group.indeterminate, false)
  assert.equal(group.checked, false)
  await view.click(view.query('[data-mobile-save]'))
  assert.deepEqual(view.configureCalls[0].value.targets, [])
})

test('clearing a filtered group removes inherited explicit matches but preserves unmatched choices and parent effects', async t => {
  const view = await mount(t, { initial: hostSnapshot({ plugins: treePlugins(), config: { enabled: false, targets: ['parent', 'child', 'independent'], timeoutSeconds: 120 } }) })
  await view.change(view.query('input[type="search"]'), { value: 'Child entry' })
  const group = view.query('[data-mobile-group-select="bundle-a"]')
  assert.equal(group.checked, true)
  assert.equal(group.disabled, false, 'the matching explicit child can be cleared even while its row is locked')
  assert.match(group.getAttribute('aria-label'), /Clear only 1 explicit search matches/u)
  await view.click(group)
  assert.equal(view.query('[data-mobile-target="child"]').dataset.explicit, 'false')
  assert.equal(view.query('[data-mobile-target="child"]').checked, true, 'it remains affected by the unmatched selected parent')
  assert.equal(view.query('[data-mobile-target="child"]').disabled, true)
  assert.equal(group.disabled, true, 'no matching explicit choices remain to clear')
  await view.click(view.query('[data-mobile-save]'))
  assert.deepEqual(view.configureCalls[0].value.targets, ['parent', 'independent'])
})

test('compact rows suppress duplicate identifiers and structural ancestors but retain accessible state details', async t => {
  const row = { ...treePlugins()[5], entryId: 'whale', title: 'dsh-whale-widget', moduleName: 'dsh-whale-widget',
    parentId: 'include', ancestorIds: ['include'], bundleName: 'dsh-whale-widget' }
  const view = await mount(t, { initial: hostSnapshot({ plugins: [row] }), dictionary: zhMobile, lang: 'zh-CN' })
  const label = view.query('[data-mobile-target="whale"]').closest('label')
  assert.equal(label.querySelector('.dsh-toolbox-mobile-module'), null)
  assert.equal(label.querySelector('[data-mobile-ancestor]'), null)
  assert.equal(label.querySelector('[data-mobile-enablement]'), null)
  assert.equal(label.querySelector('[data-mobile-runtime]').textContent, '运行中')
  assert.match(label.querySelector('[data-mobile-runtime]').getAttribute('aria-label'), /自身开关：开启.*运行状态：运行中/u)
  assert.equal(label.textContent.split('dsh-whale-widget').length - 1, 1)
  assert.ok(label.querySelector('.dsh-toolbox-mobile-titleline strong'))
})

test('bundle header owns the repeated package identifier while distinctive component identifiers remain', async t => {
  const rows = treePlugins().slice(0, 2)
  rows[0] = { ...rows[0], title: 'Bundle A', moduleName: 'bundle-a' }
  const view = await mount(t, { initial: hostSnapshot({ plugins: rows }) })
  const parent = view.query('[data-mobile-target="parent"]').closest('label')
  const child = view.query('[data-mobile-target="child"]').closest('label')
  assert.equal(parent.querySelector('.dsh-toolbox-mobile-module'), null)
  assert.equal(child.querySelector('.dsh-toolbox-mobile-module').textContent, 'fixture-child')
  assert.match(view.query('[data-mobile-group-toggle="bundle-a"]').textContent, /bundle-a/u)
})

test('own switch, effective parent stop, and runtime phases are distinct and localized', async t => {
  const rows = treePlugins()
  rows[0] = { ...rows[0], enabled: false, ownEnabled: false, fiberPhase: null }
  rows[1] = { ...rows[1], enabled: false, ownEnabled: true, fiberPhase: null }
  rows[2] = { ...rows[2], fiberPhase: 'loading' }
  rows[3] = { ...rows[3], fiberPhase: 'failed' }
  const view = await mount(t, { initial: hostSnapshot({ plugins: rows }), dictionary: zhMobile, lang: 'zh-CN' })
  const childText = view.query('[data-mobile-target="child"]').closest('label').textContent
  assert.match(childText, /自身开关开启；因父级停止而未运行/u)
  assert.match(childText, /未运行/u)
  const parentRow = view.query('[data-mobile-target="parent"]').closest('label')
  assert.match(parentRow.textContent, /已关闭/u)
  assert.match(parentRow.querySelector('[data-mobile-runtime]').getAttribute('aria-label'), /自身开关：关闭/u)
  assert.match(view.query('[data-mobile-target="sibling"]').closest('label').textContent, /正在加载/u)
  assert.match(view.query('[data-mobile-target="independent"]').closest('label').textContent, /启动失败/u)
  assert.doesNotMatch(view.text(), /运行状态：(active|loading|failed)/u)
})

test('mobile tree translations expose matching Chinese and English keys', () => {
  assert.deepEqual(Object.keys(zhMobile).sort(), Object.keys(enMobile).sort())
  for (const [key, value] of Object.entries(zhMobile)) {
    assert.deepEqual([...value.matchAll(/\{(\w+)\}/gu)].map(match => match[1]).sort(), [...enMobile[key].matchAll(/\{(\w+)\}/gu)].map(match => match[1]).sort(), key)
  }
})

test('search keeps ancestor paths but bulk selection changes only actual matching editable entries', async t => {
  const view = await mount(t, { initial: hostSnapshot({ plugins: treePlugins() }), expandGroups: false })
  await view.change(view.query('input[type="search"]'), { value: 'Child entry' })
  assert.equal(view.query('[data-mobile-group-toggle="bundle-a"]').getAttribute('aria-expanded'), 'true')
  assert.ok(view.query('[data-mobile-target="parent"]'))
  assert.ok(view.query('[data-mobile-target="child"]'))
  assert.equal(view.win.document.querySelector('[data-mobile-target="sibling"]'), null)
  assert.equal(view.query('[data-mobile-target="parent"]').closest('label').dataset.contextOnly, 'true')
  assert.match(view.query('[data-mobile-selection-scope]').textContent, /only editable matches, not ancestor context rows/u)
  await view.click(view.query('[data-mobile-group-select="bundle-a"]'))
  assert.equal(view.query('[data-mobile-target="parent"]').checked, false)
  assert.equal(view.query('[data-mobile-target="child"]').checked, true)
  await view.click(view.query('[data-mobile-save]'))
  assert.deepEqual(view.configureCalls[0].value.targets, ['child'])
  await view.change(view.query('input[type="search"]'), { value: 'Cross bundle child' })
  assert.ok(view.query('[data-mobile-target="parent"]'), 'a matching child preserves its cross-bundle ancestor group')
  assert.ok(view.query('[data-mobile-target="cross-child"]'))
  assert.equal(view.query('[data-mobile-group-select="bundle-a"]').disabled, true, 'context-only group has no selectable search matches')
})

test('matching a parent makes hidden descendant effects explicit in preview without bulk-selecting them', async t => {
  const view = await mount(t, { initial: hostSnapshot({ plugins: treePlugins() }) })
  await view.change(view.query('input[type="search"]'), { value: 'Parent entry' })
  assert.equal(view.win.document.querySelector('[data-mobile-target="child"]'), null)
  await view.click(view.query('[data-mobile-group-select="bundle-a"]'))
  assert.deepEqual([...view.win.document.querySelectorAll('[data-mobile-direct]')].map(node => node.dataset.mobileDirect), ['parent'])
  assert.equal(view.win.document.querySelectorAll('[data-mobile-indirect]').length, 3)
  assert.match(view.query('[data-mobile-selection-scope]').textContent, /Selecting a parent still stops all its children/u)
  await view.click(view.query('[data-mobile-enabled]'))
  await view.click(view.query('[data-mobile-save]'))
  assert.equal(view.confirmationCalls.length, 1)
  assert.deepEqual(view.configureCalls[0].value.targets, ['parent'])
})

test('unknown topology does not infer parents from ids, package names, or stale relation fields', async t => {
  const rows = treePlugins().slice(0, 2).map(row => ({ ...row, topologyKnown: false }))
  const view = await mount(t, { initial: hostSnapshot({ plugins: rows, topology: { source: 'unavailable', dependenciesKnown: false } }) })
  await view.click(view.query('[data-mobile-target="parent"]'))
  assert.equal(view.query('[data-mobile-target="child"]').checked, false)
  assert.equal(view.query('[data-mobile-target="child"]').disabled, false)
  assert.equal(view.query('[data-mobile-node="child"]').parentElement.closest('[data-mobile-node="parent"]'), null)
  assert.equal(view.win.document.querySelectorAll('[data-mobile-indirect]').length, 0)
  assert.match(view.text(), /Relationships and indirect effects will not be guessed from names/u)
  assert.match(view.text(), /Service dependencies are unverified/u)
})

test('protected descendants block their parent, surface in preview, and still allow turning the feature off', async t => {
  const rows = treePlugins()
  rows[0] = { ...rows[0], selectable: false, reason: 'protected-descendant' }
  const view = await mount(t, { initial: hostSnapshot({ plugins: rows, config: { enabled: true, targets: ['parent'], timeoutSeconds: 120 } }) })
  assert.match(view.query('[data-mobile-blockers]').textContent, /Contains a protected descendant/u)
  assert.equal(view.query('[data-mobile-target="parent"]').disabled, false, 'an existing blocked target remains removable')
  assert.equal(view.query('[data-mobile-target="child"]').disabled, false, 'a blocked parent is not included in the executable plan')
  await view.change(view.query('[data-mobile-timeout]'), { value: '180' })
  assert.equal(view.query('[data-mobile-save]').disabled, true)
  await view.click(view.query('[data-mobile-enabled]'))
  assert.equal(view.query('[data-mobile-save]').disabled, false)
  await view.click(view.query('[data-mobile-save]'))
  assert.equal(view.configureCalls[0].value.enabled, false)
  assert.equal(view.confirmationCalls.length, 0)
})

test('host errors and read-only empty inventory are not presented as an empty plugin list', async t => {
  for (const patch of [
    { available: false, writable: false, error: 'offline' },
    { available: true, writable: false },
    { available: true, writable: true, status: 'error', issues: [{ code: 'inventory-unavailable' }] },
  ]) {
    await t.test(JSON.stringify(patch), async subtest => {
      const view = await mount(subtest, { initial: hostSnapshot({ ...patch, plugins: [] }) })
      assert.ok(view.query('[data-mobile-inventory-state]'))
      assert.equal(view.win.document.querySelector('[data-mobile-empty]'), null)
      assert.equal(view.query('[data-mobile-enabled]').disabled, !patch.available || !patch.writable)
      assert.equal(view.configureCalls.length, 0)
    })
  }
})

test('real client validation rejects invalid timeout drafts in the UI before any configure request', async t => {
  const view = await mount(t, { realClient: true })
  assert.deepEqual(view.wireCalls, [{ action: 'status' }])
  for (const value of ['', '59', '601', '120.5']) {
    await view.change(view.query('[data-mobile-timeout]'), { value })
    await view.click(view.query('[data-mobile-save]'))
    assert.match(view.query('.dsh-toolbox-notice[data-kind="error"]').textContent, /invalid-mobile-mode-timeout/u)
    assert.equal(view.query('[data-mobile-timeout]').value, value)
    assert.equal(view.query('[data-mobile-save]').disabled, false)
    assert.equal(view.wireCalls.length, 1)
  }
  await view.change(view.query('[data-mobile-timeout]'), { value: '60' })
  await view.click(view.query('[data-mobile-save]'))
  assert.deepEqual(view.wireCalls[1], { action: 'configure', value: { enabled: false, targets: [], timeoutSeconds: 60 }, revision: 7 })
  assert.equal(view.query('.dsh-toolbox-notice[data-kind="ok"]').textContent, enMobile['mobile.saved'])
  assert.equal(view.query('[data-mobile-save]').disabled, true)
})
