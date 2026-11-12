// Source port: @xiaoso/dsh-run-config 0.2.4, 13ea0048 (MIT).
export function createUseTaskLoader(runtime) {
  const { React, taskRunnerStore } = runtime
  const { useEffect, useRef } = React
  /**
  * Shared task-loading hook: loads the task cache once and after every
  * mutation revision, and reports load failures to the caller. The error
  * callback rides a ref so its identity never re-triggers the load loop.
  * @module @xiaoso/dsh-run-config/client/useTaskLoader
  */
  /**
  * Load tasks into the shared store on mount and after every mutation
  * revision. `onError` receives load failures (transient UI feedback).
  * @param rpc - the task-runner RPC caller.
  * @param revision - the store revision (bumped after every mutation).
  * @param onError - failure callback (called once per failed load).
  */
  function useTaskLoader(rpc, revision, onError, enabled = true) {
    const onErrorRef = useRef(onError)
    onErrorRef.current = onError
    useEffect(() => {
      if (!enabled) return
      let cancelled = false
      taskRunnerStore.beginLoad()
      void rpc
        .call('configs/list', {})
        .then((res) => {
          if (cancelled)
            return
          if (!Array.isArray(res?.tasks)) throw new Error('invalid-configuration-response')
          taskRunnerStore.setTasks(res.tasks)
          if (res.sources !== undefined) taskRunnerStore.setSources(res.sources)
          if (res.revision !== undefined) taskRunnerStore.setViewRevision(res.revision)
        })
        .catch((error) => {
          if (cancelled)
            return
          const message = String(error instanceof Error ? error.message : error)
          // The store records the failure so the list can say "failed" instead of
          // "empty" after the toast is gone; the toast is the transient half.
          taskRunnerStore.setLoadError(message)
          onErrorRef.current(message)
        })
      return () => {
        cancelled = true
      }
    }, [revision, rpc, enabled])
  }

  return useTaskLoader
}
