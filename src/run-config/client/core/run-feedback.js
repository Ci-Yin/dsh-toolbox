/** Only new failures after the initial host restore produce transient notifications. */
export function createRunFailureTracker() {
  const sessions = new Map()
  return (sessionId, records) => {
    const first = !sessions.has(sessionId)
    const seen = sessions.get(sessionId) ?? new Set()
    sessions.set(sessionId, seen)
    const notices = []
    for (const run of records) {
      if (run.sessionId !== sessionId || !run.runId) continue
      const message = run.error?.message || run.observationError
      if (!message || !['failed', 'unknown'].includes(run.observationError ? 'unknown' : run.phase)) continue
      const key = JSON.stringify([run.runId, run.error?.code ?? '', message])
      if (seen.has(key)) continue
      seen.add(key)
      if (!first) notices.push({ runId: run.runId, configId: run.configId, name: run.name, message })
    }
    return notices
  }
}
