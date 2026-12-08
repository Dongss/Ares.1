import type { RepoView } from '../../../src/api/types.js';
import { TARGET_HEALTH_EVENTS, type TargetHealth } from '../../../src/config/flow.js';
import { t } from '../../../src/i18n.js';
import type { TargetBrokenPhase } from '../../../src/store/types.js';
import { formatSpan, formatTime, shortSha } from './format.js';

// A repo's target branch broken by itself (`targetBranchHealth`, the API's `targetHealth`): what
// the Repos page says under the repo, the Home page's list of such repos and the Events page's
// texts share these words.

/** How a broken target branch is broken: the `targetHealth` of a repo that is not ok. */
export type BrokenTarget = Extract<TargetHealth, { status: 'broken' }>;

/** A repo whose target branch is broken by itself now. */
export interface BrokenRepo {
  repoId: string;
  name: string;
  health: BrokenTarget;
}

/**
 * The repos whose target branch is broken by itself now, the one broken longest first, then by
 * name; none when every repo's is ok.
 */
export function brokenRepos(
  repos: readonly Pick<RepoView, 'id' | 'name' | 'targetHealth'>[],
): BrokenRepo[] {
  const broken: BrokenRepo[] = [];
  for (const repo of repos) {
    const health = repo.targetHealth;
    if (health.status === 'broken') broken.push({ repoId: repo.id, name: repo.name, health });
  }
  return broken.sort(
    (a, b) => a.health.since.localeCompare(b.health.since) || a.name.localeCompare(b.name),
  );
}

/** Whether an event of this type changes some repo's `targetHealth` (`TARGET_HEALTH_EVENTS`). */
export function targetHealthOutdatedBy(type: string): boolean {
  return (TARGET_HEALTH_EVENTS as readonly string[]).includes(type);
}

/** 「准备命令」 / "setup command", 「检查命令」 / "verify command"; a command of neither, 「命令」. */
export function targetPhaseLabel(phase: TargetBrokenPhase | null): string {
  switch (phase) {
    case 'setup':
      return t({ zh: '准备命令', en: 'setup command' });
    case 'verify':
      return t({ zh: '检查命令', en: 'verify command' });
    default:
      return t({ zh: '命令', en: 'command' });
  }
}

/** The title of what the Repos page says under a repo whose target branch is broken by itself. */
export function targetBrokenTitle(): string {
  return t({ zh: '目标分支本身坏了', en: 'The target branch is broken by itself' });
}

/** 「在提交 abc12345 上，检查命令 `npm test` 失败」 / "On commit abc12345, the verify command…". */
export function targetBrokenWhat(health: BrokenTarget): string {
  const phase = targetPhaseLabel(health.phase);
  return t({
    zh: `在提交 ${shortSha(health.commit)} 上，${phase} \`${health.command}\` 失败`,
    en: `On commit ${shortSha(health.commit)}, the ${phase} \`${health.command}\` fails`,
  });
}

/** 「从 12-07 09:30 起，已经 1 小时 5 分」 / "Since 12-07 09:30, for 1h 5m now". */
export function targetBrokenSince(health: BrokenTarget, now = new Date()): string {
  const since = formatTime(health.since, now);
  const lasted = formatSpan(health.since, null, now.getTime());
  return t({ zh: `从 ${since} 起，已经 ${lasted}`, en: `Since ${since}, for ${lasted} now` });
}

/**
 * What a broken target branch means and what happens next: no Run's changes broke it, Runs go on
 * as they would, and the Master looks again once the branch moves on.
 */
export function targetBrokenNote(): string {
  return t({
    zh: 'Run 的这条命令失败后，Master 在它的基线提交上另建干净的工作目录重新跑，同样失败，所以不是 Run 的改动弄坏的。Run 照常返工或结束。目标分支前进后（合并、拉取到新提交），Master 在新的头提交上再跑这条命令，通过就记为修好。',
    en: "After this command failed in a Run, the Master ran it again on the Run's base commit in a clean worktree, where it failed as well, so no Run's changes broke it. Runs still rework or end as they would. Once the target branch moves on (a merge, new commits pulled), the Master runs the command again on its new head and records the branch fixed when it passes.",
  });
}

/** The label of the end of the failing command's output. */
export function targetOutputLabel(): string {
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

/** What the Home page panel says of every repo it lists. */
export function brokenReposNote(): string {
  return t({
    zh: '这些命令在目标分支上本身就失败，不是哪个 Run 的改动弄坏的；修好之前，用到它们的 Run 都会碰上同样的失败。目标分支前进后 Master 会再跑一次，通过就从这里消失。',
    en: "These commands fail on the target branch by themselves, not because of any Run's changes; until they are fixed, the Runs that run them meet the same failure. Once the branch moves on, the Master runs them again, and a repo leaves this list when its command passes.",
  });
}

/** One line of the Home page panel: 「demo：在提交 abc12345 上，检查命令 `npm test` 失败」. */
export function brokenRepoLine(repo: BrokenRepo): string {
  const what = targetBrokenWhat(repo.health);
  return t({
    zh: `${repo.name}：${what}`,
    en: `${repo.name}: ${what.charAt(0).toLowerCase()}${what.slice(1)}`,
  });
}
