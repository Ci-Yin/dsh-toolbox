import { TASK_RUNNER_CHANNEL, taskRunnerEndpointName, RUN_CONFIG_STATUS_ENDPOINT } from '../../shared/contract.js'

export async function callStatus(connection) {
  const result = await connection.rpc.call(TASK_RUNNER_CHANNEL, RUN_CONFIG_STATUS_ENDPOINT, {})
  if (!result?.ok) throw new Error('status-unavailable')
  return result.value
}

export function createTaskRunnerRpc(connection, isActive = () => false) {
  return {
    async call(endpoint, args) {
      if (!isActive()) throw new Error('run-config-inactive')
      const result = await connection.rpc.call(TASK_RUNNER_CHANNEL, taskRunnerEndpointName(endpoint), args)
      // A response belongs to its mount lease, not whichever UI is mounted now.
      if (!isActive()) throw new Error('run-config-inactive')
      if (!result?.ok) throw new Error(result?.error?.message ?? 'run-config-rpc-failed')
      return result.value
    },
  }
}
