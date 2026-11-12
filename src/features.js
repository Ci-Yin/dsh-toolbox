/**
 * DSH Toolbox feature registry.
 *
 * Each feature owns one capability and can be added without touching the
 * feature's neighbours. Today the registry contains workspace flat-list
 * switching and model groups/search; a message editing or rollback feature
 * can be appended in a later phase.
 */

import { createModelSelectorController } from './model-selector.js'
import { createWorkspaceFlatToggleController } from './workspace-flat-toggle.js'
import { createSettingsPanel } from './settings-panel.js'
import { installStyles } from './styles.js'
import { createRunConfigClient } from './run-config/client/install.js'
import { createMobileModeClient } from './mobile-mode/client.js'
import { readFeatureSettings, subscribeFeatureSettings } from './feature-settings.js'
import { NS, en, zh } from './i18n.js'

/**
 * Storage access is optional: private-mode browsers may deny localStorage.
 */
function safeFeatureStorage(win) {
  try {
    return win?.localStorage ?? (typeof localStorage !== 'undefined' ? localStorage : null)
  } catch {
    return null
  }
}

export function navigateToToolboxSettings(doc = globalThis.document, slots = null, getNavigation = null) {
  try {
    const navigation = getNavigation?.()
    if (typeof navigation?.openBundle === 'function') {
      navigation.openBundle('dsh-toolbox')
      return true
    }
  } catch {
    // Older or restricted deployments may not expose plugin-manager navigation.
  }
  // The settings shell publishes a singleton store, just like the workspace
  // browser. Use its public action rather than depending on sidebar DOM shape.
  try {
    const entries = slots?.entriesOfSlot?.('sidebar.settings') ?? []
    const handles = entries.map((entry) => entry.store).filter((handle) =>
      typeof handle?.spec?.actions?.openSection === 'function' &&
      typeof handle.create === 'function' && handle.create.length === 0)
    if (handles.length === 1) {
      const shell = handles[0].create()
      if (typeof shell?.actions?.openSection === 'function') {
        shell.actions.openSection('dsh-toolbox')
        return true
      }
    }
  } catch {
    // A host without the shared shell action may still expose clickable controls.
  }
  if (!doc) return false
  const existing = doc.querySelector?.('div[role="dialog"][data-shortcut-modal="settings"]')
  if (existing) {
    return selectToolboxTab(existing)
  }

  const triggers = [...(doc.querySelectorAll?.('button[aria-haspopup="dialog"]') ?? [])]
  const settingsTrigger = triggers.find((button) => {
    const label = button.getAttribute?.('aria-label') || button.getAttribute?.('title') || button.textContent || ''
    return /设置|settings/i.test(label)
  })
  if (!settingsTrigger) return false
  settingsTrigger.click?.()

  const start = Date.now()
  const tick = () => {
    const dialog = doc.querySelector?.('div[role="dialog"][data-shortcut-modal="settings"]')
    if (dialog) {
      selectToolboxTab(dialog)
      return
    }
    if (Date.now() - start < 1500) {
      setTimeout(tick, 50)
    }
  }
  setTimeout(tick, 50)
  return true
}

/** Prefer our direct settings section; retain the older nested-tab fallback. */
function selectToolboxTab(dialog) {
  const nav = [...(dialog.querySelectorAll?.('nav button') ?? [])]
  const direct = nav.find((button) => /dsh toolbox/i.test(button.textContent || ''))
  if (direct) {
    direct.click?.()
    return true
  }
  const plugins = nav.find((button) => /内置插件|插件|plugins/i.test(button.textContent || ''))
  if (plugins) plugins.click?.()
  const start = Date.now()
  const tick = () => {
    const tabs = [...(dialog.querySelectorAll?.('button[role="tab"]') ?? [])]
    const toolbox = tabs.find((button) => /dsh toolbox|模型分组|model groups/i.test(button.textContent || ''))
    if (toolbox) {
      toolbox.click?.()
      return true
    }
    if (Date.now() - start < 1200) setTimeout(tick, 50)
    return false
  }
  setTimeout(tick, 40)
  return true
}

/**
 * Shortcut for toggling the native workspace browser into one flat list.
 */
export const workspaceFlatToggleFeature = {
  id: 'workspace-flat-toggle',
  name: 'Workspace flat-list toggle',
  description: 'Toggle the native workspace browser between one list and the previous grouped view.',
  inject: ['slots', 'locale'],
  defaultEnabled: true,

  apply(ctx, helpers) {
    const doc = typeof document !== 'undefined' ? document : null
    const win = typeof window !== 'undefined' ? window : null
    const storage = safeFeatureStorage(win)
    const controller = createWorkspaceFlatToggleController({
      document: doc,
      window: win,
      storage,
      slots: ctx.slots,
      t: helpers.t,
      logger: ctx.logger ?? console,
    })
    helpers.workspaceFlatToggle = controller
    const sync = (settings) => {
      if (settings.workspaceFlatToggle) controller.start()
      else controller.stop()
    }
    const unsubscribe = subscribeFeatureSettings(win, sync)
    sync(readFeatureSettings(storage))
    return () => {
      unsubscribe()
      controller.stop()
    }
  },
}

export const settingsPanelFeature = {
  id: 'settings-panel',
  name: 'Toolbox settings',
  description: 'Register the DSH Toolbox settings page independently of optional feature switches.',
  inject: ['slots', 'locale'],
  defaultEnabled: true,

  apply(ctx, helpers) {
    const win = typeof window !== 'undefined' ? window : null
    const storage = safeFeatureStorage(win)
    const t = helpers.t
    if (!helpers.React || !ctx.slots?.inject) return () => {}

    const disposeStyles = installStyles(win?.document)
    const SettingsView = createSettingsPanel(helpers.React)
    const Component = (props) =>
      helpers.React.createElement(SettingsView, {
        ...props,
        t: props.t ?? t,
        storage,
        window: win,
        RunConfigSection: helpers.runConfigClient?.SettingsSection,
        mobileModeClient: helpers.mobileModeClient,
      })
    const disposers = []
    const registrations = [
      { name: 'settings.section', id: 'dsh-toolbox', order: 20, label: () => t('settings.tab'), locale: NS },
      { name: 'plugins.bundle.config', key: 'dsh-toolbox', locale: NS },
    ]
    for (const options of registrations) {
      try {
        disposers.push(ctx.slots.inject(options.name, () => ctx.slots.register(options, Component)))
      } catch (error) {
        // One absent/broken outlet must not hide the other settings entry.
        ctx.logger?.error?.(`[dsh-toolbox] settings registration failed: ${options.name}`, error)
      }
    }
    if (disposers.length === 0) disposeStyles()
    return () => {
      for (const dispose of disposers.reverse()) {
        try { dispose?.() } catch { /* The slot owner may already be gone. */ }
      }
      disposeStyles()
    }
  },
}

export const modelGroupsFeature = {
  id: 'model-groups',
  name: 'Model groups and search',
  description: 'Search by provider, model name, or model id; assign models to persistent groups and fold them.',
  inject: ['slots', 'locale'],
  defaultEnabled: true,
  settingsTab: 'dsh-toolbox',
  configSchema: {
    version: 1,
    keys: ['version', 'mode', 'groups', 'showUngrouped', 'preserveProviderGroups'],
  },

  apply(ctx, helpers) {
    const doc = typeof document !== 'undefined' ? document : null
    const win = typeof window !== 'undefined' ? window : null
    const storage = safeFeatureStorage(win)
    const t = helpers.t
    const controller = createModelSelectorController({
      document: doc,
      window: win,
      storage,
      t,
      openSettings: () => navigateToToolboxSettings(doc, ctx.slots, () => ctx.get?.('pluginNavigation')),
      logger: ctx.logger ?? console,
    })
    helpers.controller = controller
    const sync = (settings) => {
      if (settings.modelGroups) controller.start()
      else controller.stop()
    }
    const unsubscribe = subscribeFeatureSettings(win, sync)
    sync(readFeatureSettings(storage))
    return () => {
      unsubscribe()
      controller.stop()
    }
  },
}

export const runConfigFeature = {
  id: 'run-config',
  name: 'Run configurations',
  defaultEnabled: false,
  apply(ctx, helpers) {
    return helpers.runConfigClient?.apply(ctx)
  },
}

/** Features own independent lifecycles; optional dependencies stay inside them. */
export const features = [settingsPanelFeature, modelGroupsFeature, workspaceFlatToggleFeature, runConfigFeature]

/**
 * Build the plugin face consumed by the Web module factory.
 * @param {{ React: object }} runtime
 */
export function createToolbox({ React, getPrimitives }) {
  return {
    inject: ['slots', 'locale'],
    apply(ctx) {
      const t = ctx.locale.bind(NS)
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-toolbox: locale dictionaries')
      let runConfigClient
      try {
        runConfigClient = createRunConfigClient({ React, getPrimitives })
      } catch (error) {
        ctx.logger?.error?.('[dsh-toolbox] run-config client initialization failed', error)
      }
      const mobileModeClient = createMobileModeClient({ window: typeof window !== 'undefined' ? window : null })
      mobileModeClient.start()
      ctx.effect(() => () => mobileModeClient.stop(), 'dsh-toolbox: mobile presence')
      const helpers = { React, t, ctx, controller: null, workspaceFlatToggle: null, runConfigClient, mobileModeClient }
      const offLocale = ctx.locale.subscribe(() => {
        const nextTranslator = ctx.locale.bind(NS)
        helpers.controller?.setTranslator(nextTranslator)
        helpers.workspaceFlatToggle?.setTranslator(nextTranslator)
      })
      ctx.effect(
        () => () => {
          if (typeof offLocale === 'function') offLocale()
        },
        'dsh-toolbox: locale subscription',
      )

      const cleanups = []
      for (const feature of features) {
        try {
          const cleanup = feature.apply(ctx, helpers)
          if (typeof cleanup === 'function') cleanups.push(cleanup)
        } catch (error) {
          ctx.logger?.error?.(`[dsh-toolbox] failed to apply feature ${feature.id}`, error)
        }
      }
      ctx.effect(
        () => () => {
          for (const cleanup of cleanups.reverse()) {
            try {
              cleanup()
            } catch (error) {
              ctx.logger?.error?.('[dsh-toolbox] feature cleanup failed', error)
            }
          }
        },
        'dsh-toolbox: feature cleanups',
      )
    },
    features,
  }
}
