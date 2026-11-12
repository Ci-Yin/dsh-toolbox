import { nextCreateInput } from '../core/create-input.js'
import { draftSignature, sameAsTask, toDraft } from '../core/draft.js'
import { firstVisibleTaskId } from '../core/first-visible-task.js'
import { emptyListReason, taskListNotice } from '../core/task-list-state.js'
import { classes } from '../styles.js'
import { createConfigIcon } from './config-icon.js'
import { validateAndroidTask } from '../android.js'
import { configGroup, configGroupKey, payloadForType, sourceForConfigType } from '../../shared/config-view.js'

// Source port: @xiaoso/dsh-run-config 0.2.4, 13ea0048 (MIT).
export function createRunConfigDialog(runtime) {
  const { React, taskRunnerStore, useTaskLoader, TaskListNotice, SearchPickerMenu } = runtime
  const { useEffect, useMemo, useRef, useState, useSyncExternalStore } = React
  const { Button, IconChecklistOutlineMedium, IconCheckOutlineRegular, IconChevronDownOutlineMedium, IconCodeOutlineRegular, IconCopyOutlineRegular, IconEllipsisOutlineRegular, IconFolderOpenOutlineRegular, IconPlusOutlineRegular, IconSearchOutlineRegular, IconThinkOutlineRegular, IconTrashOutlineRegular, IconWarningOutlineRegular, Modal } = runtime.primitives
  const css = classes.RunConfigDialog
  /**
  * The run-config dialog (IDEA Run/Debug Configurations style), registered
  * into `shell.overlay`. Left pane: searchable, grouped task list with
  * add / duplicate / delete (with confirmation) and drag reordering. Right
  * pane: the selected task's form. Footer: Cancel + Save (Save is disabled while
  * the form is unchanged), plus the "expose the task tool to the LLM" switch
  * bound to the `task-runner` settings namespace.
  *
  * Visual language: host design tokens only, precision-tool density. See
  * RunConfigDialog.module.css for the shape / motion / height rules.
  * @module @xiaoso/dsh-run-config/client/RunConfigDialog
  */
  /**
  * The run-config dialog.
  * @param props - global slot currency, the injected RPC + settings faces, and `t`.
  */
  function RunConfigDialog({ useSessions, useWorkspaces, rpc, settings, t, }) {
    const snap = useSyncExternalStore(taskRunnerStore.subscribe, taskRunnerStore.getSnapshot)
    // The current session is the one retained by the main view: dsh 0.1.7
    // removed `SessionListState.current`, and this is the official replacement
    // selector (ui-layout's DocumentTitle and ui-settings-general use it too).
    const currentCwd = useSessions((state) => {
      const current = Object.values(state.byId).find((session) => (session.retainedBy.mainView ?? 0) > 0)?.id
      return current === undefined ? undefined : state.byId[current]?.cwd
    })
    const workspaces = useWorkspaces((state) => state.items)
    const [query, setQuery] = useState('')
    const [draft, setDraft] = useState(null)
    const [saveError, setSaveError] = useState(undefined)
    const [androidErrors, setAndroidErrors] = useState({})
    const [savedSeq, setSavedSeq] = useState(0)
    const [confirmDelete, setConfirmDelete] = useState(false)
    const [dragId, setDragId] = useState(null)
    const [workspaceOpen, setWorkspaceOpen] = useState(false)
    const [newTypeOpen, setNewTypeOpen] = useState(false)
    const newTypeRef = useRef(null)
    const [writeBusy, setWriteBusy] = useState(false)
    const workspaceTriggerRef = useRef(null)
    const writeGate = useRef(false)
    // Keep the settings switch live (the form snapshot is identity-stable
    // arrow wrappers keep the class methods' `this` binding).
    useTaskLoader(rpc, snap.revision, (message) => setSaveError(t('tasksLoadFailedDetail', { message })), snap.dialogOpen)
    const settingsSnap = useSyncExternalStore((listener) => settings.subscribe(listener), () => settings.getSnapshot())
    const tasks = snap.tasks ?? []
    const selected = tasks.find((task) => task.id === snap.selectedId)
    // What the form is rebuilt on: the selected task's stored VALUE, not the store
    // revision (a reorder bumps the revision and replaces the task array, and
    // rebuilding then threw the user's unsaved edits away).
    const selectedSignature = selected === undefined ? undefined : draftSignature(selected)
    // Loading / empty / failed are three different messages here as well.
    const notice = taskListNotice({ status: snap.tasksStatus, loaded: snap.tasks !== null })
    const noticeText = notice === undefined ? undefined : t(notice.key)
    // Rebuild the form when the dialog opens, when the selection changes, and when
    // the value it shows changes — never on every reload.
    useEffect(() => {
      // Opening is what re-syncs: "Cancel" closes the dialog without saving, so
      // the next open must show the stored value again.
      if (!snap.dialogOpen)
        return
      const task = (snap.tasks ?? []).find((candidate) => candidate.id === snap.selectedId)
      setDraft(task === undefined ? null : taskRunnerStore.getDraft(task.id) ?? toDraft(task))
      setConfirmDelete(false)
      setSaveError(undefined)
      setAndroidErrors({})
    }, [snap.dialogOpen, snap.selectedId, selectedSignature])
    // The "saved" hint clears on selection change and by its own timer. It carries
    // a counter rather than a boolean because a boolean set to `true` again does
    // not change: the second save would not restart the timer, and the hint would
    // disappear on the first save's clock instead of its own.
    useEffect(() => {
      setSavedSeq(0)
    }, [snap.selectedId])
    useEffect(() => {
      if (savedSeq === 0)
        return
      const timer = setTimeout(() => {
        setSavedSeq(0)
      }, 2_000)
      return () => {
        clearTimeout(timer)
      }
    }, [savedSeq])
    const filtered = useMemo(() => {
      const needle = query.trim().toLowerCase()
      // All tasks are visible (no workspace filtering): global first, then the
      // current workspace, then every other workspace grouped by name — a
      // task never becomes unreachable.
      if (needle.length === 0)
        return tasks
      return tasks.filter((task) => task.name.toLowerCase().includes(needle) ||
        (task.description ?? '').toLowerCase().includes(needle))
    }, [tasks, query])
    // A search that matched nothing is NOT an empty library: "no configurations
    // yet / click + to create one" told a searching user the opposite of what
    // happened.
    const emptyReason = emptyListReason({ total: tasks.length, shown: filtered.length })
    const globalTasks = filtered.filter((task) => task.scope === 'global')
    const currentTasks = filtered.filter(task => configGroup(task, currentCwd) === 'current')
    // Other workspace tasks, grouped by workspace path, groups sorted by name.
    const otherGroups = useMemo(() => {
      const groups = new Map()
      for (const task of filtered) {
        if (task.scope === 'global')
          continue
        if (configGroup(task, currentCwd) === 'current')
          continue
        const path = task.workspacePath ?? ''
        const list = groups.get(path)
        if (list === undefined)
          groups.set(path, [task])
        else
          list.push(task)
      }
      return [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))
    }, [filtered, currentCwd])
    // The group a row renders in: the same three groups the list is rendered with
    // (global → the current workspace → one group per other workspace).
    const groupOf = configGroupKey
    // Group title for a workspace path: the workspace title when resolvable,
    // otherwise the path's basename (tasks may reference removed workspaces).
    const groupTitle = (path) => {
      const workspace = workspaces.find((candidate) => candidate.path === path)
      if (workspace !== undefined)
        return workspace.title
      const parts = path.split(/[\\/]/)
      return parts[parts.length - 1] || path
    }
    const toolEnabled = settingsSnap.status === 'ready' && settingsSnap.value?.toolEnabled === true
    const close = () => {
      taskRunnerStore.clearDrafts()
      taskRunnerStore.setDialogOpen(false)
    }
    const refresh = () => {
      taskRunnerStore.bumpRevision()
    }
    const select = (id) => {
      taskRunnerStore.setSelected(id)
    }
    // One write in flight at a time. The ref is the gate (clicks inside one React
    // batch read the same `writeBusy` state); the state only renders the buttons
    // disabled.
    const beginWrite = () => {
      if (!runtime.isActive() || writeGate.current)
        return false
      writeGate.current = true
      setWriteBusy(true)
      return true
    }
    const endWrite = () => {
      writeGate.current = false
      setWriteBusy(false)
    }
    // The first row of the list as rendered (`core/firstVisibleTask.ts`), so the
    // dialog can open on a configuration instead of an empty right pane.
    const firstVisibleId = firstVisibleTaskId({
      global: globalTasks,
      current: currentTasks,
      others: otherGroups,
    })
    // Open with a row selected; an explicit selection that still exists is always
    // kept (the header's "edit this configuration" flow must not jump elsewhere).
    useEffect(() => {
      if (!snap.dialogOpen)
        return
      if (firstVisibleId === undefined)
        return
      if (snap.selectedId !== undefined && tasks.some((task) => task.id === snap.selectedId))
        return
      select(firstVisibleId)
    }, [snap.dialogOpen, snap.selectedId, tasks, firstVisibleId])
    // "New" creates a configuration of the CURRENT workspace — the same default
    // the `task_run_config` tool applies when the model omits `scope`. The
    // derivation lives in `core/createInput.ts` so it can be asserted without a
    // DOM; this handler only performs the side effects.
    const createTask = (type = 'llm') => {
      setNewTypeOpen(false)
      const decision = nextCreateInput({ currentCwd, workspaces })
      if (decision.kind === 'refuse') {
        setSaveError(t('saveFailed', { message: 'no workspace available' }))
        return
      }
      const id = 'local:' + Date.now().toString(36) + ':' + Math.random().toString(36).slice(2)
      const draft = { id, name: t('newTaskName'), description: '', type, scope: decision.input.scope, workspacePath: decision.input.workspacePath, llmPrompt: '', command: '', autoSend: true, notifyLlm: true, gradleTask: '', apkPath: '', applicationId: '', launchActivity: '', adbPath: '', apkAnalyzerPath: '' }
      taskRunnerStore.upsertTask(draft)
      taskRunnerStore.saveDraft(id, draft)
      select(id)
    }
    const duplicateTask = () => {
      if (selected?.id.startsWith('local:')) {
        const id = 'local:' + globalThis.crypto.randomUUID()
        const copy = { ...selected, ...(taskRunnerStore.getDraft(selected.id) ?? {}), id }
        taskRunnerStore.upsertTask(copy)
        taskRunnerStore.saveDraft(id, toDraft(copy))
        select(id)
        return
      }
      if (selected === undefined)
        return
      if (!beginWrite())
        return
      void rpc
        .call('configs/duplicate', { id: selected.id })
        .then((res) => {
          if (!runtime.isActive()) return
          // Same rule as `createTask`: the duplicate must be selectable at once.
          taskRunnerStore.upsertTask(res.task)
          if (taskRunnerStore.getSnapshot().selectedId === selected.id) select(res.task.id)
          refresh()
        })
        .catch((error) => {
          setSaveError(String(error instanceof Error ? error.message : error))
        })
        .finally(endWrite)
    }
    const deleteTask = () => {
      if (selected?.id.startsWith('local:')) {
        taskRunnerStore.removeTask(selected.id)
        taskRunnerStore.clearDraft(selected.id)
        taskRunnerStore.setSelected(undefined)
        setConfirmDelete(false)
        return
      }
      if (selected === undefined)
        return
      if (!beginWrite())
        return
      void rpc
        .call('configs/delete', { id: selected.id })
        .then(() => {
          if (!runtime.isActive()) return
          refresh()
          const remaining = tasks.filter((task) => task.id !== selected.id)
          if (taskRunnerStore.getSnapshot().selectedId === selected.id) {
            select(remaining[0]?.id)
            setConfirmDelete(false)
          }
        })
        .catch((error) => {
          setSaveError(String(error instanceof Error ? error.message : error))
        })
        .finally(endWrite)
    }
    const applyDraft = () => {
      if (draft === null || selected === undefined)
        return
      if (!beginWrite())
        return
      const validation = draft.type === 'android' ? validateAndroidTask(draft) : undefined
      if (validation && !validation.valid) {
        setAndroidErrors(validation.errors)
        const message = Object.entries(validation.errors).map(([key, reason]) => androidFieldError(key, reason)).join('；')
        setSaveError(t('saveFailed', { message }))
        endWrite()
        return
      }
      setAndroidErrors({})
      const patch = payloadForType(validation?.value ?? draft, draft.type)
      const local = selected.id.startsWith('local:')
      const copy = !local && (selected.source ?? sourceForConfigType(selected.type)) !== sourceForConfigType(draft.type)
      void rpc
        .call(local || copy ? 'configs/create' : 'configs/update', local || copy ? patch : { id: selected.id, patch, ...(selected.updatedAt ? { expectedUpdatedAt: selected.updatedAt } : {}) })
        .then((res) => {
          if (!runtime.isActive()) return
          // The response is the committed record: caching it is what turns the
          // form clean (`sameAsTask`) without waiting for the reload.
          const committed = res.task ?? res
          if (taskRunnerStore.getDraft(selected.id) === draft) taskRunnerStore.clearDraft(selected.id)
          if (selected.id?.startsWith('local:')) taskRunnerStore.removeTask(selected.id)
          taskRunnerStore.upsertTask(committed)
          if (taskRunnerStore.getSnapshot().selectedId === selected.id) {
            taskRunnerStore.setSelected(committed.id)
            setSaveError(undefined)
            setSavedSeq((seq) => seq + 1)
          }
          refresh()
        })
        .catch((error) => {
          setSaveError(String(error instanceof Error ? error.message : error))
        })
        .finally(endWrite)
    }
    const patchDraft = (patch) => {
      if (draft === null) return
      const next = { ...draft, ...patch }
      taskRunnerStore.saveDraft(snap.selectedId, next)
      setDraft(next)
      setSaveError(undefined)
      setAndroidErrors({})
    }
    const onScopeChange = (scope) => {
      // Switching away from `workspace` unmounts the picker subtree, so its open
      // state has to end with it: otherwise switching back re-mounts the card with
      // `open={true}` and a dropdown the user never asked for appears.
      setWorkspaceOpen(false)
      // The `workspaces[0]` fallback here is a FORM PREFILL, not a run target: it
      // only fills an empty, visible, editable field, and nothing runs until the
      // user saves and presses ▶. That is why it stays while the hero's silent
      // `workspaces[0]` substitution was removed (round-1 review P2).
      patchDraft({
        scope,
        ...(scope === 'workspace' && (draft?.workspacePath ?? '') === ''
          ? { workspacePath: currentCwd ?? workspaces[0]?.path ?? '' }
          : {}),
      })
    }
    const onDrop = (event, targetId) => {
      event.preventDefault()
      if (dragId === null || dragId === targetId)
        return
      const dragged = tasks.find((task) => task.id === dragId)
      const target = tasks.find((task) => task.id === targetId)
      // The list is GROUPED (global, then the current workspace, then every other
      // workspace) and the group order follows from scope/workspacePath, so only
      // the order inside a group is free. A drop across groups has no position to
      // express, and the index of a row in `tasks` is not the index of that row on
      // screen: computing the move anyway wrote a permutation the rendering
      // ignored — the dragged row stayed put while the stored order changed.
      if (dragged === undefined || target === undefined || groupOf(dragged) !== groupOf(target))
        return
      if (query.trim() || snap.viewRevision === null || tasks.some(task => task.id.startsWith('local:'))) return
      const groupKey = configGroupKey(dragged)
      const groupTasks = tasks.filter(task => configGroupKey(task) === groupKey)
      const ids = groupTasks.map(task => task.id)
      const from = ids.indexOf(dragId)
      const to = ids.indexOf(targetId)
      if (from < 0 || to < 0)
        return
      const next = [...ids]
      const [moved] = next.splice(from, 1)
      if (moved === undefined)
        return
      next.splice(to, 0, moved)
      if (!beginWrite()) return
      setDragId(null)
      void rpc
        .call('configs/reorder', { groupKey, ids: next, revision: snap.viewRevision })
        .then(() => {
          if (!runtime.isActive()) return
          refresh()
        })
        .catch((error) => {
          setSaveError(String(error instanceof Error ? error.message : error))
        })
        .finally(endWrite)
    }
    const toggleToolEnabled = () => {
      void settings
        .set('toolEnabled', !toolEnabled)
        .then((accepted) => {
          // 0.1.7: a Host refusal resolves `false` instead of rejecting.
          if (!accepted)
            setSaveError(t('saveFailed', { message: 'refused by the Host' }))
        })
        .catch((error) => {
          setSaveError(String(error instanceof Error ? error.message : error))
        })
    }
    function androidFieldError(key, reason) {
      const labelKey = key === 'name' ? 'fieldName' : key === 'workspacePath' ? 'fieldWorkspace' : key
      if (reason === 'required') return t('androidFieldRequired', { field: t(labelKey) })
      if (key === 'gradleTask') return t('androidGradleTaskInvalid')
      if (key === 'apkPath') return t('androidApkPathInvalid')
      return t('androidFieldInvalid', { field: t(labelKey) })
    }
    function renderAndroidFields() {
      const h = React.createElement
      const field = key => h('label', { className: css.field, key },
        h('span', { className: css.fieldLabel }, t(key)),
        h('input', { className: css.input, name: key, value: draft[key] ?? '', 'aria-invalid': androidErrors[key] ? true : undefined, 'aria-describedby': androidErrors[key] ? 'run-config-error-' + key : undefined, onChange: event => patchDraft({ [key]: event.target.value }) }),
        androidErrors[key] ? h('span', { id: 'run-config-error-' + key, className: css.fieldHint }, androidFieldError(key, androidErrors[key])) : null)
      return h(React.Fragment, null,
        ...['gradleTask', 'apkPath', 'applicationId', 'launchActivity'].map(field),
        h('p', { className: css.fieldHint }, t('androidHint')),
        h('details', null, h('summary', null, t('advancedAndroid')), ...['adbPath', 'apkAnalyzerPath'].map(field)))
    }
    const dirty = draft !== null && selected !== undefined && (selected.id.startsWith('local:') || !sameAsTask(draft, selected))
    const saveCopy = draft && selected && !selected.id.startsWith('local:') && sourceForConfigType(draft.type) !== (selected.source ?? sourceForConfigType(selected.type))
    // The right pane follows the SELECTION, the left pane follows the SEARCH:
    // the two can disagree, and the user must be able to tell.
    const selectedHidden = selected !== undefined && !filtered.some((task) => task.id === selected.id)
    // Workspace picker rows for the scope === 'workspace' field (searchable).
    const workspaceItems = useMemo(() => workspaces.map((workspace) => ({
      id: workspace.path,
      label: workspace.path,
      icon: React.createElement(IconFolderOpenOutlineRegular, { size: 14 }),
    })), [workspaces])
    return (React.createElement(Modal, {
      open: snap.dialogOpen, onClose: close, closeLabel: t('btnCancel'), title: t('configTitle'), className: css.dialog, contentClassName: css.modalContent, footer: React.createElement("div", { className: css.footer },
        saveError !== undefined ? (React.createElement("span", { className: css.footerError, role: "alert" },
          React.createElement(IconWarningOutlineRegular, { size: 14 }),
          React.createElement("span", { className: css.footerErrorText }, saveError))) : savedSeq !== 0 ? (React.createElement("span", { className: css.footerSaved, role: "status" },
            React.createElement(IconCheckOutlineRegular, { size: 14 }),
            React.createElement("span", null, t('savedText')))) : null,
        React.createElement("span", { className: css.spacer }),
        React.createElement(Button, { variant: "outline", size: "sm", onClick: close }, t('btnCancel')),
        React.createElement(Button, { variant: "primary", size: "sm", disabled: !dirty || writeBusy, onClick: applyDraft }, t(saveCopy ? 'copyAsNew' : 'btnSave')))
    },
      React.createElement(SearchPickerMenu, { open: newTypeOpen, triggerRef: newTypeRef, getAnchorRect: () => newTypeRef.current?.getBoundingClientRect() ?? null,
        items: [{ id: 'llm', label: t('typeLlm') }, { id: 'command', label: t('typeCommand') }, { id: 'android', label: t('typeAndroid'), disabled: snap.sources?.android?.status === 'unavailable' }],
        onSelect: createTask, onClose: () => setNewTypeOpen(false), searchPlaceholder: t('fieldType'), emptyText: t('noMatchTasks'), dense: true }),
      ...Object.entries(snap.sources ?? {}).filter(([, value]) => value.status !== 'ready').map(([source, value]) => React.createElement('p', { key: source, role: 'status', className: css.fieldHint }, t('sourceUnavailable', { source }) + ' · ' + (value.reason ?? ''))),
      saveCopy ? React.createElement('p', { className: css.fieldHint }, t('copyTypeHint')) : null,
      React.createElement("div", { className: css.layout },
        React.createElement("div", { className: css.left },
          React.createElement("div", { className: css.toolbar },
            React.createElement("button", { type: "button", className: css.toolButton, title: t('btnAdd'), "aria-label": t('btnAdd'), disabled: writeBusy, ref: newTypeRef, onClick: () => setNewTypeOpen(!newTypeOpen) },
              React.createElement(IconPlusOutlineRegular, { size: 14 })),
            React.createElement("button", { type: "button", className: css.toolButton, title: t('btnDuplicate'), "aria-label": t('btnDuplicate'), disabled: selected === undefined || writeBusy, onClick: duplicateTask },
              React.createElement(IconCopyOutlineRegular, { size: 14 })),
            React.createElement("button", {
              type: "button", className: `${css.toolButton} ${css.toolButtonDanger}`, title: t('btnDelete'), "aria-label": t('btnDelete'), disabled: selected === undefined || writeBusy, onClick: () => {
                setConfirmDelete((current) => !current)
              }
            },
              React.createElement(IconTrashOutlineRegular, { size: 14 })),
            React.createElement("div", { className: css.searchWrap },
              React.createElement(IconSearchOutlineRegular, { className: css.searchIcon, size: 13 }),
              React.createElement("input", {
                className: css.search, placeholder: t('searchPlaceholder'), value: query, onChange: (event) => {
                  setQuery(event.target.value)
                }
              }))),
          confirmDelete && selected !== undefined ? (React.createElement("div", { className: css.confirmBar, role: "alertdialog", "aria-label": t('deleteConfirmTitle') },
            React.createElement("span", { className: css.confirmIcon },
              React.createElement(IconWarningOutlineRegular, { size: 14 })),
            React.createElement("span", { className: css.confirmText }, t('deleteConfirmBody', { name: selected.name })),
            React.createElement("div", { className: css.confirmActions },
              React.createElement(Button, { variant: "outline", size: "sm", className: css.confirmDanger, disabled: writeBusy, onClick: deleteTask }, t('deleteConfirmYes')),
              React.createElement(Button, {
                variant: "outline", size: "sm", onClick: () => {
                  setConfirmDelete(false)
                }
              }, t('deleteConfirmNo'))))) : null,
          React.createElement("div", { className: css.list }, filtered.length === 0 ? (React.createElement("div", { className: css.empty }, emptyReason === 'filtered' ? (React.createElement(React.Fragment, null,
            React.createElement("span", { className: css.emptyIcon },
              React.createElement(IconChecklistOutlineMedium, { size: 18 })),
            React.createElement("span", null, t('noMatchTasks')))) : notice !== undefined && noticeText !== undefined ? (React.createElement(TaskListNotice, { notice: notice, text: noticeText })) : (React.createElement(React.Fragment, null,
              React.createElement("span", { className: css.emptyIcon },
                React.createElement(IconChecklistOutlineMedium, { size: 18 })),
              React.createElement("span", null, t('emptyList')),
              React.createElement("span", null, t('emptyListHint')))))) : (React.createElement(React.Fragment, null,
                currentTasks.length > 0 ? (React.createElement(React.Fragment, null,
                  React.createElement("div", { className: css.groupLabel },
                    React.createElement("span", null, t('groupWorkspace')),
                    React.createElement("span", { className: css.groupCount }, currentTasks.length)),
                  currentTasks.map((task, index) => row(task, globalTasks.length + index)))) : null,
                globalTasks.length > 0 ? (React.createElement(React.Fragment, null,
                  React.createElement("div", { className: css.groupLabel },
                    React.createElement("span", null, t('groupGlobal')),
                    React.createElement("span", { className: css.groupCount }, globalTasks.length)),
                  globalTasks.map((task, index) => row(task, index)))) : null,
                otherGroups.map(([path, groupTasks], groupIndex) => (React.createElement("span", { key: path },
                  React.createElement("div", { className: css.groupLabel },
                    React.createElement("span", { title: path }, groupTitle(path)),
                    React.createElement("span", { className: css.groupCount }, groupTasks.length)),
                  groupTasks.map((task, index) => row(task, globalTasks.length + currentTasks.length + groupIndex * 4 + index))))))))),
        React.createElement("div", { className: css.right }, draft === null || selected === undefined ? (React.createElement("div", { className: css.empty }, notice !== undefined && noticeText !== undefined ? (React.createElement(TaskListNotice, { notice: notice, text: noticeText })) : (React.createElement(React.Fragment, null,
          React.createElement("span", { className: css.emptyIcon },
            React.createElement(IconChecklistOutlineMedium, { size: 18 })),
          React.createElement("span", null, t('emptyList')))))) : (React.createElement("div", { className: css.form },
            selectedHidden ? (React.createElement("div", { className: css.filterNotice, role: "status" },
              React.createElement(IconWarningOutlineRegular, { size: 14 }),
              React.createElement("span", null, t('editingOutsideFilter')))) : null,
            React.createElement("label", { className: css.field },
              React.createElement("span", { className: css.fieldLabel }, t('fieldName')),
              React.createElement("input", {
                className: css.input, value: draft.name, onChange: (event) => {
                  patchDraft({ name: event.target.value })
                }
              })),
            React.createElement("label", { className: css.field },
              React.createElement("span", { className: css.fieldLabel }, t('fieldDescription')),
              React.createElement("input", {
                className: css.input, value: draft.description, onChange: (event) => {
                  patchDraft({ description: event.target.value })
                }
              }),
              React.createElement("span", { className: css.fieldHint }, t('fieldDescriptionHint'))),
            React.createElement("div", { className: css.field },
              React.createElement("span", { className: css.fieldLabel }, t('fieldType')),
              React.createElement(SegmentGroup, {
                ariaLabel: t('fieldType'), value: draft.type, onChange: (type) => {
                  patchDraft({ type: type })
                }, options: [
                  {
                    id: 'llm',
                    label: (React.createElement(React.Fragment, null,
                      React.createElement(IconThinkOutlineRegular, { size: 14 }),
                      t('typeLlm'))),
                  },
                  {
                    id: 'command',
                    label: (React.createElement(React.Fragment, null,
                      React.createElement(IconCodeOutlineRegular, { size: 14 }),
                      t('typeCommand'))),
                  },
                  { id: 'android', label: t('typeAndroid') },
                ]
              })),
            React.createElement("div", { className: css.field },
              React.createElement("span", { className: css.fieldLabel }, t('fieldScope')),
              React.createElement(SegmentGroup, {
                ariaLabel: t('fieldScope'), value: draft.scope, onChange: (scope) => {
                  onScopeChange(scope)
                }, options: [
                  { id: 'global', label: t('scopeGlobal') },
                  { id: 'workspace', label: t('scopeWorkspace') },
                ]
              })),
            draft.scope === 'workspace' ? (React.createElement("div", { className: `${css.field} ${css.fieldReveal}` },
              React.createElement("span", { className: css.fieldLabel }, t('fieldWorkspace')),
              React.createElement("div", { className: css.pickerField },
                React.createElement("button", {
                  ref: workspaceTriggerRef, type: "button", className: workspaceOpen ? `${css.input} ${css.pickerTriggerOpen}` : css.input, "aria-expanded": workspaceOpen, onClick: () => {
                    setWorkspaceOpen((current) => !current)
                  }
                },
                  React.createElement("span", { className: css.pickerValue, title: draft.workspacePath }, draft.workspacePath !== ''
                    ? draft.workspacePath
                    : t('workspacePlaceholder')),
                  React.createElement(IconChevronDownOutlineMedium, { className: workspaceOpen ? css.selectArrowOpen : css.selectArrow })),
                React.createElement(SearchPickerMenu, {
                  open: workspaceOpen, getAnchorRect: () => workspaceTriggerRef.current?.getBoundingClientRect() ?? null, items: workspaceItems, selectedId: draft.workspacePath, onSelect: (id) => {
                    patchDraft({ workspacePath: id })
                    setWorkspaceOpen(false)
                  }, onClose: () => {
                    setWorkspaceOpen(false)
                  }, searchPlaceholder: t('heroSearchWorkspace'), emptyText: t('heroNoWorkspaces'), dense: true, matchWidth: true, triggerRef: workspaceTriggerRef
                })))) : null,
            draft.type === 'android' ? renderAndroidFields() : draft.type === 'llm' ? (React.createElement(React.Fragment, null,
              React.createElement("label", { className: `${css.field} ${css.fieldReveal}` },
                React.createElement("span", { className: css.fieldLabel }, t('fieldPrompt')),
                React.createElement("textarea", {
                  className: `${css.input} ${css.textarea}`, value: draft.llmPrompt, onChange: (event) => {
                    patchDraft({ llmPrompt: event.target.value })
                  }
                }),
                React.createElement("span", { className: css.fieldHint }, t('fieldPromptHint'))),
              React.createElement("div", { className: css.switchRow },
                React.createElement("label", { className: css.switchLabel },
                  React.createElement("input", {
                    type: "checkbox", className: css.switchInput, checked: draft.autoSend, onChange: (event) => {
                      patchDraft({ autoSend: event.target.checked })
                    }
                  }),
                  React.createElement("span", { className: css.switchText },
                    React.createElement("span", { className: css.switchTitle }, t('fieldAutoSend')),
                    React.createElement("span", { className: css.switchHint }, t('fieldAutoSendHint'))),
                  React.createElement("span", { className: css.switchTrack, "aria-hidden": "true" },
                    React.createElement("span", { className: css.switchThumb })))))) : (React.createElement(React.Fragment, null,
                      React.createElement("label", { className: `${css.field} ${css.fieldReveal}` },
                        React.createElement("span", { className: css.fieldLabel }, t('fieldCommand')),
                        React.createElement("textarea", {
                          className: `${css.input} ${css.textarea}`, value: draft.command, onChange: (event) => {
                            patchDraft({ command: event.target.value })
                          }
                        }),
                        React.createElement("span", { className: css.fieldHint }, t('fieldCommandHint'))),
                      React.createElement("label", { className: `${css.checkboxRow} ${css.fieldReveal}` },
                        React.createElement("input", {
                          type: "checkbox", className: css.checkInput, checked: draft.notifyLlm, onChange: (event) => {
                            patchDraft({ notifyLlm: event.target.checked })
                          }
                        }),
                        React.createElement("span", { className: css.checkbox, "aria-hidden": "true" }, draft.notifyLlm ? React.createElement(IconCheckOutlineRegular, { size: 12 }) : null),
                        React.createElement("span", { className: css.checkboxText },
                          React.createElement("span", { className: css.checkboxTitle }, t('fieldNotifyLlm')),
                          React.createElement("span", { className: css.checkboxHint }, t('fieldNotifyLlmHint')))))))))),
      React.createElement("div", { className: css.switchRow },
        React.createElement("label", { className: css.switchLabel },
          React.createElement("input", { type: "checkbox", className: css.switchInput, checked: toolEnabled, onChange: toggleToolEnabled }),
          React.createElement("span", { className: css.switchText },
            React.createElement("span", { className: css.switchTitle }, t('exposeToolToLlm')),
            React.createElement("span", { className: css.switchHint }, t('exposeToolToLlmHint'))),
          React.createElement("span", { className: css.switchTrack, "aria-hidden": "true" },
            React.createElement("span", { className: css.switchThumb }))))))
    function row(task, index) {
      const isSelected = task.id === snap.selectedId
      return (React.createElement("button", {
        key: task.id, type: "button", draggable: !query.trim() && snap.viewRevision !== null && !tasks.some(item => item.id.startsWith('local:')), style: { animationDelay: `${Math.min(index, 12) * 24}ms` }, onDragStart: () => {
          setDragId(task.id)
        }, onDragOver: (event) => {
          event.preventDefault()
        }, onDrop: (event) => {
          onDrop(event, task.id)
        }, className: isSelected ? `${css.row} ${css.rowSelected}` : css.row, onClick: () => {
          select(task.id)
        }
      },
        React.createElement("span", { className: css.dragHandle, "aria-hidden": "true" },
          React.createElement(IconEllipsisOutlineRegular, { className: css.dragHandleIcon, size: 12 })),
        React.createElement("span", { className: css.typeChip }, createConfigIcon(React, runtime.primitives, task.type, 13)),
        React.createElement("span", { className: css.rowName, title: task.name }, task.name),
        isSelected ? (React.createElement("span", { className: css.rowCheck },
          React.createElement(IconCheckOutlineRegular, { size: 12 }))) : null))
    }
  }
  /**
  * Segmented control with a sliding indicator (Tab-like, GPU-only: the
  * indicator is positioned with `transform: translateX`, so switching
  * animates on the compositor instead of repainting).
  */
  function SegmentGroup({ options, value, onChange, ariaLabel, }) {
    const groupRef = useRef(null)
    const [indicator, setIndicator] = useState(null)
    // Measure the active segment and slide the indicator to it. Runs on mount
    // and whenever the value changes (type / scope switches).
    useEffect(() => {
      const group = groupRef.current
      if (group === null)
        return
      const active = group.querySelector('[aria-checked="true"]')
      if (active === null) {
        setIndicator(null)
        return
      }
      const g = group.getBoundingClientRect()
      const a = active.getBoundingClientRect()
      setIndicator({ left: a.left - g.left, width: a.width })
    }, [value])
    return (React.createElement("div", { ref: groupRef, className: css.segmentGroup, role: "radiogroup", "aria-label": ariaLabel },
      indicator !== null ? (React.createElement("span", {
        className: css.segmentIndicator, style: {
          transform: `translateX(${indicator.left}px)`,
          width: indicator.width,
        }, "aria-hidden": "true"
      })) : null,
      options.map((option) => (React.createElement("button", {
        key: option.id, type: "button", role: "radio", "aria-checked": value === option.id, className: value === option.id ? `${css.segment} ${css.segmentActive}` : css.segment, onClick: () => {
          onChange(option.id)
        }
      }, option.label)))))
  }

  return RunConfigDialog
}
