import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { tmpdir } from 'node:os'
import { discoverAndroidDevices, parseAdbDevices } from '../src/run-config/host/android/devices.js'
import { createAndroidDiscoveryExecution, createAndroidExecution, executeAndroidArgv, getAndroidCapabilities, resolveAndroidTool } from '../src/run-config/host/android/execution.js'
import { activityComponent, androidGradleArgv, androidGradleTask, androidRunError, executeAndroidTask, parseAaptBadging, runAndroidTask } from '../src/run-config/host/android/run.js'
import { ANDROID_FILE_POLICY_NOTICE } from '../src/run-config/host/android/execution.js'

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
const request = { sessionId: 'session-one', deviceSerial: 'SERIAL-1', requestId: 'request-one' }
const manifest = "package: name='org.example.app' versionCode='1'\napplication-debuggable\n"

export async function fixture(t, options = {}) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'android-execution-'))
  const workspace = path.join(root, 'workspace with spaces')
  await fs.mkdir(workspace)
  await fs.writeFile(path.join(workspace, 'gradlew.bat'), 'fake wrapper never executed')
  await fs.writeFile(path.join(workspace, 'gradlew'), 'fake wrapper never executed')
  await fs.writeFile(path.join(workspace, 'app-debug.apk'), 'not a real APK; aapt is an API-shape fake')
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }) })
  const cwd = await fs.realpath(workspace)
  const calls = []
  const resolves = []
  const confinements = []
  const policyReads = []
  const records = new Map()
  let counter = 0
  let deviceReads = 0
  const agent = { id: request.sessionId, status: 'idle', session: { header: { cwd } } }
  const other = { id: 'session-two', session: { header: { cwd } } }
  const agents = new Map([[agent.id, agent], [other.id, other]])
  const fake = {
    root, cwd, agent, agents, calls, resolves, confinements, policyReads, records,
    runtime: {},
    mode: options.mode ?? 'workspace-write',
    task: { id: 'android-one', name: 'Debug Android', type: 'android', scope: 'global', gradleTask: ':app:assembleDebug', apkPath: 'app-debug.apk', applicationId: 'org.example.app', launchActivity: '.MainActivity' },
  }
  const subprocess = {
    async resolveExecutable(command, env, signal) {
      resolves.push({ command, env, signal })
      signal?.throwIfAborted()
      if (options.resolve) return options.resolve(command, env, signal, fake)
      return path.isAbsolute(command) ? command : path.join(root, 'tools', command)
    },
    spawn(spec) {
      assert.equal(arguments.length, 1)
      assert.ok(path.isAbsolute(spec.argv[0]))
      assert.equal(spec.cwd, cwd)
      assert.deepEqual(spec.stdio, { stdin: 'ignore', stdout: { maxBytes: 262144 }, stderr: { maxBytes: 262144 } })
      assert.equal(spec.graceMs, 3000)
      assert.ok(spec.signal instanceof AbortSignal)
      const argv = path.basename(spec.argv[0]) === 'sandbox-runner' ? spec.argv.slice(2) : spec.argv
      calls.push({ spec, argv })
      let stdout = ''
      let stderr = ''
      let lossy = false
      let terminated = false
      const stopped = deferred()
      const terminate = () => { terminated = true; stopped.resolve({ exitCode: 1, signal: null }) }
      spec.signal.addEventListener('abort', terminate, { once: true })
      const work = Promise.resolve().then(async () => {
        const custom = await options.result?.(argv, spec, fake)
        if (custom?.hang) return stopped.promise
        if (custom?.throw) throw custom.throw
        if (custom !== undefined) {
          stdout = custom.stdout ?? ''; stderr = custom.stderr ?? ''; lossy = custom.lossy ?? false
          return { exitCode: custom.exitCode ?? 0, signal: custom.signal ?? null }
        }
        if (argv.includes('devices')) {
          deviceReads += 1
          stdout = 'List of devices attached\nSERIAL-1 ' + (deviceReads === 2 && options.disconnect ? 'offline' : 'device') + ' model:Pixel_9\nOTHER device\n'
        } else if (argv.includes('get-state')) stdout = 'device\n'
        else if (argv.includes('get-current-user')) stdout = '10\n'
        else if (argv.includes('packages')) stdout = 'package:android uid:1001000\npackage:org.example.app uid:1010123\npackage:org.other.app uid:1010124\n'
        else if (argv.includes('ps')) stdout = 'UID PID NAME\n1010123 123 org.example.app\n'
        else if (argv.includes('xmltree')) stdout = 'N: android=http://schemas.android.com/apk/res/android\n  E: manifest (line=1)\n    E: application (line=2)\n'
        else if (argv.includes('badging')) stdout = manifest
        else if (argv.includes('install')) stdout = 'Performing Streamed Install\nSuccess\n'
        else if (argv.includes('pm')) stdout = 'package:/data/app/org.example.app/base.apk\n'
        else if (argv.includes('am')) stdout = 'Starting: Intent\nStatus: ok\nActivity: org.example.app/.MainActivity\n'
        else stdout = 'BUILD SUCCESSFUL\n'
        return { exitCode: 0, signal: null }
      })
      const done = Promise.race([work, stopped.promise]).finally(() => spec.signal.removeEventListener('abort', terminate))
      // Intentionally no exitCode/stdout/status fields: consumers must use done + readers.
      return {
        done,
        terminate,
        async waitForExit() { await done.catch(() => {}); fake.joined = (fake.joined ?? 0) + 1 },
        collected: {
          stdout: { readFrom(offset) { assert.equal(offset, 0); return { text: stdout, lossy, nextOffset: stdout.length } } },
          stderr: { readFrom(offset) { assert.equal(offset, 0); return { text: stderr, lossy, nextOffset: stderr.length } } },
        },
        get terminated() { return terminated },
      }
    },
  }
  const jobs = {
    start(spec) {
      assert.equal(spec.owner, request.sessionId)
      const id = (options.jobPrefix ?? 'android-') + ++counter
      const record = { id, kind: spec.kind, owner: spec.owner, status: 'running', output: '', progress: [] }
      const hooks = spec.run({ id, append: text => { record.output += text }, updateProgress: line => record.progress.push(line) })
      assert.equal(typeof hooks.then, 'undefined', 'JobSpec.run returns hooks synchronously')
      records.set(id, record)
      record.hooks = hooks
      record.done = hooks.done.then(outcome => { Object.assign(record, outcome); return outcome })
      return id
    },
    get(id, caller) { const record = records.get(id); if (!record || record.owner !== caller) throw new Error('owner denied'); return { id, kind: record.kind, status: record.status } },
    kill(id, caller, reason) { const record = records.get(id); this.get(id, caller); record.hooks.cancel(reason); record.status = 'stopping' },
    async wait(id, _timeout, caller) { const record = records.get(id); this.get(id, caller); await record.done; return this.get(id, caller) },
  }
  const services = {
    agents: { get: id => agents.get(id) }, subprocess, jobs,
    sandboxPolicy: { resolve({ session }) { assert.equal(session, agent.session); policyReads.push(fake.mode); return { mode: fake.mode, workspaceRoot: options.policyRoot ?? cwd, additionalWritableRoots: [] } } },
    sandbox: { async confine(argv, policy, signal) {
      confinements.push({ argv, policy, signal })
      if (options.confine) return options.confine(argv, policy, signal, fake)
      return { argv: ['sandbox-runner', '--', ...argv], enforcement: 'partial', denialSignatures: ['access denied'], runnerFailureRules: [{ allowedExitCodes: [73], fatalSignatures: ['runner failed'] }] }
    } },
  }
  fake.services = services
  fake.ctx = { get: key => options.freshProxy && services[key] ? new Proxy(services[key], {}) : services[key] }
  fake.run = async (patch = {}, extraRequest = {}, runtime = {}) => {
    const progress = []
    let output = ANDROID_FILE_POLICY_NOTICE + '\n'
    try {
      const result = await executeAndroidTask(fake.ctx, { ...fake.task, ...patch }, { ...request, ...extraRequest }, {
        ...runtime, onStage: stage => { progress.push(stage); runtime.onStage?.(stage) },
        onResult: result => { output += result.output + '\n[file policy: ' + result.sandbox.mode + ', enforcement: ' + result.sandbox.enforcement + ']\n'; runtime.onResult?.(result) },
      })
      return { ...result, progress, output }
    } catch (error) { return { status: 'failed', stage: error.stage, error: androidRunError(error), progress, output } }
  }
  return fake
}

