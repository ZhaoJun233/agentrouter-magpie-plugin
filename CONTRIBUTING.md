# 贡献指南

感谢帮助改进 AgentRouter 插件。开始前请阅读 [使用说明](<README.md>) 与 [优化设计与兼容边界](<docs/OPTIMIZATION.md>)；漏洞请按 [安全政策](<SECURITY.md>) 私密报告。

## 从 Issue 到 Pull Request

1. 先搜索已有 Issue；缺陷提供最小复现，功能建议先说明问题与兼容性。较大改动请先讨论范围。
2. Fork 仓库，从最新的 `master` 创建独立分支，例如 `fix/preserve-history` 或 `docs/contributing`。一个 PR 聚焦一个问题，不夹带无关格式化、生成物或本地配置。
3. 使用 Conventional Commits 风格的 PR 标题：`type(scope): 简短说明`。可用类型：`feat`、`fix`、`docs`、`test`、`refactor`、`perf`、`build`、`ci`、`chore`、`revert`；scope 可省略，破坏性变更用 `!` 标记并解释迁移方式。
4. scope 使用小写模块名，不放凭据或用户信息。例如 `fix(request): 保留上游等待头`、`test(session): 覆盖历史引用边界`、`docs: 补充安装说明`。
5. 向上游 `master` 提交 PR。在正文写 `Refs #123` 关联 Issue，或用 `Fixes #123` 表示合并后关闭它；替换为真实的本仓库 Issue 编号。

PR 正文必须填写 `## 改动说明`、`## 验证证据`、`## 风险与兼容性`，不能只保留模板提示。说明为什么改、改了什么、未改什么，并提供可复核的结果。

## 本地验证

使用 **Node.js >= 20**（CI 在 Linux 和 Windows 上分别覆盖 20、22、24）和 **Python 3.12+**。在仓库根目录执行：

```bash
npm test
npm run test:policy
node --test .github/scripts/npm-release.test.cjs
python set-ar-headers.test.py
npm pack --dry-run
```

`npm run test:policy` 检查 PR 元数据规则，不能替代业务测试。记录实际版本、命令、结果与相关回归用例；未运行的项目应写明原因，不得将预期结果写成通过。打包预检应确认不包含凭据、本地数据或用户对话。

## 维护者发布 npm 正式版

[发布工作流](.github/workflows/publish.yml) 只响应本仓库新建的正式版标签。普通推送、PR 和更新已有标签都不会发布。插件直接分发 JavaScript，构建使用 `npm pack --ignore-scripts`。

**首次配置**　限制仓库 `v*` 标签的创建、更新和删除权限，将 GitHub 的 `npm` 环境限制为 `v*.*.*` 标签。用有包写权限且启用双因素认证的 npm 账号，在 [包设置](https://www.npmjs.com/package/opencode-agentrouter-auth/access) 中核对 Trusted Publisher。选择 GitHub Actions，仓库填 `ZhaoJun233/agentrouter-magpie-plugin`，工作流文件填 `publish.yml`，环境填 `npm`。

[npm 默认允许暂存发布](https://docs.npmjs.com/trusted-publishers/)，本流程还需开启 `npm publish`，无需单独授权 `npm dist-tag`。也可用 npm 11.15 及以上版本完成同一配置，已有绑定时先核对，不覆盖其他发布者。

```bash
npm trust list opencode-agentrouter-auth --registry=https://registry.npmjs.org/
npm trust github opencode-agentrouter-auth --repo ZhaoJun233/agentrouter-magpie-plugin --file publish.yml --env npm --allow-publish --registry=https://registry.npmjs.org/
```

**每次发布**　通过 PR 更新 `package.json` 和版本文档。合并后，确认当前 `master` 的 CI 和 CodeQL 都通过，再从干净的本地 `master` 给该提交打标签。以下示例使用 Bash。

```bash
git pull --ff-only origin master
tag="v$(node -p "require('./package.json').version")"
git tag "$tag" HEAD
git push origin "refs/tags/$tag"
```

标签必须为 `vX.Y.Z`，与包版本完全一致，且指向当前 `master`。工作流最多等待约 20 分钟确认同一提交的两项主分支检查。仅新版本高于 npm 的 `latest` 时，发布任务才会复核标签、主分支和压缩包 SHA-512，通过 OIDC 发布同一份压缩包及来源证明。无需在仓库配置 npm 密钥。

发布后用 `npm view opencode-agentrouter-auth@latest version dist.integrity --registry=https://registry.npmjs.org/` 核对版本和摘要。若授权或检查暂时失败，修复后在 Actions 中重跑整个工作流。同版本同摘要会跳过，摘要冲突会报错。不要移动标签或覆盖已发布版本。工作流不创建 GitHub Release，也不部署服务器。

## 不可退让的兼容与安全边界

以 [使用说明](<README.md>) 和 [优化设计](<docs/OPTIMIZATION.md>) 为准，尤其注意：

- 默认无损路径不得删除不透明 reasoning、工具调用及关联结果、引用注释或其他历史状态来换取“请求成功”。仅显式开启、默认关闭的 `codex-session-repair` 允许按已说明范围删减发送副本；仍须保留明文工具数据与关联、原始输入及客户端文件，无法满足时明确报错，不把有损调用成功宣称为历史完整恢复。
- 除实际模型校验（`modelGuardEnabled` 开启且成功响应明确声明其他模型时，按用户配置的尝试次数预算复用同一份已处理请求）外，不新增自动请求重试或失败后的自动请求重放；普通上游错误（认证、余额、限流、网络与业务错误）绝不自动重试，既有历史引用的无损内联不等于重新发送失败请求。
- 保持模型 API Key、管理访问令牌、Cookie 与 OAuth 的认证边界；不得越权回退、跨站泄漏、自动创建或轮换凭据。
- 错误与日志不得暴露真实凭据、认证头或用户对话。测试仅用合成数据，提交前检查补丁、截图、日志和打包清单。

提交前核实并勾选 PR 中的声明：

- [ ] 我确认未提交真实凭据、Cookie、Token 或用户对话。

## 自动化与人工审查

- **CI gate** 汇总测试与打包检查；**PR policy** 检查标题、Issue 关联、正文与声明；**CodeQL** 提供静态安全分析。新 fork 的 Actions 可能需要维护者批准后才能运行，请勿为绕过限制修改权限。
- PR 机器人仅执行元数据规则与风险提示，**不是 AI 语义审查**，不会自动批准或自动合并。检查通过也不代表功能正确或没有安全问题。
- 合并策略要求至少 **1 名合格审查者批准**、启用代码所有者审查、更新代码后撤销过期批准，并解决所有审查对话；必需检查全部通过后再由维护者合并。
- [CODEOWNERS](<.github/CODEOWNERS>) 当前指定 `@ZhaoJun233`。由于只有一名所有者，所有者自己提交的 PR 不能靠自审满足要求：应由另一名合格审查者审查，并由维护者确保代码所有者配置与保护规则允许其满足要求；否则仅可采用有记录的管理员紧急绕过，说明原因、风险、验证证据及补审安排。不得让机器人代批或静默关闭保护。
