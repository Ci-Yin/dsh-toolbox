/** Local Android execution: explicit subprocess requests and fail-closed session policy. */
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { readProjectSdkRoot } from './sdk.js'

export const ANDROID_OUTPUT_BYTES = 256 * 1024
export const ANDROID_TIMEOUT_MS = 10 * 60 * 1000
export const ANDROID_COMMAND_TIMEOUT_MS = 15000
export const ANDROID_MUTATION_TIMEOUT_MS = 30000
export const ANDROID_BUILD_TIMEOUT_MS = 120000
export const ANDROID_FILE_POLICY_NOTICE = 'File sandbox policy does not isolate or authorize ADB device effects; commands target only the selected serial.'

export function contextService(ctx, name) {
  return typeof ctx?.get === 'function' ? ctx.get(name) : ctx?.[name]
}

export function androidError(message, code = 'android-run-failed') {
  return Object.assign(new Error(message), { code })
}

export function getAndroidCapabilities(ctx) {
  const subprocess = contextService(ctx, 'subprocess')
  const sandbox = contextService(ctx, 'sandbox')
  const policy = contextService(ctx, 'sandboxPolicy')
  const agents = contextService(ctx, 'agents')
  const jobs = contextService(ctx, 'jobs')
  const devices = typeof subprocess?.resolveExecutable === 'function' && typeof subprocess?.spawn === 'function'
    && typeof sandbox?.confine === 'function' && typeof policy?.resolve === 'function' && typeof agents?.get === 'function'
  return { devices, run: devices && ['start', 'get', 'kill', 'wait'].every(key => typeof jobs?.[key] === 'function') }
}

export function requireAndroidAgent(ctx, sessionId) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) throw androidError('Android execution requires sessionId', 'android-session-required')
  const agent = contextService(ctx, 'agents')?.get(sessionId)
  if (!agent || agent.id !== sessionId || !agent.session) throw androidError('Android execution requires a live session agent', 'android-session-unavailable')
  return agent
}

function samePath(left, right) {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

export function pathWithin(root, candidate) {
  const relative = path.relative(root, candidate)
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))
}

export async function createAndroidExecution(ctx, { sessionId, signal, deviceSerial, workspacePath } = {}, runtime = {}, task) {
  if (!getAndroidCapabilities(ctx).devices) throw androidError('Android subprocess or sandbox services unavailable', 'android-unavailable')
  const agent = requireAndroidAgent(ctx, sessionId)
  const originalCwd = agent.session.header?.cwd
  if (typeof originalCwd !== 'string' || !path.isAbsolute(originalCwd)) throw androidError('Android session requires an absolute cwd', 'android-invalid-cwd')
  const cwd = await fs.realpath(originalCwd)
  if (!(await fs.stat(cwd)).isDirectory()) throw androidError('Android session cwd is not a directory', 'android-invalid-cwd')
  if (workspacePath !== undefined && (typeof workspacePath !== 'string' || !path.isAbsolute(workspacePath)
    || !samePath(await fs.realpath(workspacePath), cwd))) {
    throw androidError('Android discovery workspace must match the current session cwd', 'android-workspace-mismatch')
  }
  if (task?.scope === 'workspace') {
    if (typeof task.workspacePath !== 'string' || !path.isAbsolute(task.workspacePath)
      || !samePath(await fs.realpath(task.workspacePath), cwd)) throw androidError('Android task workspace must match the owning session cwd', 'android-workspace-mismatch')
  }
  signal?.throwIfAborted()
  return {
    ctx, agent, sessionId, cwd, signal,
    subprocess: contextService(ctx, 'subprocess'),
    sandbox: contextService(ctx, 'sandbox'),
    policyService: contextService(ctx, 'sandboxPolicy'),
    platform: runtime.platform ?? process.platform,
    // Do not copy ambient credentials into explicit subprocess overrides.
    env: deviceSerial ? { ANDROID_SERIAL: deviceSerial } : {},
    onResult: runtime.onResult,
    commandTimeoutMs: runtime.androidCommandTimeoutMs ?? ANDROID_COMMAND_TIMEOUT_MS,
  }
}

/** Only for fixed devices -l discovery after the RPC verified a registered workspace. */
export async function createAndroidDiscoveryExecution(ctx, { workspacePath, signal } = {}, runtime = {}) {
  if (!getAndroidCapabilities(ctx).devices) throw androidError('Android subprocess or sandbox services unavailable', 'android-unavailable')
  if (typeof workspacePath !== 'string' || !path.isAbsolute(workspacePath)) throw androidError('Android discovery requires sessionId or an explicit registered workspacePath', 'android-workspace-required')
  const cwd = await fs.realpath(workspacePath)
  if (!(await fs.stat(cwd)).isDirectory()) throw androidError('Android discovery workspace is not a directory', 'android-invalid-cwd')
  signal?.throwIfAborted()
  return {
    ctx, cwd, signal, discoveryOnly: true,
    subprocess: contextService(ctx, 'subprocess'), sandbox: contextService(ctx, 'sandbox'),
    policyService: contextService(ctx, 'sandboxPolicy'), platform: runtime.platform ?? process.platform,
    env: {}, onResult: runtime.onResult,
  }
}

async function currentPolicy(execution) {
  const { ctx, sessionId, agent, cwd, policyService, signal } = execution
  signal?.throwIfAborted()
  if (execution.discoveryOnly) {
    const policy = await policyService.resolve({})
    if (!policy || !['read-only', 'workspace-write', 'danger-full-access'].includes(policy.mode)) throw androidError('Android discovery requires deployment policy', 'android-invalid-policy')
    if (!(await fs.stat(cwd)).isDirectory() || !samePath(await fs.realpath(cwd), cwd)) throw androidError('Android discovery workspace changed', 'android-invalid-cwd')
    // This explicit, route-validated workspace is never a host/root cwd fallback.
    const { sessionId: ignoredSession, ...deployment } = policy
    return { ...deployment, workspaceRoot: cwd }
  }
  if (requireAndroidAgent(ctx, sessionId) !== agent) throw androidError('Android owning agent changed', 'android-session-unavailable')
  const sessionCwd = agent.session.header?.cwd
  if (typeof sessionCwd !== 'string' || !path.isAbsolute(sessionCwd) || !samePath(await fs.realpath(sessionCwd), cwd)) {
    throw androidError('Android session cwd changed during execution', 'android-invalid-cwd')
  }
  const policy = await policyService.resolve({ session: agent.session })
  if (!policy || !['read-only', 'workspace-write', 'danger-full-access'].includes(policy.mode)
    || typeof policy.workspaceRoot !== 'string' || !path.isAbsolute(policy.workspaceRoot)
    || !samePath(await fs.realpath(policy.workspaceRoot), cwd)) {
    throw androidError('Android requires current session policy rooted at session cwd', 'android-invalid-policy')
  }
  return { ...policy, sessionId }
}

function validateArgv(argv) {
  if (!Array.isArray(argv) || !argv.length || argv.some(value => typeof value !== 'string' || !value || value.includes('\0'))) {
    throw androidError('Android argv must contain nonempty strings')
  }
}

function sandboxFacts(policy, prepared, outcome, stderr) {
  if (!prepared) return { mode: policy.mode, denied: false }
  const failed = outcome.exitCode !== 0 && outcome.exitCode !== null
  const lines = stderr.split(/\r?\n/)
  const runnerFailed = failed && (prepared.runnerFailureRules ?? []).some(rule => {
    if (rule.allowedExitCodes && !rule.allowedExitCodes.includes(outcome.exitCode)) return false
    const info = (rule.informationalLines ?? []).map(line => line.toLowerCase())
    return lines.some(line => !info.includes(line.toLowerCase()) && (rule.fatalSignatures ?? []).some(signature => signature.trim() && line.toLowerCase().includes(signature.toLowerCase())))
  })
  return {
    mode: policy.mode,
    enforcement: prepared.enforcement,
    denied: failed && !runnerFailed && (prepared.denialSignatures ?? []).some(signature => stderr.toLowerCase().includes(signature.toLowerCase())),
    ...(runnerFailed ? { runnerFailed: true } : {}),
  }
}

/** No run(), shell fallback, arity guessing, or invented process result fields. */
async function withAndroidDeadline(execution, options, work) {
  const timeoutMs = options.timeoutMs ?? execution.commandTimeoutMs ?? ANDROID_COMMAND_TIMEOUT_MS
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > ANDROID_BUILD_TIMEOUT_MS) throw androidError('Invalid Android command deadline')
  const controller = new AbortController()
  const parent = options.detached ? undefined : execution.signal
  const abort = () => controller.abort(parent.reason)
  if (parent?.aborted) abort()
  else parent?.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(() => controller.abort(androidError('Android command deadline exceeded', 'android-command-timeout')), timeoutMs)
  try {
    return await work({ ...execution, signal: controller.signal })
  } finally {
    clearTimeout(timer)
    parent?.removeEventListener('abort', abort)
  }
}

export async function executeAndroidArgv(execution, argv, options = {}) {
  return withAndroidDeadline(execution, options, bounded => executeBoundedAndroidArgv(bounded, argv, options))
}

async function executeBoundedAndroidArgv(execution, argv, options) {
  validateArgv(argv)
  if (execution.discoveryOnly && (argv.length !== 3 || argv[1] !== 'devices' || argv[2] !== '-l')) throw androidError('Session-free execution is restricted to adb devices -l')
  const { subprocess, sandbox, cwd, env, signal } = execution
  const policy = await currentPolicy(execution)
  const executable = await subprocess.resolveExecutable(argv[0], env, signal)
  if (!path.isAbsolute(executable)) throw androidError('Subprocess resolved a non-absolute executable')
  // A prepared target never follows a PATH change or a resolver redirect.
  if (path.isAbsolute(argv[0]) && !samePath(executable, argv[0])) throw androidError('Android executable changed after target preparation', 'android-target-changed')
  let launch = [executable, ...argv.slice(1)]
  let prepared
  // This is an explicit policy mode, never recovery from a confinement failure.
  if (policy.mode !== 'danger-full-access') {
    prepared = await sandbox.confine(launch, policy, signal)
    validateArgv(prepared?.argv)
    if (!['full', 'partial'].includes(prepared.enforcement)) throw androidError('Sandbox did not report enforcement', 'android-invalid-policy')
    const runner = await subprocess.resolveExecutable(prepared.argv[0], env, signal)
    if (!path.isAbsolute(runner)) throw androidError('Sandbox runner must resolve to an absolute executable')
    launch = [runner, ...prepared.argv.slice(1)]
  }
  signal?.throwIfAborted()
  await execution.beforeCommand?.()
  await options.beforeSpawn?.()
  // Hooks may await and change ownership, cwd or policy. Nothing asynchronous may
  // intervene between this final check and spawn under the prepared confinement.
  const latest = await currentPolicy(execution)
  if (latest.mode !== policy.mode || JSON.stringify(latest.additionalWritableRoots ?? []) !== JSON.stringify(policy.additionalWritableRoots ?? [])) throw androidError('Android session policy changed during command preparation', 'android-invalid-policy')
  signal?.throwIfAborted()
  // A synchronous stop fence must also run after the awaited final policy read.
  options.checkBeforeSpawn?.()
  const handle = subprocess.spawn({
    argv: launch, cwd, env, signal,
    stdio: { stdin: 'ignore', stdout: { maxBytes: ANDROID_OUTPUT_BYTES }, stderr: { maxBytes: ANDROID_OUTPUT_BYTES } },
    graceMs: 3000,
  })
  options.onSpawn?.()
  let outcome
  try {
    outcome = await handle.done
    // End any descendants created by this invocation (e.g. a new Gradle daemon)
    // before releasing its managed range; never wait forever on a detached child.
    handle.terminate()
    await handle.waitForExit()
  } catch (error) {
    handle.terminate()
    try { await handle.waitForExit() } catch (cleanupError) { error.cleanupError = String(cleanupError) }
    throw error
  }
  const stdout = handle.collected.stdout.readFrom(0)
  const stderr = handle.collected.stderr.readFrom(0)
  if (!(Number.isInteger(outcome?.exitCode) || outcome?.exitCode === null) || !(typeof outcome?.signal === 'string' || outcome?.signal === null)) {
    throw androidError('Subprocess returned an invalid outcome')
  }
  const result = {
    exitCode: outcome.exitCode, signal: outcome.signal,
    stdout: stdout.text, stderr: stderr.text,
    output: [stdout.text, stderr.text].filter(Boolean).join('\n'),
    truncated: !!(stdout.lossy || stderr.lossy),
    sandbox: sandboxFacts(policy, prepared, outcome, stderr.text),
  }
  execution.onResult?.(result)
  signal?.throwIfAborted()
  await currentPolicy(execution)
  return result
}

export function requireSuccessful(result, label) {
  if (result.exitCode !== 0 || result.signal !== null || result.sandbox?.denied || result.sandbox?.runnerFailed) {
    const error = androidError(label + ' failed (exit code: ' + result.exitCode + ', signal: ' + result.signal + ')', result.sandbox?.runnerFailed ? 'SANDBOX_UNAVAILABLE' : 'android-run-failed')
    error.result = result
    throw error
  }
  return result
}

export async function resolveAndroidTool(execution, name, configured) {
  return withAndroidDeadline(execution, {}, bounded => resolveBoundedAndroidTool(bounded, name, configured))
}

async function resolveBoundedAndroidTool(execution, name, configured) {
  if (!['adb', 'aapt'].includes(name)) throw androidError('Unsupported Android SDK tool')
  const suffix = execution.platform === 'win32' ? '.exe' : ''
  async function * candidates() {
    if (configured !== undefined) {
      if (typeof configured !== 'string' || !configured.trim() || /[\0\r\n]/.test(configured)) throw androidError('Invalid Android tool path')
      if (!path.isAbsolute(configured) && /[\/\\]/.test(configured)) throw androidError('Android tool path must be absolute or a bare executable name')
      yield configured
      return
    }
    // Try the host's scrubbed PATH before inspecting any optional SDK roots.
    yield name + suffix
    const projectSdk = await readProjectSdkRoot(execution.cwd, execution.signal)
    for (const root of [...new Set([projectSdk, process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT].filter(value => value && path.isAbsolute(value)))]) {
      execution.signal?.throwIfAborted()
      if (name === 'adb') yield path.join(root, 'platform-tools', name + suffix)
      else {
        let versions = []
        try { versions = await fs.readdir(path.join(root, 'build-tools'), { withFileTypes: true }) } catch (error) { if (error.code !== 'ENOENT') throw error }
        const stable = value => /^\d+(?:\.\d+)*$/.test(value)
        for (const version of versions.filter(entry => entry.isDirectory()).map(entry => entry.name).sort((a, b) => Number(stable(b)) - Number(stable(a)) || b.localeCompare(a, undefined, { numeric: true }))) {
          yield path.join(root, 'build-tools', version, name + suffix)
        }
      }
    }
  }
  for await (const command of candidates()) {
    try {
      execution.signal?.throwIfAborted()
      const resolved = await execution.subprocess.resolveExecutable(command, execution.env, execution.signal)
      if (!path.isAbsolute(resolved) || /\.(?:bat|cmd)$/i.test(resolved)) throw androidError('Android SDK tool must be a native executable')
      return resolved
    } catch (error) {
      execution.signal?.throwIfAborted()
      if (configured !== undefined || (error.name !== 'SubprocessExecutableNotFoundError' && error.code !== 'ENOENT')) throw error
    }
  }
  throw androidError(name + ' unavailable; set its existing executable path in Advanced tool paths, or set sdk.dir in the workspace local.properties. PATH, project SDK and ANDROID_HOME/ANDROID_SDK_ROOT were checked; nothing is installed automatically', 'android-tool-unavailable')
}

/** Restrict APK/wrapper reads to the physical session workspace, including symlinks. */
export async function androidWorkspaceFile(execution, value, { mustExist = true } = {}) {
  if (typeof value !== 'string' || !value.trim() || /[\0\r\n*?]/.test(value)) throw androidError('Invalid Android workspace file path')
  const candidate = path.resolve(execution.cwd, value)
  if (!pathWithin(execution.cwd, candidate) || (process.platform === 'win32' && candidate.slice(2).includes(':'))) {
    throw androidError('Android file path must remain inside the session workspace', 'android-path-outside-workspace')
  }
  let ancestor = candidate
  while (true) {
    try {
      const physical = await fs.realpath(ancestor)
      if (!pathWithin(execution.cwd, physical)) throw androidError('Android file symlink escapes the session workspace', 'android-path-outside-workspace')
      if (ancestor === candidate) {
        if (!(await fs.stat(physical)).isFile()) throw androidError('Android path must identify one regular file')
        return physical
      }
      return candidate
    } catch (error) {
      if (error.code !== 'ENOENT' || mustExist) throw error
      const parent = path.dirname(ancestor)
      if (parent === ancestor) throw error
      ancestor = parent
    }
  }
}
