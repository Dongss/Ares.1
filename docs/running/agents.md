# Agent：CLI、按难度选、出错和拆分任务

[返回目录](../running.md)

## Agent 用的 CLI

`agents.yaml` 里每个 Agent 的 `cli` 决定用哪个 CLI 运行它。可执行文件默认从 PATH 里找，不在 PATH 上时在 `config.yaml` 的 `bins` 里写路径（键就是 `cli` 的值，改了要重启 Master）。看板「配置」页的 Agent 一节列出了 Master 支持的 CLI 和其中能以只读方式运行的；某个 Agent 的设置它的 CLI 做不到时（比如下面 Codex 和 Gemini CLI 的 `permission: safe`），「配置」页和「Agent」页在这个 Agent 的状态下面写明，API 里是 `agentEntries` 各项的 `warnings`，键为 `agents.yaml#<id>` 的 `warnings` 里也有一份。

| `cli` | 默认的可执行文件 | 能以只读方式运行 | `effort` | 花费 | 读工作目录以外的目录（相关仓库的快照） |
|---|---|---|---|---|---|
| `claude-code` | `claude` | 能 | 传给 `--effort` | CLI 自己报 | 每个目录传一次 `--add-dir` |
| `cursor-agent` | `cursor-agent` | 不能 | 写在模型名里（比如 `grok-4.7-high`），不能配 `effort` 字段 | 不报，配了 `price` 由 Master 估算 | 不保证能读，只在提示词里给路径 |
| `codex` | `codex` | 能 | 传给 `-c model_reasoning_effort=…` | 不报，配了 `price` 由 Master 估算 | 本来就能读，不用传 |
| `gemini` | `gemini` | 不能 | 不支持，不能配 `effort` 字段 | 不报，配了 `price` 由 Master 估算 | 每个目录传一次 `--include-directories` |
| `opencode` | `opencode` | 能 | 写在模型名里，是模型的 variant（比如 `anthropic/claude-sonnet-4-5#high`），不能配 `effort` 字段 | CLI 自己报 | 在它运行用的配置里允许（`external_directory`） |

最后一列说的是 Agent 怎样读到工作目录以外的目录，目前就是相关仓库的只读快照（见 [多仓库：相关仓库和快照](multi-repo.md)）：不管哪种 CLI，提示词里都写着每份快照的路径和提交号；CLI 要先告诉它才能读的，适配器把这些目录传给它。Codex 的沙箱只限制写，本来就能读任意路径（它的 `--add-dir` 是让目录可写，所以不用）。cursor-agent 没有对应的参数，也不能保证它的工具不经批准就读工作目录以外的文件，`permission: full` 的 Agent 至少还能用命令去读。

需求评估、拆分任务（`planning: auto` / `llm`）和侦察都以只读方式运行，只能用能以只读方式运行的 CLI 的 Agent，否则加载模板时报错、侦察不启动；出错或额度用尽换 Agent 时，这几步也只换到这些 CLI 的 Agent。cursor-agent 和 Gemini CLI 的 Agent 只能做编码、评审和验收。同时配上 claude-code 和 codex 的 Agent，模板再写上 `on_rate_limit: switch_agent`（默认的 self-dev 模板已经写了），一家的额度用完时，Run 就换另一家接着做，不用停下来等；再配上 Gemini CLI 的 Agent，编码、评审和验收就多一家可以换；OpenCode 能接任意一家模型提供方（手里有哪家的 API key 都能用），它的 Agent 每一步都能做，需求评估、拆分任务和侦察也能换给它。怎么配见下面的[额度用完时换另一家 Agent](#额度用完时换另一家-agent)。

### 本机装没装这些 CLI

Master 自己检查本机有没有每个 CLI，不用等第一个 Run 出错才知道：

- **什么时候查**：启动时、配置重新加载时各查一次，都在后台进行，不耽误启动和监听；看板「Agent」页顶部「本机的 CLI」一节的「重新检查」按钮（API `POST /api/clis/refresh`，查完才返回，返回的就是查完的结果，页面直接用它更新，不再另外读一次配置）也会再查一次，装好 CLI 之后点它就行。同一时间只查一次，正在查的时候再要求查，就等这一次查完。结果只放在内存里，不写数据库，也不记事件。
- **找哪个文件**：适配器实际启动的那个，也就是 Master 启动时 `bins` 里写的（没写就用上表的默认名字）。改了 `bins` 要重启 Master 才换文件，所以配置重新加载时只重新看「在不在」，不换路径。`bins` 写的是绝对路径，就看这个文件在不在、能不能执行；不是绝对路径，就按 Master 进程的 PATH 逐个目录找，第一个能执行的就是要用的（同名的目录、PATH 里的空项都跳过）。Master 自己找，不调用 `which`，也不经过 shell。
- **版本**：找到后不经过 shell 运行 `<可执行文件> --version`（标准输入为空，环境和 Agent 一样去掉了 GitHub 和 GitLab 凭据），取标准输出第一个非空行，标准输出是空的就取标准错误的；去掉颜色等控制字符，超过 120 个字截断，用户目录换成 `~`。它在自己的进程组里运行，10 秒还没结束就连同它启动的进程一起结束，算作读不到版本。除此以外什么都不运行，不调用任何 Agent 的 API，也不花钱。
- **结果**：`GET /api/config` 的 `clis` 每项是 `{ cli, readOnly, bin, found, path, version, problem, checkedAt, checking }`：
  - `bin`：要找的可执行文件，就是 `bins` 里写的或默认名字；`null` 表示这个适配器不启动可执行文件（测试用的假适配器），不检查。
  - `found`：在不在、能不能执行（`--version` 失败也算在）；第一次检查完成前是 `null`。
  - `path`：找到的文件，用户目录写成 `~`；`not_executable` 时是那个不能执行的文件；没有就是 `null`。
  - `version`：`--version` 输出的第一行，读不到就是 `null`。
  - `problem`：`not_found`（没找到）、`not_executable`（文件在，但不能执行）、`version_failed`（找到了，但 `--version` 出错或超时）三者之一，没问题是 `null`。看板按自己的语言显示对应的说明。
  - `checkedAt`：这一项上次检查完的时间；`checking`：现在正在检查，这时其余字段还是上一次的结果。
  - `POST /api/clis/refresh` 等这次检查做完，返回同样格式的 `clis` 列表。它是写请求，和别的写请求一样要通过 Origin 检查，本机以外的请求要先登录（见「HTTP API 挡住网页发来的请求」和「人不在机器前：远程打开看板」）。
- **看板**：「Agent」页顶部「本机的 CLI」一节列出每个 CLI 找没找到、路径（`~` 形式）、版本、能不能以只读方式运行；没找到时写明「安装它，或在 config.yaml 的 bins 里写路径，改了 bins 要重启 Master」，不能执行时提示加上执行权限。正在检查时页面每秒刷新一次，直到查完。下面的 Agent 列表里，CLI 没找到的 Agent 在状态下面标「CLI 没装」（文件在但不能执行的标「CLI 不能执行」），这样的 Agent 一运行就会出错。
- **首页和说明页的提示**：Agent 跑不起来时，看板首页最上面显示一个红色的提示，列出缺什么，带「去 Agent 页」的链接（有模板或需求来源的问题时还有「去配置页」）；说明页「接入新项目」一节开头的检查项「有能用的 Agent」没通过时给出同样的说明和链接，通过时写「通过」。列出的问题有：agents.yaml 里没有启用的 Agent（写明停用的和无效的）；启用的 Agent 用的 CLI 在本机都没找到或不能执行；启用的 Agent 里没有能以只读方式运行的（需求评估、拆分任务和侦察要用）；没加载的模板文件，原样列出 Master 报的问题（比如「阶段 review：Agent claude-reviewer 不存在或未启用」）；已加载的模板里，某个阶段的 Agent（用 `agent_candidates` 时是全部候选）的 CLI 在本机都用不了，写明模板和阶段；仓库的侦察用的 Agent 不存在或未启用，这个仓库的需求来源因此停用（原样列出 Master 报的这一条目的全部问题，侦察只是其中一条，同一条目的别的问题比如 `deliver: pr` 没开 `push` 也列在一起），或者它的 CLI 在本机用不了。还没查完的 CLI 不算缺。提示只读 `GET /api/config`，在 `agents.changed` 和配置重新加载（`config.*` 事件）时刷新，CLI 正在检查时每秒刷新一次，打开页面时也重新读，所以问题都解决后提示自己消失。

### 试跑 Agent

在本机找到了 CLI，不代表这个 Agent 能用：CLI 可能没登录，账号可能没有这个模型的权限，额度可能用完了，网络也可能把它挡在 API 外面（曾经有个 Run 的 Agent 全被 HTTP 403 挡住，Run 失败了）。不想等开了 Run 才发现，就试跑一次：让这个 Agent 回答一个极小的任务，当场看它能不能用、不能用是哪种原因。

**试跑会花钱**：它真的调用 Agent 的 API，和一次很短的执行一样按用量计费，一般几分钱。

**怎么跑**：

- 看板「Agent」页：`agents.yaml` 里每个启用的 Agent 在 id 下面有「试跑」按钮（停用的、无效的、已经不在 `agents.yaml` 里的没有）。点了之后按钮变成「试跑中…」，点不了，这一行下面显示「试跑中」，跑完换成结果（见下面的「结果」）；结果可以「关闭」。几个 Agent 可以同时试跑。
- API：`POST /api/agents/:id/trial`，不带请求体。请求要等试跑结束、临时目录删掉才返回，最长 3 分钟多一点。它是写请求，和别的写请求一样要通过 Origin、Host 检查，本机以外的请求要先登录（见「HTTP API 挡住网页发来的请求」和「人不在机器前：远程打开看板」）。

**怎么跑的**：

- 在系统临时目录建一个空目录（`ares1-agent-trial-*`），CLI 在它里面的 `work` 空目录里运行，原始输出写在旁边；CLI 的 `TMPDIR` 是旁边的 `tmp` 目录，它写的临时文件也留在这里。无论成功、失败、超时还是被结束，跑完都把整个目录删掉（CLI 写在 `TMPDIR` 的临时文件也一起删掉），不在数据目录留任何文件。
- 提示词按 Master 的语言写，只让它用 `{"ok": true}` 这个 JSON 回答，不读写文件、不执行命令。用这个 Agent 的 `model`、`effort` 和 `args`。
- 环境和 Agent 平时的一样，由 Master 准备：没有 GitHub、GitLab、Gitea 凭据（见「Agent 拿不到 GitHub 和 GitLab 凭据」）；试跑不属于任何仓库，所以也没有任何仓库的环境变量和私密文件，PATH 里没有 `ares1-run`。
- CLI 能以只读方式运行的（claude-code、codex、opencode，见上面的表）以只读方式运行；不能的（cursor-agent、gemini）用 `permission: safe`，不管这个 Agent 自己配的 `permission`。
- 最多 3 分钟，不看 Agent 的 `timeout_minutes`；到时还没答完就结束它，算作 `timeout`。
- 「本机装没装这些 CLI」已经查出这个 CLI 没找到或不能执行时，不启动进程，直接返回 `not_installed`，不花钱。还没查完、或者查到了的，照常启动。
- CLI 正常跑完这一轮就算成功，不细究它答的内容。

**结果**：`200`，返回体是 `{ ok, durationMs, costUsd?, model?, kind?, message? }`，失败的试跑也是 200：

- `ok`：是否成功；`false` 时 `kind` 说明原因。
- `durationMs`：从开始到结束用了多少毫秒。
- `costUsd`：花了多少美元。优先用 CLI 自己报的；没报就按这个 Agent 的 `price` 和 token 用量估算；都没有就不返回这个字段，表示未知（不是免费），看板写「未知」。`not_installed` 没有调用 API，不花钱，是 0（直接返回的和启动时才发现找不到可执行文件的都是），看板显示 $0。
- `model`：CLI 说它实际用的模型（比如别名背后的完整名字），没说就是 Agent 配的 `model`；没启动进程时没有，`not_installed` 都没有（启动时才发现找不到可执行文件的，进程也没起来）。
- `kind`：失败的种类，成功时没有，见下面。
- `message`：CLI 的报错，或者出了什么问题，没有可说的时候没有。先把用户目录换成 `~`、把所有登记了的仓库的环境变量和私密文件的值遮住，再截到 500 个字以内（截掉的用 `…` 标出）。

`kind` 的取值，以及看板给的建议：

| `kind` | 意思 | 怎么处理 |
|---|---|---|
| `not_installed` | 没装 CLI：启动时找不到可执行文件（spawn `ENOENT`），或者 Master 检查本机的 CLI 时已经知道没找到、不能执行（这时不启动进程） | 安装这个 CLI，或者在 `config.yaml` 的 `bins` 里写对它的可执行文件（改了 `bins` 要重启 Master） |
| `auth` | 没登录或没有权限：报错里有未登录、请登录、401、403、forbidden、unauthorized、invalid api key、token 过期一类的字样（中英文都认） | 在本机用这个 CLI 登录，或者检查 API key 和账号的权限 |
| `rate_limited` | 额度用完或被限流：适配器报的，或者报错里写着（和 Run 里认限流的规则一样，见「Agent 出错时」） | 等额度恢复，或者换一个 Agent |
| `unreachable` | 连不上 API：适配器报的，或者报错里是连接被拒、超时、DNS 失败、请求被网络拦下之类（同上） | 检查网络、代理，以及所在地区是否被拦 |
| `timeout` | 3 分钟内没有答完 | 检查网络或模型名 |
| `failed` | 其他错误，包括临时目录建不起来、CLI 启动不了，以及 Master 停止时被结束的 | 看 `message` 找原因 |

几种字样同时出现时，依次看：超时、没装、适配器报的种类、报错里的限流和连不上、登录和权限，都不是就是 `failed`。所以额度用完时附带的 401、403 算 `rate_limited`；写明请求在到达 API 之前就被网络拦下的 403（比如 Claude Code 的「Request blocked before it reached Anthropic's API (HTTP 403)」）算 `unreachable`，不是账号的问题。

**拒绝试跑**：下面几种情况不启动任何东西，返回 `{ "error": "<用 Master 的语言写的原因>" }`：

- 404：`agents.yaml` 里没有这个 Agent。
- 409：这个 Agent 已停用（启用后再试），或者它的配置有错误（改好后再试），或者 Master 没有它的 CLI 的适配器。
- 409：同一个 Agent 已经在试跑，等这次跑完再试。别的 Agent 不受影响。
- 409：Master 正在停止。

**Master 停止时**：先不再接受新的试跑，结束正在跑的 CLI，等它们的临时目录删掉、事件记下之后才关数据库。被结束的试跑返回 `failed`，`message` 写明是 Master 停止了。

**事件**：每次试跑（包括直接返回 `not_installed` 的，不包括被拒绝的）结束时记一条全局事件 `agent.trialed`，数据是 `{ agent, ok, kind, costUsd, durationMs }`：`kind` 成功时为 `null`，`costUsd` 未知时为 `null`。看板「事件」页按看板的语言写成「试跑 Agent claude-coder：成功，用时 12 秒，$0.03」「试跑 Agent codex-coder 失败：没有登录或没有权限……」，失败的标成橙色，链到「Agent」页。这条事件不发通知（不发系统通知、webhook，看板也不发浏览器通知）：是人在看板上点的，看板上马上就有结果。

**花费和预算**：试跑是人主动发起的，和手动开的 Run 一样，不受任何仓库的 `daily_budget_usd` 限制，也不算进它的当天自动花费，不会让侦察、自动采纳和自动重做因此停下。但它的花费会算进统计页：从 `agent.trialed` 事件按结束的时间汇总，所选时间范围的总花费和每日花费里单独显示一项「试跑」（每日花费的柱子里有自己的颜色，明细表里有自己的一列）；不按仓库分，所以「按仓库」里没有它，选了某个仓库时不计。`GET /api/stats` 里是 `cost.trialsUsd`、`cost.unknownTrials`（启动了 CLI 却不知道花费的次数，没装的不算）和 `cost.byDay` 每项的 `trialsUsd`。

### Codex CLI

Master 用 `codex exec` 非交互地运行它（按 codex-cli 0.172 的 `codex exec --help` 核对过）：

```
codex exec --json --skip-git-repo-check --ignore-user-config --ignore-rules --model <model>
  --sandbox <read-only | workspace-write> -c approval_policy="never"
  [-c sandbox_workspace_write.network_access=true] [-c model_reasoning_effort="<effort>"]
  [--ephemeral] [--output-schema <临时文件>] [<args>] [resume <会话 id>] -
```

- 提示词从 stdin 传入（最后的 `-`），工作目录就是进程的当前目录。
- 只读运行（需求评估、拆分任务、侦察）：只读沙箱（`--sandbox read-only`），Codex 仍会运行读文件、搜索的命令，但写不了任何东西；加 `--ephemeral`，不保留会话，也从不恢复会话。不看 Agent 的 `permission`。
- `permission: full`（默认）：工作目录可写的沙箱（`--sandbox workspace-write`），可以改工作目录里的文件、执行命令、联网；`approval_policy="never"`，不等交互审批（没人能审批）。不用 `--dangerously-bypass-approvals-and-sandbox`：命令照样在沙箱里运行，写不了工作目录以外的地方（临时目录除外）。
- `permission: safe`：Codex 没有「只改文件、不执行命令」的模式，它改文件本身就要用命令或补丁工具，所以同样用工作目录可写的沙箱，只是不能联网。加载 `agents.yaml` 时会对 `cli: codex` 配 `permission: safe` 给出警告，看板「配置」页和「Agent」页都会显示。只拿它做需求评估、拆分任务和侦察时不受影响。
- `effort`：`low` / `medium` / `high` / `xhigh` / `max` 也是 Codex 自己的推理强度名，原样传过去；模型不一定每档都支持（比如有的模型没有 `max`），配了模型不支持的档位时以 Codex 的处理为准，它报错的话这次执行按出错处理。
- 输出格式：Master 要的 JSON Schema 写到一个临时文件里，用 `--output-schema` 传入，执行结束后删掉。Codex 背后的接口只接受严格形式的 Schema（每个对象列出全部属性、不允许多余的属性），所以传过去之前先改写：可选的属性改成必填、可以为 `null`，去掉 `minLength`、`default` 这类约束；结果回来后再把这些 `null` 去掉，照常按完整的格式校验。Codex 最后一条回复就是这个 JSON。
- 返工时用 `codex exec … resume <会话 id> -` 接着上一次的会话。
- 不读 `~/.codex/config.toml` 和执行规则（`--ignore-user-config`、`--ignore-rules`），就像 Claude Code 不读用户级设置一样：个人配的 MCP 服务器、hooks、交互时批准过的命令不会带进 Agent 的执行，它们可能带着 GitHub 凭据，或者能在沙箱外执行命令。登录信息照常从 `~/.codex`（`CODEX_HOME`）读。需要改 Codex 的设置时写在 Agent 的 `args` 里，比如 `args: ["-c", "model_verbosity=low"]`；`args` 加在 `resume` 之前，`--add-dir` 这类 `codex exec` 自己的选项也能用。`--sandbox` 由上面的规则决定，不要写在 `args` 里。
- Master 解析它的 JSONL 输出：`thread.started` 里的 `thread_id` 是会话 id；`item.completed` 里的 `agent_message` 是回复，`command_execution`、`file_change`、`mcp_tool_call`、`web_search` 显示成工具调用；`turn.completed` 的 `usage` 是 token 用量（`cached_input_tokens` 单独记为缓存，不算进输入）。Codex 的 JSONL 不报实际用的模型，看板上显示配置的模型。
- 环境变量和别的 Agent 一样去掉了 GitHub 和 GitLab 凭据（见「Agent 拿不到 GitHub 和 GitLab 凭据」），Master 不另外给它任何凭据。

### Gemini CLI

Master 无交互地运行 Gemini CLI（按 Gemini CLI 0.46.0 的 `gemini --help` 和它的源码核对过）：

```
gemini --output-format stream-json --model <model> --approval-mode <yolo | auto_edit>
  --skip-trust --extensions none --allowed-mcp-server-names ares1-none
  [--resume <会话 id>] [<args>]
```

- 提示词从 stdin 传入：不带 `-p`、stdin 又不是终端时，CLI 无交互地运行，把 stdin 当作提示词。工作目录就是进程的当前目录。
- `permission: full`（默认）：`--approval-mode yolo`，自动批准一切工具，能改文件、执行命令（没人能审批）。
- `permission: safe`：`--approval-mode auto_edit`，只自动批准改文件；没有终端时，要批准的工具（比如执行命令）一律被拒绝。但这做不到严格：模型可以先进入计划模式，再自己批准计划退出，退出后就换成了 yolo，照样能执行命令；`~/.gemini` 里你自己的策略和设置自动批准的命令也照样能执行。所以加载 `agents.yaml` 时会对 `cli: gemini` 配 `permission: safe` 给出警告，看板「配置」页和「Agent」页都会显示。
- 只读：Gemini CLI 没有它自己强制执行的只读模式。计划模式（`--approval-mode plan`）只让模型读，但没有终端时 CLI 让模型自己批准计划、退出计划模式，之后自动批准一切工具，不能算只读。所以 Gemini 的 Agent 不能用于需求评估、拆分任务（`planning: auto` / `llm`）和侦察：模板里这样用会报错、模板被停用，侦察用它时不启动；出错或额度用尽换 Agent 时，这几步也不会换到它。编码、评审和验收都能用它；试跑时用 `permission: safe`。
- `effort`：Gemini CLI 没有推理强度的设置，不能配 `effort` 字段：配了的 Agent 加载时报错「gemini 不能配置 effort，请去掉 effort 字段」，被停用；看板的表单选了 gemini 就没有 effort 一项，原地写着这句话。`args` 里也不要写别的 CLI 的 `--effort`。
- 模型：`model` 原样传给 `--model`，写 Gemini 的模型名（比如 `gemini-2.5-pro`），也可以写 CLI 的别名（`auto`、`pro`、`flash`）；账号能用哪些模型，在 `gemini` 里用 `/model` 查看。实际用的模型从 `init` 事件里取；结束时 `result` 的 `stats.models` 里用 token 最多的那个也记为实际用的模型，所以写别名、或者 CLI 自己换了模型时，看板上看得出实际用的是哪个。
- 花费：Gemini CLI 只报 token 数、不报花费，配了 `price` 由 Master 按 token 用量估算，没配就是未知。`stats` 的 `input_tokens` 含缓存的部分，Master 把缓存（`cached`）单独记、不算进输入；思考用的 token 不在 `output_tokens` 里，用 `total_tokens` 减去输入和输出算出来，算进输出（按输出的价格计费）。
- 返工时用 `--resume <会话 id>` 接着上一次的会话。Gemini CLI 按项目目录保存会话，同一个工作目录里返工能接上；它没有不保存会话的参数。
- 不加载你装的扩展和 MCP 服务器（`--extensions none` 关掉所有扩展；`--allowed-mcp-server-names` 只允许一个谁都没有的 `ares1-none`，CLI 不接受空的名字，这样一个 MCP 服务器也不启动），理由和 Codex 的 `--ignore-user-config` 一样：个人的扩展、MCP 服务器可能带着凭据，或者添加工具和钩子。CLI 没有参数能不读 `~/.gemini` 里你自己的设置、策略和钩子，它们照样生效，不想带进 Agent 的执行就别配在那里。
- `--skip-trust`：Gemini CLI 开了文件夹信任时，在没信任过的目录里（每个 Run 的工作目录都是新的）无交互地运行会被拒绝，或者退回逐个询问的审批模式；这个参数让这一次运行信任工作目录。
- `args` 原样加在最后。`--model`、`--approval-mode`、`--output-format` 由上面的规则决定，不要写在 `args` 里。
- Master 解析它的 stream-json 输出（每行一个 JSON）：`init` 的 `session_id` 是会话 id；助手的 `message`（分段发来）拼成回复，`tool_use` 显示成工具调用；`error` 事件显示在 stderr 一栏，这一轮最后成功了就不算失败；`result` 的 `status` 为 `success` 算正常结束，否则是失败，`stats` 是 token 用量。失败的原因（也据此判断是不是限流、连不上 API）先看 `result` 的 `error.message`，没有就看最后一个不是警告（`severity` 不是 `warning`）的 `error` 事件，再没有就看 stderr 的末尾：警告之后这一轮照样往下跑，失败往往和它无关，所以不拿它当原因。它没有按 JSON Schema 输出的参数，Master 和 cursor-agent 一样从最后一条回复里读 JSON 报告。
- 登录用 Gemini CLI 自己的，以[它的文档](https://www.geminicli.com/docs/get-started/authentication)为准，Master 不另外给它凭据：
  - Google 账号：在终端运行一次 `gemini`，选 Sign in with Google，在浏览器里登录，凭据存在 `~/.gemini` 里；用公司的 Gemini Code Assist 许可时还要设 `GOOGLE_CLOUD_PROJECT`。
  - Gemini API key：设 `GEMINI_API_KEY`。
  - Vertex AI：设 `GOOGLE_API_KEY` 和 `GOOGLE_GENAI_USE_VERTEXAI=true`。
  - 环境变量要设在启动 Master 的环境里（保活脚本、launchd 或 systemd 启动的也一样），Agent 的环境从它来。CLI 也读 `.env` 文件，但用的是离工作目录最近的一个 `.gemini/.env` 或 `.env`，没有才用 `~/.gemini/.env`、`~/.env`：项目里有 `.env`（比如仓库登记的私密文件）时，`~/.gemini/.env` 里的 key 就读不到了，所以 key 放在 Master 的环境里最稳。
  - Google 登录过期时，CLI 在 stdin 上问要不要打开浏览器，Master 传入的提示词第一行被当成回答「否」，这次执行失败，stderr 里有 `Authentication cancelled by user`。在终端运行一次 `gemini` 重新登录就好；试跑一次（见上面的「试跑 Agent」）能马上看出来。
- 环境变量和别的 Agent 一样去掉了 GitHub 和 GitLab 凭据（见「Agent 拿不到 GitHub 和 GitLab 凭据」）。

### OpenCode

[OpenCode](https://opencode.ai) 用同一个 CLI 接很多家模型提供方（Anthropic、OpenAI、Google、OpenRouter、DeepSeek、本地模型等），手里有哪家的 API key，就能用哪家的模型当 Agent。Master 无交互地运行它（按 OpenCode 2.1.2 的 `opencode run --help` 和实际运行核对过）：

```
opencode run --standalone --format json --model <提供方/模型[#variant]>
  [--session <会话 id> --fork] [<args>]
```

跑完、有会话 id 时，再读一次这个会话用了多少（见下面的「花费」）：

```
opencode api --standalone session.get --param sessionID=<会话 id>
```

- 提示词从 stdin 传入（stdin 不是终端时 CLI 读它）。工作目录就是进程的当前目录，环境变量 `PWD` 也设成它：OpenCode 先看 `PWD` 再看当前目录。
- `--standalone`：用这个进程的环境另起一个私有的服务器，和 CLI 在同一个进程组里，结束时一起结束。不加时 CLI 把这次运行交给你可能开着的后台服务，那个服务有它自己的环境，下面的设置都传不过去。
- `model`：写成「提供方/模型」（比如 `anthropic/claude-sonnet-4-5`、`openrouter/qwen/qwen3-coder`、`deepseek/deepseek-chat`），原样传给 `--model`。本机能用哪些，用 `opencode models` 查看；OpenCode 自带的提供方 `opencode` 里有几个不用登录的免费模型（比如 `opencode/big-pickle`）。
- `effort`：OpenCode 的推理强度是模型的 variant，写在模型名的 `#` 后面（比如 `anthropic/claude-sonnet-4-5#high`）；有哪些 variant 看模型，写了模型没有的 variant，这次执行失败（`Variant unavailable`）。所以不能配 `effort` 字段：配了的 Agent 加载时报错「opencode 的 effort 包含在模型名里（如 anthropic/claude-sonnet-4-5#high），请写进 model，不要配置 effort 字段」，被停用；看板的表单选了 opencode 就没有 effort 一项，原地写着这句话。
- 权限：Master 把一段 OpenCode 配置放在环境变量 `OPENCODE_CONFIG_CONTENT` 里传给它，不往工作目录写任何文件，也不读写你自己的 OpenCode 配置。权限是按工具给的，没放行的工具 OpenCode 直接不提供给模型，所以下面三种都是严格的：
  - `permission: full`（默认）：所有工具都允许（`"*": "allow"`），能改文件、执行命令、开子 Agent、联网。
  - `permission: safe`：只允许读、搜索和改文件（`read`、`glob`、`grep`、`edit`、`write`、`patch`），其余一律拒绝（`"*": "deny"`），所以没有 shell 执行不了命令，也开不了子 Agent；另外关掉格式化工具和语言服务器（它们会运行仓库里的程序）。加载 `agents.yaml` 时不警告。
  - 以只读方式运行（需求评估、拆分任务、侦察，以及试跑）：只允许读和搜索（`read`、`glob`、`grep`），不看 `permission`，同样关掉格式化工具和语言服务器；不续接会话，也不保留会话：会话库放在这次执行自己的临时目录里（`OPENCODE_DB`），跑完和目录一起删掉。所以 OpenCode 的 Agent 可以用于需求评估、拆分任务和侦察。
  - 三种都关掉 OpenCode 的快照（`snapshot: false`，提交由 Master 做）、自动更新和分享。
- 不读别的配置，免得把上面的权限放松：`OPENCODE_CONFIG_DIR` 指向这次执行在 Run 的临时目录（`TMPDIR`）里建的一个空目录，跑完删掉，所以 `~/.config/opencode` 里你自己的配置（提供方、权限、插件、MCP 服务器）都不读；`OPENCODE_CONFIG` 指定的配置文件也去掉；仓库里的 `opencode.json` 和 `.opencode` 目录不读（`OPENCODE_DISABLE_PROJECT_CONFIG`）；Claude Code 的 `~/.claude` 也不读（`OPENCODE_DISABLE_CLAUDE_CODE`）。不读仓库的配置，OpenCode 也就不自己读仓库的 `AGENTS.md` 了，所以注入的配置用绝对路径把它列在 `instructions` 里（没有 `AGENTS.md` 时列 `CLAUDE.md`）。在全局 `opencode.json` 里自己定义的提供方（比如写了 `baseURL` 的）因此也用不了，要用的提供方请照下面的办法准备 key。
- 提供方的 key，Master 不另外给，OpenCode 照它自己的办法找：
  - `opencode auth login`：在终端运行，选提供方，按提示登录或填 key。凭据存在 OpenCode 的数据目录（`~/.local/share/opencode/auth.json`），Master 不改它，所以照样能用。
  - 环境变量：各家提供方有自己的变量（比如 `ANTHROPIC_API_KEY`、`OPENAI_API_KEY`、`OPENROUTER_API_KEY`、`DEEPSEEK_API_KEY`），设在启动 Master 的环境里（保活脚本、launchd 或 systemd 启动的也一样），Agent 的环境从它来；只给某个仓库用的，也可以写成这个仓库的环境变量（见 [仓库的环境变量](repo-env.md#仓库的环境变量)），它们只传给这个仓库的编码、评审和验收。
  - 免费模型（提供方 `opencode`）不用 key，用完当天的免费额度后报 `provider.free-limit`，按额度用尽处理。
  - 没有 key 或者模型名写错，这次执行失败，报错是 `Model unavailable: <提供方/模型>`；试跑一次（见上面的「试跑 Agent」）能马上看出来。
- 花费：OpenCode 按它知道的模型价格自己报花费（单位美元），不用配 `price`。每一步结束时的 `step_finish` 事件带这一步的 token 数和花费，但 2.1.2 常常漏掉最后一步的，事件里也不写实际用的模型，所以跑完后 Master 用上面的 `opencode api … session.get` 读这个会话的合计：花费、token 数和实际用的模型（`提供方/模型`，variant 不是 `default` 时带上 `#variant`）。读不到时就用事件里已有的那几步。token 的记法：`input` 不含缓存，缓存写入（`cache.write`）也算输入，缓存读取（`cache.read`）单独记，推理（`reasoning`）算进输出。子 Agent 的会话不在主会话的事件和合计里，它的用量算不进来。
- 返工时用 `--session <会话 id> --fork` 接着上一次的会话：分出一个新会话，带着原来的全部记录，但只计自己的用量，所以上面读到的合计就是这一次的。新会话的 id 记下来，下次返工再从它分。会话存在 OpenCode 的数据库里（默认 `~/.local/share/opencode/opencode.db`，在 OpenCode 里也能看到这些会话）；以只读方式运行的不保留，见上面。
- 限流和连不上：OpenCode 自己会重试（最多 10 次，限流时按提供方说的时间等，每次最多 15 分钟），重试完还不行才报错。Master 先看错误事件的类型：`provider.rate-limit`、`provider.quota`、`provider.free-limit` 算额度用尽或被限流，带了 `retryAfterMs` 就从报错的时间算出恢复时间；`provider.transport`（连接被拒、断开）和 `provider.timeout` 算连不上 API；`provider.auth`（key 不对、没有权限）要人处理，都不算；别的类型照下面「Agent 出错时」里错误文字的规则认。
- `args` 原样加在最后（比如 `["--agent", "plan"]`）。`--model`、`--format`、`--session` 由上面的规则决定，不要写在 `args` 里。
- Master 解析它的 JSON 输出（每行一个 JSON，每个事件带 `sessionID`）：`text` 是回复的一段，同一步里接连的几段拼成一条回复，最后一条回复就是最终回复；`tool_use` 显示成工具调用；`step_finish` 是一步的 token 数和花费；`error` 是报错，显示在 stderr 一栏。进程退出码不是 0 或者有 `error` 事件算失败。它没有按 JSON Schema 输出的参数，Master 和 cursor-agent 一样从最后一条回复里读 JSON 报告。
- 环境变量和别的 Agent 一样去掉了 GitHub 和 GitLab 凭据（见「Agent 拿不到 GitHub 和 GitLab 凭据」）。

### 在看板上新增、修改、停用、删除 Agent

想加一个 Agent，或者把编码换成 Codex，在看板「Agent」页就能做：Agent 列表上面有「新增 Agent」按钮，`agents.yaml` 里的每个 Agent 在 id 下面有「修改」「停用」（停用了的是「启用」）和「删除」。它们调用下一节的 API，结果和手改 `agents.yaml` 一样：Master 只改写这一项，别的 Agent 和注释原样保留，校验通过才保存，马上生效。

- 表单每一项按 `agents.yaml` 里的键命名：`id`（只有新增时能填，保存后不能改）、`cli`、`model`、`effort`、`tier`、`cost`、`permission`、`tags`（用逗号分隔）、`timeout_minutes`、`price` 的 `input` 和 `output`（两项都填或都不填）、`args`（每行一个）。修改时从这一项现在的设置开始；`enabled` 不在表单里，保存时保持原样（加载不了的项例外，见下面「停用」「启用」那一条）。
- `cli` 下拉框只列 Master 支持的 CLI，每个后面写着本机检查的结果（找到了、没找到、不能执行、检查中…，和「本机的 CLI」一节一样，见「本机装没装这些 CLI」）和能不能以只读方式运行。选中的 CLI 下面再写一遍：没找到时写明怎么办，不能以只读方式运行的写明它不能用来做需求评估、拆分任务和侦察。
- 表单只显示所选 CLI 用得上的项：选 cursor-agent 或 opencode 时没有 `effort`，原地说明 effort 写在模型名里（如 `grok-4.7-high`、`anthropic/claude-sonnet-4-5#high`）；选 gemini 时也没有，原地说明它不能配置 effort；选 Codex 或 gemini 再选 `permission: safe` 时，下面显示和加载 `agents.yaml` 时一样的警告（见「Codex CLI」「Gemini CLI」）。
- 请求体只带和默认值不同的项（`tier: mid`、`cost: mid`、`permission: full`、`enabled: true`、空的 `tags` 和 `args` 都不带），所以这些不写进文件；这一项原来写着的、和默认值一样的行会删掉，原来有、表单里空着的项也会删掉（`PUT` 整项改写）。
- 「停用」「启用」把这一项现在的全部设置原样提交，只改 `enabled`。加载不了的项（状态「无效」）没有这个按钮，用「修改」改好它或者「删除」；修改时表单只认得出它写的 `cli`、`model` 和 `enabled`，其余各项从默认值开始。写着 `enabled: false` 的，保存后仍然停用；没写 `enabled`，或者写的不是 `true`、`false`（这一项可能正因此加载不了）的，保存后是启用的，表单上方的提示写明这一点。已经不在 `agents.yaml` 里、只留有记录的 Agent 没有按钮。「删除」要再点一次确认。
- 表单发送前先查看得出的问题（id 的格式、重名、Master 不支持的 CLI、没填 `model`、`price` 只填了一项等），有问题时列在表单下面，「保存」点不了。必填的 `id`、`cli`、`model` 空着时，在动过这一项之前不当作问题列出，只在「保存」「取消」旁边用灰字写「还没填：id、model，填好才能保存」，免得表单一打开就满是错误；动过之后又清空的，照常列出。「保存」照样点不了。Master 拒绝时，400 逐条显示它说的问题；删除被拒绝时（409，还有模板或侦察用着这个 Agent），按看板的语言列出是哪些模板的哪些阶段、哪些仓库的侦察。
- 保存成功后表单关掉，列表上面写明做了什么；停用一个还有模板或侦察用着的 Agent 时，一并显示跟着停用的模板和需求来源（`notice`），这次改动带来的警告（`warnings`）也列在那里，用 Master 的语言。保存了却没能重新加载配置时（`reloaded` 为 `false`），不说「已生效」，而是写明还没生效、看下面的警告。页面收到 `agents.changed` 事件就刷新，在别的浏览器或用 API 改的也跟着变。
- 窄屏（手机）上表单一项一行，按钮和输入框加高到方便点，Agent 列表在自己的框里横向滚动。

### 用 API 新增、修改、停用、删除 Agent

不用去数据目录手改 `agents.yaml`：Master 替你改写 `agents.yaml` 里这个 Agent 的条目，校验通过才保存，马上重新加载。它改的就是 `agents.yaml`，没有另存一份：手改和用 API 改效果完全相同，之后也可以接着手改。看板「Agent」页的表单和按钮用的就是这几个接口（见上一节）。

- `POST /api/agents`：新增。请求体是 Agent 的 id 加上它的设置，id 要以小写字母开头，只能有小写字母、数字、`-` 和 `_`，不能和 `agents.yaml` 里已有的重名（停用的、无效的也算）。成功返回 201。
- `PUT /api/agents/:id`：整项改写 `agents.yaml` 里已有的这个 Agent（停用的、无效的也行），请求体是它的设置，不带 id。停用就是带上 `"enabled": false`，重新启用就是去掉它或写 `true`。成功返回 200。
- `DELETE /api/agents/:id`：删除，不带请求体。成功返回 200。

设置的字段名和 `agents.yaml` 里的一样：

```json
{
  "id": "codex-coder",
  "cli": "codex",
  "model": "gpt-5.5",
  "effort": "high",
  "tier": "high",
  "cost": "mid",
  "tags": ["coding"],
  "enabled": true,
  "permission": "full",
  "args": ["-c", "model_verbosity=low"],
  "price": { "input": 1.25, "output": 10 },
  "timeout_minutes": 60
}
```

- `cli`、`model` 必填，其余可选；每个字段的校验（取值范围、格式）和 `agents.yaml` 里的一样，报错文字也一样。多带了别的字段（包括拼错的）返回 400。
- 请求体是这个 Agent 的全部设置：只写带了的字段，没带的不写进文件，由 schema 补默认值（`tier: mid`、`cost: mid`、`enabled: true`、`permission: full`，`effort` 不写就用 CLI 自己的默认值），和手改时不写一样；条目里原来有、这次没带的字段删掉。字段按上面的顺序写。

Master 这样改写 `agents.yaml`：

- 只动这个 Agent 的那几行：别的 Agent、它们之间的注释和文件里其余的内容一个字节都不变。新增的加在最后一个 Agent 后面，最后一个 Agent 和它前面的之间空了一行时也空一行；`agents` 不存在时在文件末尾新建。
- 改写已有的 Agent 时，只有变了的字段那一行变：值就地替换，行尾的注释尽量留在原来那一列（新值太长时和值之间留一个空格）；没变的字段连同注释一字不动；去掉的字段连同它上面紧挨着的注释行删掉；新加的字段写在请求体里排在它前面的那个已有字段后面。`price` 这样分行写的映射也一样按字段改。
- 删除时连同它上面紧挨着的注释行（和它的键同一列的）一起删掉，前后都有空行时只留一个。删掉最后一个 Agent 时写成 `agents: {}`。
- 字段做不到就地改时（新值要写成好几行、原来的值是 `- a` 这样分行写的列表、这个 Agent 写成了一行等），把这个 Agent 的条目整个按 YAML 重新输出：别的 Agent 照样一字不动，这个 Agent 的注释都在，但行尾注释的对齐可能被改。一行写完的 Agent（`coder: { cli: fake, model: coder }`）改写后还是一行。
- 连只动这个 Agent 也做不到时（`agents` 写成了 `{ ... }` 或是空的、各个 Agent 的键不在同一列、删掉的是最后一个 Agent 等），把整个 `agents` 一节按 YAML 重新输出。这时内容和注释都还在，但行尾注释的对齐、注释的缩进可能被改。接口返回不区分这几种情况，在意格式的话保存后看一眼 `agents.yaml`。
- `agents.yaml` 是符号链接时写到它指向的文件；还没有 `agents.yaml` 时按空文件处理。先写到同一目录的临时文件（`.agents.yaml.<随机串>.tmp`，保留原文件的权限），校验通过后用 rename 一次换上去；没通过就删掉临时文件。

换上去之前，Master 把改好的文件按加载规则完整加载一遍（用现在的 `config.yaml`、数据目录的 `workflows/` 和各仓库自带的模板），这个 Agent 自己的条目有问题时返回 400，`agents.yaml` 不变：`cli` 不是 Master 支持的（见上面的表，「配置」页也列着）、cursor-agent 配了 `effort`、`effort` 和 `args` 里的 `--effort` 同时写了等。只看这个 Agent 自己的条目：

- 停用一个模板或侦察正在用的 Agent 照样保存：停用就是这个意思。用到它的模板（数据目录的和仓库自带的，看每个阶段的 `agent` 和 `agent_candidates`）在重新启用它之前会停用，侦察用它的仓库的需求来源也会停用；返回里的 `notice` 写明是哪些模板的哪些阶段、哪些仓库的侦察。
- 改了设置让用到它的地方出了新问题（比如把需求评估阶段的 Agent 换成不能只读运行的 cursor-agent）也照样保存，`warnings` 里逐条写明，每条前面是出问题的地方（`workflows/dev.yaml: …`、`config.yaml#backlog.repos.demo: …`）。
- 删除不一样：只要有模板的阶段或仓库的侦察用到它（模板无效也算，比如正因为它停用了而无效），就返回 409 并列出这些模板和阶段、仓库，`agents.yaml` 不变。先让这些地方换用别的 Agent，或者只停用它。

返回：

- 成功（201 / 200）：Master 马上重新加载配置（和改了文件一样，事件列表里记一条 `config.reloaded`），新建的 Run 和下一次执行就用上新设置，不用重启；正在执行的 Run 下一次执行 Agent 时才用上，用到被删的 Agent 的按 Agent 出错处理。另外记一条全局事件 `agents.changed`，数据是 `{ agent, action }`，`action` 是 `created`、`updated` 或 `deleted`（停用、启用也是 `updated`）。返回体是 `{ agents, reloaded, uses, notice, warnings }`：
  - `agents`：新的 `GET /api/agents`。
  - `reloaded`：重新加载配置成功没有，一般是 `true`。`agents.yaml` 已经换上去之后，重新加载还可能失败（比如这期间 `config.yaml` 被手改坏了），这时是 `false`：`agents.yaml` 照样保存了，`agents.changed` 照样记下，状态码照样是 201 / 200，但 Master 仍在用上一份有效配置，`agents` 也是它的；`warnings` 第一条写明这一点和失败的原因。把配置改好、能加载之后，这次改动自动生效。
  - `uses`：现在哪里用到这个 Agent，`{ templates: [{ repo, file, template, stages }], scouts: [{ repo, source, fallback }] }`；`repo` 为 `null` 的是数据目录的模板，否则是自带这个模板的仓库；`source` 是 `github`、`gitlab` 或 `backlog`；`fallback` 为 `true` 时它是这个仓库侦察的后备 Agent（`scout.fallback_agents`），否则是 `scout.agent`。删除后是空的。
  - `notice`：这次改动把这个 Agent 停用了（原来是启用的、无效的，或者是新增的）而 `uses` 不空时，用 Master 的语言写明哪些模板和需求来源跟着停用；否则是 `null`。原来就停用了、这次只改别的字段（比如 `model`）的，不再重复提示。
  - `warnings`：用 Master 的语言写的、不拦保存的问题：重新加载配置失败（见 `reloaded`），这个 Agent 的设置它的 CLI 做不到（比如 Codex 或 Gemini CLI 配 `permission: safe`），以及这次改动给模板、需求来源带来的新问题。
- 400：`{ "error": "设置有问题，agents.yaml 没有改动：<各条问题用「；」连起来>", "problems": ["<一条问题>", …] }`，用 Master 的语言。请求体不对的写成「字段: 原因」，多带了字段时字段写 `(body)`；重名的写明已经存在。
- 404：`PUT`、`DELETE` 的 Agent 不在 `agents.yaml` 里。
- 409：删除的 Agent 还在用，`{ "error": "<用 Master 的语言列出模板和阶段、仓库的侦察>", "uses": { … } }`，`uses` 的格式同上；或者配置现在就加载不了（上一次重新加载失败了，或者 `agents.yaml` 现在读不了、`agents` 不是映射），`{ "error": "配置现在加载不了，改好之后才能通过 API 修改 Agent：<原因>" }`，文件一个字节都不动。

这几个接口和别的写操作一样，要过 Origin、Host 的检查，本机以外的请求要登录（见「HTTP API 挡住网页发来的请求」「人不在机器前：远程打开看板」）。同一时刻只有一次在改写（整个过程是同步的），两次请求不会交错写坏文件。

## 按难度选 Agent

模板里由 Agent 执行的阶段（`kind` 为 `agent`、`review`、`acceptance`、`assess`）可以用 `agent` 指定一个 Agent，总由它做；也可以改写 `agent_candidates`，列出几个候选，由 Master 按需求的难度挑一个。小需求交给档次低、便宜的 Agent，同样的预算（`budget_usd`、`daily_budget_usd`）就能做更多 Run，自动侦察、自动采纳和重做也不容易因为当天的预算用完而停下：

```yaml
stages:
  - id: assess
    kind: assess
    agent: claude-reviewer
  - id: implement
    kind: agent
    agent_candidates: [claude-coder, claude-reviewer, claude-docs]
    inputs: [assessment]
```

- 难度来自需求评估：`kind: assess` 给出 go 时还要给出需求的难度 `difficulty`，三档的值在各种语言下都一样：
  - `low`：局部的小改动，比如改一处文案、补测试；
  - `mid`：跨模块的行为改动；
  - `high`：涉及核心的状态机、git 操作、数据库迁移，或者对正确性要求很高的改动。

  评估提示词里的说明和 Run 详情页显示的含义来自 `src/config/flow.ts` 的同一个定义。难度记在讨论记录里，Run 详情页「需求评估」的结论旁边、规模后面显示「难度 mid」和它的含义。起作用的是最近一次 go 的难度；评估没给难度不算出错，照常开工，按没有难度处理；ask、drop 时给了也照样记下，但不起作用。
- 写了 `agent_candidates` 的阶段每一轮开始时挑一次（规则在 `src/config/flow.ts` 的 `chooseStageAgent`），只看能跑这一轮的候选：已启用（在 `agents.yaml` 里、没被停用），CLI 有对应的 Adapter，这一轮要以只读方式运行（需求评估、要拆分的轮次）时 CLI 还要支持只读。其中额度用尽的（见下面「Agent 出错时」里额度按 Agent 记的那一条）先跳过，免得新一轮交给它、一启动又被限流；能跑的候选都额度用尽时不跳过，照下面的规则挑。在这些候选里：
  - 有难度时，在档次（`tier`）不低于难度的候选里挑成本（`cost`）最低的，成本一样就按列表的顺序；
  - 没有一个候选的档次够时，挑档次最高的，再一样挑成本低的，再一样按列表的顺序；
  - 没有难度时（模板里没有需求评估阶段，评估没给，Run 的评估是在评估会给出难度之前做的，或者是需求评估阶段自己，它在给出 go 之前还没有难度），用列表里第一个。

  按示例的 `agents.yaml`，上面的编码阶段难度为 `low` 时挑 `claude-docs`（low / low），`mid` 时挑 `claude-reviewer`（mid / mid），`high` 时挑 `claude-coder`（high / high），没有难度时用第一个 `claude-coder`。所以把拿不准时想用的 Agent 写在第一个。
- 选中的 Agent 做完这一轮：检查没过的返工沿用同一个 Agent，不重新挑；只有出错换 Agent 和额度用尽换 Agent（见下面）会换人。评审打回、审批驳回等回退到这个阶段时，新一轮重新挑一次；难度在 Run 里不变，通常还是同一个，除非这期间 `agents.yaml` 变了（比如候选被停用）。
- 要拆分的轮次（`planning: llm`，或者规模为 L 时的 `planning: auto`，见下面的「拆分任务」）只在支持只读的候选里挑，拆分和拆出的各步都交给选中的这个 Agent；拆分时换过 Agent，各步也仍由它做。
- 没有一个候选能跑这一轮时，先交给列表里第一个，它没法启动，按 `on_agent_error` 处理（见下面「Agent 出错时」里的「Agent 不可用」）。
- 每次挑选都和建这一轮的 Task 在同一个事务里记一条 `agent.selected` 事件，数据有：阶段（`stageId`）、轮次（`round`）、这一轮的第一个 Task（`taskId`，要拆分时是拆分任务）、选中的 Agent（`agentId`）、难度（`difficulty`，没有难度时为 `null`）、为什么选它（`reason`：`fit` = 档次够的里成本最低，`highest` = 没有档次够的、挑了档次最高的，`first` = 没有难度、用第一个，`unavailable` = 没有能用的候选、先交给第一个）和候选列表（`candidates`，模板里的顺序）；有能跑这一轮、但额度用尽的候选时，还有 `outOfQuota`（这些候选，按模板里的顺序；选中的也在里面，说明能跑的都额度用尽，是不看额度挑的）。Run 详情页的事件里用看板的语言写成一句话，比如「阶段 implement 第 1 轮：按难度 mid，从候选（claude-coder、claude-reviewer、claude-docs）里选了 claude-reviewer：档次够用、成本最低」，跳过了额度用尽的候选时后面加上「（跳过了额度用尽的 claude-docs）」。只写 `agent` 的阶段不记。
- 看板的流程图（「配置」页和 Run 详情页）里，写了候选的阶段按模板的顺序列出每个候选的模型、effort、档次和成本，并写明按难度挑选的规则；「说明」页讲到这个阶段由谁做时也写成「按难度从……中选出的 Agent」。
- 出错换 Agent（`on_agent_error: switch_agent`）和额度用尽换 Agent（`on_rate_limit: switch_agent`）时只在这个阶段的候选里换，见下面的「Agent 出错时」。
- 加载模板时检查，有错误的模板被停用，看板「配置」页写明原因：
  - `agent` 和 `agent_candidates` 只能写一个；Agent 执行的阶段两个都不写也是错误。
  - `agent_candidates` 不能是空列表，同一个 Agent 不能写两次。
  - `command`、`merge`、`placeholder` 阶段不调用 Agent，不能写 `agent_candidates`（也不能写 `agent`）。
  - 每个候选都要在 `agents.yaml` 里存在且已启用。
  - 要以只读方式运行的阶段，每个候选都要用支持只读的 CLI（claude-code、codex、opencode），因为哪个候选都可能被选中：需求评估阶段，以及 `planning: llm` 或 `auto` 的 Agent 阶段。评审阶段和验收阶段不以只读方式运行，没有这个要求。
  - 评审阶段的候选和它前面编码阶段的 Agent 或候选有重叠时给出警告：选中的可能正好是写代码的那个，等于评审自己的代码。这只是提醒，模板照常可用。
- 带 `agent_candidates` 的完整模板见 [`docs/examples/workflows/cross-review.yaml`](../examples/workflows/cross-review.yaml)，注释写了每种难度会挑到谁、出错时换给谁。

## Agent 出错时

Agent 执行出错（CLI 报错、超时等）时怎么处理，由流程模板的 `escalate` 决定，可以写在 `defaults` 里，也可以按阶段写：

```yaml
defaults:
  escalate:
    max_retries: 2               # 不写也是 2
    on_agent_error: switch_agent # 不写也是 switch_agent
    on_rate_limit: switch_agent  # 不写是 wait：额度用尽时原地等；switch_agent = 换到额度还在的 Agent 接着做
```

`on_rate_limit` 和其他 `escalate` 项一样，可以写在 `defaults` 里，也可以按阶段写，阶段的优先；见下面额度用尽的那一条。

- 出错后先等一会儿再用同一个 Agent 重试，最多 `max_retries` 次。第一次等 30 秒，之后每次翻倍，最长 10 分钟。等待期间 Run 仍算在正在执行的 Run 里，占着仓库 `concurrency.per_repo` 的一个名额；暂停、终止或停止 Master 会马上结束等待。出错重试和返工分开计数，`max_retries` 对两者各自生效。
- 同一个 Agent 的重试用完后，按 `on_agent_error` 处理：
  - `switch_agent`（默认）：挑一个这个 Task 还没用过、已启用的 Agent 接着做，需求评估阶段和拆分任务（见下面的「拆分任务」）只挑支持只读的。先挑档次（`tier`）不低于当前 Agent 的，其中挑成本（`cost`）低的，再一样就按顺序；没有档次不低于它的，就在剩下的里挑成本低的。额度用尽的 Agent 先跳过，都用尽时照样按这个顺序挑。从哪些 Agent 里挑看阶段怎么写：只写 `agent` 时在 `agents.yaml` 的所有 Agent 里挑，按文件里的顺序；写了 `agent_candidates` 时只在这个阶段的候选里挑，按候选列表的顺序，不会换到候选以外的 Agent（见上面的「按难度选 Agent」）。换上的 Agent 同样有 `max_retries` 次重试。没有可换的 Agent 时，Run 结束、标为失败。
  - `retry`：不换 Agent，重试用完后 Run 结束、标为失败。
  - `human`：重试用完后 Run 卡住，等人重试（可以换 Agent）或终止。没人在场时 Run 会一直停在那里，加载模板时会提示改成 `switch_agent`。
- Run 因此失败时，`error` 里写明最后是哪个 Agent 出了什么错、试过哪些 Agent。工作目录和分支保留，Master 接着做别的；issue 按 `max_run_attempts` 自动重做（见上面的「Run 失败后自动重做」），重做时这个错误会交给新 Run 的 Agent。
- Agent 不可用（`agents.yaml` 里改了名、删掉、设了 `enabled: false` 或校验失败被停用，没有对应的 Adapter，或者需求评估阶段、拆分任务时它的 CLI 不支持只读）时，Agent 根本没法启动，所以不重试、不消耗重试次数，直接按 `on_agent_error` 处理：
  - `switch_agent`（默认）：按上面同样的规则换一个可用的 Agent 接着做，需求评估阶段和拆分任务只换到支持只读的，写了 `agent_candidates` 的阶段只在候选里换；事件列表里记一条 `task.agent_switched`（数据里 `reason` 为 `unavailable`）。原来的 Agent 已不在 `agents.yaml` 里时，不看档次，直接挑成本低的。没有可换的 Agent 时，Run 结束、标为失败。
  - `retry`：用同一个 Agent 重试也不会成功，Run 直接结束、标为失败。
  - `human`：Run 卡住（Agent 不可用），等人确认 Agent 可用或换一个 Agent 后重试。
  - Run 因此失败时，`error` 里写明是哪个 Task、哪个 Agent、为什么不可用，以及按哪种 `on_agent_error` 结束；还没开始执行，工作目录不回滚，和分支一起保留。issue 同样按 `max_run_attempts` 自动重做。
- 人在看板上重试卡住的 Run 后，返工次数和出错重试次数都重新计算。
- 额度用尽或被限流不算出错：不消耗重试次数，也不卡住等人，Run 不会因此失败，issue 和本地提案的尝试次数（`max_run_attempts`）都不变。怎么接着做看生效的 `on_rate_limit`：
  - `wait`（默认，不写就是它）：不换 Agent，原地等。Run 回到队首排队，不再算在正在执行的 Run 里，别的 Run 照常执行；CLI 给了额度重置时间就等到那时再多等 1 分钟，没给就按连续被限流的次数等 5、10、20、40 分钟，之后每次 1 小时。到时间后从同一个 Task 接着做（返工意见不变）。等待期间 Run 详情页和事件列表会写明「额度用尽或被限流，预计 HH:mm 继续」。这个时间记在 `task.rate_limited` 事件的 `retryAt` 里，Master 重启（自动升级、保活脚本拉起、崩溃）后从事件里取回，Run 照样等到那时再继续，详情页也照样显示预计时间。想马上再试，可以暂停后再恢复，等待就此解除，重启后也不会再等。
  - `switch_agent`：先找能换的 Agent，找法和出错换 Agent 一样（能跑这个阶段，需求评估和拆分任务只找支持只读的，写了 `agent_candidates` 的阶段只在候选里找，已启用，这个 Task 还没用过），另外排除额度用尽的。找到就马上把 Task 交给它接着做：Run 不回队列，工作目录里已有的改动和返工意见都保留，不接着原来的会话（另一个 Agent 接不上），不消耗重试次数，也不算进 `max_run_attempts`。事件列表里记一条 `task.agent_switched`，数据是 `taskId`、`from`、`to`、`reason: 'rate_limited'`、原来那个 Agent 预计恢复的时间 `retryAt`（就是 `wait` 时 Run 会继续的时间），以及 `delayMs`、CLI 给的重置时间 `resetAt` 和报错原文 `error`；看板上写成「Agent X 额度用尽，换到 Agent Y 接着做（X 预计 HH:mm 恢复）」。找不到（都额度用尽、都试过了，或者能跑这一阶段的只有它）时照 `wait` 原地等当前这个 Agent；换过去的 Agent 又被限流、再没有可换的，也这样等。出错换 Agent 的 `task.agent_switched` 不写 `reason`，Agent 不可用时 `reason` 为 `unavailable`，看板据此分别写成「出错且重试用完」「无法执行」。
  - 已知额度用尽的 Agent 不再启动它白试：Task 要启动 Agent 之前，先看这个 Agent 是不是额度用尽（下面「额度也按 Agent 记」那一条）。是的话，`switch_agent` 有可换的就直接换（`task.agent_switched` 的数据里没有 `delayMs`、`resetAt`、`error`，改为 `since` 和 `quotaKnown: true`，看板上加一句「已知它额度用尽，没有启动它」）；否则 Run 不启动 CLI，回到队列等到预计恢复的时间，记一条 `task.rate_limited`，`retryAt` 是预计恢复的时间，另有 `since`（从几点起额度用尽）、`error: null` 和 `quotaKnown: true`，看板上写成「Agent X 额度用尽或被限流，预计 HH:mm 继续：已知它额度用尽，没有启动它白试一次」。所以一个 Run 被限流后，排队的别的 Run 不会再拿同一个 Agent 一个个去撞限流。等待的显示（Run 详情页、首页排队的卡片、API 的 `rateLimited`）和重启后取回都和上面一样，重启后不需要对应的执行记录也能取回。Run 正在等额度时，人在看板上暂停后恢复（或者重试）它，下一个 Task 照样启动它一次（以 Run 最近一次开始等额度、也就是最近一条 `task.rate_limited` 之后，有没有暂停或重试、又还没有执行开始为准，重启后也一样），由这一次告诉 Master 额度回来没有。Run 还没等过额度时的暂停（比如第一次执行之前暂停过），或者等过、额度回来接着做了之后为别的事暂停，都与额度无关，不会让它白试一次：照上面的规则换 Agent 或排队等。
  - 侦察遇到额度用尽或限流时，配了后备 Agent（`scout.fallback_agents`）就当场换下一个额度还在的接着侦察；没配，或者都额度用尽了，按 `wait` 的规则等待，见上面「接入 GitHub」里侦察退避之后的一段和侦察的后备 Agent。

  各个 CLI 的限流这样识别：
  - Claude Code：以它输出的限流事件（`rate_limit_event`）为准，重置时间也从事件里取。没有限流事件时，再看失败结果里 CLI 自己的错误文字，按下面同样的规则兜底。
  - cursor-agent：它不输出限流事件，只看失败时 CLI 自己的错误文字：失败的 `result` 事件里的文字，没有 `result` 事件、进程自己退出时则看 stderr 的末尾。超时、被停止或没能启动的不算限流。Agent 在回复里写的文字一律不看（Agent 讨论限流时不会被误判），成功的结果也不看。
  - Codex CLI：同样只看失败时 CLI 自己的错误文字：`turn.failed` 事件和最后一个 `error` 事件里的文字，没有这些事件、进程自己退出时则看 stderr 的末尾（比如额度用完时它报 `Quota exceeded. Check your plan and billing details.`）。中途重连时它也会发 `error` 事件（比如 `Reconnecting... 1/5 (… 429 …)`），这一轮最后完成了就不算失败，也不算限流。超时、被停止或没能启动的不算限流，Agent 回复的文字一律不看。
  - Gemini CLI：同样只看失败时 CLI 自己的错误文字：`status` 不是 `success` 的 `result` 事件里的 `error.message`，没有的话看最后一个 `error` 事件里的文字，没有 `result` 事件、进程自己退出时则看 stderr 的末尾（比如额度用完时它报 `You have exhausted your capacity on this model. Your quota will reset after 2h9m22s.`）。`error` 事件是警告，这一轮最后成功了就不算失败，也不算限流。超时、被停止或没能启动的不算限流，Agent 回复的文字一律不看。
  - OpenCode：以它输出的 `error` 事件的类型为准：`provider.rate-limit`、`provider.quota`、`provider.free-limit` 算限流，事件带了 `retryAfterMs` 时重置时间就是这个事件的时间加上它，没带时再从错误文字里找。别的类型（登录失败的 `provider.auth` 除外，它要人来处理）按下面同样的规则看错误文字；没有 `error` 事件、进程自己失败退出时看 stderr 的末尾。OpenCode 自己会先重试限流（最多 10 次），Master 看到的是它放弃之后的结果。超时、被停止或没能启动的不算限流，Agent 回复的文字一律不看。
  - 错误文字的规则（不区分大小写）：含 usage limit、rate limit（rate-limit、rate limited、rate_limit 等写法）、too many requests、resource exhausted（`RESOURCE_EXHAUSTED`、Gemini 的 `Resource has been exhausted`）、hit your limit，配额用尽的说法（quota exceeded、exceeded … quota、out of quota、insufficient quota，Gemini 的 exhausted your capacity、exhausted your daily quota 这类说法；单独的 quota 不算，disk quota 磁盘配额也不算），或者紧跟在 HTTP、status、code 后面的 429（比如 `HTTP 429`、`status code 429`；4290、行号 429 之类的数字不算）。误判成限流的 Run 会一直等下去，所以规则宁紧勿松：没识别出来的限流照常按出错处理。
  - 错误文字里的重置时间按这个顺序找：Claude 老格式 `limit reached|<epoch>`、ISO 8601 时间、reset 或 retry 后面不远处 10 位的 epoch 秒数（13 位的毫秒数也行），然后是 Codex 的两种写法：`try again in 2 hours 5 minutes`（`retry in 90s` 之类也行，从现在算起）和 `try again at 3:15 PM`、`try again at Nov 25th, 2026 3:15 PM`（按本机时区；只有钟点时取下一次到这个钟点的时间），以及 Gemini 的 `reset after 2h9m22s` 和 `Please retry in 19.5s`（秒数可以带小数，从现在算起）。找不到、已经过去或在 31 天以后的，当作没给重置时间。
  - 额度也按 Agent 记，Run 里的执行和侦察一起看，按它们结束的先后排：这个 Agent 最后一次正常结束（`completed`，不论通过、要返工还是输出不合约定）的执行或侦察之后，又有执行或侦察额度用尽、被限流，它就算额度用尽。「从几点起」是那之后第一次被限流的执行或侦察结束的时间；「预计几点恢复」看最近一次：执行取它那条 `task.rate_limited` 事件的 `retryAt`（就是 Run 继续的时间，CLI 给的重置时间多等 1 分钟，没给就是退避），侦察按自动侦察的等待规则算（`scout.rate_limited` 事件里 CLI 给的重置时间多等 1 分钟，没给就按这个 Agent 连续被限流的侦察次数退避）。之后有一次执行或侦察正常结束，或者预计恢复的时间已经过了，就不算用尽。连不上 API、别的出错、超时、被停止、中断的，既不开始也不结束额度用尽：它们说明不了额度回来没有。这些每次都从执行、侦察的记录和这两种事件里推出来，不另外保存，Master 重启后照样算得出来。
  - API：`GET /api/agents` 的每一项有 `quota`，额度用尽时是 `{ since, until }`（ISO 时间：从几点起、预计几点恢复），不在用尽时是 `null`；已经不在 `agents.yaml` 里的 Agent 总是 `null`，它不会再运行。新增、修改、停用、删除 Agent 返回的 `agents` 里也有。
  - 看板「Agent」页这个 Agent 那一行的状态下面写「额度用尽（从 HH:mm 起），预计 HH:mm 恢复」，不是今天的时间带上日期。首页最上面（连不上 API 的面板下面）列出额度用尽的 Agent，每个一行，写明同样的时间，再说明相关的 Run 和侦察在原地等、在那之前不再启动它（设了 `on_rate_limit: switch_agent` 的阶段先换到额度还在的 Agent，配了后备 Agent 的侦察换到后备 Agent），挑 Agent 时也先跳过它，不算出错，不消耗次数，不用人处理；没有额度用尽的 Agent 时不显示。首页在执行结束、`task.rate_limited`、`task.agent_switched`、侦察的事件和 Agent 配置改动时刷新，预计恢复的时间过了就不再列出。
  - 执行被限流后换了 Agent（`on_rate_limit: switch_agent`）时，「预计几点恢复」取 `task.agent_switched` 事件的 `retryAt`，和原地等时取 `task.rate_limited` 一样；启动前就已知额度用尽而记的两种事件（`quotaKnown: true`）只是照抄已知的时间，不另算。
  - 引擎和侦察都能按 Agent 查它现在是否额度用尽（引擎的 `quotas`）。侦察按它挑后备 Agent、算全部用尽时等到几点（见「接入 GitHub」里侦察的后备 Agent `scout.fallback_agents`）。引擎用它挑 Agent（新一轮挑候选、出错换 Agent 时先跳过额度用尽的）、额度用尽时找可换的 Agent，以及 Task 启动 Agent 之前的检查（见上面）。它也用来通知：额度用尽超过 30 分钟、又有 Run 或自动侦察因为它停着（30 分钟从用尽和最早开始等的工作两者中较晚的算起；换到别的 Agent 接着做的 Run、换到后备 Agent 接着侦察的仓库都不算在等；侦察的 Agent 和后备 Agent 都用尽时，自动侦察算在等其中每一个）时，记一条 `agent.quota_exhausted` 并通知一次，之后它有执行或侦察正常结束时记 `agent.quota_restored` 再通知一次，见 [通知](notify.md#通知)。
- Agent 连不上它的 API（请求没有到达 API，或者 API 没有处理：网络或地区被拒、连不上、连接中断、服务过载）也不算出错。这种故障说明不了需求和代码，可能持续几个小时，等环境恢复就好：
  - 不消耗 `max_retries` 的重试次数，不换 Agent，不卡住等人，Run 也不会因此失败，所以 issue 和本地提案的尝试次数（`max_run_attempts`）都不变。连不上 API 的执行既不计入连续出错的次数，也不让它重新计数：之前出错过一次，中间连不上几次，再出错就算连续第二次。
  - Run 原地等待：这次执行的结果记为 `unreachable`（看板上是「连不上 API」），Task 回到待执行，Agent 和返工意见不变（返工时接着上次的会话，工作目录保留已有的改动），Run 回到队首排队，不再算在正在执行的 Run 里，别的 Run 照常执行。按这个 Task 连续连不上的次数等 1、2、4、8 分钟，之后每次 15 分钟，次数不限，到时间后用同一个 Agent 重试同一个 Task，直到连上为止；连上之后这次执行通过、要返工还是出错，都照常处理。连不上和额度用尽分开计数：中间夹着一次额度用尽，连不上的等待从 1 分钟重新算起。
  - 事件列表里每次记一条 `task.unreachable`，数据里有 `taskId`、`agentId`、下次重试的时间 `retryAt`、这次等多久 `delayMs`、这一串等待从什么时候开始 `since`（这个 Task 连续连不上的第一次执行的开始时间）和 CLI 的报错原文 `error`。API（`GET /api/runs` 的各项和 `GET /api/runs/:id`）的 `rateLimited` 字段给出正在进行的等待：`kind`（`unreachable`，额度用尽时为 `rate_limited`）、`agentId`、`retryAt`、`since` 和 `error`；额度用尽的 `since` 同样是那一串连续额度用尽的开始时间，`task.rate_limited` 事件里也记了 `since`。不在等待时为 `null`。
  - 看板上：首页排队的卡片写明「Agent X 连不上 API（从 HH:mm 起），预计 HH:mm 再试」（额度用尽时是「额度用尽或被限流，预计 HH:mm 继续」）；Run 详情页同样写明，再说明这不算出错、不消耗重试和重做次数、不换 Agent，恢复后从同一个 Task 接着做，并贴出最后一次的报错原文；事件列表里的 `task.unreachable` 写明这次等多久、预计什么时候再试。
  - Master 重启（自动升级、保活脚本拉起、崩溃）后从 `task.unreachable` 事件里取回等待，照样等到 `retryAt` 再试，`since` 不变；重启后再连不上，等待接着按连续的次数算。暂停后再恢复、终止，和额度用尽时一样会解除等待：恢复后马上再试，重启后也不会再等；终止的 Run 不再重试。
  - 侦察连不上 API 时按同样的间隔等待再侦察，不算失败，不计入侦察的退避，也不计入「侦察连续失败」通知的连续次数，见上面「接入 GitHub」里侦察退避之后的两段。
  - 故障按 Agent 算，Run 里的执行和侦察一起看，按它们结束的先后排：从这个 Agent 第一次连不上 API 的执行或侦察结束时算起，到它之后第一次拿到 API 回应的执行或侦察为止，算一次故障。拿到回应指执行跑完了（`completed`，不论通过、要返工还是输出不合约定）或者额度用尽、被限流，侦察正常结束（`completed`）或者额度用尽、被限流；被停止、中断、超时的，以及别的出错，既不开始故障，也不结束故障。
  - 一次故障从开始到最近一次连不上已经过了 30 分钟时，记一条全局事件 `agent.unreachable`（数据里有 `agentId`、故障开始的时间 `since`、最后一次的报错原文 `error`，以及这次连不上的是 Run 的执行还是侦察：`scope` 为 `run` 或 `scout`），并通知「Agent 连不上 API：<Agent>」。这条事件和那次执行或侦察的记录在同一个事务里写下。故障记过 `agent.unreachable` 后，它下一次拿到 API 的回应时记一条 `agent.reachable`（数据里有 `agentId`、`since` 和恢复的时间 `reachableAt`），并通知「Agent 又连上了 API：<Agent>」，写明连不上了多久。每次故障只记、只通知这一对；不到 30 分钟就恢复的短暂抖动两条都不记，也不通知，Run 和侦察自己等过去就好。见下面的「通知」。
  - 故障是否在进行、记没记过这两条事件，每次都从执行、侦察的记录和这两种事件里推出来，不另外保存：Master 重启后照样接着算，同一次故障不会重复记或重复通知。
  - 看板首页最上面显示正在发生的故障（不到 30 分钟的也显示，没有故障时不显示）：每个 Agent 一行，写明「Agent X 从 HH:mm 起连不上 API」、已经持续多久、最后一次连不上的时间、是否已经通知（还没通知的写明持续满 30 分钟时通知），以及最后一次报错原文的第一行（最多 200 个字），报错不止这些时点开看全文；面板里说明相关的 Run 和侦察在原地按退避再试，不消耗次数，不用人处理，API 恢复后自动接着做。首页在执行结束、侦察、`task.unreachable` 和这两种事件时刷新，持续时间每 30 秒更新一次。
  - API 是 `GET /api/outages`：按开始时间从早到晚列出 `agents.yaml` 里各 Agent 正在发生的故障，每项是 `{ agentId, since, lastAt, lastError, notified }`：`since` 是故障开始的时间，`lastAt` 是最近一次连不上的执行或侦察结束的时间，`lastError` 是最后一次的报错原文（CLI 什么都没说时为 `null`），`notified` 表示这次故障已经记过 `agent.unreachable`、通知过你（恢复时还会通知一次）。都能连上时是 `[]`；故障在 Agent 下一次拿到 API 回应时结束，从列表里消失。已经不在 `agents.yaml` 里的 Agent 不列：它不会再运行，也就结束不了故障。
  - 怎么认出连不上：和限流一样，只看 CLI 自己的报错，不看 Agent 的回答（Agent 讨论网络时不会被误判），成功的结果也不看；超时、被停止或没能启动的不算。Claude Code 看失败结果里的错误文字，没有结果时看 stderr 的末尾；cursor-agent 看失败的 `result` 事件里的文字，没有 `result` 事件时看 stderr 的末尾；Codex CLI 看 `turn.failed` 事件和最后一个 `error` 事件里的文字，没有这些事件时看 stderr 的末尾（中途重连后这一轮完成了的，不算失败）；Gemini CLI 看失败的 `result` 事件里的 `error.message` 和最后一个 `error` 事件里的文字，没有这些时看 stderr 的末尾（这一轮最后成功了的，不算失败）；OpenCode 的 `error` 事件类型是 `provider.transport`、`provider.timeout` 的算连不上，别的类型看事件里的错误文字，没有 `error` 事件时看 stderr 的末尾。
  - 错误文字的规则（不区分大小写）：`Request blocked before it reached … API`，network … isn't allowed（网络或地区被拒，比如 `API Error: Request blocked before it reached Anthropic's API (HTTP 403) · the network this request came from isn't allowed`）；`ECONNREFUSED`、`ECONNRESET`、`ETIMEDOUT`、`ENOTFOUND`、`EAI_AGAIN`；`fetch failed`、`error sending request for url`、`stream disconnected before completion`；紧跟在 API Error 后面的 `Connection error`、`Request timed out`，以及 `APIConnectionError`、`APIConnectionTimeoutError`；`overloaded_error`（Claude 的服务过载）；`The model is overloaded`（Gemini 的服务过载），紧跟在 status 后面的 `UNAVAILABLE`（Gemini 的服务不可用，比如 `(Status: UNAVAILABLE)`、`"status":"UNAVAILABLE"`；只认全大写的）；紧跟在 HTTP、status 或 API Error 后面的 529、502、503、504（比如 `HTTP 503`、`unexpected status 503`、`API Error: 529`；5290、行号之类的数字不算）。同时像限流的算限流。单独的 401、403，以及 invalid api key、unauthorized、authentication failed、not logged in 这类登录和权限错误不算，文字里同时有网络错误也不算：那要人来处理。认错了 Run 会一直等下去，所以规则宁紧勿松：没认出来的照常按出错处理，只是多用一次重试。

数据目录里已经装好的 `workflows/self-dev.yaml` 不会自动更新。旧版本写的是 `on_agent_error: human`：出错时会先自动重试，重试用完后才卡住等人，加载时也会提示。想让它出错时也不等人，就手动改成 `switch_agent`；想让额度用完时换 Agent 接着做（见下面「额度用完时换另一家 Agent」），也要手动在 `defaults.escalate` 里加上 `on_rate_limit: switch_agent`，旧版本没有这一行，不写就是原地等。给 Ares.1 自己用的，也可以改用仓库自带的 `.ares1/workflows/self-dev.yaml`，它跟着代码更新（见[从数据目录的模板切换到仓库自带的](repo-setup.md#从数据目录的模板切换到仓库自带的)）。

## 额度用完时换另一家 Agent

默认的 `self-dev.yaml` 和仓库自带的 `.ares1/workflows/self-dev.yaml` 在 `defaults.escalate` 里写了 `on_rate_limit: switch_agent`：Agent 额度用尽或被限流时，先换一个额度还在的 Agent 接着做，没有可换的才原地等。规则在上面「Agent 出错时」里额度用尽的那一条，这里只讲怎么配后备的 Agent。

只有默认的 `claude-coder` 和 `claude-reviewer` 时，模板照常加载，Run 照常运行，只是换不出什么：同一家 CLI、同一个账号的几个 Agent，额度是一起用完的。`claude-coder` 额度用尽时，会先换到 `claude-reviewer` 白试一次（它还没被限流过，Master 不知道它也用尽了），它也被限流后才原地等；要是它的额度还在，编码就落到了档次更低的 Agent 上。所以后备要配别家的 CLI，在 `agents.yaml` 里加一个 Codex CLI 的 Agent：

```yaml
agents:
  # ……原有的 claude-coder、claude-reviewer……
  codex-coder:                # Claude 额度用完时编码的后备
    cli: codex
    model: gpt-5.5
    effort: xhigh
    tier: high                # 不低于 claude-coder：换 Agent 时先挑档次不低于原来那个的
    cost: mid
    price: { input: 1.25, output: 10 }  # Codex 不报花费，配了价格才算得进预算；数字按你账号的实际价格填写
    # permission 不写 = full：编码要执行构建、测试等命令
```

- **换给谁**：只写 `agent` 的阶段（self-dev 的阶段都是）在 `agents.yaml` 里所有已启用的 Agent 中挑：先挑档次不低于原来那个的，其中成本低的，成本一样按文件里的顺序；需求评估和拆分任务只挑能以只读方式运行的 CLI（claude-code、codex、opencode）的 Agent。上面的 `codex-coder` 档次够、成本比 `claude-coder` 低，`claude-coder` 额度用尽时编码和拆分任务都换给它；`claude-reviewer` 额度用尽时，需求评估、评审和验收也会换给它。想让这几步用便宜一档的，再加一个 `tier: mid` 的 Codex Agent，写在 `codex-coder` 前面（成本一样时按文件里的顺序），比如 [`docs/examples/agents.yaml`](../examples/agents.yaml) 里的 `codex-reviewer`，示例里两个都有，可以照抄。写了 `agent_candidates` 的阶段只在候选里换，候选里要有别家的 Agent。
- **再多一家**：Gemini CLI 有自己的账号和额度，再加一个 `cli: gemini` 的 Agent（[`docs/examples/agents.yaml`](../examples/agents.yaml) 里有一个注释掉的 `gemini-coder`，怎么登录见上面的「Gemini CLI」），Claude 和 Codex 的额度都用完时，编码、评审和验收还能换给它。它不能以只读方式运行，需求评估和拆分任务不会换给它。档次和成本都和 `codex-coder` 一样时，写在它后面就先换 Codex（按文件里的顺序）。
- **任意模型提供方**：OpenCode 能接 OpenRouter、DeepSeek、Moonshot、各家云上的模型等任意提供方，额度跟着提供方的账号走，再加一个 `cli: opencode` 的 Agent（[`docs/examples/agents.yaml`](../examples/agents.yaml) 里有一个注释掉的 `opencode-coder`，`model` 写成 `提供方/模型`，怎么登录、配密钥见上面的「OpenCode」），前面几家都额度用完时还能换给它。它能以只读方式运行，所以需求评估和拆分任务也能换给它。gemini、opencode 的 Agent 都可以加进阶段的 `agent_candidates`，写了候选的阶段只在候选里换。
- **换的时候**：不接着原来的会话（另一家的 Agent 接不上），工作目录里已有的改动和返工意见都保留；不消耗重试次数，也不算进 issue 和本地提案的 `max_run_attempts`。事件列表里记一条 `task.agent_switched`，看板上写成「Agent X 额度用尽，换到 Agent Y 接着做」。之后的 Task 要启动的 Agent 已知额度用尽时，不再启动它白试，直接换。
- **仍然原地等**：找不到可换的 Agent 时，照 `wait` 原地等当前这个 Agent 恢复额度。能换的都额度用尽了、这个 Task 已经都试过了、能跑这一阶段的只有它（比如需求评估和拆分任务只能用 claude-code、codex、opencode 的 Agent，别家只配了 cursor-agent 或 gemini 的），或者阶段写了 `agent_candidates`、候选里没有别家的 Agent，都是这种情况；换过去的 Agent 又被限流、再没有可换的，也原地等。侦察不换 Agent，总是原地等，见[接入 GitHub](github.md#接入-github)里侦察额度用尽的那一段。
- **生效范围**：改了 `agents.yaml` 保存后自动生效，不用改模板。数据目录里已经装好的旧版 `workflows/self-dev.yaml` 没有 `on_rate_limit` 这一行，要手动加上，见上面「Agent 出错时」最后一段。

## 拆分任务

编码这类 `kind: agent` 阶段不写 `planning` 时是 `planning: single`：整个阶段是一个 Task，由一个 Agent 一次做完、一次检查、一次提交。需求大了，容易超时，或者返工到 `max_retries` 用完、回退超过 `max_loops`。写成 `planning: llm` 后，阶段每一轮都先拆分、再一步一步做；写成 `planning: auto` 后，按需求评估给出的规模决定，只有大需求才拆分：

```yaml
  - id: implement
    name: 编码
    kind: agent
    agent: claude-coder
    planning: auto       # 需求评估给出的规模是 L 时，先由这个 Agent 以只读方式把需求拆成几步，再一步一步做
    inputs: [assessment]
```

- 需求评估（`kind: assess`）给出 go 时还会给出需求的规模 `size`，三档按改动范围区分，字母在各种语言下都一样：
  - `S`：一处小改动，比如改一个函数、一段文字或一项配置；
  - `M`：不用拆分、一次就能做完的普通需求；
  - `L`：要改多个模块、一次做完容易超时或返工的需求，可能先拆成几步，再一步一步做。

  侦察给提案标的大小用的是同一套字母和含义（两处的说明来自 `src/config/flow.ts` 的同一个定义），所以侦察和评估对同一条需求的判断一致。规模记在讨论记录里，Run 详情页「需求评估」的结论旁边显示「规模 L」和它的含义。评估没给规模不算出错，照常开工。ask、drop 时给了规模也照样记下，但不起作用。

  go 时评估还会给出难度 `difficulty`（`low` / `mid` / `high`），写了 `agent_candidates` 的阶段按它挑 Agent，见上面的「按难度选 Agent」。规模决定要不要拆分，难度决定交给哪个 Agent，两者各自判断。

  go 时评估还会列出预计会改的文件或目录 `touches`（仓库内的相对路径，最多 20 条）。`concurrency.per_repo` 大于 1 时，同一仓库里预计改同一处的 Run 按它错开，不同时进入编码，见下面的「同时执行几个 Run」。
- `planning: auto` 的阶段每一轮开始时，看这个 Run 最近一次 go 的评估结论：规模是 `L` 就和 `planning: llm` 一样先拆分；`S`、`M`、没给规模，或者模板里没有需求评估阶段时，和 `planning: single` 一样整个阶段是一个 Task，提示词和提交信息也和 `single` 完全一样。评审打回、审批驳回后的新一轮重新判断一次；评估结论在 Run 里不变，所以每一轮的结果都一样。小需求拆分只会多花钱，所以只拆 `L`。Run 详情页里，这种阶段的每一轮都写明按规模拆分了还是没拆；流程图在阶段的「拆分」一行写着它怎么拆分。
- 下面说的拆分和一步一步执行，对 `planning: llm` 和要拆分时的 `planning: auto` 都一样。
- 每一轮阶段开始时，先以只读方式运行阶段的 Agent 拆分任务，Run 详情页里是一个叫「拆分任务」的 Task。它读到目标、阶段的 `instructions`、`inputs`（比如 `assessment`），从第 2 轮起还有上一轮被打回的原因和上一轮的计划（见下面），按依赖顺序拆成 1 到 8 步，每一步有标题和说明；需求本来就小时只给一步。拆分不改文件、不运行检查命令、不提交；它留下的改动会被丢掉（记一条 `plan.changes_discarded` 事件）。拆分的结果列在这次执行的检查里。
- 拆好后，Master 按顺序为每一步建一个 Task，记一条 `stage.planned` 事件，数据里有阶段（`stageId`）、轮次（`round`）、拆分任务的 Task（`taskId`）和各步的标题（`tasks`）。然后一步一步执行，每一步都由阶段的 Agent 做（写了 `agent_candidates` 时是这一轮开始时选中的那个；拆分换过 Agent 也一样）：提示词里有目标、阶段的 `instructions`、这一步的说明和整个计划（哪些已经完成，哪些留给后面的步骤）。已完成的步骤下面附着它的「结果」，也就是做那一步的 Agent 最后一次通过时写的 summary（每条最多 400 字），后面的步骤由此知道前面实际做了什么、做了哪些取舍。做完后照常运行检查命令，通过后单独提交，提交信息里写着「第 2/3 步：标题」；没通过就在这一步里返工，`max_retries` 对每一步各自计算。只拆成一步时，这一步就是整个阶段，提示词和提交信息都和不拆分时一样。
- 步骤的进度在两处能看到：
  - Run 详情页：拆分任务排在这一轮的最前面，每一步的标题前写着「第 2/3 步」，阶段标题旁写着「已完成 1/3 步」（数的是已通过的步骤）。
  - 侦察摘要（侦察提示词里的「最近的 Run」）：拆成几步的轮次先写一行「编码第 1 轮：拆成 3 步」，下面每一步只算自己的执行：返工过的写「第 2/3 步「标题」：执行 2 次，返工原因：…」，没通过的写一行状态（失败，或者 Run 结束时还没执行到、还没做完；Run 被终止或者因为别的原因失败时，没做完的步骤都算后两种），顺利通过的不写；拆分本身返工过也单独写一行「编码第 1 轮的拆分：…」，不算进任何一步。没拆分、只拆成一步的轮次和以前一样，整轮的执行合在一起写一行。这样侦察和人都能看出拆得好不好、卡在哪一步。
- 拆分出错（CLI 报错、超时）或者输出不符合格式（没有 JSON、步数不在 1 到 8 之间、缺标题或说明）时，按 `on_agent_error` 处理（见上面的「Agent 出错时」），一步也不会建；格式的问题会交给下一次拆分。
- 拆分要以只读方式运行，所以阶段的 Agent 要用支持只读的 CLI（claude-code、codex、opencode），写了 `agent_candidates` 时每个候选都要，否则加载模板时报错、模板被停用。`planning: auto` 只拆分一部分 Run，但哪个 Run 都可能要拆分，所以同样要求。`planning: llm` 和 `planning: auto` 只能用在 `kind: agent` 阶段，写在评审、验收、需求评估、命令、合并、占位阶段上同样报错。
- 评审打回、审批驳回、命令阶段失败、验收没通过或合并冲突回退到这个阶段时，新一轮重新拆分；打回的原因既交给拆分，也交给每一步。新一轮的拆分还会读到这个阶段上一轮的计划：每一步的标题、说明、是否通过和「结果」（summary，每条最多 400 字；没通过的步骤没有）。上一轮没有拆分时，整个阶段算一步；只拆成一步的也照样写上；拆分格式出错后重试的每一次都有。上一轮通过的步骤都已经提交，改动还在工作目录里，所以提示词要求拆分只列出这次需要做的修改步骤：改正打回的问题、补上没通过的步骤，不要重做已经通过、和打回原因无关的步骤。拆分输出的格式和之后依次执行的方式都不变。
- 拆分进行到一半被暂停、Master 重启或崩溃时，恢复后重新拆分。各步的 Task 和拆分的结果在同一个事务里记下，不会重复，也不会只建一半。
- 默认的 `self-dev.yaml` 的编码阶段是 `planning: auto`。数据目录里已经装好的 `workflows/self-dev.yaml` 不会自动更新，旧版本写的是 `planning: single`：想让大需求先拆分，就手动把编码阶段的 `planning: single` 改成 `planning: auto`（编码阶段的 Agent 要用支持只读的 CLI，默认的 `claude-coder` 就是）。保存后 Master 自动重新加载，新建的 Run 生效；已经建好的 Run 仍按建 Run 时的模板走。给 Ares.1 自己用的，也可以删掉数据目录里那份，改用仓库自带的 `.ares1/workflows/self-dev.yaml`（见「从数据目录的模板切换到仓库自带的」）。带 `planning: auto` 的完整模板见 [`docs/examples/workflows/strict.yaml`](../examples/workflows/strict.yaml) 的编码阶段。
