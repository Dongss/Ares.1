// How a workflow template flows: which template a repo's Runs get by id (the home directory's or
// the repo's own), effective stage settings, budgets, verify commands, rollback targets, which
// agents a stage may run with and which of them does its work by the requirement's difficulty,
// which stage rounds are split into tasks and whether a template can split an L requirement at
// all; also the overrides of Runs from issues, which proposals are accepted
// automatically, how long the automatic scout backs off and which Runs it waits for, after how
// many failed scouts in a row a human is notified, whether a repo's target branch is broken by
// itself, which Runs wait for it to be fixed and when a human let one through, when the Master
// files a requirement to fix it (one for each time broken), when one is no longer needed (the
// branch fixed another way) and the events that record filing and closing one, and how a Run's
// failed command is rechecked on its base commit (the recheck's
// worktree, what tells one recheck from another, how much output is kept), how the CI of a
// repo's target branch on its code host stands, which repos' the Master follows, when a change
// of it is recorded and when it records the branch broken or fixed, how long a failed
// Run of an issue or a local proposal waits before it is redone (and whether a step of an
// iteration still is), how long a Run or a scout waits for an agent that is out of quota or
// rate-limited, which agent a repo's scout runs with when one is (its fallback agents), and how
// long a Run
// waits for an agent that could not reach its API, when a human is told of an agent's outage (it
// could not reach its API) and of its end, whether an agent is out of quota across its Runs and
// scouts and when the quota is expected back, how often the Master looks at the clock to tell that
// the machine slept and which gaps are one sleep, how often it looks how much room is left on its
// disks, when a disk is low and when it is fine again, how long a CLI's `--version` may take when
// the Master checks whether it is on this machine, how long the raw output of agents is kept, which
// worktrees of failed or cancelled Runs of issues are left over for the Master to remove, where a
// repo's requirements come from (GitHub, GitLab, Gitea or the local backlog) and how often that
// source is polled, whether a repo delivers
// through pull requests (GitHub's) or merge requests (GitLab's) and what each is called, which
// code host a Run goes with, what a repo's entry in a source of requirements takes for the fields
// it leaves out, the defaults and limits of a repo's service settings, which names a repo's
// environment variables may have (the reserved ones too) and where its secret files may go, what
// an agent's entry in agents.yaml takes for the fields it leaves out, which ids a new agent may
// have and which of an agent's settings its CLI cannot honor exactly, how
// many Runs may execute across every repo
// (`concurrency.max_runs`), and the rules of iterations: how many
// children one plans at most, the kind auto-accept judges one by as a whole, which children a
// child waits for, its progress and where it stands.
// Pure logic (type imports, src/i18n.ts, src/store/types.ts, src/engine/discussion.ts and
// src/config/clis.ts only), so the dashboard shows the same rules the engine applies.

import { replyDeadline } from '../engine/discussion.js';
import { join, t } from '../i18n.js';
import {
  type Attempt,
  type AttemptOutcome,
  type Difficulty,
  type EventRow,
  FINISHED_RUN_STATUSES,
  type HostPlatform,
  type Iteration,
  type IterationChild,
  type IterationStatus,
  type Proposal,
  REQUIREMENT_SIZES,
  type RecheckPhase,
  type RequirementSize,
  type Run,
  type RunStatus,
  type Scout,
  TARGET_BROKEN_PHASES,
  type TargetBrokenPhase,
  type TargetRepair,
} from '../store/types.js';
import { cliTraits } from './clis.js';
import type {
  AgentConfig,
  BacklogConfig,
  Escalate,
  GiteaConfig,
  GiteaRepoConfig,
  GitHubConfig,
  GitHubRepoConfig,
  GitLabConfig,
  GitLabRepoConfig,
  RunOverrides,
  ScoutConfig,
  StageDef,
  WorkflowTemplate,
} from './schema.js';

/** Risk of a proposal, ordered; auto-accept takes everything up to a chosen level. */
export const RISKS = ['low', 'mid', 'high'] as const;
export type Risk = (typeof RISKS)[number];

/**
 * Size of a proposal, ordered and judged by scope (`sizeMeanings`): the same letters, with the
 * same meanings, as the size a requirement assessment gives.
 */
export const PROPOSAL_SIZES = REQUIREMENT_SIZES;
export type ProposalSize = RequirementSize;

/**
 * What a repo's entry under `github.repos`, `gitlab.repos`, `gitea.repos` or `backlog.repos`
 * takes for a field it leaves out: the schema fills these in, and the dashboard's form starts from
 * them and leaves out of its request the fields that equal them. `push` is in every source;
 * `deliver` and `watch_ci` (whether the platform's CI failing on the target branch counts as the
 * branch broken) are the code hosts' only (GitHub, GitLab, Gitea), and `remote` (the git remote a
 * local backlog repo pushes to and pulls from) the local backlog's only.
 */
export const REPO_SOURCE_DEFAULTS = {
  auto_accept: { max_risk: 'none', max_size: 'L' },
  auto_merge: false,
  max_run_attempts: 3,
  scout: { auto: true, interval_minutes: 0, max_proposals: 5, fallback_agents: [] },
  push: false,
  deliver: 'push',
  watch_ci: false,
  remote: 'origin',
} as const satisfies {
  auto_accept: { max_risk: 'none' | Risk; max_size: ProposalSize };
  auto_merge: boolean;
  max_run_attempts: number;
  scout: {
    auto: boolean;
    interval_minutes: number;
    max_proposals: number;
    fallback_agents: readonly string[];
  };
  push: boolean;
  deliver: 'push';
  watch_ci: boolean;
  remote: string;
};

/** The longest git remote name a local backlog repo may give as its `remote`, in characters. */
export const MAX_GIT_REMOTE_NAME_LENGTH = 100;

/**
 * Why `name` cannot be the git remote a local backlog repo pushes to and pulls from (`remote`
 * under `backlog.repos`), or null when it can: the schema's check, and the dashboard's form's.
 * Stricter than git: only ASCII letters, digits, `.`, `_` and `-` (so no `/` anywhere), so the
 * name is one that every git takes as a remote and reaches git's command line as nothing else
 * (not an option, not a path, not a refspec); not starting with `-` or `.`, no `..`, not ending
 * in `.lock`.
 */
export function gitRemoteNameProblem(name: string): string | null {
  if (name === '') {
    return t({ zh: '远端名不能为空', en: 'The remote name is empty' });
  }
  if (name.length > MAX_GIT_REMOTE_NAME_LENGTH) {
    return t({
      zh: `远端名太长：最多 ${MAX_GIT_REMOTE_NAME_LENGTH} 个字符`,
      en: `The remote name is too long: at most ${MAX_GIT_REMOTE_NAME_LENGTH} characters`,
    });
  }
  const shown = JSON.stringify(name);
  if (!/^[A-Za-z0-9._-]+$/.test(name)) {
    return t({
      zh: `远端名 ${shown} 不合法：只能包含英文字母、数字和 . _ -`,
      en: `${shown} is not a valid remote name: it may only contain letters, digits, ., _ and -`,
    });
  }
  if (name.startsWith('-') || name.startsWith('.')) {
    return t({
      zh: `远端名 ${shown} 不合法：不能以 - 或 . 开头`,
      en: `${shown} is not a valid remote name: it may not start with - or .`,
    });
  }
  if (name.includes('..')) {
    return t({
      zh: `远端名 ${shown} 不合法：不能包含 ..`,
      en: `${shown} is not a valid remote name: it may not contain ..`,
    });
  }
  if (name.endsWith('.lock')) {
    return t({
      zh: `远端名 ${shown} 不合法：不能以 .lock 结尾`,
      en: `${shown} is not a valid remote name: it may not end in .lock`,
    });
  }
  return null;
}

/**
 * What a repo's service settings (`Repo.serve`) take for a field the API is given without, the
 * same as the repos table's column defaults; the API's schema fills them in, and the dashboard's
 * form starts from them.
 */
export const REPO_SERVE_DEFAULTS = { readyPath: '/', readyTimeoutSeconds: 120 } as const;

/** The range of a repo's service's ready timeout, in whole seconds: the API and the form check it. */
export const REPO_SERVE_TIMEOUT_SECONDS = { min: 1, max: 3600 } as const;

/** Whether a ready path is one the API takes: it starts with `/`. */
export function serveReadyPathValid(path: string): boolean {
  return path.startsWith('/');
}

/** Whether a ready timeout is one the API takes: whole seconds within the range. */
export function serveReadyTimeoutValid(seconds: number): boolean {
  return (
    Number.isInteger(seconds) &&
    seconds >= REPO_SERVE_TIMEOUT_SECONDS.min &&
    seconds <= REPO_SERVE_TIMEOUT_SECONDS.max
  );
}

/** The longest container image name a repo may register, in characters. */
export const MAX_CONTAINER_IMAGE_LENGTH = 512;

/** Whitespace, characters below the space, DEL and the C1 controls. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: they are what it looks for.
const IMAGE_FORBIDDEN = /[\s\u0000-\u001f\u007f-\u009f]/u;

/**
 * Why `image` cannot be the container image a repo's commands run in (`Repo.container`), or null
 * when it can: the API's check, and the dashboard's form's. Whether docker can pull it is for
 * docker to say; this only keeps out what would be no image at all or would reach docker's
 * command line as something else: nothing, a space or control character splitting it, a leading
 * `-` docker would take for an option.
 */
export function containerImageProblem(image: string): string | null {
  if (image === '') {
    return t({ zh: '镜像名不能为空', en: 'The image name is empty' });
  }
  if (image.length > MAX_CONTAINER_IMAGE_LENGTH) {
    return t({
      zh: `镜像名太长：最多 ${MAX_CONTAINER_IMAGE_LENGTH} 个字符`,
      en: `The image name is too long: at most ${MAX_CONTAINER_IMAGE_LENGTH} characters`,
    });
  }
  const shown = JSON.stringify(image);
  if (IMAGE_FORBIDDEN.test(image)) {
    return t({
      zh: `镜像名 ${shown} 不能包含空白或控制字符`,
      en: `The image name ${shown} may not contain whitespace or control characters`,
    });
  }
  if (image.startsWith('-')) {
    return t({
      zh: `镜像名 ${shown} 不能以 - 开头：docker 会把它当成选项`,
      en: `The image name ${shown} may not start with -: docker would take it for an option`,
    });
  }
  return null;
}

/**
 * The event that records a removed repo taken out of another repo's related repos
 * (`Repo.related`): a global event (no Run), one for each repo that had it, its data
 * `{ repo, repoId, removed, removedName }` (the repo that had it by name and id, the removed one
 * by id and name). The dashboard says it on the Events page and reloads the repos on it.
 */
export const RELATED_REMOVED_EVENT = 'repo.related_removed';

/**
 * The largest content one of a repo's secret files may have, in bytes of UTF-8: the API refuses
 * more, and the dashboard's form says so before sending it.
 */
export const MAX_REPO_FILE_BYTES = 1024 * 1024;

/** Variables that hand GitHub credentials to gh and other tools. */
export const GITHUB_TOKEN_VARS = [
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
] as const;

/**
 * Variables that hand GitLab credentials to glab and other tools: glab reads the first three as
 * its token and CI_JOB_TOKEN when it logs in by itself in CI; python-gitlab reads the
 * GITLAB_PRIVATE_TOKEN and GITLAB_OAUTH_TOKEN ones.
 */
export const GITLAB_TOKEN_VARS = [
  'GITLAB_TOKEN',
  'GITLAB_ACCESS_TOKEN',
  'OAUTH_TOKEN',
  'GLAB_TOKEN',
  'CI_JOB_TOKEN',
  'GITLAB_PRIVATE_TOKEN',
  'GITLAB_OAUTH_TOKEN',
] as const;

/**
 * Variables that commonly hold a Gitea or Forgejo token: GITEA_TOKEN, the one the Master reads
 * its own from unless config.yaml's `gitea.token_env` names another, and FORGEJO_TOKEN. No CLI on
 * this machine reads them for the Master, so agents and their commands simply go without them
 * (`agentEnv`), where gh and glab get an invalid token instead.
 */
export const GITEA_TOKEN_VARS = ['GITEA_TOKEN', 'FORGEJO_TOKEN'] as const;

/**
 * The variables config.yaml has the Master read a code host's token from, besides the fixed lists
 * (`GITHUB_TOKEN_VARS`, `GITLAB_TOKEN_VARS`, `GITEA_TOKEN_VARS`): Gitea's `token_env` when there
 * is a gitea section, none otherwise. They go the way of the fixed ones: out of the environment of
 * agents and of the commands run on their work (`AgentEnvOptions.dropEnv`), and no repo may set
 * them (`isReservedEnvName`'s and `repoEnvNameProblem`'s `tokenVars`).
 */
export function hostTokenEnvNames(master: {
  gitea?: Pick<GiteaConfig, 'token_env'> | undefined;
}): string[] {
  return master.gitea ? [master.gitea.token_env] : [];
}

/**
 * Programs git and ssh ask for a password when there is no terminal. Editors set them to hand
 * out their own logins (VS Code's GIT_ASKPASS answers with its GitHub session).
 */
export const ASKPASS_VARS = ['GIT_ASKPASS', 'SSH_ASKPASS'] as const;

/** Reserved names besides those of the credential lists above and the prefixes below. */
const RESERVED_ENV_NAMES: ReadonlySet<string> = new Set([
  // Set by the Master on commands and services (verify/commands.ts, verify/serve.ts).
  'PORT',
  'CI',
  'FORCE_COLOR',
  'NO_COLOR',
  // Set by the Master to the Run's own temporary directory, or the trial's (agentEnv), removed
  // with it.
  'TMPDIR',
  // Where programs and the agent CLIs' logins are found.
  'PATH',
  'HOME',
  // What keeps agents and their commands away from the code hosts (agentEnv).
  'GH_CONFIG_DIR',
  'GIT_TERMINAL_PROMPT',
  ...GITHUB_TOKEN_VARS,
  ...GITLAB_TOKEN_VARS,
  ...GITEA_TOKEN_VARS,
  ...ASKPASS_VARS,
]);

/**
 * Whether a repo may not set the environment variable `name` for its commands and agents: the
 * Master sets it itself (PORT, ARES1_SERVICE_URL and every other ARES1_ one, CI, the color
 * switches, TMPDIR: the Run's own temporary directory, which goes with the Run), it finds
 * programs and logins (PATH, HOME), or it keeps them from the code hosts'
 * credentials (the token, askpass and gh config variables, GIT_TERMINAL_PROMPT, and git's
 * GIT_CONFIG_* config, which could bring back a credential helper). `tokenVars`: the token
 * variables config.yaml names (`hostTokenEnvNames`), reserved as well; without them, the names
 * reserved whatever the config, as the dashboard knows them. Case-sensitive, like the environment.
 */
export function isReservedEnvName(name: string, tokenVars: readonly string[] = []): boolean {
  return (
    RESERVED_ENV_NAMES.has(name) ||
    name.startsWith('GIT_CONFIG_') ||
    name.startsWith('ARES1_') ||
    tokenVars.includes(name)
  );
}

/** What a repo's variable name looks like: what shells take as one. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Whether `name` looks like a variable name, reserved or not (`repoEnvNameProblem`). */
export function isEnvName(name: string): boolean {
  return ENV_NAME.test(name);
}

/**
 * A name shells take, but that JavaScript objects do not keep as a key: assigning it sets the
 * object's prototype instead, so the variable would be dropped on its way into an environment
 * (and a zod record drops it too) while the dashboard listed it as registered.
 */
const PROTO_KEY = '__proto__';

/**
 * Why `name` cannot be a repo's variable, or null when it can: the API's check, and the
 * dashboard's form's on each row. `tokenVars`: the token variables config.yaml names
 * (`hostTokenEnvNames`), which the dashboard does not know, so only the Master refuses them.
 * Names may show; values never.
 */
export function repoEnvNameProblem(name: string, tokenVars: readonly string[] = []): string | null {
  if (tokenVars.includes(name)) {
    return t({
      zh: `变量名 ${name} 不能用：Master 从这个变量读 Gitea 的 API 令牌（config.yaml 的 gitea.token_env），Agent 和命令的环境里没有它，仓库不能设置`,
      en: `${name} cannot be used: the Master reads the Gitea API token from this variable (gitea.token_env in config.yaml), which agents and commands never get, so a repo cannot set it`,
    });
  }
  if (!isEnvName(name)) {
    return t({
      zh: `变量名 ${JSON.stringify(name)} 不合法：只能包含字母、数字和 _，且不能以数字开头`,
      en: `${JSON.stringify(name)} is not a valid variable name: it may only contain letters, digits and _, and may not start with a digit`,
    });
  }
  if (name === PROTO_KEY) {
    return t({
      zh: `变量名 ${name} 不能用：Master 用 JavaScript 处理变量，这个名字会被当成对象的原型，变量会被悄悄丢掉`,
      en: `${name} cannot be used: the Master handles variables in JavaScript, which takes this name for an object's prototype and would silently drop the variable`,
    });
  }
  if (isReservedEnvName(name)) {
    return t({
      zh: `变量名 ${name} 是保留的：Master 自己设置它，或用它把 Agent 和命令同代码托管平台的凭据隔开，仓库不能设置`,
      en: `${name} is reserved: the Master sets it itself or uses it to keep agents and commands away from the code hosts' credentials, so a repo cannot set it`,
    });
  }
  return null;
}

/** Why `value` cannot be the value of the variable `name`, or null when it can. */
export function repoEnvValueProblem(name: string, value: unknown): string | null {
  if (typeof value !== 'string') {
    return t({ zh: `变量 ${name} 的值应为字符串`, en: `The value of ${name} should be a string` });
  }
  if (value.includes('\0')) {
    return t({
      zh: `变量 ${name} 的值不能包含空字符（\\0）`,
      en: `The value of ${name} may not contain a null character (\\0)`,
    });
  }
  return null;
}

/**
 * Why config.yaml's `gitea.token_env` cannot be `name`, or null when it can: a variable name
 * (`isEnvName`) the Master does not set or need for something else (PATH, HOME, TMPDIR, PORT, CI,
 * GIT_CONFIG_*, ARES1_*, ...: `isReservedEnvName`), nor GitHub's or GitLab's token variables,
 * which gh and glab read. GITEA_TOKEN and FORGEJO_TOKEN (`GITEA_TOKEN_VARS`) may be.
 */
export function giteaTokenEnvProblem(name: string): string | null {
  if (!isEnvName(name) || name === PROTO_KEY) {
    return t({
      zh: '应为环境变量名：字母、数字和 _，不以数字开头',
      en: 'should be an environment variable name: letters, digits and _, not starting with a digit',
    });
  }
  if (isReservedEnvName(name) && !(GITEA_TOKEN_VARS as readonly string[]).includes(name)) {
    return t({
      zh: `${name} 不能用：Master 自己设置它、用它找程序和登录，或者它是 GitHub、GitLab 的令牌变量；请用 GITEA_TOKEN 或另一个专门放 Gitea 令牌的变量`,
      en: `${name} cannot be used: the Master sets it itself or finds programs and logins with it, or it is a GitHub or GitLab token variable; use GITEA_TOKEN or another variable kept for the Gitea token`,
    });
  }
  return null;
}

/**
 * Whether `repo` is a Gitea repo's "owner/name" (`issues_repo` under `gitea.repos`): two parts of
 * the characters Gitea allows in names (letters, digits, `_`, `.` and `-`), neither of them `.`
 * or `..`, which would lead the API's and git's URLs elsewhere. The schema's check, so that
 * loading config.yaml tells of it, and the Gitea client's before it calls Gitea or git.
 */
export function isGiteaRepoPath(repo: string): boolean {
  return /^[\w.-]+\/[\w.-]+$/.test(repo) && repo.split('/').every((p) => p !== '.' && p !== '..');
}

/** Characters below the space and DEL: a \0 or a line break has no place in a path. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: they are what it looks for.
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * Code points macOS's file systems leave out of a name when they compare it, so that `.git` with
 * a zero-width non-joiner (U+200C) in it is `.git` there; git refuses them in `.git` for the
 * same reason.
 */
const HFS_IGNORED = /[\u{200c}-\u{200f}\u{202a}-\u{202e}\u{206a}-\u{206f}\u{feff}]/gu;

/**
 * Why `path` cannot be where a repo's secret file goes, or null when it can: a path relative to
 * the repo's root with `/` between its parts, none of them empty, `.` or `..` (nothing outside
 * the worktree) nor `.git` in any case (macOS tells no case apart: git's own files). Whether the
 * target branch has committed a file there is for git to say. The API's check, and the
 * dashboard's form's by the path. Says which path, nothing else.
 */
export function repoFilePathProblem(path: string): string | null {
  const shown = JSON.stringify(path);
  if (path === '') {
    return t({ zh: '私密文件的路径不能为空', en: "A secret file's path may not be empty" });
  }
  if (CONTROL.test(path)) {
    return t({
      zh: `私密文件的路径 ${shown} 不能包含控制字符（比如 \\0 或换行）`,
      en: `The secret file path ${shown} may not contain control characters (such as \\0 or a line break)`,
    });
  }
  if (path.includes('\\')) {
    return t({
      zh: `私密文件的路径 ${shown} 不能包含反斜杠：各级目录之间用 / 分隔`,
      en: `The secret file path ${shown} may not contain a backslash: use / between directories`,
    });
  }
  if (path.startsWith('/')) {
    return t({
      zh: `私密文件的路径 ${shown} 应为相对仓库根目录的路径，不能以 / 开头`,
      en: `The secret file path ${shown} should be relative to the repo's root, not start with /`,
    });
  }
  const parts = path.split('/');
  if (parts.includes('')) {
    return t({
      zh: `私密文件的路径 ${shown} 不能有空的一级（结尾的 / 或连续的 //）`,
      en: `The secret file path ${shown} may not have an empty part (a / at the end, or //)`,
    });
  }
  if (parts.some((part) => part === '.' || part === '..')) {
    return t({
      zh: `私密文件的路径 ${shown} 不能包含 . 或 .. 这样的一级：文件只能写在仓库的工作目录里`,
      en: `The secret file path ${shown} may not have . or .. as a part: the file goes inside the repo's worktree`,
    });
  }
  if (parts.some((part) => part.replace(HFS_IGNORED, '').toLowerCase() === '.git')) {
    return t({
      zh: `私密文件的路径 ${shown} 不能落进 .git：那是 git 自己的目录`,
      en: `The secret file path ${shown} may not lead into .git, which is git's own directory`,
    });
  }
  return null;
}

/** A path as a file system that ignores case and Unicode normalization (macOS's) compares it. */
const foldPath = (path: string) => path.replace(HFS_IGNORED, '').normalize('NFC').toLowerCase();

/**
 * Why secret files at all of `paths` (valid ones) cannot be in one worktree, or null when they
 * can: one would be in a directory that another is, or two are one file where case is not told
 * apart (macOS: `.env` and `.ENV`). Says which paths, nothing else.
 */
export function repoFilePathsClash(paths: readonly string[]): string | null {
  const folded = paths.map((path) => [path, foldPath(path)] as const);
  for (const [i, [a, fa]] of folded.entries()) {
    for (const [b, fb] of folded.slice(i + 1)) {
      if (fa === fb) {
        return t({
          zh: `私密文件 ${a} 和 ${b} 只有大小写不同，在不区分大小写的文件系统（比如 macOS）上是同一个文件`,
          en: `The secret files ${a} and ${b} differ in case only, which makes them one file where case is not told apart (macOS, say)`,
        });
      }
      const [outer, inner] = fb.startsWith(`${fa}/`)
        ? [a, b]
        : fa.startsWith(`${fb}/`)
          ? [b, a]
          : [];
      if (outer !== undefined && inner !== undefined) {
        return t({
          zh: `私密文件 ${inner} 会在 ${outer} 这个目录里，而 ${outer} 自己也是私密文件`,
          en: `The secret file ${inner} would be in ${outer}, which is a secret file itself`,
        });
      }
    }
  }
  return null;
}

/**
 * What each size means, by scope. The one definition the scout's output format, the requirement
 * assessment's prompt and the Run detail page all show, so the scout and the assessment judge a
 * requirement the same way. Lower case and without end punctuation, for callers to put in a list
 * or a sentence.
 */
export function sizeMeanings(): Record<ProposalSize, string> {
  return t({
    zh: {
      S: '一处小改动，比如改一个函数、一段文字或一项配置',
      M: '不用拆分、一次就能做完的普通需求',
      L: '要改多个模块、一次做完容易超时或返工的需求，可能先拆成几步，再一步一步做',
    },
    en: {
      S: 'one small change, such as a function, a passage of text or a setting',
      M: 'an ordinary requirement done in one go, without splitting it',
      L: 'changes across several modules, likely to time out or need rework when done in one go, so it may be split into steps done one after another',
    },
  });
}

/**
 * What each difficulty means (`DIFFICULTIES`). The one definition the requirement assessment's
 * prompt and the Run detail page both show. Lower case and without end punctuation, for callers
 * to put in a list or a sentence.
 */
export function difficultyMeanings(): Record<Difficulty, string> {
  return t({
    zh: {
      low: '局部的小改动，比如改一处文案、补测试',
      mid: '跨模块的行为改动',
      high: '涉及核心的状态机、git 操作、数据库迁移，或者对正确性要求很高的改动',
    },
    en: {
      low: 'a small, local change, such as rewording some text or adding tests',
      mid: 'a change of behavior across modules',
      high: 'changes to a core state machine, git operations or database migrations, or work that has to be exactly right',
    },
  });
}

/** What auto-accept looks at in a proposal. */
export interface ProposalKind {
  risk: Risk;
  size: ProposalSize;
}

/**
 * How far auto-accept goes: the keys of a repo's `auto_accept` setting, so its config is passed
 * as it is.
 */
export interface AutoAcceptLimits {
  max_risk: Risk | 'none';
  max_size: ProposalSize;
}

/** Whether a kind of proposal is accepted without a human under the `auto_accept` limits. */
export type AutoAcceptRule = (p: ProposalKind, limits: AutoAcceptLimits) => boolean;

/**
 * Auto-accept what is within both limits: risk up to `max_risk` and size up to `max_size`.
 * `max_risk: none` accepts nothing, whatever the size.
 */
export const isAutoAcceptable: AutoAcceptRule = (p, limits) => {
  if (limits.max_risk === 'none') return false;
  return (
    RISKS.indexOf(p.risk) <= RISKS.indexOf(limits.max_risk) &&
    PROPOSAL_SIZES.indexOf(p.size) <= PROPOSAL_SIZES.indexOf(limits.max_size)
  );
};

/**
 * Whether size L proposals are accepted without a human at all (those of low risk, so whatever
 * risk `max_risk` allows): false with `max_risk: none` or a `max_size` below L. The config warning
 * about templates that cannot split L and the scout's prompt both go by it.
 */
export function autoAcceptsL(limits: AutoAcceptLimits): boolean {
  return isAutoAcceptable({ risk: 'low', size: 'L' }, limits);
}

/**
 * Whether a proposal waiting for a human holds the automatic scout back, once max_proposals of
 * them do; the same for every source of requirements (GitHub issues, the local backlog). Without
 * auto-accept (`max_risk: none`), every one does: a human decides them all. With it, only those
 * auto-accept would take but has not yet (today's count is used up), and those of an unknown kind
 * (`p` null: no scout record), to stay safe. Proposals beyond what auto-accept takes (over
 * `max_size` or `max_risk`) still wait for a human, but would otherwise stop the system for good,
 * so they do not count; the scout sees them among the requirements there are and does not propose
 * them again.
 */
export function holdsScout(p: ProposalKind | null, limits: AutoAcceptLimits): boolean {
  if (limits.max_risk === 'none') return true;
  return !p || isAutoAcceptable(p, limits);
}

/**
 * Whether a local proposal is left for its author to start: one a human wrote and kept pending
 * (POST /api/proposals with `start: false`) is the human's draft. Auto-accept does not take it,
 * whatever its risk and size, and it does not count among the proposals that hold the automatic
 * scout back (`holdsScout`, max_proposals): that limit is for the scouts' proposals piling up.
 */
export function authorDecides(p: Pick<Proposal, 'author' | 'status'>): boolean {
  return p.author === 'human' && p.status === 'pending';
}

/**
 * Whether a human may edit a local proposal (PATCH /api/proposals/:id), as one edits an issue
 * before adding ares1:ready: only while it is pending, a scout's or a human's alike. A decided one
 * is not, and neither is a step of an iteration, decided with its iteration as a whole.
 */
export function proposalEditable(p: Pick<Proposal, 'status' | 'iterationId'>): boolean {
  return p.status === 'pending' && p.iterationId === null;
}

/**
 * Longest title of a requirement a human writes (POST /api/proposals), in characters once
 * trimmed: one line, as a Run's title shows it. The dashboard's form stops there too.
 */
export const REQUIREMENT_TITLE_MAX = 200;
/** Longest text of each other field of a requirement a human writes, and of each list item. */
export const REQUIREMENT_TEXT_MAX = 20_000;
/** Most items of a list (evidence, acceptance criteria) of a requirement a human writes. */
export const REQUIREMENT_ITEMS_MAX = 50;

/**
 * Every kind of proposal (risk × size), split into those the Master accepts by itself under
 * `limits` and those left to a human. `rule` is the auto-accept rule; tests may pass another.
 */
export function acceptSplit(
  limits: AutoAcceptLimits,
  rule: AutoAcceptRule = isAutoAcceptable,
): { auto: ProposalKind[]; human: ProposalKind[] } {
  const auto: ProposalKind[] = [];
  const human: ProposalKind[] = [];
  for (const risk of RISKS) {
    for (const size of PROPOSAL_SIZES) {
      (rule({ risk, size }, limits) ? auto : human).push({ risk, size });
    }
  }
  return { auto, human };
}

/**
 * The most children one iteration plans, whatever a repo's `max_proposals`: a goal that needs
 * more is too large for one iteration and is narrowed down instead.
 */
export const MAX_ITERATION_CHILDREN = 8;

/**
 * The statuses of an iteration that is not over yet: waiting to be accepted, under way, or
 * blocked. A repo has at most one such iteration at a time; while it has one, the scout plans no
 * other.
 */
export const ITERATION_OPEN_STATUSES: readonly IterationStatus[] = ['pending', 'active', 'blocked'];

/**
 * An iteration as auto-accept judges it, as a whole: the highest risk and the largest size of its
 * children, compared with `auto_accept` by `isAutoAcceptable` like a single proposal. A plan
 * without children counts as the smallest kind.
 */
export function iterationKind(children: readonly ProposalKind[]): ProposalKind {
  let risk = 0;
  let size = 0;
  for (const child of children) {
    risk = Math.max(risk, RISKS.indexOf(child.risk));
    size = Math.max(size, PROPOSAL_SIZES.indexOf(child.size));
  }
  return { risk: RISKS[risk] as Risk, size: PROPOSAL_SIZES[size] as ProposalSize };
}

/** What the dependency rules look at in a child of an iteration. */
export type ChildDependency = Pick<IterationChild, 'position' | 'dependsOn'>;
export type ChildPlace = Pick<IterationChild, 'position' | 'status' | 'replacedBy'>;

/**
 * The positions a child really waits for: a child it depends on that was replaced stands for the
 * one that replaced it (followed as far as replacements go), so the plan goes on with the new
 * approach. Positions not in the plan, the child itself and repeats are left out, so a slip in a
 * plan cannot hold a child back for good.
 */
export function effectiveDependencies(
  child: ChildDependency,
  children: readonly Pick<IterationChild, 'position' | 'replacedBy'>[],
): number[] {
  const byPosition = new Map(children.map((c) => [c.position, c]));
  const result: number[] = [];
  for (const dep of child.dependsOn) {
    let at = dep;
    const seen = new Set<number>();
    while (!seen.has(at)) {
      seen.add(at);
      const next = byPosition.get(at)?.replacedBy;
      if (next === undefined) break;
      at = next;
    }
    if (!byPosition.has(at) || at === child.position || result.includes(at)) continue;
    result.push(at);
  }
  return result;
}

/** The positions a child still waits for: its effective dependencies that are not done. */
export function unmetDependencies(
  child: ChildDependency,
  children: readonly ChildPlace[],
): number[] {
  const byPosition = new Map(children.map((c) => [c.position, c]));
  return effectiveDependencies(child, children).filter((p) => byPosition.get(p)?.status !== 'done');
}

/**
 * Whether a child of an accepted iteration may start now (a Run be created for it): it waits for
 * nothing more (`waiting`, or already `ready`), was not replaced, and every child it depends on
 * is done.
 */
export function childReady(
  child: ChildDependency & ChildPlace,
  children: readonly ChildPlace[],
): boolean {
  return (
    (child.status === 'waiting' || child.status === 'ready') &&
    child.replacedBy === undefined &&
    unmetDependencies(child, children).length === 0
  );
}

/**
 * How far an iteration got: its children that are done, of all of them. Children that were
 * replaced are not counted; the ones that replaced them are.
 */
export function iterationProgress(children: readonly ChildPlace[]): {
  done: number;
  total: number;
} {
  const counted = children.filter((c) => c.replacedBy === undefined);
  return { done: counted.filter((c) => c.status === 'done').length, total: counted.length };
}

/**
 * Where an accepted iteration stands by its children: done once every child is (those replaced
 * aside), blocked while a child failed or was dropped and nothing replaced it, otherwise active.
 * Whether it is accepted (pending) or turned down (cancelled) is a human's decision, not its
 * children's. A plan without children is done: nothing is left to do, and the repo can go on.
 */
export function iterationStatusOf(
  children: readonly ChildPlace[],
): Extract<IterationStatus, 'active' | 'blocked' | 'done'> {
  const counted = children.filter((c) => c.replacedBy === undefined);
  if (counted.every((c) => c.status === 'done')) return 'done';
  if (counted.some((c) => c.status === 'failed' || c.status === 'dropped')) return 'blocked';
  return 'active';
}

export const SYSTEM_DEFAULTS = {
  escalate: {
    max_retries: 2,
    // Nobody has to be there: retry, then another agent, then the Run ends as failed.
    on_agent_error: 'switch_agent',
    // Over budget: the Run ends as failed rather than waiting for a human to raise the budget, so
    // nothing stops while nobody is around. A Run from an issue or a local proposal is redone,
    // within max_run_attempts and daily_budget_usd, so spending stays bounded.
    on_budget_exceeded: 'abort',
    // Out of reworks or rollbacks: the Run ends as failed, so an issue is redone with the reason
    // and nothing waits for a human.
    on_exhausted: 'fail',
    // Out of quota: the Run waits for its agent's quota in place, as before the setting existed.
    on_rate_limit: 'wait',
  } satisfies Required<Escalate>,
  max_loops: 3,
  /** How long an assess stage waits for a reply to its questions when it does not say. */
  reply_timeout_hours: 24,
};

export interface EffectiveStage {
  def: StageDef;
  gate: boolean;
  escalate: Required<Escalate>;
}

/** Resolve a stage's effective settings: system default → template → stage → run override. */
export function effectiveStage(
  template: WorkflowTemplate,
  stageId: string,
  overrides: RunOverrides,
): EffectiveStage {
  const def = template.stages.find((s) => s.id === stageId);
  if (!def) {
    throw new Error(
      t({
        zh: `模板 ${template.id} 中没有阶段 ${stageId}`,
        en: `Template ${template.id} has no stage ${stageId}`,
      }),
    );
  }
  const o = overrides.stages?.[stageId];
  return {
    def,
    gate: o?.gate ?? def.gate,
    escalate: {
      ...SYSTEM_DEFAULTS.escalate,
      ...stripUndefined(template.defaults?.escalate),
      ...stripUndefined(def.escalate),
      ...stripUndefined(o?.escalate),
    },
  };
}

export function effectiveMaxLoops(template: WorkflowTemplate, overrides: RunOverrides): number {
  return overrides.max_loops ?? template.defaults?.max_loops ?? SYSTEM_DEFAULTS.max_loops;
}

/**
 * What happens when a Run rolls back past max_loops: the template's `defaults.escalate.
 * on_exhausted`, else the system default. A rollback belongs to no single stage, so stage
 * settings do not apply, just as max_loops itself is set for the whole Run.
 */
export function loopsExhausted(template: WorkflowTemplate): Required<Escalate>['on_exhausted'] {
  return template.defaults?.escalate?.on_exhausted ?? SYSTEM_DEFAULTS.escalate.on_exhausted;
}

/**
 * How many hours an assess stage waits for a human to reply to its questions before the
 * assessment decides on its own: the stage's `reply_timeout_hours`, else the system default.
 * 0 = it does not wait; null = it waits however long it takes.
 */
export function replyTimeoutHours(def: StageDef): number | null {
  return def.reply_timeout_hours === undefined
    ? SYSTEM_DEFAULTS.reply_timeout_hours
    : def.reply_timeout_hours;
}

/**
 * When a Run blocked on the assessment's questions stops waiting for a reply and the assessment
 * decides on its own: the latest round's questions plus the assess stage's `replyTimeoutHours`
 * (`replyDeadline`, epoch milliseconds). null when the Run does not wait for a reply, its stage
 * waits however long it takes, or the discussion no longer ends with the questions: then only a
 * human moves it on. `stageIdOf` gives the stage of one of the Run's stage runs.
 */
export function discussionReplyWait(
  run: Pick<Run, 'status' | 'blocked' | 'discussion' | 'template'>,
  stageIdOf: (stageRunId: string) => string | undefined,
): { deadline: number; hours: number } | null {
  const info = run.blocked;
  if (run.status !== 'blocked' || info?.kind !== 'discussion' || !info.stageRunId) return null;
  const stageId = stageIdOf(info.stageRunId);
  const def = run.template.stages.find((s) => s.id === stageId);
  const hours = def ? replyTimeoutHours(def) : null;
  const deadline = replyDeadline(run.discussion, hours);
  return hours === null || deadline === null ? null : { deadline, hours };
}

/** A repo's Runs that are not done with, by whether they go on without a human. */
export interface UnfinishedRuns<R> {
  /**
   * They go on by themselves: queued, running, waiting for a reply to the assessment's
   * questions that times out (`discussionReplyWait`), or waiting for uncommitted changes on the
   * target branch to go away (`target_dirty`): nobody has to decide anything for those, they
   * only pause while a human's changes are in the way, and the engine merges them once the
   * changes are committed or discarded.
   */
  moving: R[];
  /**
   * Failed Runs whose issue waits to be redone (`awaitingRedo`): they go on by themselves too,
   * as a new Run once the wait before the redo (`redoDueAt`) is over. Never stuck.
   */
  redo: R[];
  /**
   * Only a human moves them on: every other blocked Run, paused Runs, Runs waiting for approval.
   */
  stuck: R[];
}

/**
 * Split a repo's Runs that are not done with by whether they go on without a human. The
 * automatic scout waits for the moving ones and for the redos to come, as their results change
 * what is worth doing next. The stuck ones would hold it for good when nobody is there, so they
 * count toward `max_proposals` together with the proposals waiting for a human instead: work left
 * for a human is still capped, but no longer stops the repo. Other finished Runs are left out.
 */
export function splitUnfinishedRuns<
  R extends Pick<Run, 'status' | 'blocked' | 'discussion' | 'template' | 'issue'>,
>(runs: readonly R[], stageIdOf: (stageRunId: string) => string | undefined): UnfinishedRuns<R> {
  const split: UnfinishedRuns<R> = { moving: [], redo: [], stuck: [] };
  for (const run of runs) {
    if (awaitingRedo(run)) {
      split.redo.push(run);
      continue;
    }
    if (FINISHED_RUN_STATUSES.includes(run.status)) continue;
    const moving =
      run.status === 'queued' ||
      run.status === 'running' ||
      (run.status === 'blocked' && run.blocked?.kind === 'target_dirty') ||
      discussionReplyWait(run, stageIdOf) !== null;
    (moving ? split.moving : split.stuck).push(run);
  }
  return split;
}

/** The Run's budget in USD: run override → template default; undefined = no budget. */
export function effectiveBudget(
  template: WorkflowTemplate,
  overrides: RunOverrides,
): number | undefined {
  return overrides.budget_usd ?? template.defaults?.budget_usd;
}

/**
 * Whether a Run over its budget waits for a human to raise it (`on_budget_exceeded: pause`) in
 * some stage, rather than ending as failed. Only stages that run an agent count: the budget is
 * checked before an agent runs.
 */
export function budgetPauses(template: WorkflowTemplate, overrides: RunOverrides): boolean {
  return template.stages.some(
    (s) =>
      runsAgent(s.kind) &&
      effectiveStage(template, s.id, overrides).escalate.on_budget_exceeded === 'pause',
  );
}

/**
 * Whether a round of the stage first splits it into tasks (a plan task, then one work task per
 * step) rather than doing it as one task: agent stages with `planning: llm` always; with
 * `planning: auto` only when the requirement's assessed size (`assessedSize`) is L, as splitting
 * a smaller one only costs more. Without an assessment, or one that gave no size, it is not split.
 */
export function plansStage(
  def: Pick<StageDef, 'kind' | 'planning'>,
  size: RequirementSize | undefined,
): boolean {
  if (def.kind !== 'agent') return false;
  return def.planning === 'llm' || (def.planning === 'auto' && size === 'L');
}

/**
 * Whether the template can split an L requirement into steps done one after another in one Run:
 * some agent stage plans (`planning: auto` or `llm`, so `plansStage` splits it for an L). Without
 * one, an L requirement goes to one Run as a whole. The config warning about auto-accepting L and
 * the scout's prompt both go by it.
 */
export function templateSplits(template: Pick<WorkflowTemplate, 'stages'>): boolean {
  return template.stages.some((s) => plansStage(s, 'L'));
}

/** The levels of an agent's capability (`tier`) and cost (`cost`) in agents.yaml, low first. */
export const AGENT_LEVELS = ['low', 'mid', 'high'] as const;
export type AgentLevel = (typeof AGENT_LEVELS)[number];

/**
 * What an agent may do (`permission` in agents.yaml): `full` runs commands too, `safe` only edits
 * files (a CLI whose `strictSafe` is false in `CLI_TRAITS` cannot tell the two apart:
 * `agentSettingWarnings`).
 */
export const AGENT_PERMISSIONS = ['full', 'safe'] as const;
export type AgentPermission = (typeof AGENT_PERMISSIONS)[number];

/**
 * What an agent's entry in agents.yaml takes for a field it leaves out: the schema fills these in,
 * and the dashboard's form starts from them and leaves out of its request the fields that equal
 * them. `tags` and `args` left out are empty; `effort`, the CLI's own default.
 */
export const AGENT_DEFAULTS = {
  tier: 'mid',
  cost: 'mid',
  enabled: true,
  permission: 'full',
} as const satisfies {
  tier: AgentLevel;
  cost: AgentLevel;
  enabled: boolean;
  permission: AgentPermission;
};

/** What a new agent's id may be, as a stage's or a template's id. */
export const AGENT_ID = /^[a-z][a-z0-9_-]*$/;

/**
 * Why `id` cannot be a new agent's id, or null when it can: the API's check (POST /api/agents)
 * and the dashboard's form's.
 */
export function agentIdProblem(id: string): string | null {
  if (AGENT_ID.test(id)) return null;
  return t({
    zh: 'Agent 的 id 要以小写字母开头，只能包含小写字母、数字、- 和 _',
    en: "An agent's id starts with a lowercase letter and may only contain lowercase letters, digits, - and _",
  });
}

/**
 * Settings of a valid agent its CLI cannot honor exactly, in the language in use: loading
 * agents.yaml warns of them, and the dashboard's form says them by the field: `permission: safe`
 * for a CLI with no "edits only" mode (`strictSafe` false in `CLI_TRAITS`), what it does instead.
 */
export function agentSettingWarnings(agent: { cli: string; permission: string }): string[] {
  const traits = cliTraits(agent.cli);
  if (agent.permission !== 'safe' || traits === undefined || traits.strictSafe) return [];
  return [traits.safeWarning()];
}

const LEVEL_RANKS = { low: 0, mid: 1, high: 2 } as const;

/**
 * Rank of a level, low < mid < high: the levels of an agent's tier and cost (agents.yaml) and of
 * a requirement's difficulty (`DIFFICULTIES`), so they compare with each other.
 */
export function levelRank(level: Difficulty | AgentConfig['tier'] | AgentConfig['cost']): number {
  return LEVEL_RANKS[level];
}

/**
 * The agents a stage may run with, in the template's order: its `agent_candidates` when it has
 * them, otherwise its one `agent`; empty when it has neither (merge, placeholder and command
 * stages).
 */
export function stageAgentIds(def: Pick<StageDef, 'agent' | 'agent_candidates'>): string[] {
  if (def.agent_candidates) return [...def.agent_candidates];
  return def.agent ? [def.agent] : [];
}

/**
 * Why `chooseStageAgent` chose its agent: `first` = the Run has no difficulty, so the first
 * usable candidate; `fit` = the cheapest whose tier is at least the difficulty; `highest` = no
 * candidate's tier is that high, so the highest tier.
 */
export type StageAgentReason = 'first' | 'fit' | 'highest';

/**
 * What the engine records when a round of a stage with `agent_candidates` starts (event
 * `agent.selected`): who it gave the round to and why. `unavailable` = no candidate could run the
 * stage, so it went to the first one, whose task then goes the way of an agent that cannot run
 * (by `on_agent_error`). A type alias rather than an interface, so that it passes as event data
 * (`Record<string, unknown>`).
 */
export type AgentSelection = {
  stageId: string;
  round: number;
  taskId: string;
  agentId: string;
  difficulty: Difficulty | null;
  reason: StageAgentReason | 'unavailable';
  candidates: string[];
  /**
   * The candidates that could run the round but were out of quota when it started, so passed
   * over (`chooseStageAgent`'s `limited`); when `agentId` is among them, every candidate that
   * could run it was, and the choice went by the rules as if none were. Left out when none was
   * (and in events recorded before it was).
   */
  outOfQuota?: string[];
};

/**
 * Who does a stage's work, from its candidates (`stageAgentIds`) by the requirement's assessed
 * difficulty (`assessedDifficulty`). Only candidates that are enabled (in `agents`, which holds
 * enabled agents only) and that `usable` says can run the stage count; undefined when none does.
 * Among them, those `limited` says are out of quota are passed over, unless all of them are: then
 * the choice goes as if none were. Without a difficulty (no assess stage, an assessment that gave
 * none or was recorded before assessments gave one) it is the first of them in the list. With
 * one, it is the cheapest of those whose tier is at least the difficulty, equal costs going by
 * the list's order; when no tier is that high, the highest tier, then the cheapest, then the
 * list's order. Only `tier` and `cost` of the agents are read.
 */
export function chooseStageAgent(
  candidates: readonly string[],
  agents: ReadonlyMap<string, Pick<AgentConfig, 'id' | 'tier' | 'cost'>>,
  difficulty: Difficulty | undefined,
  usable: (id: string) => boolean,
  limited: (id: string) => boolean = () => false,
): { id: string; reason: StageAgentReason } | undefined {
  const runnable = candidates.flatMap((id) => {
    const agent = agents.get(id);
    return agent && usable(id) ? [agent] : [];
  });
  const withQuota = runnable.filter((a) => !limited(a.id));
  const available = withQuota.length > 0 ? withQuota : runnable;
  const [first] = available;
  if (!first) return undefined;
  if (difficulty === undefined) return { id: first.id, reason: 'first' };
  type Candidate = (typeof available)[number];
  const byCost = (a: Candidate, b: Candidate) => levelRank(a.cost) - levelRank(b.cost);
  // Array.prototype.sort is stable: equal ranks keep the list's order.
  const fit = available.filter((a) => levelRank(a.tier) >= levelRank(difficulty)).sort(byCost)[0];
  if (fit) return { id: fit.id, reason: 'fit' };
  const highest =
    [...available].sort((a, b) => levelRank(b.tier) - levelRank(a.tier) || byCost(a, b))[0] ??
    first;
  return { id: highest.id, reason: 'highest' };
}

/**
 * Where a registered repo keeps its own workflow templates, from its root; they are read as
 * committed on its target branch.
 */
export const REPO_WORKFLOWS_DIR = '.ares1/workflows';

/**
 * Whether an event of type `type` says a target branch is at another commit now: a Run merged
 * into it, or it was pulled from the code host (GitHub, GitLab or Gitea). What is read from the
 * branch (the repo's own templates, its example env file) may have changed.
 */
export function targetBranchMovedBy(type: string): boolean {
  return type === 'merge.done' || type === 'github.pulled' || type === 'github.merged_remote';
}

/** Where a template comes from: the home directory's workflows/, or the repo's own. */
export type TemplateSource = 'home' | 'repo';

/**
 * The template a repo's Runs get by id: the home directory's first, as this machine's override
 * of the repo's, then the repo's own (`repo`: the templates of that repo only, so no repo sees
 * another's). Null when neither has it.
 */
export function resolveTemplate<T>(
  id: string,
  home: ReadonlyMap<string, T>,
  repo: ReadonlyMap<string, T> | undefined,
): { template: T; source: TemplateSource } | null {
  const fromHome = home.get(id);
  if (fromHome !== undefined) return { template: fromHome, source: 'home' };
  const fromRepo = repo?.get(id);
  if (fromRepo !== undefined) return { template: fromRepo, source: 'repo' };
  return null;
}

/**
 * Stage kinds an agent runs in. In merge, placeholder and command stages the Master does the work
 * itself, so nothing there errors, is reworked or checks the budget.
 */
export function runsAgent(kind: StageDef['kind']): boolean {
  return kind === 'agent' || kind === 'review' || kind === 'assess' || kind === 'acceptance';
}

/**
 * Whether a repo's settings in its code host's section (`github.repos` / `gitlab.repos` /
 * `gitea.repos`) deliver its Runs' work through a pull request: GitHub's and Gitea's
 * `deliver: pr`, or GitLab's `deliver: mr`, its merge request. Each platform's schema takes its
 * own word only, so either word is the platform's.
 */
export function repoDeliversByPr(repo: {
  deliver: GitHubRepoConfig['deliver'] | GitLabRepoConfig['deliver'] | GiteaRepoConfig['deliver'];
}): boolean {
  return repo.deliver === 'pr' || repo.deliver === 'mr';
}

/**
 * Whether the repo delivers its Runs' work through pull requests: `deliver: pr` on GitHub and
 * Gitea, or merge requests, `deliver: mr` on GitLab (`repoDeliversByPr`). The merge stage then
 * leaves the local target branch alone and the Run waits for its pull request on the code host
 * (`pr_open`). Goes by what config.yaml says, also when push is off, which disables the repo for
 * its code host: its Runs then wait at the merge until the configuration is fixed, rather than
 * merge locally what was meant to go through a pull request. Goes by the settings of the source
 * the repo's requirements come from (`requirementSource`): a name GitHub shares with GitLab is
 * GitHub's, and a repo of the local backlog has no code host to open one on.
 */
export function deliversByPr(master: RequirementSources, repoName: string): boolean {
  const source = requirementSource(master, repoName);
  const repo =
    source === 'github'
      ? master.github?.repos[repoName]
      : source === 'gitlab'
        ? master.gitlab?.repos[repoName]
        : source === 'gitea'
          ? master.gitea?.repos[repoName]
          : undefined;
  return repo !== undefined && repoDeliversByPr(repo);
}

/**
 * The words for a code host and the change requests Runs deliver through there, in what the
 * Master writes for people: GitHub's and Gitea's pull requests (PR #12), GitLab's merge requests
 * (MR !12). Only the words differ: the `pr_open` status, the Run's `pr`, the `github.pr_*` events,
 * labels and hidden markers are the same on all of them.
 */
export interface ChangeRequestTerms {
  /** The platform as people know it, the same in every language. */
  host: 'GitHub' | 'GitLab' | 'Gitea';
  /** The short name, the same in every language: PR, MR. */
  short: 'PR' | 'MR';
  /** The long name English texts use: pull request, merge request. */
  long: 'pull request' | 'merge request';
  /** `long` at the start of a sentence: Pull request, Merge request. */
  longCapital: 'Pull request' | 'Merge request';
  /** The `deliver` setting that delivers through them: pr, mr. */
  deliver: 'pr' | 'mr';
  /** How a change request's number is written: #12 on GitHub and Gitea, !12 on GitLab. */
  number(n: number): string;
}

/** The words for `platform`, GitHub's when it is not given (`ChangeRequestTerms`). */
export function changeRequestTerms(platform: HostPlatform | undefined): ChangeRequestTerms {
  if (platform === 'gitlab') {
    return {
      host: 'GitLab',
      short: 'MR',
      long: 'merge request',
      longCapital: 'Merge request',
      deliver: 'mr',
      number: (n) => `!${n}`,
    };
  }
  return {
    host: platform === 'gitea' ? 'Gitea' : 'GitHub',
    short: 'PR',
    long: 'pull request',
    longCapital: 'Pull request',
    deliver: 'pr',
    number: (n) => `#${n}`,
  };
}

/**
 * The code host a Run goes with, for the words of what is written about it: its issue's
 * (`RunIssue.platform`); for a Run of no issue, such as one the Master created to merge the
 * target branch's new commits, its repo's source of requirements (`source`, from
 * `requirementSource`): GitLab for a repo of `gitlab.repos`, Gitea for one of `gitea.repos`,
 * GitHub otherwise.
 */
export function runPlatform(
  run: Pick<Run, 'issue'>,
  source: RequirementSource | null | undefined,
): HostPlatform {
  if (run.issue) return run.issue.platform ?? 'github';
  return source === 'gitlab' || source === 'gitea' ? source : 'github';
}

/**
 * Where a repo's requirements come from: GitHub issues, GitLab issues, Gitea issues, or the local
 * backlog.
 */
export type RequirementSource = 'github' | 'gitlab' | 'gitea' | 'backlog';

/** The parts of config.yaml that say where repos' requirements come from. */
export interface RequirementSources {
  github?: Pick<GitHubConfig, 'repos'> | undefined;
  gitlab?: Pick<GitLabConfig, 'repos'> | undefined;
  gitea?: Pick<GiteaConfig, 'repos'> | undefined;
  backlog?: Pick<BacklogConfig, 'repos'> | undefined;
}

/**
 * Where a repo's requirements come from: GitHub issues (`github.repos`), GitLab issues
 * (`gitlab.repos`), Gitea issues (`gitea.repos`), the local backlog (`backlog.repos`), or none of
 * them (null). A repo in more than one is a configuration error that disables all but the first
 * of them in that order, which keeps the repo.
 */
export function requirementSource(
  master: RequirementSources,
  repoName: string,
): RequirementSource | null {
  if (master.github && Object.hasOwn(master.github.repos, repoName)) return 'github';
  if (master.gitlab && Object.hasOwn(master.gitlab.repos, repoName)) return 'gitlab';
  if (master.gitea && Object.hasOwn(master.gitea.repos, repoName)) return 'gitea';
  if (master.backlog && Object.hasOwn(master.backlog.repos, repoName)) return 'backlog';
  return null;
}

/**
 * Key of the problems of a repo's entry under config.yaml's `<source>.repos` in the
 * configuration's `errors`, e.g. "config.yaml#github.repos.app": problems there disable the entry.
 */
export function sourceConfigKey(source: RequirementSource, repoName: string): string {
  return `config.yaml#${source}.repos.${repoName}`;
}

/** `poll_minutes` when a source does not say. */
const DEFAULT_POLL_MINUTES = 5;

/**
 * How often the Master polls where a repo's requirements come from (`requirementSource`): that
 * source's `poll_minutes`; 5 for a repo of none of them. A failed Run's redo waits by it.
 */
export function sourcePollMinutes(
  master: {
    github?: Pick<GitHubConfig, 'repos' | 'poll_minutes'> | undefined;
    gitlab?: Pick<GitLabConfig, 'repos' | 'poll_minutes'> | undefined;
    gitea?: Pick<GiteaConfig, 'repos' | 'poll_minutes'> | undefined;
    backlog?: Pick<BacklogConfig, 'repos' | 'poll_minutes'> | undefined;
  },
  repoName: string,
): number {
  const source = requirementSource(master, repoName);
  return (source && master[source]?.poll_minutes) ?? DEFAULT_POLL_MINUTES;
}

/**
 * Whether one more Run may start while `executing` Runs execute across every repo, under
 * config.yaml's `concurrency.max_runs` (undefined or null = no limit). Executing Runs count as
 * for `concurrency.per_repo`: every Run the engine drives, those waiting to retry after an agent
 * error and those waiting for their repo's merge lock included; queued Runs (also those waiting
 * for their agent's quota), Runs waiting for approval, blocked and paused Runs do not. Lowering
 * the limit stops no executing Run: no new one starts until fewer execute.
 */
export function roomUnderMaxRuns(executing: number, maxRuns: number | null | undefined): boolean {
  return maxRuns === undefined || maxRuns === null || executing < maxRuns;
}

/**
 * Whether a queued Run waits for room under `concurrency.max_runs`: that many Runs execute across
 * every repo (`roomUnderMaxRuns`). A Run waiting for its agent's quota or API (`rateLimited`)
 * waits for that first, so it is not said to wait for this. The Run may wait for room in its own repo
 * (`concurrency.per_repo`) as well.
 */
export function waitsForMaxRuns(
  run: Pick<Run, 'status'>,
  rateLimited: boolean,
  executing: number,
  maxRuns: number | null | undefined,
): boolean {
  return run.status === 'queued' && !rateLimited && !roomUnderMaxRuns(executing, maxRuns);
}

/**
 * The most paths an assessment may name as the ones a Run expects to change (its `touches`).
 * More are cut off rather than rejected: a long list is still useful, and an assessment should
 * not fail over it. Twenty is enough to name the directories of a change that spans the repo.
 */
export const MAX_TOUCHES = 20;

/**
 * Normalizes the paths an assessment says a Run expects to change into repo-relative paths that
 * `touchesOverlap` can compare segment by segment. Each item is trimmed, `\` becomes `/`, empty
 * and `.` segments go (so leading `./`, repeated `/` and a trailing `/` do too); an item that is
 * then empty, absolute (`/…`, or a drive such as `C:` / `C:/`) or has a `..` segment is dropped,
 * since it names nothing inside the repo, or something outside it. Duplicates keep their first
 * place, and the first `MAX_TOUCHES` stay. Agents write these by hand, so the list is cleaned
 * rather than failing the assessment. Nothing left (or no list) gives undefined: the Run then has
 * no touches and never counts as conflicting with another, as before touches existed.
 */
export function normalizeTouches(raw: readonly string[] | undefined): string[] | undefined {
  if (!raw) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const path = normalizeTouch(item);
    if (path === null || seen.has(path)) continue;
    seen.add(path);
    out.push(path);
    if (out.length === MAX_TOUCHES) break;
  }
  return out.length > 0 ? out : undefined;
}

/** One item of `normalizeTouches`, or null when it is dropped. */
function normalizeTouch(item: string): string | null {
  const path = item.trim().replace(/\\/g, '/');
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) return null;
  const segments = path.split('/').filter((s) => s !== '' && s !== '.');
  if (segments.length === 0 || segments.includes('..')) return null;
  return segments.join('/');
}

/** Whether every segment of `dir` begins `path`: the same path, or one of its directories. */
function containsPath(dir: readonly string[], path: readonly string[]): boolean {
  return dir.length <= path.length && dir.every((segment, i) => segment === path[i]);
}

/**
 * The paths where two Runs' touches (as `normalizeTouches` leaves them) overlap; empty when they
 * do not. Two paths overlap when they are the same or one is a directory of the other, compared
 * by `/` segments, so `src/a` and `src/ab` do not overlap while `src` and `src/a` do. Of an
 * overlapping pair the more specific path is given (`src/a` there), as it says best where the two
 * Runs meet. The result has no duplicates and follows the order of `a`. A side without touches
 * (no assessment stage, or the assessment named none) overlaps nothing: such a Run is scheduled
 * as before touches existed.
 */
export function touchesOverlap(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): string[] {
  if (!a?.length || !b?.length) return [];
  const others = b.map((path) => ({ path, segments: path.split('/') }));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const path of a) {
    const segments = path.split('/');
    for (const other of others) {
      let deeper: string | null = null;
      if (containsPath(segments, other.segments)) deeper = other.path;
      else if (containsPath(other.segments, segments)) deeper = path;
      if (deeper === null || seen.has(deeper)) continue;
      seen.add(deeper);
      out.push(deeper);
    }
  }
  return out;
}

/** A Run's id and the paths it expects to change (`normalizeTouches`), if its assessment said. */
export interface RunTouches {
  runId: string;
  touches: readonly string[] | undefined;
}

/** The Run another one waits for, and the paths both expect to change (`touchesOverlap`). */
export interface ConflictBlock {
  runId: string;
  paths: string[];
}

/**
 * Which of `others` (Runs executing in the same slot that are past their assessment and not yet
 * past their merge) keeps a Run with these `touches` from going on, so that two Runs expected to
 * change the same place do not work at once and then conflict at the merge: the first in order
 * that overlaps it (`touchesOverlap`), with the overlapping paths. Runs in `outlasted` are passed
 * over: the Run has already waited for one of their merges, and waiting on the same Run again
 * could starve it. A Run without touches is held back by none (null), and so is one that overlaps
 * nothing.
 */
export function conflictBlocker(
  touches: readonly string[] | undefined,
  others: readonly RunTouches[],
  outlasted: ReadonlySet<string>,
): ConflictBlock | null {
  if (!touches?.length) return null;
  for (const other of others) {
    if (outlasted.has(other.runId)) continue;
    const paths = touchesOverlap(touches, other.touches);
    if (paths.length > 0) return { runId: other.runId, paths };
  }
  return null;
}

/**
 * Overrides of a Run created from a GitHub issue: with `auto_merge` the approvals
 * of the merge stages are off; other approval points of the template stay. The dashboard's guide
 * shows the same rule.
 */
export function issueRunOverrides(
  template: WorkflowTemplate | undefined,
  autoMerge: boolean,
): RunOverrides | undefined {
  const merges = (template?.stages ?? []).filter((st) => st.kind === 'merge');
  if (!autoMerge || merges.length === 0) return undefined;
  return { stages: Object.fromEntries(merges.map((st) => [st.id, { gate: false }])) };
}

/** An exponential backoff: the first wait, doubled on each further retry up to the longest. */
export interface Backoff {
  firstMs: number;
  maxMs: number;
}

/** The wait before the `retry`-th retry (1 = the first). */
export function backoffMs(backoff: Backoff, retry: number): number {
  return Math.min(backoff.firstMs * 2 ** Math.max(0, retry - 1), backoff.maxMs);
}

/** The longest a failed Run of an issue or a local proposal waits before it is redone. */
export const REDO_BACKOFF_MAX_HOURS = 2;

/**
 * How long a requirement (an issue, or a local proposal) waits after its `attempt`-th Run (1 =
 * the first) failed before the next attempt starts: poll_minutes × 2^(attempt-1), at most
 * REDO_BACKOFF_MAX_HOURS. A passing outage of the agents' API or of the network fails every agent
 * at once, retries and switching agents included; without a wait the attempts would be used up
 * within minutes and the requirement given up. A failure the code itself brings about every time
 * only ends a little later: the attempts and their cost stay the same.
 */
export function redoDelayMs(attempt: number, pollMinutes: number): number {
  return backoffMs(
    { firstMs: pollMinutes * 60_000, maxMs: REDO_BACKOFF_MAX_HOURS * 3_600_000 },
    attempt,
  );
}

/**
 * Whether the Run failed and its issue waits for it to be redone (the issue has attempts left,
 * nobody closed it or started it over yet). Such a Run goes on by itself: the bridge redoes it
 * once `redoDueAt` has passed, the day's budget allows and the work switch is on.
 */
export function awaitingRedo(run: Pick<Run, 'status' | 'issue'>): boolean {
  return run.status === 'failed' && run.issue?.redo === 'pending';
}

/**
 * When the failed Run's issue is redone, epoch ms: `redoDelayMs` for its attempt after it ended.
 * Over the day's budget or with the work switch off it waits longer. Counted from the Run alone,
 * so it holds across Master restarts. null when it does not wait for a redo (`awaitingRedo`).
 */
export function redoDueAt(
  run: Pick<Run, 'status' | 'issue' | 'finishedAt' | 'updatedAt'>,
  pollMinutes: number,
): number | null {
  if (!awaitingRedo(run)) return null;
  return redoDueAfter(run.issue?.attempt ?? 1, run.finishedAt ?? run.updatedAt, pollMinutes);
}

/**
 * When the next attempt at a requirement whose `attempt`-th Run failed is due, epoch ms:
 * `redoDelayMs` after that Run ended (`endedAt`, ISO time). The one wait of issues
 * (`redoDueAt`) and local proposals (`proposalRedoDueAt`) alike.
 */
export function redoDueAfter(attempt: number, endedAt: string, pollMinutes: number): number {
  return Date.parse(endedAt) + redoDelayMs(attempt, pollMinutes);
}

/** The iteration a local proposal is a step of, as far as redoing the step's Runs goes. */
export type RedoIteration = Pick<Iteration, 'status' | 'children'>;

/**
 * Whether a failed Run of a local proposal may still be followed by a redo, as far as what it
 * belongs to goes: a proposal of its own, always; a step of an iteration (`iteration`, the one its
 * `iterationId` names; null or undefined when it is not known) only while that iteration is
 * accepted and not over (active or blocked) and the step was neither replaced by a scout nor
 * dropped. Once the iteration was cancelled, turned down or is over, or the step was replaced,
 * the failure is neither recorded nor redone: nobody wants that step any more.
 */
export function proposalRedoAllowed(
  p: Pick<Proposal, 'id' | 'iterationId'>,
  iteration: RedoIteration | null | undefined,
): boolean {
  if (p.iterationId === null) return true;
  if (!iteration || (iteration.status !== 'active' && iteration.status !== 'blocked')) {
    return false;
  }
  const child = iteration.children.find((c) => c.proposalId === p.id);
  return child !== undefined && child.replacedBy === undefined && child.status !== 'dropped';
}

/**
 * Whether a proposal of the local backlog waits for its failed Run to be redone: accepted,
 * attempts were left when its latest Run failed, and still wanted (`proposalRedoAllowed`, with
 * the iteration it is a step of if any). It goes on by itself, as a new Run once
 * `proposalRedoDueAt` has passed, the day's budget allows and the work switch is on.
 */
export function proposalAwaitingRedo(
  p: Pick<Proposal, 'id' | 'status' | 'iterationId' | 'redo'>,
  iteration: RedoIteration | null | undefined,
): boolean {
  return p.status === 'accepted' && p.redo === 'pending' && proposalRedoAllowed(p, iteration);
}

/**
 * When a proposal waiting to be redone (`proposalAwaitingRedo`, with the iteration it is a step
 * of if any) gets its next attempt, epoch ms: the wait of an issue (`redoDueAfter`) after its
 * latest Run (`run`) ended, by the local backlog's poll_minutes. Over the day's budget or with
 * the work switch off it waits longer. Counted from the records alone, so it holds across Master
 * restarts. null when it does not wait for a redo.
 */
export function proposalRedoDueAt(
  p: Pick<Proposal, 'id' | 'status' | 'iterationId' | 'redo' | 'attempt'>,
  iteration: RedoIteration | null | undefined,
  run: Pick<Run, 'finishedAt' | 'updatedAt'>,
  pollMinutes: number,
): number | null {
  if (!proposalAwaitingRedo(p, iteration)) return null;
  return redoDueAfter(p.attempt, run.finishedAt ?? run.updatedAt, pollMinutes);
}

/**
 * How many Runs a requirement whose latest Run is its `attempt`-th gets in all: its repo's
 * `max_run_attempts`, or `attempt` when it is past that already (the setting was lowered since
 * it started), so that 「第 n/m 次」 never has n above m.
 */
export function attemptsAllowed(maxRunAttempts: number, attempt: number): number {
  return Math.max(maxRunAttempts, attempt);
}

/**
 * Whether a human may start a local proposal over (`POST /api/proposals/:id/restart`), counting
 * its attempts from 1 again: it failed, its Runs having used up `max_run_attempts`; a step of an
 * iteration only while that iteration still wants it (`proposalRedoAllowed`: accepted and not
 * over, the step neither replaced nor dropped). A step that failed otherwise (its Run terminated,
 * or its assessment dropped the requirement) is not: its proposal is still accepted.
 */
export function proposalRestartable(
  p: Pick<Proposal, 'id' | 'status' | 'iterationId'>,
  iteration: RedoIteration | null | undefined,
): boolean {
  return p.status === 'failed' && proposalRedoAllowed(p, iteration);
}

/**
 * How long a Run or a scout waits when its agent is out of quota or rate-limited: until the reset
 * time the CLI gave plus `marginMs` (clocks differ, and a quota may come back a little late);
 * without one, a backoff over the limits hit in a row.
 */
export interface RateLimitWait extends Backoff {
  marginMs: number;
}

/** 5, 10, 20, 40 minutes, then hourly; one more minute after a reset time the CLI gave. */
export const RATE_LIMIT_WAIT: RateLimitWait = {
  firstMs: 300_000,
  maxMs: 3_600_000,
  marginMs: 60_000,
};

/**
 * The wait after an agent hit a limit at `now`: until `resetAt` (epoch ms, from the CLI) plus the
 * margin when it is still ahead, else the backoff for the `inARow`-th limit in a row.
 */
export function rateLimitDelayMs(
  wait: RateLimitWait,
  now: number,
  resetAt: number | undefined,
  inARow: number,
): number {
  if (resetAt !== undefined && resetAt > now) return resetAt - now + wait.marginMs;
  return backoffMs(wait, inARow);
}

/**
 * How long a Run or a scout waits when its agent could not reach its API (the network refused or
 * dropped the request, or the API was overloaded): 1, 2, 4, 8 minutes, then every 15, for as long
 * as it takes. Such an outage says nothing about the requirement or the code, and may last hours;
 * the Run tries the same task again at these times until the API answers, using up nothing, and
 * the automatic scout scouts again at them (see scoutLimitWait).
 */
export const UNREACHABLE_WAIT: Backoff = { firstMs: 60_000, maxMs: 900_000 };

/**
 * What a queued Run waits for in place, with no attempt used up: its agent's quota
 * (`rate_limited`), or its agent's API to answer again (`unreachable`). Each is the outcome of the
 * attempt that started the wait, and names its event (`task.rate_limited`, `task.unreachable`).
 */
export type AgentWaitKind = Extract<AttemptOutcome, 'rate_limited' | 'unreachable'>;

/** The event a Run records when its agent starts a wait of this kind. */
export function agentWaitEvent(kind: AgentWaitKind): `task.${AgentWaitKind}` {
  return `task.${kind}`;
}

/**
 * The latest attempts of a task in a row that ended with `outcome` (`attempts`: the task's,
 * oldest first): how many, and when the first of them started (null when none did). An attempt
 * that ended any other way, was stopped or interrupted ends the series. How many limits or
 * unreachable APIs in a row a Run's wait backs off by, and since when it waits.
 */
export function outcomesInARow(
  attempts: readonly Pick<Attempt, 'outcome' | 'startedAt'>[],
  outcome: AttemptOutcome,
): { count: number; since: string | null } {
  let count = 0;
  let since: string | null = null;
  for (let i = attempts.length - 1; i >= 0; i--) {
    const a = attempts[i];
    if (a?.outcome !== outcome) break;
    count++;
    since = a.startedAt;
  }
  return { count, since };
}

/**
 * A queued Run waiting in place for its agent: what for (`kind`), the agent, when the Run goes on
 * (epoch ms), since when it has been waiting (ISO: the start of the first attempt of its task in
 * a row that hit the same), and the CLI's error of the latest one (null when it gave none).
 */
export interface RunLimitWait {
  kind: AgentWaitKind;
  agentId: string;
  until: number;
  since: string;
  error: string | null;
  /**
   * When the Run began to wait (epoch ms), which the notification of work held up by a quota
   * counts from (`QuotaWaiting`): `since` after attempts that hit the limit; when the wait was
   * recorded for a quota known to be out before its task started (`quotaKnown`), whose `since` is
   * when the agent ran out of it, maybe long before this Run waited.
   */
  began: number;
}

/**
 * The wait for its agent a queued Run is in, as its events record it: read back when the Master
 * starts, so that a restart does not try the agent again before the quota is back, nor sooner
 * than the backoff for an unreachable API. The Run's latest `task.rate_limited` or
 * `task.unreachable`, whichever is newer, holds while
 * - the Run is still queued, and the only `run.status` after that event is the `queued` written
 *   with it: whatever lifts the wait (a pause and resume, a cancel, a retry, the Run starting
 *   again, its recovery after a restart while it ran) changes the Run's status;
 * - the latest attempt of the event's task still ended the way the event says (its outcome is
 *   the event's kind); a `task.rate_limited` that says no attempt was made (`quotaKnown`: the
 *   agent was known to be out of quota when the task was to start, so its CLI was not started)
 *   needs none: the Run's status has not changed since, so no attempt can have started;
 * - its `retryAt` (the CLI's reset time plus the margin, or the backoff; for `quotaKnown`, when
 *   the agent's quota is expected back) is still ahead of `now`.
 * `since` is the event's; an event recorded before it had one gets the start of the attempts in
 * a row that hit the same (`outcomesInARow`). `began` is `since`, or for `quotaKnown` when the
 * event was recorded. `events`: the Run's, oldest first; `attempts`: the Run's, oldest first.
 * null: no wait.
 */
export function recordedLimitWait(
  run: Pick<Run, 'status'>,
  events: readonly Pick<EventRow, 'type' | 'ts' | 'data'>[],
  attempts: readonly Pick<Attempt, 'taskId' | 'outcome' | 'startedAt'>[],
  now: number,
): RunLimitWait | null {
  if (run.status !== 'queued') return null;
  const at = events.findLastIndex(
    (e) => e.type === agentWaitEvent('rate_limited') || e.type === agentWaitEvent('unreachable'),
  );
  const waited = events[at];
  if (!waited) return null;
  const kind: AgentWaitKind =
    waited.type === agentWaitEvent('rate_limited') ? 'rate_limited' : 'unreachable';
  const statuses = events.slice(at + 1).filter((e) => e.type === 'run.status');
  if (statuses.length !== 1 || statuses[0]?.data.status !== 'queued') return null;
  const { taskId, agentId, retryAt, since, error } = waited.data;
  if (typeof taskId !== 'string' || typeof agentId !== 'string' || typeof retryAt !== 'string') {
    return null;
  }
  const ofTask = attempts.filter((a) => a.taskId === taskId);
  const latest = ofTask.at(-1);
  const unstarted = kind === 'rate_limited' && waited.data.quotaKnown === true;
  if (!unstarted && latest?.outcome !== kind) return null;
  const until = Date.parse(retryAt);
  if (Number.isNaN(until) || until <= now) return null;
  const first = typeof since === 'string' ? since : outcomesInARow(ofTask, kind).since;
  const start = first ?? latest?.startedAt;
  if (start === undefined) return null;
  const recordedAt = Date.parse(waited.ts);
  return {
    kind,
    agentId,
    until,
    since: start,
    error: typeof error === 'string' ? error : null,
    began: unstarted && !Number.isNaN(recordedAt) ? recordedAt : Date.parse(start),
  };
}

/**
 * Whether a human asked the Run to try its agent while it waited for the agent's quota: paused it
 * (only a human does, and it ran again only once resumed) or retried it after the Run's latest
 * wait for a quota began (its latest `task.rate_limited`), and no attempt started since that wait
 * began. Its next task then starts its agent once even when the agent is known to be out of
 * quota, as pausing and resuming lifts a wait for the quota: the human may know better, and that
 * one attempt tells. A pause for anything else, before the Run ever waited or once it got past
 * its wait, asks nothing of the quota: the agent is not started only to hit the limit again.
 * `events`: the Run's, oldest first; read from the store, so it holds across a restart.
 */
export function humanAskedToTry(events: readonly Pick<EventRow, 'type' | 'data'>[]): boolean {
  const waited = events.findLastIndex((e) => e.type === agentWaitEvent('rate_limited'));
  if (waited < 0) return false;
  const since = events.slice(waited + 1);
  if (since.some((e) => e.type === 'attempt.started')) return false;
  return since.some(
    (e) => e.type === 'run.retry' || (e.type === 'run.status' && e.data.status === 'paused'),
  );
}

/**
 * The event a task records when its agent is out of quota (`AgentQuotaLimit`) as it is about to
 * start, and no other agent takes the task over: the Run waits for that agent's quota in place,
 * without starting its CLI, until it is expected back (`retryAt`). `quotaKnown` tells it apart
 * from the wait after an attempt the CLI said hit a limit (`recordedLimitWait`).
 */
export function knownQuotaWait(
  taskId: string,
  agentId: string,
  limit: AgentQuotaLimit,
): {
  taskId: string;
  agentId: string;
  retryAt: string;
  since: string;
  error: null;
  quotaKnown: true;
} {
  return {
    taskId,
    agentId,
    retryAt: limit.until,
    since: limit.since,
    error: null,
    quotaKnown: true,
  };
}

/**
 * What a scout that ended `status` makes the automatic scout wait for, as a Run's wait for its
 * agent (`AgentWaitKind`): its agent's quota (`rate_limited`) or its API (`unreachable`); null
 * for any other status. Such a scout is no failure and does not count toward the back-off.
 */
export function scoutWaitKind(status: Scout['status']): AgentWaitKind | null {
  return status === 'rate_limited' || status === 'unreachable' ? status : null;
}

export interface ScoutLimitWait {
  /** What the scout waits for: its agent's quota (`rate_limited`) or its API (`unreachable`). */
  kind: AgentWaitKind;
  /** Scouts in a row, counting back from the newest, whose agent hit the same. */
  count: number;
  /** When the next automatic scout may start. */
  until: string;
}

/**
 * The scout the automatic scout's wait for its agent counts from (see scoutLimitWait): the newest
 * scout that was not cut short by the Master stopping (nor is still running), when its agent hit
 * a limit or could not reach its API (`scoutWaitKind`). `scouts` are newest first. undefined: no
 * wait.
 */
export function limitedScout<S extends Pick<Scout, 'status'>>(scouts: readonly S[]): S | undefined {
  for (const s of scouts) {
    if (s.status === 'interrupted' || s.status === 'running') continue;
    return scoutWaitKind(s.status) ? s : undefined;
  }
  return undefined;
}

/**
 * The scouts in a row, counting back from the newest, that ended `status`, newest first: those
 * cut short by the Master stopping and those still running are passed over, any other status
 * ends the row. `scouts` are newest first.
 */
function scoutsInARow<S extends Pick<Scout, 'status'>>(
  scouts: readonly S[],
  status: Scout['status'],
): S[] {
  const row: S[] = [];
  for (const s of scouts) {
    if (s.status === 'interrupted' || s.status === 'running') continue;
    if (s.status !== status) break;
    row.push(s);
  }
  return row;
}

/**
 * Since when the automatic scout has been waiting for its agents' quota or API (epoch ms): the end
 * of the first of the scouts in a row, counting back from the newest that counts
 * (`limitedScout`), that ended the way it did, as `scoutLimitWait` counts them; whatever agents
 * ran them. null when the newest did not end so: the automatic scout waits for none.
 */
export function scoutWaitingSince(
  scouts: readonly Pick<Scout, 'status' | 'startedAt' | 'endedAt'>[],
): number | null {
  const newest = limitedScout(scouts);
  const kind = newest ? scoutWaitKind(newest.status) : null;
  if (!newest || !kind) return null;
  const first = scoutsInARow(scouts, kind).at(-1) ?? newest;
  return Date.parse(first.endedAt ?? first.startedAt);
}

/**
 * How long the automatic scout waits after its agent ran out of quota or was rate-limited, or
 * could not reach its API: the same rules as a Run's, counted from when the newest such scout
 * (`limitedScout`) ended, over the scouts in a row (counting back from it) that ended the same
 * way. Its status says which rule:
 * - `rate_limited` (`rateLimitDelayMs` with `wait`): until `resetAt` (epoch ms, the reset time
 *   the CLI gave for that scout, which its `scout.rate_limited` event records) plus the margin;
 *   without one, 5, 10, 20, 40 minutes, then hourly;
 * - `unreachable` (`unreachableWait`): 1, 2, 4, 8 minutes, then every 15, for as long as it
 *   takes; `resetAt` does not apply.
 * Only while the newest scout that was not cut short by the Master stopping (nor is still running)
 * ended that way; a scout that ends any other way ends the wait. `scouts` are newest first. null:
 * no wait.
 */
export function scoutLimitWait(
  scouts: Pick<Scout, 'status' | 'startedAt' | 'endedAt'>[],
  resetAt?: number,
  wait: RateLimitWait = RATE_LIMIT_WAIT,
  unreachableWait: Backoff = UNREACHABLE_WAIT,
): ScoutLimitWait | null {
  const newest = limitedScout(scouts);
  const kind = newest ? scoutWaitKind(newest.status) : null;
  if (!newest || !kind) return null;
  const count = scoutsInARow(scouts, kind).length;
  const from = Date.parse(newest.endedAt ?? newest.startedAt);
  const delay =
    kind === 'rate_limited'
      ? rateLimitDelayMs(wait, from, resetAt, count)
      : backoffMs(unreachableWait, count);
  return { kind, count, until: new Date(from + delay).toISOString() };
}

/**
 * The agents a repo's scout may run with, in the order it takes them: `scout.agent`, then its
 * `fallback_agents` in their order, each once.
 */
export function scoutAgentOrder(scout: Pick<ScoutConfig, 'agent' | 'fallback_agents'>): string[] {
  return [...new Set([scout.agent, ...scout.fallback_agents])];
}

/** What the choice of a scout's agent (`scoutAgentChoice`) goes by, of one agent. */
export interface ScoutAgentState {
  /** Enabled, and of a CLI that can run read-only, as the scout runs. */
  usable: boolean;
  /**
   * When its quota is expected back (epoch ms) while it is out of quota or rate-limited across its
   * Runs and scouts (`agentQuotaLimit`); null while it is not.
   */
  quotaUntil: number | null;
}

/** Which agent a scout takes among the repo's scout agents (`scoutAgentChoice`). */
export interface ScoutAgentChoice {
  /** The agent to scout with; null when every usable one is out of quota. */
  agentId: string | null;
  /**
   * The usable agents before it in the order (all of them, with none), passed over because they
   * are out of quota, in that order: those `tried` included.
   */
  outOfQuota: string[];
  /**
   * With no agent: when the first of them is expected back (epoch ms), so that the automatic scout
   * waits until then; null when an agent was chosen, or none says when.
   */
  until: number | null;
}

/**
 * Which of the repo's scout agents a scout runs with, so that one agent out of quota does not stop
 * the repo's new requirements: in the order of `scoutAgentOrder` (`scout.agent`, then
 * `fallback_agents`), the first usable one (`state`: enabled, of a CLI that runs read-only) that is
 * not out of quota. `tried`: the agents this scout already ran with and that hit a limit, which
 * count as out of quota whatever `state` says. Agents that are not usable are passed over and not
 * told: loading the configuration reports them. Used when a scout starts (`scoutStartAgent`), when
 * it hit a limit and goes on with the next agent, and for the automatic scout's wait
 * (`scoutAgentsWait`).
 */
export function scoutAgentChoice(
  scout: Pick<ScoutConfig, 'agent' | 'fallback_agents'>,
  state: (agentId: string) => ScoutAgentState,
  tried: readonly string[] = [],
): ScoutAgentChoice {
  const outOfQuota: string[] = [];
  let until: number | null = null;
  for (const id of scoutAgentOrder(scout)) {
    const s = state(id);
    const wasTried = tried.includes(id);
    if (!wasTried && !s.usable) continue;
    if (!wasTried && s.quotaUntil === null) return { agentId: id, outOfQuota, until: null };
    outOfQuota.push(id);
    if (s.quotaUntil !== null && (until === null || s.quotaUntil < until)) until = s.quotaUntil;
  }
  return { agentId: null, outOfQuota, until };
}

/**
 * The agent a scout starts with, and the agents it was switched from (`fallbackFrom`: empty when
 * it is `scout.agent`). Without `fallback_agents` it is always `scout.agent`, whatever its quota,
 * as it always was: the automatic scout waits for its quota apart (`scoutAgentsWait`). With them,
 * the first agent of `scoutAgentChoice`; when every one is out of quota, `scout.agent` all the
 * same: a scout started by hand tries, and the automatic one does not start meanwhile.
 */
export function scoutStartAgent(
  scout: Pick<ScoutConfig, 'agent' | 'fallback_agents'>,
  state: (agentId: string) => ScoutAgentState,
): { agentId: string; fallbackFrom: string[] } {
  if (scout.fallback_agents.length === 0) return { agentId: scout.agent, fallbackFrom: [] };
  const choice = scoutAgentChoice(scout, state);
  if (choice.agentId === null || choice.agentId === scout.agent) {
    return { agentId: scout.agent, fallbackFrom: [] };
  }
  return { agentId: choice.agentId, fallbackFrom: choice.outOfQuota };
}

/** The automatic scout's wait for its agents (`scoutAgentsWait`). */
export interface ScoutAgentsWait extends ScoutLimitWait {
  /**
   * With fallback agents, after a limit: the repo's scout agents, every one out of quota, that it
   * waits for the first of; absent otherwise.
   */
  agents?: string[];
}

/**
 * How long the automatic scout waits for its agents after the newest scout (`limitedScout`) hit a
 * limit or could not reach its API, with the repo's fallback agents (`fallback_agents`) taken into
 * account. `scouts`: the repo's, of every agent, newest first.
 * - Without fallback agents, or when the newest could not reach its API (a fallback agent is for a
 *   quota, not for the network): `scoutLimitWait` over the repo's scouts, `resetAt` that of the
 *   newest, as it has always been.
 * - With them, after a limit: none while one of the repo's scout agents is usable and not out of
 *   quota (`scoutAgentChoice`): the next scout runs with it. Once every one is, until the first of
 *   them is expected back, which may be before the newest scout's own agent: the scout switched
 *   agents, so the newest scout's limit alone does not tell. When none says when (null), the
 *   newest scout's `scoutLimitWait` all the same, counting only its own agent's scouts in the
 *   row: the others that hit a limit before it in the chain hit their own agents' limits, which
 *   do not make its wait longer.
 * The back-off and the failures in a row count none of these scouts either way (`scoutBackoff`,
 * `scoutFailureStreak`). null: no wait.
 */
export function scoutAgentsWait(
  scouts: Pick<Scout, 'agentId' | 'status' | 'startedAt' | 'endedAt'>[],
  scout: Pick<ScoutConfig, 'agent' | 'fallback_agents'>,
  state: (agentId: string) => ScoutAgentState,
  resetAt?: number,
  wait: RateLimitWait = RATE_LIMIT_WAIT,
  unreachableWait: Backoff = UNREACHABLE_WAIT,
): ScoutAgentsWait | null {
  const limit = scoutLimitWait(scouts, resetAt, wait, unreachableWait);
  if (limit?.kind !== 'rate_limited' || scout.fallback_agents.length === 0) return limit;
  const choice = scoutAgentChoice(scout, state);
  if (choice.agentId !== null) return null;
  if (choice.until === null) {
    const agentId = limitedScout(scouts)?.agentId;
    const own = scoutsInARow(scouts, 'rate_limited').filter((s) => s.agentId === agentId);
    return scoutLimitWait(own, resetAt, wait, unreachableWait);
  }
  return { ...limit, until: new Date(choice.until).toISOString(), agents: choice.outOfQuota };
}

/**
 * Longest direction a human gives a scout started by hand (POST /api/scouts), in characters once
 * trimmed: one sentence of a larger goal, not a specification. The dashboard's input stops there.
 */
export const SCOUT_GOAL_MAX = 500;

/** The longest the automatic scout backs off after scouts that found nothing or failed. */
export const MAX_SCOUT_BACKOFF_HOURS = 6;

export interface ScoutBackoff {
  /** Scouts in a row, counting back from the newest, that found nothing or failed. */
  count: number;
  /** When the next automatic scout may start. */
  until: string;
}

/**
 * How long the automatic scout backs off: scouting an unchanged repo again most likely finds
 * nothing again, at the price of a full read of the repo every poll. Counting back from the newest
 * scout (started by hand or not), k is the number of scouts in a row that failed or filed no
 * proposal (proposals that were all duplicates or could not be filed find nothing). The next one
 * may start poll_minutes × 2^(k-1) after the newest of them ended, at most
 * MAX_SCOUT_BACKOFF_HOURS.
 * - A scout that filed a proposal ends the streak: as an issue, or into the local backlog.
 * - So does a scout that wrote out an iteration, its id among `iterationScouts`.
 * - So does a scout started before `changedAt` (the target branch's latest commit): it did not
 *   see the repo as it is now.
 * - A scout cut short by the Master stopping, or still running, neither counts nor ends it.
 * - Nor does a scout whose agent ran out of quota or was rate-limited, or could not reach its API
 *   (`scoutWaitKind`): it says nothing about the repo, and waits for the quota or the API apart
 *   (see scoutLimitWait).
 * `scouts` are newest first. null: no streak, no back-off.
 */
export function scoutBackoff(
  scouts: (Pick<Scout, 'status' | 'proposals' | 'startedAt' | 'endedAt'> &
    Partial<Pick<Scout, 'id'>>)[],
  pollMinutes: number,
  changedAt = Number.NEGATIVE_INFINITY,
  iterationScouts: ReadonlySet<string> = new Set(),
): ScoutBackoff | null {
  let count = 0;
  let newest: (typeof scouts)[number] | undefined;
  for (const s of scouts) {
    if (s.status === 'interrupted' || s.status === 'running' || scoutWaitKind(s.status)) {
      continue;
    }
    if (Date.parse(s.startedAt) < changedAt) break;
    if (s.status === 'completed' && s.proposals.some((p) => p.issue || p.local)) break;
    if (s.status === 'completed' && s.id !== undefined && iterationScouts.has(s.id)) break;
    count++;
    newest ??= s;
  }
  if (!newest) return null;
  // 2^(k-1) stops mattering long before it could overflow: the wait is capped.
  const delay = Math.min(
    pollMinutes * 60_000 * 2 ** Math.min(count - 1, 30),
    MAX_SCOUT_BACKOFF_HOURS * 3_600_000,
  );
  const from = Date.parse(newest.endedAt ?? newest.startedAt);
  return { count, until: new Date(from + delay).toISOString() };
}

/**
 * Scouts failed in a row at which a human is notified: once per streak, when it reaches this many.
 * A single failure only backs off (see scoutBackoff); a scout that keeps failing (its agent's
 * config broken, its output not matching the format) would otherwise dry up the repo's new
 * requirements without anybody knowing.
 */
export const SCOUT_FAILURE_NOTIFY_AFTER = 3;

/**
 * How many scouts in a row failed, counting back from the newest (started by hand or not). A
 * completed scout ends the streak, whether it filed an issue or not: finding nothing is not
 * failing. Scouts cut short by the Master stopping, still running, or whose agent ran out of quota,
 * was rate-limited or could not reach its API neither count nor end it, as in scoutBackoff: an
 * outage of hours would otherwise notify a scout that keeps failing. `scouts` are newest first.
 */
export function scoutFailureStreak(scouts: Pick<Scout, 'status'>[]): number {
  let count = 0;
  for (const s of scouts) {
    if (s.status === 'interrupted' || s.status === 'running' || scoutWaitKind(s.status)) {
      continue;
    }
    if (s.status !== 'failed') break;
    count++;
  }
  return count;
}

/**
 * How long an agent's outage (it could not reach its API, in Runs and scouts alike) lasts before a
 * human is told, once (`agent.unreachable`); once it is over they are told once more
 * (`agent.reachable`). Runs and scouts wait out an outage by themselves, so a shorter one is
 * neither recorded nor told: only one that lasts is worth a look (a network that refuses the
 * requests, the provider down for hours).
 */
export const AGENT_UNREACHABLE_NOTIFY_AFTER_MS = 30 * 60_000;

/** The events that tell a human of an agent's outage: it lasts, then it is over. */
export type AgentOutageEvent = 'agent.unreachable' | 'agent.reachable';

/**
 * What an attempt or a scout says of its agent's API, as an outage goes by it (`agentOutage`):
 * - `unreachable`: the agent could not reach it;
 * - `answered`: the API answered, whatever the answer was;
 * - null: neither (stopped, interrupted, timed out, any other error, still running): it neither
 *   begins an outage nor ends one.
 */
export type ApiContact = 'answered' | 'unreachable';

/**
 * What an attempt says of its agent's API (`ApiContact`): `unreachable` for one that could not
 * reach it; `answered` for one that ran to the end (`completed`: passed, sent back for rework, or
 * output not in the agreed format alike), or that hit a quota or rate limit (the API answered with
 * the limit).
 */
export function attemptApiContact(a: Pick<Attempt, 'status' | 'outcome'>): ApiContact | null {
  if (a.outcome === 'unreachable') return 'unreachable';
  if (a.status === 'completed' || a.outcome === 'rate_limited') return 'answered';
  return null;
}

/**
 * What a scout says of its agent's API (`ApiContact`): `unreachable` for one that could not reach
 * it; `answered` for one that completed or hit a quota or rate limit.
 */
export function scoutApiContact(s: Pick<Scout, 'status'>): ApiContact | null {
  if (s.status === 'unreachable') return 'unreachable';
  if (s.status === 'completed' || s.status === 'rate_limited') return 'answered';
  return null;
}

/**
 * The latest outage of an agent: a time it could not reach its API, counted over its attempts in
 * Runs and its scouts together.
 */
export interface AgentOutage {
  /**
   * When it began (ISO): the end of the agent's first attempt or scout that could not reach its
   * API after the last one that got an answer.
   */
  since: string;
  /** When the latest of its attempts or scouts that could not reach the API ended (ISO). */
  lastAt: string;
  /** The CLI's error of the latest of them that gave one, as it said it; null when none did. */
  error: string | null;
  /**
   * When it was over (ISO): the end of the agent's first attempt or scout after it that got an
   * answer; null while it goes on.
   */
  endedAt: string | null;
  /** Whether `agent.unreachable` was recorded for it. */
  unreachableRecorded: boolean;
  /** Whether `agent.reachable` was recorded for it. */
  reachableRecorded: boolean;
}

/** When an attempt or a scout ended, as outages order them; its start while it has no end. */
const contactAt = (r: { startedAt: string; endedAt: string | null }) =>
  Date.parse(r.endedAt ?? r.startedAt);

/**
 * The agent's latest outage, from its attempts in Runs and its scouts (`attempts`, `scouts`: the
 * agent's, in any order) and the `agent.unreachable` / `agent.reachable` events recorded for it
 * (`events`: the agent's). Taken in the order they ended, as `attemptApiContact` and
 * `scoutApiContact` read them:
 * - an outage begins with the first one that could not reach the API (none going on);
 * - it is over with the first one after it that got an answer;
 * - the others (stopped, interrupted, timed out, any other error) neither begin nor end one.
 * An `agent.unreachable` recorded from its start on (and not after its end) was recorded for it;
 * an `agent.reachable` recorded from its end on, too: each is recorded in the transaction of the
 * attempt or scout that makes it due (`outageEventDue`), so neither goes with another outage.
 * null: the agent never had one.
 */
export function agentOutage(
  attempts: readonly Pick<Attempt, 'status' | 'outcome' | 'error' | 'startedAt' | 'endedAt'>[],
  scouts: readonly Pick<Scout, 'status' | 'error' | 'startedAt' | 'endedAt'>[],
  events: readonly Pick<EventRow, 'type' | 'ts'>[],
): AgentOutage | null {
  const contacts = [
    ...attempts.map((a) => ({ contact: attemptApiContact(a), at: contactAt(a), record: a })),
    ...scouts.map((s) => ({ contact: scoutApiContact(s), at: contactAt(s), record: s })),
  ]
    .filter((c) => c.contact !== null && !Number.isNaN(c.at))
    .sort((a, b) => a.at - b.at);
  let since: number | null = null;
  let lastAt = 0;
  let error: string | null = null;
  let endedAt: number | null = null;
  for (const c of contacts) {
    if (c.contact === 'unreachable') {
      if (since === null || endedAt !== null) {
        since = c.at;
        endedAt = null;
        error = null;
      }
      lastAt = c.at;
      error = c.record.error?.trim() ? c.record.error : error;
    } else if (since !== null && endedAt === null) {
      endedAt = c.at;
    }
  }
  if (since === null) return null;
  const from = since;
  const recorded = (type: AgentOutageEvent, after: number, until: number | null) =>
    events.some((e) => {
      if (e.type !== type) return false;
      const at = Date.parse(e.ts);
      return at >= after && (until === null || at <= until);
    });
  return {
    since: new Date(from).toISOString(),
    lastAt: new Date(lastAt).toISOString(),
    error,
    endedAt: endedAt === null ? null : new Date(endedAt).toISOString(),
    unreachableRecorded: recorded('agent.unreachable', from, endedAt),
    reachableRecorded: endedAt !== null && recorded('agent.reachable', endedAt, null),
  };
}

/**
 * The event an agent's latest outage (`agentOutage`) is due, recorded once per outage:
 * - `agent.unreachable` while it goes on, once it has lasted `notifyAfterMs`
 *   (AGENT_UNREACHABLE_NOTIFY_AFTER_MS) from its start to the latest attempt or scout that could
 *   not reach the API;
 * - `agent.reachable` once it is over, only when `agent.unreachable` was recorded for it: an
 *   outage too short to be told is not told to be over either.
 * null: nothing is due.
 */
export function outageEventDue(
  outage: AgentOutage | null,
  notifyAfterMs = AGENT_UNREACHABLE_NOTIFY_AFTER_MS,
): AgentOutageEvent | null {
  if (!outage) return null;
  if (outage.endedAt !== null) {
    return outage.unreachableRecorded && !outage.reachableRecorded ? 'agent.reachable' : null;
  }
  if (outage.unreachableRecorded) return null;
  const lasted = Date.parse(outage.lastAt) - Date.parse(outage.since);
  return lasted >= notifyAfterMs ? 'agent.unreachable' : null;
}

/**
 * Whether a human was told of an outage of the agent whose end is not recorded yet: of its
 * `agent.unreachable` and `agent.reachable` events (`events`: the agent's, in the order they were
 * recorded), the latest is `agent.unreachable`. Only then can an answer from its API make
 * `agent.reachable` due (`outageEventDue`).
 */
export function outageTold(events: readonly Pick<EventRow, 'type'>[]): boolean {
  const latest = events.findLast(
    (e) => e.type === 'agent.unreachable' || e.type === 'agent.reachable',
  );
  return latest?.type === 'agent.unreachable';
}

/**
 * An agent out of quota or rate-limited, counted over its attempts in Runs and its scouts
 * together (`agentQuotaLimit`).
 */
export interface AgentQuotaLimit {
  /**
   * Since when (ISO): the end of the agent's first attempt or scout that hit a limit after the
   * last one that completed.
   */
  since: string;
  /**
   * When the quota is expected back (ISO): when the newest of them goes on, the reset time the
   * CLI gave plus the margin, else the backoff (`rateLimitDelayMs`).
   */
  until: string;
}

/**
 * When the agent's latest attempt or scout that completed ended (epoch ms): its API answered in
 * full, so its quota was there. -Infinity when none did. Only limits after it count toward the
 * agent's quota running out (`agentQuotaLimit`).
 */
export function quotaAnsweredAt(
  attempts: readonly Pick<Attempt, 'status' | 'startedAt' | 'endedAt'>[],
  scouts: readonly Pick<Scout, 'status' | 'startedAt' | 'endedAt'>[],
): number {
  let at = Number.NEGATIVE_INFINITY;
  for (const r of [...attempts, ...scouts]) {
    if (r.status !== 'completed') continue;
    const end = contactAt(r);
    if (end > at) at = end;
  }
  return at;
}

/**
 * From when (ISO) the events `agentQuotaLimit` goes by can tell anything of the agent's quota, so
 * that they are read from the store from then on rather than over all of its history: the start
 * of the first of its attempts or scouts that hit a limit after the latest that completed
 * (`quotaAnsweredAt`). Each limit's event is recorded once its attempt or scout ended, so none
 * that counts is older. null when none hit a limit since: the agent is not out of quota, whatever
 * the events say, and none needs to be read.
 */
export function quotaLimitEventsFrom(
  attempts: readonly Pick<Attempt, 'status' | 'outcome' | 'startedAt' | 'endedAt'>[],
  scouts: readonly Pick<Scout, 'status' | 'startedAt' | 'endedAt'>[],
): string | null {
  const answeredAt = quotaAnsweredAt(attempts, scouts);
  let from = Number.POSITIVE_INFINITY;
  const limits = [
    ...attempts.filter((a) => a.outcome === 'rate_limited'),
    ...scouts.filter((s) => s.status === 'rate_limited'),
  ];
  for (const r of limits) {
    const at = contactAt(r);
    if (Number.isNaN(at) || at <= answeredAt) continue;
    const start = Date.parse(r.startedAt);
    from = Math.min(from, Number.isNaN(start) ? at : Math.min(start, at));
  }
  return Number.isFinite(from) ? new Date(from).toISOString() : null;
}

/**
 * Whether `e` is what a task recorded when an attempt of it hit its agent's limit, its `retryAt`
 * saying when that agent's quota is expected back (the CLI's reset time plus the margin, or the
 * backoff, as the engine worked it out): the Run's wait for the agent (`task.rate_limited`, whose
 * `agentId` is the agent), or the task's switch to another agent (`task.agent_switched` with
 * `reason: 'rate_limited'`, whose `from` is). Those recorded with no attempt made (`quotaKnown`:
 * the agent was known to be out of quota already) are not: they only repeat what is known.
 */
export function attemptLimitEvent(e: Pick<EventRow, 'type' | 'data'>): boolean {
  if (e.data.quotaKnown === true) return false;
  return (
    e.type === agentWaitEvent('rate_limited') ||
    (e.type === 'task.agent_switched' && e.data.reason === 'rate_limited')
  );
}

/**
 * Whether the agent is out of quota or rate-limited now (`now`, epoch ms), from its attempts in
 * Runs and its scouts (`attempts`, `scouts`: the agent's, in any order) and the events of their
 * limits (`events`: the agent's `attemptLimitEvent`s and its scouts' `scout.rate_limited`, in the
 * order they were recorded; others are passed over). Taken in the order they ended:
 * - an attempt whose outcome is `rate_limited` or a scout whose status is, ended after the latest
 *   attempt or scout that completed (`quotaAnsweredAt`), is a limit; the first of them is `since`;
 * - the quota is expected back when the newest of them says: for an attempt, the `retryAt` of its
 *   `attemptLimitEvent` (the first of its task recorded from its end on: when its Run goes on, or
 *   when the agent the task switched from is expected back); for a scout,
 *   the automatic scout's wait after it (`scoutLimitWait` with `wait`, over the agent's scouts up
 *   to it and the reset time its `scout.rate_limited` gives);
 * - attempts and scouts that could not reach the API, failed otherwise, timed out, were stopped
 *   or interrupted neither begin nor end it: none of them tells that the quota is back.
 * null: no limit since the latest that completed, or the quota is expected back by `now`. Read
 * from what the store keeps, so a Master restart loses nothing.
 */
export function agentQuotaLimit(
  attempts: readonly Pick<Attempt, 'taskId' | 'status' | 'outcome' | 'startedAt' | 'endedAt'>[],
  scouts: readonly Pick<Scout, 'id' | 'status' | 'startedAt' | 'endedAt'>[],
  events: readonly Pick<EventRow, 'type' | 'ts' | 'data'>[],
  now: number,
  wait: RateLimitWait = RATE_LIMIT_WAIT,
): AgentQuotaLimit | null {
  const answeredAt = quotaAnsweredAt(attempts, scouts);
  const limits: { at: number; until: number }[] = [];
  const taskLimits = events.filter(attemptLimitEvent);
  for (const a of attempts) {
    if (a.outcome !== 'rate_limited') continue;
    const at = contactAt(a);
    if (Number.isNaN(at) || at <= answeredAt) continue;
    const event = taskLimits.find((e) => e.data.taskId === a.taskId && Date.parse(e.ts) >= at);
    const retryAt = event?.data.retryAt;
    const until = typeof retryAt === 'string' ? Date.parse(retryAt) : Number.NaN;
    if (!Number.isNaN(until)) limits.push({ at, until });
  }
  // Newest first, as the automatic scout's wait counts the scouts in a row.
  const newestFirst = [...scouts].sort((x, y) => contactAt(y) - contactAt(x));
  for (const [i, s] of newestFirst.entries()) {
    if (s.status !== 'rate_limited') continue;
    const at = contactAt(s);
    if (Number.isNaN(at) || at <= answeredAt) continue;
    const event = events.find((e) => e.type === 'scout.rate_limited' && e.data.scoutId === s.id);
    const retryAt = event?.data.retryAt;
    const reset = typeof retryAt === 'string' ? Date.parse(retryAt) : Number.NaN;
    const limit = scoutLimitWait(
      newestFirst.slice(i),
      Number.isNaN(reset) ? undefined : reset,
      wait,
    );
    if (limit) limits.push({ at, until: Date.parse(limit.until) });
  }
  limits.sort((x, y) => x.at - y.at);
  const first = limits[0];
  const newest = limits.at(-1);
  if (!first || !newest || newest.until <= now) return null;
  return { since: new Date(first.at).toISOString(), until: new Date(newest.until).toISOString() };
}

/**
 * How long an agent stays out of quota (`agentQuotaLimit`, from its `since`, or from when the work
 * waiting for it began to wait if that is later: `QuotaWaiting`) with work waiting for it before
 * a human is told, once (`agent.quota_exhausted`); once its quota is back they are told once more
 * (`agent.quota_restored`). Runs and scouts wait for a quota by themselves, and the dashboard
 * shows it; only work stopped for that long is worth a notification.
 */
export const AGENT_QUOTA_NOTIFY_AFTER_MS = 30 * 60_000;

/** The events that tell a human of an agent out of quota holding work up: it lasts, it is over. */
export type AgentQuotaEvent = 'agent.quota_exhausted' | 'agent.quota_restored';

/**
 * The work waiting for an agent's quota now: its queued Runs waiting in place for it (a Run's
 * wait of kind `rate_limited`, as `recordedLimitWait` reads it back), and the repos whose
 * automatic scout waits for it (`limitedScout` hit a limit of it and `scoutLimitWait` has not
 * ended). Work another agent took over waits for none.
 */
export interface QuotaWaiting {
  runs: number;
  scouts: number;
  /**
   * When the first of that work began to wait (epoch ms): the earliest `began` of the Runs'
   * waits (`RunLimitWait`), and of the scouts' `scoutWaitingSince`. null when nothing waits, or
   * none tells.
   */
  since: number | null;
}

/**
 * Since when the agent was out of quota when a human was told and its end is not recorded yet:
 * of its `agent.quota_exhausted` and `agent.quota_restored` events (`events`: the agent's, in the
 * order they were recorded), the latest is `agent.quota_exhausted`, whose `since` this is. null
 * otherwise. Only then can an attempt or a scout that completed make `agent.quota_restored` due
 * (`quotaEventDue`).
 */
export function quotaTold(events: readonly Pick<EventRow, 'type' | 'data'>[]): string | null {
  const latest = events.findLast(
    (e) => e.type === 'agent.quota_exhausted' || e.type === 'agent.quota_restored',
  );
  if (latest?.type !== 'agent.quota_exhausted') return null;
  return typeof latest.data.since === 'string' ? latest.data.since : null;
}

/**
 * When `agent.quota_exhausted` is due for the agent's quota out now (`limit`, from
 * agentQuotaLimit), as things stand (epoch ms): `notifyAfterMs` (AGENT_QUOTA_NOTIFY_AFTER_MS)
 * after it ran out, or after the work waiting for it began to wait (`waiting.since`) if that is
 * later, while work waits for it (`waiting`) and none was recorded for this time out of quota (one
 * with its `since`, or one whose end is not recorded yet: `quotaTold`): an agent out of quota
 * long before anything waited for it (only scouts by hand hit its limit, say) held no work up
 * meanwhile, so work that starts waiting for it then is told of only once it has waited that
 * long. null when it will not be: the quota is not out, or nothing waits for it (another agent
 * took the work over, or there was none), so no work stopped; a Run or a scout that starts waiting
 * for it later looks again.
 */
export function quotaNotifyAt(
  limit: AgentQuotaLimit | null,
  events: readonly Pick<EventRow, 'type' | 'data'>[],
  waiting: QuotaWaiting,
  notifyAfterMs = AGENT_QUOTA_NOTIFY_AFTER_MS,
): number | null {
  if (!limit || waiting.runs + waiting.scouts <= 0 || quotaTold(events) !== null) return null;
  const told = events.some(
    (e) => e.type === 'agent.quota_exhausted' && e.data.since === limit.since,
  );
  const since = Date.parse(limit.since);
  if (told || Number.isNaN(since)) return null;
  const waited = waiting.since === null || Number.isNaN(waiting.since) ? since : waiting.since;
  return Math.max(since, waited) + notifyAfterMs;
}

/**
 * The event the agent's quota is due at `now`, recorded once per time it ran out:
 * - `agent.quota_exhausted` while it is out (`limit`), once it has been for `notifyAfterMs` with
 *   work waiting for it (`quotaNotifyAt`): its Runs and scouts limited again meanwhile are the
 *   same time out of quota, from the same `since`, and told no more;
 * - `agent.quota_restored` once the time a human was told of is over: an attempt or a scout of
 *   the agent completed after it ran out (`answeredAt`, from quotaAnsweredAt, after the `since`
 *   of `quotaTold`), as agentQuotaLimit counts the quota back. A quota merely expected back by
 *   now is not told: nothing has used it yet.
 * `events`: the agent's `agent.quota_exhausted` and `agent.quota_restored`, in the order they
 * were recorded. Read from the store each time, so that a Master restart records nothing twice.
 * null: nothing is due.
 */
export function quotaEventDue(
  limit: AgentQuotaLimit | null,
  answeredAt: number,
  events: readonly Pick<EventRow, 'type' | 'data'>[],
  waiting: QuotaWaiting,
  now: number,
  notifyAfterMs = AGENT_QUOTA_NOTIFY_AFTER_MS,
): AgentQuotaEvent | null {
  const told = quotaTold(events);
  if (told !== null) return answeredAt > Date.parse(told) ? 'agent.quota_restored' : null;
  const at = quotaNotifyAt(limit, events, waiting, notifyAfterMs);
  return at !== null && at <= now ? 'agent.quota_exhausted' : null;
}

/**
 * When the agent's quota was back after the time it ran out `since` (ISO): the end of its first
 * attempt or scout that completed after then (ISO); null while none has.
 */
export function quotaRestoredAt(
  attempts: readonly Pick<Attempt, 'status' | 'startedAt' | 'endedAt'>[],
  scouts: readonly Pick<Scout, 'status' | 'startedAt' | 'endedAt'>[],
  since: string,
): string | null {
  const from = Date.parse(since);
  let at = Number.POSITIVE_INFINITY;
  for (const r of [...attempts, ...scouts]) {
    if (r.status !== 'completed') continue;
    const end = contactAt(r);
    if (end > from && end < at) at = end;
  }
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

/**
 * How long `<bin> --version` of a CLI may take when the Master checks whether it is on this
 * machine (`src/adapters/detect.ts`); past it, it counts as failed (`version_failed`).
 */
export const CLI_VERSION_TIMEOUT_MS = 10_000;

/**
 * How long a trial run of an agent (a tiny task in an empty temporary directory, to tell whether
 * the agent can be used) may take; past it, it is stopped and counts as `timeout`.
 */
export const AGENT_TRIAL_TIMEOUT_MS = 3 * 60_000;

/**
 * How often the Master looks at the clock to tell whether the machine slept. Its timers run on a
 * clock that stops while the machine sleeps, so a look due during a sleep comes only once the
 * machine is awake again, the wall clock having moved on by the whole sleep.
 */
export const SLEEP_CHECK_MS = 30_000;

/**
 * Two looks at the clock more than this far apart: the machine slept in between. Several times
 * SLEEP_CHECK_MS, so that a look a busy Master makes a little late is not taken for a sleep.
 */
export const SLEEP_GAP_MS = 2 * 60_000;

/**
 * A sleep that begins at most this long after the last one ended, the machine awake in between, is
 * the same sleep. A sleeping Mac wakes for a few seconds to a minute or two every quarter of an
 * hour (DarkWake), which would cut a night into dozens of sleeps; a human using the machine keeps
 * it awake longer. It is also how long the machine stays awake before a sleep is recorded
 * (`master.slept`): until then the next could still be part of it.
 */
export const SLEEP_MERGE_MS = 5 * 60_000;

/**
 * How often the Master looks how much room is left on the disks it writes to: its data
 * directory's, that of its worktrees/ and tmp/, and each registered repo's
 * (`src/host/disk-watch.ts`).
 */
export const DISK_CHECK_MS = 60_000;

/**
 * Below this much room left for an ordinary user (statfs's bavail × bsize), a disk is low: the
 * Master records `master.disk_low`. Worktrees, installs, builds and logs need more than that to
 * go on for long.
 */
export const DISK_LOW_FREE_BYTES = 2 * 1024 ** 3;

/**
 * A low disk is fine again only once it has this much room left (`master.disk_ok`): well above
 * DISK_LOW_FREE_BYTES, so that a disk hovering around the low mark is not recorded low and fine
 * again at every look.
 */
export const DISK_OK_FREE_BYTES = 5 * 1024 ** 3;

/** The event that records a disk found low (`DiskEventData`). */
export const DISK_LOW_EVENT = 'master.disk_low';

/** The event that records a low disk with room enough again (`DiskEventData`). */
export const DISK_OK_EVENT = 'master.disk_ok';

/** The data of `master.disk_low` and `master.disk_ok`: which disk, and the room on it. */
export interface DiskEventData {
  /**
   * Which disk: the first of its paths the Master checks (the data directory first, then its
   * worktrees/ and tmp/, then the repos' paths in order) when it was found low, kept across checks
   * and restarts, where the device number may change, and while it is low, whatever its first path
   * is since (`diskKeys`).
   */
  key: string;
  /** The path whose room was measured: the first of `paths`. */
  path: string;
  /** Every path the Master checks that is on this disk, in the order it checks them. */
  paths: string[];
  /** Room left for an ordinary user, in bytes. */
  freeBytes: number;
  /** Size of the disk, in bytes. */
  totalBytes: number;
  /** Below this, the disk is low (DISK_LOW_FREE_BYTES when recorded). */
  lowBytes: number;
  /** A low disk is fine again from this up (DISK_OK_FREE_BYTES when recorded). */
  okBytes: number;
  /**
   * Of `master.disk_ok`: since when the disk had been low (the time of the `master.disk_low` it
   * ends, ISO), so that its notification says how long. Not on events recorded before it was kept.
   */
  lowSince?: string;
  /**
   * How many Runs wait for room on the disk when it is recorded. The queued Runs start waiting
   * (`waitsForDisk`, each recording its `run.waiting_disk`) only once a disk is recorded low, so
   * none is recorded; the notification says it only when an event carries it.
   */
  waitingRuns?: number;
  /**
   * How much room a cleanup by the Master freed on the disk before it was recorded, in bytes. The
   * Master cleans up for a low disk only right after recording it (what that round deleted goes in
   * its `logs.pruned`), so none is recorded; the notification says it only when an event carries
   * it, and else that the cleanup has begun.
   */
  freedBytes?: number;
  /**
   * Of a `master.disk_ok` that does not say the disk has room again, but ends a disk low that the
   * Master no longer looks at by that key (`retiredLowDisks`): the repos on it were removed, or
   * its paths are on a disk that goes by another key. Its sizes are those its `master.disk_low`
   * recorded, the last known. Nobody is notified of it: the room on the disk is not known.
   */
  retired?: boolean;
}

/** A size or a count read from an event's data: a finite number from 0 up, else undefined. */
const nonNegative = (n: unknown): number | undefined =>
  typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : undefined;

/**
 * `data` of `master.disk_low` or `master.disk_ok` when every field it must have has its type, else
 * null. An optional field (`lowSince`, `waitingRuns`, `freedBytes`, `retired`) of another type is
 * left out, as if it were not there.
 */
export function diskEventData(data: Record<string, unknown>): DiskEventData | null {
  const { key, path, paths, freeBytes, totalBytes, lowBytes, okBytes } = data;
  if (typeof key !== 'string' || key === '' || typeof path !== 'string') return null;
  if (!Array.isArray(paths) || !paths.every((p) => typeof p === 'string')) return null;
  const sizes = [freeBytes, totalBytes, lowBytes, okBytes];
  if (!sizes.every((n) => nonNegative(n) !== undefined)) return null;
  const out: DiskEventData = {
    key,
    path,
    paths: paths as string[],
    freeBytes: freeBytes as number,
    totalBytes: totalBytes as number,
    lowBytes: lowBytes as number,
    okBytes: okBytes as number,
  };
  const { lowSince, waitingRuns, freedBytes } = data;
  if (typeof lowSince === 'string' && !Number.isNaN(Date.parse(lowSince))) {
    out.lowSince = lowSince;
  }
  if (Number.isInteger(waitingRuns) && nonNegative(waitingRuns) !== undefined) {
    out.waitingRuns = waitingRuns as number;
  }
  const freed = nonNegative(freedBytes);
  if (freed !== undefined) out.freedBytes = freed;
  if (data.retired === true) out.retired = true;
  return out;
}

/** Whether a disk is low now, and since when (the time of its `master.disk_low`, ISO). */
export type DiskHealth = { low: false; since: null } | { low: true; since: string };

/**
 * Whether the disk `key` (`DiskEventData.key`) is low now: by the latest of its
 * `master.disk_low` and `master.disk_ok`, latest by event id whatever order `events` come in.
 * `master.disk_low` makes it low since its time (`ts`); `master.disk_ok`, or none of them, not.
 * An event whose data lacks a field is skipped, as if it were not there. Read from the store, so
 * a restarted Master neither records a low disk again nor forgets one.
 */
export function diskHealth(
  events: readonly Pick<EventRow, 'id' | 'type' | 'data' | 'ts'>[],
  key: string,
): DiskHealth {
  let latest: { id: number; health: DiskHealth } | undefined;
  for (const e of events) {
    if (e.type !== DISK_LOW_EVENT && e.type !== DISK_OK_EVENT) continue;
    if (latest && e.id <= latest.id) continue;
    if (diskEventData(e.data)?.key !== key) continue;
    latest = {
      id: e.id,
      health: e.type === DISK_LOW_EVENT ? { low: true, since: e.ts } : { low: false, since: null },
    };
  }
  return latest?.health ?? { low: false, since: null };
}

/**
 * Which event a look at a disk records, if any: `master.disk_low` once it has less than
 * DISK_LOW_FREE_BYTES left while not low; `master.disk_ok` once a low disk has DISK_OK_FREE_BYTES
 * or more again. Nothing between the two marks, nor while it stays on the same side of them.
 */
export function diskHealthChange(
  health: DiskHealth,
  probe: { freeBytes: number },
): typeof DISK_LOW_EVENT | typeof DISK_OK_EVENT | null {
  if (!health.low) return probe.freeBytes < DISK_LOW_FREE_BYTES ? DISK_LOW_EVENT : null;
  return probe.freeBytes >= DISK_OK_FREE_BYTES ? DISK_OK_EVENT : null;
}

/** The events whether a disk is low goes by (`diskHealth`, `lowDisks`), global ones each. */
export const DISK_HEALTH_EVENTS = [DISK_LOW_EVENT, DISK_OK_EVENT] as const;

/** A disk low now: what its latest `master.disk_low` recorded, and that event's time. */
export interface LowDisk extends DiskEventData {
  /** When it was found low (ISO): the time of that `master.disk_low`. */
  since: string;
}

/**
 * The disks low now, each by the latest of its `master.disk_low` and `master.disk_ok` as
 * `diskHealth` reads them (latest by event id whatever order `events` come in): each with what its
 * `master.disk_low` recorded and since when, the one found low first first. An event whose data
 * lacks a field is skipped, as if it were not there. Read from the store, so that a restarted
 * Master holds the queue for them as the last one did.
 */
export function lowDisks(
  events: readonly Pick<EventRow, 'id' | 'type' | 'data' | 'ts'>[],
): LowDisk[] {
  const latest = new Map<string, { id: number; low: LowDisk | null }>();
  for (const e of events) {
    if (e.type !== DISK_LOW_EVENT && e.type !== DISK_OK_EVENT) continue;
    const data = diskEventData(e.data);
    if (!data) continue;
    const before = latest.get(data.key);
    if (before && e.id <= before.id) continue;
    latest.set(data.key, {
      id: e.id,
      low: e.type === DISK_LOW_EVENT ? { ...data, since: e.ts } : null,
    });
  }
  return [...latest.values()]
    .sort((a, b) => a.id - b.id)
    .flatMap((disk) => (disk.low ? [disk.low] : []));
}

/** The paths a disk low now was recorded with: its key and every path on it then. */
const recordedPaths = (disk: Pick<DiskEventData, 'key' | 'paths'>): string[] => [
  disk.key,
  ...disk.paths,
];

/**
 * The key each disk a look found goes by (`DiskEventData.key`), in the order of `disks` (each
 * one's paths, in the order the look went through them): the key of a disk low now (`low`, from
 * `lowDisks`) that is the same disk, else its first path. So a disk stays low under the key it was
 * recorded low by, and is recorded fine again under it, though its first path changed since: a
 * repo registered on it whose name comes first, or that path not looked at this time. A disk low
 * now is the one that holds its key; failing that, one holding another of its `paths` (those its
 * `master.disk_low` recorded, to which the Master adds those the latest look found on it) that
 * goes by no key of a disk low yet. A disk that holds the keys of
 * two disks low now (recorded twice before a key was kept) goes by the one found low first; the
 * other is left to `retiredLowDisks`. No two disks go by the same key.
 */
export function diskKeys(disks: readonly (readonly string[])[], low: readonly LowDisk[]): string[] {
  const keys: (string | undefined)[] = disks.map(() => undefined);
  // `low` comes the one found low first first.
  for (const disk of low) {
    const at = disks.findIndex((paths) => paths.includes(disk.key));
    if (at >= 0 && keys[at] === undefined) keys[at] = disk.key;
  }
  for (const disk of low) {
    // Taken above, or its key is on a disk that goes by another.
    if (disks.some((paths) => paths.includes(disk.key))) continue;
    const recorded = recordedPaths(disk);
    const at = disks.findIndex(
      (paths, i) => keys[i] === undefined && paths.some((p) => recorded.includes(p)),
    );
    if (at >= 0) keys[at] = disk.key;
  }
  return disks.map((paths, i) => keys[i] ?? paths[0] ?? '');
}

/**
 * The disks low now (`low`, from `lowDisks`) that a look ends without finding room on them: none
 * of the disks it found goes by their key (`keys`, from `diskKeys`), and it could look at every
 * path their `master.disk_low` recorded that it checks (`failed`: the paths it could not look at).
 * Either the Master checks none of those paths any more (the repos on the disk were removed), or
 * they are on a disk that goes by another key. No look would ever record such a disk fine again,
 * and while it stayed low every queued Run and automatic scout would wait for it for good
 * (`waitsForDisk`). The look records a `master.disk_ok` that says so (`retired`) for each. One
 * with a path the look could not look at stays low: the room on it is not known.
 */
export function retiredLowDisks(
  low: readonly LowDisk[],
  keys: readonly string[],
  failed: ReadonlySet<string>,
): LowDisk[] {
  return low.filter(
    (disk) => !keys.includes(disk.key) && !recordedPaths(disk).some((p) => failed.has(p)),
  );
}

/**
 * The event a queued Run records when it begins to wait for room on the disks the Master writes
 * to (`waitsForDisk`): once per Run and time a disk is low, naming the disk. The Run's time from
 * then until it leaves the queue, while a disk is low, is that wait's (`diskWaitSpans` in
 * src/engine/times.ts), and what the dashboard says of it is read from it (`diskWaitData`), so
 * that a Master restart loses nothing.
 */
export const DISK_WAIT_EVENT = 'run.waiting_disk';

/** The data of `run.waiting_disk` (`DISK_WAIT_EVENT`): the low disk the Run waits on. */
export interface DiskWaitEventData {
  /** Which disk (`DiskEventData.key`): of the disks low, the one found low first. */
  key: string;
  /** The path whose room was measured. */
  path: string;
  /** Room left when the disk was found low, in bytes, as its `master.disk_low` recorded it. */
  freeBytes: number;
  /** Size of the disk, in bytes. */
  totalBytes: number;
  /** Below this, the disk is low. */
  lowBytes: number;
  /** The disk is fine again, and the Run goes on, from this up. */
  okBytes: number;
  /**
   * When the disk was found low: the time of its `master.disk_low`, which tells one time low from
   * the next.
   */
  since: string;
  /** How many disks were low, this one included. */
  disks: number;
  /**
   * Present when the Run was not passed by in the queue but sent back to it: a step of it failed
   * for a full disk (`outOfDiskSpace`), and a look at the disks right then found one low.
   */
  reason?: typeof ENOSPC_REASON;
  /** The step that failed for a full disk, with `reason`. */
  step?: EnospcStep;
}

/**
 * `data` of `run.waiting_disk` when every field it must have is there with its type, else null.
 * An optional field (`reason`, `step`) of another value is left out, as if it were not there.
 */
export function diskWaitData(data: Record<string, unknown>): DiskWaitEventData | null {
  const { key, path, freeBytes, totalBytes, lowBytes, okBytes, since, disks } = data;
  if (typeof key !== 'string' || key === '' || typeof path !== 'string') return null;
  if (typeof since !== 'string') return null;
  const sizes = [freeBytes, totalBytes, lowBytes, okBytes];
  if (!sizes.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0)) return null;
  if (typeof disks !== 'number' || !Number.isInteger(disks) || disks < 1) return null;
  const out: DiskWaitEventData = {
    key,
    path,
    freeBytes: freeBytes as number,
    totalBytes: totalBytes as number,
    lowBytes: lowBytes as number,
    okBytes: okBytes as number,
    since,
    disks,
  };
  if (data.reason === ENOSPC_REASON) out.reason = ENOSPC_REASON;
  if (isEnospcStep(data.step)) out.step = data.step;
  return out;
}

/**
 * Whether a queued Run waits for room on the disks rather than start: a disk the Master writes to
 * is low (`low`, from `lowDisks`), whichever it is: the data directory, worktrees/, tmp/ and the
 * repos are all a Run writes to, and a Run started now would most likely fail making its worktree,
 * installing, building or logging, its money, retries and redos spent for nothing. Every queued
 * Run waits, one that fixes its target branch or merges a remote's commit too: they need room as
 * much. A Run already executing goes on: stopping it would lose its work. No human lets a Run
 * through, as one does a wait for the target branch: room on the disk is what it needs, and the
 * wait ends by itself once no disk is low (`master.disk_ok`). The engine asks it of a queued Run
 * before anything else that holds one back but its agent's quota (`kick`).
 */
export function waitsForDisk(run: Pick<Run, 'status'>, low: readonly LowDisk[]): boolean {
  return run.status === 'queued' && low.length > 0;
}

/**
 * What a queued Run waits on while disks are low (`waitsForDisk`): the disk found low first of
 * them, with how many are low. null when none is.
 */
export function diskWaitOf(low: readonly LowDisk[]): DiskWaitEventData | null {
  const disk = low[0];
  if (!disk) return null;
  const { key, path, freeBytes, totalBytes, lowBytes, okBytes, since } = disk;
  return { key, path, freeBytes, totalBytes, lowBytes, okBytes, since, disks: low.length };
}

/**
 * The wordings of a full disk: the errno name ENOSPC as a word of its own (not inside an
 * identifier such as `MY_ENOSPC_X`), POSIX's "No space left on device", "disk full" or "disk is
 * full", and Windows' "There is not enough space on the disk".
 */
const DISK_FULL_PATTERNS: readonly RegExp[] = [
  /\bENOSPC\b/i,
  /\bno\s+space\s+left\s+on\s+device\b/i,
  /\bdisk\s+(?:is\s+)?full\b/i,
  /\bnot\s+enough\s+space\s+on\s+the\s+disk\b/i,
];

/**
 * Whether an error or a command's output says a disk is full: one of the few wordings of it
 * (`DISK_FULL_PATTERNS`), whatever the case. The engine asks it of a Master internal error, the
 * output of a failed setup or verify command, and git's error when a merge fails other than by a
 * conflict, and sends the Run back to the queue for room instead of failing it or reworking it;
 * a verify command's only when a disk is found low too (`fullDiskNeedsLowDisk`).
 * Kept strict on purpose: taken for a full disk, a Run that truly fails goes back to the queue
 * again and again, doing nothing, until `MAX_ENOSPC_REQUEUES` stops it, so it only knows what
 * says the disk is full. A disk quota exceeded (EDQUOT), "quota", "space" alone or numbers do
 * not count: room on the disk would not change them.
 */
export function outOfDiskSpace(text: string): boolean {
  return DISK_FULL_PATTERNS.some((pattern) => pattern.test(text));
}

/** The `reason` of the events a Run records when a step of it failed for a full disk. */
export const ENOSPC_REASON = 'enospc';

/**
 * The steps of a Run that go back to the queue when they fail for a full disk (`outOfDiskSpace`):
 * its setup commands, its verify commands, git while merging, and a Master internal error.
 */
export const ENOSPC_STEPS = ['setup', 'check', 'merge', 'internal'] as const;

/** A step of a Run that went back to the queue for a full disk (`ENOSPC_STEPS`). */
export type EnospcStep = (typeof ENOSPC_STEPS)[number];

function isEnospcStep(step: unknown): step is EnospcStep {
  return typeof step === 'string' && (ENOSPC_STEPS as readonly string[]).includes(step);
}

/**
 * Whether a step's failure for a full disk (`outOfDiskSpace`) counts only when a look at the disks
 * right then finds one low (`lowDisks`): the verify commands' (`check`). Their output is the
 * project's own, and may say a disk is full without one being so: a test's name or its assertion,
 * as this repo's own tests of `outOfDiskSpace` give when they fail. Taken for a full disk, such a
 * failure would send the Run back to the queue and check again for nothing, up to
 * `MAX_ENOSPC_REQUEUES` times, before the agent is told. With no disk low, it is the failure it
 * looks like. Setup commands, git while merging and the Master's own errors count without: their
 * output is not the project's tests, and a temporary file may have filled the disk a moment.
 */
export function fullDiskNeedsLowDisk(step: EnospcStep): boolean {
  return step === 'check';
}

/**
 * The event a Run records when a step of it failed for a full disk (`outOfDiskSpace`) but a look
 * at the disks right then found none low (a temporary file filled it a moment, say): it goes back
 * to the queue and starts again at once, nothing used up. When one is found low, it records
 * `run.waiting_disk` with `reason` and `step` instead, and waits for room. Never for a verify
 * command (`fullDiskNeedsLowDisk`): with no disk low, its failure is the failure it looks like.
 * Events of step `check` recorded before that are read all the same.
 */
export const ENOSPC_REQUEUE_EVENT = 'run.requeued_enospc';

/** The data of `run.requeued_enospc` (`ENOSPC_REQUEUE_EVENT`): the step that failed. */
export interface EnospcRequeueEventData {
  reason: typeof ENOSPC_REASON;
  step: EnospcStep;
}

/** `data` of `run.requeued_enospc` when both fields are there with their values, else null. */
export function enospcRequeueData(data: Record<string, unknown>): EnospcRequeueEventData | null {
  const { reason, step } = data;
  if (reason !== ENOSPC_REASON || !isEnospcStep(step)) return null;
  return { reason, step };
}

/**
 * How many times in a row a Run may go back to the queue for a full disk (`enospcRequeuesInARow`)
 * before the next one fails it as the step's failure would have without: a failure taken for a
 * full disk by mistake must not keep the Run going round for ever.
 */
export const MAX_ENOSPC_REQUEUES = 3;

/**
 * How many times in a row a Run went back to the queue for a full disk, by its events: its
 * `run.waiting_disk` with `reason` enospc and its `run.requeued_enospc` since its latest
 * `task.passed` or `stage.passed` (by event id, whatever order `events` come in), since the Run
 * got on then. An event whose data cannot be read is as if it were not there. Read from the store,
 * so a restarted Master counts on.
 */
export function enospcRequeuesInARow(
  events: readonly Pick<EventRow, 'id' | 'type' | 'data'>[],
): number {
  let passed = Number.NEGATIVE_INFINITY;
  for (const e of events) {
    if ((e.type === 'task.passed' || e.type === 'stage.passed') && e.id > passed) passed = e.id;
  }
  let count = 0;
  for (const e of events) {
    if (e.id <= passed) continue;
    if (e.type === DISK_WAIT_EVENT && diskWaitData(e.data)?.reason === ENOSPC_REASON) count++;
    else if (e.type === ENOSPC_REQUEUE_EVENT && enospcRequeueData(e.data)) count++;
  }
  return count;
}

/**
 * Days the raw output of agents (the CLI's stream: `<attempt>.jsonl` and its `.stderr` for a
 * Run's executions, `scouts/<scout>.jsonl` for a scout) is kept after the Run or scout ended. It
 * holds whole tool results (files read, test output) and grows without end on a Master that never
 * stops, while the dashboard shows agent output from the normalized events kept next to it.
 */
export const RAW_LOG_KEEP_DAYS = 30;

/** Whether something that ended at `endedAt` (ISO time) did so over RAW_LOG_KEEP_DAYS before `now`. */
function endedBeforeRawLogKeep(endedAt: string | null, now: number): boolean {
  if (!endedAt) return false;
  const ended = Date.parse(endedAt);
  return Number.isFinite(ended) && ended < now - RAW_LOG_KEEP_DAYS * 86_400_000;
}

/**
 * Whether a Run is over as far as its raw logs go, so the Master may delete them: it finished
 * (completed, failed, cancelled or dropped). Never while it may still go on: queued, running,
 * waiting for approval, blocked, paused, or failed and waiting for its issue to be redone
 * (`awaitingRedo`).
 */
export function runRawLogsOver(run: Pick<Run, 'status' | 'issue'>): boolean {
  return FINISHED_RUN_STATUSES.includes(run.status) && !awaitingRedo(run);
}

/** Whether a scout is over as far as its raw log goes: it is not running any more. */
export function scoutRawLogOver(scout: Pick<Scout, 'status'>): boolean {
  return scout.status !== 'running';
}

/**
 * Whether the raw logs of a Run's executions are past retention at `now` (epoch ms), so the Master
 * deletes them: the Run is over (`runRawLogsOver`) and finished over RAW_LOG_KEEP_DAYS ago. Never
 * while it may still go on, however old.
 */
export function runRawLogsExpired(
  run: Pick<Run, 'status' | 'issue' | 'finishedAt'>,
  now: number,
): boolean {
  return runRawLogsOver(run) && endedBeforeRawLogKeep(run.finishedAt, now);
}

/** Whether a scout's raw log is past retention at `now`: it ended over RAW_LOG_KEEP_DAYS ago. */
export function scoutRawLogExpired(scout: Pick<Scout, 'status' | 'endedAt'>, now: number): boolean {
  return scoutRawLogOver(scout) && endedBeforeRawLogKeep(scout.endedAt, now);
}

/** Whose raw logs the Master may delete before retention: a Run's or a scout's, by id. */
export type RawLogOwner = { kind: 'run'; id: string } | { kind: 'scout'; id: string };

/**
 * Whose raw logs the Master deletes, in this order, when the disk of its data directory is still
 * low (below DISK_OK_FREE_BYTES) once the raw logs past retention and its leftovers are gone:
 * the Runs and scouts that are over (`runRawLogsOver` / `scoutRawLogOver`), the one that ended
 * longest ago first. A Run ended at its `finishedAt`, else at its `updatedAt`; a scout at its
 * `endedAt`, else when it started. A Run or scout that may still go on is never among them, however
 * old. Those ended at the same time go Runs first, then by id, so the order is the same every time.
 * The Master deletes one Run's or scout's raw logs at a time and looks at the disk again after
 * each, stopping once it has DISK_OK_FREE_BYTES or there is no one left.
 */
export function rawLogsToFreeSpace(
  runs: readonly Pick<Run, 'id' | 'status' | 'issue' | 'finishedAt' | 'updatedAt'>[],
  scouts: readonly Pick<Scout, 'id' | 'status' | 'endedAt' | 'startedAt'>[],
): RawLogOwner[] {
  const ended = (at: string | null | undefined): number => {
    const ms = at ? Date.parse(at) : Number.NaN;
    return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY;
  };
  const owners: { owner: RawLogOwner; at: number }[] = [
    ...runs.filter(runRawLogsOver).map((run) => ({
      owner: { kind: 'run', id: run.id } as const,
      at: ended(run.finishedAt ?? run.updatedAt),
    })),
    ...scouts.filter(scoutRawLogOver).map((scout) => ({
      owner: { kind: 'scout', id: scout.id } as const,
      at: ended(scout.endedAt ?? scout.startedAt),
    })),
  ];
  return owners
    .sort(
      (a, b) =>
        a.at - b.at ||
        (a.owner.kind === b.owner.kind ? 0 : a.owner.kind === 'run' ? -1 : 1) ||
        (a.owner.id < b.owner.id ? -1 : a.owner.id > b.owner.id ? 1 : 0),
    )
    .map((o) => o.owner);
}

/**
 * Why the Master deleted raw logs, as its `logs.pruned` event records it (`reason`): `retention`,
 * the round at start and then daily, deleting those past retention; `disk_low`, the round right
 * after a disk was recorded low, which also deletes the raw logs of Runs and scouts that are over
 * before retention when the disk of the data directory is still low (`rawLogsToFreeSpace`).
 * Events recorded before there was a reason are `retention`.
 */
export type LogsPrunedReason = 'retention' | 'disk_low';

/**
 * Why the Master removes the worktree and branch a failed or cancelled Run of an issue or of a
 * local proposal kept, as its `workspace.removed` event records it: a later Run of the same
 * requirement completed (`supersededBy`), the requirement used up its attempts and only its last
 * attempt (`keptRun`) keeps them, or a human changed the issue and a new Run (`newRun`) does the
 * changed requirement instead. `proposalId`: the local proposal the Runs are attempts at; absent
 * for an issue's.
 */
export type LeftoverWorkspaceReason =
  | { reason: 'superseded'; supersededBy: string; proposalId?: string }
  | { reason: 'retries_exhausted'; keptRun: string; proposalId?: string }
  | { reason: 'goal_changed'; newRun: string };

/** The events `leftoverWorkspaces` reads; other types are passed by. */
export const LEFTOVER_WORKSPACE_EVENTS = [
  'workspace.removed',
  'issue.retries_exhausted',
  'proposal.failed',
  'run.goal_changed',
] as const;

/** What `leftoverWorkspaces` reads of a Run. */
export type LeftoverRun = Pick<Run, 'id' | 'status' | 'issue'>;

/** What `leftoverWorkspaces` reads of a local proposal, whose Runs it groups as an issue's. */
export type LeftoverProposal = Pick<Proposal, 'id' | 'runId' | 'failures' | 'redo'>;

/**
 * The worktrees and branches of failed or cancelled Runs of issues and of local proposals that
 * nobody needs any more, oldest Run first. They are removed once, right when it is decided (a redo
 * completed, the requirement used up its attempts, the issue was changed), and kept when the
 * Master stopped before that or the removal failed: so the Master looks for them again at start and
 * daily, as nothing else would while nobody is around, and every one keeps its dependencies.
 *
 * `runs` are oldest first (creation order); `events` are those of LEFTOVER_WORKSPACE_EVENTS.
 * The Runs of a requirement are those of its issue, or those of a proposal of `proposals`: its
 * failed attempts (`failures`) and its latest Run (`runId`), started over by a human or not. A Run
 * is listed when it is not recorded as removed and:
 * - failed, and a later Run of its requirement completed: `superseded` by the first of those;
 * - failed, and the newest Run of its requirement failed with its attempts used up (the issue's or
 *   the proposal's redo is `exhausted`, or it recorded `issue.retries_exhausted` / the proposal's
 *   `proposal.failed` names it): `retries_exhausted`, kept by that one;
 * - failed, and named among the attempts of another Run's `issue.retries_exhausted` (`runIds`) or
 *   `proposal.failed` (`failures`): `retries_exhausted`, kept by that Run (what removing them right
 *   then would have done), also once the requirement was started over;
 * - cancelled because a human changed its issue (`run.goal_changed`): `goal_changed`, the new Run
 *   from the event.
 * A proposal's Runs are listed with its `proposalId`.
 *
 * Never: a Run a human cancelled (they may still want to look), Runs that may go on (any other
 * status), the last failed attempt of a requirement, or Runs of neither an issue nor a proposal.
 * Whether the worktree or branch is still there is for the caller to find out.
 */
export function leftoverWorkspaces(
  runs: readonly LeftoverRun[],
  events: readonly Pick<EventRow, 'runId' | 'type' | 'data'>[],
  proposals: readonly LeftoverProposal[] = [],
): { runId: string; why: LeftoverWorkspaceReason }[] {
  const removed = new Set<string>();
  /** Earlier attempt → the Run recorded as the last attempt of its requirement, naming it. */
  const exhaustedBy = new Map<string, string>();
  const exhausted = new Set<string>();
  const goalChanged = new Map<string, string>();
  const usedUp = (keptRun: unknown, attempts: readonly unknown[]) => {
    if (typeof keptRun !== 'string') return;
    exhausted.add(keptRun);
    for (const id of attempts) {
      if (typeof id === 'string' && id !== keptRun) exhaustedBy.set(id, keptRun);
    }
  };
  for (const e of events) {
    // Recorded on no Run: the proposal's last attempt and the earlier ones are in its data.
    if (e.type === 'proposal.failed') {
      const failures = Array.isArray(e.data.failures) ? (e.data.failures as unknown[]) : [];
      usedUp(
        e.data.runId,
        failures.map((f) => (typeof f === 'object' && f !== null && 'runId' in f ? f.runId : null)),
      );
    }
    if (!e.runId) continue;
    if (e.type === 'workspace.removed') removed.add(e.runId);
    if (e.type === 'issue.retries_exhausted') {
      usedUp(e.runId, Array.isArray(e.data.runIds) ? e.data.runIds : []);
    }
    if (e.type === 'run.goal_changed' && typeof e.data.newRun === 'string') {
      goalChanged.set(e.runId, e.data.newRun);
    }
  }
  const proposalOf = new Map<string, LeftoverProposal>();
  for (const p of proposals) {
    for (const f of p.failures) proposalOf.set(f.runId, p);
    if (p.runId) proposalOf.set(p.runId, p);
  }
  /** The Runs of each requirement, oldest first, by the issue or proposal they are attempts at. */
  const groups = new Map<string, { runs: LeftoverRun[]; proposal?: LeftoverProposal }>();
  for (const run of runs) {
    const proposal = run.issue ? undefined : proposalOf.get(run.id);
    let key: string;
    if (run.issue) key = `issue:${run.issue.repo}#${run.issue.number}`;
    else if (proposal) key = `proposal:${proposal.id}`;
    else continue;
    const group = groups.get(key);
    if (group) group.runs.push(run);
    else groups.set(key, { runs: [run], proposal });
  }
  const leftovers: { runId: string; why: LeftoverWorkspaceReason }[] = [];
  for (const { runs: attempts, proposal } of groups.values()) {
    const newest = attempts[attempts.length - 1];
    const givenUp = proposal
      ? proposal.redo === 'exhausted' && proposal.runId === newest?.id
      : newest?.issue?.redo === 'exhausted';
    const kept =
      newest?.status === 'failed' && (givenUp || exhausted.has(newest.id)) ? newest.id : undefined;
    const of = proposal ? { proposalId: proposal.id } : {};
    const found: { runId: string; why: LeftoverWorkspaceReason }[] = [];
    // Newest first, so the first completed Run after each one is known when it is reached.
    let completedAfter: string | undefined;
    for (let i = attempts.length - 1; i >= 0; i--) {
      const run = attempts[i] as LeftoverRun;
      if (run.status === 'completed') {
        completedAfter = run.id;
        continue;
      }
      if (removed.has(run.id)) continue;
      let why: LeftoverWorkspaceReason | undefined;
      if (run.status === 'failed') {
        const keptBy = exhaustedBy.get(run.id);
        if (completedAfter) why = { reason: 'superseded', supersededBy: completedAfter, ...of };
        else if (kept && kept !== run.id)
          why = { reason: 'retries_exhausted', keptRun: kept, ...of };
        else if (keptBy) why = { reason: 'retries_exhausted', keptRun: keptBy, ...of };
      } else if (run.status === 'cancelled') {
        const newRun = goalChanged.get(run.id);
        if (newRun) why = { reason: 'goal_changed', newRun };
      }
      if (why) found.push({ runId: run.id, why });
    }
    leftovers.push(...found.reverse());
  }
  return leftovers;
}

/**
 * How the temporary worktrees of trial runs of a repo's setup and verify commands (POST
 * /api/repos/:id/trial) are named under worktrees/; no Run or scout worktree is named so.
 */
export const TRIAL_WORKTREE_PREFIX = 'trial-';

/**
 * The directory name under worktrees/ of a trial of the repo `repoId`; `suffix`, a random word
 * without `-`, tells one trial from another.
 */
export function trialWorktreeName(repoId: string, suffix: string): string {
  return `${TRIAL_WORKTREE_PREFIX}${repoId}-${suffix}`;
}

/**
 * The repo a trial worktree is named after (`trialWorktreeName`); null for a name that is not a
 * trial's, or a trial's whose repo cannot be read from it.
 */
export function trialWorktreeRepo(name: string): string | null {
  return trialRepoOf(name, TRIAL_WORKTREE_PREFIX);
}

/**
 * The repo of a trial's worktree or service container, named `<prefix><repo id>-<random word>`:
 * the repo id may hold `-`, the word does not. null for a name without `prefix`, or without a
 * repo id before the last `-`.
 */
function trialRepoOf(name: string, prefix: string): string | null {
  if (!name.startsWith(prefix)) return null;
  const rest = name.slice(prefix.length);
  const dash = rest.lastIndexOf('-');
  return dash > 0 ? rest.slice(0, dash) : null;
}

/**
 * The trial worktrees a Master left behind, having stopped before it deleted them: of `names`,
 * the entries of worktrees/, those named like a trial's (`TRIAL_WORKTREE_PREFIX`) but of no repo
 * trying its commands now (`trying`, repo ids). A trial deletes its worktree before it counts as
 * over, so a repo that is not trying has no worktree of its own left in use. A name the repo
 * cannot be read from is nobody's. The same rule picks the trials' leftover temporary directories
 * among the entries of tmp/, named as their worktrees are.
 */
export function leftoverTrialWorktrees(
  names: readonly string[],
  trying: ReadonlySet<string>,
): string[] {
  return names.filter((name) => {
    if (!name.startsWith(TRIAL_WORKTREE_PREFIX)) return false;
    const repo = trialWorktreeRepo(name);
    return repo === null || !trying.has(repo);
  });
}

/**
 * The temporary directories of Runs (`<home>/tmp/<Run id>`) left behind: of `names`, the entries
 * of tmp/, those of no Run executing now (`executing`, Run ids). A Run that is not executing runs
 * nothing that uses its directory, and makes it again before it does; one that stopped without
 * removing it (a failed Run keeping its worktree, a paused one, a Master that crashed) would keep
 * it for good. Those named like a trial's (`TRIAL_WORKTREE_PREFIX`) stay: they are the trials',
 * which remove their own, and the trials' sweep those left behind. Anything else there is
 * nobody's and goes too.
 */
export function leftoverRunTmpDirs(
  names: readonly string[],
  executing: ReadonlySet<string>,
): string[] {
  return names.filter((name) => !name.startsWith(TRIAL_WORKTREE_PREFIX) && !executing.has(name));
}

/** How many hex digits of its commit a related repo's snapshot is named with. */
const RELATED_SNAPSHOT_COMMIT_DIGITS = 12;

/**
 * The directory name of the snapshot of the related repo `repoName` at `commit` in a Run's
 * directory of snapshots: `<name>-<first 12 digits of the commit>`. A new commit is a new name, so
 * a snapshot already there is the one wanted and is reused, and another commit's goes. Characters
 * a repo name registered by the API never has are replaced, so the name stays one path segment.
 */
export function relatedSnapshotName(repoName: string, commit: string): string {
  const name = repoName.replace(/[^\w.-]/g, '_');
  return `${name}-${commit.slice(0, RELATED_SNAPSHOT_COMMIT_DIGITS)}`;
}

/**
 * The directories of related repo snapshots left behind: of `names`, the entries of the data
 * directory's related/ (Run ids), those of a finished Run (FINISHED_RUN_STATUSES) or of a Run the
 * store does not have (`statusOf` gives undefined). A finished Run's agents read none any more,
 * and it removes its own when it ends unless the Master stopped first or the removal failed; an
 * entry no Run has is nobody's. A Run that may go on (queued, running, paused, blocked,
 * waiting_approval) keeps its own: its next round reuses the snapshots whose commit did not move.
 */
export function leftoverRelatedSnapshots(
  names: readonly string[],
  statusOf: (runId: string) => RunStatus | undefined,
): string[] {
  return names.filter((name) => {
    const status = statusOf(name);
    return status === undefined || FINISHED_RUN_STATUSES.includes(status);
  });
}

/**
 * The event that records the related repos' snapshots the agents of a stage round read
 * (`RelatedSnapshotsEventData`): on the Run, when the round first uses them, and again in the same
 * round only once they change (`relatedSnapshotsDue`). A Run whose repo has no related repos never
 * records one.
 */
export const RELATED_SNAPSHOTS_EVENT = 'run.related_snapshots';

/** A related repo's snapshot as `run.related_snapshots` records it. */
export interface RelatedSnapshotRecord {
  repoId: string;
  /** The related repo's name when the snapshot was made. */
  name: string;
  /** The full commit of its target branch the snapshot holds. */
  commit: string;
  /** The snapshot's directory, absolute. */
  path: string;
  /** Whether the snapshot was there already, made by an earlier round or attempt of the Run. */
  reused: boolean;
}

/**
 * A related repo the agents got no snapshot of, as `run.related_snapshots` records it: its target
 * branch could not be read, or the export failed. The Run goes on without it.
 */
export interface RelatedSnapshotSkipped {
  repoId: string;
  name: string;
  /** Why, in the Master's language at the time, as git or the export said it. */
  error: string;
}

/** The data of `run.related_snapshots` (`RELATED_SNAPSHOTS_EVENT`). */
export interface RelatedSnapshotsEventData {
  /** The stage round whose agents read them. */
  stageRunId: string;
  stageId: string;
  /** The snapshots given to the agents, in the order the repo lists its related repos. */
  repos: RelatedSnapshotRecord[];
  /** Left out when every related repo got its snapshot. */
  skipped?: RelatedSnapshotSkipped[];
}

/** `data` of `run.related_snapshots` when every field is there with its type, else null. */
export function relatedSnapshotsData(
  data: Record<string, unknown>,
): RelatedSnapshotsEventData | null {
  const { stageRunId, stageId, repos, skipped } = data;
  if (typeof stageRunId !== 'string' || typeof stageId !== 'string' || !Array.isArray(repos)) {
    return null;
  }
  const records: RelatedSnapshotRecord[] = [];
  for (const r of repos as unknown[]) {
    if (typeof r !== 'object' || r === null) return null;
    const { repoId, name, commit, path, reused } = r as Record<string, unknown>;
    if (
      typeof repoId !== 'string' ||
      typeof name !== 'string' ||
      typeof commit !== 'string' ||
      typeof path !== 'string' ||
      typeof reused !== 'boolean'
    ) {
      return null;
    }
    records.push({ repoId, name, commit, path, reused });
  }
  if (skipped === undefined) return { stageRunId, stageId, repos: records };
  if (!Array.isArray(skipped)) return null;
  const left: RelatedSnapshotSkipped[] = [];
  for (const s of skipped as unknown[]) {
    if (typeof s !== 'object' || s === null) return null;
    const { repoId, name, error } = s as Record<string, unknown>;
    if (typeof repoId !== 'string' || typeof name !== 'string' || typeof error !== 'string') {
      return null;
    }
    left.push({ repoId, name, error });
  }
  return { stageRunId, stageId, repos: records, skipped: left };
}

/**
 * Whether a stage round's related repo snapshots `next` are recorded (`run.related_snapshots`),
 * given the latest one the Run recorded (`latest`, null when none): always in a round that has
 * recorded none yet, and in the same round only when what its agents get changed: a repo's
 * snapshot is of another commit or at another path, or a repo got one or lost it. Whether a
 * snapshot was reused, and why one was skipped, change nothing by themselves: every attempt after
 * the first reuses what it can, and the same failure may be worded anew.
 */
export function relatedSnapshotsDue(
  latest: Pick<RelatedSnapshotsEventData, 'stageRunId' | 'repos' | 'skipped'> | null,
  next: Pick<RelatedSnapshotsEventData, 'stageRunId' | 'repos' | 'skipped'>,
): boolean {
  if (!latest || latest.stageRunId !== next.stageRunId) return true;
  const given = (d: Pick<RelatedSnapshotsEventData, 'repos' | 'skipped'>) =>
    JSON.stringify([
      d.repos.map((r) => [r.repoId, r.commit, r.path]),
      (d.skipped ?? []).map((s) => s.repoId),
    ]);
  return given(latest) !== given(next);
}

/**
 * How the containers of the services a Run's stages start (`serve: true`) in the repo's image
 * are named, before the Run's and the stage round's ids (`serviceContainerName`). A command's own
 * container is named `ares1-<random id>`, a word of hex digits, which never starts like this or
 * like `TRIAL_SERVICE_CONTAINER_PREFIX`: a look for services' containers by name never takes a
 * command's.
 */
export const SERVICE_CONTAINER_PREFIX = 'ares1-serve-';

/**
 * How the containers of the services trial runs start in the repo's image are named, before the
 * repo's id and the trial's random word (`trialServiceContainerName`).
 */
export const TRIAL_SERVICE_CONTAINER_PREFIX = 'ares1-trial-';

/** The container name of the service the stage round `stageRunId` of the Run `runId` starts. */
export function serviceContainerName(runId: string, stageRunId: string): string {
  return `${SERVICE_CONTAINER_PREFIX}${runId}-${stageRunId}`;
}

/**
 * The container name of the service a trial of the repo `repoId` starts; `suffix` is the random
 * word its worktree is named with too (`trialWorktreeName`), which tells one trial from another.
 */
export function trialServiceContainerName(repoId: string, suffix: string): string {
  return `${TRIAL_SERVICE_CONTAINER_PREFIX}${repoId}-${suffix}`;
}

/**
 * The service containers a Master left behind, having stopped before it removed them (crashed,
 * killed, its `docker rm -f` failing): of `names`, the containers docker lists with this Master's
 * label (`serviceContainerLabels`), those of a Run's stage (`serviceContainerName`) of no Run
 * executing now (`activeRunIds`), and those of a trial (`trialServiceContainerName`) of no repo
 * trying now (`trying`, repo ids). A service's container is removed before its stage, or its
 * trial, counts as over, so a Run that is not executing, or a repo that is not trying, has none of
 * its own in use. A trial's name the repo cannot be read from is nobody's. Any other name, a
 * command's container (`ares1-<random id>`) among them, is not a service's: it is never taken,
 * whether its command still runs or not.
 */
export function leftoverServiceContainers(
  names: readonly string[],
  activeRunIds: Iterable<string>,
  trying: ReadonlySet<string>,
): string[] {
  // The Run's id, then `-` and the stage round's: a prefix, since both ids may hold `-`.
  const inUse = [...activeRunIds].map((runId) => `${SERVICE_CONTAINER_PREFIX}${runId}-`);
  return names.filter((name) => {
    if (name.startsWith(SERVICE_CONTAINER_PREFIX)) {
      return !inUse.some((prefix) => name.startsWith(prefix));
    }
    if (!name.startsWith(TRIAL_SERVICE_CONTAINER_PREFIX)) return false;
    const repo = trialRepoOf(name, TRIAL_SERVICE_CONTAINER_PREFIX);
    return repo === null || !trying.has(repo);
  });
}

/**
 * The events that record whether a repo's target branch is broken by itself
 * (`repo.target_broken`): a setup or verify command that failed in a Run failed as well on the
 * Run's base commit, with none of the Run's changes, or (phase ci, a repo with `watch_ci`) the CI
 * checks of the branch's commit failed on its code host; and whether it was fixed
 * (`repo.target_fixed`): the command passed again on a later commit of the target branch, or the
 * CI passed on a newer commit. Global events (no Run), their `data.repo` the repo's name. What
 * `targetBranchHealth` reads, and what the dashboard reloads the repos' health on.
 */
export const TARGET_HEALTH_EVENTS = ['repo.target_broken', 'repo.target_fixed'] as const;
export type TargetHealthEvent = (typeof TARGET_HEALTH_EVENTS)[number];

/** The data of `repo.target_broken`. */
export interface TargetBrokenEventData {
  /** The repo's name. */
  repo: string;
  /** The target branch's commit the command, or for phase ci the CI checks, failed on. */
  commit: string;
  phase: TargetBrokenPhase;
  /**
   * The command that failed; for phase ci, the names of the failed checks joined (`join`), masked
   * as `checks` are.
   */
  command: string;
  /**
   * The end of the command's output, or for phase ci each failed check's conclusion and link
   * with the end of its log where the code host gave one (`targetCiOutput`); masked
   * (`maskSecrets`) and then cut (`targetBrokenTail`).
   */
  outputTail: string;
  /**
   * For phase ci: the code host whose CI failed (`targetCiPlatform` when it was recorded), which
   * the dashboard and the notifications name. Absent on events recorded before it was kept, and
   * for the other phases: the texts then say "the code host".
   */
  platform?: HostPlatform;
  /**
   * For phase ci: the failed checks, each with its link and conclusion, in the order the code
   * host listed them, at most `TARGET_BROKEN_CHECKS_MAX`, masked as `outputTail` is; what the
   * dashboard links and the notifications list. Absent on events recorded before they were kept,
   * and for the other phases: the dashboard goes by `command` and `outputTail` then.
   */
  checks?: TargetCiCheck[];
  /**
   * Recorded while the repo was broken already, by another command: the same time broken, which
   * a human was told of, so it notifies nobody (noticeFor). Absent on the first of a time broken.
   * Never phase ci after a setup or verify command of the same time broken
   * (`targetBrokenToRecord`).
   */
  repeated?: true;
}

/**
 * How many failed checks a `repo.target_broken` of phase ci keeps (`checks`): enough to tell what
 * to look at, while an event, and each Run's wait copying it, stays small however many jobs of a
 * pipeline fail. `command` and `repo.target_ci` still name them all.
 */
export const TARGET_BROKEN_CHECKS_MAX = 20;

/**
 * Where the CI a target branch broke in phase ci ran and which of its checks failed
 * (`platform` and `checks` of `repo.target_broken`), as a time broken carries them on: to the
 * repo's health, a Run's wait, a requirement to fix it and the event ending it.
 */
export type TargetCiDetails = Pick<TargetBrokenEventData, 'platform' | 'checks'>;

/** `platform` and `checks` of `from`, only those it has: data without a field set to undefined. */
export function targetCiDetails(from: TargetCiDetails): TargetCiDetails {
  return {
    ...(from.platform === undefined ? {} : { platform: from.platform }),
    ...(from.checks === undefined ? {} : { checks: from.checks }),
  };
}

const HOST_PLATFORMS: readonly HostPlatform[] = ['github', 'gitlab', 'gitea'];

/**
 * `platform` and `checks` of an event's data (`targetCiDetails`), each only when it is there with
 * its type: one of another type is left out rather than the event skipped, both being optional.
 * The notifications and the dashboard read them so too.
 */
export function targetCiDetailsData(data: Record<string, unknown>): TargetCiDetails {
  const platform = HOST_PLATFORMS.find((p) => p === data.platform);
  const checks = data.checks === undefined ? null : targetCiChecks(data.checks);
  return targetCiDetails({ platform, checks: checks ?? undefined });
}

/**
 * The link of a CI check fit to open from a text or a page: only a web page (http or https). A
 * commit status's link is whatever the service that set it gave, and a link of another scheme
 * must not run in the dashboard. null for none. The dashboard and the notifications go by it.
 */
export function ciCheckLink(url: string | null): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : null;
  } catch {
    return null;
  }
}

/** The data of `repo.target_fixed`. */
export interface TargetFixedEventData {
  /** The repo's name. */
  repo: string;
  /** The target branch's commit the command, or for phase ci the CI, passed on. */
  commit: string;
  /**
   * The phase the branch was broken in when it was found fixed: that of the latest
   * `repo.target_broken` of the time broken this ends (ci: its CI passed on the code host). Absent
   * on events recorded before it was kept, so whoever reads it checks it as unknown data.
   */
  phase?: TargetBrokenPhase;
  /**
   * For phase ci: the code host whose CI passed, as that latest `repo.target_broken` named it.
   * Absent for the other phases and on events recorded before it was kept.
   */
  platform?: HostPlatform;
  /**
   * When the target branch was found broken: the time of the first `repo.target_broken` of the
   * time broken this ends (`targetBrokenStart`).
   */
  brokenAt: string;
  /**
   * How many queued Runs of the repo were waiting for the fix when it was recorded, which go on
   * now (`waitsForTargetFix`, less those a human let through: `targetWaitLifted`); its
   * notification says so. Absent on events recorded before Runs were counted.
   */
  waiting?: number;
}

/**
 * Whether a repo's target branch is broken by itself now (`targetBranchHealth`): ok, or broken
 * on `commit` by the command `command` of `phase` since `since` (the time `repo.target_broken`
 * was recorded), the end of its output `outputTail`. For phase ci, `command` names the failed CI
 * checks and `outputTail` gives their conclusions and links; `platform` and `checks`, when the
 * event has them (`TargetCiDetails`), the code host and the failed checks.
 */
export type TargetHealth =
  | { status: 'ok' }
  | ({
      status: 'broken';
      commit: string;
      phase: TargetBrokenPhase;
      command: string;
      outputTail: string;
      since: string;
    } & TargetCiDetails);

/**
 * `data` of `repo.target_broken` when every required field is there with its type, else null;
 * `platform` and `checks` only when there with their types (`targetCiDetailsData`).
 */
function targetBrokenData(data: Record<string, unknown>): TargetBrokenEventData | null {
  const { repo, commit, phase, command, outputTail } = data;
  if (typeof repo !== 'string' || typeof commit !== 'string' || typeof command !== 'string') {
    return null;
  }
  if (typeof outputTail !== 'string') return null;
  const known = TARGET_BROKEN_PHASES.find((p) => p === phase);
  if (!known) return null;
  return { repo, commit, phase: known, command, outputTail, ...targetCiDetailsData(data) };
}

/** `data` of `repo.target_fixed` when every field is there with its type, else null. */
function targetFixedData(data: Record<string, unknown>): TargetFixedEventData | null {
  const { repo, commit, brokenAt } = data;
  if (typeof repo !== 'string' || typeof commit !== 'string' || typeof brokenAt !== 'string') {
    return null;
  }
  return { repo, commit, brokenAt };
}

/**
 * Whether the target branch of the repo named `repo` is broken by itself now: by the latest of
 * its `repo.target_broken` and `repo.target_fixed` (`TARGET_HEALTH_EVENTS` whose `data.repo` is
 * `repo`), latest by event id, the order the store recorded them in, whatever order `events`
 * come in. `repo.target_broken` makes it broken, with that event's commit, phase, command and
 * output, since its time (`ts`); `repo.target_fixed`, or none of them, ok. An event a field of
 * which is missing or of another type is skipped, as if it were not there. Read from the store
 * each time, so a Master restart loses nothing; the engine and the dashboard both go by it.
 */
export function targetBranchHealth(
  events: readonly Pick<EventRow, 'id' | 'type' | 'data' | 'ts'>[],
  repo: string,
): TargetHealth {
  let latest: { id: number; health: TargetHealth } | undefined;
  for (const e of events) {
    if (latest && e.id <= latest.id) continue;
    let health: TargetHealth | undefined;
    if (e.type === 'repo.target_broken') {
      const data = targetBrokenData(e.data);
      if (data?.repo === repo) {
        const { commit, phase, command, outputTail } = data;
        health = {
          status: 'broken',
          commit,
          phase,
          command,
          outputTail,
          since: e.ts,
          ...targetCiDetails(data),
        };
      }
    } else if (e.type === 'repo.target_fixed') {
      if (targetFixedData(e.data)?.repo === repo) health = { status: 'ok' };
    }
    if (health) latest = { id: e.id, health };
  }
  return latest?.health ?? { status: 'ok' };
}

/**
 * Since when the target branch of the repo named `repo` has been broken, the whole time: the time
 * of the first of its `repo.target_broken` after its latest `repo.target_fixed` (by event id, as
 * `targetBranchHealth` reads them), so that another command found failing meanwhile (recorded
 * with `repeated: true`) does not start it over. null when it is not broken now. What
 * `repo.target_fixed` records as `brokenAt`, which its notification tells how long it lasted by.
 */
export function targetBrokenStart(
  events: readonly Pick<EventRow, 'id' | 'type' | 'data' | 'ts'>[],
  repo: string,
): string | null {
  if (targetBranchHealth(events, repo).status !== 'broken') return null;
  const mine = events
    .filter((e) =>
      e.type === 'repo.target_broken'
        ? targetBrokenData(e.data)?.repo === repo
        : e.type === 'repo.target_fixed' && targetFixedData(e.data)?.repo === repo,
    )
    .sort((a, b) => a.id - b.id);
  let start: string | null = null;
  for (const e of mine) {
    if (e.type === 'repo.target_fixed') start = null;
    else start ??= e.ts;
  }
  return start;
}

/**
 * The event that records how the CI of a repo's target branch on its code host stands: the
 * checks of the commit the branch points at there (check runs and commit statuses on GitHub, the
 * jobs of the commit's latest pipeline on GitLab), recorded by the bridge when the commit, the
 * state or the names of the failed checks change (`targetCiChanged`). A global event (no Run),
 * its data `TargetCiEventData`; what `targetCiOf` reads, and what the dashboard reloads the repos
 * on. It notifies nobody.
 */
export const TARGET_CI_EVENT = 'repo.target_ci';

/**
 * How a commit's checks stand as a whole (`targetCiState`): none (no check at all), pending (some
 * not finished yet), failed (all finished, some of them failed), passed (all finished, none
 * failed).
 */
export const TARGET_CI_STATES = ['none', 'pending', 'passed', 'failed'] as const;
export type TargetCiState = (typeof TARGET_CI_STATES)[number];

/** A failed check of the target branch's commit, as `repo.target_ci` records it. */
export interface TargetCiCheck {
  name: string;
  /** Where to see it; null when the code host gives no link. */
  url: string | null;
  /** How it finished as the code host words it (e.g. FAILURE, failed). */
  conclusion: string;
}

/**
 * The data of `repo.target_ci` (`TARGET_CI_EVENT`). The names, links and conclusions are masked
 * (`maskSecrets`, `redactForGitHub`) before they are recorded.
 */
export interface TargetCiEventData {
  /** The repo's name. */
  repo: string;
  /** The commit the target branch points at on the code host. */
  commit: string;
  state: TargetCiState;
  /** Its failed checks, in the order the code host listed them; empty unless failed or pending. */
  failed: TargetCiCheck[];
}

/**
 * How the CI of a repo's target branch on its code host stands, from its latest `repo.target_ci`
 * (`targetCiOf`): the API's `RepoView.targetCi`. `at`: when that was recorded.
 */
export interface TargetCi {
  commit: string;
  state: TargetCiState;
  failed: TargetCiCheck[];
  at: string;
}

/**
 * How a commit's checks stand as a whole: none when it has no check, pending while some have not
 * finished, failed once all have and some of them failed, passed otherwise. Whether a check
 * failed is the code host client's (`HostCheck.failed`).
 */
export function targetCiState(
  checks: readonly { done: boolean; failed: boolean }[],
): TargetCiState {
  if (checks.length === 0) return 'none';
  if (checks.some((c) => !c.done)) return 'pending';
  return checks.some((c) => c.failed) ? 'failed' : 'passed';
}

/** A list of CI checks as the events record them when each has its fields with their types. */
function targetCiChecks(value: unknown): TargetCiCheck[] | null {
  if (!Array.isArray(value)) return null;
  const checks: TargetCiCheck[] = [];
  for (const c of value as unknown[]) {
    if (typeof c !== 'object' || c === null) return null;
    const { name, url, conclusion } = c as Record<string, unknown>;
    if (typeof name !== 'string' || typeof conclusion !== 'string') return null;
    if (url !== null && typeof url !== 'string') return null;
    checks.push({ name, url, conclusion });
  }
  return checks;
}

/** `data` of `repo.target_ci` when every field is there with its type, else null. */
export function targetCiData(data: Record<string, unknown>): TargetCiEventData | null {
  const { repo, commit, state, failed } = data;
  if (typeof repo !== 'string' || typeof commit !== 'string') return null;
  const known = TARGET_CI_STATES.find((s) => s === state);
  const checks = targetCiChecks(failed);
  if (!known || !checks) return null;
  return { repo, commit, state: known, failed: checks };
}

/**
 * How the CI of the target branch of the repo named `repo` stands on its code host: by the latest
 * of its `repo.target_ci` (whose `data.repo` is `repo`), latest by event id whatever order
 * `events` come in, recorded at its time (`ts`). null when there is none; an event a field of
 * which is missing or of another type is skipped, as if it were not there. Read from the store,
 * so a Master restart loses nothing; the API and the bridge both go by it.
 */
export function targetCiOf(
  events: readonly Pick<EventRow, 'id' | 'type' | 'data' | 'ts'>[],
  repo: string,
): TargetCi | null {
  let latest: { id: number; ci: TargetCi } | undefined;
  for (const e of events) {
    if (e.type !== TARGET_CI_EVENT || (latest && e.id <= latest.id)) continue;
    const data = targetCiData(e.data);
    if (data?.repo !== repo) continue;
    const { commit, state, failed } = data;
    latest = { id: e.id, ci: { commit, state, failed, at: e.ts } };
  }
  return latest?.ci ?? null;
}

/**
 * Whether the CI of a repo's target branch as read now (`next`) is worth a `repo.target_ci` after
 * the one recorded last (`last`, from `targetCiOf`; null for none): another commit, another state,
 * or other failed checks by their names, whatever their order. Links and conclusions alone do not
 * count: a check run again under the same name fails the same way.
 */
export function targetCiChanged(
  last: Pick<TargetCi, 'commit' | 'state' | 'failed'> | null,
  next: Pick<TargetCi, 'commit' | 'state' | 'failed'>,
): boolean {
  if (!last || last.commit !== next.commit || last.state !== next.state) return true;
  const names = (ci: Pick<TargetCi, 'failed'>) => [...new Set(ci.failed.map((c) => c.name))].sort();
  const [a, b] = [names(last), names(next)];
  return a.length !== b.length || a.some((name, i) => name !== b[i]);
}

/**
 * The code host whose CI of the target branch of the repo named `repoName` the Master follows:
 * that of its requirements, GitHub, GitLab or Gitea (`requirementSource`), when its entry there
 * pushes (`push: true`, whether it delivers by push or through pull or merge requests). Otherwise
 * null: a repo of the local backlog or of none has no code host, and without `push` the Master
 * neither pulls nor pushes the target branch there, so the code need not be on it at all.
 */
export function targetCiPlatform(
  master: RequirementSources,
  repoName: string,
): HostPlatform | null {
  const source = requirementSource(master, repoName);
  if (source === 'github') return master.github?.repos[repoName]?.push ? 'github' : null;
  if (source === 'gitlab') return master.gitlab?.repos[repoName]?.push ? 'gitlab' : null;
  if (source === 'gitea') return master.gitea?.repos[repoName]?.push ? 'gitea' : null;
  return null;
}

/**
 * What the CI of a repo's target branch on its code host says of the branch's health
 * (`targetCiHealthChange`): broken, the `repo.target_broken` to record (phase ci); fixed, a
 * `repo.target_fixed` to record on `commit`, the commit the CI passed on, for the time broken
 * `broken` says (the health read then, which the engine checks again as it records it); none,
 * nothing to record.
 */
export type TargetCiHealthChange =
  | { change: 'broken'; data: TargetBrokenEventData }
  | { change: 'fixed'; commit: string; broken: Extract<TargetHealth, { status: 'broken' }> }
  | { change: 'none' };

/**
 * What the CI of the target branch of the repo named `repo` on its code host, as its latest
 * `repo.target_ci` says (`ci`, from `targetCiOf`; null for none), changes in the branch's health,
 * as its `repo.target_broken` and `repo.target_fixed` say (`events`, `TARGET_HEALTH_EVENTS`):
 *
 * - broken: only when the repo watches its CI (`follow.watchCi`, its entry's `watch_ci`) and the
 *   CI failed. The data: the CI's commit, phase ci, the names of the failed checks masked by
 *   `mask`, each once in the order the code host listed them, joined (`join`, so in the Master's
 *   language) as the command, and as the output a line for each failed check (its name, its conclusion, its link
 *   when it has one) with the end of its log under it where `logs` has one (`targetCiOutput`),
 *   masked by `mask` and then cut, or part of a value would be left; the code host
 *   (`follow.platform`, `targetCiPlatform`) and the failed checks, the first
 *   `TARGET_BROKEN_CHECKS_MAX` of them as listed, their names, links and conclusions masked by
 *   `mask`. As a Run's recheck records it: nothing when the repo is broken by those checks
 *   already, whichever commit and phase, and `repeated: true` when it is broken in phase ci by
 *   other checks (the same time broken, which a human was told of). Nothing while it is broken by
 *   a setup or verify command: only the rerun of that command on this machine tells that time
 *   broken over, and the CI does not run it; recorded, the repo would be broken in phase ci, the
 *   rerun passed by and the CI passing would end it. Once the command passes again, a CI still red
 *   starts a time broken of its own at the next read. Nothing either when phase ci was recorded on
 *   that commit once already, whatever happened since: a time broken that ended (fixed on this
 *   machine, say) is not started again by the same old commit's red CI, and reading it again
 *   records nothing.
 * - fixed: when the repo is broken in phase ci now (the latest `repo.target_broken`) and the CI
 *   passed on another commit than the one it was found broken on, a newer head of the branch on
 *   the code host. Whether the repo watches its CI or not, so that a time broken that began with
 *   it is still ended by its CI after `watch_ci` was turned off. A repo broken in another phase
 *   (a command found failing first, or meanwhile, recorded with `repeated: true`) is left to the
 *   engine's rerun of that command on this machine: the CI does not run it. Such a time broken
 *   stays in that phase to its end, as no phase ci is recorded after it (above).
 * - none otherwise: a CI pending or with no check at all says nothing.
 *
 * Pure, read from the store each time: the bridge goes by it after recording `repo.target_ci`, and
 * the engine checks the repo's health again in the transaction that records the change. `logs`:
 * the end of the log of failed checks, by their names as `ci.failed` gives them, not masked yet;
 * the bridge reads them (`checkLogTail`) only once this said broken without them, and asks again
 * with them.
 */
export function targetCiHealthChange(
  repo: string,
  follow: { platform: HostPlatform; watchCi: boolean },
  events: readonly Pick<EventRow, 'id' | 'type' | 'data' | 'ts'>[],
  ci: Pick<TargetCi, 'commit' | 'state' | 'failed'> | null,
  mask: (text: string) => string,
  logs: ReadonlyMap<string, string> = new Map(),
): TargetCiHealthChange {
  if (!ci) return { change: 'none' };
  const health = targetBranchHealth(events, repo);
  if (ci.state === 'passed') {
    if (health.status !== 'broken' || health.phase !== 'ci' || health.commit === ci.commit) {
      return { change: 'none' };
    }
    return { change: 'fixed', commit: ci.commit, broken: health };
  }
  if (ci.state !== 'failed' || !follow.watchCi) return { change: 'none' };
  const data = targetBrokenToRecord(events, {
    repo,
    commit: ci.commit,
    phase: 'ci',
    // Masked as the checks' names are, so that the two name a check alike.
    command: join([...new Set(ci.failed.map((c) => mask(c.name)))]),
    outputTail: targetCiOutput(ci.failed, logs, mask),
    platform: follow.platform,
    checks: ci.failed.slice(0, TARGET_BROKEN_CHECKS_MAX).map((c) => ({
      name: mask(c.name),
      url: c.url === null ? null : mask(c.url),
      conclusion: mask(c.conclusion),
    })),
  });
  return data ? { change: 'broken', data } : { change: 'none' };
}

/**
 * The most failed checks the end of whose log `repo.target_broken` of phase ci carries
 * (`targetCiOutput`): the first ones that have a log. The bridge reads no more logs than that.
 */
export const TARGET_CI_LOGS_MAX = 3;

/**
 * The fewest characters of a log's end worth giving a check in `targetCiOutput`: with less room
 * than that left for it, its log is left out rather than cut to a few characters.
 */
const TARGET_CI_LOG_MIN = 40;

/**
 * The output of `repo.target_broken` of phase ci (`targetCiHealthChange`), at most `max`
 * characters (TARGET_BROKEN_TAIL_MAX): a line for each failed check, its name, its conclusion and
 * its link when it has one; and under the line of the first check of each name with a log in
 * `logs` (by name, as `failed` gives them; TARGET_CI_LOGS_MAX of them at most), the end of that
 * log. Everything masked by `mask` before anything is cut, or part of a value would be left.
 *
 * The lines come first: each is kept whole, and the logs share what room the lines leave, a log
 * shorter than its share keeping all of it and the others sharing the rest alike, so that the
 * first check's log does not crowd the others' out. Each log is cut at its start (its end is where
 * the error is: `targetBrokenTail`), and one with less than TARGET_CI_LOG_MIN characters of room
 * is left out. With a log under some check, a blank line comes between checks; with none, the
 * lines are all there is, one under the other, cut at their start when longer than `max`.
 */
export function targetCiOutput(
  failed: readonly TargetCiCheck[],
  logs: ReadonlyMap<string, string>,
  mask: (text: string) => string,
  max = TARGET_BROKEN_TAIL_MAX,
): string {
  const lines = failed.map((c) =>
    mask(
      [c.conclusion === '' ? c.name : `${c.name}: ${c.conclusion}`, c.url ?? '']
        .filter((part) => part !== '')
        .join(' '),
    ),
  );
  const named = new Set<string>();
  const ends = failed.map((c) => {
    if (named.has(c.name) || named.size >= TARGET_CI_LOGS_MAX) return '';
    const log = logs.get(c.name);
    const end =
      log === undefined
        ? ''
        : mask(log)
            .replace(/^(?:[ \t]*\n)+/, '')
            .trimEnd();
    if (end !== '') named.add(c.name);
    return end;
  });
  const withLogs = ends.flatMap((end, i) => (end === '' ? [] : [i]));
  const separator = '\n\n';
  // Each line, the separators between checks and the line break before each log.
  const fixed =
    lines.reduce((sum, line) => sum + line.length, 0) +
    separator.length * (lines.length - 1) +
    withLogs.length;
  let room = max - fixed;
  if (withLogs.length === 0 || room < TARGET_CI_LOG_MIN) {
    return targetBrokenTail(lines.join('\n'), max);
  }
  const kept = new Map<number, string>();
  let left = withLogs.length;
  // The shortest first: what one leaves of its share goes to those after it.
  for (const i of withLogs.sort((a, b) => (ends[a] ?? '').length - (ends[b] ?? '').length)) {
    const share = Math.floor(room / left);
    left -= 1;
    if (share < TARGET_CI_LOG_MIN) continue;
    const end = targetBrokenTail(ends[i] ?? '', share);
    kept.set(i, end);
    room -= end.length;
  }
  if (kept.size === 0) return targetBrokenTail(lines.join('\n'), max);
  const parts = lines.map((line, i) => {
    const end = kept.get(i);
    return end === undefined ? line : `${line}\n${end}`;
  });
  return targetBrokenTail(parts.join(separator), max);
}

/**
 * The `repo.target_broken` to record now that `found` failed on the target branch of its repo
 * (`found.repo`): a Run's command rechecked on its base commit, or (phase ci) the CI checks of the
 * branch's commit on its code host, as the repo's health events say now (`events`,
 * `TARGET_HEALTH_EVENTS`). null when the repo is broken by that command already
 * (`targetBranchHealth`), whichever commit and phase it was found on; and for phase ci when phase
 * ci was recorded on that commit once already, or while the repo is broken by a setup or verify
 * command (`targetCiHealthChange` says why). Broken by another command, it is `found` with
 * `repeated: true`: the same time broken, which a human was told of already. Otherwise `found` as
 * it is. So once a time broken has a setup or verify command in it, its latest `repo.target_broken`
 * is of such a command until it ends, and only its rerun on this machine ends it. The engine
 * records it in the transaction that read `events`.
 */
export function targetBrokenToRecord(
  events: readonly Pick<EventRow, 'id' | 'type' | 'data' | 'ts'>[],
  found: Omit<TargetBrokenEventData, 'repeated'>,
): TargetBrokenEventData | null {
  const { repo, commit, phase, command, outputTail } = found;
  if (phase === 'ci') {
    const recorded = events.some((e) => {
      if (e.type !== 'repo.target_broken') return false;
      const data = targetBrokenData(e.data);
      return data?.repo === repo && data.phase === 'ci' && data.commit === commit;
    });
    if (recorded) return null;
  }
  const health = targetBranchHealth(events, repo);
  if (health.status === 'broken' && health.command === command) return null;
  // Broken by a command the engine reruns: recorded, the CI would be what the repo is broken by
  // now, so the rerun would be passed by and the CI passing would end a breakage it never ran.
  if (phase === 'ci' && health.status === 'broken' && health.phase !== 'ci') return null;
  const data: TargetBrokenEventData = {
    repo,
    commit,
    phase,
    command,
    outputTail,
    ...targetCiDetails(found),
  };
  if (health.status === 'broken') data.repeated = true;
  return data;
}

/**
 * The event a Run records when it begins to wait for its repo's target branch to be fixed: queued
 * and not started while the branch is broken (`waitsForTargetFix`, whatever the phase: a command
 * or the code host's CI), or back in the queue after its setup or a task's verify command failed
 * and the recheck on its base commit found the target branch broken by itself (only setup or
 * verify then). The Run's time from then until it leaves the queue is that wait's
 * (`targetWaitSpans` in src/engine/times.ts), and what the dashboard says it waits for is read
 * from it (`targetWaitData`), so that a Master restart loses nothing.
 */
export const TARGET_WAIT_EVENT = 'run.waiting_target';

/** The data of `run.waiting_target` (`TARGET_WAIT_EVENT`). */
export interface TargetWaitEventData {
  /** The repo's name. */
  repo: string;
  /**
   * The target branch's commit the command (for phase ci, the CI checks) failed on, as
   * `targetBranchHealth` says.
   */
  commit: string;
  phase: TargetBrokenPhase;
  /** The command that failed; for phase ci, the failed checks' names joined. */
  command: string;
  /**
   * When the target branch was found broken: the time of the `repo.target_broken` the Run waits
   * on (`since` of the broken `TargetHealth`), which tells one breakage from the next.
   */
  since: string;
  /**
   * For phase ci, as that `repo.target_broken` has them: the code host whose CI failed and the
   * failed checks with their links (`TargetCiDetails`).
   */
  platform?: HostPlatform;
  checks?: TargetCiCheck[];
  /**
   * The task the Run stopped before and its stage round, only when a task's verify command
   * failed: the Run starts again from that task once the branch is fixed. Both or neither.
   */
  taskId?: string;
  stageRunId?: string;
}

/**
 * `data` of `run.waiting_target` when every field is there with its type, else null: `repo`,
 * `commit`, `phase`, `command` and `since` always, `taskId` and `stageRunId` both strings or
 * both left out; `platform` and `checks` only when there with their types.
 */
export function targetWaitData(data: Record<string, unknown>): TargetWaitEventData | null {
  const { repo, commit, phase, command, since, taskId, stageRunId } = data;
  if (typeof repo !== 'string' || typeof commit !== 'string' || typeof command !== 'string') {
    return null;
  }
  if (typeof since !== 'string') return null;
  const known = TARGET_BROKEN_PHASES.find((p) => p === phase);
  if (!known) return null;
  const wait: TargetWaitEventData = {
    repo,
    commit,
    phase: known,
    command,
    since,
    ...targetCiDetailsData(data),
  };
  if (taskId === undefined && stageRunId === undefined) return wait;
  if (typeof taskId !== 'string' || typeof stageRunId !== 'string') return null;
  return { ...wait, taskId, stageRunId };
}

/**
 * Whether a Run waits for its repo's target branch to be fixed rather than start: it is queued
 * and the branch is broken by itself (`health`, from `targetBranchHealth`), so whatever it did
 * would fail the same way, its Runs and redos spent for nothing. A Run that fixes the target
 * branch (`fixesTarget`: created from the requirement the Master opened for the breakage) never
 * waits: the branch is fixed only by one getting through. A Run the Master created to merge a
 * commit of the remote's (`mergeRemote`) does not wait either until it found the branch broken
 * itself: the fix may be in that commit, and nothing of the branch is pushed until it merges.
 * Once its own setup or verify command failed and the recheck found the branch failing it by
 * itself, it went back to the queue recording a wait for this breakage (its latest
 * `run.waiting_target` in `events` has the `since` of `health`); from then on it waits like the
 * others, so that it is not started again and again only to fail the same way. A human lets any
 * Run that waits through all the same by pausing or retrying it (`targetWaitLifted`); the engine
 * asks that separately. `events`: the Run's, oldest first; those from its latest
 * `run.waiting_target` on are enough.
 */
export function waitsForTargetFix(
  run: Pick<Run, 'status' | 'fixesTarget' | 'mergeRemote'>,
  health: TargetHealth,
  events: readonly Pick<EventRow, 'type' | 'data'>[],
): boolean {
  if (run.status !== 'queued' || health.status !== 'broken' || run.fixesTarget) return false;
  if (!run.mergeRemote) return true;
  const waited = events.findLast((e) => e.type === TARGET_WAIT_EVENT);
  return waited !== undefined && targetWaitData(waited.data)?.since === health.since;
}

/**
 * The order queued Runs start in: by queue position (`queuePos`, smaller first; then the older),
 * except that within each repo its Runs that fix its target branch (`fixesTarget`) go before its
 * other Runs. A repo's Runs keep the places they have among the other repos' Runs, and fill them
 * fixing Runs first, each kind in queue order: the repo's other Runs cannot get the fix
 * anywhere else, while another repo's Runs have nothing to wait for. The engine starts queued
 * Runs in this order (`kick`) and the dashboard numbers the queue by it, so both agree.
 */
export function startOrder<
  R extends Pick<Run, 'repoId' | 'queuePos' | 'fixesTarget' | 'createdAt'>,
>(runs: readonly R[]): R[] {
  const byQueue = [...runs].sort(
    (a, b) => (a.queuePos ?? 0) - (b.queuePos ?? 0) || a.createdAt.localeCompare(b.createdAt),
  );
  const repos = new Map<string, R[]>();
  for (const run of byQueue) {
    const mine = repos.get(run.repoId);
    if (mine) mine.push(run);
    else repos.set(run.repoId, [run]);
  }
  for (const [repoId, mine] of repos) {
    repos.set(repoId, [
      ...mine.filter((r) => r.fixesTarget),
      ...mine.filter((r) => !r.fixesTarget),
    ]);
  }
  const next = new Map<string, number>();
  return byQueue.map((run) => {
    const at = next.get(run.repoId) ?? 0;
    next.set(run.repoId, at + 1);
    return repos.get(run.repoId)?.[at] ?? run;
  });
}

/**
 * Whether a human let the Run through its wait for the target branch to be fixed: after its
 * latest `run.waiting_target`, it was paused (only a human does, and it runs again only once a
 * human resumes it) or retried. It then no longer waits, though the branch is still broken, and is
 * tried once, until it records another `run.waiting_target`: the recheck that found the branch
 * broken may have been wrong (a network error, say), and with every Run of the repo waiting, none
 * could merge and move the branch on to be rechecked. A pause or a retry before the Run's latest
 * wait, or with no wait at all, lifts nothing. `events`: the Run's, oldest first; read from the
 * store, so it holds across a restart.
 */
export function targetWaitLifted(events: readonly Pick<EventRow, 'type' | 'data'>[]): boolean {
  const waited = events.findLastIndex((e) => e.type === TARGET_WAIT_EVENT);
  if (waited < 0) return false;
  return events
    .slice(waited + 1)
    .some((e) => e.type === 'run.retry' || (e.type === 'run.status' && e.data.status === 'paused'));
}

/**
 * The event recorded once the Master opened the requirement to fix a repo's target branch broken
 * by itself, in the repo's source of requirements (`requirementSource`): an issue on GitHub,
 * GitLab or Gitea, a proposal in the local backlog. Global (no Run), its `data.repo` the repo's
 * name. Its `brokenAt` says which time broken it is for, so that one time broken gets one
 * requirement (`targetRepairDue`), across Master restarts too.
 */
export const TARGET_REPAIR_FILED_EVENT = 'repo.target_repair_filed';

/**
 * The event recorded once the Master closed a requirement to fix a repo's target branch, not yet
 * done when the branch was found fixed another way (a human fixed it on the branch, say): the
 * issue closed with a comment saying so, the proposal marked as no longer needed, its Run
 * cancelled if it had one going. Global (no Run), its `data.repo` the repo's name.
 */
export const TARGET_REPAIR_CLOSED_EVENT = 'repo.target_repair_closed';

/** An issue on GitHub, GitLab or Gitea as the target repair events record it. */
export interface TargetRepairIssue {
  number: number;
  url: string;
}

/**
 * The data of `repo.target_repair_filed` (`TARGET_REPAIR_FILED_EVENT`): the time broken it is
 * for (`brokenAt`, `targetBrokenStart`) and the commit, phase and command the requirement asks
 * to fix, where it went (`source`), and whether it was accepted at once under the repo's
 * auto-accept setting. Exactly one of `issue` (source github, gitlab or gitea) and `proposalId`
 * (source backlog). For phase ci, the code host and the failed checks as the repo's health had them
 * (`TargetCiDetails`), absent on events recorded before they were kept.
 */
export interface TargetRepairFiledEventData extends TargetRepair, TargetCiDetails {
  /** The repo's name. */
  repo: string;
  source: RequirementSource;
  /** The issue opened on GitHub, GitLab or Gitea. */
  issue?: TargetRepairIssue;
  /** The proposal added to the local backlog (`Proposal.id`). */
  proposalId?: string;
  /** Accepted at once, auto-accept being on for the repo; else it waits for a human. */
  auto: boolean;
}

/**
 * The data of `repo.target_repair_closed` (`TARGET_REPAIR_CLOSED_EVENT`): the time broken the
 * requirement was for (`brokenAt`), the target branch's commit the command passed on again, and
 * the requirement, by exactly one of `issue` and `proposalId` as `repo.target_repair_filed`
 * recorded it.
 */
export interface TargetRepairClosedEventData {
  /** The repo's name. */
  repo: string;
  brokenAt: string;
  /** The target branch's commit the command passed on again (`repo.target_fixed`'s). */
  commit: string;
  issue?: TargetRepairIssue;
  proposalId?: string;
  /** The requirement's Run cancelled with it, when one was queued or going; absent for none. */
  runId?: string;
}

const REQUIREMENT_SOURCES: readonly RequirementSource[] = ['github', 'gitlab', 'gitea', 'backlog'];

/** An issue as the target repair events record it when its fields have their types, else null. */
function targetRepairIssue(value: unknown): TargetRepairIssue | null {
  if (typeof value !== 'object' || value === null) return null;
  const { number, url } = value as Record<string, unknown>;
  if (typeof number !== 'number' || !Number.isInteger(number) || number <= 0) return null;
  if (typeof url !== 'string') return null;
  return { number, url };
}

/**
 * Where a target repair event says its requirement is: `{ issue }` or `{ proposalId }`, exactly
 * one of them with its type; null for both, neither or one of another type.
 */
function targetRepairPlace(
  data: Record<string, unknown>,
): { issue: TargetRepairIssue } | { proposalId: string } | null {
  const { issue, proposalId } = data;
  if (issue !== undefined && proposalId !== undefined) return null;
  if (issue !== undefined) {
    const parsed = targetRepairIssue(issue);
    return parsed ? { issue: parsed } : null;
  }
  return typeof proposalId === 'string' && proposalId !== '' ? { proposalId } : null;
}

/**
 * `data` of `repo.target_repair_filed` when every field is there with its type, else null: an
 * issue for source github, gitlab or gitea, a proposal for source backlog, never both.
 */
export function targetRepairFiledData(
  data: Record<string, unknown>,
): TargetRepairFiledEventData | null {
  const { repo, brokenAt, commit, phase, command, source, auto } = data;
  if (typeof repo !== 'string' || typeof brokenAt !== 'string' || typeof commit !== 'string') {
    return null;
  }
  if (typeof command !== 'string' || typeof auto !== 'boolean') return null;
  const knownPhase = TARGET_BROKEN_PHASES.find((p) => p === phase);
  const knownSource = REQUIREMENT_SOURCES.find((s) => s === source);
  if (!knownPhase || !knownSource) return null;
  const place = targetRepairPlace(data);
  if (!place) return null;
  // An issue on a code host, a proposal in the local backlog.
  const onHost = knownSource !== 'backlog';
  if ('issue' in place ? !onHost : onHost) return null;
  return {
    repo,
    brokenAt,
    commit,
    phase: knownPhase,
    command,
    source: knownSource,
    ...place,
    auto,
    ...targetCiDetailsData(data),
  };
}

/**
 * `data` of `repo.target_repair_closed` when every field is there with its type, else null:
 * exactly one of `issue` and `proposalId`, `runId` a string or left out.
 */
export function targetRepairClosedData(
  data: Record<string, unknown>,
): TargetRepairClosedEventData | null {
  const { repo, brokenAt, commit, runId } = data;
  if (typeof repo !== 'string' || typeof brokenAt !== 'string' || typeof commit !== 'string') {
    return null;
  }
  if (runId !== undefined && typeof runId !== 'string') return null;
  const place = targetRepairPlace(data);
  if (!place) return null;
  return { repo, brokenAt, commit, ...place, ...(runId === undefined ? {} : { runId }) };
}

/**
 * The requirements filed to fix the target branch of the repo named `repo`: the data of its
 * `repo.target_repair_filed` events, oldest first by event id, skipping those a field of which is
 * missing or of another type.
 */
export function targetRepairsFiled(
  events: readonly Pick<EventRow, 'id' | 'type' | 'data'>[],
  repo: string,
): TargetRepairFiledEventData[] {
  return events
    .filter((e) => e.type === TARGET_REPAIR_FILED_EVENT)
    .sort((a, b) => a.id - b.id)
    .map((e) => targetRepairFiledData(e.data))
    .filter((d): d is TargetRepairFiledEventData => d?.repo === repo);
}

/**
 * What a requirement to fix a repo's target branch goes by: the time broken it is for
 * (`brokenAt`) and what is broken now, as `targetBranchHealth` says, with the end of the
 * command's output.
 */
export interface TargetRepairBasis extends TargetRepair, TargetCiDetails {
  /**
   * The end of the command's output as `repo.target_broken` keeps it: masked (`maskSecrets`)
   * then cut (`targetBrokenTail`).
   */
  outputTail: string;
}

/**
 * What a requirement to fix the target branch of the repo named `repo` would go by now: the time
 * it has been broken since (`targetBrokenStart`), which tells this time broken from the next, and
 * the commit, phase, command and output end of the current health (`targetBranchHealth`, the
 * latest `repo.target_broken`), with its code host and failed checks for phase ci when it has
 * them. null while the branch is ok.
 */
export function targetRepairBasis(
  events: readonly Pick<EventRow, 'id' | 'type' | 'data' | 'ts'>[],
  repo: string,
): TargetRepairBasis | null {
  const health = targetBranchHealth(events, repo);
  if (health.status !== 'broken') return null;
  const brokenAt = targetBrokenStart(events, repo);
  if (brokenAt === null) return null;
  const { commit, phase, command, outputTail } = health;
  return { brokenAt, commit, phase, command, outputTail, ...targetCiDetails(health) };
}

/**
 * The types of the events whether a requirement to fix a repo's target branch is due goes by
 * (`targetRepairDue`): its health (`repo.target_broken`, `repo.target_fixed`) and the
 * requirements filed to fix it (`repo.target_repair_filed`).
 */
export const TARGET_REPAIR_DUE_EVENTS = [...TARGET_HEALTH_EVENTS, TARGET_REPAIR_FILED_EVENT];

/**
 * The requirement to fix the target branch of the repo named `repo` that is due now, or null for
 * none: one is due only while the branch is broken by itself (`targetRepairBasis`), the repo has
 * no requirement to fix it still open (`repairOpen`: an issue with the hidden marker not closed, a
 * proposal with `targetRepair` not done; the source tells), and none was filed yet for this time
 * broken (no `repo.target_repair_filed` of the repo with its `brokenAt`). So a time broken gets
 * one requirement at most: a `repo.target_broken` with `repeated: true` (another command found
 * failing meanwhile) belongs to the same time and files none, and one a human closed is not
 * filed again; the next time broken, after a `repo.target_fixed`, gets its own. Read from the
 * store each time, so a Master restart files nothing twice.
 */
export function targetRepairDue(
  events: readonly Pick<EventRow, 'id' | 'type' | 'data' | 'ts'>[],
  repo: string,
  repairOpen: boolean,
): TargetRepairBasis | null {
  if (repairOpen) return null;
  const basis = targetRepairBasis(events, repo);
  if (!basis) return null;
  const filed = targetRepairsFiled(events, repo).some((d) => d.brokenAt === basis.brokenAt);
  return filed ? null : basis;
}

/**
 * Whether a proposal of the local backlog is a requirement to fix its repo's target branch
 * (`targetRepair` set) that is still open, so that the repo gets no other (`targetRepairDue`'s
 * `repairOpen`): pending, waiting for a human or for auto-accept; or accepted and not over, its
 * latest Run (`run`, null for none) not finished, or failed with a redo to come (the failure not
 * recorded yet, or recorded with attempts left). It is over once its Run completed, a human
 * rejected it, its Runs failed until the attempts were used up (failed), a human terminated its
 * Run or its assessment dropped it.
 */
export function targetRepairProposalOpen(
  p: Pick<Proposal, 'targetRepair' | 'status' | 'redo'>,
  run: Pick<Run, 'status'> | null,
): boolean {
  if (p.targetRepair === null) return false;
  if (p.status === 'pending') return true;
  if (p.status !== 'accepted') return false;
  if (!run || !FINISHED_RUN_STATUSES.includes(run.status)) return true;
  return run.status === 'failed' && p.redo !== 'exhausted';
}

/**
 * The types of the events what a repo's requirement to fix its target branch is now goes by
 * (`targetRepairOf`): its health, the requirements filed (`TARGET_REPAIR_DUE_EVENTS`), and those
 * the Master closed as no longer needed (`repo.target_repair_closed`).
 */
export const TARGET_REPAIR_STATE_EVENTS = [
  ...TARGET_REPAIR_DUE_EVENTS,
  TARGET_REPAIR_CLOSED_EVENT,
] as const;

/**
 * The requirement to fix a repo's target branch filed for the time it has been broken now, and
 * where it stands (`targetRepairOf`): the API's `RepoView.targetRepair`, which the dashboard's
 * Home page tells under the broken repo.
 */
export interface TargetRepairState {
  /** Where it was filed: an issue on GitHub, GitLab or Gitea, a proposal of the local backlog. */
  source: RequirementSource;
  /** The issue on GitHub, GitLab or Gitea; null for a proposal of the local backlog. */
  issue: TargetRepairIssue | null;
  /** The proposal of the local backlog (`Proposal.id`); null for an issue. */
  proposalId: string | null;
  /**
   * Accepted without a human: at once when it was filed, the repo's auto-accept being on, or by
   * auto-accept later (its Run's issue, or its proposal, says so).
   */
  auto: boolean;
  /**
   * It waits for a human to accept it. An issue: not accepted without a human, and no Run was
   * created from it yet (the Master follows no issue without Runs, so one a human closed unaccepted
   * still counts as waiting). A proposal: not filed under auto-accept and still pending (one a
   * human rejected no longer waits).
   */
  waiting: boolean;
  /** Its latest Run (`Run.fixesTarget`); null while none was created from it. */
  runId: string | null;
}

/**
 * The requirement to fix the target branch of the repo named `repo` filed for the time it has
 * been broken now, and where it stands; null while the branch is ok, while none was filed for this
 * time broken yet (or none is, another still open from an earlier one), or once the Master closed
 * it as no longer needed. Read from the repo's events (`TARGET_REPAIR_STATE_EVENTS`): when the
 * time broken began (`targetBrokenStart`), the latest `repo.target_repair_filed` for it, and a
 * `repo.target_repair_closed` of the same issue (by its URL) or proposal recorded after it. Then
 * an issue's latest Run among `runs` (those fixing the target branch, created from an issue of
 * the same number on the same code host), or the proposal among `proposals` (by id) and its Run.
 * The API (`RepoView.targetRepair`) and the dashboard both go by it.
 */
export function targetRepairOf(
  events: readonly Pick<EventRow, 'id' | 'type' | 'data' | 'ts'>[],
  repo: string,
  runs: readonly Pick<Run, 'id' | 'fixesTarget' | 'issue' | 'createdAt'>[],
  proposals: readonly Pick<Proposal, 'id' | 'status' | 'auto' | 'runId'>[],
): TargetRepairState | null {
  const brokenAt = targetBrokenStart(events, repo);
  if (brokenAt === null) return null;
  let filed: { id: number; data: TargetRepairFiledEventData } | null = null;
  for (const e of events) {
    if (e.type !== TARGET_REPAIR_FILED_EVENT || (filed && e.id <= filed.id)) continue;
    const data = targetRepairFiledData(e.data);
    if (data?.repo === repo && data.brokenAt === brokenAt) filed = { id: e.id, data };
  }
  if (!filed) return null;
  const { id: filedId, data } = filed;
  const closed = events.some((e) => {
    if (e.type !== TARGET_REPAIR_CLOSED_EVENT || e.id < filedId) return false;
    const c = targetRepairClosedData(e.data);
    if (c?.repo !== repo) return false;
    return data.issue ? c.issue?.url === data.issue.url : c.proposalId === data.proposalId;
  });
  if (closed) return null;
  if (data.issue) {
    const number = data.issue.number;
    const run = runs
      .filter(
        (r) =>
          r.fixesTarget &&
          r.issue?.number === number &&
          (r.issue.platform ?? 'github') === data.source,
      )
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .at(-1);
    const auto = data.auto || run?.issue?.auto === true;
    return {
      source: data.source,
      issue: data.issue,
      proposalId: null,
      auto,
      waiting: !auto && !run,
      runId: run?.id ?? null,
    };
  }
  const proposalId = data.proposalId ?? '';
  const proposal = proposals.find((p) => p.id === proposalId);
  const auto = data.auto || proposal?.auto === true;
  return {
    source: data.source,
    issue: null,
    proposalId,
    auto,
    // Filed under auto-accept, it is pending only until the backlog accepts it, right after.
    waiting: !auto && proposal?.status === 'pending',
    runId: proposal?.runId ?? null,
  };
}

/**
 * The `repo.target_fixed` of the repo named `repo` that ended the time broken since `brokenAt`
 * (its `brokenAt`, `targetBrokenStart`), the latest if there are several; null while that time
 * broken has not ended, or its end is not among `events`.
 */
export function targetFixedOf(
  events: readonly Pick<EventRow, 'id' | 'type' | 'data'>[],
  repo: string,
  brokenAt: string,
): TargetFixedEventData | null {
  let found: { id: number; data: TargetFixedEventData } | null = null;
  for (const e of events) {
    if (e.type !== 'repo.target_fixed' || (found && e.id <= found.id)) continue;
    const data = targetFixedData(e.data);
    if (data?.repo === repo && data.brokenAt === brokenAt) found = { id: e.id, data };
  }
  return found?.data ?? null;
}

/**
 * What tells whether the Run of a requirement to fix its repo's target branch (`Run.fixesTarget`)
 * fixed it, or is on its way to (`targetRepairObsolete`).
 */
export interface TargetRepairRunState {
  status: Run['status'];
  /** Past its merge stage: its work went into the target branch. */
  merged: boolean;
  /**
   * Merging now: its merge stage executes while it runs. Its work may be going into the target
   * branch this very moment, and stopping it there could leave it merged and cancelled.
   */
  merging: boolean;
  /**
   * Commits of its own (its head, being past its base) are in the commit the target branch was
   * found fixed on: it merged, and the target branch was found fixed by its merge before its merge
   * stage was recorded as passed.
   */
  inFix: boolean;
}

/**
 * Whether a requirement to fix a repo's target branch (an issue with the hidden marker, a proposal
 * with `targetRepair`), or the Run of one, is no longer needed: the time broken it is for
 * (`brokenAt`, a `targetBrokenStart`) is over, the repo being ok now or broken again since
 * (`brokenSince`, its `targetBrokenStart` now, null while ok), and its Run (`run`, its latest;
 * null for none) did not fix it and is not fixing it: it did not complete, its assessment did not
 * drop it (either ended it by itself), it is not past its merge stage nor merging now, and no
 * commit of its own is in the commit the branch was found fixed on. Something else fixed the
 * branch then, a human on the branch say, and the requirement is closed, its Run cancelled if
 * unfinished. A Run that fixed it is left to complete: the target branch may well be found fixed
 * by its merge before the Run gets past its merge stage, and it would cancel itself.
 */
export function targetRepairObsolete(
  brokenAt: string,
  brokenSince: string | null,
  run: TargetRepairRunState | null,
): boolean {
  if (brokenSince === brokenAt) return false;
  if (!run) return true;
  if (run.status === 'completed' || run.status === 'dropped') return false;
  return !run.merged && !run.merging && !run.inFix;
}

/**
 * The event recorded on a Run that fixes its repo's target branch (`Run.fixesTarget`) when the
 * Master cancels it as no longer needed (`targetRepairObsolete`), in the same transaction as its
 * cancellation: what tells the Run's page, the scout and its issue that nobody terminated it for
 * a failure, and that the requirement it worked on was closed for it.
 */
export const TARGET_REPAIR_CANCELLED_EVENT = 'run.target_repair_cancelled';

/** The data of `run.target_repair_cancelled` (`TARGET_REPAIR_CANCELLED_EVENT`). */
export interface TargetRepairCancelledEventData {
  /** The repo's name. */
  repo: string;
  /** Why: the target branch was found fixed another way. Part of the protocol. */
  reason: 'target_fixed';
  /** The time broken the Run was to fix (`targetBrokenStart`). */
  brokenAt: string;
  /** The target branch's commit the command passed on again (`repo.target_fixed`'s). */
  commit: string;
}

/** `data` of `run.target_repair_cancelled` when every field is there with its type, else null. */
export function targetRepairCancelledData(
  data: Record<string, unknown>,
): TargetRepairCancelledEventData | null {
  const { repo, reason, brokenAt, commit } = data;
  if (typeof repo !== 'string' || typeof brokenAt !== 'string' || typeof commit !== 'string') {
    return null;
  }
  return reason === 'target_fixed' ? { repo, reason, brokenAt, commit } : null;
}

/**
 * The longest `outputTail` of `repo.target_broken` (`targetBrokenTail`), in characters: the end
 * of a failing command's output is where its error is, and an event is kept for good.
 */
export const TARGET_BROKEN_TAIL_MAX = 2000;

/**
 * The end of a command's output kept in `repo.target_broken`: `output` as it is when it is no
 * longer than `max` (TARGET_BROKEN_TAIL_MAX), else its last characters after `…`, `max` in all.
 * The same in every language, as event data is. Mask the output (`maskSecrets`) before cutting
 * it, or part of a value is left.
 */
export function targetBrokenTail(output: string, max = TARGET_BROKEN_TAIL_MAX): string {
  if (output.length <= max) return output;
  if (max <= 0) return '';
  let kept = output.slice(output.length - (max - 1));
  // Cut between the halves of a surrogate pair: the lone low half goes too.
  const first = kept.charCodeAt(0);
  if (first >= 0xdc00 && first <= 0xdfff) kept = kept.slice(1);
  return `…${kept}`;
}

/**
 * The word that starts the random part of the name of a baseline recheck's worktree
 * (`baselineRecheckWorktreeName`), telling it from a trial's of the same repo.
 */
export const BASELINE_RECHECK_WORD = 'recheck';

/**
 * The directory name under worktrees/ of a baseline recheck of the repo `repoId`: a Run's setup
 * or verify command run again on the Run's base commit, in a clean worktree, to tell whether the
 * target branch is broken by itself. Its temporary directory under tmp/ is named the same.
 * Named like a trial's (`trialWorktreeName`, with `recheck` before the random `suffix`, a word
 * without `-`), so that `trialWorktreeRepo` reads the repo from it, the trials' sweep
 * (`leftoverTrialWorktrees`) removes those a Master left behind, and `leftoverRunTmpDirs` leaves
 * its temporary directory to that sweep; and never like a trial's of the same repo. A repo
 * rechecking now counts among those trying for that sweep, which would take its worktree too.
 */
export function baselineRecheckWorktreeName(repoId: string, suffix: string): string {
  return trialWorktreeName(repoId, `${BASELINE_RECHECK_WORD}${suffix}`);
}

/**
 * What tells one baseline recheck from another: the repo (its id), the commit, the phase and the
 * command. The same key is rechecked once, its result kept, and Runs failing alike meanwhile
 * share the recheck under way.
 */
export function baselineRecheckKey(
  repoId: string,
  commit: string,
  phase: RecheckPhase,
  command: string,
): string {
  return JSON.stringify([repoId, commit, phase, command]);
}

function stripUndefined<T extends object>(obj: T | undefined): Partial<T> {
  if (!obj) return {};
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** Stage kinds that change no code, so they run no verify commands. */
export function runsNoCommands(kind: StageDef['kind']): boolean {
  return kind === 'review' || kind === 'placeholder' || kind === 'assess' || kind === 'acceptance';
}

/**
 * Verify commands a stage runs: its own `verify.commands`, otherwise the repo default.
 * Review, assess, acceptance and placeholder stages run none (they change no code; the reviewer's
 * and the acceptance agent's verdicts are their checks); merge stages run them only after bringing
 * in new commits from the target branch; command stages run them and nothing else.
 */
export function stageVerifyCommands(def: StageDef, repoDefault: string[]): string[] {
  if (runsNoCommands(def.kind)) return [];
  return def.verify?.commands ?? repoDefault;
}

/**
 * Where a failed / rejected stage rolls back to when the template does not say.
 * agent stage → itself; any other stage (review, acceptance, merge, command, placeholder, assess)
 * → the nearest earlier agent stage, or itself when there is none.
 */
export function defaultRollbackTarget(template: WorkflowTemplate, stageId: string): string {
  const idx = template.stages.findIndex((s) => s.id === stageId);
  const stage = template.stages[idx];
  if (!stage || stage.kind === 'agent') return stageId;
  for (let i = idx - 1; i >= 0; i--) {
    const s = template.stages[i];
    if (s?.kind === 'agent') return s.id;
  }
  return stageId;
}

/**
 * Where a stage rolls back to: `on_reject` after a rejected approval, `on_fail` after failing
 * its checks or review; the default rule when the template does not say.
 */
export function rollbackTarget(
  template: WorkflowTemplate,
  stageId: string,
  reason: 'fail' | 'reject',
): string {
  const def = template.stages.find((s) => s.id === stageId);
  const explicit = reason === 'reject' ? def?.on_reject : def?.on_fail;
  return explicit ?? defaultRollbackTarget(template, stageId);
}

/**
 * Where a stage goes back to when it does not pass its checks or review; null when it stays.
 *
 * Mirrors the engine (src/engine/engine.ts):
 * - placeholder stage → null: it does nothing and always passes.
 * - assess stage → null: doubts about the requirement are discussed with a human and the stage
 *   assesses again with the replies; it ends with going ahead or dropping the Run, never fails.
 * - agent stage → null: a task that fails its checks is reworked within the stage
 *   (`rework`, up to `max_retries`, then the Run fails or waits for a human by `on_exhausted`);
 *   the stage itself never fails.
 * - review / acceptance / merge / command stage → the stage is marked failed and `rollback` goes
 *   to `rollbackTarget(…, 'fail')`, i.e. `on_fail` or the nearest earlier agent stage.
 *   (A merge stage fails when its verify commands fail after syncing the target branch, or when
 *   syncing it conflicts and `conflictTarget` has an agent stage to resolve that; a command stage
 *   fails when one of its commands fails; an acceptance stage when its agent finds a criterion
 *   not met.)
 */
export function failTarget(template: WorkflowTemplate, stageId: string): string | null {
  const def = template.stages.find((s) => s.id === stageId);
  // A placeholder does nothing and an assessment discusses instead, so neither can fail (only
  // their approval can be rejected).
  if (!def || def.kind === 'agent' || def.kind === 'placeholder' || def.kind === 'assess') {
    return null;
  }
  return rollbackTarget(template, stageId, 'fail');
}

/**
 * Where a merge stage goes when merging the target branch's latest code conflicts: its
 * `failTarget`, whose agent merges the target branch again and resolves the conflicts (rounds
 * count toward max_loops like any rollback). Only an agent stage can change files; for anything
 * else null: the Run ends as failed, and a Run from an issue is redone on the latest target
 * branch, where the conflicts are gone.
 */
export function conflictTarget(template: WorkflowTemplate, stageId: string): string | null {
  if (template.stages.find((s) => s.id === stageId)?.kind !== 'merge') return null;
  const target = failTarget(template, stageId);
  const def = template.stages.find((s) => s.id === target);
  return def?.kind === 'agent' ? def.id : null;
}
