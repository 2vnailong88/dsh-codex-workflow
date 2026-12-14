# dsh Codex Workflow

**首轮提交后，审查 → 改进 → 再审查，全程自动。**

在 dsh 里说清需求，Codex 就能完成首轮提交并创建草稿 PR。审查发现问题，dsh 会把意见交给 Codex 修改、测试、推送，自动触发下一轮审查。你不用来回复制评论，也不用催复审。是否合并由你决定。

[安装插件](#安装) · [修订已有 PR](#在当前会话修订已有-pr) · [启动新任务](#自动审查与改进) · [只读查看反馈](#已有-pr-的审查与提及)

```mermaid
flowchart TD
    U("你在 dsh 里提出需求") --> D("dsh 协调器")
    D -->|通过工作流插件委派| C("Codex CLI 实现或修改代码")
    C -->|自审和测试通过后推送| P("创建或更新 GitHub 草稿 PR")
    P -->|自动触发| R("Codex Review 在 PR 上发布审查结果")
    R -->|插件取回当前提交的反馈| F{"dsh 决定下一步"}
    F -->|需要修改| C
    F -->|审查通过| A("由你决定是否合并")
    F -->|超出范围或达到修订上限| S("停止并记录原因")
    C -.-> M("MCP 工具桥")
    M -.-> K("共享技能")
    M -.-> T("已授权的 dsh 工具和插件")

    classDef default fill:#e4f3ff,stroke:#a2bfd5,color:#064f91
    classDef done fill:#e0f5e9,stroke:#83bea0,color:#155a36
    classDef stop fill:#f3f4f6,stroke:#b9c2cb,color:#364554
    class A done
    class S stop
```

新任务使用 GitHub Actions，默认最多修订 3 轮。已有 PR 可在原对话中输入 `/codex-workflow`，确认后执行一轮修订。两种模式都需要 Gradle Wrapper。只读查询和提及回复可以独立使用。

## 安装

在 DeepSeek Harness（dsh）中安装前，请准备 Node.js 24、Git 和已登录的 GitHub CLI。生成回复或执行编码任务还需要可从 PATH 启动的原生 Codex CLI 和有效的 Codex 登录。建议先用 `gh api user --jq .login` 确认发言账号。

在 dsh 的插件管理页选择从 Git 安装，粘贴下列地址。不同版本的入口名称可能略有不同。

```text
https://github.com/2vnailong88/dsh-codex-workflow.git
```

也可以在终端安装到 Desktop 配置。

```sh
dsh plugin --profile desktop add git+https://github.com/2vnailong88/dsh-codex-workflow.git
```

启用 **Codex 工作流 / Codex Workflow**。如果 dsh 提示需要重启，完成重启后进入插件设置。插件在本地工作区使用 Git 的 origin 识别仓库，支持 GitHub 的 HTTPS 和 SSH 地址。首次使用建议先在测试 PR 上预览。

## 在当前会话修订已有 PR

在讨论这个 PR 的 dsh 会话里输入 `/codex-workflow`。插件优先使用会话绑定，否则从近期对话提取 PR 编号。没有唯一候选时，可以直接输入 `/codex-workflow 42`。也可以请 dsh 模型调用 `codex_workflow` 的 `prepare` 操作，按需传入 `pr`。

1. **核对目标。** 插件从 Git 的 `origin` 识别仓库，展示 PR、源分支、目标分支、提交 SHA 和待处理意见链接。已配置的 `repository` 必须与工作区一致。
2. **在原会话确认。** 检查对话内容适合交给 Codex 后，输入预览给出的完整命令 `/codex-workflow confirm <编号> <确认码>`。确认码 10 分钟内有效，只能用一次。输入 `/codex-workflow cancel` 可取消待确认的请求。模型和 GitHub 评论都不能代替你确认。
3. **在原会话查看结果。** Codex CLI 通过只读 MCP 工具 `github_review_notes` 重新获取该 PR 的 GitHub 审查意见，在独立克隆中修改、自审并运行测试。插件验证离线构建成功后，将一个直接后继提交推到原分支，返回修改摘要、自审、测试结果和提交链接。操作期间请保持 dsh 运行。

只处理当前 `gh` 登录账号在同仓库创建的开放 PR，且源分支不能是默认分支、目标分支或 `codex/dsh-*` 受管分支。仅采纳当前提交上 Codex Connector 发布、尚未解决且未过时的行内审查意见。没有符合条件的意见时不改代码。提交或意见发生变化时需要重新预览。该命令不创建新 Issue 或 PR，不合并，不代为解决讨论串，也不会自行循环。后续复审取决于目标仓库的审查配置。

**权限与环境**　确认命令仅授权这一次修订和推送，不启用新任务的 `publish` 或提及的 `autoReply`。需要登录 Codex CLI 和 GitHub CLI，配置 Git 提交身份、HTTPS 推送权限、项目 JDK，并按[一次性配置](#一次性配置)第 3 步预热 Gradle 缓存。无需配置 Actions 或另一个 headless 模型。仅在可信项目中使用。

**会话范围**　预览时截取当前会话最近 250 个事件中最多 24 条可见用户与助手文本，每条最多 3,000 字符，共最多 16,000 字符。跳过继承事件、系统注入、附件、工具结果、隐藏推理和部分疑似密钥文本。过滤无法识别所有敏感内容。确认后通过标准输入交给 Codex，插件不会将会话原文写入 PR 或任务状态。公开回复仍遵循下方独立的发布规则。

## 在设置中配置

| 字段 | 示例 | 作用 |
| --- | --- | --- |
| repository | `example/demo` | 目标 GitHub 仓库。已有 PR 修订可从 origin 自动识别，其他工具需要填写 |
| base | `main` | 新任务的目标分支 |
| pullRequests | `41, 42, 43` | 需要批量读取和监听的编号，支持 # 前缀和中文逗号，最多 30 个 |
| allowedAuthors | `alice:12345, bob:67890` | 允许发起提及的 GitHub 用户。也可以只填登录名。建议同时绑定数字账号 ID |
| handle | `codex` | 识别正文中的 @codex。已有其他机器人响应这个名称时，建议改成 `dsh-review` |
| listen | 关 | 定时检查已绑定 PR 的新评论 |
| autoReply | 关 | 开启后以当前 gh 登录账号公开回复。需同时启用 listen |
| intervalSeconds | 120 | 提及监听间隔，范围 60 至 3600 秒。大量 PR 请留意 API 额度 |

白名单匹配 GitHub 返回的作者身份，不信任正文中的署名。可以用 `gh api users/LOGIN --jq .id` 查询数字 ID。触发名是文本标记，无需注册同名 GitHub 账户。请注意同名真实用户或其他集成也可能收到 GitHub 通知。

## 自动审查与改进

### 一次性配置

1. 在目标仓库的默认分支上，把 [示例工作流](examples/dsh-review.yml) 保存为 `.github/workflows/dsh-review.yml`。将本插件的 `review.mjs`、`review.schema.json`、`github.mjs`、`runtime.mjs` 和 `config.json` 放到该仓库的 `tools/dsh/`。插件设置中的 `base` 要与默认分支一致。
2. 在目标仓库的 Actions 设置中，把变量 `DSH_AUTHOR` 设为创建 PR 的 GitHub 登录名，将 `OPENAI_API_KEY` 保存为密钥。确认仓库允许 GitHub Actions 提交 PR 审批，并检查其他工作流和分支保护规则。示例使用 `pull_request_target`，只检出可信的默认分支。不要在这个工作流中检出或执行 PR 代码。
3. 在可信的隔离环境中配置好 `dsh headless`、Git 提交身份、HTTPS 推送权限和项目所需的 JDK。将 `GRADLE_USER_HOME` 设为用户主目录下的 `.dsh-codex-workflow/gradle-home`，用可信的 Gradle Wrapper 执行一次 `build` 预热依赖。之后每轮都要通过自审、相关测试和离线构建 `build --no-daemon --offline` 才能推送。
4. 在用户主目录的 `.dsh-codex-workflow/bridge.json` 中设置 `"publish": true`，允许 Desktop 发起的任务创建 Issue、推送分支和创建草稿 PR。这项权限与 `autoReply` 相互独立。首次配置可以使用以下内容，已有文件请保留原有授权列表。

```json
{
  "publish": true,
  "skills": [],
  "tools": []
}
```

### 在 dsh 里启动任务

完成配置后，在目标仓库的 dsh 对话中发出一条请求即可启动任务。

> 用 `codex_workflow` 运行任务，key 用 `retry-limit`。连接失败时最多重试 3 次，用户主动断开时不重试。为这两种情况补上测试。

Codex 先起草 Issue 和验收条件。需求明确后，插件创建 Issue，在独立克隆中完成首轮修改和验证，推送到 `codex/dsh-<key>` 并打开草稿 PR。之后每次修订都更新同一个 PR，无需手动请求复审。

同一任务始终使用相同的 `key`。长度为 1 至 48 个字符，可用小写字母、数字和连字符，首字符不能是连字符。新任务请换一个 `key`。

| 操作 | 何时使用 |
| --- | --- |
| `run` | 用 `text` 提交需求。重复提交同一任务时保持原文和 `key` 一致 |
| `status` | 查看当前阶段、待澄清问题、Issue、PR、修订次数或错误 |
| `answer` | 阶段为 `clarify` 时，用 `text` 补充答案 |
| `resume` | 排查超时或中断原因后，用原 `key` 从已保存的进度继续 |
| `stop` | 请求停止，协调器在下一次检查时处理 |

### 反馈如何回到 dsh

示例工作流在 PR 创建、重新打开、推送新提交或转为可审查状态时触发。它会核对仓库、作者、分支、任务标记和提交 SHA，跳过已有有效审查的提交。协调器默认每 20 秒检查一次，只接受 `github-actions[bot]` 针对当前提交发布且带有对应标记的正式审查。普通评论和 `@codex` 提及不会触发代码修改。

- **要求修改**（`CHANGES_REQUESTED`）时，dsh 结合任务说明、差异和审查意见决定是否委派修订。反馈超出范围、互相矛盾或重复时，dsh 可以停止。默认最多修订 3 轮，首轮提交不计入。
- **通过**（`APPROVED`）后，dsh 可以结束任务。插件不会自动合并 PR。
- **等待超时**时，先检查目标仓库的 Actions 运行记录，再用 `resume` 继续。默认每次等待上限为 30 分钟，相关参数见 [config.json](config.json)。

### 可选的技能和工具共享

Desktop 插件为运行中的任务建立带独立令牌的本机 MCP 连接。Codex 可以读取插件自带的技能说明。`bridge.json` 的 `skills` 可额外授权读取本机 dsh 或 `.agents` 技能目录里的 `SKILL.md`。`tools` 可列出固定参数的工具，例如 `{"name":"project_status","description":"Read workspace status","arguments":{}}`。

请仅授权查询类操作，避免开放写入、发消息、运行命令或读取凭证的工具。桥接只服务于本插件启动的 Codex CLI，不会自动共享全部插件、记忆或会话，也不修改 dsh 官方 Codex 子代理。

## 已有 PR 的审查与提及

读取 Codex 审查和响应提及都不需要部署 GitHub Actions。默认关闭监听和公开回复，仓库、白名单和 PR 列表均为空。个人设置保留在本机。

在目标仓库的对话中可以这样查询或预览。

> 用 codex_reviews 刷新我设置里的 PR，再展示 #41 的行内意见。

> 用 codex_mentions 把当前会话绑定到 #41，预览最近一次符合条件的提及，不发布。

将触发名设为 `codex` 后，白名单用户可以在 PR 中留言，例如「@codex 这里为什么需要重试？」或「@codex review 这次更改，重点检查并发」。绑定会话并开启 `listen` 后，插件会自动处理新提及。默认只生成预览。开启 `autoReply` 后，普通回复带原评论链接，行内回复发在对应的顶层讨论串。提及触发的审查只生成文字意见，不提交审批，不运行项目代码、推送或合并。

| 工具 | 操作 |
| --- | --- |
| `codex_reviews` | `mode` 可选 refresh、cached、watch、unwatch。传 pr 和 page 获取详情。watch 每 5 分钟刷新一次，持续 2 小时，与提及监听相互独立 |
| `codex_mentions` | `action` 可选 bind、unbind、preview、status。绑定、解绑、预览需要 pr。preview 只生成草稿，即使自动回复已开启 |
| `codex_skill` | 不传 name 列出共享技能，指定 name 读取授权的 SKILL.md |
| `codex_workflow` | 用 `prepare` [预览已有 PR](#在当前会话修订已有-pr)，或[管理新任务](#在-dsh-里启动任务) |

### 上下文与发布边界

绑定关系使用 PR 编号和 dsh 会话 ID，保存在本机。插件优先读取当前绑定会话，重启后按 ID 只读打开已保存的事件，不向原会话发送消息。切换会话前在原会话执行 unbind。每轮查看最近 250 个非继承事件中的可见文字。只把与 PR diff 重合的代码标识符作为提示，不把私聊全文、工具结果、隐藏推理或其他会话交给回复模型。

要让模型解释代码里没有写明的设计理由，可以在绑定会话中单独发送一行允许公开的说明。

```text
PR-PUBLIC #41: 只在非主动断开时重试，避免用户退出后再次连接。
```

这条说明、PR 文本、相关行内讨论和 diff 会交给 Codex 生成回复。不要在公开说明里放敏感信息。模型可能出错，敏感项目建议保持预览模式。

只有监听启动或设置更新之后的新请求进入自动处理。dsh 退出期间不会在后台运行，旧请求可手动预览。启动后每轮每个 PR 最多处理一条新请求。编辑、删除、关闭 PR、更新提交或更改权限都可能使待发草稿失效。发送前写入独占记录，响应丢失时不会盲目重发。大于 100 KB、含二进制或不完整的 diff 会停止生成。检查 status 获取最近的预览或结果。

## 本地开发

```sh
node --test
```

测试使用临时 Git 远端、回环 MCP 服务和模拟的 GitHub 及模型数据。测试不会在 GitHub 发评论。
