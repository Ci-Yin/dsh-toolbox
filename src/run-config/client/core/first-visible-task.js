/**
* Which configuration the run-config dialog shows when it opens with nothing
* selected. The dialog renders its left pane from groups; the same groups are
* passed here, so "the first visible configuration" is by construction the
* first row of the list the user sees (global → current workspace → other
* workspaces by path).
* @module @xiaoso/dsh-run-config/client/firstVisibleTask
*/
/**
* The id of the first row the dialog's list would render.
* @param groups - the dialog's grouping of the (already filtered) tasks.
* @returns the first visible task id, or `undefined` when there is no row.
*/
export function firstVisibleTaskId(groups) {
  const firstOther = groups.others.find(([, tasks]) => tasks.length > 0)
  return groups.current[0]?.id ?? groups.global[0]?.id ?? firstOther?.[1][0]?.id
}
