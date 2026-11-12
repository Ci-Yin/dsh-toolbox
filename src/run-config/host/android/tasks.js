/** Independent Android sidecar storage domain and record CRUD. */
import { randomUUID } from 'node:crypto'
import { canonicalizeWorkspacePath, nextUpdatedAt } from '../tasks.js'
import { service } from '../ownership.js'
import { activityComponent, androidGradleTask } from './run.js'
import { z } from 'zod'
import { isAndroidApkPath } from '../../shared/android-input.js'
import { ANDROID_RUN_CONFIG_DOMAIN, ANDROID_RUN_CONFIG_VERSION } from './contract.js'

export const ANDROID_TASK_TYPE = 'android'
export const ANDROID_SCOPES = ['global', 'workspace']
export const androidTaskRecordSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  adbPath: z.string().optional(),
  apkAnalyzerPath: z.string().optional(),
  type: z.literal(ANDROID_TASK_TYPE),
  scope: z.enum(ANDROID_SCOPES),
  workspacePath: z.string().optional(),
  gradleTask: z.string(),
  apkPath: z.string(),
  applicationId: z.string(),
  launchActivity: z.string(),
  deviceSerial: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

export const ANDROID_STORE_SPEC = {
  name: ANDROID_RUN_CONFIG_DOMAIN,
  version: ANDROID_RUN_CONFIG_VERSION,
  global: { schema: z.object({ taskOrder: z.array(z.string()) }), initial: { taskOrder: [] } },
  tables: { tasks: { valueSchema: androidTaskRecordSchema } },
}

function requireString(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(label + ' must not be empty')
  return value.trim()
}

export async function canonicalizeAndroidWorkspace(value) {
  return canonicalizeWorkspacePath(value)
}

export async function validateAndroidTaskInput(input = {}) {
  if (input.type !== undefined && input.type !== 'android') throw new Error('Android records cannot change source in place')
  const name = requireString(input.name, 'android task name')
  const scope = input.scope === undefined ? 'global' : input.scope
  if (!ANDROID_SCOPES.includes(scope)) throw new Error('android task scope must be global or workspace')
  const workspacePath = scope === 'workspace'
    ? await canonicalizeAndroidWorkspace(requireString(input.workspacePath, 'workspacePath'))
    : undefined
  const gradleTask = requireString(input.gradleTask ?? input.task, 'gradleTask')
  const apkPath = requireString(input.apkPath, 'apkPath')
  const applicationId = requireString(input.applicationId, 'applicationId')
  const launchActivity = requireString(input.launchActivity, 'launchActivity')
  androidGradleTask(gradleTask)
  activityComponent({ applicationId, launchActivity })
  if (!isAndroidApkPath(apkPath)) throw new Error('apkPath must name one APK file')
  const deviceSerial = input.deviceSerial === undefined || input.deviceSerial === null || input.deviceSerial === ''
    ? undefined
    : requireString(input.deviceSerial, 'deviceSerial')
  return {
    name,
    ...(input.description === undefined ? {} : { description: String(input.description) }),
    ...(input.adbPath ? { adbPath: requireString(input.adbPath, 'adbPath') } : {}),
    ...(input.apkAnalyzerPath ? { apkAnalyzerPath: requireString(input.apkAnalyzerPath, 'apkAnalyzerPath') } : {}),
    type: ANDROID_TASK_TYPE,
    scope,
    ...(workspacePath === undefined ? {} : { workspacePath }),
    gradleTask,
    apkPath,
    applicationId,
    launchActivity,
    ...(deviceSerial === undefined ? {} : { deviceSerial }),
  }
}

export function orderAndroidTasks(records, order) {
  const byId = new Map()
  for (const entry of records) byId.set(Array.isArray(entry) ? entry[0] : entry.id, Array.isArray(entry) ? entry[1] : entry)
  const result = []
  for (const id of order) { const value = byId.get(id); if (value !== undefined) { result.push(value); byId.delete(id) } }
  for (const value of byId.values()) result.push(value)
  return result
}

export async function openAndroidStore(ctx) {
  const storage = service(ctx, 'storageDomain')
  if (!storage || typeof storage.open !== 'function') throw new Error('storage domain unavailable')
  if (typeof storage.get === 'function' && storage.get(ANDROID_RUN_CONFIG_DOMAIN) !== undefined) {
    throw Object.assign(new Error('Android run-config domain is already owned'), { code: 'already-open' })
  }
  const domain = await storage.open(ANDROID_STORE_SPEC)
  try { return new AndroidStore(domain) } catch (error) { await domain.close(); throw error }
}

export class AndroidStore {
  constructor(domain) {
    this.domain = domain
    this.table = domain.table('tasks')
    this.global = domain.global
    this.pending = Promise.resolve()
    this.closed = false
    for (const name of ['create', 'update', 'delete', 'duplicate', 'reorder']) {
      const operation = this[name].bind(this)
      this[name] = (...args) => {
        if (this.closed) return Promise.reject(new Error('android store is closed'))
        const next = this.pending.then(() => operation(...args))
        this.pending = next.catch(() => {})
        return next
      }
    }
  }
  async close() { this.closed = true; await this.pending; if (!this.closePromise) this.closePromise = Promise.resolve().then(() => this.domain.close()).catch(error => { this.closePromise = undefined; throw error }); return this.closePromise }
  list() { return orderAndroidTasks(this.table.entries(), this.global.get().taskOrder) }
  get(id) { return this.table.get(id) }
  async create(input) {
    const value = await validateAndroidTaskInput(input)
    const now = new Date().toISOString()
    const record = { id: randomUUID(), ...value, createdAt: now, updatedAt: now }
    androidTaskRecordSchema.parse(record)
    await this.table.put(record.id, record)
    await this.appendOrder(record.id)
    return record
  }
  async update(id, patch = {}) {
    const current = this.table.get(id)
    if (current === undefined) throw new Error('android task ' + id + ' not found')
    const merged = { ...current, ...patch, id: current.id }
    const value = await validateAndroidTaskInput(merged)
    const record = { id: current.id, createdAt: current.createdAt, ...value, updatedAt: nextUpdatedAt(current.updatedAt) }
    androidTaskRecordSchema.parse(record)
    await this.table.put(id, record)
    return record
  }
  async delete(id) { const removed = await this.table.delete(id); if (removed) await this.removeOrder(id); return removed }
  async duplicate(id) {
    const current = this.table.get(id)
    if (current === undefined) throw new Error('android task ' + id + ' not found')
    const now = new Date().toISOString()
    const record = { ...current, id: randomUUID(), createdAt: now, updatedAt: now }
    androidTaskRecordSchema.parse(record)
    await this.table.put(record.id, record)
    await this.appendOrder(record.id)
    return record
  }
  async reorder(ids) {
    if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')) throw new Error('reorder requires an array of Android task ids')
    await this.global.set({ taskOrder: [...ids] })
  }
  async appendOrder(id) { const order = this.global.get().taskOrder; if (!order.includes(id)) await this.global.set({ taskOrder: [...order, id] }) }
  async removeOrder(id) { const order = this.global.get().taskOrder; if (order.includes(id)) await this.global.set({ taskOrder: order.filter(value => value !== id) }) }
}
