/** Loaded only after enabled, public ownership checks, and service admission. */
export async function loadRunConfigRuntime({ toolEnabled }) {
  const [tasks, rpc, tool, approval, skill, repository, viewStore, viewRpc, androidStore, androidRpc, androidRun, androidDevices, androidJobs, commandJobs] = await Promise.all([
    import('./tasks.js'),
    import('./rpc.js'),
    import('./tool/tool.js'),
    import('./tool/approval.js'),
    import('./skill.js'),
    import('./repository.js'),
    import('./view-store.js'),
    import('./view-rpc.js'),
    import('./android/tasks.js'),
    import('./android/rpc.js'),
    import('./android/run.js'),
    import('./android/devices.js'),
    import('./android/job.js'),
    import('./command-lifecycle.js'),
  ])
  // Notification helpers are needed only by command jobs. A host composition
  // without this peer can still manage and launch browser-side LLM configs.
  let commandRuntime = {}
  try {
    commandRuntime = await import('@deepseek-ai/dsh-llm')
  } catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND' && error?.code !== 'MODULE_NOT_FOUND') throw error
  }
  const toolRuntime = toolEnabled ? await import('@deepseek-ai/dsh-tools') : {}
  return { ...tasks, ...rpc, ...commandRuntime, ...toolRuntime, ...tool, ...approval, ...skill,
    ...repository, ...viewStore, ...viewRpc, ...androidStore, ...androidRpc, ...androidRun, ...androidDevices, ...androidJobs, ...commandJobs }
}
