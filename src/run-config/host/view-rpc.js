/** Unified UI routes. Persisted IDs and legacy task-runner contracts remain separate. */
import { CONFIG_VIEW_ENDPOINTS, configViewEndpointName, configViewRoutePath } from '../shared/contract.js'
import { configGroupKey, parseConfigId } from '../shared/config-view.js'
import { ok, serveEnvelope } from './envelope.js'
import { service } from './ownership.js'
import { canonicalizeWorkspacePath } from './tasks.js'
import { runCommandTask } from './command.js'
import { isCommandRun } from './command-lifecycle.js'

function object(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Object.assign(new Error('Expected an object payload'), { code: 'bad-request' })
  return value
}
function required(value, key) {
  if (typeof value[key] !== 'string' || !value[key].trim()) throw Object.assign(new Error(key + ' is required'), { code: 'bad-request' })
  return value[key]
}
function unavailable(message) {
  return Object.assign(new Error(message), { code: 'unavailable' })
}

/** Resolve only an existing registry workspace for pre-session device discovery. */
export async function discoveryContext(ctx, input) {
  if (input.sessionId !== undefined) {
    const sessionId = required(input, 'sessionId')
    const agent = service(ctx, 'agents')?.get(sessionId)
    const originalCwd = agent?.session?.header?.cwd
    if (typeof originalCwd !== 'string' || !originalCwd) throw Object.assign(new Error('A live session workspace is required'), { code: 'workspace-required' })
    const actual = await canonicalizeWorkspacePath(originalCwd)
    const expected = input.workspacePath === undefined ? actual : await canonicalizeWorkspacePath(required(input, 'workspacePath'))
    if (configGroupKey({ scope: 'workspace', workspacePath: actual }) !== configGroupKey({ scope: 'workspace', workspacePath: expected })
      || service(ctx, 'agents')?.get(sessionId)?.session?.header?.cwd !== originalCwd) {
      throw Object.assign(new Error('Session workspace changed; refresh devices in the current workspace'), { code: 'android-workspace-mismatch' })
    }
    return { sessionId, workspacePath: actual }
  }
  const requested = await canonicalizeWorkspacePath(required(input, 'workspacePath'))
  const registry = service(ctx, 'workspaceRegistry')
  if (typeof registry?.list !== 'function') throw unavailable('Workspace registry is unavailable')
  const rows = await registry.list()
  for (const row of rows) {
    const value = Array.isArray(row) ? row[1] : row
    if (typeof value?.path !== 'string') continue
    const candidate = await canonicalizeWorkspacePath(value.path)
    if (configGroupKey({ scope: 'workspace', workspacePath: candidate }) === configGroupKey({ scope: 'workspace', workspacePath: requested })) {
      return { workspacePath: candidate }
    }
  }
  throw Object.assign(new Error('Select a registered workspace before discovering devices'), { code: 'workspace-required' })
}

export async function registerConfigViewRpc(ctx, repository, runtime, withOperation = run => run(), { capabilities = () => ({}) } = {}) {
  const disposers = []
  const commandRequests = new Map()
  const dispatch = async (endpoint, payload) => {
    const input = object(payload)
    switch (endpoint) {
      case 'configs/list': return ok(await repository.list())
      case 'configs/create': return ok({ task: await repository.create(input) })
      case 'configs/update': return ok({ task: await repository.update(required(input, 'id'), object(input.patch), { expectedUpdatedAt: input.expectedUpdatedAt }) })
      case 'configs/delete': return ok({ deleted: Boolean(await repository.delete(required(input, 'id'))) })
      case 'configs/duplicate': return ok({ task: await repository.duplicate(required(input, 'id')) })
      case 'configs/reorder': {
        const result = await repository.reorder(input)
        return ok({ revision: result.revision })
      }
      case 'configs/devices': {
        if (!capabilities().androidDevices || typeof runtime.discoverAndroidDevices !== 'function') throw unavailable('Android device discovery is unavailable')
        const context = await discoveryContext(ctx, input)
        if (input.adbPath !== undefined && typeof input.adbPath !== 'string') throw new Error('adbPath must be a string')
        return ok({ devices: await runtime.discoverAndroidDevices(ctx, { ...context, adbPath: input.adbPath }) })
      }
      case 'configs/run': {
        const sessionId = required(input, 'sessionId')
        const id = required(input, 'id')
        const requestId = required(input, 'requestId')
        if (requestId.length > 200) throw new Error('requestId is too long')
        const identity = parseConfigId(id)
        if (identity.source === 'android') {
          if (!capabilities().androidLifecycle || typeof runtime.startAndroidJob !== 'function') throw unavailable('Android app lifecycle execution is unavailable; reload the host')
          const request = { id, sessionId, deviceSerial: required(input, 'deviceSerial'), requestId,
            ...(input.expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt: input.expectedUpdatedAt }) }
          // The ledger MUST look up receipts before this resolver reads current records.
          const started = await runtime.startAndroidJob(ctx, () => repository.get(id), request, runtime)
          return ok(started.run ?? started)
        }
        if (runtime.commandJobLedger && typeof runtime.startCommandRun === 'function') {
          return ok(await runtime.startCommandRun(ctx, () => repository.get(id), {
            id, sessionId, requestId,
            ...(input.expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt: input.expectedUpdatedAt }),
          }, { ...runtime, commandCanStart: () => capabilities().commandLifecycle === true }))
        }
        const task = await repository.get(id)
        if (!task) throw Object.assign(new Error('Configuration no longer exists'), { code: 'not-found' })
        if (task.type === 'llm') throw new Error('LLM configurations run through the session composer')
        if (task.type !== 'command') throw new Error('Unsupported configuration type')
        if (!capabilities().command) throw unavailable('Command execution is unavailable')
        const agent = service(ctx, 'agents')?.get(sessionId)
        const cwd = agent?.session?.header?.cwd
        if (!agent || !cwd) throw new Error('A live session workspace is required')
        if (task.scope === 'workspace' && configGroupKey(task) !== configGroupKey({ scope: 'workspace', workspacePath: await canonicalizeWorkspacePath(cwd) })) throw new Error('Configuration belongs to another workspace')
        const key = JSON.stringify([sessionId, requestId])
        const existing = commandRequests.get(key)
        if (existing) {
          if (existing.id !== id) throw new Error('requestId already belongs to another configuration')
          return ok({ jobId: existing.jobId })
        }
        if (commandRequests.size >= 2048) throw unavailable('Command request ledger is full; reload the plugin after jobs finish')
        const jobId = runCommandTask(ctx, task, agent, cwd, runtime)
        commandRequests.set(key, { id, jobId })
        return ok({ jobId })
      }
      case 'configs/job': {
        if (isCommandRun(input, runtime)) {
          if (typeof runtime.getCommandRun !== 'function') throw unavailable('Command tracking is unavailable')
          const identity = input.runId !== undefined ? { runId: required(input, 'runId') } : { jobId: required(input, 'jobId') }
          return ok(await runtime.getCommandRun(ctx, { sessionId: required(input, 'sessionId'), ...identity }, runtime))
        }
        if (typeof runtime.getAndroidJob !== 'function') throw unavailable('Android job tracking is unavailable')
        const identity = input.runId !== undefined ? { runId: required(input, 'runId') } : { jobId: required(input, 'jobId') }
        return ok(await runtime.getAndroidJob(ctx, { sessionId: required(input, 'sessionId'), ...identity }, runtime))
      }
      case 'configs/stop': {
        if (isCommandRun(input, runtime)) {
          if (typeof runtime.stopCommandRun !== 'function') throw unavailable('Command stopping is unavailable')
          return ok(await runtime.stopCommandRun(ctx, { sessionId: required(input, 'sessionId'), runId: required(input, 'runId'), requestId: required(input, 'requestId') }, runtime))
        }
        if (typeof runtime.stopAndroidRun !== 'function') throw unavailable('Android app stopping is unavailable')
        return ok(await runtime.stopAndroidRun(ctx, { sessionId: required(input, 'sessionId'), runId: required(input, 'runId'), requestId: required(input, 'requestId') }, runtime))
      }
      case 'configs/rerun': {
        if (isCommandRun(input, runtime)) {
          if (!capabilities().commandLifecycle || typeof runtime.rerunCommandRun !== 'function') throw unavailable('Command rerun is unavailable')
          return ok(await runtime.rerunCommandRun(ctx, {
            sessionId: required(input, 'sessionId'), runId: required(input, 'runId'), requestId: required(input, 'requestId'),
            ...(input.expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt: input.expectedUpdatedAt }),
          }, { ...runtime, commandCanStart: () => capabilities().commandLifecycle === true, resolveConfig: id => repository.get(id) }))
        }
        if (!capabilities().androidLifecycle || typeof runtime.rerunAndroidRun !== 'function') throw unavailable('Android app rerun is unavailable')
        return ok(await runtime.rerunAndroidRun(ctx, {
          sessionId: required(input, 'sessionId'), runId: required(input, 'runId'), requestId: required(input, 'requestId'),
          ...(input.expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt: input.expectedUpdatedAt }),
        }, { ...runtime, resolveConfig: id => repository.get(id) }))
      }
      case 'configs/runs': {
        const sessionId = required(input, 'sessionId')
        const lists = []
        if (typeof runtime.listAndroidRuns === 'function') lists.push(await runtime.listAndroidRuns(ctx, { sessionId }, runtime))
        if (runtime.commandJobLedger && typeof runtime.listCommandRuns === 'function') lists.push(await runtime.listCommandRuns(ctx, { sessionId }, runtime))
        if (!lists.length) throw unavailable('Run state recovery is unavailable')
        return ok({ runs: lists.flatMap(result => result.runs) })
      }
      case 'configs/cancel': {
        if (isCommandRun(input, runtime)) {
          if (typeof runtime.cancelCommandRun !== 'function') throw unavailable('Command cancellation is unavailable')
          const identity = input.runId !== undefined ? { runId: required(input, 'runId') } : { jobId: required(input, 'jobId') }
          return ok(await runtime.cancelCommandRun(ctx, {
            sessionId: required(input, 'sessionId'), ...identity,
            ...(input.requestId === undefined ? {} : { requestId: required(input, 'requestId') }),
          }, runtime))
        }
        if (typeof runtime.cancelAndroidJob !== 'function') throw unavailable('Android job cancellation is unavailable')
        const identity = input.runId !== undefined ? { runId: required(input, 'runId') } : { jobId: required(input, 'jobId') }
        return ok(await runtime.cancelAndroidJob(ctx, {
          sessionId: required(input, 'sessionId'), ...identity,
          ...(input.requestId === undefined ? {} : { requestId: required(input, 'requestId') }),
        }, runtime))
      }
      default: throw new Error('Unknown unified configuration endpoint')
    }
  }
  try {
    const connection = service(ctx, 'connection')
    for (const endpoint of CONFIG_VIEW_ENDPOINTS) {
      disposers.push(connection.fetch.register({
        path: configViewRoutePath(endpoint), methods: ['POST'], requestBody: 'buffered',
        fetch: request => serveEnvelope(request, configViewEndpointName(endpoint), payload => withOperation(() => dispatch(endpoint, payload))),
      }))
    }
  } catch (error) {
    await Promise.allSettled(disposers.splice(0).reverse().map(dispose => Promise.resolve().then(dispose)))
    throw error
  }
  return async () => {
    const results = await Promise.allSettled(disposers.splice(0).reverse().map(dispose => Promise.resolve().then(dispose)))
    const errors = results.filter(result => result.status === 'rejected').map(result => result.reason)
    if (errors.length) throw new AggregateError(errors, 'Unified configuration routes cleanup failed')
  }
}
