/** App state is not the host process job state. Pure wire constants only. */
export const ANDROID_APP_PHASES = Object.freeze(['deploying', 'running', 'stopping', 'unknown', 'exited', 'stopped', 'failed'])
export const ANDROID_APP_TERMINAL_PHASES = Object.freeze(['exited', 'stopped', 'failed'])
export const ANDROID_APP_STAGES = Object.freeze(['preflight', 'build', 'apk', 'install', 'verify', 'launch', 'observe', 'stop'])
export function isAndroidAppTerminal(phase) {
  return ANDROID_APP_TERMINAL_PHASES.includes(phase)
}
