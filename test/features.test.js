import { test } from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import { JSDOM } from 'jsdom'
import {
  features,
  modelGroupsFeature,
  settingsPanelFeature,
  navigateToToolboxSettings,
  workspaceFlatToggleFeature,
} from '../src/features.js'
import { writeFeatureSettings } from '../src/feature-settings.js'

function createRuntime() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
  const registrations = []
  const disposers = []
  const slots = {
    inject(name, callback) {
      registrations.push({ name, callback })
      return () => disposers.push(name)
    },
    register(options, component) {
      registrations.push({ options, component })
      return () => disposers.push(options.id)
    },
    entriesOfSlot() {
      return []
    },
  }
  const ctx = { slots, logger: { error() {} } }
  const helpers = { React, t: (key) => key }
  return { dom, slots, ctx, helpers, registrations, disposers }
}

function withGlobals(dom, callback) {
  const previousWindow = globalThis.window
  const previousDocument = globalThis.document
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  try {
    return callback()
  } finally {
    globalThis.window = previousWindow
    globalThis.document = previousDocument
  }
}

test('feature controllers start and stop independently from persisted switches', () => {
  const { dom, ctx, helpers } = createRuntime()
  try {
    withGlobals(dom, () => {
      const modelCleanup = modelGroupsFeature.apply(ctx, helpers)
      const workspaceCleanup = workspaceFlatToggleFeature.apply(ctx, helpers)
      assert.equal(helpers.controller.started, true)
      assert.equal(helpers.workspaceFlatToggle.started, true)

      writeFeatureSettings(dom.window.localStorage, { modelGroups: false, workspaceFlatToggle: true }, dom.window)
      assert.equal(helpers.controller.started, false)
      assert.equal(helpers.workspaceFlatToggle.started, true)

      writeFeatureSettings(dom.window.localStorage, { modelGroups: false, workspaceFlatToggle: false }, dom.window)
      assert.equal(helpers.controller.started, false)
      assert.equal(helpers.workspaceFlatToggle.started, false)

      writeFeatureSettings(dom.window.localStorage, { modelGroups: true, workspaceFlatToggle: false }, dom.window)
      assert.equal(helpers.controller.started, true)
      assert.equal(helpers.workspaceFlatToggle.started, false)

      modelCleanup()
      workspaceCleanup()
      assert.equal(helpers.controller.started, false)
      assert.equal(helpers.workspaceFlatToggle.started, false)
    })
  } finally {
    dom.window.close()
  }
})

test('settings panel registration remains active when optional features are disabled', () => {
  const { dom, ctx, helpers, registrations } = createRuntime()
  try {
    withGlobals(dom, () => {
      const cleanup = settingsPanelFeature.apply(ctx, helpers)
      assert.ok(registrations.some((entry) => entry.name === 'settings.section'))
      registrations.find((entry) => entry.name === 'settings.section').callback()
      assert.ok(registrations.some((entry) => entry.options?.id === 'dsh-toolbox'))
      assert.ok(dom.window.document.querySelector('style[data-dsh-toolbox-style-owner]'))
      writeFeatureSettings(dom.window.localStorage, { modelGroups: false, workspaceFlatToggle: false }, dom.window)
      assert.ok(dom.window.document.querySelector('style[data-dsh-toolbox-style-owner]'))
      cleanup()
      assert.equal(dom.window.document.querySelector('style[data-dsh-toolbox-style-owner]'), null)
    })
  } finally {
    dom.window.close()
  }
})

test('the feature registry keeps the settings panel separate from optional features', () => {
  assert.deepEqual(features.map((feature) => feature.id), [
    'settings-panel',
    'model-groups',
    'workspace-flat-toggle',
    'run-config',
  ])
})

test('run-config lifecycle delegates without requiring its peers on other features', () => {
  const calls = []
  const ctx = {}
  const cleanup = () => calls.push('cleanup')
  const runConfig = features.find((feature) => feature.id === 'run-config')
  assert.equal(runConfig.defaultEnabled, false)
  assert.equal(runConfig.apply(ctx, {}), undefined)
  const result = runConfig.apply(ctx, { runConfigClient: { apply(received) { assert.equal(received, ctx); calls.push('apply'); return cleanup } } })
  assert.equal(result, cleanup)
  result()
  assert.deepEqual(calls, ['apply', 'cleanup'])
})

test('failed settings registration releases its stylesheet lease', () => {
  const { dom, ctx, helpers } = createRuntime()
  try {
    withGlobals(dom, () => {
      ctx.slots.inject = () => { throw new Error('slot unavailable') }
      settingsPanelFeature.apply(ctx, helpers)()
      assert.equal(dom.window.document.querySelector('style[data-dsh-toolbox-style-owner]'), null)
    })
  } finally { dom.window.close() }
})

test('settings remain reachable without the legacy plugins tab declaration', () => {
  const { dom, ctx, helpers } = createRuntime()
  const registered = []
  const removed = []
  ctx.slots.inject = (name, callback) => {
    assert.ok(['settings.section', 'plugins.bundle.config'].includes(name))
    return callback()
  }
  ctx.slots.register = (options) => { registered.push(options); return () => removed.push(options.name) }
  try {
    withGlobals(dom, () => {
      const cleanup = settingsPanelFeature.apply(ctx, helpers)
      assert.equal(registered[0].id, 'dsh-toolbox')
      assert.equal(registered[1].key, 'dsh-toolbox')
      cleanup()
      assert.deepEqual(removed, ['plugins.bundle.config', 'settings.section'])
    })
  } finally { dom.window.close() }
})

test('one unavailable settings outlet does not remove the other', () => {
  const { dom, ctx, helpers } = createRuntime()
  const registered = []
  ctx.slots.inject = (name, callback) => {
    if (name === 'plugins.bundle.config') throw new Error('outlet unavailable')
    return callback()
  }
  ctx.slots.register = (options) => { registered.push(options); return () => {} }
  try {
    withGlobals(dom, () => {
      const cleanup = settingsPanelFeature.apply(ctx, helpers)
      assert.deepEqual(registered.map(row => row.name), ['settings.section'])
      assert.ok(dom.window.document.querySelector('style[data-dsh-toolbox-style-owner]'))
      cleanup()
    })
  } finally { dom.window.close() }
})

test('gear navigation prefers optional public plugin navigation', () => {
  const opened = []
  assert.equal(navigateToToolboxSettings(null, { entriesOfSlot() { throw new Error('not needed') } }, () => ({ openBundle: id => opened.push(id) })), true)
  assert.deepEqual(opened, ['dsh-toolbox'])
})

test('gear navigation falls back to the singleton settings shell without DOM heuristics', () => {
  const opened = []
  const instance = { actions: { openSection: id => opened.push(id) } }
  const slots = { entriesOfSlot(name) {
    assert.equal(name, 'sidebar.settings')
    return [{ store: { spec: { actions: { openSection() {} } }, create: () => instance } }]
  } }
  assert.equal(navigateToToolboxSettings(null, slots), true)
  assert.deepEqual(opened, ['dsh-toolbox'])
  assert.equal(navigateToToolboxSettings(null, { entriesOfSlot: () => [] }), false)
})

test('DOM fallback selects the direct toolbox section in an already open settings dialog', () => {
  const dom = new JSDOM('<div role="dialog" data-shortcut-modal="settings"><nav><button>DSH Toolbox</button></nav></div>')
  let clicks = 0
  dom.window.document.querySelector('button').addEventListener('click', () => clicks++)
  assert.equal(navigateToToolboxSettings(dom.window.document), true)
  assert.equal(clicks, 1)
  dom.window.close()
})
