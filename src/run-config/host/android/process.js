/** Fixed-user process observation. Absence is authoritative only after complete UID and ps reads. */
import * as path from 'node:path'
import { androidError, executeAndroidArgv, requireSuccessful } from './execution.js'
import { requireDeviceSerial } from './devices.js'

const PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/
const PROCESS_TIMEOUT_MS = 2000
const disconnected = /device (?:offline|not found)|no devices\/emulators found|device unauthorized|error: closed|transport (?:error|closed)/i

function invalid(message) { return androidError(message, 'android-observation-unknown') }
function uint(value, label) {
  if (!/^(?:0|[1-9]\d*)$/.test(String(value)) || !Number.isSafeInteger(Number(value))) throw invalid('Invalid numeric ' + label)
  return Number(value)
}

export function parseAndroidCurrentUser(output) {
  const match = /^(0|[1-9]\d*)\r?\n?$/.exec(String(output))
  if (!match) throw invalid('am get-current-user did not return one numeric user')
  return uint(match[1], 'userId')
}

function completeLines(output, label) {
  if (typeof output !== 'string' || (output && !output.endsWith('\n')) || /[\0\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(output)) throw invalid(label + ' output is incomplete')
  const lines = output.replaceAll('\r\n', '\n').split('\n')
  lines.pop()
  if (lines.some(line => !line.trim())) throw invalid(label + ' output contains an incomplete row')
  return lines
}

export function parseAndroidPackageUid(output, applicationId, userId, { allowMissing = false } = {}) {
  if (!PACKAGE.test(applicationId)) throw invalid('Invalid target applicationId')
  uint(userId, 'userId')
  const packages = new Map()
  for (const line of completeLines(output, 'Package list')) {
    const match = /^package:([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*) uid:(0|[1-9]\d*)$/.exec(line)
    if (!match || packages.has(match[1])) throw invalid('Package list is malformed or contains duplicate packages')
    const uid = uint(match[2], 'UID')
    if (Math.floor(uid / 100000) !== userId) throw invalid('Package UID belongs to another Android user')
    packages.set(match[1], uid)
  }
  const uniqueUid = packages.get(applicationId)
  if (uniqueUid === undefined) {
    if (allowMissing) return null
    throw invalid('Exact Android package was not found')
  }
  if ([...packages.values()].filter(uid => uid === uniqueUid).length !== 1) throw androidError('Shared package UID is unsupported', 'android-shared-uid-unsupported')
  return uniqueUid
}

export function parseAndroidProcesses(output) {
  const lines = completeLines(output, 'ps')
  if (!/^\s*UID\s+PID\s+NAME\s*$/.test(lines.shift() ?? '')) throw invalid('ps did not return the requested numeric UID PID NAME header')
  if (!lines.length) throw invalid('ps returned no process rows')
  const pids = new Set()
  return lines.map(line => {
    const match = /^\s*(0|[1-9]\d*)\s+([1-9]\d*)\s+(.+)$/.exec(line)
    if (!match || !match[3].trim()) throw invalid('ps contains a malformed or nonnumeric row')
    const uid = uint(match[1], 'UID')
    const pid = uint(match[2], 'PID')
    if (pids.has(pid)) throw invalid('ps contains duplicate PIDs')
    pids.add(pid)
    return { uid, pid, name: match[3].trim() }
  })
}

/** Parse aapt's hierarchy, not text substrings (metadata strings are not attributes). */
export function parseAaptXmltree(output) {
  // Both namespace and element records consume one level in aapt xmltree.
  const stack = []
  let manifest = 0
  let applications = 0
  const riskIds = new Map([['0101000b', 'sharedUserId'], ['010103a9', 'isolatedProcess'], ['0101050e', 'externalService']])
  const fail = () => { throw androidError('APK xmltree is malformed or unsupported', 'android-manifest-unsupported') }
  for (const line of completeLines(output, 'APK xmltree')) {
    const token = /^( *)([NEAC]): (.+)$/.exec(line)
    if (!token || token[1].length % 2) fail()
    const indent = token[1].length
    const [, , kind, body] = token
    if (kind === 'N' || kind === 'E') {
      while (stack.length && stack.at(-1).indent >= indent) {
        if (stack.at(-1).kind === 'N' && !stack.at(-1).hasElement) fail()
        stack.pop()
      }
      if (indent !== (stack.length ? stack.at(-1).indent + 2 : 0)) fail()
    }
    if (kind === 'N') {
      const namespace = /^([^=\s]+)=(\S+)$/.exec(body)
      if (!namespace) fail()
      stack.push({ kind, indent, prefix: namespace[1], uri: namespace[2], hasElement: false })
      continue
    }
    if (kind === 'E') {
      const element = /^([\w.-]+) \(line=\d+\)$/.exec(body)
      if (!element) fail()
      const parent = [...stack].reverse().find(node => node.kind === 'E')
      for (const node of stack) if (node.kind === 'N') node.hasElement = true
      if (!parent && element[1] !== 'manifest') fail()
      if (element[1] === 'manifest' && (++manifest !== 1 || parent)) fail()
      if (element[1] === 'application') {
        if (parent?.name !== 'manifest' || ++applications !== 1) fail()
      }
      stack.push({ kind, name: element[1], indent, attributes: new Set() })
      continue
    }
    const owner = stack.at(-1)
    if (owner?.kind !== 'E' || indent !== owner.indent + 2) fail()
    if (kind === 'C') continue
    const attribute = /^([\w.:-]+)(?:\(0x([\da-fA-F]{8})\))?=(.+)$/.exec(body)
    if (!attribute || owner.attributes.has(attribute[1])) fail()
    owner.attributes.add(attribute[1])
    const [prefix, local] = attribute[1].includes(':') ? attribute[1].split(':') : ['', attribute[1]]
    const namespace = [...stack].reverse().find(node => node.kind === 'N' && node.prefix === prefix)
    if (prefix && !namespace) fail()
    const isAndroid = namespace?.uri === 'http://schemas.android.com/apk/res/android'
    const risk = riskIds.get(attribute[2]?.toLowerCase()) ?? (isAndroid ? local : '')
    if (risk === 'sharedUserId') throw androidError('APK sharedUserId is unsupported', 'android-shared-uid-unsupported')
    if (risk === 'isolatedProcess' || risk === 'externalService') {
      // The typed value is authoritative; a raw suffix is optional, not a value.
      // References, conflicting raw values and unknown encodings cannot prove false.
      const value = /^(.*?)(?: \(Raw: "([^"]*)"\))?$/.exec(attribute[3])
      if (!value || !/^(?:\(type 0x12\)0x0|false|"false")$/.test(value[1])
        || (value[2] !== undefined && value[2] !== 'false')) throw androidError('APK ' + risk + ' is unsupported', 'android-isolated-process-unsupported')
    }
  }
  if (manifest !== 1 || applications !== 1 || stack.some(node => node.kind === 'N' && !node.hasElement)) fail()
  return { sharedUserId: false, isolatedProcess: false, externalService: false }
}

export function assertAndroidTarget(execution, target) {
  if (!target || target.sessionId !== execution.sessionId || target.cwd !== execution.cwd
    || !path.isAbsolute(target.adbPath ?? '') || /\.(bat|cmd)$/i.test(target.adbPath)
    || !PACKAGE.test(target.applicationId ?? '') || typeof target.component !== 'string'
    || !target.component.startsWith(target.applicationId + '/')) throw invalid('Android target does not match its owning execution')
  requireDeviceSerial(target.serial)
  if (!Number.isSafeInteger(target.userId)) throw invalid('Target userId must be numeric')
  uint(target.userId, 'userId')
  if (execution.env.ANDROID_SERIAL !== target.serial) throw invalid('Android target serial changed')
  if (target.uniqueUid !== null && target.uniqueUid !== undefined) {
    if (!Number.isSafeInteger(target.uniqueUid)) throw invalid('Target UID must be numeric')
    uint(target.uniqueUid, 'UID')
    if (Math.floor(target.uniqueUid / 100000) !== target.userId) throw invalid('Target UID belongs to another Android user')
  }
}

function readResult(result, label) {
  requireSuccessful(result, label)
  if (result.truncated || result.stderr.trim()) {
    const error = invalid(label + ' returned diagnostics or truncated output')
    error.result = result
    throw error
  }
  return result.stdout
}

export async function readAndroidTargetUid(execution, target, options = {}) {
  assertAndroidTarget(execution, target)
  // Inventory is internal evidence, not a job log: avoid leaking unrelated packages.
  const output = readResult(await executeAndroidArgv({ ...execution, onResult: undefined }, [target.adbPath, '-s', target.serial, 'shell', 'cmd', 'package', 'list', 'packages', '-U', '--user', String(target.userId)], {
    timeoutMs: Math.min(execution.commandTimeoutMs ?? PROCESS_TIMEOUT_MS, PROCESS_TIMEOUT_MS), detached: options.detached ?? true, beforeSpawn: options.beforeSpawn,
  }), 'Android package UID query')
  const uniqueUid = parseAndroidPackageUid(output, target.applicationId, target.userId, options)
  if (target.uniqueUid != null && uniqueUid !== target.uniqueUid) throw invalid('Android package UID changed after target binding')
  return Object.freeze({ ...target, uniqueUid })
}

function unknown(target, error) {
  return { state: disconnected.test(error.result?.output ?? error.message) ? 'disconnected' : 'unknown', target, processes: [], reason: String(error.message ?? error), code: error.code }
}

export async function observeAndroidTarget(execution, target) {
  try {
    target = await readAndroidTargetUid(execution, target)
    const output = readResult(await executeAndroidArgv({ ...execution, onResult: undefined }, [target.adbPath, '-s', target.serial, 'shell', 'ps', '-A', '-n', '-o', 'UID,PID,NAME'], {
      timeoutMs: Math.min(execution.commandTimeoutMs ?? PROCESS_TIMEOUT_MS, PROCESS_TIMEOUT_MS), detached: true,
    }), 'Android process query')
    const processes = parseAndroidProcesses(output).filter(item => item.uid === target.uniqueUid)
    return { state: processes.length ? 'running' : 'exited', target, processes }
  } catch (error) { return unknown(target, error) }
}

export async function stopAndroidTarget(execution, target) {
  try {
    target = await readAndroidTargetUid(execution, target)
    const result = await executeAndroidArgv(execution, [target.adbPath, '-s', target.serial, 'shell', 'am', 'force-stop', '--user', String(target.userId), target.applicationId], {
      timeoutMs: Math.min(execution.commandTimeoutMs ?? PROCESS_TIMEOUT_MS, PROCESS_TIMEOUT_MS), detached: true,
    })
    const output = readResult(result, 'Android force-stop')
    if (output.trim()) throw invalid('Android force-stop returned unexpected output')
    // Neither killing the local adb process nor one empty sample proves remote exit.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const observation = await observeAndroidTarget(execution, target)
      if (observation.state !== 'exited') return observation.state === 'running' ? { ...observation, state: 'unknown', reason: 'Android processes remain after force-stop' } : observation
    }
    return { state: 'exited', target, processes: [] }
  } catch (error) { return unknown(target, error) }
}
