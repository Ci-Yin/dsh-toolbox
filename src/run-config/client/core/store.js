import { isAndroidAppTerminal } from '../../shared/app-lifecycle.js'
import { COMMAND_RUN_TERMINAL_PHASES } from '../../shared/contract.js'

/** Per-factory state; never shared across plugin instances. */
export function createTaskRunnerStore() {
  /**
  * Shared client-side state for the run control, the run-config dialog, and
  * the hero run control: the task cache, the current selection, dialog
  * visibility, and the hero → session pending-run handoff. A tiny
  * module-level snapshot store consumed through `useSyncExternalStore`.
  * @module @xiaoso/dsh-run-config/client/store
  */
  let state = {
    tasks: null,
    tasksStatus: 'idle',
    loadError: undefined,
    selectedId: undefined,
    dialogOpen: false,
    pendingRun: undefined,
    revision: 0,
    devices: [],
    devicesStatus: 'idle',
    devicesContextKey: undefined,
    sources: undefined,
    viewRevision: null,
    runStatus: {},
    appRuns: {},
    appSlots: {},
    runHydration: {},
    runOperations: {},
    deviceSnapshots: {},
    deviceSelections: {},
  }
  const drafts = new Map()
  const listeners = new Set()
  function emit() {
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch (error) {
        console.error('[task-runner] store listener failed:', error)
      }
    }
  }
  function patch(next) {
    state = { ...state, ...next }
    emit()
  }
  /** The module-level store: subscribe via `useSyncExternalStore`. */
  const taskRunnerStore = {
    getSnapshot: () => state,
    getDraft: (id) => drafts.get(id),
    saveDraft: (id, draft) => { if (id !== undefined) drafts.set(id, draft) },
    clearDraft: (id) => drafts.delete(id),
    clearDrafts() {
      drafts.clear()
      const tasks = (state.tasks ?? []).filter(task => !task.id.startsWith('local:'))
      patch({ tasks, selectedId: tasks.some(task => task.id === state.selectedId) ? state.selectedId : undefined })
    },
    suspend: () => patch({ pendingRun: undefined }),
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    /** Mark a (re)load in flight; the previous cache stays readable meanwhile. */
    beginLoad() {
      patch({ tasksStatus: 'loading' })
    },
    setTasks(tasks) {
      const local = (state.tasks ?? []).filter(task => task.id.startsWith('local:'))
      patch({ tasks: [...tasks, ...local], tasksStatus: 'ready', loadError: undefined })
    },
    setSources(sources) { patch({ sources }) },
    setViewRevision(viewRevision) { patch({ viewRevision }) },
    setDevicesContext(devicesContextKey) { patch({ devicesContextKey, devicesStatus: 'loading' }) },
    setDevices(devices, devicesContextKey) {
      if (state.devicesContextKey !== devicesContextKey) return false
      patch({ devices, devicesContextKey, devicesStatus: 'ready' })
      return true
    },
    setDevicesStatus(devicesStatus, error, devicesContextKey) {
      if (devicesContextKey !== undefined && state.devicesContextKey !== devicesContextKey) return false
      patch({ devicesStatus, loadError: error })
      return true
    },
    setRunStatus(id, value) { patch({ runStatus: { ...state.runStatus, [id]: value } }) },
    setRunHydration(sessionId, value) { patch({ runHydration: { ...state.runHydration, [sessionId]: value } }) },
    setRunOperation(key, value) {
      const next = { ...state.runOperations }
      if (value) next[key] = value
      else delete next[key]
      patch({ runOperations: next })
    },
    acceptAppRun(run) {
      const previous = state.appRuns[run.runId]
      const key = JSON.stringify([run.sessionId, run.configId])
      const current = state.runStatus[key]
      const fresh = !previous || run.generation >= previous.generation && run.revision >= previous.revision
      const appRuns = fresh ? { ...state.appRuns, [run.runId]: { ...run, observationError: undefined } } : state.appRuns
      let slot = state.appSlots[key]
      const ownsSlot = Number.isSafeInteger(run.slotRevision) && run.slotRevision >= 0 &&
        (run.currentRunId === null || typeof run.currentRunId === 'string')
      if (ownsSlot && (!slot || run.slotRevision > slot.slotRevision)) {
        slot = { currentRunId: run.currentRunId, slotRevision: run.slotRevision }
      }
      let selected = current
      if (slot) {
        // Slot ownership has its own monotonic clock. A failed rerun can restore
        // an older generation without admitting a stale observer's old owner.
        if (slot.currentRunId !== null) selected = appRuns[slot.currentRunId]
        else selected = Object.values(appRuns).filter(candidate => candidate.sessionId === run.sessionId &&
          candidate.configId === run.configId && (candidate.type === 'command' ? COMMAND_RUN_TERMINAL_PHASES.includes(candidate.phase) : isAndroidAppTerminal(candidate.phase)))
          .sort((a, b) => b.generation - a.generation || b.revision - a.revision)[0]
        if (selected) selected = { ...selected, ...slot }
        else if (current) selected = { ...current, ...slot, observationError: 'slot-owner-pending' }
      } else if (fresh && (!current || run.generation > current.generation || run.runId === current.runId && run.revision >= current.revision)) {
        selected = appRuns[run.runId]
      }
      patch({ appRuns, appSlots: slot ? { ...state.appSlots, [key]: slot } : state.appSlots,
        runStatus: selected ? { ...state.runStatus, [key]: selected } : state.runStatus })
      return fresh
    },
    markRunObservationError(runId, message) {
      const previous = state.appRuns[runId]
      if (!previous) return
      const key = JSON.stringify([previous.sessionId, previous.configId])
      if (state.runStatus[key]?.runId !== runId) return
      const next = { ...previous, observationError: message }
      patch({ appRuns: { ...state.appRuns, [runId]: next }, runStatus: { ...state.runStatus, [key]: next } })
    },
    setDeviceSnapshot(key, value) { patch({ deviceSnapshots: { ...state.deviceSnapshots, [key]: value } }) },
    setDeviceSelection(key, serial) { patch({ deviceSelections: { ...state.deviceSelections, [key]: serial } }) },
    /**
    * Insert or replace ONE task in the cache, so a just-written configuration is
    * selectable before the next reload lands. The cache's own load state stays
    * out of it: `tasks === null` still means "no list yet", and a write is not a load.
    */
    upsertTask(task) {
      const current = state.tasks ?? []
      const index = current.findIndex((candidate) => candidate.id === task.id)
      const next = index < 0 ? [...current, task] : current.map((entry, i) => (i === index ? task : entry))
      patch({ tasks: next })
    },
    removeTask(id) { patch({ tasks: (state.tasks ?? []).filter(task => task.id !== id) }) },
    /**
    * Record a failed load. `tasks` is intentionally left untouched: a failed
    * refresh must not throw away the list the user is already looking at.
    */
    setLoadError(message) {
      patch({ tasksStatus: 'error', loadError: message })
    },
    setSelected(id) {
      patch({ selectedId: id })
    },
    setDialogOpen(open) {
      patch({ dialogOpen: open })
    },
    /** Record one hero → session handoff (replaces any older, unconsumed one). */
    requestPendingRun(pending) {
      patch({ pendingRun: pending })
    },
    /**
    * Clear exactly this handoff. A handoff that has since been replaced by a
    * newer request stays put, so a slow consumer can never drop a newer run.
    */
    clearPendingRun(pending) {
      if (state.pendingRun !== pending) return false
      patch({ pendingRun: undefined })
      return true
    },
    bumpRevision() {
      patch({ revision: state.revision + 1 })
    },
  }

  return taskRunnerStore
}
