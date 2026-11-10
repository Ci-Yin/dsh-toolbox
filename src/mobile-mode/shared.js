/** Shared wire contract. No imports from Host modules belong in the browser bundle. */
export const MOBILE_MODE_ROUTE = '/api/dsh-toolbox/mobile-mode'
export const MOBILE_HEARTBEAT_MS = 20000
export const MOBILE_LEAVE_GRACE_MS = 5000
export const MOBILE_MODE_DEFAULTS = Object.freeze({ enabled: false, targets: Object.freeze([]), timeoutSeconds: 120 })

/** Reject malformed saved input instead of treating a truthy string as authorization. */
export function normalizeMobileModeConfig(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid-mobile-mode-config')
  const enabled = value.enabled ?? false
  const targets = value.targets ?? []
  const timeoutSeconds = value.timeoutSeconds ?? 120
  if (typeof enabled !== 'boolean') throw new Error('invalid-mobile-mode-enabled')
  if (!Array.isArray(targets) || targets.length > 100 || targets.some(id => typeof id !== 'string' || !id.trim() || id.length > 256)) {
    throw new Error('invalid-mobile-mode-targets')
  }
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 60 || timeoutSeconds > 600) throw new Error('invalid-mobile-mode-timeout')
  return { enabled, targets: [...new Set(targets)], timeoutSeconds }
}
