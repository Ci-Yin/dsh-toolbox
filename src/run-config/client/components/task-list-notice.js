import { classes } from '../styles.js'

// Source port: @xiaoso/dsh-run-config 0.2.4, 13ea0048 (MIT).
export function createTaskListNotice(runtime) {
  const { React, Spinner } = runtime

  const { IconWarningOutlineRegular } = runtime.primitives
  const css = classes.TaskListNotice
  /**
  * The "not ready" line of a task-list surface: a spinner plus the loading
  * wording, or a warning icon plus the failure wording. Shared by every surface
  * that lists configurations (hero / session-header combo, picker menus, dialog
  * panes) so the three states — loading, empty, failed — can never collapse
  * back into one wording again.
  * @module @xiaoso/dsh-run-config/client/TaskListNotice
  */
  /**
  * Render one non-ready list state.
  * @param props - the notice state and its localized text.
  */
  function TaskListNotice({ notice, text }) {
    return (React.createElement("span", { className: css.notice, "data-state": notice.state },
      notice.state === 'loading' ? (React.createElement(Spinner, null)) : (React.createElement("span", { className: css.icon },
        React.createElement(IconWarningOutlineRegular, { size: 13 }))),
      React.createElement("span", { className: css.text }, text)))
  }

  return TaskListNotice
}
