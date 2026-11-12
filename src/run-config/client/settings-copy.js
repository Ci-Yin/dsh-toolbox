import { en, zh } from './core/locales.js'

const enSettings = {
  takeover: 'Enable run-configuration takeover',
  tool: 'Expose the AI configuration tool',
  backendUpdate: 'The Host has not loaded unified run configurations yet. Reload DSH Toolbox after confirming; refreshing the page only updates the client.',
  independent: 'The AI tool switch is independent; it does not enable takeover.',
  backup: 'The run-configuration library is not included in the Toolbox basic-data backup.',
  manage: 'Manage configurations', refresh: 'Refresh status', saveError: 'The Host did not accept this setting.',
  disabled: 'Disabled', starting: 'Starting', ready: 'Ready', conflict: 'Conflict', unavailable: 'Unavailable', error: 'Error',
  safeReason: 'The service is not currently available. Check the Host and refresh.',
  conflictReason: 'Another run-configuration provider owns this surface. Toolbox will not replace it.',
  missingReason: 'A required Host service or UI dependency is unavailable.',
  disabledReason: 'Run-configuration takeover is off.',
  startingReason: 'Waiting for the Host to finish starting.',
  readyReason: 'Toolbox owns the run-configuration service.',
}
const zhSettings = {
  takeover: '启用运行配置接管', tool: '开放 AI 配置管理工具',
  backendUpdate: '宿主尚未加载统一运行配置。请确认后重载 DSH Toolbox；刷新网页只更新客户端。',
  independent: 'AI 工具开关独立保存，不会自动开启接管。',
  backup: '运行配置库不包含在 Toolbox 基础数据备份中。',
  manage: '管理运行配置', refresh: '刷新状态', saveError: '宿主未接受此设置。',
  disabled: '已关闭', starting: '启动中', ready: '已就绪', conflict: '冲突', unavailable: '不可用', error: '错误',
  safeReason: '服务当前不可用，请检查宿主后刷新。',
  conflictReason: '其他运行配置提供方已占用相关服务或界面，Toolbox 不会抢占。',
  missingReason: '缺少所需宿主服务或界面依赖。',
  disabledReason: '运行配置接管已关闭。', startingReason: '正在等待宿主完成启动。',
  readyReason: 'Toolbox 已取得运行配置服务所有权。',
}
export function translator(locale) {
  const dictionary = String(locale).startsWith('zh') ? { ...zh, ...zhSettings } : { ...en, ...enSettings }
  return (key, params = {}) => String(dictionary[key] ?? key).replace(/[{]([^}]+)[}]/g, (_, name) => String(params[name] ?? ''))
}
export function safeReasonKey(reason) {
  if (reason === 'backend-update-required') return 'backendUpdate'
  if (reason === 'ready') return 'readyReason'
  if (reason === 'starting') return 'startingReason'
  if (reason === 'disabled' || reason === 'closed') return 'disabledReason'
  if (['legacy-enabled', 'domain-owned', 'tool-owned', 'skill-owned', 'legacy-slots', 'priority-owned'].includes(reason)) return 'conflictReason'
  if (['missing-services', 'missing-dependency', 'ownership-unverifiable', 'missing-primitives', 'slot-unavailable'].includes(reason)) return 'missingReason'
  return 'safeReason'
}
