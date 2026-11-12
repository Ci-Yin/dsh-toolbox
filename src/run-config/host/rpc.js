import {
  TASK_RUNNER_ENDPOINTS,
  taskRunnerEndpointName,
  taskRunnerRoutePath,
} from '../shared/contract.js'
import { serveEnvelope, ok } from './envelope.js'
import { runCommandTask } from './command.js'
import { setApprovalLocale } from './locale.js'
import { TASK_SCOPES, TASK_TYPES } from './tasks.js'

/** Register exact Connection routes; caller owns and awaits every disposer. */
export async function registerTaskRunnerRpc(ctx, store, runtime, withOperation = (run) => run()) {
  const disposers = []
  try {
    for (const endpoint of TASK_RUNNER_ENDPOINTS) {
      disposers.push(ctx.connection.fetch.register({
        path: taskRunnerRoutePath(endpoint),
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: (request) => serveEnvelope(request, taskRunnerEndpointName(endpoint),
          (payload) => withOperation(() => dispatch(ctx, store, endpoint, payload, runtime))),
      }))
    }
  } catch (error) {
    await Promise.allSettled(disposers.splice(0).reverse().map((dispose) => Promise.resolve().then(dispose)))
    throw error
  }
  return async () => {
    const results = await Promise.allSettled(disposers.splice(0).reverse().map((dispose) => Promise.resolve().then(dispose)))
    const errors = results.filter((result) => result.status === 'rejected').map((result) => result.reason)
    if (errors.length) throw new AggregateError(errors, 'run-config routes cleanup failed')
  }
}

async function dispatch(
  ctx,
  store,
  endpoint,
  payload,
  runtime,
) {
  switch (endpoint) {
    case 'client/locale': {
      // The browser reports its active UI locale so the approval gate can
      // render its reason in the user's language.
      const input = requireObject(payload)
      const locale = input.locale
      if (typeof locale !== 'string') throw new Error('client/locale requires locale')
      setApprovalLocale(locale)
      return ok({})
    }
    case 'tasks/list':
      return ok({ tasks: store.list() })
    case 'tasks/create': {
      const input = requireObject(payload)
      requireString(input, 'name', 'create requires name')
      // Enum-checked, not cast: a `as 'llm' | 'command'` assertion is compile-time
      // only, and an out-of-set value reaches the medium as-is (the storage layer
      // validates records only when it opens the domain).
      const type = requireEnum(input, 'type', TASK_TYPES, 'create type')
      const scope = requireEnum(input, 'scope', TASK_SCOPES, 'create scope')
      return ok({
        task: await store.create({
          name: input.name,
          type,
          scope,
          // Every optional TaskCreateInput field is listed by hand here, and a
          // forgotten one is dropped silently.
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.workspacePath !== undefined
            ? { workspacePath: input.workspacePath }
            : {}),
          ...(input.llmPrompt !== undefined ? { llmPrompt: input.llmPrompt } : {}),
          ...(input.autoSend !== undefined ? { autoSend: input.autoSend } : {}),
          ...(input.command !== undefined ? { command: input.command } : {}),
          ...(input.notifyLlm !== undefined ? { notifyLlm: input.notifyLlm } : {}),
        }),
      })
    }
    case 'tasks/update': {
      const input = requireObject(payload)
      const id = requireString(input, 'id', 'update requires id')
      const patch = stripUndefined(input.patch)
      // The two shape-deciding fields get the same runtime whitelist as create;
      // the rest of the patch is merged by TaskStore.update, which re-validates
      // the merged record.
      requireOptionalEnum(patch, 'type', TASK_TYPES, 'update patch type')
      requireOptionalEnum(patch, 'scope', TASK_SCOPES, 'update patch scope')
      return ok({
        task: await store.update(id, patch),
      })
    }
    case 'tasks/delete': {
      const input = requireObject(payload)
      const id = requireString(input, 'id', 'delete requires id')
      return ok({ deleted: await store.delete(id) })
    }
    case 'tasks/duplicate': {
      const input = requireObject(payload)
      const id = requireString(input, 'id', 'duplicate requires id')
      return ok({ task: await store.duplicate(id) })
    }
    case 'tasks/reorder': {
      const input = requireObject(payload)
      const ids = input.ids
      if (!Array.isArray(ids) || ids.some((candidate) => typeof candidate !== 'string')) {
        throw new Error('reorder requires an array of task ids')
      }
      await store.reorder(ids)
      return ok({})
    }
    case 'tasks/run': {
      // COMMAND tasks only (see the endpoint comment in shared/wire.ts): an LLM
      // configuration never reaches this route, its run happens in the browser.
      const input = requireObject(payload)
      const id = requireString(input, 'id', 'run requires a task id')
      const sessionId = requireString(input, 'sessionId', 'run requires sessionId')
      const task = store.get(id)
      if (task === undefined) throw new Error(`task ${id} not found`)
      if (task.type !== 'command') throw new Error(`task ${id} is not a command task`)
      const agent = ctx.agents.get(sessionId)
      if (agent === undefined) throw new Error(`no live agent for session ${sessionId}`)
      // Session workspace first (matches the official bash tool's cwd and
      // sandbox root); the task's bound workspace is only the fallback for
      // sessions without a cwd (e.g. the new-session hero page).
      const cwd =
        agent.session.header.cwd ?? (task.scope === 'workspace' ? task.workspacePath : undefined)
      if (cwd === undefined) throw new Error('no working directory for the command task')
      const jobId = runCommandTask(ctx, task, agent, cwd, runtime)
      return ok({ jobId })
    }
    default:
      throw new Error(`unknown endpoint ${endpoint}`)
  }
}

/** Require a JSON object payload. */
function requireObject(payload) {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new Error('payload must be a JSON object')
  }
  return payload
}

/** Require a non-empty string field on a payload object. */
function requireString(input, field, message) {
  const value = input[field]
  if (typeof value !== 'string' || value.length === 0) throw new Error(message)
  return value
}

/** Require a string field to be one of `allowed` (the closed value set). */
function requireEnum(
  input,
  field,
  allowed,
  label,
) {
  const value = input[field]
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new Error(`${label} must be one of ${allowed.join(', ')}`)
  }
  return value
}

/** Validate an OPTIONAL enum field of a partial patch, when the caller sent it. */
function requireOptionalEnum(
  input,
  field,
  allowed,
  label,
) {
  if (input[field] === undefined) return
  requireEnum(input, field, allowed, label)
}

/** Drop `undefined` entries from a partial patch (JSON has no undefined). */
function stripUndefined(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const out = {}
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) out[key] = entry
  }
  return out
}
