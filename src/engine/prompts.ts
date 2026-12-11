import { brandName } from '../brand.js';
import {
  difficultyMeanings,
  isReservedEnvName,
  MAX_TOUCHES,
  PROPOSAL_SIZES,
  sizeMeanings,
} from '../config/flow.js';
import type { AgentConfig, StageDef } from '../config/schema.js';
import { join, t, zhAfter } from '../i18n.js';
import {
  type AssessmentEntry,
  DIFFICULTIES,
  type DiscussionEntry,
  type FailedAttempt,
  type ReplyTimeoutEntry,
} from '../store/types.js';
import { MAX_PLAN_TASKS } from './contracts.js';
import {
  assessmentRounds,
  conclusionLabel,
  formatAssessment,
  formatReplyTimeout,
  hasHumanReply,
  pendingTimeout,
  verdictLabel,
  waitText,
} from './discussion.js';

export interface PromptContext {
  goal: string;
  stage: StageDef;
  /** Named inputs, e.g. an earlier stage's output. */
  inputs: { name: string; content: string }[];
  /** Why this stage round exists (rolled back from a later stage / rejected). */
  stageFeedback: string | null;
  verifyCommands: string[];
  /** Earlier Runs of the same issue that failed, oldest first; this Run redoes them. */
  earlierAttempts?: readonly FailedAttempt[];
  /**
   * What the agent gets of its repo's environment: given to the agents that have it (agent,
   * review and acceptance stages), absent for the others.
   */
  repoEnvironment?: RepoEnvironment;
  /**
   * The read-only snapshots of the repo's related repos this round, in the order the repo lists
   * them: given to the agents of every agent stage; absent or empty without related repos.
   */
  relatedRepos?: readonly RelatedSnapshot[];
}

/** A related repo's snapshot an agent reads: what its target branch had committed at `commit`. */
export interface RelatedSnapshot {
  /** The related repo's name, as registered. */
  name: string;
  /** The full commit id of its target branch the snapshot was exported from. */
  commit: string;
  /** The snapshot's directory, absolute, outside the agent's workdir. */
  path: string;
}

/**
 * The repo's variables and secret files an agent has, by name and path only: their values never
 * come near a prompt, which is logged, stored and shown on the dashboard.
 */
export interface RepoEnvironment {
  /** The names of the repo's variables in the agent's environment. */
  names: readonly string[];
  /**
   * The token variables config.yaml names (`hostTokenEnvNames`), which the agent's environment
   * leaves out of `names` as it leaves the reserved ones out (`isReservedEnvName`).
   */
  tokenVars?: readonly string[];
  /** The paths, relative to the repo's root, of the secret files written into its worktree. */
  files: readonly string[];
  /**
   * The image the repo registered as its runtime environment, in whose containers the agent runs
   * the project's commands with `ares1-run` (`src/verify/run-script.ts`); absent without one.
   */
  image?: string;
}

/** How much of each earlier failure's error goes into a prompt. */
const MAX_EARLIER_ERROR = 2000;

/**
 * The earlier attempts at the same requirement and why they failed, so this one avoids the same
 * problems. The assessment is also asked to say how; its summary reaches coding and review.
 */
function earlierAttemptsSection(
  earlier: readonly FailedAttempt[] | undefined,
  role: 'assess' | 'task',
): string {
  if (!earlier || earlier.length === 0) return '';
  const advice =
    role === 'assess'
      ? t({
          zh: '评估时想清楚这些失败的原因：需求本身有问题就指出来；需要换个做法才能避开，就把做法写进 summary，编码和评审会读到。',
          en: 'When assessing, work out why these attempts failed: if the requirement itself is the problem, say so; if another approach avoids the failures, write it in summary, which coding and review read.',
        })
      : t({
          zh: '动手前先想清楚这些失败的原因，换个做法避开同样的问题。',
          en: 'Before you start, work out why these attempts failed, and take an approach that avoids the same problems.',
        });
  return `${earlierAttemptsText(earlier, advice)}\n\n`;
}

/**
 * The goal of a Run that redoes a local proposal: the proposal's goal, then the earlier attempts
 * and why each one failed, as the agents of a redone issue are told them. A Run of the local
 * backlog has no issue to carry them, so they are part of the goal every stage reads. The goal
 * as it is without earlier attempts.
 */
export function goalWithEarlierAttempts(goal: string, earlier: readonly FailedAttempt[]): string {
  if (earlier.length === 0) return goal;
  const advice = t({
    zh: '开工前先想清楚这些失败的原因，换个做法避开同样的问题；需求本身有问题的，在需求评估时指出来。',
    en: 'Before starting, work out why these attempts failed and take an approach that avoids the same problems; if the requirement itself is the problem, say so when assessing it.',
  });
  return `${goal.trimEnd()}\n\n${earlierAttemptsText(earlier, advice)}`;
}

/** The earlier attempts, oldest first, with why each one failed; `advice` follows the intro. */
function earlierAttemptsText(earlier: readonly FailedAttempt[], advice: string): string {
  const n = earlier.length;
  const entries = earlier.map((f) => {
    const error =
      f.error.length > MAX_EARLIER_ERROR ? `${f.error.slice(0, MAX_EARLIER_ERROR)}…` : f.error;
    const head = t({
      zh: `### 第 ${f.attempt} 次（Run ${f.runId}${f.stage ? `，失败在「${f.stage}」阶段` : ''}）`,
      en: `### Attempt ${f.attempt} (Run ${f.runId}${f.stage ? `, failed in the "${f.stage}" stage` : ''})`,
    });
    return `${head}\n\n${error.trim()}`;
  });
  const intro = t({
    zh: `这个需求之前已经做过 ${n} 次，都失败了，这是第 ${n + 1} 次。每次失败的原因如下。${advice}`,
    en: `This requirement was attempted ${n === 1 ? 'once' : `${n} times`} before, and ${n === 1 ? 'it' : 'each'} failed; this is attempt ${n + 1}. Why each one failed is below. ${advice}`,
  });
  const heading = t({ zh: '## 之前的尝试', en: '## Earlier attempts' });
  return `${heading}\n\n${intro}\n\n${entries.join('\n\n')}`;
}

type AgentPermission = AgentConfig['permission'];

function taskReportFormat(): string {
  return t({
    zh: `## 输出格式

最后一条回复以一个 JSON 代码块结束：

\`\`\`json
{"status": "done", "summary": "一两句话说明做了什么"}
\`\`\`

- status 为 "done" 表示已完成；无法完成时为 "incomplete"，并在 summary 中说明原因。
- summary 用中文书写。`,
    en: `## Output format

End your last reply with a JSON code block:

\`\`\`json
{"status": "done", "summary": "one or two sentences on what you did"}
\`\`\`

- status is "done" when the task is complete; "incomplete" when it cannot be completed, with the reason in summary.
- Write the summary in English.`,
  });
}

function fill(template: string, goal: string): string {
  return template.replaceAll('{{goal}}', goal);
}

function inputsSection(inputs: PromptContext['inputs']): string {
  if (inputs.length === 0) return '';
  const heading = t({ zh: '## 参考资料', en: '## References' });
  return `${heading}\n\n${inputs.map((i) => `### ${i.name}\n\n${i.content}`).join('\n\n')}\n\n`;
}

/**
 * What the agent may do under its permission. Any denied operation fails the attempt and costs a
 * rework (see `resultProblem`), so the prompt says so up front.
 */
function permissionRules(permission: AgentPermission): string {
  if (permission === 'safe') {
    return t({
      zh: '- 你只能修改文件，不能执行命令（包括运行测试、构建和 git 命令）；执行命令会被拒绝，有操作被拒绝时这次结果不算通过，要返工。\n',
      en: '- You may only edit files, not run commands (including tests, builds and git commands); commands are denied, and when any operation is denied this result does not pass and has to be reworked.\n',
    });
  }
  return t({
    zh: "- 改文件请直接用编辑文件的工具，不要通过命令行运行内联脚本（例如 `python3 - <<'EOF'`、`node -e`、`sed -i`）来改文件或批量替换。这类命令可能被权限模式拒绝，有操作被拒绝时这次结果不算通过，要返工。\n",
    en: "- Edit files with the file-editing tools directly; do not change files or replace text in bulk by running inline scripts on the command line (such as `python3 - <<'EOF'`, `node -e`, `sed -i`). Such commands may be denied by the permission mode, and when any operation is denied this result does not pass and has to be reworked.\n",
  });
}

/**
 * Everything the agent should know from the code host is in its prompt, filtered by who wrote it;
 * reading issues itself would bring back what people the Master does not trust wrote. Agents get
 * no code host credentials either (`prepareAgentEnv`). Both hosts are named whatever the
 * Run's platform: the rule is the same, and an agent may try either CLI.
 */
function noCodeHostRule(): string {
  return t({
    zh: '- 需求、讨论和 issue 的内容都已经写在这里，不要自己去 GitHub 或 GitLab 读 issue 或评论（比如运行 `gh issue view`、`glab issue view`）。这里没有 GitHub 和 GitLab 的登录凭据，这类命令也会失败。\n',
    en: '- The requirement, the discussion and what the issue says are all here already; do not read issues or comments on GitHub or GitLab yourself (with `gh issue view` or `glab issue view`, for example). There are no GitHub or GitLab credentials here, so such commands fail anyway.\n',
  });
}

/**
 * The repo's variables and secret files, by name and path, for an agent that works on its code
 * (`task`) or checks it (`review`, `acceptance`): so that it uses them rather than looking for
 * them or making a value up, keeps their values out of everything it writes, and asks a human for
 * what is missing. Reserved names and the token variables config.yaml names (`tokenVars`) are
 * left out, as the agent's environment leaves them out (`prepareAgentEnv`). '' when the repo has
 * neither, so the prompt stays as it was.
 */
function repoEnvironmentSection(
  env: RepoEnvironment | undefined,
  role: 'task' | 'review' | 'acceptance',
): string {
  const names = [...new Set(env?.names ?? [])]
    .filter((n) => !isReservedEnvName(n, env?.tokenVars))
    .sort();
  const files = [...new Set(env?.files ?? [])].sort();
  if (names.length === 0 && files.length === 0) return '';
  const quoted = (items: string[]) => join(items.map((i) => `\`${i}\``));
  const listed = [
    names.length > 0
      ? t({
          zh: `- 环境变量（已经在你的环境里，按名字读取）：${quoted(names)}\n`,
          en: `- Environment variables (already in your environment; read them by name): ${quoted(names)}\n`,
        })
      : '',
    files.length > 0
      ? t({
          zh: `- 私密文件（已经写在工作目录里，路径相对仓库根目录）：${quoted(files)}\n`,
          en: `- Secret files (already written into the working directory; paths relative to the repository root): ${quoted(files)}\n`,
        })
      : '',
  ].join('');
  const leak =
    role === 'review'
      ? t({
          zh: '- 改动里出现了这些变量或文件的值（硬编码进代码、写进测试快照、打印进日志等）时，作为 must 问题指出；description 里只写位置和名字，不要引用值本身。\n',
          en: '- When the changes contain the value of any of them (hard-coded, in a test snapshot, printed to a log, say), raise it as a must issue; in description give only where it is and the name, never the value itself.\n',
        })
      : role === 'acceptance'
        ? t({
            zh: '- 发现改动或它做出来的产品泄露了这些变量或文件的值（写进代码、日志、页面或接口的输出等）时，作为一条 fail 写进 checks；evidence 里只写位置和名字，不要写值本身。\n',
            en: '- When the changes or what they built leak the value of any of them (in code, logs, a page or a response, say), add it to checks as a fail; in evidence give only where it is and the name, never the value itself.\n',
          })
        : '';
  return t({
    zh: `## 仓库的环境变量和私密文件

这个仓库在看板上登记了以下环境变量和私密文件，供它的命令、服务和 Agent 使用：

${listed}
- 需要时直接从环境读取这些变量、从这些文件读取配置，不要自己去别处找，也不要编造一个值。
- 不要把它们的值写进代码、测试或测试快照、提交、日志输出、summary 或结构化结果；需要提到时只写变量名或文件路径。
- 不要删除或修改这些私密文件；它们不会进入提交。
- 需要新的环境变量或私密文件时，不要自己造一个，在 summary 里写明要人在看板上登记什么（变量名或文件路径，以及做什么用）。
${leak}
`,
    en: `## The repository's environment variables and secret files

This repository registers these environment variables and secret files on the dashboard, for its commands, its service and its agents:

${listed}
- When you need them, read the variables from the environment and the settings from these files; do not look for them elsewhere, and do not make a value up.
- Never write their values into code, tests or test snapshots, commits, log output, summary or the structured result; when you have to mention one, give only the variable's name or the file's path.
- Do not delete or modify the secret files; they never go into a commit.
- When the work needs a new environment variable or secret file, do not make one up: say in summary what a human should register on the dashboard (the variable's name or the file's path, and what it is for).
${leak}
`,
  });
}

/** `command` as the one argument of `ares1-run` on a shell's command line, quoted. */
function runCommandExample(command: string): string {
  return `ares1-run '${command.replaceAll("'", `'\\''`)}'`;
}

/**
 * How an agent that works on the code (`task`) or checks it (`review`, `acceptance`) runs the
 * project's commands when its repo registered an image (`RepoEnvironment.image`): through
 * `ares1-run`, in a container of it as the Master runs its checks, which its environment has first
 * in PATH (`src/verify/run-script.ts`). `example`: one of the project's commands to show it with;
 * `service`: where an acceptance's service runs. In a container of its own (`container`), as it
 * does when the repo registered its image before the service started, its port is published on
 * this machine and `ares1-run`'s containers join its network (`RunScriptOptions.network`), so its
 * address reaches it from both. On this machine (`machine`: the image was registered only after
 * the service started), `ares1-run`'s containers are on a network of their own, whose 127.0.0.1
 * is not this machine's: the service is reached from this machine alone.
 * '' without an image, so the prompt stays as it was.
 */
function runEnvironmentSection(
  env: RepoEnvironment | undefined,
  opts: { example?: string; service?: 'container' | 'machine' } = {},
): string {
  const image = env?.image;
  if (!image) return '';
  const example = opts.example
    ? t({
        zh: `，比如 \`${runCommandExample(opts.example)}\``,
        en: `, e.g. \`${runCommandExample(opts.example)}\``,
      })
    : '';
  const service =
    opts.service === 'container'
      ? t({
          zh: '- 服务在它自己的容器里运行，端口映射到了本机的 127.0.0.1；`ares1-run` 起的容器共用服务容器的网络，所以 `$ARES1_SERVICE_URL` 在本机和 `ares1-run` 里都能连上，比如 E2E 测试可以直接用 `ares1-run` 跑。服务中途退出的话，`ares1-run` 会因为加入不了它的网络而失败（docker 以 125 退出）。\n',
          en: "- The service runs in a container of its own, its port published on this machine's 127.0.0.1; the containers `ares1-run` starts share the service container's network, so `$ARES1_SERVICE_URL` reaches the service both on this machine and through `ares1-run`: you can run end-to-end tests with `ares1-run`, for instance. Should the service stop meanwhile, `ares1-run` fails, unable to join its network (docker exits with 125).\n",
        })
      : opts.service === 'machine'
        ? t({
            zh: '- 服务直接在本机运行，地址是本机的 127.0.0.1；`ares1-run` 起的是另一个容器，那里的 127.0.0.1 是容器自己：访问服务（比如 `curl "$ARES1_SERVICE_URL"`）直接在本机进行，不要经过 `ares1-run`。\n',
            en: '- The service runs directly on this machine, at its 127.0.0.1; `ares1-run` starts a container, where 127.0.0.1 is that container itself: reach the service (with `curl "$ARES1_SERVICE_URL"`, say) directly on this machine, not through `ares1-run`.\n',
          })
        : '';
  return t({
    zh: `## 仓库的运行环境

这个仓库登记了容器镜像 \`${image}\` 作为运行环境：Master 的准备命令和检查命令都在这个镜像的容器里运行。本机可能没有项目要的工具链，或者版本和镜像里的不同。

- 项目的命令（安装依赖、构建、测试、lint、运行项目的脚本等）要通过 \`ares1-run <命令>\` 在仓库的运行环境里执行${example}；不要直接在本机运行，本机的结果可能和 Master 的检查对不上。
- \`ares1-run\` 用 \`docker run\` 在镜像 \`${image}\` 的容器里运行命令：工作目录挂在容器里同样的路径上，在工作目录的子目录里调用时命令也在那个子目录里运行；仓库登记的环境变量照样带进容器，容器里的 HOME 是 /tmp。
- 只给一个参数时按 shell 命令行执行，可以用 \`&&\`、\`|\` 和重定向，整条命令要用引号括起来：\`ares1-run 'npm ci && npm test'\`；给多个参数时按程序和它的参数直接执行。
- 容器里只有工作目录：git 命令，以及要用到工作目录以外文件的命令，直接在本机运行，不要经过 \`ares1-run\`。
${service}
`,
    en: `## The repository's runtime environment

This repository registers the container image \`${image}\` as its runtime environment: the Master runs its setup and verify commands in containers of this image. This machine may lack the toolchain the project needs, or have other versions of it than the image.

- Run the project's commands (installing dependencies, building, testing, linting, running its scripts and so on) in the repository's runtime environment with \`ares1-run <command>\`${example}; do not run them directly on this machine, where the results may not match the Master's checks.
- \`ares1-run\` runs the command in a container of the image \`${image}\` with \`docker run\`: the working directory is mounted at the same path in the container, and when you call it from a subdirectory of the working directory, the command runs in that subdirectory; the environment variables the repository registers go into the container too, and HOME is /tmp there.
- Given one argument, it runs it as a shell command line, so \`&&\`, \`|\` and redirects work; quote the whole line: \`ares1-run 'npm ci && npm test'\`. Given several arguments, it runs them as a program and its arguments.
- Only the working directory is in the container: run git, and anything that needs files outside the working directory, directly on this machine, not through \`ares1-run\`.
${service}
`,
  });
}

/**
 * The related repos' snapshots an agent reads (`PromptContext.relatedRepos`): each one's name,
 * absolute path and full commit, and that they are read-only, to read and never to change or
 * copy in as the agent's own work, which is only done in its workdir. The paths are given whatever
 * the CLI, as some can read them without being told (`extraDirs` in src/config/clis.ts). A
 * snapshot may be another commit, at another path, from one round to the next, which a rework
 * resuming the session is told again. '' without related repos, so the prompt stays as it was.
 */
function relatedReposSection(related: readonly RelatedSnapshot[] | undefined): string {
  if (!related || related.length === 0) return '';
  const listed = related
    .map((r) =>
      t({
        zh: `- \`${r.name}\`：\`${r.path}\`（提交 \`${r.commit}\`）\n`,
        en: `- \`${r.name}\`: \`${r.path}\` (commit \`${r.commit}\`)\n`,
      }),
    )
    .join('');
  return t({
    zh: `## 相关仓库

这个仓库在看板上登记了以下相关仓库。Master 把它们目标分支上已提交的内容导出成了只读快照，放在你的工作目录以外；要照着它们的代码做时（比如调用对方的接口、使用库的 API），直接去读快照，不要猜：

${listed}
- 快照只有相关仓库目标分支在上面这个提交时已提交的内容：没有未提交的改动和私密文件，子模块和 Git LFS 管理的文件也没有展开。
- 快照是只读的：不要修改或删除里面的文件，不要在里面新建文件，也不要在里面运行会写文件的命令（比如安装依赖、构建）。
- 不要把快照里的文件复制进工作目录当成你的改动；改动只在你自己的工作目录里做。相关仓库也需要改时，在 summary 里写明。
- 两轮之间快照可能换成相关仓库更新的提交，路径也会跟着变，以这里给出的路径和提交为准。

`,
    en: `## Related repositories

This repository registers the related repositories below on the dashboard. The Master exported what is committed on their target branches as read-only snapshots, outside your working directory: when the work has to follow their code (calling their API or using a library's interface, say), read it in the snapshots rather than guess:

${listed}
- A snapshot holds only what was committed on the related repository's target branch at the commit given: no uncommitted changes and no secret files, and submodules and Git LFS files are not expanded.
- Snapshots are read-only: do not modify or delete their files, create no files in them, and run nothing in them that writes files (installing dependencies or building, say).
- Do not copy files from a snapshot into your working directory as your own changes; make changes only in your own working directory. When a related repository has to change too, say so in summary.
- Between rounds, a snapshot may be replaced by a newer commit of its repository, at another path: go by the paths and commits given here.

`,
  });
}

/**
 * A merge the Master started in the worktree for the agent to finish: of the target branch's
 * latest commit, after merging the Run into it conflicted (`target`), or of a commit of the target
 * branch on the code host that a Run the Master created for it merges in (`remote`).
 */
export interface MergeInProgress {
  source: 'target' | 'remote';
  /** The target branch's name. */
  target: string;
  /** The commit being merged in (MERGE_HEAD). */
  targetHead: string;
  /** Files that conflicted; empty when everything merged cleanly. */
  files: string[];
  /**
   * Where a `remote` commit comes from, as a sentence names it in the language in use: the code
   * host as people know it (`changeRequestTerms`), or a local backlog repo's git remote,
   * 「远端仓库 origin」 / "the remote origin"; GitHub when not given.
   */
  host?: string;
}

/** What a merge brings in, as prompts and checks name it. */
export function mergeSubject(
  merge: Pick<MergeInProgress, 'source' | 'target' | 'targetHead' | 'host'>,
) {
  if (merge.source === 'target') return merge.target;
  const short = merge.targetHead.slice(0, 7);
  const host = merge.host ?? 'GitHub';
  return t({
    zh: `${host} 上 ${merge.target} 的提交 ${short}`,
    en: `commit ${short} from ${merge.target} on ${host}`,
  });
}

function mergeSection(merge: MergeInProgress | undefined): string {
  if (!merge) return '';
  if (merge.source === 'remote') return remoteMergeSection(merge);
  const files = merge.files.map((f) => `- \`${f}\``).join('\n');
  const conflicts =
    merge.files.length > 0
      ? t({
          zh: `下面这些文件有冲突，冲突的地方用 \`<<<<<<<\`、\`=======\`、\`>>>>>>>\` 标出来了：\n\n${files}\n\n解决每一处冲突：同时保留 ${merge.target} 的改动和本需求的改动，把两边的意图合在一起，并删掉所有冲突标记。冲突标记没清干净的话，这次结果不算通过，要返工。`,
          en: `These files have conflicts, marked with \`<<<<<<<\`, \`=======\` and \`>>>>>>>\`:\n\n${files}\n\nResolve every conflict: keep both the changes of ${merge.target} and those of this requirement, bringing together what each side meant, and remove every conflict marker. If any conflict marker is left, this result does not pass and has to be reworked.`,
        })
      : t({
          zh: `这次合并没有冲突，但 ${merge.target} 的新代码可能和本需求的改动配合不上，需要时一起调整。`,
          en: `This merge has no conflicts, but the new code of ${merge.target} may not fit the changes of this requirement; adjust them together where needed.`,
        });
  return t({
    zh: `## 未完成的合并

本需求的分支在合并进 ${merge.target} 时冲突了。Master 已经在工作目录里开始合并 ${merge.target} 的最新代码（git merge --no-commit），还没有提交。${conflicts}

- 不要执行 git commit、git merge --abort、git reset，也不要用 git checkout 丢掉哪一边的改动；改好文件就行，合并提交由 Master 完成。

`,
    en: `## A merge in progress

This requirement's branch conflicted when it was to be merged into ${merge.target}. The Master has started merging the latest code of ${merge.target} in the working directory (git merge --no-commit), without committing it. ${conflicts}

- Do not run git commit, git merge --abort or git reset, and do not throw away either side's changes with git checkout; just fix the files, and the Master makes the merge commit.

`,
  });
}

/** `mergeSection` for a Run that merges a commit of the target branch on the code host. */
function remoteMergeSection(merge: MergeInProgress): string {
  const subject = mergeSubject(merge);
  const host = merge.host ?? 'GitHub';
  const files = merge.files.map((f) => `- \`${f}\``).join('\n');
  const conflicts =
    merge.files.length > 0
      ? t({
          zh: `下面这些文件有冲突，冲突的地方用 \`<<<<<<<\`、\`=======\`、\`>>>>>>>\` 标出来了：\n\n${files}\n\n解决每一处冲突：两边的改动都要保留，本地 ${merge.target} 上的和${zhAfter(host)} 上的都不能丢，把两边的意图合在一起，并删掉所有冲突标记。冲突标记没清干净的话，这次结果不算通过，要返工。`,
          en: `These files have conflicts, marked with \`<<<<<<<\`, \`=======\` and \`>>>>>>>\`:\n\n${files}\n\nResolve every conflict: keep the changes of both sides, those of the local ${merge.target} and those from ${host}, bringing together what each side meant, and remove every conflict marker. If any conflict marker is left, this result does not pass and has to be reworked.`,
        })
      : t({
          zh: '这次合并没有冲突，但合并后的代码通不过检查：两边的改动可能配合不上。修改代码，让两边的改动都保留下来，并且能一起工作。',
          en: 'This merge has no conflicts, but the merged code fails the checks: the changes of the two sides may not fit together. Change the code so that the changes of both sides stay and work together.',
        });
  return t({
    zh: `## 未完成的合并

这个 Run 要把${zhAfter(subject)} 合并进本地的 ${merge.target}：两边已经分叉，Master 自己合并没有成功。Master 已经在工作目录里开始合并这个提交（git merge --no-ff --no-commit），还没有提交。${conflicts}

合并后，检查命令要能通过。

- 不要执行 git commit、git merge --abort、git reset，也不要用 git checkout 丢掉哪一边的改动；改好文件就行，合并提交由 Master 完成。

`,
    en: `## A merge in progress

This Run merges ${subject} into the local ${merge.target}: the two have diverged, and the Master could not merge them by itself. The Master has started merging that commit in the working directory (git merge --no-ff --no-commit), without committing it. ${conflicts}

After the merge, the check commands must pass.

- Do not run git commit, git merge --abort or git reset, and do not throw away either side's changes with git checkout; just fix the files, and the Master makes the merge commit.

`,
  });
}

/**
 * Characters kept of the summary of each step a prompt lists: enough for what the step did and
 * the choices it made, while a plan of many steps keeps the prompt bounded.
 */
const MAX_STEP_SUMMARY = 400;

/** `text` trimmed, cut to `max` characters with an ellipsis. */
function clip(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max).trimEnd()}…` : trimmed;
}

/** The summary a step's agent reported, cut to size, as listed with the step; '' when none. */
function stepResult(summary: string | null): string {
  if (!summary?.trim()) return '';
  const text = clip(summary, MAX_STEP_SUMMARY);
  return t({ zh: `结果：${text}`, en: `Result: ${text}` });
}

/** One step of a stage round's plan, with what came of it so far. */
export interface StepOutcome {
  title: string;
  /**
   * The summary of the step's last passing attempt, as its agent wrote it; null when the step
   * has not passed or said nothing.
   */
  summary: string | null;
}

/** A work task of a stage its plan split into steps (`planning: llm`): which step it is. */
export interface PlannedStep {
  /** Position among the plan's tasks, from 1. */
  index: number;
  /** How many steps the plan has. */
  total: number;
  /** All the plan's steps, in order; the ones before this step carry their summaries. */
  steps: StepOutcome[];
  /** What the plan says this step does. */
  instructions: string;
}

function stepSection(step: PlannedStep | undefined): string {
  if (!step) return '';
  const { total } = step;
  const title = step.steps[step.index - 1]?.title ?? '';
  const plan = step.steps
    .map((s, i) => {
      const n = i + 1;
      const head = `${n}. ${s.title}`;
      if (n < step.index) {
        // Indented under its item, every line of it, so a multi-line summary stays there.
        const result = stepResult(s.summary).replaceAll('\n', '\n   ');
        return `${head}${t({ zh: '（已完成）', en: ' (done)' })}${result ? `\n   ${result}` : ''}`;
      }
      if (n === step.index) return `${head}${t({ zh: ' ← 这一步', en: ' ← this step' })}`;
      return head;
    })
    .join('\n');
  return t({
    zh: `## 这一步：第 ${step.index} 步（共 ${total} 步）「${title}」

这个阶段的工作已经拆成按顺序执行的几步，每一步单独检查、单独提交。这次只做这一步：

${step.instructions.trim()}

整个计划：

${plan}

- 前面的步骤已经完成并提交，在它们的基础上继续。每一步下面的「结果」是做那一步的 Agent 完成后写的 summary，从中可以知道它实际做了什么、做了哪些取舍。
- 后面的步骤由之后的 Task 完成，现在不要做。
- 这一步做完后代码要处在可用的状态：能构建，检查能通过。

`,
    en: `## This step: step ${step.index} of ${total}, "${title}"

The work of this stage has been split into steps executed in order, each checked and committed on its own. This time, do only this step:

${step.instructions.trim()}

The whole plan:

${plan}

- The steps before this one are done and committed; build on them. The "Result" under each of them is the summary its agent wrote when done: what the step actually did and the choices it made.
- The steps after this one are left to later tasks; do not do them now.
- When this step is done, the code must be in a working state: it builds and the checks pass.

`,
  });
}

/**
 * First prompt of a task in an agent stage (or any attempt that starts a new session).
 * @param permission the running agent's permission: a "safe" agent cannot run commands, so it is
 *   not told to run the verify commands itself.
 * @param merge a merge of the target branch the Master started for the agent to resolve.
 * @param step the task's step when the stage's plan split it into several (`planning: llm`).
 */
export function taskPrompt(
  ctx: PromptContext,
  feedback: string | null,
  permission: AgentPermission,
  merge?: MergeInProgress,
  step?: PlannedStep,
): string {
  const stageName = ctx.stage.name ?? ctx.stage.id;
  const instructions = ctx.stage.instructions ? fill(ctx.stage.instructions, ctx.goal).trim() : '';
  const commands = join(ctx.verifyCommands.map((c) => `\`${c}\``));
  const checks =
    ctx.verifyCommands.length === 0
      ? ''
      : permission === 'safe'
        ? t({
            zh: `- 检查命令由 Master 在你完成后运行，全部通过才算完成：${commands}。你不需要也不能自己运行。\n`,
            en: `- The Master runs the verify commands after you finish, and the task is complete only when all of them pass: ${commands}. You need not and cannot run them yourself.\n`,
          })
        : t({
            zh: `- 完成后 Master 会运行以下检查命令，全部通过才算完成：${commands}。你可以先自己运行确认。\n`,
            en: `- When you finish, the Master runs these verify commands, and the task is complete only when all of them pass: ${commands}. You may run them yourself first to check.\n`,
          });
  const stageFeedback = ctx.stageFeedback
    ? t({
        zh: `## 上一轮被打回的原因\n\n${ctx.stageFeedback}\n\n`,
        en: `## Why the previous round was sent back\n\n${ctx.stageFeedback}\n\n`,
      })
    : '';
  const lastFeedback = feedback
    ? t({
        zh: `## 上一次尝试没有通过验收\n\n${feedback}\n\n`,
        en: `## The previous attempt did not pass\n\n${feedback}\n\n`,
      })
    : '';
  // An agent that may not run commands has no use for ares1-run.
  const runEnvironment =
    permission === 'safe'
      ? ''
      : runEnvironmentSection(ctx.repoEnvironment, { example: ctx.verifyCommands[0] });
  const rest = `${stepSection(step)}${inputsSection(ctx.inputs)}${relatedReposSection(ctx.relatedRepos)}${earlierAttemptsSection(ctx.earlierAttempts, 'task')}${stageFeedback}${mergeSection(merge)}${lastFeedback}${repoEnvironmentSection(ctx.repoEnvironment, 'task')}${runEnvironment}`;
  return t({
    zh: `你是${brandName()}调度的开发 Agent，正在仓库的一个独立工作目录（git worktree）中工作。

## 目标

${ctx.goal}

## 当前阶段：${stageName}

${instructions || '完成上面的目标。'}

${rest}## 要求

- 直接修改当前目录中的文件来完成任务。
- 不要执行 git commit、git push，也不要切换分支；提交由 Master 负责。
${noCodeHostRule()}${permissionRules(permission)}${checks}
${taskReportFormat()}
`,
    en: `You are a development agent scheduled by ${brandName()}, working in a separate working directory of the repository (a git worktree).

## Goal

${ctx.goal}

## Current stage: ${stageName}

${instructions || 'Accomplish the goal above.'}

${rest}## Requirements

- Complete the task by editing the files in the current directory.
- Do not run git commit or git push, and do not switch branches; the Master makes the commits.
${noCodeHostRule()}${permissionRules(permission)}${checks}
${taskReportFormat()}
`,
  });
}

/**
 * A short reminder, for a rework that resumes the session, to run the project's commands through
 * `ares1-run` when the repo registered an image. The session's first prompt said it in full
 * (`runEnvironmentSection`), but the repo may have registered the image only after that prompt,
 * while the agent's PATH has `ares1-run` now. '' without an image, or for an agent that may not
 * run commands, so the prompt stays as it was.
 */
function reworkRunEnvironmentSection(
  env: RepoEnvironment | undefined,
  permission: AgentPermission | undefined,
): string {
  const image = env?.image;
  if (!image || permission === 'safe') return '';
  return t({
    zh: `## 仓库的运行环境

这个仓库登记了容器镜像 \`${image}\` 作为运行环境。项目的命令（安装依赖、构建、测试、lint 等）用 \`ares1-run '<命令>'\` 在它的容器里运行，不要直接在本机跑；git 命令照常在本机运行。

`,
    en: `## The repository's runtime environment

This repository registers the container image \`${image}\` as its runtime environment. Run the project's commands (installing dependencies, building, testing, linting and so on) in its containers with \`ares1-run '<command>'\`, not directly on this machine; run git on this machine as usual.

`,
  });
}

/**
 * Prompt for a rework attempt that resumes the previous session.
 * @param opts.repoEnvironment what the agent gets of its repo's environment, as for `taskPrompt`;
 *   only its image is mentioned, briefly.
 * @param opts.permission the running agent's permission: a "safe" agent cannot run commands, so
 *   it is not told of `ares1-run`.
 * @param opts.relatedRepos the related repos' snapshots of this round, given in full again: the
 *   session's first prompt may have named other commits, at other paths.
 */
export function reworkPrompt(
  feedback: string,
  opts: {
    repoEnvironment?: RepoEnvironment;
    permission?: AgentPermission;
    relatedRepos?: readonly RelatedSnapshot[];
  } = {},
): string {
  const runEnvironment = reworkRunEnvironmentSection(opts.repoEnvironment, opts.permission);
  const related = relatedReposSection(opts.relatedRepos);
  return t({
    zh: `上一次的结果没有通过验收，请在当前改动的基础上继续修改。

## 问题

${feedback}

${related}${runEnvironment}${taskReportFormat()}
`,
    en: `The previous result did not pass. Keep working on top of the current changes.

## Problems

${feedback}

${related}${runEnvironment}${taskReportFormat()}
`,
  });
}

/** A step of the previous round of a stage, as the next round's plan reads it. */
export interface PreviousStep extends StepOutcome {
  /** What the plan said the step does; null when the round was not planned (the whole stage). */
  instructions: string | null;
  passed: boolean;
}

/**
 * The previous round of a stage with `planning: llm`, handed to the plan of the round after it
 * was sent back, so that the new plan only lists what has to change.
 */
export interface PreviousPlan {
  round: number;
  /** Its steps in order; a round that was not planned is its one task. */
  steps: PreviousStep[];
}

function previousPlanSection(previous: PreviousPlan | undefined): string {
  if (!previous || previous.steps.length === 0) return '';
  const n = previous.steps.length;
  const steps = previous.steps
    .map((s, i) => {
      const head = s.passed
        ? t({
            zh: `### 第 ${i + 1} 步：${s.title}（已通过）`,
            en: `### Step ${i + 1}: ${s.title} (passed)`,
          })
        : t({
            zh: `### 第 ${i + 1} 步：${s.title}（未通过）`,
            en: `### Step ${i + 1}: ${s.title} (did not pass)`,
          });
      const result = stepResult(s.summary);
      return [head, s.instructions?.trim(), result].filter(Boolean).join('\n\n');
    })
    .join('\n\n');
  // A step that did not pass may have been left uncommitted or rolled back (a failed command
  // stage, say), so the plan must not assume its changes are there.
  const failed = previous.steps.some((s) => !s.passed)
    ? t({
        zh: '未通过的步骤的改动不一定还在工作目录里：可能没有提交，也可能已经回滚，要以当前代码为准。',
        en: ' The changes of steps that did not pass may not be in the working directory: they may be uncommitted or rolled back, so go by the current code.',
      })
    : '';
  return t({
    zh: `## 上一轮的计划（第 ${previous.round} 轮）

这个阶段上一轮的计划共 ${n} 步，下面是每一步的说明、是否通过，以及做完后写的 summary（「结果」）。通过的步骤都已经提交，它们的改动都还在工作目录里：这一轮在这些代码的基础上修改，不是从头再做。${failed}

${steps}

这一轮只列出这次需要做的修改步骤：改正被打回的问题，补上没通过的步骤。已经通过、和打回原因无关的步骤不要重做，也不要再列进计划；要改的地方不多时只给一步。

`,
    en: `## The previous round's plan (round ${previous.round})

This stage's previous round had a plan of ${n === 1 ? 'one step' : `${n} steps`}. Below are each step's instructions, whether it passed, and the summary written when it was done ("Result"). The steps that passed are committed, and their changes are all still in the working directory: this round changes that code; it does not start over.${failed}

${steps}

In this round, list only the steps of the changes needed now: fixing the problems the round was sent back for, and finishing the steps that did not pass. Do not redo the steps that passed and have nothing to do with why the round was sent back, and do not list them in the plan again; when little has to change, give a single step.

`,
  });
}

/**
 * Prompt of a stage's plan (`planning: llm`): a read-only agent splits the stage into ordered
 * steps, each executed, checked and committed on its own (`PlanReportSchema`).
 * @param feedback what was wrong with the previous plan (its format, say), or a human's note.
 * @param previous from round 2 on, the stage's previous round step by step.
 */
export function planPrompt(
  ctx: PromptContext,
  feedback: string | null,
  previous?: PreviousPlan,
): string {
  const stageName = ctx.stage.name ?? ctx.stage.id;
  const instructions = ctx.stage.instructions ? fill(ctx.stage.instructions, ctx.goal).trim() : '';
  const requirements = instructions
    ? t({
        zh: `## 阶段要求\n\n${instructions}\n\n`,
        en: `## Stage instructions\n\n${instructions}\n\n`,
      })
    : '';
  const stageFeedback = ctx.stageFeedback
    ? t({
        zh: `## 上一轮被打回的原因\n\n这个阶段上一轮的工作被打回了，这一轮重新拆分。计划要覆盖下面的每一条问题：\n\n${ctx.stageFeedback}\n\n`,
        en: `## Why the previous round was sent back\n\nThis stage's previous round was sent back, and this round is planned anew. The plan must cover every problem below:\n\n${ctx.stageFeedback}\n\n`,
      })
    : '';
  const lastFeedback = feedback
    ? t({
        zh: `## 上一次拆分没有完成\n\n${feedback}\n\n`,
        en: `## The previous plan did not complete\n\n${feedback}\n\n`,
      })
    : '';
  const commands = join(ctx.verifyCommands.map((c) => `\`${c}\``));
  const checks =
    ctx.verifyCommands.length > 0
      ? t({
          zh: `Master 运行检查命令（${commands}），全部通过后单独提交`,
          en: `the Master runs the verify commands (${commands}) and commits it on its own once all of them pass`,
        })
      : t({ zh: 'Master 单独提交', en: 'the Master commits it on its own' });
  const rest = `${requirements}${inputsSection(ctx.inputs)}${relatedReposSection(ctx.relatedRepos)}${earlierAttemptsSection(ctx.earlierAttempts, 'task')}${stageFeedback}${previousPlanSection(previous)}${lastFeedback}`;
  return t({
    zh: `你是${brandName()}的「任务拆分」Agent。阶段「${stageName}」开始之前，先把下面的目标拆成按顺序执行的几步。你只能读文件和搜索，不能修改任何文件，也不能执行命令。

## 目标

${ctx.goal}

${rest}## 怎么拆

- 先读 README.md 和 AGENTS.md（有 CLAUDE.md 的也读），了解项目的约定，再读和目标相关的代码，弄清要改哪些地方。
- 按依赖顺序排列：后面的步骤可以用前面步骤的成果，前面的步骤不能依赖后面的。
- 每一步由一个开发 Agent 单独完成，完成后 ${checks}。所以每一步做完，代码都要能构建、检查都能通过，不能留下半截的改动；测试和它覆盖的代码放在同一步。
- 每一步要小到一个 Agent 一次能做完，又要大到值得单独检查和提交。需求本来就小时只给一步，不要硬拆。最多 ${MAX_PLAN_TASKS} 步。
- title 是这一步的一句话标题；instructions 写清这一步要做什么、改哪些文件或模块、怎样算做完。做这一步的 Agent 会读到目标、阶段要求和整个计划，instructions 里不用重复它们。
${noCodeHostRule()}
## 输出格式

最后一条回复以一个 JSON 代码块结束：

\`\`\`json
{"tasks": [{"title": "这一步的标题", "instructions": "这一步要做什么、怎样算做完"}]}
\`\`\`

- tasks 按执行顺序排列，1 到 ${MAX_PLAN_TASKS} 项。
- title 和 instructions 用中文书写。
`,
    en: `You are the planning agent of ${brandName()}. Before the stage "${stageName}" starts, split the goal below into steps executed in order. You may only read files and search; you may not modify any file or run commands.

## Goal

${ctx.goal}

${rest}## How to split

- First read README.md and AGENTS.md (and CLAUDE.md if there is one) to learn the project's conventions, then read the code related to the goal to work out what has to change.
- Order the steps by their dependencies: a later step may build on the earlier ones, an earlier step may not depend on a later one.
- A development agent does each step on its own, after which ${checks}. So after every step the code must build and the checks must pass, with no half-done changes left; tests go in the same step as the code they cover.
- Make each step small enough for one agent to finish in one go, and big enough to be worth checking and committing on its own. When the requirement is small to begin with, give a single step; do not split it for the sake of it. At most ${MAX_PLAN_TASKS} steps.
- title is a one-line title of the step; instructions say what the step does, which files or modules it changes and when it is done. The agent doing the step reads the goal, the stage instructions and the whole plan, so instructions need not repeat them.
${noCodeHostRule()}
## Output format

End your last reply with a JSON code block:

\`\`\`json
{"tasks": [{"title": "the step's title", "instructions": "what the step does and when it is done"}]}
\`\`\`

- tasks are in the order they are executed, 1 to ${MAX_PLAN_TASKS} of them.
- Write title and instructions in English.
`,
  });
}

/** The review of this stage's previous round, handed to the next round's reviewer. */
export interface PreviousReview {
  round: number;
  text: string;
}

function previousReviewSection(previous: PreviousReview | undefined): string {
  if (!previous) return '';
  return t({
    zh: `## 上一轮评审的意见（第 ${previous.round} 轮）

上一轮评审提出了以下意见，编码阶段已经据此返工：

${previous.text.trim()}

请先逐条确认上一轮的「必须修改」是否已经解决：
- 没有解决的，继续列为 must；
- 已经解决的，不要再提；
- 在 summary 中说明上一轮的问题各自是否已解决。

确认完之后，再照常评审全部改动。

`,
    en: `## The previous review (round ${previous.round})

The previous review raised the following, and the coding stage has reworked accordingly:

${previous.text.trim()}

First check, one by one, whether the previous round's must-fix issues are resolved:
- unresolved ones stay listed as must;
- resolved ones are not raised again;
- say in summary whether each of the previous round's issues is resolved.

After that, review all the changes as usual.

`,
  });
}

/**
 * @param passedCommands verify commands that already passed on the code under review; the
 *   reviewer does not need to run them again.
 * @param previousReview from round 2 on, the previous round's review, so the reviewer first
 *   checks whether its must-fix issues were resolved.
 */
export function reviewPrompt(
  ctx: PromptContext,
  baseCommit: string,
  diffStat: string,
  passedCommands: string[] = [],
  previousReview?: PreviousReview,
): string {
  const instructions = ctx.stage.instructions ? fill(ctx.stage.instructions, ctx.goal).trim() : '';
  const passed = join(passedCommands.map((c) => `\`${c}\``));
  const checks =
    passedCommands.length > 0
      ? t({
          zh: `## 已通过的检查\n\nMaster 已经在当前代码上运行了以下检查命令，全部通过：${passed}。不需要重复运行它们，评审意见里也不要写「未运行」；需要验证某个具体行为时，可以只运行相关的单个测试。\n\n`,
          en: `## Checks that passed\n\nThe Master has already run these verify commands on the current code, and all of them passed: ${passed}. Do not run them again, and do not write "not run" in the review; to verify a specific behavior, you may run just the relevant single test.\n\n`,
        })
      : '';
  const requirements = instructions
    ? t({
        zh: `## 评审要求\n\n${instructions}\n\n`,
        en: `## Review instructions\n\n${instructions}\n\n`,
      })
    : '';
  const notes = ctx.stageFeedback
    ? t({
        zh: `## 补充说明\n\n${ctx.stageFeedback}\n\n`,
        en: `## Additional notes\n\n${ctx.stageFeedback}\n\n`,
      })
    : '';
  const rest = `${previousReviewSection(previousReview)}${checks}${inputsSection(ctx.inputs)}${relatedReposSection(ctx.relatedRepos)}${notes}${repoEnvironmentSection(ctx.repoEnvironment, 'review')}${runEnvironmentSection(ctx.repoEnvironment)}`;
  return t({
    zh: `你是${brandName()}调度的代码评审 Agent。请评审当前分支相对基线 commit ${baseCommit} 的全部改动（可以运行 \`git diff ${baseCommit}...HEAD\` 查看），判断改动是否达成目标、是否存在缺陷。

## 目标

${ctx.goal}

${requirements}## 改动概览

\`\`\`
${diffStat || '（没有改动）'}
\`\`\`

${rest}## 规则

- 只评审，不要修改任何文件，也不要执行 git commit 或 git push。
${noCodeHostRule()}- 问题分两级：
  - must（必须修改）：只限以下情况——没有达成目标；有缺陷或破坏了已有功能；改动的行为缺少测试；违反仓库 AGENTS.md 中的约定。
  - suggestion（建议）：其他可以改进的地方，包括超出目标范围的改进、边缘情况的打磨、风格偏好。这些不影响合并，不要要求扩大改动范围。
- 没有问题时 issues 为空数组。
- summary 和每条问题的 description 都用中文书写。

## 输出格式

最后一条回复以一个 JSON 代码块结束：

\`\`\`json
{"summary": "总体评价", "issues": [{"severity": "must", "file": "src/x.ts", "description": "问题和修改建议"}]}
\`\`\`
`,
    en: `You are a code review agent scheduled by ${brandName()}. Review all the changes of the current branch against the base commit ${baseCommit} (run \`git diff ${baseCommit}...HEAD\` to see them), and judge whether they achieve the goal and whether they have defects.

## Goal

${ctx.goal}

${requirements}## Changes at a glance

\`\`\`
${diffStat || '(no changes)'}
\`\`\`

${rest}## Rules

- Only review; do not modify any file, and do not run git commit or git push.
${noCodeHostRule()}- Issues come in two levels:
  - must (has to be fixed): only when the goal is not achieved; there is a defect or existing functionality is broken; changed behavior lacks tests; the repository's AGENTS.md conventions are violated.
  - suggestion: anything else that could be better, including improvements beyond the goal, polishing edge cases and style preferences. These do not block the merge; do not ask to widen the scope of the change.
- When there are no issues, issues is an empty array.
- Write summary and every issue's description in English.

## Output format

End your last reply with a JSON code block:

\`\`\`json
{"summary": "overall assessment", "issues": [{"severity": "must", "file": "src/x.ts", "description": "the problem and how to fix it"}]}
\`\`\`
`,
  });
}

// ---------------------------------------------------------------------------
// Acceptance
// ---------------------------------------------------------------------------

/** The acceptance result of this stage's previous round, handed to the next round's agent. */
export interface PreviousAcceptance {
  round: number;
  /** The previous round's result as `formatAcceptanceReport` wrote it. */
  text: string;
}

/** The service an acceptance stage checks against, once it answers. */
export interface AcceptanceService {
  url: string;
  /** The port it listens on, which the agent's environment has in `PORT`. */
  port: number;
  /**
   * The name of the container it runs in, whose network the containers of the agent's `ares1-run`
   * join; null when it runs on this machine.
   */
  container: string | null;
}

function previousAcceptanceSection(previous: PreviousAcceptance | undefined): string {
  if (!previous) return '';
  return t({
    zh: `## 上一轮验收的结果（第 ${previous.round} 轮）

上一轮验收的结果如下，编码阶段已经据此返工：

${previous.text.trim()}

上一轮没通过的条目，这次要重新实际核对，不要沿用上一轮的结论；然后照常核对全部验收标准。在 summary 中说明上一轮没通过的条目现在是否已经通过。

`,
    en: `## The previous acceptance (round ${previous.round})

The previous acceptance found the following, and the coding stage has reworked accordingly:

${previous.text.trim()}

Check the criteria that failed last time again, for real, rather than carrying over the previous conclusions; then check all the acceptance criteria as usual. Say in summary whether the criteria that failed last time pass now.

`,
  });
}

/**
 * What the acceptance agent checks against: the service the Master started, or the project's
 * own commands. `serve`: the stage asks for a service (`serve: true`); without one it was given,
 * the repo registers no start command, which the agent is told so that it does not take the
 * service for one the Master failed to start.
 */
function acceptanceServiceSection(service: AcceptanceService | null, serve: boolean): string {
  if (service) {
    return t({
      zh: `## 服务

Master 已经在当前代码上启动了这个项目的服务，地址是 ${service.url}（环境变量 ARES1_SERVICE_URL 也是这个地址；环境变量 PORT 是它监听的端口 ${service.port}，要拼别的地址或协议时可以用，比如 ws://127.0.0.1:$PORT）。请对着它核对：实际调用接口、运行命令，或者用本机已有的工具（比如 curl、已经装好的浏览器）打开页面，不要只读代码就下结论。服务由 Master 启动，验收结束后由 Master 停掉，不要自己停掉或重启它。

`,
      en: `## Service

The Master has started this project's service on the current code, at ${service.url} (the environment variable ARES1_SERVICE_URL holds the same address, and PORT the port it listens on, ${service.port}, for any other address or protocol you need, such as ws://127.0.0.1:$PORT). Check against it: actually call its endpoints, run commands, or open its pages with the tools already on this machine (such as curl or a browser that is already installed); do not conclude from reading the code alone. The Master started the service and stops it after the acceptance; do not stop or restart it yourself.

`,
    });
  }
  const why = serve
    ? t({
        zh: '这个阶段要对着项目的服务验收（serve: true），但仓库没有登记服务启动命令，所以 Master 没有启动服务，环境变量里也没有 PORT 和 ARES1_SERVICE_URL；这不是服务漏启动了。',
        en: "This stage checks against the project's service (serve: true), but the repo registers no start command, so the Master started no service, and the environment has no PORT or ARES1_SERVICE_URL; the service was not left out by mistake.",
      })
    : t({ zh: '这个阶段没有启动服务。', en: 'No service was started for this stage.' });
  return t({
    zh: `## 服务

${why}请运行项目自己的命令去核对（比如它的命令行、脚本或测试），不要只读代码就下结论。有的条目要把项目跑起来才能核对时，可以按项目文档自己启动，核对完把你启动的进程都停掉。

`,
    en: `## Service

${why} Check by running the project's own commands (its command line, scripts or tests, say); do not conclude from reading the code alone. When a criterion can only be checked with the project running, you may start it as its documents say, and stop every process you started once you are done.

`,
  });
}

/**
 * The acceptance stage: an agent uses what the changes built, the running service when there is
 * one, and checks the goal's acceptance criteria one by one with evidence. It changes nothing:
 * whatever it leaves in the worktree is discarded after it.
 * @param service the service started for the stage, once it answers; null without one (the
 *   stage has no `serve: true`, or the repo registers no start command).
 * @param previous from round 2 on, the previous round's result, so the agent checks again what
 *   failed there.
 */
export function acceptancePrompt(
  ctx: PromptContext,
  baseCommit: string,
  diffStat: string,
  service: AcceptanceService | null,
  previous?: PreviousAcceptance,
): string {
  const instructions = ctx.stage.instructions ? fill(ctx.stage.instructions, ctx.goal).trim() : '';
  const requirements = instructions
    ? t({
        zh: `## 验收要求\n\n${instructions}\n\n`,
        en: `## Acceptance instructions\n\n${instructions}\n\n`,
      })
    : '';
  const notes = ctx.stageFeedback
    ? t({
        zh: `## 补充说明\n\n${ctx.stageFeedback}\n\n`,
        en: `## Additional notes\n\n${ctx.stageFeedback}\n\n`,
      })
    : '';
  const serviceSection = acceptanceServiceSection(service, ctx.stage.serve === true);
  const serviceWhere = service ? (service.container ? 'container' : 'machine') : undefined;
  const rest = `${previousAcceptanceSection(previous)}${inputsSection(ctx.inputs)}${relatedReposSection(ctx.relatedRepos)}${notes}${repoEnvironmentSection(ctx.repoEnvironment, 'acceptance')}${runEnvironmentSection(ctx.repoEnvironment, { service: serviceWhere })}`;
  return t({
    zh: `你是${brandName()}调度的验收 Agent。当前分支相对基线 commit ${baseCommit} 做了改动（可以运行 \`git diff ${baseCommit}...HEAD\` 查看）。请像使用者一样实际操作这些改动做出来的产品，逐条核对目标里的验收标准是否达成，每条都给出证据。

## 目标

${ctx.goal}

${requirements}${serviceSection}## 改动概览

\`\`\`
${diffStat || '（没有改动）'}
\`\`\`

${rest}## 规则

- 逐条核对验收标准：目标里写了验收标准的，每条都要核对，criterion 照着写下这一条；目标里没有写的，从目标中归纳出几条可以实际核对的标准。
- 每条的 evidence 写下你做了什么（运行的命令、发出的请求、页面上的操作）和看到了什么（输出、响应、页面上的内容），具体到别人照着做能看到同样的结果。
- result：核对后达成为 pass，没有达成为 fail；确实没办法在这里核对的（比如要用外部账号或真实付款）为 skipped，并在 evidence 里写明原因。能核对的都要实际核对。
- 有任何一条为 fail 时 verdict 为 fail，否则为 pass。目标之外发现的、让目标没有达成的问题，也作为一条 fail 写进 checks。
- 只核对，不要修改任何文件，也不要执行 git commit 或 git push。核对时产生的临时文件放到系统的临时目录；你在工作目录里留下的改动和提交，验收结束后都会被丢掉。
${noCodeHostRule()}- summary 和每条的 criterion、evidence 都用中文书写。

## 输出格式

最后一条回复以一个 JSON 代码块结束：

\`\`\`json
{"verdict": "fail", "checks": [{"criterion": "验收标准", "result": "pass", "evidence": "做了什么、看到了什么"}, {"criterion": "另一条验收标准", "result": "fail", "evidence": "做了什么、看到了什么"}], "summary": "总体结论"}
\`\`\`
`,
    en: `You are an acceptance agent scheduled by ${brandName()}. The current branch has changes against the base commit ${baseCommit} (run \`git diff ${baseCommit}...HEAD\` to see them). Use what these changes built as a user would, check one by one whether the acceptance criteria in the goal are met, and give evidence for each.

## Goal

${ctx.goal}

${requirements}${serviceSection}## Changes at a glance

\`\`\`
${diffStat || '(no changes)'}
\`\`\`

${rest}## Rules

- Check the acceptance criteria one by one: when the goal lists acceptance criteria, check every one of them, with criterion stating it; when it lists none, work out from the goal a few criteria that can actually be checked.
- In each evidence, write what you did (the commands you ran, the requests you sent, what you did on a page) and what you saw (the output, the response, what the page showed), concretely enough that someone doing the same would see the same.
- result: pass when the check shows the criterion is met, fail when it is not; skipped when it really cannot be checked here (it needs an outside account or a real payment, say), with the reason in evidence. Whatever can be checked has to be checked for real.
- verdict is fail when any check fails, otherwise pass. A problem you find outside the criteria that keeps the goal from being met also goes into checks, as a fail.
- Only check; do not modify any file, and do not run git commit or git push. Put temporary files you make while checking in the system's temporary directory; whatever changes and commits you leave in the working directory are discarded after the acceptance.
${noCodeHostRule()}- Write summary and every criterion and evidence in English.

## Output format

End your last reply with a JSON code block:

\`\`\`json
{"verdict": "fail", "checks": [{"criterion": "an acceptance criterion", "result": "pass", "evidence": "what you did and what you saw"}, {"criterion": "another acceptance criterion", "result": "fail", "evidence": "what you did and what you saw"}], "summary": "overall conclusion"}
\`\`\`
`,
  });
}

// ---------------------------------------------------------------------------
// Requirement assessment
// ---------------------------------------------------------------------------

const numbered = (items: string[]) => items.map((q, i) => `${i + 1}. ${q}`).join('\n');
const bulleted = (items: string[]) => items.map((q) => `- ${q}`).join('\n');

/**
 * The discussion so far, oldest first, as the assessor and the later stages read it.
 * @param level heading level of each entry, to fit where it is embedded.
 */
export function formatDiscussion(discussion: readonly DiscussionEntry[], level = 3): string {
  const h = '#'.repeat(level);
  let round = 0;
  return discussion
    .map((e) => {
      if (e.role === 'human') {
        const head =
          e.source === 'issue'
            ? t({ zh: '人的回复（issue 上）', en: 'Human reply (on the issue)' })
            : t({ zh: '人的回复（看板上）', en: 'Human reply (on the dashboard)' });
        return `${h} ${head}\n\n${e.text.trim()}`;
      }
      if (e.role === 'timeout') {
        const { title, text } = formatReplyTimeout(e);
        return `${h} ${title}\n\n${text}`;
      }
      round++;
      const verdict = e.proposedDrop
        ? t({ zh: '认为不该做，请人确认', en: 'Should not be done; asks a human to confirm' })
        : verdictLabel(e.verdict);
      const head = t({
        zh: `第 ${round} 轮评估：${verdict}`,
        en: `Assessment round ${round}: ${verdict}`,
      });
      return `${h} ${head}\n\n${formatAssessment(e)}`;
    })
    .join('\n\n');
}

/**
 * How an assessment that goes ahead sizes the requirement (`size`, `REQUIREMENT_SIZES`), with the
 * meanings the scout's proposals use too (`sizeMeanings`). A stage with `planning: auto` splits
 * only an L into steps.
 */
function sizeRule(): string {
  const meanings = sizeMeanings();
  const last = PROPOSAL_SIZES.length - 1;
  const items = PROPOSAL_SIZES.map((size, i) => {
    const end = i === last ? t({ zh: '。', en: '.' }) : t({ zh: '；', en: ';' });
    return `- ${size}${t({ zh: '：', en: ': ' })}${meanings[size]}${end}`;
  });
  const head = t({
    zh: 'verdict 为 go 时还要给出 size，估计需求的规模，只能是 S、M、L 三个字母之一：',
    en: 'With verdict go, also give size, how big you judge the requirement, as one of the letters S, M and L:',
  });
  return [head, ...items].join('\n');
}

/**
 * How an assessment that goes ahead judges the requirement's difficulty (`difficulty`,
 * `DIFFICULTIES`), with the meanings the Run detail page shows too (`difficultyMeanings`): the
 * stages with `agent_candidates` pick the cheapest candidate whose tier is at least that.
 */
function difficultyRule(): string {
  const meanings = difficultyMeanings();
  const last = DIFFICULTIES.length - 1;
  const items = DIFFICULTIES.map((level, i) => {
    const end = i === last ? t({ zh: '。', en: '.' }) : t({ zh: '；', en: ';' });
    return `- ${level}${t({ zh: '：', en: ': ' })}${meanings[level]}${end}`;
  });
  const head = t({
    zh: 'verdict 为 go 时还要给出 difficulty，估计需求的难度，只能是 low、mid、high 三者之一。后面的阶段按难度从候选 Agent 里挑档次够用、费用最低的一个：估低了可能做不好，估高了会多花钱。',
    en: 'With verdict go, also give difficulty, how hard you judge the requirement, as one of low, mid and high. Later stages go by it to pick, among their candidate agents, the cheapest one capable enough: too low and the work may not be done well, too high and it costs more than it needs to.',
  });
  return [head, ...items].join('\n');
}

/**
 * How an assessment that goes ahead names the files and directories the Run is expected to change
 * (`touches`, cleaned up by `normalizeTouches`): Runs of the same repo whose paths overlap do not
 * work at once, so a path left out risks a conflict at the merge, while a directory only costs
 * some waiting.
 */
function touchesRule(): string {
  return t({
    zh: `verdict 为 go 时还要给出 touches：预计会改的文件或目录，写仓库内的相对路径（例如 src/engine/、docs/running.md），最多 ${MAX_TOUCHES} 条。同一仓库同时执行的 Run 按它避开同时改同一处，免得合并时冲突。拿不准具体文件时，宁可写到目录这一层，也不要漏。`,
    en: `With verdict go, also give touches: the files or directories you expect the Run to change, as paths relative to the repo (such as src/engine/ or docs/running.md), at most ${MAX_TOUCHES}. Runs of the same repo executing at the same time go by it to avoid changing the same place at once, which would conflict at the merge. When unsure of the exact files, name their directory rather than leave anything out.`,
  });
}

/**
 * The conclusion and output format of the round after nobody replied in time: go with the
 * assumptions written down, or drop; asking again is not accepted (`assessmentProblem`).
 */
function decideAloneConclusion(timeout: ReplyTimeoutEntry): string {
  const why =
    timeout.hours === 0
      ? t({ zh: '这个阶段不等人回复', en: 'This stage does not wait for replies' })
      : t({
          zh: `上面的疑问 ${waitText(timeout.hours)}内没有人回复`,
          en: `Nobody replied to the questions above within ${waitText(timeout.hours)}`,
        });
  return t({
    zh: `## 结论

${why}，这一轮由你自己决定，不能再给 ask。verdict 二选一：
- go（开工）：按你认为最合理的理解开工。summary 写评估意见，并逐条写明你对之前的疑问做了哪些假设；后面的编码和评审会读到 summary，按这些假设去做。不要写 revisedGoal。
- drop（不做）：认为不该做时给出，summary 写明理由。

${sizeRule()}

${difficultyRule()}

${touchesRule()}

summary 用中文书写。

## 输出格式

最后一条回复以一个 JSON 代码块结束：

\`\`\`json
{"verdict": "go", "size": "M", "difficulty": "mid", "touches": ["src/engine/", "docs/running.md"], "summary": "评估意见，以及对每个疑问做了什么假设"}
\`\`\`
`,
    en: `## Conclusion

${why}, so you decide this round on your own, and ask is not allowed. Pick one verdict:
- go: start on what you think is the most sensible reading. Write your assessment in summary, and for each of the earlier questions the assumption you made; coding and review read summary and go by these assumptions. Do not write revisedGoal.
- drop: when you think it should not be done; give the reasons in summary.

${sizeRule()}

${difficultyRule()}

${touchesRule()}

Write summary in English.

## Output format

End your last reply with a JSON code block:

\`\`\`json
{"verdict": "go", "size": "M", "difficulty": "mid", "touches": ["src/engine/", "docs/running.md"], "summary": "your assessment, and the assumption made for each question"}
\`\`\`
`,
  });
}

/**
 * Prompt of a requirement assessment: read-only, ends with go / ask / drop. After nobody replied
 * in time (the discussion ends with a timeout), only go / drop.
 */
export function assessPrompt(
  ctx: PromptContext,
  discussion: readonly DiscussionEntry[],
  feedback: string | null,
): string {
  const instructions = ctx.stage.instructions ? fill(ctx.stage.instructions, ctx.goal).trim() : '';
  const replied = hasHumanReply(discussion);
  const timeout = pendingTimeout(discussion);
  const history =
    discussion.length > 0
      ? t({
          zh: `## 讨论记录\n\n之前的评估和人的回复，从早到晚。人已经回答的问题不要再问；人的回复和原需求不一致时，以人的回复为准。\n\n${formatDiscussion(discussion)}\n\n`,
          en: `## Discussion so far\n\nEarlier assessments and the human's replies, oldest first. Do not ask again what the human has already answered; where a reply differs from the original requirement, the reply wins.\n\n${formatDiscussion(discussion)}\n\n`,
        })
      : '';
  const requirements = instructions
    ? t({
        zh: `## 评估要求\n\n${instructions}\n\n`,
        en: `## Assessment instructions\n\n${instructions}\n\n`,
      })
    : '';
  const notes = ctx.stageFeedback
    ? t({
        zh: `## 补充说明\n\n${ctx.stageFeedback}\n\n`,
        en: `## Additional notes\n\n${ctx.stageFeedback}\n\n`,
      })
    : '';
  const lastFeedback = feedback
    ? t({
        zh: `## 上一次评估没有完成\n\n${feedback}\n\n`,
        en: `## The previous assessment did not complete\n\n${feedback}\n\n`,
      })
    : '';
  const earlier = earlierAttemptsSection(ctx.earlierAttempts, 'assess');
  const rest = `${requirements}${earlier}${history}${inputsSection(ctx.inputs)}${relatedReposSection(ctx.relatedRepos)}${notes}${lastFeedback}`;
  const intro = t({
    zh: `你是${brandName()}的「需求评估」Agent。Run 开始编码之前，先判断下面这个需求是否合理、能不能开工。你只能读文件和搜索，不能修改任何文件，也不能执行命令。

## 需求

${ctx.goal}

## 怎么评估

- 先读 README.md 和 AGENTS.md（有 CLAUDE.md 的也读），了解项目是什么、有哪些约定；README 里写的目标是判断一切的依据。再读和需求相关的代码。
- 逐项判断：
  1. 是否服务于 README 的目标；
  2. 是否和已有功能重复或冲突；
  3. 描述是否清楚，验收标准能否检验；
  4. 一个 Run（编码 → 评审 → 合并）能否做完；
  5. 有没有明显更好的做法。
- 只有真正影响能否做好的问题才需要问人；细节自己按最合理的方式定下来，写进 summary，不要为它们打扰人。
${noCodeHostRule()}
${rest}`,
    en: `You are the requirement assessment agent of ${brandName()}. Before a Run starts coding, judge whether the requirement below is sound and ready to start. You may only read files and search; you may not modify any file or run commands.

## Requirement

${ctx.goal}

## How to assess

- First read README.md and AGENTS.md (and CLAUDE.md if there is one) to learn what the project is and its conventions; the goals in the README are the basis for every judgement. Then read the code related to the requirement.
- Judge each of these:
  1. whether it serves the README's goals;
  2. whether it duplicates or conflicts with existing functionality;
  3. whether it is described clearly, with acceptance criteria that can be checked;
  4. whether one Run (coding → review → merge) can finish it;
  5. whether there is a clearly better approach.
- Ask the human only about what really decides whether it can be done well; settle details yourself in the most sensible way and write them in summary instead of bothering the human with them.
${noCodeHostRule()}
${rest}`,
  });
  if (timeout) return `${intro}${decideAloneConclusion(timeout)}`;
  return `${intro}${t({
    zh: `## 结论

verdict 三选一：
- go（开工）：可以开始编码。summary 写评估意见，包括你替人定下的细节。${replied ? '讨论后需求有修改或补充时，在 revisedGoal 里写修改后的完整需求（要能替代原需求，包括验收标准，后面的编码和评审以它为准）；没有修改就不写 revisedGoal。' : '还没有和人讨论过，不要写 revisedGoal：需求要改就先 ask。'}
- ask（需要讨论）：有疑问或顾虑，要人回答或确认。questions 列出疑问和顾虑，suggestions 写建议怎么改。认为不该做时也给 ask，在 summary 里写明理由，并在 questions 里请人确认是否不做。
- drop（不做）：${replied ? '只有讨论记录里人已经同意不做时才能给出，summary 写明理由。' : '还没有和人讨论过，不能给出 drop；认为不该做就给 ask。'}

${sizeRule()}

${difficultyRule()}

${touchesRule()}

summary、questions、suggestions 和 revisedGoal 都用中文书写。

## 输出格式

最后一条回复以一个 JSON 代码块结束，例如：

\`\`\`json
{"verdict": "ask", "summary": "评估意见", "questions": ["疑问或顾虑"], "suggestions": ["建议怎么改"]}
\`\`\`

go 时写成 \`{"verdict": "go", "size": "M", "difficulty": "mid", "touches": ["src/engine/", "docs/running.md"], "summary": "评估意见"}\` 这样。
`,
    en: `## Conclusion

Pick one verdict:
- go: coding can start. Write your assessment in summary, including the details you settled for the human. ${replied ? 'When the discussion changed or added to the requirement, write the complete revised requirement in revisedGoal (it must be able to replace the original, acceptance criteria included; coding and review go by it); without changes, leave revisedGoal out.' : 'There has been no discussion with the human yet, so do not write revisedGoal: if the requirement should change, ask first.'}
- ask: there are questions or concerns for the human to answer or confirm. List them in questions, and how you suggest changing it in suggestions. Also give ask when you think it should not be done, with the reasons in summary and a question asking the human to confirm dropping it.
- drop: ${replied ? 'only when the human has agreed in the discussion not to do it; give the reasons in summary.' : 'not allowed before any discussion with the human; give ask when you think it should not be done.'}

${sizeRule()}

${difficultyRule()}

${touchesRule()}

Write summary, questions, suggestions and revisedGoal in English.

## Output format

End your last reply with a JSON code block, for example:

\`\`\`json
{"verdict": "ask", "summary": "your assessment", "questions": ["a question or concern"], "suggestions": ["how to change it"]}
\`\`\`

With go, it looks like \`{"verdict": "go", "size": "M", "difficulty": "mid", "touches": ["src/engine/", "docs/running.md"], "summary": "your assessment"}\`.
`,
  })}`;
}

/**
 * The `assessment` artifact of a round: what the later stages read with `inputs: [assessment]`
 * (embedded under a level-3 heading). A go after a discussion carries the discussion, so the
 * answers reach the coder and the reviewer.
 */
export function assessmentArtifact(
  entry: AssessmentEntry,
  /** The discussion before this round. */
  earlier: readonly DiscussionEntry[],
): string {
  const head =
    entry.verdict === 'ask'
      ? entry.proposedDrop
        ? t({
            zh: '需求评估：认为不该做，等人确认',
            en: 'Requirement assessment: should not be done, waiting for a human to confirm',
          })
        : t({ zh: '需求评估：需要讨论', en: 'Requirement assessment: needs discussion' })
      : t({
          zh: `需求评估结论：${conclusionLabel(entry)}`,
          en: `Requirement assessment conclusion: ${conclusionLabel(entry)}`,
        });
  const parts = [head, entry.summary];
  if (entry.questions.length > 0) {
    const questions = numbered(entry.questions);
    parts.push(
      t({ zh: `疑问和顾虑：\n${questions}`, en: `Questions and concerns:\n${questions}` }),
    );
  }
  if (entry.suggestions.length > 0) {
    const suggestions = bulleted(entry.suggestions);
    parts.push(t({ zh: `建议：\n${suggestions}`, en: `Suggestions:\n${suggestions}` }));
  }
  if (entry.revisedGoal) {
    parts.push(
      t({
        zh: `修改后的需求（以它为准，替代「目标」中的原需求）：\n\n${entry.revisedGoal}`,
        en: `Revised requirement (it holds, replacing the original requirement under "Goal"):\n\n${entry.revisedGoal}`,
      }),
    );
  }
  if (entry.verdict === 'go' && assessmentRounds(earlier).length > 0) {
    const history = formatDiscussion(earlier, 4);
    parts.push(t({ zh: `讨论记录：\n\n${history}`, en: `Discussion:\n\n${history}` }));
  }
  return `${parts.join('\n\n')}\n`;
}
