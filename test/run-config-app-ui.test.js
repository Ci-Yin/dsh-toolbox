import test from 'node:test'
import assert from 'node:assert/strict'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { createPortal } from 'react-dom'
import { JSDOM } from 'jsdom'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { createComponents } from '../src/run-config/client/components.js'
import { createTaskRunnerStore } from '../src/run-config/client/core/store.js'
import { createAndroidClient, configRunKey, deviceContextKey } from '../src/run-config/client/android.js'
import { translator } from '../src/run-config/client/settings-copy.js'

const h = React.createElement
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const icon = () => h('i', { 'aria-hidden': true })
const primitives = new Proxy({
  Button: ({ children, variant, size, ...props }) => h('button', props, children),
  Modal: ({ open, children }) => open ? h('div', null, children) : null,
  Tooltip: ({ children, label, portal }) => {
    const [open, setOpen] = React.useState(false)
    const child = React.cloneElement(children, { 'data-tooltip': typeof label === 'function' ? label() : label,
      'data-portal': String(portal), onFocus: () => setOpen(true), onBlur: () => setOpen(false) })
    const bubble = open ? h('div', { role: 'tooltip' }, typeof label === 'function' ? label() : label) : null
    return h(React.Fragment, null, child, portal && bubble ? createPortal(bubble, document.body) : bubble)
  },
  Toast: ({ text }) => createPortal(h('output', { role: 'alert' }, text), document.body),
}, { get: (target, key) => target[key] ?? icon })
const config = { id: 'android:a', name: 'App A', type: 'android', scope: 'global', updatedAt: 'v1' }
const llm = { id: 'task:llm', name: 'Prompt', type: 'llm', scope: 'global', llmPrompt: 'hello' }
const snapshot = (phase, patch = {}) => ({ runId: 'r1', jobId: 'j1', configId: config.id, name: 'App A', sessionId: 's', phase,
  stage: phase === 'deploying' ? 'build' : phase === 'stopping' ? 'stop' : 'observe', generation: 1, revision: 1, deviceSerial: 'A',
  currentRunId: ['exited', 'stopped', 'failed'].includes(phase) ? null : patch.runId ?? 'r1',
  slotRevision: (patch.generation ?? 1) * 2 - (['exited', 'stopped', 'failed'].includes(phase) ? 0 : 1),
  target: { serial: 'A', userId: 10, applicationId: 'com.app', component: 'com.app/.Main', adbPath: 'adb' }, ...patch })
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }

const commandConfig = { id: 'task:command', name: 'Command A', type: 'command', scope: 'global', command: 'fake command', updatedAt: 'c1' }
const commandSnapshot = (phase, patch = {}) => ({ type: 'command', runId: 'command-run-1', jobId: 'command-job-1', configId: commandConfig.id, name: commandConfig.name, sessionId: 's', phase,
  stage: phase === 'stopping' ? 'stop' : 'command', cwd: '/w', generation: 1, revision: 1,
  currentRunId: ['exited', 'stopped', 'failed'].includes(phase) ? null : patch.runId ?? 'command-run-1',
  slotRevision: (patch.generation ?? 1) * 2 - (['exited', 'stopped', 'failed'].includes(phase) ? 0 : 1), ...patch })

// Inspect the actual classic-script definitions without adding test exports to production.
function bundledRuntime(dom) {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf-8')
  const bootstrap = "    const { createToolbox } = __require('src/features.js')"
  assert.equal(source.split(bootstrap).length, 2)
  let registration
  dom.window.__ModuleLoader__ = { load: value => { registration = value } }
  vm.runInNewContext(source.replace(bootstrap, '    window.__testRequire = __require\n' + bootstrap), {
    window: dom.window, document: dom.window.document, console, setTimeout, clearTimeout, queueMicrotask,
  })
  registration.factory(name => { assert.equal(name, 'react'); return React })
  const load = dom.window.__testRequire
  return {
    ...load('src/run-config/client/components.js'),
    ...load('src/run-config/client/core/store.js'),
    ...load('src/run-config/client/android.js'),
  }
}

async function harness({ phase, supported = true, handler = () => undefined, kind = 'android', bundled = false, records = [kind === 'command' ? commandConfig : config, llm] } = {}) {
  const makeSnapshot = kind === 'command' ? commandSnapshot : snapshot
  const selectedConfig = kind === 'command' ? commandConfig : config
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const old = { window: globalThis.window, document: globalThis.document, Node: globalThis.Node }
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, Node: dom.window.Node })
  dom.window.HTMLElement.prototype.attachEvent = () => {}
  dom.window.HTMLElement.prototype.detachEvent = () => {}
  const root = createRoot(dom.window.document.getElementById('root'))
  const runtime = bundled ? bundledRuntime(dom) : { createTaskRunnerStore, createAndroidClient, createComponents }
  const store = runtime.createTaskRunnerStore()
  const calls = []
  let capability = supported
  let runs = phase ? [makeSnapshot(phase)] : []
  const rpc = { async call(endpoint, args = {}) {
    calls.push({ endpoint, args })
    const override = handler(endpoint, args)
    if (override !== undefined) return override
    if (endpoint === 'configs/list') return { tasks: records, revision: 1 }
    if (endpoint === 'configs/runs') return { runs }
    if (endpoint === 'configs/devices') return { devices: [{ serial: 'A', model: 'Phone A', status: 'device' }, { serial: 'B', model: 'Phone B', status: 'device' }] }
    if (endpoint === 'configs/job') return runs.find(run => run.runId === args.runId)
    if (endpoint === 'configs/stop') { runs = [makeSnapshot('stopping', { revision: 2 })]; return { accepted: true, run: runs[0] } }
    if (endpoint === 'configs/rerun') { runs = [makeSnapshot(kind === 'command' ? 'starting' : 'deploying', { runId: kind === 'command' ? 'command-run-2' : 'r2', generation: 2 })]; return { accepted: true, run: runs[0] } }
    if (endpoint === 'configs/run') { runs = [makeSnapshot(kind === 'command' ? 'running' : 'deploying', { target: undefined })]; return runs[0] }
    throw new Error('Unexpected fake RPC ' + endpoint)
  } }
  const client = runtime.createAndroidClient({ rpc, store, pollIntervalMs: 60000, isLifecycleSupported: () => kind === 'android' && capability, isCommandLifecycleSupported: () => kind === 'command' && capability })
  const views = runtime.createComponents({ React, primitives, taskRunnerStore: store, androidClient: client, isActive: () => true,
    canRunCommand: () => true, canRunAndroid: () => true, canControlAndroid: () => kind === 'android' && capability, canControlCommand: () => kind === 'command' && capability })
  const props = { rpc, sessionId: 's', t: translator('en'), useSessions: fn => fn({ byId: { s: { cwd: '/w' }, other: { cwd: '/other' } } }),
    useInput: fn => fn({ draft: '' }), inputActions: { setDraft() {}, submit() {} } }
  const render = async changes => { await act(async () => root.render(h(views.RunControl, { ...props, ...changes }))) }
  store.setSelected(selectedConfig.id)
  // Deliberately select B. Restored active runs must still show and stop A.
  for (const adbPath of [undefined, 'adb']) {
    const key = deviceContextKey({ sessionId: 's', workspacePath: '/w', adbPath })
    store.setDeviceSnapshot(key, { status: 'ready', devices: [{ serial: 'A', model: 'Phone A', selectable: true }, { serial: 'B', model: 'Phone B', selectable: true }], fetchedAt: Date.now() })
    store.setDeviceSelection(JSON.stringify([config.id, key]), 'B')
  }
  await render()
  return { dom, store, client, calls, render, views, props,
    button: label => [...dom.window.document.querySelectorAll('button')].find(node => node.getAttribute('aria-label') === label),
    click: async button => { assert.ok(button); await act(async () => button.click()) },
    capability: value => { capability = value },
    removeConfig: id => { records = records.filter(record => record.id !== id) },
    moveConfig: (id, workspacePath) => { records = records.map(record => record.id === id ? { ...record, scope: 'workspace', workspacePath } : record) },
    hostRuns: values => { runs = values },
    update: async (phase, patch = {}) => { const next = makeSnapshot(phase, patch); runs = [next]; await act(async () => store.acceptAppRun(next)) },
    close: async () => { await act(async () => { root.unmount(); client.dispose() }); dom.window.close(); Object.assign(globalThis, old) },
  }
}

for (const [phase, primary, disabled, stopDisabled] of [
  [undefined, 'Run', false, true], ['deploying', 'Building', true, false], ['running', 'Rerun', false, false],
  ['stopping', 'Stopping app', true, true], ['unknown', 'Refresh app state', false, false],
  ['exited', 'Run', false, true], ['stopped', 'Run', false, true], ['failed', 'Run', false, true],
]) test('RunCombo renders host phase ' + (phase ?? 'idle') + ' with fixed controls and current colors', async () => {
  const ui = await harness({ phase })
  try {
    const primaryButton = ui.button(primary)
    assert.equal(primaryButton.disabled, disabled)
    const stop = ui.button(phase === 'unknown' ? 'Retry stop' : 'Stop')
    assert.ok(stop)
    assert.equal(stop.disabled, stopDisabled)
    assert.equal(ui.dom.window.document.querySelectorAll('[data-action="stop"]').length, 1)
    assert.match(primaryButton.className, /run-combo-run/)
    assert.equal(primaryButton.style.background, '')
    const toolbar = ui.dom.window.document.querySelector('.dsh-toolbox-run-config-run-control-control')
    assert.equal(toolbar.children.length, 2)
    assert.equal(toolbar.querySelector('[role=status]'), null)
    assert.doesNotMatch(toolbar.textContent, /Building|Restoring|App running|App stopped|App state unknown|Deployment failed/)
    assert.equal(stop.style.background, '')
    if (['deploying', 'running', 'stopping', 'unknown'].includes(phase)) {
      assert.match(ui.button('Connected devices').textContent, /Phone A/)
      assert.doesNotMatch(ui.button('Connected devices').textContent, /Phone B/)
      assert.equal(ui.button('Connected devices').disabled, true)
    }
    if (phase === 'deploying' || phase === 'stopping') assert.equal(primaryButton.dataset.action, 'spinner')
  } finally { await ui.close() }
})

test('initial hydrate blocks Android but not LLM; ready recovery and session switches hydrate again', async () => {
  const pending = deferred()
  let queries = 0
  const ui = await harness({ handler: endpoint => endpoint === 'configs/runs' && ++queries === 1 ? pending.promise : undefined })
  try {
    assert.equal(ui.button('Run').disabled, true)
    assert.doesNotMatch(ui.dom.window.document.body.textContent, /Restoring configurations/)
    assert.match(ui.button('Run').parentElement.dataset.tooltip, /Restoring configurations/)
    await act(async () => ui.store.setSelected(llm.id))
    assert.equal(ui.button('Run').disabled, false)
    await act(async () => ui.store.setSelected(config.id))
    await act(async () => pending.resolve({ runs: [snapshot('running')] }))
    assert.equal(ui.button('Rerun').disabled, false)
    ui.capability(false)
    await ui.render()
    assert.doesNotMatch(ui.dom.window.document.body.textContent, /Load a Host/)
    assert.match(ui.button('Rerun').parentElement.dataset.tooltip, /Load a Host/)
    assert.equal(ui.button('Rerun').disabled, true)
    ui.capability(true)
    await ui.render()
    assert.ok(ui.calls.filter(call => call.endpoint === 'configs/runs').length >= 2)
    await ui.render({ sessionId: 'other' })
    assert.ok(ui.calls.some(call => call.endpoint === 'configs/runs' && call.args.sessionId === 'other'))
  } finally { await ui.close() }
})

test('legacy host never calls new lifecycle controls or enables Android start', async () => {
  const ui = await harness({ supported: false })
  try {
    assert.equal(ui.button('Run').disabled, true)
    assert.doesNotMatch(ui.dom.window.document.body.textContent, /Load a Host with app lifecycle support/)
    assert.match(ui.button('Run').parentElement.dataset.tooltip, /Load a Host with app lifecycle support/)
    assert.equal(ui.calls.some(call => ['configs/runs', 'configs/run', 'configs/stop', 'configs/rerun'].includes(call.endpoint)), false)
  } finally { await ui.close() }
})

test('rejected stop retains running; accepted stopping waits for real stopped phase and targets run not selected device', async () => {
  let refuse = true
  const ui = await harness({ phase: 'running', handler: endpoint => {
    if (endpoint === 'configs/stop' && refuse) throw Object.assign(new Error('fake stop refused'), { code: 'refused' })
  } })
  try {
    await ui.click(ui.button('Stop'))
    assert.match(ui.dom.window.document.body.textContent, /fake stop refused/)
    assert.equal(ui.dom.window.document.querySelector('[data-app-phase]').dataset.appPhase, 'running')
    refuse = false
    await ui.click(ui.button('Stop'))
    assert.equal(ui.dom.window.document.querySelector('[data-app-phase]').dataset.appPhase, 'stopping')
    assert.equal(ui.button('Stop').disabled, true)
    const calls = ui.calls.filter(call => call.endpoint === 'configs/stop')
    assert.ok(calls.every(call => call.args.runId === 'r1' && call.args.sessionId === 's' && !('deviceSerial' in call.args)))
    await ui.update('stopped', { revision: 3 })
    assert.equal(ui.button('Run').disabled, false)
  } finally { await ui.close() }
})

test('rerun click burst creates one intent and does not let stale old-run snapshots replace new run', async () => {
  const response = deferred()
  const ui = await harness({ phase: 'running', handler: endpoint => endpoint === 'configs/rerun' ? response.promise : undefined })
  try {
    await act(async () => { ui.button('Rerun').click(); ui.button('Rerun').click() })
    assert.equal(ui.calls.filter(call => call.endpoint === 'configs/rerun').length, 1)
    assert.equal(ui.button('Stop').disabled, true)
    await act(async () => response.resolve({ accepted: true, run: snapshot('deploying', { runId: 'r2', generation: 2, revision: 1 }) }))
    await ui.update('stopped', { revision: 99 })
    assert.equal(ui.store.getSnapshot().runStatus[configRunKey(config.id, 's')].runId, 'r2')
    assert.equal(ui.dom.window.document.querySelector('[data-app-phase]').dataset.appPhase, 'deploying')
  } finally { await ui.close() }
})

test('configuration switch never stops app; deleted configuration stays as stop-only temporary run entry', async () => {
  const ui = await harness({ phase: 'running' })
  try {
    await act(async () => ui.store.setSelected(llm.id))
    assert.equal(ui.calls.some(call => call.endpoint === 'configs/stop'), false)
    ui.removeConfig(config.id)
    await act(async () => { ui.store.removeTask(config.id); ui.store.setSelected(config.id) })
    assert.equal(ui.button('Rerun').disabled, true)
    assert.equal(ui.button('Stop').disabled, false)
    const picker = ui.dom.window.document.querySelector('[data-app-phase] [aria-expanded]')
    await ui.click(picker)
    assert.match(ui.dom.window.document.body.textContent, /Configuration deleted/)
    await ui.click(ui.button('Stop'))
    assert.ok(ui.calls.some(call => call.endpoint === 'configs/stop' && call.args.runId === 'r1'))
    assert.equal(ui.calls.some(call => ['configs/create', 'configs/update', 'configs/rerun'].includes(call.endpoint)), false)
  } finally { await ui.close() }
})

for (const phase of ['exited', 'stopped', 'failed']) test('terminal ' + phase + ' retries on current device instead of old target', async () => {
  const ui = await harness({ phase })
  try {
    assert.match(ui.button('Connected devices').textContent, /Phone B/)
    await ui.click(ui.button('Run'))
    const call = ui.calls.find(call => call.endpoint === 'configs/run')
    assert.ok(call)
    assert.equal(call.args.deviceSerial, 'B')
    assert.equal(ui.calls.some(call => call.endpoint === 'configs/rerun'), false)
  } finally { await ui.close() }
})

test('preflight failure with no resolved target can retry with a fresh deployment', async () => {
  const ui = await harness({ handler: endpoint => endpoint === 'configs/runs' ? { runs: [snapshot('failed', { target: undefined, stage: 'preflight' })] } : undefined })
  try {
    assert.equal(ui.button('Run').disabled, false)
    await ui.click(ui.button('Run'))
    assert.equal(ui.calls.filter(call => call.endpoint === 'configs/run').length, 1)
    assert.equal(ui.calls.some(call => call.endpoint === 'configs/rerun'), false)
  } finally { await ui.close() }
})

test('terminal matching target reruns fixed numeric user instead of starting a different user', async () => {
  const task = { ...config, applicationId: 'com.app', launchActivity: '.Main' }
  const ui = await harness({ records: [task], handler: endpoint => endpoint === 'configs/runs' ? { runs: [snapshot('stopped', { cwd: '/w' })] } : undefined })
  try {
    const key = deviceContextKey({ sessionId: 's', workspacePath: '/w' })
    await act(async () => ui.store.setDeviceSelection(JSON.stringify([task.id, key]), 'A'))
    assert.equal(ui.button('Run').disabled, false)
    await ui.click(ui.button('Run'))
    assert.equal(ui.calls.filter(call => call.endpoint === 'configs/rerun').length, 1)
    assert.equal(ui.calls.filter(call => call.endpoint === 'configs/run').length, 0)
    assert.equal(ui.calls.find(call => call.endpoint === 'configs/rerun').args.runId, 'r1')
  } finally { await ui.close() }
})

test('pending stop spinner announces stopping instead of rerun', async () => {
  const pending = deferred()
  const ui = await harness({ phase: 'running', handler: endpoint => endpoint === 'configs/stop' ? pending.promise : undefined })
  try {
    await ui.click(ui.button('Stop'))
    assert.equal(ui.button('Stopping').dataset.action, 'spinner')
    assert.equal(ui.button('Stopping').disabled, true)
    await act(async () => pending.resolve({ accepted: true, run: snapshot('stopping', { revision: 2, stage: 'stop' }) }))
    assert.equal(ui.button('Stopping app').dataset.action, 'spinner')
  } finally { await ui.close() }
})

test('host slot revision restores old running app after rerun validation fails, without accepting stale rollback', async () => {
  let currentRun = snapshot('running', { currentRunId: 'r1', slotRevision: 1 })
  const ui = await harness({ handler: (endpoint, args) => {
    if (endpoint === 'configs/rerun') return { accepted: true, run: snapshot('deploying', { runId: 'r2', generation: 2, currentRunId: 'r2', slotRevision: 2 }) }
    if (endpoint === 'configs/stop') {
      assert.equal(args.runId, 'r1')
      return { accepted: true, run: snapshot('stopping', { revision: 2, currentRunId: 'r1', slotRevision: 3 }) }
    }
  } })
  try {
    ui.hostRuns([currentRun])
    await act(async () => ui.client.hydrateRuns('s', { force: true }))
    await ui.click(ui.button('Rerun'))
    assert.equal(ui.store.getSnapshot().runStatus[configRunKey(config.id, 's')].runId, 'r2')
    const failed = snapshot('failed', { runId: 'r2', generation: 2, revision: 2, currentRunId: 'r1', slotRevision: 3, error: { code: 'config-conflict', message: 'Config changed' } })
    currentRun = { ...currentRun, currentRunId: 'r1', slotRevision: 3 }
    ui.hostRuns([currentRun, failed])
    await act(async () => ui.client.hydrateRuns('s', { force: true }))
    assert.equal(ui.store.getSnapshot().runStatus[configRunKey(config.id, 's')].runId, 'r1')
    assert.equal(ui.button('Stop').disabled, false)
    await act(async () => ui.store.acceptAppRun({ ...failed, currentRunId: 'r2', slotRevision: 2 }))
    assert.equal(ui.store.getSnapshot().runStatus[configRunKey(config.id, 's')].runId, 'r1')
    await ui.click(ui.button('Stop'))
    await act(async () => ui.store.acceptAppRun(snapshot('running', { runId: 'r3', generation: 3, currentRunId: 'r3', slotRevision: 4 })))
    await act(async () => ui.store.acceptAppRun({ ...currentRun, revision: 99 }))
    assert.equal(ui.store.getSnapshot().runStatus[configRunKey(config.id, 's')].runId, 'r3')
  } finally { await ui.close() }
})

test('active config moved to another workspace remains a fixed-target stop-only entry', async () => {
  const ui = await harness({ phase: 'running' })
  try {
    ui.moveConfig(config.id, '/elsewhere')
    await act(async () => ui.client.hydrateRuns('s', { force: true }))
    assert.equal(ui.button('Rerun').disabled, true)
    assert.equal(ui.button('Stop').disabled, false)
    assert.match(ui.button('Connected devices').textContent, /Phone A/)
    await ui.click(ui.dom.window.document.querySelector('[data-app-phase] [aria-expanded]'))
    assert.match(ui.dom.window.document.body.textContent, /Configuration is outside this workspace/)
    assert.doesNotMatch(ui.dom.window.document.body.textContent, /Configuration deleted/)
    await ui.click(ui.button('Stop'))
    const stop = ui.calls.find(call => call.endpoint === 'configs/stop')
    assert.equal(stop.args.runId, 'r1')
    assert.equal(stop.args.sessionId, 's')
    assert.equal(ui.calls.some(call => ['configs/run', 'configs/rerun', 'configs/update'].includes(call.endpoint)), false)
  } finally { await ui.close() }
})

test('long deployment error stays outside titlebar and remains available in menu and portal tooltip', async () => {
  const message = 'aapt unavailable: configure its existing SDK executable path ' + 'C:/VeryLongSdkPath/'.repeat(40)
  const ui = await harness({ handler: endpoint => endpoint === 'configs/runs' ? { runs: [snapshot('failed', { error: { code: 'sdk-missing', message } })] } : undefined })
  try {
    const toolbar = ui.dom.window.document.querySelector('.dsh-toolbox-run-config-run-control-control')
    assert.equal(toolbar.children.length, 2)
    assert.doesNotMatch(toolbar.textContent, /aapt|Deployment failed|SDK/)
    assert.equal(ui.dom.window.document.querySelector('[role=alert]'), null) // restored historical errors stay quiet
    const anchor = ui.button('Run').parentElement
    assert.equal(anchor.dataset.portal, 'true')
    await act(async () => ui.button('Run').focus())
    const tooltip = ui.dom.window.document.querySelector('[role=tooltip]')
    assert.ok(tooltip && !toolbar.contains(tooltip))
    assert.match(tooltip.textContent, /aapt unavailable/)
    await act(async () => ui.button('Run').blur())
    await ui.click(toolbar.querySelector('[data-app-phase] [aria-expanded]'))
    const detail = ui.dom.window.document.querySelector('.dsh-toolbox-run-config-diagnostics')
    assert.ok(detail && !toolbar.contains(detail))
    assert.equal(detail.closest('[role=menu]') !== null, true)
    assert.ok(detail.textContent.includes(message))
    assert.equal(ui.calls.some(call => ['configs/run', 'configs/stop'].includes(call.endpoint)), false)
  } finally { await ui.close() }
})

test('new asynchronous failure emits one external toast rather than repeating on every revision', async () => {
  const ui = await harness({ phase: 'deploying' })
  try {
    const error = { code: 'sdk-missing', message: 'aapt unavailable' }
    await ui.update('failed', { revision: 2, error })
    const alert = ui.dom.window.document.querySelector('[role=alert]')
    assert.ok(alert)
    const toolbar = ui.dom.window.document.querySelector('.dsh-toolbox-run-config-run-control-control')
    assert.equal(toolbar.contains(alert), false)
    assert.doesNotMatch(toolbar.textContent, /aapt/)
    for (let revision = 3; revision < 8; revision++) await ui.update('failed', { revision, error })
    assert.equal(ui.dom.window.document.querySelector('[role=alert]'), alert)
    await ui.update('deploying', { runId: 'r2', generation: 2, revision: 1 })
    await ui.update('failed', { runId: 'r2', generation: 2, revision: 2, error })
    assert.notEqual(ui.dom.window.document.querySelector('[role=alert]'), alert)
  } finally { await ui.close() }
})

test('restore failure uses the existing primary slot for refresh and never triggers deployment', async () => {
  let fail = true
  const ui = await harness({ handler: endpoint => {
    if (endpoint === 'configs/runs' && fail) throw new Error('host connection lost')
  } })
  try {
    const toolbar = ui.dom.window.document.querySelector('.dsh-toolbox-run-config-run-control-control')
    assert.equal(toolbar.children.length, 2)
    assert.equal(toolbar.querySelectorAll('[data-action=refresh]').length, 1)
    assert.doesNotMatch(toolbar.textContent, /host connection|Restore failed/)
    assert.equal(ui.button('Refresh app state').disabled, false)
    fail = false
    await ui.click(ui.button('Refresh app state'))
    assert.ok(ui.button('Run'))
    assert.equal(ui.calls.some(call => call.endpoint === 'configs/run'), false)
  } finally { await ui.close() }
})

test('device lookup errors and cached offline status only appear in popup content', async () => {
  const ui = await harness()
  const key = deviceContextKey({ sessionId: 's', workspacePath: '/w' })
  try {
    await act(async () => ui.store.setDeviceSnapshot(key, { status: 'error', error: 'adb unavailable', devices: [{ serial: 'B', model: 'Phone B', status: 'offline', selectable: false }], fetchedAt: 0 }))
    const toolbar = ui.dom.window.document.querySelector('.dsh-toolbox-run-config-run-control-control')
    assert.match(ui.button('Connected devices').textContent, /Phone B/)
    assert.doesNotMatch(toolbar.textContent, /Offline|adb unavailable|Device lookup/)
    await ui.click(ui.button('Connected devices'))
    // Opening starts a new lookup; inject the failed result after that lookup.
    await act(async () => ui.store.setDeviceSnapshot(key, { status: 'error', error: 'adb unavailable', devices: [{ serial: 'B', model: 'Phone B', status: 'offline', selectable: false }], fetchedAt: 0 }))
    const menu = ui.dom.window.document.querySelector('[role=menu]')
    assert.ok(menu && !toolbar.querySelector('.dsh-toolbox-run-config-device').contains(menu))
    assert.equal(menu.classList.contains('dsh-toolbox-run-config-search-picker-menu-card'), true) // fixed popup, outside control layout
    assert.match(menu.textContent, /adb unavailable/)
    assert.match(menu.textContent, /Offline/)
    assert.equal(ui.calls.some(call => call.endpoint === 'configs/run'), false)
  } finally { await ui.close() }
})

test('disabled lifecycle control explains capability on keyboard focus without enabling execution', async () => {
  const ui = await harness({ supported: false })
  try {
    const button = ui.button('Run')
    const anchor = button.parentElement
    assert.equal(button.disabled, true)
    assert.equal(anchor.tabIndex, 0)
    await act(async () => anchor.focus())
    const tooltip = ui.dom.window.document.querySelector('[role=tooltip]')
    assert.ok(tooltip)
    assert.match(tooltip.textContent, /Load a Host/)
    assert.equal(ui.dom.window.document.querySelector('.dsh-toolbox-run-config-run-control-control').contains(tooltip), false)
    await ui.click(button)
    assert.equal(ui.calls.some(call => call.endpoint === 'configs/run'), false)
    const stop = ui.button('Stop')
    assert.equal(stop.parentElement.getAttribute('aria-hidden'), 'true')
    assert.notEqual(stop.parentElement.tabIndex, 0)
  } finally { await ui.close() }
})

for (const [phase, primary, disabled, stopDisabled] of [
  [undefined, 'Run', false, true], ['starting', 'Starting command', true, false], ['running', 'Rerun', false, false],
  ['stopping', 'Stopping command', true, true], ['unknown', 'Refresh command state', false, false],
  ['exited', 'Run', false, true], ['stopped', 'Run', false, true], ['failed', 'Run', false, true],
]) test('command RunCombo host phase ' + (phase ?? 'idle') + ' reuses existing controls without devices', async () => {
  const ui = await harness({ kind: 'command', phase })
  try {
    assert.equal(ui.button(primary).disabled, disabled)
    assert.equal(ui.button(phase === 'unknown' ? 'Retry stop' : 'Stop').disabled, stopDisabled)
    assert.equal(ui.button('Connected devices'), undefined)
    const toolbar = ui.dom.window.document.querySelector('.dsh-toolbox-run-config-run-control-control')
    assert.equal(toolbar.children.length, 1)
    assert.equal(toolbar.textContent, 'Command A')
    assert.equal(ui.calls.some(call => call.endpoint === 'configs/devices'), false)
    assert.equal(ui.calls.some(call => ['configs/run', 'configs/stop', 'configs/rerun'].includes(call.endpoint)), false)
  } finally { await ui.close() }
})

for (const kind of ['command', 'android']) for (const phase of ['stopped', 'exited', 'failed']) {
  test('shipped bundle restores play after ' + kind + ' ' + phase, async () => {
    const ui = await harness({ kind, phase, bundled: true })
    try {
      const assertPlay = () => {
        const run = ui.button('Run')
        assert.ok(run)
        assert.equal(run.dataset.action, 'play')
        assert.equal(run.querySelector('path').getAttribute('d'), 'M4 2.5 L11.5 7 L4 11.5 Z')
        assert.equal(ui.button('Rerun'), undefined)
        assert.equal(ui.button('Stop').parentElement.style.visibility, 'hidden')
      }
      assertPlay()
      await ui.update('running', { revision: 2, slotRevision: 3 })
      assert.equal(ui.button('Rerun').dataset.action, 'rerun')
      await ui.update(phase, { revision: 3, slotRevision: 4 })
      assertPlay()
    } finally { await ui.close() }
  })
}

for (const action of ['rerun', 'stop']) test('shipped bundle restores running command with stop and sends configs/' + action, async () => {
  const ui = await harness({ kind: 'command', phase: 'running', bundled: true })
  try {
    const stop = ui.button('Stop')
    assert.ok(stop, 'the shipped command toolbar must contain Stop')
    assert.equal(stop.disabled, false)
    assert.notEqual(stop.parentElement.style.visibility, 'hidden')
    assert.ok(ui.button('Rerun'))
    await ui.click(ui.button(action === 'rerun' ? 'Rerun' : 'Stop'))
    const calls = ui.calls.filter(call => call.endpoint === 'configs/' + action)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].args.runId, 'command-run-1')
    assert.equal(ui.calls.some(call => call.endpoint === 'configs/run'), false, 'running commands must not submit a fresh start')
    assert.equal(ui.calls.some(call => call.endpoint === 'configs/devices'), false)
  } finally { await ui.close() }
})

test('command run stop and rerun use session-addressed receipts and never request Android fields', async () => {
  const ui = await harness({ kind: 'command' })
  try {
    await act(async () => { ui.button('Run').click(); ui.button('Run').click() })
    const start = ui.calls.filter(call => call.endpoint === 'configs/run')
    assert.equal(start.length, 1)
    assert.deepEqual(Object.keys(start[0].args).sort(), ['expectedUpdatedAt', 'id', 'requestId', 'sessionId'])
    assert.equal(start[0].args.id, commandConfig.id)
    assert.equal(start[0].args.sessionId, 's')
    assert.equal(start[0].args.expectedUpdatedAt, 'c1')
    assert.equal(ui.button('Rerun').disabled, false)
    await ui.click(ui.button('Stop'))
    assert.equal(ui.button('Stopping command').disabled, true)
    assert.equal(ui.calls.find(call => call.endpoint === 'configs/stop').args.runId, 'command-run-1')
    await ui.update('stopped', { revision: 3 })
    await act(async () => { ui.button('Run').click(); ui.button('Run').click() })
    const restart = ui.calls.filter(call => call.endpoint === 'configs/rerun')
    assert.equal(restart.length, 1)
    assert.equal(restart[0].args.runId, 'command-run-1')
    assert.equal(restart[0].args.expectedUpdatedAt, 'c1')
    assert.equal(ui.store.getSnapshot().runStatus[configRunKey(commandConfig.id, 's')].runId, 'command-run-2')
    assert.equal(ui.button('Starting command').dataset.action, 'spinner')
    assert.equal(ui.calls.some(call => call.endpoint === 'configs/devices'), false)
  } finally { await ui.close() }
})

test('command unknown refresh cannot run and stop rejection never fabricates terminal state', async () => {
  const ui = await harness({ kind: 'command', phase: 'unknown', handler: endpoint => {
    if (endpoint === 'configs/stop') throw Object.assign(new Error('command stop refused'), { code: 'refused' })
  } })
  try {
    await ui.click(ui.button('Refresh command state'))
    assert.equal(ui.calls.find(call => call.endpoint === 'configs/job').args.runId, 'command-run-1')
    await ui.click(ui.button('Retry stop'))
    assert.match(ui.dom.window.document.querySelector('[role=alert]').textContent, /command stop refused/)
    assert.equal(ui.store.getSnapshot().runStatus[configRunKey(commandConfig.id, 's')].phase, 'unknown')
    assert.equal(ui.calls.some(call => ['configs/run', 'configs/rerun'].includes(call.endpoint)), false)
  } finally { await ui.close() }
})

test('command hydration failure blocks controls but leaves LLM usable and refresh read-only', async () => {
  let fail = true
  const ui = await harness({ kind: 'command', handler: endpoint => {
    if (endpoint === 'configs/runs' && fail) throw new Error('ledger unavailable')
  } })
  try {
    assert.ok(ui.button('Refresh command state'))
    await act(async () => ui.store.setSelected(llm.id))
    assert.equal(ui.button('Run').disabled, false)
    await act(async () => ui.store.setSelected(commandConfig.id))
    fail = false
    await ui.click(ui.button('Refresh command state'))
    assert.equal(ui.button('Run').disabled, false)
    assert.equal(ui.calls.some(call => call.endpoint === 'configs/run'), false)
  } finally { await ui.close() }
})

test('command outside workspace or deleted stays stop-only without an Android device picker', async () => {
  const ui = await harness({ kind: 'command', phase: 'running' })
  try {
    ui.moveConfig(commandConfig.id, '/elsewhere')
    await act(async () => ui.client.hydrateRuns('s', { force: true }))
    assert.equal(ui.button('Rerun').disabled, true)
    assert.equal(ui.button('Stop').disabled, false)
    assert.equal(ui.button('Connected devices'), undefined)
    await ui.click(ui.button('Stop'))
    assert.equal(ui.calls.find(call => call.endpoint === 'configs/stop').args.runId, 'command-run-1')
    assert.equal(ui.calls.some(call => call.endpoint === 'configs/rerun'), false)
  } finally { await ui.close() }
})

test('old command Host preserves start-only compatibility and never claims stop support', async () => {
  const ui = await harness({ kind: 'command', supported: false, handler: endpoint => endpoint === 'configs/run' ? { jobId: 'legacy-job' } : undefined })
  try {
    assert.equal(ui.button('Run').disabled, false)
    assert.equal(ui.button('Stop'), undefined)
    assert.match(ui.button('Run').parentElement.dataset.tooltip, /starting commands only/)
    await ui.click(ui.button('Run'))
    assert.equal(ui.calls.filter(call => call.endpoint === 'configs/run').length, 1)
    assert.equal(ui.calls.some(call => ['configs/runs', 'configs/stop', 'configs/rerun'].includes(call.endpoint)), false)
  } finally { await ui.close() }
})
