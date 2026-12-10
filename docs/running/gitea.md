# 需求来源：Gitea 和 Forgejo

[返回目录](../running.md)

## 接入 Gitea

托管在 Gitea 或 Forgejo 上的仓库（[Codeberg](https://codeberg.org) 就是一个 Forgejo，也可以是内网自建的）写在 `config.yaml` 的 `gitea.repos` 里，Run 从这些仓库的 issue 来。Forgejo 是从 Gitea 分出来的，REST API 相同，下面说的 Gitea 都包括它。做法和 [「接入 GitHub」](github.md#接入-github) 一样，用的是同一份代码：标签和它们的含义、侦察和自动采纳、迭代（迭代 issue、子 issue 页脚的隐藏标记、计划里的任务列表）、依赖门、在 issue 上用命令处理等人的 Run（`/ares1 approve`、`reject`、`retry`、`confirm`、`resume`、`cancel`，见 [「在 issue 上处理 Run」](github.md#在-issue-上处理-run)）、Run 失败后自动重做、Run 期间改了 issue、拉取目标分支上的新提交和分叉时自动合并、只信任能改仓库的人写的内容、Master 评论的隐藏标记、去掉用户目录和打码，都按 GitHub 的说明。下面只写怎样登记，以及和 GitHub 不一样的地方。

### 登记 Gitea 仓库

1. 在 Gitea 上用 Master 要用的账号登录，在「设置 → 应用」里生成一个访问令牌（Access Token），要哪些权限见下面的「令牌和权限」。Gitea 没有 gh、glab 那样的命令行工具，Master 直接调 Gitea 的 REST API（`<url>/api/v1`），用的就是这个令牌。
2. 把令牌放进启动 Master 的环境变量里，变量名默认是 `GITEA_TOKEN`（`gitea.token_env` 可以换），见下面的「把令牌交给 Master」。Master 不把令牌写进任何文件。
3. 在看板的「仓库」页登记本地仓库，和接 GitHub 时一样。
4. 在 `config.yaml` 里加上 `gitea`，写好 `url` 和 `token_env`，再把登记的仓库名写进 `repos`：

   ```yaml
   gitea:
     url: https://codeberg.org             # Gitea 或 Forgejo 的地址
     token_env: GITEA_TOKEN                # Master 从这个环境变量读令牌，默认就是它
     poll_minutes: 5
     repos:
       my-repo:
         issues_repo: my-org/my-repo
         template: self-dev
         push: true
   ```

   `repos` 里的仓库也可以不手写：`gitea` 一节写好 `url` 和 `token_env` 之后，在看板「仓库」页仓库卡片的需求来源后面点「设置」，平台选 Gitea，填 `issues_repo` 等保存，Master 把条目写进 `gitea.repos`（见 [「在看板上设置仓库的需求来源」](repo-setup.md#在看板上设置仓库的需求来源)）；「接入新项目」向导的需求来源一步也一样。`url`、`token_env`、`account`、`poll_minutes` 这些整节的设置只能手写。
5. 给要做的 issue 加上 `ares1:ready` 标签。Master 每 `gitea.poll_minutes` 分钟检查一次，把它建成 Run，进展回写到 issue 上，完成后关闭 issue，`push: true` 时把目标分支推送到 Gitea（`deliver: pr` 时不推送目标分支，而是开 PR，见下面的 [「通过 PR 交付」](#通过-pr-交付deliver-pr)）。Master 第一次访问仓库时在仓库里建好 `ares1:*` 标签（见「接入 GitHub」里的表格，另加下面说的 `ares1:not-planned`），已经有的同名标签颜色和说明不对时改过来。

改了保存后自动生效，不用重启；令牌本身在 Master 的环境里，换令牌要重启 Master（见「把令牌交给 Master」）。不写 `gitea` 就不接 Gitea。[`docs/examples/config.yaml`](../examples/config.yaml) 里有一个 Gitea 仓库的完整示例（`my-gitea-app`）。

### gitea 段的字段

- `url`：必填，Gitea 的地址，比如 `https://codeberg.org`、`https://git.example.com`；装在某个路径下的把路径写全（`https://example.com/gitea`），有端口时带上端口。API 在它下面的 `/api/v1`，推送和拉取用 `<url>/<owner>/<name>.git`。只能是 `http://` 或 `https://`，不能带用户名和密码（令牌放在 `token_env` 指定的环境变量里），不能带 `?` 或 `#` 后面的部分；末尾的 `/` 有没有都一样。格式不对时 `config.yaml` 校验不通过。用 `http://` 时令牌在网络上是明文，只在可信的内网里这样用。
- `token_env`：Master 从哪个环境变量读 API 令牌，默认 `GITEA_TOKEN`。Master 每次请求都从自己的环境里现读，不保存，没有设置或是空的时这一轮的请求都失败，错误写明是哪个变量（见下面的「出错时」）。要和 Master 的其他变量分开：不能是 `PATH`、`HOME`、`TMPDIR`、`PORT`、`CI`、`GIT_CONFIG_*`、`ARES1_*` 这类 Master 自己设置或另有用处的名字，也不能是 GitHub、GitLab 的令牌变量（`GH_TOKEN`、`GITLAB_TOKEN` 等），写了 `config.yaml` 校验不通过；`GITEA_TOKEN`、`FORGEJO_TOKEN` 或别的专门放这个令牌的名字都行。
- `account`：可选，令牌应当属于的账号。令牌属于谁，Master 就以谁的身份操作，这里选不了账号，只是告诉 Master 它是谁：写了就把这个账号当作 Master 自己的（受信任，它写的隐藏标记算 Master 的）；不写时 Master 第一次需要时问 Gitea 令牌属于哪个账号（`GET /user`）。一般不用写。
- `poll_minutes`：多久检查一次 Gitea，默认 5，可以写小数。Gitea 有自己的定时器，和 `github.poll_minutes`、`gitlab.poll_minutes` 互不影响；Gitea 仓库失败后的重做等待（见「Run 失败后自动重做」）和自动侦察的退避都按它算。
- `repos`：键是看板「仓库」页登记的仓库名，必须和那里的一模一样；写在这里但没登记的仓库什么都不做。每个仓库：
  - `issues_repo`：必填，仓库在 Gitea 上的 `owner/name`，也就是仓库链接 `<url>/` 后面那一段（`owner` 是用户名或组织名）。Master 不从本地仓库的 remote 推断。少了它或格式不对时 `config.yaml` 校验不通过；两段里有一段是 `.` 或 `..`（比如 `../x`、`./name`）也算格式不对。
  - `template`、`scout`、`auto_accept`、`auto_merge`、`daily_budget_usd`、`max_run_attempts`：含义、默认值和校验都和 `github.repos` 里的同名字段一样（几种来源用同一份格式定义）；模板也一样先在数据目录的 `workflows/` 里找，再在仓库自带的 `.ares1/workflows/` 里找。
  - `push`：默认 `false`。`true` 时合并后把目标分支推送到 Gitea（`deliver: pr` 时改为推送 Run 分支、开 PR），每轮检查时先从 Gitea 拉取目标分支，规则和 [「拉取 GitHub 上的新提交」](github.md#拉取-github-上的新提交) 一样（包括分叉时自动合并、交给 Run 合并）。`false` 时只合并到本地目标分支，也不拉取，issue 照样关闭并注明。
  - `deliver`：Run 的代码怎么交到 Gitea 上，和 GitHub 的 `deliver` 一样写 `push` 或 `pr`。`push`（默认）：合并阶段把 Run 合并进本地目标分支，`push: true` 时之后推送目标分支。`pr`：给目标分支受保护、只收 PR 的仓库用，不动本地目标分支，推送 Run 分支、开 PR，PR 在 Gitea 上合并后 Run 才完成，见下面的 [「通过 PR 交付」](#通过-pr-交付deliver-pr)；要求 `push: true`。GitLab 的 `mr` 在这里不认，写了 `config.yaml` 校验不通过。
  - `watch_ci`：默认 `false`。`true` 时目标分支在 Gitea 上的 CI（提交上的 commit status，Gitea Actions 的任务也在其中）失败也记为目标分支本身坏了（`phase` 为 `ci`），CI 在更新的提交上通过时记为修好，见下面的「目标分支在 Gitea 上的 CI」。要求 `push: true`，没开时不起作用，加载配置时给一条警告。

`config.yaml` 校验不通过时，整个文件不生效：Master 运行中改坏的，继续用上一份有效的配置，事件列表里记一条 `config.reload_failed`，看板「配置」页写明原因；启动时就不通过的，Master 打印原因后退出。某个仓库配置有误（比如模板不存在、侦察用的 Agent 或后备 Agent 不存在、没启用或 CLI 不能只读运行，或者写了 `deliver: pr` 却没有 `push: true`）时只停用这个仓库，看板「配置」页在 `config.yaml#gitea.repos.<仓库名>` 下写明原因，别的仓库照常工作。

### 一个仓库只能有一种需求来源

同一个仓库名只能写在 `github.repos`、`gitlab.repos`、`gitea.repos`、`backlog.repos` 中的一处，否则几边都会侦察、采纳，同一个需求可能做两遍。Master 按 github → gitlab → gitea → backlog 的顺序检查：第一处照常工作，后出现的那一处报配置错误、整个不生效，看板「配置」页在它的键下（比如 `config.yaml#gitea.repos.<仓库名>`）写明仓库同时写在哪两处、哪一侧照常工作，想换来源就把它从前一处删掉。手动侦察、看板显示的需求来源也都按第一处。

在看板「仓库」页的需求来源表单（或 API `PUT /api/repos/:id/source`，见 [「在看板上设置仓库的需求来源」](repo-setup.md#在看板上设置仓库的需求来源)）里换来源时，Master 先把仓库从其他几处删掉再写入选定的一处：换成 Gitea 时从 `github.repos`、`gitlab.repos`、`backlog.repos` 里删掉，从 Gitea 换成 GitHub、GitLab、本地提案池或「无」时从 `gitea.repos` 里删掉，不会出现重名。表单选 Gitea 时 `deliver` 可以选 `push` 或 `pr`（见下面的 [「通过 PR 交付」](#通过-pr-交付deliver-pr)），选 `pr` 时要同时开 `push`，API 也收这两个值。表单有 `watch_ci` 一项，和 GitHub、GitLab 的一样，要 `push` 才起作用（见下面的「目标分支在 Gitea 上的 CI」）。

### 令牌和权限

#### 令牌要哪些权限

Gitea 1.20 起（Forgejo 和 Codeberg 也一样）生成令牌时按类别选权限：

| 类别 | 选 | 用来 |
| --- | --- | --- |
| issue | 读写（`write:issue`） | 读 issue 和评论，建 issue（侦察提案、迭代、修复需求），改标签和正文，写评论（包括 PR 上的评论），关闭 issue，建和改仓库的 `ares1:*` 标签（Gitea 把标签算在 issue 这一类里） |
| repository | 读写（`write:repository`）；`push: false` 的仓库只读（`read:repository`）就够 | 查作者在仓库里的权限（判断受不受信任），`push: true` 时拉取和推送目标分支、读目标分支上的 commit status 和 Gitea Actions 任务的日志（见下面的「目标分支在 Gitea 上的 CI」）；`deliver: pr` 时推送 Run 分支，开 PR、读 PR 和它的评审、读 PR 头提交上的 commit status、关 PR |
| user | 只读（`read:user`） | 没写 `gitea.account` 时查令牌属于哪个账号；写了可以不选 |

更早版本的 Gitea 权限范围不是这样分的，选上能读写仓库和 issue、能读账号信息的范围即可。生成页面上有「仅公开」（public only）一类的选项时，仓库是私有的就别勾。开了 `watch_ci` 时，生成页面上 commit status 或 Actions 要是单独成一类，也给它们读权限，不然读不到 CI 或失败任务的日志。

#### 账号要哪些权限

令牌的权限不会超过它的账号在仓库里的权限，所以账号本身还要：

- **是这个仓库的管理员**（admin）：仓库所有者，或者以管理员身份加入的协作者；组织的仓库是组织的所有者，或者在对这个仓库有管理员权限的团队里。Gitea 只让仓库管理员查别人在仓库里的权限，Master 判断 issue 和评论的作者受不受信任靠的就是它（见下面的「受信任的作者」）；只有写权限的账号一读到别人写的 issue 或评论，这一轮就报错（HTTP 403）。
- **能推送目标分支**（`push: true`）：管理员本来就能推送；目标分支设了保护规则、只允许名单里的人推送时，要把这个账号加进「推送白名单」。Master 不强制推送目标分支。
- **能推送 Run 分支、开 PR 和评论**（`deliver: pr`）：Master 不推送目标分支，目标分支可以只允许通过 PR 合并；它推送 `ares1/` 开头的 Run 分支（强制推送）、开 PR、在 PR 上评论和关闭 PR，管理员都能做。Run 分支要强制推送，所以别让分支保护规则管到 `ares1/` 开头的分支。
- **能看仓库的 Actions**（开了 `watch_ci`、想在修复需求里附上失败任务的日志时）：管理员本来就能看；仓库关了 Actions 时读不到日志，只附检查的链接。

推送被拒、令牌无效或没有权限时，处理见下面的「出错时」。

#### 把令牌交给 Master

Master 从自己进程的环境变量里读令牌，所以要在启动 Master 的那个环境里设好这个变量：

- **手动启动**：在同一个终端里先设变量再启动，比如 `export GITEA_TOKEN=<令牌>` 后运行 `node dist/cli.js --home ~/.ares1`（或 `npm start`）。别把令牌直接写在命令行参数里，本机其他用户用 `ps` 看得到。
- **保活脚本**（见 [「保活」](upgrade.md#保活)）：保活脚本启动的 Master 继承定时任务的环境，所以变量要写进定时任务的配置：
  - macOS 的 launchd：在 plist 的 `EnvironmentVariables` 里和 `PATH` 并列加一项 `<key>GITEA_TOKEN</key><string>令牌</string>`，然后 `chmod 600` 这个 plist，再 `launchctl bootout` 后重新 `bootstrap` 让它生效。
  - Linux 的 systemd timer：把 `GITEA_TOKEN=令牌` 写进一个只有自己能读的文件（比如 `~/.config/ares1/gitea.env`，`chmod 600`），在 service 单元的 `[Service]` 里加一行 `EnvironmentFile=%h/.config/ares1/gitea.env`，再 `systemctl --user daemon-reload`。
  - cron：在 crontab 里 `PATH=…` 那一行下面加一行 `GITEA_TOKEN=令牌`。
- **自动升级**：升级脚本由 Master 自己启动，继承 Master 的环境，重启后的新 Master 照样有这个变量，不用另外设置。

换令牌：改好上面的环境，然后让 Master 用新环境重新启动。用保活脚本时先 `kill <Master 的 pid>`（SIGTERM，Master 正常退出），最多一分钟后保活脚本用新的环境把它拉起来。只改 `gitea.token_env` 指向环境里另一个已经设好的变量时，不用重启。

Master 读写 issue 时令牌只放在请求头（`Authorization: token …`）里。推送和拉取是 Master 自己运行的 git，令牌经 git 的环境变量配置（`GIT_CONFIG_COUNT`、`GIT_CONFIG_KEY_<n>`、`GIT_CONFIG_VALUE_<n>`）作为请求头交给 git，只对这个仓库的地址生效，不进命令行参数、remote 地址和任何配置文件；git 配置里的凭据助手这时不用，也不会停下来要密码。Master 记下或显示的错误信息里，令牌的值一律换成 `***`。

#### 受信任的作者

Gitea 没有 GitHub 的 `authorAssociation`，Master 按作者对这个仓库的权限判断：

- 受信任：仓库所有者（`issues_repo` 的 `owner` 就是这个账号时），对仓库有写（write）或管理员（admin）权限的人（直接加的协作者、组织团队给的都算），以及 Master 自己用的账号（`gitea.account`，没写时是令牌所属的账号）。他们本来就能改这个仓库。
- 不受信任：只有读权限的人，不是协作者的人，账号已经删掉的（Gitea 显示为 Ghost），以及 Gitea 上查不到的账号。

权限查一次记 5 分钟，所以改了协作者或团队后几分钟内生效。查权限出错（403、网络不通等）不会当成「不受信任」，而是这一轮报错、下一轮再试。其余规则和 [「只信任仓库成员写的内容」](github.md#只信任仓库成员写的内容) 一样：不受信任的人写的评论不进提示词，他们写的 `/ares1` 命令不执行；他们开的 issue 加上 `ares1:ready` 后照常建 Run，但 Run 一建好就停在「issue 作者不是仓库成员，等你确认需求」（`untrusted_issue`），issue 打上 `ares1:needs-you`，等你在 Run 详情页读过目标、点「确认并开始」，或者由受信任的人在 issue 下回复 `/ares1 confirm`。

#### Agent 拿不到令牌

Agent（编码、评审、验收、需求评估、侦察）和准备命令、检查命令、服务启动命令的环境里没有 `GITEA_TOKEN`、`FORGEJO_TOKEN`，也没有 `gitea.token_env` 指定的变量，容器里和 `ares1-run` 里也没有；仓库登记的环境变量不能用这些名字（看板的表单拦下 `GITEA_TOKEN`、`FORGEJO_TOKEN`，`token_env` 指定的别的名字由 Master 保存时拒绝）。Agent 用不着 Gitea 的凭据：读 issue、发评论、推送都是 Master 自己做的。细节和剩下的边界见 [「Agent 拿不到 GitHub 和 GitLab 凭据」](github.md#agent-拿不到-github-和-gitlab-凭据)，仓库变量的保留名见 [「仓库的环境变量」](repo-env.md#仓库的环境变量)。

### 通过 PR 交付（`deliver: pr`）

目标分支受保护、只收 PR 的仓库，把 `gitea.repos.<仓库名>.deliver` 设成 `pr`。用的是和 GitHub 的 `deliver: pr` 同一份代码（见「接入 GitHub」里 `deliver: pr` 的说明），Run 的状态（`pr_open`）、事件、Run 数据里的 `pr` 和去重、重启后接着跟踪这些规则都一样。下面写 Gitea 上具体怎么做：

- **配置**：`pr` 要求 `push: true`（推送 Run 分支、PR 合并后拉取目标分支都靠它），不满足时这个仓库停用，看板「配置」页在 `config.yaml#gitea.repos.<仓库名>` 下写明「deliver: pr 要求 push: true」；这期间它的 Run 检查通过后也不在本地合并，停在合并阶段等配置改好。`GET /api/gitea` 里每个仓库的 `deliver` 是这个设置。令牌和账号要的权限见上面的「令牌和权限」：能推送 Run 分支、开 PR、在 PR 上评论和关闭 PR。
- **`auto_merge` 管的是开 PR 前的审批**：合并阶段的审批在这个阶段一开始、开 PR 之前。`auto_merge: false`（默认）时 Run 走到合并阶段先等人批准（在看板上，或在 issue 下回复 `/ares1 approve`），批准后才推送 Run 分支、开 PR；`auto_merge: true` 时不等审批，直接开 PR。两种情况下 PR 都不会自己合并，要人在 Gitea 上评审、点合并，Master 只在合并后接着走。
- **开 PR**：合并阶段照常先把目标分支的新提交合进 Run 分支、跑检查，但不动本地目标分支：记 `merge.pr_pending`，Run 进入「等 PR 合并」（状态是 `blocked`，`blocked.kind` 为 `pr_open`，不占执行名额，不发通知，不能在看板上重试）。随后 Master 把 Run 分支强制推送到 `issues_repo` 这个仓库（只推 `ares1/` 开头的 Run 分支，和推送目标分支一样走 `url` 的地址加令牌），再开一个从 Run 分支合并到目标分支的 PR；Master 不推送目标分支。这个分支上已经有开着、合并到目标分支的 PR 时直接用它，不开第二个；只认分支在这个仓库里的 PR，fork 里同名分支开的不算。PR 的标题是目标的第一行，正文是 Run 摘要；从 issue 来的 Run 在正文末尾写 `Closes #N`（issue 在别的仓库时写 `Closes owner/name#N`）。开好后记 `github.pr_opened`，issue 上发一条带 PR 链接的评论（「已开 PR #N」），标签换成 `ares1:needs-you`。推送或开 PR 失败时记 `github.error`（数据带 `platform: 'gitea'`），Run 保持原样，下一轮再试。Gitea 上 PR 和 issue 共用一套编号，所以 PR 的 `#N` 不会和 issue 的重复。
- **等着**：PR 等人评审、等人点合并时，Run 一直等，不算卡住。
- **合并后**：PR 在 Gitea 上合并了（合并提交、变基、squash、快进都算），Master 先把本地目标分支快进到 Gitea 上的提交（记 `github.pulled`），再记 `github.pr_merged` 和 `merge.done`，合并阶段通过，Run 完成，工作目录和分支随之删除；issue 上评论「PR #N 已合并到 `<目标分支>`」。issue 多半已经被 PR 正文里的 `Closes #N` 关掉，还开着时 Master 自己按完成关闭它（不加 `ares1:not-planned`）。本地目标分支暂时快进不了时（检出的地方有未提交的改动等），Run 接着等，下一轮再试。
- **没合并就被关掉**：Run 结束为失败，记 `github.pr_closed`，按「Run 失败了」通知；从 issue 来的按「Run 失败后自动重做」处理，重做的 Run 用自己的分支开新的 PR，被关掉的 PR 保持关闭。
- **返工**：PR 还开着时，Master 每轮检查（Run 状态变化后的同步也会）向 Gitea 查一遍 PR，只看 PR 当前的 head 提交，而且它要是 Run 推送上去的那个。下面三种情况任何一种出现，Run 就带着反馈回到合并阶段 `on_fail` 指向的阶段（默认是编码），和别的回退一样计入 `max_loops`，用完后按 `on_exhausted` 处理；几种同时出现时只返工一次，反馈里都写上；同一个 head 上的同一类问题只返工一次：
  - 要求修改：Gitea 不给 PR 的评审结论，Master 自己算：每个评审人只看他最新一条表明态度的评审，批准（APPROVED）或要求修改（REQUEST_CHANGES）；只写评论的（COMMENT）、还没提交的（PENDING）、被驳回（dismissed）的不算态度，请人评审还没评的不算评审。受信任的评审人（见上面的「受信任的作者」：仓库所有者、对仓库有写或管理员权限的人、Master 自己用的账号）最新的态度是要求修改，而且这条评审是在当前 head 上提交的，就返工。反馈里有这些评审的正文，以及受信任的人在当前 head 上写的行内评论（`文件:行` 和内容）；还没提交的和被驳回的评审下的行内评论不读，也不进反馈。行内评论从最新的评审往前读，读够最新的 100 条就停，Gitea 说没有行内评论的评审不去读。评审人之后批准了，或者他的评审被驳回了，就不再触发。
  - CI 没通过：PR 的 head 提交上的 commit status（`GET /api/v1/repos/<owner>/<name>/commits/<提交>/status`，Gitea Actions 的任务和外部 CI 报上来的都算）全部结束，并且至少一个失败。哪些状态算失败、通过、还在跑，检查的名称和链接，都和「目标分支在 Gitea 上的 CI」里说的一样（见下面）。还有检查在跑时等下一轮再看；没有 commit status（仓库没配 CI）时不触发。反馈里有每个失败检查的名称和链接，`github.pr_rework` 的 `checks` 是它们的名称和链接。
  - 和目标分支冲突：Gitea 说 PR 不能合并（`mergeable` 为 `false`）时算冲突。有冲突、回到的又是 Agent 阶段时，那一轮先合并目标分支、解决冲突。
  - 不受信任的人（只有读权限的人、不是协作者的人等）要求修改不触发返工，他们写的评审正文和行内评论都不进提示词，只记一条 `github.pr_review_ignored`，`association` 是他对仓库的权限名（比如 `READ`，没有权限时是 `NONE`）；同一个 head 上同一个人只记一次。
  - 返工时合并阶段这一轮记为没通过（加一条 `merge` 检查，写明「PR #N 需要返工」和原因），记 `github.pr_rework`，issue 上评论「PR #N 需要返工：原因」，说明改好后推送到同一个 PR；Run 回到队列后，issue 的标签由 `ares1:needs-you` 换回 `ares1:running`。返工不发通知，回退用完后停下来等人或失败时照常通知。
- **冲突判断的限制**：Gitea 还在检查 PR 有没有冲突（或者检查出错）时，`mergeable` 也是 `false`，和真有冲突分不开。所以 PR 刚开或者目标分支刚动过、Gitea 还没检查完时，Master 可能把它当成冲突返工一次：Run 回去合并目标分支，没有冲突要解决，再推送上来，多用一次 `max_loops`；同一个 head 上冲突只返工一次。标题以 `WIP:` 或 `[WIP]` 开头（不分大小写）的 PR 是 Gitea 的「进行中」，Gitea 也报不能合并，Master 当作不知道，不按冲突返工。
- **推送到同一个 PR**：返工期间 Run 的 `pr` 不变。Run 改完、再次走到合并阶段并等 PR 合并时，Master 把 Run 分支强制推送上去，同一个 PR 随之更新，不开第二个；记 `github.pr_updated`，issue 上评论「返工后的提交已推送到 PR #N」。人直接推到 Gitea 上 Run 分支的提交会被覆盖，要改请在 PR 上要求修改、让 Run 返工。返工期间 PR 被关掉或合并了的，Run 再次等 PR 合并时不推送，按 PR 的状态失败或完成。
- **Run 没做完就结束时**：记着 PR 的 Run 失败、被终止（在看板上终止，issue 被关掉，或 issue 的标题、正文改了而重新开始）或被需求评估放弃后，Master 在下一轮检查 Gitea 时（Run 状态变化后的同步也会）查这个 PR：还开着的，先在 PR 上留一条评论说明原因（Run 失败了、被终止了、issue 被关掉或改了，从 issue 来的 Run 失败时还说明重做时新的 Run 会开新的 PR；带 Master 评论的隐藏标记，用户主目录的路径换成 `~`），再把它关掉，记 `github.pr_closed_by_master`；已经合并或关掉的不动，记 `github.pr_found_closed`。这一步在每轮为新 Run 开 PR 之前，所以同一时刻一个 issue 只有一个开着的 PR。关 PR 或查 PR 失败时记 `github.error`，下一轮再试。不另发通知。
- **事件**：和 GitHub 的 PR 一样（`merge.pr_pending`、`github.pr_opened`、`github.pr_merged`、`github.pr_closed`、`github.pr_rework`、`github.pr_updated`、`github.pr_review_ignored`、`github.pr_closed_by_master`、`github.pr_found_closed`），`github.pr_*` 的数据里多一个 `platform: 'gitea'`，`number` 是 PR 在仓库里的编号，`url` 是 PR 的链接（`<url>/<owner>/<name>/pulls/<编号>`）。事件页、Run 详情页、issue 上的评论都写 PR 和 `#N`，平台写 Gitea。

### 和 GitHub 不一样的地方

- **没有命令行工具**：GitHub 靠 gh、GitLab 靠 glab 的登录，Gitea 靠 REST API 和环境变量里的令牌，本机不用装别的程序。推送和拉取走 `https://`（或 `url` 写的 `http://`）地址加令牌，不用 SSH 密钥，也不看本机仓库的 `origin` 指向哪里。
- **关成「不做」靠标签**：Gitea 关闭 issue 时不带原因，和 GitLab 一样用 `ares1:not-planned` 标签区分。Master 自己把 issue 关成不做时（多次失败后放弃、迭代被关掉时随之不做的子 issue、不再需要的修复需求等）先加上这个标签再关闭，以完成关闭时去掉它；读 issue 时有这个标签的算关成不做，没有的一律算完成。所以你不做某个提案时，先在 issue 右侧给它加上 `ares1:not-planned` 标签，写一条评论说明理由，再关闭。只关闭不加标签的提案，侦察会当成已经做完的需求；迭代的子 issue 只关闭不加标签，会被当作完成，依赖它的子 issue 随之开工。迭代 issue 本身被关掉，不管有没有这个标签，都算人关掉了迭代。
- **CI 是 commit status**：Gitea 没有 GitHub 的 check run，也没有 GitLab 的流水线接口，目标分支的 CI 读的是提交上的 commit status，Gitea Actions 的每个任务和外部 CI 报上来的都在里面；失败任务的日志能读到才附上，读不到不报错（见下面的「目标分支在 Gitea 上的 CI」）。`deliver: pr` 的 PR 上的 CI 也是这样读的，读的是 PR 头提交上的 commit status（见上面的 [「通过 PR 交付」](#通过-pr-交付deliver-pr)）。
- **链接和编号**：issue 的编号是它在仓库里的编号（链接里的那个），链接是 `<url>/<owner>/<name>/issues/<编号>`；评论、迭代计划里的 `#N` 照样指向同一个仓库里的 issue。看板上「新建 issue」打开 Gitea 的新建页面，不能预先填好标签，要你自己选上 `ares1:ready`；Gitea 的 issue 列表的链接只能按标签的 id 筛选，所以仓库卡片上没有「待审提案」链接，只有「全部 issue」，`ares1:proposal` 的要在 Gitea 上点标签筛出来。
- **事件和通知**：事件类型和 GitHub 的一样（`github.error`、`github.pushed`、`github.pulled`、`github.diverged` 等，以及 `scout.completed`、`issue.auto_accepted`、`iteration.*`），Gitea 仓库的事件数据里多一个 `platform: 'gitea'`。事件页、Run 详情页和通知都说 Gitea，比如「Gitea 访问失败」「没能拉取 Gitea 上的新提交」「目标分支在 Gitea 上的 CI 没通过」，「有提案等你决定」让你去 Gitea 上采纳或关闭；通知的种类不变。Gitea 访问失败和 GitHub、GitLab 的分开去重：各有各的「一串连续失败」（见 [「通知」](notify.md#通知)）。
- **侦察**：提示词里列的是 Gitea 上已有的 issue（被关成不做的按 `ares1:not-planned` 标签找），说的也是 Gitea issue；建出的提案 issue、迭代 issue 和 GitHub 上的格式相同。

### 出错时

令牌没设、失效或被撤销（HTTP 401），账号没有权限（403，比如不是仓库管理员时查不了别人的权限），推送被拒，网络不通，Gitea 返回了读不懂的内容时，记 `github.error`（数据带 `platform: 'gitea'`），通知「Gitea 访问失败」，看板「需求」页的 Gitea 一节写明错误，修好后下一轮自动重试。每个请求最多等 60 秒。错误信息里写明是哪个请求（比如 `Gitea API GET /repos/my-org/my-repo/issues?… 失败：HTTP 401: …`）、Gitea 回了什么，令牌的值换成 `***`。

### 目标分支坏了时的修复需求

和 GitHub 一样（见 [「目标分支坏了时的修复需求」](github.md#目标分支坏了时的修复需求)），目标分支本身坏了（记下 `repo.target_broken`）后，Master 在 `issues_repo` 这个仓库里开一条修复目标分支的 issue，交给 Agent 去修：什么时候建、同一次坏只建一条、标题和正文、打码、修复 Run 排在前面、修好后复查、被别的方式修好时关掉它（关成不做，加上 `ares1:not-planned`），都和 GitHub 上的一样。开了 `watch_ci` 的仓库，目标分支在 Gitea 上的 CI 失败也算坏了（`phase` 是 `ci`），这时标题是「修复目标分支：CI 在 <短提交号> 上失败（<检查名>）」，正文写明这是 Gitea 上跑的 CI 失败了、不是本机的哪条命令失败了，列出失败的检查、它们的结论（比如 `FAILURE`）、链接，以及读得到的 Gitea Actions 任务的日志末尾，其余和 GitHub 上 CI 坏了时的一样。不做就关闭，同时加上 `ares1:not-planned`（见上面的「和 GitHub 不一样的地方」）。`repo.target_repair_filed` 和 `repo.target_repair_closed` 的 `source` 是 `gitea`，另外多一个 `platform: 'gitea'`；`issue` 的 `number` 是仓库里的编号。

### 目标分支在 Gitea 上的 CI

和 GitHub 一样（见 [「目标分支在 GitHub 上的 CI」](github.md#目标分支在-github-上的-ci)），`push: true` 的仓库，Master 每轮检查都读一次目标分支在 Gitea 上的 CI，工作开关关着时也读：

- **读哪个提交**：这一轮从 `issues_repo` 这个仓库拉取时目标分支指向的提交，这一轮推送了的就是刚推送上去的提交；这一轮没有拉取也没有推送（有 Run 正在合并、拉取失败了、Gitea 上还没有这个分支）时不读。`push: false` 的仓库不读。
- **读哪些接口**：用令牌按页读这个提交的 commit status（`GET /api/v1/repos/<owner>/<name>/commits/<提交>/status`），Gitea 给的就是每个 context 最近的一条，Master 也只按每个 context 最近的一条算。Gitea Actions 的每个任务（job）都在提交上记一条 commit status，Woodpecker、Drone 这类外部 CI 报上来的也是，都算进来。检查的名称是 context（Gitea Actions 写成「<工作流> / <任务> (<事件>)」，没写 context 的是 `default`）；`failure`、`error` 算失败，`success`、`warning`、`skipped` 算通过，`pending`、`running` 算还在跑，Gitea 新加、Master 不认识的状态不算；结论记状态的大写写法，比如 `FAILURE`。链接是 status 的 `target_url`，Gitea Actions 给的是相对地址，Master 按 `gitea.url` 补成完整的地址。这个提交没有 commit status 时就是没有检查。
- **CI 坏了时附上日志**：开了 `watch_ci`、CI 读成失败要记成目标分支坏了时，Master 再读失败的 Gitea Actions 任务的日志末尾附进修复需求，因为修复 Run 的 Agent 拿不到令牌，自己读不了。只读链接指向这个仓库里 Gitea Actions 任务（`<url>/<owner>/<name>/actions/runs/<运行>/jobs/<任务>`）的检查：先读这个任务（`GET /api/v1/repos/<owner>/<name>/actions/jobs/<任务>`），确认它属于链接里的那次运行、跑的是这个提交、任务名和 context 里写的一样，再读它的日志（`…/actions/jobs/<任务>/logs`），去掉每行开头的时间，取末尾，取多少、几个检查怎么分和 GitHub 的一样。这两个接口是较新的 Gitea 才有的：较旧的 Gitea 在链接里写的是运行和任务的序号而不是 id，Forgejo 也未必有这两个接口。对不上、接口不存在（404）、没有权限或者读失败，都只是不附日志，不报错也不警告，修复需求里照样有检查的链接，日志到链接里去看。外部 CI 报上来的检查不读日志。
- **要什么权限**：见上面的「令牌和权限」：令牌能读这个仓库就能读 commit status，读日志还要账号能看仓库的 Actions。
- **汇总、记事件、打码、出错时、看板和 API**：和 GitHub 的一样。`repo.target_ci` 的数据里多一个 `platform: 'gitea'`，「事件」页说 Gitea；读不到时警告「没能读到 <仓库> 的目标分支在 Gitea 上的 CI」，不记 `github.error`，Gitea 一侧的这一轮检查照常。「仓库」页的卡片显示「目标分支的 CI」，`GET /api/repos` 的 `targetCi` 也给出 Gitea 仓库的。
- **`watch_ci`**：和 GitHub 的一样（见 [「目标分支在 GitHub 上的 CI」](github.md#目标分支在-github-上的-ci)里的 `watch_ci`）。`gitea.repos.<name>.watch_ci: true` 的仓库，CI 读成 `failed` 时还记为目标分支本身坏了（`repo.target_broken`，`phase` 为 `ci`，`platform` 为 `gitea`，`command` 是失败检查的名称，`outputTail` 是每个检查的结论和链接，以及读得到的日志末尾）：这个仓库排队的 Run 停下来等，通知「目标分支在 Gitea 上的 CI 没通过」，Master 在 `issues_repo` 里开一条修复 issue（见上面的「目标分支坏了时的修复需求」）；CI 在更新的头提交上读成 `passed` 时记为修好（`repo.target_fixed`），等着的 Run 接着做。同一个提交上重跑通过不算，`pending` 和没有检查时什么也不做。默认关着，免得 CI 偶发失败的仓库被卡住；要求 `push: true`，没开时不起作用，加载配置时给一条警告。在看板「仓库」页需求来源的「设置」表单里勾选，或者在 `config.yaml` 里开关。细节见 [「平台上的 CI 失败时」](runs.md#平台上的-ci-失败时)。没开 `watch_ci` 时只记 `repo.target_ci`，不改「目标分支本身坏了」的判定。

### 看板

- 「需求」页给 GitHub、GitLab 和 Gitea 各一节，Gitea 那一节的标题带上它的地址（`url` 去掉 `https://`，比如「Gitea（codeberg.org）」），概况里写着令牌从哪个环境变量读（写了 `gitea.account` 时还写着账号），有「立即检查」按钮和仓库卡片，仓库卡片的「交付方式」写明是推送还是 PR：`deliver: pr` 的仓库写 PR（推送 Run 的分支、开 PR，在 Gitea 上合并后 Run 完成），没开 `push` 时写明要配 `push: true`、这个仓库现在停用。「引导」页对 `deliver: pr` 的仓库同样写推送并开 PR。没配 `gitea` 时给出配置示例，其中有一行注释掉的 `deliver: pr`。
- 「仓库」页每个仓库写明需求来源：GitHub、GitLab 和它的 host、Gitea 和它的地址、本地提案池，或者未配置（不会建 Run）；Gitea 仓库的 `issues_repo` 链到 `<url>/<owner>/<name>/issues`。需求来源后面的「设置」表单可以选 Gitea：选中时表单读 `GET /api/gitea`，写明 Gitea 的地址和令牌从哪个环境变量读；`config.yaml` 还没有 `gitea` 一节时用提醒色写明要先写好 `gitea.url` 和 `gitea.token_env`，不能保存。表单有 `issues_repo`（必填）、`push`、`deliver`（`push` 或 `pr`，选 `pr` 时要开 `push`）、`watch_ci` 和各来源共有的设置。
- Run 详情页「来自 issue」链到 Gitea 返回的 issue 地址（就在 `url` 下面）。
- 「配置」页提到 `gitea.repos`，并列出无效、已停用的配置项，比如 `gitea.repos.<仓库名>`。
- 迭代页按平台显示，Gitea 的迭代链到 Gitea 上的迭代 issue，在 Gitea 上采纳、关闭。

### Gitea 的 API

- `GET /api/gitea`：Gitea 一侧的状态，格式和 `GET /api/github` 相同：`platform` 是 `gitea`，`host` 是 `gitea.url`（没有 `gitea` 一节时为 `null`），`enabled` 表示 `config.yaml` 有 `gitea` 一节，`account` 是 `gitea.account`（没写时为 `null`），`tokenEnv` 是 `gitea.token_env`（没有 `gitea` 一节时为 `null`；GitHub、GitLab 的都是 `null`），`pollMinutes` 是 `gitea.poll_minutes`，`lastPollAt`、`lastError` 是这一侧上一轮检查的时间和最近一次失败，`repos` 按 `gitea.repos` 的顺序列出每个仓库（`issuesRepo` 是 `issues_repo`，`deliver` 是 `push` 或 `pr`，其余字段和 `GET /api/github` 的一样）。
- `POST /api/gitea/poll`：马上检查一轮 Gitea，不等下一轮；返回检查后的状态，格式同上。
- `GET /api/config` 的 `repoSources` 里，Gitea 仓库是 `{ source: 'gitea', url, issuesRepo, settings }`，`url` 是 `gitea.url`，`settings` 的字段和 GitHub、GitLab 的一样（`push`、`deliver`、`watch_ci` 等）；同一个仓库名出现在多个来源时取第一个（github → gitlab → gitea → backlog）。
- `PUT /api/repos/:id/source` 的 `platform` 可以是 `gitea`：另有 `issues_repo`（必填，`owner/name`）、`push`、`deliver`（`push` 或 `pr`）、`watch_ci`，写进 `gitea.repos`；`config.yaml` 没有 `gitea` 一节时加载不通过，返回 400，文件不变。给 Gitea 仓库换成别的来源时 Master 把它从 `gitea.repos` 里删掉（见上面的「一个仓库只能有一种需求来源」）。
- `POST /api/scouts`：手动侦察，`gitea.repos` 里的仓库在 Gitea 上建 issue（见 [「本地提案池的 API」](local-backlog.md#本地提案池的-api)）。
- 从 Gitea issue 建的 Run，`issue` 里多一个 `platform: 'gitea'`，`repo` 是 `owner/name`；`deliver: pr` 的 Run，`pr` 是它的 PR（`{ number, url }`，`number` 是 PR 在仓库里的编号）。Gitea 的迭代 `source` 是 `gitea`（GitHub 的是 `github`，GitLab 的是 `gitlab`，本地提案池的是 `local`）。
