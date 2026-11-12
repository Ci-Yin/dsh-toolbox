export const EMPTY_SETTINGS = Object.freeze({ status: 'unavailable', writable: false, value: Object.freeze({ enabled: false, toolEnabled: false }) })

/** A field-level projection of the shared Toolbox document, never a replacement. */
export function createRunConfigSettings(form) {
  let previous
  let projected = EMPTY_SETTINGS
  return {
    subscribe: (listener) => form.subscribe(listener),
    getSnapshot() {
      const snapshot = form.getSnapshot()
      if (snapshot !== previous) {
        previous = snapshot
        projected = {
          status: snapshot.status,
          writable: snapshot.writable === true,
          revision: snapshot.revision,
          value: {
            enabled: snapshot.value?.runConfig?.enabled === true,
            toolEnabled: snapshot.value?.runConfig?.toolEnabled === true,
          },
        }
      }
      return projected
    },
    set(field, value) {
      if (!['enabled', 'toolEnabled'].includes(field) || typeof value !== 'boolean') return Promise.resolve(false)
      const snapshot = form.getSnapshot()
      if (snapshot.status !== 'ready' || snapshot.writable !== true) return Promise.resolve(false)
      return form.mutate([{ op: 'set', path: ['runConfig', field], value }])
    },
  }
}
