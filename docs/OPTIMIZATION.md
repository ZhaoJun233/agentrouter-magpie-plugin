# 优化与兼容边界

**0.2.2** 新增[签到奖励](../README.md#签到奖励)展示，合并同一账号的并发登录。首次使用请查看[账号导入向导](../README.md#账号导入向导与文件预检)。已有账号升级时保留原记录，无需重新添加。

[登录与凭据边界](#3a-020-登录与凭据边界) · [升级与回退](#11-升级与回退) · [版本验证记录](#12-维护者的原生验证)

[使用说明](<../README.md>) · [版本记录](<../CHANGELOG.md>) · [MIT 许可](<../LICENSE>)

本文说明 **0.1.19** 的 Gemini Native Schema 数值约束归一化（[request.mjs](<../request.mjs>)）与瞬态错误正文防误判 413 `request_too_large` 隔离（[response.mjs](<../response.mjs>)），**0.1.18** 的余额查询成功缓存（5 分钟）与阿里云 WAF 退避冷却（10 分钟）、兼容 Magpie `keepLast` 历史余额保留（`asks again` / `signIn: "kept"`）、站内接口中性请求头与恢复指引，**0.1.17** 的 Antigravity（`agy`）与多客户端请求头预设、Gemini 专用隔离及「自定义请求头」提供商面板，**0.1.16** 的余额查询超时预算与回退优化、401 `unauthorized client detected` 防误标过期与面板首屏稳定化，0.1.15 的控制面与本地文件安全加固、Magpie 市场元数据与 `fellBack` 缓存保护、Anthropic 纯模型适配、`gpt-6.2-sol`/`gpt-6.2-astra` 元数据升级及 `/responses/compact` 与工具 Schema 清理，0.1.14 的同模型后缀放行（`allowModelSuffixes`）与模型错配提醒（`modelMismatchNotifications`）、0.1.13 的实际模型校验与可配置错配重试、0.1.12 的登录占位 `0 / 0` 余额防覆写与 WAF 错误透传修复，以及延续的 0.1.11 上游 Gemini Native（`@ai-sdk/google` + `/v1beta`）自动适配、可选会话资源清理、中文功能选项、可配置限流等待、站点选择、系统访问令牌接入与兼容能力。下文保留既有优化与安全边界，示例不含真实请求、账号或凭据。

0.1.19 解决两类线上兼容性问题：（1）Antigravity（`agy`）等客户端按 proto3 JSON 规范将 Gemini Schema 的 `int64` 字段（如 `maxItems`）序列化为字符串（`"12"`），触发 AgentRouter `gemini-4-carbon` 渠道 HTTP 400 `value at properties.steps.maxItems must be a number`。在 [request.mjs](<../request.mjs>) 中为 `POST .../models/*:generateContent` / `:streamGenerateContent` 新增 `normalizeGeminiSchemas()` 与 `prepareGeminiRequest()`（32 MiB / 2s 有界读取 + 快速正则短路），仅将工具声明与 `responseSchema` 中的数值约束关键字（`minItems`/`maxItems`/`minLength`/`maxLength`/`minProperties`/`maxProperties`/`minimum`/`maximum`/`exclusiveMinimum`/`exclusiveMaximum`/`multipleOf` 及 snake_case）转为 JSON 数字，不触碰 `default`/`enum`/`example`/`const` 等数据关键字，也不对 Gemini 正文执行 Responses 过滤或历史内联；（2）当上游 429/500/502/503/504 瞬态错误的原文或 `code` 含有命中 Magpie 宿主 `bodyCapWords` 的短语时，宿主可能误将 503 繁忙改写为 413 `request_too_large`，诱发 Codex 误触发上下文压缩循环。在 [response.mjs](<../response.mjs>) 的 `transientFailureResponse()` 中镜像 `BODY_CAP_WORDS`，将命中时的截断（256 字符）URL 编码原文移入响应头 `x-agentrouter-upstream-error`，保持原始瞬态状态码与排障信息。已在 `wap-vps` 完成 `0.1.19-dev.1` 生产试部署复审。

0.1.18 响应 [Issue #27](https://github.com/ZhaoJun233/agentrouter-magpie-plugin/issues/27) 解决 `/api/user/self` 在阿里云 WAF 短时放行票据过期与高频轮询下触发滑块后、Magpie 丢失上次成功余额且缺乏恢复指引的问题：在 [index.mjs](<../index.mjs>) 为每个插件实例引入基于凭据 SHA-256 摘要的有界 `createUsageCache`（上限 128 条，5 分钟成功缓存 + 10 分钟 WAF 退避冷却；更新 `cookie`/`accessToken`/`userId`/`site` 立即失效冷却，`expired` 清除缓存不进冷却）；在 WAF 拦截返回 `signIn: "kept"` 并附带 `WAF challenge, asks again after cooldown` 以触发 Magpie 原生 `keepLast` 保留历史余额与 `asOf`，同时展示最新累计消耗与控制台/临时重抓 `cookie` 恢复路径；并将 `userHeaders()` / `signIn()` 改为中性站点头 `SITE_API_HEADERS`（不再向 `/api/user/*`、`/api/log/*` 发送模型网关的 `codex_cli_rs` 与 `originator`）。已在 `wap-vps` 完成 `0.1.18-dev.1` 生产试部署复审（4 个账号历史余额恢复显示并展示最新累计消耗）。

0.1.17 响应 [Issue #26](https://github.com/ZhaoJun233/agentrouter-magpie-plugin/issues/26) 新增 [headers.mjs](<../headers.mjs>) 与「自定义请求头」面板（`ui/request-headers.{html,js,css}`）：在保持默认 `headerPreset: "codex"` 与 `geminiHeaderPreset: "inherit"` 零回归的基础上，提供 `codex`、`agy`、`agy-hub`、`agy-sdk`、`claude-code`、`opencode`、`none` 预设及 `geminiHeaderPreset`（仅 `/v1beta`）、多行/对象 `customHeaders`/`geminiCustomHeaders`、`userAgent`/`geminiUserAgent` 语法糖与账号级 `metadata` 覆盖；非 Codex 预设或自定义 UA 自动抑制默认 `originator: codex_cli_rs`（显式配置除外），限制 32 KiB / 64 条并在运行时与面板保存校验中拦截保留凭据及传输头。同时如实记录 2026-12-07 实测结论：`codex`/`claude-code`/`opencode` 放行，公开候选 `agy` UA 暂仍被上游以 `401 unauthorized client detected` 拒接，用户可通过开放的自定义请求头随时调整，无需等待插件发版。

0.1.16 解决两类线上高频问题并优化面板首屏表现：（1）将余额查询与普通模型请求超时的 30s 上限解耦，设立 `USAGE_BUDGET_TIMEOUT = 15s`、`USAGE_STEP_TIMEOUT = 6s`、`USAGE_STAT_TIMEOUT = 4s`（严格低于 Magpie 20s 宿主超时上限），全链路通过 `AbortSignal.any` 透传 `options?.signal`，并在存在 API Key 时优先请求轻量的 `/v1/dashboard/billing/usage`、失败或无 Key 时再回退 `/api/log/self/stat`，解决 WAF 拦截 `/api/user/self` 后慢统计接口导致 `context deadline exceeded` 的问题；（2）在 [response.mjs](<../response.mjs>) 以 64 KiB / 2s 有界读取识别 `401 unauthorized client detected`，转为 HTTP `400` 并附带 `X-Magpie-Sign-In: kept`，防止关闭 `send-codex-headers` 或使用非白名单 `User-Agent` 时导致 Magpie 误把全部正常账号标为过期并连锁切号（同时在 `modelsOf` 与开关说明明示该风险）；（3）默认以开启态绘制 `ui/model-guard.html` 消除高度跳变，并与 `--magpie-card` 卡片背景融合，同时指出旧版弹窗重叠属于 Magpie 上游 `#7570` 宿主 CSS 问题。

0.1.15 在仓库安全审查与生态对标基础上实施三项核心加固与兼容性升级：（1）修复 `pr-policy.cjs` 多层 HTML 注释循环剥离、`local-checkin.mjs` 描述符优先打开消除 TOCTOU 竞态，以及 `index.mjs` 控制面/目录 `redirect: "error"`、错误回显收敛、`jsonOrText` 有界读取、URL 安全校验与保留头过滤；（2）补齐 `package.json` `magpie.{name,icon,summary}` 与 `auth.website`，为 `modelsOf` 兜底列表附加 `Symbol.for("magpie.fellBack")` 保护宿主缓存并接入 `signal`，更新 `gpt-6.2-sol`/`gpt-6.2-astra` 元数据、支持 `@ai-sdk/anthropic` 纯 Anthropic 模型及合法 Codex/Claude UA 透传；（3）在 [request.mjs](<../request.mjs>) 扩展 `/responses/compact` 与 `/responses/input_tokens` 兼容、无 `type` 纯 `{ id }` 引用保护、`custom_tool_call`/`additional_tools` 内联，以及随 `portableResponses` 启用的保守 `patchToolSchemas` 清理。

0.1.14 在实际模型校验中新增默认关闭的 `allowModelSuffixes` 开关与 `modelSuffix` 主名称匹配，以及默认开启的 `modelMismatchNotifications`（[model-notice.mjs](<../model-notice.mjs>)）日志与 `magpie.tag` 提醒。开启后缀放行时仅按提供商模型目录最长匹配或完整请求 ID 的 `-` 边界放行任意非空后缀（仅 `gemini-*` 允许省略 `google/` 前缀），保留原始响应并不追加重试；通知桥接全程非阻塞，不影响校验结论与零输出错误保留边界。细节见下文第 10 节和 [CHANGELOG](<../CHANGELOG.md#0114--2026-12-06>)。

0.1.13 新增默认开启的**实际模型校验**（[PR #24](https://github.com/ZhaoJun233/agentrouter-magpie-plugin/pull/24) / [Issue #23](https://github.com/ZhaoJun233/agentrouter-magpie-plugin/issues/23)），为原有“不自动重试”约定确立了明确的模型错配例外。`modelGuardEnabled` 默认开启，`maxModelAttempts` 是包含首次请求的总次数，最小 2、默认 3；3 不是设置上限。该变化会完整暂存成功 JSON / SSE 后再交付，延后流式显示，并可能因重复请求增加计费或重复上游内置工具动作。关闭校验恢复原有流式路径。细节见下文第 10 节和 [CHANGELOG](<../CHANGELOG.md#0113--2026-12-04>)。

0.1.12 在 `signIn()`、`balance()` 与 `usageOf()` 中排除 `/api/user/login` 占位 `quota === 0 && used_quota === 0` 导致的 `$0.00 / $0.00` 误覆写，在已确认 WAF 拦截时保留 `blocked` 原因并直接回退 `spendOf()`，并在非 WAF 场景且登录返回 `Set-Cookie: session=...` 时补查一次 `/api/user/self`（不发送空/过期 `Authorization` 头）。

0.1.11 针对上游 Gemini 模型自动路由至 `@ai-sdk/google` `/v1beta`，补充 1M 上下文、多模态输入、思考强度 `variants`、路径归一化、`x-goog-api-key` 注入及单元素数组错误封套识别；使用 Gemini 系列模型时请先接入 Agent（比如 Pi）再进行使用，详见 [CHANGELOG](<../CHANGELOG.md#0111--2026-12-03>)。

0.1.10 增加 `codex-session-repair` 有损清理开关和中文功能说明。开关默认关闭；其发送前删减不等同于恢复本地会话，具体边界见 [CHANGELOG](<../CHANGELOG.md#0110--2026-11-17>)。

## 1. 优化什么，不优化什么

0.1.9 支持在原生插件选项中保存 `retryAfterSeconds`，已识别的 429 缺省等待为 10 秒；账号设置可覆盖插件默认，上游明确等待优先。插件只传达等待提示，不重试请求。原版 magpie 0.1.3906 的 60 秒冷却下限需要单独的宿主修复，npm 插件升级本身不会修改宿主程序。

0.1.8 在 0.1.7 的站点选择与登录能力上增加「系统访问令牌（读取已有 Key）」方式，并移除未通过真实验证的 LinuxDo 手动 OAuth：API Key 保留原生单输入；GitHub 保留管理令牌 + 浏览器授权 + 完整手动回调；新方式只用站点、系统访问令牌、用户 ID 与可选 Key ID 只读读取账号已有 key。新国内站账号显式保存模型 API 地址，旧配置不迁移；同时包含 assistant 历史类型与 Windows 权限识别修复。下列有界响应处理与独立正文过滤能力继续保留。

这里的“优化”是减少错误归类和兼容处理中的误判、无界等待与信息丢失，不是增加上游额度或提高模型能力：

- **HTTP 200 不一定是成功回答。** 上游可能在 JSON 错误封套或 SSE 前导事件中报告失败。只识别明确、有限的错误依据，不从正常正文中搜索错误词。
- **诊断不能吃掉原始正文。** 请求改写与 JSON 诊断检查副本，设置字节和时间预算；不确定就放弃改写，让调用方继续读取原文。
- **历史 ID 不能任意删除。** 只有内容完整、形状已知的条目才能内联；服务端引用、推理和加密状态不能靠删字段恢复。
- **文本替换与历史内联相互独立。** 本地词表只修改获准的普通正文；内联开关不应改变文字过滤器识别空 `logprobs: []` 的能力。

本插件仍运行在既有宿主中，不新增独立服务、仪表盘、遥测或账号切换。除模型校验开启时明确错配的有界重复请求外，不为普通错误新增自动重试。历史处理仍保持上述无损边界；仅用户显式开启 `codex-session-repair` 时允许按其已说明范围删减发送副本，不能将这种有损结果当作上下文完整恢复。

完整 assistant 消息去掉顶层查找 ID 后，正文仍使用 `output_text` 并保留空注释/概率字段；不得误转为仅适用于其他角色的 `input_text`。此修复不改变 reasoning、引用和未知字段的保留规则，也不承诺不透明状态跨资源可用。

## 2. 参考来源与独立实现

设计参考 [AgentRouter-Codex-Filter](<https://github.com/alexcarterio/AgentRouter-Codex-Filter>)。参考审阅依据是离线提供的源码 ZIP，其中为 **V12.2 独立 Node.js 代理**；实际服务默认使用 lazy history / streaming，不能把可选的历史清理行为误写成默认行为。归档中的版本信息不等于已核验远端某个提交，本文不作远端提交一致性声明。

参考项目采用 MIT 许可。本插件独立实现适合插件边界的请求适配、错误分类和字节保留逻辑，不是该代理的服务化移植，也不宣称与其行为完全等价：

| 参考与取舍 | 本插件的决定 |
| --- | --- |
| 显式错误分类、有界诊断 | 采用保守白名单及有界观察，不能确定时保留原始数据 |
| 流式处理 | `response.mjs` 仅检查 SSE 前导；独立模型校验开启时先完整暂存，以识别末尾或变化的模型声明 |
| 多层自动重试路径 | 不移植；只有明确模型错配可以使用同一份已处理请求和单一总次数预算重试，不为普通上游错误追加尝试 |
| 独立代理、控制台和遥测 | 不引入；宿主继续负责部署、路由和运维 |
| 历史剥离或降级 | 不作为默认行为；独立的有损清理须显式开启，不删除工具关联，不以请求成功宣称历史完整恢复 |

本项目许可见 [LICENSE](<../LICENSE>)。如后续直接复用第三方代码或实质性片段，应另行核对并保留适用的版权与许可声明。

## 3. 模块职责与处理顺序

请求侧顺序为：检查适用端点与正文 → 有界读取 → 可选有损会话资源清理（默认关闭）→ 本地普通正文过滤 → 可选完整历史内联 → 仅在实际修改时重新序列化。随后独立模型校验按设置执行完整响应检查和错配次数预算，最后由 `response.mjs` 执行原有有界错误诊断；每次错配尝试复用同一份已处理请求，不再次改写历史。

| 模块 | 职责 |
| --- | --- |
| [body-inspection.mjs](<../body-inspection.mjs>) | 内部共享读取器 `readCloneText`；返回完整有效的 UTF-8 文本或无法检查的结果，不消费调用方原始正文 |
| [headers.mjs](<../headers.mjs>) | 客户端请求头预设（`codex`、`agy`、`agy-hub`、`agy-sdk`、`claude-code`、`opencode`、`none`）、Gemini 路由隔离、大小写不敏感合并优先级与保留头安全过滤 |
| [request.mjs](<../request.mjs>) | 判断请求范围、编排清理/过滤/内联、维护改写后的请求头 |
| [session-repair.mjs](<../session-repair.mjs>) | 只清理发送副本中已识别的资源绑定；原对象和客户端文件不变，空输入/不可重放的工具数据明确报错 |
| [content-filter.mjs](<../content-filter.mjs>) | 加载私有字面量词表，保护代码、工具数据和不透明内容 |
| [response.mjs](<../response.mjs>) | JSON 错误分类、SSE 前导观察、失败说明与原始流转交 |
| [model-guard.mjs](<../model-guard.mjs>) | 协议模型字段校验、按目录主名称放行不同后缀、完整响应暂存、可重放请求快照与错配总次数预算；普通上游错误不触发校验重试 |
| [model-notice.mjs](<../model-notice.mjs>) | 模型错配与后缀放行时的非阻塞日志提醒（`showToast` / `app.log`）与 `magpie.tag` 模型标签，脱敏并截断异常模型名 |
| [index.mjs](<../index.mjs>) | 对接宿主选项及 fetch；缺失 key 时本地拒绝，只有模型校验明确错配才在设定次数内再次发送 |

共享读取器是内部模块，不新增根入口公开 API。0.1.5 没有新增依赖、环境变量、提供商选项或登录配置迁移。

## 3A. 0.2.0 登录与凭据边界

### 提供商面板与文件预检

本地 Magpie 0.1.3906 的 `internal/gui/assets/pluginpages.js` 在 `answer()` 中列出面板可用操作，没有账号写入接口。`ui/import-guide.html` 只推荐原生登录方式和预检本地文件。预检以文件为单位查重，不读取宿主账号，不把输入交给 `options.set`、网络、日志或浏览器持久存储。文件选择后立即清空控件，结果只保留行号、固定站点名称和格式提示。切换格式、清空或离开页面会使未完成的读取结果失效。

### 本地批量预检和旧账号保护

本地 Magpie 0.1.3906 的 `internal/plugin/host.js` 中，`settle()` 在新旧记录的 `whoOf()` 都为空且 Key 相同时会整条替换旧记录，不合并 `metadata`。该行为已用内存模拟账号复现。`internal/provider/pluginsignin.go` 和 `internal/cli/plugins_cli.go` 的登录调用均指定 `NewAccount`，仍会进入 `settle()`。四种手动登录都由宿主保存，插件无法拦截宿主最终的替换。生产环境已升级复核至 `magpie v0.1.5872`（内置 Bun `1.4.5`）：其 `settle()` 在匹配同账号或同 `secret` 时仍执行整条替换、不合并旧 `metadata`，新增的 `auth.import` 文件导入路径内部同样经由 `save()` → `settle()` 覆盖重复 Key（不提供原子只新增或字段级合并保证），证实 `0.2.0` 禁用 CLI 写入路径（`--apply` 退出码 `3`）与 4 种登录覆盖风险前置提醒持续必要。

`import-accounts.mjs` 和面板共用 `ui/import-format.js`，文件内查重索引只在解析过程中存在。CLI 不启动宿主、不读取账号文件。有效文件指定 `--apply` 时返回 3，文件或参数错误时返回 2。恢复写入需要宿主在同一事务内判断冲突并拒绝覆盖。即使能预先列出账号，也无法排除检查和写入之间的并发变动。已有账号补授权还需要宿主支持选定账号并保留其余字段。

### API Key：先列出，原生单输入，只保存

Magpie 的入口依次为快捷接入、GitHub、系统访问令牌、检查后保存。Magpie 0.1.3906 的 `keyAsked` 会在 API 方法同时提供问题和 `authorize` 时跳过原生密钥框。快捷接入只声明站点问题，宿主负责保存密钥和 `modelSite`。显式 `endpoint`、已保存的 `apiBase` 仍优先，旧账号的 `site` 单独出现时只影响站点接口。保存后可独立测试模型。

### 可选的 API Key 检查后保存

Magpie 在原三个入口后追加第四个入口。它通过 `prompts` 和 `authorize` 触发 `keyAsked`，站点用 `modelSite` 选择，模型 Key 仅通过 `password` 问题输入一次。成功时宿主保存标准 `key` 和 `metadata.modelSite`。非 Magpie 宿主保留原三个入口。

检查和常规模型发现共用 `liveModelList`，沿用请求头、禁止重定向和 1 MiB 响应限制。检查只允许两个预设站点，超时为 10 秒，接受宿主取消信号。仅实时响应至少含一个非空字符串模型 ID 且无显式错误时才保存。内置回退列表不参与判定。模型列表可能公开，仍需单独测试推理权限。

### GitHub：站点 → 管理令牌 → 用户浏览器 → 完整手动回调 → 已有 key

插件预置问题为站点选择和系统访问令牌（password 遮蔽输入）。令牌是 AgentRouter 管理凭据，**不是模型 API Key，也不是 GitHub PAT**。随后用户须打开授权链接，在浏览器完成授权，将包含 code/state 等全部参数的完整回调 URL 粘回宿主；不能承诺免令牌、自动收回调或全自动 OAuth。回调 URL 是敏感临时凭据，不应公开。

配置读取只要求站点提供 GitHub client ID；不读取也不要求任何其他提供商的 OAuth 配置。兑换请求携带本次 state 接口签发的站点 session Cookie，仍限制在所选站点且不自动跟随兑换重定向。授权结果保存 `metadata.site`，新国内站账号额外保存 `apiBase`。

插件沿用 `/oauth/github/magpie`。根据 [GitHub 回调规则](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps)，该地址需精确注册或符合站点应用的通配匹配设置。Magpie 的 `internal/provider/pluginsignin_paste.go` 仅转发指向本机端口的回调，无法接收站点 HTTPS 回调；生产环境 `magpie v0.1.5872` 实测确认宿主本身支持 `method: "auto"`，但上游站点 GitHub OAuth 注册的是固定 HTTPS `redirect_uri`（且不得绕过站点回调校验），在确认站点支持本机回调前仍维持手动粘贴完整回调 URL。站点明确关闭 GitHub 或配置响应明确失败时停止。

查找已有 key 支持已知的 `data.items` / `data` 数组形状。候选须满足 `status=1`、非空、未掩码、未过期，并按实际 key 去重；只有唯一可用候选才能保存。只读取一页（`page_size=10`）：总数大于返回条数，或未提供总数且已返回 10 条时，按列表不完整处理。多个候选、无候选、未知形状或分页截断导致结果不确定时，改用原生 API Key 输入手动指定。不自动创建、轮换、补页重试或以空 key 成功。管理 API 调用成功也不证明模型调用成功。

loader 对缺失 key 或保留占位 key 在网络前返回本地 `400 agentrouter_missing_api_key`；应手动保存真实模型 key 后再测，不把它误判为上游错误。

### 系统访问令牌按需选择模型 Key

GitHub 方式从本站授权响应读取用户 ID，只接受安全正整数或规范正数字符串。无效 ID 会在查询模型 Key 前停止。[New API 当前用户文档](https://docs.newapi.pro/en/docs/api/management/user-management/user-self-get) 列出 `/api/user/self`，未确认 AgentRouter 支持仅凭系统令牌获取用户 ID；生产环境（`magpie v0.1.5872`）复核亦确认 `/api/user/self` 仍处于 WAF 滑块拦截态（由既有冷却与 `keepLast` 机制兜底），宿主侧无绕过 `New-Api-User` 要求的机制，系统访问令牌导入继续要求显式提供数字用户 ID，不探测用户 ID。

Magpie 先询问站点、系统访问令牌和数字用户 ID。插件在授权阶段读取第一页（`page_size=50`）。明确还有下一页，或缺少总数且已达到分页上限时，视为列表不完整。只在列表完整且去重后唯一可用时自动选择。

存在已启用的掩码记录、多把可用 Key 或分页不完整时，通过宿主的 `method: "code"` 步骤询问数字 ID。提示最多列出 10 个有效数字 ID，不展示令牌名称和密钥。用户在「令牌」页确认名称后填写 ID，插件按 `GET /api/token/{id}` 读取并再次检查。空值或非正整数终止流程。响应包含 ID 且与请求不同也会终止。

非 Magpie 宿主保留可选的 `modelKeyId` 问题。显式指定 ID 时跳过列表，只读对应 Key。该方式不调用 `/api/oauth/*`，不创建或修改 Key。metadata 只写 `site`、`apiBase`（国内站）、`accessToken`、`userId`。

### 已移除：LinuxDo OAuth 登录

0.1.7 曾按 GitHub 的子路径思路新增 LinuxDo 入口，真实验证否定了它，故在 0.1.8 整体移除，而不是放宽路径校验。真实验证记录（单次人工批准的调试连接、真实账号）：授权最终回落到站点注册路由 `https://agentrouter.org/oauth/linuxdo`，并非请求里的 `/oauth/linuxdo/magpie`；站点前端在该路由挂载时立即请求 `/api/oauth/linuxdo`（记录到 1 次、HTTP 403）并跳转控制台，地址栏不再保留 code/state；把该真实回调 URL 交给插件校验，在任何兑换请求之前即被拒绝。官方文档与站点前端构建产物确认该路由为精确匹配、没有任何可抑制自动兑换的标志位；公开资料对 LinuxDo redirect_uri 匹配语义没有任何说明。绕过站点页面的自动兑换意味着创建或复用登录态，不在本插件范围内。

### 旧配置与签到：保留账号设置

新账号默认使用国际站。两种 API Key 入口均通过 `modelSite` 保存站点，GitHub 和系统令牌方式选择国内站时保存 `apiBase`。旧账号只有 `site: air` 时不会自动切换模型端点。升级不改写旧账号 key、site、headers 或其他设置。GitHub 与系统访问令牌方式会询问站点和凭据，其余问题（端点、请求头、用户名密码、Cookie）不再作为登录问卷出现。原生 `auth.options` 只有布尔开关，模型校验使用独立面板和本插件 JSON 选项，**没有新增 Cookie 设置页**。需要高级配置时先备份，再使用 [README 的既有手动配置格式](<../README.md#手动配置文件格式plugin-authjson>)；不要把凭据写进布尔选项。

GitHub Cookie 是可选签到续期的高权限会话，不随升级自动采集或启用。本次未新增任何自动登录或签到续期机制。远程网关会将凭据保存在远程服务器；格式正确不代表会话有效、账号匹配或可通过 WAF。不得公开 Cookie、令牌或回调，也不能绕过授权确认、2FA 或验证码。

模型测试、余额读取与签到到账应分别确认。余额可能是历史缓存，宿主登录不保证签到成功。独立 [本地签到工具](<../LOCAL-CHECKIN.md>) 不自动启用。

从 0.2.2 起，每个插件实例按站点、用户和凭据上下文合并进行中的签到。旧密码账号的余额补查与主动签到可共享登录，最后一个等待者退出后才取消请求。已完成的签到记录最多保留 128 条，超限时淘汰最早更新的记录。仅在内存中保存匿名标识、来源、结果与时间，不读写宿主的 `plugin-checkin.json`，也不在不同进程间协调。

旧密码的派生结果只在相关操作进行期间共享。签到和用量查询分别从读取账号开始计时，预算为 25 秒和 15 秒。确认到账或无预设 ID 的账号切换登录身份时，旧查询失去写入资格，也不会继续补登。若已取得同一身份的新余额，迟到的查询直接返回它，否则等待下次刷新。有效余额缓存 5 分钟，已有的滑块冷却保持 10 分钟。

仅在返回用量时为身份匹配的余额添加 `aside: true` 的「签到奖励」文本行。失败时保留空窗口和原有历史余额策略。GitHub 在有效回调中拒绝授权时返回 `ineligible`，验证码服务临时故障返回 `failed`。明确要求验证码时返回 `captcha`，独立工具暂停并保留 24 小时间隔。回退时参见[本地工具状态兼容说明](../LOCAL-CHECKIN.md#怎样判定成功)。

## 4. 选项组合：关闭内联不等于关闭过滤

提供商编辑器保留原有选项和默认值，中文说明与独立清理开关如下：

- `portable-responses`：**内联发送完整的 Responses 历史**，默认开启。
- `text-filter`：**发送前替换本地词表中的文字**，默认开启，但没有本地词表或 `terms` 为空时不替换正文。
- `send-codex-headers`：**发送 Codex 客户端请求头**，默认开启，与正文选项独立。
- `codex-session-repair`：**清理 Codex 会话的旧资源绑定（有损）**，默认关闭。由既有 `input.magpie.option(provider, key)` 读取，每次请求按最新已保存值决定是否清理；支持 `confirm` 的宿主提供风险确认，不新增页面或认证字段。

实际模型校验的 `modelGuardEnabled`、`maxModelAttempts`、`allowModelSuffixes`（默认 `false`）与 `modelMismatchNotifications`（默认 `true`）使用本插件 JSON 选项，并由 provider 面板一起保存。校验默认开启，次数最小 2、默认 3，包含首次请求；关闭校验后隐藏相关子项并恢复原有流式行为。

429 的缺省等待时间通过原生插件 JSON 选项 `retryAfterSeconds` 配置，默认 10 秒。`package.json` 的 `magpie.options` 提供示例，宿主通过插件入口第二个参数传入已保存选项。账号 `metadata.retryAfterSeconds` 可覆盖它，同名顶层账号字段继续沿用既有优先级。原生页面保存后宿主重载插件；手工修改账号配置后须重新加载插件或重启宿主。数值不放入仅支持布尔值的 `auth.options`。

以下表格以 `codex-session-repair` 关闭为前提。开启清理时，先在发送副本中执行其已说明的删减，再独立执行表中的过滤与内联。

| `portable-responses` | `text-filter` | 请求正文行为 |
| --- | --- | --- |
| 开 | 开 | 先过滤获准正文，再按条件内联完整历史 |
| 开 | 关 | 不过滤正文，只做符合条件的历史内联 |
| 关 | 开 | 只过滤获准正文；不删除消息 ID，不转换条目类型 |
| 关 | 关 | 不做这两项正文变换，原始正文透传 |

关闭三个正文开关会停用 Responses 正文变换。Gemini Schema 数值归一化、认证、客户端请求头与响应诊断独立工作。没有实际变化时保留原始正文。只有 `/responses` 主端点在执行有损清理或历史内联时设置 `store:false`。仅过滤正文、清理工具参数或调用子端点都保留原有 `store` 设置。

本地规则从插件安装目录的 `content-filter.local.json` 加载，格式见 [示例配置](<../content-filter.example.json>)。以下仅是虚构字面量，不代表厂商拦截词：

```json
{ "terms": ["示例占位短语"], "caseSensitive": true }
```

规则按最长字面量优先、非重叠替换为 `[FILTERED]`，不是正则，也不自动添加单词边界。缺少文件或空词表表示不启用替换；已经配置但无法读取、格式无效或超限时会报告配置错误，**不会静默忽略坏配置后发送请求**。加载中的规则是快照，修改后须重新加载插件。私有词表不要提交到 Git、示例文件、日志或命令行。

## 5. 请求改写与响应诊断的读取预算

| 检查对象 | 字节上限 | 等待上限 | 范围与退出方式 |
| --- | --- | --- | --- |
| Responses 正文改写 | **4 MiB** | **2 秒**，用于 Request 副本读取 | POST 到 `/responses`、`/responses/compact` 和 `/responses/input_tokens` 的 JSON 请求 |
| Gemini Schema 归一化 | **32 MiB** | **2 秒**，用于 Request 副本读取 | POST 到 `generateContent` 和 `streamGenerateContent` 的 JSON 请求 |
| 客户端标识检查 | **64 KiB** | **2 秒** | HTTP 401 仅在明确识别 `unauthorized client detected` 时转为 400 并保留登录状态 |
| JSON 响应诊断 | **64 KiB** | **2 秒** | 仅 HTTP **200 / 400 / 429**；200 还须声明 JSON 内容类型；解析不成立则保留原响应 |
| SSE 前导诊断 | **64 KiB** | **15 秒** | 仅 HTTP 200 的 `text/event-stream`，并且尚未放行有效内容或未知事件 |

1 MiB = 1,048,576 字节，1 KiB = 1,024 字节。预算依据实际读取的 UTF-8 字节，不依赖 `Content-Length` 是否存在或准确；已提供的字符串请求体也要通过字节上限检查。

压缩正文、非 JSON、其他端点和不支持的正文形态不改写。Request/JSON Response 副本遇到超限、超时、取消、解码或读取失败时放弃检查，清理定时器和监听器。取消副本时不等待原始消费者。

改写时保留无关字段的数值精度。运行时缺少 `JSON.rawJSON` 且重新序列化会改变数值时，跳过整次正文改写，包括文字替换、有损清理和内联。工具参数的 `required` 清理跳过严格模式、组合 Schema 和引用，避免误删其他位置声明的字段。

这些是**诊断预算，不是整段响应大小、总请求时长或进程内存上限**。正常长回复仍可继续流动；上游一次交付的数据块可能已大于预算，插件不能阻止运行时分配该块。底层网络/流读取错误也不会被伪造成成功数据。

## 6. 显式错误、叶子验证与业务否决

### 6.1 先确定是错误，再确定能否分类

检查入口包括明确的 `error` / `response.error`、`response.failed`、SSE `event:error`，以及已处于 HTTP 400/429 错误响应中的错误详情。支持 `message` / `msg` 和其中 JSON 编码的错误，不扫描成功回答、工具结果或普通说明文字。

嵌套展开使用四层递归预算。每一步都先确认子层存在有效错误详情；空对象、空白消息、数组或未知且无有效详情的结构，不能借包装层的“繁忙”文字变成已知故障。祖先只能补充白名单内的合法数值状态，不能借用祖先正文。深度预算耗尽且仍有未检查嵌套时，**整条诊断 fail-open：保留原始响应，不依据部分祖先字段猜测**。

### 6.2 新增白名单

下表只适用于通过上述验证的错误详情，且没有命中业务否决：

| 依据 | 输出 HTTP 状态 | 错误类型 |
| --- | --- | --- |
| `status` / `status_code` / `code` 的数值或严格三位数字字符串 `429`；或 `rate_limit_exceeded` | 429 | `agent_router_upstream_rate_limit` |
| `overloaded_error` / `high_demand`，或错误消息中的完整短语 `currently experiencing high demand` | 503 | `agent_router_upstream_busy` |
| `server_error` | **500** | `agent_router_upstream_error` |
| 数值或严格三位数字字符串 `500` / `502` / `503` / `504` | 对应状态 | `agent_router_upstream_error` |

错误码白名单从详情的 `code` 读取；该字段缺失或为 `null` 时才取 `type`。`"503"` 是合法数值字符串，`" 503 "`、`"503 busy"` 等不是。若合法数值状态与已知代码同时存在，**HTTP 状态优先采用数值状态**；错误类型仍按限流、繁忙、服务故障特征区分，不能用类型倒推另一个 HTTP 状态。

### 6.3 业务原因优先，不把拒绝包装成“稍后会好”

明确的认证、权限、余额、计费、配额和内容策略错误优先于新增暂时性分类。即使同一封套带有 503 或“繁忙”文字，也不会因此包装为暂时性服务故障；无法分类时保留原响应。

既有专用错误行为保持：

| 原有依据 | 状态 / 类型 |
| --- | --- |
| 明确的 token 速率上限消息 | 429 / `agent_router_token_rate_limit` |
| `content-blocked` | 400 / `agent_router_content_blocked` |
| 精确的“条目创建于另一 OpenAI 资源”消息 | 400 / `agent_router_resource_mismatch` |
| SSE 明确完成、空 `output`、输入和输出用量均为零，且此前未出现有效输出 | 502 / `agent_router_empty_response` |

内容拒绝和跨资源错误仍走自己的专用说明，不会因为业务否决变成通用繁忙错误。零用量本身、一次空片段或截断流，都不足以证明 token 限流或空完成。

虚构反例，用于理解分类边界：

```json
{"error":{"status":"503","message":"Fictional upstream is temporarily unavailable."}}
```

这是可识别的明确服务错误。以下两条则不应用新增暂时性分类：第一条有配额业务原因；第二条只有包装层有状态和文字，错误叶子为空。

```json
{"error":{"status":503,"code":"insufficient_quota","message":"Fictional quota exhausted."}}
```

```json
{"status":503,"message":"currently experiencing high demand","error":{}}
```

## 7. SSE：诊断截止线就是数据保留线

前导解析按增量方式分行，支持 LF、CRLF、CR 及混合换行、跨块 UTF-8、注释和多行 `data:`；重复 `event:` 使用最后一个值，字段冒号后只移除一个可选空格。

一旦看到有效正文、推理或工具内容，或未知事件/未知数据形状，就结束观察。之后的字节和错误不重新包装，避免抹掉部分答案或诱发工具重复执行。未知形状即使出现在已知事件中，也不是继续等待后续“更像错误”的事件的理由。

- 已读正常前缀、未知数据、未完成帧、超限或超时路径，均转交原始字节，而不是重新编码解析后的文本。
- 超时时保留已发起但尚未完成的读取；不能通过另起一次读取跳过该数据块。
- 保留消费者取消和背压；不发送心跳，不全量缓存回答，不添加放行后的空闲超时。
- 明确的早期错误可以替换为 JSON 错误响应；已放行内容后的错误不做这种替换。

“逐字节保留”适用于未命中明确早期改写的路径，不等于每种响应都保持同一对象，也不表示底层 I/O 永不失败。

## 8. 历史、工具与不透明状态

`portable-responses` 只处理含完整内联内容的已知普通消息、`function_call` 和 `function_call_output`，删除用于上游条目查找的顶层 `id`。普通输出消息转换为可接受的内联输入形式，保留角色、正文和 `phase`；工具的 `call_id`、名称、参数、结果和嵌套业务 `id` 不动。

以下保留规则适用于无损内联和默认关闭的有损清理状态：

- 保留 `previous_response_id`、`conversation`、`item_reference` 和纯 `{id}` 引用。存在这些引用时不执行无损内联。显式开启有损清理时，纯 `{id}` 与 `item_reference` 都会从发送副本移除，清空输入则停止发送。
- 不删改 reasoning、`encrypted_content`、compaction、摘要或未知条目；`store:false` 不会让加密状态跨资源可移植。
- 非空引用注释、未知消息字段、文件/图像/容器等资源引用不做递归“清理”。
- 不内置“失败后删历史再发一次”路径，不默认硬拒绝不透明历史，也不会从其他资源偷偷获取缺失上下文。

如果旧会话只有服务端引用，仍需要客户端重发完整历史，或让上游固定到创建这些条目的原资源。仅升级插件、换 key 或设置 `store:false` 都不构成无损恢复保证。

## 9. 空 logprobs、Markdown 与幂等性

0.1.4 已让符合条件的普通 `output_text` 的空 `logprobs: []` 参与历史内联。0.1.5 补齐的是**独立文字过滤路径**：过滤先于内联执行，因此两种内联开关状态都能处理这种普通文本。

当关闭内联时，仅替换文本，保留原消息 ID、`output_text` 类型、空概率数组及其他获准元数据。非空、`null` 或未知形状的概率数据、真实引用注释、签名和未知字段不会被这项例外放行；`input_text` 中的未知概率字段也不会因此变成可过滤内容。

文字过滤范围是 `instructions`、字符串 `input` 和普通 user/assistant/system/developer 消息中的获准文本片段；工具参数/结果/schema、模型名、metadata、媒体和不透明历史不在范围内。

Markdown 采取保守策略，而不是试图实现完整语法解析器：

- 保护行内代码、根级反引号/波浪线围栏和未闭合代码段。
- 含缩进代码的段落不改，其前后独立正文段落仍可过滤；引用或列表容器中的围栏会使整个文本字段保持原样。
- 保护已有 `[FILTERED]`、代码结构分隔符及下一非空行缩进，跨越这些边界的字面量匹配保守跳过。
- 普通正文跨段落的字面量仍可替换；同一规则重复应用应保持稳定，不因第一次替换吞掉换行而在第二次暴露代码。

这种幂等性和保留性有回归覆盖，但它**不是通用脱敏或数据防泄漏系统**：被刻意保留的代码、工具、附件或引用背后仍可能含有词表内容。

## 10. 请求头、等待提示与重试所有权

响应改写会保留上游等待提示与请求标识，包括 `Retry-After` 的秒数或 HTTP 日期形式，以及上游提供的毫秒等待头。上游错误代码和消息分别保留在 `error.code` 与 `error.upstream`；没有代码时使用相应的回退代码。诊断内容可能仍含上游提供的信息，公开报障前应自行脱敏。

已识别的 **token 速率专用错误及通用 429 限流** 在没有 `Retry-After`、`retry-after-ms` 或 `x-ms-retry-after-ms` 时补 `Retry-After`，值依次采用账号配置、插件选项，默认 **10 秒**。接受正整数或纯数字字符串；缺失、非正整数、非法类型或超出安全整数范围时回退为 10 秒。配置由各插件实例和账号 loader 传入响应诊断，不使用全局可变等待值。这是等待建议，不保证届时恢复；其他错误分类不补等待时间，业务错误与未知错误仍按原有规则保留。

原版 magpie 0.1.3906 的 `rateRest` 仍取 60 秒起步的退避值和等待提示中的较大值。小于一分钟的倒计时需要宿主同步修复：仅对 `PluginProvider() == "agentrouter"` 接受正的等待提示覆盖缺省退避，仍保留更晚的上游重置时间；其他提供商的策略不变。插件测试只能证明输出头，宿主冷却另行验证。

实体头只在正文确实重建时调整：

- 请求改写移除 `content-length`、`content-md5`、`digest`、`content-digest`。
- 错误诊断改写设为 JSON，并移除 `content-length`、`content-encoding`、`transfer-encoding`、`etag`、`content-md5`、`digest`。模型校验暂存成功响应时保留字节和应用头，仅移除 `content-length`、`content-encoding`、`transfer-encoding`。
- 不改写的路径保留原始正文和对应响应头；默认客户端标识开关、内置预设（`headerPreset` / `geminiHeaderPreset`）与自定义请求头（`customHeaders` / `geminiCustomHeaders` / `userAgent`）由 [headers.mjs](<../headers.mjs>) 与「自定义请求头」面板（`ui/request-headers.{html,js,css}`）共同解析，切换为非 Codex 预设或非 Codex 自定义 UA 时自动抑制默认 `originator: codex_cli_rs`（显式配置除外），且保留凭据/传输头在全链路及面板保存校验中均被拦截。不要把 Cookie 或 Authorization 当作普通客户端标识示例传播。

**普通错误不追加上游 fetch；缺失 key 时为零。** 唯一明确的例外是开启实际模型校验后，成功响应明确报告不符合当前规则的模型：默认按严格 API ID 比较，开启 `allowModelSuffixes` 后允许同一主名称的任意非空 `-` 后缀（仅 `gemini-*` 允许省略 `google/` 前缀）；被判定为错配时丢弃该响应并在用户设置的总次数内发送同一份已处理请求。默认总次数为 3（首次加最多 2 次重试），最小 2，可以填写更大的整数；连续错配达到预算即返回 400，任意一次符合要求只交付那次响应。异常、认证、余额、限流和内容策略错误不扩大此预算或触发校验重试，通知开关 `modelMismatchNotifications` 也不影响放行或重试判定。

校验只读取协议模型元数据，不扫描正文或工具参数；缺失声明时无法确认模型而透传。完整暂存覆盖晚到或变化的字段，每次响应检查或请求流读取限制 64 MiB / 10 分钟；取消、超限、超时和读取失败时不放行部分回答。零输出前置元数据紧接上游错误时交由 `response.mjs` 保留限流/业务错误，错配输出与后续上游错误并存时直接终止，不把错配工具调用交给客户端。

插件不因错配而删减历史、切账号或降级模型，但重复请求可能重复计费或再次执行上游内置工具；丢弃回复不能撤销服务端动作。默认开启完整暂存会延后流式显示，关闭后恢复原路径。宿主自身的重试、路由和故障转移是另一层策略，必须分别核查；400 仅表示插件停止本次尝试，不能禁止客户端重新请求。

## 11. 升级与回退

**从 0.2.1 升级**时请替换完整插件包。0.2.2 的入口依赖新增的 [checkin-state.mjs](../checkin-state.mjs)。只替换 `index.mjs` 会导致插件加载失败。重新加载后，首次取得可核实的签到结果和有效余额时才显示奖励行。

**离线安装**可在联网机器上用 `npm pack opencode-agentrouter-auth@0.2.2 --registry=https://registry.npmjs.org` 下载官方包。若从 [GitHub Releases](https://github.com/ZhaoJun233/agentrouter-magpie-plugin/releases) 下载，请选取同一版本的 `opencode-agentrouter-auth-0.2.2.tgz` 和 `SHA256SUMS`。在下载目录运行 `sha256sum -c SHA256SUMS`，或用 PowerShell 的 `Get-FileHash .\opencode-agentrouter-auth-0.2.2.tgz -Algorithm SHA256` 与校验文件比对。校验值只适用于该 `.tgz` 附件。

1. 阅读[使用说明](../README.md)和[版本记录](../CHANGELOG.md)。npm 安装固定到 0.2.2，先查询官方 registry 确认可用。使用本地包或目录时，分别核对源码提交、包版本和宿主实际加载的版本。
2. 在受保护的位置备份当前插件版本、私有词表及宿主管理的配置；不要将凭据备份加入公开仓库。
3. 使用已核验的完整本地包或完整插件目录升级，不能只覆盖入口文件。0.2.0 增加 `import-accounts.mjs`、`ui/import-guide.{html,js,css}`、`ui/import-format.js` 和 `ui/package.json`。[body-inspection.mjs](<../body-inspection.mjs>) 与 0.1.10 新增的 [session-repair.mjs](<../session-repair.mjs>) 是运行时必需模块；0.1.13 起必需 [model-guard.mjs](<../model-guard.mjs>) 及 `ui/` 面板文件，0.1.14 起还必需 [model-notice.mjs](<../model-notice.mjs>)，0.1.17 起还必需 [headers.mjs](<../headers.mjs>) 及 `ui/request-headers.{html,js,css}`，漏带会导致加载或面板失败。
4. 无需迁移认证字段或环境变量；升级前后核对旧 key、site 和其他设置不变，不必重新登录。新增有损开关默认关闭，旧开关值不改写。重新加载插件，让运行中的 loader 使用新源码与规则快照。先确认独立开关组合符合自己的使用意图。
5. 如只需停用正文变换，可关闭三个正文选项；这不会停用响应诊断。需要完整回退时，恢复此前验证过的完整版本并重新加载，不混用新旧模块。
   回退到 0.2.1 后，用量卡片不再显示签到奖励，重叠签到也不再合并。[本地工具](../LOCAL-CHECKIN.md#怎样判定成功)仍能读取暂停状态和下次允许时间。验证码结果在旧版显示为 `failed`，请保留 `state.json`。
   回退到 0.1.19 会失去账号导入向导、文件预检、API Key 检查后保存和系统访问令牌按需补选。请按第 6 步核对国内站账号。
   回退到 0.1.18 会失去 Gemini Native Schema 数值约束归一化（[request.mjs](<../request.mjs>)）与瞬态错误正文防误判 413 `request_too_large` 隔离（[response.mjs](<../response.mjs>)）。
   回退到 0.1.17 会失去余额 5 分钟成功缓存与 10 分钟 WAF 退避冷却、WAF 拦截下的 Magpie 历史余额保留（`asks again` / `signIn: "kept"`）与恢复指引，以及 `/api/user/*` 去 Codex 请求头隔离（[Issue #27](https://github.com/ZhaoJun233/agentrouter-magpie-plugin/issues/27)）。
   回退到 0.1.16 会失去 Antigravity（`agy`）及多客户端请求头预设（[headers.mjs](<../headers.mjs>)）、Gemini 专用头隔离与「自定义请求头」面板（`ui/request-headers.{html,js,css}`）。
   回退到 0.1.15 会失去余额查询 15s 预算与 billing 优先回退（在 WAF 场景下可能再次触发 Magpie 20s `context deadline exceeded`）、401 `unauthorized client detected` 防误标账号过期（`X-Magpie-Sign-In: kept`）保护及面板首屏布局稳定优化。
   回退到 0.1.14 会失去控制面重定向/回显与本地文件竞态安全加固、Magpie 市场元数据与 `fellBack` 缓存保护、Anthropic 纯模型适配、`gpt-6.2-sol`/`gpt-6.2-astra` 元数据以及 `/responses/compact`、`patchToolSchemas` 等兼容改进。
   回退到 0.1.13 会失去 `allowModelSuffixes` 同模型后缀放行与 `modelMismatchNotifications` / [model-notice.mjs](<../model-notice.mjs>) 提醒标注。
   回退到 0.1.12 会失去实际模型校验（[model-guard.mjs](<../model-guard.mjs>)）与 Magpie 提供商编辑页校验面板（`ui/`）。
   回退到 0.1.11 会失去 [Issue #21](https://github.com/ZhaoJun233/agentrouter-magpie-plugin/issues/21) 的登录占位 `0 / 0` 余额拦截与 WAF 错误透传修复。
   回退到 0.1.10 会失去上游 Gemini Native（`@ai-sdk/google` + `/v1beta`）自动分流、路径归一化、`x-goog-api-key` 注入以及单元素数组错误封套识别。
   回退到 0.1.9 会失去会话资源清理开关和本次中文功能说明，恢复旧开关行为；不会恢复已经在先前发送副本中丢弃的上下文，也不改写客户端文件。
6. 0.2.0 之前的插件无法识别 `modelSite`，回退前应核对两种 API Key 入口创建的国内站账号的模型地址和站点。回退至 npm 0.1.7 会得到 0.1.7 的 LinuxDo 登录入口（该入口已通过真实验证判定不可用），并失去系统访问令牌方式；回退至 0.1.6 会再失去站点选择、OAuth session 透传及本次 assistant 历史与 Windows 权限修复。已存的显式 apiBase 仍是旧版本识别的字段，回退不会自动撤销新账号的站点选择；应保留并核对原有配置备份。更早版本还会失去各自后续引入的密钥保护、诊断、SSE 或过滤修复；回退不能恢复已缺失的上游历史。

本节不要求重新登录、提交真实 Cookie、执行自动签到或回放私有会话。涉及真实流量的验收应单独评估并由部署者授权。

## 12. 维护者的原生验证

在源码仓库根目录使用 [package.json](<../package.json>) 中的原生入口：

```bash
npm test
npm run test:policy
python set-ar-headers.test.py
npm pack --dry-run
```

Python 命令仅执行维护脚本的测试部分，不调用 Docker。这些回归不需要真实账号或凭据；不要用真实登录或生产请求替代合成回归。

0.2.2 的[功能变更](https://github.com/ZhaoJun233/agentrouter-magpie-plugin/pull/31)合并至 `master` 后，提交 `f5ce05a` 的 [CI](https://github.com/ZhaoJun233/agentrouter-magpie-plugin/actions/runs/51801722279) 和 [CodeQL](https://github.com/ZhaoJun233/agentrouter-magpie-plugin/actions/runs/51801722291) 均通过。CI 在 Ubuntu 和 Windows 上分别使用 Node.js 20、22、24 运行插件测试、PR 规则测试、Python 测试及打包预检。签到测试使用模拟响应，未验证真实账号到账或生产网关升级。

0.2.0 发布准备在 Windows、Node.js v24.22.1、Python 3.13.12 上完成 **Node.js 528 项、policy 14 项、Python 2 项**本地回归；打包预检为 **31 个文件**（包含 `import-accounts.mjs`、`ui/import-guide.{html,js,css}`、`ui/import-format.js` 与 `ui/package.json`，不包含测试文件、私有词表、凭据或会话记录）。已在生产环境（`magpie v0.1.5872`，内置 Bun `1.4.5`）完成 `0.2.0` 离线包 31 文件部署生效与 10 项非破坏性生产复审（覆盖启动/运行日志、插件与 3 个面板资源注册、既有账号与选项零变更、路由与模型转发健康度、CLI TXT/CSV 预检与 `--apply` 退出码 `3`、4 种登录覆盖风险前置提醒、GitHub 禁用配置/无效用户 ID/掩码列表防护），并同步复核 `settle()` / `auth.import`、`/api/user/self` WAF 态与 `method: "auto"` 三项宿主及站点外部边界。

0.1.19 发布准备在 Windows、Node.js v24.22.1、Python 3.13.12 上完成 **Node.js 501 项、policy 14 项、Python 2 项**本地回归；打包预检为 25 个文件，不包含测试文件、私有词表、凭据或会话记录，并已在生产环境完成 `0.1.19-dev.1` 试部署复审。

0.1.18 发布准备在 Windows、Node.js v24.22.1、Python 3.13.12 上完成 **Node.js 497 项、policy 14 项、Python 2 项**本地回归；打包预检为 25 个文件，不包含测试文件、私有词表、凭据或会话记录，并已在生产环境完成 `0.1.18-dev.1` 试部署复审。

0.1.17 发布准备在 Windows、Node.js v24.22.1、Python 3.13.12 上完成 **Node.js 489 项、policy 14 项、Python 2 项**本地回归；打包预检为 25 个文件，包含 `headers.mjs` 与 `ui/request-headers.{html,js,css}`，不包含测试文件、私有词表、凭据或会话记录，并已在生产环境完成 `0.1.17-dev.1` 试部署复审。

0.1.16 发布准备在 Windows、Node.js v24.22.1、Python 3.13.12 上完成 **Node.js 480 项、policy 14 项、Python 2 项**本地回归；打包预检为 21 个文件，不包含测试文件、私有词表、凭据或会话记录，并已在生产环境完成 `0.1.16-dev.1` 与 `0.1.16-dev.2` 试部署复审。

0.1.15 发布准备在 Windows、Node.js v24.22.1、Python 3.13.12 上完成 **Node.js 475 项、policy 14 项、Python 2 项**本地回归；打包预检为 21 个文件，不包含测试文件、私有词表、凭据或会话记录，并已在生产环境完成 `0.1.15-dev.1` 试部署复审。

0.1.14 发布准备在 Windows、Node.js v24.22.1、Python 3.13.12 上完成 **Node.js 445 项、policy 13 项、Python 2 项**本地回归；打包预检为 21 个文件，包含 `model-guard.mjs`、`model-notice.mjs` 与 `ui/` 面板资源，不包含测试文件、私有词表、凭据或会话记录。合成检查不代表真实模型调用、浏览器面板操作或宿主升级已验证。

0.1.13 发布准备在 Windows、Node.js v24.22.1、Python 3.13.12 上完成 **Node.js 438 项、policy 13 项、Python 2 项**本地回归；打包预检为 20 个文件，包含 `model-guard.mjs` 与 `ui/` 面板资源，不包含测试文件、私有词表、凭据或会话记录。[PR #24](https://github.com/ZhaoJun233/agentrouter-magpie-plugin/pull/24)（合并提交 `2e5da55`）的 GitHub Actions CI（Linux/Windows × Node 20/22/24）、`PR policy` 与 `CodeQL analysis` 均通过。合成检查不代表真实模型调用、浏览器面板操作或宿主升级已验证。

0.1.12 发布准备在 Windows、Node.js v24.22.1、Python 3.13.12 上完成 **Node.js 369 项、policy 13 项、Python 2 项**本地回归；打包预检为 16 个文件，不包含测试文件、私有词表、凭据或会话记录，包含提交 `bec3cfd` 的登录占位 `0 / 0` 余额拦截、WAF 错误透传与非 WAF 会话补查修复。合成检查不代表 npm 已完成发布、浏览器开关操作或宿主升级已验证。

0.1.11 发布准备在 Windows、Node.js v24.22.1、Python 3.13.12 上完成 **Node.js 364 项、policy 13 项、Python 2 项**本地回归；打包预检为 16 个文件，不包含测试文件、私有词表、凭据或会话记录。提交 `1aa6df7` 与 `30ed417` 的 GitHub Actions CI（Linux/Windows × Node 20/22/24）与 CodeQL 均通过。合成检查不代表 npm 已完成发布、浏览器开关操作或宿主升级已验证。

0.1.10 发布准备在 Windows、Node.js 24.22.1、Python 3.13.12 上重新完成 **Node.js 358 项、policy 13 项、Python 2 项**本地回归；打包预检为 16 个文件，包含 `session-repair.mjs`，不包含私有词表、凭据或会话记录。功能 [PR #16](https://github.com/ZhaoJun233/agentrouter-magpie-plugin/pull/16) 的 Linux/Windows × Node 20/22/24、PR policy 和 CodeQL 均通过。合成检查不代表真实模型对话、浏览器开关操作或 npm 升级/回退已验证。

0.1.7 所用运行时代码在合并前完成 **Node.js 297 项、policy 13 项、Python 2 项**本地回归，另有 38 项独立合成检查，结果见 [PR #9 复审记录](https://github.com/ZhaoJun233/agentrouter-magpie-plugin/pull/9#issuecomment-6761271376)。独立检查不计入仓库 `npm test` 数量，且不证明真实 OAuth 或模型调用成功。0.1.6 历史原生记录为 Node.js 278 项、Python 2 项；后续运行时代码改变须重新验证，不能沿用旧计数。

0.1.8 发布前在 Windows、Node.js 24.22.1、Python 3.13.12 上完成 **Node.js 302 项、policy 13 项、Python 2 项**本地回归；另有 10 项独立合成检查覆盖旧账号兼容、合法 ID 与非法 ID 零请求。新增仓库回归覆盖两站共 20 个非法 ID 与 12 个合法或留空输入场景；修复前反例失败，修复后通过。`npm pack --dry-run` 15 个文件且不含凭据。

PR 作者报告的真实账号复测为 2 次 `/api/token` 请求、0 次 `/api/oauth` 请求，唯一 Key 与按 Key ID 两条路径均成功且返回 Key 与账号已存 Key 一致；维护者本次独立复核使用合成数据，未重复真实账号登录。多 Key/被拒/分页不完整分支由固定数据的本地测试覆盖。模型调用未验证，运行 `magpie provider test agentrouter` 另行确认。

维护 0.1.8 时还应独立核对三种登录方式的站点选择、各方式凭据必填、state Cookie 透传、新旧账号模型端点兼容、系统访问令牌方式用户 ID 与 Key ID 的读取路径、唯一 key 发现/歧义/分页不完整的手动恢复、无空 key 成功，以及 loader 在缺失或保留占位 key 时网络前本地拒绝。当前宿主不向 API authorize 传入原生 key，不能用合成桩虚构保存前验证能力。

重点维护以下断言，而不是只追求测试数量：

- [读取器回归](<../body-inspection.test.mjs>)：精确字节界限、多字节、错误长度头、慢流、取消、UTF-8 和读取失败。
- [响应保留性回归](<../response-preservation.test.mjs>)：错误叶子、包装层状态、递归预算、业务否决、未知形状和重复事件字段。
- [流式回归](<../loader-stream.test.mjs>) 与 [响应边界回归](<../response-bounds.test.mjs>)：成功原始字节、早期/后期失败、超限、超时、在途读取、取消、背压，以及瞬态错误命中 `BODY_CAP_WORDS` 时将截断且 URL 编码的上游原文移至 `x-agentrouter-upstream-error` 响应头。
- [文本过滤回归](<../content-filter.test.mjs>) 与 [请求内联回归](<../request-replay.test.mjs>)：四种开关组合、空/非空概率数据、无变化字节、幂等性、工具及不透明状态保留。
- [会话清理回归](<../session-repair.test.mjs>)：默认关闭、仅布尔 `true` 开启、请求间即时切换、客户端输入保留、工具关联、空输入/不透明工具零请求、独立开关组合及既有读取边界。
- [Gemini 兼容回归](<../gemini-compat.test.mjs>)：按 `supported_endpoint_types`（及 `gemini-*` 兜底）分流至 `@ai-sdk/google` `/v1beta`、1M 上下文与 `variants` 声明、`/v1/models/...` → `/v1beta/models/...` 路径归一化、`x-goog-api-key` 与 Codex UA 协同、Gemini Schema 数值约束归一化（含工具声明与 `responseSchema`、保留数据关键字与无变化透传）、Gemini 正文免于 `/responses` 改写及单元素数组错误封套处理。
- [模型校验回归](<../model-guard.test.mjs>)：Gemini Native / Responses / Chat / Anthropic 协议模型元数据校验、末尾与变更模型字段暂存、可配置 `maxModelAttempts` 与 `modelGuardEnabled` 开关、`modelSuffix` 目录主名称解析与 `allowModelSuffixes` 放行/拦截规则、`modelMismatchNotifications`（`model-notice.mjs`）非阻塞日志与 `magpie.tag` 标注、不可重放请求流快照、取消与 64 MiB / 10 分钟边界、面板沙箱交互资源、`URIError` 与非 JSON 请求透传、零输出前置错误保留及终态 400 防二次改写。
- [请求头与面板回归](<../headers.test.mjs>)：`agy` / `agy-hub` / `agy-sdk` / `codex` / `claude-code` / `opencode` / `none` 预设与别名规范化、`userAgent` / `geminiUserAgent` 语法糖、Gemini `/v1beta` 路由隔离、多层优先级合并与 `originator` 抑制/显式清除、保留头与 CRLF/超限拦截、来路 UA 透传与「自定义请求头」面板沙箱/校验/保存隔离。
- [用量与 WAF 冷却回归](<../usage.test.mjs>)：5 分钟成功余额缓存与深拷贝防污染、10 分钟 WAF 退避冷却、凭据变更立即失效冷却、冷却期满恢复、Magpie `passing` / `signIn: "kept"` 与恢复指引契约、`expired` 失效清缓存、站内 `userHeaders`/`signIn` 去 Codex 头与 128 条上限淘汰。
- [签到回归](../checkin.test.mjs)、[实例状态](../checkin-state.test.mjs)与[本地工具](../local-checkin.test.mjs)覆盖错峰并发、独立取消、身份切换、乱序响应、跨日记录、授权拒绝、验证码分类和状态文件兼容性。

## 13. 已知非保证

- 不承诺真实上游已恢复，也不能仅凭合成回归确认某次线上故障根因。
- 不增加配额、放宽速率限制，不保证重试成功或跨账号存在独立容量。
- 不保证所有错误封套都能被识别；预算外、未知或有歧义的结构有意原样透传。
- 不保证跨资源历史或加密状态可恢复；显式有损清理也不能被描述为无损恢复，不自动开启或在失败后自动触发删减。
- 不保证词表能避免内容拒绝，也不提供通用 DLP、审核类别推断或自动词表学习。
- 不保证延迟、吞吐或模型质量提升；有界检查仍可能等待到预算，且不是整体内存/超时限制。
- 除本页明确列出的登录与缺失 key 保护外，不改变签到、WAF 或宿主重试策略，也不是对整个部署的安全认证。
