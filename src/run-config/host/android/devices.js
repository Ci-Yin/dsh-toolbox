/** Device discovery uses explicit session/deployment policy and real subprocess APIs. */
import { ANDROID_STATUS_VALUES } from './contract.js'
import { createAndroidDiscoveryExecution, createAndroidExecution, executeAndroidArgv, requireSuccessful, resolveAndroidTool, androidError } from './execution.js'
export { contextService, executeAndroidArgv, getAndroidCapabilities } from './execution.js'

export function parseAdbDevices(output = '') {
  const devices = []
  for (const line of String(output).split(/\r?\n/)) {
    const match = /^([^\s]+)\s+(device|unauthorized|offline)\b(.*)$/.exec(line.trim())
    if (!match) continue
    const [, serial, status, details] = match
    const fields = {}
    for (const token of details.trim().split(/\s+/)) {
      const index = token.indexOf(':')
      if (index > 0) fields[token.slice(0, index)] = token.slice(index + 1)
    }
    devices.push({ serial, status, ...(fields.model ? { model: fields.model.replaceAll('_', ' ') } : {}), ...(fields.product ? { product: fields.product } : {}), selectable: status === 'device' })
  }
  return devices
}

export function normalizeDevice(value = {}) {
  const status = ANDROID_STATUS_VALUES.includes(value.status) ? value.status : 'offline'
  const serial = String(value.serial ?? '').trim()
  return { ...value, serial, status, selectable: status === 'device' && serial.length > 0 }
}

export function requireDeviceSerial(serial) {
  if (typeof serial !== 'string' || !/^[A-Za-z0-9._:\[\]-]{1,256}$/.test(serial)) throw androidError('Android device serial must be explicit and contain no whitespace or shell syntax')
  return serial
}

export function selectAndroidDevice(devices, serial) {
  requireDeviceSerial(serial)
  const matches = devices.filter(device => device.serial === serial)
  if (matches.length !== 1) throw androidError('Android device not uniquely found: ' + serial, 'android-device-unavailable')
  if (matches[0].status !== 'device') throw androidError('Android device is not online: ' + serial, 'android-device-unavailable')
  return matches[0]
}

export async function readAndroidDevices(execution, adb) {
  const result = requireSuccessful(await executeAndroidArgv(execution, [adb, 'devices', '-l']), 'ADB device discovery')
  if (result.truncated) throw androidError('ADB device list was truncated')
  return parseAdbDevices(result.stdout)
}

export async function assertAndroidDeviceOnline(execution, adb, serial) {
  selectAndroidDevice(await readAndroidDevices(execution, adb), serial)
  const state = requireSuccessful(await executeAndroidArgv(execution, [adb, '-s', serial, 'get-state']), 'ADB device state')
  if (state.stdout.trim() !== 'device') throw androidError('Android selected device is not online: ' + serial, 'android-device-unavailable')
}

export async function discoverAndroidDevices(ctx, { sessionId, workspacePath, adbPath } = {}, runtime = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(androidError('Android device discovery timed out', 'android-timeout')), 15000)
  try {
    const execution = sessionId === undefined
      ? await createAndroidDiscoveryExecution(ctx, { workspacePath, signal: controller.signal }, runtime)
      : await createAndroidExecution(ctx, { sessionId, workspacePath, signal: controller.signal }, runtime)
    const adb = await resolveAndroidTool(execution, 'adb', adbPath)
    const devices = await readAndroidDevices(execution, adb)
    // Reject a result obtained while its owning session changed workspace.
    if (sessionId !== undefined) await createAndroidExecution(ctx, { sessionId, workspacePath: execution.cwd, signal: controller.signal }, runtime)
    return devices
  } finally { clearTimeout(timer) }
}
