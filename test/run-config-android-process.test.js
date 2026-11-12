import test from 'node:test'
import assert from 'node:assert/strict'
import * as path from 'node:path'
import { fixture } from './run-config-android-process-fixture.test.js'
import { prepareAndroidTarget, executeAndroidTask } from '../src/run-config/host/android/run.js'
import { parseAndroidCurrentUser, parseAndroidPackageUid, parseAndroidProcesses, parseAaptXmltree, observeAndroidTarget, stopAndroidTarget } from '../src/run-config/host/android/process.js'

const request = { sessionId: 'session-one', deviceSerial: 'SERIAL-1' }
const app = 'org.example.app'
const defer = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
const xml = (attribute = '', owner = 'application') => 'N: android=http://schemas.android.com/apk/res/android\n  E: manifest (line=1)\n' + (owner === 'manifest' ? '    ' + attribute + '\n' : '') + '    E: application (line=2)\n' + (owner === 'application' && attribute ? '      ' + attribute + '\n' : '')

test('current user requires exactly one nonnegative safe integer', () => {
  assert.equal(parseAndroidCurrentUser('10\n'), 10)
  for (const value of ['current', '-1\n', '10\n11\n', '1e2\n', '01\n', ' 0\n', '9007199254740992\n']) assert.throws(() => parseAndroidCurrentUser(value))
})

test('package list is complete exact unique UID with no shared packages', () => {
  assert.equal(parseAndroidPackageUid('package:org.example.app uid:1010123\npackage:org.other.app uid:1010124\n', app, 10), 1010123)
  assert.equal(parseAndroidPackageUid('package:android uid:1000\npackage:org.example.app uid:10123\n', app, 0), 10123)
  assert.equal(parseAndroidPackageUid('', app, 10, { allowMissing: true }), null)
  assert.throws(() => parseAndroidPackageUid('', app, 10))
  assert.throws(() => parseAndroidPackageUid('package:android uid:10123\npackage:org.example.app uid:10123\n', app, 0), /Shared package UID/)
  for (const output of ['package:org.example.app uid:1010123', 'package:org.example.app uid:u10_a123\n', 'package:org.example.app uid:10123\n', 'package:org.example.app uid:1010123\npackage:other.pkg uid:1010123\n', 'package:org.example.app uid:1010123\npackage:org.example.app uid:1010123\n', 'package:org.example.app.extra uid:1010123\n', 'package:org.example.app uid:1010123\nerror\n']) assert.throws(() => parseAndroidPackageUid(output, app, 10))
})

test('numeric ps parses every row and rejects malformed tails and duplicate PIDs', () => {
  assert.deepEqual(parseAndroidProcesses('UID PID NAME\n 1010123 9 org.example.app:worker\n0 1 init\n'), [{ uid: 1010123, pid: 9, name: 'org.example.app:worker' }, { uid: 0, pid: 1, name: 'init' }])
  assert.deepEqual(parseAndroidProcesses('UID PID NAME\n 1010123 9  worker with spaces  \n'), [{ uid: 1010123, pid: 9, name: 'worker with spaces' }])
  for (const output of ['', 'USER PID NAME\n', 'UID PID NAME\n1010123 9 app', 'UID PID NAME\nu10_a123 9 app\n', 'UID PID NAME\n1010123 0 app\n', 'UID PID NAME\n1010123 9 app\n0 9 init\n', 'UID PID NAME\n1010123 9   \n', 'UID PID NAME\n', 'UID PID NAME\n\n']) assert.throws(() => parseAndroidProcesses(output))
})

test('aapt xmltree detects structural risky attributes but not unrelated strings', () => {
  assert.deepEqual(parseAaptXmltree(xml()), { sharedUserId: false, isolatedProcess: false, externalService: false })
  parseAaptXmltree(xml('A: android:label(0x01010001)="sharedUserId isolatedProcess externalService" (Raw: "sharedUserId isolatedProcess externalService")'))
  parseAaptXmltree(xml('A: android:isolatedProcess(0x010103a9)=(type 0x12)0x0'))
  assert.throws(() => parseAaptXmltree(xml('A: android:isolatedProcess=true').replace('N: android=http://schemas.android.com/apk/res/android\n', '')))
  assert.throws(() => parseAaptXmltree(xml('A: android:externalService=true').replaceAll('android:', 'a:').replace('N: android=', 'N: a=')))
  for (const value of [xml('A: android:sharedUserId(0x0101000b)="org.shared" (Raw: "org.shared")', 'manifest'), xml('A: android:isolatedProcess(0x010103a9)=(type 0x12)0xffffffff'), xml('A: android:externalService(0x0101050e)=@0x7f010001'), xml('A: android:externalService(0x0101050e)="true"'), 'N: android=http://schemas.android.com/apk/res/android\n', xml().trim(), xml().replace('    E:', '        E:')]) assert.throws(() => parseAaptXmltree(value))
})

test('aapt xmltree accounts for nested namespace depth and restores ancestor bindings', () => {
  const nested = 'E: manifest (line=1)\n'
    + '  E: application (line=2)\n'
    + '    N: android=http://schemas.android.com/apk/res/android\n'
    + '      E: service (line=3)\n'
    + '        A: android:isolatedProcess=(type 0x12)0x0 (Raw: "false")\n'
    + '    E: activity (line=4)\n'
  assert.deepEqual(parseAaptXmltree(nested), { sharedUserId: false, isolatedProcess: false, externalService: false })
  assert.throws(() => parseAaptXmltree(nested + '      A: android:isolatedProcess=true\n'), /malformed|unsupported/)
  assert.throws(() => parseAaptXmltree(nested.replace('      E: service', '        E: service')), /malformed/)
  assert.throws(() => parseAaptXmltree(nested.replace('(type 0x12)0x0 (Raw: "false")', '(type 0x12)0xffffffff (Raw: "true")')), /isolatedProcess/)
  const shadowed = 'N: android=http://schemas.android.com/apk/res/android\n'
    + '  E: manifest (line=1)\n'
    + '    E: application (line=2)\n'
    + '      N: android=urn:non-android\n'
    + '        E: service (line=3)\n'
    + '          A: android:isolatedProcess="unrelated namespace"\n'
    + '      E: service (line=4)\n'
    + '        A: android:isolatedProcess=(type 0x12)0xffffffff\n'
  assert.throws(() => parseAaptXmltree(shadowed), /isolatedProcess/)
  assert.throws(() => parseAaptXmltree(nested + '    N: orphan=urn:orphan\n'), /malformed/)
})

test('aapt boolean false accepts optional Raw suffix without trusting resource references', () => {
  for (const value of ['(type 0x12)0x0', '(type 0x12)0x0 (Raw: "false")', 'false (Raw: "false")', '"false" (Raw: "false")']) {
    parseAaptXmltree(xml('A: android:isolatedProcess(0x010103a9)=' + value))
    parseAaptXmltree(xml('A: android:externalService(0x0101050e)=' + value))
  }
  for (const value of ['@0x7f010001 (Raw: "false")', '(type 0x01)0x7f010001 (Raw: "false")', '(type 0x12)0xffffffff (Raw: "false")', '(type 0x12)0x0 (Raw: "true")', '(type 0x12)0x0 (Raw: "false") trailing']) {
    assert.throws(() => parseAaptXmltree(xml('A: android:isolatedProcess(0x010103a9)=' + value)), /unsupported/)
  }
})

test('prepare pins current user once and all deploy commands use immutable user and native adb', async t => {
  const f = await fixture(t, { freshProxy: true })
  const targets = []
  const prepared = await prepareAndroidTarget(f.ctx, f.task, request, { onTarget: target => targets.push(target) })
  assert.equal(prepared.target.userId, 10)
  assert.ok(Object.isFrozen(prepared.target))
  const output = await executeAndroidTask(f.ctx, f.task, { ...request, prepared }, { onTarget: target => targets.push(target) })
  assert.equal(output.target.uniqueUid, 1010123)
  assert.equal(f.calls.filter(({ argv }) => argv.includes('get-current-user')).length, 1)
  for (const part of ['install', 'path', 'start']) {
    const argv = f.calls.find(call => call.argv.includes(part)).argv
    assert.equal(argv[0], prepared.target.adbPath)
    assert.equal(argv[argv.indexOf('--user') + 1], '10')
  }
  assert.ok(targets.every(target => target.serial === 'SERIAL-1' && target.userId === 10))
})

test('manifest risk blocks install and allows non-debug variants', async t => {
  for (const attribute of ['A: android:sharedUserId(0x0101000b)="shared"', 'A: android:isolatedProcess(0x010103a9)=(type 0x12)0xffffffff', 'A: android:externalService(0x0101050e)=(type 0x12)0xffffffff']) {
    const f = await fixture(t, { result(argv) { if (argv.includes('xmltree')) return { stdout: xml(attribute, attribute.includes('shared') ? 'manifest' : 'application') } } })
    await assert.rejects(executeAndroidTask(f.ctx, f.task, request), /unsupported/)
    assert.ok(!f.calls.some(({ argv }) => argv.includes('install')))
  }
})

test('package and process inventory never reaches job logs while deploy and force-stop results remain visible', async t => {
  let stopped = false
  const f = await fixture(t, { result(argv) {
    if (argv.includes('ps')) return { stdout: 'UID PID NAME\n0 1 init\n' + (stopped ? '' : '1010123 22 unrelated-looking-process-name\n') }
    if (argv.includes('force-stop')) { stopped = true; return { stdout: '' } }
  } })
  const results = []
  const onResult = result => results.push(result)
  const prepared = await prepareAndroidTarget(f.ctx, f.task, request, { onResult })
  assert.equal(results.length, 3, 'prepare logs devices/state/user but not full package inventory')
  await executeAndroidTask(f.ctx, f.task, { ...request, prepared }, { onResult })
  const log = results.map(result => result.output).join('\n')
  assert.match(log, /BUILD SUCCESSFUL/)
  assert.match(log, /Performing Streamed Install\nSuccess/)
  assert.match(log, /Status: ok/)
  assert.doesNotMatch(log, /package:android uid:|package:org.other.app uid:|UID PID NAME/)
  const beforeObserve = results.length
  assert.equal((await observeAndroidTarget(prepared.execution, prepared.target)).state, 'running')
  assert.equal(results.length, beforeObserve, 'periodic package and ps samples are silent')
  assert.equal((await stopAndroidTarget(prepared.execution, prepared.target)).state, 'exited')
  assert.equal(results.length, beforeObserve + 1, 'only force-stop itself is logged, not its verification reads')
  assert.equal(prepared.execution.onResult, onResult, 'silencing inventory never mutates the retained execution')
})

test('silent observation errors retain diagnostic reasons without inventory logging', async t => {
  const f = await fixture(t, { result(argv) { if (argv.includes('ps')) return { stdout: 'UID PID NAME\nbroken\n' } } })
  const results = []
  const prepared = await prepareAndroidTarget(f.ctx, f.task, request, { onResult: result => results.push(result) })
  const count = results.length
  const observation = await observeAndroidTarget(prepared.execution, prepared.target)
  assert.equal(observation.state, 'unknown')
  assert.match(observation.reason, /malformed or nonnumeric/)
  assert.equal(results.length, count)
})

test('observation uses exact numeric UID for all package processes not names or pidof', async t => {
  const f = await fixture(t, { result(argv) { if (argv.includes('ps')) return { stdout: 'UID PID NAME\n1010123 11 custom.name\n1010123 12 org.example.app:worker\n1010124 13 org.example.app\n' } } })
  const prepared = await prepareAndroidTarget(f.ctx, f.task, request)
  const state = await observeAndroidTarget(prepared.execution, prepared.target)
  assert.equal(state.state, 'running')
  assert.deepEqual(state.processes.map(process => process.pid), [11, 12])
  assert.deepEqual(f.calls.at(-1).argv.slice(1), ['-s', 'SERIAL-1', 'shell', 'ps', '-A', '-n', '-o', 'UID,PID,NAME'])
  assert.ok(!f.calls.some(({ argv }) => argv.includes('pidof')))
})

test('header-only ps cannot confirm observation or force-stop exit', async t => {
  const f = await fixture(t, { result(argv) {
    if (argv.includes('ps')) return { stdout: 'UID PID NAME\n' }
    if (argv.includes('force-stop')) return { stdout: '' }
  } })
  const p = await prepareAndroidTarget(f.ctx, f.task, request)
  assert.equal((await observeAndroidTarget(p.execution, p.target)).state, 'unknown')
  assert.equal((await stopAndroidTarget(p.execution, p.target)).state, 'unknown')
})

test('space-containing process names do not invalidate UID based running and absence observations', async t => {
  for (const [uid, expected] of [[1010123, 'running'], [1010124, 'exited']]) {
    const f = await fixture(t, { result(argv) {
      if (argv.includes('ps')) return { stdout: 'UID PID NAME\n' + uid + ' 35 process name with spaces\n' }
      if (argv.includes('force-stop')) return { stdout: '' }
    } })
    const p = await prepareAndroidTarget(f.ctx, f.task, request)
    assert.equal((await observeAndroidTarget(p.execution, p.target)).state, expected)
    if (expected === 'exited') assert.equal((await stopAndroidTarget(p.execution, p.target)).state, 'exited')
  }
})

test('truncated disconnected malformed unsupported and changed UID never mean exited', async t => {
  for (const response of [{ stdout: 'UID PID NAME\n', lossy: true }, { stdout: 'UID PID NAME' }, { stdout: 'UID PID NAME\nbad tail\n' }, { exitCode: 1, stderr: 'error: device offline' }, { exitCode: 0, stderr: 'ps: invalid option -n' }]) {
    const f = await fixture(t, { result(argv) { if (argv.includes('ps')) return response } })
    const p = await prepareAndroidTarget(f.ctx, f.task, request)
    const state = await observeAndroidTarget(p.execution, p.target)
    assert.ok(['unknown', 'disconnected'].includes(state.state))
  }
  const f = await fixture(t)
  const p = await prepareAndroidTarget(f.ctx, f.task, request)
  const changed = await observeAndroidTarget(p.execution, { ...p.target, uniqueUid: 1010999 })
  assert.equal(changed.state, 'unknown')
  assert.ok(!f.calls.some(({ argv }) => argv.includes('ps')))
})

test('force-stop uses captured user and requires two complete absence observations despite aborted deploy', async t => {
  const f = await fixture(t, { result(argv) { if (argv.includes('ps')) return { stdout: 'UID PID NAME\n1010124 22 unrelated.pkg\n' }; if (argv.includes('force-stop')) return { stdout: '' } } })
  const controller = new AbortController()
  const p = await prepareAndroidTarget(f.ctx, f.task, { ...request, signal: controller.signal })
  controller.abort('user stop')
  const stopped = await stopAndroidTarget(p.execution, p.target)
  assert.equal(stopped.state, 'exited')
  assert.equal(f.calls.filter(({ argv }) => argv.includes('ps')).length, 2)
  const argv = f.calls.find(({ argv }) => argv.includes('force-stop')).argv
  assert.deepEqual(argv.slice(1), ['-s', 'SERIAL-1', 'shell', 'am', 'force-stop', '--user', '10', app])
})

test('one empty stop sample followed by running or unknown never confirms exit', async t => {
  for (const second of [{ stdout: 'UID PID NAME\n1010123 77 anything\n' }, { stdout: 'UID PID NAME\n', lossy: true }]) {
    let reads = 0
    const f = await fixture(t, { result(argv) { if (argv.includes('force-stop')) return { stdout: '' }; if (argv.includes('ps')) return ++reads === 1 ? { stdout: 'UID PID NAME\n0 1 init\n' } : second } })
    const p = await prepareAndroidTarget(f.ctx, f.task, request)
    assert.equal((await stopAndroidTarget(p.execution, p.target)).state, 'unknown')
    assert.equal(reads, 2)
  }
})

test('stop during install waits independent mutation settle then blocks verify and launch', async t => {
  const entered = defer()
  const release = defer()
  let mutationSignal
  const f = await fixture(t, { async result(argv, spec) { if (argv.includes('install')) { mutationSignal = spec.signal; entered.resolve(); await release.promise; return { stdout: 'Success\n' } } } })
  const controller = new AbortController()
  const events = []
  let stop = false
  const work = executeAndroidTask(f.ctx, f.task, { ...request, signal: controller.signal }, {
    isStopRequested: () => stop,
    onMutationStart: event => events.push(['start', event.stage]),
    onMutationSettled: event => events.push(['settled', event.stage, event.outcome]),
  })
  await entered.promise
  stop = true
  controller.abort('stop')
  assert.equal(mutationSignal.aborted, false)
  assert.deepEqual(events, [['start', 'install']])
  release.resolve()
  await assert.rejects(work, { code: 'android-cancelled' })
  assert.deepEqual(events, [['start', 'install'], ['settled', 'install', 'confirmed']])
  assert.ok(!f.calls.some(({ argv }) => argv.includes('path') || argv.includes('start')))
})

test('mutation deadline remains unknown and never launches after local adb termination', async t => {
  const f = await fixture(t, { result(argv) { if (argv.includes('install')) return { hang: true } } })
  const events = []
  await assert.rejects(executeAndroidTask(f.ctx, f.task, request, { androidMutationTimeoutMs: 10, onMutationSettled: event => events.push(event) }), { code: 'android-command-timeout', mutationOutcome: 'unknown' })
  assert.equal(events[0].outcome, 'unknown')
  assert.ok(!f.calls.some(({ argv }) => argv.includes('start')))
  assert.equal(f.joined, f.calls.length)
})

test('stop gates after async target/lease and local build cancel prevent mutation', async t => {
  const f = await fixture(t)
  let stop = false
  await assert.rejects(executeAndroidTask(f.ctx, f.task, request, { isStopRequested: () => stop, async onTarget() { stop = true } }), { code: 'android-cancelled' })
  assert.ok(!f.calls.some(({ argv }) => argv.includes('--no-daemon')))
  const g = await fixture(t, { result(argv) { if (argv.includes('--no-daemon')) return { hang: true } } })
  await assert.rejects(executeAndroidTask(g.ctx, g.task, request, { androidBuildTimeoutMs: 10 }), { code: 'android-command-timeout' })
  assert.ok(!g.calls.some(({ argv }) => argv.includes('install')))
})

test('owner replacement cwd changes and executable redirect invalidate captured target', async t => {
  for (const mutate of [f => f.agents.set(request.sessionId, { ...f.agent }), f => { f.agent.session.header.cwd = f.root }, f => { f.services.subprocess.resolveExecutable = async command => path.join(f.root, 'redirect', path.basename(command)) }]) {
    const f = await fixture(t)
    const p = await prepareAndroidTarget(f.ctx, f.task, request)
    const count = f.calls.length
    mutate(f)
    assert.equal((await observeAndroidTarget(p.execution, p.target)).state, 'unknown')
    assert.equal(f.calls.length, count)
  }
})

test('stop during launch waits until remote response and reports confirmed before cancellation', async t => {
  const entered = defer()
  const release = defer()
  let launchSignal
  const f = await fixture(t, { async result(argv, spec) { if (argv.includes('start')) { launchSignal = spec.signal; entered.resolve(); await release.promise; return { stdout: 'Status: ok\n' } } } })
  const controller = new AbortController()
  const events = []
  const work = executeAndroidTask(f.ctx, f.task, { ...request, signal: controller.signal }, { onMutationSettled: event => events.push(event) })
  await entered.promise
  controller.abort('stop during launch')
  assert.equal(launchSignal.aborted, false)
  release.resolve()
  await assert.rejects(work, { code: 'android-cancelled' })
  assert.deepEqual(events.map(event => [event.stage, event.outcome, event.spawned]), [['install', 'confirmed', true], ['launch', 'confirmed', true]])
})

test('target lease rejection and stop in mutation hook cannot spawn install', async t => {
  const f = await fixture(t)
  await assert.rejects(executeAndroidTask(f.ctx, f.task, request, { onTarget() { throw new Error('target lease conflict') } }), /target lease conflict/)
  assert.ok(!f.calls.some(({ argv }) => argv.includes('install')))
  const g = await fixture(t)
  const controller = new AbortController()
  let event
  await assert.rejects(executeAndroidTask(g.ctx, g.task, { ...request, signal: controller.signal }, {
    onMutationStart() { controller.abort('stop in hook') }, onMutationSettled: value => { event = value },
  }), { code: 'android-cancelled' })
  assert.equal(event.spawned, false)
  assert.equal(event.outcome, 'failed')
  assert.ok(!g.calls.some(({ argv }) => argv.includes('install')))
})

test('real user cancellation aborts only local build and prevents APK analysis', async t => {
  const entered = defer()
  const f = await fixture(t, { result(argv) { if (argv.includes('--no-daemon')) { entered.resolve(); return { hang: true } } } })
  const controller = new AbortController()
  const work = executeAndroidTask(f.ctx, f.task, { ...request, signal: controller.signal })
  await entered.promise
  controller.abort(new Error('local user stop'))
  await assert.rejects(work, /local user stop/)
  assert.ok(!f.calls.some(({ argv }) => argv.includes('badging')))
  assert.equal(f.joined, f.calls.length)
})

test('user stop does not abort an active read-only adb command but prevents the next stage', async t => {
  const entered = defer()
  const release = defer()
  let adbSignal
  const f = await fixture(t, { async result(argv, spec) { if (argv.includes('get-current-user')) { adbSignal = spec.signal; entered.resolve(); await release.promise; return { stdout: '10\n' } } } })
  const controller = new AbortController()
  const work = executeAndroidTask(f.ctx, f.task, { ...request, signal: controller.signal })
  await entered.promise
  controller.abort('stop')
  assert.equal(adbSignal.aborted, false)
  release.resolve()
  await assert.rejects(work, { code: 'android-cancelled' })
  assert.ok(!f.calls.some(({ argv }) => argv.includes('--no-daemon')))
})

test('policy and owner changes during confinement prevent launch under stale permissions', async t => {
  for (const change of [fake => { fake.mode = 'read-only' }, fake => fake.agents.delete(request.sessionId)]) {
    const f = await fixture(t, { confine(argv, policy, signal, fake) { change(fake); return { argv, enforcement: 'full' } } })
    await assert.rejects(executeAndroidTask(f.ctx, f.task, request))
    assert.equal(f.calls.length, 0)
  }
})

test('async mutation-start hooks cannot install after changing prepared policy owner or cwd', async t => {
  for (const [change, code] of [
    [fake => { fake.mode = 'read-only' }, 'android-invalid-policy'],
    [fake => fake.agents.set(request.sessionId, { ...fake.agent }), 'android-session-unavailable'],
    [fake => { fake.agent.session.header.cwd = fake.root }, 'android-invalid-cwd'],
  ]) {
    const f = await fixture(t, { mode: 'danger-full-access' })
    let settled
    await assert.rejects(executeAndroidTask(f.ctx, f.task, request, {
      async onMutationStart({ stage }) {
        assert.equal(stage, 'install')
        await Promise.resolve()
        change(f)
      },
      onMutationSettled: event => { settled = event },
    }), { code })
    assert.equal(settled.spawned, false)
    assert.equal(settled.outcome, 'failed')
    assert.ok(!f.calls.some(({ argv }) => argv.includes('install') || argv.includes('start')))
  }
})

test('stop during the final policy read still fences an independently signalled install', async t => {
  const f = await fixture(t)
  let inMutation = false
  let stop = false
  let settled
  const resolvePolicy = f.services.sandboxPolicy.resolve
  f.services.sandboxPolicy.resolve = async options => {
    const policy = resolvePolicy(options)
    if (inMutation) { await Promise.resolve(); stop = true }
    return policy
  }
  await assert.rejects(executeAndroidTask(f.ctx, f.task, request, {
    isStopRequested: () => stop,
    onMutationStart() { inMutation = true },
    onMutationSettled: event => { settled = event },
  }), { code: 'android-cancelled' })
  assert.equal(settled.spawned, false)
  assert.ok(!f.calls.some(({ argv }) => argv.includes('install')))
})

test('observation command deadline is bounded and cannot report an empty process set as exited', async t => {
  const f = await fixture(t, { result(argv) { if (argv.includes('ps')) return { hang: true } } })
  const p = await prepareAndroidTarget(f.ctx, f.task, request)
  assert.equal((await observeAndroidTarget({ ...p.execution, commandTimeoutMs: 10 }, p.target)).state, 'unknown')
})
