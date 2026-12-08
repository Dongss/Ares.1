# 升级、保活和防止机器睡眠

[返回目录](../running.md)

## 稳定副本和自动升级

自举时，Master 不从开发仓库运行，而是从开发仓库的一份克隆（稳定副本）运行。Run 合并进开发仓库后，稳定副本就落后于它的 origin。这时 Master 不再开始新的 Run，等手上的工作（所有仓库正在执行的 Run 和侦察）做完，再拉取、构建并重启自己；任何一步失败都会回退到旧版本（新版本已经迁移过的数据库怎么处理，见下面的「回退时的数据库」）。

```bash
git clone <开发仓库路径> ~/ares1-stable
cd ~/ares1-stable && npm ci && npm run build
nohup node dist/cli.js --home ~/.ares1 >> ~/.ares1/master.out 2>&1 &
```

然后在 `config.yaml` 里打开自动升级：

```yaml
upgrade:
  auto: true
```

升级过程记在 `~/.ares1/upgrade.log`。如果稳定副本里有本地改动，或者和 origin 分叉了，升级会停下来，等你手动整理好。

回退时复用升级前的依赖，不重新下载。`npm ci` 一开始就会删掉已有的 `node_modules`：npm 源出故障（registry 不可用、网络抖动、代理出错）时，新版本的依赖装不上，旧版本的依赖也没了，回退后起不来；保活脚本只执行 `node dist/cli.js`、不装依赖，也救不回来。所以升级脚本在拉取之前，先把稳定副本里的 `node_modules` 改名成 `node_modules.ares1-prev`（只改名、不复制；上次留下的同名目录先删掉；仓库的 `.gitignore` 忽略它，不算本地改动）。回退时，不管 `git reset` 成没成功，都先删掉新版本留下的、可能只装了一半的 `node_modules`，把备份改名回来，再只执行 `npm run build`，用旧依赖重新构建旧版本的 `dist`，不执行 `npm ci`；只有升级前就没有 `node_modules` 时，才照旧执行 `npm ci && npm run build`。这次构建失败也照样启动旧版本，起不来时照常发通知。观察期满新版本还在运行时，脚本删掉备份；新版本在观察期内以退出码 0 退出时备份留着（它可能把位置交给了下一次升级，下一次升级的脚本也许已经把 `node_modules` 改名成了同一个备份目录），下一次升级开始时再删。

新版本启动后，升级脚本先等它的 `/api/health` 有响应（最多一分钟），没有响应就结束它、回退。有响应以后，脚本不马上退出，而是再观察它一段时间（观察期，默认 5 分钟），每 5 秒看一次进程还在不在，免得新版本在第一次轮询 issue、第一次跑 Run 或侦察时才崩溃，进程一退出，系统就停转了，也没有人知道：

- 观察期内新版本以非 0 的退出码退出（崩溃、未捕获的异常、被信号杀掉）：和启动后没有响应一样处理，记为升级失败，回退到旧版本、重新构建并启动。消息写成「新版本 xxx 启动后 N 分钟内退出（退出码 c），已回退到 yyy」，`detail` 是新版本这次启动写进 `master.out` 的内容。回退后启动的旧版本不再观察。
- 观察期内新版本以退出码 0 退出：说明是有意停止的（有人用 SIGTERM 或 Ctrl-C 停了它，或者它又发现了更新的提交、把自己交给了下一次升级），不回退，脚本照常结束。
- 观察期满新版本还在运行：升级成功，脚本结束。

Master 收到 SIGTERM 或 SIGINT 后停下工作、关闭服务，等已经发出的 webhook 通知发完（最多 10 秒，见「通知」的「webhook」），再关闭数据库，然后以退出码 0 退出；如果停止过程中出错，它把错误打印出来，以退出码 1 退出，这在观察期内同样算崩溃、会回退。`npm test` 里的冒烟测试（`test/cli.smoke.test.ts`）以子进程启动构建出的 Master，检查它能在空数据目录上启动、`/api/health` 有响应、SIGTERM 后以退出码 0 退出，这类问题在合并前就会被检查命令拦下。

所以观察期内要停止 Master，用 SIGTERM（`kill <pid>`、`pkill -f ...`，下面「手动升级」的做法）或 Ctrl-C；用 `kill -9` 强行结束会被当成崩溃，回退到旧版本。观察期的长度由 Master 进程的环境变量 `ARES1_UPGRADE_WATCH` 决定（单位秒，默认 300，设为 0 就不观察），升级脚本从 Master 继承它。

观察期内新版本可能又发起下一次升级，所以 Master 每次把升级脚本复制成数据目录里的 `self-upgrade.sh` 时，都是先写一个临时文件再改名换上去，不会改写还在运行的那一份；脚本自己也把要花时间的步骤都放在一个函数里，bash 先读完整个函数再执行。

新版本启动时就读到了「升级成功」的结果（脚本在启动它之前写下），观察期内崩溃时脚本再写一份失败的结果，回退后的旧版本读到它：失败的目标仍然是新版本的提交，`upgrade.failed` 事件和侦察提示词里的「Master 自动升级失败」一节都照常出现，这个提交也不会再试。

升级的目标是 Master 检查时看到的 origin 最新提交，脚本只快进到这个提交。拉取、构建、启动某个目标失败，或者它在观察期内崩溃后，这个目标只试一次，不会每轮检查都重试；等 origin 有更新的提交再试。例如稳定副本里有和新提交冲突的未跟踪文件时，快进会失败，Master 回退到旧版本接着工作，删掉这些文件后要等下一个新提交才会再升级。

例外是环境问题：升级脚本找不到能用的 node，或者找不到 npm（构建的退出码是 127）时，在结果文件里写 `env: true`，消息写明是运行环境的问题、不是这个提交的问题。Master 照样记下这次失败（`upgrade.failed` 事件带 `env: true`，「最近一次升级失败」也照常更新，并标明是环境造成的），但不把这个提交记成失败过，等一会儿再试同一个提交：第一次等一个检查周期（2 分钟），同一个提交每再因为环境失败一次，等待时间翻一倍，最长 1 小时，免得环境一直坏着时每隔几分钟就停一次 Master、重新构建。等待期间看板「需求」页的升级状态是「跳过」，写明什么时候再试。同一个提交因为环境反复失败时，只有第一次发通知（之后的事件带 `repeated: true`）。升级成功、或者因为别的原因失败后，等待清零。

升级失败的原因会交给 Master 自身仓库的侦察，让系统自己修好坏掉的版本：

- 脚本把出错的输出末尾（最后 60 行，最多约 8000 个字符）写进结果文件的 `detail`：拉取或构建失败时是 `git` 和 `npm` 的输出，新版本启动后没有响应或在观察期内崩溃时是它这次启动写进 `master.out` 的内容（不含之前的旧日志）。
- 下一次启动的 Master 把它放进 `upgrade.failed` 事件数据的 `detail` 字段（看板「事件」页能展开看），并记下「最近一次升级失败」（起点、目标提交、消息、输出末尾、时间，是否因为环境失败），直到有一次升级成功才清掉。
- Master 启动时读稳定副本的 origin（`git remote get-url origin`），判断哪个登记的仓库是它自己的源码：origin 是本地路径时，和仓库的目录比较（都解析符号链接后）；是 GitHub 地址时，和仓库在 GitHub 上的名字比较（不区分大小写）。
- 这个仓库的侦察提示词里，「最近的 Run」前面会多出一节「Master 自动升级失败」，列出目标提交、失败消息和输出末尾（用户目录换成 `~`，因为提案会发到 GitHub），并要求侦察把修复作为最高优先级；如果输出表明是网络、npm 源这类环境问题，就不要硬提代码修复。修复合并后，下一次升级自然成功，这一节随之消失。
- 因为环境失败（结果文件带 `env: true`，见上面）时，这一节的标题改成「Master 自动升级因运行环境失败」，目标提交、失败消息和输出末尾照列，但不再要求侦察优先修复：它写明这次失败和提交的代码无关、Master 会等一会儿自己再试，让侦察不要为此提代码修复，也不要排在其他线索前面；只有输出表明仓库里的脚本（比如 `scripts/find-node.sh`、`scripts/self-upgrade.sh`）本身有缺陷时才提。这样侦察不会把提案名额花在和代码无关的问题上。
- 其他仓库的侦察不受影响；不是从稳定副本运行（比如 `npm run dev`），或者 origin 和哪个仓库都对不上时，什么也不做。

### 换 Node 版本时

用 nvm 这类工具换 Node 版本很平常，但它会删掉旧版本的目录，比如 `~/.nvm/versions/node/v24.22.1`。正在运行的 Master 不受影响（进程已经在内存里），可它的 `process.execPath` 和 PATH 还指向那个目录，它启动的检查命令就找不到 `node`、`npm` 了。Master 这样处理：

- 发现自己的 node 没了：升级检查（每 2 分钟一次，Run 状态变化时也会马上查一次）和每次运行准备命令、检查命令之前，Master 都看一下 `process.execPath` 还在不在。不在了，就不再运行这些命令（Run 停在「运行环境缺少命令」上，见「Run 什么时候停下来等人」，不返工、不耗次数），而是在 `master.out` 里打一行原因，事件里记一条 `master.node_missing`（数据里有原来的 node 路径和当前提交，看板「事件」页能看到），看板「需求」页的升级状态显示原因，然后通过升级脚本在当前版本上重启：目标就是当前提交（事件 `upgrade.started` 的 `from` 和 `to` 相同，带 `reason: node_missing`）。这和自动升级一样交给 `self-upgrade.sh`，但不等手上的 Run 和侦察做完（反正检查命令跑不了），直接停下它们：执行中的 Run 按重启后恢复的流程接着做，因为环境问题卡住的 Run 也会在新的 Master 启动时接着做。这一步不看 `upgrade.auto` 和工作开关：它只是让 Master 活下去，不换版本。不是从稳定副本的构建启动的 Master（比如 `npm run dev`）不能自己重启，只发一条「Master 自动升级失败」的通知，请你手动重启。
- 升级脚本怎么找 node：脚本拿到的是旧 Master 的 node 路径。构建之前、启动之前、回退之前，它都先找一次要用的 node（回退前再找一次，因为这期间 node 可能又换了）。找 node 的办法只在 `scripts/find-node.sh` 一处定义，升级脚本和保活脚本都用它。按顺序取第一个能执行、版本又满足当前 `package.json` 里 `engines.node` 的：
  1. 给定的 node（路径，或者在 PATH 里查的名字）；
  2. PATH 里的每一个 `node`，按顺序；
  3. nvm 的默认版本：`$NVM_DIR`（没设时是 `~/.nvm`）下的 `alias/default`，顺着别名找下去（`lts/*`、别名指向别名都行），解析成已经装好的版本里匹配的最高的一个，支持 `v26`、`26`、`24.22`，`node` 和 `stable` 表示装好的最高版本；
  4. 常见的安装位置：`/opt/homebrew/bin`、`/usr/local/bin`（环境变量 `ARES1_NODE_DIRS` 可以换成别的目录，用冒号分隔）。

  版本只认 `>=X`、`>=X.Y`、`>=X.Y.Z` 这种写法，别的写法（或者没写）就只要求能执行。找到后把它所在的目录放到 PATH 最前面，`npm` 和新启动的 Master 都用这一套，Master 再启动的 Agent 和命令也一样。换用了别的 node 时，`upgrade.log` 里会写一行，说明原来那个为什么用不了、换成了哪个路径、什么版本。
- 都找不到时：构建前找不到，就按环境问题记为升级失败（见上面），回退；回退前也找不到，脚本没法启动 Master，就记日志、发一条系统通知（配了 webhook 的话也发到 webhook，见「通知」的「webhook」）后退出，这时要你手动处理（装了保活的话，保活脚本每分钟用同样的办法再找一次）。
- 升级脚本复制到数据目录运行（`data/self-upgrade.sh`），`find-node.sh` 和发 webhook 通知的 `webhook.sh` 也一起复制过去（`data/find-node.sh`、`data/webhook.sh`），脚本从自己所在的目录读它们，不从安装目录读，免得拉取时被改写。

所以换 Node 版本后什么都不用做：几分钟内 Master 会自己换到新的 node 上重启，卡住的 Run 接着做。只要新的 node 能被上面的办法找到：最稳的是让 nvm 的默认版本（`nvm alias default <版本>`）指向装好的、满足 `engines` 的版本。

### 回退时的数据库

新版本如果带了数据库迁移，一启动就会把数据库（`data/ares1.db`）迁移到新的版本，迁移前先把原来的库备份成同一目录下的 `ares1.db.bak-v<旧版本>-<时间>`。

每份备份都是整个库的完整拷贝，所以只保留最近 5 份：迁移全部成功后，按文件名里的时间（不看修改时间）留下包括这次新建的在内最新的 5 份，更早的删掉。回退只需要最新的一份，多留几份够连续几次升级出问题时排查、手动恢复。只删名字严格是 `ares1.db.bak-v<数字>-<时间>` 的文件；带 `-wal`、`-shm` 后缀的、`.newer-v…`、`.restoring-…`、你自己复制出来改过名的拷贝都不动，想长期留着的备份改个名字（比如在末尾加 `.keep`）就不会被删。删除失败只在 Master 的输出里打一行警告，照常启动。迁移中途失败时不清理，免得反复启动失败做出的备份把回退要用的那份挤掉。

回退只把代码退回旧提交、重新构建，不动数据库，所以回退后启动的旧版本会发现数据库比自己支持的版本新。这时它在数据库所在目录里找版本号正好等于自己所支持版本的备份（`ares1.db.bak-v<N>-*`，`N` 后面紧跟 `-`，有好几份时取时间最新的一份；一次升级跨了好几个迁移也一样，备份的版本号就是旧版本的），找到了就：

- 先把备份复制一份、确认它的版本对得上，再把较新的数据库连同它的 `-wal`、`-shm` 改名成 `ares1.db.newer-v<较新的版本>-<时间>`（`-wal`、`-shm` 的后缀照原样保留），留着不删，以后再升级时可以找回；
- 把备份的那份副本换成 `ares1.db`，打开后照常工作，备份本身不动；
- 在 Master 的输出（`master.out`）里打一行说明，写明恢复了哪个备份、较新的库移到了哪里，事件列表里记一条 `store.backup_restored`（看板「事件」页能看到，写明恢复了哪个备份），数据里有 `backup`、`movedTo`、`fromVersion`（较新的库的版本）和 `toVersion`（恢复后的版本）。

代价是新版本迁移以后记下的进度都会丢掉，通常就是观察期内它做的事：推进过的 Run、侦察、事件等等。恢复后 Run 的记录会比工作目录旧，这交给现有的工作目录一致性检查（见「Run 什么时候停下来等人」里的「工作目录与记录不一致」）：Run 再开始执行时，记录对不上的就结束、标为失败，从 issue 来的 Run 随后自动重做（见「Run 失败后自动重做」）；对得上的照常接着做。不另做处理。

找不到版本号正好匹配的备份时（比如只有更早版本的 `ares1.db.bak-v1-…`），旧版本和以前一样拒绝启动，报「数据库版本比当前 Master 支持的更新」，错误信息里写明备份所在的目录和文件名格式，数据库文件原样不动；备份的实际版本和文件名对不上、复制失败时也一样拒绝启动，不再试别的备份。这时可以升级 Master，或者手动处理：停掉 Master，把 `ares1.db` 和它的 `-wal`、`-shm` 移开，挑一份版本不超过当前 Master 支持版本的备份复制成 `ares1.db`（版本更早的会在启动时再迁移上来）。

这一步在 Master 打开数据库时做，不只在自动升级回退时生效：保活脚本拉起的旧版本、你手动退回旧版本启动时都一样。所以如果你有意用了一段时间新版本，再手动降级，也会恢复到当时迁移前的备份，丢掉那之后的进度。较新的库还以 `ares1.db.newer-v…` 留着：重新升级到新版本后，停掉 Master，把 `ares1.db` 和它的 `-wal`、`-shm` 移开，把 `.newer-v…` 那个文件（连同同名带 `-wal`、`-shm` 后缀的文件，如果有的话）改回 `ares1.db`（及 `ares1.db-wal`、`ares1.db-shm`），再启动即可找回。

## 保活

升级脚本只在观察期内看着 Master，观察期一过就退出了。之后 Master 崩溃、被 `kill -9`、被系统杀掉（比如内存不够），或者机器重启、用户注销，都没有人把它拉起来，系统就停转了。`scripts/keepalive.sh` 补上这一块：交给系统的定时机制每分钟调用一次，每次只检查一次就退出，Master 停了就把它启动起来。

```bash
scripts/keepalive.sh <安装目录> <数据目录> [<端口>] [<node 路径>] [<通知标题>]
```

- 安装目录：稳定副本，要已经构建过（有 `dist/cli.js`）。
- 数据目录：和启动 Master 时的 `--home` 一样。Master 要用 `--home <数据目录>` 启动（本文的启动命令都是这样），脚本靠命令行里的 `dist/cli.js --home <数据目录>` 认出它。
- 端口：不传或传空字符串时，读 `config.yaml` 顶层的 `port`，读不到就用 4870。
- node 路径：不传（或传空字符串）时用 PATH 里的 `node`。给定的 node 不存在、不能执行，或者版本不满足安装目录 `package.json` 里的 `engines.node` 时，脚本用和升级脚本一样的办法（`scripts/find-node.sh`，见「换 Node 版本时」）换一个：PATH 里的其他 `node`、nvm 的默认版本、常见的安装位置，并在 `keepalive.log` 里写一行换成了哪个。脚本把最后用的 node 所在的目录放到 PATH 最前面再启动 Master，Master 和它启动的 Agent 用同一个 node。
- 通知标题：系统通知和 webhook 通知的标题，默认 `Master`。
- 日志和通知的语言按 `config.yaml` 的 `language`。

每次调用按顺序判断：

1. `http://127.0.0.1:<端口>/api/health` 有响应：什么也不做，退出 0，也不写日志，免得每分钟一行把日志撑大。`config.yaml` 的 `listen` 填了别的地址时，Master 也照常在 127.0.0.1 上应答，这个请求算本机请求，不用令牌（见「人不在机器前：远程打开看板」）。
2. 有正在进行的自动升级（有命令行里同时带 `self-upgrade.sh` 和这个数据目录的进程）：不插手，退出 0。升级脚本自己会停掉、启动或回退 Master，观察期也归它管，保活脚本这时再启动一个，就会有两个 Master 用同一个数据目录。升级脚本退出（观察期满，或者回退完）以后，保活脚本才接着看管。
3. 另一次调用正在进行（数据目录里有 `keepalive.lock` 目录）：退出 0。所以连续或同时调用两次只会启动一个 Master。锁目录超过 5 分钟还在，说明是被强行结束的调用留下的，会被清掉。
4. 有命令行带 `dist/cli.js --home <数据目录>` 的进程，但 health 没有响应（卡住了，或者还在启动）：不强行结束它，只在日志里记一笔，退出 0。真卡死了要你看 `master.out` 自己处理。
5. 端口被别的进程占着（连得上，但不是 Master 的 health）：不启动，在日志里记一笔，发一条系统通知，退出 0。
6. 其他情况：在安装目录里用和升级脚本一样的方式启动 Master（`nohup node dist/cli.js --home <数据目录> >> <数据目录>/master.out 2>&1 &`），最多等一分钟看 health 有没有响应。有响应就在 `keepalive.log` 里写一行带时间的记录（pid、几秒后有响应）。启动的 Master 退出了，或者一分钟内没有响应，也写一行，并发一条系统通知，脚本以退出码 1 结束；启动后没响应的进程不会被结束，下一次调用按第 4 条处理。

只看端口不够：两个 Master 用同一个数据目录很危险。Master 启动时先恢复 Run 的状态、再监听端口，第二个实例在发现端口被占之前就已经改了数据库。所以只要有这个数据目录的 Master 进程（卡住的、正在启动的、手动启动的），保活脚本就不会再启动一个。

系统通知和升级脚本一样：有 `osascript` 就用它，否则有 `notify-send` 就用它，都没有就不发。配置了 `notify.webhook` 时，同一条通知也 POST 到 webhook（`kind` 为 `master_down`，`eventType` 为 `keepalive.alert`），用的是最近一次运行的 Master 留在数据目录 `webhook.curl` 里的设置，人不在这台机器前、或者在没有桌面的服务器上也能收到；发送失败只在 `keepalive.log` 里记一行 curl 的退出码（见「通知」的「webhook」）。同一次停转只通知一次（系统通知和 webhook 都是）：数据目录里的 `keepalive.notified` 记着已经通知过，Master 重新有响应后删掉，之后再起不来会再通知。找不到安装目录、能用的 node 或 curl 时也记日志、发通知（找不到 curl 时发不了 webhook）。

所以：

- Master 崩溃、被 `kill -9`、被系统杀掉之后，下一次调用（最多一分钟）就把它拉起来；机器重启或重新登录后，定时任务一跑也会把它拉起来。正在执行的 Run 由新启动的 Master 照常恢复。
- 新启动的 Master 发现上一个是异常退出的，会在事件里记一条 `master.restarted`，看板「事件」页能看到，写明上一个 Master 的 pid 和启动时间。Master 启动时在数据目录写 `data/master-running.json`（pid 和启动时间），正常停止（SIGTERM、Ctrl-C、交给自动升级）时删掉；启动时发现它还在，说明上一个没有正常停止（崩溃、`kill -9`、被系统杀掉、断电），事件数据里是上一个 Master 的 `pid` 和 `startedAt`。不管是保活脚本、升级脚本还是你自己启动的，都一样记。
- 观察期内新版本崩溃仍由升级脚本回退；回退后旧版本也起不来时，升级脚本发通知后退出，之后保活脚本每分钟再试一次。
- 想有意停掉 Master（比如下面的「手动升级」），要先停掉定时任务，否则一分钟内它又会被拉起来，做完再打开。

下面的例子假设稳定副本在 `~/ares1-stable`、数据目录是 `~/.ares1`，换成你自己的路径。定时任务的 PATH 很短，例子里都显式设了 PATH，要包含 node、git、gh 和用到的 Agent CLI（claude、cursor-agent、codex、gemini、opencode）所在的目录（用 `command -v node git gh claude cursor-agent codex gemini opencode` 查）；node 不在 PATH 里时，也可以作为第四个参数传进去。

node 参数怎么填最稳：

- 最好不传，或者只写 `node`，在 plist、systemd 单元或 crontab 的 PATH 里给出 node 所在的目录。也可以干脆不管：PATH 里找不到时，脚本会去找 nvm 的默认版本和 `/opt/homebrew/bin`、`/usr/local/bin`。
- 用 nvm 时，不建议把带版本号的路径（比如 `~/.nvm/versions/node/v24.22.1/bin/node`）作为参数传进去或写进 PATH：nvm 换版本时会删掉它。写了也不会因此停转（这个路径没了，脚本会换一个并记一行日志），但每次启动都要多找一遍，日志里也会一直提醒。
- 换了 Node 版本以后，确认 `nvm alias default` 指向的是装好的、满足 `engines` 的版本，这样升级脚本和保活脚本都能找到它。

### macOS：launchd

存成 `~/Library/LaunchAgents/com.ares1.keepalive.plist`。launchd 不展开 `~` 和 `$HOME`，路径要写全（下面的 `/Users/me` 换成你的用户目录）：

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.ares1.keepalive</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>/Users/me/ares1-stable/scripts/keepalive.sh</string>
    <string>/Users/me/ares1-stable</string>
    <string>/Users/me/.ares1</string>
  </array>
  <key>StartInterval</key>
  <integer>60</integer>
  <key>RunAtLoad</key>
  <true/>
  <!-- 必须为 true：否则脚本一结束，launchd 会把同一进程组里刚启动的 Master 一起杀掉 -->
  <key>AbandonProcessGroup</key>
  <true/>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/Users/me/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <!-- 脚本平时什么也不输出，只有参数错了才往这里写 -->
  <key>StandardErrorPath</key>
  <string>/Users/me/.ares1/keepalive.err</string>
</dict>
</plist>
```

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.ares1.keepalive.plist   # 打开
launchctl bootout gui/$(id -u)/com.ares1.keepalive                                   # 停掉
```

LaunchAgent 在你登录后运行，机器重启后要登录才会把 Master 拉起来（可以打开自动登录）。

### Linux：systemd timer

用户级的单元，`~/.config/systemd/user/ares1-keepalive.service`：

```ini
[Unit]
Description=Ares.1 keepalive

[Service]
Type=oneshot
ExecStart=/bin/bash %h/ares1-stable/scripts/keepalive.sh %h/ares1-stable %h/.ares1
# 必须设：否则脚本一结束，systemd 会把同一个 cgroup 里刚启动的 Master 一起清掉
KillMode=process
Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin
```

`~/.config/systemd/user/ares1-keepalive.timer`：

```ini
[Unit]
Description=Ares.1 keepalive every minute

[Timer]
OnCalendar=minutely

[Install]
WantedBy=timers.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now ares1-keepalive.timer   # 打开
loginctl enable-linger "$USER"                         # 注销后、开机还没登录时也运行
systemctl --user stop ares1-keepalive.timer            # 停掉（disable 后开机也不再运行）
```

不打开 linger 的话，用户注销后用户级的 systemd 会停掉，定时任务不再运行。Master 留在 keepalive 服务的 cgroup 里，下一次触发时 systemd 会提示有残留的进程（`Found left-over process`），不影响运行。没有桌面会话时 `notify-send` 发不出去，看 `keepalive.log`；想在别处收到 Master 停了的通知，配置 `notify.webhook`（见「通知」的「webhook」）。

### Linux：cron

没有 systemd 时用 cron（`crontab -e`），每分钟一次：

```
PATH=/usr/local/bin:/usr/bin:/bin
* * * * * /bin/bash "$HOME/ares1-stable/scripts/keepalive.sh" "$HOME/ares1-stable" "$HOME/.ares1"
```

cron 不会在任务结束后结束它启动的进程。停掉时把这一行注释掉。机器重启后 cron 起来就会接着调用。

## 防止机器睡眠

保活只管 Master 停了把它拉起来，管不了机器睡眠：机器睡着时 Master 还在，但什么也做不了，Run 停在半路，用时被拉长（睡眠的部分在 Run 的用时里单独算作「机器睡眠」，见下面的「记录机器睡眠」）。跑在一台每天晚上和周末都睡眠的笔记本上，Master 一天大部分时间都停着。所以工作开关开着时，Master 自己向系统申请「不要睡眠」。

规则：

- 只在三件事同时成立时持有这个锁：`config.yaml` 的 `keep_awake` 开着（默认开）、工作开关开着、Master 在运行。关掉工作开关、把 `keep_awake` 改成 `false`（保存后随配置重新加载立即生效，不用重启）或者 Master 退出时放开；重新打开时立即再申请。
- 锁由 Master 起的一个子进程持有，结束这个子进程就放开。子进程跟着 Master 的 pid：Master 崩溃或被 `kill -9`，它也会自己退出，不会留下一直不让睡眠的锁。
- 子进程意外退出（不是 Master 结束它的）时，Master 在输出里记一行（以 `[防睡眠]` 开头，英文为 `[keep awake]`），等一会儿再起：第一次等 5 秒，之后每次翻倍，最多 5 分钟；一次连续运行满 5 分钟后再退出，又从 5 秒算起。等的期间配置重新加载不会提前重起；关掉工作开关会取消这次等待，再打开时立即重新申请。
- 自动升级或重启后，新的 Master 启动时按当时的配置和工作开关重新申请，旧 Master 的子进程随它一起退出。

各个平台的做法：

- macOS：起 `caffeinate -i -s -w <Master 的 pid>`。`-i` 防止空闲睡眠，`-s` 插着电源时防止系统睡眠，`-w` 让它在 Master 退出时跟着退出。`caffeinate` 是系统自带的。
- Linux：起 `systemd-inhibit --what=idle:sleep --who=ares1 --why=<说明> --mode=block /bin/sh -c '<循环>'`，阻止空闲和睡眠（`systemd-inhibit --list` 能看到它）。循环每 10 秒看一次 Master 和 `systemd-inhibit` 自己还在不在，有一个不在就退出，锁随之放开；不用 `sleep infinity`，否则 Master 被 `kill -9` 后锁会一直留着。需要 systemd（logind）：没有 systemd 的机器（比如容器里）上 `systemd-inhibit` 起来就失败，Master 按上面的规则隔一会儿重起，`master.out` 里会一直有 `[防睡眠]` 的记录，这时把 `keep_awake` 设成 `false`。
- 其他平台，或者 PATH 里找不到 `caffeinate`、`systemd-inhibit`：不报错，Master 照常工作，在事件列表里记一条全局事件 `master.keep_awake_unavailable`（看板「事件」页能看到，标成橙色，写明「这台机器上没法阻止睡眠」和原因；见上面的「全局事件」），数据是 `{ platform, reason, program }`：`platform` 是 Node 的平台名（如 `win32`），`reason` 是 `unsupported_platform`（不是 macOS 或 Linux）或 `program_missing`（找不到程序，这时 `program` 是程序名）。每次 Master 启动最多记一条；装好程序后，下次打开工作开关或配置重新加载时就会用上。

`/api/health` 的 `keepAwake` 说明现在的情况，看板据此在「统计」页的「能干活的时间」面板里写一句（见下面的「能干活的时间」）：「Master 正在阻止这台机器睡眠（caffeinate）」，「没有阻止这台机器睡眠」加上原因（`keep_awake` 关着、工作开关关着），防睡眠的程序意外退出、等着重起，或者「这台机器上没法阻止睡眠」加上原因（只支持 macOS 和 Linux、PATH 里找不到程序），没法阻止时标成橙色。字段：

- `state`：`active`（持有锁）、`off`（这台机器能阻止睡眠，但现在没有持有）或 `unavailable`（这台机器上做不到）。
- `reason`：`active` 时为 `null`；`off` 时是 `disabled`（`keep_awake: false`）、`not_working`（工作开关关着）、`restarting`（子进程意外退出，等着重起）或 `stopped`（Master 正在退出）；`unavailable` 时是 `unsupported_platform` 或 `program_missing`。
- `program`：这台机器上用的程序（`caffeinate` 或 `systemd-inhibit`），其他平台为 `null`。

软件做不到的部分：

- macOS 合上盖子（没有接外接显示器时）或者用电池时，不管有没有这个锁都会睡眠，`-s` 只在插着电源时有效，软件绕不过去。
- 要让 Master 晚上和周末也干活，就把机器插上电、不合盖放着（或者合盖接外接显示器），或者把 Master 跑在一台常开的机器上（台式机、服务器）。
- 锁只阻止睡眠，不阻止关机、重启和注销；那之后靠「保活」把 Master 拉起来。

### 记录机器睡眠

不管有没有阻止睡眠、工作开关开没开，Master 都记下机器什么时候睡着了：

- Master 每 30 秒看一次时钟。它的定时器跟着一个机器睡着时停走的时钟，睡眠期间到点的那次要等机器醒来才执行，这时墙上时钟已经走过了整个睡眠。所以相邻两次看时钟隔了超过 2 分钟，就认为机器在这两次之间睡着了：从前一次到后一次。只是稍晚一点（Master 忙）不会被当成睡眠。
- 合并：macOS 睡着时大约每 15 分钟短暂唤醒几秒到一两分钟（DarkWake），一夜会被切成几十段。一段睡眠结束后，机器醒着不超过 5 分钟又睡着的，算同一次睡眠，延长上一段。所以机器醒来满 5 分钟后才记下这次睡眠；Master 在这之前停止（正常退出、交给自动升级）时，停止前把它记下。Master 崩溃时还没记下的那段就丢了。
- 记下的是一条全局事件 `master.slept`（看板「事件」页能看到，写明从几点到几点、睡了多久；见上面的「全局事件」），数据是 `{ from, to }`（ISO 时间）：`from` 是睡着前最后一次看时钟，`to` 是醒来后第一次，所以比实际睡眠多算最多 30 秒。
- Master 没在运行的时间不算睡眠：它检测不到。Master 启动后的第一次看时钟只记下时间，不和上一个 Master 比；机器关机、Master 停着的时间都不会记成睡眠。
- 系统时间被往回调时，之前看到的那段睡眠立即记下，往回调本身不算什么。往前调超过 2 分钟会被当成一次睡眠；`Ctrl-Z` 暂停 Master 进程也一样。

Run 的用时里，机器睡眠单独算作一部分「机器睡眠」（英文为 Machine asleep），不再算进排队、停工或别的部分：

- 先从其他各部分扣掉：排队（以及其中的停工、等目标分支修好、错开等待）、暂停、卡住等人（包括评估的讨论）、等审批和 Agent 执行，每个部分只减去落在自己那几段时间里的睡眠。排队的那段先扣掉睡眠，醒着的时间里再分出停工，然后分出等目标分支修好（见「目标分支本身坏了时」），余下的再分出错开等待（见「同时执行几个 Run」）。同时执行的几个 Agent 各自扣掉各自那段里的睡眠。
- 「机器睡眠」是睡眠和这个 Run 已经计入的时间的交集：结束了的 Run 是从创建到结束；没结束的只算已经结束的时段（到最近一次状态变化为止，加上已经结束的 Agent 执行和已经决定的审批），和其他部分一样，正在进行的那段不算。几条睡眠记录重叠时只算一次。落在检查、合并这些不属于任何部分的时间里的睡眠也算在里面。
- 总用时不变，仍然是从创建到结束，睡眠也包括在内。
- 看板 Run 详情页的用时和侦察摘要都列出这一项；issue 结束评论里的用时单独列一组「机器睡眠」，不算进「排队」或「等人」。迭代的用时里「其中 Agent 执行的时间」也扣掉了睡眠。
- API `GET /api/runs/:id` 的 `times.sleptMs` 是它的毫秒数，其他各部分（`agentMs`、`queuedMs` 等）都已经扣掉了睡眠。
- 读的是全局事件 `master.slept`：`from`、`to` 读不出时间，或者 `to` 不晚于 `from` 的记录不算。

### 能干活的时间

Run 的用时只说明一个 Run 慢在哪里；整个 Master 一段时间里有多少能干活，另外算：一段时间分成三部分，加起来正好等于这段时间。

- 能干活：工作开关开着、机器醒着。
- 开关关着：先算，规则和 Run 用时里的「停工」相同：第一次打开或关闭工作开关之前算开着；这段时间开始时的状态由它之前最后一次切换决定（比如前一天关掉、一直没打开，这段时间从一开始就算关着）。开关关着期间机器睡着了，也算开关关着：开关开着才会有新的活开始。
- 机器睡眠：开关开着期间的睡眠。几条睡眠记录重叠的部分只算一次，超出这段时间的部分剪掉。读的是全局事件 `master.working` 和 `master.slept`，读不出的记录不算，和 Run 的用时一样。
- Master 没在运行的时间（停掉了、机器关机了）检测不到，算在能干活里；所以 Master 经常停着时，这个比例偏高。

API `GET /api/availability` 返回最近 24 小时和最近 7×24 小时的这三部分，两段都到现在为止。它说的是整个 Master，没有参数，不受统计页的时间范围和仓库筛选影响：

```json
{
  "at": "2026-12-03T09:00:00.000Z",
  "day": {
    "from": "2026-12-02T09:00:00.000Z",
    "to": "2026-12-03T09:00:00.000Z",
    "totalMs": 86400000,
    "workingMs": 50400000,
    "switchedOffMs": 14400000,
    "sleptMs": 21600000
  },
  "week": { "from": "2026-11-26T09:00:00.000Z", "to": "2026-12-03T09:00:00.000Z", "...": "同上" }
}
```

- `at`：算的时刻（ISO），也是两段时间的终点。
- `day`、`week`：最近 24 小时、最近 7×24 小时。`from`、`to` 是起止时间（ISO），`totalMs` 是整段的毫秒数，`workingMs`、`switchedOffMs`、`sleptMs` 分别是能干活、开关关着、机器睡眠的毫秒数，三者之和等于 `totalMs`。

看板上：

- 「统计」页最上面（时间范围和仓库筛选的上方，不受它们影响）是「能干活的时间（最近 7 天）」面板：一条按比例分段的横条，下面三行「能干活」「开关关着」「机器睡眠」，各自的时长和占比。占比取整数，按最大余数分配，三者加起来正好是 100%；大于 0 却不到 1% 的写成「<1%」。再下面一行写防睡眠现在的状态（见上面 `/api/health` 的 `keepAwake`）。最近 7 天开关开着时机器睡眠超过 30% 时，附一句提示：合盖或用电池时 macOS 照样会睡，要让 Master 晚上和周末也干活就插电、不合盖，或者跑在常开的机器上（就是上面「软件做不到的部分」）。
- 首页：最近 24 小时里开关开着时机器睡眠超过 30%（正好 30% 不算）时，在最上面显示一个橙色的提示「机器睡得太多」，写明开关开着时机器睡了多久、占多少，这些时间 Master 本可以干活却什么也做不了，以及能干活的只有多久、占多少；接着是同样的插电、不合盖的建议和到统计页的链接。这台机器上没法阻止睡眠，或者 `keep_awake` 关着时，先写明这一点。不超过 30% 时不显示。
- 两处在记下睡眠（`master.slept`）、打开或关闭工作开关（`master.working`）、配置重新加载（`config.reloaded`）、发现没法阻止睡眠（`master.keep_awake_unavailable`）时刷新；两段时间都到现在为止，没有事件时也每 5 分钟刷新一次，所以一夜的睡眠移出最近 24 小时后，首页的提示自己消失。

## 手动升级

没有打开自动升级时，按下面的步骤升级。停止 Master 时，正在执行的 Run（每个仓库最多 `concurrency.per_repo` 个）都会按开始执行的先后回到队首。打开了保活的定时任务时，先停掉它（见上面的「保活」），升级完再打开，否则停掉的 Master 会在构建过程中被拉起来。

```bash
pkill -f "dist/cli.js --home $HOME/.ares1"
cd ~/ares1-stable && git pull --ff-only && npm ci && npm run build
nohup node dist/cli.js --home ~/.ares1 >> ~/.ares1/master.out 2>&1 &
```
