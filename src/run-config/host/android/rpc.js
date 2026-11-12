/** RPC handlers for the Android sidecar namespace. */
import { serveEnvelope, ok } from '../envelope.js'
import { ANDROID_ENDPOINTS, androidEndpointName, androidRoutePath } from './contract.js'
import { discoverAndroidDevices } from './devices.js'
import { startAndroidJob } from './job.js'
import { service } from '../ownership.js'
import { qualifyConfigId } from '../../shared/config-view.js'

export async function registerAndroidRpc(ctx, store, options = {}) {
  const disposers = []
  const discover = options.discover ?? discoverAndroidDevices
  const run = options.run ?? startAndroidJob
  const withOperation = options.withOperation ?? ((operation) => operation())
  try {
    for (const endpoint of ANDROID_ENDPOINTS) {
      disposers.push(service(ctx, 'connection').fetch.register({
        path: androidRoutePath(endpoint),
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: request => serveEnvelope(request, androidEndpointName(endpoint), payload =>
          withOperation(() => dispatch(ctx, store, endpoint, payload, discover, run))),
      }))
    }
  } catch (error) {
    await Promise.allSettled(disposers.splice(0).reverse().map(dispose => Promise.resolve().then(dispose)))
    throw error
  }
  return async () => {
    const results = await Promise.allSettled(disposers.splice(0).reverse().map(dispose => Promise.resolve().then(dispose)))
    const errors = results.filter(result => result.status === 'rejected').map(result => result.reason)
    if (errors.length) throw new AggregateError(errors, 'Android routes cleanup failed')
  }
}

async function dispatch(ctx, store, endpoint, payload, discover, run) {
  switch (endpoint) {
    case 'tasks/list': return ok({ tasks: store.list() })
    case 'tasks/create': {
      const input = object(payload)
      requireString(input, 'name', 'Android create requires name')
      return ok({ task: await store.create(input) })
    }
    case 'tasks/update': {
      const input = object(payload)
      const id = requireString(input, 'id', 'Android update requires id')
      return ok({ task: await store.update(id, object(input.patch)) })
    }
    case 'tasks/delete': {
      const input = object(payload)
      const id = requireString(input, 'id', 'Android delete requires id')
      return ok({ deleted: await store.delete(id) })
    }
    case 'tasks/duplicate': {
      const input = object(payload)
      const id = requireString(input, 'id', 'Android duplicate requires id')
      return ok({ task: await store.duplicate(id) })
    }
    case 'tasks/reorder': {
      const input = object(payload)
      if (!Array.isArray(input.ids) || input.ids.some(id => typeof id !== 'string')) throw new Error('Android reorder requires task ids')
      await store.reorder(input.ids)
      return ok({})
    }
    case 'devices/list': {
      const input = object(payload)
      const sessionId = requireString(input, 'sessionId', 'Android discovery requires sessionId')
      return ok({ devices: await discover(ctx, { sessionId, adbPath: input.adbPath }) })
    }
    case 'tasks/run': {
      const input = object(payload)
      const id = requireString(input, 'id', 'Android run requires id')
      const deviceSerial = requireString(input, 'deviceSerial', 'Android run requires deviceSerial')
      const sessionId = requireString(input, 'sessionId', 'Android run requires sessionId')
      const requestId = requireString(input, 'requestId', 'Android run requires requestId')
      const configId = qualifyConfigId('android', id)
      const resolveTask = () => {
        const task = store.get(id)
        return task === undefined ? undefined : { ...task, id: configId, recordId: id, source: 'android' }
      }
      const result = await run(ctx, resolveTask, { id: configId, deviceSerial, sessionId, requestId,
        ...(input.expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt: input.expectedUpdatedAt }) })
      return ok(result.run ?? result)
    }
    default: throw new Error('unknown Android endpoint ' + endpoint)
  }
}

function object(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Android payload must be an object')
  return value
}
function requireString(value, field, message) {
  if (typeof value[field] !== 'string' || value[field].trim().length === 0) throw new Error(message)
  return value[field]
}
