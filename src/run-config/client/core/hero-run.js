import { configGroup } from '../../shared/config-view.js'

/**
* Hero-page run targeting: which workspace the hero control acts on, and which
* configurations it may run there. Extracted from `HeroRunControl` as pure
* functions (no React, no browser API) so the rule that a hero run NEVER
* substitutes a workspace the user did not pick can be asserted without a DOM.
* @module @xiaoso/dsh-run-config/client/heroRun
*/
/**
* The workspace a hero run targets: ONLY the one the user picked.
*
* There is deliberately no fallback to `workspaces[0]`. The chip on the same row
* renders the picked id (or its "pick a workspace" placeholder), so a fallback
* would make the run control open and send into a workspace the user never
* chose.
* @param workspaces - the registered workspaces, in registry order.
* @param selectedId - the workspace the owner's chip currently shows.
* @returns the picked workspace, or `undefined` when nothing is picked.
*/
export function heroWorkspace(workspaces, selectedId) {
  if (selectedId === undefined)
    return undefined
  return workspaces.find((workspace) => workspace.workspaceId === selectedId)
}
/**
* The configurations the hero control can run: `llm` only (a blank hero has no
* session to run a command against), being every global one plus, with a picked
* workspace, the ones bound to it.
* @param tasks - the loaded configuration cache.
* @param workspacePath - the picked workspace's path, or `undefined` when none is picked.
* @returns the runnable configurations, in cache order.
*/
export function heroVisibleTasks(tasks, workspacePath) {
  return tasks.filter((task) => {
    if (task.id?.startsWith('local:')) return false
    if (task.type !== 'llm' && task.type !== 'android')
      return false
    if (task.scope === 'global')
      return true
    return task.scope === 'workspace' && configGroup(task, workspacePath) === 'current'
  })
}
