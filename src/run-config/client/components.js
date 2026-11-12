import { createSpinner } from './components/spinner.js'
import { createTaskListNotice } from './components/task-list-notice.js'
import { createRunCombo } from './components/run-combo.js'
import { createSearchPickerMenu } from './components/search-picker-menu.js'
import { createRunConfigDialog } from './components/run-config-dialog.js'
import { createRunControl } from './components/run-control.js'
import { createHeroRunControl } from './components/hero-run-control.js'
import { createUseToast } from './core/use-toast.js'
import { createUseTaskLoader } from './core/use-task-loader.js'
import { createDevicePicker } from './components/device-picker.js'

/** No host module is resolved until the lease is eligible to mount. */
export function createComponents(runtime) {
  runtime.useToast = createUseToast(runtime)
  runtime.useTaskLoader = createUseTaskLoader(runtime)
  runtime.Spinner = createSpinner(runtime)
  runtime.TaskListNotice = createTaskListNotice(runtime)
  runtime.RunCombo = createRunCombo(runtime)
  runtime.SearchPickerMenu = createSearchPickerMenu(runtime)
  runtime.DevicePicker = createDevicePicker(runtime)
  return {
    RunConfigDialog: createRunConfigDialog(runtime),
    RunControl: createRunControl(runtime),
    HeroRunControl: createHeroRunControl(runtime),
  }
}
