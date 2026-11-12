import { test } from 'node:test'
import assert from 'node:assert/strict'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { JSDOM } from 'jsdom'
import { createSettingsPanel, SETTINGS_TAB_KEY } from '../src/settings-panel.js'
import { createDefaultConfig, saveConfig } from '../src/model-storage.js'
import { createTranslator } from '../src/i18n.js'
import { FakeStorage } from './helpers.js'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const t = createTranslator('zh')

function fixtureStorage() {
  const storage = new FakeStorage()
  saveConfig(storage, createDefaultConfig())
  return storage
}

function identitySnapshot() {
  return {
    ok: true,
    writable: true,
    revision: 1,
    value: { enabled: true, diagnostics: false, rules: [] },
    providers: [],
    stats: {},
  }
}

test('the settings page renders five sub-page tabs with configuration data only in other settings', () => {
  const Panel = createSettingsPanel(React)
  const html = renderToStaticMarkup(React.createElement(Panel, { t, storage: fixtureStorage() }))
  assert.match(html, /role="tablist"/u)
  assert.match(html, /data-tab="groups"/u)
  assert.match(html, /data-page="groups"/u)
  assert.match(html, /data-page="identity"/u)
  assert.match(html, /data-page="other"/u)
  assert.match(html, /aria-selected="true">模型分组/u)
  assert.match(html, /aria-selected="false">请求身份改写/u)
  assert.match(html, /aria-selected="false">其它设置/u)
  const groupsPage = html.slice(html.indexOf('data-page="groups"'), html.indexOf('data-page="identity"'))
  const identityPage = html.slice(html.indexOf('data-page="identity"'), html.indexOf('data-page="other"'))
  const otherPage = html.slice(html.indexOf('data-page="other"'))
  assert.match(groupsPage, /自定义分组/u)
  assert.doesNotMatch(groupsPage, /配置数据|身份规则/u)
  assert.match(identityPage, /身份规则/u)
  assert.doesNotMatch(identityPage, /配置数据|自定义分组/u)
  assert.match(otherPage, /配置数据|导入 JSON|安全提示/u)
  assert.doesNotMatch(otherPage, /dsh-toolbox-identity-rule-main|>自定义分组</u)
})

test('clicking the identity tab switches the page and remembers the choice', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://127.0.0.1:64370/',
  })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  dom.window.fetch = async () => ({ ok: true, status: 200, json: async () => identitySnapshot() })
  const storage = fixtureStorage()
  const Panel = createSettingsPanel(React)
  const root = createRoot(dom.window.document.getElementById('root'))
  await act(async () => {
    root.render(React.createElement(Panel, { t, storage, window: dom.window }))
  })

  const container = dom.window.document.querySelector('.dsh-toolbox-settings')
  assert.equal(container.getAttribute('data-tab'), 'groups')
  const tabs = [...dom.window.document.querySelectorAll('.dsh-toolbox-settings-tab')]
  assert.deepEqual(
    tabs.map((tab) => tab.textContent),
    ['模型分组', '请求身份改写', '运行配置', '手机访问', '其它设置'],
  )
  assert.equal(tabs[0].getAttribute('aria-selected'), 'true')

  await act(async () => {
    tabs[1].click()
  })
  assert.equal(container.getAttribute('data-tab'), 'identity')
  assert.equal(tabs[1].getAttribute('aria-selected'), 'true')
  assert.equal(tabs[0].getAttribute('aria-selected'), 'false')
  assert.equal(tabs[2].getAttribute('aria-selected'), 'false')
  assert.equal(storage.getItem(SETTINGS_TAB_KEY), 'identity')
  assert.match(dom.window.document.body.textContent, /身份规则/u)
  // The groups page stays mounted (CSS hides it) so its edits are not lost.
  assert.ok(dom.window.document.querySelector('[data-page="groups"]'))
  await act(async () => {
    tabs.find((tab) => tab.dataset.tab === 'other').click()
  })
  assert.equal(container.getAttribute('data-tab'), 'other')
  assert.equal(tabs.find((tab) => tab.dataset.tab === 'other').getAttribute('aria-selected'), 'true')
  assert.equal(storage.getItem(SETTINGS_TAB_KEY), 'other')

  await act(async () => {
    root.unmount()
  })
  dom.window.close()

  // A fresh mount with the same storage opens on the remembered tab.
  const html = renderToStaticMarkup(React.createElement(Panel, { t, storage }))
  assert.match(html, /class="dsh-toolbox-settings" data-tab="other"/u)
  assert.match(html, /aria-selected="true">其它设置/u)
})

test('an invalid stored tab falls back to the model-groups page', () => {
  const storage = fixtureStorage()
  storage.setItem(SETTINGS_TAB_KEY, 'nonsense')
  const html = renderToStaticMarkup(React.createElement(createSettingsPanel(React), { t, storage }))
  assert.match(html, /class="dsh-toolbox-settings" data-tab="groups"/u)
})

test('run-config settings receive an active flag and remember their tab', () => {
  const storage = fixtureStorage()
  storage.setItem(SETTINGS_TAB_KEY, 'runConfig')
  const Panel = createSettingsPanel(React)
  const calls = []
  const RunConfigSection = ({ active }) => {
    calls.push(active)
    return React.createElement('p', { 'data-run-config-section': true }, 'Run configuration status')
  }
  const html = renderToStaticMarkup(React.createElement(Panel, { t, storage, RunConfigSection }))
  assert.deepEqual(calls, [true])
  assert.match(html, /data-tab="runConfig"/u)
  assert.match(html, /aria-selected="true">运行配置/u)
  assert.equal(storage.getItem(SETTINGS_TAB_KEY), 'runConfig')
})
