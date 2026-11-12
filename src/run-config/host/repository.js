/** Fixed two-source repository. It owns serialization, not source persistence. */
import {
  CONFIG_SOURCES, configGroupKey, orderConfigs, parseConfigId,
  sameConfigGroup, sourceForConfigType, toConfigView,
} from '../shared/config-view.js'

function failure(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra })
}

function requireObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw failure('invalid-input', 'configuration input must be an object')
  return value
}

function stripView(input) {
  const { id, recordId, source, group, groupKey, ...record } = input
  return record
}

function unavailable(error) {
  return { status: 'unavailable', reason: String(error?.code || error?.message || 'source unavailable') }
}

export function createConfigRepository(options) {
  return new ConfigRepository(options)
}

export class ConfigRepository {
  constructor({ taskStore, androidStore, viewStore, sourceStatus = {} } = {}) {
    this.stores = { task: taskStore, android: androidStore, view: viewStore }
    this.sourceStatus = sourceStatus
    this.statusOverrides = new Map()
    this.facades = new Map()
    this.pending = Promise.resolve()
    this.closed = false
  }

  enqueue(operation) {
    if (this.closed) return Promise.reject(failure('repository-closed', 'configuration repository is closed'))
    const next = this.pending.then(operation)
    this.pending = next.catch(() => {})
    return next
  }

  status(source) {
    const statuses = this.sourceStatus?.current ?? this.sourceStatus
    const supplied = this.statusOverrides.has(source) ? this.statusOverrides.get(source)
      : typeof statuses === 'function' ? statuses(source) : statuses?.[source]
    const value = typeof supplied === 'string' ? { status: supplied } : supplied
    if (!this.stores[source]) return { status: 'unavailable', reason: value?.reason ?? 'source not open' }
    if (supplied !== undefined && value?.status !== 'ready') return { status: 'unavailable', reason: value?.reason ?? 'source unavailable' }
    return { status: 'ready' }
  }

  requireSource(source) {
    const status = this.status(source)
    if (status.status !== 'ready') throw failure(source === 'view' ? 'view-unavailable' : 'source-unavailable', status.reason, { source })
    return this.stores[source]
  }

  /** Replace a recovered source without losing its saved view positions. */
  setSource(source, store, status = { status: store ? 'ready' : 'unavailable' }) {
    return this.enqueue(() => {
      if (![...CONFIG_SOURCES, 'view'].includes(source)) throw failure('invalid-input', 'unknown configuration source')
      this.stores[source] = store
      this.statusOverrides.set(source, status)
    })
  }

  async snapshot() {
    const sources = {}
    const records = []
    for (const source of CONFIG_SOURCES) {
      sources[source] = this.status(source)
      if (sources[source].status !== 'ready') continue
      try {
        const raw = await this.stores[source].list()
        // Read failure is not an empty source; do not clean its metadata.
        const views = raw.map(record => toConfigView(source, record))
        records.push(...views)
      } catch (error) {
        sources[source] = unavailable(error)
      }
    }
    sources.view = this.status('view')
    let metadata = { order: [], revision: null }
    if (sources.view.status === 'ready') {
      try { metadata = await this.stores.view.get() } catch (error) { sources.view = unavailable(error) }
    }
    return { tasks: orderConfigs(records, metadata.order), sources, revision: metadata.revision, order: metadata.order }
  }

  list() {
    return this.enqueue(async () => {
      const { tasks, sources, revision } = await this.snapshot()
      return { tasks, sources, revision }
    })
  }

  get(id) {
    return this.enqueue(async () => {
      const { source, recordId } = parseConfigId(id)
      const store = this.requireSource(source)
      let record
      try { record = await store.get(recordId) } catch (error) {
        throw failure('source-unavailable', unavailable(error).reason, { source, cause: error })
      }
      return record === undefined ? undefined : toConfigView(source, record)
    })
  }

  async create(input) {
    const value = { ...requireObject(input) }
    return this.enqueue(async () => {
      const source = sourceForConfigType(value.type)
      if (value.source !== undefined && value.source !== source) throw failure('invalid-input', 'configuration source does not match type')
      return toConfigView(source, await this.requireSource(source).create(stripView(value)))
    })
  }

  async update(id, patch, options = {}) {
    const value = { ...requireObject(patch) }
    const expectedUpdatedAt = options.expectedUpdatedAt
    return this.enqueue(async () => {
      const { source, recordId } = parseConfigId(id)
      this.checkTypeChange(source, value)
      const store = this.requireSource(source)
      if (expectedUpdatedAt !== undefined) {
        const current = await store.get(recordId)
        if (!current) throw failure('not-found', 'configuration not found')
        if (current.updatedAt !== expectedUpdatedAt) throw failure('conflict', 'configuration changed; reload before saving')
      }
      return toConfigView(source, await store.update(recordId, stripView(value)))
    })
  }

  delete(id) {
    return this.enqueue(async () => {
      const { source, recordId } = parseConfigId(id)
      return Boolean(await this.requireSource(source).delete(recordId))
    })
  }

  duplicate(id) {
    return this.enqueue(async () => {
      const { source, recordId } = parseConfigId(id)
      return toConfigView(source, await this.requireSource(source).duplicate(recordId))
    })
  }

  checkTypeChange(source, value) {
    if ((value.source !== undefined && value.source !== source)
      || (value.type !== undefined && sourceForConfigType(value.type) !== source)) {
      throw failure('copy-required', 'changing configuration source requires creating a copy; the original is preserved')
    }
  }

  /** Reorder one complete, canonical workspace/global group, without source writes. */
  async reorder(input) {
    const { groupKey, revision } = requireObject(input)
    const ids = Array.isArray(input.ids) ? [...input.ids] : input.ids
    return this.enqueue(async () => {
      if (typeof groupKey !== 'string' || (groupKey !== 'global' && !groupKey.startsWith('workspace:'))
        || groupKey === 'workspace:' || !Array.isArray(ids) || new Set(ids).size !== ids.length
        || !Number.isSafeInteger(revision) || revision < 0) {
        throw failure('invalid-input', 'reorder requires a groupKey, unique ids and revision')
      }
      for (const id of ids) parseConfigId(id)
      const view = this.requireSource('view')
      const snapshot = await this.snapshot()
      if (snapshot.sources.view.status !== 'ready') throw failure('view-unavailable', snapshot.sources.view.reason)
      if (revision !== snapshot.revision) throw failure('conflict', 'configuration order changed; reload before reordering', { revision: snapshot.revision })
      const groupIds = new Set(snapshot.tasks.filter(record => sameConfigGroup(configGroupKey(record), groupKey)).map(record => record.id))
      for (const id of ids) {
        const { source } = parseConfigId(id)
        if (snapshot.sources[source].status !== 'ready') throw failure('source-unavailable', snapshot.sources[source].reason, { source })
      }
      if (ids.length !== groupIds.size || ids.some(id => !groupIds.has(id))) {
        throw failure('invalid-order', 'reorder must contain every visible configuration in exactly one group')
      }
      // Preserve missing/unavailable ids and every other group in place. New
      // records append in source fallback order before this group's slots move.
      const order = [...snapshot.order]
      const seen = new Set(order)
      for (const record of snapshot.tasks) if (!seen.has(record.id)) { order.push(record.id); seen.add(record.id) }
      let index = 0
      const next = order.map(id => groupIds.has(id) ? ids[index++] : id)
      const result = await view.reorder(next, revision)
      return { revision: result.revision }
    })
  }

  /** Legacy raw-id/raw-record facade; its writes share the unified queue. */
  source(source) {
    if (!CONFIG_SOURCES.includes(source)) throw failure('invalid-input', 'unknown configuration source')
    if (this.facades.has(source)) return this.facades.get(source)
    const read = (method, ...args) => {
      if (this.closed) throw failure('repository-closed', 'configuration repository is closed')
      return this.requireSource(source)[method](...args)
    }
    const write = (method, args) => this.enqueue(() => this.requireSource(source)[method](...args))
    const facade = {
      list: () => read('list'),
      get: id => read('get', id),
      create: async input => {
        const value = { ...requireObject(input) }
        return this.enqueue(() => {
          this.checkTypeChange(source, value)
          return this.requireSource(source).create(value)
        })
      },
      update: async (id, patch) => {
        const value = { ...requireObject(patch) }
        return this.enqueue(() => {
          this.checkTypeChange(source, value)
          return this.requireSource(source).update(id, value)
        })
      },
      delete: id => write('delete', [id]),
      duplicate: id => write('duplicate', [id]),
      // Compatibility: legacy reorder changes ONLY its original source order.
      // Unified reorder changes ONLY view metadata; neither dual-writes.
      reorder: ids => write('reorder', [Array.isArray(ids) ? [...ids] : ids]),
    }
    this.facades.set(source, facade)
    return facade
  }

  /** Drain accepted work; lifecycle owner closes the independently opened stores. */
  close() {
    this.closed = true
    return this.pending
  }
}
