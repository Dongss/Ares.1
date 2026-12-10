// When a human needs to know: shared by the Master's system notifications and the
// dashboard's browser notifications. Pure; the dashboard imports this file.

import {
  AGENT_QUOTA_NOTIFY_AFTER_MS,
  AGENT_UNREACHABLE_NOTIFY_AFTER_MS,
  changeRequestTerms,
  ciCheckLink,
  DISK_LOW_EVENT,
  DISK_LOW_FREE_BYTES,
  DISK_OK_EVENT,
  DISK_OK_FREE_BYTES,
  diskEventData,
  SCOUT_FAILURE_NOTIFY_AFTER,
  TARGET_REPAIR_CLOSED_EVENT,
  TARGET_REPAIR_FILED_EVENT,
  type TargetCiCheck,
  type TargetRepairFiledEventData,
  targetCiDetailsData,
  targetRepairFiledData,
} from '../config/flow.js';
import { join, type Lang, t, zhAfter } from '../i18n.js';
import type { BlockKind, ContainerProblemKind, EventRow, HostPlatform } from '../store/types.js';

/** How long an agent's outage lasts before it is told, in minutes. */
function outageMinutes(): number {
  return Math.round(AGENT_UNREACHABLE_NOTIFY_AFTER_MS / 60_000);
}

/** How long an agent stays out of quota with work waiting before it is told, in minutes. */
function quotaMinutes(): number {
  return Math.round(AGENT_QUOTA_NOTIFY_AFTER_MS / 60_000);
}

/**
 * A size on a disk, in GiB from 1 GiB up (「2 GiB」, 「1.50 GiB」), else in whole MiB (「512 MiB」).
 * The same in every language.
 */
export function sizeText(bytes: number): string {
  const gib = bytes / 1024 ** 3;
  if (gib >= 1) return `${Number.isInteger(gib) ? gib : gib.toFixed(2)} GiB`;
  return `${Math.round(bytes / 1024 ** 2)} MiB`;
}

/**
 * After how many wrong access tokens in a row from one source address (a login, or a script's
 * bearer token) a human is told. Once per streak: the count (the `failures` of `api.login_failed`)
 * goes on past it, and starts over once a login of that address succeeds or its failures are
 * forgotten (`LoginLimiter` in src/api/auth.ts).
 */
export const LOGIN_FAILURE_NOTIFY_AFTER = 5;

/**
 * A record whose values are picked in the language in use each time they are read, so that a
 * shared constant (read as `X[key]`, `Object.values(X)`) follows a language switch.
 */
function localized<K extends string, V>(texts: Record<K, Record<Lang, V>>): Record<K, V> {
  const out = {} as Record<K, V>;
  for (const key of Object.keys(texts) as K[]) {
    Object.defineProperty(out, key, { enumerable: true, get: () => t(texts[key]) });
  }
  return out;
}

/** Why a Run is blocked, in the language in use. */
export const BLOCK_KIND: Record<BlockKind, string> = localized<BlockKind, string>({
  task_failed: { zh: '返工次数用完仍未通过', en: 'Still failing after all retries' },
  agent_error: { zh: 'Agent 执行出错', en: 'Agent error' },
  agent_unavailable: { zh: 'Agent 不可用', en: 'Agent unavailable' },
  max_loops: { zh: '阶段回退次数用完', en: 'Stage loop limit reached' },
  merge_conflict: { zh: '合并冲突', en: 'Merge conflict' },
  target_dirty: { zh: '目标分支有未提交的改动', en: 'Uncommitted changes on the target branch' },
  setup_failed: { zh: '准备命令失败', en: 'Setup command failed' },
  workspace: { zh: '工作目录与记录不一致', en: 'Workspace does not match the record' },
  budget: { zh: '超出预算', en: 'Over budget' },
  discussion: { zh: '需求待讨论', en: 'Requirement under discussion' },
  untrusted_issue: {
    zh: 'issue 作者不是仓库成员，等你确认需求',
    en: 'Issue by a non-member: confirm the requirement',
  },
  environment: { zh: '运行环境缺少命令', en: 'Command missing from the environment' },
  // Not knowing the Run: a pull request on GitHub, a merge request on GitLab.
  pr_open: { zh: '等 PR/MR 合并', en: 'Waiting for the PR/MR to merge' },
  error: { zh: 'Master 内部错误', en: 'Master internal error' },
});

/**
 * Why a Run is blocked (`BLOCK_KIND`), naming the change request a Run waiting for one is waiting
 * for by the code host the Run goes with (`platform`, e.g. its issue's): 「等 PR 合并」 on GitHub,
 * 「等 MR 合并」 on GitLab. Without the platform, PR/MR names either.
 */
export function blockKindText(kind: BlockKind, platform?: HostPlatform): string {
  if (kind !== 'pr_open' || platform === undefined) return BLOCK_KIND[kind];
  const { short } = changeRequestTerms(platform);
  return t({ zh: `等 ${short} 合并`, en: `Waiting for the ${short} to merge` });
}

/**
 * Why a Run is blocked on the environment, naming the program that could not be found (the
 * block's `missing`): 「运行环境里找不到 npm」. For commands meant for a container of the repo's
 * image (`container`, the block's, read with `containerProblemKind` from an event), what kept
 * them from running there: 「本机找不到 docker」, 「镜像 node:24 用不了」, 「镜像 node:24 里找不到
 * npm」 (`image`, when known).
 */
export function missingCommandText(
  missing: string,
  container?: ContainerProblemKind,
  image?: string,
): string {
  switch (container) {
    case 'docker':
      return missing === 'docker'
        ? t({ zh: '本机找不到 docker', en: 'docker not found on this machine' })
        : t({
            zh: `本机找不到 docker（${missing}）`,
            en: `docker (${missing}) not found on this machine`,
          });
    case 'image':
      return t({ zh: `镜像 ${missing} 用不了`, en: `The image ${missing} cannot be run` });
    case 'program':
      return image
        ? t({
            zh: `镜像 ${image} 里找不到 ${missing}`,
            en: `${missing} not found in the image ${image}`,
          })
        : t({ zh: `镜像里找不到 ${missing}`, en: `${missing} not found in the image` });
    default:
      return t({
        zh: `运行环境里找不到 ${missing}`,
        en: `${missing} not found in the environment`,
      });
  }
}

/** The block's `container` read from an event's data (`missingCommandText`); else undefined. */
export function containerProblemKind(value: unknown): ContainerProblemKind | undefined {
  return value === 'docker' || value === 'image' || value === 'program' ? value : undefined;
}

/** The kinds of things a human is notified about. */
export type NoticeKind =
  | 'approval'
  | 'discussion'
  | 'blocked'
  | 'failed'
  | 'proposals'
  | 'iteration'
  | 'scout'
  | 'unreachable'
  | 'quota'
  | 'github'
  | 'pull'
  | 'target'
  | 'disk'
  | 'upgrade'
  | 'login';

/**
 * Every kind of notification, in the order the dashboard's guide lists them:
 * `label` is the notification's title, followed by 「：<detail>」 (": <detail>") when it
 * carries one (the block reason, the number of proposals); `when` says in what situation it is
 * sent. Both follow the language in use.
 */
export const NOTICE_KINDS: Record<NoticeKind, { label: string; when: string }> = localized<
  NoticeKind,
  { label: string; when: string }
>({
  approval: {
    zh: {
      label: '等待你审批',
      when: 'Run 走到需要人工审批的地方，例如合并前（看模板和 auto_merge 的设置）',
    },
    en: {
      label: 'Waiting for your approval',
      when: 'A Run reached a step that needs a human approval, e.g. before merging (see the template and auto_merge)',
    },
  },
  discussion: {
    zh: {
      label: '需求待讨论，等你回复',
      when: '需求评估对需求有疑问，或认为不该做，等你在 issue 上或 Run 详情页回复',
    },
    en: {
      label: 'Requirement under discussion, waiting for your reply',
      when: 'The requirement assessment has questions or thinks it should not be done, and waits for your reply on the issue or the Run page',
    },
  },
  blocked: {
    zh: {
      label: 'Run 卡住了',
      when: 'Run 停下来等你处理，标题后面写着原因，例如目标分支有未提交的改动、运行环境里找不到检查命令要用的程序（比如换 Node 版本后找不到 npm），或配置为等人时超出预算（on_budget_exceeded: pause）、返工次数用完仍未通过（on_exhausted: human）',
    },
    en: {
      label: 'Run is stuck',
      when: 'A Run stopped and waits for you, with the reason after the title, e.g. uncommitted changes on the target branch, a program the checks need missing from the environment (npm after switching Node versions, say), or, when set to wait for a human, over budget (on_budget_exceeded: pause) or still failing after all retries (on_exhausted: human)',
    },
  },
  failed: {
    zh: {
      label: 'Run 失败了',
      when: 'Run 没做完就结束了，例如返工次数用完仍未通过、阶段回退次数用完（on_exhausted: fail），Agent 出错且重试、换 Agent 都用完，超出预算（on_budget_exceeded: abort，默认），或通过 PR/MR 交付（GitHub 的 deliver: pr、GitLab 的 deliver: mr）时 PR/MR 没合并就被关掉；你自己终止的不通知',
    },
    en: {
      label: 'Run failed',
      when: 'A Run ended unfinished, e.g. still failing after all retries or past the stage loop limit (on_exhausted: fail), an agent error with every retry and agent used up, over budget (on_budget_exceeded: abort, the default), or its pull request or merge request closed unmerged when the repo delivers through them (deliver: pr on GitHub, deliver: mr on GitLab); Runs you cancel yourself are not notified',
    },
  },
  proposals: {
    zh: {
      label: '有提案等你决定',
      when: '侦察提出的提案里有不能自动采纳的（太大，或超出自动采纳的风险等级）',
    },
    en: {
      label: 'Proposals waiting for your decision',
      when: 'The scout proposed something that cannot be accepted automatically (too large, or above the auto-accept risk level)',
    },
  },
  iteration: {
    zh: {
      label: '迭代受阻',
      when: '迭代的一个子 issue 用完重做次数后以失败关闭，或者被人关成不做，又没有别的子 issue 替换它，依赖它的子 issue 开不了工，迭代停在「受阻」，标题后面写着仓库名。每次进入受阻通知一次；侦察下次会把它当作要先解决的问题，换个做法补一个子 issue 替换它',
    },
    en: {
      label: 'Iteration blocked',
      when: 'A sub-issue of an iteration was closed as failed after using up its attempts, or closed as not planned by a human, and nothing replaced it, so the sub-issues depending on it cannot start and the iteration is blocked, with the repo after the title. Notified once each time it gets blocked; the next scout takes it as a problem to solve first and adds a sub-issue that replaces it with another approach',
    },
  },
  scout: {
    zh: {
      label: '侦察连续失败',
      when: `一个仓库的侦察（自动或手动）连续失败 ${SCOUT_FAILURE_NOTIFY_AFTER} 次，例如 Agent 出错或超时、输出不符合约定、建临时工作目录失败，标题后面写着仓库名；额度用尽或限流、连不上 API、被 Master 停止的不算，也不打断计数。同一串连续失败只通知一次，有侦察正常结束后重新计数`,
    },
    en: {
      label: 'Scout keeps failing',
      when: `Scouts of a repo (automatic or by hand) failed ${SCOUT_FAILURE_NOTIFY_AFTER} times in a row, e.g. an agent error or timeout, output not in the agreed format, or no temporary working directory, with the repo after the title; scouts out of quota, rate-limited, unable to reach their agent's API or stopped by the Master neither count nor end the streak. Each streak is notified once; a scout that ends normally starts the count over`,
    },
  },
  unreachable: {
    zh: {
      label: 'Agent 连不上 API',
      when: `一个 Agent 连不上它的 API（网络或地区被拒、连不上、连接中断、服务过载）持续了 ${outageMinutes()} 分钟以上，标题后面写着 Agent 的名字，正文是报错原文的第一行和从什么时候开始。按 Agent 算，从它第一次连不上算起，Run 里的执行和侦察都算；这期间 Run 和侦察都原地等它恢复，不消耗重试和重做次数。它再拿到 API 的回应时，再通知一次「Agent 又连上了 API」，写明连不上了多久。每次故障只通知这一对，不到 ${outageMinutes()} 分钟就恢复的两条都不发`,
    },
    en: {
      label: 'Agent cannot reach its API',
      when: `An agent could not reach its API (the network or region refused, no connection, the connection dropped, the service overloaded) for over ${outageMinutes()} minutes, with the agent after the title, and the first line of the error and when it began in the body. Counted per agent from the first time it could not, its executions in Runs and its scouts alike; meanwhile Runs and scouts wait for it in place, using up no retry or attempt. Once its API answers again, "Agent reaches its API again" says how long it lasted. Each outage is notified only this pair of times, and one over within ${outageMinutes()} minutes not at all`,
    },
  },
  quota: {
    zh: {
      label: 'Agent 额度用尽，工作在等',
      when: `一个 Agent 额度用尽或被限流超过 ${quotaMinutes()} 分钟，而且有 Run 或自动侦察正因为它停下来原地等（没有别的 Agent 接手），标题写作「Agent <名字> 额度用尽，工作在等，预计 HH:mm 恢复」，正文写明从什么时候起用尽、有几个 Run 和侦察在等。按 Agent 算，Run 里的执行和侦察都算，从它第一次被限流算起；这期间 Run 和侦察都不消耗重试和重做次数。之后它有一次执行或侦察正常结束，再通知一次「Agent <名字> 额度已恢复」，写明用尽了多久。每次额度用尽只通知这一对；没有工作在等它，或不到 ${quotaMinutes()} 分钟就恢复的，两条都不发`,
    },
    en: {
      label: 'Agent out of quota, work waiting',
      when: `An agent has been out of quota or rate-limited for over ${quotaMinutes()} minutes while Runs or automatic scouts stopped to wait for it in place (no other agent took them over), titled "Agent <name> is out of quota and work is waiting; expected back at HH:mm", with since when and how many Runs and scouts wait in the body. Counted per agent from the first time it hit a limit, its executions in Runs and its scouts alike; meanwhile Runs and scouts use up no retry or attempt. Once one of its executions or scouts ends normally again, "Agent <name> has its quota back" says how long it lasted. Each time out of quota is notified only this pair of times, and not at all when no work waits for it or it is back within ${quotaMinutes()} minutes`,
    },
  },
  github: {
    zh: {
      label: 'GitHub 访问失败',
      when: '在 GitHub、GitLab 或 Gitea 上读写 issue、推送目标分支失败，GitLab、Gitea 的标题写作「GitLab 访问失败」「Gitea 访问失败」。同一串连续失败里，同一个错误只通知一次；有一轮访问全部成功后重新开始。本地提案池里设了 push: true 的仓库，拉取或推送它的 git 远端失败也通知，标题写作「远端仓库访问失败」，后面写着仓库名；同一个仓库连续失败只通知第一次，有一次成功后重新开始',
    },
    en: {
      label: 'GitHub access failed',
      when: 'Reading or writing issues, or pushing the target branch, failed on GitHub, GitLab or Gitea, titled "GitLab access failed" for GitLab and "Gitea access failed" for Gitea. Within a streak of failures each error is notified once; the streak ends, and errors are notified again, after a round in which every call to that host succeeds. For a repo of the local backlog with push: true, fetching from or pushing to its git remote failed, titled "Remote repository access failed" with the repo after it; only the first of the failures of a repo in a row is notified, until one succeeds',
    },
  },
  pull: {
    zh: {
      label: '没能拉取 GitHub 上的新提交',
      when: 'GitHub、GitLab 或 Gitea 上的目标分支有本地没有的提交，但 Master 没能把本地目标分支更新过去，标题后面写着仓库名（GitLab、Gitea 的标题写作「没能拉取 GitLab 上的新提交」「没能拉取 Gitea 上的新提交」）：两边已经分叉（各有对方没有的提交），Master 自动合并时有冲突或者合并后检查没通过，于是交给一个 Run，由编码 Agent 合并，评审并合并后自动推送，点开就是这个 Run；建不了 Run，或者这个 Run 被终止、失败了，就要你手动合并；合并前都不推送。或者检查要用的程序找不到；或者目标分支检出的工作目录里有未提交的改动。同一次分叉里，交给同一个 Run、要你手动合并、同一种原因都只通知一次。本地提案池里设了 push: true 的仓库，它的 git 远端上有本地没有的提交时也一样，标题写作「没能拉取远端仓库上的新提交」：目标分支检出的工作目录里有未提交的改动；或者两边已经分叉、Master 自动合并不了，同样交给 Run 合并，Run 合并后下一轮推送，没有 Run 能接手时要你手动合并后推送，合并前都不推送，次数和上面一样',
    },
    en: {
      label: 'Could not pull new commits from GitHub',
      when: 'The target branch on GitHub, GitLab or Gitea has commits the local one lacks, but the Master could not bring the local branch up to them, with the repo after the title (which names GitLab or Gitea for theirs): the two have diverged (each has commits the other lacks) and the Master\'s merge of the two conflicts or fails the checks, so a Run takes it over, whose coding agent merges them, pushed once the Run is reviewed and merged (a click opens the Run); when no Run can be created, or the Run is terminated or fails, you need to merge them; nothing is pushed until they are merged. Or a program the checks start is missing; or the target branch is checked out with uncommitted changes. Within a divergence, handing it to a Run, asking you to merge, and each reason are each notified once. The same goes for a repo of the local backlog with push: true whose git remote has commits the local branch lacks, titled "Could not pull new commits from the remote repository": the target branch is checked out with uncommitted changes; or the two have diverged and the Master\'s merge did not go through, so a Run merges them as well, pushed in the round after it has, and when no Run can take it you need to merge them and push. Nothing is pushed until they are merged, and the notices are counted as above',
    },
  },
  target: {
    zh: {
      label: '目标分支坏了',
      when: 'Run 的准备命令或检查命令失败后，Master 在 Run 出发的基线提交上另建干净的工作目录重跑，同样失败，说明目标分支本身就坏了，不是 Run 的改动弄坏的，标题后面写着仓库名，正文写明哪个提交、准备命令还是检查命令、哪条命令和输出里的一行；这个仓库的 Run 随后停下来等它修好。之后目标分支前进到这条命令又通过的提交上时，再通知一次「目标分支又好了」，写明坏了多久、几个等着的 Run 接着做。开了 watch_ci 的仓库，目标分支的提交在平台（GitHub、GitLab、Gitea）上的 CI 检查失败也算坏了，通知标题写「目标分支在 GitHub（或 GitLab、Gitea）上的 CI 没通过」，正文写明失败的检查和它们的链接，不是本机的命令；平台上的 CI 在更新的提交上通过时，通知「目标分支又好了」。坏了、修好每次各只通知一次：修好之前，同一个仓库又有别的命令在目标分支上失败，只记在「事件」页，不再通知。Master 还会为每次坏建一条修复需求（GitHub、GitLab、Gitea 上是 issue，本地提案池里是提案）交给 Agent 去修：仓库开了自动采纳、当天的自动花费也没用完时直接采纳，不另外通知；否则通知一次「修复目标分支的需求等你采纳」，标题后面写着仓库名，正文写明哪条命令在哪个提交上失败、需求在哪、怎么采纳。修复需求因为目标分支被别的方式修好而关掉时不另外通知',
    },
    en: {
      label: 'Target branch broken',
      when: 'A setup or verify command that failed in a Run failed as well when run again on the Run\'s base commit in a clean worktree, so the target branch is broken by itself and no Run\'s changes broke it, with the repo after the title, and the commit, whether a setup or a verify command, the command and a line of its output in the body; the repo\'s Runs then stop and wait for it to be fixed. Once the branch moves on to a commit the command passes on, "Target branch fixed" says how long it was broken and how many waiting Runs go on. For a repo with watch_ci, the CI checks of a commit of the target branch failing on the code host (GitHub, GitLab, Gitea) break it too, notified as "Target branch CI failed on GitHub" (or GitLab, Gitea) with the failed checks and their links in the body, no command of this machine, and "Target branch fixed" comes once that CI passes on a newer commit. Breaking and getting fixed are each notified once a time: other commands of the repo found failing on the target branch before it is fixed are only recorded on the Events page. The Master also files a requirement for an agent to fix each breakage (an issue on GitHub, GitLab or Gitea, a proposal in the local backlog): accepted at once without a notification when the repo\'s auto-accept is on and today\'s automatic spending is not used up; otherwise "Requirement to fix the target branch waits for you" is notified once, with the repo after the title, and which command fails on which commit, where the requirement is and how to accept it in the body. A requirement closed because the branch was fixed another way is not notified',
    },
  },
  disk: {
    zh: {
      label: '磁盘空间不足',
      when: `Master 写东西的一个磁盘（数据目录、它下面的 worktrees/ 和 tmp/、登记仓库所在的磁盘）剩余空间低于 ${sizeText(DISK_LOW_FREE_BYTES)}，标题后面写着是哪个路径所在的磁盘（home 目录在 webhook 里写成 ~），正文写明还剩多少、总共多少、下限多少，这个磁盘上还有哪些路径，说明 Master 已经开始清理它自己留下的东西，并提示你清理 docker 镜像、包管理器缓存这类 Master 管不到的东西，或者给磁盘扩容。剩余空间回到 ${sizeText(DISK_OK_FREE_BYTES)} 以上时（Master 的清理就够了的话，很快就会），再通知一次「磁盘空间恢复了」，写明偏低了多久。每个磁盘分开算，每次偏低只通知这一对；剩余空间在 ${sizeText(DISK_LOW_FREE_BYTES)} 和 ${sizeText(DISK_OK_FREE_BYTES)} 之间来回时不再通知`,
    },
    en: {
      label: 'Disk running out of room',
      when: `A disk the Master writes to (its data directory's, that of its worktrees/ and tmp/, a registered repo's) has less than ${sizeText(DISK_LOW_FREE_BYTES)} left, with the path whose disk it is after the title (the home directory written as ~ in the webhook), and how much is left of how much, the low mark, the other paths on the disk, that the Master has begun cleaning up what it leaves behind, and a hint to clean up what is beyond the Master, such as docker images and package managers' caches, or to enlarge the disk in the body. Once it has ${sizeText(DISK_OK_FREE_BYTES)} or more left again (soon, if the Master's cleanup is enough), "Disk has room again" says how long it was low. Counted per disk, each time low is notified only this pair of times; room going back and forth between ${sizeText(DISK_LOW_FREE_BYTES)} and ${sizeText(DISK_OK_FREE_BYTES)} is not notified again`,
    },
  },
  upgrade: {
    zh: {
      label: 'Master 自动升级失败',
      when: '升级失败并已回退到旧版本，或安装目录有未提交的改动、与 origin 分叉，需要你处理；因为找不到 node 或 npm 而失败的，同一个提交反复失败时只通知第一次',
    },
    en: {
      label: 'Master auto-upgrade failed',
      when: 'An upgrade failed and was rolled back, or the install directory has uncommitted changes or diverged from origin, and needs you; when no node or npm was found, only the first of repeated failures of a commit is notified',
    },
  },
  login: {
    zh: {
      label: '看板登录连续输错',
      when: `从本机以外的地方登录看板，或者脚本带着 Bearer 令牌调用 API，同一个来源地址连续 ${LOGIN_FAILURE_NOTIFY_AFTER} 次输错访问令牌，标题后面写着来源地址（经过反向代理时是代理转发来的地址）。每一串连续输错只通知一次，之后再输错也不再通知；这个地址登录成功后重新计数`,
    },
    en: {
      label: 'Dashboard logins keep failing',
      when: `A source address gave a wrong access token ${LOGIN_FAILURE_NOTIFY_AFTER} times in a row, logging in to the dashboard from elsewhere than this machine or calling the API with a bearer token from a script, with the address after the title (behind a reverse proxy, the one the proxy forwards for). Each streak is notified once, however many wrong tokens follow; a login of that address that succeeds starts the count over`,
    },
  },
});

export interface Notice {
  kind: NoticeKind;
  title: string;
  body: string;
  /** The Run it is about, if any (a click opens it). */
  runId: string | null;
  /**
   * What it is about otherwise: the Issues page, the Agents page, the Repos page, or nothing in
   * particular.
   */
  about: 'run' | 'issues' | 'agents' | 'repos' | 'master';
}

/**
 * The dashboard's page a notification leads to, as its hash route: the Run it is about, the
 * iteration's page for an event of an iteration that names it, the local proposal to fix a target
 * branch on the Issues page for the event that filed it, the Issues page, the Agents page, the
 * Repos page, or Home. A click on the browser's notification opens it, and the webhook's
 * notifications link to it (`dashboardLink`). The routes are the dashboard's
 * (web/src/lib/router.ts).
 */
export function noticePath(
  event: Pick<EventRow, 'type' | 'data'>,
  notice: Pick<Notice, 'runId' | 'about'>,
): string {
  if (notice.runId) return `#/runs/${encodeURIComponent(notice.runId)}`;
  const iterationId = event.data.iterationId;
  if (event.type.startsWith('iteration.') && typeof iterationId === 'string' && iterationId) {
    return `#/iterations/${encodeURIComponent(iterationId)}`;
  }
  const proposalId = event.data.proposalId;
  if (event.type === TARGET_REPAIR_FILED_EVENT && typeof proposalId === 'string' && proposalId) {
    return `#/issues/proposals/${encodeURIComponent(proposalId)}`;
  }
  switch (notice.about) {
    case 'issues':
      return '#/issues';
    case 'agents':
      return '#/agents';
    case 'repos':
      return '#/repos';
    default:
      return '#/';
  }
}

/**
 * The link to a page of the dashboard (`path`, a hash route as noticePath gives; default Home)
 * under the address people open it at (`master.dashboard_url`). The address keeps its path, as a
 * reverse proxy serving the dashboard under /ares1 has it, with a slash at its end (so no `//#/`);
 * a hash of its own (one copied from the browser's address bar) gives way to the page's.
 */
export function dashboardLink(dashboardUrl: string, path = '#/'): string {
  let url: URL;
  try {
    url = new URL(dashboardUrl);
  } catch {
    // The schema lets only valid addresses through.
    return `${dashboardUrl.replace(/\/+$/, '')}/${path}`;
  }
  url.hash = '';
  url.pathname = url.pathname.replace(/\/*$/, '/');
  return `${url.href}${path}`;
}

/** A label, then the detail if any. */
const withDetail = (label: string, detail?: string) =>
  detail ? `${label}${t({ zh: '：', en: ': ' })}${detail}` : label;

/** A notification's title: its kind's label, then the detail if any. */
const titleOf = (kind: NoticeKind, detail?: string) => withDetail(NOTICE_KINDS[kind].label, detail);

/**
 * Where the commits and calls of a `github.*` event or a scout's went: a code host as people know
 * it (the GitLab and Gitea bridges record their own with `platform: 'gitlab'` / `'gitea'`,
 * GitHub's go without), or the git remote a repo of the local backlog pulls from and pushes to
 * (`platform: 'git'`), by its name (`remoteName`, e.g. origin) when the event has it. Shared by the
 * notifications and the dashboard.
 */
export type EventHost =
  | { platform: 'github'; name: 'GitHub' }
  | { platform: 'gitlab'; name: 'GitLab' }
  | { platform: 'gitea'; name: 'Gitea' }
  | { platform: 'git'; remoteName: string | null };

/** The host of a `github.*` event or a scout's, from its data (`EventHost`). */
export function eventHost(data: Record<string, unknown>): EventHost {
  if (data.platform === 'git') return { platform: 'git', remoteName: text(data.remoteName) };
  if (data.platform === 'gitlab') return { platform: 'gitlab', name: 'GitLab' };
  if (data.platform === 'gitea') return { platform: 'gitea', name: 'Gitea' };
  return { platform: 'github', name: 'GitHub' };
}

/**
 * A git remote in Chinese, followed by `after`: 「远端仓库 origin 上的」, spaced off a Chinese word
 * that follows as a Latin name is; 「远端仓库上的」 without a name.
 */
export function zhRemote(remoteName: string | null, after = ''): string {
  if (!remoteName) return `远端仓库${after}`;
  const spaced = after !== '' && !/^[\p{P}\s]/u.test(after);
  return `远端仓库 ${remoteName}${spaced ? ' ' : ''}${after}`;
}

/** A git remote in English: "the remote origin"; "the remote repository" without a name. */
export function enRemote(remoteName: string | null): string {
  return remoteName ? `the remote ${remoteName}` : 'the remote repository';
}

/**
 * The host as a sentence names it, in the language in use: GitHub, GitLab, 「远端仓库 origin」 /
 * "the remote origin".
 */
export function hostName(host: EventHost): string {
  if (host.platform !== 'git') return host.name;
  return t({ zh: zhRemote(host.remoteName), en: enRemote(host.remoteName) });
}

/**
 * The host next to a commit of its own, beside the local one: GitHub, GitLab, the remote's name
 * (「远端」 / "remote" without one).
 */
export function hostShort(host: EventHost): string {
  if (host.platform !== 'git') return host.name;
  return host.remoteName ?? t({ zh: '远端', en: 'remote' });
}

/**
 * The title of a notification about a code host or a git remote (kind `github` or `pull`): its
 * kind's label, which names GitHub, naming the other code host instead for GitLab's and Gitea's
 * events and the remote repository for a git remote's. The kind stays the same either way.
 */
function hostTitleOf(kind: 'github' | 'pull', host: EventHost, detail?: string): string {
  if (host.platform === 'github') return titleOf(kind, detail);
  let label: string;
  if (host.platform === 'git') {
    label =
      kind === 'github'
        ? t({ zh: '远端仓库访问失败', en: 'Remote repository access failed' })
        : t({
            zh: '没能拉取远端仓库上的新提交',
            en: 'Could not pull new commits from the remote repository',
          });
  } else {
    const name = host.name;
    label =
      kind === 'github'
        ? t({ zh: `${name} 访问失败`, en: `${name} access failed` })
        : t({ zh: `没能拉取 ${name} 上的新提交`, en: `Could not pull new commits from ${name}` });
  }
  return withDetail(label, detail);
}

/** The first line of `text` without its surrounding blanks, cut to `max` characters with "…". */
export const firstLine = (text: string, max: number) => {
  const line = text.trim().split('\n')[0] ?? '';
  return line.length > max ? `${line.slice(0, max)}…` : line;
};

/** A non-empty string from event data, or null. */
const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/** How many of the conflicted files a text about a divergence names. */
const FILES_SHOWN = 5;

/**
 * Why a check to run on the Master's merge (`what`) could not, for the environment: it could not
 * find `missing` on this machine; or, meant for a container of the repo's image (`container`,
 * `image`), what kept it from running there.
 */
function missingCheckText(
  what: string,
  missing: string,
  container: ContainerProblemKind | undefined,
  image: string | null,
): string {
  const where = image ?? '?';
  switch (container) {
    case 'docker': {
      const docker = missing === 'docker' ? 'docker' : `docker（${missing}）`;
      const dockerEn = missing === 'docker' ? 'docker' : `docker (${missing})`;
      return t({
        zh: `自动合并后要运行的${what} 要在镜像 ${where} 的容器里执行，本机找不到 ${docker}`,
        en: `the ${what} to run on the Master's merge runs in a container of the image ${where}, and ${dockerEn} is not found on this machine`,
      });
    }
    case 'image':
      return t({
        zh: `自动合并后要运行的${what} 没能运行：docker 没能用镜像 ${missing} 运行容器（退出码 125）`,
        en: `the ${what} to run on the Master's merge did not run: docker could not run a container of the image ${missing} (exit code 125)`,
      });
    case 'program':
      return t({
        zh: `自动合并后要运行的${what} 在镜像 ${where} 里找不到 ${missing}`,
        en: `the ${what} to run on the Master's merge cannot find ${missing} in the image ${where}`,
      });
    default:
      return t({
        zh: `自动合并后要运行的${what} 在运行环境里找不到 ${missing}`,
        en: `the ${what} to run on the Master's merge cannot find ${missing}`,
      });
  }
}

/**
 * Why the Master could not merge the code host's commits into a diverged target branch by itself,
 * from the data of a github.diverged event: `conflict` (the merge conflicted in `files`), `failed`
 * (a check failed on the merge) or `environment` (a check could not find a program it starts, or
 * could not run in a container of the repo's image, tried again each round), with a clause that
 * says so, and for `environment`, `retry`: a sentence saying the next check merges once it is
 * fixed. null for an event without any, as recorded before the Master merged by itself. Shared by
 * the notification and the dashboard.
 */
export function divergedCause(
  data: Record<string, unknown>,
):
  | { kind: 'conflict' | 'failed'; text: string }
  | { kind: 'environment'; text: string; retry: string }
  | null {
  if (data.conflict === true) {
    const all = Array.isArray(data.files) ? data.files.filter((f) => typeof f === 'string') : [];
    const shown = join(all.slice(0, FILES_SHOWN));
    const more = all.length - FILES_SHOWN;
    const files =
      more > 0
        ? t({
            zh: `${shown} 等 ${all.length} 个文件`,
            en: `${shown} and ${more} more file${more === 1 ? '' : 's'}`,
          })
        : shown;
    return {
      kind: 'conflict',
      text: files
        ? t({ zh: `自动合并有冲突（${files}）`, en: `the Master's merge conflicts in ${files}` })
        : t({ zh: '自动合并有冲突', en: "the Master's merge conflicts" }),
    };
  }
  const failed = data.failed;
  if (typeof failed !== 'object' || failed === null) return null;
  const f = failed as Record<string, unknown>;
  const command = text(f.command) ?? '?';
  const setup = f.kind === 'setup';
  const what = setup
    ? t({ zh: `准备命令 \`${command}\``, en: `setup command \`${command}\`` })
    : t({ zh: `检查命令 \`${command}\``, en: `verify command \`${command}\`` });
  const missing = text(f.missing);
  if (missing) {
    return {
      kind: 'environment',
      text: missingCheckText(what, missing, containerProblemKind(f.container), text(f.image)),
      // An image docker cannot run is not installed but fixed: its name, the network, a login.
      retry:
        f.container === 'image'
          ? t({
              zh: '处理好后下一轮检查会自动再合并',
              en: 'Once that is fixed, the next check merges by itself',
            })
          : t({
              zh: '装好后下一轮检查会自动再合并',
              en: 'Once it is installed, the next check merges by itself',
            }),
    };
  }
  const why =
    f.timedOut === true
      ? t({ zh: '超时', en: 'timed out' })
      : typeof f.exitCode === 'number'
        ? t({ zh: `退出码 ${f.exitCode}`, en: `exit code ${f.exitCode}` })
        : null;
  const at = why ? t({ zh: `（${why}）`, en: ` (${why})` }) : '';
  return {
    kind: 'failed',
    text: t({
      zh: `自动合并后${what} 没通过${at}`,
      en: `the ${what} failed on the Master's merge${at}`,
    }),
  };
}

/** The target branch could not take the code host's new commits: titled with the repo. */
function pullNotice(event: EventRow, body: string): Notice {
  const repo = text(event.data.repo);
  return {
    kind: 'pull',
    title: hostTitleOf('pull', eventHost(event.data), repo ?? undefined),
    body,
    runId: null,
    about: 'issues',
  };
}

/** A positive whole number from event data, or null. */
const count = (v: unknown): number | null =>
  typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null;

/**
 * An iteration got blocked (`iteration.blocked`): which step held it up, failed after using up
 * its attempts or closed as not planned by a human, and what comes next. Titled with the repo.
 * One of the local backlog (`backlog: true`) is followed on the dashboard instead of on the
 * code host.
 */
function iterationBlockedNotice(event: EventRow): Notice {
  const d = event.data;
  if (d.backlog === true) return localIterationBlockedNotice(event);
  const issue = count(d.issue);
  const position = count(d.position);
  const child = count(d.child);
  const failed = d.reason === 'failed';
  const zhStep =
    position === null ? '一个子项' : `第 ${position} 步${child === null ? '' : `（#${child}）`}`;
  const enStep =
    position === null ? 'a step' : `step ${position}${child === null ? '' : ` (#${child})`}`;
  const zhIteration = issue === null ? '迭代' : `迭代 #${issue} `;
  const enIteration = issue === null ? 'the iteration' : `iteration #${issue}`;
  const what = failed
    ? t({
        zh: `${zhIteration}的${zhStep}用完重做次数后失败了`,
        en: `${capitalize(enStep)} of ${enIteration} failed after using up its attempts`,
      })
    : t({
        zh: `${zhIteration}的${zhStep}被人关成了不做`,
        en: `${capitalize(enStep)} of ${enIteration} was closed as not planned by a human`,
      });
  return {
    kind: 'iteration',
    title: titleOf('iteration', text(d.repo) ?? undefined),
    body: t({
      zh: `${what}，依赖它的子 issue 开不了工。侦察下次会换个做法补一个子 issue 替换它；也可以重新打开它、加上 ares1:ready 重做，或者关掉迭代 issue，不做剩下的`,
      en: `${what}, so the sub-issues depending on it cannot start. The next scout adds a sub-issue replacing it with another approach; you can also reopen it and add ares1:ready to redo it, or close the iteration issue to drop the rest`,
    }),
    runId: null,
    about: 'issues',
  };
}

/**
 * An iteration of the local backlog got blocked: the Runs of one of its steps failed until its
 * attempts were used up, or its Run was terminated or dropped by its assessment, and what comes
 * next, on the dashboard.
 */
function localIterationBlockedNotice(event: EventRow): Notice {
  const d = event.data;
  const position = count(d.position);
  const zhStep = position === null ? '一个子项' : `第 ${position} 步`;
  const enStep = position === null ? 'a step' : `step ${position}`;
  return {
    kind: 'iteration',
    title: titleOf('iteration', text(d.repo) ?? undefined),
    body: t({
      zh: `迭代的${zhStep}没有做成（Run 用完重做次数后仍然失败、被终止，或需求评估结论为不做），依赖它的子项开不了工。侦察下次会换个做法补一个子项替换它；也可以在看板上终止这个迭代，不做剩下的`,
      en: `${capitalize(enStep)} of the iteration was not done (its Runs failed until its attempts were used up, its Run was terminated, or its assessment dropped it), so the steps depending on it cannot start. The next scout adds a step replacing it with another approach; you can also cancel the iteration on the dashboard to drop the rest`,
    }),
    runId: null,
    about: 'issues',
  };
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

const pad = (n: number) => String(n).padStart(2, '0');

/** "2026-12-02 13:25", in the local time of whoever is notified; null for no valid time. */
function localTime(iso: string | null): string | null {
  const ms = iso === null ? Number.NaN : Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 「2 小时 21 分钟」 / "2 hours 21 minutes", in whole minutes, at least one. */
function outageSpan(ms: number): string {
  const total = Math.max(1, Math.round(ms / 60_000));
  const h = Math.floor(total / 60);
  const m = total % 60;
  const minutes = t({ zh: `${m} 分钟`, en: `${m} ${m === 1 ? 'minute' : 'minutes'}` });
  if (h === 0) return minutes;
  const hours = t({ zh: `${h} 小时`, en: `${h} ${h === 1 ? 'hour' : 'hours'}` });
  return m === 0 ? hours : `${hours} ${minutes}`;
}

/**
 * An agent's outage has lasted (`agent.unreachable`): since when it could not reach its API, and
 * the first line of the CLI's error. Titled with the agent.
 */
function agentUnreachableNotice(event: EventRow): Notice {
  const d = event.data;
  const since = localTime(text(d.since));
  const error = text(d.error);
  const head = since
    ? t({
        zh: `从 ${since} 起连不上它的 API`,
        en: `It has not reached its API since ${since}`,
      })
    : t({ zh: '连不上它的 API', en: 'It cannot reach its API' });
  const waits = t({
    zh: '，Run 和侦察都在原地等它恢复，不消耗重试和重做次数',
    en: '; Runs and scouts wait for it in place, using up no retry or attempt',
  });
  const said = error
    ? t({ zh: `。报错：${firstLine(error, 200)}`, en: `. The error: ${firstLine(error, 200)}` })
    : t({ zh: '。', en: '.' });
  return {
    kind: 'unreachable',
    title: titleOf('unreachable', text(d.agentId) ?? undefined),
    body: `${head}${waits}${said}`,
    runId: null,
    about: 'master',
  };
}

/**
 * An agent's outage a human was told of is over (`agent.reachable`): from when to when, and how
 * long it lasted. Titled with the agent, as the notice of its start.
 */
function agentReachableNotice(event: EventRow): Notice {
  const d = event.data;
  const sinceIso = text(d.since);
  const atIso = text(d.reachableAt) ?? event.ts;
  const since = localTime(sinceIso);
  const at = localTime(atIso);
  const agent = text(d.agentId);
  const label = t({ zh: 'Agent 又连上了 API', en: 'Agent reaches its API again' });
  const span =
    sinceIso && since && at ? outageSpan(Date.parse(atIso) - Date.parse(sinceIso)) : null;
  const lasted = span
    ? t({
        zh: `从 ${since} 到 ${at}，连不上了 ${span}`,
        en: `It could not reach its API from ${since} to ${at}, for ${span}`,
      })
    : t({ zh: '它的 API 又有回应了', en: 'Its API answers again' });
  return {
    kind: 'unreachable',
    title: withDetail(label, agent ?? undefined),
    body: t({
      zh: `${lasted}；等着它的 Run 和侦察接着做`,
      en: `${lasted}; the Runs and scouts waiting for it go on`,
    }),
    runId: null,
    about: 'master',
  };
}

/**
 * 「14:05」 on the day of `ref`, else 「12-08 14:05」, in the local time of whoever is notified;
 * null for no valid time.
 */
function clockTime(iso: string | null, ref: string): string | null {
  const ms = iso === null ? Number.NaN : Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  const d = new Date(ms);
  const r = new Date(ref);
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const sameDay =
    d.getFullYear() === r.getFullYear() &&
    d.getMonth() === r.getMonth() &&
    d.getDate() === r.getDate();
  return sameDay ? clock : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${clock}`;
}

/** A count read from an event's data: a whole number from 0 up, else 0. */
const countOf = (value: unknown): number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 0;

/**
 * 「有 2 个 Run、1 个侦察在等它」 / "2 Runs and 1 scout are waiting for it": a part that is 0 is
 * left out; work in general when both are.
 */
function quotaWaitingText(runs: number, scouts: number): string {
  const zh = [runs > 0 ? `${runs} 个 Run` : '', scouts > 0 ? `${scouts} 个侦察` : '']
    .filter(Boolean)
    .join('、');
  const en = [
    runs > 0 ? `${runs} ${runs === 1 ? 'Run' : 'Runs'}` : '',
    scouts > 0 ? `${scouts} ${scouts === 1 ? 'scout' : 'scouts'}` : '',
  ]
    .filter(Boolean)
    .join(' and ');
  if (!zh) return t({ zh: '有工作在等它', en: 'work is waiting for it' });
  return t({
    zh: `有 ${zh}在等它`,
    en: `${en} ${runs + scouts === 1 ? 'is' : 'are'} waiting for it`,
  });
}

/**
 * An agent has been out of quota long enough with work waiting for it (`agent.quota_exhausted`):
 * titled with the agent and when its quota is expected back, since when and how much work waits
 * in the body. Leads to the Agents page, which shows the agent's quota.
 */
function agentQuotaExhaustedNotice(event: EventRow): Notice {
  const d = event.data;
  const agent = text(d.agentId);
  const name = agent ? ` ${agent}` : '';
  const until = clockTime(text(d.until), event.ts);
  const title = until
    ? t({
        zh: `Agent${name} 额度用尽，工作在等，预计 ${until} 恢复`,
        en: `Agent${name} is out of quota and work is waiting; expected back at ${until}`,
      })
    : t({
        zh: `Agent${name} 额度用尽，工作在等`,
        en: `Agent${name} is out of quota and work is waiting`,
      });
  const since = localTime(text(d.since));
  const waiting = quotaWaitingText(countOf(d.waitingRuns), countOf(d.waitingScouts));
  const head = since
    ? t({
        zh: `从 ${since} 起额度用尽，${waiting}`,
        en: `It has been out of quota since ${since}, and ${waiting}`,
      })
    : t({ zh: `额度用尽，${waiting}`, en: `It is out of quota, and ${waiting}` });
  return {
    kind: 'quota',
    title,
    body: t({
      zh: `${head}，没有别的 Agent 接手。它们在原地等，不算出错，不消耗重试和重做次数，额度恢复后自动接着做`,
      en: `${head}, with no other agent to take over. They wait in place, which is no error and uses up no retry or attempt, and go on by themselves once the quota is back`,
    }),
    runId: null,
    about: 'agents',
  };
}

/**
 * The time out of quota a human was told of is over (`agent.quota_restored`): from when to when,
 * and how long it lasted. Titled with the agent, as the notice of its start.
 */
function agentQuotaRestoredNotice(event: EventRow): Notice {
  const d = event.data;
  const agent = text(d.agentId);
  const name = agent ? ` ${agent}` : '';
  const sinceIso = text(d.since);
  const atIso = text(d.restoredAt) ?? event.ts;
  const since = localTime(sinceIso);
  const at = localTime(atIso);
  const span =
    sinceIso && since && at ? outageSpan(Date.parse(atIso) - Date.parse(sinceIso)) : null;
  const lasted = span
    ? t({
        zh: `从 ${since} 到 ${at}，额度用尽了 ${span}`,
        en: `It was out of quota from ${since} to ${at}, for ${span}`,
      })
    : t({ zh: '它的额度又能用了', en: 'Its quota can be used again' });
  return {
    kind: 'quota',
    title: t({ zh: `Agent${name} 额度已恢复`, en: `Agent${name} has its quota back` }),
    body: t({
      zh: `${lasted}；等着它的 Run 和侦察接着做`,
      en: `${lasted}; the Runs and scouts waiting for it go on`,
    }),
    runId: null,
    about: 'agents',
  };
}

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
/** Terminal escape sequences (colors, cursor moves, OSC links) tools print even when piped. */
const ESCAPES = new RegExp(
  `${ESC}\\[[0-9;?]*[ -/]*[@-~]|${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|${ESC}`,
  'g',
);

/**
 * A line of command output that says what failed: an error or exception (`AssertionError: …`,
 * `error TS2345`), a failed test's mark (✗), npm's ERR!, a panic.
 */
const ERROR_LINE = /\w*(error|exception)\b|[×✗✘]|\bERR!|\bpanic\b/i;
/** A test runner's FAIL or FAILED, in capitals only: ` FAIL  test/a.test.ts > adds`. */
const FAIL_MARK = /\bFAIL(ED)?\b/;
/**
 * A line that only counts what failed, as a test runner's summary does (`Test Files  1 failed
 * (1)`): quoted when no line says what failed.
 */
const FAILED_COUNT = /\bfail(ed|ures?)?\b/i;

/**
 * The line of a command's output a notification quotes: the last that says what failed (an
 * error, a failed test, `ERROR_LINE`, `FAIL_MARK`), else the last that counts failures
 * (`FAILED_COUNT`), which a summary after the failures would otherwise be, else the last with
 * anything in it; without terminal escapes, cut to `max` characters with "…". '' for no such
 * line.
 */
function tellingLine(output: string, max: number): string {
  const lines = output
    .split('\n')
    .map((line) => line.replace(ESCAPES, '').trim())
    .filter((line) => line && line !== '…');
  const line =
    lines.findLast((l) => ERROR_LINE.test(l) || FAIL_MARK.test(l)) ??
    lines.findLast((l) => FAILED_COUNT.test(l)) ??
    lines.at(-1) ??
    '';
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

/** A commit as the notifications of a target branch name it, as the Repos page does. */
const shortCommit = (sha: string) => sha.slice(0, 8);

/**
 * 「准备命令」 / "setup command", 「检查命令」 / "verify command", 「平台上的 CI 检查」 / "CI checks
 * on the code host"; another, 「命令」 / "command".
 */
function targetPhaseText(phase: unknown): string {
  switch (phase) {
    case 'setup':
      return t({ zh: '准备命令', en: 'setup command' });
    case 'verify':
      return t({ zh: '检查命令', en: 'verify command' });
    case 'ci':
      return t({ zh: '平台上的 CI 检查', en: 'CI checks on the code host' });
    default:
      return t({ zh: '命令', en: 'command' });
  }
}

/**
 * The code host the CI of a target branch broken in phase ci ran on, as the events of that time
 * broken record it (`platform`): GitHub, GitLab, Gitea; null for an event that does not say
 * (recorded before it was kept).
 */
export function targetCiHost(platform: unknown): 'GitHub' | 'GitLab' | 'Gitea' | null {
  if (platform === 'github') return 'GitHub';
  if (platform === 'gitlab') return 'GitLab';
  return platform === 'gitea' ? 'Gitea' : null;
}

/**
 * That CI by where it ran, as a sentence names it: 「GitHub 上的 CI」 / "the CI on GitHub",
 * 「GitLab 上的 CI」; 「平台上的 CI」 / "the CI on the code host" for an event that does not say.
 * After a Chinese word, spaced off it with `zhAfter`. Shared by the notifications and the
 * dashboard, so that both name the platform rather than a command run on this machine.
 */
export function targetCiName(platform: unknown): string {
  const host = targetCiHost(platform);
  return host
    ? t({ zh: `${host} 上的 CI`, en: `the CI on ${host}` })
    : t({ zh: '平台上的 CI', en: 'the CI on the code host' });
}

/** How many failed checks' links a notification lists; the Repos page shows every one. */
const NOTICE_CHECK_LINKS = 5;

/**
 * The sentence of a notification that links the failed checks a target branch broke by in phase
 * ci (`checks`, masked when recorded): those with a link fit to open (`ciCheckLink`), the first
 * `NOTICE_CHECK_LINKS`, each as 「build（https://…）」, then how many more there are; '' for none
 * (an event recorded before the checks were kept, or checks without links). Ends with its stop.
 */
function ciLinksSentence(platform: unknown, checks: readonly TargetCiCheck[] | undefined): string {
  const linked = (checks ?? []).flatMap((c) => {
    const link = ciCheckLink(c.url);
    return link ? [{ name: c.name, link }] : [];
  });
  if (linked.length === 0) return '';
  const shown = linked.slice(0, NOTICE_CHECK_LINKS);
  const rest = linked.length - shown.length;
  const list = join(
    shown.map((c) => t({ zh: `${c.name}（${c.link}）`, en: `${c.name} (${c.link})` })),
  );
  const more = rest > 0 ? t({ zh: `，还有 ${rest} 个`, en: `, and ${rest} more` }) : '';
  const host = targetCiHost(platform);
  return t({
    zh: `去${host ? ` ${host} ` : '平台'}上看失败的检查：${list}${more}。`,
    en: `See the failed checks on ${host ?? 'the code host'}: ${list}${more}.`,
  });
}

/**
 * The first sentence of a notification of a target branch broken in phase ci: which repo's, on
 * which platform its CI failed, which checks (`names`, joined as recorded) and on which commit.
 * 「demo 的目标分支在 GitHub 上的 CI 没通过：build、test（提交 abc12345）。」
 */
function ciFailedSentence(
  repo: string | null,
  platform: unknown,
  names: string | null,
  commit: string | null,
): string {
  const ci = targetCiName(platform);
  const which = names ? t({ zh: `：${names}`, en: `: ${names}` }) : '';
  const on = commit
    ? t({ zh: `（提交 ${shortCommit(commit)}）`, en: ` (commit ${shortCommit(commit)})` })
    : '';
  return t({
    zh: `${repo ? `${repo} 的目标分支` : '目标分支'}在${zhAfter(ci)} 没通过${which}${on}。`,
    en: `${capitalize(ci)} failed for ${repo ? `the target branch of ${repo}` : 'the target branch'}${which}${on}.`,
  });
}

/** Sentences of a notification, each ending with its stop, run together as the language writes. */
const sentences = (...parts: string[]) =>
  parts.filter((p) => p !== '').join(t({ zh: '', en: ' ' }));

/**
 * A repo's target branch was found broken by itself (`repo.target_broken`, the first of a time
 * broken): on which commit, by which command of which phase, and a line of its output (masked
 * when the event was recorded). For phase ci, titled and opened as its CI failing on the
 * platform (GitHub, GitLab or Gitea, when the event says), with the failed checks and their
 * links, and that it is fixed once that CI passes on a newer commit: no command to run on this
 * machine.
 * Titled with the repo; leads to the Repos page, which says whether it is broken still and shows
 * the end of the output.
 */
function targetBrokenNotice(event: EventRow): Notice {
  const d = event.data;
  const repo = text(d.repo);
  const commit = text(d.commit);
  const command = text(d.command);
  const phase = targetPhaseText(d.phase);
  const on = commit
    ? t({ zh: `在提交 ${shortCommit(commit)} 上`, en: ` on commit ${shortCommit(commit)}` })
    : '';
  const branch = repo
    ? t({ zh: `${repo} 的目标分支`, en: `The target branch of ${repo}` })
    : t({ zh: '目标分支', en: 'The target branch' });
  if (d.phase === 'ci') {
    // The checks ran on the code host, and its CI tells when the branch is fixed.
    const ci = targetCiName(d.platform);
    const host = targetCiHost(d.platform);
    const rest = t({
      zh: `修好之前，这个仓库的 Run 停下来等它修好，不算失败，也不消耗重做次数。Master 会建一条修复需求交给 Agent 去修，它的 Run 不用等，排在最前。${ci} 在目标分支更新的提交上通过后，Master 再通知你，等着的 Run 随后自动接着做。`,
      en: `Until it is fixed, the repo's Runs stop and wait for it, neither failing nor using up their redos. The Master files a requirement for an agent to fix it, whose Run waits for nothing and goes first. Once ${ci} passes on a newer commit of the branch, the Master tells you, and the waiting Runs then go on by themselves.`,
    });
    return {
      kind: 'target',
      title: withDetail(
        t({
          zh: `目标分支在${zhAfter(ci)} 没通过`,
          en: `Target branch CI failed on ${host ?? 'the code host'}`,
        }),
        repo ?? undefined,
      ),
      body: sentences(
        ciFailedSentence(repo, d.platform, command, commit),
        ciLinksSentence(d.platform, targetCiDetailsData(d).checks),
        rest,
      ),
      runId: null,
      about: 'repos',
    };
  }
  // Spaced off the Chinese word that follows when it ends with the command.
  const zhWhat = command ? `${phase} \`${command}\` ` : `一条${phase}`;
  const enWhat = command ? `the ${phase} \`${command}\`` : `a ${phase}`;
  const line = tellingLine(text(d.outputTail) ?? '', 200);
  const said = line ? t({ zh: `输出里写着：${line}`, en: ` Its output says: ${line}` }) : '';
  return {
    kind: 'target',
    title: titleOf('target', repo ?? undefined),
    body: t({
      zh: `${branch}${on}本身就坏了：${zhWhat}在干净的工作目录里重跑也失败，不是 Run 的改动弄坏的。修好之前，这个仓库的 Run 停下来等它修好，不算失败，也不消耗重做次数。Master 会建一条修复需求交给 Agent 去修，它的 Run 不用等，排在最前。目标分支前进后，Master 会在新提交上再跑这条命令，通过了再通知你，等着的 Run 随后自动接着做。${said}`,
      en: `${branch} is broken by itself${on}: ${enWhat} fails as well when run again in a clean worktree, so no Run's changes broke it. Until it is fixed, the repo's Runs stop and wait for it, neither failing nor using up their redos. The Master files a requirement for an agent to fix it, whose Run waits for nothing and goes first. Once the branch moves on, the Master runs the command again on the new commit and tells you when it passes, and the waiting Runs then go on by themselves.${said}`,
    }),
    runId: null,
    about: 'repos',
  };
}

/**
 * The Master filed a requirement to fix a repo's target branch that waits for a human to accept it
 * (`repo.target_repair_filed` with `auto: false`: the repo's auto-accept is off, or the day's
 * automatic spending was used up): titled as such with the repo; the body says which command
 * failed on which commit, where the requirement is (the issue's number and link, or the local
 * proposal) and how to accept it. Broken in phase ci, the body opens with its CI failing on the
 * platform (GitHub, GitLab or Gitea, when the event says), the failed checks and their links.
 * Leads to the Issues page, at the proposal for a local one (`noticePath`).
 */
function targetRepairFiledNotice(filed: TargetRepairFiledEventData): Notice {
  const title = withDetail(
    t({
      zh: '修复目标分支的需求等你采纳',
      en: 'Requirement to fix the target branch waits for you',
    }),
    filed.repo,
  );
  // The code host of an issue; only an issue's text names it, never a local proposal's.
  const host = changeRequestTerms(filed.source === 'backlog' ? undefined : filed.source).host;
  const then = t({
    zh: '采纳后它的 Run 排在这个仓库其他 Run 前面，修好后等着的 Run 接着做',
    en: "Once accepted, its Run goes before the repo's other Runs, and the waiting Runs go on once it is fixed",
  });
  if (filed.phase === 'ci') {
    const where = filed.issue
      ? t({
          zh: `Master 在 ${host} 上开了修复它的 issue #${filed.issue.number}（${filed.issue.url}）。这个仓库没开自动采纳，或者当天的自动花费用完了，所以要你采纳：给它加上 ares1:ready 标签。`,
          en: `The Master opened issue #${filed.issue.number} on ${host} to fix it (${filed.issue.url}). The repo's auto-accept is off, or today's automatic spending was used up, so it waits for you: label it ares1:ready to accept it.`,
        })
      : t({
          zh: 'Master 在本地提案池里建了修复它的提案。这个仓库没开自动采纳，或者当天的自动花费用完了，所以要你在看板「需求」页采纳它。',
          en: "The Master filed a local proposal to fix it. The repo's auto-accept is off, or today's automatic spending was used up, so it waits for you to accept it on the dashboard's Issues page.",
        });
    return {
      kind: 'target',
      title,
      body: sentences(
        ciFailedSentence(filed.repo, filed.platform, filed.command, filed.commit),
        ciLinksSentence(filed.platform, filed.checks),
        where,
        then,
      ),
      runId: null,
      about: 'issues',
    };
  }
  const phase = targetPhaseText(filed.phase);
  const sha = shortCommit(filed.commit);
  const failing = t({
    zh: `${phase} \`${filed.command}\` 失败`,
    en: `the ${phase} \`${filed.command}\` fails`,
  });
  const broken = t({
    zh: `${filed.repo} 的目标分支在提交 ${sha} 上本身就坏了（${failing}）`,
    en: `The target branch of ${filed.repo} is broken by itself on commit ${sha} (${failing})`,
  });
  const where = filed.issue
    ? t({
        zh: `，Master 在 ${host} 上开了修复它的 issue #${filed.issue.number}（${filed.issue.url}）。这个仓库没开自动采纳，或者当天的自动花费用完了，所以要你采纳：给它加上 ares1:ready 标签`,
        en: `, so the Master opened issue #${filed.issue.number} on ${host} to fix it (${filed.issue.url}). The repo's auto-accept is off, or today's automatic spending was used up, so it waits for you: label it ares1:ready to accept it`,
      })
    : t({
        zh: '，Master 在本地提案池里建了修复它的提案。这个仓库没开自动采纳，或者当天的自动花费用完了，所以要你在看板「需求」页采纳它',
        en: ", so the Master filed a local proposal to fix it. The repo's auto-accept is off, or today's automatic spending was used up, so it waits for you to accept it on the dashboard's Issues page",
      });
  return {
    kind: 'target',
    title,
    body: `${broken}${where}${t({ zh: '。', en: '. ' })}${then}`,
    runId: null,
    about: 'issues',
  };
}

/**
 * What becomes of the Runs that waited for a target branch to be fixed, by how many were waiting
 * when it was (`waiting` of `repo.target_fixed`; not a count on events recorded before Runs were
 * counted): a clause that follows the command passing again.
 */
function targetWaitersText(waiting: unknown): string {
  if (typeof waiting !== 'number' || !Number.isInteger(waiting) || waiting < 0) {
    return t({
      zh: '，等着它修好的 Run 自动接着做',
      en: ', and the Runs that waited for the fix go on by themselves',
    });
  }
  if (waiting === 0) {
    return t({ zh: '，没有 Run 在等它修好', en: ', and no Run was waiting for the fix' });
  }
  return t({
    zh: `，等着它修好的 ${waiting} 个 Run 自动接着做`,
    en:
      waiting === 1
        ? ', and the Run that waited for the fix goes on by itself'
        : `, and the ${waiting} Runs that waited for the fix go on by themselves`,
  });
}

/**
 * A repo's target branch broken by itself was found fixed (`repo.target_fixed`): on which commit
 * the command passes again (or, broken in phase ci, the CI on the platform passes: GitHub, GitLab
 * or Gitea when the event says), from when to when it was broken, how long, and how many Runs that
 * waited for it go on. Titled with the repo, as the notice of its breaking.
 */
function targetFixedNotice(event: EventRow): Notice {
  const d = event.data;
  const repo = text(d.repo);
  const commit = text(d.commit);
  const sinceIso = text(d.brokenAt);
  const since = localTime(sinceIso);
  const at = localTime(event.ts);
  const sha = commit ? shortCommit(commit) : null;
  const zhOn = sha ? `在新提交 ${sha} 上` : '在新提交上';
  const enOn = sha ? `on its new commit ${sha}` : 'on a new commit';
  // Broken by the CI on the code host: that CI passing tells it fixed, not a command run here.
  const passed =
    d.phase === 'ci'
      ? t({
          zh: `${targetCiName(d.platform)} ${zhOn}通过了`,
          en: `${targetCiName(d.platform)} passes ${enOn}`,
        })
      : t({
          zh: `${zhOn}，弄坏它的那条命令又通过了`,
          en: `the command that broke it passes again ${enOn}`,
        });
  const passes = `${passed}${targetWaitersText(d.waiting)}`;
  const span =
    sinceIso && since && at ? outageSpan(Date.parse(event.ts) - Date.parse(sinceIso)) : null;
  const body = span
    ? t({
        zh: `从 ${since} 到 ${at}，目标分支坏了 ${span}；${passes}`,
        en: `It was broken from ${since} to ${at}, for ${span}; ${passes}`,
      })
    : capitalize(passes);
  return {
    kind: 'target',
    title: withDetail(t({ zh: '目标分支又好了', en: 'Target branch fixed' }), repo ?? undefined),
    body,
    runId: null,
    about: 'repos',
  };
}

/**
 * How many Runs wait for room on a low disk (`waitingRuns` of `master.disk_low`), as a sentence;
 * '' for an event that does not carry it, as none does: the queued Runs start waiting for room (each
 * records its `run.waiting_disk`) only once the disk is recorded low.
 */
function diskWaitingSentence(waiting: number | undefined): string {
  if (waiting === undefined) return '';
  if (waiting === 0) {
    return t({ zh: '没有 Run 在等它腾出空间。', en: 'No Run is waiting for room on it.' });
  }
  return t({
    zh: `有 ${waiting} 个 Run 在等它腾出空间。`,
    en:
      waiting === 1
        ? '1 Run is waiting for room on it.'
        : `${waiting} Runs are waiting for room on it.`,
  });
}

/**
 * How much room a cleanup by the Master freed on a low disk (`freedBytes` of `master.disk_low`),
 * as a sentence. An event that does not carry it, as none does while the Master cleans up only
 * right after recording the disk low, says the cleanup has begun instead.
 */
function diskFreedSentence(freed: number | undefined): string {
  if (freed === undefined) {
    return t({
      zh: 'Master 已经开始清理它自己留下的东西（遗留的工作目录和临时目录、原始日志）。',
      en: 'The Master has begun cleaning up what it leaves behind (leftover working and temporary directories, raw logs).',
    });
  }
  if (freed === 0) {
    return t({
      zh: 'Master 清理了自己的东西，没腾出空间。',
      en: 'The Master cleaned up what is its own and freed no room.',
    });
  }
  return t({
    zh: `Master 清理自己的东西已经腾出 ${sizeText(freed)}，还不够。`,
    en: `The Master freed ${sizeText(freed)} cleaning up what is its own, which is not enough.`,
  });
}

/**
 * A disk the Master writes to was found low on room (`master.disk_low`, once each time low): which
 * disk (the path it is known by, `key`, and the other paths the Master checks on it), how much is
 * left of how much, the low mark and the mark it is fine again from, how many Runs wait for room
 * when the event says, what a cleanup by the Master freed when it says, else that the Master's
 * cleanup at once has begun, and what a human can do that the Master cannot: docker images,
 * package managers' caches, a larger disk. Titled with the path;
 * the webhook writes the home directory in it as ~ (`redactForGitHub`). Leads to Home, which shows
 * the low disks at its top.
 */
function diskLowNotice(event: EventRow): Notice {
  const disk = diskEventData(event.data);
  const key = disk?.key ?? text(event.data.key);
  const head = disk
    ? t({
        zh: `${disk.key} 所在的磁盘只剩 ${sizeText(disk.freeBytes)}（共 ${sizeText(disk.totalBytes)}），低于下限 ${sizeText(disk.lowBytes)}，回到 ${sizeText(disk.okBytes)} 以上才算恢复。`,
        en: `The disk of ${disk.key} has only ${sizeText(disk.freeBytes)} left of ${sizeText(disk.totalBytes)}, below the low mark of ${sizeText(disk.lowBytes)}; it counts as fine again from ${sizeText(disk.okBytes)} up.`,
      })
    : key
      ? t({ zh: `${key} 所在的磁盘空间不足。`, en: `The disk of ${key} is running out of room.` })
      : t({ zh: '有磁盘空间不足。', en: 'A disk is running out of room.' });
  const others = disk?.paths.filter((p) => p !== disk.key) ?? [];
  const also =
    others.length > 0
      ? t({
          zh: `这个磁盘上还有：${join(others)}。`,
          en: `Also on this disk: ${join(others)}.`,
        })
      : '';
  const advice = t({
    zh: '磁盘写满后，Run 建工作目录、安装依赖、构建和写日志都会失败。docker 镜像、包管理器缓存这类东西 Master 管不到，要你清理：比如不用的 docker 镜像和容器（docker system df 看占了多少），npm、pnpm、pip、Cargo 等包管理器的缓存，构建缓存和不用的大文件；或者给磁盘扩容。空间恢复后 Master 再通知你。',
    en: "Once it is full, Runs fail to make their working directories, install, build and write logs. Docker images, package managers' caches and the like are beyond the Master, so free up room yourself: unused docker images and containers (docker system df shows how much they take), the caches of npm, pnpm, pip, Cargo and other package managers, build caches and big files no longer needed; or enlarge the disk. The Master tells you again once it has room enough.",
  });
  return {
    kind: 'disk',
    title: titleOf('disk', key ?? undefined),
    body: sentences(
      head,
      also,
      diskWaitingSentence(disk?.waitingRuns),
      diskFreedSentence(disk?.freedBytes),
      advice,
    ),
    runId: null,
    about: 'master',
  };
}

/**
 * A low disk has room enough again (`master.disk_ok`): from when to when it was low and how long
 * (its `lowSince`; an event recorded before it was kept says only how much it has now), and how
 * much is left of how much. Titled with the path, as the notice of its being low.
 */
function diskOkNotice(event: EventRow): Notice {
  const disk = diskEventData(event.data);
  const key = disk?.key ?? text(event.data.key);
  const title = withDetail(
    t({ zh: '磁盘空间恢复了', en: 'Disk has room again' }),
    key ?? undefined,
  );
  if (!disk) {
    return {
      kind: 'disk',
      title,
      body: key
        ? t({ zh: `${key} 所在的磁盘不再偏低。`, en: `The disk of ${key} is no longer low.` })
        : t({ zh: '偏低的磁盘空间恢复了。', en: 'A disk that was low has room enough again.' }),
      runId: null,
      about: 'master',
    };
  }
  const since = localTime(disk.lowSince ?? null);
  const at = localTime(event.ts);
  const span =
    disk.lowSince && since && at
      ? outageSpan(Date.parse(event.ts) - Date.parse(disk.lowSince))
      : null;
  const free = sizeText(disk.freeBytes);
  const total = sizeText(disk.totalBytes);
  const ok = sizeText(disk.okBytes);
  const body = span
    ? t({
        zh: `从 ${since} 到 ${at}，${disk.key} 所在的磁盘空间偏低了 ${span}；现在剩 ${free}（共 ${total}），回到了 ${ok} 以上。`,
        en: `The disk of ${disk.key} was low on room from ${since} to ${at}, for ${span}; it now has ${free} left of ${total}, ${ok} or more.`,
      })
    : t({
        zh: `${disk.key} 所在的磁盘现在剩 ${free}（共 ${total}），回到了 ${ok} 以上，不再偏低。`,
        en: `The disk of ${disk.key} now has ${free} left of ${total}, ${ok} or more, and is no longer low.`,
      });
  return { kind: 'disk', title, body, runId: null, about: 'master' };
}

/**
 * A source address gave its `LOGIN_FAILURE_NOTIFY_AFTER`-th wrong access token in a row
 * (`api.login_failed`): titled with the address, and what to do if it was not the human. Never
 * the token given, which the event does not carry either.
 */
function loginFailedNotice(event: EventRow): Notice {
  const address = text(event.data.address);
  const who = address
    ? t({ zh: `来源地址 ${address} `, en: `The source address ${address}` })
    : t({ zh: '同一个来源地址', en: 'A source address' });
  return {
    kind: 'login',
    title: titleOf('login', address ?? undefined),
    body: t({
      zh: `${who}连续 ${LOGIN_FAILURE_NOTIFY_AFTER} 次输错访问令牌，之后每输错一次，要等的时间都会翻倍。如果不是你自己，在 Master 所在的机器上调用 POST /api/session/rotate 换一个令牌，旧令牌和所有登录随之失效`,
      en: `${who} gave a wrong access token ${LOGIN_FAILURE_NOTIFY_AFTER} times in a row; each further wrong one doubles its wait before it may try again. If it was not you, get a new token with POST /api/session/rotate on the Master's machine: the old token and every login end with it`,
    }),
    runId: null,
    about: 'master',
  };
}

/** Where to decide the proposals a scout left for a human, on the code host its issues are on. */
function proposalsOnHostText(host: string): string {
  return t({
    zh: `这些提案不能自动采纳（太大或超出自动采纳的风险），去 ${host} 上采纳或关闭`,
    en: `These proposals cannot be accepted automatically (too large or above the auto-accept risk); accept or close them on ${host}`,
  });
}

/**
 * The notification for an event, or null when nobody has to act. Only things that wait for a
 * human: approvals, stuck or failed Runs, proposals the Master may not accept by itself, an
 * iteration blocked by a step that failed or was dropped, failures of the Master's own
 * automation (GitHub, GitLab or Gitea, a git remote of the local backlog, upgrades, a scout that keeps
 * failing), an agent that has not reached its API for long (and once more when it does again),
 * an agent out of quota for long with work waiting for it (and once more when it is back),
 * a target branch that cannot take the new commits on its code host or git remote by itself, a
 * target branch broken by itself (and once more when it is fixed), the requirement to fix it
 * when it waits for a human to accept it, a disk low on room, which only a human can free up
 * (and once more when it has room again), and a source address that keeps giving wrong access
 * tokens.
 * Finished Runs are not announced.
 */
export function noticeFor(event: EventRow, goal: string | undefined): Notice | null {
  const runId = event.runId;
  const run = (kind: NoticeKind, detail?: string): Notice | null => {
    if (!runId) return null;
    const title = titleOf(kind, detail);
    return { kind, title, body: goal ? firstLine(goal, 120) : runId, runId, about: 'run' };
  };
  switch (event.type) {
    case 'approval.requested':
      return run('approval');
    case 'run.blocked':
      // Questions about the requirement are a conversation, not a breakdown.
      if (event.data.kind === 'discussion') return run('discussion');
      // An open pull request is how deliver: pr goes (a merge request, deliver: mr on GitLab), not
      // a breakdown; the code host tells its reviewers.
      if (event.data.kind === 'pr_open') return null;
      if (event.data.kind === 'environment' && typeof event.data.missing === 'string') {
        const { container, image } = event.data;
        return run(
          'blocked',
          missingCommandText(
            event.data.missing,
            containerProblemKind(container),
            typeof image === 'string' ? image : undefined,
          ),
        );
      }
      return run('blocked', BLOCK_KIND[event.data.kind as BlockKind]);
    case 'run.status':
      return event.data.status === 'failed' ? run('failed') : null;
    case 'scout.completed': {
      const pending = Number(event.data.pending ?? 0);
      if (pending === 0) return null;
      return {
        kind: 'proposals',
        title: titleOf('proposals', t({ zh: `${pending} 条`, en: String(pending) })),
        // A repo of the local backlog has its proposals in the Master; a repo of gitlab.repos or
        // gitea.repos has them on GitLab or Gitea (`platform`), the others on GitHub.
        body:
          event.data.backlog === true
            ? t({
                zh: '这些提案没有自动采纳（太大、超出自动采纳的风险，或今天的自动采纳额度用完了），去看板的需求页上采纳或拒绝',
                en: "These proposals were not accepted automatically (too large, above the auto-accept risk, or past today's auto-accept limit); accept or reject them on the dashboard's Issues page",
              })
            : proposalsOnHostText(hostName(eventHost(event.data))),
        runId: null,
        about: 'issues',
      };
    }
    case 'iteration.blocked':
      return iterationBlockedNotice(event);
    case 'proposal.created':
    case 'proposal.edited':
    case 'proposal.auto_accepted':
    case 'proposal.accepted':
    case 'proposal.rejected':
    case 'proposal.restarted':
      // A requirement a human wrote or edited, or a local proposal decided, by auto-accept or by
      // a human on the dashboard (accepting, rejecting or starting a failed one over): nobody has
      // to act on it that does not know already. Those left for a human were told once, when the
      // scout that filed them ended.
      return null;
    case 'proposal.redo_scheduled':
    case 'proposal.redone':
    case 'proposal.failed':
      // What follows a failed Run of a local proposal: the failure itself was told (run.status).
      return null;
    case 'scout.failed':
      // A single failure only backs off; told once, when the failures in a row reach the
      // threshold. Events from before the streak was recorded have none and are not told.
      if (event.data.streak !== SCOUT_FAILURE_NOTIFY_AFTER) return null;
      return {
        kind: 'scout',
        title: titleOf('scout', String(event.data.repo ?? '')),
        body: firstLine(String(event.data.message ?? ''), 200),
        runId: null,
        about: 'issues',
      };
    case 'agent.unreachable':
      // Recorded once per outage, once it has lasted (see outageEventDue).
      return agentUnreachableNotice(event);
    case 'agent.reachable':
      // Recorded only for an outage that was told, once it is over.
      return agentReachableNotice(event);
    case 'agent.quota_exhausted':
      // Recorded once per time out of quota, once it has lasted with work waiting for it (see
      // quotaEventDue).
      return agentQuotaExhaustedNotice(event);
    case 'agent.quota_restored':
      // Recorded only for a time out of quota that was told, once it is over.
      return agentQuotaRestoredNotice(event);
    case 'github.error': {
      // A git remote failing again in a row (the bridges' own errors never say so): told the
      // first time.
      if (event.data.repeated === true) return null;
      const host = eventHost(event.data);
      // A git remote is a repo's own: its title names the repo.
      const repo = host.platform === 'git' ? text(event.data.repo) : null;
      return {
        kind: 'github',
        title: hostTitleOf('github', host, repo ?? undefined),
        body: firstLine(String(event.data.message ?? ''), 200),
        runId: null,
        about: 'issues',
      };
    }
    case 'github.diverged': {
      // The same divergence, after a Run merged or more was pushed: told the first time.
      if (event.data.repeated === true) return null;
      const host = eventHost(event.data);
      const git = host.platform === 'git';
      const name = hostName(host);
      const branch = text(event.data.branch) ?? t({ zh: '目标分支', en: 'The target branch' });
      const local = text(event.data.local);
      const remote = text(event.data.remote);
      const short = hostShort(host);
      const at =
        local && remote
          ? t({
              zh: `（本地 ${local.slice(0, 7)}，${short} ${remote.slice(0, 7)}）`,
              en: ` (local ${local.slice(0, 7)}, ${short} ${remote.slice(0, 7)})`,
            })
          : '';
      // 「main 和 GitHub 上的已经分叉」 / "main has diverged from GitHub's".
      const apart = t({
        zh: git
          ? `${branch} 和${zhRemote(host.remoteName, '上的已经分叉')}`
          : `${branch} 和 ${name} 上的已经分叉`,
        en: git
          ? `${branch} has diverged from the one on ${name}`
          : `${branch} has diverged from ${name}'s`,
      });
      // A git remote of the local backlog has no issues to keep open.
      const until = git
        ? t({ zh: '在此之前不推送', en: 'until then nothing is pushed' })
        : t({
            zh: '在此之前 Master 不推送，已完成 Run 的 issue 保持打开',
            en: 'until then the Master pushes nothing and the issues of completed Runs stay open',
          });
      const cause = divergedCause(event.data);
      const handedTo = text(event.data.runId);
      if (handedTo) {
        // Handed to a Run the Master created to merge it: a click opens that Run.
        const why = cause ? t({ zh: `，${cause.text}`, en: `, and ${cause.text}` }) : '';
        return {
          ...pullNotice(
            event,
            t({
              zh: `${apart}${at}${why}；已交给 Run ${handedTo} 处理：编码 Agent 合并两边，评审并合并后自动推送。${until}`,
              en: `${apart}${at}${why}. Run ${handedTo} takes it over: its coding agent merges the two, and once reviewed and merged it is pushed by itself; ${until}`,
            }),
          ),
          runId: handedTo,
          about: 'run',
        };
      }
      if (cause?.kind === 'environment') {
        return pullNotice(
          event,
          t({
            zh: `${apart}${at}，${cause.text}；${cause.retry}，${until}`,
            en: `${apart}${at}, and ${cause.text}. ${cause.retry}; ${until}`,
          }),
        );
      }
      if (cause) {
        return pullNotice(
          event,
          t({
            zh: `${apart}${at}，${cause.text}，要你手动合并后推送；${until}`,
            en: `${apart}${at}, and ${cause.text}. Merge the two by hand and push; ${until}`,
          }),
        );
      }
      return pullNotice(
        event,
        t({
          zh: `${apart}${at}，要你手动合并后推送；${until}`,
          en: `${apart}${at}; merge the two by hand and push. ${capitalize(until)}`,
        }),
      );
    }
    case 'github.pr_closed_by_master':
    case 'github.pr_found_closed':
      // The pull request (merge request) of a Run that ended unfinished, closed or left as its
      // code host had it: the Run's end was told already (a failed Run notifies), and nobody has
      // to act on this.
      return null;
    case 'github.pulled':
    case 'github.merged_remote':
      // GitHub's new commits were taken in by themselves (the merge passed the repo's checks):
      // nothing for a human to do.
      return null;
    case 'github.diverged_run':
      // Told by the github.diverged recorded with it, which names the Run.
      return null;
    case 'run.merge_remote_obsolete':
      // A merge Run completed with nothing left to merge: the target branch had GitHub's commit
      // already. Like any completed Run, nothing for a human to do.
      return null;
    case 'github.pull_blocked': {
      const branch = text(event.data.branch) ?? t({ zh: '目标分支', en: 'The target branch' });
      const worktree = text(event.data.worktree);
      const where = worktree ? t({ zh: `在 ${worktree} `, en: ` in ${worktree}` }) : '';
      const host = eventHost(event.data);
      const name = hostName(host);
      // 「不能快进到 GitHub 上的新提交」, 「不能快进到远端仓库 origin 上的新提交」.
      const onHost =
        host.platform === 'git' ? zhRemote(host.remoteName, '上的新提交') : ` ${name} 上的新提交`;
      return pullNotice(
        event,
        t({
          zh: `${branch} 检出${where}有未提交的改动，不能快进到${onHost}；提交或丢弃这些改动后，下一轮检查会自动拉取`,
          en: `${branch} is checked out${where} with uncommitted changes, so it cannot be fast-forwarded to the new commits on ${name}; once they are committed or discarded, the next check pulls by itself`,
        }),
      );
    }
    case 'repo.target_broken':
      // Another command found failing while the repo was broken already: the same time broken,
      // told when it began.
      if (event.data.repeated === true) return null;
      return targetBrokenNotice(event);
    case 'repo.target_fixed':
      return targetFixedNotice(event);
    case TARGET_REPAIR_FILED_EVENT: {
      // Accepted at once under the repo's auto-accept: its Run goes at it, nobody has to act.
      const filed = targetRepairFiledData(event.data);
      return filed && !filed.auto ? targetRepairFiledNotice(filed) : null;
    }
    case TARGET_REPAIR_CLOSED_EVENT:
      // Closed because the branch was fixed another way, which "Target branch fixed" told.
      return null;
    case DISK_LOW_EVENT:
      // Recorded once each time a disk gets low (see diskHealthChange), however many looks find
      // it low after: told once.
      return diskLowNotice(event);
    case DISK_OK_EVENT:
      // Recorded only for a disk recorded low, once it has room enough again; or once the Master
      // no longer looks at it by that key (`retired`), which says nothing of the room on it, and
      // mostly follows a human removing the repos on it.
      if (event.data.retired === true) return null;
      return diskOkNotice(event);
    case 'upgrade.failed':
      // The same environment problem failing the same target again: told the first time.
      if (event.data.repeated === true) return null;
      return {
        kind: 'upgrade',
        title: titleOf('upgrade'),
        body: firstLine(String(event.data.message ?? ''), 200),
        runId: null,
        about: 'master',
      };
    case 'api.login_failed':
      // A single wrong token is a typo as often as not; told once per streak, when the wrong
      // tokens in a row from one address reach the threshold.
      if (event.data.failures !== LOGIN_FAILURE_NOTIFY_AFTER) return null;
      return loginFailedNotice(event);
    case 'agent.trialed':
      // A human asked for it on the dashboard, which shows how it went as soon as it is over.
      return null;
    default:
      // notify.webhook_failed and notify.system_failed among them: notifying of a failed
      // channel would send through the failing channel again, and fail again.
      return null;
  }
}
