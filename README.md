# DSH Toolbox

DeepSeek Harness Web GUI 的可选工具箱。提供模型选择器增强、工作区单列表快捷切换、请求身份改写，以及默认关闭的统一运行配置模块：LLM、命令、Android 应用共用原下拉框、编辑窗口和运行按钮。Android 仅在存储上独立，不再有单独设置页。运行配置移植自 `@xiaoso/dsh-run-config@0.2.4`，详见[接管与回退指南](<docs/run-config.md>)。

这个包刻意保持通用：客户端功能注册表已为后续模块（例如消息编辑/回滚）预留位置。

## 新增能力

- **按提供方、模型名称或模型 ID 搜索。** 多个空格分隔的词按“与”关系组合；`@provider` 把某个词限定在提供方字段。
- **持久化自定义分组。** 一个模型可以属于多个组；分组顺序和折叠状态保存在本机。
- **虚拟“未分组”视图**，用于收纳未被任何自定义分组引用的模型。
- **不可删除的“全部”视图**，以及宿主原有的提供方视图。
- **提供方标题显示数量并支持折叠**；排列为“折叠图标 → 名称 → 数量”，点击整行（名称、图标或数量）即可折叠。模型行缩进到分组名所在的一列，展开后形成清晰的“分组 → 模型”两级层次，折叠图标只占左侧空槽。打开菜单时默认只展开当前选中模型所在的提供方，其余提供方折叠。
- **自定义分组折叠控件位于标签栏**，不再在列表上方重复显示分组名称和数量。
- **设置标签页**，在「模型分组」管理分组并控制模型分组增强，在「请求身份改写」管理规则，在「运行配置」启用接管和 AI 管理，在「手机访问」配置手机访问期间全局停用的插件，并在「其它设置」控制工作区单列表快捷切换以及基础数据导入、导出和重置（不含运行配置库、手机访问配置及其开关）。
- **请求身份改写**：按 URL 子串匹配改写 `User-Agent`（可附加静态请求头），同时覆盖模型发现与对话请求；默认零规则、零副作用，可在设置页增删改、排序并一键验证。关闭身份改写后，相关规则、测试和诊断设置会隐藏，重新开启后恢复。
- **兼容 `dsh-model-search`**：如果该插件已经提供搜索框，DSH Toolbox 会复用它，而不是再注入一个重复的搜索框。
- **工作区单列表快捷切换**：工作区标题栏的搜索与视图选项之间新增列表图标；点击切换到原生“单列表”，再次点击恢复之前的“按工作区”或“按工作区树”。原生视图菜单仍可使用；按钮状态跟随菜单选项同步。该功能可在「其它设置」独立关闭或重新启用。

## 刻意不做的事

- 不修改、添加、删除或重排宿主模型记录。
- 不修改 `app.asar`，不直接改写 profile 文件；设置保存和手机模式的插件开关通过宿主公开管理接口持久化。
- 不把模型配置上传到任何地方。
- 不替换 React 渲染的模型行。原生行保留自己的点击处理器，因此选择模型仍会执行 DSH 自己的切换逻辑。
- 不会把一个模型物理复制到多个 DOM 分区。一个模型可以在配置中属于多个组，但当前视图只显示它一次；在 React 持有列表的前提下，这是唯一安全的做法。

## 环境要求

- 带 Web GUI 和 `0.2.1-rc.2` 所用客户端 slot API 的 DeepSeek Harness Desktop Next。
- 开发和运行需要 Node.js 22+；DSH 版本范围为 `>=0.2.1-0 <0.3.0-0`。

直接依赖为 `@deepseek-ai/schemastery` 与 `zod`。运行配置通过宿主 storageDomain 服务存储，启用后按需加载宿主 tools／llm 模块；这些宿主包声明为 optional peer，并关闭本仓库的自动 peer 安装，避免产生宿主副本。缺失依赖不影响其它 toolbox 功能。`jsdom`、`react`、`react-dom` 是 DOM 测试依赖。客户端通过宿主加载器复用 React，运行 UI 按需使用宿主 primitives，不捆绑宿主副本。

## 开发

```powershell
cd packages/dsh-toolbox
pnpm install
pnpm run check
pnpm test
```

`client.js` 由 `src/` 中可读的 ES 模块生成，因为 DSH Web 加载器为每个插件提供一个经典脚本入口。修改 `src/` 后：

```powershell
pnpm run build
pnpm run check
```

这个构建只是有意保持很小的本地转换，不是通用打包器：它会重写相对导入/导出，包装每个源模块，并生成 `window.__ModuleLoader__.load` 工厂。`client.js` 过期时，`pnpm run check` 会失败。

## 安装到 profile

当前工作区的 `desktop` profile 已通过 `plugin_manager` 以 `link:` 方式安装本包；安装结果 `application=applied`、`warnings=[]`。修改 `src/` 并重新构建后，需要重新加载客户端 bundle（禁用/启用 bundle，或重启 DSH）才能看到最新界面。

在其他 profile 中，使用与其他本地插件相同的 Loader 路径把它作为本地 bundle 安装。bundle patch 为：

```yaml
- insert:
    - id: dsh-toolbox
      name: dsh-toolbox
```

客户端声明为：

```json
{
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": {
      "platform": "web",
      "immediately": true,
      "inject": [
        "@deepseek-ai/dsh-client-ui-slots",
        "@deepseek-ai/dsh-client-ui-settings",
        "@deepseek-ai/dsh-client-locale"
      ]
    }
  }
}
```

manifest 同时把 slots、插件设置页和 locale 客户端包列为 inject，确保本模块应用前这些服务和界面已经存在。

## 使用

1. 打开输入区的模型下拉菜单。
2. 在工具箱搜索框中输入。搜索覆盖提供方名称、提供方 ID、显示名和模型 ID。存在查询词时搜索整个目录，而不只是当前分组；清空后回到当前分组。
3. 使用标签页：
   - **全部**：所有模型；默认只展开当前选中模型所在的提供方。
   - **自定义分组**：仅显示该组的模型。
   - **未分组**：未分配给任何自定义分组的模型（启用时显示）。
   - **提供方**：宿主原有的提供方分区。
4. 提供方标题的排列为“折叠图标 → 名称 → 数量”。点击名称、图标或数量任一位置都能展开/折叠该提供方；数量表示该提供方中有多少模型匹配。
5. 自定义分组的折叠按钮位于标签栏右侧（齿轮左边），不再在列表上方显示重复的“分组名 + 数量”行。
6. 点击模型菜单的齿轮打开 **插件 → dsh-toolbox** 详情内的配置页；也可从账号菜单进入 **设置 → DSH Toolbox**。设置页不依赖旧版“内置插件”页签。
7. 该标签页顶部有五个子页签：**模型分组** / **请求身份改写** / **运行配置** / **手机访问** / **其它设置**，默认打开上次停留的子页签。
8. 在「模型分组」子页签中：
   - 创建、重命名、删除、拖拽或用箭头排序分组。
   - 选择一个分组，然后搜索并勾选模型来分配成员。
   - 使用“加入全部结果”/“移出全部结果”进行批量修改。
   - 设置默认打开视图，以及是否显示虚拟“未分组”分组。
   - 清理已经无法解析的模型 key。
9. 在「模型分组」子页签中可关闭或重新启用模型分组增强；在「其它设置」子页签中可关闭或重新启用工作区单列表快捷切换。关闭后会清理当前页面上对应的增强，重新启用后重新扫描宿主结构。「其它设置」还可复制/下载基础数据 JSON，粘贴/选择 JSON 导入，或恢复基础数据默认值；这些操作不包括运行配置库及其宿主开关。旧版模型配置 JSON 仍可导入，但只改模型分组。

删除分组只删除分组成员关系，绝不会删除模型，也不会修改宿主的模型目录。

## 手机访问期间停用插件

入口：**插件 → DSH Toolbox → 手机访问**。默认关闭、名单为空。选择第三方插件条目并保存后，手机直接打开 DSH 网页时可全局停用；最后一个手机页面离开后恢复。电脑端同样受影响，原本关闭的插件不会被自动打开。

正常离开宽限 5 秒；手机页面可见时每 20 秒发送心跳，无心跳默认 120 秒恢复（可设 60–600 秒）。锁屏、切换后台和断网也可能触发超时。停用/卸载 Toolbox 前，应先关闭这个功能，保存并等待恢复记录清空。配置与恢复记录不包含在基础数据备份或重置中。详见[手机访问规则与限制](<docs/mobile-mode.md>)。

## 工作区单列表快捷切换

展开工作区侧栏后，点击搜索图标右侧、视图选项左侧的单列表图标，可切换到原生的“分组方式 → 单列表”；再次点击恢复进入单列表前的分组方式。若插件首次加载时已经是单列表且没有保存过此前的分组方式，默认恢复“按工作区”。原生视图选项菜单仍保持可用，排序和归档筛选等状态不受影响；侧栏折叠时不注入该按钮。

本功能针对 DSH Desktop Next `0.2.1-rc.2` 的原生工作区结构与视图 store；宿主更新后若结构不再匹配，会停止注入而不是改写未知控件。按钮只通过宿主自身的 `setGroupBy` action 切换视图，上一种分组方式存放在插件独立键 `dsh-toolbox:workspace-last-group-by:v1`，不会改写宿主视图持久化 JSON 的其他字段。

## 请求身份改写（User-Agent）

部分第三方中转站按**客户端指纹**放行，只接受官方 CLI 的 `User-Agent`，其余客户端一律 401。宿主在 `dsh-llm-pi-ai` 的模型发现与对话请求里先合并 provider `headers`、最后才写入自己的归属 UA，所以**任何 header 层插件都改不掉 UA**。本模块包装 `globalThis.fetch`，位于所有 header 合并之后，因此能同时覆盖模型发现（`{baseURL}/models`）与对话请求。

要点：

- **默认没有任何规则**：新装或未配置时不改写任何请求。`identity.enabled` 默认为 `true`，但 `rules` 为空，等价于零副作用。
- **匹配**：`urlPattern` 是大小写不敏感的子串；多条命中时取最长的 pattern（最具体优先）。只改写 `http:` / `https:`。
- **保留头**：`authorization`、`proxy-authorization`、`x-api-key`、`api-key`、`cookie`、`set-cookie`、`host`、`content-length`、`connection`、`transfer-encoding` 永远不被覆盖；保存时丢弃并在界面提示。
- **未命中零副作用**：包装把原始参数直接转交原生 fetch（引用相同），不重建 `Request`、不复制 body、不缓存 `Response`，SSE 流式行为不变。命中且带 body 时按 Node 约束补 `duplex: 'half'`。
- **热生效**：每次请求都重新读取配置引用，改规则不需要重启。
- **可还原**：停用或卸载后下一次请求即恢复宿主 UA；若另一个插件在本插件之上又包了一层 fetch，卸载只把本插件变为透明，不强行覆盖外层。

### 配置位置

DSH 0.2.x 的设置命名空间由**插件条目 id**决定，没有独立注册命名空间的接口，因此配置落在本插件条目 `dsh-toolbox` 的 `identity` 段（volatile settings），而不是 `docs/request-identity.md` 最初建议的独立 `dsh-toolbox:identity:v1`。它保存在 profile patch 的用户层，与浏览器 `localStorage` 里的分组配置互不影响。

```yaml
dsh-toolbox:
  identity:
    enabled: true
    diagnostics: false
    rules:
      - id: agentrouter
        enabled: true
        urlPattern: agentrouter.org
        userAgent: claude-cli/1.0.60 (external, cli)
        headers: []
        note: AgentRouter 只放行官方 CLI 指纹
```

### 设置页

`设置 → DSH Toolbox` 的「请求身份改写」卡片支持：总开关、规则增删改与上下排序、单条启用/停用、保留头提示、从 provider 一键生成规则（取 `baseURL` 的 host）、诊断日志开关，以及「测试」按钮。测试会真实发一次**不带凭据**的 `GET`，显示状态码、响应前 200 字符，以及宿主原始 UA 与改写后 UA——这两者在包装内就地抓取，因此能自证。

判定方式：直连仍返回 `unauthorized client detected` 表示仍被指纹拦截；返回 `未提供令牌` / `无效的令牌` 说明已进入上游鉴权层，UA 改写已生效。

### 宿主接口

静态客户端没有 `host.call` 通道，因此通过两个同源 HTTP 路由读写：

- `GET|POST /api/dsh-toolbox.identity`：读取/写入身份配置；响应包含 `revision`、`providers` 与命中统计。
- `POST /api/dsh-toolbox.identity-test`：执行一次真实探测。

两个路由只接受 **loopback Host**，且带 `Origin` 时必须与 Host 相同（防 DNS rebinding 与跨站写入）。

### 生效时机

宿主半侧在 DSH 启动时加载，修改插件宿主代码后需重启 DSH；客户端 bundle 需重新加载（禁用/启用 bundle 或刷新页面）。设置页在宿主半侧未就绪时会明确提示，而不是静默失败。

## 分组语义

- **全部**视图是虚拟的，不能删除。
- 自定义分组按 `order` 排序；拖拽和箭头按钮会重新编号。
- 一个模型可以被多个自定义分组引用。
- “未分组”是虚拟的，只包含未被任何自定义分组引用的模型。
- 打开菜单时只展开当前选中模型所在的提供方；没有选中模型或选中模型不在当前视图时，展开第一个有匹配的提供方。
- 搜索时忽略提供方折叠以展示全部匹配结果；清空搜索后恢复之前的折叠状态。
- 当提供方标题被设置隐藏时（自定义分组且 `preserveProviderGroups=false`），提供方折叠会被禁用，避免出现没有标题可点开、模型却被隐藏的情况。
- 失效的模型 key 会保留并标记为“模型已不存在”，直到你明确清理。这样即使提供方修改了 ID，也不会静默丢失配置。
- 折叠自定义分组会持久化其 `collapsed` 标志；折叠按钮在标签栏。提供方折叠只在当前会话内有效。

## 数据与限制

插件的本地数据保存在带命名空间的 `localStorage` key 中：

- `dsh-toolbox:v1`：分组配置，JSON 版本 1。
- `dsh-toolbox:catalog:v1`：最近一次观察到的模型目录，供模型菜单关闭时的设置页使用。
- `dsh-toolbox:workspace-last-group-by:v1`：上次使用的工作区分组视图。
- `dsh-toolbox:settings-tab:v1`：上次打开的设置子页签。
- `dsh-toolbox:features:v1`：模型分组和工作区单列表快捷切换的独立全局开关。

「其它设置」的基础数据文件（格式仍为 v1）包括上述五项及宿主保存的 `dsh-toolbox.identity` 规则；不包括运行配置库、接管与 AI 开关、运行时命中统计、宿主 provider 凭据。运行配置页签导出时投影为 `groups` 以兼容旧版，不改变本地记忆。旧版完整数据文件缺少功能开关时按默认开启兼容；旧版模型配置 JSON 不包含也不修改功能开关。自定义身份请求头**值**会被导出，应像敏感配置一样保管。完整数据导入/重置需要宿主身份路由可读可写；失败时尽力回滚并在无法确认恢复时提示人工核对。完整文件上限 8 MiB；旧版模型配置 JSON 保持 256 KiB 导入上限且不触及其它数据。已有损坏的本地配置不会被静默替换为默认值导出。

模型配置的旧版导入校验严格，且在任何写入之前执行：

- 最大 256 KiB。
- 最多 64 个分组。
- 每组最多 5,000 个模型 key。
- 分组名称最多 80 个字符。
- 未知字段、重复分组 ID、保留 ID、错误类型和更高版本的配置都会被拒绝。
- 模型 key 会被规范化、去重并限制长度；导入失败会保留原有配置。

目录缓存只是便利设施。插件永远不会重写宿主的模型配置或凭据。

请求身份改写的配置**不**放在 `localStorage`，而是 profile patch 的 `dsh-toolbox.identity` 段。服务端与设置页使用同一套校验：

- 最多 32 条规则，每条最多 16 个自定义头。
- `urlPattern` 200 字符、`userAgent` 300 字符、头名 64 字符、头值 1024 字符、备注 200 字符。
- 头名必须是合法 HTTP token；头值不得含控制字符；`urlPattern` / `userAgent` 不得含控制字符。
- 规则 id 不区分大小写且必须唯一；界面会从 pattern 自动生成并去重。
- 保留头在保存时被丢弃（不是拒绝），并在界面提示具体名字。

## 扩展点

`src/features.js` 中包含功能注册表：

```js
export const features = [settingsPanelFeature, modelGroupsFeature, workspaceFlatToggleFeature, runConfigFeature]
```

每个功能拥有自己的 `id` 和 `apply(ctx, helpers)` 清理逻辑；feature 的 `inject` 元数据不是自动依赖调度，额外服务须在 feature 内通过子作用域注入。纯客户端模块可以追加，涉及宿主的能力则需相应宿主入口：

```js
export const features = [settingsPanelFeature, modelGroupsFeature, workspaceFlatToggleFeature, runConfigFeature, messageEditFeature]
```

宿主入口导出 `Config` 的 `identity` 和默认关闭的 `runConfig` volatile 段。请求身份改写和运行配置使用独立生命周期；设置写入使用字段级 mutation，不互相覆盖。运行配置存储仍为 `task_runner` v1，独立于浏览器基础数据。

## 兼容性与失效模式

增强只针对原生菜单的稳定部分：

- 模型面板 `[role="menu"][id$="-models"]`；
- 提供方分区 `section[data-menu-group]`；
- 模型行 `button[role="menuitemradio"]`；
- 带 `data-provider-id` 和 `data-model-id` 的提供方/模型身份 span。

当 React 打开、刷新或过滤列表时，`MutationObserver` 会重新应用视图。如果宿主的 DOM 结构发生变化，控制器只记录一次诊断信息，并保持原生菜单不变。它从不替换菜单或 React 节点，并在菜单关闭或插件销毁时移除所有注入节点、监听器、样式和隐藏属性。

`dsh-model-search` 兼容采用检测方式（`[data-dsh-model-search]`、`[data-dsh-plugin="dsh-model-search"]`、`.dms-wrap`、`.dms-input`、`[class*="dms-"]`），不导入或调用该插件的私有 API。

## 手动验收清单

- [ ] 打开模型菜单；分别按提供方、显示名和模型 ID 搜索。
- [ ] 确认列表上方不再有“全部模型/分组名 + 数量”的重复标题行。
- [ ] 确认提供方标题顺序为“折叠图标 → 名称 → 数量”，点击名称、图标、数量都能折叠且弹窗不关闭。
- [ ] 默认只展开当前选中模型所在提供方；其余提供方显示标题和数量但折叠。
- [ ] 搜索其他提供方的模型时结果可见；清空后恢复原有折叠状态。
- [ ] 创建两个分组；把同一个模型放进两个组；切换标签页。
- [ ] 使用标签栏折叠按钮折叠自定义分组；重新打开菜单确认状态保存。
- [ ] 拖拽调整分组顺序；重新打开菜单确认顺序。
- [ ] 选择一个模型，确认宿主模型切换仍然有效。
- [ ] 删除一个分组；确认宿主模型目录中没有模型消失。
- [ ] 导出、恢复默认、导入；确认非法 JSON 会保留旧配置。
- [ ] 打开 设置 → DSH Toolbox，重复一次分组编辑。
- [ ] 如果安装了 `dsh-model-search`，确认只出现一个搜索框。
- [ ] 禁用插件，确认原生菜单恢复原样。
- [ ] 在设置页用「从 provider 生成」创建一条 `agentrouter.org` 规则并保存。
- [ ] 点「测试」：显示状态码与改写前后的 UA；不再出现 `unauthorized client detected`。
- [ ] 在 `agentrouter` provider 上点「获取可用模型」，返回模型列表。
- [ ] 选该 provider 的模型发一句话，流式输出正常、不卡顿。
- [ ] 关闭总开关或删除规则后，下一次请求恢复宿主 UA。
- [ ] 未配置规则的其它 provider 行为与安装前完全一致。
- [ ] 停止插件（重启宿主）后 `globalThis.fetch` 恢复为原生函数。

## 许可证

MIT，见 [LICENSE](./LICENSE)。
