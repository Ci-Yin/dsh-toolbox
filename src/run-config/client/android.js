/** Device discovery and jobs share the unified config store; no second task library. */
import { createTaskRunnerStore } from './core/store.js'
import { CONFIG_ENDPOINTS, createUnifiedRunConfigRpc, requestId } from './core/unified-rpc.js'
import { configGroupKey, payloadForType } from '../shared/config-view.js'
import { isAndroidApkPath, isAndroidGradleTask } from '../shared/android-input.js'
import { createAppLifecycleClient } from './core/app-lifecycle.js'

export const ANDROID_TASK_TYPE = 'android'
export const ANDROID_RPC_CHANNEL = '/api'
export const ANDROID_RPC_ENDPOINTS = CONFIG_ENDPOINTS
export const EMPTY_DEVICES = Object.freeze({ status: 'idle', devices: [], fetchedAt: 0 })
export const terminalJob = status => ['completed', 'failed', 'killed'].includes(status)
export function deviceContextKey({ sessionId, workspacePath, adbPath } = {}) {
  return JSON.stringify([sessionId ?? null, workspacePath ? configGroupKey({ scope: 'workspace', workspacePath }) : null, adbPath ?? ''])
}
export function configRunKey(id, sessionId) { return JSON.stringify([sessionId, id]) }
export function normalizeAndroidDevice(value = {}) {
  const status = ['device', 'offline', 'unauthorized'].includes(value.status) ? value.status : 'offline'
  const serial = typeof value.serial === 'string' ? value.serial : ''
  return { serial, model: typeof value.model === 'string' ? value.model : '', status, selectable: status === 'device' && serial.length > 0 }
}
export function androidDeviceLabel(value) { return value.model?.trim() || '' }
export function normalizeAndroidTask(value = {}) {
  const result = { ...value, type: 'android' }
  for (const key of ['name', 'gradleTask', 'apkPath', 'applicationId', 'launchActivity']) {
    result[key] = typeof value[key] === 'string' ? value[key].trim() : ''
  }
  return result
}
export function validateAndroidTask(value = {}) {
  const normalized = normalizeAndroidTask(value)
  const errors = {}
  for (const key of ['name', 'gradleTask', 'apkPath', 'applicationId', 'launchActivity']) if (!normalized[key]) errors[key] = 'required'
  if (value.scope === 'workspace' && (typeof value.workspacePath !== 'string' || !value.workspacePath.trim())) errors.workspacePath = 'required'
  if (normalized.gradleTask && !isAndroidGradleTask(normalized.gradleTask)) errors.gradleTask = 'invalid'
  if (normalized.apkPath && !isAndroidApkPath(normalized.apkPath)) errors.apkPath = 'invalid'
  return { valid: !Object.keys(errors).length, errors, value: normalized }
}
export function toAndroidTaskPayload(value) { return payloadForType(value, 'android') }

export function createAndroidClient({ connection, rpc, store = createTaskRunnerStore(), pollIntervalMs = 1000, isLifecycleSupported = () => true, isCommandLifecycleSupported = () => false } = {}) {
  let active = true
  const adapter = rpc ?? createUnifiedRunConfigRpc(connection, () => active)
  const discoveries = new Map()
  const call = async (endpoint, args) => {
    if (!active) throw new Error('run-config-inactive')
    const result = await adapter.call(endpoint, args)
    if (!active) throw new Error('run-config-inactive')
    return result
  }
  const getDeviceSnapshot = options => store.getSnapshot().deviceSnapshots[deviceContextKey(options)] ?? EMPTY_DEVICES
  const lifecycle = createAppLifecycleClient({ call, store, getDeviceSnapshot, isActive: () => active, isSupported: isLifecycleSupported, isCommandSupported: isCommandLifecycleSupported, pollIntervalMs })
  const api = {
    store,
    getSnapshot: store.getSnapshot,
    subscribe: store.subscribe,
    getDeviceSnapshot,
    invalidateDevices(options) {
      if (!active) return
      const key = deviceContextKey(options)
      const old = getDeviceSnapshot(options)
      store.setDeviceSnapshot(key, { ...old, status: 'idle', fetchedAt: 0 })
    },
    refreshDevices(options = {}) {
      const { sessionId, workspacePath, adbPath, force = false } = options
      if (!active) return Promise.reject(new Error('run-config-inactive'))
      if (!sessionId && !workspacePath) return Promise.reject(new Error('workspace-required'))
      const key = deviceContextKey(options)
      if (discoveries.has(key)) return discoveries.get(key)
      const old = getDeviceSnapshot(options)
      if (!force && old.status === 'ready' && Date.now() - old.fetchedAt < 3000) return Promise.resolve(old.devices)
      store.setDeviceSnapshot(key, { ...old, status: 'loading', error: undefined })
      const args = { ...(sessionId ? { sessionId } : {}), ...(workspacePath ? { workspacePath } : {}), ...(adbPath ? { adbPath } : {}) }
      const operation = call(CONFIG_ENDPOINTS.devices, args).then(result => {
        if (!Array.isArray(result?.devices)) throw new Error('invalid-device-response')
        const devices = result.devices.map(normalizeAndroidDevice)
        store.setDeviceSnapshot(key, { status: 'ready', devices, fetchedAt: Date.now() })
        return devices
      }).catch(error => {
        if (active) store.setDeviceSnapshot(key, { ...old, status: 'error', error: error.message, fetchedAt: 0 })
        throw error
      }).finally(() => discoveries.delete(key))
      discoveries.set(key, operation)
      return operation
    },
    run: lifecycle.run,
    stop: lifecycle.stop,
    rerun: lifecycle.rerun,
    refreshRun: lifecycle.refreshRun,
    hydrateRuns: lifecycle.hydrateRuns,
    retainSession: lifecycle.retainSession,
    recoverStart: lifecycle.recoverStart,
    dispose() {
      active = false
      lifecycle.dispose()
    },
  }
  return api
}
