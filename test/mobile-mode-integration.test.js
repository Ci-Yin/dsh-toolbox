import { test } from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Config } from '../index.js'
import { createSettingsPanel } from '../src/settings-panel.js'
import { SETTINGS_TAB_KEY, projectBackupSettingsTab } from '../src/settings-preferences.js'
import { normalizeMobileModeConfig } from '../src/mobile-mode/shared.js'
import { createTranslator } from '../src/i18n.js'
import { zhMobile, enMobile } from '../src/mobile-mode/locales.js'
import { FakeStorage } from './helpers.js'

test('mobile mode defaults are opt-in and reject malformed activation/timeout input', () => {
  assert.deepEqual(Config({}).mobileMode.get(), { enabled: false, targets: [], timeoutSeconds: 120 })
  for (const enabled of ['true', 1]) assert.throws(() => Config({ mobileMode: { enabled } }))
  for (const timeoutSeconds of [0, 59, 601, 1000]) assert.throws(() => Config({ mobileMode: { timeoutSeconds } }))
  assert.throws(() => normalizeMobileModeConfig({ timeoutSeconds: 60.5 }))
  assert.deepEqual(normalizeMobileModeConfig({ targets: ['include:one', 'include:one'] }).targets, ['include:one'])
})

test('mobile tab is remembered independently but excluded from the v1 backup tab enum', () => {
  const storage = new FakeStorage()
  storage.setItem(SETTINGS_TAB_KEY, 'mobileMode')
  const html = renderToStaticMarkup(React.createElement(createSettingsPanel(React), { storage, t: createTranslator('zh') }))
  assert.match(html, /data-tab="mobileMode"/u)
  assert.match(html, /aria-selected="true">手机访问/u)
  assert.match(html, /data-page="mobileMode"/u)
  assert.match(html, /默认关闭/u)
  assert.match(html, /宿主功能不可用/u)
  assert.equal(projectBackupSettingsTab('mobileMode'), 'groups')
})

test('every mobile setting string has both supported translations', () => {
  assert.deepEqual(Object.keys(zhMobile).sort(), Object.keys(enMobile).sort())
  for (const key of Object.keys(zhMobile)) {
    assert.notEqual(createTranslator('zh')(key), key)
    assert.notEqual(createTranslator('en')(key), key)
  }
})
