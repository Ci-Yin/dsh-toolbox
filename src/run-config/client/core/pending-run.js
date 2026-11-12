/**
* The hero → session pending-run handoff: what a run control does with a
* handoff it is asked to consume. Extracted from `RunControl`'s effect as a
* pure orchestrator (side effects injected) so the boundary rules can be
* asserted without a DOM — this module imports neither React nor any browser
* API.
*
* Rules:
* - a handoff addressed to another Session is left alone (only the target
*   Session's own run control may execute it)
* - while the task cache has not loaded, the handoff is KEPT (deferred), so a
*   slow first load can never drop a requested run
* - while the target run control is busy with a run of its own, the handoff is
*   KEPT as well: `start` would refuse to run and the request would vanish
* - a target the loaded cache proves gone is reported (cleared + surfaced to
*   the user), never dropped silently
* - a visible target is cleared and started exactly once.
* @module @xiaoso/dsh-run-config/client/pendingRun
*/
/**
* Consume the hero → session handoff for one run control.
* @param handoff - the handoff state plus the caller's effects.
* @returns what happened (see {@link PendingRunOutcome}).
*/
export function consumePendingRun(handoff) {
  const { pending } = handoff
  if (pending === undefined || pending.sessionId !== handoff.sessionId)
    return { kind: 'ignored' }
  if (!handoff.tasksLoaded)
    return { kind: 'deferred' }
  // Busy: keep the handoff for the next pass instead of clearing it for a start
  // that will not happen.
  if (!handoff.canStart)
    return { kind: 'deferred' }
  const task = handoff.visible.find((candidate) => candidate.id === pending.taskId)
  if (task === undefined || task.type !== 'llm') {
    if (handoff.clearPendingRun(pending) !== true) return { kind: 'ignored' }
    handoff.reportUnavailable(pending.taskId)
    return { kind: 'unavailable', taskId: pending.taskId }
  }
  if (handoff.clearPendingRun(pending) !== true) return { kind: 'ignored' }
  handoff.start(task)
  return { kind: 'started', taskId: task.id }
}
