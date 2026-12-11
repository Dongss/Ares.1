import type {
  ConflictWait,
  DiskWait,
  RateLimitedWait,
  RepoSourceView,
  RunDetail,
  RunSummary,
  StageServiceView,
  TargetWait,
} from '../../../src/api/types.js';
import { brandTitle } from '../../../src/brand.js';
import {
  type AgentSelection,
  changeRequestTerms,
  DISK_WAIT_EVENT,
  difficultyMeanings,
  discussionReplyWait,
  diskWaitData,
  ENOSPC_REASON,
  ENOSPC_REQUEUE_EVENT,
  type EnospcStep,
  enospcRequeueData,
  RAW_LOG_KEEP_DAYS,
  RELATED_SNAPSHOTS_EVENT,
  relatedSnapshotsData,
  runPlatform as runPlatformOf,
  runRawLogsExpired,
  sizeMeanings,
  startOrder,
  TARGET_REPAIR_CANCELLED_EVENT,
  TARGET_WAIT_EVENT,
  targetRepairCancelledData,
  targetWaitData,
  UNREACHABLE_WAIT,
} from '../../../src/config/flow.js';
import type { StageDef } from '../../../src/config/schema.js';
import {
  assessedDifficulty,
  assessedSize,
  conclusionLabel,
  conclusionOf,
  formatAssessment,
  formatReplyTimeout,
  pendingTimeout,
  verdictLabel,
} from '../../../src/engine/discussion.js';
import { join, t, zhAfter } from '../../../src/i18n.js';
import {
  enRemote,
  eventHost,
  targetCiHost,
  targetCiName,
  zhRemote,
} from '../../../src/notify/notice.js';
import {
  type AssessmentEntry,
  DIFFICULTIES,
  type Difficulty,
  type DiscussionEntry,
  type EventRow,
  FINISHED_RUN_STATUSES,
  type HostPlatform,
  PR_CLOSE_REASONS,
  PR_REWORK_KINDS,
  type PrCloseReason,
  type PrReworkKind,
  type RequirementSize,
  type Run,
  type TargetBrokenPhase,
} from '../../../src/store/types.js';
import {
  blockKindText,
  containerProblemKind,
  formatBytes,
  formatMinutes,
  formatSpan,
  formatTime,
  missingCommandText,
  RUN_STATUS,
  shortSha,
  stripAnsi,
  type Tone,
} from './format.js';
import { platformName } from './issues.js';
import { type ChecksText, checksPlain, checksText } from './target-ci.js';
import { targetPhaseLabel } from './target-health.js';

export interface HomeGroups {
  /** Waiting for a human: approvals and blocked Runs, oldest first. */
  attention: RunSummary[];
  running: RunSummary[];
  /** In the order they start (`startOrder`): each repo's Runs fixing its target branch first. */
  queued: RunSummary[];
  paused: RunSummary[];
  /** Most recently finished first. */
  finished: RunSummary[];
}

/** How many finished runs "recently finished" shows when the status filter is "all". */
export const FINISHED_PREVIEW_LIMIT = 20;

const byTime = (key: 'createdAt' | 'updatedAt' | 'finishedAt', dir: 1 | -1) => {
  return (a: RunSummary, b: RunSummary) => dir * (a[key] ?? '').localeCompare(b[key] ?? '');
};

export function groupRuns(
  runs: readonly RunSummary[],
  finishedLimit = FINISHED_PREVIEW_LIMIT,
): HomeGroups {
  const pick = (...statuses: RunSummary['status'][]) =>
    runs.filter((r) => statuses.includes(r.status));
  return {
    attention: pick('waiting_approval', 'blocked').sort(byTime('updatedAt', 1)),
    running: pick('running'),
    queued: startOrder(pick('queued')),
    paused: pick('paused').sort(byTime('updatedAt', -1)),
    finished: pick('completed', 'failed', 'cancelled', 'dropped')
      .sort(byTime('finishedAt', -1))
      .slice(0, finishedLimit),
  };
}

/**
 * Global 1-based queue position by run id, in `groupRuns(runs).queued` order.
 * Pass every run: the queue is global across repositories, so a repository
 * filter must not renumber it.
 */
export function queueRanks(runs: readonly RunSummary[]): Map<string, number> {
  const ranks = new Map<string, number>();
  groupRuns(runs).queued.forEach((run, index) => {
    ranks.set(run.id, index + 1);
  });
  return ranks;
}

/**
 * The badge of a Run that fixes its repo's target branch (`Run.fixesTarget`), on its card, and of
 * the proposal it came from: 「修复目标分支」 / "Fixes the target branch".
 */
export function fixesTargetLabel(): string {
  return t({ zh: '修复目标分支', en: 'Fixes the target branch' });
}

/**
 * What the badge of a Run that fixes its repo's target branch says on hover: it does not wait for
 * the fix like the repo's other Runs, and starts before them.
 */
export function fixesTargetHint(): string {
  return t({
    zh: 'Master 为目标分支本身坏了建的修复需求的 Run：它不等目标分支修好，排在这个仓库其他 Run 的前面；它合并后目标分支修好，等着的 Run 接着做',
    en: "The Run of the requirement the Master filed for the target branch broken by itself: it does not wait for the fix and starts before the repo's other Runs; once it merges and the branch is fixed, the waiting Runs go on",
  });
}

/**
 * Whether the Run detail offers to remove the worktree and branch kept for inspection:
 * only for failed or cancelled Runs, and only while one of them is still there.
 */
export function canCleanUpWorkspace(
  detail: Pick<RunDetail, 'worktreeExists' | 'branchExists'> & {
    run: Pick<RunDetail['run'], 'status'>;
  },
): boolean {
  const { run, worktreeExists, branchExists } = detail;
  return (
    (run.status === 'failed' || run.status === 'cancelled') && (worktreeExists || branchExists)
  );
}

/** A branch or worktree line of the Run header. */
export interface WorkspaceLine {
  /** "分支" (branch) or "工作目录" (worktree), in the language in use. */
  label: string;
  value: string;
  /**
   * `removed`: recorded on the Run but gone (merged, or cleaned up by hand);
   * `unrecorded`: created before the setup commands passed, not recorded on the Run yet.
   */
  note: 'removed' | 'unrecorded' | null;
}

/**
 * The Run's branch and worktree for the header: those recorded on the Run, and the ones created
 * before the setup commands passed while they are on disk, so leftovers of a failed or
 * interrupted setup can be seen and cleaned up too.
 */
export function workspaceLines(
  detail: Pick<RunDetail, 'workspace' | 'worktreeExists' | 'branchExists'> & {
    run: Pick<RunDetail['run'], 'branch' | 'worktreePath'>;
  },
): WorkspaceLine[] {
  const { run, workspace } = detail;
  const line = (
    label: WorkspaceLine['label'],
    value: string,
    recorded: boolean,
    exists: boolean,
  ): WorkspaceLine[] => {
    if (recorded) return [{ label, value, note: exists ? null : 'removed' }];
    return exists ? [{ label, value, note: 'unrecorded' }] : [];
  };
  return [
    ...line(
      t({ zh: '分支', en: 'Branch' }),
      workspace.branch,
      run.branch !== null,
      detail.branchExists,
    ),
    ...line(
      t({ zh: '工作目录', en: 'Worktree' }),
      workspace.path,
      run.worktreePath !== null,
      detail.worktreeExists,
    ),
  ];
}

// ---- delivery through a pull request -----------------------------------------------------

/**
 * Whether the Run waits for its pull request to be merged on its code host (deliver: pr on
 * GitHub, deliver: mr on GitLab, its merge request): blocked on `pr_open` with the merge stage's
 * checks passed. Not stuck: it takes no execution slot, has nothing to retry, and goes on by
 * itself once the pull request is merged or closed there.
 */
export function waitingForPr(run: Pick<Run, 'status' | 'blocked'>): boolean {
  return run.status === 'blocked' && run.blocked?.kind === 'pr_open';
}

/**
 * The Run's status badge: a Run waiting for its pull request says so instead of "blocked", a
 * merge request on GitLab (`blockKindText`). `platform`: the code host the Run goes with
 * (`runPlatform`), its issue's if not given.
 */
export function runStatusBadge(
  run: Pick<Run, 'status' | 'blocked' | 'issue'>,
  platform: HostPlatform = runPlatform(run, null),
): {
  label: string;
  tone: Tone;
} {
  if (waitingForPr(run)) {
    return { label: blockKindText('pr_open', platform), tone: 'attention' };
  }
  return RUN_STATUS[run.status];
}

/**
 * 「PR #12」, 「MR !12」: the Run's pull request as people know it on the code host the Run goes
 * with (`platform`, from `runPlatform`).
 */
export function prName(pr: { number: number }, platform: HostPlatform): string {
  const cr = changeRequestTerms(platform);
  return `${cr.short} ${cr.number(pr.number)}`;
}

/**
 * 「等 PR 合并 #12」, 「等 MR 合并 !12」: the headline of a Run waiting for its pull request, on the
 * home page and the Run detail, in the words of the code host the Run goes with (`platform`, from
 * `runPlatform`). Before the bridge has opened it (`pr` still null), says that it is about to.
 */
export function prWaitTitle(run: Pick<Run, 'pr'>, platform: HostPlatform = 'github'): string {
  const { host, short, number } = changeRequestTerms(platform);
  if (!run.pr) {
    return t({
      zh: `等 ${short} 合并：下次检查 ${host} 时推送分支、开 ${short}`,
      en: `Waiting for the ${short} to merge: the branch is pushed and the ${short} opened at the next ${host} check`,
    });
  }
  return t({
    zh: `等 ${short} 合并 ${number(run.pr.number)}`,
    en: `Waiting for ${short} ${number(run.pr.number)} to merge`,
  });
}

/**
 * The short line under `prWaitTitle` on the home page: what merging or closing it on the code
 * host (`platform`) does.
 */
export function prWaitHint(platform: HostPlatform = 'github'): string {
  const { host } = changeRequestTerms(platform);
  return t({
    zh: `在 ${host} 上合并后 Run 自动完成；没合并就关掉，Run 失败`,
    en: `Merging it on ${host} completes the Run; closing it unmerged fails the Run`,
  });
}

/**
 * Who the Master trusts to ask for changes on a pull request (`isTrusted`, by what the code host
 * says of them): a GitHub repo's owner, members and collaborators; a GitLab project's members
 * from Developer up, also by its groups; a Gitea repo's owner and those with write access to it.
 */
function trustedReviewers(platform: HostPlatform): string {
  switch (platform) {
    case 'gitlab':
      return t({
        zh: '项目里 Developer 及以上的成员，包括从群组继承的',
        en: 'a member of the project from Developer up, also through its groups',
      });
    case 'gitea':
      return t({
        zh: '仓库所有者和对仓库有写权限的人',
        en: "the repo's owner or someone with write access to it",
      });
    default:
      return t({
        zh: '仓库所有者、成员和协作者',
        en: "the repo's owner, a member or a collaborator",
      });
  }
}

/**
 * What the Run detail says about a Run waiting for its pull request into `target`: where it
 * stands, what merging it on the code host (`platform`, from `runPlatform`: a merge request on
 * GitLab), asking for changes on it (or failed checks, or a conflict) and closing it do, and that
 * there is nothing to retry here.
 */
export function prWaitText(
  run: Pick<Run, 'pr' | 'issue'>,
  target: string,
  platform: HostPlatform = 'github',
): string[] {
  const { host, short, long, number } = changeRequestTerms(platform);
  const gitlab = platform === 'gitlab';
  const opened = run.pr
    ? t({
        zh: `检查已通过，Run 的分支已推送到 ${host}，${short} ${number(run.pr.number)} 等着合并到 ${target}。`,
        en: `The checks passed and the Run's branch is pushed to ${host}, where ${short} ${number(run.pr.number)} waits to be merged into ${target}.`,
      })
    : t({
        zh: `检查已通过。Master 下次检查 ${host} 时推送 Run 的分支，开一个合并到 ${target} 的 ${short}（已经有开着的就接着用）；推送或开 ${short} 失败时，在「需求」页能看到原因，之后每次检查都会再试。`,
        en: `The checks passed. At its next ${host} check the Master pushes the Run's branch and opens a ${long} into ${target} (or keeps using one already open); if the push or the ${long} fails, the Issues page shows why, and every later check tries again.`,
      });
  // GitLab merges by a merge commit, a squash or a fast-forward, as the project is set up; Gitea
  // offers several ways too, each repo choosing which.
  const how =
    platform === 'github'
      ? t({ zh: '（merge、squash 或 rebase 都行）', en: ' (by a merge, a squash or a rebase)' })
      : t({ zh: '（合并方式不限）', en: ' (by whichever merge method)' });
  const merged = run.issue
    ? t({
        zh: `在 ${host} 上合并它${how}后，Master 下次检查 ${host} 时把本地的 ${target} 快进到合并后的提交，Run 完成，issue 关闭。`,
        en: `Once it is merged on ${host}${how}, the Master fast-forwards the local ${target} to the merged commit at its next ${host} check, the Run completes and the issue is closed.`,
      })
    : t({
        zh: `在 ${host} 上合并它${how}后，Master 下次检查 ${host} 时把本地的 ${target} 快进到合并后的提交，Run 完成。`,
        en: `Once it is merged on ${host}${how}, the Master fast-forwards the local ${target} to the merged commit at its next ${host} check, and the Run completes.`,
      });
  const checks = gitlab
    ? t({ zh: 'head 流水线结束且有失败的 job', en: 'its head pipeline finishes with failed jobs' })
    : t({ zh: 'CI 检查全部结束且有失败的', en: 'its checks all finish with some failed' });
  const trusted = trustedReviewers(platform);
  const rework = t({
    zh: `${short} 上受信任的人（${trusted}）要求修改、${checks}，或者和 ${target} 冲突时，Master 下次检查 ${host} 时让 Run 带着这些反馈自动回去返工（回到合并阶段的 on_fail 指向的阶段，计入回退上限 max_loops），改好后推送到同一个 ${short}。其他人的评审不触发返工，也不交给 Agent。`,
    en: `If someone the Master trusts (${trusted}) asks for changes on it, ${checks}, or it conflicts with ${target}, the Master sends the Run back to work on it with that feedback at its next ${host} check (to the stage the merge stage's on_fail names, counted toward max_loops), and the changes are pushed to the same ${long}. Reviews by anyone else trigger no rework and go to no agent.`,
  });
  const closed = run.issue
    ? t({
        zh: `${short} 没合并就被关掉时，Run 结束为失败；还有重做次数（max_run_attempts）时 issue 自动重做，重做的 Run 开新的 ${short}。`,
        en: `If the ${long} is closed unmerged, the Run ends as failed; while attempts remain (max_run_attempts) the issue is redone, and the new Run opens a new ${long}.`,
      })
    : t({
        zh: `${short} 没合并就被关掉时，Run 结束为失败。`,
        en: `If the ${long} is closed unmerged, the Run ends as failed.`,
      });
  const meanwhile = t({
    zh: `等待期间不占执行名额，排队的 Run 照常执行；Master 重启后也接着等。这里没有可以重试的；终止 Run 后，Master 下次检查 ${host} 时会关掉这个 ${short}（已经合并的不动）。`,
    en: `Meanwhile it takes no execution slot, so queued Runs go ahead, and it keeps waiting across Master restarts. There is nothing to retry here; once the Run is cancelled, the Master closes the ${long} at its next ${host} check (unless it was merged).`,
  });
  return [opened, merged, rework, closed, meanwhile];
}

/**
 * What a retry does for a Run waiting for its pull request (`pr_open`): nothing, as merging or
 * closing it on the code host (`platform`, from `runPlatform`) is what moves the Run on; in that
 * host's words, a merge request on GitLab.
 */
export function prRetryHint(platform: HostPlatform): string {
  const { short, long } = changeRequestTerms(platform);
  return t({
    zh: `不能重试：${short} 合并后 Run 会完成；没合并就关掉，Run 会结束为失败。`,
    en: `No retry here: merge the ${long} and the Run completes; close it unmerged and the Run ends as failed.`,
  });
}

/**
 * What the Run detail says, next to its cancel button, of the pull request of a Run waiting for
 * it: the Master closes it at its next check of the code host (`platform`), with a comment, unless
 * it was merged meanwhile.
 */
export function prCancelHint(platform: HostPlatform = 'github'): string {
  const { host, short, long } = changeRequestTerms(platform);
  return t({
    zh: `终止后，Master 下次检查 ${host} 时关掉这个 ${short} 并留言说明（已经合并的不动）。`,
    en: ` Once cancelled, the Master closes the ${long} at its next ${host} check and says why on it (unless it was merged).`,
  });
}

/**
 * The PR line of the Run detail's summary, for any Run that has one: 「#12」 (the link; 「!12」 for
 * a merge request on GitLab, `platform`) and how it stands when the Run tells: waiting for it;
 * completed, which only a merge of it gets to; or reworking. The merge stage is the last, and its
 * pull request merged completes the Run, so a Run with one that neither waits for it nor finished
 * went back for more work: a reviewer asked for changes, a check failed or it conflicts with the
 * target branch. `rework`, the latest of the Run's reworks (`latestPrRework`), says which, when it
 * was of this pull request.
 */
export function prSummary(
  run: Pick<Run, 'pr' | 'status' | 'blocked'>,
  rework: Pick<PullRequestRework, 'number' | 'kinds' | 'reviewers' | 'checks'> | null = null,
  platform: HostPlatform = 'github',
): { label: string; note: string | null } | null {
  if (!run.pr) return null;
  const label = changeRequestTerms(platform).number(run.pr.number);
  if (waitingForPr(run)) return { label, note: t({ zh: '（等合并）', en: ' (awaiting merge)' }) };
  if (run.status === 'completed') return { label, note: t({ zh: '（已合并）', en: ' (merged)' }) };
  if (FINISHED_RUN_STATUSES.includes(run.status)) return { label, note: null };
  if (rework?.number === run.pr.number) {
    const why = prReworkReasonText(rework, platform);
    return { label, note: t({ zh: `（返工中：${why}）`, en: ` (reworking: ${why})` }) };
  }
  return { label, note: t({ zh: '（返工中）', en: ' (reworking)' }) };
}

/** A rework of a Run's pull request, as its `github.pr_rework` event records it. */
export interface PullRequestRework {
  number: number;
  url: string;
  /** The commit of the Run's it was judged on; null when not recorded. */
  head: string | null;
  /** Not empty; conflict, ci, review in that order. */
  kinds: PrReworkKind[];
  /** Who asked for changes (people the Master trusts), null for a deleted account. */
  reviewers: (string | null)[];
  /** The failed checks, and where to see each when GitHub gives a link. */
  checks: { name: string; url: string | null }[];
}

const isReworkKind = (value: unknown): value is PrReworkKind =>
  typeof value === 'string' && (PR_REWORK_KINDS as readonly string[]).includes(value);

/**
 * The rework recorded in the data of a `github.pr_rework` event; null for data not of that shape:
 * no number or link, a kind it does not know, none at all, or reviewers and checks that are not
 * lists of logins and of named checks.
 */
export function pullRequestRework(data: Record<string, unknown>): PullRequestRework | null {
  const { number, url, head, kinds, reviewers, checks } = data;
  if (typeof number !== 'number' || typeof url !== 'string') return null;
  if (!Array.isArray(kinds) || kinds.length === 0 || !kinds.every(isReworkKind)) return null;
  if (!Array.isArray(reviewers) || !reviewers.every((r) => r === null || typeof r === 'string')) {
    return null;
  }
  if (!Array.isArray(checks)) return null;
  const named: PullRequestRework['checks'] = [];
  for (const check of checks) {
    if (typeof check !== 'object' || check === null) return null;
    const { name, url: link } = check as Record<string, unknown>;
    if (typeof name !== 'string') return null;
    named.push({ name, url: typeof link === 'string' ? link : null });
  }
  return {
    number,
    url,
    head: typeof head === 'string' ? head : null,
    kinds: PR_REWORK_KINDS.filter((kind) => kinds.includes(kind)),
    reviewers: reviewers as (string | null)[],
    checks: named,
  };
}

/** How many failed checks a rework's reason names; the rest are counted. */
const CHECKS_SHOWN = 5;

/**
 * Why a pull request was sent back for more work, in one line: 「和目标分支冲突；CI 检查没通过：
 * build；@alice 要求修改」. The failed checks are CI checks on GitHub and the head pipeline's jobs
 * on GitLab (`platform`, from `runPlatform`): 「流水线没通过：build」.
 */
export function prReworkReasonText(
  rework: Pick<PullRequestRework, 'kinds' | 'reviewers' | 'checks'>,
  platform: HostPlatform = 'github',
): string {
  const gitlab = platform === 'gitlab';
  const parts = rework.kinds.map((kind) => {
    if (kind === 'conflict') {
      return t({ zh: '和目标分支冲突', en: 'a conflict with the target branch' });
    }
    if (kind === 'ci') {
      const all = rework.checks.map((c) => c.name);
      if (all.length === 0) {
        return gitlab
          ? t({ zh: '流水线没通过', en: 'a failed pipeline' })
          : t({ zh: 'CI 检查没通过', en: 'failed checks' });
      }
      const shown = join(all.slice(0, CHECKS_SHOWN));
      const more = all.length - CHECKS_SHOWN;
      const list =
        more > 0
          ? t({ zh: `${shown} 等 ${all.length} 个`, en: `${shown} and ${more} more` })
          : shown;
      if (gitlab) {
        return t({
          zh: `流水线没通过：${list}`,
          en: `${all.length === 1 ? 'a failed pipeline job' : 'failed pipeline jobs'}: ${list}`,
        });
      }
      return t({
        zh: `CI 检查没通过：${list}`,
        en: `${all.length === 1 ? 'a failed check' : 'failed checks'}: ${list}`,
      });
    }
    if (rework.reviewers.length === 0) {
      return t({ zh: '评审要求修改', en: 'changes requested in a review' });
    }
    const who = join(
      rework.reviewers.map((r) =>
        r ? `@${r}` : t({ zh: '已删除的账号', en: 'a deleted account' }),
      ),
    );
    return t({ zh: `${who} 要求修改`, en: `changes requested by ${who}` });
  });
  return parts.join(t({ zh: '；', en: '; ' }));
}

/** The latest rework of a Run's pull request, when it was recorded, and how many it had in all. */
export type LatestPrRework = PullRequestRework & { at: string; count: number };

/**
 * The latest rework of the Run's pull request, from the Run's events (oldest first); null before
 * the first.
 */
export function latestPrRework(
  events: readonly Pick<EventRow, 'type' | 'data' | 'ts'>[],
): LatestPrRework | null {
  let latest: LatestPrRework | null = null;
  let count = 0;
  for (const e of events) {
    if (e.type !== 'github.pr_rework') continue;
    const rework = pullRequestRework(e.data);
    if (!rework) continue;
    count++;
    latest = { ...rework, at: e.ts, count };
  }
  return latest;
}

/**
 * What the pull request panel says of the reworks a Run waiting for its pull request had: how
 * many, and the latest one's reason and time, in the words of the code host the Run goes with
 * (`platform`, from `runPlatform`: a merge request on GitLab). null without any of this pull
 * request's.
 */
export function prReworkNote(
  run: Pick<Run, 'pr'>,
  rework: LatestPrRework | null,
  now = new Date(),
  platform: HostPlatform = 'github',
): string | null {
  if (!run.pr || !rework || rework.number !== run.pr.number) return null;
  const { short, long } = changeRequestTerms(platform);
  const why = prReworkReasonText(rework, platform);
  const at = formatTime(rework.at, now);
  if (rework.count === 1) {
    return t({
      zh: `这个 ${short} 返工过 1 次（${at}）：${why}。`,
      en: `This ${long} was reworked once (${at}), for ${why}.`,
    });
  }
  return t({
    zh: `这个 ${short} 返工过 ${rework.count} 次，最近一次（${at}）：${why}。`,
    en: `This ${long} was reworked ${rework.count} times, most recently (${at}) for ${why}.`,
  });
}

/** Number of Runs waiting for a human, shown in the tab title. */
export function attentionCount(runs: RunSummary[]): number {
  return runs.filter((r) => r.status === 'waiting_approval' || r.status === 'blocked').length;
}

/** Browser tab title: name and slogan, preceded by `(n) ` when n Runs wait for a human. */
export function pageTitle(pending: number): string {
  return pending > 0 ? `(${pending}) ${brandTitle()}` : brandTitle();
}

export interface PatchFile {
  /** Path after the change (before it, for deletions). */
  path: string;
  lines: string[];
  added: number;
  removed: number;
}

/** Split a unified diff into files, for collapsible per-file views. */
export function splitPatch(patch: string): PatchFile[] {
  const files: PatchFile[] = [];
  let current: PatchFile | undefined;
  for (const line of patch.split('\n')) {
    const header = /^diff --git a\/(.*) b\/(.*)$/.exec(line);
    if (header) {
      current = { path: header[2] ?? header[1] ?? '', lines: [], added: 0, removed: 0 };
      files.push(current);
    }
    if (!current) continue;
    current.lines.push(line);
    if (line.startsWith('+') && !line.startsWith('+++')) current.added++;
    else if (line.startsWith('-') && !line.startsWith('---')) current.removed++;
  }
  for (const file of files) {
    while (file.lines.length > 0 && file.lines[file.lines.length - 1] === '') file.lines.pop();
  }
  return files;
}

/** CSS class for one line of a unified diff. */
export function patchLineClass(line: string): string {
  if (line.startsWith('diff --git') || line.startsWith('index ')) return 'diff-meta';
  if (line.startsWith('+++') || line.startsWith('---')) return 'diff-meta';
  if (line.startsWith('@@')) return 'diff-hunk';
  if (line.startsWith('+')) return 'diff-add';
  if (line.startsWith('-')) return 'diff-del';
  return '';
}

// ---- requirement assessment --------------------------------------------------------------

export interface AssessmentHeadline {
  label: string;
  tone: Tone;
  /** The concluding round (go / drop), if the assessment has concluded. */
  conclusion: AssessmentEntry | null;
}

/** Where the Run's requirement assessment stands; null when it had none. */
export function assessmentHeadline(
  run: Pick<Run, 'discussion' | 'status' | 'blocked'>,
): AssessmentHeadline | null {
  if (run.discussion.length === 0) return null;
  const conclusion = conclusionOf(run.discussion);
  if (conclusion) {
    return {
      label: t({
        zh: `结论：${conclusionLabel(conclusion)}`,
        en: `Conclusion: ${conclusionLabel(conclusion)}`,
      }),
      tone: conclusion.verdict === 'go' ? 'success' : 'muted',
      conclusion,
    };
  }
  if (run.status === 'blocked' && run.blocked?.kind === 'discussion') {
    return {
      label: t({
        zh: '需求待讨论，等你回复',
        en: 'The requirement is under discussion, waiting for your reply',
      }),
      tone: 'attention',
      conclusion: null,
    };
  }
  if (FINISHED_RUN_STATUSES.includes(run.status)) {
    return { label: t({ zh: '没有结论', en: 'No conclusion' }), tone: 'muted', conclusion: null };
  }
  if (pendingTimeout(run.discussion)) {
    return {
      label: t({
        zh: '没人回复，评估自己决定中',
        en: 'Nobody replied; the assessment is deciding on its own',
      }),
      tone: 'active',
      conclusion: null,
    };
  }
  return { label: t({ zh: '重新评估中', en: 'Reassessing' }), tone: 'active', conclusion: null };
}

/**
 * The requirement's size the Run detail shows beside the assessment: the one stages planning by
 * size go by (`assessedSize`, the latest go round's), so the page tells why a round was split or
 * not. Undefined when the assessment concluded drop, even if that round gave a size: nothing is
 * planned for a dropped requirement.
 */
export function assessmentSize(run: Pick<Run, 'discussion'>): RequirementSize | undefined {
  if (conclusionOf(run.discussion)?.verdict === 'drop') return undefined;
  return assessedSize(run.discussion);
}

/**
 * The requirement's difficulty the Run detail shows beside the size: the one stages with
 * `agent_candidates` pick their agent by (`assessedDifficulty`, the latest go round's), so the page
 * tells why a round went to the agent it did. Undefined when the assessment concluded drop, even
 * if that round gave a difficulty: nothing runs for a dropped requirement.
 */
export function assessmentDifficulty(run: Pick<Run, 'discussion'>): Difficulty | undefined {
  if (conclusionOf(run.discussion)?.verdict === 'drop') return undefined;
  return assessedDifficulty(run.discussion);
}

/**
 * 「难度 mid」 and what the difficulty means (`difficultyMeanings`, the meanings the assessment
 * judged by), shown beside the size; null without a difficulty (`assessmentDifficulty`).
 */
export function difficultyText(
  difficulty: Difficulty | undefined,
): { label: string; meaning: string } | null {
  if (!difficulty) return null;
  const meaning = difficultyMeanings()[difficulty];
  // Shown on its own, so it starts with a capital in English.
  return {
    label: t({ zh: `难度 ${difficulty}`, en: `Difficulty ${difficulty}` }),
    meaning: meaning.charAt(0).toUpperCase() + meaning.slice(1),
  };
}

/**
 * 「规模 L」 and what the size means (`sizeMeanings`, the meanings the assessment sized by),
 * shown beside the assessment's conclusion; null without a size (`assessmentSize`).
 */
export function sizeText(
  size: RequirementSize | undefined,
): { label: string; meaning: string } | null {
  if (!size) return null;
  const meaning = sizeMeanings()[size];
  // Shown on its own, so it starts with a capital in English.
  return {
    label: t({ zh: `规模 ${size}`, en: `Size ${size}` }),
    meaning: meaning.charAt(0).toUpperCase() + meaning.slice(1),
  };
}

/**
 * When a Run waiting for a reply to the assessment's questions stops waiting and the assessment
 * decides on its own, in epoch milliseconds, as the engine computes it; null when it is not
 * waiting, or waits however long it takes.
 */
export function replyDeadlineOf(detail: Pick<RunDetail, 'run' | 'stageRuns'>): number | null {
  const stageIdOf = (id: string) => detail.stageRuns.find((sr) => sr.id === id)?.stageId;
  return discussionReplyWait(detail.run, stageIdOf)?.deadline ?? null;
}

/**
 * Why a queued Run waits for its agent, and until when: 「Agent coder 额度用尽或被限流，预计
 * 14:05:00 继续」 for a limit (`rate_limited`, also when `kind` is not given), 「Agent coder 连不上
 * API（从 13:25:00 起），预计 14:05:00 再试」 for an API it could not reach (`unreachable`), since
 * when left out when not known.
 */
export function rateLimitText(
  wait: Pick<RateLimitedWait, 'agentId' | 'retryAt'> &
    Partial<Pick<RateLimitedWait, 'kind' | 'since'>>,
  now = new Date(),
): string {
  const at = formatTime(wait.retryAt, now);
  if (wait.kind === 'unreachable') {
    if (!wait.since) {
      return t({
        zh: `Agent ${wait.agentId} 连不上 API，预计 ${at} 再试`,
        en: `Agent ${wait.agentId} cannot reach its API; expected to try again at ${at}`,
      });
    }
    const since = formatTime(wait.since, now);
    return t({
      zh: `Agent ${wait.agentId} 连不上 API（从 ${since} 起），预计 ${at} 再试`,
      en: `Agent ${wait.agentId} cannot reach its API (since ${since}); expected to try again at ${at}`,
    });
  }
  return t({
    zh: `Agent ${wait.agentId} 额度用尽或被限流，预计 ${at} 继续`,
    en: `Agent ${wait.agentId} is out of quota or rate-limited; expected to continue at ${at}`,
  });
}

/**
 * The CLI's error of the latest attempt a queued Run's wait for its agent came from, as the CLI
 * gave it, with terminal colors and lines a carriage return wrote over taken out; null when it
 * gave none.
 */
export function agentWaitError(wait: Pick<RateLimitedWait, 'error'>): string | null {
  const text = wait.error?.split('\n').map(stripAnsi).join('\n').trim();
  return text ? text : null;
}

/**
 * When a Run waiting for its agent's API tries again (`UNREACHABLE_WAIT`): 「间隔从 1 分钟起翻倍，
 * 最长 15 分钟」; in English to follow "tries again".
 */
export function unreachableBackoffText(): string {
  const first = formatMinutes(UNREACHABLE_WAIT.firstMs / 60_000);
  const max = formatMinutes(UNREACHABLE_WAIT.maxMs / 60_000);
  return t({
    zh: `间隔从 ${first}起翻倍，最长 ${max}`,
    en: `after ${first} at first, then twice as long each time, up to ${max}`,
  });
}

/**
 * Why a queued Run waits when `waitingForMaxRuns`: the Runs executing across all repos reached
 * config.yaml's `concurrency.max_runs` (`maxRuns`; null when the configuration is not loaded).
 */
export function maxRunsWaitText(maxRuns: number | null): string {
  const limit =
    maxRuns === null ? 'concurrency.max_runs' : `concurrency.max_runs: ${String(maxRuns)}`;
  return t({
    zh: `所有仓库执行中的 Run 已达上限（${limit}），等其中一个结束再开始`,
    en: `The Runs executing across all repos are at the limit (${limit}); it starts once one of them ends`,
  });
}

/** How many of the paths a wait for an overlapping Run names; the rest are counted. */
const CONFLICT_PATHS_SHOWN = 3;

/**
 * `conflictWaitText` around the id of the Run waited for, so that a page can make the id a link:
 * the text is `${before}${wait.runId}${after}`.
 */
export function conflictWaitParts(wait: ConflictWait): { before: string; after: string } {
  const shown = join(wait.paths.slice(0, CONFLICT_PATHS_SHOWN));
  const more = wait.paths.length - CONFLICT_PATHS_SHOWN;
  const paths =
    more > 0
      ? t({ zh: `${shown} 等 ${wait.paths.length} 处`, en: `${shown} and ${more} more` })
      : shown;
  return t({
    zh: { before: '等 Run ', after: `：预计改同一处（${paths}）` },
    en: {
      before: 'Waiting for Run ',
      after: `: expected to change the same ${wait.paths.length === 1 ? 'place' : 'places'} (${paths})`,
    },
  });
}

/**
 * 「等 Run X：预计改同一处（src/engine、docs）」: why a queued Run waits when `waitingForConflict`
 * (or its `run.waiting_conflict` event says): Run X of its repo executes and has not merged yet,
 * and both assessments expect to change these paths. Names the first few paths, counts the rest.
 */
export function conflictWaitText(wait: ConflictWait): string {
  const { before, after } = conflictWaitParts(wait);
  return `${before}${wait.runId}${after}`;
}

/**
 * 「在等目标分支修好：提交 abc12345 上的检查命令 `npm test` 本身就失败」: why a queued Run waits
 * when `waitingForTarget` (or its `run.waiting_target` event says): its repo's target branch is
 * broken by itself, on this commit, by this setup or verify command, or by these CI checks on the
 * code host (phase ci): 「在等目标分支修好：GitHub 上的 CI 在提交 abc12345 上没通过（build、
 * test）」, the platform named when the wait says (`targetCiName`), the checks each linked when it
 * has them (`ChecksText`).
 */
export function targetWaitChecksText(
  wait: Pick<TargetWait, 'commit' | 'phase' | 'command' | 'platform' | 'checks'>,
): ChecksText {
  const commit = shortSha(wait.commit);
  if (wait.phase === 'ci') {
    const ci = targetCiName(wait.platform);
    return checksText(
      (names) =>
        t({
          zh: `在等目标分支修好：${ci} 在提交 ${commit} 上没通过（${names}）`,
          en: `Waiting for the target branch to be fixed: ${ci} fails on commit ${commit} (${names})`,
        }),
      wait.command,
      wait.checks,
    );
  }
  const phase = targetPhaseLabel(wait.phase);
  const before = t({
    zh: `在等目标分支修好：提交 ${commit} 上的${phase} \`${wait.command}\` 本身就失败`,
    en: `Waiting for the target branch to be fixed: the ${phase} \`${wait.command}\` fails by itself on commit ${commit}`,
  });
  return { before, checks: [], after: '' };
}

/** `targetWaitChecksText` as plain text: on the queued Run's card, which is a link as a whole. */
export function targetWaitText(
  wait: Pick<TargetWait, 'commit' | 'phase' | 'command' | 'platform' | 'checks'>,
): string {
  return checksPlain(targetWaitChecksText(wait));
}

/**
 * 「demo 的目标分支从 12-07 09:30 起坏着，已经 1 小时 5 分」: whose target branch a Run waits for
 * (`waitingForTarget`) and since when it has been broken.
 */
export function targetWaitSince(
  wait: Pick<TargetWait, 'repo' | 'since'>,
  now = new Date(),
): string {
  const since = formatTime(wait.since, now);
  const lasted = formatSpan(wait.since, null, now.getTime());
  return t({
    zh: `${wait.repo} 的目标分支从 ${since} 起坏着，已经 ${lasted}`,
    en: `The target branch of ${wait.repo} has been broken since ${since}, for ${lasted} now`,
  });
}

/**
 * What a Run waiting for its repo's target branch to be fixed (`waitingForTarget`) means, and the
 * ways out of it: it goes on by itself once the branch is found fixed; pausing and resuming lets
 * it through once, without waiting, in case the branch was found broken wrongly; cancelling works
 * as for any Run. Broken by the CI on the code host (`phase` ci), it is fixed once that CI passes
 * on a newer commit, nothing being run here; the platform is named when the wait says
 * (`platform`).
 */
export function targetWaitNote(phase?: TargetBrokenPhase, platform?: HostPlatform): string {
  if (phase === 'ci') {
    if (!platform) {
      return t({
        zh: '这个仓库开了 watch_ci，目标分支的提交在平台上的 CI 检查失败，记为目标分支本身坏了；现在开工，这个 Run 也是在坏了的目标分支上做，白白花钱。所以它在队列里等，不占名额，不算失败，也不消耗重试和重做次数。平台上的 CI 在目标分支更新的提交上通过，就记为修好，这个 Run 自动接着做。',
        en: 'This repo has watch_ci on, and the CI checks of a commit of its target branch fail on the code host, so the branch counts as broken by itself; started now, this Run would work on a broken branch and spend money for nothing. So it waits in the queue, taking no place: this is not a failure, and no retry or redo is used up. Once the CI on the code host passes on a newer commit of the target branch, the branch is recorded fixed and this Run goes on by itself.',
      });
    }
    const ci = targetCiName(platform);
    const host = targetCiHost(platform);
    return t({
      zh: `这个仓库开了 watch_ci，目标分支的提交在${zhAfter(ci)} 没通过，记为目标分支本身坏了；现在开工，这个 Run 也是在坏了的目标分支上做，白白花钱。失败的是 ${host} 上的检查，不是本机的准备命令或检查命令，到 ${host} 上看它们。这个 Run 在队列里等，不占名额，不算失败，也不消耗重试和重做次数。${ci} 在目标分支更新的提交上通过，就记为修好，这个 Run 自动接着做。`,
      en: `This repo has watch_ci on, and ${ci} fails on a commit of its target branch, so the branch counts as broken by itself; started now, this Run would work on a broken branch and spend money for nothing. What failed are checks on ${host}, not a setup or verify command of this machine: see them there. This Run waits in the queue, taking no place: this is not a failure, and no retry or redo is used up. Once ${ci} passes on a newer commit of the target branch, the branch is recorded fixed and this Run goes on by itself.`,
    });
  }
  return t({
    zh: '这个仓库的目标分支本身就坏了，不是哪个 Run 的改动弄坏的；现在开工，这个 Run 也会碰上同样的失败，白白用掉重试和重做次数。所以它在队列里等，不占名额，不算失败，也不消耗重试和重做次数。目标分支前进后（合并、拉取到新提交），Master 在新的头提交上再跑这条命令，通过就记为修好，这个 Run 自动接着做；之前因检查命令停在某个 Task 前的，先合入目标分支的最新代码，再从这个 Task 接着做。',
    en: "This repo's target branch is broken by itself, not by any Run's changes; started now, this Run would meet the same failure and use up its retries and redos for nothing. So it waits in the queue, taking no place: this is not a failure, and no retry or redo is used up. Once the target branch moves on (a merge, new commits pulled), the Master runs the command again on its new head and records the branch fixed when it passes, and this Run goes on by itself; one stopped before a Task by a verify command first merges in the target branch's latest code, then carries on from that Task.",
  });
}

/**
 * The ways out of a wait for the target branch to be fixed: pausing and resuming lets the Run
 * through once (`targetWaitLifted`), in case the recheck that found the branch broken was wrong,
 * or (`phase` ci) the CI on the code host (named when the wait says: `platform`) failed by
 * chance; cancelling works as for any Run.
 */
export function targetWaitWayOut(phase?: TargetBrokenPhase, platform?: HostPlatform): string {
  if (phase === 'ci') {
    const ci = targetCiName(platform);
    return t({
      zh: `觉得目标分支其实没坏（比如${zhAfter(ci)} 只是偶发失败）：暂停再继续，可以让这个 Run 不等、接着做。不想做了就终止，照常生效。`,
      en: `If you think the target branch is not really broken (${ci} may have failed by chance, say), pause and resume the Run: it is let through to go on without waiting. To stop it, cancel it as any Run.`,
    });
  }
  return t({
    zh: '觉得目标分支其实没坏（比如复核碰上了一时的网络错误）：暂停再继续，可以让这个 Run 不等、先试一次；又碰上同样的失败，它会回来接着等。不想做了就终止，照常生效。',
    en: 'If you think the target branch is not really broken (the recheck may have met a passing network error, say), pause and resume the Run: it is let through to try once without waiting, and comes back to wait if it meets the same failure again. To stop it, cancel it as any Run.',
  });
}

/**
 * The words of a `run.waiting_target` event, from its data (`targetWaitData`): what the Run waits
 * for, and that it goes on by itself; a Run stopped before a task (`taskId`) by a verify command
 * merges in the target branch's latest code first. null when its data cannot be read.
 */
function targetWaitEventText(data: Record<string, unknown>): string | null {
  const wait = targetWaitData(data);
  if (!wait) return null;
  const text = targetWaitText(wait);
  return wait.taskId
    ? t({
        zh: `${text}。这个 Run 停在这个 Task 前，不返工，不算失败，不消耗返工、重试和重做次数；目标分支修好后自动接着做：先合入目标分支的最新代码，再从这个 Task 接着做`,
        en: `${text}. This Run stops before this Task, with no rework: this is not a failure, and no rework, retry or redo is used up. It goes on by itself once the target branch is fixed: it first merges in the target branch's latest code, then carries on from this Task`,
      })
    : t({
        zh: `${text}。这个 Run 在队列里等，不占名额，不算失败，不消耗重试和重做次数；目标分支修好后自动接着做`,
        en: `${text}. This Run waits in the queue, taking no place: this is not a failure, and no retry or redo is used up. It goes on by itself once the target branch is fixed`,
      });
}

/**
 * 「在等磁盘空间：~/.ares1 所在的磁盘只剩 1.20 GB」: why a queued Run waits when `waitingForDisk`
 * (or its `run.waiting_disk` event says): a disk the Master writes to is low, with the room found
 * left when it was found low; with more disks low, how many besides.
 */
export function diskWaitText(wait: Pick<DiskWait, 'path' | 'freeBytes' | 'disks'>): string {
  const free = formatBytes(wait.freeBytes);
  const others = wait.disks - 1;
  if (others < 1) {
    return t({
      zh: `在等磁盘空间：${wait.path} 所在的磁盘只剩 ${free}`,
      en: `Waiting for disk space: only ${free} left on the disk of ${wait.path}`,
    });
  }
  return t({
    zh: `在等磁盘空间：${wait.path} 所在的磁盘只剩 ${free}，还有 ${others} 个磁盘也偏低`,
    en: `Waiting for disk space: only ${free} left on the disk of ${wait.path}, and ${others} more ${others === 1 ? 'disk is' : 'disks are'} low`,
  });
}

/**
 * 「磁盘从 12-07 09:30 起偏低，已经 1 小时 5 分」: since when the disk a Run waits on
 * (`waitingForDisk`) has been low.
 */
export function diskWaitSince(wait: Pick<DiskWait, 'since'>, now = new Date()): string {
  const since = formatTime(wait.since, now);
  const lasted = formatSpan(wait.since, null, now.getTime());
  return t({
    zh: `磁盘从 ${since} 起偏低，已经 ${lasted}`,
    en: `The disk has been low since ${since}, for ${lasted} now`,
  });
}

/**
 * `diskWaitText` with since when the disk has been low, on the queued Run's card: 「在等磁盘空间：
 * ~/.ares1 所在的磁盘只剩 1.20 GB，从 09:30 起偏低」.
 */
export function diskWaitCardText(
  wait: Pick<DiskWait, 'path' | 'freeBytes' | 'disks' | 'since'>,
  now = new Date(),
): string {
  const since = formatTime(wait.since, now);
  return t({
    zh: `${diskWaitText(wait)}，从 ${since} 起偏低`,
    en: `${diskWaitText(wait)}, low since ${since}`,
  });
}

/**
 * What a Run waiting for room on the disks (`waitingForDisk`) means, and how it ends: by itself,
 * once the disk has `okBytes` left again; nothing a human does to the Run lets it through.
 */
export function diskWaitNote(wait: Pick<DiskWait, 'lowBytes' | 'okBytes'>): string {
  const low = formatBytes(wait.lowBytes);
  const ok = formatBytes(wait.okBytes);
  return t({
    zh: `Master 写的磁盘（数据目录、worktrees/、tmp/ 和各仓库）有一个剩余空间低于 ${low}；现在开工，这个 Run 多半会在建工作目录、安装依赖、构建或写日志时因为空间不够而失败，白白花钱，还要消耗重试和重做次数。所以所有排队的 Run 都先不开始：它在队列里等，不占名额，不算失败，也不消耗重试和重做次数。已经在执行的 Run 照常做完。请清理这个磁盘（不用的文件、包管理器和构建的缓存等）；剩余空间回到 ${ok} 以上时，Master 记下空间恢复，这个 Run 自动接着做。`,
    en: `A disk the Master writes to (its data directory, worktrees/, tmp/ and the repos) has less than ${low} left; started now, this Run would most likely fail for want of room making its working directory, installing, building or writing logs, spending money and using up its retries and redos for nothing. So no queued Run starts: this one waits in the queue, taking no place: this is not a failure, and no retry or redo is used up. Runs already executing go on to the end. Free up room on the disk (unused files, the caches of package managers and builds); once it has ${ok} or more left, the Master records it has room again and this Run goes on by itself.`,
  });
}

/**
 * 「准备命令碰到磁盘写满」: which step of a Run failed for a full disk (`EnospcStep`), the start of
 * the words of its `run.waiting_disk` with `reason` enospc and of its `run.requeued_enospc`.
 * Without a step known, the Run's.
 */
function enospcStepText(step: EnospcStep | undefined): string {
  switch (step) {
    case 'setup':
      return t({ zh: '准备命令碰到磁盘写满', en: 'The setup commands ran into a full disk' });
    case 'check':
      return t({ zh: '检查命令碰到磁盘写满', en: 'The verify commands ran into a full disk' });
    case 'merge':
      return t({
        zh: '合并目标分支时碰到磁盘写满',
        en: 'Merging the target branch ran into a full disk',
      });
    case 'internal':
      return t({ zh: 'Master 内部碰到磁盘写满', en: 'The Master itself ran into a full disk' });
    default:
      return t({ zh: '这个 Run 碰到磁盘写满', en: 'This Run ran into a full disk' });
  }
}

/**
 * The words of a `run.waiting_disk` event, from its data (`diskWaitData`): what the Run waits for,
 * and that it goes on by itself. With `reason` enospc, the Run was not passed by in the queue but
 * sent back to it, a step of it having failed for a full disk: which step first, and that it goes
 * on from where it stopped. null when its data cannot be read.
 */
function diskWaitEventText(data: Record<string, unknown>): string | null {
  const wait = diskWaitData(data);
  if (!wait) return null;
  if (wait.reason === ENOSPC_REASON) {
    const ok = formatBytes(wait.okBytes);
    return t({
      zh: `${enospcStepText(wait.step)}。${diskWaitText(wait)}。这个 Run 已回到队列，不算失败，不返工，不消耗返工、重试和重做次数；磁盘剩余空间回到 ${ok} 以上后从停下的地方自动接着做`,
      en: `${enospcStepText(wait.step)}. ${diskWaitText(wait)}. This Run went back to the queue, with no rework: this is not a failure, and no rework, retry or redo is used up. It goes on by itself from where it stopped once the disk has ${ok} or more left`,
    });
  }
  return t({
    zh: `${diskWaitText(wait)}。这个 Run 在队列里等，不占名额，不算失败，不消耗重试和重做次数；磁盘剩余空间回到 ${formatBytes(wait.okBytes)} 以上后自动接着做`,
    en: `${diskWaitText(wait)}. This Run waits in the queue, taking no place: this is not a failure, and no retry or redo is used up. It goes on by itself once the disk has ${formatBytes(wait.okBytes)} or more left`,
  });
}

/**
 * The words of a `run.requeued_enospc` event, from its data (`enospcRequeueData`): which step
 * failed for a full disk, that the Master found room on the disks all the same, and that the Run
 * starts that step again at once, nothing used up. null when its data cannot be read.
 */
function enospcRequeueText(data: Record<string, unknown>): string | null {
  const requeue = enospcRequeueData(data);
  if (!requeue) return null;
  return t({
    zh: `${enospcStepText(requeue.step)}，但马上再查一次，磁盘空间是够的（可能是临时文件一时把磁盘写满了）。这个 Run 回到队列，马上从停下的地方重新开始，不算失败，不返工，不消耗返工、重试和重做次数`,
    en: `${enospcStepText(requeue.step)}, but a look at the disks right after found room enough (a temporary file may have filled the disk for a moment). This Run went back to the queue and starts again at once from where it stopped, with no rework: this is not a failure, and no rework, retry or redo is used up`,
  });
}

/** The longest part of a skipped related repo's error a `run.related_snapshots` text shows. */
const RELATED_ERROR_SHOWN = 200;

/**
 * The words of a `run.related_snapshots` event, from its data (`relatedSnapshotsData`): the
 * related repos whose read-only snapshots the round's agents read, each `name@commit`, those
 * reused from an earlier round or attempt marked so, and those that got none this round, with the
 * first line of why. null when its data cannot be read.
 */
function relatedSnapshotsText(data: Record<string, unknown>): string | null {
  const event = relatedSnapshotsData(data);
  if (!event) return null;
  const given = event.repos.map((r) => {
    const at = `${r.name}@${shortSha(r.commit)}`;
    if (!r.reused) return at;
    return t({ zh: `${at}（沿用已有快照）`, en: `${at} (reused)` });
  });
  const skipped = (event.skipped ?? []).map((s) => {
    const firstLine = (s.error.split('\n').find((line) => line.trim()) ?? '').trim();
    const why =
      firstLine.length > RELATED_ERROR_SHOWN
        ? `${firstLine.slice(0, RELATED_ERROR_SHOWN - 1)}…`
        : firstLine;
    if (!why) return s.name;
    return t({ zh: `${s.name}（${why}）`, en: `${s.name} (${why})` });
  });
  const shown =
    given.length > 0
      ? t({
          zh: `相关仓库快照：${join(given)}`,
          en: `Related repo snapshots: ${join(given)}`,
        })
      : '';
  if (skipped.length === 0) return shown;
  if (!shown) {
    return t({
      zh: `没能准备相关仓库快照，这一轮的 Agent 读不到：${join(skipped)}`,
      en: `No related repo snapshot could be prepared, so this round's agents go without: ${join(skipped)}`,
    });
  }
  return t({
    zh: `${shown}；没能准备快照，这一轮的 Agent 读不到：${join(skipped)}`,
    en: `${shown}; no snapshot could be prepared of the rest, so this round's agents go without: ${join(skipped)}`,
  });
}

/**
 * 「执行中 2 / 上限 3」: how many Runs execute across all repos (`executing`) against config.yaml's
 * `concurrency.max_runs`; `allRepos` when the list shows one repo only, so the count is not
 * taken for that repo's.
 */
export function executingOfMaxText(executing: number, maxRuns: number, allRepos = false): string {
  return allRepos
    ? t({
        zh: `所有仓库执行中 ${executing} / 上限 ${maxRuns}（concurrency.max_runs）`,
        en: `${executing} of at most ${maxRuns} executing across all repos (concurrency.max_runs)`,
      })
    : t({
        zh: `执行中 ${executing} / 上限 ${maxRuns}（concurrency.max_runs）`,
        en: `${executing} of at most ${maxRuns} executing (concurrency.max_runs)`,
      });
}

/**
 * 「预计 14:05:00 自动重做，开始第 2 次尝试」: when the issue of a failed Run (its `attempt`) is
 * redone as a new Run (`RunDetail.redoAt`). Once that time has passed, the redo starts at the next
 * check, unless today's automatic spending is at its limit or the work switch is off.
 */
export function redoText(redoAt: string, attempt: number, now = new Date()): string {
  const next = attempt + 1;
  if (Date.parse(redoAt) <= now.getTime()) {
    return t({
      zh: `下一次检查时自动重做，开始第 ${next} 次尝试`,
      en: `To be redone automatically at the next check, as attempt ${next}`,
    });
  }
  const at = formatTime(redoAt, now);
  return t({
    zh: `预计 ${at} 自动重做，开始第 ${next} 次尝试`,
    en: `To be redone automatically at ${at}, as attempt ${next}`,
  });
}

/**
 * Why the raw logs of the Run's executions can no longer be opened: the Master deletes them once
 * the Run ended over RAW_LOG_KEEP_DAYS ago (`runRawLogsExpired`); the agent output still shows
 * from the events kept beside them. null while they are kept.
 */
export function rawLogPrunedText(
  run: Pick<Run, 'status' | 'issue' | 'finishedAt'>,
  now = new Date(),
): string | null {
  if (!runRawLogsExpired(run, now.getTime())) return null;
  return t({
    zh: `原始日志已超过保留期（Run 结束 ${RAW_LOG_KEEP_DAYS} 天后）被删除`,
    en: `The raw log was deleted once past retention (${RAW_LOG_KEEP_DAYS} days after the Run ended)`,
  });
}

const SELECTION_REASONS: readonly AgentSelection['reason'][] = [
  'first',
  'fit',
  'highest',
  'unavailable',
];

/**
 * 「阶段 implement 第 1 轮：按难度 mid，从候选（a、b、c）里选了 b……」: who a round of a stage with
 * `agent_candidates` went to and why (`agent.selected`, `AgentSelection`); null when the data is
 * not of that shape.
 */
function agentSelectedText(data: EventRow['data']): string | null {
  const { stageId, round, agentId, difficulty, reason, candidates, outOfQuota } = data;
  const why = SELECTION_REASONS.find((r) => r === reason);
  if (
    typeof stageId !== 'string' ||
    typeof round !== 'number' ||
    typeof agentId !== 'string' ||
    !why ||
    !Array.isArray(candidates) ||
    !candidates.every((c) => typeof c === 'string')
  ) {
    return null;
  }
  const text = agentChoiceText(stageId, round, agentId, difficulty, why, candidates);
  if (text === null) return null;
  const skipped =
    Array.isArray(outOfQuota) && outOfQuota.every((c) => typeof c === 'string') ? outOfQuota : [];
  if (skipped.length === 0) return text;
  // Every candidate that could run the round was out of quota: chosen as if none were.
  if (skipped.includes(agentId)) {
    return `${text}${t({
      zh: `（能用的候选 ${join(skipped)} 都额度用尽，仍按原来的规则挑）`,
      en: ` (the usable candidates, ${join(skipped)}, are all out of quota, so the usual rules picked one all the same)`,
    })}`;
  }
  return `${text}${t({
    zh: `（跳过了额度用尽的 ${join(skipped)}）`,
    en: ` (passing over ${join(skipped)}, out of quota)`,
  })}`;
}

/**
 * 「Agent coder 额度用尽，换到 Agent coder2 接着做……」: why a task went to another agent
 * (`task.agent_switched`), by its `reason`: `rate_limited` (`on_rate_limit: switch_agent`; with
 * when the agent left is expected back, and whether it was started at all), `unavailable` (the
 * agent cannot run), or none, as a switch after errors records it (`on_agent_error:
 * switch_agent`). null when the data is not of that shape.
 */
function agentSwitchedText(data: EventRow['data'], now: Date): string | null {
  const { from, to, reason, retryAt, unavailable, quotaKnown } = data;
  if (typeof from !== 'string' || typeof to !== 'string') return null;
  if (reason === 'rate_limited') {
    const back =
      typeof retryAt === 'string'
        ? t({
            zh: `（${from} 预计 ${formatTime(retryAt, now)} 恢复）`,
            en: ` (${from} is expected back at ${formatTime(retryAt, now)})`,
          })
        : '';
    const text = t({
      zh: `Agent ${from} 额度用尽，换到 Agent ${to} 接着做${back}`,
      en: `Agent ${from} is out of quota, so Agent ${to} carries on${back}`,
    });
    const known =
      quotaKnown === true
        ? t({
            zh: '：已知它额度用尽，没有启动它',
            en: ': it was known to be out of quota, so it was not started',
          })
        : '';
    return t({
      zh: `${text}${known}。不算出错，不消耗重试和重做次数`,
      en: `${text}${known}. This is not an error: no retry or redo is used up`,
    });
  }
  if (reason === 'unavailable') {
    const why =
      unavailable === 'read_only_unsupported'
        ? t({ zh: '它的 CLI 不支持只读', en: 'its CLI cannot run read-only' })
        : t({
            zh: '它不存在、未启用或没有对应的 Adapter',
            en: 'it does not exist, is disabled or has no adapter',
          });
    return t({
      zh: `Agent ${from} 无法执行（${why}），换到 Agent ${to} 接着做`,
      en: `Agent ${from} cannot run (${why}), so Agent ${to} carries on`,
    });
  }
  return t({
    zh: `Agent ${from} 出错且重试用完，换到 Agent ${to} 接着做`,
    en: `Agent ${from} kept failing after its retries, so Agent ${to} carries on`,
  });
}

/** `agentSelectedText` before what it says of the candidates out of quota. */
function agentChoiceText(
  stageId: string,
  round: number,
  agentId: string,
  difficulty: unknown,
  why: AgentSelection['reason'],
  candidates: string[],
): string | null {
  const level = DIFFICULTIES.find((d) => d === difficulty);
  const list = join(candidates);
  const where = t({
    zh: `阶段 ${stageId} 第 ${round} 轮：`,
    en: `Stage ${stageId}, round ${round}: `,
  });
  switch (why) {
    case 'fit':
      if (!level) return null;
      return `${where}${t({
        zh: `按难度 ${level}，从候选（${list}）里选了 ${agentId}：档次够用、成本最低`,
        en: `by difficulty ${level}, ${agentId} was picked from the candidates (${list}) as the cheapest whose tier is enough`,
      })}`;
    case 'highest':
      if (!level) return null;
      return `${where}${t({
        zh: `按难度 ${level}，候选（${list}）里没有档次够的，选了档次最高的 ${agentId}`,
        en: `by difficulty ${level}, none of the candidates (${list}) has a tier that high, so ${agentId}, the highest tier, was picked`,
      })}`;
    case 'first':
      return `${where}${t({
        zh: `需求评估没有给出难度，用候选（${list}）里第一个能用的 ${agentId}`,
        en: `the assessment gave no difficulty, so ${agentId}, the first usable of the candidates (${list}), was picked`,
      })}`;
    case 'unavailable':
      return `${where}${t({
        zh: `候选（${list}）都不能跑这个阶段，先交给第一个 ${agentId}，之后按 on_agent_error 处理`,
        en: `none of the candidates (${list}) can run this stage, so it goes to the first, ${agentId}, and on_agent_error decides what follows`,
      })}`;
  }
}

/** 「失败」: how a Run ended, as the reason the Master closed its pull request gives it. */
function prCloseReasonText(reason: PrCloseReason): string {
  switch (reason) {
    case 'failed':
      return t({ zh: '失败', en: 'it failed' });
    case 'cancelled':
      return t({ zh: '被终止', en: 'it was cancelled' });
    case 'issue_closed':
      return t({ zh: 'issue 被关掉，Run 随之终止', en: 'its issue was closed' });
    case 'restarted':
      return t({
        zh: 'issue 的内容改了，按新内容重新开始',
        en: "its issue's text changed, so it was started over",
      });
    case 'dropped':
      return t({ zh: '需求评估决定不做', en: 'the requirement assessment dropped it' });
    case 'target_fixed':
      return t({
        zh: '要修的目标分支已被别的方式修好，Run 随之终止',
        en: 'the target branch it was to fix was fixed another way',
      });
  }
}

/**
 * The code host of an event about a Run's pull request (`github.pr_*`): GitLab's and Gitea's carry
 * it in their data (`platform: 'gitlab'` / `'gitea'`), GitHub's go without.
 */
function pullRequestEventPlatform(data: Record<string, unknown>): HostPlatform {
  return data.platform === 'gitlab' || data.platform === 'gitea' ? data.platform : 'github';
}

/**
 * The events of delivering through a pull request (deliver: pr; deliver: mr, a merge request on
 * GitLab) in words: the merge stage waits for it (`merge.pr_pending`, in the words of the code
 * host the Run goes with, `platform`), it was opened, merged or closed on its code host, sent back
 * for more work, updated with the reworked commits, a review on it ignored, or, once the Run ended
 * without completing, closed by the Master or found merged or closed already (`github.pr_*`, in
 * the words of the code host the event names, `pullRequestEventPlatform`); null for other events
 * and data not of that shape.
 */
function pullRequestEventText(
  event: Pick<EventRow, 'type' | 'data'>,
  platform: HostPlatform,
): string | null {
  const { target, number, base, mergeCommit, head } = event.data;
  if (event.type === 'merge.pr_pending') {
    if (typeof target !== 'string') return null;
    const { short, long, deliver } = changeRequestTerms(platform);
    return t({
      zh: `检查已通过，这个仓库通过 ${short} 交付（deliver: ${deliver}）：不合并进本地的 ${target}，等推送 Run 的分支、开 ${short}`,
      en: `The checks passed and this repo delivers through ${long}s (deliver: ${deliver}): nothing is merged into the local ${target}; the Run's branch is to be pushed and a ${long} opened`,
    });
  }
  if (typeof number !== 'number') return null;
  const on = pullRequestEventPlatform(event.data);
  const { host, short, long } = changeRequestTerms(on);
  /** 「PR #12」, 「MR !12」. */
  const pr = prName({ number }, on);
  switch (event.type) {
    case 'github.pr_opened':
      return typeof base === 'string'
        ? t({
            zh: `推送了 Run 的分支，${pr} 等着合并到 ${base}`,
            en: `The Run's branch was pushed; ${pr} waits to be merged into ${base}`,
          })
        : null;
    case 'github.pr_merged':
      return typeof mergeCommit === 'string'
        ? t({
            zh: `${pr} 在 ${host} 上合并了（合并提交 ${shortSha(mergeCommit)}），本地目标分支已快进`,
            en: `${pr} was merged on ${host} (merge commit ${shortSha(mergeCommit)}), and the local target branch fast-forwarded`,
          })
        : t({
            zh: `${pr} 在 ${host} 上合并了，本地目标分支已快进`,
            en: `${pr} was merged on ${host}, and the local target branch fast-forwarded`,
          });
    case 'github.pr_closed':
      return t({
        zh: `${pr} 没合并就被关掉了，Run 结束为失败`,
        en: `${pr} was closed without being merged, so the Run ended as failed`,
      });
    case 'github.pr_closed_by_master': {
      const reason = PR_CLOSE_REASONS.find((r) => r === event.data.reason);
      if (!reason) return null;
      return t({
        zh: `Run 没做完就结束了（${prCloseReasonText(reason)}），${pr} 不会再更新：Master 关掉了它，并在 ${short} 上说明了原因`,
        en: `The Run ended unfinished (${prCloseReasonText(reason)}), so ${pr} gets no more updates: the Master closed it and said why on it`,
      });
    }
    case 'github.pr_found_closed':
      if (event.data.state === 'merged') {
        return t({
          zh: `Run 没做完就结束了，它的 ${pr} 在 ${host} 上已经合并，Master 没有动它`,
          en: `The Run ended unfinished, and its ${pr} was already merged on ${host}; the Master left it as it is`,
        });
      }
      if (event.data.state === 'closed') {
        return t({
          zh: `Run 没做完就结束了，它的 ${pr} 在 ${host} 上已经关掉，不用 Master 再关`,
          en: `The Run ended unfinished, and its ${pr} was already closed on ${host}; nothing for the Master to close`,
        });
      }
      return null;
    case 'github.pr_rework': {
      const rework = pullRequestRework(event.data);
      if (!rework) return null;
      const why = prReworkReasonText(rework, on);
      const at = rework.head
        ? t({ zh: `（提交 ${shortSha(rework.head)}）`, en: ` (commit ${shortSha(rework.head)})` })
        : t({ zh: ' ', en: '' });
      const merge = rework.kinds.includes('conflict')
        ? t({
            zh: '；回到的是 Agent 阶段时，那一轮先合并目标分支、解决冲突',
            en: '; when that is an agent stage, its round starts by merging the target branch to resolve the conflict',
          })
        : '';
      return t({
        zh: `${pr}${at}需要返工：${why}。Run 带着这些反馈回到合并阶段的 on_fail 指向的阶段（计入回退上限 max_loops，用完后按 on_exhausted 处理）${merge}，改好后推送到同一个 ${short}`,
        en: `${pr}${at} needs more work: ${why}. The Run goes back with this feedback to the stage the merge stage's on_fail names (counted toward max_loops; past them, on_exhausted decides)${merge}, and the changes are pushed to the same ${long}`,
      });
    }
    case 'github.pr_updated':
      return typeof head === 'string'
        ? t({
            zh: `返工后的提交已推送到 ${pr}（head ${shortSha(head)}），${short} 接着等合并`,
            en: `The reworked commits were pushed to ${pr} (head ${shortSha(head)}), which waits to be merged again`,
          })
        : t({
            zh: `返工后的提交已推送到 ${pr}，${short} 接着等合并`,
            en: `The reworked commits were pushed to ${pr}, which waits to be merged again`,
          });
    case 'github.pr_review_ignored': {
      const { reviewer, association } = event.data;
      if (reviewer !== null && typeof reviewer !== 'string') return null;
      if (typeof association !== 'string') return null;
      const who = reviewer ? `@${reviewer}` : t({ zh: '已删除的账号', en: 'a deleted account' });
      // Who counts: a GitHub repo's members; a GitLab project's from Developer up; those with
      // write access to a Gitea repo.
      const member =
        on === 'gitlab'
          ? t({
              zh: '不是项目里 Developer 及以上的成员',
              en: 'not a member of the project from Developer up',
            })
          : on === 'gitea'
            ? t({ zh: '对仓库没有写权限', en: 'without write access to the repo' })
            : t({ zh: '不是仓库成员', en: 'not a member of the repo' });
      return t({
        zh: `${pr} 上 ${who}（${association}）要求修改，但${member}：评审已忽略，不触发返工，内容也不交给 Agent`,
        en: `The review by ${who} (${association}) asking for changes on ${pr} was ignored, as they are ${member}: it triggers no rework, and its text goes to no agent`,
      });
    }
    default:
      return null;
  }
}

/**
 * 「@alice 在 issue 上用 /ares1 retry 重试了」: what a human did with a command on the Run's issue
 * (the one event of each with `source: 'issue'`), and how many commands on it were not carried
 * out because their authors are not trusted. null for other events, and for the same events
 * from the dashboard.
 */
export function issueCommandEventText(event: Pick<EventRow, 'type' | 'data'>): string | null {
  if (event.type === 'issue.commands_ignored') {
    const { count } = event.data;
    if (typeof count !== 'number') return null;
    return t({
      zh: `issue 上有 ${count} 条命令的作者不是仓库成员，没有执行`,
      en: `${count} command${count === 1 ? '' : 's'} on the issue by non-members of the repo ${count === 1 ? 'was' : 'were'} not carried out`,
    });
  }
  const { source, author } = event.data;
  if (source !== 'issue' || (author !== null && typeof author !== 'string')) return null;
  // Each English text opens with who wrote the command.
  const who = author ? `@${author}` : t({ zh: '已删除的账号', en: 'A deleted account' });
  switch (event.type) {
    case 'approval.approved':
      return t({
        zh: `${who} 在 issue 上用 /ares1 approve 批准了`,
        en: `${who} approved with /ares1 approve on the issue`,
      });
    case 'approval.rejected':
      return t({
        zh: `${who} 在 issue 上用 /ares1 reject 驳回了`,
        en: `${who} rejected with /ares1 reject on the issue`,
      });
    case 'run.retry':
      return event.data.kind === 'untrusted_issue'
        ? t({
            zh: `${who} 在 issue 上用 /ares1 confirm 确认了需求`,
            en: `${who} confirmed the requirement with /ares1 confirm on the issue`,
          })
        : t({
            zh: `${who} 在 issue 上用 /ares1 retry 重试了`,
            en: `${who} retried with /ares1 retry on the issue`,
          });
    case 'run.resumed':
      return t({
        zh: `${who} 在 issue 上用 /ares1 resume 让暂停的 Run 继续`,
        en: `${who} resumed the paused Run with /ares1 resume on the issue`,
      });
    case 'run.status':
      return event.data.status === 'cancelled'
        ? t({
            zh: `${who} 在 issue 上用 /ares1 cancel 终止了 Run`,
            en: `${who} cancelled the Run with /ares1 cancel on the issue`,
          })
        : null;
    default:
      return null;
  }
}

/** Whether the stage an event names (`data.stageId`) is an acceptance stage of `stages`. */
const ofAcceptance = (
  event: Pick<EventRow, 'data'>,
  stages: readonly Pick<StageDef, 'id' | 'kind'>[],
) => stages.find((s) => s.id === event.data.stageId)?.kind === 'acceptance';

/**
 * The events of a stage's service (`serve: true`): ready, not ready, or none for want of a start
 * command. An acceptance stage's is for its agent, a command stage's (or one of no known kind,
 * as before acceptance stages could have one) for its commands. null for other events.
 */
function serviceEventText(
  event: Pick<EventRow, 'type' | 'data'>,
  stages: readonly Pick<StageDef, 'id' | 'kind'>[],
): string | null {
  const acceptance = ofAcceptance(event, stages);
  if (event.type === 'stage.no_service') {
    return acceptance
      ? t({
          zh: '这个验收阶段要为 Run 起服务（serve: true），但仓库没有登记服务启动命令：Agent 不起服务，运行项目自己的命令去核对，环境里也没有 PORT 和 ARES1_SERVICE_URL',
          en: "This acceptance stage starts a service for the Run (serve: true), but the repo registers no start command: the agent checks without a service by running the project's own commands, without PORT or ARES1_SERVICE_URL",
        })
      : t({
          zh: '这个命令阶段要为 Run 起服务（serve: true），但仓库没有登记服务启动命令：命令照常运行，没有服务，也不给 PORT 和 ARES1_SERVICE_URL',
          en: 'This command stage starts a service for the Run (serve: true), but the repo registers no start command: the commands run as usual, without a service, PORT or ARES1_SERVICE_URL',
        });
  }
  if (event.type === 'stage.service_ready') {
    const { url } = event.data;
    if (typeof url !== 'string') return null;
    return acceptance
      ? t({
          zh: `服务在 ${url} 就绪，交给验收 Agent 对着它核对；Agent 结束后停掉`,
          en: `The service is ready at ${url}, for the acceptance agent to check against; it stops once the agent is done`,
        })
      : t({
          zh: `服务在 ${url} 就绪，开始运行这一阶段的命令（用 $PORT 和 $ARES1_SERVICE_URL 访问它）；命令跑完后停掉`,
          en: `The service is ready at ${url}, so the stage's commands run, reaching it through $PORT and $ARES1_SERVICE_URL; it stops once they are done`,
        });
  }
  if (event.type === 'stage.service_not_ready') {
    const { reason, exitCode } = event.data;
    const why =
      reason === 'timeout'
        ? t({ zh: '过了就绪超时', en: 'it timed out' })
        : reason === 'error'
          ? t({
              zh: 'Master 没能启动它：拿不到空闲端口，或写不了服务日志',
              en: 'the Master could not start it: no free port, or its log could not be written',
            })
          : typeof exitCode === 'number'
            ? t({
                zh: `启动命令提前退出，退出码 ${exitCode}`,
                en: `the start command exited early with code ${exitCode}`,
              })
            : t({ zh: '启动命令提前退出', en: 'the start command exited early' });
    return acceptance
      ? t({
          zh: `服务没有就绪（${why}）：不启动验收 Agent；原因和服务输出的末尾见这一阶段没通过的检查「启动服务」`,
          en: `The service did not become ready (${why}), so the acceptance agent does not start; the stage's failed check "Start the service" has why and the end of its output`,
        })
      : t({
          zh: `服务没有就绪（${why}）：这一阶段的命令不运行；原因和服务输出的末尾见这一阶段没通过的检查「启动服务」`,
          en: `The service did not become ready (${why}), so the stage's commands do not run; the stage's failed check "Start the service" has why and the end of its output`,
        });
  }
  return null;
}

/**
 * A service a previous Master left running on this machine, whose process group the Master ended
 * (`service.leftover_killed`): on the Run's page (`run`), or among the Master's events when the
 * Run is no longer there (`master`), naming it by the id in the data. Fields the data lacks are
 * left out.
 */
export function leftoverServiceKilledText(
  data: EventRow['data'],
  where: 'run' | 'master' = 'run',
): string {
  const { pgid, command, runId } = data;
  const group = typeof pgid === 'number' ? ` ${pgid}` : '';
  const started =
    typeof command === 'string' && command !== ''
      ? t({ zh: `（启动命令 \`${command}\`）`, en: ` (start command \`${command}\`)` })
      : '';
  const of =
    where === 'run'
      ? t({ zh: '这个 Run 的服务', en: "this Run's service" })
      : typeof runId === 'string' && runId !== ''
        ? t({ zh: `Run ${runId} 的服务`, en: `the service of Run ${runId}` })
        : t({ zh: '一个 Run 的服务', en: 'the service of a Run' });
  return t({
    zh: `上一个 Master 没停掉${zhAfter(of)}就退出了（崩溃、被强行结束或机器断电），留下的进程组${group}${started}已经结束`,
    en: `A previous Master stopped without stopping ${of} (it crashed, was killed or the machine lost power); the process group${group} it left${started} was ended`,
  });
}

/**
 * What a review or an acceptance left in the worktree and the Master dropped, as they change no
 * code (`review.changes_discarded` / `acceptance.changes_discarded`): its commits, uncommitted
 * changes, and the Run's branch checked out again when it had switched away. null for other
 * events.
 */
function checkerDiscardText(event: Pick<EventRow, 'type' | 'data'>): string | null {
  const review = event.type === 'review.changes_discarded';
  if (!review && event.type !== 'acceptance.changes_discarded') return null;
  const { fromHead, discardedCommits, uncommitted, checkedOut } = event.data;
  if (typeof fromHead !== 'string') return null;
  const commits = Array.isArray(discardedCommits) ? discardedCommits.length : 0;
  const parts = [
    ...(commits > 0
      ? [t({ zh: `${commits} 个提交`, en: `${commits} ${commits === 1 ? 'commit' : 'commits'}` })]
      : []),
    ...(uncommitted === true ? [t({ zh: '未提交的改动', en: 'uncommitted changes' })] : []),
  ];
  // With the space Chinese text leaves after a Latin word: 「验收 Agent 留下的」.
  const who = review
    ? t({ zh: '评审者', en: 'the reviewer' })
    : t({ zh: '验收 Agent ', en: 'the acceptance agent' });
  const pieces: string[] = [];
  if (parts.length > 0) {
    // 「留下的 2 个提交」 but 「留下的未提交的改动」.
    const space = commits > 0 ? ' ' : '';
    pieces.push(
      t({
        zh: `丢掉了${who}留下的${space}${join(parts)}`,
        en: `what ${who} left (${join(parts)}) was dropped`,
      }),
    );
  }
  if (checkedOut === null || typeof checkedOut === 'string') {
    const where =
      checkedOut === null
        ? t({ zh: '游离的 HEAD', en: 'a detached HEAD' })
        : t({ zh: `分支 ${checkedOut}`, en: `the branch ${checkedOut}` });
    pieces.push(
      t({
        zh: `${who}切到了${where}，已切回 Run 的分支`,
        en: `${who} had switched to ${where}, so the Run's branch was checked out again`,
      }),
    );
  }
  const sha = shortSha(fromHead);
  return review
    ? t({
        zh: `评审不改代码：${[...pieces, `工作目录回到评审开始时的提交 ${sha}`].join('；')}`,
        en: `A review changes no code: ${[...pieces, `the working directory is back on ${sha}, where the review started`].join('; ')}`,
      })
    : t({
        zh: `验收不改代码：${[...pieces, `工作目录回到验收开始时的提交 ${sha}`].join('；')}`,
        en: `An acceptance changes no code: ${[...pieces, `the working directory is back on ${sha}, where the acceptance started`].join('; ')}`,
      });
}

/**
 * The service of a stage round with `serve: true` (`StageServiceView`) in a sentence, for its
 * stage on the Run's page: where it answered and who used it, why there is none, or that it did
 * not become ready. `kind`: its stage's; an acceptance stage's service is for its agent, a
 * command stage's for its commands. `executing`: whether its round still executes in a running
 * Run, so that a service that answered may still be up and is spoken of in the present; else it
 * has been stopped (the stage ended, or the Run was paused or stopped).
 */
export function serviceNote(
  view: Pick<StageServiceView, 'state' | 'url'>,
  kind: StageDef['kind'] | undefined,
  executing: boolean,
): string {
  const acceptance = kind === 'acceptance';
  switch (view.state) {
    case 'ready': {
      const url = view.url ?? '';
      if (executing) {
        return acceptance
          ? t({
              zh: `服务在 ${url} 就绪，验收 Agent 正对着它核对；阶段结束后停掉，这个地址随之失效`,
              en: `The service is ready at ${url}, and the acceptance agent is checking against it; it stops when the stage ends, and the address with it`,
            })
          : t({
              zh: `服务在 ${url} 就绪，命令正通过 $PORT 和 $ARES1_SERVICE_URL 访问它；阶段结束后停掉，这个地址随之失效`,
              en: `The service is ready at ${url}, and the commands reach it through $PORT and $ARES1_SERVICE_URL; it stops when the stage ends, and the address with it`,
            });
      }
      return acceptance
        ? t({
            zh: `服务曾在 ${url} 就绪，验收 Agent 对着它核对过；服务已经停掉，这个地址随之失效`,
            en: `The service was ready at ${url}, and the acceptance agent checked against it; it has been stopped since, and the address with it`,
          })
        : t({
            zh: `服务曾在 ${url} 就绪，命令通过 $PORT 和 $ARES1_SERVICE_URL 访问过它；服务已经停掉，这个地址随之失效`,
            en: `The service was ready at ${url}, and the commands reached it through $PORT and $ARES1_SERVICE_URL; it has been stopped since, and the address with it`,
          });
    }
    case 'not_ready':
      return acceptance
        ? t({
            zh: '服务没有就绪，验收 Agent 没有启动；服务日志的末尾写着它的输出',
            en: 'The service did not become ready, so the acceptance agent did not start; the end of its log has its output',
          })
        : t({
            zh: '服务没有就绪，这一阶段的命令没有运行；服务日志的末尾写着它的输出',
            en: "The service did not become ready, so the stage's commands did not run; the end of its log has its output",
          });
    case 'starting':
      return acceptance
        ? t({
            zh: '正在启动服务，就绪后再启动验收 Agent',
            en: 'Starting the service; the acceptance agent starts once it is ready',
          })
        : t({
            zh: '正在启动服务，就绪后再运行这一阶段的命令',
            en: "Starting the service; the stage's commands run once it is ready",
          });
    case 'none':
      return acceptance
        ? t({
            zh: '仓库没有登记服务启动命令，没有起服务：Agent 运行项目自己的命令去核对',
            en: "The repo registers no start command, so no service was started: the agent checks with the project's own commands",
          })
        : t({
            zh: '仓库没有登记服务启动命令，没有起服务：命令照常运行，没有 PORT 和 ARES1_SERVICE_URL',
            en: 'The repo registers no start command, so no service was started: the commands run as usual, without PORT or ARES1_SERVICE_URL',
          });
  }
}

/**
 * The end of a stage round's service log as the Run's page shows it: terminal colors and lines a
 * carriage return wrote over taken out, and a first line saying the log goes on before when it
 * was cut.
 */
export function serviceLogText(view: Pick<StageServiceView, 'log' | 'logTruncated'>): string {
  const text = view.log.split('\n').map(stripAnsi).join('\n');
  if (!view.logTruncated) return text;
  return `${t({ zh: '…（前面的省略了）', en: '…(earlier lines left out)' })}\n${text}`;
}

/**
 * The event in words, for the events list, from its structured data; null for events that only
 * show their data. `platform`: the code host the Run goes with (`runPlatform`), named where an
 * event is about its commits, and whose words the merge stage's wait for a pull request uses (a
 * merge request on GitLab); the events about the pull request itself name their own. `stages`:
 * the Run's template's stages, which tell what kind of stage an event about one is (a command
 * stage's service is for its commands, an acceptance stage's for its agent).
 */
export function eventText(
  event: Pick<EventRow, 'type' | 'data'>,
  now = new Date(),
  platform: HostPlatform = 'github',
  stages: readonly Pick<StageDef, 'id' | 'kind'>[] = [],
): string | null {
  if (event.type === 'agent.selected') return agentSelectedText(event.data);
  const command = issueCommandEventText(event);
  if (command !== null) return command;
  const service = serviceEventText(event, stages);
  if (service !== null) return service;
  if (event.type === 'service.leftover_killed') return leftoverServiceKilledText(event.data);
  const discarded = checkerDiscardText(event);
  if (discarded !== null) return discarded;
  if (event.type === 'task.rate_limited') {
    const { agentId, retryAt, quotaKnown } = event.data;
    if (typeof agentId === 'string' && typeof retryAt === 'string') {
      const text = rateLimitText({ kind: 'rate_limited', agentId, retryAt }, now);
      if (quotaKnown !== true) return text;
      // Waited before the agent started: its quota was known to be used up.
      return t({
        zh: `${text}：已知它额度用尽，没有启动它白试一次`,
        en: `${text}: it is known to be out of quota, so it was not started only to hit the limit again`,
      });
    }
  }
  if (event.type === 'task.agent_switched') return agentSwitchedText(event.data, now);
  if (event.type === 'task.unreachable') {
    const { agentId, retryAt, since, delayMs } = event.data;
    if (typeof agentId === 'string' && typeof retryAt === 'string') {
      const text = rateLimitText(
        {
          kind: 'unreachable',
          agentId,
          retryAt,
          since: typeof since === 'string' ? since : undefined,
        },
        now,
      );
      const wait =
        typeof delayMs === 'number' && delayMs > 0
          ? t({
              zh: `（等 ${formatMinutes(delayMs / 60_000)}）`,
              en: ` (in ${formatMinutes(delayMs / 60_000)})`,
            })
          : '';
      return t({
        zh: `${text}${wait}。不算出错，不消耗重试和重做次数，也不换 Agent`,
        en: `${text}${wait}. This is not an error: no retry or redo is used up, and no other agent takes over`,
      });
    }
  }
  if (event.type === 'run.waiting_conflict') {
    const { blockedBy, paths } = event.data;
    if (
      typeof blockedBy === 'string' &&
      Array.isArray(paths) &&
      paths.length > 0 &&
      paths.every((p) => typeof p === 'string')
    ) {
      const wait = conflictWaitText({ runId: blockedBy, paths });
      return t({
        zh: `${wait}。这个 Run 在队列里等，不占名额，等它合并或结束后接着做，不重新评估`,
        en: `${wait}. This Run waits in the queue, taking no place, and goes on once that one has merged or ended, without being assessed again`,
      });
    }
  }
  if (event.type === TARGET_WAIT_EVENT) {
    const text = targetWaitEventText(event.data);
    if (text !== null) return text;
  }
  if (event.type === DISK_WAIT_EVENT) {
    const text = diskWaitEventText(event.data);
    if (text !== null) return text;
  }
  if (event.type === ENOSPC_REQUEUE_EVENT) {
    const text = enospcRequeueText(event.data);
    if (text !== null) return text;
  }
  if (event.type === RELATED_SNAPSHOTS_EVENT) {
    const text = relatedSnapshotsText(event.data);
    if (text !== null) return text;
  }
  if (event.type === 'run.blocked' && event.data.kind === 'environment') {
    const { missing, image } = event.data;
    const container = containerProblemKind(event.data.container);
    if (typeof missing === 'string' && container) {
      const text = missingCommandText(
        missing,
        container,
        typeof image === 'string' ? image : undefined,
      );
      // Nothing on this machine tells when an image, or what it holds, is fixed.
      return container === 'docker'
        ? t({
            zh: `${text}：命令要在镜像的容器里运行，没能运行，这不是代码的问题，不返工，也不消耗返工和重做次数；找到 docker 或 Master 重启后自动接着做`,
            en: `${text}: the commands run in containers of the image and could not run, which is no fault of the code, so there is no rework and no rework or redo is used up; the Run goes on by itself once docker is found or the Master restarts`,
          })
        : t({
            zh: `${text}：命令没能在容器里运行，这不是代码的问题，不返工，也不消耗返工和重做次数；处理好后在看板上重试，或者 Master 重启、仓库登记的镜像改了之后接着做`,
            en: `${text}: the commands could not run in a container, which is no fault of the code, so there is no rework and no rework or redo is used up; once it is fixed, the Run goes on when retried on the dashboard, when the Master restarts or when the repo's registered image changes`,
          });
    }
    if (typeof missing === 'string') {
      return t({
        zh: `${missingCommandText(missing)}：命令没能运行，这不是代码的问题，不返工，也不消耗返工和重做次数；找到它或 Master 重启后自动接着做`,
        en: `${missingCommandText(missing)}: the commands could not run, which is no fault of the code, so there is no rework and no rework or redo is used up; the Run goes on by itself once it is found or the Master restarts`,
      });
    }
  }
  if (event.type === 'environment.resumed') {
    const { missing, reason, image } = event.data;
    const container = containerProblemKind(event.data.container);
    if (reason === 'image') {
      return t({
        zh: '仓库登记的镜像改了，重新运行之前没能在容器里运行的命令',
        en: "The repo's registered image changed, so the commands that could not run in a container run again",
      });
    }
    if (container && typeof missing === 'string') {
      const text = missingCommandText(
        missing,
        container,
        typeof image === 'string' ? image : undefined,
      );
      return reason === 'restart'
        ? t({
            zh: `Master 重启了，重新运行之前没能在容器里运行的命令（${text}）`,
            en: `The Master restarted, so the commands that could not run in a container (${text}) run again`,
          })
        : t({
            zh: '本机又能找到 docker 了，自动接着做',
            en: 'docker is found on this machine again, so the Run goes on by itself',
          });
    }
    const what =
      typeof missing === 'string' ? missing : t({ zh: '缺的命令', en: 'the missing program' });
    return reason === 'restart'
      ? t({
          zh: `Master 重启了，在新的运行环境里重新运行之前因为找不到 ${what} 没能运行的命令`,
          en: `The Master restarted, so the commands that could not find ${what} run again in its environment`,
        })
      : t({
          zh: `运行环境里又能找到 ${what} 了，自动接着做`,
          en: `${what} is found in the environment again, so the Run goes on by itself`,
        });
  }
  const pr = pullRequestEventText(event, platform);
  if (pr !== null) return pr;
  if (event.type === 'run.merge_remote_obsolete') {
    const { remote, target } = event.data;
    if (typeof remote === 'string' && typeof target === 'string') {
      const sha = shortSha(remote);
      // A local backlog repo's merge Run merges a commit of its git remote (platform: 'git'),
      // named as the data has it; the others go by the code host the Run goes with.
      const from = eventHost(event.data);
      const git = from.platform === 'git' ? from : null;
      const host = platformName(platform);
      // 「要合并的 GitHub 提交 abc1234」, 「要合并的远端仓库 origin 上的提交 abc1234」.
      const commit = git ? zhRemote(git.remoteName, `上的提交 ${sha}`) : ` ${host} 提交 ${sha}`;
      return t({
        zh: `${target} 已经有了这个 Run 要合并的${commit}（Master 自己合并了，或者别的 Run 合并了进去），没什么要合并的了：不再启动 Agent，Run 直接完成`,
        en: `${target} has the commit ${sha} from ${git ? enRemote(git.remoteName) : host} this Run was to merge already (the Master merged it by itself, or another Run did), so nothing is left to merge: the Run completed without starting another agent`,
      });
    }
  }
  if (event.type === 'task.verify_resumed') {
    return t({
      zh: 'Agent 的改动还在工作目录里，只重新运行检查命令',
      en: "The agent's changes are still in the worktree, so only the verify commands run again",
    });
  }
  if (event.type === 'review.discard_deferred') {
    return t({
      zh: '评审中途停下时，没能丢掉评审者留下的改动、把工作目录放回评审开始时的提交；Run 再开始执行时先补做，再检查工作目录、重新评审',
      en: 'When the review stopped halfway, what the reviewer left could not be dropped to put the working directory back where the review started; the Run does it first when it next starts executing, before its working directory is checked and the review runs again',
    });
  }
  if (event.type === 'acceptance.discard_deferred') {
    return t({
      zh: '验收中途停下时，没能丢掉验收 Agent 留下的改动、把工作目录放回验收开始时的提交；Run 再开始执行时先补做，再检查工作目录、重新验收',
      en: 'When the acceptance stopped halfway, what its agent left could not be dropped to put the working directory back where the acceptance started; the Run does it first when it next starts executing, before its working directory is checked and the acceptance runs again',
    });
  }
  const { reason, supersededBy, proposalId } = event.data;
  // Attempts at a local proposal rather than at an issue.
  const ofProposal = typeof proposalId === 'string';
  if (reason === 'superseded' && typeof supersededBy === 'string') {
    if (event.type === 'workspace.removed') {
      return t({
        zh: `同一${ofProposal ? '提案' : ' issue '}的 Run ${supersededBy} 已完成，自动删掉了这次失败留下的工作目录和分支`,
        en: `Run ${supersededBy} of the same ${ofProposal ? 'proposal' : 'issue'} completed, so the working directory and branch this failed Run kept were removed automatically`,
      });
    }
    if (event.type === 'workspace.cleanup_failed') {
      return t({
        zh: `同一${ofProposal ? '提案' : ' issue '}的 Run ${supersededBy} 已完成，但没能自动删掉这次失败留下的工作目录和分支，请在「工作区」页手动清理`,
        en: `Run ${supersededBy} of the same ${ofProposal ? 'proposal' : 'issue'} completed, but the working directory and branch this failed Run kept could not be removed automatically; clean them up by hand on the Workspaces page`,
      });
    }
  }
  if (event.type === 'run.iteration_closed') {
    const { iteration } = event.data;
    const which = typeof iteration === 'number' ? ` #${iteration}` : '';
    return t({
      zh: `所属迭代${which ? `${which} ` : ''}被人关掉了，这个 Run 随之终止，它的 issue 关成不做`,
      en: `Its iteration${which} was closed by a human, so this Run was terminated and its issue closed as not planned`,
    });
  }
  if (event.type === 'run.iteration_cancelled') {
    return t({
      zh: '所属迭代被人在看板上终止了，这个 Run 随之终止',
      en: 'Its iteration was cancelled on the dashboard, so this Run was terminated',
    });
  }
  if (event.type === TARGET_REPAIR_CANCELLED_EVENT) {
    const cancelled = targetRepairCancelledData(event.data);
    const on = cancelled
      ? t({
          zh: `在提交 ${shortSha(cancelled.commit)} 上`,
          en: ` on commit ${shortSha(cancelled.commit)}`,
        })
      : '';
    return t({
      zh: `这个 Run 要修的目标分支已经${on}被别的方式修好了（比如有人直接在目标分支上修好），不再需要，已自动终止；它的修复需求随之关掉`,
      en: `The target branch this Run was to fix was fixed another way${on} (someone fixed it on the branch directly, say), so it was no longer needed and was terminated automatically; its requirement to fix it is closed with it`,
    });
  }
  const { newRun } = event.data;
  if (event.type === 'run.goal_changed' && typeof newRun === 'string') {
    return t({
      zh: `issue 的标题或正文改了，这次 Run 按的是旧内容，已自动终止；按新内容开始了 Run ${newRun}`,
      en: `The issue's title or body changed, so this Run, which worked from the old text, was terminated automatically; Run ${newRun} started on the new one`,
    });
  }
  if (reason === 'goal_changed' && typeof newRun === 'string') {
    if (event.type === 'workspace.removed') {
      return t({
        zh: `issue 改过后由 Run ${newRun} 按新内容重做，自动删掉了这次 Run 的工作目录和分支`,
        en: `Run ${newRun} redoes the changed issue from the start, so this Run's working directory and branch were removed automatically`,
      });
    }
    if (event.type === 'workspace.cleanup_failed') {
      return t({
        zh: `issue 改过后由 Run ${newRun} 按新内容重做，但没能自动删掉这次 Run 的工作目录和分支，请在「工作区」页手动清理`,
        en: `Run ${newRun} redoes the changed issue from the start, but this Run's working directory and branch could not be removed automatically; clean them up by hand on the Workspaces page`,
      });
    }
  }
  const { keptRun } = event.data;
  if (reason === 'retries_exhausted' && typeof keptRun === 'string') {
    if (event.type === 'workspace.removed') {
      return t({
        zh: `${ofProposal ? '提案' : 'issue '}用完了重做次数，只保留最后一次尝试 ${keptRun} 的工作目录和分支，自动删掉了这次的`,
        en: `The ${ofProposal ? 'proposal' : 'issue'} used up its attempts, so only the last one, Run ${keptRun}, keeps its working directory and branch; this Run's were removed automatically`,
      });
    }
    if (event.type === 'workspace.cleanup_failed') {
      return t({
        zh: `${ofProposal ? '提案' : 'issue '}用完了重做次数，只保留最后一次尝试 ${keptRun} 的工作目录和分支，但没能自动删掉这次的，请在「工作区」页手动清理`,
        en: `The ${ofProposal ? 'proposal' : 'issue'} used up its attempts, so only the last one, Run ${keptRun}, keeps its working directory and branch, but this Run's could not be removed automatically; clean them up by hand on the Workspaces page`,
      });
    }
  }
  return null;
}

export interface DiscussionItem {
  /** Who said it: the assessment (with its round) or a human. */
  title: string;
  tone: Tone;
  text: string;
  at: string;
  /** What else happened to it, e.g. comments on the issue that were not taken as replies. */
  note?: string;
}

/**
 * The code host a Run goes with: its issue's (`RunIssue.platform`); for a Run of no issue, such as
 * one the Master created to merge the target branch's new commits, its repo's source of
 * requirements (`source`, from `repoSourceOf`); GitHub otherwise. The rule is `runPlatform` of
 * src/config/flow.ts, which the Master's texts go by too.
 */
export function runPlatform(
  run: Pick<Run, 'issue'>,
  source: Pick<RepoSourceView, 'source'> | null,
): HostPlatform {
  return runPlatformOf(run, source?.source);
}

/** How to answer the assessment's questions on the Run's issue, on the code host it is on. */
export function issueReplyHint(platform: HostPlatform): string {
  const host = platformName(platform);
  return t({
    zh: `可以直接在 issue 上回复（只认仓库成员和 Master 所用账号的回复），Master 下次检查 ${host} 时会带着回复重新评估；也可以在这里回复。`,
    en: `You can reply on the issue (only replies by members of the repo and the account the Master uses count): the Master reassesses with your reply the next time it checks ${host}. Or reply here.`,
  });
}

/**
 * 「issue 上有 2 条非仓库成员的评论，没有当作回复」: comments after the assessment's questions by
 * people the Master does not trust.
 */
export function ignoredCommentsText(n: number): string {
  return t({
    zh: `issue 上有 ${n} 条非仓库成员的评论，没有当作回复，也不会交给 Agent`,
    en: `${n} comment${n === 1 ? '' : 's'} on the issue by non-members of the repo ${n === 1 ? 'was' : 'were'} not taken as ${n === 1 ? 'a reply' : 'replies'} and ${n === 1 ? 'does' : 'do'} not go to the agents`,
  });
}

/**
 * 「issue 作者 @x（NONE）不是仓库成员……」: what the Run page says about an issue written by
 * someone the Master does not trust; null when it trusts the author (or did not check).
 */
export function untrustedIssueText(issue: Run['issue']): string | null {
  const untrusted = issue?.untrusted;
  if (!untrusted) return null;
  const who = untrusted.author
    ? `@${untrusted.author}`
    : t({ zh: '已删除的账号', en: 'a deleted account' });
  const role = untrusted.association;
  if (untrusted.confirmedAt === null) {
    return t({
      zh: `issue 的作者 ${who}（${role}）不是仓库成员：目标是建 Run 时 issue 的内容，要你确认后才交给 Agent。`,
      en: `The issue's author ${who} (${role}) is not a member of the repo: the goal is the issue as it was when the Run was created, and goes to the agents only once you confirm it.`,
    });
  }
  return t({
    zh: `issue 的作者 ${who}（${role}）不是仓库成员：目标是建 Run 时 issue 的内容，${formatTime(untrusted.confirmedAt)} 由人确认后才交给 Agent。`,
    en: `The issue's author ${who} (${role}) is not a member of the repo: the goal is the issue as it was when the Run was created, confirmed by a human at ${formatTime(untrusted.confirmedAt)} before it went to the agents.`,
  });
}

/** The discussion, oldest first, as the Run detail lists it. */
export function discussionItems(discussion: readonly DiscussionEntry[]): DiscussionItem[] {
  let round = 0;
  return discussion.map((e) => {
    if (e.role === 'human') {
      return {
        title: t({
          zh: `人的回复（${e.source === 'issue' ? 'issue 上' : '看板上'}）`,
          en: `Human reply (${e.source === 'issue' ? 'on the issue' : 'on the dashboard'})`,
        }),
        tone: 'neutral',
        text: e.text,
        at: e.at,
      };
    }
    if (e.role === 'timeout') {
      return { ...formatReplyTimeout(e), tone: 'muted', at: e.at };
    }
    round++;
    const what =
      e.verdict === 'ask'
        ? e.proposedDrop
          ? t({
              zh: '认为不该做，请人确认',
              en: 'Thinks it should not be done; asks a human to confirm',
            })
          : verdictLabel('ask')
        : conclusionLabel(e);
    return {
      title: t({ zh: `第 ${round} 轮评估：${what}`, en: `Assessment round ${round}: ${what}` }),
      tone: e.verdict === 'ask' ? 'attention' : e.verdict === 'go' ? 'success' : 'muted',
      text: formatAssessment(e),
      at: e.at,
      ...(e.ignoredComments ? { note: ignoredCommentsText(e.ignoredComments) } : {}),
    };
  });
}
