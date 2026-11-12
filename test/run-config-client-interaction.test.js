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

test('original dialog supports CRUD, search, reorder, failed save and remount draft without running', async () => {
  const ui = await harness()
  let tasks = [task('t1', 'Alpha'), task('t2', 'Beta')]
  let seq = 2
  let failUpdate = false
  let failReorder = false
  const calls = []
  const rpc = { call: async (endpoint, args) => {
    calls.push({ endpoint, args })
    if (endpoint === 'configs/list') return { tasks: [...tasks], revision: 0, sources: { task: { status: 'ready' }, android: { status: 'ready' }, view: { status: 'ready' } } }
    if (endpoint === 'configs/create') { const created = { ...task('t' + ++seq, args.name), ...args }; tasks.push(created); return { task: created } }
    if (endpoint === 'configs/duplicate') { const copy = { ...tasks.find(t => t.id === args.id), id: 't' + ++seq }; tasks.push(copy); return { task: copy } }
    if (endpoint === 'configs/delete') { tasks = tasks.filter(t => t.id !== args.id); return {} }
    if (endpoint === 'configs/update') {
      if (failUpdate) throw new Error('fake save refused')
      const updated = { ...tasks.find(t => t.id === args.id), ...args.patch }
      tasks = tasks.map(t => t.id === args.id ? updated : t)
      return { task: updated }
    }
    if (endpoint === 'configs/reorder') {
      if (failReorder) throw new Error('fake reorder refused')
      tasks = args.ids.map(id => tasks.find(t => t.id === id)); return {}
    }
    throw new Error('Unexpected fake endpoint ' + endpoint)
  } }
  const settingsSnapshot = { status: 'ready', value: { toolEnabled: false } }
  const settings = { getSnapshot: () => settingsSnapshot, subscribe: () => () => {}, set: async () => true }
  const props = { rpc, settings }
  const nameField = () => [...ui.dom.window.document.querySelectorAll('label')].find(label => label.querySelector('span')?.textContent === 'Name')?.querySelector('input')
  try {
    ui.store.setDialogOpen(true)
    await ui.render(ui.components.RunConfigDialog, props)
    assert.equal(nameField().value, 'Alpha')
    assert.equal(ui.button('Save').disabled, true)
    await ui.change(nameField(), 'Edited')
    await ui.click(ui.button('Save'))
    assert.equal(tasks[0].name, 'Edited')
    assert.equal(ui.button('Save').disabled, true)
    await ui.change(nameField(), 'Unsaved')
    failUpdate = true
    await ui.click(ui.button('Save'))
    assert.equal(nameField().value, 'Unsaved')
    assert.match(ui.dom.window.document.body.textContent, /fake save refused/)
    // A status/slot loss unmounts the overlay, but not the factory's drafts.
    await act(async () => ui.root.render(null))
    await ui.render(ui.components.RunConfigDialog, props)
    assert.equal(nameField().value, 'Unsaved')
    const rows = () => [...ui.dom.window.document.querySelectorAll('button[draggable]')]
    failReorder = true
    await act(async () => Simulate.dragStart(rows()[0]))
    await act(async () => Simulate.drop(rows()[1], { preventDefault() {} }))
    assert.match(ui.dom.window.document.body.textContent, /fake reorder refused/)
    assert.equal(nameField().value, 'Unsaved')
    failReorder = false
    await act(async () => Simulate.dragStart(rows()[0]))
    await act(async () => Simulate.drop(rows()[1], { preventDefault() {} }))
    assert.equal(tasks[0].id, 't2')
    assert.equal(nameField().value, 'Unsaved')
    const search = ui.dom.window.document.querySelector('input[placeholder="Search configurations…"]')
    await ui.change(search, 'no match')
    assert.match(ui.dom.window.document.body.textContent, /No matching run configurations/)
    assert.match(ui.dom.window.document.body.textContent, /Editing a configuration the current filter hides/)
    await ui.change(search, '')
    failUpdate = false
    await ui.click(ui.button('New'))
    await ui.click([...ui.dom.window.document.querySelectorAll('[role=menuitem]')].find(node => node.textContent === 'LLM configuration'))
    assert.equal(ui.store.getSnapshot().selectedId.startsWith('local:'), true)
    assert.equal(tasks.at(-1).scope, 'workspace')
    assert.equal(tasks.at(-1).workspacePath, '/w')
    await ui.change(nameField(), 'Created')
    await ui.click(ui.button('Save'))
    await ui.click(ui.button('Duplicate as a same-named copy (rename it on the right)'))
    assert.equal(tasks.filter(t => t.name === 'Created').length, 2)
    await ui.click(ui.button('Delete'))
    const confirm = ui.dom.window.document.querySelector('[role="alertdialog"]')
    await ui.click([...confirm.querySelectorAll('button')].find(button => button.textContent === 'Delete'))
    assert.equal(tasks.filter(t => t.name === 'Created').length, 1)
    assert.ok(calls.some(call => call.endpoint === 'configs/reorder'))
    assert.equal(calls.some(call => call.endpoint === 'configs/run'), false)
    // Cancel discards all edited tasks, not only the selected row.
    await ui.click(rows()[0])
    const firstId = ui.store.getSnapshot().selectedId
    await ui.change(nameField(), 'cancel first')
    await ui.click(rows()[1])
    const secondId = ui.store.getSnapshot().selectedId
    await ui.change(nameField(), 'cancel second')
    await ui.click(ui.button('Cancel'))
    assert.equal(ui.store.getDraft(firstId), undefined)
    assert.equal(ui.store.getDraft(secondId), undefined)
    await act(async () => ui.store.setDialogOpen(true))
    assert.equal(nameField().value, tasks.find(t => t.id === secondId).name)
  } finally { await ui.close() }
})

test('header actual controls fill or send once, gate command and never run while inactive', async () => {
  const ui = await harness()
  let tasks = [task('t1', 'Fill only')]
  const calls = []
  const rpc = { call: async (endpoint, args) => { calls.push({ endpoint, args }); return endpoint === 'configs/list' ? { tasks, sources: { task: { status: 'ready' }, android: { status: 'ready' }, view: { status: 'ready' } }, revision: 1 } : { jobId: 'fake-job' } } }
  const drafts = []
  let submits = 0
  const props = { rpc, sessionId: 's1', useInput: select => select({ draft: 'existing text' }), inputActions: { setDraft: text => drafts.push(text), submit: () => submits++ } }
  try {
    await ui.render(ui.components.RunControl, props)
    await ui.click(ui.button('Run'))
    assert.deepEqual(drafts, ['Hello'])
    assert.equal(submits, 0)
    assert.match(ui.dom.window.document.body.textContent, /your draft was replaced/)
    tasks = [{ ...tasks[0], autoSend: true }]
    await act(async () => ui.store.setTasks(tasks))
    await act(async () => { ui.button('Run').click(); ui.button('Run').click() })
    assert.equal(submits, 1)
    tasks = [{ ...tasks[0], type: 'command', command: 'fake' }]
    ui.setCommand(false)
    await act(async () => ui.store.setTasks(tasks))
    assert.equal(ui.button('Run').disabled, true)
    ui.setCommand(true)
    await ui.render(ui.components.RunControl, props)
    await act(async () => { ui.button('Run').click(); ui.button('Run').click() })
    assert.equal(calls.filter(call => call.endpoint === 'configs/run').length, 1)
    ui.setActive(false)
    await ui.click(ui.button('Run'))
    assert.equal(calls.filter(call => call.endpoint === 'configs/run').length, 1)
  } finally { await ui.close() }
})

test('hero actual control requires selected workspace and never retries after delivery then navigation failure', async () => {
  const ui = await harness()
  const tasks = [task('t1', 'Hero LLM'), { ...task('cmd', 'Command'), type: 'command' }]
  let opens = 0
  let deliveries = 0
  const rpc = { call: async endpoint => { assert.equal(endpoint, 'configs/list'); return { tasks } } }
  const props = { rpc, open: false, selectedId: undefined, onPick() {}, onClose() {},
    openWorkspace: async (id, beforeOpen) => { opens++; assert.equal(id, 'w1'); beforeOpen('s1'); throw new Error('fake navigation failed after callback') },
    deliverLlmTask: () => { deliveries++ }, createWorkspace: async () => { throw new Error('not used') },
  }
  try {
    await ui.render(ui.components.HeroRunControl, props)
    assert.equal(ui.button('Run').disabled, true)
    await ui.render(ui.components.HeroRunControl, { ...props, selectedId: 'w1' })
    assert.match(ui.dom.window.document.body.textContent, /Hero LLM/)
    assert.doesNotMatch(ui.dom.window.document.body.textContent, /Command/)
    await act(async () => { ui.button('Run').click(); ui.button('Run').click() })
    assert.equal(opens, 1)
    assert.equal(deliveries, 1)
    assert.equal(ui.store.getSnapshot().pendingRun, undefined)
    await ui.render(ui.components.HeroRunControl, { ...props, selectedId: 'w1', deliverLlmTask: () => { const error = new Error('pre-delivery'); error.runConfigRetryable = true; throw error } })
    await ui.click(ui.button('Run'))
    assert.deepEqual(ui.store.getSnapshot().pendingRun, { taskId: 't1', sessionId: 's1' })
  } finally { await ui.close() }
})

test('style lease survives one owner release and cleans up once', async () => {
  const ui = await harness()
  try {
    const first = acquireStyles(ui.dom.window.document)
    const second = acquireStyles(ui.dom.window.document)
    assert.equal(ui.dom.window.document.head.querySelectorAll('style').length, 1)
    first(); first()
    assert.equal(ui.dom.window.document.head.querySelectorAll('style').length, 1)
    second()
    assert.equal(ui.dom.window.document.head.querySelectorAll('style').length, 0)
  } finally { await ui.close() }
})

test('late dialog save from a deactivated mount cannot mutate cache or selection', async () => {
  const ui = await harness()
  const initial = task('t1', 'Initial')
  let resolveSave
  const rpc = { call: async endpoint => {
    if (endpoint === 'configs/list') return { tasks: [initial] }
    if (endpoint === 'configs/update') return new Promise(resolve => { resolveSave = resolve })
    throw new Error('Unexpected endpoint')
  } }
  const settingsSnapshot = { status: 'ready', value: { toolEnabled: false } }
  const settings = { getSnapshot: () => settingsSnapshot, subscribe: () => () => {}, set: async () => true }
  try {
    ui.store.setDialogOpen(true)
    await ui.render(ui.components.RunConfigDialog, { rpc, settings })
    const input = [...ui.dom.window.document.querySelectorAll('label')].find(label => label.querySelector('span')?.textContent === 'Name').querySelector('input')
    await ui.change(input, 'Pending save')
    await ui.click(ui.button('Save'))
    ui.setActive(false)
    await act(async () => ui.root.render(null))
    ui.store.setTasks([task('new', 'Fresh mount cache')])
    ui.store.setSelected('new')
    await act(async () => resolveSave({ task: { ...initial, name: 'Pending save' } }))
    assert.deepEqual(ui.store.getSnapshot().tasks.map(t => t.id), ['new'])
    assert.equal(ui.store.getSnapshot().selectedId, 'new')
    assert.equal(ui.store.getDraft('t1').name, 'Pending save')
  } finally { await ui.close() }
})

for (const action of ['unmount', 'close', 'outside', 'escape', 'pick-existing', 'success']) {
  test('hero deferred workspace create respects current interaction: ' + action, async () => {
    const ui = await harness()
    let resolveCreate
    const picks = []
    let closes = 0
    const props = {
      open: true, selectedId: 'w1', onPick: id => picks.push(id), onClose: () => closes++,
      rpc: { call: async endpoint => { assert.equal(endpoint, 'configs/list'); return { tasks: [] } } },
      openWorkspace: () => assert.fail('create must not run a task'),
      deliverLlmTask: () => assert.fail('create must not deliver a prompt'),
      createWorkspace: path => { assert.equal(path, '/new'); return new Promise(resolve => { resolveCreate = resolve }) },
    }
    try {
      await ui.render(ui.components.HeroRunControl, props)
      await ui.click(ui.button('Add workspace…'))
      const input = ui.dom.window.document.querySelector('input[placeholder="Enter a workspace path"]')
      await ui.change(input, '/new')
      await ui.click(ui.button('Create'))
      assert.equal(ui.button('Create').disabled, true)
      // Deliberately leave runtime.isActive() true: only this hero interaction ends.
      if (action === 'unmount') await act(async () => ui.root.render(null))
      if (action === 'close') await ui.render(ui.components.HeroRunControl, { ...props, open: false })
      if (action === 'escape') await act(async () => Simulate.keyDown(input, { key: 'Escape' }))
      if (action === 'outside') await act(async () => ui.dom.window.document.body.dispatchEvent(new ui.dom.window.MouseEvent('pointerdown', { bubbles: true })))
      if (action === 'pick-existing') await ui.click(ui.button('Workspace'))
      await act(async () => resolveCreate({ workspaceId: 'late' }))
      assert.deepEqual(picks, action === 'success' ? ['late'] : action === 'pick-existing' ? ['w1'] : [])
      assert.equal(closes, action === 'outside' ? 1 : 0)
      if (action !== 'unmount') assert.equal(ui.dom.window.document.querySelector('input[placeholder="Enter a workspace path"]'), null)
    } finally { await ui.close() }
  })
}

for (const outcome of ['resolve', 'reject']) {
  test('cancelled create A cannot unlock or navigate pending create B when A ' + outcome + 's', async () => {
    const ui = await harness()
    const requests = []
    const picks = []
    const props = {
      open: true, selectedId: 'w1', onPick: id => picks.push(id), onClose() {},
      rpc: { call: async () => ({ tasks: [] }) },
      createWorkspace: path => new Promise((resolve, reject) => requests.push({ path, resolve, reject })),
      openWorkspace: () => assert.fail('not a run'), deliverLlmTask: () => assert.fail('not a run'),
    }
    const pathInput = () => ui.dom.window.document.querySelector('input[placeholder="Enter a workspace path"]')
    try {
      await ui.render(ui.components.HeroRunControl, props)
      await ui.click(ui.button('Add workspace…'))
      await ui.change(pathInput(), '/a')
      await ui.click(ui.button('Create'))
      await act(async () => Simulate.keyDown(pathInput(), { key: 'Escape' }))
      await ui.click(ui.button('Add workspace…'))
      await ui.change(pathInput(), '/b')
      await ui.click(ui.button('Create'))
      assert.equal(requests.length, 2)
      await act(async () => {
        if (outcome === 'resolve') requests[0].resolve({ workspaceId: 'cancelled-a' })
        else requests[0].reject(new Error('cancelled A error must not toast'))
      })
      assert.equal(ui.button('Create').disabled, true)
      assert.equal(pathInput().value, '/b')
      assert.deepEqual(picks, [])
      assert.doesNotMatch(ui.dom.window.document.body.textContent, /cancelled A error/)
      await act(async () => Simulate.keyDown(pathInput(), { key: 'Enter' }))
      assert.equal(requests.length, 2)
      await act(async () => requests[1].resolve({ workspaceId: 'active-b' }))
      assert.deepEqual(picks, ['active-b'])
    } finally { await ui.close() }
  })
}
