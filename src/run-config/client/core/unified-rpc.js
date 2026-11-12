import { TASK_RUNNER_CHANNEL, RUN_CONFIG_STATUS_ENDPOINT } from '../../shared/contract.js'

export const RUN_CONFIG_NAMESPACE = 'dsh-toolbox/run-config'
export const CONFIG_ENDPOINTS = Object.freeze({
  list: 'configs/list', create: 'configs/create', update: 'configs/update', delete: 'configs/delete',
  duplicate: 'configs/duplicate', reorder: 'configs/reorder', run: 'configs/run', devices: 'configs/devices',
  job: 'configs/job', runs: 'configs/runs', stop: 'configs/stop', rerun: 'configs/rerun', cancel: 'configs/cancel',
})

const endpointMap = Object.freeze({
  'tasks/list': CONFIG_ENDPOINTS.list,
  'tasks/create': CONFIG_ENDPOINTS.create,
  'tasks/update': CONFIG_ENDPOINTS.update,
  'tasks/delete': CONFIG_ENDPOINTS.delete,
  'tasks/duplicate': CONFIG_ENDPOINTS.duplicate,
  'tasks/reorder': CONFIG_ENDPOINTS.reorder,
  'tasks/run': CONFIG_ENDPOINTS.run,
  'android/devices/list': CONFIG_ENDPOINTS.devices,
  'android/tasks/run': CONFIG_ENDPOINTS.run,
})

const method = endpoint => endpoint === 'client/locale' ? 'client/locale' : (endpointMap[endpoint] ?? endpoint)
const namespace = endpoint => endpoint === 'client/locale' ? 'task-runner' : RUN_CONFIG_NAMESPACE
const envelopeValue = result => {
  if (!result?.ok) throw Object.assign(new Error(result?.error?.message ?? 'run-config-rpc-failed'), { code: result?.error?.code, details: result?.error?.details, stage: result?.error?.details?.stage ?? result?.error?.stage })
  return result.value
}

export function createUnifiedRunConfigRpc(connection, isActive = () => true) {
  const transport = connection?.rpc ?? connection
  if (typeof transport?.call !== 'function') throw new Error('run-config-rpc-unavailable')
  return {
    async call(endpoint, args = {}) {
      if (!isActive()) throw new Error('run-config-inactive')
      const wire = method(endpoint)
      const result = await transport.call(TASK_RUNNER_CHANNEL, namespace(endpoint) + '/' + wire, args)
      if (!isActive()) throw new Error('run-config-inactive')
      return envelopeValue(result)
    },
    endpoint: method,
  }
}

export async function callUnifiedStatus(connection) {
  const transport = connection?.rpc ?? connection
  if (typeof transport?.call !== 'function') throw new Error('run-config-rpc-unavailable')
  return envelopeValue(await transport.call(TASK_RUNNER_CHANNEL, RUN_CONFIG_STATUS_ENDPOINT, {}))
}

export function requestId(prefix = 'run') {
  const random = globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2)
  return prefix + '-' + random
}
