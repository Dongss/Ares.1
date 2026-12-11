# 安装和数据目录

[返回目录](../running.md)

## 安装和启动

需要 Node.js >= 24 和 git。要用的 Agent CLI（Claude Code 的 `claude`、`cursor-agent`、Codex CLI 的 `codex`、Gemini CLI 的 `gemini`、OpenCode 的 `opencode`）需要先装好并登录，各自的用法见下面的「Agent 用的 CLI」。Master 启动后，看板「Agent」页顶部的「本机的 CLI」一节显示它找没找到每个 CLI（见「本机装没装这些 CLI」）。接 GitHub、GitLab 要装好并登录 gh、glab；接 Gitea 不用装程序，但启动 Master 的环境里要有它的 API 令牌（见 [「把令牌交给 Master」](gitea.md#把令牌交给-master)）。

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
| `config.yaml` | 全局配置：语言、端口、监听地址（`listen`）、看板地址（`dashboard_url`，通知里的链接用）、同时执行几个 Run、GitHub、GitLab、Gitea、本地提案池、通知、自动升级、防止机器睡眠（`keep_awake`） |
| `agents.yaml` | Agent 定义（CLI + 模型 + 运行参数） |
| `workflows/` | 流程模板（仓库也可以自带，见「仓库自带的流程模板」） |
| `data/ares1.db` | 运行状态（SQLite），升级迁移前自动备份成 `ares1.db.bak-v<版本>-<时间>`，只保留最近 5 份，更早的在迁移成功后自动删掉；旧版本遇到比自己新的库时恢复备份，较新的库改名成 `ares1.db.newer-v<版本>-<时间>` 留着（见「稳定副本和自动升级」） |
| `data/logs/` | 执行日志：`<Run id>/` 下每次 Agent 执行的原始输出（`<执行 id>.jsonl` 和 `.jsonl.stderr`）、看板展示用的精简事件（`.events.jsonl`）、检查命令的输出（`.verify.log`），以及 `setup.log`、`command-*.log`、`serve-*.log`（命令阶段、验收阶段起的服务的输出）、`merge-*.log`，以及本机上正在运行的服务的记录 `service-*.json`（服务停掉就删，见「起服务再跑命令（`serve: true`）」）；`scouts/` 下是侦察的原始输出；`trial-<仓库名>.log` 是仓库最近一次试运行的输出，命令和试的服务的都在里面（见「试运行准备命令和检查命令」）；`recheck-<仓库名>.log` 是仓库最近一次在基线提交上复核失败命令的输出（见「目标分支本身坏了时」）。原始输出在 Run 或侦察结束 30 天后自动删掉（数据目录所在的磁盘空间偏低时可能更早），其余一直保留（见下面「原始日志的保留期」） |
| `data/artifacts/` | 评审意见等产物 |
| `data/agent-gh-config/` | 给 Agent 用的空 gh 配置目录，每次用之前清空（见「Agent 拿不到 GitHub 和 GitLab 凭据」） |
| `data/agent-run/` | 登记了容器镜像的仓库，编码、评审、验收 Agent 运行期间，每个 Run 一个 `<Run id>/`，放 `ares1-run`、它的 env-file 和它起容器前留下的标记文件 `used`，Agent 结束就删（见「运行环境（容器镜像）」的「Agent 用 ares1-run 在容器里运行命令」） |
| `data/related/` | 登记了相关仓库的仓库，每个 Run 一个 `<Run id>/`，放这个 Run 的 Agent 读的相关仓库只读快照（`<仓库名>-<提交号前 12 位>/`），Run 结束就删，遗留的在启动时和每天补删（见 [多仓库：相关仓库和快照](multi-repo.md)） |
| `worktrees/` | 每个 Run 的工作目录；`scouts/` 下是侦察的临时工作目录，`scouts-related/<侦察 id>/` 下是登记了相关仓库的仓库的侦察读的相关仓库只读快照（侦察结束就删，遗留的在启动时删），`trial-<仓库 id>-<随机串>` 是试运行的临时工作目录，`trial-<仓库 id>-recheck<随机串>` 是在基线提交上复核失败命令的临时工作目录（见「目标分支本身坏了时」），都是用完就删 |
| `tmp/` | 每个 Run 一个 `<Run id>/`，是这个 Run 的命令、服务和 Agent 的 `TMPDIR`（见下面「Run 的临时目录」）；每次试运行一个 `trial-<仓库 id>-<随机串>/`（和它的临时工作目录同名），是试运行的命令和服务的 `TMPDIR`，用完就删（见「试运行准备命令和检查命令」）；基线复核的 `trial-<仓库 id>-recheck<随机串>/` 也一样 |
| `data/master-running.json` | Master 运行时的标记，正常停止时删掉（见「保活」） |
| `data/self-upgrade.sh`、`data/find-node.sh`、`data/webhook.sh` | 自动升级时从安装目录复制过来的升级脚本、找 node 的脚本和发 webhook 通知的脚本（见「稳定副本和自动升级」） |
| `master.out`、`upgrade.log`、`keepalive.log` | 后台运行时的输出、自动升级的日志、保活脚本的日志 |
| `webhook.curl` | 配置了 `notify.webhook` 时，Master 留给保活脚本和升级脚本的 webhook 设置（配了 `dashboard_url` 时还有看板首页的链接），权限 0600（见「通知」的「webhook」） |
| `secrets/` | 各仓库登记的环境变量和私密文件，每个仓库一个 `<仓库 id>.json`（变量）和一个 `<仓库 id>.files.json`（私密文件）（见「登记仓库」的「仓库的环境变量」和「仓库的私密文件」）；还有访问令牌 `api-token`，本机以外的请求用它登录看板和 API，`listen` 不是回环地址时启动生成，或者本机调用换令牌时生成（见「人不在机器前：远程打开看板」）。目录权限 0700、文件权限 0600 |

配置文件改动后会自动重新加载，仓库自带的模板跟着目标分支重新加载。改端口、监听地址（`listen`）或 CLI 路径（`bins`）需要重启 Master。

### 原始日志的保留期

Agent CLI 的原始输出（stream-json）带着工具调用的完整结果：读到的文件内容、测试输出等等，Master 一直运转就会一直变大。看板展示 Agent 输出用的是另存的精简事件（`.events.jsonl`），原始输出只用于下载排查，所以 Master 只保留 30 天：

- Master 启动时清理一次，之后每天一次；记下磁盘空间偏低（`master.disk_low`）时还会立刻清理一次（见下面的「磁盘空间」）。
- 保留期之前也可能被删：数据目录所在的磁盘偏低、清完超过保留期的和遗留的东西后剩余空间仍然不到 5 GiB 时，Master 从结束最早的 Run 和侦察开始，提前删掉它们的原始输出，直到回到 5 GiB 以上或者没得删（见下面的「磁盘空间」）。不碰的范围和下面一样。
- Run 结束（完成、失败、取消或评估后不做）超过 30 天，删掉它每次 Agent 执行的原始输出 `<执行 id>.jsonl` 和 `<执行 id>.jsonl.stderr`。执行中、排队、等审批、卡住、暂停的 Run 不论多旧都不碰；失败后等着重做的 Run 也不碰。时间按 Run 的结束时间算，没有结束时间的不碰。
- 侦察结束超过 30 天，删掉它的 `scouts/<侦察 id>.jsonl` 和 `.stderr`。正在进行的侦察不碰。
- 一直保留：`.events.jsonl`（看板上照常能看历史 Run 的 Agent 输出）、`.verify.log`、`setup.log`、`command-*.log`、`serve-*.log`、`merge-*.log` 和 `data/artifacts/` 里的产物，以及数据库里的全部记录（统计、侦察提示词都不受影响）。Master 按数据库里每次执行记下的路径逐个删除，不按目录或通配符删。
- 有文件被删掉时，事件列表里记一条全局事件 `logs.pruned`（看板「事件」页能看到，写明为什么删、删了几个文件、多大、涉及几个 Run 和几次侦察；见下面的「全局事件」），数据是 `{ reason, runs, scouts, files, bytes }`：`reason` 是 `retention`（启动时和每天的清理）或 `disk_low`（磁盘偏低时的立即清理，数据里另有 `key`：偏低的是哪个磁盘，和 `master.disk_low` 的 `key` 相同；查得到时还有 `freeBytes`：清理完这个磁盘还剩多少字节），其余是涉及的 Run 数、侦察数、删掉的文件数和它们删除前的总字节数。没有 `reason` 的旧事件按 `retention` 显示。磁盘偏低时的一轮，超过保留期的和提前删的合起来只记一条。什么都没删时不记，所以重复清理不会重复记事件。文件已经不在不算错误；删不掉的文件在 Master 的输出（`master.out`）里记一行原因（每个文件只记一次），不影响别的文件，下一轮再试。
- 原始输出被删掉后，Run 详情页每次执行下面的「原始日志」「下载」换成「原始日志已超过保留期（Run 结束 30 天后）被删除」，Agent 输出照常从事件展示。API `GET /api/attempts/:id/log` 这时返回 404，数据是 `{ "error": "…", "pruned": true }`；原始输出因为别的原因不在时也是 404，但 `pruned` 为 `false`；磁盘偏低时在保留期之前提前删掉的也算这种，详情页照常显示「原始日志」，打开时提示日志文件不存在，Agent 输出照常从事件展示。

### Run 的临时目录

Run 里运行代码的命令和工具（测试、构建、包管理器、Agent CLI 自己）会往临时目录里写东西，很多不会自己删。它们都落在系统临时目录里的话，Run 结束、工作目录删掉以后还留着，Master 一直运转就会越积越多，直到写满磁盘。所以 Master 给每个 Run 一个它自己的临时目录，设成这个 Run 里运行代码的命令、服务和 Agent 的 `TMPDIR`（试运行也一样有自己的临时目录 `tmp/trial-<仓库 id>-<随机串>/`，试运行结束就删，见「试运行准备命令和检查命令」）：

- 位置：数据目录下的 `tmp/<Run id>/`，比如 `~/.ares1/tmp/run-1a2b3c4d5e/`。每次启动这些命令、服务或 Agent 之前，目录不在就建好。路径很短（默认数据目录下约 36 字节，比 macOS 默认的 `$TMPDIR` 还短），在里面建 unix socket 也不会超过 macOS 上 socket 路径最长 104 字节的限制；用 `--home` 把数据目录放到很深的地方时，路径跟着变长。
- 不在工作目录里，所以 Agent 和命令在里面留下的东西不会进提交，也不会被当成 Run 的改动。
- 谁的 `TMPDIR` 是它：准备命令、Agent 阶段每个任务的检查命令、command 阶段的命令、合并阶段重跑的检查命令，`serve: true` 的 command 阶段和验收阶段起的服务，以及 agent、review、acceptance 阶段的 Agent（和拿得到仓库环境变量的范围一样，见「登记仓库」的「仓库的环境变量」）。同一个 Run 的这些命令、服务和 Agent 用的是同一个目录，前面的命令留下的东西后面的还看得到。
- 不设的：需求评估、拆分任务时的只读规划和 AI 侦察，它们只读代码不运行代码，`TMPDIR` 和 Master 自己的一样。
- 登记了容器镜像的仓库：Run 在容器里运行的命令和服务（包括 Agent 通过 `ares1-run` 运行的）同样用这个目录：它按原路径挂进容器（`-v <目录>:<目录>`），容器里的 `TMPDIR` 就是它，留下的东西同样随 Run 删掉（见「运行环境（容器镜像）」的「怎么运行」）。Agent 本身在本机运行，照样设。
- `TMPDIR` 是保留名，仓库登记的环境变量改不了它（见「仓库的环境变量」）。
- 只认 `TMPDIR` 的程序才会用它。macOS 自带的 `mktemp` 不带模板时（`mktemp`、`mktemp -d`）不看 `TMPDIR`，仍然建在系统的临时目录里；要建在 Run 的临时目录里，写成 `mktemp -d "${TMPDIR:-/tmp}/xxx.XXXXXX"`。
- 什么时候删：随 Run 的工作目录一起删，不管里面有什么。Run 完成后删掉工作目录时删；失败或已终止的 Run 的工作目录被清理时也删（看板上手动清理、被后来完成的尝试取代、用完尝试次数、需求改了重做，以及补删留下的工作目录时，见「补删遗留的工作目录」），这时工作目录和分支已经不在了也照样删它。
- 补删：Master 启动时（Run 恢复之后）和之后每天，和补删工作目录一起，把 `tmp/` 下不属于正在执行的 Run 的目录都删掉。这包括异常退出的 Master 没来得及删的、当时没删掉的，也包括保留着工作目录的失败、已终止的 Run 的，和没在执行、正在等待（等审批、等回复、暂停、排队）的 Run 的：不执行的 Run 不会用它，下次执行前目录不在就重新建，所以等待中的 Run 只是丢了上次留下的临时文件，接着做不受影响。正在执行的 Run 的目录不动（删每个目录之前都再确认一次它的 Run 没有开始执行），`trial-` 开头的目录也不动：那是试运行的临时目录，按试运行的规则删（见「补删遗留的工作目录」）。删不掉的跳过，不影响其他目录，下一轮再试，在 Master 的输出（`master.out`）里打一行警告；不记事件。

### 磁盘空间

磁盘写满后，Run 建工作目录、安装依赖、构建、写日志和数据库都会失败，只能从一串失败的 Run 里倒推出原因。所以 Master 定期查看它写东西的各个磁盘还剩多少空间，偏低和恢复都记成事件，看板首页给出提示：

- 查哪些路径：数据目录（默认 `~/.ares1`）、它下面的 `worktrees/` 和 `tmp/`，以及每个登记仓库的本地路径（按仓库名排序）。仓库路径每次查看时从数据库里重新读，新登记或删掉的仓库从下一次查看起算。
- 什么时候查：Master 启动时查一次，之后每 60 秒一次（`DISK_CHECK_MS`）。查看在后台进行，慢的磁盘不耽误启动。
- 同一个磁盘只算一次：按路径所在的设备（`stat` 的 `dev`）合并，数据目录和仓库在同一个文件系统上时只算一个磁盘。一个磁盘用它第一个被查看的路径来称呼（事件和看板里的 `key`），所以数据目录所在的磁盘总是叫数据目录的路径。
- 偏低期间称呼不变：一个磁盘记为偏低后，在记下 `master.disk_ok` 之前一直用记偏低时的 `key` 称呼它（`diskKeys`），哪怕它第一个被查看的路径变了：比如在这个磁盘上新登记了一个名字排在前面的仓库，或者原来第一个路径这次查看出错。认的办法是：这个磁盘被查看的路径里有那个 `key`；没有时，有那条 `master.disk_low` 记下的、或者上一次查看在这个磁盘上看到的别的路径。所以同一次偏低只记一条 `master.disk_low`、只通知一次，恢复时也按这个 `key` 记 `master.disk_ok`；这时事件里的 `path` 是这次量空间用的路径，可能和 `key` 不同。恢复以后，再按第一个被查看的路径称呼。
- 不再查看的偏低磁盘：一个偏低的磁盘，这次查看里没有哪个磁盘按它的 `key` 称呼了（`retiredLowDisks`），而它记下的路径这次也没有查看出错的，就记一条带 `retired: true` 的 `master.disk_ok` 把它结束：要么它上面的仓库都移除了，Master 不再查看它的任何路径；要么它的路径都算在另一个按别的 `key` 称呼的偏低磁盘里（比如这个规则之前同一个磁盘先后按两个 `key` 记了偏低）。不结束的话，再也没有哪次查看会给它记 `master.disk_ok`，排队的 Run 和自动侦察就会一直等下去。这条事件的剩余字节和总字节沿用那条 `master.disk_low` 记下的（最后知道的数），带 `lowSince`；不发通知（磁盘上有没有空间并不知道，多半是人自己移除了仓库），「事件」页写明 Master 不再按这个路径查看它、不再算它偏低，不标颜色。它记下的路径有这次查看出错的（比如外接盘暂时拔掉了）时不结束，空间多少不知道，照旧偏低。同一路径以后重新登记时，按新的一次查看重新判断，偏低就重新记 `master.disk_low`。
- 剩余空间按普通用户实际能用的算（`statfs` 的 `bavail × bsize`），总空间是 `blocks × bsize`。
- 下限和恢复线：剩余空间低于 2 GiB（`DISK_LOW_FREE_BYTES`）时记为偏低，在事件列表里记一条 `master.disk_low`；之后再查还是偏低不再记。剩余空间回到 5 GiB（`DISK_OK_FREE_BYTES`）以上才算恢复，记一条 `master.disk_ok`；在 2 GiB 和 5 GiB 之间什么都不记，免得剩余空间在下限附近来回时反复记。每个磁盘分开判断。
- 事件的数据是 `{ key, path, paths, freeBytes, totalBytes, lowBytes, okBytes }`：磁盘的称呼、量空间用的路径（这个磁盘这次第一个被查看的路径，一般和 `key` 相同，见上面的「偏低期间称呼不变」）、这个磁盘上 Master 查看的所有路径、剩余字节、总字节、记录时的下限和恢复线。`master.disk_ok` 还带 `lowSince`：这个磁盘从什么时候起偏低（结束的那次 `master.disk_low` 的时间），通知用它算偏低了多久。另有两个可选字段 `waitingRuns`（有几个 Run 在等这个磁盘腾出空间）和 `freedBytes`（Master 的清理已经腾出多少字节），现在都不记：哪些 Run 在等磁盘空间，记在它们各自的 `run.waiting_disk` 上（排队的 Run 在记下 `master.disk_low` 之后才记，见 [Run](runs.md#磁盘空间偏低时) 的「磁盘空间偏低时」）；Master 的立即清理同样在记下 `master.disk_low` 之后才开始（删掉的原始日志有多大看它记的 `logs.pruned`）。结束不再查看的偏低磁盘的 `master.disk_ok` 另带 `retired: true`（见上面的「不再查看的偏低磁盘」）。读事件时可选字段的类型不对就当作没有。一个磁盘现在是不是偏低、从什么时候起，按它自己最新的一条 `master.disk_low` 或 `master.disk_ok` 判断，所以 Master 重启后既不会重复记，也不会忘掉。
- 路径不存在（比如仓库目录被删了）或查看出错时，这次跳过这个路径，在 Master 的输出（`master.out`）里写一行警告（每个路径只写一次，能查看了以后再出错才再写），不记事件，也不影响别的路径。
- `GET /api/health`（只回答本机和已登录的请求，见「人不在机器前：远程打开看板」）的 `disks` 列出最近一次查看的各个磁盘：`{ key, paths, freeBytes, totalBytes, low, lowSince }`，`low` 是现在是否偏低，`lowSince` 是从什么时候起偏低（不偏低时为 `null`）；Master 刚启动、还没查完时是空数组。
- 有磁盘偏低时，看板首页最上面显示「磁盘空间不足」的提示：哪个路径所在的磁盘、还剩多少、总共多少、从什么时候起偏低，这个磁盘上还有哪些被查看的路径，以及该做什么（Master 已经清掉了它自己留下的东西，仍然不够时清理这个磁盘）。提示每 60 秒刷新一次剩余空间，回到 5 GiB 以上记了 `master.disk_ok` 后自动消失。「事件」页把 `master.disk_low` 标成橙色，`master.disk_ok` 标成绿色（带 `retired` 的不标颜色）。
- 偏低时立刻清理：每记下一条 `master.disk_low`，Master 马上清理一轮，不等每天那一轮。只在新记下偏低时触发：Master 重启后从事件里读回来的、早已偏低的磁盘不再触发；同一时刻只跑一轮，几个磁盘先后偏低时依次清理，同一个磁盘的一轮还没结束时又触发就并进这一轮。Master 启动时要等恢复完上次没做完的 Run、开始每天的清理之后才清理，免得把要恢复的 Run 的工作目录和临时目录当成遗留的删掉。
  - 先照常清：删掉超过保留期的原始日志（见上面的「原始日志的保留期」），补删遗留的工作目录、不在执行中的 Run 的临时目录、已结束的 Run 的相关仓库快照、试运行的工作目录和临时目录（见上面的「Run 的临时目录」和[补删遗留的工作目录](github.md#补删遗留的工作目录)）、上一个 Master 留下的服务进程组和容器、系统临时目录里留下的 env-file 目录。和每天那一轮不同，这一轮等这些都做完。
  - 再查一次：清完后重新查看这个磁盘的剩余空间。偏低的磁盘就是数据目录所在的磁盘（它被查看的路径里有数据目录）且剩余空间还不到 5 GiB（`DISK_OK_FREE_BYTES`）时，从结束最早的开始，提前删掉已结束的 Run（完成、失败、取消或评估后不做，按结束时间，没有结束时间的按最后更新时间）和已结束的侦察（按结束时间）的原始输出，一次删一个 Run 或一次侦察的，每删一个查一次空间，回到 5 GiB 以上或没得删就停。只删原始输出 `.jsonl` 和 `.stderr`，精简事件、检查和命令的日志、产物都留着；执行中、排队、等审批、卡住、暂停、失败后还要重做的 Run 和正在进行的侦察永远不删，删之前还会从数据库里再读一次，期间又开始的 Run 也不删；期间从数据库里没了的（比如移除仓库时连带删掉的侦察）跳过，接着删下一个。
  - 别的磁盘（比如只有某个仓库的路径在上面）偏低时只做照常的那一轮：原始日志都在数据目录下，删它们腾不出那个磁盘的空间。
  - 记录：删掉了原始日志时记一条 `logs.pruned`，`reason` 是 `disk_low`，带偏低的磁盘 `key` 和清理后剩余的 `freeBytes`（见上面的「原始日志的保留期」）；补删的工作目录照旧在各自的 Run 上记 `workspace.removed`。清理后查看磁盘出错时在 Master 的输出里写一行警告，不再提前删。这一轮半途出错（在 Master 的输出里写一行警告）或者 Master 关闭时被停下（不再删别的），已经删掉的原始日志照样记这一条，事件和实际删掉的文件对得上；关闭时数据库已经关上、记不进去的除外。
  - 清完回到 5 GiB 以上时，下一次查看照常记 `master.disk_ok`，提示随之消失；仍然不够时提示留着，要人来清理这个磁盘上 Master 管不到的东西。
- 偏低和恢复各通知一次「磁盘空间不足」「磁盘空间恢复了」（系统通知、webhook 和浏览器通知都有，正文和去重规则见 [通知](notify.md#通知)）：Master 只清得掉它自己留下的东西，剩下的空间要靠人腾，人不在机器前也能知道工作为什么接连失败。偏低的通知在记下 `master.disk_low` 时就发，不等上面的立即清理做完；清理腾出了足够的空间时，下一次查看记下 `master.disk_ok`，随后通知「磁盘空间恢复了」。
- 有磁盘偏低时，排队的 Run 不开工、自动侦察不启动，记下 `master.disk_ok` 后自动接着做，正在执行的 Run 照常做完，见 [Run](runs.md#磁盘空间偏低时) 的「磁盘空间偏低时」。它们还没结束，上面的立即清理不会提前删它们的原始日志。

### 全局事件

Master 把不属于任何 Run 的事记成全局事件（事件的 Run 为空）：上一个 Master 异常退出（`master.restarted`）、清理原始日志（`logs.pruned`）、磁盘空间偏低和恢复（`master.disk_low`、`master.disk_ok`，见上面的「磁盘空间」）、结束上一个 Master 留下的服务进程组而它的 Run 已经不在（`service.leftover_killed`，Run 还在时记在 Run 上，见「起服务再跑命令（`serve: true`）」）、恢复数据库备份（`store.backup_restored`）、node 不见了（`master.node_missing`）、这台机器上没法阻止睡眠（`master.keep_awake_unavailable`，见「防止机器睡眠」）、机器睡眠了一段时间（`master.slept`，见「记录机器睡眠」）、打开或关闭工作开关（`master.working`）、配置重新加载（`config.reloaded`、`config.reload_failed`）、通过 API 新增、修改、删除 Agent（`agents.changed`，数据是 `{ agent, action }`，见「用 API 新增、修改、停用、删除 Agent」）、试跑 Agent（`agent.trialed`，数据是 `{ agent, ok, kind, costUsd, durationMs }`，不发通知，见「试跑 Agent」）、访问 GitHub 出错（`github.error`，同一串连续失败里同一个错误只记一次，见「通知」）、webhook 通知发送失败（`notify.webhook_failed`）、系统通知发送失败（`notify.system_failed`）、推送目标分支（`github.pushed`）、从 GitHub 拉取目标分支（`github.pulled`、`github.merged_remote`、`github.diverged`、`github.diverged_run`、`github.pull_blocked`，见「拉取 GitHub 上的新提交」；GitLab 的和本地提案池仓库的 git 远端的也记这些类型，数据里分别带 `platform: 'gitlab'` 和 `platform: 'git'`，见「推送到 git 远端」）、自动采纳提案（`issue.auto_accepted`）、人写需求、人修改本地提案、本地提案的采纳、拒绝、失败后的重做和重新开始（`proposal.created`、`proposal.edited`、`proposal.auto_accepted`、`proposal.accepted`、`proposal.rejected`、`proposal.redo_scheduled`、`proposal.redone`、`proposal.failed`、`proposal.restarted`，见「不用 GitHub 时」）、迭代（`iteration.auto_accepted`、`iteration.accepted`、`iteration.child_status`、`iteration.blocked`、`iteration.unblocked`、`iteration.adjusted`、`iteration.completed`、`iteration.cancelled`，见「迭代」）、侦察（`scout.started`、`scout.completed`、`scout.failed`、`scout.rate_limited`、`scout.unreachable`、`scout.update_dropped`）、Agent 连不上 API 超过 30 分钟和恢复（`agent.unreachable`、`agent.reachable`，见「Agent 出错时」）、仓库的目标分支本身坏了和修好了（`repo.target_broken`、`repo.target_fixed`，见「目标分支本身坏了时」）、目标分支在 GitHub、GitLab、Gitea 上的 CI 变了（`repo.target_ci`，见「目标分支在 GitHub 上的 CI」）、移除仓库时把它从别的仓库的相关仓库里去掉（`repo.related_removed`，见 [多仓库：相关仓库和快照](multi-repo.md#登记相关仓库)）、本机以外的登录或 Bearer 令牌输错了访问令牌（`api.login_failed`，数据是 `{ address, failures }`：来源地址和它连续第几次输错，不带输入的令牌；每串连续输错只记第 1 次和第 5 次，见「人不在机器前：远程打开看板」）和升级（`upgrade.started`、`upgrade.done`、`upgrade.failed`）。这篇文档里说「事件列表里记一条」这些事件的地方，都指这里。

Master 大部分时间没人看着，人回来时在看板的「事件」页查这段时间发生过什么：

- 最新的在前，每页 200 条，底部「加载更早的」往前翻；有新的全局事件时自动刷新。
- 每条有时间、类型和一句说明：比如删了几个原始日志、多大，上一个 Master 的 pid 和启动时间，恢复了哪个备份、较新的库移到了哪里，机器从几点睡到几点。出错的（`github.error`、`notify.webhook_failed`、`notify.system_failed`、`config.reload_failed`、`upgrade.failed`、`scout.failed`，以及多次失败后放弃的本地提案 `proposal.failed`）标成红色，值得留意的（`master.restarted`、`master.node_missing`、`master.keep_awake_unavailable`、`store.backup_restored`、`github.diverged`、`github.pull_blocked`、`iteration.blocked`、`scout.update_dropped`、`agent.unreachable`、`repo.target_broken`、`master.disk_low`，有无效配置项的 `config.reloaded`）标成橙色，目标分支修好了的 `repo.target_fixed` 和磁盘空间恢复了的 `master.disk_ok` 标成绿色（不再查看那个磁盘、带 `retired` 的不标颜色），目标分支的 CI 失败的 `repo.target_ci` 标成橙色、通过的标成绿色；`api.login_failed` 连续第 1 次的标成橙色，第 5 次的标成红色（和发通知的次数一样）；其余的（包括建了合并 Run 的 `github.diverged_run`：要留意的分叉由同时记的 `github.diverged` 标出）不标颜色。分叉交给 Run 处理时，`github.diverged` 的说明写「已交给 Run <id> 处理」，不再要你手动合并。升级失败带着脚本输出末尾时可以展开看。鼠标悬停在说明上能看到原始数据。
- 迭代的事件带着去这个迭代的页面（`#/iterations/<id>`）的链接；侦察、自动采纳和拒绝本地提案的事件带着去「需求」页的链接；交给 Run 的 `github.diverged` 和 `github.diverged_run`，以及采纳本地提案建出了 Run 的 `proposal.accepted`、`proposal.auto_accepted`，重做本地提案建出了新 Run 的 `proposal.redone` 和重新开始本地提案建出了新 Run 的 `proposal.restarted` 带着去这个 Run 的链接；`agent.unreachable`、`agent.reachable`、`agents.changed` 带着去「Agent」页的链接；`repo.target_broken`、`repo.target_fixed`、`repo.target_ci`、`repo.related_removed` 带着去「仓库」页的链接，`repo.target_broken` 的命令输出末尾可以展开看。
- 看板还不认识的事件类型（以后新加的）照样列出，显示类型名和原始数据。
- 每个 Run 自己的事件不在这里，在 Run 详情页。

API 是 `GET /api/events`，按 id 从新到旧返回 Run 为空的事件，格式和 `GET /api/runs/:id/events` 的一样（`id`、`runId`、`ts`、`type`、`data`）。参数 `limit` 是 1–500 的整数，默认 200；`before=<id>` 只返回比这个 id 更早的，用上一页最后一条的 id 往前翻。参数不合法时返回 400。

默认配置只有给 Ares.1 开发自己用的 `self-dev` 模板。给别的项目配置时，先看下面的「接入新项目」：在看板「仓库」页用向导按顺序登记仓库、填检查命令（要的话还有服务启动命令）、填环境变量和私密文件（要的话）、选运行环境（工具链特殊的话，登记一个容器镜像）、试运行、设置需求来源，不用手改配置文件。要手写配置文件时可以参考 [`docs/examples/`](../examples/README.md)：一组完整的 `config.yaml`、`agents.yaml` 和几种场景的流程模板（轻量、严格、带 E2E、交叉评审），每一项都有注释，目录结构和数据目录一样，可以直接复制过来改；那里还写了 npm、pnpm、yarn、bun、Python、Django、Go、Rust 和带 Makefile 的项目登记仓库时检查命令、准备命令和服务启动命令怎么填，看板的「仓库」页也能按项目文件探测出这些命令（见下面的「按项目文件探测检查命令和准备命令」）。流程模板也可以放在仓库自己的 `.ares1/workflows/` 里，跟着代码一起演进，见下面的「仓库自带的流程模板」。
