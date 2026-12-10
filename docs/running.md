# 运行和升级

运行、配置和升级的说明按主题分在 `docs/running/` 下的几个文件里。改了行为、配置或 API 时，更新对应的主题文件；加了新的主题时，新建一个文件，并在这里加一行。

## 主题

- [安装和数据目录](running/install.md)：安装和启动 Master，HTTP API 怎样挡住网页发来的请求，数据目录里有什么，原始日志的保留期，Run 的临时目录（数据目录下的 `tmp/<Run id>/`，随 Run 的工作目录一起删），磁盘空间（定期查看各磁盘的剩余空间，偏低和恢复记成 `master.disk_low`、`master.disk_ok`，各通知一次，看板首页提示；偏低时立刻清理，数据目录所在的磁盘仍然不够时从最早结束的开始提前删原始日志，排队的 Run 和自动侦察等空间恢复），全局事件。
- [接入新项目和登记仓库](running/repos.md)：接入新项目的每一步和对应的 API，登记仓库，运行环境（容器镜像），服务启动命令。
- [仓库的环境变量和私密文件](running/repo-env.md)：给仓库的命令、服务和 Agent 用的环境变量和私密文件，以及它们怎样打码。
- [探测和试运行命令、设置需求来源、仓库自带的流程模板](running/repo-setup.md)：按项目文件探测准备命令和检查命令，试运行，在看板上设置仓库的需求来源，提交在仓库里的流程模板。
- [需求来源：GitHub](running/github.md)：接入 GitHub，侦察和迭代，拉取 GitHub 上的新提交，目标分支在 GitHub 上的 CI（`repo.target_ci`），在 issue 上处理 Run，失败后自动重做，只信任仓库成员，Agent 拿不到凭据。
- [需求来源：GitLab](running/gitlab.md)：登记 GitLab 仓库，gitlab 段的字段，权限，通过 MR 交付，和 GitHub 不一样的地方，目标分支在 GitLab 上的 CI。
- [需求来源：Gitea 和 Forgejo](running/gitea.md)：登记 Gitea、Forgejo 和 Codeberg 上的仓库，gitea 段的字段，令牌要哪些权限、怎样交给 Master（启动环境、保活脚本），Agent 拿不到令牌，受信任的作者，和 GitHub 不一样的地方（没有 CLI、关成不做靠标签、还不支持 PR 和 CI）。
- [需求来源：本地提案池](running/local-backlog.md)：不用 GitHub、GitLab 和 Gitea 时的本地提案池：配置，推送到 git 远端，侦察怎么调度，人写需求，自动采纳，自动重做，迭代和 API。
- [Agent：CLI、按难度选、出错和拆分任务](running/agents.md)：Agent 用的 CLI（本机装没装这些 CLI，没有能用的 Agent 时首页和说明页的提示，试跑 Agent，Codex CLI，在看板上和用 API 新增、修改、停用、删除 Agent），按难度选 Agent，Agent 出错时怎么办，额度用完时换另一家 Agent，拆分任务。
- [评审、命令和验收阶段](running/stages.md)：评审阶段不改代码，命令阶段和起服务，验收阶段的写法、结果和默认模板的验收。
- [Run：回退用完、并行、合并冲突和等人](running/runs.md)：返工或回退用完时，同时执行几个 Run，合并冲突，Run 什么时候停下来等人，目标分支本身坏了时（在基线提交上复核失败的命令，`repo.target_broken`、`repo.target_fixed` 事件，看板上的提示），目标分支坏着时 Run 停下来等它修好（不失败、不消耗返工和重做次数，修好后自动接着做，`run.waiting_target` 事件，用时里的「等目标分支修好」），磁盘空间偏低时排队的 Run 不开工、自动侦察不启动（空间恢复后自动接着做，`run.waiting_disk` 事件，用时里的「等磁盘空间」）。
- [通知：系统通知、webhook 和测试通知](running/notify.md)：哪些事会通知人，webhook，测试通知。
- [远程访问](running/remote.md)：人不在机器前时远程打开看板：选一种连法，监听地址，访问令牌，登录和登出，限速，明文 HTTP 的风险。
- [升级、保活和防止机器睡眠](running/upgrade.md)：稳定副本和自动升级，换 Node 版本，回退时的数据库，保活（launchd、systemd timer、cron），防止机器睡眠，手动升级。

## 原来的各节在哪里

| 节 | 文件 |
|---|---|
| 安装和启动 | [install.md](running/install.md#安装和启动) |
| 数据目录 | [install.md](running/install.md#数据目录) |
| 数据目录：Run 的临时目录 | [install.md](running/install.md#run-的临时目录) |
| 接入新项目 | [repos.md](running/repos.md#接入新项目) |
| 登记仓库 | [repos.md](running/repos.md#登记仓库) |
| 登记仓库：运行环境（容器镜像） | [repos.md](running/repos.md#运行环境容器镜像) |
| 登记仓库：服务启动命令 | [repos.md](running/repos.md#服务启动命令) |
| 登记仓库：仓库的环境变量 | [repo-env.md](running/repo-env.md#仓库的环境变量) |
| 登记仓库：仓库的私密文件 | [repo-env.md](running/repo-env.md#仓库的私密文件) |
| 登记仓库：按项目文件探测检查命令和准备命令 | [repo-setup.md](running/repo-setup.md#按项目文件探测检查命令和准备命令) |
| 登记仓库：试运行准备命令和检查命令 | [repo-setup.md](running/repo-setup.md#试运行准备命令和检查命令) |
| 登记仓库：在看板上设置仓库的需求来源 | [repo-setup.md](running/repo-setup.md#在看板上设置仓库的需求来源) |
| 仓库自带的流程模板 | [repo-setup.md](running/repo-setup.md#仓库自带的流程模板) |
| 接入 GitHub | [github.md](running/github.md#接入-github) |
| 接入 GitLab | [gitlab.md](running/gitlab.md#接入-gitlab) |
| 不用 GitHub 时 | [local-backlog.md](running/local-backlog.md#不用-github-时) |
| Agent 用的 CLI | [agents.md](running/agents.md#agent-用的-cli) |
| 按难度选 Agent | [agents.md](running/agents.md#按难度选-agent) |
| Agent 出错时 | [agents.md](running/agents.md#agent-出错时) |
| 拆分任务 | [agents.md](running/agents.md#拆分任务) |
| 评审阶段不改代码 | [stages.md](running/stages.md#评审阶段不改代码) |
| 命令阶段 | [stages.md](running/stages.md#命令阶段) |
| 验收阶段 | [stages.md](running/stages.md#验收阶段) |
| 返工或回退用完时 | [runs.md](running/runs.md#返工或回退用完时) |
| 同时执行几个 Run | [runs.md](running/runs.md#同时执行几个-run) |
| 合并冲突 | [runs.md](running/runs.md#合并冲突) |
| Run 什么时候停下来等人 | [runs.md](running/runs.md#run-什么时候停下来等人) |
| 通知 | [notify.md](running/notify.md#通知) |
| 人不在机器前：远程打开看板 | [remote.md](running/remote.md#人不在机器前远程打开看板) |
| 稳定副本和自动升级 | [upgrade.md](running/upgrade.md#稳定副本和自动升级) |
| 保活 | [upgrade.md](running/upgrade.md#保活) |
| 防止机器睡眠 | [upgrade.md](running/upgrade.md#防止机器睡眠) |
| 手动升级 | [upgrade.md](running/upgrade.md#手动升级) |
