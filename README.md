# AgentRouter 插件（magpie）

给 magpie 接入 AgentRouter [国际站](https://agentrouter.org/)或[国内站](https://ps.air-outer.com/)：支持 API Key、GitHub 与系统访问令牌登录，提供模型调用、余额与用量查询、每日签到、**可自定义请求头**，以及可独立开关的实际模型校验、文字替换、历史内联和 Codex 会话资源清理。

## 文档导航

- [贡献指南](<CONTRIBUTING.md>)：Issue → PR → 自动检查 → 人工审查。
- [安全政策](<SECURITY.md>)：敏感信息处理与私密漏洞报告。
- [优化设计与升级指南](<docs/OPTIMIZATION.md>)：问题背景、与参考项目的取舍、兼容边界、升级/回滚与本地验证。
- [更新日志](<CHANGELOG.md>) 收录 0.2.0 和历史版本的变更记录。
- [本地签到说明](<LOCAL-CHECKIN.md>)：独立签到工具的使用与安全边界。

**本文目录：**
[近期更新](#近期更新) ·
[快速上手](#快速上手) ·
[配置参考](#配置参考) ·
[账号能力：余额、消耗与签到](#账号能力余额消耗与签到) ·
[协议、模型列表与请求兼容](#协议模型列表与请求兼容) ·
[响应诊断、错误处理与实际模型校验](#响应诊断错误处理与实际模型校验) ·
[已知问题与排查](#已知问题与排查) ·
[开发与仓库文件](#开发与仓库文件)

> 仓库源码更新不等于 npm 发布或你的网关已升级。请按升级指南自行验证；不要把真实 Cookie、访问令牌、私有词表或抓包提交到仓库。

---

## 近期更新

### 0.2.0 账号导入简化

已有模型 API Key 时，选站点后只需粘贴一次。使用系统访问令牌时，Magpie 会先检查已有模型 Key。只有一把可用时自动选中，多把或列表不完整时再填写数字 ID，无需重新输入系统访问令牌。

### 0.1.19：Gemini Schema 数值归一化与瞬态错误防误判 413

- **Gemini Native Schema 数值约束归一化**：在 [request.mjs](<request.mjs>) 新增 `normalizeGeminiSchemas()`，对 `POST .../models/*:generateContent` 与 `:streamGenerateContent` 的工具声明和 `responseSchema` 中的 proto3 字符串数字约束（如 `maxItems: "12"`、`minLength`、`minimum` 等及其 snake_case 变体）转为 JSON 数字，修复 Antigravity（`agy`）等客户端调用 `gemini-4-carbon` 时触发 HTTP 400 `value at properties.steps.maxItems must be a number`；跳过 `default` / `enum` / `example` / `const` 等数据关键字，无变化请求快速短路透传。
- **瞬态错误正文隔离，防止被 Magpie 误转为 413**：在 [response.mjs](<response.mjs>) 中，当 429/500/502/503/504 瞬态错误的上游原文或 `code` 命中 Magpie 字节上限关键词（`BODY_CAP_WORDS`）时，将截断（256 字符）并 URL 编码的上游原文移至响应头 `x-agentrouter-upstream-error`，避免上游繁忙被宿主误改写为 413 `request_too_large` 并诱发 Codex 上下文压缩循环。

### 0.1.18：余额查询缓存、WAF 退避冷却、历史余额保留与恢复指引

- **5 分钟余额缓存与 10 分钟 WAF 退避冷却**：为每个插件实例增加基于凭据 SHA-256 摘要的有界缓存 `createUsageCache`（上限 128 条，[Issue #27](https://github.com/ZhaoJun233/agentrouter-magpie-plugin/issues/27)），成功读数缓存 5 分钟，触发 `/api/user/self` 阿里云滑块后进入 10 分钟冷却并直接走 `spendOf()` 回报实时累计消耗；更新账号 `cookie`、`accessToken`、`userId` 或切换站点立即失效冷却并重探，凭据失效（`expired`）时清除缓存且不进冷却。
- **保留 Magpie 历史余额与明确恢复指引**：WAF 拦截报错显式返回 `signIn: "kept"` 并附带 `WAF challenge, asks again after cooldown`（兼容 Magpie `keepLast` 的 `passing` 规则），保留上次成功余额与 `asOf` 时间戳同时在状态展示最新累计消耗；移除过时的站点密码提示，明确「不影响模型调用，可在站点控制台查看实时余额或更新浏览器 `cookie` 临时恢复」。
- **站内接口请求头与模型网关解耦**：`userHeaders()` 与 `signIn()` 改用中性站点头（`Accept: application/json`、`User-Agent: Mozilla/5.0`），不再向 `/api/user/*`、`/api/log/*` 发送模型网关的 `codex_cli_rs` 与 `originator`，模型调用链路不变。

### 0.1.17：Antigravity（agy）请求头预设、Gemini 专用覆盖与自定义请求头面板

- **Antigravity（`agy`）与多客户端预设及 Gemini 专用隔离**：新增 [headers.mjs](<headers.mjs>)（[Issue #26](https://github.com/ZhaoJun233/agentrouter-magpie-plugin/issues/26)），默认保持 `headerPreset: "codex"` 与 `geminiHeaderPreset: "inherit"`，支持 `codex`、`agy`、`agy-hub`、`agy-sdk`、`claude-code`、`opencode`、`none` 预设、`geminiHeaderPreset`（仅作用于 Gemini `/v1beta` 请求）、多行/对象 `customHeaders` 与 `geminiCustomHeaders`，以及 `userAgent` / `geminiUserAgent` 简写；非 Codex 预设或自定义 UA 自动抑制默认 `originator: codex_cli_rs`，并拦截 `Authorization`、`Cookie`、`New-Api-User`、`X-Api-Key`、`X-Goog-Api-Key`、`Host` 等保留头。
- **「自定义请求头」提供商编辑页面板**：新增 [ui/request-headers.html](<ui/request-headers.html>)（及同目录 `request-headers.{js,css}`），可在 Magpie 的 AgentRouter 编辑页直接切换全局/Gemini 预设、快捷填充模板、实时预览、校验保存并保留其余插件选项，支持一键恢复默认。
- **401 诊断引导与选项示例**：`modelsOf` 与 [response.mjs](<response.mjs>) 的 401 客户端拒接提示同步指向「自定义请求头」面板（保留 `send-codex-headers` 与 `X-Magpie-Sign-In: kept`）；无面板宿主可用以下插件 JSON 选项（或简写 `{ "userAgent": "agy" }`）：

```json
{ "headerPreset": "codex", "geminiHeaderPreset": "agy", "customHeaders": "", "geminiCustomHeaders": "" }
```

> 更早版本（0.1.16 及以前）的改动日志已归档在 [CHANGELOG.md](<CHANGELOG.md>)。**本页安装与登录流程适用于 0.2.0**，下方命令固定该版本，安装前先查询 npm 官方 registry；源码版本号不等于已发布或你的网关已升级。

---

## 快速上手

按以下步骤完成插件安装、账号配置与客户端接入；上游账号、网络与宿主版本仍需分别验证：

### 1. 安装插件

#### npm 包安装（固定版本）

包名为 [`opencode-agentrouter-auth`](<https://www.npmjs.com/package/opencode-agentrouter-auth>)。先在 npm 官方 registry 核对目标版本，再交给 **magpie 的插件管理器**安装；仅运行 `npm install` 不会自动把插件注册到 magpie：

```bash
# 在有 Node.js / npm 的终端查询目标版本；确认可用后再安装
npm view opencode-agentrouter-auth@0.2.0 version --registry=https://registry.npmjs.org

# Docker：查询成功后安装，容器名按你的实际部署修改
docker exec magpie magpie plugin add npm:opencode-agentrouter-auth@0.2.0

# 或者，本地 / 原生进程部署
magpie plugin add npm:opencode-agentrouter-auth@0.2.0
```

- Docker 与原生进程命令二选一。安装后用 `magpie plugin list --json`（Docker 中在命令前加 `docker exec magpie`）核对插件，再在面板检查 AgentRouter 的插件选项和登录状态。
- 如果版本查询返回 `E404`，该版本在所查 registry 尚不可用；不要把源码版本号当成 npm 已发布证明，可改用下方源码安装。若仅宿主安装失败，可运行 `magpie plugin registry` 检查它实际使用的 registry；查询命令不会替你修改宿主设置。
- 已用本地目录安装的用户，继续更新原目录即可；不要直接再添加一份 npm 插件。先备份并确认宿主如何关联插件路径、认证及选项，再决定是否迁移，避免重复注册或丢失原配置。
- 固定 `@0.2.0` 便于复现；省略版本会让宿主选择版本，但并不等同于更新所有插件。`magpie plugin update` 则可能更新其他插件，不作为本插件的定点升级步骤。
- 已通过 npm 安装的用户，升级或降级前须确认当前宿主的**单包替换方式以及认证/选项保留行为**；未确认前暂停操作，不直接重复执行 `plugin add`。旧版本也须经 npm 查询确认存在，不能假设仓库旧版本都已发布。[升级/回滚指南](<docs/OPTIMIZATION.md#11-升级与回退>)针对本地包/目录备份，不是已验证的 npm 定点降级流程。

#### Docker 源码安装

**源码安装与 npm 安装二选一，不要重复注册。** 克隆后核对提交及包版本为预期版本，更新已有目录前先备份；最终以宿主实际加载版本为准，不能仅凭本地文件已更新判断升级成功。

```bash
# 假设 magpie 配置卷挂在宿主机 $VOL（按你的实际部署路径修改）
VOL=/path/to/magpie/config

mkdir -p "$VOL/magpie/local-plugins"
git clone https://github.com/ZhaoJun233/agentrouter-magpie-plugin.git "$VOL/magpie/local-plugins/agentrouter"
chown -R 65532:65532 "$VOL/magpie/local-plugins/agentrouter"   # 仅修改本插件；uid/gid 按镜像实际情况修改

# 在 magpie 容器中加载插件
docker exec magpie magpie plugin add /config/magpie/local-plugins/agentrouter
```

#### 本地 / 原生进程源码安装

```bash
git clone https://github.com/ZhaoJun233/agentrouter-magpie-plugin.git
magpie plugin add /path/to/agentrouter-magpie-plugin
```

### 2. 登录并绑定账号

以下流程适用于已加载 0.2.0 的 Magpie。已有账号无需重新登录。新账号可从提供商页面添加，也可运行下方命令。

```bash
docker exec -it magpie magpie plugin login agentrouter
# 非 Docker 环境直接运行：magpie plugin login agentrouter
```

| 手头已有的信息 | 选择方式 |
|---|---|
| 模型 API Key，只需调用模型 | API Key 快捷接入 |
| 模型 API Key，希望先检查模型列表再保存 | API Key 检查后保存（Magpie） |
| 系统访问令牌，已绑定 GitHub，希望通过浏览器授权 | GitHub 授权 |
| 系统访问令牌和数字用户 ID | 系统访问令牌导入 |

#### 账号导入向导与文件预检

在 Magpie 的 AgentRouter 提供商编辑页打开「账号导入向导」，选择手头已有的资料，查看推荐的登录入口和步骤。回到「添加账号」选择对应入口完成登录。

展开「批量文件预检」，选择格式和本地 UTF-8 文件。TXT 先选国际站或国内站，每行一条模型 API Key。CSV 使用 `site,key` 表头，站点填 `org` 或 `air`，每行两列。支持简单双引号包裹字段，字段内不能有逗号、双引号或换行。文件上限 256 KiB，最多 500 条非空数据行。

预检只显示行号、站点和检查结果。同站重复会标出首次出现的行号，跨站使用同一条 Key 时请核对所有关联行。向导不上传文件、不显示密钥，也不写入账号。预检无法判断密钥有效性或与宿主已存账号的重复情况。

#### 本地 CLI 批量预检

**批量写入已停用。** Magpie 0.1.3906 在新旧记录都没有账号标识且 Key 相同时，可能整条替换旧记录，导致原先的站点、请求头或授权信息丢失。四种手动登录方式都可能受影响。请勿通过重复导入来补充授权。

在插件目录用 Node.js 运行 [import-accounts.mjs](<import-accounts.mjs>)。请只使用自己的模型 API Key，将输入文件保存在仓库外、仅自己可读的位置。

```sh
# CSV 首行为 site,key
node import-accounts.mjs ../accounts.csv

# TXT 必须指定站点，国际站用 org，国内站用 air
node import-accounts.mjs ../accounts.txt --site air
```

CLI 只读指定文件，不访问宿主。退出码 `0` 表示预检通过，`1` 表示预检中断，`2` 表示参数、文件或记录有误。旧脚本传入 `--apply` 时，即使预检通过也会停止并返回 `3`，整批零写入。

#### 方案 A：API Key（最简，推荐）

1. 登录所用的 AgentRouter [国际站](<https://agentrouter.org/>)或[国内站](<https://ps.air-outer.com/>)，在「令牌」页面复制你要使用的**模型 API Key**。若尚无密钥，请自行在站点管理，插件不会代建。
2. 选择 `API Key 快捷接入（推荐）`，选中账号所在站点，在**宿主原生密钥输入框**粘贴一次并保存。
3. 新账号模型请求使用所选站点，默认国际站。保存后按下一节运行模型测试；**已保存 / 宿主显示已登录 ≠ 模型已验证可用**。

密钥由宿主直接保存，插件不会在保存前发起模型调用。仅有模型 key 时，余额和签到可能不可用。

**想先检查再保存？** 在 Magpie 选择「API Key 检查后保存」，选中站点，在遮蔽输入框粘贴一次模型 API Key。插件向所选站点请求一次 `GET /v1/models`，收到包含有效模型 ID 的列表后自动保存。检查限时 10 秒，失败或取消时不保存。若站点限制读取列表，可用「API Key 快捷接入」直接保存。

检查只确认能读取模型列表，不发送对话。站点可能公开列表，具体模型的调用权限和额度仍需通过模型测试确认。

#### 方案 B：GitHub 授权（需要管理令牌及手动回调）

适合已绑定 GitHub 的 AgentRouter 账号，流程为：**选择站点 → 系统访问令牌 → 用户浏览器授权 → 完整手动回调 → 查找已有模型 key**。

1. 在 AgentRouter「个人设置」→「访问令牌」复制**系统访问令牌**。它是管理凭据，**不是模型 API Key，也不是 GitHub Personal Access Token**；不能当作模型 key 使用。
2. 选择 GitHub 登录方式和站点，再以遮蔽输入粘贴系统访问令牌。无需填写请求头、用户 ID、账号密码或 Cookie。
3. 打开宿主提供的授权链接，在浏览器完成 GitHub 授权。此流程需要你参与，不是免令牌或全自动 OAuth。
4. 跳转后，从地址栏**完整复制回调 URL**并粘贴回宿主（保留 `code`、`state` 等全部参数）。回调页面可能显示“页面未找到”；不要因此刷新、删参数或只复制授权码，也不要把回调 URL 发给他人。
5. 插件读取已有密钥列表，只接受唯一可用候选（启用 `status=1`、非空、未掩码、未过期，重复 key 先去重；支持 `data.items` 与 `data` 数组）。多个候选、无候选、未知响应或分页截断导致结果不确定时，不会擅自选 key。

**恢复方式：** 查不到唯一 key 时，按提示改选 API Key 并在宿主原生输入框填入目标模型 key。插件不自动创建或轮换密钥、不自动重试，也不会以空 key 宣告 OAuth 成功。

#### 方案 C：系统访问令牌（读取已有 Key）

适合知道用户 ID、希望同时接入账号信息的用户。通常只需**选择站点 → 粘贴系统访问令牌 → 填写用户 ID**。

1. 在 AgentRouter「个人设置」→「访问令牌」复制**系统访问令牌**（管理凭据，非模型 API Key）。
2. 选择「系统访问令牌导入（需用户 ID）」和站点，粘贴系统访问令牌。
3. 填写**用户 ID**：站点用户接口必须同时带用户 ID（否则返回 401），即站点「令牌」页请求头 `New-Api-User` 的纯数字值。
4. 仅在列表完整且只有一把可用 Key 时自动选中。若有多把、存在已启用的掩码记录或分页不完整，在站点「令牌」页核对名称，将 **ID 列的数字**填入 Magpie 的 `Code` 栏。不要在这里粘贴密钥或系统访问令牌。
5. 插件只读取，不创建、轮换或修改任何 Key，也不请求 OAuth 接口。筛选与恢复规则与 GitHub 方案相同。

> **为什么没有 LinuxDo 方案？** 0.1.7 曾提供 LinuxDo 授权登录，但真实验证证明其授权会回落到站点注册路由 `/oauth/linuxdo`，站点前端会立即自兑换 `/api/oauth/linuxdo` 并跳转，地址栏不再保留可用的 `code`/`state`。该入口已在 0.1.8 整体移除；LinuxDo 账号请在浏览器登录站点后，改用「系统访问令牌」方式。

### 3. 测试与验证

保存凭据后分别验证模型与账号数据；宿主“已登录”只说明认证记录已保存，不是模型可用性证明：

```bash
# 1. 测试模型对话是否正常响应
docker exec magpie magpie provider test agentrouter
# 成功时输出类似：✓ responses  3469 ms · gpt-6-astra

# 2. 查看已识别并激活的模型列表
docker exec magpie magpie provider models agentrouter

# 3. 可选：已配置账号数据凭据时检查额度与用量（不是模型验证）
docker exec magpie magpie quota agentrouter
```

### 4. 在客户端中调用

在兼容 OpenAI 接口的客户端（如 Chatbox、NextChat、OpenCode、Cherry Studio、Cursor 等）中配置：

- **API 接口地址 (Base URL)**：`https://你的-magpie-域名/v1`（本地直连填 `http://localhost:3425/v1`）
- **API Key**：你在 magpie 中配置的 Caller Key（网关访问密钥）
- **模型名称**：`agentrouter/gpt-6.2-sol`、`agentrouter/gpt-6.2-astra`（或你在 magpie 中配置的全局模型名）

> AgentRouter 网关强制校验客户端标识（User-Agent 白名单）。本插件**默认已自动附带官方兼容的客户端请求头**，日常在任意客户端发起调用无需做额外请求头配置。

---

## 配置参考

### 开关与插件选项一览

本插件的配置分为两类：**提供商编辑页布尔开关**（`auth.options`）与**插件 JSON 选项 / 专用面板**（`magpie.options`，位于 **插件 → 已安装 → AgentRouter → 选项** 或提供商编辑页对应面板）。不要把 API Key、Cookie 等凭据粘贴到这些选项中。

#### 提供商编辑页布尔开关

| 键名 | 面板名称 | 默认值 | 说明 |
|---|---|---|---|
| `send-codex-headers` | 发送 Codex 客户端请求头 | `true` | 默认附带受认可的 Codex 标识；未配置自定义预设/`User-Agent` 时关闭会触发上游 `401` |
| `portable-responses` | 内联发送完整的 Responses 历史 | `true` | 对可完整内联的 Responses 消息与工具调用去除跨资源绑定 ID（无损） |
| `text-filter` | 发送前替换本地词表中的文字 | `true` | 读取 `content-filter.local.json` 做字面量替换；无词表或 `terms` 为空时不改动 |
| `codex-session-repair` | 清理 Codex 会话的旧资源绑定（有损） | `false` | 丢弃发送副本中的旧资源 ID、加密/压缩历史及仅引用条目，不修改本地日志/数据库 |

#### 插件 JSON 选项（`magpie.options`）

| 选项 | 默认值 | 对应面板 / 作用 |
|---|---|---|
| `headerPreset` | `"codex"` | 「自定义请求头」面板：全局请求头预设（`codex` / `agy` / `agy-hub` / `agy-sdk` / `claude-code` / `opencode` / `none`） |
| `geminiHeaderPreset` | `"inherit"` | 「自定义请求头」面板：Gemini `/v1beta` 专用预设，默认跟随 `headerPreset` |
| `customHeaders` | `""` | 「自定义请求头」面板：全局多行 `Name: value`（或对象）自定义请求头 |
| `geminiCustomHeaders` | `""` | 「自定义请求头」面板：Gemini `/v1beta` 专用自定义请求头 |
| `retryAfterSeconds` | `10` | 已识别 429 限流缺少上游等待提示时的缺省 `Retry-After` 秒数（正整数） |
| `modelGuardEnabled` | `true` | 「实际模型校验」面板：开启严格校验实际返回模型（**全局开关，详见[长生成超时说明](#实际模型校验与长生成超时说明)**） |
| `allowModelSuffixes` | `false` | 「实际模型校验」面板：允许按主名称放行带后缀的实际返回模型 |
| `modelMismatchNotifications` | `true` | 「实际模型校验」面板：模型错配与后缀放行的非阻塞日志提醒与 `magpie.tag` 标记 |
| `maxModelAttempts` | `3` | 「实际模型校验」面板：明确模型错配时的最大尝试次数预算 |

> 还支持 `userAgent` / `geminiUserAgent` 语法糖简写（如 `{"userAgent": "agy"}` 展开为 `agy` 预设，自定义字符串则覆盖 `User-Agent`）。默认 `magpie.maxConcurrency` 为 `2`。

### 自定义请求头

AgentRouter 模型网关（`/v1/models`、`/v1/responses`、`/v1/messages` 及 Gemini `/v1beta/models/*:generateContent` 等）只放行白名单客户端标识；站点接口（`/api/...`）不检查此头，浏览器 UA 同样可用，反过来 `codex_cli_rs` 也不能过滑块 WAF。

| User-Agent / 客户端预设 | 2026-12-07 实测结论（`/v1/models` 与 `/v1beta`） | 说明 |
|---|---|---|
| `codex_cli_rs/0.101.0`（`codex`） | 放行（200 / 无效令牌而非拒接） | 插件默认预设，附带 `originator: codex_cli_rs` |
| `claude-cli/2.1.0 (external, cli)`（`claude-code`） | 放行 | 适合 Claude 协议或模拟 Claude Code |
| `opencode/1.0.0`（`opencode`） | 放行 | OpenCode 客户端标识 |
| `agy` / `agy-hub` / `agy-sdk`（Antigravity 预设） | 站点公告已列 `antigravity`，但上述公开候选 UA 实测暂仍回 `401 unauthorized client detected` | 对应 Issue #26；已内置预设并支持即时自定义覆盖 |
| 浏览器完整 UA / `curl/8.0` / 空 | `401 unauthorized client detected` | 非白名单标识会被拒接 |

#### 三种修改方式

1. **图形面板（推荐）**：在 Magpie 的 **AgentRouter 提供商编辑页 → 自定义请求头** 面板（[ui/request-headers.html](<ui/request-headers.html>)）选择全局/Gemini 预设、编辑多行自定义头、一键填入模板、实时预览生效结果或一键恢复默认。
2. **插件 JSON 选项**（无面板宿主，修改时保留其他既有选项并重载插件）：

```json
{
  "headerPreset": "codex",
  "geminiHeaderPreset": "agy",
  "customHeaders": "",
  "geminiCustomHeaders": ""
}
```

3. **运维脚本（修改账号级 `metadata.headers`）**：[set-ar-headers.sh](<set-ar-headers.sh>) 只输出固定成功提示，不回显请求头内容；命令行参数可能进入 shell 历史或进程列表，**仅用于非敏感客户端标识头**，不要传入鉴权或 Cookie：

```bash
./set-ar-headers.sh 'User-Agent: codex_cli_rs/0.101.0'
./set-ar-headers.sh ''          # 清空，回到默认
```

脚本默认读写 `<magpie 配置目录>/magpie/plugin-auth.json`（Docker 部署常见为 `/opt/magpie/config/magpie/plugin-auth.json`），可用 `AUTH_FILE` 覆盖。

#### 合并优先级与安全限制

- **合并优先级（后者覆盖前者，同名头大小写不敏感合并，空值 `Header-Name:` 显式清除前层头）**：
  `默认 Accept` → `激活预设（Gemini 专用 / 全局）` → `插件 customHeaders` → `模型配置 provider.models[*].headers` → `provider.headers` → `账号 metadata.headers`（及可选 `metadata.headerPreset` / `userAgent` / `geminiHeaderPreset`） → `Gemini 专用覆盖（geminiCustomHeaders / metadata.geminiHeaders，仅 /v1beta）`。
- **来路保留与防泄漏**：开启 `send-codex-headers` 且未设置自定义预设/`User-Agent` 时，若来路本身是已认可客户端（如 `codex_cli_rs/*`、`claude-cli/*`、`claude-code/*`、`opencode/*`），会保留来路 UA 且不把 Codex `originator` 泄漏给非 Codex 来路；切换到非 Codex 预设或自定义 UA 时也会自动抑制默认 `originator: codex_cli_rs`（除非显式配置 `originator`）。
- **格式与保留头拦截**：每行一个 `Name: value`，空行与 `#` 开头跳过；单段上限 32 KiB / 64 条 / 单值 2048 字符，控制字符（含 CR/LF）与非法头名会被忽略或拒绝保存。**`Authorization`、`Proxy-Authorization`、`Cookie`、`Set-Cookie`、`New-Api-User`、`X-Api-Key`、`X-Goog-Api-Key`、`Host`、`Content-Length`、`Transfer-Encoding`、`Connection` 等保留头一律拦截**，不会覆盖插件鉴权逻辑。

> **踩坑记录**：把浏览器完整 `User-Agent`（如 Mobile Safari）贴进 `headers` 后，`/v1` 会一律返回 `401 unauthorized client detected`，但站点接口（余额、签到）却正常，容易误判为 key 或插件故障。在「自定义请求头」面板点「恢复默认」并保存即可恢复 `codex_cli_rs/0.101.0`。

### 端点、站点与凭据边界

#### 登录方式与边界对比

| 方式（显示顺序） | 首次需要填写 | 保存后的边界 |
|---|---|---|
| **API Key** | 站点选择、宿主原生单个模型 key 输入框 | 保存不验证；可测试对话与模型列表，不能据此推算余额 |
| **GitHub** | 站点选择、系统访问令牌（遮蔽输入），浏览器授权后完整手动回调 | 查找唯一已有模型 key；管理令牌和宿主登录状态不等于模型验证 |
| **系统访问令牌** | 站点、系统访问令牌（遮蔽输入）、用户 ID，必要时补选模型 Key ID | 只读取已有模型 key，不创建或轮换 Key |
| **API Key 检查后保存** | 站点、遮蔽输入的模型 API Key | 实时模型列表检查通过后保存，仍需单独确认推理权限 |

#### 凭据用途区分

- **API Key（`sk-…`）**：对话、模型列表、累计消耗；不能代替账号访问令牌。
- **session Cookie / 系统访问令牌（`accessToken`）+ `userId`**：账号余额与消耗读取；访问令牌失效时仍可回退已有有效 Cookie，均不保证通过 WAF。插件不调用会重置旧令牌的 `/api/user/token`。
- **`githubCookie` + 本站 `userId`**：可选每日签到续期；高权限凭据，需像密码一样保护。
- **`username` / `password`**：仅兼容仍支持密码登录的旧站点；GitHub-only 账号留空。

#### 端点与站点分离规则

- 对话和模型列表地址优先使用显式 `endpoint`，其次为 `apiBase`，然后是新版 Magpie 两种 API Key 入口保存的 `modelSite`，默认使用 `https://agentrouter.org/v1`。
- **`site`（`org` / `air`）**：决定余额和签到所用站点；新账号默认 `org`，升级保留旧值。
- 0.2.0 的 Magpie 快捷接入和检查后保存均用 `modelSite` 同时指定模型和账号站点。GitHub 与系统访问令牌方式选择国内站时保存 `apiBase: https://ps.air-outer.com/v1`。若旧账号只有 `site: air` 而没有 `endpoint` / `apiBase`，升级后模型仍走国际站，不会自动迁移；你也可刻意配置模型走国际站、余额/签到走国内站。

#### API Key 保存与常见故障恢复

- **保存不等于验证**：保存后运行 `magpie provider test agentrouter` 判断模型是否可用。
- **本地 `400 agentrouter_missing_api_key`**：loader 遇到缺失 key 或保留占位 key 会在发网前直接拒绝；改选 API Key 保存真实模型 key 后重测。
- **旧配置端点误填 key**：`endpoint` 应为 HTTP(S) 地址，非 URL 端点会被忽略并回退到 `apiBase`、`modelSite` 或默认值；切勿把 key 或凭据写入 URL。
- **查 key 不确定**：GitHub / 系统访问令牌模式找不到唯一候选或分页不完整时，改用 API Key 手动填写（或为系统访问令牌填写站点「令牌」页的 Key ID）。

### 手动配置文件格式（plugin-auth.json）

这是已支持的高级路径（不是首次登录表单，也没有新增 Cookie 设置页）。修改前先备份宿主认证配置并保护文件权限，保留既有 `key`、站点和不相关字段；下方占位值不可原样用于真实账号：

```json
{
  "agentrouter": {
    "type": "api",
    "key": "sk-…",
    "metadata": {
      "endpoint": "https://agentrouter.org",
      "site": "org",
      "retryAfterSeconds": 10,
      "githubCookie": "（可选：对应 GitHub 账号的完整登录 Cookie）",
      "username": "（GitHub-only 账号留空）",
      "password": "（GitHub-only 账号留空；保存在网关服务器）",
      "cookie": "session=…（可选，配合用户 ID）",
      "accessToken": "（可选，配合用户 ID 读账号数据）",
      "userId": "（Cookie/访问令牌读取时填）",
      "headers": "User-Agent: codex_cli_rs/0.101.0"
    }
  }
}
```

改完后执行 `docker restart magpie`（或重启 magpie 进程）生效。

---

## 账号能力：余额、消耗与签到

### 余额与累计消耗

#### 读取顺序

1. 有 `cookie` 或 `accessToken` 时，带用户 ID 请求 `GET /api/user/self`（使用中性站点头，不发送 Codex `originator`），读取 `quota`（剩余）和 `used_quota`（累计消耗）。
2. 失败后，若有站点用户名密码则 `POST /api/user/login` 尝试读取；若返回占位零值（`quota = 0` 且 `used_quota = 0`），不会写成 `$0.00`。若 `/api/user/self` 此前未被 WAF 拦截且登录下发了 `session` Cookie，会补查一次 `/api/user/self`。
3. 仍无余额时，若已配置模型 API Key，优先请求 `/v1/dashboard/billing/usage`（将 `total_usage` 美分换算为美元），避免慢日志聚合拖慢刷新。
4. 无 API Key 或上一步失败时，以较短超时回退 `GET /api/log/self/stat` 读取账号累计消耗。

只有前两条返回有效额度字段（非占位零值）时才显示余额和使用比例；只读到消耗时返回「累计消耗 $…；剩余额度未知」，不会把消耗当成余额或生成虚假的 0% 使用条。`/api/token/` 的 `remain_quota` 是单把令牌限额（无限令牌可能为负），不能代表账号余额。

#### 缓存、WAF 冷却与历史余额保留

- **5 分钟余额缓存 + 10 分钟 WAF 冷却**：降低 Magpie 每分钟刷新触发 `/api/user/self` 滑块的频率；冷却期内跳过 `/api/user/self`，直接返回最新累计消耗与恢复提示。更新 `cookie`、`accessToken`、`userId` 或切换站点后冷却立即失效并重探。
- **为什么刚配置能查到、过一会儿又被拦**：浏览器通过阿里云 WAF 拿到的短时放行票据（如 `acw_tc`）过期后，服务器静态 `cookie` 不再带有效放行态；插件不执行 WAF JS 或破解滑块，随后会触发拦截。
- **不影响模型调用**：遇到滑块拦截时插件返回 `signIn: "kept"` 并附带瞬态标记，让 Magpie 保留上次成功余额（附旧时间戳 `asOf`）并展示最新累计消耗。需要实时余额可直接在站点控制台查看，或在浏览器验证后更新账号 `cookie` 临时恢复。

### 额度百分比与字段说明

```bash
docker exec magpie magpie quota | grep -i agentrouter
#   agentrouter · example-user · API key …XXXX   subscription  Balance 25% ($150.00 / $200.00)
#   上述为虚构示例；实际输出也可能提示“累计消耗…；剩余额度未知”。
```

`Balance` 里的百分比是 magpie 的 `Used` 字段（剩余 = 100 − 已用），金额在 `Amount` / `Limit`。**不要把美元金额塞进 `Used`**（例如把 $250 当成 250%，会导致剩余被截断为 0%）。

### 每日签到（GitHub 重新登录）

AgentRouter 的每日额度由**重新登录**触发，余额查询成功不等于签到。当前 GitHub-only 账号不能设置站点密码，旧版“先设置密码”的说明不适用。

#### 配置与安全边界

- 首次登录不收集签到 Cookie，也不会自动启用签到续期。仅在你明确需要并接受风险时，才在既有账号 metadata 中手动配置 **GitHub 登录 Cookie**（`githubCookie`），支持 Cookie 值、单个 `Cookie:` 前缀、DevTools 表格和 Cookie JSON 数组。
- `githubCookie` 与 AgentRouter 的 `cookie` 不同；模型 API Key、系统访问令牌、GitHub PAT/Actions token 均不能替代。
- **高权限凭据警示**：只保存在你信任的网关服务器，切勿发到聊天、工单、截图或 Git；远程部署时它存储在远端服务器而非仅本机。不愿托管 GitHub 会话时，请勿配置（另见独立工具 [LOCAL-CHECKIN.md](<LOCAL-CHECKIN.md>)）。

#### 如何取得 GitHub Cookie

1. 在浏览器打开 [github.com](https://github.com/)，登录与 AgentRouter 绑定的同一 GitHub 账号并确保已授权过 AgentRouter。
2. 打开开发者工具 → **Network / 网络**，刷新页面，选中发往 `github.com` 的页面请求。
3. 在 **Request Headers / 请求标头** 复制 **Cookie** 的值并填入 `metadata.githubCookie`（不要复制 `Set-Cookie`、整份请求头或 AgentRouter Cookie；`document.cookie` 读不到完整 HttpOnly Cookie）。
4. 每个账号必须填写正确的本站 `userId`，切勿把一个账号的 Cookie 复制给多个不同账号。插件在兑换 OAuth code 后会校验返回 ID，防止虚报成功（但无法消除错填 Cookie 已给错误账号触发登录的服务端副作用）。

#### 执行流程与限制

每次签到依次执行：获取站点配置 → 新建匿名 OAuth state/session → 仅向 `github.com` 发送 `githubCookie` → 校验回调地址、`state` 与 `code` → 兑换一次性 `code` → 校验账号 ID 与 `data.checked_in`（不跨域转发 Cookie，不轮换推理密钥或访问令牌）。

此轻量 HTTP 流程只支持 GitHub 对已授权应用直接重定向的会话；遇到登录、授权确认、设备验证、2FA 或要求执行 JS 的 WAF 时会停止并要求人工处理，不绕过验证、不承诺永久无人值守。配置或修改凭据后可直接在网关点击「签到」立即验证；缺少 GitHub 会话不影响对话与余额查询。

| 结果 | 证据与含义 |
|---|---|
| `claimed` | 匹配账号的登录响应明确返回 `data.checked_in === true`，站点确认本次新增额度 |
| `done` | 明确返回 `false`，本次登录未新增额度；不等于证明今日曾经到账 |
| `failed` | 网络/站点异常或缺少有效布尔签到标记，无法确认额度发放，允许重试 |
| `ineligible` | 未配置 GitHub 会话、需要人工恢复、ID 缺失/不匹配等，需要修改账号配置 |

### GitHub 登录与回调原理

<details>
<summary>展开查看 GitHub OAuth 7 步登录流程及为什么回调路径需要带 <code>/magpie</code></summary>

1. `GET /api/oauth/state?mode=login` 获取所选站点签发的 `state` 并保留下发的 session Cookie。
2. 从 `/api/status` 读取站点的 `github_client_id` 与 `server_address`，拼出 GitHub 授权 URL（开始授权前须先填系统访问令牌，留空不会发起授权）。
3. 浏览器授权后跳转到站点回调子路径，例如 `https://agentrouter.org/oauth/github/magpie`（以本次实际地址为准，勿照模板重建）。
4. 将地址栏**整条回调 URL**（保留 `code`、`state` 等全部参数）粘贴回插件。
5. `GET /api/oauth/github?code=…&state=…&mode=login` 携带对应站点 Cookie 兑换登录态，获取 `id`、`quota`、`checked_in`。
6. 提取 `Set-Cookie: session=…` 保存到 `metadata.cookie`，同时保存系统访问令牌（不重新生成）。
7. 使用系统访问令牌与用户 ID 调用 `/api/token/` 查找唯一启用、非空、未掩码、未过期的模型密钥；结果不确定时要求手动 API Key 恢复。

**为什么回调带 `/magpie` 会显示“页面未找到”？**
站点的 `/oauth/github` 页面会自行兑换授权码。插件请求站点的 `/oauth/github/magpie` 子路径，页面可能显示「页面未找到」。根据 [GitHub OAuth 应用文档](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps)，回调地址须精确注册，或符合应用已启用的通配匹配规则。插件无法修改站点的注册配置。若 GitHub 拒绝回调地址，请停止该流程并选择其他登录方式。

**系统访问令牌方式的区别**：不请求 `/api/oauth/*`、无需回调，直接带 `Authorization`（系统访问令牌）和 `New-Api-User`（用户 ID）读取 `GET /api/token/` 或指定 `GET /api/token/{id}`。

</details>

---

## 协议、模型列表与请求兼容

### Responses API 与 Gemini Native

AgentRouter 的非 Gemini 模型**不支持** `/v1/chat/completions`（会返回 `400 模型 ... 不支持 /v1/chat/completions 接口，请改用 /v1/responses`）。

- **非 Gemini 模型**：默认声明为 `npm: "@ai-sdk/openai"`，走 `/v1/responses`。
- **Gemini 模型**：对上游返回 `"gemini"` 端点的模型（缺省时按 `gemini-*` 兜底），自动声明为 `@ai-sdk/google` 并路由到对应站点的 `/v1beta` 原生接口，由 magpie 负责协议翻译与分发。
- **Gemini Schema 数值归一化**：[request.mjs](<request.mjs>) 自动把 `POST .../models/*:generateContent` 与 `:streamGenerateContent` 中工具声明和 `responseSchema` 的 proto3 字符串数值约束（如 `maxItems: "12"`）归一化为 JSON 数字，跳过 `default`/`enum`/`example`/`const` 等数据关键字，无变化请求快速短路透传。

### 模型列表从哪来

面板里的模型是**两个来源的并集**：

1. **插件内置兜底名单**（[index.mjs](<index.mjs>) 的 `DECLARED_MODELS`，当前为 `gpt-6.2-sol` / `gpt-6.2-astra`）：用于登录前展示及无法拉取站点列表时的兜底。
2. **magpie 自带的 models.dev 目录**（`config/cache/magpie/models.json`）：由 magpie 自行同步，不由本插件控制。

账号有效时，插件优先返回**站点真实列表**（`GET /v1/models`）；如果面板仍显示站点已下架模型（选中会报 `503 当前分组 default 下对于模型 xxx 无可用渠道`），通常是目录缓存带入的。可先刷新站点列表，再在 provider 编辑器关闭不需要的模型或更新 `models.json` 缓存：

```bash
docker exec magpie magpie providers                      # 状态会显示 "N of M models · fetched …"
docker exec magpie magpie provider models agentrouter
```

### 跨 OpenAI 资源的历史内联（portable-responses）

当上游报错 `The requested item was created under a different ... OpenAI resource`，说明请求引用了另一个上游资源创建的服务端条目（不是敏感词，也不是换一次 API Key 就能恢复的历史）。

默认开启 `portable-responses`（实现见 [request.mjs](<request.mjs>)）：对 `POST .../responses` 中**带完整内联内容**的普通消息及 function-call / function-call-output 去除用于服务端条目查找的顶层 `id`，有改写时设 `store: false` 并清理旧长度/摘要头。完整 assistant 消息内联时保留 `output_text` 及其空 `annotations` / `logprobs: []`（不会误转为 `input_text`），保留 `phase`、工具 `call_id`、名称、参数、结果及嵌套业务 `id`。

**无损边界：**
- **不删** `previous_response_id`、`conversation`、`item_reference`，以及推理与 compaction 条目（含 ID、摘要和加密状态）；`store: false` 不能让加密状态跨资源通用。
- 非空引用注释、非空/`null`/未知形状 `logprobs`、未知字段/条目类型及文件/图像/容器引用均保持原样。
- 请求上限 **4 MiB UTF-8 / Request 副本 2 秒**（支持取消）；超限、非 JSON、压缩正文和其他端点不改写。
- 当该错误仍发生时，插件返回 `agent_router_resource_mismatch` 并保留上游消息与 trace ID，避免被误报为敏感词错误。
- 关闭「内联发送完整的 Responses 历史」仅停用无损内联，不影响 `text-filter` 与默认关闭的有损清理 `codex-session-repair`（三项均关闭才完全透传原始请求正文）；`codex-session-repair` 的有损范围与风险见 [docs/OPTIMIZATION.md](<docs/OPTIMIZATION.md>)。

协议参考：[OpenAI 内联消息与 phase](<https://raw.githubusercontent.com/openai/openai-python/main/src/openai/types/responses/easy_input_message_param.py>) · [工具调用 id / call_id](<https://raw.githubusercontent.com/openai/openai-python/main/src/openai/types/responses/response_function_tool_call_param.py>) · [Azure 无存储推理延续](<https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/reasoning#preserve-reasoning-without-stored-responses>)。

### 本地词表替换与社区拒绝策略

#### 发送前本地词表替换（`text-filter`，默认开启）

没有词表文件或 `terms` 为空时不改动请求；不内置猜测词，不自动学习被拒请求，不发探测或重试请求。实现见 [content-filter.mjs](<content-filter.mjs>)。

1. 将插件目录（**服务端安装目录**，非浏览器本机）中的 [content-filter.example.json](<content-filter.example.json>) 复制为同目录的 `content-filter.local.json`。
2. 仅填入你确认需要字面量替换的文本（不支持正则；示例仅为占位）：
   ```json
   { "terms": ["待替换的自定义文本"], "caseSensitive": true }
   ```
3. 词表属于私有配置（已被 Git 忽略且不在 npm 包清单中），建议限制仅运行插件的用户可读写；修改后重新加载插件生效。

**作用范围与边界：**
- 仅处理 `POST .../responses` 的 `instructions`、字符串 `input` 与普通消息文本片段（Chat/Anthropic 请求须先由 magpie 翻译为 Responses；先于历史内联执行，接受普通 `output_text` 中的空 `logprobs: []`）。
- 按最长字面量优先、非重叠替换为 `[FILTERED]`，默认区分大小写（`caseSensitive: false` 忽略大小写），跳过跨越已有标记或代码块分隔符的匹配。
- **不改**工具调用参数/结果/schema、业务 ID、模型名、metadata、文件/图片、推理/compaction/加密状态、服务端引用，以及 Markdown 行内代码、围栏代码、含缩进代码的段落、引用/列表容器内的围栏和带引用注释/未知字段的片段。它不是通用 DLP 系统，过滤后也不保证上游不再拒绝。
- 请求沿用 **4 MiB / 2 秒** 上限（超限或非 JSON 原样透传）；词表上限 **32 KiB / 128 条 / 单条 256 UTF-16 单元 / 总计 8192**。词表存在但格式/读取损坏时，启用状态下拒绝创建 loader 并输出固定提示（不泄露词条）。

#### 可选社区中间件：正则拒绝（`word-guard`）

这是独立于上述替换功能的 **reject** 策略，如需正则拦截可另行评估：

```bash
docker exec magpie magpie plugin add @magpie-community/middleware-word-guard
docker exec magpie magpie plugin options word-guard '{
  "action": "reject", "check": "last",
  "patterns": ["\\b\\d{3}-\\d{4}\\b", "secret[-_]?codename"],
  "words": [], "replies": false
}'
```

- **不要写 `(?i)`**：`word-guard` 已带 `gi` 标志，再写 `(?i)` 会报 `Invalid group` 导致整个匹配器失效。
- **仅作用于 agent 流量**：挂在 `serveAgent` 上，`curl` 直连不带 agent UA 或 `magpie-<app>` key 不会经过它；且仅检查用户消息，不读工具数据与 system prompt。

---

## 响应诊断、错误处理与实际模型校验

### 实际模型校验与长生成超时说明

默认开启的**实际模型校验**（插件选项 `modelGuardEnabled`，默认 `true`，实现见 [model-guard.mjs](<model-guard.mjs>)）会在向上游发出请求后先完整接收并校验返回内容中的模型元数据，确认符合规则后才释放响应——**即使是 SSE 流式响应，也会等待上游整条回答结束**（单次读取上限 64 MiB / 10 分钟），再把响应头和正文交付给下游客户端。

因此，当单次生成耗时较长时，下游客户端在等待 HTTP 响应头阶段就可能先触发自身超时。例如 Antigravity（`agy`）等待 HTTP 响应头的超时窗口约为 **60 秒**；在严格校验开启的状态下，若一条长生成超过该窗口，客户端可能在收到任何响应头之前就超时失败。

- **受控复现参考（非生产修复）**：在使用真实 `agy` 客户端与隔离的 68 秒长流（返回完全相同字节）进行的受控复现中，开启严格实际模型校验时请求因等待响应头而超时；关闭校验后，客户端在发起请求后约 **0.9 秒**即收到正常文本输出。这仅用于确认完整暂存带来的响应头延迟，**不是生产修复，也不能证明 Neon 或其他模型在实际使用中不会再超时**。
- **不要把所有超时都归因于此**：上游首字响应慢、网络抖动、网关负载、限流或其他客户端/代理超时同样会造成超时，排查时仍应结合实际耗时、状态码和日志判断。

#### 开关位置与全局影响

- **图形面板**：在 Magpie 的 **AgentRouter 编辑页 →「实际模型校验」面板**（[ui/model-guard.html](<ui/model-guard.html>)）中切换 **「校验实际返回模型」**，点击 **「保存设置」** 后在下一次请求生效。
- **插件 JSON 选项**（无面板宿主，位于 **插件 → 已安装 → AgentRouter → 选项**）：修改 `modelGuardEnabled`（如 `{ "modelGuardEnabled": false }`），保存时请保留其他既有插件选项。

> **重要权衡（切勿无条件关闭）**：`modelGuardEnabled` 是**插件级全局开关**，作用于接入本 AgentRouter 插件实例的所有客户端与模型，目前不支持按单个客户端或模型单独关闭。关闭它确实可以恢复流式响应的及时透传，但也会**同时停止对其他所有客户端拦截并丢弃错配模型的回答与工具调用**（同时不再触发错配重试与错配提醒）。请仅在确认超时源于长生成等待完整校验、并明确接受上述全局取舍时再关闭；若仍需要防范错配模型回答或工具调用，请保持开启。

### 有界响应诊断与增量 SSE

除上述 `modelGuardEnabled` 的整条流模型校验外，[response.mjs](<response.mjs>) 与 [body-inspection.mjs](<body-inspection.mjs>) 对响应错误执行有界前置诊断：

- **JSON 响应**：仅在 HTTP **200 / 400 / 429** 时检查副本，上限 **64 KiB 实际 UTF-8 字节 / 2 秒**（不信任 `Content-Length`）；超限、超时或非 JSON 即放弃诊断并保留原响应。
- **SSE 响应**：仅观察首个有效内容或未知事件前最多 **64 KiB / 15 秒**的前缀（增量解析兼容混合换行、注释、多行 `data:` 与跨块 UTF-8）；超过边界或进入有效正文后立即透传原始字节，保留取消与背压，不发心跳、不缓存整段回答。
- **严格错误封套匹配**：只读取 `error`、`response.error`、`event:error` 等明确错误封套中最多四层嵌套的 `message`/`msg`（含 JSON 编码错误），**不扫描成功正文或工具结果**。认证、权限、余额、配额、内容策略等明确业务错误优先，不会被包装为暂时性服务故障。

| 明确的上游错误依据 | HTTP 状态 | 插件类型 |
|---|---|---|
| 数值或严格三位数字字符串 `429`，或 `rate_limit_exceeded` | 429 | `agent_router_upstream_rate_limit` |
| `overloaded_error`、`high_demand`，或短语 `currently experiencing high demand` | 503 | `agent_router_upstream_busy` |
| `server_error` | 500 | `agent_router_upstream_error` |
| 数值或严格三位数字字符串 `500` / `502` / `503` / `504` | 保留对应状态 | `agent_router_upstream_error` |

- **瞬态错误正文隔离**：当 429/500/502/503/504 上游原文或 `code` 命中 Magpie 字节上限关键词时，截断（256 字符）并 URL 编码移入 `x-agentrouter-upstream-error` 响应头，避免被宿主误判为 413 `request_too_large`。
- 改写响应保留 `request-id` 与上游 `Retry-After` / 毫秒等待头；`response.mjs` 本身不发起重试、不换号、不降级历史（模型错配重试由 [model-guard.mjs](<model-guard.mjs>) 独立控制）。

### 内容过滤器（400 content-blocked）

AgentRouter 前置内容过滤器拒绝文本时返回 HTTP **400**（`code: "content-blocked"`）。仓库保留的历史记录（2026-10-30，org 站点；非当前版本复测）显示当时部分含特定词的短句（如含 `transcript` 的 3-token 句子）会被拦，而 20 万 token 普通长文返回 `200`——这不能外推为当前词表，插件也不会在无命中词时猜测原因。

为避免部分宿主将内容拒绝误当成可重试限流而触发切号/级联 429，插件将明确的内容拒绝改写为不含限流/额度词的专用说明（保持 HTTP 400 并保留上游 code 与 `request-id`），插件自身不重试。遇到此 400 请保留 `request-id` 向服务商核实，仅把确认需替换的文本加入[本地词表](#本地词表替换与社区拒绝策略)。

### 真正的 429 与自定义等待时间

上游触发真实 token 速率限制时（如 `... have exceeded token rate limit.`），有时会先返回 **HTTP 200 + `text/event-stream`** 再在流内报错（此时可能记为零用量，但零用量本身不等于限流）。插件的处理方式：

- 在首段正文、推理或工具调用前识别流内错误：明确 token 速率限制转为 **HTTP 429**；明确内容拒绝转为 **400**；若 `response.completed` 给出空 `output` 且输入/输出用量均为零且此前无有效输出，单独报 **502 `agent_router_empty_response`**，不伪装成限流。
- 已有有效正文、推理或工具调用后的错误不再重新包装，避免丢失输出或重复触发工具。
- 对已识别的 429 / token 限流，优先保留上游 `Retry-After`、`retry-after-ms`、`x-ms-retry-after-ms`；缺失时补充 `retryAfterSeconds`（默认 **10 秒**）。

#### 自定义 429 等待时间

在 Magpie 的 **插件 → 已安装 → AgentRouter → 选项** 中设置 `retryAfterSeconds`（正整数或纯数字字符串，无效值回退 10 秒）并保存：

```json
{ "retryAfterSeconds": 30 }
```

也可在单账号 `metadata.retryAfterSeconds` 中按账号覆盖（改完需重载插件）。

> **宿主兼容性**：原版 magpie 0.1.3906 的限流冷却下限为 60 秒，即使插件返回 `Retry-After: 10` 仍会显示约一分钟；仅升级本插件不会解除原版宿主的下限。

---

## 已知问题与排查

| 现象 | 原因 | 怎么办 |
|---|---|---|
| 所有模型都无响应，面板 0/7，且**没有任何报错** | 旧版把 `sk-…` 存进了 `metadata.endpoint`，请求打到 `sk-…/v1` | 当前登录流程不询问端点；非 URL 端点会自动回退到 `apiBase`、`modelSite` 或默认值，升级无需重新登录 |
| `/v1` 一律 `401 unauthorized client detected` | 自定义头里放了浏览器 `User-Agent` 等网关不认的标识 | 在「自定义请求头」面板清掉该头或「恢复默认」（`codex_cli_rs/0.101.0`） |
| 某模型 `503 … 无可用渠道` | 面板列的是 models.dev 目录里已下架的模型 | 见「[模型列表从哪来](#模型列表从哪来)」，刷新站点列表并关闭已下架模型 |
| 模型列表比预期少 | provider 编辑器里只选中了部分模型 | 运行 `magpie provider models agentrouter` 查看 `pickedFrom`，在编辑器里勾选 |
| 余额显示旧值 | magpie 在读取失败或 WAF 冷却时保留上次成功读数（`asOf`） | 看 `asOf` 时间；这不是刚查到的余额，不影响模型调用 |
| 长生成在收到首字前超时（如 `agy` 约 60 秒无响应头超时） | 默认开启的 `modelGuardEnabled` 严格实际模型校验会等待整条 SSE 响应结束后才释放响应头（也可能是上游延迟或网络问题） | 见「[实际模型校验与长生成超时说明](#实际模型校验与长生成超时说明)」；勿无条件关闭，该全局开关关闭会同时停用对所有客户端的错配模型回答与工具调用拦截 |

---

## 开发与仓库文件

### 本地验证命令

在仓库根目录运行：

```bash
npm test                    # 全量 Node.js 单元测试与回归测试
npm run test:model-guard    # 实际模型校验与错配重试专项回归
npm run test:gemini         # Gemini Native 适配、Schema 归一化与错误封套专项回归
npm run test:session-repair # 会话资源清理、开关与中文说明专项回归
npm run test:headers-config # 请求头预设、Gemini 隔离与面板专项回归
npm run test:policy         # PR 元数据规则回归
npm run test:headers        # 需要 Python 3；仅测试 set-ar-headers.sh 的 Python 逻辑（不调用 Docker）
```

### 仓库文件清单

**运行时与发布文件（本地目录安装时须保持完整）：**

- `index.mjs` — 插件入口（provider、余额/缓存/WAF 冷却、签到、登录与 hook 编排）
- `headers.mjs` — 客户端请求头预设（`codex` / `agy` / `claude-code` / `opencode` 等）、Gemini 隔离与保留头过滤
- `request.mjs` — `portable-responses` 无损历史内联与 Gemini Native Schema 数值归一化
- `response.mjs` — HTTP / SSE 早期失败诊断、瞬态错误正文隔离与有界流透传
- `body-inspection.mjs` — 响应体有界字节/超时读取共享实现
- `model-guard.mjs` / `model-notice.mjs` — 实际模型校验、响应暂存、有限错配重试与非阻塞提醒
- `content-filter.mjs` / `content-filter.example.json` — 发送前本地词表字面量替换与占位示例
- `session-repair.mjs` — 默认关闭的发送前有损会话资源清理
- `github-cookie.mjs` / `local-checkin.mjs` / `windows-acl.mjs` — GitHub Cookie 解析、独立本地签到工具与 Windows 文件权限收紧
- `ui/` — Magpie 提供商编辑页面板资源（`request-headers.{html,js,css}`、`model-guard.{html,js,css}`）
- `package.json`、`README.md`、`CHANGELOG.md`、`LOCAL-CHECKIN.md`、`docs/OPTIMIZATION.md`、`LICENSE`

**维护脚本与回归测试（仓库内，不随 npm 包发布）：**

- `set-ar-headers.sh` / `set-ar-headers.test.py` — 账号级请求头维护脚本及测试
- `*.test.mjs` — 各模块单元测试与集成回归测试（`npm test` 统一运行）
