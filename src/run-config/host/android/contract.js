/** Wire and storage constants for the independent Android sidecar. */
export const ANDROID_RUN_CONFIG_DOMAIN = 'toolbox_android_run_configs'
export const ANDROID_RUN_CONFIG_VERSION = 1
export const ANDROID_RPC_CHANNEL = '/api'
export const ANDROID_RPC_NAMESPACE = 'android'
export const ANDROID_ENDPOINTS = Object.freeze([
  'tasks/list',
  'tasks/create',
  'tasks/update',
  'tasks/delete',
  'tasks/duplicate',
  'tasks/reorder',
  'devices/list',
  'tasks/run',
])
export const ANDROID_STATUS_VALUES = Object.freeze(['device', 'unauthorized', 'offline'])
export const androidRoutePath = (endpoint) =>
  ANDROID_RPC_CHANNEL + '/' + ANDROID_RPC_NAMESPACE + '/' + endpoint
export const androidEndpointName = (endpoint) =>
  ANDROID_RPC_NAMESPACE + '/' + endpoint
