/** Independent view metadata. Never owns, copies or migrates task records. */
import { z } from 'zod'
import { parseConfigId } from '../shared/config-view.js'

export const CONFIG_VIEW_DOMAIN = 'toolbox_run_config_view'
export const CONFIG_VIEW_VERSION = 1
export const configViewSchema = z.object({
  order: z.array(z.string().refine(id => {
    try { parseConfigId(id); return true } catch { return false }
  }, 'order ids must be qualified')).refine(ids => new Set(ids).size === ids.length, 'order ids must be unique'),
  revision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
}).strict()

export const CONFIG_VIEW_STORE_SPEC = {
  name: CONFIG_VIEW_DOMAIN,
  version: CONFIG_VIEW_VERSION,
  global: { schema: configViewSchema, initial: { order: [], revision: 0 } },
  tables: {},
}

export async function openConfigViewStore(ctx) {
  const storage = ctx.storageDomain
  if (!storage || typeof storage.open !== 'function') {
    throw Object.assign(new Error('view metadata storage unavailable'), { code: 'view-unavailable' })
  }
  if (typeof storage.get === 'function' && storage.get(CONFIG_VIEW_DOMAIN) !== undefined) {
    throw Object.assign(new Error('run-config view domain is already owned'), { code: 'already-open' })
  }
  const domain = await storage.open(CONFIG_VIEW_STORE_SPEC)
  try { return new ConfigViewStore(domain) } catch (error) { await domain.close(); throw error }
}

export class ConfigViewStore {
  constructor(domain) {
    this.domain = domain
    this.global = domain.global
    this.pending = Promise.resolve()
    this.closed = false
    this.get()
  }

  get() {
    if (this.closed) throw Object.assign(new Error('view metadata store is closed'), { code: 'view-unavailable' })
    return configViewSchema.parse(this.global.get())
  }

  /** One durable unit: order and its CAS revision always commit together. */
  reorder(order, expectedRevision) {
    if (this.closed) return Promise.reject(Object.assign(new Error('view metadata store is closed'), { code: 'view-unavailable' }))
    // Snapshot caller-owned arrays before yielding to the shared write queue.
    const ids = Array.isArray(order) ? [...order] : order
    const next = this.pending.then(async () => {
      const current = configViewSchema.parse(this.global.get())
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
        throw Object.assign(new Error('reorder requires a revision'), { code: 'invalid-input' })
      }
      if (current.revision !== expectedRevision) {
        throw Object.assign(new Error('configuration order changed; reload before reordering'), { code: 'conflict', revision: current.revision })
      }
      if (!Array.isArray(ids) || new Set(ids).size !== ids.length) {
        throw Object.assign(new Error('order must contain unique qualified ids'), { code: 'invalid-input' })
      }
      for (const id of ids) parseConfigId(id)
      const value = configViewSchema.parse({ order: ids, revision: current.revision + 1 })
      await this.global.set(value)
      return { order: [...value.order], revision: value.revision }
    })
    this.pending = next.catch(() => {})
    return next
  }

  close() {
    if (!this.closePromise) {
      // Reject new work immediately, but drain every previously accepted write.
      const pending = this.pending
      this.closePromise = pending.then(() => this.domain.close()).catch(error => {
        // Keep the owned handle retryable without reopening writes after failure.
        this.closePromise = undefined
        throw error
      })
      this.closed = true
    }
    return this.closePromise
  }
}
