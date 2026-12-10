import type {
  BacklogRepoStatus,
  GitHubRepoStatus,
  GitHubStatus,
  RepoSourceView,
  UpgradeStatus,
} from '../../../src/api/types.js';
import {
  type AutoAcceptRule,
  acceptSplit,
  changeRequestTerms,
  PROPOSAL_SIZES,
  type ProposalKind,
  type ProposalSize,
  RISKS,
  type Risk,
  repoDeliversByPr,
} from '../../../src/config/flow.js';
import { join, t } from '../../../src/i18n.js';
import { enRemote, zhRemote } from '../../../src/notify/notice.js';
import type {
  HostPlatform,
  RunIssue,
  ScoutGap,
  ScoutProposal,
  ScoutStatus,
} from '../../../src/store/types.js';
import { formatCost, formatMinutes, formatTime, shortSha, type Tone } from './format.js';

// Display helpers for the issues of a code host (GitHub, GitLab or Gitea) and AI scouts. Labels are
// getters, so they are picked in the language in use when read, not when this module is imported.

/** A badge whose label is picked in the language in use when read. */
export function badge(zh: string, en: string, tone: Tone): { readonly label: string; tone: Tone } {
  return {
    get label() {
      return t({ zh, en });
    },
    tone,
  };
}

export const SCOUT_STATUS: Record<ScoutStatus, { readonly label: string; tone: Tone }> = {
  running: badge('侦察中', 'Scouting', 'active'),
  completed: badge('已完成', 'Done', 'success'),
  failed: badge('失败', 'Failed', 'danger'),
  interrupted: badge('被中断', 'Interrupted', 'muted'),
  rate_limited: badge('额度用尽/限流', 'Out of quota / rate-limited', 'attention'),
  unreachable: badge('连不上 API', 'API unreachable', 'attention'),
};

export const RISK: Record<ScoutProposal['risk'], { readonly label: string; tone: Tone }> = {
  low: badge('风险低', 'Low risk', 'success'),
  mid: badge('风险中', 'Medium risk', 'attention'),
  high: badge('风险高', 'High risk', 'danger'),
};

export const CATEGORY: Readonly<Record<ScoutProposal['category'], string>> = {
  get bug() {
    return t({ zh: '缺陷', en: 'Bug' });
  },
  get feature() {
    return t({ zh: '新功能', en: 'Feature' });
  },
  get improvement() {
    return t({ zh: '改进', en: 'Improvement' });
  },
  get docs() {
    return t({ zh: '文档', en: 'Docs' });
  },
  get test() {
    return t({ zh: '测试', en: 'Tests' });
  },
  get refactor() {
    return t({ zh: '重构', en: 'Refactor' });
  },
};

/**
 * What two goals are compared by: no whitespace anywhere (half- or full-width) and no trailing
 * punctuation, Chinese or not. Only these small slips are ignored; case, synonyms and meaning are
 * left alone.
 */
const goalKey = (goal: string) =>
  goal.replace(/\s+/g, '').replace(/[。．.，,；;：:！!？?、]+$/, '');

/**
 * A scout's gaps grouped by the README goal they stand in the way of. Goals that differ only in
 * whitespace or trailing punctuation (see `goalKey`) fall in one group, headed by its first gap's
 * goal, trimmed. Goals come in the order their first gap does, so the group of the most important
 * gap leads; gaps keep their order.
 */
export function gapsByGoal(gaps: readonly ScoutGap[]): { goal: string; gaps: ScoutGap[] }[] {
  const groups: { goal: string; key: string; gaps: ScoutGap[] }[] = [];
  for (const gap of gaps) {
    const key = goalKey(gap.goal);
    const group = groups.find((g) => g.key === key);
    if (group) group.gaps.push(gap);
    else groups.push({ goal: gap.goal.trim(), key, gaps: [gap] });
  }
  return groups.map(({ goal, gaps }) => ({ goal, gaps }));
}

/**
 * The heading of a scout's gap analysis, e.g. "差距分析：3 个缺口，涉及 2 个目标"; null for a
 * scout without one (still running, failed, or recorded before there was one).
 */
export function gapsHeading(gaps: readonly ScoutGap[] | null): string | null {
  if (gaps === null) return null;
  const n = gaps.length;
  if (n === 0) {
    return t({ zh: '差距分析：没有找到能力缺口', en: 'Gap analysis: no capability gaps found' });
  }
  const goals = gapsByGoal(gaps).length;
  return t({
    zh: `差距分析：${n} 个缺口，涉及 ${goals} 个目标`,
    en: `Gap analysis: ${n} gap${n === 1 ? '' : 's'} across ${goals} goal${goals === 1 ? '' : 's'}`,
  });
}

/**
 * The code host issues are on, as GET /api/github, GET /api/gitlab and GET /api/gitea give it:
 * GitHub; GitLab on `host` (gitlab.com or a self-hosted one; gitlab.com when not given); or a
 * Gitea (Forgejo, Codeberg) at `host`, its address as config.yaml's `gitea.url` has it
 * (https://codeberg.org, with the path it is served under if any).
 */
export type IssueHost = Pick<GitHubStatus, 'platform' | 'host'>;

/** GitHub as an `IssueHost`. */
export const GITHUB: IssueHost = { platform: 'github', host: null };

/**
 * The code host of a repo whose requirements are issues there (`RepoSourceView`): GitHub, GitLab
 * on its host, or the Gitea at its address.
 */
export function sourceHost(
  source: Extract<RepoSourceView, { source: 'github' | 'gitlab' | 'gitea' }>,
): IssueHost {
  switch (source.source) {
    case 'gitlab':
      return { platform: 'gitlab', host: source.host };
    case 'gitea':
      return { platform: 'gitea', host: source.url };
    default:
      return GITHUB;
  }
}

/** The code host as people know it. */
export function platformName(platform: HostPlatform): 'GitHub' | 'GitLab' | 'Gitea' {
  switch (platform) {
    case 'gitlab':
      return 'GitLab';
    case 'gitea':
      return 'Gitea';
    default:
      return 'GitHub';
  }
}

/**
 * 「GitHub」, 「GitLab（gitlab.example.com）」 with the GitLab's host, or 「Gitea（codeberg.org）」
 * with the Gitea's address, its scheme left out; 「Gitea」 without one.
 */
export function hostLabel(at: IssueHost): string {
  const name = platformName(at.platform);
  let where: string | null;
  switch (at.platform) {
    case 'gitlab':
      where = gitlabHost(at);
      break;
    case 'gitea':
      where = at.host ? at.host.replace(/^https?:\/\//, '') : null;
      break;
    default:
      where = null;
  }
  return where ? t({ zh: `${name}（${where}）`, en: `${name} (${where})` }) : name;
}

function gitlabHost(at: IssueHost): string {
  return at.host ?? 'gitlab.com';
}

/**
 * The Gitea's address the links start from. A Gitea host always has one where links are made (a
 * repo of `gitea.repos` comes with its section); without one they stay relative.
 */
function giteaUrl(at: IssueHost): string {
  return at.host ?? '';
}

/**
 * Open issues of the repo ("owner/name", or a GitLab project's path) on its host, optionally with
 * one label. Gitea's links filter labels by their id only, so a Gitea repo's link leaves the label
 * out and opens its list of open issues, the list's default.
 */
export function issuesUrl(at: IssueHost, repo: string, label?: string): string {
  if (at.platform === 'gitlab') {
    const filter = label ? `&label_name[]=${encodeURIComponent(label)}` : '';
    return `https://${gitlabHost(at)}/${repo}/-/issues?state=opened${filter}`;
  }
  if (at.platform === 'gitea') return `${giteaUrl(at)}/${repo}/issues`;
  const q = ['is:issue', 'is:open', ...(label ? [`label:"${label}"`] : [])].join(' ');
  return `https://github.com/${repo}/issues?q=${encodeURIComponent(q)}`;
}

/**
 * Whether a link to the repo's issues can show those of one label (`issuesUrl`): GitHub's and
 * GitLab's can; Gitea's filter labels by id only, so its link shows every open issue.
 */
export function linksFilterLabels(platform: HostPlatform): boolean {
  return platform !== 'gitea';
}

/**
 * A new issue on the repo's host with the label already filled in. GitLab takes no label by name
 * in the link, so the description starts with the quick action that adds it, which GitLab runs
 * and removes when the issue is created. Gitea takes none at all: you pick the label on its form.
 */
export function newIssueUrl(at: IssueHost, repo: string, label: string): string {
  if (at.platform === 'gitlab') {
    const labelAction = encodeURIComponent(`/label ~"${label}"`);
    return `https://${gitlabHost(at)}/${repo}/-/issues/new?issue[description]=${labelAction}`;
  }
  if (at.platform === 'gitea') return `${giteaUrl(at)}/${repo}/issues/new`;
  return `https://github.com/${repo}/issues/new?labels=${encodeURIComponent(label)}`;
}

/** One issue of the repo on its host, by number. */
export function issueUrl(at: IssueHost, repo: string, number: number): string {
  switch (at.platform) {
    case 'gitlab':
      return `https://${gitlabHost(at)}/${repo}/-/issues/${number}`;
    case 'gitea':
      return `${giteaUrl(at)}/${repo}/issues/${number}`;
    default:
      return `https://github.com/${repo}/issues/${number}`;
  }
}

/** "#12" for a Run created from an issue. */
export function issueRef(issue: RunIssue): string {
  return `#${issue.number}`;
}

/**
 * When the scout of a repo runs by itself, e.g.
 * "没有在进行中的 Run 时自动侦察（只等人的 Run 不挡），至少间隔 2 小时".
 */
export function scoutPlan(scout: NonNullable<GitHubRepoStatus['scout']>): string {
  if (!scout.auto) return t({ zh: '只在这里手动触发', en: 'Only when started here' });
  const m = scout.intervalMinutes;
  const gap =
    m > 0
      ? t({ zh: `，至少间隔 ${formatMinutes(m)}`, en: `, at least ${formatMinutes(m)} apart` })
      : '';
  return t({
    zh: `没有在进行中的 Run 时自动侦察（只等人的 Run 不挡）${gap}`,
    en: `Scouts by itself when no Run is in progress (Runs waiting only for you do not hold it back)${gap}`,
  });
}

/**
 * The scout's agents as the 「侦察」 row of the requirements page names them: its agent, then its
 * fallback agents (`fallback_agents`) in the order it switches to them.
 */
export function scoutAgentsText(
  scout: Pick<NonNullable<GitHubRepoStatus['scout']>, 'agent' | 'fallbackAgents'>,
): string {
  if (scout.fallbackAgents.length === 0) return scout.agent;
  const fallbacks = join(scout.fallbackAgents);
  return t({
    zh: `${scout.agent}（额度用尽时依次换用 ${fallbacks}）`,
    en: `${scout.agent} (then ${fallbacks} when out of quota)`,
  });
}

/**
 * A fallback agent a scout ran with, and the agents it switched from (`from`: out of quota, in the
 * order it took them): 「后备 Agent b（a 额度用尽）」.
 */
export function fallbackAgentText(agent: string, from: readonly string[]): string {
  if (from.length === 0) return t({ zh: `后备 Agent ${agent}`, en: `the fallback agent ${agent}` });
  return t({
    zh: `后备 Agent ${agent}（${join(from)} 额度用尽）`,
    en: `the fallback agent ${agent} (${join(from)} out of quota)`,
  });
}

/**
 * What the 「侦察」 row says of the latest scout when it ran with a fallback agent: that it is
 * scouting with it, or that the last scout did; null when it ran with the scout's own agent.
 */
export function scoutFallbackText(
  scout: Pick<NonNullable<GitHubRepoStatus['scout']>, 'fallback' | 'running'>,
): string | null {
  const fallback = scout.fallback;
  if (!fallback) return null;
  const which = fallbackAgentText(fallback.agent, fallback.from);
  return scout.running
    ? t({ zh: `正在用${which}侦察`, en: `Scouting with ${which}` })
    : t({ zh: `上次侦察用的是${which}`, en: `The last scout ran with ${which}` });
}

/**
 * Why a scout by hand takes no direction now: the repo's iteration under way, until which a scout
 * plans no other iteration (POST /api/scouts refuses a goal); null when it takes one.
 */
export function scoutGoalBlocker(
  scout: Pick<NonNullable<GitHubRepoStatus['scout']>, 'openIteration'>,
): string | null {
  const open = scout.openIteration;
  if (!open) return null;
  return t({
    zh: `迭代「${open.title}」进行中：它结束之前侦察不规划新的迭代、只提问题，没法带方向。等它完成或终止它之后再给方向；现在发起的侦察不带方向。`,
    en: `The iteration "${open.title}" is under way: until it is over, a scout plans no other iteration and only proposes problems, so it takes no direction. Give one once the iteration is done or cancelled; a scout started now goes without.`,
  });
}

/** The direction a human gave a scout, as its record shows it; null without one. */
export function scoutGoalText(goal: string | null): string | null {
  return goal ? t({ zh: `方向：${goal}`, en: `Direction: ${goal}` }) : null;
}

/** Why the automatic scout waits, e.g. "离上次侦察不到设定的间隔（11-20 09:30 之后）". */
export function scoutWaitText(
  waiting: NonNullable<GitHubRepoStatus['scout']>['waiting'],
  now = new Date(),
): string | null {
  if (!waiting) return null;
  if (!waiting.until) return waiting.reason;
  const until = formatTime(waiting.until, now);
  return t({
    zh: `${waiting.reason}（${until} 之后）`,
    en: `${waiting.reason} (after ${until})`,
  });
}

/**
 * How often the Master checks a source of requirements and when it last did: 「每 5 分钟检查一次
 * · 上次 09:30:00」 / "Checks every 5 minutes · last 09:30:00".
 */
export function pollText(minutes: number, lastPollAt: string | null, now = new Date()): string {
  const every = t({
    zh: `每 ${minutes} 分钟检查一次`,
    en: `Checks every ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`,
  });
  if (!lastPollAt) return every;
  const last = formatTime(lastPollAt, now);
  return t({ zh: `${every} · 上次 ${last}`, en: `${every} · last ${last}` });
}

/** "今天 $3.20 / $20"，达到上限时说明后果。 */
export function budgetText(budget: GitHubRepoStatus['budget']): string {
  if (budget.dailyUsd === null) {
    return t({
      zh: `${formatCost(budget.spentToday)}（不设上限）`,
      en: `${formatCost(budget.spentToday)} (no limit)`,
    });
  }
  const text = `${formatCost(budget.spentToday)} / ${formatCost(budget.dailyUsd)}`;
  if (!budget.reached) return text;
  return t({
    zh: `${text}（已达上限，今天不再自动侦察和自动采纳）`,
    en: `${text} (limit reached: no automatic scouting or accepting for the rest of today)`,
  });
}

/**
 * How the repo's Runs reach its code host (`platform`; `deliver` and `push`): 「推送：合并后自动推送」,
 * 「PR：……」 on GitHub (deliver: pr) or 「MR：……」 on GitLab (deliver: mr). deliver: pr or mr
 * without push: true disables the repo, which its configuration problems say too; so does
 * deliver: pr on Gitea, whose pull requests are not supported yet. Without `platform`, a repo of
 * deliver: mr is GitLab's and any other GitHub's.
 */
export function deliveryText(
  repo: Pick<GitHubRepoStatus, 'deliver' | 'push'>,
  platform: HostPlatform = repo.deliver === 'mr' ? 'gitlab' : 'github',
): string {
  if (repoDeliversByPr(repo)) {
    const { host, short, long, longCapital, deliver } = changeRequestTerms(platform);
    if (platform === 'gitea') {
      return t({
        zh: `${short}：${host} 上的 ${short} 还不支持，deliver: ${deliver} 让这个仓库现在停用，改成 deliver: push`,
        en: `${longCapital}: ${host}'s ${long}s are not supported yet, so deliver: ${deliver} disables the repo now; change it to deliver: push`,
      });
    }
    return repo.push
      ? t({
          zh: `${short}：推送 Run 的分支、开合并到目标分支的 ${short}，在 ${host} 上合并后 Run 完成；目标分支不由 Master 推送`,
          en: `${longCapital}: the Run's branch is pushed with a ${long} into the target branch, and the Run completes once it is merged on ${host}; the Master never pushes the target branch`,
        })
      : t({
          zh: `${short}，但没开 push：deliver: ${deliver} 要配 push: true，这个仓库现在停用`,
          en: `${longCapital}, but push is off: deliver: ${deliver} needs push: true, so the repo is disabled now`,
        });
  }
  return repo.push
    ? t({
        zh: '推送：合并到本地目标分支后自动推送',
        en: 'Push: the target branch is pushed after each local merge',
      })
    : t({
        zh: '推送：只合并到本地目标分支，由你推送',
        en: 'Push: merges stay in the local target branch, and you push',
      });
}

/**
 * Whether a local backlog repo keeps its target branch in step with a git remote (`push` and
 * `remote`): 「推送到远端仓库 origin：……」, or merges staying in the local target branch.
 */
export function backlogPushText(repo: Pick<BacklogRepoStatus, 'push' | 'remote'>): string {
  return repo.push
    ? t({
        zh: `推送到${zhRemote(repo.remote)}：每轮检查先从它拉取并快进目标分支，最后把合并的提交推送上去`,
        en: `Pushed to ${enRemote(repo.remote)}: each check first pulls from it and fast-forwards the target branch, and last pushes what was merged`,
      })
    : t({
        zh: '不推送：只合并到本地目标分支，由你推送',
        en: 'Not pushed: merges stay in the local target branch, and you push',
      });
}

/** A line of what was seen of a local backlog repo's git remote, and its tone. */
export interface RemoteSyncLine {
  /** What the line tells, one line of each kind at most: a key for it, whatever its text. */
  kind: 'pull' | 'push' | 'diverged' | 'error';
  text: string;
  tone: Extract<Tone, 'muted' | 'attention' | 'danger'>;
  /** The Run the line is about, to link to: the one merging a divergence. */
  runId?: string;
}

/**
 * What was seen of a local backlog repo's git remote since the Master started (`remoteSync`), a
 * line each: the last pull and the last push with their commits, then a divergence not merged
 * yet, with who merges it, and the latest failure when there are. None when push is off.
 */
export function remoteSyncLines(
  repo: Pick<BacklogRepoStatus, 'remote' | 'remoteSync'>,
  now = new Date(),
): RemoteSyncLine[] {
  const sync = repo.remoteSync;
  if (!sync) return [];
  const remote = repo.remote;
  const time = (iso: string) => formatTime(iso, now);
  const lines: RemoteSyncLine[] = [];
  const { lastPull, lastPush, diverged, error } = sync;
  lines.push({
    kind: 'pull',
    tone: 'muted',
    text: !lastPull
      ? t({
          zh: '上次拉取：Master 启动以来还没有',
          en: 'Last pull: none since the Master started',
        })
      : lastPull.commit
        ? t({
            zh: `上次拉取：${time(lastPull.at)}，${remote} 上的目标分支在 ${shortSha(lastPull.commit)}`,
            en: `Last pull: ${time(lastPull.at)}, the target branch on ${remote} at ${shortSha(lastPull.commit)}`,
          })
        : t({
            zh: `上次拉取：${time(lastPull.at)}，${remote} 上还没有目标分支，推送时建上`,
            en: `Last pull: ${time(lastPull.at)}; ${remote} has no target branch yet, which the push creates`,
          }),
  });
  lines.push({
    kind: 'push',
    tone: 'muted',
    text: lastPush
      ? t({
          zh: `上次推送：${time(lastPush.at)}（${shortSha(lastPush.commit)}）`,
          en: `Last push: ${time(lastPush.at)} (${shortSha(lastPush.commit)})`,
        })
      : t({
          zh: '上次推送：Master 启动以来还没有',
          en: 'Last push: none since the Master started',
        }),
  });
  if (diverged) {
    const local = shortSha(diverged.local);
    const theirs = shortSha(diverged.remote);
    const head = t({
      zh: `已分叉（${time(diverged.since)} 起）：目标分支和${zhRemote(remote, '上的')}各有对方没有的提交（本地 ${local}，${remote} ${theirs}）`,
      en: `Diverged since ${time(diverged.since)}: the target branch and the one on ${enRemote(remote)} each have commits the other lacks (local ${local}, ${remote} ${theirs})`,
    });
    const runId = diverged.mergedBy === 'run' ? diverged.runId : null;
    const who =
      diverged.mergedBy === 'human'
        ? t({
            zh: 'Master 自己合并时冲突或检查没过，要你手动合并后推送；在此之前不推送',
            en: "The Master's merge conflicted or failed the checks: merge them by hand and push; until then nothing is pushed",
          })
        : runId
          ? t({
              zh: 'Master 自己合并时冲突或检查没过，交给了一个 Run 合并；它合并后推送',
              en: "The Master's merge conflicted or failed the checks, so a Run merges them; pushed once it has",
            })
          : t({
              zh: 'Master 自己合并，检查通过后推送；在此之前不推送',
              en: 'The Master merges them and pushes once the checks pass; until then nothing is pushed',
            });
    lines.push({
      kind: 'diverged',
      tone: diverged.mergedBy === 'human' ? 'danger' : 'attention',
      text: t({ zh: `${head}。${who}`, en: `${head}. ${who}` }),
      ...(runId ? { runId } : {}),
    });
  }
  if (error) {
    lines.push({
      kind: 'error',
      tone: 'danger',
      text:
        error.op === 'pull'
          ? t({
              zh: `从${zhRemote(remote, '拉取失败')}（${time(error.at)}），下一轮检查重试：${error.message}`,
              en: `Pulling from ${enRemote(remote)} failed (${time(error.at)}); retrying at the next check: ${error.message}`,
            })
          : t({
              zh: `推送到${zhRemote(remote, '失败')}（${time(error.at)}），下一轮检查重试：${error.message}`,
              en: `Pushing to ${enRemote(remote)} failed (${time(error.at)}); retrying at the next check: ${error.message}`,
            }),
    });
  }
  return lines;
}

function upgradeState(state: UpgradeStatus['state']): string {
  switch (state) {
    case 'idle':
      return t({ zh: '还没检查', en: 'Not checked yet' });
    case 'off':
      return t({
        zh: '关闭（config.yaml 的 upgrade.auto）',
        en: 'Off (upgrade.auto in config.yaml)',
      });
    case 'unavailable':
      return t({ zh: '不能自动升级', en: 'Cannot upgrade itself' });
    case 'up_to_date':
      return t({ zh: '已是最新', en: 'Up to date' });
    case 'waiting':
      return t({ zh: '有新版本，等待中', en: 'New version available, waiting' });
    case 'upgrading':
      return t({ zh: '正在升级', en: 'Upgrading' });
    case 'skipped':
      return t({ zh: '跳过', en: 'Skipped' });
    case 'blocked':
      return t({ zh: '需要你处理', en: 'Needs you' });
  }
}

/** One line about the Master upgrading itself. */
export function upgradeText(u: UpgradeStatus): string {
  const head = upgradeState(u.state);
  const paren = (s: string) => t({ zh: `（${s}）`, en: ` (${s})` });
  const version =
    u.current && u.latest && u.current !== u.latest
      ? paren(`${u.current.slice(0, 7)} → ${u.latest.slice(0, 7)}`)
      : u.current
        ? paren(u.current.slice(0, 7))
        : '';
  return [head + version, u.message].filter(Boolean).join(t({ zh: '：', en: ': ' }));
}

const RISK_WORD: Readonly<Record<Risk, { zh: string; en: string }>> = {
  low: { zh: '低', en: 'low' },
  mid: { zh: '中', en: 'medium' },
  high: { zh: '高', en: 'high' },
};

/** "S、M" / "S or M", "S, M or L". */
function orList(items: readonly string[]): string {
  if (items.length < 2) return items.join('');
  return t({ zh: join(items), en: `${items.slice(0, -1).join(', ')} or ${items.at(-1)}` });
}

/** "A和B", "A、B和C" / "A and B", "A, B and C". */
function andList(items: readonly string[]): string {
  if (items.length < 2) return items.join('');
  return `${join(items.slice(0, -1))}${t({ zh: '和', en: ' and ' })}${items.at(-1)}`;
}

/** "风险中、高" / "medium- or high-risk". */
function risksText(risks: readonly Risk[]): string {
  const words = risks.map((r) => t(RISK_WORD[r]));
  return t({
    zh: `风险${join(words)}`,
    en: `${orList(words.map((w, i) => (i < words.length - 1 ? `${w}-` : w)))}-risk`,
  });
}

/**
 * Kinds of proposals in a few words, e.g. "L 级提案和风险高的提案" / "size L proposals and
 * high-risk proposals": whole sizes and whole risks first, then what they leave, by risk.
 * null when there are none.
 */
export function proposalKindsText(kinds: readonly ProposalKind[]): string | null {
  if (kinds.length === 0) return null;
  const has = (risk: Risk, size: ProposalSize) =>
    kinds.some((k) => k.risk === risk && k.size === size);
  const sizes = PROPOSAL_SIZES.filter((s) => RISKS.every((r) => has(r, s)));
  if (sizes.length === PROPOSAL_SIZES.length) return t({ zh: '所有提案', en: 'all proposals' });
  const risks = RISKS.filter((r) => PROPOSAL_SIZES.every((s) => has(r, s)));
  // The rest by risk, risks that leave the same sizes together.
  const rest: { risks: Risk[]; sizes: ProposalSize[] }[] = [];
  for (const r of RISKS) {
    if (risks.includes(r)) continue;
    const left = PROPOSAL_SIZES.filter((s) => !sizes.includes(s) && has(r, s));
    if (left.length === 0) continue;
    const same = rest.find((g) => g.sizes.join() === left.join());
    if (same) same.risks.push(r);
    else rest.push({ risks: [r], sizes: left });
  }
  const phrases = [
    ...(sizes.length > 0
      ? [t({ zh: `${orList(sizes)} 级提案`, en: `size ${orList(sizes)} proposals` })]
      : []),
    ...(risks.length > 0
      ? [t({ zh: `${risksText(risks)}的提案`, en: `${risksText(risks)} proposals` })]
      : []),
    ...rest.map((g) =>
      t({
        zh: `${risksText(g.risks)}的 ${orList(g.sizes)} 级提案`,
        en: `${risksText(g.risks)} proposals of size ${orList(g.sizes)}`,
      }),
    ),
  ];
  return andList(phrases);
}

/** Text to put right after Chinese: with a space when it starts with Latin, as in "采纳 L 级提案". */
export function afterChinese(text: string): string {
  return /^[A-Za-z0-9]/.test(text) ? ` ${text}` : text;
}

/** Text to put right before Chinese: with a space when it ends with Latin, as in "$20.00 后". */
export function beforeChinese(text: string): string {
  return /[A-Za-z0-9]$/.test(text) ? `${text} ` : text;
}

/** The settings of `auto_accept` that decide which proposals it takes. */
export type AcceptLimits = Pick<GitHubRepoStatus['autoAccept'], 'maxRisk' | 'maxSize'>;

/**
 * The proposals the Master accepts by itself under `auto_accept` (`max_risk` and `max_size`) and
 * those left to you, in words, by the auto-accept rule (`rule`; tests may pass another).
 * null = none.
 */
export function acceptRanges(
  accept: AcceptLimits,
  rule?: AutoAcceptRule,
): { auto: string | null; human: string | null } {
  const { auto, human } = acceptSplit({ max_risk: accept.maxRisk, max_size: accept.maxSize }, rule);
  return { auto: proposalKindsText(auto), human: proposalKindsText(human) };
}

export function autoAcceptText(auto: GitHubRepoStatus['autoAccept']): string {
  const range = acceptRanges(auto).auto;
  if (range === null) {
    return t({ zh: '关闭：提案都由你采纳', en: 'Off: you accept every proposal' });
  }
  const max = auto.maxPerDay;
  const limit =
    max === null
      ? t({ zh: '不限条数', en: 'no daily limit' })
      : t({ zh: `每天最多 ${max} 条`, en: `at most ${max} a day` });
  return t({
    zh: `${range}；${limit}，今天 ${auto.usedToday} 条`,
    en: `${range}; ${limit}, ${auto.usedToday} today`,
  });
}

/** The `github` section of config.yaml, as an example to copy. */
export function githubExample(): string {
  return t({
    zh: `github:
  account: my-account        # 可选：用 gh 的哪个账号
  repos:
    my-repo:                 # 看板上登记的仓库名
      template: self-dev     # 从 issue 建 Run 用的模板
      scout:
        agent: claude-reviewer
        auto: true           # 没有在进行中的 Run 时自动侦察（只等人的 Run 不挡）；false = 只手动触发
      auto_accept:
        max_risk: none       # 自动采纳到哪个风险等级：none / low / mid / high
        max_size: L          # 自动采纳到哪个大小：S / M / L
      auto_merge: false      # 从 issue 来的 Run 合并前不再等你审批
      push: false            # 合并后自动推送到 GitHub
      # deliver: pr          # 目标分支受保护时：推送 Run 的分支、开 PR，合并后 Run 完成（要配 push: true）
      # watch_ci: true       # 目标分支在 GitHub 上的 CI 失败时记为目标分支坏了，排队的 Run 等它修好（要配 push: true）
      # daily_budget_usd: 20 # 每天自动花费的上限，不写 = 不限
      max_run_attempts: 3    # 一个 issue 最多跑几次 Run（含第一次），失败后自动重做`,
    en: `github:
  account: my-account        # optional: which gh account to use
  repos:
    my-repo:                 # the repo name registered on the dashboard
      template: self-dev     # template of the Runs created from issues
      scout:
        agent: claude-reviewer
        auto: true           # scout by itself when no Run is in progress (Runs waiting only for you do not hold it back); false = by hand only
      auto_accept:
        max_risk: none       # highest risk accepted automatically: none / low / mid / high
        max_size: L          # largest size accepted automatically: S / M / L
      auto_merge: false      # Runs from issues merge without waiting for your approval
      push: false            # push to GitHub after merging
      # deliver: pr          # protected target branch: push the Run's branch, open a PR, done once merged (needs push: true)
      # watch_ci: true       # GitHub's CI failing on the target branch counts as the branch broken; queued Runs wait for the fix (needs push: true)
      # daily_budget_usd: 20 # daily limit of automatic spend; omitted = no limit
      max_run_attempts: 3    # Runs an issue gets at most, the first included; failed ones are redone`,
  });
}

/** The `gitlab` section of config.yaml, as an example to copy. */
export function gitlabExample(): string {
  return t({
    zh: `gitlab:
  host: gitlab.com           # GitLab 的主机名；自建的写它自己的，如 gitlab.example.com（不带 https://）
  # account: my-account      # 可选：glab 在这个 host 上应登录的账号，不写 = 当前登录的账号
  poll_minutes: 5            # 多久检查一次 issue
  repos:
    my-repo:                 # 看板上登记的仓库名，不能和 github.repos、gitea.repos、backlog.repos 里的重名
      issues_repo: my-group/my-repo  # 项目在 GitLab 上的路径（必填），有子组就写全：group/subgroup/name
      template: self-dev     # 从 issue 建 Run 用的模板
      scout:
        agent: claude-reviewer
        auto: true           # 没有在进行中的 Run 时自动侦察（只等人的 Run 不挡）；false = 只手动触发
      auto_accept:
        max_risk: none       # 自动采纳到哪个风险等级：none / low / mid / high
        max_size: L          # 自动采纳到哪个大小：S / M / L
      auto_merge: false      # 从 issue 来的 Run 合并前不再等你审批
      push: false            # 合并后自动推送到 GitLab
      # deliver: mr          # 目标分支受保护时：推送 Run 的分支、开 MR，合并后 Run 完成（要配 push: true）
      # watch_ci: true       # 目标分支在 GitLab 上的流水线失败时记为目标分支坏了，排队的 Run 等它修好（要配 push: true）
      # daily_budget_usd: 20 # 每天自动花费的上限，不写 = 不限
      max_run_attempts: 3    # 一个 issue 最多跑几次 Run（含第一次），失败后自动重做`,
    en: `gitlab:
  host: gitlab.com           # the GitLab's host name; a self-hosted one's own, e.g. gitlab.example.com (no https://)
  # account: my-account      # optional: the account glab must be logged in as on this host; omitted = whichever it is
  poll_minutes: 5            # how often to check the issues
  repos:
    my-repo:                 # the repo name registered on the dashboard; not one of github.repos, gitea.repos or backlog.repos
      issues_repo: my-group/my-repo  # the project's path on GitLab (required), subgroups included: group/subgroup/name
      template: self-dev     # template of the Runs created from issues
      scout:
        agent: claude-reviewer
        auto: true           # scout by itself when no Run is in progress (Runs waiting only for you do not hold it back); false = by hand only
      auto_accept:
        max_risk: none       # highest risk accepted automatically: none / low / mid / high
        max_size: L          # largest size accepted automatically: S / M / L
      auto_merge: false      # Runs from issues merge without waiting for your approval
      push: false            # push to GitLab after merging
      # deliver: mr          # protected target branch: push the Run's branch, open an MR, done once merged (needs push: true)
      # watch_ci: true       # GitLab's pipeline failing on the target branch counts as the branch broken; queued Runs wait for the fix (needs push: true)
      # daily_budget_usd: 20 # daily limit of automatic spend; omitted = no limit
      max_run_attempts: 3    # Runs an issue gets at most, the first included; failed ones are redone`,
  });
}

/**
 * The `gitea` section of config.yaml, as an example to copy. A Gitea repo delivers by push and
 * has no CI followed (`deliver: pr` and `watch_ci: true` are not supported there yet), so the
 * example leaves both out.
 */
export function giteaExample(): string {
  return t({
    zh: `gitea:
  url: https://codeberg.org  # Gitea 或 Forgejo 的地址（http/https，不带用户名密码）；装在子路径下的写全，如 https://example.com/gitea
  token_env: GITEA_TOKEN     # Master 从这个环境变量读 API 令牌（要能读写 issue、推送仓库），Agent 和检查命令拿不到它
  # account: my-account      # 可选：令牌应属于的账号，不写 = 令牌属于哪个账号就用哪个
  poll_minutes: 5            # 多久检查一次 issue
  repos:
    my-repo:                 # 看板上登记的仓库名，不能和 github.repos、gitlab.repos、backlog.repos 里的重名
      issues_repo: my-org/my-repo  # 仓库在 Gitea 上的 owner/name（必填）
      template: self-dev     # 从 issue 建 Run 用的模板
      scout:
        agent: claude-reviewer
        auto: true           # 没有在进行中的 Run 时自动侦察（只等人的 Run 不挡）；false = 只手动触发
      auto_accept:
        max_risk: none       # 自动采纳到哪个风险等级：none / low / mid / high
        max_size: L          # 自动采纳到哪个大小：S / M / L
      auto_merge: false      # 从 issue 来的 Run 合并前不再等你审批
      push: false            # 合并后自动推送到 Gitea
      # daily_budget_usd: 20 # 每天自动花费的上限，不写 = 不限
      max_run_attempts: 3    # 一个 issue 最多跑几次 Run（含第一次），失败后自动重做`,
    en: `gitea:
  url: https://codeberg.org  # the Gitea's or Forgejo's address (http/https, no user name or password); with the path it is served under, e.g. https://example.com/gitea
  token_env: GITEA_TOKEN     # the environment variable the Master reads the API token from (to read and write issues and push); agents and check commands never get it
  # account: my-account      # optional: the account the token must belong to; omitted = whichever it belongs to
  poll_minutes: 5            # how often to check the issues
  repos:
    my-repo:                 # the repo name registered on the dashboard; not one of github.repos, gitlab.repos or backlog.repos
      issues_repo: my-org/my-repo  # the repo's owner/name on Gitea (required)
      template: self-dev     # template of the Runs created from issues
      scout:
        agent: claude-reviewer
        auto: true           # scout by itself when no Run is in progress (Runs waiting only for you do not hold it back); false = by hand only
      auto_accept:
        max_risk: none       # highest risk accepted automatically: none / low / mid / high
        max_size: L          # largest size accepted automatically: S / M / L
      auto_merge: false      # Runs from issues merge without waiting for your approval
      push: false            # push to Gitea after merging
      # daily_budget_usd: 20 # daily limit of automatic spend; omitted = no limit
      max_run_attempts: 3    # Runs an issue gets at most, the first included; failed ones are redone`,
  });
}

/** The section of config.yaml of a code host, as an example to copy. */
export function hostExample(platform: HostPlatform): string {
  switch (platform) {
    case 'gitlab':
      return gitlabExample();
    case 'gitea':
      return giteaExample();
    default:
      return githubExample();
  }
}

/**
 * Whom the Master acts as on a code host, and how it reaches it, for the line of a section's
 * check: 「gh 账号 me」 / 「glab 账号 me」 when config.yaml names the account; for Gitea, which no
 * CLI reaches, the account if named and the variable its API token is read from (`tokenEnv`,
 * GITEA_TOKEN when not known): 「Gitea 账号 me · API 令牌：环境变量 GITEA_TOKEN」. null when there
 * is nothing to say.
 */
export function hostAccessText(
  status: Pick<GitHubStatus, 'platform' | 'account' | 'tokenEnv'>,
): string | null {
  const { account } = status;
  if (status.platform !== 'gitea') {
    if (!account) return null;
    const cli = status.platform === 'gitlab' ? 'glab' : 'gh';
    return t({ zh: `${cli} 账号 ${account}`, en: `${cli} account ${account}` });
  }
  const token = t({
    zh: `API 令牌：环境变量 ${status.tokenEnv ?? 'GITEA_TOKEN'}`,
    en: `API token: environment variable ${status.tokenEnv ?? 'GITEA_TOKEN'}`,
  });
  if (!account) return token;
  return t({ zh: `Gitea 账号 ${account} · ${token}`, en: `Gitea account ${account} · ${token}` });
}

/**
 * What the Master needs on this machine to reach a code host, after 「需要先」 / "first": gh or glab
 * installed and logged in; for Gitea, whose API the Master calls itself, the API token in the
 * environment variable `tokenEnv` names (`gitea.token_env`; GITEA_TOKEN when not known).
 */
export function hostSetupText(platform: HostPlatform, tokenEnv?: string | null): string {
  switch (platform) {
    case 'gitlab':
      return t({ zh: '安装并登录 glab', en: 'install glab and log in' });
    case 'gitea': {
      const name = tokenEnv ?? 'GITEA_TOKEN';
      return t({
        zh: `把 API 令牌放进 Master 的环境变量 ${name}（config.yaml 的 gitea.token_env）`,
        en: `put the API token in the Master's environment variable ${name} (gitea.token_env in config.yaml)`,
      });
    }
    default:
      return t({ zh: '安装并登录 gh', en: 'install gh and log in' });
  }
}

/**
 * What the Issues page says of the code hosts not set up (`missing`, in their order) while some
 * source of requirements is: that projects there can keep their requirements in issues (`none`:
 * no code host is set up at all, so the repos use the local backlog), how (a section of
 * config.yaml, the repo listed under its `repos`, one source per repo), and what each needs on
 * this machine first (`hostSetupText`).
 */
export function otherSourcesText(missing: readonly HostPlatform[], none: boolean): string {
  const names = choiceList(missing.map(platformName));
  const sections = choiceList(missing.map((p) => p));
  const repos = choiceList(missing.map((p) => `${p}.repos`));
  const zhFirst = missing.map((p) => `${platformName(p)} 要先${hostSetupText(p)}`).join('；');
  const enFirst = missing.map((p) => `for ${platformName(p)}, ${hostSetupText(p)}`).join('; ');
  if (none) {
    return t({
      zh: `没有接入代码托管平台（${names}）：下面「本地提案」里的仓库，需求来自 Master 自己保存的本地提案池。想让仓库改用平台上的 issue 管理需求，在 config.yaml 里加上平台的配置（${sections}，见下面的示例），把仓库从 backlog.repos 移到它的 repos（${repos}）：一个仓库只能用一种需求来源。接入前：${zhFirst}。`,
      en: `No code host (${names}) is connected: the requirements of the repos under Local backlog below come from the local backlog the Master keeps. To have a repo use issues on one instead, add its section to config.yaml (${sections}; see the examples below) and move the repo from backlog.repos to its repos (${repos}): a repo has one source of requirements only. First, ${enFirst}.`,
    });
  }
  return t({
    zh: `托管在 ${names} 上的项目也能这样用 issue 管理需求：在 config.yaml 里加上平台的配置（${sections}，见下面的示例），把仓库登记到它的 repos（${repos}）；一个仓库只能用一种需求来源。接入前：${zhFirst}。`,
    en: `Projects hosted on ${names} can keep their backlog in issues too: add the platform's section to config.yaml (${sections}; see the examples below) and list the repo under its repos (${repos}); a repo has one source of requirements only. First, ${enFirst}.`,
  });
}

/** A choice among `items`: 「GitHub、GitLab 或 Gitea」 / "GitHub, GitLab or Gitea". */
function choiceList(items: readonly string[]): string {
  const last = items[items.length - 1];
  if (last === undefined || items.length === 1) return last ?? '';
  const head = items.slice(0, -1);
  return t({ zh: `${head.join('、')} 或 ${last}`, en: `${head.join(', ')} or ${last}` });
}

/** The `backlog` section of config.yaml, as an example to copy. */
export function backlogExample(): string {
  return t({
    zh: `backlog:
  poll_minutes: 5            # 多久检查一次本地提案池
  repos:
    my-local-repo:           # 看板上登记的仓库名，不能和 github.repos、gitlab.repos、gitea.repos 里的重名
      template: self-dev     # 采纳的提案建 Run 用的模板
      scout:                 # 不写 = 不侦察，这个仓库就没有提案
        agent: claude-reviewer
        auto: true           # 没有在进行中的 Run 时自动侦察（只等人的 Run 不挡）；false = 只手动触发
      auto_accept:
        max_risk: low        # 自动采纳到哪个风险等级：none / low / mid / high
        max_size: M          # 自动采纳到哪个大小：S / M / L
      auto_merge: false      # 采纳的提案建出的 Run 合并前不再等你审批
      # daily_budget_usd: 20 # 每天自动花费的上限，不写 = 不限
      max_run_attempts: 3    # 一条提案最多跑几次 Run（含第一次），失败后自动重做`,
    en: `backlog:
  poll_minutes: 5            # how often to go over the local backlog
  repos:
    my-local-repo:           # the repo name registered on the dashboard; not one of github.repos, gitlab.repos or gitea.repos
      template: self-dev     # template of the Runs created from accepted proposals
      scout:                 # omitted = no scout, so the repo gets no proposals
        agent: claude-reviewer
        auto: true           # scout by itself when no Run is in progress (Runs waiting only for you do not hold it back); false = by hand only
      auto_accept:
        max_risk: low        # highest risk accepted automatically: none / low / mid / high
        max_size: M          # largest size accepted automatically: S / M / L
      auto_merge: false      # Runs from accepted proposals merge without waiting for your approval
      # daily_budget_usd: 20 # daily limit of automatic spend; omitted = no limit
      max_run_attempts: 3    # Runs a proposal gets at most, the first included; failed ones are redone`,
  });
}
