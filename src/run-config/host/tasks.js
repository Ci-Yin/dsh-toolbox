/**
 * Task model + persistent store for dsh-run-config.
 *
 * Tasks live in a `task_runner` storage domain (KV table `tasks` plus a
 * `global.taskOrder` array mirroring the workspace registry's
 * `global.workspaceIds` ordering scheme). The store is the single
 * authoritative CRUD surface shared by the RPC channel and the LLM tool.
 * @module @xiaoso/dsh-run-config/tasks
 */

import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import * as path from 'node:path'

import { z } from 'zod'

/** Every allowed `type` value: the runtime whitelist the write boundary enforces. */
export const TASK_TYPES = ['llm', 'command']

/** Every allowed `scope` value: the runtime whitelist the write boundary enforces. */
export const TASK_SCOPES = ['global', 'workspace']

/** Storage schema for one task record (zod — the storage domain layer's schema language). */
export const taskRecordSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  type: z.enum(TASK_TYPES),
  scope: z.enum(TASK_SCOPES),
  workspacePath: z.string().optional(),
  llmPrompt: z.string().optional(),
  autoSend: z.boolean().optional(),
  command: z.string().optional(),
  notifyLlm: z.boolean().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

/** The storage domain spec: one table plus the global order array. */
// Public DomainSpec shape; defineDomain is an identity/validation helper.
export const TASK_STORE_SPEC = {
  // Domain names allow only [a-z0-9_]; the settings namespace keeps the
  // kebab-case 'task-runner' spelling.
  name: 'task_runner',
  version: 1,
  global: {
    schema: z.object({ taskOrder: z.array(z.string()) }),
    initial: { taskOrder: [] },
  },
  tables: {
    tasks: { valueSchema: taskRecordSchema },
  },
}

/**
 * Whitelist one runtime string against a closed value set.
 *
 * `type` and `scope` decide a record's SHAPE, and the storage layer validates
 * records only when it OPENS the domain (`KvTable.put` never parses). A value
 * outside the whitelist would therefore be persisted as-is and make every
 * later `open` fail with `invalid-record` — which takes the whole plugin down
 * (`openTaskStore` is the first statement of `apply`), with no UI path able to
 * repair it. This check lives in {@link validateTaskInput}, the one function
 * both `create` and `update` pass through.
 * @param value - the untrusted runtime value.
 * @param allowed - the closed set of accepted values.
 * @param label - field name used in the rejection message.
 * @returns the value, narrowed to the whitelist.
 */
function requireOneOf(value, allowed, label) {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new Error(`${label} must be one of ${allowed.join(', ')}`)
  }
  return value
}

/** Keep the existing ISO field usable as a CAS token even within one millisecond. */
export function nextUpdatedAt(previous) {
  const before = Date.parse(previous)
  const now = Date.now()
  const next = Number.isFinite(before) ? Math.max(now, before + 1) : now
  return new Date(next).toISOString()
}

/** Validate and normalize a user-supplied task input into a plain record. */
export async function validateTaskInput(input) {
  const name = input.name.trim()
  if (name.length === 0) throw new Error('task name must not be empty')
  // Runtime-checked, not just typed: the tool, the RPC handlers and the store
  // all funnel through here, so this is where a bad value is rejected before it
  // can reach the medium (see requireOneOf).
  const type = requireOneOf(input.type, TASK_TYPES, 'task type')
  const scope = requireOneOf(input.scope, TASK_SCOPES, 'task scope')
  // llmPrompt / command are intentionally allowed to be empty here: the
  // dialog creates an editable draft (IDEA-style) and fills it later. The
  // run-time guards reject empty prompts (RunControl) and empty commands
  // (runCommandTask) so an unfinished draft can never execute.
  if (scope === 'workspace') {
    if (input.workspacePath === undefined || input.workspacePath.trim().length === 0) {
      throw new Error('workspace-scoped tasks require a workspacePath')
    }
  }
  const workspacePath =
    scope === 'workspace'
      ? await canonicalizeWorkspacePath(input.workspacePath)
      : undefined
  // A field belongs to one scope or type only, and this is the single place that
  // decides a record's shape (shared by create and update): dropping the fields
  // the new scope/type does not own keeps a `global` record from carrying a
  // `workspacePath` and a `command` record from carrying an `llmPrompt`.
  return {
    name,
    type,
    scope,
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(workspacePath !== undefined ? { workspacePath } : {}),
    ...(type === 'llm' && input.llmPrompt !== undefined ? { llmPrompt: input.llmPrompt } : {}),
    ...(type === 'llm' && input.autoSend !== undefined ? { autoSend: input.autoSend } : {}),
    ...(type === 'command' && input.command !== undefined ? { command: input.command } : {}),
    ...(type === 'command' && input.notifyLlm !== undefined ? { notifyLlm: input.notifyLlm } : {}),
  }
}

/**
 * Canonicalize a workspace directory path: `fs.realpath` wins (resolves
 * symlinks, case, and separator form); on failure (path does not exist yet)
 * fall back to a resolved absolute path. Mirrors the plan's rule that
 * `workspacePath` is a canonical path, never an id.
 */
export async function canonicalizeWorkspacePath(input) {
  try {
    return await realpath(input)
  } catch {
    return path.resolve(input)
  }
}

/**
 * Open an exclusively owned task store. Its caller awaits store.close() on
 * disable, rollback or fiber disposal.
 * @param ctx - plugin context (requires `storageDomain`).
 */
export async function openTaskStore(ctx) {
  if (ctx.storageDomain.get('task_runner') !== undefined) {
    throw Object.assign(new Error('task_runner is already owned'), { code: 'already-open' })
  }
  // open() also reserves pending opens and rejects with DomainError already-open.
  // Never borrow get()'s handle and never close one we did not acquire ourselves.
  const domain = await ctx.storageDomain.open(TASK_STORE_SPEC)
  try {
    return new TaskStore(domain)
  } catch (error) {
    await domain.close()
    throw error
  }
}

/** Pure ordering: records in persisted order, unknown ids appended in insertion order. */
export function orderTasks(
  records,
  order,
) {
  const byId = new Map()
  for (const entry of records) {
    if (Array.isArray(entry)) byId.set(entry[0], entry[1])
    else byId.set(entry.id, entry)
  }
  const ordered = []
  for (const id of order) {
    const record = byId.get(id)
    if (record !== undefined) {
      ordered.push(record)
      byId.delete(id)
    }
  }
  for (const record of byId.values()) ordered.push(record)
  return ordered
}

/** Task CRUD over the storage domain. */
export class TaskStore {
  constructor(domain) {
    this.domain = domain
    this.table = domain.table('tasks')
    this.global = domain.global
    this.pending = Promise.resolve()
    this.closed = false
    // Serialize all durable mutations, including order read-modify-write.
    for (const name of ['create', 'update', 'delete', 'duplicate', 'reorder']) {
      const operation = this[name].bind(this)
      this[name] = (...args) => {
        if (this.closed) return Promise.reject(new Error('task store is closed'))
        const next = this.pending.then(() => operation(...args))
        this.pending = next.catch(() => {})
        return next
      }
    }
  }

  async close() {
    this.closed = true
    await this.pending
    if (!this.closePromise) this.closePromise = Promise.resolve().then(() => this.domain.close()).catch(error => { this.closePromise = undefined; throw error })
    return this.closePromise
  }

  /** All tasks in persisted display order (unknown ids appended in insertion order). */
  list() {
    return orderTasks(this.table.entries(), this.global.get().taskOrder)
  }

  get(id) {
    return this.table.get(id)
  }

  async create(input) {
    const normalized = await validateTaskInput(input)
    const now = new Date().toISOString()
    const record = {
      id: randomUUID(),
      ...normalized,
      createdAt: now,
      updatedAt: now,
    }
    // Defense in depth on the durable boundary: `validateTaskInput` above is the
    // intended gate, but the storage layer parses a record only when it OPENS
    // the domain, so anything that slipped through would be written and brick
    // the next open. This is the same schema `open` enforces, checked before the
    // put instead of a restart later.
    taskRecordSchema.parse(record)
    await this.table.put(record.id, record)
    await this.appendOrder(record.id)
    return record
  }

  async update(id, patch) {
    const current = this.table.get(id)
    if (current === undefined) throw new Error(`task ${id} not found`)
    const merged = {
      name: patch.name ?? current.name,
      type: patch.type ?? current.type,
      scope: patch.scope ?? current.scope,
      description: patch.description !== undefined ? patch.description : current.description,
      workspacePath:
        patch.workspacePath !== undefined ? patch.workspacePath : current.workspacePath,
      llmPrompt: patch.llmPrompt !== undefined ? patch.llmPrompt : current.llmPrompt,
      autoSend: patch.autoSend !== undefined ? patch.autoSend : current.autoSend,
      command: patch.command !== undefined ? patch.command : current.command,
      notifyLlm: patch.notifyLlm !== undefined ? patch.notifyLlm : current.notifyLlm,
    }
    const normalized = await validateTaskInput(merged)
    // `normalized` already holds the whole shape a record may have — the fields
    // the new scope/type does not own are gone from it — so spreading `current`
    // underneath would put exactly those dropped fields back.
    const record = {
      id: current.id,
      createdAt: current.createdAt,
      ...normalized,
      updatedAt: nextUpdatedAt(current.updatedAt),
    }
    // Same durable-boundary check as `create`: an update is the cheapest way to
    // turn a healthy record into one that fails the next `open`.
    taskRecordSchema.parse(record)
    await this.table.put(id, record)
    return record
  }

  async delete(id) {
    const removed = await this.table.delete(id)
    if (removed) await this.removeOrder(id)
    return removed
  }

  /** IDEA Duplicate semantics: a same-name copy with a fresh id (the user renames it). */
  async duplicate(id) {
    const current = this.table.get(id)
    if (current === undefined) throw new Error(`task ${id} not found`)
    const now = new Date().toISOString()
    const record = {
      ...current,
      id: randomUUID(),
      name: current.name,
      createdAt: now,
      updatedAt: now,
    }
    // Same durable-boundary check as `create`/`update`.
    taskRecordSchema.parse(record)
    await this.table.put(record.id, record)
    await this.appendOrder(record.id)
    return record
  }

  /** Persist a full display order. Unknown ids are tolerated and ignored. */
  async reorder(ids) {
    await this.global.set({ taskOrder: [...ids] })
  }

  async appendOrder(id) {
    const order = this.global.get().taskOrder
    if (order.includes(id)) return
    await this.global.set({ taskOrder: [...order, id] })
  }

  async removeOrder(id) {
    const order = this.global.get().taskOrder
    if (!order.includes(id)) return
    await this.global.set({
      taskOrder: order.filter((candidate) => candidate !== id),
    })
  }
}
