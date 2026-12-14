# dsh Codex Workflow

一个可以从 Git 仓库安装到 DeepSeek Harness 的插件。它把 GitHub PR 审查、会话上下文和 Codex CLI 接到同一个 dsh 工作区。

- **收件箱**汇总 Codex 留在 PR 对话、审查正文和代码行上的反馈。只读查询无需配置自动回复。
- **提及回复**监听白名单用户的提问和审查请求。可只生成预览，也可以发回原讨论串。
- **任务委派**由只读 dsh 协调器把改动交给 Codex CLI，在独立克隆中自审、测试并创建草稿 PR。这部分目前面向有 Gradle Wrapper 的项目。

默认不监听、不发言、不创建 PR。仓库、白名单和 PR 列表均为空。无需把个人配置提交到 GitHub。

## 安装

使用 Node.js 24、Git 和已登录的 GitHub CLI。生成回复或执行编码任务还需要可从 PATH 启动的原生 Codex CLI 和有效的 Codex 登录。建议先用 `gh api user --jq .login` 确认发言账号。

在 dsh 的插件管理页选择从 Git 安装，粘贴下列地址。不同版本的入口名称可能略有不同。

```text
https://github.com/2vnailong88/dsh-codex-workflow.git
```

也可以在终端安装到 Desktop 配置。

```sh
dsh plugin --profile desktop add git+https://github.com/2vnailong88/dsh-codex-workflow.git
```

启用 **Codex 工作流 / Codex Workflow**。如果 dsh 提示需要重启，完成重启后进入插件设置。插件在本地工作区使用 Git 的 origin 识别仓库，支持 GitHub 的 HTTPS 和 SSH 地址。首次使用建议先在测试 PR 上预览。

## 在设置中配置

| 字段 | 示例 | 作用 |
| --- | --- | --- |
| repository | `example/demo` | 目标 GitHub 仓库，必填 |
| base | `main` | 新任务的目标分支 |
| pullRequests | `41, 42, 43` | 需要批量读取和监听的编号，支持 # 前缀和中文逗号，最多 30 个 |
| allowedAuthors | `alice:12345, bob:67890` | 允许发起提及的 GitHub 用户。也可以只填登录名。建议同时绑定数字账号 ID |
| handle | `codex` | 识别正文中的 @codex。已有其他机器人响应这个名称时，建议改成 `dsh-review` |
| listen | 关 | 定时检查已绑定 PR 的新评论 |
| autoReply | 关 | 开启后以当前 gh 登录账号公开回复。需同时启用 listen |
| intervalSeconds | 120 | 轮询间隔，范围 60 至 3600 秒。大量 PR 请留意 API 额度 |

白名单匹配 GitHub 返回的作者身份，不信任正文中的署名。可以用 `gh api users/LOGIN --jq .id` 查询数字 ID。触发名是文本标记，无需注册同名 GitHub 账户。请注意同名真实用户或其他集成也可能收到 GitHub 通知。

## 在 dsh 中使用

在目标仓库的对话中直接说：

> 用 codex_reviews 刷新我设置里的 PR，再展示 #41 的行内意见。

> 用 codex_mentions 把当前会话绑定到 #41，预览最近一次符合条件的提及，不发布。

设置了触发名 `codex` 后，白名单用户就可以在 PR 中留言，例如「@codex 这里为什么需要重试？」或「@codex review 这次更改，重点检查并发」。普通回复带原评论链接。行内回复发在对应的顶层讨论串。审查请求只生成文字意见，不提交 APPROVE，不执行代码、推送或合并。

| 工具 | 操作 |
| --- | --- |
| `codex_reviews` | `mode` 可选 refresh、cached、watch、unwatch。传 pr 和 page 获取详情。watch 每 5 分钟刷新一次，持续 2 小时，与提及监听相互独立 |
| `codex_mentions` | `action` 可选 bind、unbind、preview、status。绑定、解绑、预览需要 pr。preview 只生成草稿，即使自动回复已开启 |
| `codex_skill` | 不传 name 列出共享技能，指定 name 读取授权的 SKILL.md |
| `codex_workflow` | `action` 可选 run、status、answer、resume、stop。使用固定 key，run 和 answer 另传 text |

### 上下文与发布边界

绑定关系使用 PR 编号和 dsh 会话 ID，保存在本机。插件优先读取当前绑定会话，重启后按 ID 只读打开已保存的事件，不向原会话发送消息。切换会话前在原会话执行 unbind。每轮查看最近 250 个非继承事件中的可见文字。只把与 PR diff 重合的代码标识符作为提示，不把私聊全文、工具结果、隐藏推理或其他会话交给回复模型。

要让模型解释代码里没有写明的设计理由，可以在绑定会话中单独发送一行允许公开的说明：

```text
PR-PUBLIC #41: 只在非主动断开时重试，避免用户退出后再次连接。
```

这条说明、PR 文本、相关行内讨论和 diff 会交给 Codex 生成回复。不要在公开说明里放敏感信息。模型可能出错，敏感项目建议保持预览模式。

只有监听启动或设置更新之后的新请求进入自动处理。dsh 退出期间不会在后台运行，旧请求可手动预览。启动后每轮每个 PR 最多处理一条新请求。编辑、删除、关闭 PR、更新提交或更改权限都可能使待发草稿失效。发送前写入独占记录，响应丢失时不会盲目重发。大于 100 KB、含二进制或不完整的 diff 会停止生成。检查 status 获取最近的预览或结果。

## 可选的编码工作流

普通收件箱和提及功能不需要部署 GitHub Actions。若需要完整 issue → 草稿 PR → 自动审查 → 修订流程：

1. 把 [示例工作流](examples/dsh-review.yml) 放到目标仓库默认分支的 `.github/workflows/dsh-review.yml`。将本插件的 review.mjs、review.schema.json、github.mjs、runtime.mjs、config.json 放到目标仓库的 `tools/dsh/`。示例只处理同仓库、匹配作者和运行标记的受管 PR。不要在 pull_request_target 检出或运行 PR 代码。
2. 设置仓库 Actions 变量 `DSH_AUTHOR` 为写入账号，设置 `OPENAI_API_KEY` 密钥。GitHub Actions 机器人提交正式审批需要仓库允许相应操作。先审查该仓库其他工作流和分支保护规则。
3. 配置好 dsh headless、Git 提交身份和 HTTPS 推送权限。仅在可信、隔离的机器上使用。设置 GRADLE_USER_HOME 为用户主目录下的 `.dsh-codex-workflow/gradle-home`，用可信版本的 Gradle Wrapper 执行一次 build 预热依赖。后续验证使用离线构建。
4. 在主目录的 `.dsh-codex-workflow/bridge.json` 中显式设置 `{"publish":true,"skills":[],"tools":[]}`。这项权限仅控制 Desktop 发起的编码任务，与公开回复开关独立。
5. 在 dsh 中要求用 codex_workflow 运行任务，指定 key 和目标。用 status 检查进度。默认最多三轮修订。只有当前提交上由受管工作流发布的正式审批能结束循环，不自动合并。

每次运行会建立仅本机可用、独立令牌鉴权的 MCP 连接。skills 仅支持授权读取本机 dsh 或 .agents 目录中的技能说明。tools 可填写固定参数的只读插件操作，例如 `{"name":"project_status","description":"Read workspace status","arguments":{}}`。仅分享可交给 Codex 的内容，不要授权写入、发消息、运行命令或读取凭证的工具。这个桥只服务插件启动的 Codex CLI，不修改 dsh 官方 Codex 子代理。

## 本地开发

```sh
node --test
```

测试使用临时 Git 远端、回环 MCP 服务和模拟的 GitHub 及模型数据。测试不会在 GitHub 发评论。
