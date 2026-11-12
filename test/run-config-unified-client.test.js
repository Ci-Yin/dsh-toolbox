import test from 'node:test'
import assert from 'node:assert/strict'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { Simulate } from 'react-dom/test-utils'
import { JSDOM } from 'jsdom'
import { createComponents } from '../src/run-config/client/components.js'
import { createTaskRunnerStore } from '../src/run-config/client/core/store.js'
import { translator } from '../src/run-config/client/settings-copy.js'
import { acquireStyles } from '../src/run-config/client/styles.js'

const h = React.createElement
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const icon = () => h('i', { 'aria-hidden': true })
const primitives = new Proxy({
  Button: ({ children, variant, size, ...props }) => h('button', { type: 'button', ...props }, children),
  Modal: ({ open, children, footer, title, className }) => open ? h('div', { role: 'dialog', className }, h('h2', null, title), children, footer) : null,
  Tooltip: ({ children }) => children,
  Toast: ({ text }) => h('output', null, text),
}, { get: (target, key) => target[key] ?? icon })

async function harness() {
  const dom = new JSDOM('<!doctype html><html><head></head><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  // ReactDOM is imported before jsdom, so its input feature detection chooses
  // the legacy change-event bridge. Simulate.change owns input dispatch here.
  dom.window.HTMLElement.prototype.attachEvent = () => {}
  dom.window.HTMLElement.prototype.detachEvent = () => {}
  const previous = { window: globalThis.window, document: globalThis.document, Node: globalThis.Node }
  globalThis.window = dom.window; globalThis.document = dom.window.document; globalThis.Node = dom.window.Node
  const root = createRoot(dom.window.document.getElementById('root'))
  const store = createTaskRunnerStore()
  let active = true
  let command = true
  const components = createComponents({ React, primitives, taskRunnerStore: store, isActive: () => active, canRunCommand: () => command })
  const context = {
    t: translator('en'),
    useSessions: select => select({ byId: { s1: { id: 's1', cwd: '/w', retainedBy: { mainView: 1 } } } }),
    useWorkspaces: select => select({ items: [{ workspaceId: 'w1', path: '/w', title: 'Workspace' }] }),
  }
  return {
    dom, root, store, components, context,
    setActive: value => { active = value }, setCommand: value => { command = value },
    render: async (Component, props) => { await act(async () => root.render(h(Component, { ...context, ...props }))) },
    click: async node => { assert.ok(node); await act(async () => node.click()) },
    button: name => [...dom.window.document.querySelectorAll('button')].find(node => node.textContent === name || node.getAttribute('aria-label') === name),
    change: async (node, value) => { assert.ok(node); await act(async () => Simulate.change(node, { target: { value } })) },
    close: async () => { await act(async () => root.unmount()); dom.window.close(); Object.assign(globalThis, previous) },
  }
}
const task = (id, name) => ({ id, name, type: 'llm', scope: 'workspace', workspacePath: '/w', llmPrompt: 'Hello', autoSend: false })

const sources = { task: { status: 'ready' }, android: { status: 'ready' }, view: { status: 'ready' } }
const settingsSnapshot = { status: 'ready', value: { toolEnabled: false } }
const settings = { getSnapshot: () => settingsSnapshot, subscribe: () => () => {}, set: async () => true }
function fakeRepository() {
  let records = [{ id: 'task:a', recordId: 'a', source: 'task', name: 'Desktop', description: '', type: 'command', scope: 'workspace', workspacePath: '/w', command: 'echo hello', updatedAt: '1' }]
  let seq = 0
  const calls = []
  const rpc = { async call(endpoint, args = {}) {
    calls.push({ endpoint, args })
    if (endpoint === 'configs/list') return { tasks: records.slice(), sources, revision: 0 }
    if (endpoint === 'configs/create') {
      const source = args.type === 'android' ? 'android' : 'task'
      const task = { ...args, id: source + ':' + ++seq, recordId: String(seq), source, updatedAt: String(seq) }
      records.push(task)
      return { task }
    }
    if (endpoint === 'configs/update') { const task = { ...records.find(item => item.id === args.id), ...args.patch }; records = records.map(item => item.id === args.id ? task : item); return { task } }
    if (endpoint === 'configs/devices') return { devices: [] }
    throw new Error('Unexpected RPC ' + endpoint)
  } }
  return { rpc, calls, records: () => records }
}

test('same editor offers three types, new Android remains local, saves into the shared list and cancels cleanly', async () => {
  const ui = await harness()
  const backend = fakeRepository()
  const field = name => ui.dom.window.document.querySelector('input[name="' + name + '"]')
  try {
    ui.store.setDialogOpen(true)
    await ui.render(ui.components.RunConfigDialog, { rpc: backend.rpc, settings })
    await ui.click(ui.button('New'))
    await ui.click([...ui.dom.window.document.querySelectorAll('[role=menuitem]')].find(node => node.textContent === 'Android application'))
    const local = ui.store.getSnapshot().selectedId
    assert.ok(local.startsWith('local:'))
    assert.equal(backend.calls.some(call => call.endpoint === 'configs/create'), false)
    assert.equal(ui.dom.window.document.querySelectorAll('[role=dialog]').length, 1)
    assert.ok(ui.button('LLM configuration')); assert.ok(ui.button('Command configuration')); assert.ok(ui.button('Android application'))
    for (const [key, value] of Object.entries({ gradleTask: ':app:assembleDebug', apkPath: 'app.apk', applicationId: 'com.example', launchActivity: '.MainActivity' })) await ui.change(field(key), value)
    await act(async () => ui.store.bumpRevision())
    assert.equal(ui.store.getSnapshot().selectedId, local)
    assert.equal(field('apkPath').value, 'app.apk')
    await ui.click(ui.button('Save'))
    assert.equal(backend.records().length, 2)
    assert.equal(backend.records()[1].type, 'android')
    assert.equal(ui.store.getSnapshot().tasks.some(task => task.id.startsWith('local:')), false)
    assert.equal(ui.store.getSnapshot().selectedId, backend.records()[1].id)
    await ui.click(ui.button('New'))
    await ui.click([...ui.dom.window.document.querySelectorAll('[role=menuitem]')].find(node => node.textContent === 'Command configuration'))
    await ui.click(ui.button('Cancel'))
    assert.equal(backend.records().length, 2)
    assert.equal(ui.store.getSnapshot().tasks.some(task => task.id.startsWith('local:')), false)
    assert.equal(backend.calls.some(call => call.endpoint === 'configs/run'), false)
  } finally { await ui.close() }
})

test('changing existing command to Android saves a copy without deleting or overwriting original', async () => {
  const ui = await harness(), backend = fakeRepository()
  try {
    ui.store.setDialogOpen(true)
    await ui.render(ui.components.RunConfigDialog, { rpc: backend.rpc, settings })
    await ui.click(ui.button('Android application'))
    for (const [key, value] of Object.entries({ gradleTask: 'assembleDebug', apkPath: 'app.apk', applicationId: 'com.example', launchActivity: '.MainActivity' })) await ui.change(ui.dom.window.document.querySelector('input[name="' + key + '"]'), value)
    assert.ok(ui.button('Save as new configuration'))
    await ui.click(ui.button('Save as new configuration'))
    assert.equal(backend.records().length, 2)
    assert.equal(backend.records()[0].type, 'command')
    assert.equal(backend.records()[0].command, 'echo hello')
    assert.equal(backend.calls.some(call => call.endpoint === 'configs/update' || call.endpoint === 'configs/delete'), false)
  } finally { await ui.close() }
})

test('partial source failure is visible in the original dialog, not an empty Android library', async () => {
  const ui = await harness()
  try {
    ui.store.setDialogOpen(true)
    await ui.render(ui.components.RunConfigDialog, { rpc: { call: async () => ({ tasks: [], sources: { ...sources, android: { status: 'unavailable', reason: 'locked' } }, revision: 0 }) }, settings })
    assert.match(ui.dom.window.document.body.textContent, /Some configurations are unavailable: android/)
    await ui.click(ui.button('New'))
    const option = [...ui.dom.window.document.querySelectorAll('[role=menuitem]')].find(node => node.textContent === 'Android application')
    assert.equal(option.disabled, true)
  } finally { await ui.close() }
})

test('filtered picker keeps scope labels on matching rows after leading rows are filtered out', async () => {
  const ui = await harness()
  try {
    const { createSearchPickerMenu } = await import('../src/run-config/client/components/search-picker-menu.js')
    const Menu = createSearchPickerMenu({ React, primitives })
    const items = [{ type: 'label', id: 'cur', text: 'Current workspace' }, { id: 'a', label: 'Alpha' }, { id: 'b', label: 'Build' }, { type: 'label', id: 'global', text: 'Global' }, { id: 'c', label: 'Alpha' }, { id: 'd', label: 'Build' }]
    await ui.render(Menu, { open: true, getAnchorRect: () => ({ left: 0, top: 0, bottom: 20, width: 200 }), items, onSelect() {}, onClose() {}, searchPlaceholder: 'filter' })
    await ui.change(ui.dom.window.document.querySelector('input'), 'Build')
    assert.match(ui.dom.window.document.body.textContent, /Current workspaceBuildGlobalBuild/)
  } finally { await ui.close() }
})

test('header shares the original run button, blocks stale devices after session/cwd changes and hides picker for LLM', async () => {
  const ui = await harness()
  const { createAndroidClient } = await import('../src/run-config/client/android.js')
  Object.defineProperty(ui.dom.window.document, 'hidden', { configurable: true, value: false })
  const calls = []
  let resolveB
  const b = new Promise(resolve => { resolveB = resolve })
  const android = { id: 'android:app', type: 'android', source: 'android', name: 'App', scope: 'global', deviceSerial: 'A' }
  const llm = { id: 'task:llm', type: 'llm', source: 'task', name: 'Prompt', scope: 'global', llmPrompt: 'Hi' }
  const rpc = { call: async (endpoint, args = {}) => {
    calls.push({ endpoint, args })
    if (endpoint === 'configs/list') return { tasks: [android, llm], sources, revision: 0 }
    if (endpoint === 'configs/devices') return args.sessionId === 'a' ? { devices: [{ serial: 'A', status: 'device' }] } : b
    if (endpoint === 'configs/runs') return { runs: [] }
    if (endpoint === 'configs/run') throw new Error('Must not run with stale devices')
    throw new Error(endpoint)
  } }
  const androidClient = createAndroidClient({ rpc, store: ui.store })
  const status = { host: { capabilities: { androidRun: true } } }
  const views = createComponents({ React, primitives, taskRunnerStore: ui.store, androidClient, isActive: () => true, canRunCommand: () => true, canRunAndroid: () => true, canControlAndroid: () => true, getStatus: () => status, subscribeStatus: () => () => {} })
  const props = id => ({ rpc, androidClient, sessionId: id, useSessions: selector => selector({ byId: { a: { cwd: '/a' }, b: { cwd: '/b' } } }), useInput: selector => selector({ draft: '' }), inputActions: { setDraft() {}, submit() {} } })
  try {
    ui.store.setSelected(android.id)
    await ui.render(views.RunControl, props('a'))
    assert.equal(ui.button('Run').disabled, true) // ignores legacy preferred serial
    await ui.click(ui.button('Connected devices'))
    await ui.click([...ui.dom.window.document.querySelectorAll('[role=menuitem]')].find(node => node.textContent === 'Unknown model'))
    assert.equal(ui.button('Run').disabled, false)
    assert.ok(ui.button('Connected devices'))
    await ui.render(views.RunControl, props('b'))
    assert.equal(ui.button('Run').disabled, true)
    await ui.click(ui.button('Run'))
    assert.equal(calls.some(call => call.endpoint === 'configs/run'), false)
    await act(async () => resolveB({ devices: [{ serial: 'B', status: 'device' }] }))
    assert.equal(ui.button('Run').disabled, true)
    assert.match(ui.dom.window.document.body.textContent, /Select a device/)
    await act(async () => ui.store.setSelected(llm.id))
    assert.equal(ui.button('Connected devices'), undefined)
    assert.equal(ui.button('Run').disabled, false)
  } finally { await act(async () => androidClient.dispose()); await ui.close() }
})

test('hero Android confirms chosen workspace then revalidates the same device in the new session exactly once', async () => {
  const ui = await harness()
  const { createAndroidClient } = await import('../src/run-config/client/android.js')
  Object.defineProperty(ui.dom.window.document, 'hidden', { configurable: true, value: false })
  const calls = []
  const task = { id: 'android:app', name: 'Android', type: 'android', source: 'android', scope: 'workspace', workspacePath: '/w', deviceSerial: 'A' }
  const rpc = { call: async (endpoint, args = {}) => {
    calls.push({ endpoint, args })
    if (endpoint === 'configs/list') return { tasks: [task], sources, revision: 0 }
    if (endpoint === 'configs/devices') return { devices: [{ serial: 'A', status: 'device' }] }
    if (endpoint === 'configs/runs') return { runs: [] }
    if (endpoint === 'configs/run') return { runId: 'r1', jobId: 'android-job', configId: task.id, name: task.name, sessionId: args.sessionId, phase: 'deploying', stage: 'preflight', generation: 1, revision: 1, currentRunId: 'r1', slotRevision: 1 }
    throw new Error(endpoint)
  } }
  const client = createAndroidClient({ rpc, store: ui.store })
  const views = createComponents({ React, primitives, taskRunnerStore: ui.store, androidClient: client, isActive: () => true, canRunCommand: () => true, canRunAndroid: () => true, canControlAndroid: () => true })
  let opens = 0
  const props = { rpc, androidClient: client, open: false, selectedId: 'w1', onPick() {}, onClose() {}, anchorRef: { current: null }, createWorkspace() {}, deliverLlmTask() { assert.fail('Android is not LLM delivery') },
    openWorkspace: async (id, beforeOpen) => { assert.equal(id, 'w1'); opens++; beforeOpen('new-session') } }
  try {
    ui.store.setSelected(task.id)
    await ui.render(views.HeroRunControl, props)
    assert.equal(ui.button('Run').disabled, true) // requires explicit selection
    await ui.click(ui.button('Connected devices'))
    await ui.click([...ui.dom.window.document.querySelectorAll('[role=menuitem]')].find(node => node.textContent === 'Unknown model'))
    assert.equal(ui.button('Run').disabled, false)
    await act(async () => { ui.button('Run').click(); ui.button('Run').click() })
    assert.equal(opens, 1)
    const run = calls.filter(call => call.endpoint === 'configs/run')
    assert.equal(run.length, 1)
    assert.equal(run[0].args.sessionId, 'new-session')
    assert.equal(run[0].args.deviceSerial, 'A')
    assert.ok(run[0].args.requestId)
    assert.ok(calls.some(call => call.endpoint === 'configs/devices' && call.args.sessionId === 'new-session'))
  } finally { await act(async () => client.dispose()); await ui.close() }
})

for (const operation of ['save', 'duplicate', 'delete']) test('late ' + operation + ' result does not steal the editor selection', async () => {
  const ui = await harness()
  const records = [task('task:a', 'A'), task('task:b', 'B')]
  let finish
  const pending = new Promise(resolve => { finish = resolve })
  const rpc = { async call(endpoint, args) {
    if (endpoint === 'configs/list') return { tasks: records, sources, revision: 0 }
    if (endpoint === 'configs/update') { await pending; records[0] = { ...records[0], ...args.patch }; return { task: records[0] } }
    if (endpoint === 'configs/duplicate') { await pending; const copy = { ...records[0], id: 'task:copy' }; records.push(copy); return { task: copy } }
    if (endpoint === 'configs/delete') { await pending; records.splice(0, 1); return { deleted: true } }
    throw new Error(endpoint)
  } }
  try {
    ui.store.setDialogOpen(true)
    await ui.render(ui.components.RunConfigDialog, { rpc, settings })
    if (operation === 'save') {
      const field = [...ui.dom.window.document.querySelectorAll('label')].find(label => label.querySelector('span')?.textContent === 'Name').querySelector('input')
      await ui.change(field, 'Saved A')
      await ui.click(ui.button('Save'))
    } else if (operation === 'duplicate') await ui.click(ui.button('Duplicate as a same-named copy (rename it on the right)'))
    else {
      await ui.click(ui.button('Delete'))
      const confirm = [...ui.dom.window.document.querySelectorAll('[role=alertdialog] button')].find(button => button.textContent === 'Delete')
      await ui.click(confirm)
    }
    const rowB = [...ui.dom.window.document.querySelectorAll('button[draggable]')].find(button => button.textContent.includes('B'))
    await ui.click(rowB)
    assert.equal(ui.store.getSnapshot().selectedId, 'task:b')
    await act(async () => finish())
    assert.equal(ui.store.getSnapshot().selectedId, 'task:b')
  } finally { finish(); await ui.close() }
})

test('device picker keeps refresh inside search header, preserves query, and displays only models', async () => {
  const ui = await harness()
  const { createAndroidClient, deviceContextKey } = await import('../src/run-config/client/android.js')
  const { createDevicePicker } = await import('../src/run-config/client/components/device-picker.js')
  const { createSearchPickerMenu } = await import('../src/run-config/client/components/search-picker-menu.js')
  Object.defineProperty(ui.dom.window.document, 'hidden', { configurable: true, value: false })
  const context = { sessionId: 's1', workspacePath: '/w' }
  let refreshes = 0, pending, resolveRefresh
  const initial = [
    { serial: 'secret-usb-serial', model: 'Redmi K20 Pro', status: 'device' },
    { serial: '192.168.31.20:5555', model: '24129PN74C', status: 'device' },
    { serial: '192.168.31.22:5555', model: 'MIX 3', status: 'unauthorized' },
  ]
  const client = createAndroidClient({ store: ui.store, rpc: { async call(endpoint) {
    assert.equal(endpoint, 'configs/devices'); refreshes++
    return pending ?? { devices: initial }
  } } })
  const Picker = createDevicePicker({ React, primitives, taskRunnerStore: ui.store, androidClient: client, SearchPickerMenu: createSearchPickerMenu({ React, primitives }) })
  let serial = 'secret-usb-serial'
  try {
    await ui.render(Picker, { context, value: serial, onChange: value => { serial = value } })
    assert.equal(ui.button('Refresh devices'), undefined)
    assert.match(ui.button('Connected devices').textContent, /Redmi K20 Pro/)
    assert.doesNotMatch(ui.dom.window.document.body.textContent, /secret-usb-serial|192[.]168/)
    await ui.click(ui.button('Connected devices'))
    const menu = ui.dom.window.document.querySelector('[role=menu]')
    assert.ok(menu)
    const search = menu.querySelector('input'), refresh = ui.button('Refresh devices')
    assert.ok(menu.contains(refresh))
    assert.equal(refresh.closest('.dsh-toolbox-run-config-search-header'), search.closest('.dsh-toolbox-run-config-search-header'))
    assert.ok(menu.querySelector('[role=menuitem]'))
    assert.doesNotMatch(menu.textContent, /secret-usb-serial|192[.]168/)
    assert.equal([...menu.querySelectorAll('[role=menuitem]')].find(node => node.textContent.includes('MIX 3')).disabled, true)
    await ui.change(search, 'Redmi')
    pending = new Promise(resolve => { resolveRefresh = resolve })
    const before = refreshes
    await ui.click(refresh)
    assert.equal(refresh.disabled, true)
    await ui.click(refresh)
    assert.equal(refreshes, before + 1)
    assert.equal(search.value, 'Redmi')
    assert.equal(serial, 'secret-usb-serial')
    await act(async () => { pending = undefined; resolveRefresh({ devices: initial }) })
    assert.equal(refresh.disabled, false)
    assert.equal(search.value, 'Redmi')
    assert.equal(ui.dom.window.document.querySelector('[role=menu]'), menu)
    await act(async () => ui.store.setDeviceSnapshot(deviceContextKey(context), { status: 'ready', devices: [], fetchedAt: Date.now() }))
    assert.match(ui.button('Connected devices').textContent, /Redmi K20 Pro/)
    assert.doesNotMatch(ui.button('Connected devices').textContent, /Disconnected/)
    assert.doesNotMatch(ui.button('Connected devices').textContent, /secret-usb-serial/)
  } finally { await act(async () => client.dispose()); await ui.close() }
})

test('same-model devices retain separate serial identity and missing models do not expose addresses', async () => {
  const ui = await harness()
  const { createAndroidClient } = await import('../src/run-config/client/android.js')
  const { createDevicePicker } = await import('../src/run-config/client/components/device-picker.js')
  const { createSearchPickerMenu } = await import('../src/run-config/client/components/search-picker-menu.js')
  Object.defineProperty(ui.dom.window.document, 'hidden', { configurable: true, value: false })
  const client = createAndroidClient({ store: ui.store, rpc: { call: async () => ({ devices: [
    { serial: 'usb-a', model: 'Same model', status: 'device' },
    { serial: 'usb-b', model: 'Same model', status: 'device' },
    { serial: 'unknown-usb', status: 'device' },
  ] }) } })
  const Picker = createDevicePicker({ React, primitives, taskRunnerStore: ui.store, androidClient: client, SearchPickerMenu: createSearchPickerMenu({ React, primitives }) })
  let selected
  try {
    await ui.render(Picker, { context: { sessionId: 's1', workspacePath: '/w' }, value: '', onChange: serial => { selected = serial } })
    await ui.click(ui.button('Connected devices'))
    const rows = [...ui.dom.window.document.querySelectorAll('[role=menuitem]')]
    const models = rows.filter(node => node.textContent === 'Same model')
    assert.equal(models.length, 2)
    assert.ok(rows.some(node => node.textContent === 'Unknown model'))
    assert.doesNotMatch(ui.dom.window.document.body.textContent, /usb-a|usb-b|unknown-usb/)
    await ui.click(models[1])
    assert.equal(selected, 'usb-b')
  } finally { await act(async () => client.dispose()); await ui.close() }
})

test('Android editor never displays, queries or submits a preferred device', async () => {
  const ui = await harness()
  const record = { id: 'android:legacy', source: 'android', recordId: 'legacy', name: 'Legacy', type: 'android', scope: 'global', gradleTask: 'assembleDebug', apkPath: 'app.apk', applicationId: 'com.example', launchActivity: '.MainActivity', deviceSerial: 'old-preference' }
  const calls = []
  const rpc = { call: async (endpoint, args = {}) => {
    calls.push({ endpoint, args })
    if (endpoint === 'configs/list') return { tasks: [record], sources, revision: 0 }
    if (endpoint === 'configs/update') { Object.assign(record, args.patch); return { task: record } }
    throw new Error('Unexpected request ' + endpoint)
  } }
  try {
    ui.store.setDialogOpen(true)
    await ui.render(ui.components.RunConfigDialog, { rpc, settings })
    assert.doesNotMatch(ui.dom.window.document.body.textContent, /Preferred device|old-preference/)
    assert.equal(ui.button('Connected devices'), undefined)
    const name = [...ui.dom.window.document.querySelectorAll('label')].find(label => label.querySelector('span')?.textContent === 'Name').querySelector('input')
    await ui.change(name, 'Renamed')
    await ui.click(ui.button('Save'))
    const update = calls.find(call => call.endpoint === 'configs/update')
    assert.equal(Object.hasOwn(update.args.patch, 'deviceSerial'), false)
    assert.equal(record.deviceSerial, 'old-preference')
    assert.equal(calls.some(call => call.endpoint === 'configs/devices'), false)
  } finally { await ui.close() }
})

for (const locale of ['en', 'zh']) test('Android save-as-new accepts Beta and reports actual invalid fields (' + locale + ')', async () => {
  const ui = await harness(), backend = fakeRepository()
  const t = translator(locale)
  try {
    ui.store.setDialogOpen(true)
    await ui.render(ui.components.RunConfigDialog, { rpc: backend.rpc, settings, t })
    await ui.click(ui.button(t('typeAndroid')))
    const fields = { gradleTask: ':app:android:assembleBeta --info', apkPath: 'app/android/build/outputs/apk/beta/android-beta', applicationId: 'com.ciyin.walikali.beta', launchActivity: 'com.ciyin.app.MainActivity' }
    const field = key => ui.dom.window.document.querySelector('input[name="' + key + '"]')
    for (const [key, value] of Object.entries(fields)) await ui.change(field(key), value)
    await ui.click(ui.button(t('copyAsNew')))
    const alert = ui.dom.window.document.querySelector('[role=alert]')
    assert.ok(alert.textContent.includes(t('androidGradleTaskInvalid')))
    assert.ok(alert.textContent.includes(t('androidApkPathInvalid')))
    assert.ok(!alert.textContent.includes(t('androidHint')))
    assert.equal(field('gradleTask').getAttribute('aria-invalid'), 'true')
    assert.equal(field('apkPath').getAttribute('aria-invalid'), 'true')
    assert.equal(backend.calls.some(call => ['configs/create', 'configs/update', 'configs/run'].includes(call.endpoint)), false)
    await ui.change(field('gradleTask'), '  :app:android:assembleBeta  ')
    await ui.change(field('apkPath'), 'app/android/build/outputs/apk/beta/android-beta.apk')
    await ui.click(ui.button(t('copyAsNew')))
    assert.equal(backend.records().length, 2)
    assert.equal(backend.records()[0].type, 'command')
    assert.equal(backend.records()[0].command, 'echo hello')
    assert.equal(backend.records()[1].type, 'android')
    assert.equal(backend.records()[1].gradleTask, ':app:android:assembleBeta')
    assert.equal(backend.records()[1].apkPath, 'app/android/build/outputs/apk/beta/android-beta.apk')
    assert.equal(backend.calls.some(call => ['configs/update', 'configs/delete', 'configs/run', 'configs/devices'].includes(call.endpoint)), false)
    assert.equal(ui.dom.window.document.querySelector('[role=alert]'), null)
  } finally { await ui.close() }
})

