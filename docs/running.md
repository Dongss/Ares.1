# 运行和升级

运行、配置和升级的说明按主题分在 `docs/running/` 下的几个文件里。改了行为、配置或 API 时，更新对应的主题文件；加了新的主题时，新建一个文件，并在这里加一行。

下面每个主题只有一行，只用一句话概括它管哪些方面，不写具体行为、事件名和细节，这样并行的 Run 不会都来改同一行。已有主题里的新行为只改对应的主题文件，不改这里那一行；只有新增主题文件时才在这里加一行。

## 主题

- [安装和数据目录](running/install.md)：安装和启动、HTTP API 的防护、数据目录、原始日志、临时目录、磁盘空间、全局事件。
- [接入新项目和登记仓库](running/repos.md)：接入新项目的步骤、登记仓库、运行环境、服务启动命令。
- [仓库的环境变量和私密文件](running/repo-env.md)：仓库的环境变量、私密文件和它们的打码。
- [多仓库：相关仓库和快照](running/multi-repo.md)：登记相关仓库、Agent 读到的相关仓库只读快照、快照的删除和限制。
- [探测和试运行命令、设置需求来源、仓库自带的流程模板](running/repo-setup.md)：探测和试运行准备命令与检查命令、在看板上设置需求来源、仓库自带的流程模板。
- [需求来源：GitHub](running/github.md)：接入 GitHub、侦察和迭代、同步目标分支、平台上的 CI、在 issue 上处理 Run、自动重做、信任和凭据。
- [需求来源：GitLab](running/gitlab.md)：登记 GitLab 仓库、字段和权限、通过 MR 交付、和 GitHub 不一样的地方。
- [需求来源：Gitea 和 Forgejo](running/gitea.md)：登记 Gitea、Forgejo 和 Codeberg 上的仓库、字段、令牌和权限、受信任的作者、和 GitHub 不一样的地方。
- [需求来源：本地提案池](running/local-backlog.md)：本地提案池的配置、推送到 git 远端、侦察、人写需求、采纳和重做、迭代。
- [Agent：CLI、按难度选、出错和拆分任务](running/agents.md)：Agent 用的 CLI 和管理 Agent、按难度选、出错和额度用完时、拆分任务。
- [评审、命令和验收阶段](running/stages.md)：评审、命令和验收阶段的写法、行为和结果。
- [Run：回退用完、并行、合并冲突和等人](running/runs.md)：返工或回退用完、并行、合并冲突、等人、目标分支坏了、等磁盘空间。
- [通知：系统通知、webhook 和测试通知](running/notify.md)：哪些事通知人、webhook、测试通知。
- [远程访问](running/remote.md)：远程打开看板的连法、监听地址、访问令牌、登录、限速和风险。
- [升级、保活和防止机器睡眠](running/upgrade.md)：稳定副本和自动升级、保活、防止机器睡眠、手动升级。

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
