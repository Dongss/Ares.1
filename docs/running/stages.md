# 评审、命令和验收阶段

[返回目录](../running.md)

## 评审阶段不改代码

评审 Agent 只给意见，不改 Run 的代码。每次评审结束后（不管评审有没有完成），工作目录都会退回到评审开始时的提交：评审者留下的改动和它自己做的 git commit 都会丢掉，切到了别的分支或游离的 HEAD 时 Master 会切回 Run 的分支，Run 照常往下走。评审者在别的分支上做的提交留在那个分支上，不会被合并。评审进行到一半被打断时也一样：Run 被暂停或取消、Master 被升级重启或崩溃后恢复，Master 都会把 Run 的分支退回到评审开始时的提交（评审开始前记在评审任务上），再重新评审；恢复时工作目录如果已经不在了，就从分支恢复出来，在重新评审之前退回去。打断时这一步也可能失败（比如工作目录里留着 git 的锁文件，切不回 Run 的分支），这时 Master 照常暂停、停止或启动，不卡在这里，事件列表里记一条 `review.discard_deferred`，数据里有评审任务（`taskId`）、评审开始时的提交（`baseCommit`）和失败原因（`error`）；Run 再开始执行时，Master 先补做这次退回，再检查工作目录和记录是否一致（见「Run 什么时候停下来等人」里的「工作目录与记录不一致」），所以评审者切走了分支不会让 Run 因为「不在 Run 的分支上」而失败；补做也失败的才按不一致结束 Run。这条规则由 Master 执行，不只靠提示词：否则评审者自己提交的代码没经过评审，合并阶段只会重跑检查命令就合进目标分支。真的丢掉了东西时，事件列表里记一条 `review.changes_discarded`，数据里有这次评审的执行（`attemptId`）、评审开始时的提交（`fromHead`）、结束或被打断时 Run 分支所在的提交（`toHead`）、被丢掉的提交（`discardedCommits`）、有没有未提交的改动（`uncommitted`），以及切到别处时当时检出的分支（`checkedOut`，游离的 HEAD 为 `null`）。

验收阶段的 Agent 同样能执行命令、不改代码，按这里同样的规则退回，事件是 `acceptance.changes_discarded` 和 `acceptance.discard_deferred`，见下面「验收阶段」的「验收不改代码」。

## 命令阶段

模板里的阶段除了由 Agent 执行的 `agent`（编码）、`review`（评审）、`acceptance`（验收，见下面的「验收阶段」）、`assess`（需求评估），由 Master 执行的 `merge`（合并）和直接通过的 `placeholder`（占位），还可以是 `kind: command`：Master 在 Run 的工作目录里依次运行这一阶段的命令，不调用 Agent。项目自己的端到端测试、冒烟测试或部署前检查（比如 playwright，或者 `docker compose up` 之后探活）都可以这样放成独立的阶段，不用为每种项目写代码：

```yaml
  - id: e2e
    name: E2E
    kind: command
    verify:
      commands: ["npx playwright test"]
    # on_fail: implement   # 命令失败时回到哪个阶段，不写就是前面最近的 Agent 阶段
    # gate: true           # 命令通过后等人审批
```

- 命令写在 `verify.commands` 里，和其他阶段一样；不写就运行仓库登记的检查命令。写成空列表是配置错误。命令阶段不能指定 `agent`、`agent_candidates`、`planning: llm` 或 `planning: auto` 和 `verify.llm_check`。
- 命令按顺序运行，有一条失败就不再往下跑。和检查命令一样不带 GitHub 和 GitLab 凭据（见上面的「Agent 拿不到 GitHub 和 GitLab 凭据」），每条命令的超时是 `config.yaml` 里的 `defaults.command_timeout_minutes`。输出写进数据目录的 `logs/<Run id>/command-<阶段轮次 id>.log`，Run 详情页在这一阶段下列出每条命令是否通过和输出的末尾。
- 全部通过：阶段通过，进入下一阶段。设了 `gate: true` 时先等人审批，审批在命令通过之后；驳回时回到 `on_reject` 指向的阶段，不写就是前面最近的 Agent 阶段。
- 有命令失败：阶段标为没通过（原因是「检查没有通过」），回退到 `on_fail` 指向的阶段，不写就是它前面最近的 Agent 阶段（通常是编码）。失败的命令、退出码和输出的末尾作为反馈交给那个阶段的 Agent。和评审打回一样计入 `max_loops`，用完后按 `on_exhausted` 处理（见下面的「返工或回退用完时」）。
- `on_fail` 指向的不是 Agent 阶段、或者前面根本没有 Agent 阶段时，没有 Agent 按失败输出改代码，同样的代码只会重跑到回退用完，加载模板时会给出警告。
- 命令阶段不提交，也不改 Run 的代码：命令跑完后（被暂停打断时也一样），工作目录会退回到这一阶段开始时的提交，命令留下的改动（生成的报告、截图等没被 git 忽略的文件）和命令自己做的 git commit 都会丢掉，不会被之后的 Agent 一起提交，也不会被合并；切到了别的分支时切回 Run 的分支。阶段通过与否照旧只看命令的退出码。真的丢掉了东西时记一条 `command.discarded_changes` 事件，数据和评审阶段的 `review.changes_discarded` 一样，只是用阶段（`stageId`）代替评审的执行（`attemptId`），见上面的「评审阶段不改代码」。被 git 忽略的文件（比如 `node_modules`、构建产物）不动。
- 阶段没写命令、仓库也没登记检查命令时，没有要运行的命令，阶段直接通过（记一个 `stage.no_commands` 事件），和没有检查命令的编码阶段一样。
- 运行到一半被暂停或 Master 重启时，恢复后这一阶段的命令全部重新运行。
- 这里不调用 Agent，所以 `escalate` 里出错重试、换 Agent、额度用尽（`on_rate_limit`）、预算的设置对它不起作用，`timeout_minutes` 也不用于命令。

### 起服务再跑命令（`serve: true`）

命令要对跑起来的服务做检查时，在命令阶段写 `serve: true`，并在仓库上登记服务启动命令（见上面「登记仓库」的「服务启动命令」）。验收阶段也能这样写，让验收 Agent 对着服务核对（见下面的「验收阶段」）：

```yaml
  - id: e2e
    name: E2E
    kind: command
    serve: true
    verify:
      commands:
        - curl -fsS "$ARES1_SERVICE_URL/health"
        - npx playwright test   # playwright 的配置里用 baseURL: process.env.ARES1_SERVICE_URL
```

- `serve` 只能写在 `kind: command` 和 `kind: acceptance` 的阶段上，不写等于 `false`。验收阶段起服务的做法和这里一样，只是服务就绪后启动的是验收 Agent：`PORT`、`ARES1_SERVICE_URL` 交给它，提示词里也写明地址，Agent 结束后停掉服务，不同的地方见下面「验收阶段」的「起服务」。写在别的阶段上（包括写 `serve: false`）是配置错误，加载模板时报错，这个模板不能用。
- 阶段开始时，Master 先为这个 Run 分配一个本机空闲的端口，再在 Run 的工作目录里用 `/bin/sh -c` 运行仓库的启动命令。它在自己独立的进程组里运行，环境和检查命令一样拿不到 GitHub 和 GitLab 凭据（见「Agent 拿不到 GitHub 和 GitLab 凭据」），另外有 `PORT=<端口>` 和 `ARES1_SERVICE_URL=http://127.0.0.1:<端口>`（不带就绪路径）。服务要监听 `PORT`。
- 仓库登记了容器镜像时，启动命令改在镜像的容器里运行，和这一阶段的命令一样（见「运行环境（容器镜像）」的「服务容器」）：先 `docker rm -f` 同名的遗留容器，再用 `docker run --rm --init --name ares1-serve-<Run id>-<阶段轮次 id> -p 127.0.0.1:<端口>:<端口> …` 在前台起服务。docker CLI 在独立的进程组里运行，容器里的端口映射到本机同一个端口，容器里同样有 `PORT` 和 `ARES1_SERVICE_URL`，地址和服务在本机时一样。服务在容器里要监听 `0.0.0.0`，只监听 `127.0.0.1` 时映射出来的端口连不上，就绪会超时。
- 然后对 `http://127.0.0.1:$PORT<就绪路径>` 轮询，收到任何状态码小于 500 的响应就算就绪，之后才依次运行这一阶段的命令。服务在容器里时，轮询的仍是本机的这个端口（容器映射出来的）。每条命令的环境里都有同样的 `PORT` 和 `ARES1_SERVICE_URL`，用它们访问服务，不要写死端口。命令在命令容器里运行时，每个命令容器都加 `--network container:<服务容器名>`，共用服务容器的网络，所以同一个 `ARES1_SERVICE_URL` 在命令容器里也连得上。
- 服务没有就绪：启动命令在就绪之前就结束了（提前退出），过了就绪超时还没就绪，或者 Master 自己没能起服务（拿不到空闲端口、服务日志写不进去），都按命令失败处理，这一阶段的命令一条都不跑。Run 详情页在这一阶段下多一条没通过的检查「启动服务：<启动命令>」；阶段标为没通过（原因是「检查没有通过」），回退到 `on_fail` 指向的阶段，计入 `max_loops`，和命令失败完全一样。交给那个阶段 Agent 的反馈写着「服务没有就绪」、启动命令、原因（提前退出及退出码，多少秒内没有就绪，或者「Master 没能启动它」和出错信息）和服务输出的末尾。
- 启动命令找不到要运行的程序时（退出码 127，判断方法和检查命令一样），和检查命令找不到程序一样：不回退、不消耗次数，Run 卡住等环境（`environment`，见「Run 什么时候停下来等人」），卡住的原因写明是服务启动命令；环境好了接着做时，这一阶段重新起服务、重新运行命令。仓库登记了容器镜像时，按「运行环境（容器镜像）」的「三种运行环境问题」判断：本机找不到 docker（不起服务）、`docker run` 在就绪前以 125 退出（镜像用不了）、启动命令在容器里以 127 退出而镜像里确实缺它的程序，都这样卡住，不看本机的 PATH。
- 服务在阶段中途自己退出（就绪之后、命令跑完之前，比如服务崩溃）：在本机运行时，之后的命令连不上服务，照常按命令失败回退。服务在容器里时，容器带 `--rm`，随服务一起删掉了，之后的命令容器带着 `--network container:<服务容器名>` 加入不了它的网络，docker 以 125 退出，之后用同样参数跑 `:` 的探测加入的也是这个网络，同样以 125 退出。这种情况不算镜像问题，不卡住：命令以 125 退出、探测也没跑起来后，Master 在停服务之前看服务是不是已经自己结束了（docker CLI 可能在容器删掉之后过一会儿才退出，最多等几秒），结束了就按命令失败处理：阶段标为没通过（原因是「检查没有通过」），回退到 `on_fail` 指向的阶段，计入 `max_loops`。Run 详情页照旧列出每条命令的结果，另外多一条没通过的检查「服务中途退出：<启动命令>」。交给那个阶段 Agent 的反馈写明服务启动命令起的服务在阶段中途退出了（退出码或信号），之后的检查命令因为服务容器已经不在、加入不了它的网络（docker 退出码 125），最后附上服务输出的末尾。服务还在运行时，命令以 125 退出而探测能跑通，按普通的命令失败回退；探测也以 125 退出，照旧按「镜像用不了」卡住（见「运行环境（容器镜像）」的「三种运行环境问题」）。
- 停服务：命令全部跑完（通过或失败）、Run 被暂停或终止、Master 停止时，Master 都先停掉服务，再做别的。先给整个进程组发 SIGTERM，约 5 秒后组里还有进程的发 SIGKILL，然后等整个进程组都退干净（包括服务自己再起的子进程），这一步才算完。服务在容器里时，进程组是前台的 docker CLI，它被结束后容器还在运行，所以接着 `docker rm -f` 删掉服务容器，删完才算停完；服务没有就绪（提前退出、超时、被中止）时也一样删。之后才退回工作目录（见上面），所以服务不会在工作目录被退回之后还往里写，下一轮或下一个 Run 也不会碰上上次留下的服务。Master 停止时要等服务停完（包括删掉容器）才退出。
- 启动命令要一直在前台运行，直到被停掉：它和它的输出在就绪前就结束算提前退出。服务的进程都要在这个进程组里：交给别的守护进程运行的（比如 `docker compose up -d` 起的容器）Master 停不掉，这种服务不要用 `serve`，在一条命令里自己起、探活和收尾（见 [`with-e2e.yaml`](../examples/workflows/with-e2e.yaml) 的注释）。
- 服务的输出（连同启动命令一行、就绪时间和端口、怎么结束的）写进数据目录的 `logs/<Run id>/serve-<阶段轮次 id>.log`；命令的输出照旧在 `command-<阶段轮次 id>.log`。
- 服务就绪时记一条 `stage.service_ready` 事件，数据是 `{ stageId, stageRunId, url }`（`url` 是 `http://127.0.0.1:<端口>`）；没有就绪时记一条 `stage.service_not_ready`，数据是 `{ stageId, stageRunId, reason, exitCode }`（`reason` 为 `exited` 提前退出、`timeout` 超时或 `error` Master 没能启动它，`exitCode` 是提前退出时的退出码，没有时为 `null`），和那条没通过的检查「启动服务」记在一起。同一轮里服务起了不止一次（出错重试、暂停后接着做）时，每次就绪或没有就绪都各记一条。
- 仓库没有登记启动命令时，不起服务，记一条 `stage.no_service` 事件（数据是 `{ stageId, stageRunId }`），命令照常运行，环境里没有 `PORT` 和 `ARES1_SERVICE_URL`。
- Run 详情页在这一阶段的每一轮下面写明服务：已就绪（带地址）、没有就绪、启动中，或者仓库没有登记启动命令、没有服务，下面可以展开服务日志的末尾（最后 50 行，最多 4000 字，前面还有时写明省略了；没有就绪时默认展开）。地址是 Master 本机上的，阶段结束后服务就停了，地址随之失效。事件里这几条事件也都有说明文字。
- API：`GET /api/runs/:id` 的 `services` 是 Run 里写了 `serve: true` 的阶段（命令阶段和验收阶段）每一轮的服务，从旧到新：

```json
{
  "services": [
    {
      "stageRunId": "stage-…",
      "stageId": "e2e",
      "round": 1,
      "state": "ready",
      "url": "http://127.0.0.1:52341",
      "log": "$ npm start\n…\n[ready after 812ms at http://127.0.0.1:52341]",
      "logTruncated": false
    }
  ]
}
```

  `state` 按这一轮最后一条 `stage.service_ready`（`ready`）、`stage.service_not_ready`（`not_ready`）或 `stage.no_service`（`none`）事件；还没有这样的事件、日志却已经有了时，Run 正在执行这一轮就是 `starting`（正在启动），否则看日志：最后一次起服务之后有就绪那一行（`[ready after …ms at <地址>]`）就是 `ready`，地址取自那一行（这些事件还不带 `stageRunId` 时留下的旧 Run 也靠它显示对），没有就是 `not_ready`（就绪之前被停下了）。`url` 只在 `ready` 时有，其余为 `null`。`log` 是服务日志的末尾（最后 50 行，最多 4000 字），没有日志时为空字符串；`logTruncated` 表示前面还有被省略的。还没走到起服务那一步的轮次不列；模板里没有写 `serve: true` 的阶段时是空数组。
- 阶段没有要运行的命令（记 `stage.no_commands`、直接通过）时不起服务。
- 每轮都重新起服务：回退后再走到这一阶段、暂停后接着做、Master 重启后恢复，都会拿一个新端口重新起服务。
- Master 崩溃（不是正常停止，比如被 `kill -9`、机器断电）时，正在运行的服务没人停。Master 重启后这一阶段会拿新端口重新起服务，不受影响。留下的服务：
  - 仓库登记了容器镜像的：服务容器由重启后的 Master 删掉：启动、恢复完 Run 之后清扫一次，之后每天一次，删掉带本数据目录 label、又不属于正在执行的 Run 的服务容器（仓库在这期间去掉了镜像也照样删）；恢复后接着执行的 Run 重新起服务时也先删同名的容器（见「运行环境（容器镜像）」的「异常退出时留下的容器」）。容器删掉后，留下的 docker CLI 进程也随之退出。
  - 没登记镜像的：服务的进程组由重启后的 Master 结束。服务在本机起来后，Master 马上在数据目录的 `data/logs/<Run id>/` 下写一个小文件 `service-<阶段轮次 id>.json`（和服务日志 `serve-<阶段轮次 id>.log` 放在一起），记下 Run id、阶段轮次 id、进程组 id（`pgid`，就是启动命令那个 `/bin/sh` 的 pid）、启动命令（仓库变量的值照样遮掉）、这次开机的标识（Linux 读 `/proc/sys/kernel/random/boot_id`，macOS 读 `sysctl -n kern.bootsessionuuid`，每次开机都换一个；读不到就不记），以及 Master 看到的这组进程，每个进程记 pid 和启动时间（`LC_ALL=C ps -A -o pid=,pgid=,lstart=` 列出来的）。进程在三个时候记：服务刚起来时记 leader；leader 退出时（比如启动命令把服务放到后台后自己退出了）和服务就绪时，再把组里这时的进程补进去。`ps` 列进程时 leader 如果已经退出，列出来的那个 pid 可能已经是别的进程了，就不记它。`ps` 列不出来时，这组进程就是空的。服务停掉、整个进程组都没了之后删掉这个文件，没就绪、被中止也一样。所以 Master 正常停止后不会留下这种文件，留下的都是上一个 Master 来不及停的服务。试运行起的服务不属于任何 Run，不记。
    - 时机：Master 启动时，在恢复上次没做完的 Run 之前清扫一次（这时还没有 Run 在执行，恢复后接着执行的 Run 重新起服务时，旧的那组已经结束了）；恢复完之后和之后每天，和服务容器的清扫一起再各扫一次，跳过正在执行的 Run 的记录（列完进程、发信号之前再看一次，这期间又开始执行的 Run 也跳过）。
    - 怎么判断：只认进程，不认组号。记录里记的进程只要有一个还在这个进程组里，pid 和启动时间都和记录的一样，这组就还是当初的服务，结束它。这样 leader 还在的（启动时间对得上）和 leader 已经退出、留下后台服务的，都能结束。别的情况都不杀，只删记录：
      - 开机标识和现在的对不上：机器重启过（比如断电），当初的服务一个都不会剩下，pid 也从头重新分配了，不管现在有什么进程都不杀。两边有一边读不到开机标识时，只按进程判断。
      - 记录里的进程都不在了，或者 pid 还在但启动时间对不上（pid 已经被别的进程复用）。这时即使有一个进程组的组号和记录的一样、leader 也不在，也不杀：服务结束后，它的 pid 可能给了一个自己建组又退出、留下子进程的进程（比如脱离终端的守护进程、终端里的管道作业），只看组号会把这组当成服务误杀。
      - 记录里没有进程（`ps` 列不出来），无从比对。
      - leader 和进程组都不在了：服务自己结束了。
      - 读不出来的文件也删掉。启动时间只精确到秒，同一秒里起来、又用了同一个 pid 的两个进程分不出来。
    - `ps` 列不出进程时，这一轮什么都不动，记录都留着，在 Master 的输出里写一条警告，下一轮再试。
    - 怎么结束：给整个进程组发 SIGTERM，宽限 5 秒后还有进程就发 SIGKILL，等进程组没了再删记录。SIGKILL 之后 10 秒还没结束的留着记录，这一轮做完后在 Master 的输出里写一条警告，下一轮再试。
    - 记录：每结束一组，在它的 Run 上记一条 `service.leftover_killed` 事件，数据是 `{ runId, stageRunId, pgid, command }`；Run 已经不在数据库里时记成全局事件（看板「事件」页能看到），数据一样。只记录，不通知。

默认的 `self-dev.yaml`（和 Ares.1 仓库自带的 `.ares1/workflows/self-dev.yaml`）里，合并前的 E2E 阶段（id 仍是 `e2e`，名字是「验收」）是写了 `serve: true` 的验收阶段：仓库登记了服务启动命令时，Agent 对着跑起来的服务核对验收标准；没登记时 Agent 用项目自己的命令核对，见下面「验收阶段」的「默认模板的验收」。项目有自己的端到端测试、想用它们时，照模板里的注释把这一阶段改成 `kind: command`（去掉 `agent`），`serve: true` 留着，在 `verify.commands` 里写上命令，就是上面的「起服务再跑命令」。数据目录里已经装好的旧模板不会自动更新，E2E 阶段还是 `kind: placeholder`（照常直接通过），怎样手动更新见「默认模板的验收」里的「更新数据目录里的旧模板」；放在仓库 `.ares1/workflows/` 里的模板跟着代码一起改（见「仓库自带的流程模板」）。命令阶段和验收阶段都有的完整模板见 [`docs/examples/workflows/with-e2e.yaml`](../examples/workflows/with-e2e.yaml)。

## 验收阶段

评审只看 diff，命令阶段又要求项目自己写好端到端测试，很多项目两样都不够：功能写了，跑起来却不对，要等人用的时候才发现。`kind: acceptance` 的验收阶段让 Agent 像使用者一样实际操作跑起来的产品，逐条核对目标里的验收标准，每条都给出证据。没写端到端测试的项目，也能在合并前发现运行时的问题。验收不改代码，没通过就带着证据回到编码：

```yaml
  - id: acceptance
    name: 验收
    kind: acceptance
    agent: claude-reviewer
    serve: true            # 先起仓库登记的服务，让 Agent 对着它核对；不写就没有服务
    inputs: [assessment]   # 带上需求评估的结论（讨论后改过的需求也在里面）；有评估阶段时漏写会给出警告
    # instructions: 重点核对导出的 CSV 能被 Excel 打开
    # on_fail: implement   # 没通过时回到哪个阶段，不写就是前面最近的 Agent 阶段
    # gate: true           # 验收通过后等人审批
```

### 写法

- 验收由 Agent 执行，和评审阶段一样要写 `agent` 或 `agent_candidates`（只能写一个，见「按难度选 Agent」）。此外可以写 `serve`（见下面的「起服务」）、`instructions`（提示词里的「验收要求」，比如要重点看什么、怎么登录测试账号）、`inputs`、`on_fail`、`gate`（以及 `on_reject`）、`escalate` 和 `timeout_minutes`。
- 写这些会报错，模板被停用，看板「配置」页写明原因：
  - `planning: llm` 或 `planning: auto`：验收不拆分，拆分只用在 `kind: agent` 阶段（见「拆分任务」）。
  - 写了命令的 `verify.commands`：验收阶段不运行检查命令，阶段通过与否只看 Agent 的结论。要用命令核对，就另加一个命令阶段（见「命令阶段」）。
- Agent 以可执行命令的权限运行（核对就要运行命令、调用接口、打开页面），不以只读方式运行，所以不要求它的 CLI 支持只读。
- 模板里有需求评估阶段时，`inputs` 要写 `assessment`，否则加载时给出警告（和编码、评审阶段一样）：讨论后修改的需求和评估结论只通过它交给验收 Agent。
- 每一轮的结果存成产物 `acceptance`（见下面的「结果」），后面的阶段可以在 `inputs` 里写 `acceptance` 读到它。
- `on_fail` 不写时，没通过就回到它前面最近的 Agent 阶段（通常是编码）。`on_fail` 指向的不是 Agent 阶段、或者前面根本没有 Agent 阶段时，没有 Agent 按没通过的条目改代码，只会对着同样的代码重新验收，直到回退用完，加载模板时给出警告（和命令阶段一样），模板照常可用。

### 验收 Agent 拿到什么

提示词跟 Master 的语言，中文或英文，并要求 Agent 用同一种语言写结论和证据。里面有：

- 目标，包括其中的验收标准。目标里写了验收标准的，要求逐条核对、`criterion` 照着写；没写的，要求从目标中归纳出几条可以实际核对的标准。
- 阶段的 `instructions` 和 `inputs`（比如需求评估的结论）。
- 相对基线的改动：基线提交（和评审的一样，可以运行 `git diff <基线>...HEAD` 查看）和改动的文件列表及统计。
- 有服务时，服务的地址和端口（环境变量 `ARES1_SERVICE_URL` 和 `PORT`，要拼别的地址或协议时用 `PORT`，比如 `ws://127.0.0.1:$PORT`），要求对着它实际调用接口、运行命令，或者用本机已有的工具（curl、已经装好的浏览器等）打开页面去核对，不要只读代码就下结论，也不要自己停掉或重启服务。没有服务时，写明这个阶段没有启动服务，要求运行项目自己的命令（命令行、脚本、测试）去核对；要把项目跑起来才能核对的，可以按项目文档自己启动，核对完把自己启动的进程都停掉。阶段写了 `serve: true`、仓库却没登记启动命令时，还写明原因（仓库没有登记服务启动命令，环境里也没有 `PORT` 和 `ARES1_SERVICE_URL`），免得 Agent 以为服务漏启动了。
- 从第 2 轮起，上一轮验收的结果，要求重新实际核对上一轮没通过的条目，不沿用上一轮的结论，并在 summary 里说明它们现在是否通过。
- 规则：每条的证据写下做了什么（运行的命令、发出的请求、页面上的操作）和看到了什么（输出、响应、页面上的内容）；只核对，不改文件，不执行 `git commit` 或 `git push`，临时文件放到系统的临时目录。

Agent 最后回复的 JSON（字段名和枚举值在各种语言下都一样）：

```json
{
  "verdict": "fail",
  "checks": [
    { "criterion": "首页能打开", "result": "pass", "evidence": "curl $ARES1_SERVICE_URL/ 返回 200，页面标题是「订单」" },
    { "criterion": "能导出 CSV", "result": "fail", "evidence": "POST /api/export 返回 500，响应是 {\"error\":\"columns is not iterable\"}" },
    { "criterion": "导出后发邮件通知", "result": "skipped", "evidence": "要用真实的邮箱账号，这里没法核对" }
  ],
  "summary": "导出接口报错，其余通过"
}
```

- `result`：核对后达成为 `pass`，没达成为 `fail`；确实没法在这里核对的（比如要用外部账号或真实付款）为 `skipped`，`evidence` 里写明原因。`skipped` 不算没通过。
- `checks` 至少一条，每条的 `criterion`、`evidence` 和 `summary` 都不能为空。`verdict` 要和条目一致：有一条 `fail` 时为 `fail`，没有时为 `pass`。目标以外发现的、让目标没有达成的问题，也作为一条 `fail` 写进 `checks`。
- 没有 JSON、缺字段、`verdict` 和条目对不上，都算输出不合格：带着具体的问题返工，计入 `max_retries`（见下面的「返工或回退用完时」），不算验收没通过。

### 结果

- `verdict` 为 `pass`：阶段通过，进入下一阶段。设了 `gate: true` 时先等人审批，审批在验收通过之后；驳回时回到 `on_reject` 指向的阶段，不写就是前面最近的 Agent 阶段。
- `verdict` 为 `fail`：阶段标为没通过，原因（`failReason`）是 `acceptance`，看板上写「验收没有通过」，侦察摘要（「最近的 Run」）里写「验收第 n 轮没通过」，下面列出没通过的条目和证据（见「侦察」）。Run 回退到 `on_fail` 指向的阶段，交给那个阶段 Agent 的反馈是验收的 summary 和没通过的条目，每条带着证据（通过的和 `skipped` 的不交），编码 Agent 由此知道要改什么、问题是怎么看到的。和评审打回一样计入 `max_loops`，用完后按 `on_exhausted` 处理（见下面的「返工或回退用完时」）。改完再走到验收阶段时是新的一轮，重新验收全部标准。
- 每一轮得出结论（不管通过没有）后，结果作为这一阶段的产物存下来：产物的名字和类型都是 `acceptance`，文件是数据目录的 `data/artifacts/<Run id>/acceptance-<阶段 id>-r<轮次>-<随机串>.json`，内容就是上面的 JSON。同时记一条叫「验收」的检查（`kind` 为 `acceptance`），通过与否看 `verdict`，详情是结论、summary 和每条的结果、证据。输出不合格、Agent 出错、服务没起来的那几次没有结论，不存产物。
- Run 详情页在验收阶段下按轮次列出验收结论、summary 和每一条：✓ 通过、✗ 没通过、– 没有核对，条目下面是证据。验收结果放在这一轮的最上面，Agent 的执行记录在它下面；写了 `serve: true` 的，结果下面是这一轮的服务（见下面「起服务」）。
- 看板的流程图（「配置」页和 Run 详情页）和「说明」页按做的顺序写验收阶段：写了 `serve: true` 的写成「Master 先启动服务，再由 X 对着它逐条核对验收标准，不改代码」，没写的写成「X 运行项目自己的命令逐条核对验收标准，不改代码」。X 是阶段的 Agent，写了不止一个候选时是「按难度从 A、B 中选出的 Agent」，和评审阶段的写法一样。「说明」页讲的是选中的那个仓库：它没登记服务启动命令时，`serve: true` 的验收阶段写成「仓库没登记服务启动命令，不起服务：X 运行项目自己的命令逐条核对验收标准，不改代码」，和 Run 实际的做法一样（见下面「起服务」）。
- API：`GET /api/runs/:id` 的 `acceptance` 是 Run 各个验收阶段每一轮的结果，从旧到新，从产物文件读出：

```json
{
  "acceptance": [
    {
      "artifactId": "art-…",
      "stageRunId": "stage-…",
      "stageId": "acceptance",
      "round": 1,
      "verdict": "fail",
      "checks": [
        { "criterion": "能导出 CSV", "result": "fail", "evidence": "POST /api/export 返回 500……" }
      ],
      "summary": "导出接口报错，其余通过"
    }
  ]
}
```

  `artifactId` 是读出它的产物，`stageRunId`、`stageId`、`round` 是哪个验收阶段的第几轮，`verdict`、`checks`、`summary` 和 Agent 的 JSON 一样。模板里没有验收阶段、或者还没有结论时是空数组。产物文件读不了、内容不合格的跳过，`artifacts` 里照样列着它。

### 验收不改代码

验收 Agent 能执行命令，但不改 Run 的代码，规则和评审完全一样（见上面的「评审阶段不改代码」），由 Master 执行，不只靠提示词：

- 每次验收结束后（Agent 完成、出错、超时或输出不合格），工作目录都会退回到验收开始时的提交：Agent 留下的改动和它自己做的 git commit 都会丢掉，切到了别的分支或游离的 HEAD 时切回 Run 的分支。被 git 忽略的文件（比如 `node_modules`、构建产物）不动。
- 验收进行到一半被打断时也一样：Run 被暂停或取消、Master 被升级重启或崩溃后恢复，都会把 Run 的分支退回到验收开始时的提交（开始前记在验收任务上），再重新验收。打断时没能退回的，记一条 `acceptance.discard_deferred`，数据有验收任务（`taskId`）、验收开始时的提交（`baseCommit`）和失败原因（`error`），Run 再开始执行时先补做这次退回，再检查工作目录（见「Run 什么时候停下来等人」里的「工作目录与记录不一致」）。
- 真的丢掉了东西时，事件列表里记一条 `acceptance.changes_discarded`，数据和评审的 `review.changes_discarded` 一样：这次验收的执行（`attemptId`）、验收开始时的提交（`fromHead`）、结束或被打断时 Run 分支所在的提交（`toHead`，分支被删掉时为 `null`）、被丢掉的提交（`discardedCommits`，新的在前）、有没有未提交的改动（`uncommitted`），以及切到别处时当时检出的分支（`checkedOut`，游离的 HEAD 为 `null`，没切走时没有这个字段）。Run 详情页的事件里把它写成「验收不改代码：丢掉了验收 Agent 留下的 2 个提交、未提交的改动；工作目录回到验收开始时的提交 …」，评审的 `review.changes_discarded` 同样写成「评审不改代码：…」。
- 验收阶段不运行检查命令，也不提交。Agent 一样拿不到 GitHub 和 GitLab 凭据（见「Agent 拿不到 GitHub 和 GitLab 凭据」）。

### 起服务（`serve: true`）

要对跑起来的服务核对时，在验收阶段写 `serve: true`，并在仓库上登记服务启动命令（见上面「登记仓库」的「服务启动命令」）。分配端口、起服务、等就绪、停服务的做法都和命令阶段一样（见上面的「起服务再跑命令」），不同的是：

- 服务就绪后才启动验收 Agent。Agent 的环境里有 `PORT=<端口>` 和 `ARES1_SERVICE_URL=http://127.0.0.1:<端口>`（不带就绪路径），提示词里也写明这个地址；环境照旧没有 GitHub 和 GitLab 凭据。
- 仓库登记了容器镜像时，服务在镜像的容器里运行（容器叫 `ares1-serve-<Run id>-<阶段轮次 id>`，见「运行环境（容器镜像）」的「服务容器」），验收 Agent 仍在本机运行。容器里的端口经 `-p 127.0.0.1:<端口>:<端口>` 映射到本机同一个端口，所以交给 Agent 的 `PORT` 和 `ARES1_SERVICE_URL` 和服务在本机时一样，Agent 在本机用 curl、浏览器等访问这个地址就连到容器里的服务，不用知道服务在容器里。Agent 用 `ares1-run` 起的容器加入服务容器的网络（`--network container:<服务容器名>`），同一个 `ARES1_SERVICE_URL` 在那里也连得上，所以本机缺工具链时，项目的 E2E 测试可以用 `ares1-run` 跑（见「运行环境（容器镜像）」的「Agent 用 ares1-run 在容器里运行命令」）。服务在容器里要监听 `0.0.0.0`，否则映射出来的端口连不上，就绪会超时，Agent 不会启动。
- 停服务：Agent 结束（完成、出错、超时），或者 Run 被暂停、终止，Master 停止时，Master 先停掉整个服务进程组、等它退干净（服务在容器里时再 `docker rm -f` 删掉服务容器），再退回工作目录（见上面的「验收不改代码」），所以服务不会在工作目录退回之后还往里写。每次启动验收 Agent 都重新起服务：返工、出错重试、回退后的新一轮、暂停后接着做、Master 重启后恢复，都拿一个新端口。
- 服务没有就绪（启动命令提前退出，或者过了就绪超时）：不启动 Agent，这一轮的验收任务记为取消。和命令阶段一样多一条没通过的检查「启动服务：<启动命令>」，阶段标为没通过（原因是「检查没有通过」），带着「服务没有就绪」、启动命令、原因和服务输出的末尾回退到 `on_fail` 指向的阶段，计入 `max_loops`。启动命令找不到要运行的程序（退出码 127）时，和命令阶段一样不回退，Run 卡住等环境；登记了容器镜像时，本机找不到 docker、镜像用不了、镜像里缺启动命令的程序也一样卡住。
- 仓库没有登记启动命令时，不起服务，记一条 `stage.no_service` 事件（数据是 `{ stageId, stageRunId }`）。Agent 照常验收，环境里没有 `PORT` 和 `ARES1_SERVICE_URL`，提示词写明没有服务，要求运行项目自己的命令去核对。看板的事件里写成「Agent 不起服务，运行项目自己的命令去核对」（命令阶段的写成命令照常运行）。
- 服务的输出写进数据目录的 `logs/<Run id>/serve-<阶段轮次 id>.log`，同一轮里重新起的服务接着往后写。
- 服务就绪、没有就绪时记的事件（`stage.service_ready`、`stage.service_not_ready`），以及 Run 详情页显示的服务地址、是否就绪和日志末尾，都和命令阶段一样（见上面的「起服务再跑命令」）。

### 出错和费用

- Agent 出错（CLI 报错、超时等）按 `escalate` 处理，和别的 Agent 阶段一样（见「Agent 出错时」）：重试、换 Agent（写了 `agent_candidates` 时只在候选里换），或者卡住等人。额度用尽或被限流不算出错，按 `on_rate_limit` 处理：默认原地等额度恢复，写 `switch_agent` 就换到额度还在的 Agent 接着做（同样只在候选里换），没有可换的才等；Agent 已知额度用尽时不再启动它白试。超时是 `timeout_minutes`；花费照常算进 Run 的花费，`budget_usd` 也照常在每次启动 Agent 之前检查。
- 验收要实际操作产品，比评审花得多、用时长。小改动不一定值得：可以只在需要的模板里加验收阶段，用 `agent_candidates` 按难度交给便宜的 Agent，或者用 `instructions` 说明哪些条目只要粗看。

带注释的示例见 [`docs/examples/workflows/with-e2e.yaml`](../examples/workflows/with-e2e.yaml)：E2E 命令阶段之后、合并之前的验收阶段。

### 默认模板的验收

第一次启动时写进数据目录的默认 `self-dev.yaml`（中文版和 Ares.1 仓库自带的 `.ares1/workflows/self-dev.yaml` 一字不差）在评审之后、合并之前有一个验收阶段，所有用默认模板的项目开箱就在合并前验收：

```yaml
  - id: e2e
    name: 验收
    kind: acceptance
    agent: claude-reviewer     # 以能执行命令的权限运行
    serve: true
    inputs: [assessment]
    on_fail: implement
```

- 阶段 id 沿用以前的 `e2e`，名字是「验收」（英文版是 Acceptance）。Agent 是默认的 `claude-reviewer`：验收要运行命令、调接口，以能执行命令的权限运行，不要求 CLI 支持只读（见上面的「写法」）。换别的 Agent 时也要选能执行命令的，`permission: safe` 的 Agent 不能运行命令，核对不了。
- 仓库登记了服务启动命令：Master 先为这个 Run 起服务，Agent 对着它核对，见上面的「起服务」。
- 仓库没登记启动命令：不起服务，记一条 `stage.no_service`，Agent 照常验收，用项目自己的命令（命令行、脚本、测试）核对。阶段不会因为没有服务而失败，通过与否只看 Agent 的结论，通过后照常进入合并。要让 Agent 对着跑起来的服务核对，就在「仓库」页给仓库登记启动命令（见「登记仓库」的「服务启动命令」）。
- 没通过时带着没通过的条目和证据回到编码，计入 `max_loops`。
- 想用项目自己的端到端测试代替 Agent 验收，照模板里的注释改成 `kind: command`（去掉 `agent`），`serve: true` 留着，写上 `verify.commands`（见「命令阶段」的「起服务再跑命令」）。两样都要时，参照 [`with-e2e.yaml`](../examples/workflows/with-e2e.yaml) 放两个阶段。
- 每个 Run 每一轮多一次验收 Agent 的调用，花费和用时都会增加（见上面的「出错和费用」）。小项目觉得不值得时，可以把这一阶段改成 `kind: placeholder`（去掉 `agent`、`serve`、`inputs` 和 `on_fail`），执行到这里直接通过。

#### 给 Ares.1 自己登记启动命令

Ares.1 用自己仓库的 `self-dev` 模板开发自己时，登记了启动命令，看板和 API 的改动就会被验收 Agent 实际跑一遍。在看板「仓库」页点 Ares.1 仓库的「修改」，在「服务」一栏填：

- 启动命令：`npm run build && node dist/cli.js --home "$(mktemp -d "${TMPDIR:-/tmp}/ares1-accept.XXXXXX")" --port "$PORT"`
- 就绪路径：`/api/health`
- 就绪超时：留空用默认的 120 秒，构建也算在里面，机器慢时调大。

或者用 API（`:id` 是仓库的 id 或名字，见「服务启动命令」）：

```bash
curl -X PATCH http://127.0.0.1:4870/api/repos/<仓库名> \
  -H 'Content-Type: application/json' \
  -d '{"serve": {"command": "npm run build && node dist/cli.js --home \"$(mktemp -d \"${TMPDIR:-/tmp}/ares1-accept.XXXXXX\")\" --port \"$PORT\"", "readyPath": "/api/health"}}'
```

为什么这样写：

- 先构建：`npm run build` 编译 Master 到 `dist/`、构建看板到 `dist/web/`，验收的是这个 Run 的代码，不是正在运行的 Master。
- `--home "$(mktemp -d "${TMPDIR:-/tmp}/ares1-accept.XXXXXX")"`：每次用一个新建的空数据目录，不碰 `~/.ares1` 里的数据，也不和正在运行的 Master 抢同一个数据库。它建在 `$TMPDIR` 下，也就是这个 Run 自己的临时目录里（见「数据目录」的「Run 的临时目录」）；写明模板，是因为 macOS 自带的 `mktemp` 不带模板时不看 `TMPDIR`，`mktemp -d` 会建到系统临时目录里。空数据目录里没有登记的仓库，这个 Master 不会去读 GitHub、GitLab 或调度 Agent；`upgrade.auto` 默认关着，也不会自己升级。
- `--port "$PORT"`：监听 Master 为这个 Run 分配的端口，不用 `config.yaml` 里的 4870（正在运行的 Master 占着它），几个 Run 同时验收时也各用各的端口。`--home`、`--port` 是 `ares1` 命令的参数，以 `src/cli.ts` 为准。
- 就绪路径 `/api/health`：Master 启动完成、开始监听后它就返回 200。验收 Agent 环境里的 `$ARES1_SERVICE_URL` 就是这个 Master 的看板地址，API 在它下面的 `/api/`。
- 验收结束后 Master 停掉整个进程组，临时 Master 收到 SIGTERM 正常退出；临时数据目录留在这个 Run 的临时目录里，随它一起删（Run 完成删掉工作目录时，或者启动时和每天的补删），不用手动清理。每次起服务都新建一个，同一个 Run 验收几轮就有几个，到 Run 结束时一起删掉。以前按 `--home "$(mktemp -d)"` 登记的，在 Linux 上（GNU 的 `mktemp` 看 `TMPDIR`）同样落在 Run 的临时目录里；在 macOS 上仍然建在系统临时目录里、Master 不删（它不知道启动命令在别处建了哪些目录），把启动命令改成上面的写法就行。

保存前可以点「试运行表单里的命令和服务」，确认服务能就绪（见「试运行准备命令和检查命令」）。

#### 更新数据目录里的旧模板

数据目录里已经装好的 `workflows/self-dev.yaml` 不会自动更新。旧版本的 E2E 阶段是 `kind: placeholder`，执行到这里直接通过，照常能用，只是没有验收。想用上验收，任选一种：

1. 手动改：把旧模板里整个 `e2e` 阶段换成上面「默认模板的验收」里的那段 YAML（模板里有需求评估阶段时 `inputs: [assessment]` 要留着，否则加载时警告），保存后 Master 自动重新加载，之后新建的 Run 用新的流程；已经建好的 Run 仍按建 Run 时的模板走。
2. 给 Ares.1 自己用的：删掉数据目录里的 `workflows/self-dev.yaml`，改用仓库自带的 `.ares1/workflows/self-dev.yaml`，它跟着代码更新，以后默认模板再改也不用手动同步（见「从数据目录的模板切换到仓库自带的」）。
3. 让 Master 重新写一份默认模板：只删 `workflows/self-dev.yaml` 不会重新写入，Master 只在启动时发现整个 `workflows/` 目录不存在才写默认模板。所以先停掉 Master，把 `workflows/` 整个目录移走（里面别的模板先备份），再启动 Master，它会按 `config.yaml` 的 `language` 写入新的 `self-dev.yaml`，之后把备份的其他模板放回去。旧模板里自己改过的地方要照着重新改一遍。
