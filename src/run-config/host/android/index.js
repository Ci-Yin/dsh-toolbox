/** Android storage belongs to the unified run-config lifecycle, never a second owner. */
export { openAndroidStore, AndroidStore, ANDROID_STORE_SPEC } from './tasks.js'
export { registerAndroidRpc } from './rpc.js'

/** Deprecated direct installer: fail closed rather than opening a separate feature. */
export function installAndroidHost() {
  return {
    refresh: async () => {},
    close: async () => {},
    getStatus: () => ({ provider: 'dsh-toolbox', status: 'unavailable', reason: 'use-unified-run-config', capabilities: { tasks: false } }),
  }
}
