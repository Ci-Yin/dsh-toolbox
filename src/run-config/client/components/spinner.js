import { classes } from '../styles.js'

// Source port: @xiaoso/dsh-run-config 0.2.4, 13ea0048 (MIT).
export function createSpinner(runtime) {
  const { React } = runtime

  const css = classes.Spinner
  /**
  * The inline spinner used by the task-list notice. Hand-rolled (a ring with a
  * transparent arc) instead of the official `TextShimmer`: that primitive is a
  * text-highlight animation, while this slot needs a bare 12px ring that follows
  * `currentColor`.
  * @module @xiaoso/dsh-run-config/client/Spinner
  */
  /** A 12px indeterminate ring, `currentColor`, frozen under reduced motion. */
  function Spinner() {
    return React.createElement("span", { className: css.spinner, "aria-hidden": "true" })
  }

  return Spinner
}
