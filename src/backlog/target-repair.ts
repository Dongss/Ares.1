// The requirement the Master opens to fix a repo's target branch broken by itself, whatever the
// source of requirements: its title, kind and text, the same for an issue on GitHub, GitLab or
// Gitea (`targetRepairBody` in src/github/issues.ts adds the footer with the hidden marker the
// Master tells it by) and for a proposal in the local backlog (told by its `targetRepair` field).
// It asks for the failing command, or the failed CI checks on the code host (with the end of their
// logs, which the agent fixing them could not read itself), to pass again on the target branch,
// and for nothing more. Pure:
// the sources (src/github/bridge.ts, src/backlog/local.ts) decide when one is due
// (`targetRepairDue` in src/config/flow.ts) and file it.

import type { TargetRepairBasis } from '../config/flow.js';
import { codeBlock } from '../github/issues.js';
import { t } from '../i18n.js';
import { targetCiHost } from '../notify/notice.js';
import type { ScoutProposal, TargetBrokenPhase } from '../store/types.js';

/** What a requirement to fix a target branch says, as a proposal's fields. */
export type TargetRepairRequirement = Pick<
  ScoutProposal,
  'title' | 'category' | 'size' | 'risk' | 'why' | 'evidence' | 'what' | 'acceptance'
>;

/**
 * The kind of every requirement to fix a target branch: a bug, small, of low risk. Accepted at
 * once when the repo's auto-accept is on, whatever its limits on risk and size.
 */
export const TARGET_REPAIR_KIND = {
  category: 'bug',
  size: 'S',
  risk: 'low',
} as const satisfies Pick<ScoutProposal, 'category' | 'size' | 'risk'>;

/**
 * The longest command the title names in full, in characters; a longer one is cut there, so the
 * title stays within what GitHub, GitLab and Gitea take (255 characters or so). The text names it
 * in full.
 */
export const TARGET_REPAIR_TITLE_COMMAND_MAX = 100;

/** Where the broken target branch is: the repo's name and its target branch. */
export interface TargetRepairPlace {
  repo: string;
  targetBranch: string;
}

/** A commit as the title and the text name it in passing, as the Repos page does. */
const shortCommit = (sha: string) => sha.slice(0, 8);

/**
 * 「准备命令」 / "setup command", 「检查命令」 / "verify command", 「平台上的 CI 检查」 / "CI checks
 * on the code host".
 */
function phaseText(phase: TargetBrokenPhase): string {
  switch (phase) {
    case 'setup':
      return t({ zh: '准备命令', en: 'setup command' });
    case 'verify':
      return t({ zh: '检查命令', en: 'verify command' });
    case 'ci':
      return t({ zh: '平台上的 CI 检查', en: 'CI checks on the code host' });
  }
}

/** `text` when it is no longer than `max` characters, else its first ones and `…`, `max` in all. */
function cut(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`;
}

/**
 * The requirement to fix the target branch `at.targetBranch` of the repo `at.repo`, broken as
 * `basis` says (`targetRepairDue` in src/config/flow.ts), in the language in use: the title
 * names the command and the commit (「修复目标分支：<命令> 在 <短 sha> 上失败」); the text gives
 * the full broken commit, the phase (setup or verify command), the command and the end of its
 * output in a code block, and asks to change only what it takes for the command to pass on the
 * target branch; the acceptance criteria are that it does. Of `TARGET_REPAIR_KIND`.
 *
 * Broken by the CI on the code host (phase ci, `ciRepairRequirement`), it says so instead: the
 * failed checks (`basis.command`, their names), each one's conclusion, link and the end of its log
 * where the Master could read it (`basis.outputTail`) in a code block, how to go about it
 * (reproduce it on this machine with the repo's commands first, else fix it by the log), and that
 * they pass on a new commit of the target branch as the acceptance; nothing of a command run
 * again in a clean worktree.
 *
 * `basis.outputTail` was masked and cut when `repo.target_broken` was recorded, and nothing is
 * cut from it here. The title cuts a long command (`TARGET_REPAIR_TITLE_COMMAND_MAX`): `mask`,
 * what the caller publishes the text through (`publishable`, masking the repo's secrets and the
 * home directory), is applied to the command and the output before anything is cut, so no part
 * of a value is left. The caller still publishes the whole text through it.
 */
export function targetRepairRequirement(
  basis: TargetRepairBasis,
  at: TargetRepairPlace,
  mask: (text: string) => string = (text) => text,
): TargetRepairRequirement {
  const command = mask(basis.command);
  const output = mask(basis.outputTail);
  const { repo, targetBranch: branch } = at;
  const { commit } = basis;
  const sha = shortCommit(commit);
  const titleCommand = cut(command, TARGET_REPAIR_TITLE_COMMAND_MAX);
  if (basis.phase === 'ci') {
    return ciRepairRequirement({
      repo,
      branch,
      commit,
      sha,
      checks: command,
      titleCommand,
      output,
      host: targetCiHost(basis.platform),
    });
  }
  const phase = phaseText(basis.phase);
  const tail =
    output.trim() === ''
      ? t({
          zh: `它在提交 ${commit} 上失败，没有输出。`,
          en: `On commit ${commit}, it fails with no output.`,
        })
      : `${t({
          zh: `它在提交 ${commit} 上的输出末尾：`,
          en: `The end of its output on commit ${commit}:`,
        })}\n\n${codeBlock(output)}`;
  return {
    title: t({
      zh: `修复目标分支：${titleCommand} 在 ${sha} 上失败`,
      en: `Fix the target branch: \`${titleCommand}\` fails on ${sha}`,
    }),
    ...TARGET_REPAIR_KIND,
    why: t({
      zh: `${repo} 的目标分支 ${branch} 本身坏了：${phase} \`${command}\` 在它的提交 ${sha} 上失败，在干净的工作目录里重跑也一样，不是哪个 Run 的改动弄坏的。修好之前，这个仓库的其他 Run 都停下来等它修好，仓库的开发停着。`,
      en: `The target branch ${branch} of ${repo} is broken by itself: the ${phase} \`${command}\` fails on its commit ${sha}, and fails as well when run again in a clean worktree, so no Run's changes broke it. Until it is fixed, the repo's other Runs stop and wait for it, and work on the repo stands still.`,
    }),
    evidence: [
      t({
        zh: `坏了的提交：${commit}（目标分支 ${branch}）`,
        en: `Broken commit: ${commit} (target branch ${branch})`,
      }),
      t({
        zh: `失败的命令：${phase} \`${command}\``,
        en: `Failing command: the ${phase} \`${command}\``,
      }),
      t({
        zh: '在干净的工作目录里、不带任何 Run 的改动重跑，同样失败',
        en: "Run again in a clean worktree, with no Run's changes, it fails as well",
      }),
    ],
    what: [
      t({
        zh: `让${phase} \`${command}\` 在目标分支 ${branch} 上重新通过。${tail}`,
        en: `Make the ${phase} \`${command}\` pass again on the target branch ${branch}. ${tail}`,
      }),
      t({
        zh: '只修复让这条命令在目标分支上通过所需的改动，不顺带做别的修改、重构或改进。不要靠删掉、跳过测试或放宽检查让它通过，除非出错的正是它们。',
        en: "Only fix what it takes for this command to pass on the target branch: no other changes, refactors or improvements along the way. Don't make it pass by deleting or skipping tests or loosening checks, unless they are what is wrong.",
      }),
    ].join('\n\n'),
    acceptance: [
      t({
        zh: `${phase} \`${command}\` 在目标分支 ${branch} 上通过`,
        en: `The ${phase} \`${command}\` passes on the target branch ${branch}`,
      }),
      t({
        zh: '改动只限于让这条命令通过所需的部分',
        en: 'The changes are only what it takes for the command to pass',
      }),
    ],
  };
}

/** What the requirement for a target branch broken by its CI goes by, masked already. */
interface CiRepairParts {
  repo: string;
  branch: string;
  commit: string;
  sha: string;
  /** The failed checks' names, joined. */
  checks: string;
  /** `checks` as the title names them, cut when long. */
  titleCommand: string;
  /**
   * A line for each failed check, its name, conclusion and link, with the end of its log under
   * it where the code host gave one (`targetCiOutput` in src/config/flow.ts).
   */
  output: string;
  /** The code host the checks ran on (`targetCiHost`); null when the time broken does not say. */
  host: CiHost | null;
}

type CiHost = 'GitHub' | 'GitLab' | 'Gitea';

/** The CI each code host runs itself, whose logs the Master reads. */
const HOST_CI: Readonly<Record<CiHost, string>> = {
  GitHub: 'GitHub Actions',
  GitLab: 'GitLab CI/CD',
  Gitea: 'Gitea Actions',
};

/**
 * The text's line on a check whose log could not be read: one of the code host's own CI is named
 * by that CI (no other platform's), else the CI of each code host is.
 */
function unreadLogText(host: CiHost | null): string {
  if (host) {
    return t({
      zh: `名称下面没有日志的检查，是读不到它的日志（比如不是 ${host} 自带的 CI（${HOST_CI[host]}）跑的检查、日志已经过期，或者平台一时访问不了），完整的日志要到它的链接里去看。`,
      en: `A check with no log under its name is one whose log could not be read (not run by ${host}'s own CI, ${HOST_CI[host]}, say, or expired, or the code host could not be reached): its full log is behind its link.`,
    });
  }
  return t({
    zh: '名称下面没有日志的检查，是读不到它的日志（比如不是 GitHub Actions、GitLab CI/CD、Gitea Actions 这类平台自带的 CI 跑的检查、日志已经过期，或者平台一时访问不了），完整的日志要到它的链接里去看。',
    en: "A check with no log under its name is one whose log could not be read (not run by the code host's own CI, such as GitHub Actions, GitLab CI/CD or Gitea Actions, or expired, or the code host could not be reached): its full log is behind its link.",
  });
}

/**
 * `targetRepairRequirement` of a target branch broken by its CI on the code host (phase ci): the
 * checks ran on GitHub, GitLab or Gitea (`parts.host`, named when known), not on the Master's
 * machine, and the agent fixing them cannot read the code host (it gets no credentials), so the
 * text says it is the code host's CI that failed, names the checks, gives their conclusions,
 * links and the end of their logs the Master read, says to look behind the link of a check that
 * has none, to reproduce the failure on this machine with the repo's own commands first and to
 * fix it by the log where it does not reproduce, and that the code host's CI tells whether it is
 * fixed once the fix is merged and pushed: the checks pass on a new commit of the target branch.
 */
function ciRepairRequirement(parts: CiRepairParts): TargetRepairRequirement {
  const { repo, branch, commit, sha, checks, titleCommand, output, host } = parts;
  const phase = phaseText('ci');
  const where = host ? { zh: ` ${host} `, en: host } : { zh: '代码平台', en: 'the code host' };
  const tail =
    output.trim() === ''
      ? t({
          zh: `代码平台没有给出它们在提交 ${commit} 上的结论、链接和日志，到平台上这个提交的 CI 页面去看。`,
          en: `The code host gave no conclusion, link or log of them on commit ${commit}: see the CI page of that commit on the code host.`,
        })
      : `${t({
          zh: `它们在提交 ${commit} 上的结论、链接和日志末尾（每个检查先是一行名称、结论和链接，下面是读到的日志末尾）：`,
          en: `Their conclusions, links and the end of their logs on commit ${commit} (for each check, a line with its name, conclusion and link, then the end of its log as read):`,
        })}\n\n${codeBlock(output)}`;
  return {
    title: t({
      zh: `修复目标分支：CI 在 ${sha} 上失败（${titleCommand}）`,
      en: `Fix the target branch: CI fails on ${sha} (${titleCommand})`,
    }),
    ...TARGET_REPAIR_KIND,
    why: t({
      zh: `${repo} 的目标分支 ${branch} 本身坏了：${phase}在它的提交 ${sha} 上失败（${checks}）。这是${where.zh}上跑的 CI 失败了，不是本机的哪条命令失败了。修好之前，这个仓库的其他 Run 都停下来等它修好，仓库的开发停着。`,
      en: `The target branch ${branch} of ${repo} is broken by itself: the ${phase} fail on its commit ${sha} (${checks}). It is the CI on ${where.en} that fails, not a command on this machine. Until it is fixed, the repo's other Runs stop and wait for it, and work on the repo stands still.`,
    }),
    evidence: [
      t({
        zh: `坏了的提交：${commit}（目标分支 ${branch}）`,
        en: `Broken commit: ${commit} (target branch ${branch})`,
      }),
      t({
        zh: `失败的 CI 检查：${checks}`,
        en: `Failed CI checks: ${checks}`,
      }),
      t({
        zh: `这些检查跑在${where.zh}上，结论和日志是平台给出的，不是在本机跑出来的`,
        en: `These checks run on ${where.en}, which gave their conclusions and logs: they did not run on this machine`,
      }),
    ],
    what: [
      t({
        zh: `让失败的 CI 检查（${checks}）在目标分支 ${branch} 上重新通过。${tail}`,
        en: `Make the failed CI checks (${checks}) pass again on the target branch ${branch}. ${tail}`,
      }),
      unreadLogText(host),
      t({
        zh: '这是平台 CI 的失败：先在本机用仓库自己的命令（准备、构建、测试、lint 这些）复现，复现出来就照本机的输出修；本机复现不了的（比如只在平台的环境、操作系统或密钥下才失败），就按日志里的报错修。',
        en: "This is a failure of the CI on the code host: first reproduce it on this machine with the repo's own commands (its setup, build, test and lint commands and the like), and fix it by what they print here; where it does not reproduce here (it fails only with the code host's environment, operating system or secrets, say), fix it by the errors in the log.",
      }),
      t({
        zh: '修复合并、推送到目标分支以后，由平台上的 CI 判断修好没有：这些检查在目标分支的新提交上通过，才算修好。只修复让这些检查通过所需的改动，不顺带做别的修改、重构或改进。不要靠删掉、跳过测试或放宽检查（CI 的配置也算）让它们通过，除非出错的正是它们。',
        en: "Once the fix is merged and pushed to the target branch, the CI on the code host tells whether it is fixed: it is once these checks pass on the new commit of the target branch. Only fix what it takes for these checks to pass: no other changes, refactors or improvements along the way. Don't make them pass by deleting or skipping tests or loosening checks (the CI configuration included), unless they are what is wrong.",
      }),
    ].join('\n\n'),
    acceptance: [
      t({
        zh: `这些 CI 检查（${checks}）在目标分支 ${branch} 的新提交上通过`,
        en: `These CI checks (${checks}) pass on a new commit of the target branch ${branch}`,
      }),
      t({
        zh: '改动只限于让这些检查通过所需的部分',
        en: 'The changes are only what it takes for these checks to pass',
      }),
    ],
  };
}
