import type { RepoView } from '../../../src/api/types.js';
import {
  TARGET_CI_EVENT,
  TARGET_HEALTH_EVENTS,
  TARGET_REPAIR_STATE_EVENTS,
  type TargetHealth,
  type TargetRepairState,
} from '../../../src/config/flow.js';
import { t, zhAfter } from '../../../src/i18n.js';
import { targetCiHost, targetCiName } from '../../../src/notify/notice.js';
import type { EventRow, HostPlatform, TargetBrokenPhase } from '../../../src/store/types.js';
import { formatSpan, formatTime, shortSha } from './format.js';
import { relatedOutdatedBy } from './related.js';
import { href } from './router.js';
import { type ChecksText, checksPlain, checksText } from './target-ci.js';

// A repo's target branch broken by itself (`targetBranchHealth`, the API's `targetHealth`): what
// the Repos page says under the repo, the Home page's list of such repos and the Events page's
// texts share these words. So does the requirement the Master filed to fix it (the API's
// `targetRepair`), which the Home page tells under the repo.

/** How a broken target branch is broken: the `targetHealth` of a repo that is not ok. */
export type BrokenTarget = Extract<TargetHealth, { status: 'broken' }>;

/** A repo whose target branch is broken by itself now. */
export interface BrokenRepo {
  repoId: string;
  name: string;
  health: BrokenTarget;
  /** The requirement filed to fix it for this time broken; null for none (yet). */
  repair: TargetRepairState | null;
}

/**
 * The repos whose target branch is broken by itself now: those whose requirement to fix it waits
 * for a human to accept it first, since nothing moves until somebody does; then the one broken
 * longest first, then by name. None when every repo's is ok.
 */
export function brokenRepos(
  repos: readonly Pick<RepoView, 'id' | 'name' | 'targetHealth' | 'targetRepair'>[],
): BrokenRepo[] {
  const broken: BrokenRepo[] = [];
  for (const repo of repos) {
    const health = repo.targetHealth;
    if (health.status !== 'broken') continue;
    broken.push({ repoId: repo.id, name: repo.name, health, repair: repo.targetRepair });
  }
  const waits = (repo: BrokenRepo) => (repo.repair?.waiting ? 0 : 1);
  return broken.sort(
    (a, b) =>
      waits(a) - waits(b) ||
      a.health.since.localeCompare(b.health.since) ||
      a.name.localeCompare(b.name),
  );
}

/** Whether an event of this type changes some repo's `targetHealth` (`TARGET_HEALTH_EVENTS`). */
export function targetHealthOutdatedBy(type: string): boolean {
  return (TARGET_HEALTH_EVENTS as readonly string[]).includes(type);
}

/**
 * Whether a live event changes what a repo is (`RepoView`): its target branch's health, the
 * requirement to fix it filed or closed (`TARGET_REPAIR_STATE_EVENTS`), a Run created to fix it
 * (`run.created` with `fixesTarget`: accepted, by a human or not), a local proposal rejected
 * (the requirement to fix it no longer waits), its target branch's CI changed
 * (`repo.target_ci`), or a removed repo taken out of its related repos (`relatedOutdatedBy`).
 */
export function repoViewOutdatedBy(e: Pick<EventRow, 'type' | 'data'>): boolean {
  if ((TARGET_REPAIR_STATE_EVENTS as readonly string[]).includes(e.type)) return true;
  if (e.type === TARGET_CI_EVENT || relatedOutdatedBy(e)) return true;
  if (e.type === 'run.created') return e.data.fixesTarget === true;
  return e.type === 'proposal.rejected';
}

/** How the Home page tells the requirement to fix a broken repo's target branch. */
export interface TargetRepairLine {
  /** It waits for a human to accept it: told first, and so that it catches the eye. */
  waiting: boolean;
  /** 「修复目标分支的需求 #7」 / "Issue #7 to fix the target branch", linked to `href`. */
  name: string;
  /** The issue on its code host, or the proposal on the Issues page. */
  href: string;
  /** `href` leads off the dashboard: the issue on its code host (GitHub, GitLab or Gitea). */
  external: boolean;
  /** What became of it, after the name: waits for you, accepted (with its Run). */
  status: string;
  /** Its Run, linked after `status`; null for none. */
  runId: string | null;
}

/** The requirement to fix a broken repo's target branch as the Home page tells it. */
export function targetRepairLine(repair: TargetRepairState): TargetRepairLine {
  const issue = repair.issue;
  const name = issue
    ? t({
        zh: `修复目标分支的需求 #${issue.number}`,
        en: `Issue #${issue.number} to fix the target branch`,
      })
    : t({ zh: '修复目标分支的提案', en: 'The proposal to fix the target branch' });
  const link = issue
    ? { href: issue.url, external: true }
    : { href: href.proposal(repair.proposalId ?? ''), external: false };
  return {
    waiting: repair.waiting,
    name,
    ...link,
    status: targetRepairStatus(repair),
    runId: repair.waiting ? null : repair.runId,
  };
}

/** What became of the requirement to fix a target branch, after its name. */
function targetRepairStatus(repair: TargetRepairState): string {
  if (repair.waiting) {
    // Not accepted at once: the repo's auto-accept is off, or the day's budget was spent.
    return repair.issue
      ? t({
          zh: '等你采纳：给它加上 ares1:ready 标签，修复 Run 就开工',
          en: 'waits for you to accept it: label it ares1:ready and its Run starts',
        })
      : t({
          zh: '等你采纳：在「需求」页采纳它，修复 Run 就开工',
          en: 'waits for you to accept it on the Issues page, and its Run starts',
        });
  }
  if (repair.runId) {
    return repair.auto
      ? t({ zh: '已自动采纳，修复 Run：', en: 'accepted automatically; its Run:' })
      : t({ zh: '已采纳，修复 Run：', en: 'accepted; its Run:' });
  }
  return repair.auto
    ? t({
        zh: '已自动采纳，修复 Run 马上建出来',
        en: 'accepted automatically; its Run is about to be created',
      })
    : t({ zh: '没有被采纳', en: 'was not accepted' });
}

/**
 * 「准备命令」 / "setup command", 「检查命令」 / "verify command", 「平台上的 CI 检查」 / "CI checks
 * on the code host"; an unknown phase, 「命令」.
 */
export function targetPhaseLabel(phase: TargetBrokenPhase | null): string {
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

/** The title of what the Repos page says under a repo whose target branch is broken by itself. */
export function targetBrokenTitle(): string {
  return t({ zh: '目标分支本身坏了', en: 'The target branch is broken by itself' });
}

/**
 * 「在提交 abc12345 上，检查命令 `npm test` 失败」 / "On commit abc12345, the verify command…";
 * broken by the CI on the code host, 「在提交 abc12345 上，GitHub 上的 CI 没通过：build、test」,
 * the platform named when the health says (`targetCiName`), the failed checks each linked when it
 * has them (`ChecksText`).
 */
export function targetBrokenWhatText(health: BrokenTarget): ChecksText {
  const sha = shortSha(health.commit);
  if (health.phase === 'ci') {
    const ci = targetCiName(health.platform);
    return checksText(
      (names) =>
        t({
          zh: `在提交 ${sha} 上，${ci} 没通过：${names}`,
          en: `On commit ${sha}, ${ci} fails: ${names}`,
        }),
      health.command,
      health.checks,
    );
  }
  const phase = targetPhaseLabel(health.phase);
  const before = t({
    zh: `在提交 ${sha} 上，${phase} \`${health.command}\` 失败`,
    en: `On commit ${sha}, the ${phase} \`${health.command}\` fails`,
  });
  return { before, checks: [], after: '' };
}

/** `targetBrokenWhatText` as plain text, the checks' names unlinked. */
export function targetBrokenWhat(health: BrokenTarget): string {
  return checksPlain(targetBrokenWhatText(health));
}

/** 「从 12-07 09:30 起，已经 1 小时 5 分」 / "Since 12-07 09:30, for 1h 5m now". */
export function targetBrokenSince(health: BrokenTarget, now = new Date()): string {
  const since = formatTime(health.since, now);
  const lasted = formatSpan(health.since, null, now.getTime());
  return t({ zh: `从 ${since} 起，已经 ${lasted}`, en: `Since ${since}, for ${lasted} now` });
}

/**
 * What a broken target branch means and what happens next: no Run's changes broke it, Runs go on
 * as they would, and the Master looks again once the branch moves on. Broken by the CI on the code
 * host (`phase` ci): the repo follows its CI (`watch_ci`), whose failed checks are to be looked at
 * on that platform (`platform`, when the health says), not run on this machine, and the CI passing
 * on a newer commit tells it fixed.
 */
export function targetBrokenNote(phase?: TargetBrokenPhase, platform?: HostPlatform): string {
  if (phase === 'ci') {
    if (!platform) {
      return t({
        zh: '这个仓库开了 watch_ci：目标分支这个提交在代码平台（GitHub、GitLab 或 Gitea）上的 CI 检查失败了，就记为目标分支坏了。修好之前，这个仓库的 Run 停下来等，只有修复目标分支的 Run 照常做。平台上的 CI 在目标分支更新的提交上通过，就记为修好。',
        en: "This repo has watch_ci on: the CI checks of this commit of the target branch failed on the code host (GitHub, GitLab or Gitea), so the branch counts as broken. Until it is fixed, the repo's Runs stop and wait, except the one fixing the target branch. Once the CI on the code host passes on a newer commit of the branch, it is recorded fixed.",
      });
    }
    const ci = targetCiName(platform);
    const host = targetCiHost(platform);
    return t({
      zh: `这个仓库开了 watch_ci：目标分支这个提交在${zhAfter(ci)} 没通过，就记为目标分支坏了。失败的是 ${host} 上的检查，不是本机的准备命令或检查命令，到 ${host} 上看它们。修好之前，这个仓库的 Run 停下来等，只有修复目标分支的 Run 照常做。${ci} 在目标分支更新的提交上通过，就记为修好。`,
      en: `This repo has watch_ci on: ${ci} failed on this commit of the target branch, so the branch counts as broken. What failed are checks on ${host}, not a setup or verify command of this machine: see them there. Until it is fixed, the repo's Runs stop and wait, except the one fixing the target branch. Once ${ci} passes on a newer commit of the branch, it is recorded fixed.`,
    });
  }
  return t({
    zh: 'Run 的这条命令失败后，Master 在它的基线提交上另建干净的工作目录重新跑，同样失败，所以不是 Run 的改动弄坏的。修好之前，这个仓库的 Run 停下来等，只有修复目标分支的 Run 照常做。目标分支前进后（合并、拉取到新提交），Master 在新的头提交上再跑这条命令，通过就记为修好。',
    en: "After this command failed in a Run, the Master ran it again on the Run's base commit in a clean worktree, where it failed as well, so no Run's changes broke it. Until it is fixed, the repo's Runs stop and wait, except the one fixing the target branch. Once the target branch moves on (a merge, new commits pulled), the Master runs the command again on its new head and records the branch fixed when it passes.",
  });
}

/** The label of the end of the failing command's output (`outputTail`). */
export function targetOutputLabel(phase?: TargetBrokenPhase): string {
  // Broken by the CI on the code host, the event keeps each failed check's conclusion and link,
  // with the end of its log where the code host gave one.
  if (phase === 'ci') {
    return t({
      zh: '失败检查的结论、链接和日志末尾',
      en: "The failed checks' conclusions, links and log ends",
    });
  }
  return t({ zh: '输出末尾', en: 'End of the output' });
}

/** The Home page panel's title: the repos whose target branch is broken by itself, counted. */
export function brokenReposTitle(count: number): string {
  return t({
    zh: count === 1 ? '仓库的目标分支本身坏了' : `${count} 个仓库的目标分支本身坏了`,
    en:
      count === 1
        ? "A repo's target branch is broken by itself"
        : `The target branches of ${count} repos are broken by themselves`,
  });
}

/**
 * What the Home page panel says of every repo it lists, by what broke them (`broken`): a command
 * failing on this machine, the CI on the code host (phase ci, a repo with `watch_ci`), or both
 * kinds among them. Only the CI's words for repos all broken by it: no command to run here.
 */
export function brokenReposNote(broken: readonly Pick<BrokenRepo, 'health'>[]): string {
  const byCi = broken.filter((repo) => repo.health.phase === 'ci').length;
  if (byCi > 0 && byCi === broken.length) {
    return t({
      zh: '这些仓库开了 watch_ci，目标分支在平台（GitHub、GitLab 或 Gitea）上的 CI 没通过，不是哪个 Run 的改动弄坏的，也不是本机的准备命令或检查命令失败：到平台上看失败的检查。修好之前，这个仓库的 Run 停下来等，只有修复目标分支的 Run 照常做：Master 每次坏建一条修复需求交给 Agent 去修，仓库开了自动采纳时直接采纳，没开时等你采纳。平台上的 CI 在目标分支更新的提交上通过，仓库就从这里消失。',
      en: "These repos have watch_ci on, and the CI of their target branch fails on the platform (GitHub, GitLab or Gitea): no Run's changes broke it, and no setup or verify command fails on this machine: see the failed checks there. Until it is fixed, the repo's Runs stop and wait, except the one fixing the target branch: each time a branch breaks, the Master files a requirement for an agent to fix it, accepted at once under the repo's auto-accept and otherwise waiting for you to accept it. A repo leaves this list once the CI passes on a newer commit of its target branch.",
    });
  }
  if (byCi > 0) {
    return t({
      zh: '这些仓库的目标分支本身就坏了，不是哪个 Run 的改动弄坏的：有的是准备命令或检查命令在目标分支上本身就失败，有的是开了 watch_ci 的仓库在平台（GitHub、GitLab 或 Gitea）上的 CI 没通过，要到平台上看失败的检查。修好之前，这个仓库的 Run 停下来等，只有修复目标分支的 Run 照常做：Master 每次坏建一条修复需求交给 Agent 去修，仓库开了自动采纳时直接采纳，没开时等你采纳。命令失败的，目标分支前进后 Master 会再跑一次，通过就从这里消失；CI 没通过的，等平台上的 CI 在更新的提交上通过才消失。',
      en: "The target branches of these repos are broken by themselves, not by any Run's changes: for some, a setup or verify command fails on the target branch by itself; for others, with watch_ci on, the CI fails on the platform (GitHub, GitLab or Gitea), whose failed checks are to be seen there. Until it is fixed, the repo's Runs stop and wait, except the one fixing the target branch: each time a branch breaks, the Master files a requirement for an agent to fix it, accepted at once under the repo's auto-accept and otherwise waiting for you to accept it. A repo broken by a command leaves this list once the branch moves on and the Master finds the command passing; one broken by its CI, once that CI passes on a newer commit.",
    });
  }
  return t({
    zh: '这些命令在目标分支上本身就失败，不是哪个 Run 的改动弄坏的。修好之前，这个仓库的 Run 停下来等，只有修复目标分支的 Run 照常做：Master 每次坏建一条修复需求交给 Agent 去修，仓库开了自动采纳时直接采纳，没开时等你采纳。目标分支前进后 Master 会再跑一次，通过就从这里消失。开了 watch_ci 的仓库因平台上的 CI 检查失败而坏的，等平台上的 CI 在更新的提交上通过才消失。',
    en: "These commands fail on the target branch by themselves, not because of any Run's changes. Until they are fixed, the repo's Runs stop and wait, except the one fixing the target branch: each time a branch breaks, the Master files a requirement for an agent to fix it, accepted at once under the repo's auto-accept and otherwise waiting for you to accept it. Once the branch moves on, the Master runs the command again, and a repo leaves this list when it passes. A repo with watch_ci broken by its CI checks on the code host leaves it once that CI passes on a newer commit.",
  });
}

/**
 * One line of the Home page panel: 「demo：在提交 abc12345 上，检查命令 `npm test` 失败」;
 * broken by its CI, 「demo：在提交 abc12345 上，GitHub 上的 CI 没通过：build、test」, the checks
 * each linked when the health has them (`ChecksText`).
 */
export function brokenRepoText(repo: Pick<BrokenRepo, 'name' | 'health'>): ChecksText {
  const what = targetBrokenWhatText(repo.health);
  const before = what.before;
  return {
    ...what,
    before: t({
      zh: `${repo.name}：${before}`,
      en: `${repo.name}: ${before.charAt(0).toLowerCase()}${before.slice(1)}`,
    }),
  };
}

/** `brokenRepoText` as plain text, the checks' names unlinked. */
export function brokenRepoLine(repo: Pick<BrokenRepo, 'name' | 'health'>): string {
  return checksPlain(brokenRepoText(repo));
}
