// The requirement the Master opens to fix a repo's target branch broken by itself, whatever the
// source of requirements: its title, kind and text, the same for an issue on GitHub or GitLab
// (`targetRepairBody` in src/github/issues.ts adds the footer with the hidden marker the Master
// tells it by) and for a proposal in the local backlog (told by its `targetRepair` field). It
// asks for the failing command to pass again on the target branch, and for nothing more. Pure:
// the sources (src/github/bridge.ts, src/backlog/local.ts) decide when one is due
// (`targetRepairDue` in src/config/flow.ts) and file it.

import type { TargetRepairBasis } from '../config/flow.js';
import { codeBlock } from '../github/issues.js';
import { t } from '../i18n.js';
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
 * title stays within what GitHub and GitLab take (255 characters or so). The text names it in
 * full.
 */
export const TARGET_REPAIR_TITLE_COMMAND_MAX = 100;

/** Where the broken target branch is: the repo's name and its target branch. */
export interface TargetRepairPlace {
  repo: string;
  targetBranch: string;
}

/** A commit as the title and the text name it in passing, as the Repos page does. */
const shortCommit = (sha: string) => sha.slice(0, 8);

/** 「准备命令」 / "setup command", 「检查命令」 / "verify command". */
function phaseText(phase: TargetBrokenPhase): string {
  return phase === 'setup'
    ? t({ zh: '准备命令', en: 'setup command' })
    : t({ zh: '检查命令', en: 'verify command' });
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
  const phase = phaseText(basis.phase);
  const titleCommand = cut(command, TARGET_REPAIR_TITLE_COMMAND_MAX);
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
