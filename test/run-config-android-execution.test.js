import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { tmpdir } from 'node:os'
import { discoverAndroidDevices, parseAdbDevices } from '../src/run-config/host/android/devices.js'
import { createAndroidDiscoveryExecution, createAndroidExecution, executeAndroidArgv, getAndroidCapabilities, resolveAndroidTool } from '../src/run-config/host/android/execution.js'
import { activityComponent, androidGradleArgv, androidGradleTask, androidRunError, executeAndroidTask, parseAaptBadging, runAndroidTask } from '../src/run-config/host/android/run.js'
import { ANDROID_FILE_POLICY_NOTICE } from '../src/run-config/host/android/execution.js'

import { fixture } from './run-config-android-process-fixture.test.js'

const request = { sessionId: 'session-one', deviceSerial: 'SERIAL-1', requestId: 'request-one' }
const manifest = "package: name='org.example.app' versionCode='1'\napplication-debuggable\n"

test('real API-shape pipeline confines every command and installs only matching Debug APK', async t => {
  const f = await fixture(t)
  const result = await f.run({}, {}, { platform: 'win32' })
  assert.equal(result.status, 'completed')
  assert.equal(result.stage, 'launch')
  assert.deepEqual(result.progress, ['preflight', 'build', 'apk', 'install', 'verify', 'launch'])
  assert.equal(f.calls.length, 13)
  assert.equal(f.confinements.length, f.calls.length)
  assert.equal(f.joined, f.calls.length)
  assert.ok(f.confinements.every(item => item.policy.sessionId === request.sessionId && item.policy.workspaceRoot === f.cwd))
  assert.ok(f.calls.every(item => item.spec.env.ANDROID_SERIAL === request.deviceSerial))
  const build = f.calls.find(item => item.argv.includes('/c')).argv
  assert.deepEqual(build.slice(1), ['/d', '/v:off', '/c', path.join(f.cwd, 'gradlew.bat'), ':app:assembleDebug', '--no-daemon'])
  const install = f.calls.find(item => item.argv.includes('install')).argv
  assert.deepEqual(install.slice(1), ['-s', 'SERIAL-1', 'install', '-r', '--user', '10', path.join(f.cwd, 'app-debug.apk')])
  assert.ok(!f.calls.some(item => item.argv.includes('uninstall')))
  assert.deepEqual(f.calls.at(-1).argv.slice(1), ['-s', 'SERIAL-1', 'shell', 'am', 'start', '--user', '10', '-W', '-n', 'org.example.app/org.example.app.MainActivity'])
  assert.match(result.output, /does not isolate or authorize ADB device effects/)
  assert.match(result.output, /enforcement: partial/)
})

test('discovery requires live session and never invents a working directory', async t => {
  const f = await fixture(t)
  await assert.rejects(discoverAndroidDevices(f.ctx), /sessionId/)
  await assert.rejects(discoverAndroidDevices(f.ctx, { sessionId: 'dead' }), /live session/)
  delete f.agent.session.header.cwd
  await assert.rejects(discoverAndroidDevices(f.ctx, { sessionId: request.sessionId }), /absolute cwd/)
  assert.equal(f.calls.length, 0)
  f.agent.session.header.cwd = f.cwd
  const devices = await discoverAndroidDevices(f.ctx, { sessionId: request.sessionId })
  assert.equal(devices[0].model, 'Pixel 9')
  assert.equal(devices[0].selectable, true)
  assert.equal(parseAdbDevices('A unauthorized\nB offline')[0].selectable, false)
})

test('missing subprocess or confinement stays unavailable; legacy synchronous run is disabled', async t => {
  const f = await fixture(t)
  f.services.subprocess = { run() { assert.fail('legacy run must never execute') } }
  assert.deepEqual(getAndroidCapabilities(f.ctx), { devices: false, run: false })
  await assert.rejects(executeAndroidTask(f.ctx, f.task, request), /unavailable/)
  await assert.rejects(runAndroidTask(f.ctx, f.task, request), /Synchronous Android execution is disabled/)
  assert.equal(f.calls.length, 0)
})

test('sandbox preparation rejection has no unconfined fallback', async t => {
  const f = await fixture(t, { confine() { throw Object.assign(new Error('sandbox unavailable'), { code: 'SANDBOX_UNAVAILABLE' }) } })
  const result = await f.run()
  assert.equal(result.status, 'failed')
  assert.equal(result.error.code, 'SANDBOX_UNAVAILABLE')
  assert.equal(f.calls.length, 0)
})

test('danger full access is explicit policy and current policy is reread for every command', async t => {
  const f = await fixture(t, { mode: 'danger-full-access', result(argv, spec, fake) { if (argv.includes('badging')) fake.mode = 'read-only' } })
  const result = await f.run()
  assert.equal(result.status, 'completed')
  assert.equal(f.policyReads[0], 'danger-full-access')
  assert.equal(f.policyReads.at(-1), 'read-only')
  assert.ok(f.confinements.length > 0 && f.confinements.length < f.calls.length)
})

test('workspace and policy root mismatch are rejected, not substituted with task/root cwd', async t => {
  const f = await fixture(t)
  await assert.rejects(executeAndroidTask(f.ctx, { ...f.task, scope: 'workspace', workspacePath: f.root }, request), /must match/)
  const invalid = await fixture(t, { policyRoot: f.root })
  const result = await invalid.run()
  assert.equal(result.status, 'failed')
  assert.equal(result.error.code, 'android-invalid-policy')
  assert.equal(invalid.calls.length, 0)
})

test('Gradle task allowlist accepts build variants but rejects arbitrary commands, flags and install tasks', () => {
  for (const task of ['assembleDebug', ':assembleDebug', ':app:assembleDebug', 'app:assembleDemoDebug', ':one:two:assembleDemoDebug', ':app:android:assembleBeta', 'assembleAlpha', 'assembleRelease']) assert.equal(androidGradleTask(task), task)
  for (const task of ['gradlew assembleDebug', './gradlew assembleDebug', 'assemble', ':app:installDebug', 'assembleDebug --info', 'assembleDebug&whoami', 'assembleDebug\nwhoami', '--init-script=evil', 'clean assembleDebug']) assert.throws(() => androidGradleTask(task), /one assemble/)
})

test('activity components normalize relative, fully qualified and explicit package forms', () => {
  for (const activity of ['MainActivity', '.MainActivity', 'org.example.app.MainActivity', 'org.example.app/.MainActivity']) assert.equal(activityComponent({ applicationId: 'org.example.app', launchActivity: activity }), 'org.example.app/org.example.app.MainActivity')
  assert.equal(activityComponent({ applicationId: 'org.example.app', launchActivity: 'org.other.MainActivity' }), 'org.example.app/org.other.MainActivity')
  for (const activity of ['evil.pkg/.Main', '.Main;echo', '.Main$HOME', 'a/b/c', '-n', '']) assert.throws(() => activityComponent({ applicationId: 'org.example.app', launchActivity: activity }))
})

test('APK package comes from aapt, not names or stored metadata', async t => {
  assert.deepEqual(parseAaptBadging(manifest), { applicationId: 'org.example.app', debuggable: true })
  for (const output of ["package: name='org.other.app' versionCode='1'\napplication-debuggable\n", "package: name='org.other.app' versionCode='1'\n"] ) {
    const f = await fixture(t, { result(argv) { if (argv.includes('badging')) return { stdout: output } } })
    const result = await f.run()
    assert.equal(result.status, 'failed')
    assert.equal(result.stage, 'apk')
    assert.ok(!f.calls.some(item => item.argv.includes('install')))
  }
})

test('APK existence, lexical traversal and symlink escape checks occur before install', async t => {
  const f = await fixture(t)
  for (const [apkPath, index] of [['../outside.apk', 1], ['missing.apk', 2], ['*.apk', 3]]) {
    const result = await f.run({ apkPath }, { requestId: 'path-' + index })
    assert.equal(result.status, 'failed')
  }
  const outside = path.join(f.root, 'outside')
  await fs.mkdir(outside)
  await fs.writeFile(path.join(outside, 'escape.apk'), 'outside')
  await fs.symlink(outside, path.join(f.cwd, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  const escaped = await f.run({ apkPath: 'linked/escape.apk' }, { requestId: 'path-symlink' })
  assert.equal(escaped.error.code, 'android-path-outside-workspace')
  assert.ok(!f.calls.some(item => item.argv.includes('install')))
})

test('selected device disconnect after build prevents installation and never switches serial', async t => {
  const f = await fixture(t, { disconnect: true })
  const result = await f.run()
  assert.equal(result.status, 'failed')
  assert.equal(result.stage, 'install')
  assert.ok(!f.calls.some(item => item.argv.includes('install')))
  assert.ok(f.calls.filter(item => item.argv.includes('-s')).every(item => item.argv[item.argv.indexOf('-s') + 1] === 'SERIAL-1'))
})

for (const [label, argvPart, response, stage] of [
  ['Gradle failure', '--no-daemon', { exitCode: 1, stderr: 'build failed' }, 'build'],
  ['install failure even at exit zero', 'install', { stdout: 'Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE]' }, 'install'],
  ['pm verification failure', 'pm', { stdout: '' }, 'verify'],
  ['launch Error at exit zero', 'start', { stdout: 'Error type 3\nError: Activity class does not exist\nStatus: ok' }, 'launch'],
  ['launch stderr Error at exit zero', 'start', { stdout: 'Status: ok', stderr: 'Error: Permission denial' }, 'launch'],
]) test(label, async t => {
  const f = await fixture(t, { result(argv) { if (argv.includes(argvPart)) return response } })
  const result = await f.run()
  assert.equal(result.status, 'failed')
  assert.equal(result.stage, stage)
  assert.equal(result.error.details.stage, stage)
})

test('spawn outcome rejection fails closed, joins cleanup, and preserves diagnostic', async t => {
  const f = await fixture(t, { result() { return { throw: new Error('provider spawn failure') } } })
  const result = await f.run()
  assert.equal(result.status, 'failed')
  assert.match(result.error.message, /provider spawn failure/)
  assert.equal(f.calls.length, 1)
  assert.ok(f.joined)
})

test('denial and runner-failure facts are recorded, never retried raw', async t => {
  for (const [exitCode, stderr] of [[1, 'access denied'], [73, 'runner failed']]) {
    const f = await fixture(t, { result() { return { exitCode, stderr } } })
    const result = await f.run()
    assert.equal(result.status, 'failed')
    assert.equal(f.calls.length, 1)
    assert.match(result.output, exitCode === 73 ? /runner failed/ : /denied/)
  }
})

test('tool resolution accepts configured aapt and never installs software or changes environment', async t => {
  const f = await fixture(t)
  const controller = new AbortController()
  const ex = await createAndroidExecution(f.ctx, { sessionId: request.sessionId, signal: controller.signal })
  const configured = path.join(f.root, 'SDK', 'aapt.exe')
  assert.equal(await resolveAndroidTool(ex, 'aapt', configured), configured)
  await assert.rejects(resolveAndroidTool(ex, 'aapt', './aapt'), /absolute or a bare/)
  await assert.rejects(resolveAndroidTool(ex, 'aapt', path.join(f.root, 'aapt.bat')), /native executable/)
  assert.equal(f.calls.length, 0)
  const native = await androidGradleArgv({ ...ex, platform: 'linux' }, f.task)
  assert.equal(native[0], path.join(f.cwd, 'gradlew'))
})


test('hero discovery allows only explicit registered-workspace devices query using deployment policy', async t => {
  const f = await fixture(t)
  let defaultReads = 0
  f.services.sandboxPolicy.resolve = options => {
    assert.deepEqual(options, {})
    defaultReads += 1
    return { mode: 'read-only', workspaceRoot: f.root, additionalWritableRoots: [] }
  }
  const devices = await discoverAndroidDevices(f.ctx, { workspacePath: f.cwd })
  assert.equal(devices[0].serial, 'SERIAL-1')
  assert.equal(defaultReads, 3)
  assert.equal(f.confinements[0].policy.mode, 'read-only')
  assert.equal(f.confinements[0].policy.workspaceRoot, f.cwd)
  assert.equal(f.confinements[0].policy.sessionId, undefined)
  assert.deepEqual(f.calls[0].argv.slice(1), ['devices', '-l'])
  const controller = new AbortController()
  const ex = await createAndroidDiscoveryExecution(f.ctx, { workspacePath: f.cwd, signal: controller.signal })
  await assert.rejects(executeAndroidArgv(ex, ['adb', '-s', 'SERIAL-1', 'install', '-r', 'x.apk']), /restricted to adb devices/)
  await assert.rejects(discoverAndroidDevices(f.ctx, { workspacePath: '.' }), /explicit registered workspacePath/)
  await assert.rejects(executeAndroidTask(f.ctx, f.task, { deviceSerial: 'SERIAL-1' }), /sessionId/)
  assert.equal(f.calls.length, 1)
})

test('hero discovery does not retry sandbox failures and invalid session cannot fall through to workspace', async t => {
  const f = await fixture(t, { confine() { throw new Error('sandbox is unavailable') } })
  f.services.sandboxPolicy.resolve = () => ({ mode: 'read-only', workspaceRoot: f.root })
  await assert.rejects(discoverAndroidDevices(f.ctx, { workspacePath: f.cwd }), /sandbox is unavailable/)
  await assert.rejects(discoverAndroidDevices(f.ctx, { sessionId: 'missing', workspacePath: f.cwd }), /live session/)
  assert.equal(f.calls.length, 0)
})

test('SDK fallback uses real executable lookup error and existing build-tools without changing environment', async t => {
  const f = await fixture(t, { resolve(command) {
    if (!path.isAbsolute(command)) throw Object.assign(new Error('not on PATH'), { name: 'SubprocessExecutableNotFoundError' })
    return command
  } })
  const saved = { ANDROID_HOME: process.env.ANDROID_HOME, ANDROID_SDK_ROOT: process.env.ANDROID_SDK_ROOT }
  const sdk = path.join(f.root, 'sdk')
  await fs.mkdir(path.join(sdk, 'build-tools', '9.0.0'), { recursive: true })
  await fs.mkdir(path.join(sdk, 'build-tools', '35.0.0'), { recursive: true })
  process.env.ANDROID_HOME = sdk
  delete process.env.ANDROID_SDK_ROOT
  try {
    const ex = await createAndroidExecution(f.ctx, { sessionId: request.sessionId, signal: new AbortController().signal }, { platform: 'win32' })
    assert.equal(await resolveAndroidTool(ex, 'aapt'), path.join(sdk, 'build-tools', '35.0.0', 'aapt.exe'))
    assert.equal(await resolveAndroidTool(ex, 'adb'), path.join(sdk, 'platform-tools', 'adb.exe'))
    assert.equal(process.env.ANDROID_HOME, sdk)
    assert.equal(process.env.ANDROID_SDK_ROOT, undefined)
    assert.equal(f.calls.length, 0)
  } finally {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
  }
})


test('APK replaced after manifest analysis is rejected before install', async t => {
  const f = await fixture(t, { async result(argv, spec, fake) {
    if (argv.includes('badging')) {
      await fs.writeFile(path.join(fake.cwd, 'app-debug.apk'), 'different APK after analysis')
      return { stdout: manifest }
    }
  } })
  const result = await f.run()
  assert.equal(result.status, 'failed')
  assert.match(result.error.message, /APK changed/)
  assert.ok(!f.calls.some(item => item.argv.includes('install')))
})

test('owner disposal and invalid serial prevent further subprocess execution', async t => {
  const f = await fixture(t, { result(argv, spec, fake) { if (argv.includes('--no-daemon')) fake.agents.delete(request.sessionId) } })
  assert.equal((await f.run()).status, 'failed')
  assert.ok(!f.calls.some(item => item.argv.includes('badging')))
  const valid = await fixture(t)
  for (const serial of ['', 'SERIAL-1;id', 'SERIAL-1 OTHER', 'SERIAL-1\n']) await assert.rejects(executeAndroidTask(valid.ctx, valid.task, { ...request, deviceSerial: serial }), /serial must be explicit/)
  assert.equal(valid.calls.length, 0)
})

test('truncated aapt output cannot authorize installing an APK', async t => {
  const f = await fixture(t, { result(argv) { if (argv.includes('badging')) return { stdout: manifest, lossy: true } } })
  const result = await f.run()
  assert.equal(result.status, 'failed')
  assert.equal(result.stage, 'apk')
  assert.ok(!f.calls.some(item => item.argv.includes('install')))
})

test('discovery verifies the requested workspace against live session cwd before spawning', async t => {
  const f = await fixture(t)
  await assert.rejects(discoverAndroidDevices(f.ctx, { sessionId: request.sessionId, workspacePath: f.root }), { code: 'android-workspace-mismatch' })
  assert.equal(f.calls.length, 0)
  const devices = await discoverAndroidDevices(f.ctx, { sessionId: request.sessionId, workspacePath: f.cwd })
  assert.ok(devices.some(device => device.serial === 'SERIAL-1'))
})

test('discovery discards device output if the session changes cwd while adb is running', async t => {
  const f = await fixture(t, { result: async (argv, _spec, fake) => {
    if (argv.includes('devices')) {
      fake.agent.session.header.cwd = fake.root
      return { exitCode: 0, stdout: 'List of devices attached\nSERIAL-1 device\n' }
    }
  } })
  await assert.rejects(discoverAndroidDevices(f.ctx, { sessionId: request.sessionId, workspacePath: f.cwd }), { code: 'android-invalid-cwd' })
  assert.equal(f.calls.length, 1)
})

test('ordinary Beta Alpha and Release APKs install and launch without debug flags', async t => {
  for (const variant of ['Beta', 'Alpha', 'Release']) {
    const f = await fixture(t, { result(argv) {
      if (argv.includes('badging')) return { stdout: "package: name='org.example.app' versionCode='1'\n" }
    } })
    const result = await f.run({ gradleTask: ':app:android:assemble' + variant })
    assert.equal(result.status, 'completed')
    assert.ok(f.calls.some(item => item.argv.includes(':app:android:assemble' + variant)))
    assert.ok(f.calls.some(item => item.argv.includes('install')))
    assert.ok(f.calls.some(item => item.argv.includes('am')))
    assert.ok(!f.calls.some(item => item.argv.includes('uninstall')))
    assert.ok(f.calls.filter(item => item.argv.includes('-s')).every(item => item.argv[item.argv.indexOf('-s') + 1] === 'SERIAL-1'))
  }
})

