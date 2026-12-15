# dsh Codex Workflow

**开好 PR，输入 `/codex-workflow start`。审查、修改、测试、推送、再审查，交给 dsh 和 Codex。**

插件会替你发出第一次 `@codex review`。当 Codex 明确报告最新提交没有发现问题时，dsh 会在原会话提醒你进行人工审查。你决定是否合并。

[安装插件](#安装) · [接管已有 PR](#在当前会话修订已有-pr) · [配置项目文档](#在设置中配置) · [从需求创建 PR](#自动审查与改进)

```mermaid
flowchart TD
    A("在原会话输入 /codex-workflow start") --> B("dsh 识别 PR 和当前提交")
    B --> C("按需请求 @codex review")
    C --> D{"本次提交的审查结果"}
    D -->|等待中| C
    D -->|有意见| E("Codex CLI 读取项目文档、会话和审查意见")
    E --> F{"逐条判断是否采纳"}
    F -->|有可修复项| G("修改、自审、离线构建")
    G -->|验证通过| H("推送到原 PR 分支")
    H --> B
    D -->|明确无发现| I("回到 dsh，开始人工审查")
    F -->|全部不适用| J("停止并说明原因")
    G -->|验证失败| J
    D -->|超时或达到上限| J
    classDef default fill:#e4f3ff,stroke:#a2bfd5,color:#064f91
    classDef done fill:#e0f5e9,stroke:#83bea0,color:#155a36
    class I done
```

## 安装

在 DeepSeek Harness（dsh）中安装前，请准备 Node.js 24、Git 和已登录的 GitHub CLI。生成回复或执行编码任务还需要已登录的 Codex CLI。Windows 会先在 PATH 中查找 `codex.exe`，再查询当前用户安装的 Codex 桌面应用，使用其随附的 CLI。无需把带版本号的 WindowsApps 路径写入系统设置。其他系统使用 PATH 中的 `codex`。建议先用 `gh api user --jq .login` 确认发言账号。

Windows 上请先完成 [Codex 沙箱设置](https://developers.openai.com/codex/windows/)。编码工作进程忽略个人 CLI 配置，显式指定 `windows.sandbox="elevated"`，评估只读，修改和验证使用工作区写入模式。插件不会关闭沙箱或更改全局审批设置。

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

首次使用前，请为目标仓库启用 [Codex GitHub 代码审查](https://developers.openai.com/codex/integrations/github/)，配置 Git 身份、HTTPS 推送权限、项目 JDK 并按[下方说明](#一次性配置)第 3 步预热离线 Gradle 缓存。现有 PR 使用 Codex Connector，不需要另设 Actions 或 headless 模型。请仅在可信的项目和隔离环境中运行。

| 在 dsh 输入 | 作用 |
| --- | --- |
| `/codex-workflow start` | 启动完整循环，缺少首轮审查时自动发出请求 |
| `/codex-workflow start 42` | 对指定 PR 启动完整循环 |
| `/codex-workflow` | 已手动请求首轮审查时使用。读取或等待该审查，后续每轮自动请求 |
| `/codex-workflow status [编号]` | 查看进度或重启前的记录，直接由插件返回 |
| `/codex-workflow resume [编号]` | 恢复中断的循环，重新核对远端提交、会话和审查状态 |
| `/codex-workflow stop` | 请求停止当前任务。已经发出的评论或提交不会撤回 |
| `/codex-workflow preview 42` 或 `/codex-workflow 42` | 只预览。若只想修订一轮，使用预览给出的限时确认码。用 `cancel` 取消待确认的预览 |

**命令提交后可以继续聊天。** dsh 把斜杠命令记入命令记录，不会把它当作普通提示词再发送给模型。启动和单轮确认会先返回后台任务回执，完成、失败或停止后再向原会话发送结果。支持 Jobs 的会话使用 dsh 原生后台任务，缺少任务控制器的预设使用会话通知。修订只使用启动时截取的会话上下文，后续消息不会改变本轮任务。

**启动命令即授权**插件在对应 PR 发表评论请求审查、将相关上下文交给 Codex CLI 并推送通过验证的修改。保持 dsh 和原会话运行。等待期间无需逐轮确认。模型工具 `codex_workflow prepare` 只能预览。外部提及、监听和收件箱都不能启动这个循环。新任务的 `publish` 和提及的 `autoReply` 开关独立控制相应功能。

如果验证未通过，先看 `/codex-workflow status` 的测试摘要和本地报告路径。确认构建环境可用后，用同一条启动命令重新核对当前 PR。原来的失败记录不会被当作通过。

**分支核对**会检查会话绑定、近期消息中的 PR 编号和分支名。出现冲突就停止。判断依据是明确的文字线索，无法推断所有自然语言语义。需要修订时，若只有本机分支不同，插件会在工作区干净时使用 `git switch`，缺少本地分支时先从 origin 取回并核对提交。不会强制覆盖、自动 stash 或重置本地分支。实际修订仍在隔离克隆中进行。

**自动 Resolve** 仅覆盖本轮完整采纳、验证确认已修复且已推送的 Codex 行内讨论。关闭前核对仓库、PR、最新提交、原始评论和权限。部分采纳、已有回复、内容变化的讨论保留给人工处理。已解决的讨论不会重复关闭。

**中断恢复**会在本机任务目录保存会话标识的哈希、过滤后的会话片段、进度和未验证补丁。循环通过后清空会话快照中的消息。仅在会话、上下文、审查指纹和项目文档一致时复用上轮补丁，恢复后仍须重新验证。旧版本没有匹配记录时可指定编号重新读取审查。远端已有工作流提交时先核对待解决的讨论。额度恢复后可直接使用斜杠命令，插件不会为服务商续费或绕过配额。

**目标识别**依次使用明确编号、会话绑定、对话中的编号和当前 Git 分支对应的开放 PR。出现歧义时请明确指定编号。插件核对工作区的 GitHub origin，仅处理当前 gh 账号在同仓库创建的开放 PR。默认分支、目标分支以及 `codex/dsh-*` 受管分支不能被接管。

**每轮处理**时，斜杠命令和 `codex_reviews` 共用插件的 GitHub 读取逻辑。即使 PTC 会话只向模型开放 `run_code`，命令仍能读取当前提交的审查状态和未解决、未过期的 Codex 行内意见，无需切换预设。dsh 在修订前核对 PR、提交和意见，将同一份审查快照通过标准输入交给评估、修改和验证三个阶段。插件还会尽可能附上审查涉及文件相对目标分支的差异。Codex CLI 无需再次调用 MCP 工具获取意见。它在只读阶段按编号判断接受、部分接受或拒绝，结合需求和 PR 范围给出依据。随后在独立克隆中修改、自审、测试和离线构建。只允许向原分支推送基于预期 SHA 的直接后继提交。推送前重新核对审查意见和项目文件。

**完成条件**为当前 SHA 的 Codex Connector 结构化回执明确表示审查完成、无发现、无未解决项，并且没有有效的行内意见。空列表、点赞或旧提交的回执都不算通过。插件不会自动合并或作出正式审批。默认每 20 秒检查一次，每次等候最多 30 分钟，最多修订 6 轮。超时、结果格式无法识别、全部拒绝、外部推送、验证失败或达到上限都会停止并说明原因。

**重复启动**时，同一 PR 只有一个自动循环可以持有本地运行锁。插件按提交记录请求意图。GitHub 写入结果不确定时不会自动重复发送。异常退出后核对 GitHub 的实际进度并重新启动。请勿同时在多台机器上启动同一个 PR。

**上下文**限定为本会话最近 250 个事件中的最多 24 条可见用户和助手消息，每条最多 3,000 字符、合计最多 16,000 字符。跳过继承消息、系统注入、附件、工具输出、隐藏推理和部分疑似密钥内容。过滤不保证识别所有敏感信息。上下文和项目文档通过标准输入交给 Codex，插件不会把原文贴在 PR 上。公开回复遵循独立的发布规则。

## 在设置中配置

| 字段 | 示例 | 作用 |
| --- | --- | --- |
| repository | `example/demo` | 目标 GitHub 仓库。已有 PR 修订可从 origin 自动识别，其他工具需要填写 |
| projectFile | `lessons-learned.txt` | 可选。每次修订前完整读取的项目文档，支持仓库内相对路径或绝对路径 |
| maxRounds | 6 | 已有 PR 自动修订上限，允许 1 至 20 轮 |
| base | `main` | 新任务的目标分支 |
| pullRequests | `41, 42, 43` | 需要批量读取和监听的编号，支持 # 前缀和中文逗号，最多 30 个 |
| allowedAuthors | `alice:12345, bob:67890` | 允许发起提及的 GitHub 用户。也可以只填登录名。建议同时绑定数字账号 ID |
| handle | `codex` | 识别正文中的 @codex。已有其他机器人响应这个名称时，建议改成 `dsh-review` |
| listen | 关 | 定时检查已绑定 PR 的新评论 |
| autoReply | 关 | 开启后以当前 gh 登录账号公开回复。需同时启用 listen |
| intervalSeconds | 120 | 提及监听间隔，范围 60 至 3600 秒。大量 PR 请留意 API 额度 |

白名单匹配 GitHub 返回的作者身份，不信任正文中的署名。可以用 `gh api users/LOGIN --jq .id` 查询数字 ID。触发名是文本标记，无需注册同名 GitHub 账户。请注意同名真实用户或其他集成也可能收到 GitHub 通知。

### 项目文档和修订提示词

多仓库可以填写 `{"example/demo":"lessons-learned.txt","example/site":"docs/design.md"}`。只读取匹配仓库的文件。支持 UTF-8 的 txt、md、mdx、rst 和 adoc 文件，大小上限 256 KiB。文件必须位于当前工作区。已配置但无法完整读取时停止，不会截断后继续。配置前请确保全文可交给 Codex。

插件在每轮评估、修改和自审时通过 Codex CLI 的 `developer_instructions` 提供修订方法。可选的本机 `~/.dsh-codex-workflow/iteration-prompt.txt` 可替换默认方法，最多 24,000 字符。这里仅放通用提示词，不要放凭据或私密内容。命令行参数可能被本机其他进程看到。范围、输出格式、权限和验证约束始终生效。

### 可选的本机构建配置

当桌面进程继承了过期的 `JAVA_HOME`，或 Windows 沙箱中的 Java 可以读取 JAR 却在 `toRealPath` 处抛出 `AccessDeniedException`，可在用户主目录下创建 `.dsh-codex-workflow/build.json`。两个字段均可省略，示例路径需换成本机实际路径。

```json
{
  "javaHome": "C:/Program Files/Java/latest/jdk-25",
  "root": "C:/ProgramData/my-private-build-folder"
}
```

- `javaHome` 应包含 `bin/java` 和 `bin/javac`。配置只传给 Codex 子进程，优先于桌面应用继承的环境变量。
- `root` 应是预先建立的私有绝对路径，放在沙箱可以解析的父目录下。请限制其他用户对构建目录的访问，不要使用公共可写目录。插件在其中创建隔离克隆，并使用 `<root>/gradle-home`。会话配置、历史状态和诊断报告仍留在用户目录。
- 用与目标分支一致的可信构建配置预热这个缓存。旧分支可能需要额外依赖。验证阶段始终离线运行。修改本地配置后重启 dsh。

### 验证期间的构建产物

插件在验证前保存暂存区的 `checkout-*.patch`，与本地任务状态放在一起。验证后直接核对 HEAD、暂存树和工作区，不会再次执行全量暂存。源码变动、新文件、删除、HEAD 或暂存区变化都会阻止提交。

如果构建会重写已跟踪的二进制文件，可在本地 `build.json` 增加 `"verificationOutputs": {"owner/repo": ["assets/helper.exe"]}`。路径必须与仓库相对路径精确匹配，限 exe、dll、jar、so 和 dylib。仅允许未暂存的二进制内容变更，生成物留在隔离副本中，提交仍使用验证前的暂存树。默认不排除文件。

### 离线依赖与独立回归测试

若报错为 `No cached version`，请按消息中的依赖坐标检查插件的 Gradle 缓存。系统默认缓存可能与它不同。可以在可信环境用相同 Gradle 版本单独解析依赖，复制对应的 `caches/modules-2` 到 `<Gradle 用户目录>/offline-dependencies/modules-2`，排除锁文件和 `gc.properties`。插件检测到该目录后会将其父目录作为 `GRADLE_RO_DEP_CACHE` 传入 Codex。验证仍使用 `--offline`，不会联网执行 PR 脚本。

独立的 Java `main()` 不会被标准测试任务自动发现。插件要求 Codex 优先使用已有测试框架，或为独立测试配置单独的源集，并把执行断言的 `JavaExec` 任务接入 `check`。对于从补丁中识别到的新增独立测试，验证阶段须报告对应任务路径，插件会核对最后一次构建日志中该任务确实执行。其他任务显示 `NO-SOURCE` 不影响判断。缺少执行记录或 Gradle 明确报告未发现测试时，Codex 最多追加一次本地修订并重新验证。失败时不会推送。

## 自动审查与改进

### 一次性配置

1. 在目标仓库的默认分支上，把 [示例工作流](examples/dsh-review.yml) 保存为 `.github/workflows/dsh-review.yml`。将本插件的 `review.mjs`、`review.schema.json`、`github.mjs`、`runtime.mjs` 和 `config.json` 放到该仓库的 `tools/dsh/`。插件设置中的 `base` 要与默认分支一致。
2. 在目标仓库的 Actions 设置中，把变量 `DSH_AUTHOR` 设为创建 PR 的 GitHub 登录名，将 `OPENAI_API_KEY` 保存为密钥。确认仓库允许 GitHub Actions 提交 PR 审批，并检查其他工作流和分支保护规则。示例使用 `pull_request_target`，只检出可信的默认分支。不要在这个工作流中检出或执行 PR 代码。
3. 在可信的隔离环境中配置好 `dsh headless`、Git 提交身份、HTTPS 推送权限和项目所需的 JDK。将 `GRADLE_USER_HOME` 设为用户主目录下的 `.dsh-codex-workflow/gradle-home`。若配置了自定义构建目录，改用其中的 `gradle-home`。用可信的 Gradle Wrapper 执行一次 `build` 预热依赖。之后每轮都要通过自审、相关测试和离线构建 `build --no-daemon --offline` 才能推送。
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

从需求创建 PR 时，Desktop 插件为受管任务建立带独立令牌的本机 MCP 连接。Codex 可以读取插件自带的技能说明。`bridge.json` 的 `skills` 可额外授权读取本机 dsh 或 `.agents` 技能目录里的 `SKILL.md`。`tools` 可列出固定参数的工具，例如 `{"name":"project_status","description":"Read workspace status","arguments":{}}`。

请仅授权查询类操作，避免开放写入、发消息、运行命令或读取凭证的工具。桥接只服务于本插件启动的 Codex CLI，不会自动共享全部插件、记忆或会话，也不修改 dsh 官方 Codex 子代理。

## 已有 PR 的审查与提及

读取 Codex 审查和响应提及都不需要部署 GitHub Actions。默认关闭监听和公开回复，仓库、白名单和 PR 列表均为空。个人设置保留在本机。

在目标仓库的对话中可以这样查询或预览。

> 用 codex_reviews 刷新我设置里的 PR，再展示 #41 的行内意见。

> 用 codex_mentions 把当前会话绑定到 #41，预览最近一次符合条件的提及，不发布。

将触发名设为 `codex` 后，白名单用户可以在 PR 中留言，例如「@codex 这里为什么需要重试？」或「@codex review 这次更改，重点检查并发」。绑定会话并开启 `listen` 后，插件会自动处理新提及。默认只生成预览。开启 `autoReply` 后，普通回复带原评论链接，行内回复发在对应的顶层讨论串。提及触发的审查只生成文字意见，不提交审批，不运行项目代码、推送或合并。

| 工具 | 操作 |
| --- | --- |
| `codex_reviews` | `mode` 可选 refresh、cached、watch、unwatch、snapshot（针对指定 PR 的修订快照）。传 pr 和 page 获取详情。watch 每 5 分钟刷新一次，持续 2 小时，与提及监听相互独立 |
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
