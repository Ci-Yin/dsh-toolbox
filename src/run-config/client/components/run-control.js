import { consumePendingRun } from '../core/pending-run.js'
import { taskListNotice } from '../core/task-list-state.js'
import { classes } from '../styles.js'
import { configRunKey, deviceContextKey, EMPTY_DEVICES } from '../android.js'
import { appRunPhase, activeAppRun, EMPTY_RUN_HYDRATION } from '../core/app-lifecycle.js'
import { configGroup } from '../../shared/config-view.js'
import { requestId } from '../core/unified-rpc.js'
import { createConfigIcon } from './config-icon.js'
import { createRunFailureTracker } from '../core/run-feedback.js'

export function createRunControl(runtime) {
  const { React, taskRunnerStore, useToast, useTaskLoader, RunCombo, SearchPickerMenu, DevicePicker } = runtime
  const { useEffect, useRef, useState, useSyncExternalStore } = React
  const { IconWarningOutlineRegular, IconCheckOutlineRegular, IconSettingsOutlineRegular } = runtime.primitives
  const h = React.createElement
  return function RunControl({ sessionId, useSessions, useInput, inputActions, rpc, androidClient = runtime.androidClient, t }) {
    useSyncExternalStore(runtime.subscribeStatus ?? (() => () => {}), runtime.getStatus ?? (() => null))
    const snap = useSyncExternalStore(taskRunnerStore.subscribe, taskRunnerStore.getSnapshot)
    const cwd = useSessions(state => state.byId[sessionId]?.cwd)
    const input = useInput(state => state)
    const [open, setOpen] = useState(false)
    const [busy, setBusy] = useState(false)
    const [hydratingSession, setHydratingSession] = useState(null)
    const failureTracker = useRef(null)
    if (!failureTracker.current) failureTracker.current = createRunFailureTracker()
    const gate = useRef(false)
    const triggerRef = useRef(null)
    const { node: toastNode, show: showToast } = useToast()
    const error = message => showToast(t('runFailed', { message }), h(IconWarningOutlineRegular, { size: 14 }))
    const lifecycleSupported = runtime.canControlAndroid?.() === true
    useTaskLoader(rpc, sessionId + ':' + snap.revision, message => error(message))
    useEffect(() => {
      if (!androidClient || !lifecycleSupported || !runtime.isActive()) return
      const release = androidClient.retainSession(sessionId)
      setHydratingSession(sessionId)
      return release
    }, [androidClient, sessionId, lifecycleSupported])
    const hydration = snap.runHydration[sessionId] ?? EMPTY_RUN_HYDRATION
    const restored = hydratingSession === sessionId && hydration.status === 'ready'
    useEffect(() => {
      if (!restored || !runtime.isActive()) return
      const notices = failureTracker.current(sessionId, Object.values(snap.appRuns))
      if (notices.length) {
        const notice = notices[notices.length - 1]
        showToast(t('runFailed', { message: (notice.name ? notice.name + ': ' : '') + notice.message }), h(IconWarningOutlineRegular, { size: 14 }))
      }
    }, [sessionId, restored, snap.appRuns])
    const tasks = (snap.tasks ?? []).filter(task => !task.id.startsWith('local:'))
    const current = tasks.filter(task => configGroup(task, cwd) === 'current')
    const global = tasks.filter(task => task.scope === 'global')
    const selectable = [...current, ...global]
    const orphaned = Object.values(snap.runStatus).filter(run => run.sessionId === sessionId && run.runId && activeAppRun(run) && !selectable.some(task => task.id === run.configId)).map(run => ({
      id: '::run:' + run.runId, name: run.name || t('orphanRun'), type: 'android', orphaned: true, run,
      outsideScope: tasks.some(task => task.id === run.configId),
    }))
    const visible = [...current, ...global, ...orphaned]
    const selected = visible.find(task => task.id === snap.selectedId || task.orphaned && task.run.configId === snap.selectedId) ?? visible[0]
    const record = selected?.orphaned ? selected.run : selected ? snap.runStatus[configRunKey(selected.id, sessionId)] : undefined
    const phase = appRunPhase(record)
    const configId = selected?.orphaned ? record.configId : selected?.id
    const operation = configId ? snap.runOperations[configRunKey(configId, sessionId)] : undefined
    const activeRun = activeAppRun(record)
    const context = { sessionId, workspacePath: cwd, adbPath: activeRun ? record.target?.adbPath ?? selected?.adbPath : selected?.adbPath }
    const contextKey = deviceContextKey(context)
    const selectionKey = JSON.stringify([selected?.id, contextKey])
    const requestedSerial = snap.deviceSelections[selectionKey] ?? ''
    const serial = activeRun ? record.target?.serial ?? record.deviceSerial ?? '' : requestedSerial
    const devices = snap.deviceSnapshots[contextKey] ?? EMPTY_DEVICES
    const deviceReady = devices.status === 'ready' && devices.devices.some(device => device.serial === serial && device.selectable)
    const knownModel = activeRun ? Object.values(snap.deviceSnapshots).flatMap(value => value.devices).find(device => device.serial === serial && device.model)?.model : undefined
    const android = selected?.type === 'android'
    const androidReady = android && lifecycleSupported && runtime.canRunAndroid?.() === true && restored && snap.tasksStatus === 'ready' && deviceReady
    const notice = taskListNotice({ status: snap.tasksStatus, loaded: snap.tasks !== null })
    const controlPending = operation?.pending === true
    const displayPhase = operation?.uncertain ? 'unknown' : phase
    const terminal = ['exited', 'stopped', 'failed'].includes(phase)
    const component = selected?.launchActivity?.startsWith('.') ? selected.applicationId + selected.launchActivity : selected?.launchActivity
    const recordedComponent = record?.target?.component?.split('/').at(-1)
    const normalizedRecordedComponent = recordedComponent?.startsWith('.') ? record.target.applicationId + recordedComponent : recordedComponent
    const sameTarget = Boolean(record?.target && serial === record.target.serial &&
      selected?.applicationId === record.target.applicationId && component === normalizedRecordedComponent &&
      (!selected?.adbPath || selected.adbPath === record.target.adbPath) && (record.cwd ?? record.target.cwd) === cwd)
    // A terminal record does not own the newly chosen device or edited config.
    // Only reuse an exactly matching target; otherwise start a fresh deployment.
    const rerunExisting = phase === 'running' || terminal && sameTarget
    const canRunApp = !selected?.orphaned && !record?.mutationUnknown && !record?.error?.mutationUnknown && !operation?.uncertain && !controlPending &&
      (phase === 'running' ? restored && lifecycleSupported && runtime.canRunAndroid?.() === true :
        !record || terminal ? androidReady : false)
    const feedback = promise => {
      void promise.catch(failure => { if (runtime.isActive()) error(failure.message) })
    }
    const run = task => {
      if (!runtime.isActive() || !task || gate.current || busy) return
      if (task.type === 'android') {
        if (task.orphaned || !lifecycleSupported || !androidClient) return
        if (!canRunApp) { error(t('androidUnavailable')); return }
        if (record && rerunExisting) feedback(androidClient.rerun(record, { sessionId, expectedUpdatedAt: task.updatedAt }))
        else feedback(androidClient.run(task, serial, { ...context, requestId: requestId('android') }))
        return
      }
      if (task.type === 'llm') {
        const prompt = task.llmPrompt ?? ''
        if (!prompt.trim()) { error('empty prompt'); return }
        gate.current = true
        queueMicrotask(() => { gate.current = false })
        const replaced = input.draft.trim() && input.draft.trim() !== prompt.trim()
        inputActions.setDraft(prompt)
        if (task.autoSend !== false) {
          inputActions.submit()
          if (replaced) error(t('draftReplaced'))
        } else showToast(t(replaced ? 'filledInReplaced' : 'filledIn'), h(IconCheckOutlineRegular, { size: 14 }))
        return
      }
      if (task.type !== 'command') return
      if (!runtime.canRunCommand()) { error(t('commandUnavailable')); return }
      gate.current = true
      setBusy(true)
      void rpc.call('configs/run', { id: task.id, sessionId, requestId: requestId('command') })
        .then(result => { if (runtime.isActive()) showToast(t('started', { id: result.jobId }), h(IconCheckOutlineRegular, { size: 14 })) })
        .catch(failure => { if (runtime.isActive()) error(failure.message) })
        .finally(() => { gate.current = false; setBusy(false) })
    }
    useEffect(() => {
      consumePendingRun({ pending: snap.pendingRun, sessionId, tasksLoaded: snap.tasks !== null, canStart: runtime.isActive() && !busy && !gate.current,
        visible, clearPendingRun: taskRunnerStore.clearPendingRun, reportUnavailable: () => error(t('runUnavailable')), start: run })
    }, [snap.pendingRun, snap.tasks, sessionId, busy])
    const item = task => {
      const run = task.orphaned ? task.run : snap.runStatus[configRunKey(task.id, sessionId)]
      const marker = run && activeAppRun(run) ? ' · ' + t('app_' + appRunPhase(run)) : ''
      return { id: task.id, label: task.name + (task.orphaned ? ' · ' + t(task.outsideScope ? 'runOutsideWorkspace' : 'orphanRun') : marker), icon: createConfigIcon(React, runtime.primitives, task.type) }
    }
    const items = [
      ...(current.length ? [{ type: 'label', id: 'current', text: t('groupWorkspace') }, ...current.map(item)] : []),
      ...(global.length ? [{ type: 'label', id: 'global', text: t('groupGlobal') }, ...global.map(item)] : []),
      ...(orphaned.length ? [{ type: 'label', id: 'orphaned', text: t('orphanRuns') }, ...orphaned.map(item)] : []),
    ]
    const change = id => {
      setOpen(false)
      if (id === '::edit') { taskRunnerStore.bumpRevision(); taskRunnerStore.setDialogOpen(true) }
      else taskRunnerStore.setSelected(id)
    }
    const refresh = () => {
      if (!lifecycleSupported) return
      feedback(operation?.uncertain ? androidClient.recoverStart(configId, sessionId) : hydration.status !== 'ready' ? androidClient.hydrateRuns(sessionId, { force: true }) : record ? androidClient.refreshRun(record) : androidClient.hydrateRuns(sessionId, { force: true }))
    }
    const restoreFailed = android && lifecycleSupported && hydration.status === 'error'
    const diagnostics = [...new Set([
      notice ? t(notice.key) : '', snap.loadError,
      android && !lifecycleSupported ? t('androidLifecycleUnavailable') : '',
      android && lifecycleSupported && !restored ? t(restoreFailed ? 'appRestoreFailed' : 'appRestoring') : '',
      android ? hydration.error : '',
      android && record ? t('app_' + displayPhase) : '',
      android && record?.stage ? t('stage_' + record.stage) : '',
      record?.error?.message, record?.observationError, operation?.error,
      android && !deviceReady ? t(devices.status === 'error' ? 'deviceFailure' : serial ? 'deviceMissing' : 'chooseDevice') : '',
      android ? devices.error : '',
    ].filter(Boolean))]
    const details = open && diagnostics.length ? h('section', { className: 'dsh-toolbox-run-config-diagnostics', 'aria-label': t('runDetails') },
      h('strong', null, t('runDetails')),
      ...diagnostics.map((text, index) => h('p', { key: index }, text))) : null
    const primaryTooltip = diagnostics.length ? diagnostics.join(' · ') : undefined
    return h(React.Fragment, null, h('div', { className: classes.RunControl.control },
      android ? h(DevicePicker, { client: androidClient, t, context, value: serial, lockedModel: knownModel,
        onChange: value => taskRunnerStore.setDeviceSelection(selectionKey, value), active: !snap.dialogOpen, disabled: Boolean(activeRun || controlPending || busy) }) : null,
      h(RunCombo, { icon: selected ? createConfigIcon(React, runtime.primitives, selected.type) : undefined, name: selected?.name, placeholder: t('selectTask'),
        open, runEnabled: Boolean(selected && !busy && (selected.type === 'llm' || selected.type === 'command' && runtime.canRunCommand() || android && canRunApp)),
        pickLabel: t('selectTask'), runLabel: () => selected ? t('runTaskHint', { name: selected.name }) : t('noVisibleTasks'), runAriaLabel: t('run'), triggerRef,
        lifecycle: android, appPhase: displayPhase, controlPending, refreshEnabled: lifecycleSupported, refreshRequired: restoreFailed, primaryTooltip, orphaned: selected?.orphaned,
        busyLabel: t(operation?.pending ? operation.kind === 'stop' ? 'app_stopping' : 'app_deploying' : record?.stage ? 'stage_' + record.stage : 'app_' + displayPhase),
        stopEnabled: lifecycleSupported && Boolean(record?.runId), stopLabel: t('stop'), retryStopLabel: t('retryStop'), rerunLabel: t('rerun'), refreshLabel: t('refreshApp'),
        onStop: () => { if (lifecycleSupported && record) feedback(androidClient.stop(record, { sessionId })) }, onRefresh: refresh,
        onPick: () => { if (!open) taskRunnerStore.bumpRevision(); setOpen(!open) }, onRun: () => run(selected) })),
      h(SearchPickerMenu, { open, getAnchorRect: () => triggerRef.current?.getBoundingClientRect() ?? null, triggerRef, items,
        footer: [{ id: '::edit', label: t('editConfig'), icon: h(IconSettingsOutlineRegular, { size: 14 }) }], footerExtra: details, selectedId: selected?.id,
        onSelect: change, onClose: () => setOpen(false), searchPlaceholder: t('searchPlaceholder'), emptyText: notice ? t(notice.key) : t('noVisibleTasks'), noMatchText: t('noMatchTasks'), dense: true }), toastNode)
  }
}
