import { heroVisibleTasks, heroWorkspace } from '../core/hero-run.js'
import { taskListNotice } from '../core/task-list-state.js'
import { classes } from '../styles.js'
import { deviceContextKey, EMPTY_DEVICES } from '../android.js'
import { requestId } from '../core/unified-rpc.js'
import { createConfigIcon } from './config-icon.js'

// Source port: @xiaoso/dsh-run-config 0.2.4, 13ea0048 (MIT).
export function createHeroRunControl(runtime) {
  const { React, taskRunnerStore, androidClient, useToast, useTaskLoader, TaskListNotice, RunCombo, SearchPickerMenu, DevicePicker } = runtime
  const { useEffect, useMemo, useRef, useState, useSyncExternalStore } = React
  const { IconCheckOutlineRegular, IconCodeOutlineRegular, IconFolderOpenOutlineRegular, IconPlusOutlineRegular, IconSettingsOutlineRegular, IconThinkOutlineRegular, IconWarningOutlineRegular } = runtime.primitives
  const css = classes.HeroRunControl
  /**
  * The hero-page run control, registered into `conversation.hero.workspace`
  * (a single slot whose default occupant is the workspace picker menu). This
  * composite keeps the picker working and adds the run control beside the
  * workspace chip: when the owner's menu is open it renders the workspace
  * picker (list + manual-path add); it always renders the compact run
  * control row.
  *
  * Hero run semantics: no session exists yet, so a run opens the workspace through
  * the official `openWorkspace` and delivers into its synchronous callback; a
  * delivery that fails is handed to that session's own run control (pending slot).
  * @module @xiaoso/dsh-run-config/client/HeroRunControl
  */
  const ADD_WORKSPACE = '::add-workspace'
  /** Footer entry id: open the run-config dialog. */
  const EDIT_CONFIG = '::edit-config'
  /**
  * The hero composite: workspace picker menu (when the owner opens it) plus
  * the always-visible run control row.
  * @param props - owner share, global slot currency, injected face, and `t`.
  */
  function HeroRunControl({ open, anchorRef, selectedId, onPick, onClose, useWorkspaces, rpc, androidClient: injectedAndroidClient, openWorkspace, createWorkspace, deliverLlmTask, t, }) {
    useSyncExternalStore(runtime.subscribeStatus ?? (() => () => {}), runtime.getStatus ?? (() => null))
    const snap = useSyncExternalStore(taskRunnerStore.subscribe, taskRunnerStore.getSnapshot)
    const workspaces = useWorkspaces((state) => state.items)
    const [adding, setAdding] = useState(false)
    const [path, setPath] = useState('')
    const [busy, setBusy] = useState(false)
    const [taskMenuOpen, setTaskMenuOpen] = useState(false)
    const effectiveAndroid = injectedAndroidClient ?? androidClient
    const taskTriggerRef = useRef(null)
    // Synchronous door for "create workspace": see `create` below.
    const createGate = useRef(false)
    const createGeneration = useRef(0)
    const mounted = useRef(true)
    useEffect(() => {
      mounted.current = true
      return () => {
        mounted.current = false
        createGeneration.current++
        createGate.current = false
      }
    }, [])
    const cancelCreate = () => {
      createGeneration.current++
      if (createGate.current) setBusy(false)
      createGate.current = false
      setAdding(false)
      setPath('')
    }
    const closeWorkspaceMenu = () => {
      cancelCreate()
      onClose()
    }
    const runGate = useRef(false)
    const { node: toastNode, show: showToast } = useToast()
    // Load tasks once and after every mutation revision (the hero page has no
    // session header, so this composite owns the initial load). The transport
    // error is the official Connection's English wording, wrapped here in this
    // plugin's own sentence.
    useTaskLoader(rpc, snap.revision, (message) => {
      showToast(t('tasksLoadFailedDetail', { message }), React.createElement(IconWarningOutlineRegular, { size: 14 }))
    })
    // LLM tasks only: a blank hero has no session to run a command against
    // (command tasks live in the session header / run-config dialog). The target
    // is ONLY the workspace the chip shows — never a silent `workspaces[0]`
    // fallback (the chip would keep showing its placeholder while the run control
    // acted on another workspace).
    const currentWorkspace = heroWorkspace(workspaces, selectedId)
    const visible = useMemo(() => heroVisibleTasks(snap.tasks ?? [], currentWorkspace?.path), [snap.tasks, currentWorkspace?.path])
    const selected = visible.find((task) => task.id === snap.selectedId) ?? visible[0]
    const deviceContext = { workspacePath: currentWorkspace?.path, adbPath: selected?.adbPath }
    const deviceKey = deviceContextKey(deviceContext)
    const selectionKey = JSON.stringify([selected?.id, deviceKey])
    const androidSerial = snap.deviceSelections[selectionKey] ?? ''
    const deviceSnapshot = snap.deviceSnapshots[deviceKey] ?? EMPTY_DEVICES
    const androidReady = runtime.canRunAndroid?.() === true && runtime.canControlAndroid?.() === true && deviceSnapshot.status === 'ready' && deviceSnapshot.devices.some(device => device.serial === androidSerial && device.selectable)
    // Loading / empty / failed must not read the same: the notice replaces the
    // placeholder (and the menu's empty row) whenever the cache has not landed or
    // the last load failed.
    const notice = taskListNotice({ status: snap.tasksStatus, loaded: snap.tasks !== null })
    const noticeText = notice === undefined ? undefined : t(notice.key)
    const run = () => {
      const task = selected
      if (!runtime.isActive() || task === undefined || busy || runGate.current)
        return
      if (task.type === 'android') {
        const target = currentWorkspace
        if (!target || !effectiveAndroid || !androidReady || !androidSerial) {
          showToast(t('androidUnavailable'), React.createElement(IconWarningOutlineRegular, { size: 14 }))
          return
        }
        const serial = androidSerial
        const rid = requestId('hero-android')
        setBusy(true)
        runGate.current = true
        let targetSessionId
        void Promise.resolve().then(() => openWorkspace(target.workspaceId, sessionId => { targetSessionId = sessionId }))
          .then(async () => {
            if (!runtime.isActive() || !targetSessionId) throw new Error('session-unavailable')
            const context = { sessionId: targetSessionId, workspacePath: target.path, adbPath: task.adbPath, force: true }
            await effectiveAndroid.hydrateRuns(targetSessionId, { force: true })
            await effectiveAndroid.refreshDevices(context)
            const key = JSON.stringify([task.id, deviceContextKey(context)])
            taskRunnerStore.setDeviceSelection(key, serial)
            return effectiveAndroid.run(task, serial, { ...context, requestId: rid })
          })
          .catch(error => { if (runtime.isActive() && mounted.current) showToast(t('runFailed', { message: error.message }), React.createElement(IconWarningOutlineRegular, { size: 14 })) })
          .finally(() => { runGate.current = false; if (mounted.current) setBusy(false) })
        return
      }
      if ((task.llmPrompt ?? '').trim().length === 0) {
        showToast(t('runFailed', { message: 'empty prompt' }), React.createElement(IconWarningOutlineRegular, { size: 14 }))
        return
      }
      const target = currentWorkspace
      if (target === undefined) {
        // Nothing is picked: NOT "no workspaces at all" and not "no visible
        // configurations" (a visible task may well exist; there is simply no
        // workspace the user authorized). The chip shows its pick-a-workspace
        // placeholder and ▶ is disabled; this branch covers the keyboard path.
        showToast(t('heroNoWorkspace'), React.createElement(IconWarningOutlineRegular, { size: 14 }))
        return
      }
      setBusy(true)
      // The Session id handed to `beforeOpen` — kept so a failed delivery can be
      // handed to that exact Session's own run control instead of being lost.
      let targetSessionId
      let deliveryAttempted = false
      runGate.current = true
      void Promise.resolve().then(() => openWorkspace(target.workspaceId, (sessionId) => {
        targetSessionId = sessionId
        // llm tasks: deliver into the Session the navigation just retained, through
        // the session-addressed input facade; a throw from it aborts the open and is
        // handled below, never swallowed.
        if (deliveryAttempted) return
        deliveryAttempted = true
        deliverLlmTask(sessionId, task.llmPrompt ?? '', task.autoSend !== false)
        if (task.autoSend === false) {
          showToast(t('filledIn'), React.createElement(IconCheckOutlineRegular, { size: 14 }))
        }
      }))
        .catch((error) => {
          // The toast below is the failure signal. The pending slot is a
          // best-effort second chance: only a Session that renders a header
          // consumes it (a blank session does not).
          // Retry only a proven pre-delivery failure, never a failed navigation
          // after setDraft/submit may already have delivered the prompt.
          if (runtime.isActive() && targetSessionId !== undefined && error?.runConfigRetryable === true) {
            taskRunnerStore.requestPendingRun({ taskId: task.id, sessionId: targetSessionId })
          }
          showToast(t('runFailed', {
            message: String(error instanceof Error ? error.message : error),
          }), React.createElement(IconWarningOutlineRegular, { size: 14 }))
        })
        .finally(() => {
          runGate.current = false
          setBusy(false)
        })
    }
    const items = workspaces.map((workspace) => ({
      id: workspace.workspaceId,
      label: workspace.title,
      icon: React.createElement(IconFolderOpenOutlineRegular, { size: 14 }),
    }))
    const footer = adding
      ? []
      : [
        {
          id: ADD_WORKSPACE,
          label: t('heroAddWorkspace'),
          icon: React.createElement(IconPlusOutlineRegular, { size: 14 }),
        },
      ]
    const handleSelect = (id) => {
      if (id === ADD_WORKSPACE) {
        setAdding(true)
        return
      }
      cancelCreate()
      onPick(id)
    }
    // "Add workspace" is a mode of the OPEN menu, not of the control: any close
    // (outside click, Escape, picking a workspace, the owner collapsing it) ends it.
    useEffect(() => {
      cancelCreate()
    }, [open, selectedId])
    // Picker rows: GLOBAL / current-workspace groups, with the "edit
    // configurations" entry pinned in the footer.
    const taskItems = useMemo(() => {
      const out = []
      const entry = (task) => ({
        id: task.id,
        label: task.name,
        icon: createConfigIcon(React, runtime.primitives, task.type),
      })
      const currentTasks = visible.filter((task) => task.scope !== 'global')
      const globalTasks = visible.filter((task) => task.scope === 'global')
      if (currentTasks.length > 0) {
        out.push({
          type: 'label',
          id: 'label-workspace',
          text: t('groupWorkspace'),
        })
        for (const task of currentTasks)
          out.push(entry(task))
      }
      if (globalTasks.length > 0) {
        out.push({ type: 'label', id: 'label-global', text: t('groupGlobal') })
        for (const task of globalTasks)
          out.push(entry(task))
      }
      if (out.length === 0) {
        out.push({
          type: 'label',
          id: 'label-empty',
          text: noticeText ?? t('noVisibleTasks'),
        })
      }
      return out
    }, [visible, t, noticeText])
    const taskFooter = [
      {
        id: EDIT_CONFIG,
        label: t('editConfig'),
        icon: React.createElement(IconSettingsOutlineRegular, { size: 14 }),
      },
    ]
    const handleTaskSelect = (id) => {
      if (id === EDIT_CONFIG) {
        setTaskMenuOpen(false)
        // Re-pull before opening the dialog (host-side mutations may exist).
        taskRunnerStore.bumpRevision()
        taskRunnerStore.setDialogOpen(true)
        return
      }
      taskRunnerStore.setSelected(id)
      setTaskMenuOpen(false)
    }
    const create = () => {
      // One create in flight at a time. The ref is the gate: every Enter press in
      // the same tick reads the same `busy` state, and the keyboard path never
      // passes the button whose `disabled` is the only other door. A second
      // `workspace/create` would register a real directory a second time.
      if (!runtime.isActive() || !mounted.current || !open || !adding || createGate.current)
        return
      const trimmed = path.trim()
      if (trimmed.length === 0)
        return
      createGate.current = true
      const generation = ++createGeneration.current
      const isCurrent = () => mounted.current && runtime.isActive() && createGeneration.current === generation
      setBusy(true)
      void Promise.resolve().then(() => isCurrent() ? createWorkspace(trimmed) : undefined)
        .then((workspace) => {
          if (!isCurrent()) return
          setAdding(false)
          setPath('')
          onPick(workspace.workspaceId)
        })
        .catch((error) => {
          if (!isCurrent()) return
          showToast(String(error instanceof Error ? error.message : error), React.createElement(IconWarningOutlineRegular, { size: 14 }))
        })
        .finally(() => {
          if (!isCurrent()) return
          createGate.current = false
          setBusy(false)
        })
    }
    return (React.createElement(React.Fragment, null,
      React.createElement(SearchPickerMenu, {
        open: open, getAnchorRect: () => anchorRef?.current?.getBoundingClientRect() ?? null, items: items, footer: footer, selectedId: selectedId, onSelect: handleSelect, onClose: closeWorkspaceMenu, searchPlaceholder: t('heroSearchWorkspace'), emptyText: t('heroNoWorkspaces'), dense: true, triggerRef: anchorRef,
        // The add row renders INSIDE the menu card: the card's outside-pointerdown
        // judge treats only its own subtree as interior.
        footerExtra: open && adding ? (React.createElement("div", { className: css.addRow },
          React.createElement("input", {
            className: css.pathInput, placeholder: t('heroPathPlaceholder'), value: path, onChange: (event) => {
              setPath(event.target.value)
            }, onKeyDown: (event) => {
              if (event.key === 'Enter')
                create()
              if (event.key === 'Escape') {
                cancelCreate()
              }
            }
          }),
          React.createElement("button", { type: "button", className: css.addButton, disabled: busy, onClick: create },
            React.createElement(IconPlusOutlineRegular, { size: 13 }),
            t('heroCreate')))) : null
      }),
      React.createElement("div", { className: css.control },
        selected?.type === 'android' ? React.createElement(DevicePicker, { client: effectiveAndroid, t, context: deviceContext, value: androidSerial,
          onChange: value => taskRunnerStore.setDeviceSelection(selectionKey, value), active: !snap.dialogOpen, disabled: busy }) : null,
        React.createElement(RunCombo, {
          icon: selected === undefined ? undefined : createConfigIcon(React, runtime.primitives, selected.type), name: selected?.name, placeholder: t('selectTask'), open: taskMenuOpen, runEnabled: selected !== undefined && currentWorkspace !== undefined && !busy && (selected.type === 'llm' || (selected.type === 'android' && androidReady)), pickLabel: t('selectTask'), runLabel: () => selected === undefined ? t('noVisibleTasks') : t('runTaskHint', { name: selected.name }), primaryTooltip: selected === undefined ? noticeText : undefined, runTooltipDisabled: busy, runAriaLabel: t('run'), onPick: () => {
            // Re-pull before showing (host-side mutations may exist).
            taskRunnerStore.bumpRevision()
            setTaskMenuOpen((value) => !value)
          }, onRun: run, triggerRef: taskTriggerRef
        })),
      toastNode,
      React.createElement(SearchPickerMenu, {
        open: taskMenuOpen, getAnchorRect: () => taskTriggerRef.current?.getBoundingClientRect() ?? null, items: taskItems, footer: taskFooter, selectedId: selected?.id, onSelect: handleTaskSelect, onClose: () => {
          setTaskMenuOpen(false)
        }, searchPlaceholder: t('searchPlaceholder'), emptyText: notice !== undefined && noticeText !== undefined ? (React.createElement(TaskListNotice, { notice: notice, text: noticeText })) : (t('noVisibleTasks')), noMatchText: t('noMatchTasks'), dense: true, triggerRef: taskTriggerRef
      })))
  }

  return HeroRunControl
}
