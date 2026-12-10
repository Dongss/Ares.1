# 需求来源：GitLab

[返回目录](../running.md)

## 接入 GitLab

托管在 GitLab 上的仓库（gitlab.com 或自建的 GitLab）写在 `config.yaml` 的 `gitlab.repos` 里，Run 从 GitLab issue 来。做法和「接入 GitHub」一样，用的是同一份代码：标签和它们的含义、侦察和自动采纳、迭代（迭代 issue、子 issue 页脚的隐藏标记、计划里的任务列表）、依赖门、在 issue 上用命令处理等人的 Run（`/ares1 approve`、`reject`、`retry`、`confirm`、`resume`、`cancel`，见「在 issue 上处理 Run」）、Run 失败后自动重做、Run 期间改了 issue、拉取目标分支上的新提交和分叉时自动合并、通过 PR 交付和 PR 返工（GitLab 上是 MR，见下面的「通过 MR 交付」）、只信任能改仓库的人写的内容、Master 评论的隐藏标记和去掉用户目录，都按上面 GitHub 的说明。下面只写怎样登记，以及和 GitHub 不一样的地方。

### 登记 GitLab 仓库

1. 安装 GitLab 的命令行工具 [glab](https://gitlab.com/gitlab-org/cli)（比如 `brew install glab`），然后登录：

   ```bash
   glab auth login                                 # gitlab.com
   glab auth login --hostname gitlab.example.com   # 自建的 GitLab：--hostname 写 gitlab.host 的值
   glab auth status                                # 看登录了哪些主机、各是哪个账号
   ```

   用 token 登录时，token 至少要有 `api` 和 `write_repository` 两个权限范围（glab 登录时提示的最小范围就是这两个）。Master 不保存 token：读写 issue 都通过 `glab api`；推送和拉取让 git 用 glab 作凭据助手（`glab auth git-credential`），走 `https://<host>/<项目路径>.git`，不需要 SSH 密钥。glab 不在 PATH 上时，在 `config.yaml` 的 `bins` 里写它的路径（`bins.glab`；gh 是 `bins.gh`），改了要重启 Master。
2. 在看板的「仓库」页登记本地仓库，和接 GitHub 时一样。
3. 在 `config.yaml` 里加上 `gitlab`，把登记的仓库名写进 `repos`：

   ```yaml
   gitlab:
     host: gitlab.example.com              # 不写就是 gitlab.com
     poll_minutes: 5
     repos:
       my-repo:
         issues_repo: my-group/backend/my-repo
         template: self-dev
         push: true
   ```

   也可以在看板「仓库」页设置，Master 替你写进 `config.yaml`，效果相同（见「在看板上设置仓库的需求来源」）；`host`、`account`、`poll_minutes` 这些整节的设置还是手改。

4. 给要做的 issue 加上 `ares1:ready` 标签。Master 每 `gitlab.poll_minutes` 分钟检查一次，把它建成 Run，进展回写到 issue 上，完成后关闭 issue，`push: true` 时把目标分支推送到 GitLab（`deliver: mr` 时不推送目标分支，而是开 MR，见下面的「通过 MR 交付」）。Master 第一次访问项目时自动创建 `ares1:*` 标签（见「接入 GitHub」里的表格，另加下面说的 `ares1:not-planned`）；项目所属的组已经有同名标签时直接用组的。

改了保存后自动生效，不用重启（`bins` 除外）。不写 `gitlab` 就不接 GitLab。[`docs/examples/config.yaml`](../examples/config.yaml) 里有一个 GitLab 仓库的完整示例（`my-gitlab-service`）。

### gitlab 段的字段

- `host`：GitLab 的主机名，默认 `gitlab.com`。自建的写它自己的主机名，有端口时带上端口（如 `gitlab.example.com:8443`），不带 `https://`；格式不对时 `config.yaml` 校验不通过。Master 调用 `glab api` 时带上 `--hostname <host>`，推送和拉取也连这个主机，所以它要和 `glab auth login --hostname` 登录的主机一致。不写时两边都连 `gitlab.com`：`glab api` 也明确带上 `--hostname gitlab.com`，不用 glab 自己默认的主机（glab 配置里的或环境变量 `GITLAB_HOST` 设的），免得读写 issue 和推送、拉取连到两个不同的 GitLab。所以连自建的 GitLab 一定要写 `host`，只设 `GITLAB_HOST` 不行。
- `account`：可选，Master 在 GitLab 上用的账号名。glab 在每个主机上只记一个登录，也不能换着用别的账号，所以这里选不了账号，只是告诉 Master 它以谁的身份操作：写了就把这个账号当作 Master 自己的（受信任，它写的隐藏标记算 Master 的），要和 `glab auth status` 显示的账号一致；不写时 Master 第一次需要时问 glab 当前登录的是谁。一般不用写。
- `poll_minutes`：多久检查一次 GitLab，默认 5，可以写小数。GitLab 有自己的定时器，和 `github.poll_minutes` 互不影响；GitLab 仓库失败后的重做等待（见「Run 失败后自动重做」）和自动侦察的退避都按它算。
- `repos`：键是看板「仓库」页登记的仓库名，必须和那里的一模一样；写在这里但没登记的仓库什么都不做。每个仓库：
  - `issues_repo`：必填，项目在 GitLab 上的路径，写成 `group/name`；在子组里的要把子组写全：`group/subgroup/name`（几层都行），也就是项目链接 `https://<host>/` 后面那一段。Master 不从本地仓库的 remote 推断。少了它或格式不对时 `config.yaml` 校验不通过。
  - `template`、`scout`、`auto_accept`、`auto_merge`、`daily_budget_usd`、`max_run_attempts`：含义、默认值和校验都和 `github.repos` 里的同名字段一样（三种来源用同一份格式定义）；模板也一样先在数据目录的 `workflows/` 里找，再在仓库自带的 `.ares1/workflows/` 里找。
  - `push`：默认 `false`。`true` 时合并后把目标分支推送到 GitLab（`deliver: mr` 时改为推送 Run 分支、开 MR），每轮检查时先从 GitLab 拉取目标分支，规则和「拉取 GitHub 上的新提交」一样（包括分叉时自动合并、交给 Run 合并）。`false` 时只合并到本地目标分支，也不拉取，issue 照样关闭并注明。
  - `deliver`：Run 的代码怎么交到 GitLab 上，对应 GitHub 的 `deliver`。`push`（默认）：合并阶段把 Run 合并进本地目标分支，`push: true` 时之后推送目标分支。`mr`：给目标分支受保护、只能走 MR、要过流水线或审批的项目用，不动本地目标分支，推送 Run 分支、开 MR，MR 在 GitLab 上合并后 Run 才完成，见下面的「通过 MR 交付」；要求 `push: true`。GitLab 这里写 `mr`，不写 GitHub 的 `pr`；写 `pr` 或别的值时 `config.yaml` 校验不通过。
  - `watch_ci`：默认 `false`。`true` 时目标分支在 GitLab 上的流水线失败也记为目标分支本身坏了（`phase` 为 `ci`），流水线在更新的提交上通过时记为修好，见下面的「目标分支在 GitLab 上的 CI」。要求 `push: true`，没开时不起作用，加载配置时给一条警告。

`config.yaml` 校验不通过时，整个文件不生效：Master 运行中改坏的，继续用上一份有效的配置，事件列表里记一条 `config.reload_failed`，看板「配置」页写明原因；启动时就不通过的，Master 打印原因后退出。某个仓库配置有误（比如模板不存在、侦察用的 Agent 或后备 Agent 不存在、没启用或 CLI 不能只读运行）时只停用这个仓库，看板「配置」页在 `config.yaml#gitlab.repos.<仓库名>` 下写明原因，别的仓库照常工作。

### 一个仓库只能有一种需求来源

同一个仓库名只能写在 `github.repos`、`gitlab.repos`、`gitea.repos`、`backlog.repos` 中的一处，否则几边都会侦察、采纳，同一个需求可能做两遍。Master 按 github → gitlab → gitea → backlog 的顺序检查：第一处照常工作，后出现的那一处报配置错误、整个不生效，看板「配置」页在它的键下（比如 `config.yaml#backlog.repos.<仓库名>`）写明仓库同时写在哪两处、哪一侧照常工作，想换来源就把它从前一处删掉。手动侦察、看板显示的需求来源也都按第一处。在看板「仓库」页换来源时，Master 会先把仓库从其他几处（包括 `gitea.repos`）删掉再写入，不会出现这种情况（见「在看板上设置仓库的需求来源」）。Gitea 的仓库看板上不能设置，见 [「一个仓库只能有一种需求来源」](gitea.md#一个仓库只能有一种需求来源)。

### 权限

- **glab 登录的账号**：Master 用它建标签、改 issue 的标签和正文、写评论、关闭 issue，这些项目的 Reporter 就能做；推送目标分支（`push: true`）要 Developer 及以上。目标分支受保护时（GitLab 默认保护项目的默认分支，只有 Maintainer 能推送），这个账号要在受保护分支的「允许推送」名单里，比如给它 Maintainer，或者把这个分支的「允许推送」放宽到 Developer。`deliver: mr` 时 Master 不推送目标分支，只推送 `ares1/` 开头的 Run 分支、开 MR、在 MR 上留言和关闭 MR，Developer 就够，目标分支可以只允许通过 MR 合并；Run 分支要强制推送，所以别把 `ares1/` 开头的分支设成受保护分支。推送被拒、没登录、没有权限时记 `github.error`（数据带 `platform: 'gitlab'`），通知「GitLab 访问失败」，看板「需求」页的 GitLab 一节写明错误，修好后下一轮自动重试。
- **受信任的作者**：GitLab 没有 GitHub 的 `authorAssociation`，Master 按作者对这个项目的权限判断：Developer、Maintainer、Owner（从所属的组继承来的也算）受信任，他们本来就能改这个项目；Guest、Planner、Reporter、不是成员的人和被停用的账号都不受信任。Master 自己用的账号（`gitlab.account`，没写时是 glab 登录的账号）也受信任。成员的权限查一次记 5 分钟，所以改了项目成员后几分钟内生效。其余规则和「只信任仓库成员写的内容」一样：不受信任的人写的评论不进提示词；他们开的 issue 加上 `ares1:ready` 后照常建 Run，但 Run 一建好就停在「issue 作者不是仓库成员，等你确认需求」（`untrusted_issue`），issue 打上 `ares1:needs-you`，等你在 Run 详情页读过目标、点「确认并开始」，或者由 Developer 及以上的成员在 issue 下回复 `/ares1 confirm`。
- **Agent 拿不到 glab 的凭据**：和 gh 一样，Agent 和准备命令、检查命令在去掉了 GitLab token 的环境里运行，见「Agent 拿不到 GitHub 和 GitLab 凭据」。

### 通过 MR 交付（`deliver: mr`）

目标分支受保护、只接受 MR、要过流水线或审批的项目，把 `gitlab.repos.<name>.deliver` 设成 `mr`。用的是和 GitHub 的 `deliver: pr` 同一份代码（见「接入 GitHub」里 `deliver: pr` 的说明），Run 的状态（`pr_open`）、事件、Run 数据里的 `pr` 和去重、重启后接着跟踪这些规则都一样，只是 PR 换成了 MR。下面写 GitLab 上具体怎么做：

- **配置**：`mr` 要求 `push: true`（推送 Run 分支、MR 合并后拉取目标分支都靠它），不满足时这个仓库停用，看板「配置」页在 `config.yaml#gitlab.repos.<name>` 下写明「deliver: mr 要求 push: true」；这期间它的 Run 检查通过后也不在本地合并，停在合并阶段等配置改好。`GET /api/gitlab` 里每个仓库的 `deliver` 是这个设置。
- **开 MR**：合并阶段照常先把目标分支的新提交合进 Run 分支、跑检查，但不动本地目标分支：记 `merge.pr_pending`，Run 进入「等 MR 合并」（状态是 `blocked`，`blocked.kind` 为 `pr_open`，不占执行名额，不发通知，不能在看板上重试）。随后 Master 把 Run 分支强制推送到 `issues_repo` 这个项目（只推 `ares1/` 开头的 Run 分支），再开一个从 Run 分支到目标分支的 MR；Master 不推送目标分支。这个分支上已经有开着、目标是目标分支的 MR 时直接用它，不开第二个；只认源分支在这个项目里的 MR，分叉项目里同名分支开的不算。MR 的标题是目标的第一行，描述是 Run 摘要；从 issue 来的 Run 在描述末尾写 `Closes #N`（issue 在别的项目时写 `Closes group/name#N`）。开好后记 `github.pr_opened`，issue 上发一条带 MR 链接的评论（「已开 MR !N」），标签换成 `ares1:needs-you`。推送或开 MR 失败时记 `github.error`（数据带 `platform: 'gitlab'`），Run 保持原样，下一轮再试。
- **等着**：MR 等人审批、等流水线跑完、等人点合并时，Run 一直等，不算卡住。
- **合并后**：MR 在 GitLab 上合并了（合并提交、squash、快进合并都算），Master 先把本地目标分支快进到 GitLab 上的提交（记 `github.pulled`），再记 `github.pr_merged` 和 `merge.done`，合并阶段通过，Run 完成，工作目录和分支随之删除；issue 上评论「MR !N 已合并到 `<目标分支>`」。GitLab 只在 MR 合进项目的默认分支、并且项目开着「自动关闭引用的 issue」时才按 `Closes #N` 关 issue，所以 issue 还开着时 Master 自己按完成关闭它（不加 `ares1:not-planned`）。本地目标分支暂时快进不了时（检出的地方有未提交的改动等），Run 接着等，下一轮再试。
- **没合并就被关掉**：Run 结束为失败，记 `github.pr_closed`，按「Run 失败了」通知；从 issue 来的按「Run 失败后自动重做」处理，重做的 Run 用自己的分支开新的 MR，被关掉的 MR 保持关闭。
- **返工**：MR 还开着时，Master 每轮检查（Run 状态变化后的同步也会）向 GitLab 查一遍 MR，只看 MR 当前的 head 提交，而且它要是 Run 推送上去的那个。下面三种情况任何一种出现，Run 就带着反馈回到合并阶段 `on_fail` 指向的阶段（默认是编码），和别的回退一样计入 `max_loops`，用完后按 `on_exhausted` 处理；一轮里出现几种时只返工一次，反馈里每种都写上；同一个 head 上的同一类问题只返工一次：
  - 要求修改：MR 的评审人里有受信任的人（项目的 Developer 及以上，从组继承来的也算，以及 Master 自己用的账号）提交评审时选了「要求修改」（Request changes），评审人的状态是要求修改。GitLab 不记这个状态是在哪个提交上设的，Master 把它当作对当前 head 的：同一个 head 上只返工一次；返工后推送了新的 head，评审人的状态还是要求修改时会再返工一次，所以评审人一直不改状态时，每推一个新 head 都会再返工一次，直到用完 `max_loops`；状态不再是要求修改（比如他批准了，或者 MR 的作者重新请求了评审）之后不再触发。反馈里有这些评审人，以及受信任的人在当前 head 上留下、还没解决的行内讨论（`文件:行` 和内容）。只有没解决的讨论、没有评审人要求修改时不触发返工。不受信任的人（Reporter、Guest、不是成员的人等）要求修改不触发返工，他们写的内容也不进提示词，只记一条 `github.pr_review_ignored`，`association` 是他在项目里的权限名（比如 `REPORTER`，不是成员时是 `NONE`）；同一个 head 上同一个人只记一次。
  - 流水线没通过：MR 的 head 流水线（合并结果流水线也算）的 job 全部结束，并且至少一个失败或被取消。允许失败（`allow_failure`）的 job 失败了不算；跳过的 job 算已结束、没失败；等人手动触发的 job 看它是否允许失败：允许失败的（不写在 `rules` 里的 `when: manual` 默认如此）不挡流水线，算已结束、没失败；不允许失败的会卡住流水线，有人触发并跑完之前算还在跑，所以这时别的 job 失败了也要等它结束才返工；重试过的 job 只看最近一次。还有 job 在跑时等下一轮再看；没有流水线（项目没配 CI，或者 Master 的账号看不到流水线）时不触发。反馈里有每个失败 job 的名称、状态和链接，打不开日志时让 Agent 在工作目录里运行相应的命令复现。
  - 和目标分支冲突：GitLab 说 MR 有冲突（`has_conflicts`，或者 `detailed_merge_status` 是 `conflict`、`broken_status`）才算；GitLab 还在计算（`checking`、`unchecked` 等）时等下一轮再看。只是在等审批、等流水线的不算冲突。有冲突、回到的又是 Agent 阶段时，那一轮先合并目标分支、解决冲突。
  - 返工时合并阶段这一轮记为没通过（加一条 `merge` 检查，写明「MR !N 需要返工」和原因），记 `github.pr_rework`，issue 上评论「MR !N 需要返工：原因」（原因写冲突、没通过的 job 的名称和要求修改的人），说明改好后推送到同一个 MR；Run 回到队列后，issue 的标签由 `ares1:needs-you` 换回 `ares1:running`。返工不发通知，回退用完后停下来等人或失败时照常通知。
- **推送到同一个 MR**：返工期间 Run 的 `pr` 不变。Run 改完、再次走到合并阶段并等 MR 合并时，Master 把 Run 分支强制推送上去，同一个 MR 随之更新，不开第二个；记 `github.pr_updated`，issue 上评论「返工后的提交已推送到 MR !N」。人直接推到 GitLab 上 Run 分支的提交会被覆盖，要改请在 MR 上要求修改、让 Run 返工。返工期间 MR 被关掉或合并了的，Run 再次等 MR 合并时不推送，按 MR 的状态失败或完成。
- **Run 没做完就结束时**：记着 MR 的 Run 失败、被终止（在看板上终止，issue 被关掉，或 issue 的标题、正文改了而重新开始）或被需求评估放弃后，Master 在下一轮检查 GitLab 时（Run 状态变化后的同步也会）查这个 MR：还开着的，先在 MR 上留一条评论说明原因（Run 失败了、被终止了、issue 被关掉或改了，从 issue 来的 Run 失败时还说明重做时新的 Run 会开新的 MR；带 Master 评论的隐藏标记，用户主目录的路径换成 `~`），再把它关掉，记 `github.pr_closed_by_master`；已经合并或关掉的不动，记 `github.pr_found_closed`。这一步在每轮为新 Run 开 MR 之前，所以同一时刻一个 issue 只有一个开着的 MR。关 MR 或查 MR 失败时记 `github.error`，下一轮再试。不另发通知。
- **事件**：和 PR 的一样（`merge.pr_pending`、`github.pr_opened`、`github.pr_merged`、`github.pr_closed`、`github.pr_rework`、`github.pr_updated`、`github.pr_review_ignored`、`github.pr_closed_by_master`、`github.pr_found_closed`），`github.pr_*` 的数据里多一个 `platform: 'gitlab'`，`number` 是 MR 在项目里的编号（`!N` 里的 N），`url` 是 MR 的链接；`github.pr_rework` 的 `checks` 是没通过的 job。事件页、Run 详情页、issue 上的评论和 MR 的描述都写 MR 和 `!N`，GitHub 仓库照旧写 PR 和 `#N`。

### 和 GitHub 不一样的地方

- **关成「不做」靠标签**：GitLab 关闭 issue 时不带原因，Master 用 `ares1:not-planned` 标签区分。它自己把 issue 关成不做时（多次失败后放弃、迭代被关掉时随之不做的子 issue 等）同时加上这个标签，以完成关闭时去掉它；读 issue 时有这个标签的算关成不做，没有的一律算完成。所以你不做某个提案时，关闭的同时要加上这个标签并写一句理由，比如写一条评论：第一行写理由，下面两行分别是 GitLab 的快捷命令 `/label ~"ares1:not-planned"` 和 `/close`。只关闭不加标签的提案，侦察会当成已经做完的需求；迭代的子 issue 只关闭不加标签，会被当作完成，依赖它的子 issue 随之开工。迭代 issue 本身被关掉，不管有没有这个标签，都算人关掉了迭代。GitHub 上也会建这个标签，但不用它。
- **MR 代替 PR**：通过合并请求交付时写 `deliver: mr`，不写 `pr`；编号写成 `!N`；「CI 检查」换成 MR 的 head 流水线的 job，「评审要求修改」看的是评审人的状态。细节见上面的「通过 MR 交付」。
- **链接和编号**：issue 的编号是它在项目里的编号（链接里的那个），链接是 `https://<host>/<项目路径>/-/issues/<编号>`；评论、迭代计划里的 `#N` 照样指向同一个项目里的 issue。
- **事件和通知**：事件类型和 GitHub 的一样（`github.error`、`github.pushed`、`github.pulled`、`github.diverged` 等，以及 `scout.completed`、`issue.auto_accepted`、`iteration.*`），GitLab 仓库的事件数据里多一个 `platform: 'gitlab'`。事件页、Run 详情页和通知都说 GitLab，比如「GitLab 访问失败」「没能拉取 GitLab 上的新提交」，「有提案等你决定」让你去 GitLab 上采纳或关闭；通知的种类不变。GitLab 访问失败和 GitHub 的分开去重：两边各有各的「一串连续失败」（见「通知」）。
- **侦察**：提示词里列的是 GitLab 上已有的 issue（被关成不做的按 `ares1:not-planned` 标签找），说的也是 GitLab issue；建出的提案 issue、迭代 issue 和 GitHub 上的格式相同。

### 目标分支坏了时的修复需求

和 GitHub 一样（见 [「目标分支坏了时的修复需求」](github.md#目标分支坏了时的修复需求)），目标分支本身坏了（记下 `repo.target_broken`）后，Master 在 `issues_repo` 这个项目里开一条修复目标分支的 issue，交给 Agent 去修：

- **什么时候建**：工作开关打开时，记下 `repo.target_broken` 后马上建，不等下一轮检查，没建成的下一轮检查再建；带 `repeated: true` 的不另建；工作开关关着时不建，打开后马上补建。
- **只建一条**：同一次坏只建一条，建好后记 `repo.target_repair_filed`，按它判重，Master 重启后、人关掉之后都不再建；建之前还看一遍项目里打开着、带 `ares1:proposal` 的 issue（最近的 100 条；修复 issue 一直带着这个标签），已经开着一条修复 issue 时不再建，把它补记成这次坏的。同一个仓库同时最多开着一条。
- **标题和正文**：标题是「修复目标分支：<命令> 在 <短提交号> 上失败」，正文写坏了的提交、准备命令还是检查命令、失败的命令和输出末尾，并要求只修复让这条命令在目标分支上通过所需的改动，和 GitHub 上的一样。坏在流水线上时（`phase` 为 `ci`，开了 `watch_ci` 的仓库），标题是「修复目标分支：CI 在 <短提交号> 上失败（<job 名>）」，正文写明这是平台上跑的 CI 失败了、不是本机的哪条命令失败了，列出失败的 job、它们的状态、链接和日志末尾，名称下面没有日志的要到链接里去看，要 Agent 先在本机用仓库自己的命令复现，复现不了就按日志里的报错修，修复合并、推送到目标分支以后由流水线判断修好没有，验收标准是它们在目标分支的新提交上通过，也和 GitHub 上的一样。
- **CI 坏了时附上日志**：和 GitHub 一样（见 [「目标分支坏了时的修复需求」](github.md#目标分支坏了时的修复需求)里的「CI 坏了时附上日志」）。修复 Run 的 Agent 拿不到 GitLab 的凭据，读不了 job 的日志，所以 Master 在要记下 `ci` 坏了的那一次，用 glab 的登录读失败 job 的日志（`GET /projects/<项目>/jobs/<job id>/trace`），放进 `repo.target_broken` 的 `outputTail`，修复 issue 的正文就带上它。读哪几个（按 GitLab 列出的顺序，最多 3 个 job 的日志）、取最后 200 行最多 8000 个字、在 2000 个字里先保住每个 job 那一行再平分给日志、先打码再截断、读不到时只警告一句（「没能读到 <仓库> 的目标分支在 GitLab 上失败的 CI 检查 <名称> 的日志，修复需求里只写它的链接」）照样建 issue，都和 GitHub 的一样。日志里的颜色这类终端转义序列和 GitLab 的分节标记（`section_start`、`section_end`）去掉。glab 登录的账号能看这个项目的流水线和 job 日志就够，Reporter 及以上即可。
- **隐藏标记**：页脚里的 `<!-- ares1:target-repair <这次坏的开始时间> <提交号> -->`，只认页脚里、受信任的人（项目的 Developer 及以上和 Master 自己用的账号）写的 issue 上的。
- **打码**：标题和正文发出前把仓库的环境变量的值、私密文件的内容换成 `***`，用户主目录换成 `~`，先打码再截断。
- **采纳**：开了自动采纳（`auto_accept.max_risk` 不是 `none`）、当天的自动花费也没到上限时，建好就带 `ares1:proposal`、`ares1:ready` 和 `ares1:auto` 直接采纳，不看 `max_risk`、`max_size`，不占当天的自动采纳条数（`max_per_day`）；之后才开自动采纳的，下一轮检查直接采纳还在等人的。没开时只带 `ares1:proposal`，等人加 `ares1:ready`；不做就关闭，同时加上 `ares1:not-planned`（见上面的「和 GitHub 不一样的地方」）。等人采纳时的通知和看板首页的提示和 GitHub 上一样。
- **修复 Run**：从它建的 Run 不等目标分支修好，排在这个仓库其他 Run 的前面，重做和改了 issue 后重来的也一样；它合并（`deliver: mr` 时是 MR 合并后拉取到本地）后 Master 马上按 [「目标分支本身坏了时」](runs.md#目标分支本身坏了时)里的恢复判定复查目标分支，通过就记 `repo.target_fixed`，等着的 Run 接着做，issue 按完成关闭。坏在 `ci` 上时不在本机复查，等 GitLab 上的流水线在目标分支新的头提交上通过，之后的检查读到时记 `repo.target_fixed`。
- **被别的方式修好时**：和 GitHub 上一样（见 [「目标分支坏了时的修复需求」](github.md#目标分支坏了时的修复需求)里的「被别的方式修好时」）。修复 issue 还没做完，目标分支就被别的方式修好了（记下 `repo.target_fixed`），Master 马上（之后每轮检查也看一遍）先取消它没结束的修复 Run（在 Run 上记 `run.target_repair_cancelled`；`deliver: mr` 时等着 MR 的，先看过 MR 没合并才取消，MR 随后由 Master 关掉），再在 issue 上评论说明目标分支已经在哪个提交上修好、不是这条需求的 Run 修的、这条需求不再需要，去掉状态标签，关闭 issue 并加上 `ares1:not-planned`，记 `repo.target_repair_closed`。不另发「Run 已终止」的评论，不当成失败去重做；修复 Run 自己合并修好的，照常按完成关闭。
- **事件**：`repo.target_repair_filed` 和 `repo.target_repair_closed` 的数据和 GitHub 的一样，`source` 是 `gitlab`，另外多一个 `platform: 'gitlab'`；`issue` 的 `number` 是项目里的编号。

### 目标分支在 GitLab 上的 CI

和 GitHub 一样（见 [「目标分支在 GitHub 上的 CI」](github.md#目标分支在-github-上的-ci)），`push: true` 的仓库（`deliver: push` 和 `deliver: mr` 都算），Master 每轮检查都读一次目标分支在 GitLab 上的流水线，工作开关关着时也读：

- **读哪个提交**：这一轮从 `issues_repo` 这个项目拉取时目标分支指向的提交，这一轮推送了的就是刚推送上去的提交；这一轮没有拉取也没有推送（有 Run 正在合并、拉取失败了、项目里还没有这个分支）时不读。`deliver: mr` 时 Master 不推送目标分支，读的就是拉取到的那个提交，本地领先的提交不算。`push: false` 的仓库不读。
- **读哪些接口**：用 glab 的登录调用 REST API，先读这个提交最新的一条流水线（`GET /projects/<项目>/pipelines?sha=<提交>&order_by=id&sort=desc&per_page=1`，不管它是推送、MR 还是定时触发的），再按页读它的 job（`GET /projects/<项目>/pipelines/<id>/jobs`），这个提交没有流水线时就是没有检查。哪些算失败、算还在跑，和 MR 的 head 流水线一样（见上面「通过 MR 交付」里的「流水线没通过」）：失败、被取消的 job 算失败，允许失败的 job 失败了不算；跳过的算通过；等人手动触发的 job，允许失败的算通过，不允许失败的算还在跑；重试过的 job 只看最近一次；GitLab 新加、Master 不认识的状态的 job 不算。结论记的是 job 的状态，比如 `failed`。子流水线（trigger job 触发的）里的 job 不读。
- **要什么权限**：glab 登录的账号能看这个项目的流水线就够，Reporter 及以上即可；项目把 CI/CD 设成只有成员可见时，不是成员的账号读不到。
- **汇总、记事件、打码、出错时、看板和 API**：和 GitHub 的一样。`repo.target_ci` 的数据里多一个 `platform: 'gitlab'`，「事件」页说 GitLab；读不到时警告「没能读到 <仓库> 的目标分支在 GitLab 上的 CI」，不记 `github.error`，GitLab 一侧的这一轮检查照常。
- **`watch_ci`**：和 GitHub 的一样（见 [「目标分支在 GitHub 上的 CI」](github.md#目标分支在-github-上的-ci)里的 `watch_ci`）。`gitlab.repos.<name>.watch_ci: true` 的仓库，流水线读成 `failed` 时还记为目标分支本身坏了（`repo.target_broken`，`phase` 为 `ci`，`command` 是失败 job 的名称，`outputTail` 是每个 job 的状态和链接，以及读得到的日志末尾）：这个仓库排队的 Run 停下来等，Master 在 `issues_repo` 里开一条修复 issue（见上面的「目标分支坏了时的修复需求」）；流水线在更新的头提交上读成 `passed` 时记为修好（`repo.target_fixed`），等着的 Run 接着做。同一个提交上重跑流水线通过不算，`pending` 和没有流水线时什么也不做。默认关着，免得流水线偶发失败的项目被卡住；要求 `push: true`，没开时不起作用，加载配置时给一条警告；看板「仓库」页的需求来源表单里能开关。细节见 [「平台上的 CI 失败时」](runs.md#平台上的-ci-失败时)。没开 `watch_ci` 时只记 `repo.target_ci`，不改「目标分支本身坏了」的判定。

### 看板

- 「需求」页给 GitHub、GitLab 和 Gitea 各一节，GitLab 那一节的标题带上 host，各有概况、「立即检查」按钮和仓库卡片；「待审提案」「全部 issue」链接到 GitLab 上的 issue 列表（`https://<host>/<项目路径>/-/issues`），「新建 issue」用描述里的快捷命令带上 `ares1:ready`。没配 `gitlab` 时给出配置示例。
- 「仓库」页每个仓库写明需求来源：GitHub、GitLab 和它的 host、Gitea 和它的地址、本地提案池，或者未配置（不会建 Run）。
- 「配置」页提到 `gitlab.repos`，并列出无效、已停用的配置项，比如 `gitlab.repos.<仓库名>`。
- 迭代页按平台显示，GitLab 的迭代链到 GitLab 上的迭代 issue，在 GitLab 上采纳、关闭。
- `deliver: mr` 的仓库：「需求」页仓库卡片的「交付方式」写 MR（没开 `push` 时写明这个仓库停用）；首页和 Run 详情页把等 MR 合并的 Run 标成「等 MR 合并」，写「MR !N」并链接到 MR，面板里写在 GitLab 上合并、要求修改、流水线没通过、冲突和关掉后会怎样；返工期间、事件列表里的各条 MR 事件也都写 MR。Run 是哪个平台的看它的 issue，没有 issue 的 Run（比如合并远端提交的 Run）看仓库的需求来源。

### GitLab 的 API

- `GET /api/gitlab`：GitLab 一侧的状态，格式和 `GET /api/github` 相同：`platform` 是 `gitlab`，`host` 是 `gitlab.host`（GitHub 的 `platform` 是 `github`，`host` 为 `null`），`enabled` 表示 `config.yaml` 有 `gitlab` 一节，`account` 是 `gitlab.account`，`tokenEnv` 为 `null`（只有 Gitea 有，是它的 `gitea.token_env`），`pollMinutes` 是 `gitlab.poll_minutes`，`lastPollAt`、`lastError` 是这一侧上一轮检查的时间和最近一次失败，`repos` 按 `gitlab.repos` 的顺序列出每个仓库（`issuesRepo` 是 `issues_repo`，`deliver` 是 `push` 或 `mr`，其余字段和 `GET /api/github` 的一样）。
- `POST /api/gitlab/poll`：马上检查一轮 GitLab，不等下一轮；返回检查后的状态，格式同上。
- `GET /api/config` 的 `repoSources` 按仓库名给出需求来源：`{ source: 'github', issuesRepo, settings }`（`issuesRepo` 没写时为 `null`）、`{ source: 'gitlab', host, issuesRepo, settings }`、`{ source: 'gitea', url, issuesRepo, settings }`（见 [「Gitea 的 API」](gitea.md#gitea-的-api)）或 `{ source: 'backlog', settings }`；同一个仓库名出现在多个来源时取第一个（github → gitlab → gitea → backlog），不在其中的仓库没有需求来源。`settings` 是这个仓库在生效来源里的条目，按加载后的值给出（没写的项已经补上默认值），字段名和 `config.yaml` 一样：`template`、`scout`（`{ agent, fallback_agents, auto, interval_minutes, max_proposals }`，`fallback_agents` 没写时为空数组，不侦察时为 `null`）、`auto_accept`（`{ max_risk, max_size, max_per_day }`，`max_per_day` 没写时为 `null`）、`auto_merge`、`max_run_attempts`、`daily_budget_usd`（没写时为 `null`）；github、gitlab 和 gitea 的还有 `push`、`deliver`、`watch_ci`，backlog 的还有 `push`、`remote`。看板「仓库」页的设置表单从它预填。条目有错误（比如模板不存在）时也照样给出，错误在 `errors` 里。
- `POST /api/scouts`：手动侦察，`gitlab.repos` 里的仓库在 GitLab 上建 issue（见「本地提案池的 API」）。
- 从 GitLab issue 建的 Run，`issue` 里多一个 `platform: 'gitlab'`，`repo` 是项目路径；`deliver: mr` 的 Run，`pr` 是它的 MR（`{ number, url }`，`number` 是 MR 在项目里的编号，也就是 `!N` 里的 N）。GitLab 的迭代 `source` 是 `gitlab`（GitHub 的是 `github`，本地提案池的是 `local`）。
