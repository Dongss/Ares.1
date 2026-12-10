# 通知：系统通知、webhook 和测试通知

[返回目录](../running.md)

## 通知

只在需要你做点什么时通知：Run 卡住或失败、等审批、提案等人决定、迭代受阻、侦察连续失败、Agent 连不上 API 超过 30 分钟（以及它恢复时）、Agent 额度用尽超过 30 分钟又有工作在等它（以及额度恢复时）、推送或升级失败、目标分支没能拉取 GitHub、GitLab、Gitea 或 git 远端上的新提交、目标分支本身坏了（以及修好时）、为它建的修复需求没被直接采纳而在等你采纳、Master 写东西的磁盘空间不足（以及恢复时）、同一个来源地址连续 5 次输错看板的访问令牌；Run 完成、侦察完成、迭代完成、拉取成功都不通知。通过 PR 交付（GitHub 的 `deliver: pr`）或 MR 交付（GitLab 的 `deliver: mr`）时，等 PR 或 MR 合并不通知（GitHub、GitLab 会通知评审者），PR 或 MR 上要求修改、CI 或流水线没过、冲突时 Run 回去返工也不通知（issue 上有评论），返工用完 `max_loops` 后按 `on_exhausted` 停下来或失败时照常通知，PR 或 MR 没合并就被关掉按「Run 失败了」通知；Run 没做完就结束后 Master 关掉还开着的 PR 或 MR 也不另发通知。

侦察失败（Agent 出错或超时、输出不符合约定、建临时工作目录失败等）时，事件列表里记一条 `scout.failed`（看板「事件」页能看到，标成红色），数据里有 `scoutId`、`repo`、`message`（错误信息）和 `streak`：这个仓库从最近一次侦察往回数连续失败的次数（包括这一次；自动和手动触发的都算）。额度用尽或被限流的、连不上 API 的（它们记的是 `scout.rate_limited`、`scout.unreachable`，不记 `scout.failed`）、被 Master 停止打断的、还在进行的侦察既不计数，也不打断计数，所以几个小时的网络故障不会让侦察报「连续失败」；正常结束的侦察（哪怕没找到需求）让计数从头开始。`streak` 正好到 3 时通知一次「侦察连续失败：<仓库名>」，正文是错误信息的第一行，点开是「需求」页；之后接着失败不再通知，直到有侦察正常结束、又连续失败 3 次。被 Master 停止打断的侦察也记 `scout.failed`，但不带 `streak`，不通知。

Agent 连不上它的 API（网络或地区被拒、连不上、连接中断、服务过载）时，Run 和侦察都原地等它恢复，不消耗次数，所以单次连不上不通知。按 Agent 算，从它第一次连不上起（Run 里的执行和侦察都算）持续了 30 分钟以上时，事件列表里记一条 `agent.unreachable`（看板「事件」页标成橙色，带着去「Agent」页的链接），并通知「Agent 连不上 API：<Agent>」，正文写明从什么时候开始连不上、Run 和侦察都在等它恢复，以及报错原文的第一行（最多 200 个字），点开是首页（首页最上面显示正在发生的故障，见「Agent 出错时」）。之后它第一次拿到 API 的回应时记一条 `agent.reachable`，并通知「Agent 又连上了 API：<Agent>」，正文写明从几点到几点、连不上了多久。每次故障只通知这一对；不到 30 分钟就恢复的不记也不通知。两条通知的种类都是 `unreachable`。故障怎么算见「Agent 出错时」。

Agent 额度用尽或被限流时，Run 和侦察都原地等到预计恢复的时间，不消耗次数，看板的「Agent」页和首页也写着，所以单次限流不通知。额度用尽按 Agent 算（Run 里的执行和侦察一起看，「从几点起」「预计几点恢复」的算法见 [Agent 出错时](agents.md#agent-出错时)），从它用尽起过了 30 分钟、而且这时还有工作正因为它停着时（30 分钟从它用尽和在等的工作里最早开始等的那个两者中较晚的算起：Agent 早就用尽、一直没有工作在等，比如之前只有手动侦察被限流，后来才有 Run 开始等它的，要等这个 Run 等满 30 分钟才通知，不会一开始等就通知；Run 从它的任务第一次被限流、或者 Agent 已知用尽而没有启动、开始排队等的那一刻算，自动侦察从连续被限流的那几次侦察里第一次结束时算），事件列表里记一条全局事件 `agent.quota_exhausted`（看板「事件」页标成橙色，带着去「Agent」页的链接），并通知「Agent <名字> 额度用尽，工作在等，预计 HH:mm 恢复」（时间是 Master 所在机器的本地时间，不是当天的带上日期），正文写明从什么时候起用尽、有几个 Run 和几个侦察在等它。数据里有 `agentId`、`since`（从几点起）、`until`（预计几点恢复）、`waitingRuns` 和 `waitingScouts`。「工作在等」指：排着队原地等这个 Agent 额度的 Run（看板上写着「额度用尽或被限流，预计 HH:mm 继续」的那些），加上自动侦察正在等它额度的仓库（最近一次侦察是这个 Agent 额度用尽，还没到再侦察的时间，而且这个仓库开着自动侦察；侦察配了后备 Agent（`scout.fallback_agents`）时，`scout.agent` 和后备 Agent 都额度用尽才算在等，这时算在等其中每一个）。一个 Run 或侦察都没有在等它时（比如 Run 按 `on_rate_limit: switch_agent` 换到额度还在的 Agent 接着做了，侦察换到后备 Agent 接着侦察了，等着的 Run 被暂停、终止了，仓库关了自动侦察，或者被限流的只是手动触发的侦察），工作没有因为它停下，不记也不通知；之后又有 Run 或侦察因为它停下来，再按同样的条件判断。这个 Agent 之后第一次有执行或侦察正常结束（`completed`）时，记一条 `agent.quota_restored`（数据里有 `agentId`、`since` 和 `restoredAt`，即那次执行或侦察结束的时间），并通知「Agent <名字> 额度已恢复」，正文写明从几点到几点、用尽了多久。只是到了预计恢复的时间、还没有执行或侦察用上额度，不算恢复。每次额度用尽只通知这一对：中间再被限流算同一次，不再通知；不到 30 分钟就恢复的，两条都不记。两条通知的种类都是 `quota`，配了 `dashboard_url` 时点开是「Agent」页。是否该记、记过没有每次都从执行、侦察的记录和这两种事件里推出来：Master 引擎在 Run 或侦察被限流时、到了「用尽（或开始等）起 30 分钟」时（自己定时）、以及启动时各查一次，重启后不会重复通知，停机期间满了 30 分钟的启动时补上。

迭代的一个子 issue 用完重做次数后以失败关闭，或者被人关成不做，又没有别的子 issue 替换它时，迭代进入「受阻」，事件列表里记一条 `iteration.blocked`（看板「事件」页能看到，标成橙色），数据里有 `repo`、`iterationId`、`issue`（迭代 issue）、`position` 和 `child`（是计划里的第几步、哪个子 issue）、`reason`（`failed` 是用完重做次数，`dropped` 是被人关掉），并通知「迭代受阻：<仓库名>」，点开是看板上这个迭代的页面（`#/iterations/<id>`）。每次进入受阻通知一次；那个子 issue 被重新打开、或者侦察换个做法补了一个子 issue 替换它之后，迭代回到进行中（`iteration.unblocked`），之后再受阻会再通知。

访问 GitHub 失败（读写 issue、推送目标分支、侦察时搜索 issue 等）时，事件列表里记一条 `github.error`（数据是 `{ message }`，错误信息），并通知「GitHub 访问失败」，正文是错误信息的第一行，点开是「需求」页。一轮轮询要对每个登记的仓库做好几步，每一步都可能失败，所以按「一串连续失败」去重：从第一次失败起，到有一轮轮询对 GitHub 的访问全部成功为止，同一个错误只记一条、只通知一次，哪怕几种错误轮流出现（比如两个仓库一个返回 404、一个返回 502）也是每种各一条，不会每轮都通知。有一轮访问全部成功后重新开始，之后同样的错误再出现会再记、再通知。错误信息里可能带每次都变的内容（比如请求 id），所以一串失败最多记 20 种不同的错误，超过后这串失败不再记新的 `github.error`。看板「需求」页上的「GitHub 调用失败」不去重，始终显示最近一次失败的时间和信息，有一轮访问全部成功后消失。

GitLab 仓库也一样：访问 GitLab 失败记的也是 `github.error`，数据里多一个 `platform: 'gitlab'`，通知的标题写「GitLab 访问失败」；GitLab 和 GitHub 各算各的「一串连续失败」，一边恢复不影响另一边的去重。下面说的拉取 GitHub 上的新提交，对 `push: true` 的 GitLab 仓库也一样，标题写「没能拉取 GitLab 上的新提交」。Gitea 仓库同样如此：数据里多一个 `platform: 'gitea'`，标题写「Gitea 访问失败」「没能拉取 Gitea 上的新提交」，Gitea 也有自己的「一串连续失败」（见 [「出错时」](gitea.md#出错时)）。

本地提案池里 `push: true` 的仓库（见「不用 GitHub 时」的「推送到 git 远端」）拉取或推送它的 git 远端失败时，记的也是 `github.error`，数据里多 `platform: 'git'`、远端名 `remoteName` 和仓库名 `repo`，通知的标题写「远端仓库访问失败：<仓库名>」，正文是错误信息的第一行。它不按上面的「一串连续失败」和错误信息去重，而是按仓库算：每次失败都记，同一个仓库连续失败时从第二次起带 `repeated: true`，不通知；有一轮连上了远端、又没有失败之后重新开始。目标分支因为检出的工作目录有未提交的改动没能快进（`github.pull_blocked`），或者和远端分叉了、Master 自己合并不了（`github.diverged`：交给合并 Run 时说已交给哪个 Run，没有 Run 时要你手动合并后推送，见「推送到 git 远端」的「分叉」）时，通知「没能拉取远端仓库上的新提交：<仓库名>」，同一种原因只通知一次，分叉的通知次数和 GitHub 仓库的一样（见「分叉时自动合并」）。

目标分支和 GitHub 上的分叉了、Master 没能自动合并（`github.diverged`），或者因为检出的工作目录有未提交的改动没能快进（`github.pull_blocked`）时，通知「没能拉取 GitHub 上的新提交：<仓库名>」，正文说明原因和要你做什么：自动合并有冲突（列出冲突的文件）或者合并后哪条命令没通过，已交给 Run <id> 处理（编码 Agent 合并两边，评审并合并后自动推送），点开是这个 Run；建不了 Run，或者这个 Run 被终止、失败了，要你手动合并；检查要用的程序找不到，装好后会自动再合并；或者要处理那些改动。除了交给 Run 的，点开都是「需求」页。同一次分叉里，交给同一个 Run、要你手动合并、同一种原因都只通知一次，细节见「拉取 GitHub 上的新提交」和「交给 Run 合并」。快进成功（`github.pulled`）、分叉后自动合并成功（`github.merged_remote`）、建了合并 Run（`github.diverged_run`，由同时记的 `github.diverged` 通知）和合并 Run 因为目标分支已经有那个提交而直接完成（`run.merge_remote_obsolete`）不通知。

Run 的准备命令或检查命令失败后，Master 在 Run 出发的基线提交上另建干净的工作目录重跑这条命令，同样失败时说明目标分支本身就坏了，事件列表里记一条全局事件 `repo.target_broken`（怎么复核、数据里有什么见 [目标分支本身坏了时](runs.md#目标分支本身坏了时)），并通知「目标分支坏了：<仓库名>」，正文写明哪个提交（短提交号）、准备命令还是检查命令、哪条命令，修好之前这个仓库的 Run 停下来等它修好（见 [Run 停下来等目标分支修好](runs.md#run-停下来等目标分支修好)），以及它输出里的一行：分两轮找，先找输出末尾最后一条说明哪里失败的行（写着 error、exception，比如 `AssertionError: …`、`error TS2345`，或者大写的 `FAIL`、`FAILED`，失败测试的 `✗`、`×`，npm 的 `ERR!`，`panic`），没有时再找最后一条只统计失败数的行（写着 failed、failure，比如测试汇总里的 `Test Files  1 failed (1)`），这样汇总行排在报错后面也不会顶掉更有用的那一行；都没有时取最后一行。去掉终端颜色，最多 200 个字；完整的输出末尾在「仓库」页上展开看。同一次坏只通知一次：修好之前，同一个仓库又有别的命令在基线上也失败，照样记一条 `repo.target_broken`，但带 `repeated: true`，不通知；同一条命令再失败不另记。之后目标分支前进到这条命令又通过的提交上，记一条 `repo.target_fixed`，并通知「目标分支又好了：<仓库名>」，正文写明从几点到几点（Master 所在机器的本地时间）、坏了多久（从这次坏最早记的那条 `repo.target_broken` 算起，中间带 `repeated: true` 的不重新计时）、在哪个提交上又通过了，以及几个等着它修好的 Run 自动接着做（`repo.target_fixed` 的 `waiting`：记下时这个仓库在排队等它修好的 Run 数，不算在等额度或 API 的、人已经放过去先试一次的；为 0 时写「没有 Run 在等它修好」，之前记的事件没有这个字段时不写数目）。两条通知的种类都是 `target`，点开是「仓库」页（`#/repos`），配了 `dashboard_url` 时 webhook 里带着它的直达链接。复核在基线上通过（是 Run 的改动弄坏的）或者判断不了的不通知；Run 记下 `run.waiting_target` 开始等时也不另外通知。「目标分支坏了」的正文还写明 Master 会建一条修复需求交给 Agent 去修，它的 Run 不用等、排在最前。

开了 `watch_ci` 的仓库因为平台上的 CI 没通过而坏的（`repo.target_broken` 的 `phase` 为 `ci`，见 [平台上的 CI 失败时](runs.md#平台上的-ci-失败时)），通知不按准备命令、检查命令写，免得人去本机跑命令：

- 标题是「目标分支在 GitHub 上的 CI 没通过：<仓库名>」，GitLab 的仓库写 GitLab（英文是「Target branch CI failed on GitHub: <仓库名>」）。平台取自事件的 `platform`；早先记的、没有这个字段的写「平台上的」（英文「on the code host」）。
- 正文第一句是「<仓库名> 的目标分支在 GitHub 上的 CI 没通过：<检查名>（提交 <短提交号>）。」，检查名是事件的 `command`。接着一句「去 GitHub 上看失败的检查：build（<链接>）、test（<链接>）。」，链接取自事件的 `checks`，只列 http、https 的，最多 5 个，多出来的写「还有 N 个」；没有这样的链接时不写这一句。链接在记事件时已经按仓库的环境变量和私密文件打码、把用户主目录换成 `~`，发到 webhook 前再过一遍同样的处理。然后写修好之前 Run 停下来等、Master 建修复需求，以及 GitHub 上的 CI 在目标分支更新的提交上通过后再通知你。不写输出里的一行，也不写「在干净的工作目录里重跑」。
- 「目标分支又好了」写成「GitHub 上的 CI 在新提交 <短提交号> 上通过了」，平台取自 `repo.target_fixed` 的 `platform`。
- 「修复目标分支的需求等你采纳」的标题不变，正文第一句同样写明「<仓库名> 的目标分支在 GitHub 上的 CI 没通过：<检查名>（提交 <短提交号>）。」，再列出检查的链接（取自 `repo.target_repair_filed` 的 `platform` 和 `checks`），然后是需求在哪、怎么采纳。

Master 随后按仓库的需求来源为这次坏建一条修复需求：GitHub、GitLab、Gitea 上是 issue，本地提案池里是提案（见 [GitHub](github.md#目标分支坏了时的修复需求)、[GitLab](gitlab.md#目标分支坏了时的修复需求)、[Gitea](gitea.md#目标分支坏了时的修复需求) 和 [本地提案池](local-backlog.md#目标分支坏了时的修复提案) 的相应小节），记一条 `repo.target_repair_filed`。仓库开了自动采纳、当天的自动花费也没用完时，它建好就直接采纳（事件的 `auto` 为 `true`），修复 Run 马上去修，没有要人做的事，不通知。没有直接采纳的（`auto` 为 `false`：仓库没开自动采纳，或者当天的自动花费用完了）通知一次「修复目标分支的需求等你采纳：<仓库名>」，种类也是 `target`，正文写明仓库的目标分支在哪个提交上、哪条准备命令或检查命令失败，需求在哪：GitHub、GitLab 或 Gitea 上的 issue 号和链接，要你给它加上 `ares1:ready` 标签采纳；本地提案池里的要你在看板「需求」页采纳；以及采纳后它的 Run 排在这个仓库其他 Run 前面、修好后等着的 Run 接着做。点开是「需求」页（`#/issues`），本地提案直接到「需求」页上的那条提案（`#/issues/proposals/<id>`，打开时滚到它并展开），配了 `dashboard_url` 时 webhook 的直达链接也一样。Master 重启后补记已经开着的修复 issue 时，没带 `ares1:auto` 的也按没直接采纳通知。之后自动采纳了它、或者人采纳了它都不另外通知。修复需求还没做完、目标分支就被别的方式修好时，Master 收掉它（记 `repo.target_repair_closed`），这时已经通知过「目标分支又好了」，不再另外通知；「事件」页能看到。

Master 定期查看它写东西的各个磁盘（数据目录、它下面的 `worktrees/` 和 `tmp/`、各个登记仓库所在的磁盘）还剩多少空间，剩余空间低于 2 GiB 时记一条全局事件 `master.disk_low`，回到 5 GiB 以上时记一条 `master.disk_ok`（怎么查、事件的数据见 [磁盘空间](install.md#磁盘空间)）。空间要靠人腾，所以两条都通知，种类都是 `disk`：

- 「磁盘空间不足：<路径>」：标题后面是这个磁盘的称呼（Master 第一个查看的、在它上面的路径，通常是数据目录）。正文写明这个磁盘只剩多少、总共多少、下限多少、回到多少以上才算恢复，这个磁盘上还有哪些被查看的路径，说明 Master 已经开始清理它自己留下的东西（遗留的工作目录和临时目录、原始日志，见 [磁盘空间](install.md#磁盘空间) 的「偏低时立刻清理」），再提示去清理 Master 管不到的东西：不用的 docker 镜像和容器（`docker system df` 看占了多少）、npm、pnpm、pip、Cargo 等包管理器的缓存、构建缓存和不用的大文件，或者给磁盘扩容。大小按 GiB 写，不到 1 GiB 时按 MiB 写。事件带着 `waitingRuns`（有几个 Run 在等它腾出空间）或 `freedBytes`（Master 的清理已经腾出多少）时，正文多写一句（带着 `freedBytes` 时写腾出了多少，代替「已经开始清理」那句）；现在在等磁盘空间的 Run 记在它们各自的 `run.waiting_disk` 上（排队的 Run 在记下 `master.disk_low` 之后才开始等，见 [Run](runs.md#磁盘空间偏低时) 的「磁盘空间偏低时」），Master 的立即清理也在记下 `master.disk_low` 之后才开始，所以 Master 记的事件不带这两个字段，正文也不写，不编数字。这条通知在记下偏低时就发，不等清理做完；清理腾出了足够的空间时，很快就会再收到「磁盘空间恢复了」。
- 「磁盘空间恢复了：<路径>」：正文写明从几点到几点（Master 所在机器的本地时间）、偏低了多久（`master.disk_ok` 的 `lowSince`，即那次 `master.disk_low` 的时间），现在剩多少、总共多少。早先记的、没有 `lowSince` 的只写现在剩多少。Master 不再查看一个偏低的磁盘（它上面的仓库都移除了）时记的那条 `master.disk_ok` 带 `retired: true`，不通知：磁盘上有没有空间并不知道，而且多半是人自己移除的仓库（见 [磁盘空间](install.md#磁盘空间) 的「不再查看的偏低磁盘」）。

每个磁盘分开算，每次偏低只通知这一对：偏低期间再查还是偏低、剩余空间在 2 GiB 和 5 GiB 之间来回都不另记事件，也就不再通知；Master 重启后按事件判断，不会把已经通知过的偏低再通知一次。点开是首页（`#/`），首页最上面列着空间不足的磁盘；配了 `dashboard_url` 时 webhook 里带着首页的直达链接。系统通知只在本机弹出，路径照原样写；webhook 发出去的标题和正文照常把用户目录下的路径换成 `~`（比如 `~/.ares1`）。

`listen` 不是回环地址、或者经过反向代理从别的机器访问看板时（见「人不在机器前：远程打开看板」），本机以外的登录和带 Bearer 令牌的请求输错访问令牌时，事件列表里记 `api.login_failed`：每串连续输错只记第 1 次和第 5 次，数据是 `{ address, failures }`：来源地址（经过本机的反向代理时是代理转发来的客户端地址）和它连续第几次输错，不带输入的令牌。单独一次输错多半是手误，不通知；同一个地址连续第 5 次输错时通知一次「看板登录连续输错：<地址>」，正文说之后每输错一次要等的时间翻倍，不是你自己的话在 Master 所在的机器上调用 `POST /api/session/rotate` 换令牌，旧令牌和所有登录随之失效。同一串连续输错只通知这一次，之后再输错不再通知；这个地址登录成功后（或者最后一次输错 24 小时后、Master 重启后）重新计数，再连续输错 5 次会再通知。所有地址合起来每小时最多记 60 条第 5 次的事件，超出的不记也不通知（见「人不在机器前：远程打开看板」的「输错令牌：限速、事件和通知」）。

通知有三条通道，用同一套规则（`src/notify/notice.ts`）：

- 浏览器：在看板顶栏打开「通知」，由浏览器发，要开着至少一个看板标签页（可以在后台）。
- 系统通知：Master 自己发，不用开着看板，但要人在这台机器前。在 `config.yaml` 里打开：

```yaml
notify:
  system: true
```

系统通知按 Master 运行的平台发送：

- macOS：通知中心，通过 `osascript` 发，不用另装东西。
- Linux：`notify-send`，需要装 libnotify（Debian、Ubuntu 上是 `libnotify-bin` 包，Fedora 上是 `libnotify`），Master 也要能连上桌面会话（D-Bus）。应用名、标题和正文作为参数直接传给 `notify-send`，不经过 shell。
- 其他平台（如 Windows）不支持。

在 macOS 和 Linux 上打开 `notify.system` 后，`/api/health` 的 `systemNotify` 为 `true`，看板不再重复发浏览器通知；在不支持的平台上它为 `false`，看板照常由浏览器发，不会因为打开了这个设置反而什么都收不到。系统通知发送失败（比如 Linux 上没装 `notify-send`，没有桌面会话，`osascript` 出错，或者命令 10 秒内没有响应被终止）不重试，不影响 Master。一串连续的失败只记第一次：在 Master 的输出里记一行原因（以 `[通知]` 开头，英文为 `[notify]`），同时在事件列表里记一条全局事件 `notify.system_failed`（看板「事件」页能看到，标成红色；见上面的「全局事件」），数据是 `{ command, reason }`：`command` 是发通知的命令（`osascript` 或 `notify-send`），`reason` 是一行原因，比如找不到命令、10 秒内无响应被终止、被信号终止，或者退出码加上命令错误输出的第一行；不写完整的命令行，免得把通知正文（Run 的目标）也记进去。Master 多由保活脚本在后台启动，没人看它的输出，人回到看板时在「事件」页就能看到系统通知坏了以及原因。之后连续的失败不再记；有一条通知发送成功后，下次再失败重新记一次。这条事件本身不发通知（不发系统通知、webhook，看板也不发浏览器通知），免得失败了再发、再失败。不支持的平台上不发系统通知，也就不记这条事件。

自动升级脚本（`scripts/self-upgrade.sh`）在 Master 一个都没能启动时（找不到安装目录，回退后找不到能用的 node，或者回退后旧版本也没能启动）也发一条系统通知：有 `osascript` 就用它，否则有 `notify-send` 就用它，两个都没有就不发。这时 Master 不在运行，自己发不了 webhook，所以升级脚本和保活脚本（见「保活」）会自己把这条通知也发到配置的 webhook（见下面「webhook」里的「Master 停了、起不来时」）。这些脚本发的系统通知不受 `notify.system` 开关影响。

### webhook

第三条通道：Master 把通知 POST 到 `config.yaml` 里配置的地址，人不在这台机器前也能收到，适合 Master 跑在没有桌面的 Linux 服务器上，或者人离开了电脑。可以接 [ntfy](https://ntfy.sh)、Slack 的入站 webhook，或者你自己的服务：

```yaml
notify:
  webhook:
    url: https://ntfy.sh/<你的主题>     # 必填，只能是 http:// 或 https:// 开头的地址
    headers:                           # 可选：额外的请求头，比如鉴权；和默认的请求头同名时覆盖默认值
      Authorization: Bearer <你的 token>
    format: json                       # 可选：json（默认）/ text
```

- 不写 `webhook` 就不发，和以前一样。它和 `notify.system` 互不影响，配了就发，不需要打开 `system`；浏览器通知也照常可以开，不去重。
- 地址里不能带用户名和密码（`https://user:pass@...`），要鉴权就写在 `headers` 里（比如 `Authorization`），或者用服务自己的写法（比如 ntfy 地址后面的 `?auth=`）。请求头的值不能有换行。地址或请求头不合法时 `config.yaml` 无效，和其他配置错误一样处理。
- 每次有事件都读当前的配置，改了 `config.yaml` 保存后立即生效，不用重启。
- 发什么：和其他通道一样，只在需要人处理时发（见上面），Run 完成等不需要人处理的事件不发。每条通知 POST 一次。
- `format: json`（默认）：`Content-Type: application/json`，正文是

  ```json
  {
    "kind": "blocked",
    "title": "Run 卡住了：Agent 执行出错",
    "body": "Run 的需求的第一行",
    "text": "Run 卡住了：Agent 执行出错\nRun 的需求的第一行",
    "runId": "run_…",
    "about": "run",
    "eventType": "run.blocked",
    "at": "2026-11-23T08:00:00.000Z"
  }
  ```

  配了 `dashboard_url` 时还多一个 `url`（见下面的「直达链接」）。`kind` 是通知的种类（`approval`、`discussion`、`blocked`、`failed`、`proposals`、`iteration`、`scout`、`unreachable`、`quota`、`github`、`pull`、`target`、`disk`、`upgrade`、`login`；只由脚本在 Master 停了、起不来时发的 `master_down`，见下面；以及人在看板上点「发一条测试通知」时发的 `test`，见下面的「测试通知」），`title`、`body` 是通知的标题和正文（按 `language` 的语言），`text` 是「标题\n正文」，`runId` 是相关的 Run（没有时为 `null`），`about` 说明点开该去哪里（`run` 是 Run 详情页，`issues` 是「需求」页，`agents` 是「Agent」页，`repos` 是「仓库」页，`master` 没有特定页面），`eventType` 是引起通知的事件类型，`at` 是事件发生的时间。Slack 的入站 webhook 会显示 `text`、忽略其他字段，可以直接接。
- `format: text`：`Content-Type: text/plain; charset=utf-8`，正文就是「标题\n正文」，适合 ntfy 这类直接显示正文的服务。
- 直达链接：在 `config.yaml` 顶层写上 `dashboard_url`（人在别的设备上打开看板用的地址，比如经 SSH 隧道或反向代理访问时的地址），每条通知就带上直接打开相关页面的链接，人在手机上点一下就到了要处理的地方：

  ```yaml
  dashboard_url: https://ares.example.com   # 只能是 http:// 或 https:// 开头；不能带用户名和密码
  ```

  - 链接是 `dashboard_url` 后面接看板的页面：关于某个 Run 的（等审批、卡住、失败，交给合并 Run 的分叉）是 `#/runs/<id>`；迭代受阻是这个迭代的页面 `#/iterations/<id>`（事件里没有迭代 id 时是「需求」页）；提案等人决定（GitHub、GitLab、Gitea 和本地提案池的都是）、侦察连续失败、访问 GitHub、GitLab、Gitea 或 git 远端失败等是「需求」页 `#/issues`；Agent 额度用尽、工作在等和额度已恢复是「Agent」页 `#/agents`；目标分支坏了和又好了是「仓库」页 `#/repos`；其余的（升级失败、Agent 连不上 API、磁盘空间不足和恢复、看板登录连续输错、测试通知）是首页 `#/`。规则和浏览器通知点开去的页面是同一套（`src/notify/notice.ts` 的 `noticePath`）。
  - 地址末尾的 `/` 有没有都一样：`https://ares.example.com` 和 `https://ares.example.com/` 都得到 `https://ares.example.com/#/runs/<id>`。反向代理把看板放在某个路径下时写上路径（`https://example.com/ares1` 得到 `https://example.com/ares1/#/…`）；从浏览器地址栏复制来的地址带着 `#/…` 也没关系，会换成通知要去的页面。
  - `format: json` 时多一个 `url` 字段，值就是这个链接，`text` 末尾也多一行「看板：<链接>」（英文为 `Dashboard: <链接>`），只显示 `text` 的服务（Slack）也看得到；`format: text` 时正文末尾多这一行。
  - 链接在标题和正文打码、换 `~` 之后才接上：`dashboard_url` 不是密钥，不打码，也不把里面的路径换成 `~`，所以仓库变量的值碰巧出现在地址里也不会把链接打坏。地址里不能有用户名和密码（配置校验时拒绝）：本机以外的请求由 Master 自己用访问令牌鉴权（见「人不在机器前：远程打开看板」），反向代理也可以再加一层。
  - 不写 `dashboard_url` 时不带链接，请求体和以前完全一样。改了保存后随配置重新加载立即生效。它只是通知里链接用的地址，Master 不会因为它去监听别的地址：别的设备怎么连过来（Tailscale、SSH 隧道、反向代理，或者让 Master 也监听别的地址的 `listen`）见「人不在机器前：远程打开看板」，`dashboard_url` 填那里打开看板用的地址，比如 Tailscale 的 `http://100.x.y.z:4870`。
- 飞书、钉钉的机器人 webhook 要求固定的消息格式，不能直接接：要经过一层转发（自己的小服务把正文改成它们要的格式），或者先发到 ntfy 这类服务。
- 发出去的标题、正文和 `text` 都先把用户目录下的路径换成 `~`（和发到 GitHub 的文字一样，见「发到 GitHub 的文字不带用户目录」），不把系统用户名发给外部服务；仓库登记的环境变量的值和私密文件的内容换成 `***`：关于某个 Run 的通知按它所在仓库的，其他的按所有已登记仓库的（见「仓库的环境变量」和「仓库的私密文件」的「打码」）。
- `/api/health` 的 `webhookNotify` 只说明有没有配 webhook，不返回地址和请求头；看板的「说明」页和顶栏的通知开关会提一句已配置 webhook。
- 失败时：地址返回的不是 2xx（比如 500）、连不上或 10 秒内没有响应都算失败。不重试，不影响 Master。一串连续的失败只记第一次：在 Master 的输出里记一行原因（以 `[通知]` 开头，英文为 `[notify]`），同时在事件列表里记一条全局事件 `notify.webhook_failed`（看板「事件」页能看到，标成红色；见上面的「全局事件」），数据是 `{ reason, status }`：`reason` 是 HTTP 状态码或错误信息，`status` 是 HTTP 状态码（没有响应时为 `null`）。两处都不写地址和请求头，免得把里面的 token 记下来。之后连续的失败不再记；有一条通知发送成功后，下次再失败重新记一次（webhook 恢复后又坏掉，人回来时在「事件」页能看到）；改了 `notify.webhook.url`（配置重新加载后）再失败时也重新记一次。这条事件本身不发通知（不发系统通知，也不再发到 webhook），免得失败了再发、再失败。
- Master 停止时（SIGTERM、Ctrl-C、重启、交给自动升级）：不再发新的通知，但先等已经发出、还没收到响应的通知发完，最多等 10 秒（webhook 的超时），再关闭数据库退出。所以停止前一刻产生的通知（比如侦察完成时待人采纳的提案、Run 卡住、等待审批）不会因为 Master 退出而丢掉；这期间发送失败的，照常记 `notify.webhook_failed`。10 秒后还没发完的被中止，在 Master 的输出里记一行放弃了几条（以 `[通知]` 开头），不记 `notify.webhook_failed`：原因是 Master 自己在停止，不是 webhook 坏了，也不影响上面那一串失败的记录。没有在途的通知时不多等。自动升级脚本最多等旧 Master 退出两分钟，这 10 秒不会让升级超时。
- Master 停了、起不来时：这时 Master 自己发不了，由脚本发。保活脚本（见「保活」）在 Master 停了、它没能启动起来时，自动升级脚本在 Master 一个都没能启动时（见上面的系统通知），除了系统通知，也把同一条通知 POST 到 webhook。
  - 脚本不读 `config.yaml`，用的是 Master 写下的设置：Master 启动时、每次配置重新加载成功后，把 webhook 的地址、请求头（和上面一样，默认的 `Content-Type` 被同名的覆盖）和 `format` 写进数据目录的 `webhook.curl`（curl 能直接读的配置文件，先写临时文件再改名，脚本不会读到写了一半的）；去掉 `webhook` 后删掉这个文件，重新加载失败、沿用旧配置时不动它。所以脚本用的是最近一次运行的 Master 写下的设置：Master 一次都没运行过（没写过这个文件），或者停机期间才改了 `config.yaml`，都不会生效，要等 Master 再运行一次。
  - `webhook.curl` 里有地址和请求头，可能带 token，所以权限是 0600，只有你能读。Master 正常停止时不删它，脚本正是要在 Master 不在运行时用它。
  - 每条通知 POST 一次，用 `curl`（`-q -K webhook.curl`，最多等 10 秒），不需要 node 和 jq（这时可能正是 node 找不到）；没有这个文件或者没有 `curl` 就不发，其他照旧。`-q` 让 curl 不读你自己的 curl 配置（`~/.curlrc`，或者 `$CURL_HOME`、`$XDG_CONFIG_HOME` 下的），只用 Master 写下的设置：那里的代理、`--trace`、额外请求头之类的设置不会改变这次发送，也不会把地址和请求头写进跟踪文件。保活脚本和系统通知一样，同一次停转只发一次。
  - `format: json` 时字段和上面一样：`kind` 是 `master_down`，`title` 是通知标题（展示名），`body` 是系统通知里的那句话，`text` 是「标题\n正文」，`runId` 为 `null`，`about` 是 `master`，`eventType` 保活脚本是 `keepalive.alert`、升级脚本是 `upgrade.master_down`，`at` 是发送的时间（精确到秒，比如 `2026-11-23T08:00:00Z`）。`format: text` 时正文是「标题\n正文」。正文里以用户目录开头的路径同样换成 `~`。
  - 配了 `dashboard_url` 时，Master 把看板首页的链接（`<dashboard_url>/#/`）写进 `webhook.curl` 的注释行 `# ares1-dashboard-link: <链接>`（curl 跳过注释行），脚本读出来后和 Master 自己的通知一样附上：`format: json` 时多 `url` 字段，`text` 末尾多一行「看板：<链接>」（英文为 `Dashboard: <链接>`）；`format: text` 时正文末尾多这一行。链接在正文换 `~` 之后才接上，不受影响。没有这一行（没配 `dashboard_url`，或者文件是旧版 Master 写的）时请求和以前一样。
  - 失败时（不是 2xx、连不上或 10 秒内没有响应）不重试，不影响脚本的退出码，只在各自的日志里记一行（保活脚本在 `keepalive.log`，升级脚本在 `upgrade.log`），只写 curl 的退出码（比如 7 是连不上，22 是返回了错误状态码，28 是超时），不写地址和请求头。

### 测试通知

配好 `notify.system` 或 `notify.webhook` 后，不用等到真有 Run 卡住才知道通道通不通：在看板「说明」页的「会在什么时候通知你」一节点「发一条测试通知」，Master 立即按当前的配置（改了 `config.yaml` 保存后不用重启）向打开的每条通道各发一条，等结果都回来（webhook 最多等 10 秒）再在按钮旁逐条显示：

- 系统通知：在 macOS、Linux 上打开了 `notify.system` 时发，标题是「测试通知」，正文是「这是一条测试通知，收到说明通知通道可用。」（按 `language` 的语言）。命令正常结束显示「已交给系统显示」：这不保证一定弹出来了，勿扰、专注模式或者没允许通知都可能拦下，没看到要去检查系统的通知设置。命令失败时显示原因，写法和 `notify.system_failed` 的原因一样，比如 Linux 上没装 `notify-send`、命令的退出码加上它错误输出的第一行、10 秒内无响应被终止；不显示完整的命令行。没打开时显示「没有打开」，Master 所在的平台不支持（比如 Windows）时显示「不支持」，都不执行任何命令。
- webhook：配了 `notify.webhook` 时 POST 一条，格式和真实的通知一样（`format: json` 时 `kind` 是 `test`，`eventType` 是 `notify.test`，`runId` 为 `null`，`about` 是 `master`，`at` 是发送的时间；`format: text` 时正文是「标题\n正文」；配了 `dashboard_url` 时带上看板首页的链接，见「webhook」的「直达链接」），文字同样把用户目录换成 `~`。返回 2xx 时显示「对方已接收」和状态码；失败时显示 HTTP 状态码或错误原因（连不上、10 秒内没有响应等），不显示地址和请求头。没配时显示「没有配置」。

两条通道都没有（没打开 `notify.system` 或平台不支持，也没配 `notify.webhook`）时按钮不能点，旁边写明要先配哪个。浏览器通知不经过 Master，不在测试之列。

测试通知不是由事件引起的，不记任何事件。测试发送失败不记 `notify.webhook_failed` 或 `notify.system_failed`，也不在 Master 的输出里记一行，结果只返回给按钮；它也不影响真实通知的失败记录：测试失败后真实通知第一次失败照样记，测试成功也不结束真实通知连续失败的那一串。

对应的 API 是 `POST /api/notify/test`（不需要请求体），返回

```json
{
  "system": { "enabled": true, "supported": true, "ok": true, "reason": null },
  "webhook": { "enabled": true, "ok": false, "status": 500, "reason": "HTTP 500 Internal Server Error" }
}
```

`enabled` 说明这条通道这次有没有发（`system` 要打开了 `notify.system` 且平台支持，`webhook` 要配了 `notify.webhook`），`ok` 说明发成功了没有，`reason` 是失败的原因（按 Master 的 `language`，不含 webhook 的地址和请求头；成功或没发时为 `null`）；`system.supported` 说明 Master 所在的平台支不支持系统通知，`webhook.status` 是 webhook 返回的 HTTP 状态码（没有响应或没发时为 `null`）。
