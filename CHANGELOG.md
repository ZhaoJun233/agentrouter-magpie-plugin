# 版本记录

[使用说明](<README.md>) · [优化设计与兼容边界](<docs/OPTIMIZATION.md>)

安装后请在 Magpie 中核对实际加载的版本，并单独测试模型调用。

## 0.2.2 — 2026-12-26

[opencode-agentrouter-auth@0.2.2](https://www.npmjs.com/package/opencode-agentrouter-auth/v/0.2.2) · [PR #31](https://github.com/ZhaoJun233/agentrouter-magpie-plugin/pull/31) · [升级与回退](docs/OPTIMIZATION.md#11-升级与回退)

- 同一实例内，先后发起且时间重叠的签到和旧密码补查共用登录。每次调用可独立取消，超时覆盖账号读取和缓存标识派生。
- 核对登录成功标记和用户 ID，按身份分别保存奖励。到账或切换身份后，旧查询不会覆盖新余额或提前结束 WAF 冷却。
- 余额可用时，用量卡片按北京时间显示「签到奖励」，区分已确认到账和本次未新增。该行不参与路由。重启插件后隐藏，签到历史由 Magpie 管理。
- 区分 GitHub 拒绝授权、验证码要求和验证服务临时故障。本地工具遇到验证码时暂停，保留 24 小时间隔和 0.2.1 状态文件兼容性。

## 0.2.1 — 2026-12-22

[opencode-agentrouter-auth@0.2.1](https://www.npmjs.com/package/opencode-agentrouter-auth/v/0.2.1) · [GitHub Release](https://github.com/ZhaoJun233/agentrouter-magpie-plugin/releases/tag/v0.2.1) · [升级与回退](docs/OPTIMIZATION.md#11-升级与回退)

- 隔离余额缓存键，旧密码账号使用 scrypt 派生缓存标识。
- 模型校验保留无输出的内容拒绝，拦截只在终帧出现的错配输出。后缀匹配核对双方目录主名。修复大块 SSE 前导诊断和 JSON 错误码优先级。
- 修复 Gemini 请求重放、请求选项和正文大小检查。正文改写保留明确清除的请求头、工具数值精度、组合及严格模式约束和 Markdown 代码。显式有损清理识别纯 `{id}` 引用。
- 统一请求头面板和运行时的值校验、容量与 UA 优先级。CSV 按站点分别记录首次行号。运维脚本原子替换配置，签到 CLI 支持 Windows 目录联接。
- 余额百分比按原始额度计算，保护并发缓存和滑块冷却。旧密码登录区分站点故障和凭据拒绝。模型发现过滤无效 ID。修复部分 Node 20 环境中检查副本被回收时原流提前取消的问题。

## 0.2.0 — 2026-12-13

[opencode-agentrouter-auth@0.2.0](https://www.npmjs.com/package/opencode-agentrouter-auth/v/0.2.0) · [GitHub Release](https://github.com/ZhaoJun233/agentrouter-magpie-plugin/releases/tag/v0.2.0) · [升级与回退](docs/OPTIMIZATION.md#11-升级与回退)

- `import-accounts.mjs` 和面板共享 TXT、CSV 本地预检。宿主无法保证只新增账号，批量写入已停用。旧脚本指定 `--apply` 且预检通过时返回退出码 3，不调用宿主。
- 登录前提示重复导入风险。GitHub 登录拒绝已关闭的站点配置和不合规的用户 ID。系统令牌方式遇到已启用的掩码记录时要求显式选择。
- 提供商页新增「账号导入向导」，按资料推荐四种登录入口。支持 TXT 和两列 CSV 本地预检，标出格式问题、文件内重复和跨站冲突。保存账号仍需使用宿主登录入口。
- Magpie 增加可选的「API Key 检查后保存」。只读取所选站点的实时模型列表，失败、取消或超时均不保存。原有快捷接入保持直接保存。
- 修复 Magpie 在 API 方法同时声明 `prompts` 和 `authorize` 时跳过原生密钥输入的问题。新账号通过 `modelSite` 记录站点，旧账号保持原有端点规则。
- 系统访问令牌导入按需询问模型 Key ID。唯一可用时自动选择，多把或列表不完整时在同一次登录中补选。保留显式指定 ID 的兼容路径。
- 增加系统访问令牌格式提示、选中 ID 与返回 ID 的一致性检查，以及取消、错误输入和旧版路由回归测试。

## 0.1.19 — 2026-12-09

- **Gemini Native 工具与结构化输出 Schema 数值归一化**：在 [request.mjs](<request.mjs>) 新增 `normalizeGeminiSchemas()` 与 `prepareGeminiRequest()`，针对 `POST .../models/*:generateContent` 与 `:streamGenerateContent` 的明文 JSON 请求（上限 32 MiB / 2s，快速正则短路跳过无需改写的请求），将 `tools[].functionDeclarations`（及 snake_case）下的 `parameters` / `parametersJsonSchema` / `response` / `responseJsonSchema` 与 `generationConfig.responseSchema` / `responseJsonSchema` 中以 proto3 JSON 字符串编码的数值约束关键字（`minItems`、`maxItems`、`minLength`、`maxLength`、`minProperties`、`maxProperties`、`minimum`、`maximum`、`exclusiveMinimum`、`exclusiveMaximum`、`multipleOf` 及 snake_case 变体）规范化为 JSON 数字，修复 Antigravity（`agy`）等客户端调用 `gemini-4-carbon` 时触发的 HTTP 400 `value at properties.steps.maxItems must be a number`。数据关键字（`default`、`enum`、`example`、`const`）、非数字字符串与超出安全整数范围的值保持原样，不执行 Responses 文本过滤或历史内联。
- **瞬态错误正文隔离，避免 Magpie 误判为 413 `request_too_large`**：在 [response.mjs](<response.mjs>) 的 `transientFailureResponse()` 中镜像 Magpie 宿主的 `bodyCapWords` 规则（`BODY_CAP_WORDS`）；当已按上游状态码或错误码判定为瞬态错误（`429` / `500` / `502` / `503` / `504`）且上游原文或 `code` 含有易触发字节上限改写的词组时，将截断至 256 字符、URL 编码且安全处理孤立代理项的上游原文移至响应头 `x-agentrouter-upstream-error`，响应体改为提示说明，防止上游繁忙（如 503）被 Magpie 误转成 413 `request_too_large` 进而诱发 Codex 等客户端误触发上下文压缩循环。
- **测试与文档同步**：本地通过 **Node.js 501 项、policy 14 项、Python 2 项**回归（[gemini-compat.test.mjs](<gemini-compat.test.mjs>) 与 [response-bounds.test.mjs](<response-bounds.test.mjs>) 新增 4 项回归用例），并在 `wap-vps` 生产环境完成 `0.1.19-dev.1` 试部署复审（`group/gemini-4-carbon:streamGenerateContent?alt=sse` 的数字与字符串 `maxItems` 请求均返回 `200`，`gpt-6.2-sol` `/v1/responses` 冒烟返回 `200 completed`）；npm 安装示例、登录流程与升级指南固定到 0.1.19，README 保持仅展示近三个版本（0.1.19 / 0.1.18 / 0.1.17）的改动日志，更早历史完整保留在本页。

## 0.1.18 — 2026-12-08

- **余额查询缓存、WAF 退避冷却与 Magpie 历史余额保留（[Issue #27](https://github.com/ZhaoJun233/agentrouter-magpie-plugin/issues/27)）**：在 [index.mjs](<index.mjs>) 中为每个插件实例新增有界（上限 128 条、SHA-256 凭据摘要键，不保存明文凭据）的 `createUsageCache`：成功余额读数缓存 **5 分钟**（降低 Magpie 1 分钟刷新对 `/api/user/self` 的冲击），触发阿里云 WAF 滑块后进入 **10 分钟退避冷却**（冷却期内跳过 `/api/user/self` 与 `/api/user/login`，直走免 WAF 的 `spendOf()` 回报实时累计消耗）；更新账号 `cookie`、`accessToken`、`userId`、`site`、`username`/`password` 或 `quotaPerUnit` 时指纹立即变化并立刻解除冷却；凭据失效（`expired`）时清除缓存、不进冷却、不伪装瞬态错误。
- **兼容 Magpie `keepLast` 历史余额保留与可执行恢复指引**：WAF 拦截报错显式返回 `signIn: "kept"`（防止误标账号登出）并附带瞬态重试标记 `WAF challenge, asks again after cooldown`（命中 Magpie `keepLast` 的 `passing` 规则且不命中 `readDeferred`/`signInGone`），让 Magpie 原生保留上次成功余额与 `asOf` 时间戳同时在 `ReadError` 展示最新累计消耗；移除过时的「或站点用户名密码」误导，改为明确恢复指引（不影响模型调用；可在站点控制台查看实时余额，或在浏览器通过站点验证后更新账号 `cookie` 临时恢复，并诚实提示阿里云 WAF 票据过期后会再次触发），继续保留 `#21` 占位 `0 / 0` 防覆写语义。
- **站内接口请求头与模型网关解耦**：`userHeaders()` 与 `signIn()` 改用中性站点头 `SITE_API_HEADERS`（`Accept: application/json`、`User-Agent: Mozilla/5.0`），不再向 `/api/user/*`、`/api/log/*` 注入模型网关专用的 `codex_cli_rs/0.101.0` 和 `originator: codex_cli_rs`；仍支持账号级非保留 `metadata.headers` 覆盖/显式清除并拦截保留鉴权头，模型网关 `/v1/*` 与 `/v1beta/*` 行为不变。
- **测试与文档同步**：本地通过 **Node.js 497 项、policy 14 项、Python 2 项**回归（[usage.test.mjs](<usage.test.mjs>) 新增 8 组缓存/冷却/WAF 契约/站点头回归用例），并在 `wap-vps` 生产环境完成 `0.1.18-dev.1` 试部署复审（4 个账号历史余额均通过 `quotas.json` 恢复显示并同步展示最新累计消耗与恢复指引）；npm 安装示例、登录流程与升级指南固定到 0.1.18，README 保持仅展示近三个版本（0.1.18 / 0.1.17 / 0.1.16）的改动日志，更早历史完整保留在本页。

## 0.1.17 — 2026-12-07

- **Antigravity（`agy` / `agy-hub` / `agy-sdk`）与多客户端请求头预设及 Gemini 专用隔离**：新增 [headers.mjs](<headers.mjs>)（[Issue #26](https://github.com/ZhaoJun233/agentrouter-magpie-plugin/issues/26)），在保持默认 `headerPreset: "codex"` 与 `geminiHeaderPreset: "inherit"` 零回归的前提下，支持全局与 Gemini `/v1beta` 专用预设（`codex`、`agy`、`agy-hub`、`agy-sdk`、`claude-code`、`opencode`、`none` 及 `"antigravity"`/`"agy-cli"` 等别名）、多行或对象形式 `customHeaders` / `geminiCustomHeaders`，以及 `userAgent` / `geminiUserAgent` 语法糖与账号级 `metadata.{headerPreset,userAgent,geminiHeaderPreset,geminiHeaders}` 覆盖。切换为非 Codex 预设或非 Codex 自定义 UA 时自动抑制默认的 `originator: codex_cli_rs`（显式配置除外），支持 `Header-Name:` 显式清除前层头，并限制 32 KiB / 64 条 / 单值 2048 字符，拒绝控制字符/CRLF 与 `Authorization`/`Cookie`/`New-Api-User`/`X-Api-Key`/`X-Goog-Api-Key`/`Host` 等保留头。
- **Magpie「自定义请求头」提供商面板开放编辑**：新增 `ui/request-headers.{html,js,css}`，兼容 `sandbox="allow-scripts"` 与官方主题变量，提供全局与 Gemini 预设下拉选择、快捷填充模板（`agy` / `Codex` / `SDK`）、实时生效预览、保存前保留头与格式校验、保留无关选项增量保存以及一键恢复默认；[package.json](<package.json>) 补齐 `headers.mjs`、双 `provider` 面板声明与插件选项默认值。
- **兼容与上游实测边界**：`modelsOf` 与 [response.mjs](<response.mjs>) 的 401 客户端拒接提示同步指引至「自定义请求头」面板（继续保持 `send-codex-headers` 与 `X-Magpie-Sign-In: kept`）；如实说明 2026-12-07 实测中 `codex`/`claude-code`/`opencode` 放行，站点 `/api/status` 公告已列出 `antigravity` 但公开测试的 `agy` 候选 UA 暂仍被网关以 `401 unauthorized client detected` 拒接，用户可在面板中直接修改自定义请求头立即适配。
- **测试与文档同步**：本地通过 **Node.js 489 项、policy 14 项、Python 2 项**回归（新增 [headers.test.mjs](<headers.test.mjs>) 9 项），并在生产环境完成 `0.1.17-dev.1` 试部署复审；npm 安装示例、登录流程与升级指南固定到 0.1.17，README 保持仅展示近三个版本（0.1.17 / 0.1.16 / 0.1.15）的改动日志，更早历史完整保留在本页。

## 0.1.16 — 2026-12-07

- **余额查询防超时（`context deadline exceeded`）**：[index.mjs](<index.mjs>) 新增独立于模型请求的余额超时预算（`USAGE_BUDGET_TIMEOUT = 15s`、单步 `USAGE_STEP_TIMEOUT = 6s`、日志聚合 `USAGE_STAT_TIMEOUT = 4s`，严格低于 Magpie 20s 宿主超时上限），并在 `usageOf(getAuth, provider, options)` 全链路通过 `AbortSignal.any` 透传宿主 `options?.signal`；调整 `spendOf()` 回退顺序，在存在 API Key 时优先请求轻量的 `/v1/dashboard/billing/usage`（~250ms），失败或无 Key 时再回退 `/api/log/self/stat`（避免大消耗账号全表聚合耗时 21–30s+ 击穿宿主超时）。
- **401 客户端标识拒接防误标过期与连锁切号**：[response.mjs](<response.mjs>) 新增有界（64 KiB / 2s）401 识别，仅当响应正文包含 `unauthorized client detected`（兼容 JSON 与纯文本）时转为 HTTP `400`（`code: "unauthorized_client"`、`type: "agent_router_unauthorized_client"`）并附带 Magpie 官方协议头 `X-Magpie-Sign-In: kept`，避免关闭 `send-codex-headers` 或使用非白名单 `User-Agent` 时触发 Magpie 把全部正常账号标为已过期（`lapsed`）并连锁切号；真实 `invalid_api_key` 等其他 401 及超界响应仍保持原样透传。[index.mjs](<index.mjs>) 同步在 `modelsOf` 的 401 降级原因与 `send-codex-headers` 开关说明中明示该风险。
- **实际模型校验面板首屏稳定与样式优化**：[ui/model-guard.html](<ui/model-guard.html>) 默认以开启态绘制（移除子配置行初始 `hidden` 跳变），[ui/model-guard.css](<ui/model-guard.css>) 改为 `--magpie-card` + 透明 `body` 背景并收紧垂直间距（注：旧版 Magpie 弹窗中面板与「高级」区域重叠属于上游 `#7570` 宿主 CSS 缺陷，需将 Magpie 客户端升级至 `2026-12-02` 之后版本）。
- **测试与文档同步**：本地通过 **Node.js 480 项、policy 14 项、Python 2 项**回归，并在生产环境完成 `0.1.16-dev.1` 与 `0.1.16-dev.2` 试部署复审；npm 安装示例、登录流程与升级指南固定到 0.1.16，README 保持仅展示近三个版本（0.1.16 / 0.1.15 / 0.1.14）的改动日志，更早历史完整保留在本页。

## 0.1.15 — 2026-12-06

- **安全边界与漏洞修复**：[pr-policy.cjs](<.github/scripts/pr-policy.cjs>) 改用循环收敛的 `stripHtmlComments` 剥离嵌套、混淆及未闭合 HTML 注释（修复 CodeQL Alert #1）；[local-checkin.mjs](<local-checkin.mjs>) 重写 `readLocal` 为先以 `O_RDONLY | O_NOFOLLOW` 打开描述符再执行 `handle.stat()` 校验（无内核 `O_NOFOLLOW` 平台在打开后补齐 `lstat` 与 `dev`/`ino` 一致性校验，消除先检后开 TOCTOU，修复 CodeQL Alert #2）；[index.mjs](<index.mjs>) 为控制面与模型清单请求显式设置 `redirect: "error"`、收敛 `signIn`/`balanceByToken`/`checkinOf`/`oauthState`/`siteAuthConfig` 错误回显、实施 `jsonOrText` 有界读取（默认 128 KiB / 模型列表 1 MiB，保留大体积 HTML WAF 识别）、新增 `isSafeRequestUrl` / 收紧 `isURLish` 并在 `headersOf` 过滤 `RESERVED_CUSTOM_HEADERS`。
- **Magpie 宿主集成与多协议模型目录**：[package.json](<package.json>) 补齐 `magpie.name`、内联 SVG `magpie.icon` 与中/英 `magpie.summary`；[index.mjs](<index.mjs>) 补齐 `auth.website`，为 `modelsOf` 兜底返回附加 `Symbol.for("magpie.fellBack")` 与 `Symbol.for("magpie.fellBackWhy")` 避免覆写宿主缓存并接入宿主 `signal`；默认声明模型升级为 `gpt-6.2-sol` / `gpt-6.2-astra`（内置 1.05M 上下文、128K 输出、视觉输入与 `low`/`medium`/`high`/`xhigh` `variants`）；新增纯 Anthropic 模型识别（`@ai-sdk/anthropic` 并在 `/messages` 端点附加 `x-api-key`）；默认 Codex 头补充 `originator: "codex_cli_rs"` 并透传合法来路 `codex_cli_rs/*`、`claude-cli/*`、`claude-code/*` UA（Claude UA 不附带 Codex `originator`）。
- **Responses 兼容扩展**：[request.mjs](<request.mjs>) 扩展路径匹配支持 `/responses/compact` 与 `/responses/input_tokens`（仅主端点 `/responses` 注入 `store: false`）；新增 `isServerReference` 识别并保护无 `type` 的纯 `{ id }` 引用；`hasInlineContent` 新增支持 `custom_tool_call`、`custom_tool_call_output` 与 `additional_tools`；随 `portableResponses` 新增保守的 `patchToolSchemas`（递归清理非 `strict` 工具 `parameters.required` 中未声明的悬空字段与空 `required: []`）。
- **测试与文档同步**：本地通过 **Node.js 475 项、policy 14 项、Python 2 项**回归，并在 `wap-vps` 完成 `0.1.15-dev.1` 试部署复审；npm 安装示例、登录流程与升级指南固定到 0.1.15，README 保持仅展示近三个版本（0.1.15 / 0.1.14 / 0.1.13）的改动日志，更早历史完整保留在本页。

## 0.1.14 — 2026-12-06

- **允许同模型不同后缀（`allowModelSuffixes`，默认关闭）**：在 [model-guard.mjs](<model-guard.mjs>) 新增通用主名称匹配函数 `modelSuffix(requested, actual, modelNames)`。开启后，插件根据请求 API ID 与提供商模型目录（按最长匹配及连字符边界解析；仅 Gemini `gemini-*` 允许省略 `google/` 命名空间前缀，无目录依据时不猜测裁剪请求名）放行同一主名称的任意非空后缀（如 `-es`、`-ps` 等，不维护后缀白名单）；不同主名称、非 Gemini 前缀、空后缀、包含 `/` 或空白/控制字符的候选仍判定为错配并按原预算重试，SSE 中先声明获准后缀、后声明其他主名称仍会否决整条响应。获准后缀保留原始响应与实际模型字段，不追加重试。
- **模型错配提醒（`modelMismatchNotifications`，默认开启）**：新增 [model-notice.mjs](<model-notice.mjs>)（`createModelMismatchReporter`），在校验开启且检测到错配重试、终止或获准后缀时，经 `client.tui.showToast`（降级 `client.app.log`）记录请求/实际模型、后缀、尝试次数与后续动作，并通过 `magpie.tag` 在模型旁标注「曾转发后缀 …」「曾转发其他模型」「已放行后缀 …」「已放行同名模型」或「已允许后缀·上游错误」（限制 16 字符；名称清理控制字符并截断 200 字符）；通知接口缺失、抛错或挂起时非阻塞继续执行，且不改变零输出前置错误的保留规则。
- **面板与包清单同步**：在 `ui/model-guard.{html,js,css}` 保持 PR #24 沙箱兼容（无 `<form>`、使用 `--magpie-line`/`--magpie-red`/`--magpie-card`、`type="button"` 点击及 Enter 键防重复触发保存）的同时新增「允许同一模型的不同后缀」与「模型错配提醒」开关；[package.json](<package.json>) 将 `model-notice.mjs` 加入 `files` 并补充 `magpie.options` 默认值（`allowModelSuffixes: false`、`modelMismatchNotifications: true`），在 [model-guard.test.mjs](<model-guard.test.mjs>) 与 [content-filter.test.mjs](<content-filter.test.mjs>) 增补回归用例。
- npm 安装示例、当前登录流程与升级指南固定到 0.1.14；README 精简为仅展示近三个版本（0.1.14 / 0.1.13 / 0.1.12）的改动日志，更早历史完整保留在本页。

## 0.1.13 — 2026-12-04

- 完成 [Issue #23](https://github.com/ZhaoJun233/agentrouter-magpie-plugin/issues/23) 与 [PR #24](https://github.com/ZhaoJun233/agentrouter-magpie-plugin/pull/24)（合并提交 `2e5da55`）：新增默认开启的**实际模型校验**（[model-guard.mjs](<model-guard.mjs>)），比较 Gemini Native（`modelVersion`）、Responses（`model` / `response.model`）、Chat（`model`）与 Anthropic Messages（`model` / `message_start.message.model`）的协议模型元数据；明确错配时整条丢弃并复用同一份已处理请求。总请求次数可手动设置，最小 2、默认 3（包含首次请求），连续错配达到预算后返回 HTTP 400（`agentrouter_model_mismatch`，`retryable: false`）并停止；任意一次匹配即只返回该次回答。
- 在 AgentRouter 编辑页新增官方 `magpie.panels` 校验面板（`ui/model-guard.{html,js,css}`），开启后显示次数数字框、关闭时隐藏，保存 `modelGuardEnabled` / `maxModelAttempts`；采用 `button[type="button"]` 的 `click` 与 `Enter` 键保存（兼容 Magpie `sandbox="allow-scripts"` 与 `form-action 'none'` 沙箱策略）及官方主题变量 `--magpie-line` / `--magpie-red` / `--magpie-card`，不把数值放入仅支持布尔值的 `auth.options`。
- 开启校验时成功 JSON / SSE 完整暂存后交付，覆盖末尾模型字段、后续变化及错配后晚到错误；每次读取上限为 64 MiB / 10 分钟，取消、读取失败或检查未完成时不放行部分回答。安全解析最后的 `/models/...` 路径段与 URI 编码，显式非 JSON 或非法 UTF-8 请求体直接透传；零输出前置错误（如空 `response.created` 紧接 `response.failed`）交由 `explainResponse` 保留上游 429 / 业务错误，`isGuardTerminalResponse` 保护终态 400 不被二次改写。缺失模型声明无法验证，普通上游错误不因校验追加重试。
- 新增 70 项模型校验合成回归测试（[model-guard.test.mjs](<model-guard.test.mjs>)），覆盖 JSON / SSE、次数配置、请求重放、取消、读取边界、面板沙箱及零输出错误隔离，并在文档同步记录流式显示延迟、重复计费、上游内置工具可能重复执行风险与不自动重试边界的模型错配例外。
- npm 安装示例、当前登录流程与升级指南固定到 0.1.13，GitHub Release 附带完整 tarball（含 `model-guard.mjs` 与 `ui/`）及 `SHA256SUMS`。

## 0.1.12 — 2026-12-03

- 修复 [Issue #21](https://github.com/ZhaoJun233/agentrouter-magpie-plugin/issues/21)：`signIn()` 将 `POST /api/user/login` 返回的占位零值（`quota === 0 && used_quota === 0`）识别为无有效余额（同时保留真实耗尽账号 `quota === 0 && used_quota > 0` 与正余额零消耗账号 `quota > 0 && used_quota === 0` 的正常展示），防止将缓存余额覆写成 `$0.00 / $0.00`。
- `balance()` 与 `usageOf()` 在登录未提供有效余额时保留前置 `blocked` / `expired` 错误原因：已确认被阿里云 WAF 拦截时不重复撞 WAF，直接回退 `spendOf()` 并明确提示“未覆写为 $0.00”（由 magpie 保留上次有效读数）；仅在非 WAF 失败且登录返回 `Set-Cookie: session=...` 时，使用新会话 Cookie（不带过期 `accessToken`）补查一次 `/api/user/self`（`userHeaders` 同步优化为无令牌时省略空的 `Authorization` 头）。
- 在 [usage.test.mjs](<usage.test.mjs>) 新增 5 组回归用例，并同步更新 [README.md](<README.md>) 余额说明。
- npm 安装示例、当前登录流程与升级指南固定到 0.1.12；包含提交 `bec3cfd` 的登录占位零值与 WAF 错误透传修复，GitHub Release 附带完整 tarball 与 `SHA256SUMS`。

## 0.1.11 — 2026-12-03

- 新增上游 Gemini Native（`@ai-sdk/google` + `/v1beta`）自动适配：`modelsOf` 根据 `/v1/models` 的 `supported_endpoint_types`（缺失时按 `gemini-*` 兜底）识别 Gemini 模型并绑定对应国际站/国内站/自定义端点的 `/v1beta` 基地址，不再发送 `/v1/responses`，同时补全 1M 上下文、视觉/多模态输入与思考强度 `variants`（并修复非 Gemini 模型及降级默认列表的 `capabilities.reasoning`/`toolcall` 声明）。使用 Gemini 系列模型时请先接入 Agent（比如 Pi）再进行使用。
- `loader.fetch` 在保持原有缺失 key 拦截、单次请求与零凭据泄露边界的同时，将 `/v1(?:/v1beta)?/models/{id}:(generateContent|streamGenerateContent)` 路径自动归一化为 `/v1beta/models/...`（保留 `?alt=sse`、自定义子路径、含 `/` 模型 ID 与 `Request.signal`），同时注入 `x-goog-api-key` 与受 `send-codex-headers` 控制的客户端标识。
- Gemini `generateContent` 正文不受 `/responses` 专属开关（`codex-session-repair`、`portable-responses`、`text-filter`）改写；`response.mjs` 对 HTTP `200`/`400`/`429` JSON 及 HTTP `200` SSE 中的单元素数组错误封套 `[{"error": ...}]`（含假 200 中的 5xx 错误体）保守兼容识别，保留正常 Gemini JSON/SSE 与原生 5xx 响应逐字节透传及业务错误否决。新增回归测试 [gemini-compat.test.mjs](<gemini-compat.test.mjs>)。
- npm 安装示例、当前登录流程与升级指南固定到 0.1.11；包含提交 `1aa6df7` 与 `30ed417` 的上游 Gemini Native 适配与边界加固，GitHub Release 附带完整 tarball 与 `SHA256SUMS`。

## 0.1.10 — 2026-11-17

- 新增提供商开关 `codex-session-repair`「清理 Codex 会话的旧资源绑定（有损）」，默认关闭并提供启用确认提示。将用户提供的离线工具清理规则适配到有界的 `/responses` 发送副本，不修改客户端日志、SQLite 或缓存。
- 开启后清理已识别的旧资源 ID、加密/压缩历史与仅引用项，保留明文消息、助手文本类型、函数/自定义工具的数据与关联；可能丢失上下文，不保证跨资源恢复。清理后空输入或不可重放的工具数据在本地返回 400，不发送请求或重试。
- 保留原三个功能开关及默认值，全部名称和说明改为中文；同步中文包描述、使用说明和独立开关组合回归。原始请求与正常响应的保留规则仍适用于未开启的有损模式。
- npm 安装示例、当前登录流程与升级指南固定到 0.1.10；发布包包含必需的 `session-repair.mjs`。功能变更见 [PR #16](https://github.com/ZhaoJun233/agentrouter-magpie-plugin/pull/16)，问题背景见 [Issue #15](https://github.com/ZhaoJun233/agentrouter-magpie-plugin/issues/15)。

## 0.1.9 — 2026-11-14

- 支持通过 magpie「插件 → 已安装 → AgentRouter → 选项」编辑 `retryAfterSeconds`，保存后下一次请求生效；账号 metadata 可覆盖插件默认值。原版 magpie 0.1.3906 仍有 60 秒冷却下限，需要相应宿主修复。
- 已识别的 429 限流缺省等待时间改为 **10 秒**，可通过账号 `metadata.retryAfterSeconds` 自定义；JSON 与 SSE 路径共用，兼容宿主传入的顶层字段，各账号独立。
- 保留上游 `Retry-After`（秒数或 HTTP 日期）及毫秒等待提示，仅在没有这些提示时补充配置值；配置须为正整数或纯数字字符串，非法值回退为 10 秒。
- token 限流和通用 429 限流均适用；保留业务错误优先级、未知响应与正常流，不新增自动重试。

## 0.1.8 — 2026-11-10

- 新增第三种登录方式「系统访问令牌（读取已有 Key）」：站点 + 系统访问令牌 + 用户 ID + 可选模型 Key ID，只读取账号已有 Key，不请求 OAuth 授权接口，也不创建、轮换或修改任何 Key。
- 多把启用 Key 时要求用户按站点「令牌」页 ID 列的 Key ID 指定一把，经 `GET /api/token/{id}` 只读读取；唯一启用且完整的 Key 时直接使用，其余分类沿用既有失败文案。Key ID 是该站点对用户可见的数字列，不是隐藏字段。
- 模型 Key ID 在表单、授权入口和请求函数中统一校验；非法值在发出请求前拒绝，留空与合法数字 ID 的行为保持不变。
- 移除 0.1.7 的 LinuxDo OAuth 登录入口，含其常量、`/api/status` 的 `linuxdo_client_id` 读取与死代码 `codeOf`。真实验证结论：授权回落到站点注册路由 `https://agentrouter.org/oauth/linuxdo`（非 `/oauth/linuxdo/magpie`），站点前端在该路由自行请求 `/api/oauth/linuxdo`（真实验证记录 1 次、HTTP 403）并跳走，地址栏不保留 code/state，插件侧手动回填在任何兑换请求前即被拒绝；公开资料无 redirect_uri 匹配规则，站点前端确认该路由精确匹配且无可抑制自动兑换的标志位。
- GitHub 登录链路与提问形状不变；`/api/oauth/*` 仅由 GitHub 授权链路调用。PR 作者报告真实账号复测：2 次 `/api/token`、0 次 `/api/oauth`，唯一 Key 与按 Key ID 两条路径均成功且返回 Key 与账号已存 Key 一致。发布验证与限制见优化文档。

## 0.1.7 — 2026-11-10

- 新增国际站 `agentrouter.org` / 国内站 `ps.air-outer.com` 选择，登录顺序为 API Key、GitHub、LinuxDo。API Key 保留宿主原生单密钥输入；GitHub / LinuxDo 选择站点后填写系统访问令牌，使用浏览器授权及完整手动回调查找已有模型 key。
- 新国内站授权显式保存 `metadata.apiBase`，模型请求和模型列表使用所选站点。旧账号的 key、site、显式 endpoint / apiBase 保留，不将旧 `site: air` 自动迁移为国内模型端点。
- OAuth 兑换实际发送 state 接口下发的站点 session；两种提供商独立校验各自 client ID。LinuxDo 使用 `/oauth/linuxdo/magpie` 回调，保存提供商标识；未新增 LinuxDo Cookie 自动登录或签到续期机制。
- LinuxDo 回调流程的合成回归通过，但未进行真实账号 OAuth 实测；回调被拒绝或无法完成时可使用 API Key 接入。此次本地验证覆盖 297 项 Node.js、13 项 policy、2 项 Python，另有 38 项独立合成回归；这些结果不代表线上授权或模型调用已验证。
- npm 安装示例与登录、端点兼容、升级回退文档同步到 0.1.7。相关变更见 PR #9、Issue #10。

- 修复 Windows 内置 Administrator 在 CI 中被 `icacls` 记作 `LA`、导致安全目录被误拒绝的问题：使用当前完整 SID 的原生 ACL 往返结果识别身份，保留共享权限拒绝策略和 Linux 权限检查；补充跨平台权限与域 SID 反例测试。

- 修复 Issue #2：完整 assistant 历史内联后保留 `output_text` 及其空 `annotations` / `logprobs`，避免误转 `input_text` 导致上游 400；其他角色、工具调用和认证行为保持不变。
- 采用 PR #3 的角色区分修复，但不引入其 reasoning 状态裁剪：推理 ID、加密内容、仅引用和未知字段继续保留。补充角色、资源切换、安装后 loader 与无损状态回归；合成测试不代表真实上游验证。

## 0.1.6 — 2026-11-06

- 登录顺序保持 API Key 在前、GitHub 在后。API Key 无插件问题，只用宿主原生单输入；保存不代表验证。当前宿主 API `authorize` 不接收原生 key，因此不添加保存前验证、第二个 key 字段、verified 标记或状态徽章。
- GitHub 仅预先询问系统访问令牌（遮蔽输入），随后由用户浏览器授权、回填完整回调 URL，再查找已有模型 key。管理令牌不是模型 key；不是免令牌或全自动 OAuth。
- 首次登录移除端点、站点、请求头、用户 ID、用户名密码及 Cookie 问题。新账号默认 `agentrouter.org`；升级保留旧账号 key、site 和其他既有设置，不做自动迁移。
- 已有 key 查找兼容已知 `data.items` / `data` 数组形状；候选须启用（`status=1`）、非空、未掩码、未过期，按 key 去重后必须唯一。多个候选、无候选、未知响应或分页截断不确定时要求手动 API Key 恢复，不自动创建、轮换、重试，也不以空 key 完成 OAuth。
- loader 对缺失 key 或保留占位 key 在网络前返回本地 `400 agentrouter_missing_api_key`。
- 文档移除旧首次登录问题清单，区分保存、模型测试、账号余额与签到；宿主“已登录”不代表模型已验证。高级 metadata 仍可通过既有手动配置维护；插件选项仅支持布尔开关，没有新增 Cookie 设置页。
- npm 安装说明固定到 0.1.6，要求先查询官方 registry 并核对宿主实际加载版本；继续原本地目录注册的用户不要重复添加 npm 插件。本地原生回归 278 项 Node.js、2 项 Python 通过；离线验证不代表真实授权或模型已验证。
- 不改变限流、Responses 兼容、过滤或签到运行逻辑；独立 [本地签到工具](<LOCAL-CHECKIN.md>) 保持不变，不自动启用。

## 0.1.5 — 已发布

- 新增内部共享有界读取器：请求保持 **4 MiB / 2 秒**，JSON 响应诊断限制为 **64 KiB / 2 秒**。检查副本，不消费原正文；无法可靠读取或解析时放弃改写。
- 在明确错误封套内新增有限的数字状态、错误码与繁忙短语分类；每层验证错误叶子，只继承合法数字状态，深度预算耗尽时透传。认证、权限、余额、配额及内容策略等业务原因优先，不误包装成暂时性故障。
- 保留既有 token 限流、内容拒绝、跨资源历史和空完成专用类型；保留上游错误代码/消息、等待头和请求标识。新增分类不自行设置通用等待时间，也不添加重试。
- SSE 保持 **64 KiB / 15 秒** 前导边界，改为增量分行；兼容混合换行、跨块 UTF-8、多行 data 和重复 event 最后值。遇有效内容或未知事件/形状即停止诊断，保留原始字节、取消、背压及在途读取。
- 独立文本过滤支持普通 `output_text.logprobs: []`，无论历史内联是否开启；关闭内联时只替换文本，不删 ID、类型或元数据。非空/未知概率数据、真实注释、工具及不透明状态继续保留。
- 修复重复过滤时可能跨越已有过滤标记或吞掉代码结构分隔符的问题，保留下一非空行缩进；加强 Markdown 边界与幂等性回归。
- 选项、默认值、公开根入口、登录配置与依赖不变。本地原生验证为 **255 项 Node.js + 2 项 Python** 通过，并获独立范围复核接受；不构成线上恢复保证。

参考 MIT 项目 [AgentRouter-Codex-Filter](<https://github.com/alexcarterio/AgentRouter-Codex-Filter>) 的离线 V12.2 源码 ZIP 所体现的保守诊断思路，**独立实现插件行为**；未核验远端提交，不移植其独立代理、仪表盘、遥测、多层自动重试或有损历史清理。详细取舍见 [优化说明](<docs/OPTIMIZATION.md>)。

## 0.1.4

以下登录问答为历史行为，已由 0.1.6 的简化流程替代；不是当前版本的操作步骤。

- GitHub 登录先选择站点，系统访问令牌使用遮蔽输入；签到续期默认跳过，仅主动配置时显示 GitHub Cookie 获取说明与本地格式校验。格式通过不代表线上有效，普通登录无需配置签到续期。
- 修复完整普通历史消息带空 `logprobs: []` 时未能参与内联重放的问题；保留工具关联、非空或未知概率数据、引用注释、推理/加密及其他不透明状态。
- 明确历史兼容边界：仅对已有完整内联内容的适用条目去除资源本地 ID，不恢复仅存在于其他上游资源的历史或加密状态，不把这一补充描述为跨资源问题的通用解法。

0.1.4 的空概率数组修复针对**历史内联**；0.1.5 进一步补齐**独立文字过滤**路径，两者不是同一项改动。
