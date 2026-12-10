# 探测和试运行命令、设置需求来源、仓库自带的流程模板

[返回目录](../running.md)

### 按项目文件探测检查命令和准备命令

检查命令留空时，Run 的改动不经任何检查就进入评审和合并（模板阶段自己写了 `verify.commands` 的除外）。所以「仓库」页在检查命令为空的仓库卡片上标「没有检查命令」，提醒去补上。

不知道该填什么时，在「仓库」页点仓库的「修改」，再点「按项目文件探测」：Master 看目标分支上已提交的根目录文件，建议准备命令、检查命令和服务启动命令（连同就绪路径），把准备命令和检查命令填进两个输入框，并列出是凭哪些文件判断的。它只填表单不保存，检查过后点「保存」才生效；没有建议的那一栏保持原样。探测的是已经保存的目标分支：表单里改了目标分支，要先保存再探测。

建议的启动命令不会自动填进「服务」一栏，因为那里可能是特意登记的服务：「服务」一栏顶上列出建议的启动命令、就绪路径和依据，点「采用建议」才把启动命令和就绪路径填进去，就绪超时保持表单里原来的值（留空就是默认的 120 秒）；表单里已经是这条建议时按钮不能点。同样要保存才生效，保存前可以先试运行确认服务起得来（见「试运行准备命令和检查命令」）。没有建议时「服务」一栏写明这一点，原因是探测结果里的最后一条。

认得出的有 Node（按 `packageManager` 字段或锁文件选 npm、pnpm、yarn、bun，检查命令只按 `scripts` 里实际有的 build、test、lint 生成）、Python（uv，或者 pip + venv 装 `pyproject.toml` / `requirements.txt`，检查用 pytest，项目配置了 ruff 时再加 ruff）、Go（`go.mod`）、Rust（`Cargo.toml`）和带 `test` 目标的 Makefile；几种都有时按 Node → Python → Go → Rust → Makefile 的顺序拼起来，同一条命令只出现一次。生成的命令和 [`docs/examples/README.md`](../examples/README.md#在看板上登记仓库) 里那张表一致，完整规则也写在那里。

启动命令只在有把握时建议一条，就绪路径是 `/`，就绪超时用默认的 120 秒：

- Node：`scripts` 里有 `dev` 就用它，没有再用 `start`，用选出的包管理器运行（`npm run dev`、`pnpm dev`、`yarn dev`、`bun run dev`；`npm start`、`pnpm start`、`yarn start`、`bun run start`）。脚本要让服务在 `127.0.0.1` 上监听环境变量 `PORT` 给的端口，不是这样时请改命令（比如 vite 要加 `--host 127.0.0.1 --port $PORT`），依据里会写明这一点。
- Django：认出了 Python、根目录又有 `manage.py` 时用 `runserver`，python 和准备命令一致：uv 的项目是 `uv run python manage.py runserver 127.0.0.1:$PORT`，否则是 `.venv/bin/python manage.py runserver 127.0.0.1:$PORT`。`manage.py` 和 Node 的脚本都有时用 `manage.py`，因为这类项目的 `package.json` 通常只构建前端资源。
- 其余情况不建议：`package.json` 是符号链接、解析不了、`scripts` 里没有 `dev` 和 `start`；Python 项目没有 `manage.py`；Go、Rust、Makefile 的项目文件看不出服务怎么起。

项目往往提交一个 `.env.example` 一类的文件，说明要哪些环境变量。探测顺带读它，提前提醒要登记哪些变量，不用等试运行或 Run 失败才发现：

- 读根目录的 `.env.example`、`.env.sample`、`.env.template`、`.env.dist`，按这个顺序取第一个是普通文件的（都是符号链接时取第一个，不读内容）。只取 `KEY=…` 这样的行里的名字，从不读值：跳过空行和 `#` 开头的注释，`export KEY=…` 也算，`=` 两边可以有空格，引号里跨好几行的值里的行不算变量。名字不合法的跳过；保留名（`PORT`、`CI`、`GH_TOKEN` 等，见「仓库的环境变量」）仓库不能登记，也跳过，依据里写明跳过了哪些。同一个名字只列一次，按文件里的先后顺序。完整规则见 [`docs/examples/README.md`](../examples/README.md#按项目文件探测)。
- 仓库卡片的「环境变量」一项在加载时探测一次（读不到目标分支时什么都不说），文件里有还没登记的变量时提示一句，写明是哪个文件、哪些变量；登记了那个名字之后就不再提示。仓库登记了路径为 `.env` 的私密文件时不提示，因为项目可能从它读变量。
- 环境变量表单（卡片上的「添加环境变量」「编辑环境变量」和向导的第 3 步）顶上列出这些变量名，每个标出「已设置」（仓库有它）、「已加到表单，保存后生效」（表单里新加的行有它）或「还没登记」。点「还没登记」的那个后面的「加一行」，表单里就多一行，名字填好、值留空待填（仓库还没有变量时填进那行空着的）；不会自动保存。有名字没填值的新行，表单下面提醒这样保存值就是空的。登记了 `.env` 私密文件时，这里另外说一句变量可能由它提供，不必重复登记，建议照样列出。

本机没装项目要的工具链时，可以让命令在容器里运行（见「运行环境（容器镜像）」）。探测也顺带建议一个镜像，推不出来就不建议：

- 先看 `.devcontainer/devcontainer.json`，再看根目录的 `.devcontainer.json`，取 `image` 字段，项目的开发容器用什么镜像，命令就在什么镜像里运行。文件可以带 `//`、`/* */` 注释和末尾多余的逗号（字符串里的 `//`，比如 URL，不算注释）。解析不了、没有 `image`（用 `build` / `dockerFile` 从 Dockerfile 构建的，或者用 Docker Compose 的）、`image` 里有 `${…}` 这样的变量时，不从这个文件建议，接着看下一个。
- 都用不上时看版本文件，按 `.nvmrc`、`.node-version`、`.python-version`、`.tool-versions` 的顺序，用 Docker 官方的语言镜像：`.nvmrc` 和 `.node-version` 用 `node:<主版本>`（开头的 `v` 去掉，`v20.11.0` → `node:20`）；`.python-version` 用 `python:<主.次>`（`3.12.4` → `python:3.12`）；`.tool-versions` 按行的顺序，只认 `nodejs` → `node:<主版本>`、`python` → `python:<主.次>`、`golang` → `golang:<主.次>`、`rust` → `rust:<主.次>`。`lts/*`、`system`、`pypy3.10` 这类推不出具体版本的跳过这一项。
- 指定了好几种语言（或者同一种语言的不同版本）时只建议排在最前面的一个，依据里写明其余几个被忽略了：项目要几种工具链时，请换成都装好了的镜像。
- 建议的镜像也要通过登记时的校验（不能有空白和控制字符、不能以 `-` 开头、最长 512 个字符），通不过就不建议。
- 这些文件是符号链接时不读，`.devcontainer` 目录是符号链接时也不读里面的文件。完整规则和对照表见 [`docs/examples/README.md`](../examples/README.md#按项目文件探测)。
- 建议显示在仓库卡片「运行环境」的表单里和「接入新项目」向导的第 4 步，带依据和「采用建议」按钮，不会自动保存（见「运行环境（容器镜像）」）。

API 是 `GET /api/repos/:id/detect`（`:id` 是仓库的 id 或名字），什么都不改，返回：

```json
{
  "branch": "main",
  "commit": "<目标分支所在的提交>",
  "setup": ["pnpm install --frozen-lockfile"],
  "verify": ["pnpm build", "pnpm test"],
  "serve": {
    "command": "pnpm dev",
    "readyPath": "/",
    "basis": "Node：package.json 的 scripts 里有 dev，用 pnpm 运行它；服务要在 127.0.0.1 上监听环境变量 PORT 给的端口，脚本不是这样时请改命令（比如 vite 要加 --host 127.0.0.1 --port $PORT）"
  },
  "envVars": { "names": ["DATABASE_URL"], "file": ".env.example" },
  "image": {
    "image": "node:20",
    "basis": "`.nvmrc` 指定 Node `v20.11.0`，用 Docker 官方的 `node:20` 镜像"
  },
  "imageSkipped": [],
  "basis": [
    "Node（pnpm）：package.json，有 `pnpm-lock.yaml`；scripts 里有 build、test",
    "环境变量：`.env.example` 列了 DATABASE_URL，环境变量表单里会列出它们，标出还没登记的"
  ]
}
```

- 读的是目标分支所在提交里的文件（`git ls-tree` / `git cat-file`），不看任何工作目录：没提交的改动和没跟踪的文件都不影响结果。只看根目录，子目录里的项目文件不算（建议镜像时多读一个 `.devcontainer/devcontainer.json`）；符号链接只算有这个文件，不读内容（`package.json` 是符号链接时只按锁文件选包管理器，不生成检查命令和启动命令，`basis` 里写明是符号链接）。
- `serve` 是建议的启动命令（`command`，可以直接用作仓库的 `serve.command`）、就绪路径（`readyPath`）和给人看的依据（`basis`：凭哪个文件、哪个脚本，服务要监听 `$PORT`）。没有建议时 `serve` 是 `null`，`basis` 末尾多一条，写明没有建议启动命令和原因（比如「package.json 的 scripts 里没有 dev、start」「从 go.mod 看不出服务怎么起」）。
- `envVars` 是示例环境变量文件列出的变量：`names` 是变量名（只有仓库能登记的，不含值），`file` 是读的文件名。文件存在但一个能登记的名字也没有（或者是符号链接）时 `names` 是空列表，`basis` 里写明。根目录没有这类文件时 `envVars` 是 `null`，`basis` 和其余结果都和没有这一项时一样。哪些已经登记由看板对照仓库的变量名判断，探测结果不随登记变化。
- `image` 是建议的容器镜像：`image` 是镜像名（可以直接用作仓库的 `container`），`basis` 是给人看的依据，写明凭哪个文件的哪个字段或版本，忽略了哪些别的语言，以及没用上的 devcontainer 文件和跳过的版本为什么没用上。推不出来时 `image` 是 `null`。它只是建议，和仓库现在登记的镜像无关，什么都不改。
- `imageSkipped` 是读到的这些文件为什么没推出镜像，每条一句，用 Master 的语言，按读的顺序：devcontainer 文件解析不了、没有 `image` 字段、`image` 里有变量或者不能登记；版本文件是空的、版本推不出具体的镜像（`.tool-versions` 每个这样的行一条），或者 `.tool-versions` 里根本没有 Node、Python、Go、Rust 的版本。`image` 是 `null` 时，它就是没有建议的原因：目标分支上有这些文件中的任何一个，就至少有一条；一个都没有（或者都是符号链接，不读）时是空列表。推出了镜像时，它是排在用上的那个文件前面、没用上的那些文件的原因，和 `image.basis` 末尾「没有用的」那部分相同；用上 devcontainer 文件时不再读版本文件，版本文件就不在里面。看板只按它是不是空列表决定怎么说，不解析文字。
- `basis` 是给人看的说明，用 Master 的语言（`config.yaml` 的 `language`），每认出一种一条，没有建议启动命令时再加一条，有示例环境变量文件时最后再加一条；都认不出来时 `setup`、`verify` 是空列表，`serve` 是 `null`，`basis` 的第一条说明没认出来，也就建议不出任何命令（有示例环境变量文件时后面还有它那一条）。
- 仓库不存在时返回 404；目标分支读不到（分支被删了、路径不是 git 仓库等）时返回 409，错误信息里有 git 的输出。

### 试运行准备命令和检查命令

检查命令填错了（程序没装、命令名写错、目标分支本身就过不了），要等第一个 Run 编码完才会发现，然后一轮轮返工白花钱；服务启动命令写错了，要等 Run 走到 `serve: true` 的命令阶段或验收阶段才发现服务起不来。目标分支本身就过不了时，Run 碰上后 Master 会在它的基线提交上复核、记下来并在看板上标出，之后这个仓库的 Run 都停下来等目标分支修好（见 [「目标分支本身坏了时」](runs.md#目标分支本身坏了时)），但检查命令失败时 Agent 已经编码过一遍，钱已经花了。所以接入仓库时可以先试跑一遍，登记了服务启动命令时连服务一起试：

- 「仓库」页每张仓库卡片上有「试运行」按钮，跑的是已经保存的命令，登记了服务启动命令时连已登记的服务一起试。
- 「修改」表单里有「试运行表单里的命令和服务」按钮，跑的是两个输入框里现在的命令，服务也按「服务」一栏现在的启动命令、就绪路径和超时来试（留空的两项用默认值），都不保存；已保存的设置不变，觉得没问题再点「保存」。「服务」一栏没有启动命令时不试服务，即使已经登记了一条；就绪路径或超时填得不对时按钮不能点。比如「按项目文件探测」填好、点了「采用建议」之后，可以先试跑再保存。表单里改了目标分支时，试跑的仍是已保存的目标分支。

试运行时 Master：

1. 读目标分支当前所在的提交。读不到（分支被删了等）时试运行失败，`error` 里写明原因和 git 的输出。
2. 先查每条命令和服务启动命令最先启动的程序在命令的环境里找不找得到（和 Run 的「运行环境缺少命令」一样判断，见「Run 什么时候停下来等人」），按试运行的顺序查：准备命令、启动命令、检查命令。有找不到的时什么都不跑、也不起服务：是哪条命令的，结果里只有那一条命令，`missingProgram` 是找不到的程序（或者它 `#!` 行里写的解释器，比如 npm 找不到的 `node`）；是启动命令的，`results` 为空，`serviceResult` 的 `missingProgram` 写着它（比如没装的 `uv`、`pnpm`）。这是 Master 运行环境的问题，不是仓库的问题：装好它，或者让 Master 的 PATH 里能找到它（比如换 Node 版本后重启 Master），再试一次，不用改命令。登记了容器镜像的仓库，准备命令、检查命令和服务都在镜像的容器里运行，这里只查本机有没有 docker（启动命令也一样，不按本机的 PATH 查），找不到时，按上面的顺序查到的第一条（那条命令的结果，或者 `serviceResult`）多一个 `container`，见「运行环境（容器镜像）」。
3. 在数据目录的 `tmp/` 下建这次试运行的临时目录，在 `worktrees/` 下用这个提交建一个临时工作目录（detached HEAD，不建分支），两个名字一样，都是 `trial-<仓库 id>-<随机串>`。没提交的改动和别的分支都不影响结果。然后把试运行开始时这个仓库登记的私密文件写进工作目录（见「仓库的私密文件」），写不进去的按路径记进日志。临时目录和 Run 的一样（见「数据目录」的「Run 的临时目录」）：是这次试运行的准备命令、检查命令和服务的 `TMPDIR`，前面的命令留下的东西后面的还看得到；不在工作目录里；路径短，在里面建 unix socket 不会超过 macOS 的 104 字节限制；登记了容器镜像的仓库，它按原路径挂进命令和服务的容器，容器里的 `TMPDIR` 也是它（见「运行环境（容器镜像）」的「怎么运行」）。没有命令也没有服务要跑，或者第 2 步查出找不到程序时，临时目录和工作目录都不建。
4. 依次跑准备命令。每组遇到第一条失败的就停，后面的不跑；准备命令没有全部通过时不起服务，也不跑检查命令。命令的环境和 Run 的检查命令一样：没有 GitHub、GitLab、Gitea 凭据（`prepareAgentEnv`），`TMPDIR` 是上面的临时目录（仓库的变量改不了它），有试运行开始时这个仓库登记的环境变量（见「仓库的环境变量」），每条命令的超时是 `defaults.command_timeout_minutes`（默认 20 分钟）。输出写到 `data/logs/trial-<仓库名>.log`，每次试运行覆盖上一次的，变量的值和私密文件的内容在写入前替换成 `***`。命令跑完退出码是 127 而程序确实找不到时，结果的 `missingProgram` 也会写上。登记了容器镜像的仓库，准备命令和检查命令经 `docker run` 在镜像的容器里运行，镜像用不了（退出码 125，用同样的参数跑 `:` 也跑不起来）或者镜像里缺程序（127）时同样写上 `missingProgram` 和 `container`；命令自己以 125 退出、`:` 能跑通时按普通的失败写，没有这两项。见「运行环境（容器镜像）」的「三种运行环境问题」。
5. 准备命令全部通过、又有服务要试时，在临时工作目录里起服务，和 `serve: true` 的命令阶段起服务一样（见「命令阶段」的「起服务再跑命令」）：分配一个本机空闲的端口，用 `/bin/sh -c` 在独立的进程组里运行启动命令，环境和准备命令的一样（没有 GitHub、GitLab、Gitea 凭据，`TMPDIR` 是试运行的临时目录，有仓库的环境变量），另外有 `PORT` 和 `ARES1_SERVICE_URL`；然后轮询就绪路径，直到就绪、提前退出或者过了就绪超时。就绪后马上停掉服务（SIGTERM，约 5 秒后还没退的发 SIGKILL），等整个进程组都退干净，再记下结果：地址、端口、从起服务到就绪用了多久、输出末尾。服务的输出（连同启动命令一行、就绪时间和端口、怎么结束的）也写进同一个 `trial-<仓库名>.log`，在准备命令和检查命令之间。启动命令以退出码 127 结束、程序确实找不到时，结果的 `missingProgram` 也会写上。登记了容器镜像的仓库，服务也在镜像的容器里试，和 Run 的服务一样（见「运行环境（容器镜像）」的「服务容器」）：容器叫 `ares1-trial-<仓库 id>-<随机串>`（随机串和这次的临时工作目录的一样），带本数据目录的 label，端口经 `-p 127.0.0.1:<端口>:<端口>` 映射到本机同一个端口，就绪检查对着本机的这个端口，服务要监听 `0.0.0.0`；停掉时先结束 docker CLI 的整个进程组，再 `docker rm -f` 删掉容器，删完才记结果。服务因为找不到 docker、镜像用不了（125，服务不做 `:` 探测，端口被占也算在内）或镜像里缺启动命令的程序（127）起不来时，`serviceResult` 的 `missingProgram` 和 `container` 照「三种运行环境问题」填写。Master 自己没能起服务（拿不到空闲端口、写不了日志）时不算仓库的问题：试运行到此结束、检查命令不跑，`error` 写明「Master 没能启动服务」和原因，`serviceResult` 为 `null`。
6. 然后依次跑检查命令。服务没有就绪（超时或提前退出）时检查命令照样跑，好让人一次看到两边的问题，但这次试运行算失败。检查命令的环境里没有 `PORT` 和 `ARES1_SERVICE_URL`：服务这时已经停了，试运行只确认它起得来，对服务做的检查要等 Run 的 `serve: true` 阶段。
7. 不管成败都删掉临时工作目录，再让 git 忘掉它，接着删掉临时目录（不管命令和服务在里面留下了什么），然后这次试运行才算结束；还有服务没停时先停服务，再删目录，所以服务不会在目录删掉之后还往里写。临时目录这时没删掉的（比如权限不够），在 Master 的输出里打一行警告，留给下面的补删。Master 停止时正在跑的命令会被终止，正在等就绪的服务会被整组停掉（在容器里的连容器一起删掉，结果的 `reason` 是 `aborted`），工作目录和临时目录照样删掉。

试运行不建 Run、不记事件、不改任何东西，也不和 Run 排队：有 Run 正在执行时照样可以试。同一个仓库同时只能有一次试运行，不同仓库可以同时试（各起的服务端口不同，不会互相占）。看板上能看到每条命令过没过、用了多久，失败的命令可以展开看输出末尾，缺程序的写明找不到什么；试运行进行中时，跑完一条刷新一条。

看板上试运行结果的开头（状态和目标分支那一行下面）按 `image` 写明在哪里运行：「在镜像 node:24 的容器里运行」，或者没登记镜像时「在本机的 shell 里运行」。遇到运行环境的问题时，下面再单独用醒目的底色写一条，说明这是运行环境的问题、不是命令写错了，以及怎么处理，不用改命令：

- 本机找不到 docker（`container.kind` 是 `docker`）：写「本机找不到 docker」（bins.docker 写了路径时带上路径），什么都没有运行；装好 docker，或者在 config.yaml 的 `bins.docker` 写明它的路径，再试一次。
- docker 运行不了镜像（`image`，退出码 125，比如拉不到镜像）：写「docker 运行不了镜像 X」；检查镜像名、网络和镜像仓库的登录，以及 docker 服务有没有在运行。

按试运行的顺序（准备命令、服务、检查命令）取第一个这样的问题，只写一条：服务和检查命令都因为同一个镜像起不来时不重复。镜像里缺程序（`program`）不在这里提示，那是选的镜像不对，留在那条命令或服务那一行说。各行自己的提示照旧：没通过的那一行写「本机找不到 docker」「docker 运行不了镜像 X」「镜像里找不到 X」，下面写明原因和怎么处理。

服务在看板上是准备命令和检查命令之间的一行「服务」，后面是启动命令和它的情况：

- 没有启动命令：没有这一行（大多数仓库不需要服务，每次都多一行没有用）。
- 进行中：准备命令还没跑完时写「等准备命令通过后起服务」，起服务后写「起服务中…」和最多等多少秒；这期间检查命令都在等待。
- 就绪：写地址、从起服务到就绪用了多久，以及随后已停掉，比如「已就绪：http://127.0.0.1:53817，用时 2 秒，随后已停掉」。
- 没有就绪：「超时：30 秒内没有就绪」和「进程提前退出（退出码 1）」分开写，被信号结束、没有退出码时只写「进程提前退出」；Master 停止时写「被中止」；启动命令的程序找不到时写「找不到 X」，下面写明这是运行环境的问题、要装好 X，和命令找不到程序时一样。这一行标为失败，可以展开看服务输出的末尾，看它卡在哪里或者为什么退出。就绪了的也可以展开看。
- 没有起服务：准备命令没通过时写「没有运行（准备命令没通过）」，因为别的原因（目标分支读不到、找不到程序等）没起时写「没有运行」。

没有任何命令、也没有启动命令时，看板写「没什么可跑的」。

结果只放在内存里，每个仓库只留最近一次，Master 重启后就没有了；移除仓库时它的结果也一起清掉（正在跑的那次照样跑完、删掉工作目录和临时目录，只是不再留结果）。Master 在试运行进行中崩溃时留下的 `trial-` 目录（`worktrees/` 下的工作目录和 `tmp/` 下的临时目录），由下面「补删遗留的工作目录」在 Master 启动时和之后每天删掉；留下的服务容器 `ares1-trial-…` 也在同样的时机删掉（见「运行环境（容器镜像）」的「异常退出时留下的容器」）。

API：

- `POST /api/repos/:id/trial`（`:id` 是仓库的 id 或名字）：开始试运行，立即返回 202 和刚开始的试运行（格式同下）。请求体可以是 `{ "setupCommands": [...], "verifyCommands": [...], "serve": {...} }`，三项都可以不带，什么都不保存：
  - `setupCommands`、`verifyCommands` 不带的那一组用已登记的命令。
  - `serve` 不带时试已登记的服务（没登记启动命令就不起服务）；传 `null` 这次不试服务，登记了也不起；传 `{ "command": "…", "readyPath": "/health", "readyTimeoutSeconds": 60 }` 试这个服务，规则和 `PATCH /api/repos/:id` 的 `serve` 一样（见「服务启动命令」），`readyPath`、`readyTimeoutSeconds` 不带时用默认值 `/` 和 `120`。
  - 同一个仓库正在试运行时返回 409，仓库不存在时返回 404，请求体不对（比如命令不是字符串数组、带了别的字段、`serve` 的启动命令为空、就绪路径不以 `/` 开头、超时不是 1–3600 之间的整数、带了 `port`）时返回 400。
- `GET /api/repos/:id/trial`：最近一次试运行，进行中或已结束。Master 启动以来这个仓库还没试过时返回 404。

```json
{
  "repoId": "repo-…",
  "status": "failed",
  "branch": "main",
  "sha": "<目标分支所在的提交>",
  "image": null,
  "startedAt": "2026-11-27T10:00:00.000Z",
  "endedAt": "2026-11-27T10:00:42.000Z",
  "setupCommands": ["npm ci"],
  "verifyCommands": ["npm run build", "npm test"],
  "serve": { "command": "npm run dev", "readyPath": "/", "readyTimeoutSeconds": 120 },
  "results": [
    { "kind": "setup", "command": "npm ci", "ok": true, "exitCode": 0, "timedOut": false, "durationMs": 30512, "outputTail": "…", "missingProgram": null },
    { "kind": "verify", "command": "npm run build", "ok": false, "exitCode": 2, "timedOut": false, "durationMs": 9120, "outputTail": "…", "missingProgram": null }
  ],
  "serviceResult": {
    "ok": true,
    "reason": null,
    "exitCode": null,
    "url": "http://127.0.0.1:53817",
    "port": 53817,
    "durationMs": 2410,
    "outputTail": "…",
    "missingProgram": null
  },
  "error": null,
  "log": "<数据目录>/data/logs/trial-my-repo.log"
}
```

- `status`：`running`（进行中）、`passed`（每条命令都通过，试了服务时服务也就绪了；一条命令都没有、也没有服务时也算通过，`results` 为空）、`failed`（有命令没通过、找不到程序、服务没有就绪，或者 `error` 里写的原因）。
- `image`：这次的命令和服务在哪个镜像的容器里运行，就是试运行开始时仓库登记的镜像（`container.image`，见「运行环境（容器镜像）」），和实际用的一致；没登记镜像、在本机的 shell 里运行时是 `null`。试运行开始之后改了或清除了镜像，这次照旧用开始时的，下一次才按新的。本机找不到 docker、什么都没跑时，它也写着本来要用的镜像。
- `setupCommands`、`verifyCommands` 是这次试的命令；`results` 是跑过的命令，按顺序，没跑到的不在里面。`exitCode` 在超时、被终止或因为缺程序没跑时是 `null`；`outputTail` 是输出的末尾。
- `serve` 是这次试的服务（请求体的，或者已登记的），默认值已经补上；这次不试服务时是 `null`。
- `serviceResult` 是服务怎么样了，起过服务（或者查出启动命令的程序找不到）之后才有：还没轮到起服务、准备命令没通过、Master 没能起服务，或者没有服务要试时是 `null`。
  - `ok`：在就绪超时之内就绪了没有。
  - `reason`：没有就绪的原因，就绪时是 `null`。`timeout` 是过了就绪超时还没就绪；`exited` 是启动命令在就绪之前就结束了（或者根本起不来），`exitCode` 是它的退出码（被信号结束时是 `null`，命令里的程序找不到时一般是 127）；`aborted` 是 Master 停止了。
  - `url`：就绪时服务的地址 `http://127.0.0.1:<端口>`（不带就绪路径），没就绪时是 `null`；`port` 是分配给它的端口，因为程序找不到而没起服务时是 `null`。服务这时已经停了，地址只是告诉人它当时在哪儿应答。
  - `durationMs`：从起服务到就绪用了多久；没就绪时是到放弃为止用了多久。
  - `outputTail`：服务输出的末尾，就绪的是到停掉为止的，没就绪的是到放弃为止的。
  - `missingProgram`：启动命令在运行环境里找不到的程序（规则和命令结果的 `missingProgram` 一样）。起服务之前就查出来的，什么都不跑，`reason` 是 `exited`，`exitCode`、`port` 是 `null`；起了服务、启动命令以 127 退出才查出来的，检查命令照样跑。没有时是 `null`。
  - `container`：登记了容器镜像的仓库，服务因为三种运行环境问题之一起不来时才有，是 `{ kind, image }`（`kind` 是 `docker`、`image` 或 `program`，见「运行环境（容器镜像）」的「三种运行环境问题」），这时 `missingProgram` 是 docker 的路径或名字、镜像名，或者镜像里找不到的程序。其余情况没有这个字段。
- `error`：命令和服务以外的原因（读不到目标分支、建不了工作目录、Master 没能起服务、Master 停止了），用 Master 的语言；没有时是 `null`。`log` 是这次输出（命令和服务的）的完整日志，没跑任何命令、也没起服务时是 `null`。

试运行开始、每跑完一条命令、服务就绪并停掉或者没有就绪时，以及结束时，`GET /api/stream` 上各发一条 `notice`，数据是 `{ "type": "repo.trial", "repoId": "…", "status": "running" }`（结束时是 `passed` 或 `failed`）。它只用来让看板刷新，不写进数据库，事件页上看不到。

### 在看板上设置仓库的需求来源

仓库登记好以后，要写进 `config.yaml` 的 `github.repos`、`gitlab.repos`、`gitea.repos` 或 `backlog.repos` 才会有 Run 和侦察。这一步可以不手改 `config.yaml`，在看板「仓库」页设置：Master 替你改写 `config.yaml` 里这个仓库的条目，马上重新加载。它改的就是 `config.yaml`，没有另存一份：手改和在看板上改效果完全相同，之后也可以接着手改。选 Gitea 之前，`config.yaml` 里要先有 `gitea` 一节，写好 Gitea 的地址 `url` 和放 API 令牌的环境变量 `token_env`（见 [「接入 Gitea」](gitea.md#接入-gitea)）：这一节是整个 Gitea 的设置，表单不写它。

#### 看板上的表单

在「仓库」页，仓库卡片「需求来源」一行后面点「设置」，卡片里展开表单（不弹窗）。表单按这个仓库现在的条目预填（来自 `GET /api/config` 的 `repoSources[仓库名].settings`）；还没有来源的仓库平台是「无」，其余各项是默认值，模板默认选第一个。各项和 `config.yaml` 的对应关系，表单上每项也标着键名：

| 表单 | `config.yaml` | 说明 |
| --- | --- | --- |
| 平台 | 写在哪一节 | GitHub → `github.repos`，GitLab → `gitlab.repos`，Gitea → `gitea.repos`，本地提案池 → `backlog.repos`，无 → 几处都删。选 Gitea 时表单读 `GET /api/gitea`：有 `gitea` 一节就写明是哪个 Gitea（它的地址）、令牌从哪个环境变量读；没有就用提醒色写明先在 `config.yaml` 里写好 `gitea.url` 和 `gitea.token_env`，这时不能保存 |
| `issues_repo` | `issues_repo` | 只有 GitHub、GitLab、Gitea 有。GitHub 可留空（由 gh 按仓库的远端推断），写 `owner/name`；GitLab 必填，写 `group/name` 或 `group/subgroup/name`；Gitea 必填，写 `owner/name` |
| 模板 | `template` | 从数据目录的模板和这个仓库自带的模板里选；仓库自带的和数据目录同 id 的只列数据目录那份（Run 用的就是它），选项后面写着来自哪里 |
| 侦察 `agent` | `scout.agent` | 选「不侦察」就不写 `scout`；只列已启用、CLI 能以只读方式运行的 Agent（`GET /api/config` 的 `clis` 里 `readOnly` 为 true 的），一个都没有时写明原因 |
| `fallback_agents` | `scout.fallback_agents` | 选了侦察 Agent 才显示。侦察的 Agent 额度用尽时按这个顺序换下一个（见「接入 GitHub」里侦察的后备 Agent）：从下拉框里添加，只列已启用、能只读运行、又不是侦察 Agent 本身的 Agent；列表里每个可以「上移」或「移除」。换侦察 Agent 时，新选的如果在后备里，就从后备里去掉 |
| `auto`、`interval_minutes`、`max_proposals` | `scout.auto` 等 | 选了侦察 Agent 才显示 |
| `max_risk`、`max_size`、`max_per_day` | `auto_accept.*` | `max_per_day` 留空表示不限 |
| `auto_merge`、`max_run_attempts` | 同名 | |
| `daily_budget_usd` | `daily_budget_usd` | 留空表示不限 |
| `push` | `push` | GitHub、GitLab、Gitea：合并后把目标分支推送到 GitHub、GitLab、Gitea；本地提案池：合并后推送到 git 远端，每轮先从它拉取、快进 |
| `remote` | `remote` | 只有本地提案池有，勾上 `push` 才显示：本机仓库的 git 远端名（`git remote` 列出的），留空就是 `origin`。输入框可以从本机仓库现有的远端里选，下面列出每个远端的名字和地址 |
| `deliver` | `deliver` | 只有 GitHub、GitLab 有；在 GitHub 上是 `push` 或 `pr`，在 GitLab 上是 `push` 或 `mr`。Gitea 没有这一项：Gitea 上的 PR 还不支持，只能是 `push`，不写进文件 |
| `watch_ci` | `watch_ci` | 只有 GitHub、GitLab 有：目标分支在平台上的 CI 失败时记为目标分支本身坏了，排队的 Run 等它修好（见 [「平台上的 CI 失败时」](runs.md#平台上的-ci-失败时)）。要 `push` 才起作用，勾了它却没勾 `push` 时表单下面写明，但不拦保存（加载配置时只是警告）。Gitea 没有这一项：Gitea 上的 CI 还不支持 |

- 只把和默认值不同的项写进文件（默认值：`auto_accept.max_risk: none`、`auto_accept.max_size: L`、`auto_merge: false`、`max_run_attempts: 3`、`scout.fallback_agents` 为空、`scout.auto: true`、`scout.interval_minutes: 0`、`scout.max_proposals: 5`、`push: false`、`deliver: push`、`watch_ci: false`、`remote: origin`），留空的数字和留空的 `remote` 也不写，`config.yaml` 保持简洁；效果和写上默认值一样。
- 换平台时表单里填过的其他项都留着，换回来还在；只是保存时只带选定平台有的字段。
- 本地提案池取消勾选 `push` 时 `remote` 输入框隐藏，条目里原来的 `remote` 照样写回文件，再勾上时还在；这时填的不是合法远端名的不写。
- `config.yaml` 里的 Gitea 仓库写了 `deliver: pr` 或 `watch_ci: true`（Gitea 还不支持，这个仓库的 Gitea 设置不生效）时，选着 Gitea 的表单用提醒色写明这一点：按 Gitea 保存后这两项回到默认（`deliver: push`、关掉 `watch_ci`），仓库重新生效。
- 有些问题在发出去之前就能看出来，表单上用提醒色逐条列出，并且「保存」按钮不能点：选了 GitLab 或 Gitea 却没填 `issues_repo`、选了 Gitea 而 `config.yaml` 还没有 `gitea` 一节、`deliver` 选了 `pr` / `mr` 却没勾 `push`、本地提案池勾了 `push` 而 `remote` 不是合法的 git 远端名（只能有英文字母、数字和 `.` `_` `-`，不能以 `-` 或 `.` 开头等，和 `config.yaml` 的校验一样）或者本机仓库没有这个远端（列出现有的远端；一个远端都没有时提示先 `git remote add`）、没有模板可选、已经设置的侦察 Agent 或后备 Agent 不能只读运行或已不存在、后备 Agent 就是侦察 Agent 本身。
- 本机仓库的远端是表单打开时读的（`GET /api/repos/:id/remotes`，见下面的「API」）。在终端里加了远端之后点远端列表后面的「重新读取远端」，不用关掉表单。读不出来时（目录没了、git 出错）表单写明读不到，不拦保存，由 Master 保存时检查。
- 保存成功后表单收起，仓库列表和配置都重新读取，「需求来源」一行显示新的来源。
- Master 拒绝时（400）表单不收起，`problems` 逐条列在表单上；配置当前就加载不了（409）时显示 Master 给的原因，先去「配置」页看是哪里出错、手动改好。

已经设置但现在无效的模板、侦察 Agent 或后备 Agent（比如模板文件删了、Agent 停用了）在下拉框或后备列表里照样列出，标着「不存在或无效」「不能只读运行」或「不存在或未启用」，方便看出现在的设置是什么、换一个。

#### API

API 是 `PUT /api/repos/:id/source`（`:id` 是仓库的 id 或名字），请求体的字段名和 `config.yaml` 里的一样：

```json
{
  "platform": "backlog",
  "template": "dev",
  "scout": { "agent": "claude-reviewer", "auto": true, "interval_minutes": 0, "max_proposals": 5 },
  "auto_accept": { "max_risk": "low", "max_size": "M", "max_per_day": 3 },
  "auto_merge": false,
  "max_run_attempts": 3,
  "daily_budget_usd": 10
}
```

- `platform` 选来源：`github`、`gitlab`、`gitea`、`backlog`（本地提案池）或 `none`（不要来源）。选 `gitea` 要 `config.yaml` 里已经有 `gitea` 一节（至少写了 `url`），没有时加载不通过，返回 400。
- 每种来源只收它自己的字段，多带了别的（包括拼错的）返回 400：
  - 四种来源都有：`template`（必填）、`scout`、`auto_accept`、`auto_merge`、`max_run_attempts`、`daily_budget_usd`。`scout` 是 `{ agent, auto?, interval_minutes?, max_proposals? }`，传 `null` 或不传就是不侦察；`auto_accept` 是 `{ max_risk?, max_size?, max_per_day? }`。
  - `github` 另有 `issues_repo`（可选，`owner/name`）、`push`、`deliver`（`push` 或 `pr`）、`watch_ci`。
  - `gitlab` 另有 `issues_repo`（必填，`group/name` 或 `group/subgroup/name`）、`push`、`deliver`（`push` 或 `mr`）、`watch_ci`。
  - `gitea` 另有 `issues_repo`（必填，`owner/name`）、`push`、`deliver`（只能是 `push`）、`watch_ci`（只能是 `false`）。Gitea 上的 PR 和 CI 还不支持，加载时会停用写了 `deliver: pr` 或 `watch_ci: true` 的仓库，所以这里直接拒绝，返回 400，免得存下一份不生效的配置。
  - `backlog` 另有 `push`、`remote`（git 远端名，校验和 `config.yaml` 一样），没有 `issues_repo`、`deliver`、`watch_ci`。
  - `none` 只有 `platform`。
- 每个字段的校验（取值范围、格式）和 `config.yaml` 里的一样，报错文字也一样。
- 请求体是这个仓库条目的全部内容：只写带了的字段，没带的不写进文件，由 schema 补默认值，和手改时不写一样；条目里原来有、这次没带的字段删掉。

Master 这样改写 `config.yaml`：

- 先把这个仓库从其他来源的 `repos` 里删掉，再在选定来源的 `repos` 下写入它的条目：已经有这个仓库的就地替换，没有的加在最后。那一节（比如 `backlog`）不存在时在文件末尾新建，只写 `repos`；`poll_minutes`、`account`、`host`、`url`、`token_env` 这些整节的设置不由这里写，要的话手改（新建的 `gitlab` 一节没有 `host`，就是 `gitlab.com`，自建的 GitLab 要自己补上 `gitlab.host`；`gitea` 一节没有 `url` 加载不通过，所以要先手写好这一节）。`platform` 为 `none` 时几处都删。删到空的 `repos` 留着，写成 `repos: {}`。
- 文件里其余的内容和注释原样保留：没动到的段落一个字节都不变；动到的 `github`、`gitlab`、`gitea`、`backlog` 节里，别的仓库和注释都在，就地替换的条目保留留下来那些行的注释；删掉的条目连同它自己的注释（它上面的、同一行的和里面的）一起删掉。
- 少数写法下 Master 只改动到的那几节做不到，就把整个文件按 YAML 重新输出一遍：顶层不是普通的缩进式映射（比如整个文件写成 `{ ... }`、顶层的键不是普通的标量），或者只改那几节拼出来的结果读回来和要写的内容不一致（比如一节里的别名引用了别的节里的锚点）。这时内容和注释都还在，但格式可能变：行尾注释的对齐、一节末尾那几行注释（常常是紧跟着的、被注释掉的下一节）的缩进可能被改。接口返回不区分这两种情况，在意格式的话保存后看一眼 `config.yaml`。
- `config.yaml` 是符号链接时写到它指向的文件，链接本身不动；还没有 `config.yaml` 时按空文件处理，写一个新的。
- 先写到同一目录的临时文件（`.config.yaml.<随机串>.tmp`，保留原文件的权限），校验通过后用 rename 一次换上去，什么时候读到的都是完整的文件；没通过就删掉临时文件。

换上去之前，Master 把改好的文件按加载规则完整加载一遍（用现在的 `agents.yaml`、数据目录的 `workflows/` 和各仓库自带的模板），有下面这些问题时返回 400，`config.yaml` 不变：

- 整个 `config.yaml` 校验不通过。
- 这个仓库在 `github.repos`、`gitlab.repos`、`gitea.repos`、`backlog.repos` 任何一处下有错：模板不存在（仓库自带的模板也算，见「仓库自带的流程模板」），侦察用的 Agent 或后备 Agent 不存在、没启用或 CLI 不能只读运行，`deliver: pr` / `deliver: mr` 没有 `push: true`，`gitlab` 少了 `issues_repo`，本地提案池 `push: true` 而本机仓库没有 `remote` 这个远端等。
- 侦察用的 Agent 不能以只读方式运行（它的 CLI 不支持只读，比如 cursor-agent）：手改时这样的配置能加载，侦察时才失败，这里提前拦下。

只拦这个仓库的问题；别的仓库或文件里原来就有的错误和警告不拦，照旧显示在「配置」页上。

返回：

- 成功：Master 马上重新加载配置（和改了文件一样，事件列表里记一条 `config.reloaded`），返回 200 和新的 `GET /api/config`，`repoSources` 里就是这个仓库现在的来源。之后监视文件的那次重新加载结果相同，不碍事。
- 400：`{ "error": "设置有问题，config.yaml 没有改动：<各条问题用「；」连起来>", "problems": ["<一条问题>", …] }`，用 Master 的语言。`problems` 每条一个问题，看板逐条显示；请求体不对的写成「字段: 原因」，比如 `issues_repo: …`，多带了字段时字段写 `(body)`。
- 409：`{ "error": "配置现在加载不了，改好之后才能在看板上设置需求来源：<原因>" }`。`config.yaml` 当前就加载不了（上一次重新加载失败了，「配置」页有 `reloadError`；或者现在读不了、加载不了）时，Master 不知道改完会怎样，文件一个字节都不动。手动改好、重新加载成功后再设置。
- 404：仓库没有登记。

同一时刻只有一次在改写（整个过程是同步的），两次设置不会交错写坏文件。

表单列出、预先检查的远端来自 `GET /api/repos/:id/remotes`（`:id` 是仓库的 id 或名字），什么都不改。按 `git remote` 的顺序返回本机仓库的每个 git 远端 `{ "name": "origin", "url": "github.com:me/app.git" }`：`url` 是拉取用的地址（`git remote -v` 里 `(fetch)` 那个），去掉了其中的用户名、密码和 token（`https://me:token@host/x` 写成 `https://host/x`，`git@host:x` 写成 `host:x`），本机路径原样；远端没有地址时是空字符串。仓库没有远端时返回 `[]`。远端读不出来（目录没了、git 出错）返回 409 和原因，没登记的仓库返回 404。

## 仓库自带的流程模板

流程模板除了放在数据目录的 `workflows/` 里，也可以放在登记的仓库里，和代码一起提交、一起评审、跟着代码演进，就像 CI 配置放在仓库里一样：检查命令、E2E 阶段、评审要求改了，流程跟着改，不用再到每台机器的数据目录里手动同步。

Ares.1 自己的仓库就带着 [`.ares1/workflows/self-dev.yaml`](../../.ares1/workflows/self-dev.yaml)。它和第一次启动时写进数据目录的默认 `self-dev.yaml`（中文版）一字不差，有测试守着；改默认模板时两边一起改。这样改进自举流程的需求合并之后，正在运行的 Master 就用上了改进后的流程。

- **放在哪**：仓库目标分支上的 `.ares1/workflows/*.yaml`（`.yml` 也行），格式和数据目录里的模板完全一样，id 是文件里写的 `id`。只看这个目录里的文件，不看子目录和符号链接。
- **只读已提交的**：Master 读目标分支所在的那个提交里的文件（`git ls-tree`、`git cat-file`），不碰工作目录。目标分支检出的目录里没提交的改动、别的分支上的改动都不算。目标分支指 Master 在本地合并 Run 用的那个分支（看板「仓库」页登记的）。
- **什么时候重新读**：Master 启动时（在恢复 Run 和检查 GitHub 之前）；Run 合并进目标分支之后；从 GitHub、GitLab、Gitea 或 git 远端拉取到新提交（`github.pulled`、`github.merged_remote`）之后；每轮检查 GitHub（每 `github.poll_minutes` 分钟）、GitLab（每 `gitlab.poll_minutes` 分钟）、Gitea（每 `gitea.poll_minutes` 分钟）或本地提案池（每 `backlog.poll_minutes` 分钟）开始时，人直接提交到本地目标分支的改动在这时读到；在看板「仓库」页增加、修改或删除仓库之后。目标分支还在同一个提交时不重新读。文件内容变了时，配置重新加载，事件列表里记一条 `config.reloaded`；只是提交变了、文件没变时只更新记下的提交，不记事件。目标分支读不出来（目录或分支没了、git 出错）时，沿用之前从同一路径、同一分支读到的文件，在 Master 的输出（`master.out`）里记一行原因，同样的错误连着出现只记一次。
- **怎么找**：`config.yaml` 里 `github.repos.<仓库>.template`（或 `gitlab.repos.<仓库>.template`、`gitea.repos.<仓库>.template`、`backlog.repos.<仓库>.template`）写的 id，先在数据目录的 `workflows/` 里找，找不到再在这个仓库自带的模板里找。数据目录里的算这台机器的覆盖，由在这台机器上的人说了算。两边有同一个 id 时用数据目录那份，看板「配置」页在仓库那个文件（键是 `<仓库名>:.ares1/workflows/<文件>`）的警告里写明仓库里这份没有生效、数据目录里是哪个文件，以及想改用仓库里的就删掉数据目录里那个文件。两边都没有时，和以前一样在 `config.yaml` 下报「模板不存在或无效」，不建 Run。
- **只对本仓库可见**：仓库自带的模板只给这个仓库的 Run 用，别的仓库写同一个 id 也找不到它。它们的 id 只和同一个仓库里的其他文件比，不和数据目录、别的仓库比。
- **坏了会怎样**：目标分支上的模板改坏了（YAML 不合法、不符合格式、引用了不存在或没启用的 Agent 等），仓库也不会停转：继续用这个文件上次加载成功的版本，「配置」页在这个文件的警告里写明这次为什么失败、在用的是哪个提交上的版本。上次成功的版本只记在内存里，所以 Master 重启时目标分支上的文件还是坏的，就没有能用的版本：这个文件记为错误，按模板不存在处理，用它的仓库不建新的 Run。改好并提交到目标分支，下次重新读时就恢复。已经建好的 Run 用的是建 Run 时存下的模板，都不受影响。
- **合并前先试加载**：Run 的分支改了 `.ares1/workflows/`（和合入后的目标分支不一样）时，合并阶段在合入目标分支的最新代码之后、重跑检查命令之前，用当前配置里的 Agent，把 Run 分支上已提交的这些文件试加载一遍；这里没有「上次成功的版本」兜底。有文件加载失败就不合并，和检查命令没通过一样：合并阶段标为没通过，合并阶段的检查里记一条「流程模板（.ares1/workflows/）」，回退到合并阶段 `on_fail` 指向的阶段（默认是它前面最近的 Agent 阶段，通常是编码）返工，反馈里逐个列出文件和加载错误，要求改好或撤回这些改动；和别的回退一样受 `max_loops` 限制，用完后按 `on_exhausted` 处理（默认 Run 结束、标为失败）。所以坏模板进不了目标分支。Run 没动这个目录时不试加载。
- **看板**：「配置」页按仓库列出各仓库自带的模板文件，标明有效、无效、被数据目录覆盖、正在用旧版本，并写明原因；「仓库」页每个仓库有一行「自带的流程模板」；「需求」页写明仓库的 Run 用的模板来自数据目录还是仓库。API `GET /api/config` 的 `repoTemplates` 按仓库名列出有这些文件的仓库：读的分支（`branch`）和提交（`sha`）、在用的模板（`templates`），以及每个文件（`files`；`lastGood` 是正在代替坏文件的旧版本和它的提交，`shadowed` 表示数据目录里有同 id 的模板）。
- **改 `.ares1/` 就是改这个仓库自己的开发流程**，所以侦察给这类提案标 `high` 风险（见「侦察提什么」），开了自动采纳也要 `max_risk` 是 `high` 才会自动采纳。

### 从数据目录的模板切换到仓库自带的

已经装好的 Master，数据目录里有第一次启动时写的 `workflows/self-dev.yaml`，它会一直盖住仓库里同 id 的模板，「配置」页在 `<仓库名>:.ares1/workflows/self-dev.yaml` 下警告仓库里这份没有生效。想改用仓库里的、让流程跟着代码更新：

1. 先对比两份。数据目录里那份有想保留的修改，就先改进仓库的 `.ares1/workflows/self-dev.yaml`，提交到目标分支（自己提交，或者建个 issue 让 Ares.1 做），等它进了目标分支。
2. 删掉数据目录里的 `workflows/self-dev.yaml`。Master 自动重新加载，警告消失，之后新建的 Run 用仓库里的模板，「需求」页的模板来源变成仓库。已经建好的 Run 仍按建 Run 时的模板走。

Master 只在数据目录里还没有 `workflows/` 目录时（第一次启动）写默认模板；`workflows/` 删空了也不会再写，删掉的模板重启后不会回来。想在这台机器上临时换一个流程，就反过来在数据目录里放一个同 id 的模板，删掉它就回到仓库里的。
