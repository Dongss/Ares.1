# 安装和数据目录

[返回目录](../running.md)

## 安装和启动

需要 Node.js >= 24 和 git。要用的 Agent CLI（Claude Code 的 `claude`、`cursor-agent`、Codex CLI 的 `codex`）需要先装好并登录，各自的用法见下面的「Agent 用的 CLI」。Master 启动后，看板「Agent」页顶部的「本机的 CLI」一节显示它找没找到每个 CLI（见「本机装没装这些 CLI」）。

```bash
npm install
npm run build
node dist/cli.js      # 数据目录 ~/.ares1（或 $ARES1_HOME），端口 4870
```

启动后打开 <http://127.0.0.1:4870> 进入看板。`--home <目录>` 可以换数据目录，`--port <端口>` 可以换端口，`--listen <地址>` 可以换监听地址。Master 默认只监听 127.0.0.1，只有本机能访问；要从手机或别的电脑打开看板，见「人不在机器前：远程打开看板」：`config.yaml` 的 `listen` 填别的地址后，本机以外的请求要用访问令牌登录。

第一次启动时，Master 会在数据目录写入默认配置：`config.yaml`、`agents.yaml` 和 `workflows/self-dev.yaml`。`config.yaml` 的 `language` 会按系统语言写成 `zh` 或 `en`，它决定 issue 评论、通知和给 Agent 的提示词用哪种语言，也是看板的默认语言。看板顶栏可以单独切换语言，选择保存在浏览器里。

### HTTP API 挡住网页发来的请求

本机的请求不用登录（见「人不在机器前：远程打开看板」的「什么算本机请求」）。只监听 127.0.0.1 挡不住同一台机器上打开的网页：任何网页都能向 `http://127.0.0.1:4870` 发跨站请求，比如写一条马上开工的需求，让 Agent 照着网页给的文字改代码、跑命令；把自己的域名重新解析到 127.0.0.1（DNS 重绑定）的网页还能直接连上 Master。所以 Master 在所有路由之前、看登录之前检查每个请求（健康检查、登录、`/api/stream` 和看板的页面文件也在内）：

- **Host**：从本机直接来的请求（连接的对方是回环地址，又不带代理加的转发头），主机名只能是 `127.0.0.1`、`localhost` 或 `[::1]`（不分大小写，端口不限），否则返回 403，连登录也不行。所以在本机用别的名字（指向本机的域名、`/etc/hosts` 里给 127.0.0.1 起的名字、`0.0.0.0`）打开看板都不行，要用 `127.0.0.1` 或 `localhost`。从别的机器来的请求、经过本机的反向代理（带着转发头）来的请求，`Host` 是它们连过来用的地址，这里不检查，照常要登录。
- **Origin**：写请求（`POST`、`PUT`、`PATCH`、`DELETE`）带了 `Origin` 头时，它要么是本机回环地址上的 http 页面：`http://127.0.0.1`、`http://localhost` 或 `http://[::1]`，端口不限（Master 自己的端口、看板开发服务器的 4871 都行）；要么就是请求的 `Host` 指的地址，也就是从别的机器打开的看板，比如 `http://100.64.0.1:4870`，或反向代理的 `https://ares.example.com`（只比主机名和端口，不比 http 还是 https：代理对外是 https，转给 Master 的是 http）。别的都返回 403，登录了也一样，`Origin: null`（沙箱里的页面、本地文件）也是 403。不带 `Origin` 的请求（curl、脚本）照常放行。读请求不检查 `Origin`：别的网站读不到 Master 的应答，因为它不发 CORS 头。
- **Content-Type**：带请求体的写请求，`Content-Type` 必须是 `application/json`（可以带 `charset` 等参数），否则返回 415；没有请求体的写请求（比如 `curl -X POST http://127.0.0.1:4870/api/runs/<id>/approve`）不用写。浏览器跨站发 `text/plain` 或表单的请求不用先问服务器，所以这类请求体一律不读。

三种拒绝的应答和别的错误一样是 `{ "error": "…" }`，文字用 Master 的语言。看板（由 Master 提供，`npm run dev:web` 的开发服务器转发过来，或者从别的机器打开）、`scripts/keepalive.sh` 和 `scripts/self-upgrade.sh` 的健康检查都满足这些条件，不受影响。用脚本调用 API 时，带请求体的要加 `-H 'content-type: application/json'`。

## 数据目录

| 路径 | 内容 |
|---|---|
| `config.yaml` | 全局配置：语言、端口、监听地址（`listen`）、看板地址（`dashboard_url`，通知里的链接用）、同时执行几个 Run、GitHub、GitLab、本地提案池、通知、自动升级、防止机器睡眠（`keep_awake`） |
| `agents.yaml` | Agent 定义（CLI + 模型 + 运行参数） |
| `workflows/` | 流程模板（仓库也可以自带，见「仓库自带的流程模板」） |
| `data/ares1.db` | 运行状态（SQLite），升级迁移前自动备份成 `ares1.db.bak-v<版本>-<时间>`，只保留最近 5 份，更早的在迁移成功后自动删掉；旧版本遇到比自己新的库时恢复备份，较新的库改名成 `ares1.db.newer-v<版本>-<时间>` 留着（见「稳定副本和自动升级」） |
| `data/logs/` | 执行日志：`<Run id>/` 下每次 Agent 执行的原始输出（`<执行 id>.jsonl` 和 `.jsonl.stderr`）、看板展示用的精简事件（`.events.jsonl`）、检查命令的输出（`.verify.log`），以及 `setup.log`、`command-*.log`、`serve-*.log`（命令阶段、验收阶段起的服务的输出）、`merge-*.log`，以及本机上正在运行的服务的记录 `service-*.json`（服务停掉就删，见「起服务再跑命令（`serve: true`）」）；`scouts/` 下是侦察的原始输出；`trial-<仓库名>.log` 是仓库最近一次试运行的输出，命令和试的服务的都在里面（见「试运行准备命令和检查命令」）。原始输出在 Run 或侦察结束 30 天后自动删掉，其余一直保留（见下面「原始日志的保留期」） |
| `data/artifacts/` | 评审意见等产物 |
| `data/agent-gh-config/` | 给 Agent 用的空 gh 配置目录，每次用之前清空（见「Agent 拿不到 GitHub 和 GitLab 凭据」） |
| `data/agent-run/` | 登记了容器镜像的仓库，编码、评审、验收 Agent 运行期间，每个 Run 一个 `<Run id>/`，放 `ares1-run`、它的 env-file 和它起容器前留下的标记文件 `used`，Agent 结束就删（见「运行环境（容器镜像）」的「Agent 用 ares1-run 在容器里运行命令」） |
| `worktrees/` | 每个 Run 的工作目录；`scouts/` 下是侦察的临时工作目录，`trial-<仓库 id>-<随机串>` 是试运行的临时工作目录，用完就删 |
| `data/master-running.json` | Master 运行时的标记，正常停止时删掉（见「保活」） |
| `data/self-upgrade.sh`、`data/find-node.sh`、`data/webhook.sh` | 自动升级时从安装目录复制过来的升级脚本、找 node 的脚本和发 webhook 通知的脚本（见「稳定副本和自动升级」） |
| `master.out`、`upgrade.log`、`keepalive.log` | 后台运行时的输出、自动升级的日志、保活脚本的日志 |
| `webhook.curl` | 配置了 `notify.webhook` 时，Master 留给保活脚本和升级脚本的 webhook 设置（配了 `dashboard_url` 时还有看板首页的链接），权限 0600（见「通知」的「webhook」） |
| `secrets/` | 各仓库登记的环境变量和私密文件，每个仓库一个 `<仓库 id>.json`（变量）和一个 `<仓库 id>.files.json`（私密文件）（见「登记仓库」的「仓库的环境变量」和「仓库的私密文件」）；还有访问令牌 `api-token`，本机以外的请求用它登录看板和 API，`listen` 不是回环地址时启动生成，或者本机调用换令牌时生成（见「人不在机器前：远程打开看板」）。目录权限 0700、文件权限 0600 |

配置文件改动后会自动重新加载，仓库自带的模板跟着目标分支重新加载。改端口、监听地址（`listen`）或 CLI 路径（`bins`）需要重启 Master。

### 原始日志的保留期

Agent CLI 的原始输出（stream-json）带着工具调用的完整结果：读到的文件内容、测试输出等等，Master 一直运转就会一直变大。看板展示 Agent 输出用的是另存的精简事件（`.events.jsonl`），原始输出只用于下载排查，所以 Master 只保留 30 天：

- Master 启动时清理一次，之后每天一次。
- Run 结束（完成、失败、取消或评估后不做）超过 30 天，删掉它每次 Agent 执行的原始输出 `<执行 id>.jsonl` 和 `<执行 id>.jsonl.stderr`。执行中、排队、等审批、卡住、暂停的 Run 不论多旧都不碰；失败后等着重做的 Run 也不碰。时间按 Run 的结束时间算，没有结束时间的不碰。
- 侦察结束超过 30 天，删掉它的 `scouts/<侦察 id>.jsonl` 和 `.stderr`。正在进行的侦察不碰。
- 一直保留：`.events.jsonl`（看板上照常能看历史 Run 的 Agent 输出）、`.verify.log`、`setup.log`、`command-*.log`、`serve-*.log`、`merge-*.log` 和 `data/artifacts/` 里的产物，以及数据库里的全部记录（统计、侦察提示词都不受影响）。Master 按数据库里每次执行记下的路径逐个删除，不按目录或通配符删。
- 有文件被删掉时，事件列表里记一条全局事件 `logs.pruned`（看板「事件」页能看到，写明删了几个文件、多大、涉及几个 Run 和几次侦察；见下面的「全局事件」），数据是 `{ runs, scouts, files, bytes }`：涉及的 Run 数、侦察数、删掉的文件数和它们删除前的总字节数。什么都没删时不记，所以重复清理不会重复记事件。文件已经不在不算错误；删不掉的文件在 Master 的输出（`master.out`）里记一行原因（每个文件只记一次），不影响别的文件，下一轮再试。
- 原始输出被删掉后，Run 详情页每次执行下面的「原始日志」「下载」换成「原始日志已超过保留期（Run 结束 30 天后）被删除」，Agent 输出照常从事件展示。API `GET /api/attempts/:id/log` 这时返回 404，数据是 `{ "error": "…", "pruned": true }`；原始输出因为别的原因不在时也是 404，但 `pruned` 为 `false`。

### 全局事件

Master 把不属于任何 Run 的事记成全局事件（事件的 Run 为空）：上一个 Master 异常退出（`master.restarted`）、清理原始日志（`logs.pruned`）、结束上一个 Master 留下的服务进程组而它的 Run 已经不在（`service.leftover_killed`，Run 还在时记在 Run 上，见「起服务再跑命令（`serve: true`）」）、恢复数据库备份（`store.backup_restored`）、node 不见了（`master.node_missing`）、这台机器上没法阻止睡眠（`master.keep_awake_unavailable`，见「防止机器睡眠」）、机器睡眠了一段时间（`master.slept`，见「记录机器睡眠」）、打开或关闭工作开关（`master.working`）、配置重新加载（`config.reloaded`、`config.reload_failed`）、通过 API 新增、修改、删除 Agent（`agents.changed`，数据是 `{ agent, action }`，见「用 API 新增、修改、停用、删除 Agent」）、试跑 Agent（`agent.trialed`，数据是 `{ agent, ok, kind, costUsd, durationMs }`，不发通知，见「试跑 Agent」）、访问 GitHub 出错（`github.error`，同一串连续失败里同一个错误只记一次，见「通知」）、webhook 通知发送失败（`notify.webhook_failed`）、系统通知发送失败（`notify.system_failed`）、推送目标分支（`github.pushed`）、从 GitHub 拉取目标分支（`github.pulled`、`github.merged_remote`、`github.diverged`、`github.diverged_run`、`github.pull_blocked`，见「拉取 GitHub 上的新提交」；GitLab 的和本地提案池仓库的 git 远端的也记这些类型，数据里分别带 `platform: 'gitlab'` 和 `platform: 'git'`，见「推送到 git 远端」）、自动采纳提案（`issue.auto_accepted`）、人写需求、人修改本地提案、本地提案的采纳、拒绝、失败后的重做和重新开始（`proposal.created`、`proposal.edited`、`proposal.auto_accepted`、`proposal.accepted`、`proposal.rejected`、`proposal.redo_scheduled`、`proposal.redone`、`proposal.failed`、`proposal.restarted`，见「不用 GitHub 时」）、迭代（`iteration.auto_accepted`、`iteration.accepted`、`iteration.child_status`、`iteration.blocked`、`iteration.unblocked`、`iteration.adjusted`、`iteration.completed`、`iteration.cancelled`，见「迭代」）、侦察（`scout.started`、`scout.completed`、`scout.failed`、`scout.rate_limited`、`scout.unreachable`、`scout.update_dropped`）、Agent 连不上 API 超过 30 分钟和恢复（`agent.unreachable`、`agent.reachable`，见「Agent 出错时」）、本机以外的登录或 Bearer 令牌输错了访问令牌（`api.login_failed`，数据是 `{ address, failures }`：来源地址和它连续第几次输错，不带输入的令牌；每串连续输错只记第 1 次和第 5 次，见「人不在机器前：远程打开看板」）和升级（`upgrade.started`、`upgrade.done`、`upgrade.failed`）。这篇文档里说「事件列表里记一条」这些事件的地方，都指这里。

Master 大部分时间没人看着，人回来时在看板的「事件」页查这段时间发生过什么：

- 最新的在前，每页 200 条，底部「加载更早的」往前翻；有新的全局事件时自动刷新。
- 每条有时间、类型和一句说明：比如删了几个原始日志、多大，上一个 Master 的 pid 和启动时间，恢复了哪个备份、较新的库移到了哪里，机器从几点睡到几点。出错的（`github.error`、`notify.webhook_failed`、`notify.system_failed`、`config.reload_failed`、`upgrade.failed`、`scout.failed`，以及多次失败后放弃的本地提案 `proposal.failed`）标成红色，值得留意的（`master.restarted`、`master.node_missing`、`master.keep_awake_unavailable`、`store.backup_restored`、`github.diverged`、`github.pull_blocked`、`iteration.blocked`、`scout.update_dropped`、`agent.unreachable`，有无效配置项的 `config.reloaded`）标成橙色；`api.login_failed` 连续第 1 次的标成橙色，第 5 次的标成红色（和发通知的次数一样）；其余的（包括建了合并 Run 的 `github.diverged_run`：要留意的分叉由同时记的 `github.diverged` 标出）不标颜色。分叉交给 Run 处理时，`github.diverged` 的说明写「已交给 Run <id> 处理」，不再要你手动合并。升级失败带着脚本输出末尾时可以展开看。鼠标悬停在说明上能看到原始数据。
- 迭代的事件带着去这个迭代的页面（`#/iterations/<id>`）的链接；侦察、自动采纳和拒绝本地提案的事件带着去「需求」页的链接；交给 Run 的 `github.diverged` 和 `github.diverged_run`，以及采纳本地提案建出了 Run 的 `proposal.accepted`、`proposal.auto_accepted`，重做本地提案建出了新 Run 的 `proposal.redone` 和重新开始本地提案建出了新 Run 的 `proposal.restarted` 带着去这个 Run 的链接；`agent.unreachable`、`agent.reachable`、`agents.changed` 带着去「Agent」页的链接。
- 看板还不认识的事件类型（以后新加的）照样列出，显示类型名和原始数据。
- 每个 Run 自己的事件不在这里，在 Run 详情页。

API 是 `GET /api/events`，按 id 从新到旧返回 Run 为空的事件，格式和 `GET /api/runs/:id/events` 的一样（`id`、`runId`、`ts`、`type`、`data`）。参数 `limit` 是 1–500 的整数，默认 200；`before=<id>` 只返回比这个 id 更早的，用上一页最后一条的 id 往前翻。参数不合法时返回 400。

默认配置只有给 Ares.1 开发自己用的 `self-dev` 模板。给别的项目配置时，先看下面的「接入新项目」：在看板「仓库」页用向导按顺序登记仓库、填检查命令（要的话还有服务启动命令）、填环境变量和私密文件（要的话）、选运行环境（工具链特殊的话，登记一个容器镜像）、试运行、设置需求来源，不用手改配置文件。要手写配置文件时可以参考 [`docs/examples/`](../examples/README.md)：一组完整的 `config.yaml`、`agents.yaml` 和几种场景的流程模板（轻量、严格、带 E2E、交叉评审），每一项都有注释，目录结构和数据目录一样，可以直接复制过来改；那里还写了 npm、pnpm、yarn、bun、Python、Django、Go、Rust 和带 Makefile 的项目登记仓库时检查命令、准备命令和服务启动命令怎么填，看板的「仓库」页也能按项目文件探测出这些命令（见下面的「按项目文件探测检查命令和准备命令」）。流程模板也可以放在仓库自己的 `.ares1/workflows/` 里，跟着代码一起演进，见下面的「仓库自带的流程模板」。
