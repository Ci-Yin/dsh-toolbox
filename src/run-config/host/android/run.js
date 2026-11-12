/** Single-APK build/install/launch pipeline; production callers start an owned job. */
import * as path from 'node:path'
import * as fs from 'node:fs/promises'
import { isAndroidGradleTask } from '../../shared/android-input.js'
import { assertAndroidDeviceOnline, requireDeviceSerial } from './devices.js'
import { ANDROID_BUILD_TIMEOUT_MS, ANDROID_MUTATION_TIMEOUT_MS, androidError, androidWorkspaceFile, createAndroidExecution, executeAndroidArgv, requireSuccessful, resolveAndroidTool } from './execution.js'
import { assertAndroidTarget, parseAndroidCurrentUser, parseAaptXmltree, readAndroidTargetUid } from './process.js'

const APPLICATION_ID = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/
const ACTIVITY = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/

export function activityComponent(task) {
  const app = task.applicationId
  if (typeof app !== 'string' || !APPLICATION_ID.test(app)) throw androidError('Invalid Android applicationId')
  let activity = task.launchActivity
  if (typeof activity !== 'string' || !activity) throw androidError('Android launchActivity is required')
  if (activity.includes('/')) {
    const pieces = activity.split('/')
    if (pieces.length !== 2 || pieces[0] !== app) throw androidError('Android component package does not match applicationId')
    activity = pieces[1]
  }
  if (activity.startsWith('.')) activity = app + activity
  else if (!activity.includes('.')) activity = app + '.' + activity
  if (!ACTIVITY.test(activity)) throw androidError('Invalid Android activity class')
  return app + '/' + activity
}

export function androidGradleTask(value) {
  // The variant name does not determine APK safety; validate the artifact before installation.
  if (!isAndroidGradleTask(value)) {
    throw androidError('gradleTask must be one assemble<Variant> task (for example :app:assembleBeta), without commands, options or install tasks', 'android-invalid-gradle-task')
  }
  return value
}

export async function androidGradleArgv(execution, task) {
  const target = androidGradleTask(task.gradleTask)
  const wrapper = await androidWorkspaceFile(execution, execution.platform === 'win32' ? 'gradlew.bat' : 'gradlew')
  if (execution.platform === 'win32') {
    // The native provider quotes individual argv tokens with CommandLineToArgvW.
    // Do not pass pre-quoted shell source. /c retains the sole pair of path quotes;
    // /s would strip it and break paths with spaces. Disable AutoRun and expansion.
    if (/[\u0000-\u001f"&|<>^%!()]/.test(wrapper)) throw androidError('Windows Gradle wrapper path contains unsupported cmd metacharacters')
    return ['cmd.exe', '/d', '/v:off', '/c', wrapper, target, '--no-daemon']
  }
  return [wrapper, target, '--no-daemon']
}

export function parseAaptBadging(output) {
  const packages = [...String(output).matchAll(/^package:\s+name='([^']+)'(?:\s|$)/gm)]
  if (packages.length !== 1 || !APPLICATION_ID.test(packages[0][1])) throw androidError('aapt did not identify one valid APK package')
  return { applicationId: packages[0][1], debuggable: /^application-debuggable\s*$/m.test(output) }
}

function artifactStamp(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':')
}

function rejectAndroidDiagnostic(result, label) {
  requireSuccessful(result, label)
  if (result.truncated || /(?:^|\n)\s*(?:Error\b|Failure\b|Exception\b|SecurityException\b|java\.[\w.]*Exception\b)|\b(?:INSTALL_FAILED_[A-Z_]+|Activity class .* does not exist|unable to resolve Intent)\b/i.test(result.output)) {
    const error = androidError(label + ' reported an Android error or truncated output')
    error.result = result
    throw error
  }
  return result
}

function checkStop(signal, runtime) {
  if (signal?.aborted || runtime.isStopRequested?.()) throw androidError('Android deployment stop requested', 'android-cancelled')
}

/** Read-only preparation: pin executable, serial and foreground user exactly once. */
export async function prepareAndroidTarget(ctx, task, { sessionId, deviceSerial, signal } = {}, runtime = {}) {
  checkStop(signal, runtime)
  const serial = requireDeviceSerial(deviceSerial)
  const component = activityComponent(task)
  const execution = await createAndroidExecution(ctx, { sessionId, deviceSerial: serial, signal }, runtime, task)
  const readExecution = { ...execution, signal: undefined, beforeCommand: () => checkStop(signal, runtime) }
  const adbPath = await resolveAndroidTool(execution, 'adb', task.adbPath)
  await assertAndroidDeviceOnline(readExecution, adbPath, serial)
  const user = rejectAndroidDiagnostic(await executeAndroidArgv(readExecution, [adbPath, '-s', serial, 'shell', 'am', 'get-current-user']), 'Android current user query')
  let target = Object.freeze({ sessionId, cwd: execution.cwd, adbPath, serial, userId: parseAndroidCurrentUser(user.stdout), applicationId: task.applicationId, component, uniqueUid: null })
  await runtime.onTarget?.(target)
  checkStop(signal, runtime)
  target = await readAndroidTargetUid(readExecution, target, { allowMissing: true, detached: false })
  await runtime.onTarget?.(target)
  checkStop(signal, runtime)
  return { execution, target }
}

export async function executeAndroidTask(ctx, task, { sessionId, deviceSerial, signal, prepared } = {}, runtime = {}) {
  let stage = 'preflight'
  let target
  const gate = () => checkStop(signal, runtime)
  const progress = async next => { gate(); stage = next; await runtime.onStage?.(next); gate() }
  try {
    await progress('preflight')
    prepared ??= await prepareAndroidTarget(ctx, task, { sessionId, deviceSerial, signal }, runtime)
    const execution = { ...prepared.execution, signal, onResult: runtime.onResult ?? prepared.execution.onResult, beforeCommand: gate }
    target = prepared.target
    assertAndroidTarget(execution, target)
    if (target.sessionId !== sessionId || target.serial !== deviceSerial || target.applicationId !== task.applicationId || target.component !== activityComponent(task)) throw androidError('Prepared Android target changed', 'android-target-changed')
    await runtime.onTarget?.(target)
    gate()
    const gradle = await androidGradleArgv(execution, task)
    if (typeof task.apkPath !== 'string' || path.extname(task.apkPath).toLowerCase() !== '.apk') throw androidError('apkPath must identify one APK file')
    await androidWorkspaceFile(execution, task.apkPath, { mustExist: false })
    const aapt = await resolveAndroidTool(execution, 'aapt', task.apkAnalyzerPath)
    const adbExecution = { ...execution, signal: undefined }
    const { adbPath: adb, serial, userId, component } = target
    const user = String(userId)
    const mutation = async (argv, label, confirm) => {
      let spawned = false
      let notified = false
      let result
      let failure
      let outcome = 'failed'
      try {
        result = await executeAndroidArgv({ ...execution, beforeCommand: undefined }, argv, {
          detached: true, timeoutMs: runtime.androidMutationTimeoutMs ?? ANDROID_MUTATION_TIMEOUT_MS,
          beforeSpawn: async () => {
            gate()
            notified = true
            await runtime.onMutationStart?.({ stage, target })
            gate()
          },
          checkBeforeSpawn: gate,
          onSpawn: () => { spawned = true },
        })
        rejectAndroidDiagnostic(result, label)
        if (!confirm(result)) throw androidError(label + ' did not confirm success')
        outcome = 'confirmed'
      } catch (error) {
        failure = error instanceof Error ? error : androidError(String(error))
        // A local ADB timeout/kill does not establish whether the remote mutation ended.
        outcome = spawned ? 'unknown' : 'failed'
        failure.mutationOutcome = outcome
      } finally {
        if (notified) await runtime.onMutationSettled?.({ stage, target, outcome, spawned, result, error: failure })
      }
      if (failure) throw failure
      gate()
      return result
    }
    await progress('build')
    const build = requireSuccessful(await executeAndroidArgv(execution, gradle, { timeoutMs: runtime.androidBuildTimeoutMs ?? ANDROID_BUILD_TIMEOUT_MS }), 'Gradle build')
    await progress('apk')
    const apk = await androidWorkspaceFile(execution, task.apkPath)
    const before = artifactStamp(await fs.stat(apk))
    const analyzed = requireSuccessful(await executeAndroidArgv(execution, [aapt, 'dump', 'badging', apk]), 'aapt APK analysis')
    if (analyzed.truncated) throw androidError('APK analysis was truncated')
    const manifest = parseAaptBadging(analyzed.stdout)
    if (manifest.applicationId !== target.applicationId) throw androidError('APK package does not match configured applicationId', 'android-apk-package-mismatch')
    const xml = rejectAndroidDiagnostic(await executeAndroidArgv(execution, [aapt, 'dump', 'xmltree', apk, 'AndroidManifest.xml']), 'aapt manifest analysis')
    parseAaptXmltree(xml.stdout)
    await progress('install')
    await assertAndroidDeviceOnline(adbExecution, adb, serial)
    if (await androidWorkspaceFile(execution, task.apkPath) !== apk || artifactStamp(await fs.stat(apk)) !== before) throw androidError('APK changed after manifest validation')
    const install = await mutation([adb, '-s', serial, 'install', '-r', '--user', user, apk], 'APK install', result => /^Success\s*$/m.test(result.stdout))
    await progress('verify')
    const verify = rejectAndroidDiagnostic(await executeAndroidArgv(adbExecution, [adb, '-s', serial, 'shell', 'pm', 'path', '--user', user, target.applicationId]), 'Installed package verification')
    if (!verify.stdout.endsWith('\n') || !verify.stdout.trim().split(/\r?\n/).every(line => /^package:\/[^\r\n]+\.apk$/.test(line))) throw androidError('Installed package was not found by pm path')
    target = await readAndroidTargetUid(adbExecution, target)
    await runtime.onTarget?.(target)
    await progress('launch')
    const launch = await mutation([adb, '-s', serial, 'shell', 'am', 'start', '--user', user, '-W', '-n', component], 'Activity launch', result => /^Status:\s*ok\s*$/mi.test(result.stdout))
    return { status: 'completed', stage, target, deviceSerial: serial, applicationId: target.applicationId, component, build, install, verify, launch }
  } catch (error) {
    const failure = error instanceof Error ? error : androidError(String(error))
    failure.stage ??= stage
    failure.target ??= target
    throw failure
  }
}

/** Kept only to fail closed for stale callers; use startAndroidJob. */
export async function runAndroidTask() {
  throw androidError('Synchronous Android execution is disabled; use startAndroidJob with a live session', 'android-job-required')
}

export function androidRunError(error) {
  const stage = error?.stage ?? 'preflight'
  return { stage, message: String(error?.message ?? error), code: error?.code ?? 'android-run-failed', details: { stage } }
}
