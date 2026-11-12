# 统一运行配置：LLM、命令与 Android 应用

## 一套入口、一套窗口

会话标题栏/新会话页的配置下拉 → **编辑任务配置…** → 原“任务运行配置”窗口。

- 同一列表包含 LLM、命令、Android 应用，按当前工作区、全局、其它工作区分组。
- “+”选择类型后先生成本地草稿，保存时才创建；取消不留下空任务。
- 原窗口右侧类型行新增“Android 应用”，不再去 Toolbox 设置寻找独立 Android 页面。
- Android 选中时，原运行按钮左侧出现设备选择器；其它类型隐藏。
- 复制、搜索、删除确认、描述、作用域与草稿行为统一。组内可混排，搜索期间禁止拖动。
- LLM ↔ 命令可原地保存。跨到/离开 Android 时“另存为新配置”，保留原记录，不隐式删除。

名字叫 `android` 或 `android [release]` 的旧命令不会自动转换，类型不由名称推断。普通命令保留原行为：一次启动请求返回后，用户可再次明确点击以启动另一个后台实例；它不承诺单实例。Android 通过 App 生命周期控制同会话同配置运行：运行中使用“重新运行”串行停止旧实例再部署；部署中、停止中或状态未知时不允许直接新启动。请求用 requestId 恢复，不重复执行设备效果。

## 总开关与加载

```yaml
runConfig:
  enabled: false
  toolEnabled: false
```

`enabled` 是所有类型的总开关。`toolEnabled` 仅暴露原 `task_run_config` 和 `run-configuration`，旧 AI 工具仍只管理 LLM/命令，不扩大权限。弃用的 `androidEnabled` 仅为读取旧设置保留，不展示、不控制启停。

Toolbox 设置只保留总开关、AI 开关、诊断及打开同一管理窗口的快捷入口。统一 status 分别报告基础配置、Android 存储、设备发现、Android 执行、App 生命周期（androidLifecycle）和排序能力。新运行栏只有在宿主提供生命周期能力时才开放控制，不把旧宿主的启动作业冒充 App 状态。404/未知协议显示需要重载，不当成空库。刷新客户端不能替代宿主代码重载，重载/重启需另行确认。

## 数据、兼容与回退

| 数据 | 宿主域 | 兼容规则 |
|---|---|---|
| LLM/命令及原顺序 | `task_runner` v1 | 原 schema、ID 不变 |
| Android 完整记录 | `toolbox_android_run_configs` v1 | 原记录保留，仅增加可选字段 |
| 统一显示顺序 | `toolbox_run_config_view` v1 | 仅 order/revision，不复制任务 |

统一 UI 的 ID 为 `task:<encodeURIComponent(rawId)>` 或 `android:<encodeURIComponent(rawId)>`。相同原 ID 在两库可并存，旧 RPC/工具继续返回原始 ID。

初次读取不迁移或重写记录。用户拖动只提交统一顺序及 CAS revision，不双写两任务库的 taskOrder。新项按库内次序追加；来源暂不可用时保留顺序引用，不当作删除。元数据不可用只禁排序；Android 库不可用不影响原 LLM/命令，不冒充“没有 Android 配置”。

回退独立插件：关闭 toolbox 接管 → 等待域释放（必要时经确认重启）→ 启用原插件。旧插件仍看到 LLM/命令及原库顺序；Android 与统一顺序保留在独立域，回到 toolbox 可恢复。不能改版本号、清库或双开 owner 绕过冲突。

**Toolbox 基础数据导入/导出/重置不包含这三个域及宿主开关。** 应按真实 backend/routes 独立备份，不把基础数据导出当任务库备份。本次不新增任务库导入导出。

## Android 字段

公共字段为名称、描述、作用域、工作区。Android 专属字段：

| 字段 | 含义 |
|---|---|
| Gradle 任务 | 单个 `assemble<Variant>`，如 `:app:android:assembleDebug`、`assembleBeta`、`assembleAlpha`、`assembleRelease`；不是任意 Shell 命令，不接受参数或多个任务 |
| APK 路径 | 工作区内单个 APK 的相对或绝对路径，不遍历猜选 |
| applicationId | 必须与 APK 清单中的实际包名一致 |
| 启动 Activity | `.MainActivity`、完整类名、包名匹配的完整组件名 |
| 高级 ADB 路径 | 已安装 adb 路径，留空自动发现 |
| 高级 APK 解析工具 | 已安装 aapt 路径，留空查 PATH、当前项目 SDK 和环境 SDK；不自动安装 |

工具发现顺序为：显式路径（指定后失败不悄悄换工具）→ 宿主 PATH → 当前工作区 `local.properties` 的 `sdk.dir` → `ANDROID_HOME` / `ANDROID_SDK_ROOT`。解析 Android Studio 的 Windows 转义、空格与 Unicode；只读取有界属性文件，不执行脚本、不修改环境。AAPT 在已安装 build-tools 中按版本查找，优先稳定版；找不到时仍给出明确错误，不自动下载 SDK。

保存只验证配置字段，不构建或连接设备；缺少必填项、任务语法或 APK 文件名错误时，显示具体字段原因，不把运行说明当作错误提示。跨类型另存为保留原配置。

设备列表仅含 ADB 已连接真机、已启动模拟器及已连接 Wi-Fi 设备。只有 `device` 可运行，`offline/unauthorized` 显示原因且禁用。不启动模拟器、不配对、不广播。

设备只在顶部运行栏中选择，配置编辑窗口不再保存“首选设备”，也不会自动使用旧配置中的 deviceSerial。当前会话内仍记住显式选择，无选择时不取第一台。已选设备与列表仅显示型号，不显示序列号或 IP；型号缺失显示“未知型号”，离线/未授权保留状态提示。内部选择和运行始终使用精确 serial，同型号设备不会合并。断开后保留原型号和选择身份并禁运行，同一 serial 恢复才可用。刷新按钮位于设备下拉菜单搜索框右侧，刷新保持菜单、搜索词和当前选择；仅选中 Android 且页面可见时的自动刷新行为不变。

全局配置在当前会话工作区执行；workspace 配置必须匹配。新会话页须明确工作区和设备，绑定真实会话后再启动；无工作区拒绝，不回落 DSH 自身目录。

## Android 会话作业

```text
preflight → build → apk → install → verify → launch
设备/路径检查 → Gradle → APK清单 → 安装 → 验证包存在 → 启动
```

- 一次点击创建 session-owned job，requestId 防重发；阶段与日志来自实际后台结果，不模拟进度。
- Android 手动运行的失败、退出和停止均不向会话注入消息、不自动唤醒 AI；错误仍通过 UI 浮层、下拉详情和作业日志反馈。保留后台完成等待器以抑制宿主默认通知；普通命令原有 notifyLlm 行为不变。
- 使用真实 subprocess.resolveExecutable/spawn、stdio、graceMs、done 退出结果和 collected 输出，不使用猜测式 run adapter。
- 当前会话 sandboxPolicy 是权限来源，受限模式必须 sandbox.confine；失败关闭，不自动提权或回退不受限进程。文件沙箱不隔离 ADB 设备副作用，精确 serial 仍是必要边界。
- Windows 使用工作区 gradlew.bat 与系统命令解释器，其它平台使用 gradlew；任务语法严格验证，不支持的路径元字符明确拒绝。
- 支持单个 Debug 或非 Debug APK：aapt 读取实际清单并校验包名，不以构建任务名称判断可安装性，也不要求 `android:debuggable=true`。再次检查同一设备及 APK 未替换后安装；这不是调试器附加流程。
- 仅 `adb -s serial install -r`，不卸载/清数据/降级/点击授权；pm path 验证包后 am start -W 确认 Status: ok。exit=0 但有明确 Error 仍失败。
- 每阶段保留真实退出码、信号、权限及输出；非零/超时/取消停止后续步骤，缺退出码不当成功。
- 原运行栏的“停止”控制本次目标 App，不只是本地构建进程。停止不是安装事务回滚，不恢复旧 APK、不卸载或清应用数据。
- 新会话页的发现仅对已注册工作区按部署默认 policy 执行固定 adb devices -l，不自动扩大权限。

## Android 运行栏状态

保持原主题配色：不新增绿色运行底色或红色停止底色。**标题栏仅保留设备选择、运行配置选择和运行/重新运行/停止控件**，不显示独立阶段、错误、加载或宿主提示文字。状态通过按钮图标、动画、禁用状态及浮层 Tooltip 表达：

| App 阶段 | 主按钮 | 停止按钮 | 含义 |
|---|---|---|---|
| 无运行记录 | 播放 | 不显示 | 明确选择设备后启动 |
| deploying | 转圈、禁用 | 可停止 | 正在检查/构建/安装/启动 |
| running | 重新运行 | 可停止 | 已确认目标 App 进程存在 |
| stopping | 转圈、禁用 | 禁用 | 停止处理中，不能提前宣称成功 |
| exited/stopped | 重新运行 | 不显示 | 已确认退出/停止 |
| unknown | 刷新 | 重试停止 | 连接或观测失败，不等于已退出 |
| failed | 重试运行 | 依目标状态而定 | 显示具体失败阶段 |

App phase 与宿主 job.status 分开。安装/启动完成不再意味着生命周期结束。App 在后台仍有进程时仍是运行状态，不把“失去前台”当作退出。

错误反馈不占标题栏：新发生的异步失败通过宿主 Toast 提醒，同 runId 与错误内容去重，不随轮询重复弹出；初次恢复的历史错误不弹窗。当前配置的完整阶段、错误与不可用原因可以从运行配置下拉菜单的“当前配置运行详情”回看，长路径可折行/滚动/复制。设备查询失败和断开原因在设备菜单或 Tooltip 查看，折叠控件仍只显示型号。恢复失败时原主按钮槽提供刷新，不额外增加标题栏提示或操作区。

### 固定目标与可靠观测

- 每条运行冻结 serial、数字 userId、applicationId、component、ADB 路径、会话 owner 与工作区。Android user 在准备时查询一次，后续命令显式同一 user，不使用 all。
- 按精确包名查询当前 user 的唯一数字 UID，再用数字 UID/PID 进程列表观测，覆盖自定义进程名与同 UID 多进程。两次完整成功查询均无进程才判退出；启动期还需首次进程确认。
- APK 清单出现共享 UID、隔离进程或其它无法可靠归属的情况，安装前明确拒绝托管运行。设备不支持所需查询、输出截断、离线、未授权或身份变化时为 unknown，不猜测。
- 安装 APK 代码可能影响设备上的其它用户，install --user 不提供完全多用户隔离。宿主对相同 serial + applicationId 的已知活动运行采取排他保护。

### 停止与重新运行

- Stop 立即锁存意图，禁止新阶段；构建/aapt 可取消，正在执行的远端 install/start 使用独立有界等待，不能仅杀本地 adb 就宣称设备操作结束。
- 未触及 App 时只取消本地部署；已有设备效果时，对固定目标执行 force-stop 并确认进程消失后才 stopped。普通断连或停止验证失败保留 unknown 与目标占用，可重试。
- 如果 install/start 的远端操作曾超时，无法排除命令迟到完成，记录保留 mutationUnknown：即使稍后短暂无进程也不自动放锁或重新部署。当前版本不提供强制解除该不确定目标的按钮，需要先人工核实设备状态，不能把普通“重试停止”当作解除保证。
- Rerun 是一个宿主串行请求：校验最新已保存配置与版本 → 停止确认 → 完整 assemble/install/start → 继续观测。没有自动 clean、卸载或清数据。目标包/工作区改变时拒绝旧目标 rerun，要求显式新运行。
- 同 requestId 先查回执再读取配置；编辑/删除配置不会让请求重放变成第二次安装。旧 runId 不能停止新 generation。

### 恢复与生命周期边界

- 页面挂载/重连/切会话先 hydrate host runs 再开放 Android Run；刷新页面不会自动再部署。状态按 runId/generation/revision 防止迟到响应覆盖。
- 被删除配置的活动运行保留临时条目供停止，不写回任务库。页面关闭仅停浏览器订阅，不停止 App。
- 总开关关闭禁止新准入，但不擅自 force-stop；同一宿主实例再次开启可恢复 ledger。真正卸载重建或 DSH 重启不保证恢复，不自动认领设备上已运行 App。
- 部署总超时只约束部署，App 正常运行不受十分钟硬超时；每次观测与停止有独立短超时。
## 接口

Connection channel `/api`，namespace `dsh-toolbox/run-config`：

- `status`：无任务内容的能力状态。
- `configs/list/create/update/delete/duplicate/reorder`：qualified ID，路由至原存储。
- `configs/run`：id/sessionId/requestId/deviceSerial（Android 必需），返回 Android runId/jobId 与生命周期快照；命令保留 jobId，LLM 走 composer。
- `configs/devices`：sessionId，或已注册 workspacePath；可指定 adbPath。
- `configs/job`：按 sessionId/runId 查询 App 快照，兼容 jobId，包含有界作业日志。`configs/runs`：仅恢复当前会话的活动/未知运行与每配置最新终态，不携带完整日志。
- 快照中的 currentRunId/slotRevision 是配置槽位的权威状态，独立于单次运行 generation/revision；重新运行预检失败时可恢复旧 App 的停止入口，迟到旧回执不能抢回新一代控制权。
- `configs/stop`、`configs/rerun`：sessionId/runId/requestId；rerun 可带 expectedUpdatedAt，返回 accepted + run 快照。受理不代表 App 已停止。
- 旧 `configs/cancel` 对 Android 委托同一停止入口，不能绕过设备清理。

旧 task-runner 端点及 task_run_config 保留。Android 旧同步执行缺少会话/requestId 时拒绝；结构化错误只透传已知 code/stage/exitCode，不泄露堆栈或任意对象。

## 来源与验证

原 UI/业务来自 [xiaoso456/dsh-run-config 0.2.4](https://github.com/xiaoso456/dsh-run-config/tree/13ea004833c7ef51b37b8cacc3869d1f0d5a414b)，MIT Copyright (c) 2026 xiaoso，[许可](<../LICENSES/dsh-run-config-MIT.txt>)随包分发。

修改后运行 `pnpm run build`、`pnpm run check`、`pnpm test`。测试使用隔离内存域、真实宿主 API 形状的进程 fake、jsdom/React，不操作用户任务库或设备。实际宿主重载与真机运行必须另行确认；自动化通过或隔离 UI 截图不等于真机验收。

## 隔离 UI 验证截图

下图使用实际生成的客户端组件、React 与模拟宿主数据；宿主基础控件和图标在测试夹具中替代，不能视为真实 profile 已重载或真机运行验收。

![原窗口中的第三种 Android 类型](<images/run-config-unified-editor.png>)

![仅显示型号、刷新位于搜索框右侧的设备选择器](<images/run-config-device-picker-compact.png>)

![窄标题栏仅保留三个功能组](<images/run-config-controls-only.png>)

![完整错误位于下拉浮层，不占标题栏](<images/run-config-error-popup.png>)

以上使用生成后的真实 RunControl/RunCombo/DevicePicker 与模拟宿主数据，验证 320/360/525px 下的长错误、长配置名、运行中与能力缺失等场景。隔离截图不等同于真实宿主和设备的验收。
