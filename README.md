# dsh Codex Workflow

**开好 PR，输入 `/codex-workflow start`。审查、修改、测试、推送、再审查，交给 dsh 和 Codex。**

插件会替你发出第一次 `@codex review`。当 Codex 明确报告最新提交没有发现问题时，dsh 会在原会话提醒你进行人工审查。你决定是否合并。

[安装插件](#安装) · [接管已有 PR](#在当前会话修订已有-pr) · [配置项目文档](#在设置中配置) · [从需求创建 PR](#自动审查与改进)

[工作流全图](#工作流全图) · [故障速查](#故障速查)

```mermaid
flowchart TD
    A["开好 PR，在原会话输入 /codex-workflow start 42"] --> B["01–02 · 确认会话、仓库、PR 和提交"]
    B --> C["03 · 读取本次提交的审查，按需请求 @codex review"]
    C --> D{"04 · 审查结论"}
    D -->|未完成| W["等待后重查同一提交"]
    W --> C
    D -->|明确无发现| E["再读一次确认 → 回原会话提醒人工审查"]
    D -->|仍有意见| F["05–06 · 核对分支，逐条评估，隔离修改"]
    F --> G["07 · 自审、回归测试、离线构建"]
    G -->|通过| H["08–09 · 推送，解决符合条件的讨论"]
    H -->|新提交| C
    D -->|超时或仍有意见且达到上限| X["10–11 · 查 status，排除原因后决定是否恢复"]
    F -->|冲突或无可修复项| X
    G -->|验证未通过| X
    classDef default fill:#e6f3ff,stroke:#779fc1,color:#103f64
    classDef good fill:#def5e9,stroke:#60a887,color:#125538
    classDef warn fill:#fff0da,stroke:#d29a50,color:#713b08
    class E good
    class X warn
```

## 工作流全图

展开标题查看每个判断和下一步。绿色表示完成或进入下一阶段，橙色表示需要停下核对或保留给人工处理。图中的 `42` 是示例 PR 编号，命令省略了共同前缀 `/codex-workflow`。

- **首次使用**看 01–05，了解如何定位 PR、发起审查和切换分支。
- **跟踪一轮修订**看 06–09，了解哪些意见会改、哪些讨论会关闭。
- **遇到中断**先看 10–11 和[故障速查](#故障速查)。
- **从需求新建 PR、监听提及**看 12–13，这两条路径有独立的触发条件和权限。

<details>
<summary><strong>01 · 选入口和执行方式</strong></summary>

```mermaid
flowchart TD
    A{"你想做什么"} -->|自动接管| B{"首轮需要插件发起吗"}
    B -->|需要| C["start 42 · 缺少请求时补发"]
    B -->|已经手动请求| D["裸命令 /codex-workflow · 首轮只读或等待"]
    C --> G["进入 02，后续推送均自动请求复审"]
    D --> G
    A -->|只看计划| E["preview 42、直接填 42 或工具 prepare"]
    E --> F{"预览后如何处理"}
    F -->|cancel| X["取消待确认预览"]
    F -->|只改一轮| H["confirm 42 加确认码"]
    H --> I{"同会话、同仓库、快照匹配且码有效"}
    I -->|否| J["重新预览，使用新码"]
    I -->|是| K["执行单轮修订，完成后返回"]
    A -->|查进度或中断| L["status、stop、resume → 10"]
    A -->|还没有 PR| M["受管新任务 → 12"]
    A -->|查收件箱或回复他人| N["独立监听 → 13"]
    classDef default fill:#e6f3ff,stroke:#779fc1,color:#103f64
    classDef good fill:#def5e9,stroke:#60a887,color:#125538
    classDef warn fill:#fff0da,stroke:#d29a50,color:#713b08
    class G,K good
    class J warn
```

确认码单次有效，10 分钟内使用。`cancel` 只取消预览，已经启动的任务使用 `stop`。

</details>

<details>
<summary><strong>02 · 锁定目标，防止跨会话误改</strong></summary>

```mermaid
flowchart TD
    A{"显式给出 PR 编号吗"} -->|是| E["读取指定 PR"]
    A -->|否| B{"恢复时有已保存编号吗"}
    B -->|有| E
    B -->|无| C{"会话已绑定 PR 吗"}
    C -->|是| E
    C -->|否| D{"近期对话中的 PR"}
    D -->|唯一| E
    D -->|多个| X["明确编号，回到对应会话"]
    D -->|没有| F["从当前分支查询开放 PR"]
    F -->|无法确定| X
    F -->|唯一| E
    E --> G{"GitHub origin 与仓库匹配，PR 开放且同仓库，作者为 gh 当前账号"}
    G -->|否| Y["检查 origin、账号、作者、fork 和 PR 状态"]
    G -->|是| H{"来源是默认分支、目标分支或受管分支吗"}
    H -->|是| Z["停止，使用独立功能分支或回到受管任务"]
    H -->|否| I{"绑定、近期编号或分支线索冲突吗"}
    I -->|是| X
    I -->|否| J{"会话已有任务或本机 PR 锁仍有效吗"}
    J -->|是| K["先查看已有任务，避免并发"]
    J -->|否| L["保存目标和上下文，进入 03"]
    classDef default fill:#e6f3ff,stroke:#779fc1,color:#103f64
    classDef good fill:#def5e9,stroke:#60a887,color:#125538
    classDef warn fill:#fff0da,stroke:#d29a50,color:#713b08
    class L good
    class X,Y,Z,K warn
```

显式编号决定查询目标，仍要通过会话冲突检查。出现多个候选时，把目标编号写进命令。不要在不同机器上同时接管同一个 PR。

</details>

<details>
<summary><strong>03 · 何时发送请求，何时继续等</strong></summary>

```mermaid
flowchart TD
    A["读取 PR、审查回执和行内讨论"] --> B{"仓库、编号、作者、分支、目标分支和 HEAD 仍一致吗"}
    B -->|否| X["停止，检查外部推送或 PR 变更"]
    B -->|是| C{"按 04 判断是否已有结果"}
    C -->|有| D["交给 04 的通过或修订分支"]
    C -->|等待| E{"本次等待已超时吗"}
    E -->|是| Y["停止，检查 GitHub 审查服务和回执"]
    E -->|否| F{"允许请求且未发现请求且本 SHA 无发送意图吗"}
    F -->|否| G["等待下一次轮询"]
    F -->|是| H["先把 SHA 写入本地记录，再评论 @codex review"]
    H -->|成功| G
    H -->|写入结果不确定| Z["先查 PR 时间线，仅确认缺失后才手动补发一次"]
    G --> A
    classDef default fill:#e6f3ff,stroke:#779fc1,color:#103f64
    classDef good fill:#def5e9,stroke:#60a887,color:#125538
    classDef warn fill:#fff0da,stroke:#d29a50,color:#713b08
    class D good
    class X,Y,Z warn
```

默认每 20 秒检查一次，每次最多等 30 分钟。识别请求时检查作者留下的本次提交标记，或提交时间之后以 `@codex review` 开头的作者评论。写入意图只代表尝试过发送。

</details>

<details>
<summary><strong>04 · 哪些信号才算审查完成</strong></summary>

```mermaid
flowchart TD
    A["读取当前 SHA 最新的 Connector 结构化回执"] --> B{"存在尚未完成的回执吗"}
    B -->|是| W["回 03 等待，超时仍不算通过"]
    B -->|否| C{"有当前 SHA 的有效 Codex 行内意见吗"}
    C -->|有| D{"已推送的修订轮数达到 maxRounds 吗"}
    D -->|是| X["停止，人工判断剩余意见和预算"]
    D -->|否| E["进入 05，准备修订"]
    C -->|无| F{"明确完成且两个 findings 标志都为 false 吗"}
    F -->|否或缺回执| W
    F -->|是| G{"重读后仍为相同提交、无发现且没有有效意见吗"}
    G -->|否| Y["停止，重新获取变化后的审查"]
    G -->|是| H["clean · 通知原会话，等待人工审查"]
    classDef default fill:#e6f3ff,stroke:#779fc1,color:#103f64
    classDef good fill:#def5e9,stroke:#60a887,color:#125538
    classDef warn fill:#fff0da,stroke:#d29a50,color:#713b08
    class H good
    class X,Y warn
```

只认 `chatgpt-codex-connector[bot]` 针对当前提交的 `codex-review-state:v1` 回执。两个标志为 `has_any_findings` 和 `has_unresolved_findings`。行内意见取自未解决、未过期讨论的顶层评论，审查状态限 `COMMENTED` 和 `CHANGES_REQUESTED`。点赞、空列表和旧回执都不能结束循环。默认可修订 6 轮，第 6 次推送后仍会检查结果。

</details>

<details>
<summary><strong>05 · 每轮修改前核对 IDE 工作区</strong></summary>

```mermaid
flowchart TD
    A{"会话线索与目标分支冲突吗"} -->|是| X["停止，核对会话绑定和近期消息"]
    A -->|否| B{"当前分支就是 PR 来源分支吗"}
    B -->|是| G["无需切换，实际修改在独立克隆中进行"]
    B -->|否| C{"工作区干净且 HEAD 在本地分支上吗"}
    C -->|否| Y["先自行保存改动或退出分离状态"]
    C -->|是| D{"目标分支已存在于本地吗"}
    D -->|否| E["从 origin 获取分支并核对 SHA"]
    E -->|不符| Z["检查远端变化，重新确认目标"]
    E -->|一致| F["安全切换到目标分支"]
    D -->|是| F
    F -->|冲突或被其他工作树占用| T["解除占用或处理冲突，再恢复"]
    F -->|成功| G
    classDef default fill:#e6f3ff,stroke:#779fc1,color:#103f64
    classDef good fill:#def5e9,stroke:#60a887,color:#125538
    classDef warn fill:#fff0da,stroke:#d29a50,color:#713b08
    class G good
    class X,Y,Z,T warn
```

例如 PR 来自 `svg`，会话明确在做 `broadcast`，即使指定目标编号也要停下核对。如果会话指向 `svg`，只有 IDE 停在 `main`，则在满足安全条件后用 `git switch --no-overwrite-ignore` 切换。切换分支不保证本地文件已同步远端最新提交。

</details>

<details>
<summary><strong>06 · 从会话到补丁，逐条决定修什么</strong></summary>

```mermaid
flowchart TD
    A{"配置了 projectFile 吗"} -->|否| C["组装审查快照、会话片段、可用差异和最近三轮摘要"]
    A -->|是| B["完整读取文档，记录 SHA-256"]
    B -->|不可读或不合规| X["停止，检查路径、格式和文件权限"]
    B -->|成功| C
    C --> D["通过标准输入交给只读评估，按意见 ID 输出理由"]
    D --> E{"每条意见的决定"}
    E -->|accept| F["完整采纳，列入修复范围"]
    E -->|partial| G["只改适用部分，记录保留理由"]
    E -->|reject| H["记录拒绝理由，不据此改代码"]
    F --> I{"汇总后有可安全修复项吗"}
    G --> I
    H --> I
    I -->|否| Y["停止，不创建空提交"]
    I -->|是| J["在预期提交的隔离克隆中修改，或按 10 恢复补丁"]
    J --> K{"暂存差异符合文件范围、类型和大小限制吗"}
    K -->|否| Z["停止，检查空差异、受保护文件、二进制和补丁大小"]
    K -->|是| L["保存未验证补丁，进入 07"]
    classDef default fill:#e6f3ff,stroke:#779fc1,color:#103f64
    classDef good fill:#def5e9,stroke:#60a887,color:#125538
    classDef warn fill:#fff0da,stroke:#d29a50,color:#713b08
    class L good
    class X,Y,Z warn
```

启动后新增的聊天内容不会自动进入正在运行的任务。要改变修订范围，先确认任务已经停止，再用更新过的会话重新启动。不要把密钥放进项目文档。

</details>

<details>
<summary><strong>07 · 验证必须覆盖将要推送的内容</strong></summary>

```mermaid
flowchart TD
    A["记录 HEAD 和候选文件状态，启动独立验证"] --> B{"验证后 HEAD、索引和文件仍符合预期吗"}
    B -->|否| X["停止，查构建脚本和验证过程产生的改动"]
    B -->|是| C{"有完成的离线 build 记录、退出码为零且日志含 BUILD SUCCESSFUL 吗"}
    C -->|否| Y["不推送，查 JDK、Gradle 缓存和首个失败任务"]
    C -->|是| D{"新增独立 main 回归程序吗"}
    D -->|没有| F{"自审和测试报告完整且 passed 为真吗"}
    D -->|有| E{"通过 JavaExec 接入 check，声明的任务确实执行了吗"}
    E -->|是| F
    E -->|漏跑或跳过| G{"仍有补修次数且可安全继续吗"}
    F -->|明确未通过| G
    F -->|缺少有效报告| Z["停止，检查验证产物"]
    G -->|可以| H["补修并重新暂存，再做完整验证"]
    H --> A
    G -->|已用完| Z
    F -->|是| I["进入 08，不把自审当成远端复审"]
    classDef default fill:#e6f3ff,stroke:#779fc1,color:#103f64
    classDef good fill:#def5e9,stroke:#60a887,color:#125538
    classDef warn fill:#fff0da,stroke:#d29a50,color:#713b08
    class I good
    class X,Y,Z warn
```

离线构建使用 `gradlew.bat build --no-daemon --offline` 或 `sh gradlew build --no-daemon --offline`。检查实际执行的任务，尤其留意 `SKIPPED` 和 `NO-SOURCE`。已有 PR 每轮最多补修 3 次，受管任务最多 1 次。补修会带上自审和测试证据（每项最多 8,192 字符，疑似密钥内容会过滤）。补丁重复时提前停止，未通过验证不会推送。本地补修不消耗远端修订轮数。

</details>

<details>
<summary><strong>08 · 推送前后如何防止覆盖或重复提交</strong></summary>

```mermaid
flowchart TD
    A["基于已验证的树创建提交"] --> B{"唯一父提交为预期 HEAD 吗"}
    B -->|否| X["停止，核对提交历史"]
    B -->|是| C["prepared · 持久化待推送 SHA、报告和讨论计划"]
    C --> D{"复查审查指纹、项目文档及目标"}
    D -->|变化| Y["停止，重新评估最新输入"]
    D -->|一致| E{"推送时远端分支的 SHA"}
    E -->|预期父提交| F["带租约推到原 PR 来源分支"]
    E -->|已是待推送提交| G["确认已有提交，避免重复写入"]
    E -->|其他| X
    F -->|确认成功| H["记录 pushed，进入 09"]
    F -->|拒绝或连接中断| Z["先查远端提交，再按 10 恢复"]
    G --> H
    classDef default fill:#e6f3ff,stroke:#779fc1,color:#103f64
    classDef good fill:#def5e9,stroke:#60a887,color:#125538
    classDef warn fill:#fff0da,stroke:#d29a50,color:#713b08
    class H good
    class X,Y,Z warn
```

`prepared` 表示已有候选提交。只有核实远端 SHA 后才能判断它是否已经上线。不要在结果未知时强制推送。

</details>

<details>
<summary><strong>09 · 哪些讨论可以自动 Resolve</strong></summary>

```mermaid
flowchart TD
    A["遍历本轮意见 ID"] --> B{"完整采纳且验证确认已修复吗"}
    B -->|部分采纳、拒绝或未确认| X["保留讨论，交给人工判断"]
    B -->|是| C{"仓库、PR 和远端新 SHA 仍匹配吗"}
    C -->|否| Y["停止关闭操作，重新核对线上状态"]
    C -->|是| D{"讨论已解决吗"}
    D -->|是| E["跳过，避免重复关闭"]
    D -->|否| F{"原始评论未变化、无其他回复且有权限吗"}
    F -->|否| X
    F -->|是| G["请求 GitHub Resolve"]
    G -->|失败或结果未知| Z["查讨论现状，恢复时重新核对"]
    G -->|成功| H["汇总已解决项"]
    X --> I{"还有候选讨论吗"}
    E --> I
    H --> I
    I -->|有| A
    I -->|无| J["自动循环记录轮次，重置等待期限，回 03 审查新 SHA"]
    classDef default fill:#e6f3ff,stroke:#779fc1,color:#103f64
    classDef good fill:#def5e9,stroke:#60a887,color:#125538
    classDef warn fill:#fff0da,stroke:#d29a50,color:#713b08
    class J good
    class X,Y,Z warn
```

Resolve 只改变讨论状态。即便所有讨论都已关闭，仍要等新提交的审查回执。单轮确认完成后不进入下一轮自动复审。

</details>

<details>
<summary><strong>10 · 重启、停止与断点恢复</strong></summary>

```mermaid
flowchart TD
    A["原会话执行 /codex-workflow status 42"] --> B{"当前状态"}
    B -->|仍在运行| C{"需要停止吗"}
    C -->|否| D["继续等，保留原会话"]
    C -->|是| E["stop 请求取消，已发布的评论和提交保留"]
    B -->|clean| F["打开 PR 核对最新提交，人工审查"]
    B -->|没有可恢复记录| G["确认没有任务在运行，检查远端后 start 42"]
    B -->|error 或 stopped| H["按 11 排查，核对 PR 和剩余轮数"]
    H --> I["在同一会话执行 /codex-workflow resume 42"]
    I --> J{"记录存在且分支仍匹配吗"}
    J -->|否| G
    J -->|是| K{"远端和本地检查点"}
    K -->|已推送工作流提交| L["核对待解决讨论和轮次，再审查当前 SHA"]
    K -->|仍在原提交| M{"有匹配的 prepared 记录吗"}
    M -->|有| N["重新核对后继续推送流程"]
    M -->|无| O{"未验证补丁与会话、上下文、审查、文档和摘要相符吗"}
    O -->|是| P["重新评估，恢复补丁后重新验证"]
    O -->|否| Q["放弃复用，依据当前审查重新处理"]
    K -->|外部提交| R["核对新差异，旧补丁不得直接推送"]
    classDef default fill:#e6f3ff,stroke:#779fc1,color:#103f64
    classDef good fill:#def5e9,stroke:#60a887,color:#125538
    classDef warn fill:#fff0da,stroke:#d29a50,color:#713b08
    class F,L,N,P good
    class R warn
```

`resume` 会重新检查线上状态，不能绕过轮次上限。没有匹配记录时无法保证找回旧临时目录中的工作。`stop` 后先确认后台已退出。

</details>

<details>
<summary><strong>11 · 命令失败、后台失败，还是通知失败</strong></summary>

```mermaid
flowchart TD
    A{"最后一个可确认的事件"} -->|无后台回执| B["查命令记录、插件启用状态和当前工作区"]
    A -->|已收到任务 ID| C["先用 status 查后台结果"]
    A -->|模型提示额度耗尽或工具超时| C
    C -->|仍运行| D["避免重复启动"]
    C -->|clean| E["核对 SHA 后人工审查，无需重跑通知"]
    C -->|失败| F{"失败位置"}
    F -->|gh 或 Git| G["核对登录账号、网络、仓库权限和远端分支"]
    F -->|找不到 codex| H["检查 CLI 安装和 dsh 进程可见的 PATH"]
    F -->|codex failed 或空结果| I["检查对应阶段报告、CLI 登录、配额和连接"]
    F -->|验证| J["按 07 核对真实构建记录及文件变化"]
    F -->|发布后| K["先查 PR 的提交、评论和讨论，再按 10 恢复"]
    C -->|没有记录| L["核对会话和编号，检查 GitHub 实际进度"]
    classDef default fill:#e6f3ff,stroke:#779fc1,color:#103f64
    classDef good fill:#def5e9,stroke:#60a887,color:#125538
    classDef warn fill:#fff0da,stroke:#d29a50,color:#713b08
    class E good
    class I,K warn
```

后台任务和负责转述结果的会话模型可以分别失败。即使最后一条消息提示 `Request quota exhausted`，也要先看任务记录，不能据此推断 Codex CLI 失败的原因。

</details>

<details>
<summary><strong>12 · 另一条路径，从需求创建受管 PR</strong></summary>

```mermaid
flowchart TD
    A["启用 publish，配置受管任务和目标仓库 Actions"] --> B["run 提交 key 与需求原文"]
    B --> C{"已有同 key 任务吗"}
    C -->|相同任务| D["查询 status，按已有阶段继续"]
    C -->|需求不同| X["新需求另用 key"]
    C -->|新任务| E["Codex 起草 Issue 和验收条件"]
    E --> F{"需要澄清吗"}
    F -->|是| G["clarify → answer 补充答案"]
    G --> F
    F -->|否| H["建 Issue，隔离实现、自审、测试，推送受管分支并开草稿 PR"]
    H --> I["打开、重开、更新或转为可审查时触发 Actions"]
    I --> J{"来源与任务标记匹配吗"}
    J -->|否| Y["跳过，检查作者、仓库、分支和标记"]
    J -->|是| K["复用有效审查或生成正式审查"]
    K --> L{"dsh 收到当前 SHA 的匹配机器人审查吗"}
    L -->|尚未收到| M{"等待超时吗"}
    M -->|否| L
    M -->|是| Z["检查 Actions 日志，再用原 key 恢复"]
    L -->|APPROVED| N["交给 dsh 决定结束，人工合并"]
    L -->|CHANGES_REQUESTED| O{"dsh 决定继续且未达到修订上限吗"}
    O -->|否| P["停止，核对范围、重复意见或冲突"]
    O -->|是| Q["Codex 修订并验证，推送同一分支"]
    Q --> I
    classDef default fill:#e6f3ff,stroke:#779fc1,color:#103f64
    classDef good fill:#def5e9,stroke:#60a887,color:#125538
    classDef warn fill:#fff0da,stroke:#d29a50,color:#713b08
    class N good
    class X,Y,Z,P warn
```

受管任务使用 `github-actions[bot]` 的正式审查，默认最多修订 3 轮，首轮实现不计入。使用同一 `key` 查询、补充答案、停止和恢复。

</details>

<details>
<summary><strong>13 · 收件箱、提及和公开回复</strong></summary>

```mermaid
flowchart TD
    A{"入口"} -->|codex_reviews| B["刷新、读缓存、快照或定时观察，仅收集审查"]
    A -->|手动 preview| C["检查绑定与提及，最多生成草稿"]
    A -->|自动监听| D{"开启 listen 且属于监听范围内的新提及吗"}
    D -->|否| X["不自动处理，旧请求可手动预览"]
    D -->|是| E{"作者在白名单内、触发名匹配且有绑定吗"}
    E -->|否| Y["检查账号、PR 列表和会话绑定"]
    E -->|是| F{"差异完整、为文本且未超过大小上限吗"}
    F -->|否| Z["停止生成，人工检查差异"]
    F -->|是| G["结合允许公开的说明、标识符、差异和讨论生成文字"]
    G --> H{"开启 autoReply 吗"}
    H -->|否| I["仅保存预览"]
    H -->|是| J{"发送前评论、提交、权限和 PR 状态仍有效吗"}
    J -->|否| K["放弃失效草稿"]
    J -->|是| L["写入独占发送记录"]
    L -->|普通评论| M["附原评论链接回复"]
    L -->|行内意见| N["回复对应顶层讨论"]
    L -->|已有记录或响应未知| O["核对 GitHub，避免重复回复"]
    classDef default fill:#e6f3ff,stroke:#779fc1,color:#103f64
    classDef good fill:#def5e9,stroke:#60a887,color:#125538
    classDef warn fill:#fff0da,stroke:#d29a50,color:#713b08
    class I,M,N good
    class X,Y,Z,K,O warn
```

`watch` 每 5 分钟刷新一次，持续 2 小时。它与 `listen` 独立。提及中的 review 只生成文字，不能授权修改、推送或审批。

</details>

## 故障速查

先在原会话输入 `/codex-workflow status 42`。记下任务 ID、阶段、提交 SHA、轮数和报告路径，与 GitHub 的最新提交对照。分享日志前移除令牌、私聊和个人路径。

| 现象 | 怎么判断 | 下一步 |
| --- | --- | --- |
| 命令没有变成聊天消息 | 斜杠命令走命令记录，查看是否已有后台 ID | 有 ID 就查进度。没有回执时先核对插件和工作区，避免连续提交 |
| `unknown tool "codex_reviews"` | 会话可能只暴露了 `run_code` | 直接输入斜杠命令，插件会调用内置读取逻辑 |
| `spawnSync codex ENOENT` | dsh 进程没有找到 CLI | 检查安装位置和 PATH，重启 dsh 后重试 |
| `codex failed (1)` | 只知道子进程非零退出。空的 `result.json` 也不能证明是网络故障 | 核对失败阶段、可用的错误输出、CLI 登录、配额和连接。查明并排除原因后再恢复 |
| `Request quota exhausted` 或 `run_code` 超时 | 先核实后台是否仍在运行、已完成或单独报错 | 仍在运行就等待。若只有转述失败，直接读状态。确有额度限制时等对应服务恢复 |
| 长时间等待或返回空列表 | 对比回执 SHA、作者、结构化状态和行内讨论 | 已发请求就等回执，超时查 Connector。确认 GitHub 没收到请求时才补发 |
| `Implementation blocked` | 查评估或编辑阶段的报告，区分需求不明确、权限和环境问题 | 修正输入或沙箱环境，确认当前 PR 后重试 |
| `Self-review or Gradle verification failed` | 查验证报告、离线缓存、项目 JDK 和回归任务执行记录 | 按 07 修复失败项，重新验证 |
| `Files or HEAD changed during verification` | 即使报告写着 `passed: true`，验证对象发生变化也会阻止推送 | 查会修改源码或索引的生成任务，消除副作用后按 10 恢复，不能直接发布旧补丁 |
| 轮数为零但看到了修改摘要 | 编辑完成、验证通过和远端收到提交是三个不同阶段 | 对照远端 SHA 和本地检查点，避免手动重做已推送的内容 |
| 推送后讨论仍未关闭 | 核对采纳范围、评论变化、回复、权限及当前 SHA | 按 09 区分正常保留和中途失败，逐条人工核对未解决项 |
| 重启后无输出或提示已有任务 | 核对原会话、PR 编号和活跃进程 | 用带编号的 `status`。有记录时按 10 恢复，无记录先核对线上进度，切勿删除活跃锁 |
| 达到轮次上限或没有可采纳项 | 查看仍未解决的意见和每条保留理由 | 人工决定是否调整需求、修订上限或自行处理，不能视为通过 |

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
