import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { type Context, Hono, type MiddlewareHandler } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import type { CliChecks } from '../adapters/detect.js';
import type { AgentTrials } from '../adapters/trial.js';
import type { LocalBacklog } from '../backlog/local.js';
import { RepoSourceInputSchema, SourceEditConflict, SourceEditInvalid } from '../config/edit.js';
import {
  type AgentChange,
  AgentEditConflict,
  AgentEditInvalid,
  AgentInputSchema,
  AgentInUseError,
  AgentNotFound,
  type AgentSaveResult,
  NewAgentInputSchema,
} from '../config/edit-agents.js';
import {
  containerImageProblem,
  hostTokenEnvNames,
  type LowDisk,
  PROPOSAL_SIZES,
  RAW_LOG_KEEP_DAYS,
  REPO_SERVE_DEFAULTS,
  REPO_SERVE_TIMEOUT_SECONDS,
  REQUIREMENT_ITEMS_MAX,
  REQUIREMENT_TEXT_MAX,
  REQUIREMENT_TITLE_MAX,
  RISKS,
  redoDueAt,
  repoEnvNameProblem,
  repoEnvValueProblem,
  repoFilePathProblem,
  requirementSource,
  runRawLogsExpired,
  SCOUT_GOAL_MAX,
  serveReadyPathValid,
  serveReadyTimeoutValid,
  sourcePollMinutes,
  TARGET_CI_EVENT,
  TARGET_REPAIR_STATE_EVENTS,
  targetBranchHealth,
  targetCiOf,
  targetCiPlatform,
  targetRepairOf,
} from '../config/flow.js';
import type { HomePaths, LoadedConfig } from '../config/load.js';
import {
  deleteRepoEnv,
  deleteRepoFiles,
  type RepoEnv,
  type RepoFiles,
  readRepoEnv,
  readRepoFiles,
  repoFileContentProblem,
  repoFilesProblem,
  repoSecretValues,
  saveRepoFiles,
  writeRepoEnv,
} from '../config/repo-env.js';
import type {
  GiteaRepoConfig,
  GitHubRepoConfig,
  GitLabRepoConfig,
  MasterConfig,
  ProposalSourceConfig,
} from '../config/schema.js';
import type { ConfigStatus } from '../config/watch.js';
import {
  type Engine,
  InvalidInputError,
  InvalidStateError,
  readAttemptEvents,
} from '../engine/engine.js';
import { availability, globalTimeRecordsOf, storedRunTimes } from '../engine/times.js';
import type { IssueBridge } from '../github/bridge.js';
import { join as joinList, t } from '../i18n.js';
import { type ExecFile, systemNoticeSupported } from '../notify/system.js';
import { sendTestNotice } from '../notify/test-notice.js';
import type { WebhookNotifier } from '../notify/webhook.js';
import { ConflictError, NotFoundError, type Store } from '../store/store.js';
import {
  type EventRow,
  ITERATION_STATUSES,
  type Iteration,
  PROPOSAL_CATEGORIES,
  PROPOSAL_STATUSES,
  type Repo,
  type RepoContainer,
  type RepoServe,
  type RunStatus,
} from '../store/types.js';
import type { Upgrader } from '../upgrade/upgrader.js';
import { errorMessage, StoppableWork } from '../util.js';
import type { RepoTrials } from '../verify/trial.js';
import {
  DETECT_READ_FILES,
  detectContainerImage,
  detectProjectCommands,
  IMAGE_READ_FILES,
} from '../workspace/detect.js';
import {
  branchExists,
  type CommittedPathConflict,
  type CommittedRoot,
  cloneRepo,
  cloneUrlAllowed,
  committedConflictText,
  committedFileContents,
  committedPathConflict,
  committedRootFiles,
  currentBranch,
  GitError,
  initEmptyRepo,
  isGitRepo,
  listRemotes,
  validBranchName,
} from '../workspace/git.js';
import { acceptanceResults } from './acceptance.js';
import { agentSummaries } from './agents.js';
import {
  ApiTokenCache,
  apiTokenFile,
  clientAddress,
  hasForwardingHeaders,
  isLocalRequest,
  isLoopbackAddress,
  isLoopbackHost,
  isLoopbackListen,
  type LoginLimiter,
  type RequestOrigin,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  type Sessions,
  tokensMatch,
} from './auth.js';
import { isCostUnknown } from './cost.js';
import { diffView, runDiffRange } from './diff.js';
import { iterationView } from './iterations.js';
import { proposalSettings, proposalView } from './proposals.js';
import { stageServices } from './services.js';
import { mountDashboard } from './static.js';
import { collectStats, STATS_RANGES } from './stats.js';
import type {
  AccessView,
  AgentInUse,
  AgentOutageView,
  AgentRejected,
  AgentSaved,
  AgentSummary,
  AgentTrialResult,
  AvailabilityView,
  BacklogStatus,
  CliInfo,
  ConfigView,
  DiskView,
  GitHubStatus,
  HealthBrief,
  HealthView,
  IterationView,
  KeepAwakeView,
  KeptWorkspace,
  LiveAgentEvent,
  LiveNotice,
  LoginLocked,
  LoginReason,
  LoginRequired,
  NotifyTestResult,
  ProposalAccepted,
  ProposalRestarted,
  ProposalView,
  ProposalWritten,
  RawLogMissing,
  RepoDetection,
  RepoEnvRejected,
  RepoEnvVarProblem,
  RepoFilesInput,
  RepoGitRemote,
  RepoHostSettings,
  RepoInputSource,
  RepoPatchInput,
  RepoServeInput,
  RepoSourceInput,
  RepoSourceRejected,
  RepoSourceSettings,
  RepoSourceView,
  RepoTrial,
  RepoTrialInput,
  RepoView,
  RunDetail,
  RunSummary,
  SessionView,
  StatsView,
  TokenRotated,
  UpgradeStatus,
} from './types.js';
import { keptWorkspaces } from './workspaces.js';

export interface ApiDeps {
  store: Store;
  engine: Engine;
  /** GitHub Issues as the backlog (github.repos). */
  issues: IssueBridge;
  /** GitLab Issues as the backlog (gitlab.repos). */
  gitlabIssues: IssueBridge;
  /** Gitea Issues as the backlog (gitea.repos). */
  giteaIssues: IssueBridge;
  /** The local backlog of the repos on no code host (backlog.repos). */
  backlog: LocalBacklog;
  /** The Master upgrading itself. */
  upgrader: Upgrader;
  /** Trial runs of the repos' setup and verify commands. */
  trials: RepoTrials;
  /** The Master's home, e.g. for the files of the repos' environment variables. */
  paths: HomePaths;
  /** Commit of the running Master's install directory. */
  version: string | null;
  config: () => LoadedConfig;
  /** Built dashboard to serve at `/`; see `defaultWebDir()`. */
  webDir?: string;
  /** Reload status of the configuration; omitted = loaded once at startup. */
  configStatus?: () => ConfigStatus;
  /** Platform the Master runs on, for whether it sends system notifications (tests change it). */
  platform?: NodeJS.Platform;
  /** The Master's webhook notifications, which also send the test notification. */
  webhook: WebhookNotifier;
  /** Runs the test notification's system notification command (tests replace it). */
  execFile?: ExecFile;
  /** The clock, in epoch milliseconds, e.g. for whether raw logs are past retention. */
  now?: () => number;
  /**
   * A repo was registered, changed (e.g. its target branch) or deleted: read the templates the
   * repos keep again (`RepoWorkflows.refresh`; never rejects). Answered once it is done.
   */
  reposChanged?: () => Promise<void>;
  /**
   * The CLIs the Master has an adapter for, with what the checks on this machine found of them
   * (`CliChecks`): `list` them, `refresh` to check again; omitted = none told.
   */
  clis?: Pick<CliChecks, 'list' | 'refresh'>;
  /** Trial runs of the agents in agents.yaml, each a tiny task in an empty directory. */
  agentTrials: Pick<AgentTrials, 'run'>;
  /** Whether the Master keeps the machine from sleeping now, and why not (`KeepAwake.state`). */
  keepAwake: () => KeepAwakeView;
  /**
   * The disks the Master writes to, the room left on each and whether it is low, as the latest
   * look found them (`DiskWatch.disks`).
   */
  disks: () => DiskView[];
  /**
   * Writes where the repo named `repo` takes its requirements from into config.yaml and loads
   * the configuration again (`saveRepoSource`): throws a SourceEditInvalid or a
   * SourceEditConflict with the file left as it was.
   */
  saveRepoSource: (repo: string, input: RepoSourceInput) => void;
  /**
   * Makes the change to agents.yaml and loads the configuration again (`saveAgent`): throws an
   * AgentEditInvalid, AgentNotFound, AgentInUseError or AgentEditConflict with the file left as
   * it was.
   */
  saveAgent: (change: AgentChange) => AgentSaveResult;
  /**
   * The registrations cloning or making their repo (POST /api/repos with a source): stopping it
   * stops their clones and waits until what they made is removed. Omitted = never stopped.
   */
  newRepos?: StoppableWork;
  /** The sessions logins made, in memory: a restart logs everybody out. */
  sessions: Sessions;
  /** Wrong access tokens in a row by source address, each locking it out for longer. */
  loginLimiter: LoginLimiter;
  /**
   * The peer address of a request's connection; default `socketAddress`, what @hono/node-server
   * gives. Undefined = unknown: never taken for this machine.
   */
  remoteAddress?: (c: Context) => string | undefined;
  /**
   * Where the Master listens (`Master.listening`); null before it does, and omitted in tests:
   * then config.yaml's `listen` and `port` are told.
   */
  listening?: () => Listening | null;
}

/** Where the Master listens, as GET /api/access tells it. */
export interface Listening {
  /** The address: the CLI's `--listen`, else config.yaml's `listen`. */
  host: string;
  port: number;
  /** Beyond this machine, so that it made sure of the access token first (`remoteListen`). */
  remote: boolean;
}

/**
 * The peer address of a request's connection, as @hono/node-server gives it (`c.env.incoming`);
 * undefined when there is none, e.g. a request made in-process.
 */
export function socketAddress(c: Context): string | undefined {
  const env = c.env as SocketBindings & { server?: SocketBindings };
  const address = (env?.server ?? env)?.incoming?.socket?.remoteAddress;
  return typeof address === 'string' && address !== '' ? address : undefined;
}

interface SocketBindings {
  incoming?: { socket?: { remoteAddress?: unknown } };
}

/** Whether `path` is the API's: `/api` and below, the live stream included. */
function isApiPath(path: string): boolean {
  return path === '/api' || path.startsWith('/api/');
}

/**
 * The API's requests answered without a login: whether the Master answers, the login itself,
 * and replacing the token, which its handler allows from this machine only.
 */
function openToAll(method: string, path: string): boolean {
  if (path === '/api/health') return method === 'GET' || method === 'HEAD';
  if (path === '/api/session') return ['GET', 'HEAD', 'POST', 'DELETE'].includes(method);
  return path === '/api/session/rotate' && method === 'POST';
}

/** Who a request of the API is, as the login middleware found. */
interface Identity {
  /** From this machine itself (`isLocalRequest`): no login needed. */
  local: boolean;
  /** How it showed it knows the token: a session cookie, a bearer token; null = neither. */
  by: 'session' | 'bearer' | null;
}

/** The token of an `Authorization: Bearer <token>` header; null when there is none. */
function bearerToken(header: string | undefined): string | null {
  const match = header ? /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header) : null;
  return match?.[1] ?? null;
}

/** How often an open stream looks whether the session it was opened with has ended. */
const STREAM_LOGIN_CHECK_MS = 60_000;

/** The longest token POST /api/session reads; a valid one is far shorter. */
const LOGIN_TOKEN_MAX = 1024;

/** The body of POST /api/session. */
const LoginInput = z.strictObject({ token: z.string().max(LOGIN_TOKEN_MAX) });

/** The 400 of POST /api/session: fixed, so that nothing of what was sent comes back. */
const loginBodyInvalid = () =>
  t({
    zh: `请求体应为 {"token": "访问令牌"}，令牌是不超过 ${LOGIN_TOKEN_MAX} 个字符的字符串`,
    en: `The body should be {"token": "<access token>"}, a string of at most ${LOGIN_TOKEN_MAX} characters`,
  });

/** What the 401s say when the data directory holds no token yet: how to make one. */
const noTokenYet = () =>
  t({
    zh: '还没有访问令牌：请配置 config.yaml 的 listen，或在本机调用 POST /api/session/rotate 生成令牌',
    en: 'There is no access token yet: set listen in config.yaml, or call POST /api/session/rotate on this machine to make one',
  });

const loginNeeded = () =>
  t({
    zh: '需要登录：在看板输入访问令牌，或在请求里带上 Authorization: Bearer <令牌>',
    en: 'Log in first: enter the access token on the dashboard, or send Authorization: Bearer <token>',
  });

const tokenWrong = () => t({ zh: '访问令牌不对', en: 'The access token is wrong' });

function loginLockedText(retryAfterMs: number): string {
  const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
  return t({
    zh: `访问令牌输错太多次，请 ${seconds} 秒后再试`,
    en: `Too many wrong access tokens; try again in ${seconds} ${seconds === 1 ? 'second' : 'seconds'}`,
  });
}

const rotateLocalOnly = () =>
  t({
    zh: '只能在 Master 所在的机器上换访问令牌：从回环地址直接访问，不经过代理',
    en: "The access token can only be replaced on the Master's own machine: from a loopback address, through no proxy",
  });

function noBranch(branch: string): string {
  return t({ zh: `分支 ${branch} 不存在`, en: `Branch ${branch} does not exist` });
}

/** GET /api/availability's shorter window, a day; the longer one is a week of them. */
const AVAILABILITY_DAY_MS = 24 * 60 * 60_000;

const urlUnsupported = () =>
  t({
    zh: '只支持 https://、ssh://、user@host:path 形式的地址和本机的绝对路径',
    en: 'only https://, ssh:// and user@host:path addresses and absolute paths on this machine are supported',
  });

const RepoInputSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('clone'),
    url: z.string().trim().refine(cloneUrlAllowed, { error: urlUnsupported }),
  }),
  z.strictObject({ kind: z.literal('init') }),
]) satisfies z.ZodType<RepoInputSource>;

const serveTimeoutInvalid = () => {
  const { min, max } = REPO_SERVE_TIMEOUT_SECONDS;
  return t({
    zh: `就绪超时必须是 ${min} 到 ${max} 之间的整数（秒）`,
    en: `the ready timeout must be a whole number of seconds from ${min} to ${max}`,
  });
};

/** A repo's service; what is left out takes the defaults of the repos table. */
const RepoServeSchema = z.strictObject({
  command: z
    .string()
    .trim()
    .min(1, { error: () => t({ zh: '启动命令不能为空', en: 'the start command is empty' }) }),
  readyPath: z
    .string()
    .refine(serveReadyPathValid, {
      error: () => t({ zh: '就绪路径必须以 / 开头', en: 'the ready path must start with /' }),
    })
    .default(REPO_SERVE_DEFAULTS.readyPath),
  readyTimeoutSeconds: z
    .number({ error: serveTimeoutInvalid })
    .refine(serveReadyTimeoutValid, { error: serveTimeoutInvalid })
    .default(REPO_SERVE_DEFAULTS.readyTimeoutSeconds),
}) satisfies z.ZodType<RepoServe, RepoServeInput>;

/** The container image a repo's commands run in; `containerImageProblem` says what is wrong. */
const RepoContainerSchema = z.strictObject({
  image: z
    .string()
    .trim()
    .superRefine((image, ctx) => {
      const problem = containerImageProblem(image);
      if (problem !== null) ctx.addIssue({ code: 'custom', message: problem });
    }),
}) satisfies z.ZodType<RepoContainer>;

/** A repo's related repos, each by id or name; `relatedRepoIds` turns them into ids. */
const RelatedReposSchema = z.array(
  z
    .string()
    .trim()
    .min(1, {
      error: () => t({ zh: '相关仓库不能为空', en: 'a related repo is empty' }),
    }),
);

/**
 * The ids of the repos `related` names, by id or name, in the order given and each once. 400,
 * naming them, when some are not registered or are the repo itself: `self` is the repo PATCH
 * changes, or for POST only the name the new repo registers with (it has no id yet).
 */
function relatedRepoIds(
  store: Store,
  related: readonly string[],
  self: { id?: string; name: string },
): string[] {
  const ids: string[] = [];
  const unknown: string[] = [];
  let isSelf = false;
  for (const item of related) {
    const repo = item === self.name ? undefined : store.findRepo(item);
    if (item === self.name || (self.id !== undefined && repo?.id === self.id)) isSelf = true;
    else if (!repo) {
      if (!unknown.includes(item)) unknown.push(item);
    } else if (!ids.includes(repo.id)) ids.push(repo.id);
  }
  const problems: string[] = [];
  if (unknown.length > 0) {
    problems.push(
      t({
        zh: `相关仓库 ${joinList(unknown)} 没有登记`,
        en:
          unknown.length === 1
            ? `The related repo ${joinList(unknown)} is not registered`
            : `The related repos ${joinList(unknown)} are not registered`,
      }),
    );
  }
  if (isSelf) {
    problems.push(
      t({
        zh: `仓库 ${self.name} 不能是它自己的相关仓库`,
        en: `Repo ${self.name} cannot be its own related repo`,
      }),
    );
  }
  if (problems.length > 0) throw new InvalidInputError(joinProblems(problems));
  return ids;
}

const RepoInput = z.strictObject({
  name: z.string().regex(/^[\w.-]+$/, {
    error: () =>
      t({
        zh: '名称只能包含字母、数字、. _ -',
        en: 'a name may only contain letters, digits, . _ -',
      }),
  }),
  path: z.string().min(1),
  targetBranch: z.string().min(1).optional(),
  verifyCommands: z.array(z.string()).default([]),
  setupCommands: z.array(z.string()).default([]),
  serve: RepoServeSchema.nullable().optional(),
  container: RepoContainerSchema.nullable().optional(),
  related: RelatedReposSchema.optional(),
  source: RepoInputSourceSchema.optional(),
});

function nameTaken(name: string): ConflictError {
  return new ConflictError(
    t({ zh: `仓库名 ${name} 已存在`, en: `A repo named ${name} already exists` }),
  );
}

/**
 * Whether a repo can be cloned or made at `path`: it is missing, an empty directory, or
 * `taken` (anything else there).
 */
function newRepoPathState(path: string): 'missing' | 'empty' | 'taken' {
  if (!existsSync(path)) return 'missing';
  try {
    return statSync(path).isDirectory() && readdirSync(path).length === 0 ? 'empty' : 'taken';
  } catch {
    return 'taken';
  }
}

/**
 * Undo what was made at `path` for a registration that failed: `created` is the first directory
 * made for it (`path` or a missing parent), removed with all in it; undefined = `path` was an
 * empty directory already, which is emptied again and stays. Best effort.
 */
function removeNewRepo(path: string, created: string | undefined): void {
  try {
    if (created !== undefined) {
      rmSync(created, { recursive: true, force: true });
      return;
    }
    for (const entry of readdirSync(path))
      rmSync(join(path, entry), { recursive: true, force: true });
  } catch {
    // Nothing more to do: the error the registration failed with is what the human needs.
  }
}

const RepoPatch = z.strictObject({
  targetBranch: z.string().min(1).optional(),
  verifyCommands: z.array(z.string()).optional(),
  setupCommands: z.array(z.string()).optional(),
  serve: RepoServeSchema.nullable().optional(),
  container: RepoContainerSchema.nullable().optional(),
  related: RelatedReposSchema.optional(),
}) satisfies z.ZodType<unknown, RepoPatchInput>;

/**
 * Commands and a service to try instead of the registered ones; nothing is saved. The service is
 * checked as PATCH checks it; null tries none.
 */
const RepoTrialBody = z.strictObject({
  setupCommands: z.array(z.string()).optional(),
  verifyCommands: z.array(z.string()).optional(),
  serve: RepoServeSchema.nullable().optional(),
}) satisfies z.ZodType<unknown, RepoTrialInput>;

/**
 * The repo's variables as a whole, as an object; what is wrong with each variable is
 * `repoEnvBodyProblems`'s to say.
 */
const RepoEnvBody = z.strictObject({
  env: z.record(z.string(), z.unknown(), {
    error: () =>
      t({
        zh: '应为变量名到值的对象',
        en: 'should be an object of variable names to values',
      }),
  }),
});

/**
 * What is wrong with each variable of a body of PUT /api/repos/:id/env, by name: a name that is
 * not valid or is reserved, the token variables config.yaml names (`tokenVars`:
 * `hostTokenEnvNames`) included, a value that is not a string without \0 to set nor null to
 * keep. Read from the body's own keys, since a zod record drops `__proto__`. Names the
 * variables, never a value.
 */
function repoEnvBodyProblems(body: unknown, tokenVars: readonly string[]): RepoEnvVarProblem[] {
  if (!isPlainObject(body) || !isPlainObject(body.env)) return [];
  const problems: RepoEnvVarProblem[] = [];
  for (const [name, value] of Object.entries(body.env)) {
    const problem =
      repoEnvNameProblem(name, tokenVars) ??
      (value === null
        ? null
        : typeof value === 'string'
          ? repoEnvValueProblem(name, value)
          : t({
              zh: `变量 ${name} 的值应为字符串，或者 null（保留原值）`,
              en: `The value of ${name} should be a string, or null to keep the one it has`,
            }));
    if (problem) problems.push({ name, problem });
  }
  return problems;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Some of the repo's secret files: valid paths (`repoFilePathProblem`), each a content to set
 * (a string without \0 up to the size limit) or null to delete it. The problems name the paths,
 * never a content.
 */
const RepoFilesBody = z.strictObject({
  files: z
    .record(z.string(), z.unknown(), {
      error: () =>
        t({
          zh: '应为路径到文件内容的对象',
          en: 'should be an object of paths to file contents',
        }),
    })
    .superRefine((files, ctx) => {
      for (const [path, content] of Object.entries(files)) {
        const problem =
          repoFilePathProblem(path) ??
          (content === null
            ? null
            : typeof content === 'string'
              ? repoFileContentProblem(path, content)
              : t({
                  zh: `私密文件 ${JSON.stringify(path)} 的内容应为字符串，或者 null（删除这个文件）`,
                  en: `The content of the secret file ${JSON.stringify(path)} should be a string, or null to delete the file`,
                }));
        if (problem) ctx.addIssue({ code: 'custom', message: problem });
      }
    })
    .transform((files) => files as Record<string, string | null>),
}) satisfies z.ZodType<RepoFilesInput>;

const CommentInput = z.strictObject({ comment: z.string().optional() });
/** Most proposals one request returns. */
const PROPOSALS_MAX = 500;
const ProposalsQuery = z.strictObject({
  repo: z.string().min(1).optional(),
  status: z.enum(PROPOSAL_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(PROPOSALS_MAX).optional(),
});
const tooLong = (max: number) => () =>
  t({ zh: `最多 ${max} 个字`, en: `at most ${max} characters` });
const titleNeeded = () => t({ zh: '需求的标题不能为空', en: 'A requirement needs a title' });
const whatNeeded = () => t({ zh: '需求要写清楚要做什么', en: 'A requirement needs what to do' });
const requirementText = () =>
  z
    .string()
    .trim()
    .max(REQUIREMENT_TEXT_MAX, { error: tooLong(REQUIREMENT_TEXT_MAX) });
const WriteProposalInput = z.strictObject({
  repo: z.string().trim().min(1),
  title: z
    .string({ error: titleNeeded })
    .trim()
    .min(1, { error: titleNeeded })
    .max(REQUIREMENT_TITLE_MAX, { error: tooLong(REQUIREMENT_TITLE_MAX) }),
  what: z
    .string({ error: whatNeeded })
    .trim()
    .min(1, { error: whatNeeded })
    .max(REQUIREMENT_TEXT_MAX, { error: tooLong(REQUIREMENT_TEXT_MAX) }),
  why: requirementText().optional(),
  evidence: z.array(requirementText()).max(REQUIREMENT_ITEMS_MAX).optional(),
  acceptance: z.array(requirementText()).max(REQUIREMENT_ITEMS_MAX).optional(),
  category: z.enum(PROPOSAL_CATEGORIES).optional(),
  size: z.enum(PROPOSAL_SIZES).optional(),
  risk: z.enum(RISKS).optional(),
  start: z.boolean().optional(),
});
const nothingToEdit = () =>
  t({
    zh: '至少要改一项：title、what、why、evidence、acceptance、category、size、risk',
    en: 'Change at least one of title, what, why, evidence, acceptance, category, size, risk',
  });
/**
 * An edit of a pending proposal (PATCH /api/proposals/:id): the fields of a requirement a human
 * writes, each optional and checked by the same rules (a title or what to do given must not be
 * blank), at least one of them.
 */
const EditProposalInput = WriteProposalInput.omit({ repo: true, start: true })
  .partial()
  .refine((edit) => Object.values(edit).some((v) => v !== undefined), { error: nothingToEdit });
const goalBlank = () =>
  t({
    zh: '侦察的方向不能是空白；不想给方向就不传 goal',
    en: "A scout's direction cannot be blank; leave goal out to give none",
  });
/**
 * A scout by hand; `goal`: a direction from the human on the dashboard, one sentence the scout
 * plans its iteration around. It comes from the person at this machine, so no trust check of the
 * code host applies to it.
 */
const ScoutInput = z.strictObject({
  repo: z.string().min(1),
  goal: z
    .string()
    .trim()
    .min(1, { error: goalBlank })
    .max(SCOUT_GOAL_MAX, { error: tooLong(SCOUT_GOAL_MAX) })
    .optional(),
});
const reasonNeeded = () =>
  t({ zh: '拒绝提案时必须填写理由', en: 'Rejecting a proposal needs a reason' });
const RejectProposalInput = z.strictObject({
  reason: z.string({ error: reasonNeeded }).trim().min(1, { error: reasonNeeded }),
});
/** Most iterations one request returns. */
const ITERATIONS_MAX = 500;
const IterationsQuery = z.strictObject({
  repo: z.string().min(1).optional(),
  /** One status, or several separated by commas: `pending,active,blocked` for those not over. */
  status: z
    .string()
    .transform((s) => s.split(','))
    .pipe(z.array(z.enum(ITERATION_STATUSES)))
    .optional(),
  limit: z.coerce.number().int().min(1).max(ITERATIONS_MAX).optional(),
});
const iterationReasonNeeded = () =>
  t({ zh: '拒绝迭代时必须填写理由', en: 'Rejecting an iteration needs a reason' });
const RejectIterationInput = z.strictObject({
  reason: z
    .string({ error: iterationReasonNeeded })
    .trim()
    .min(1, { error: iterationReasonNeeded }),
});
const WorkingInput = z.strictObject({ on: z.boolean() });
const StatsQuery = z.strictObject({
  range: z.enum(STATS_RANGES).default('7d'),
  repo: z.string().min(1).optional(),
});
/** Most global events one request returns. */
const GLOBAL_EVENTS_MAX = 500;
const GlobalEventsQuery = z.strictObject({
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(GLOBAL_EVENTS_MAX).default(200),
});
const RetryInput = z.strictObject({
  agentId: z.string().optional(),
  note: z.string().optional(),
  budgetUsd: z.number().positive().optional(),
});

/** The issues of a failed validation one by one, "path: message"; `whole` when there is no path. */
function issueLines(error: z.ZodError, whole: string): string[] {
  return error.issues.map((i) => `${i.path.join('.') || whole}: ${i.message}`);
}

const joinProblems = (problems: readonly string[]) => problems.join(t({ zh: '；', en: '; ' }));

/**
 * A Host header (or a URL's host): a name or an IPv4 address, or an IPv6 address in brackets, and
 * maybe a port. Nothing with user info, a path, a query or white space.
 */
const HOST_HEADER = /^(\[[0-9A-Fa-f:.]+\]|[^\s:/?#@[\]\\]+)(?::\d*)?$/;

/**
 * Whether a Host header (or a URL's host) names this machine's loopback: 127.0.0.1, localhost or
 * [::1], any port, any case. Anything else, an address with user info or a path included, is not.
 */
export function isLoopbackHostHeader(host: string): boolean {
  const m = HOST_HEADER.exec(host);
  return m !== null && isLoopbackHost(m[1] as string);
}

/**
 * Whether an Origin header is a page served from this machine's loopback over http: the
 * dashboard from the Master, or from its dev server. Any port: a process on this machine can reach
 * the API directly anyway, and the Master's port is configurable. `null` (sandboxed frames, files)
 * is not.
 */
export function isLoopbackOrigin(origin: string): boolean {
  const m = /^http:\/\/(.+)$/i.exec(origin);
  return m !== null && isLoopbackHostHeader(m[1] as string);
}

/**
 * Whether an Origin header is the address the request itself names in its Host: the dashboard
 * opened from elsewhere than this machine, directly or through a proxy that passes the Host on.
 * The scheme is not compared: behind a TLS proxy the page is https while the request reaching the
 * Master is http, and one host and port serve one of them only.
 */
export function isSameOrigin(origin: string, host: string): boolean {
  if (!HOST_HEADER.test(host)) return false;
  try {
    const page = new URL(origin);
    if (page.origin !== origin || (page.protocol !== 'http:' && page.protocol !== 'https:')) {
      return false;
    }
    return new URL(`${page.protocol}//${host}`).host === page.host;
  } catch {
    return false;
  }
}

const WRITE_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Whether a Content-Type header says JSON, whatever its parameters (charset and the like). */
function isJsonType(contentType: string | undefined): boolean {
  return contentType?.split(';')[0]?.trim().toLowerCase() === 'application/json';
}

/**
 * The checks every request goes through before any route, the login included: what a web page in
 * a browser could send that the API must not take. A request from this machine needs no login,
 * and listening on 127.0.0.1 alone does not keep out the pages the user opens on it:
 * - a request straight from this machine (a loopback peer, no proxy's headers) must name the
 *   loopback in its Host, so that a page whose own domain was rebound to 127.0.0.1 (DNS
 *   rebinding) reaches nothing, not even the login (403). Requests from elsewhere, and through a
 *   proxy, name the Master as they reached it, and need a login instead;
 * - a write (POST, PUT, PATCH, DELETE) carrying an Origin must come from a loopback page (the
 *   dashboard from the Master or its dev server) or from the address the request names (the
 *   dashboard opened from elsewhere), so that another site cannot send one cross-site (403);
 *   without an Origin (curl, scripts) it passes;
 * - a write with a body must say it is JSON, so that a form or a text/plain request, which
 *   browsers send cross-site without asking first, is never read as one (415).
 */
function pageChecks(remoteAddress: (c: Context) => string | undefined): MiddlewareHandler {
  return async (c, next) => {
    const host = c.req.header('host') ?? new URL(c.req.url).host;
    const straightFromHere =
      isLoopbackAddress(remoteAddress(c)) && !hasForwardingHeaders(c.req.raw.headers);
    if (straightFromHere && !isLoopbackHostHeader(host)) {
      return c.json(
        {
          error: t({
            zh: `拒绝请求：Host 头 ${host} 不是本机地址，从本机直接访问时只接受 127.0.0.1、localhost 或 [::1]`,
            en: `Request refused: the Host header ${host} is not this machine; straight from this machine, only 127.0.0.1, localhost or [::1] are accepted`,
          }),
        },
        403,
      );
    }
    if (!WRITE_METHODS.has(c.req.method)) return next();
    const origin = c.req.header('origin');
    if (origin !== undefined && !isLoopbackOrigin(origin) && !isSameOrigin(origin, host)) {
      return c.json(
        {
          error: t({
            zh: `拒绝跨站请求：来源 ${origin} 不是本机的页面，也不是 Master 的看板`,
            en: `Cross-site request refused: the origin ${origin} is neither a page on this machine nor the Master's dashboard`,
          }),
        },
        403,
      );
    }
    // Read through the request, which keeps the body for the route. Real HTTP requests other than
    // GET and HEAD always have a body stream, empty or not, so whether there is a body is told by
    // its bytes.
    if (!isJsonType(c.req.header('content-type')) && (await c.req.arrayBuffer()).byteLength > 0) {
      return c.json(
        {
          error: t({
            zh: '请求体要用 JSON：Content-Type 必须是 application/json',
            en: 'The request body must be JSON: Content-Type must be application/json',
          }),
        },
        415,
      );
    }
    return next();
  };
}

/** A request's JSON body; an empty object when it has none or it is not JSON. */
async function rawBody(c: { req: { json: () => Promise<unknown> } }): Promise<unknown> {
  try {
    return (await c.req.json()) ?? {};
  } catch {
    return {};
  }
}

async function body<T>(
  c: { req: { json: () => Promise<unknown> } },
  schema: z.ZodType<T>,
): Promise<T> {
  const parsed = schema.safeParse(await rawBody(c));
  if (!parsed.success) {
    throw new InvalidInputError(joinProblems(issueLines(parsed.error, '(body)')));
  }
  return parsed.data;
}

/** A request's query string, validated; 400 when invalid. */
function query<T>(c: { req: { query: () => Record<string, string> } }, schema: z.ZodType<T>): T {
  const parsed = schema.safeParse(c.req.query());
  if (!parsed.success) {
    throw new InvalidInputError(joinProblems(issueLines(parsed.error, '(query)')));
  }
  return parsed.data;
}

/** The 400 of POST /api/agents and PUT /api/agents/:id, with its problems one by one. */
function agentRejected(problems: readonly string[]): AgentRejected {
  return {
    error: t({
      zh: `设置有问题，agents.yaml 没有改动：${joinProblems(problems)}`,
      en: `The settings have problems; agents.yaml was left as it was: ${joinProblems(problems)}`,
    }),
    problems: [...problems],
  };
}

/** The 400 of PUT /api/repos/:id/source, with its problems one by one. */
function sourceRejected(problems: readonly string[]): RepoSourceRejected {
  return {
    error: t({
      zh: `设置有问题，config.yaml 没有改动：${joinProblems(problems)}`,
      en: `The settings have problems; config.yaml was left as it was: ${joinProblems(problems)}`,
    }),
    problems: [...problems],
  };
}

/**
 * HTTP API of the Master. The dashboard uses these endpoints; so can scripts and tests.
 *
 * Before anything else, `pageChecks` turns away what a web page in a browser could send: a foreign
 * Host straight from this machine, a foreign Origin on a write, a body not JSON.
 *
 * A request from this machine itself (`isLocalRequest`: a loopback peer, a loopback Host, no
 * proxy's headers) needs no login. Any other request of the API needs the access token: a
 * session cookie a login (POST /api/session) set, or the token as `Authorization: Bearer`;
 * without either it gets a 401 with `login: true` and why (`reason`). Wrong tokens count against
 * the source address (`LoginLimiter`), which is locked out for longer after each (429). Open to
 * all are GET /api/health (only `{ ok }` without a login), the login and logout, and replacing the
 * token (POST /api/session/rotate), which answers this machine only; a wrong bearer token is no
 * login there rather than a failure, never a 401 or 429. GET /api/access tells where
 * the Master listens and where the token is kept, never the token. A live stream ends with the
 * login it was opened with (a logout, a new token, the session's end). The dashboard's files need
 * no login: it shows its login page when the API answers 401.
 */
export function createApi(deps: ApiDeps): Hono {
  const { store, engine, issues, gitlabIssues, giteaIssues, backlog, upgrader, version, config } =
    deps;
  const { configStatus, webDir, sessions, loginLimiter } = deps;
  const platform = deps.platform ?? process.platform;
  const now = deps.now ?? Date.now;
  const remoteAddress = deps.remoteAddress ?? socketAddress;
  const startedAt = new Date().toISOString();
  const status =
    configStatus ?? (() => ({ loadedAt: startedAt, reloadError: null, restartNeeded: [] }));
  const app = new Hono();

  app.onError((err, c) => {
    const status =
      err instanceof NotFoundError
        ? 404
        : err instanceof ConflictError || err instanceof InvalidStateError
          ? 409
          : err instanceof InvalidInputError
            ? 400
            : 500;
    return c.json({ error: err.message }, status);
  });

  // Before every route and the login, the health check, the stream and the dashboard's files
  // included.
  app.use('*', pageChecks(remoteAddress));

  // ---- login ---------------------------------------------------------------
  /** Who each request of the API is, as the middleware found, for the handlers to read. */
  const identities = new WeakMap<Request, Identity>();
  const identityOf = (c: Context): Identity =>
    identities.get(c.req.raw) ?? { local: false, by: null };

  const origin = (c: Context): RequestOrigin => ({
    remoteAddress: remoteAddress(c),
    hostname: new URL(c.req.url).hostname,
    headers: c.req.raw.headers,
  });

  /** The access token in the data directory, read again once its file changes. */
  const apiToken = new ApiTokenCache(deps.paths);

  /** Whether `given` is the access token in the data directory; never when there is none. */
  const tokenAccepted = (given: string): boolean => {
    const token = apiToken.current();
    return token !== null && tokensMatch(given, token);
  };

  /** The 401 of a request with no login (`login`), or a wrong token (`wrong_token`). */
  const loginRequired = (c: Context, given: 'login' | 'wrong_token') => {
    const reason: LoginReason = apiToken.current() === null ? 'no_token' : given;
    const error =
      reason === 'no_token' ? noTokenYet() : reason === 'login' ? loginNeeded() : tokenWrong();
    return c.json({ error, login: true, reason } satisfies LoginRequired, 401);
  };

  /** The 429 of a source address locked out after wrong tokens; null when it may try now. */
  const lockedOut = (c: Context, address: string) => {
    const retryAfterMs = loginLimiter.retryAfterMs(address);
    if (retryAfterMs <= 0) return null;
    return c.json(
      { error: loginLockedText(retryAfterMs), retryAfterMs } satisfies LoginLocked,
      429,
      {
        'Retry-After': String(Math.ceil(retryAfterMs / 1000)),
      },
    );
  };

  /**
   * A wrong token from `address`, at login or as a bearer token: counted against the address, and
   * recorded when it begins a streak or is the one a human is told of (`recordable`), with the
   * address and the count only, never what was given.
   */
  const loginFailed = (c: Context, address: string) => {
    store.tx(() => {
      const failures = loginLimiter.fail(address);
      if (loginLimiter.recordable(failures)) {
        store.event(null, 'api.login_failed', { address, failures });
      }
    });
    return loginRequired(c, 'wrong_token');
  };

  /**
   * Called when logins may have ended (a logout, a new token): each open stream looks whether
   * the login it was opened with still holds.
   */
  const loginEndWatchers = new Set<() => void>();
  const loginsMayHaveEnded = () => {
    for (const watcher of loginEndWatchers) watcher();
  };

  /**
   * Whether the login the request came with still holds, asked again later: its session has not
   * ended, its bearer token is still the access token. From this machine always.
   */
  const loginHolds = (c: Context): (() => boolean) => {
    const { local, by } = identityOf(c);
    if (local) return () => true;
    if (by === 'session') {
      const id = getCookie(c, SESSION_COOKIE);
      return () => sessions.valid(id);
    }
    const bearer = by === 'bearer' ? bearerToken(c.req.header('authorization')) : null;
    return () => bearer !== null && tokenAccepted(bearer);
  };

  /** The attributes of the session cookie; Secure when the browser reached us over https. */
  const sessionCookie = (c: Context, maxAge: number) => ({
    httpOnly: true,
    sameSite: 'Strict' as const,
    path: '/',
    maxAge,
    secure:
      new URL(c.req.url).protocol === 'https:' ||
      c.req.header('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase() === 'https',
  });

  app.use('*', async (c, next) => {
    // The dashboard's files: it shows its login page itself when the API answers 401.
    if (!isApiPath(c.req.path)) return next();
    const from = origin(c);
    const local = isLocalRequest(from);
    const open = openToAll(c.req.method, c.req.path);
    let by: Identity['by'] = sessions.valid(getCookie(c, SESSION_COOKIE)) ? 'session' : null;
    const bearer = local || by ? null : bearerToken(c.req.header('authorization'));
    if (bearer !== null && open) {
      // What is open to all answers whatever token comes with it: a wrong one is no login there
      // rather than a failure, never locked out, counted or recorded. So the health check always
      // answers, and a script still sending an old token to it gets no 401 or 429 and locks out
      // no one sharing its address. A guesser gains nothing by it: like a session id, which is
      // never counted either, a token of 43 base64url characters or more is not found by guessing.
      if (tokenAccepted(bearer)) by = 'bearer';
    } else if (bearer !== null) {
      const address = clientAddress(from);
      const locked = lockedOut(c, address);
      if (locked) return locked;
      if (!tokenAccepted(bearer)) return loginFailed(c, address);
      loginLimiter.succeed(address);
      by = 'bearer';
    }
    identities.set(c.req.raw, { local, by });
    if (local || by !== null || open) return next();
    return loginRequired(c, 'login');
  });

  // Whether this request needs no login, and whether it is logged in.
  app.get('/api/session', (c) => {
    const { local, by } = identityOf(c);
    return c.json({ local, loggedIn: by !== null } satisfies SessionView);
  });

  // The login: the access token for a session cookie. A source address that gave wrong tokens
  // waits longer after each before it may try again.
  app.post('/api/session', async (c) => {
    const address = clientAddress(origin(c));
    const locked = lockedOut(c, address);
    if (locked) return locked;
    const parsed = LoginInput.safeParse(await rawBody(c));
    if (!parsed.success) return c.json({ error: loginBodyInvalid() }, 400);
    if (!tokenAccepted(parsed.data.token)) return loginFailed(c, address);
    loginLimiter.succeed(address);
    // A login over an older one ends that one: one browser, one session.
    sessions.delete(getCookie(c, SESSION_COOKIE));
    const session = sessions.create();
    setCookie(c, SESSION_COOKIE, session.id, sessionCookie(c, SESSION_TTL_MS / 1000));
    return c.json({ ok: true });
  });

  // The logout: the session ends and the browser drops its cookie.
  app.delete('/api/session', (c) => {
    sessions.delete(getCookie(c, SESSION_COOKIE));
    loginsMayHaveEnded();
    setCookie(c, SESSION_COOKIE, '', sessionCookie(c, 0));
    return c.json({ ok: true });
  });

  // A new access token, from this machine only: the old one and every session end with it.
  app.post('/api/session/rotate', (c) => {
    if (!identityOf(c).local) return c.json({ error: rotateLocalOnly() }, 403);
    const { file } = apiToken.rotate();
    sessions.clear();
    loginsMayHaveEnded();
    return c.json({ ok: true, file } satisfies TokenRotated);
  });

  // Whether the dashboard can be opened from elsewhere, and where the token is kept: for the
  // Config page, which offers to replace the token on this machine. Never the token itself.
  app.get('/api/access', (c) => {
    const listening = deps.listening?.() ?? null;
    const configured = config().master;
    const listen = listening?.host ?? configured.listen;
    return c.json({
      listen,
      port: listening?.port ?? configured.port,
      remote: listening?.remote ?? !isLoopbackListen(listen),
      tokenRequired: true,
      tokenFile: apiTokenFile(deps.paths),
      tokenExists: apiToken.current() !== null,
      local: identityOf(c).local,
    } satisfies AccessView);
  });

  const health = (): HealthView => {
    const activeRuns = engine.activeRunIds;
    return {
      ok: true,
      activeRun: activeRuns[0] ?? null,
      activeRuns,
      working: store.working,
      // Only where the Master can send them: elsewhere the dashboard keeps sending its own.
      systemNotify: config().master.notify.system && systemNoticeSupported(platform),
      // Only whether there is one: the address and headers may carry tokens.
      webhookNotify: config().master.notify.webhook !== undefined,
      version,
      keepAwake: deps.keepAwake(),
      disks: deps.disks(),
    };
  };

  // Open to all, for the scripts that look whether the Master answers; what it runs only to this
  // machine and to those logged in.
  app.get('/api/health', (c) => {
    const { local, by } = identityOf(c);
    return c.json(local || by !== null ? health() : ({ ok: true } satisfies HealthBrief));
  });

  // A test notification through each channel the Master notifies by, so that a human can check
  // them right after changing config.yaml; answers once every channel has ended.
  app.post('/api/notify/test', async (c) => {
    const result = await sendTestNotice({
      config: config(),
      platform,
      webhook: deps.webhook,
      execFile: deps.execFile,
    });
    return c.json(result satisfies NotifyTestResult);
  });

  // The work switch.
  app.put('/api/working', async (c) => {
    const { on } = await body(c, WorkingInput);
    engine.setWorking(on);
    return c.json(health());
  });

  // ---- configuration (read-only; requirements sources are set on the repos) ----
  const configView = (): ConfigView => {
    const cfg = config();
    return {
      language: cfg.master.language,
      perRepo: cfg.master.concurrency.per_repo,
      maxRuns: cfg.master.concurrency.max_runs ?? null,
      agents: [...cfg.agents.values()],
      templates: [...cfg.templates.values()],
      errors: cfg.errors,
      warnings: cfg.warnings,
      dir: cfg.dir,
      configFile: cfg.configFile,
      agentsFile: cfg.agentsFile,
      agentEntries: cfg.agentEntries,
      clis: deps.clis?.list() ?? [],
      templateFiles: cfg.templateFiles,
      repoTemplates: [...cfg.repoTemplates.values()]
        .sort((a, b) => (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : 0))
        .map((r) => ({
          repo: r.repo,
          branch: r.branch,
          sha: r.sha,
          templates: [...r.templates.values()],
          files: r.files,
        })),
      repoSources: repoSourceViews(cfg.master),
      ...status(),
    };
  };

  app.get('/api/config', (c) => c.json(configView()));

  // Looks again whether each CLI is on this machine (after installing one, say), joining the check
  // going on; answers once it has ended. Never calls an agent's API.
  app.post('/api/clis/refresh', async (c) => {
    await deps.clis?.refresh();
    return c.json((deps.clis?.list() ?? []) satisfies CliInfo[]);
  });

  // Agents with what they did (executions, outcomes, cost, latest error) and whether each is out
  // of quota now, since when and until when.
  const agentList = () => agentSummaries(store, config(), (id) => engine.quotas.limit(id));
  app.get('/api/agents', (c) => c.json(agentList() satisfies AgentSummary[]));

  /**
   * Makes a change to agents.yaml (`saveAgent`), the other agents and the comments left as they
   * are, puts it in use at once and records `agents.changed`. Answers `status` with GET
   * /api/agents as it is then and what to know: `reloaded` false, with a warning, when the
   * configuration then failed to load and the one before stays in use, the file saved all the
   * same. 400 with the problems one by one, 404 for an
   * agent not in agents.yaml, 409 when templates or scouts use an agent to delete (listing them)
   * or the configuration does not load as it is; agents.yaml unchanged in all of them.
   */
  const changeAgent = (c: Context, change: AgentChange, status: 200 | 201) => {
    let result: AgentSaveResult;
    try {
      result = deps.saveAgent(change);
    } catch (err) {
      if (err instanceof AgentEditInvalid) return c.json(agentRejected(err.problems), 400);
      if (err instanceof AgentNotFound) return c.json({ error: err.message }, 404);
      if (err instanceof AgentInUseError) {
        return c.json({ error: err.message, uses: err.uses } satisfies AgentInUse, 409);
      }
      if (err instanceof AgentEditConflict) return c.json({ error: err.message }, 409);
      throw err;
    }
    // agents.yaml changed even when the reload failed (`reloaded` false, told in `warnings`).
    store.event(null, 'agents.changed', { agent: change.id, action: change.action });
    return c.json({ agents: agentList(), ...result } satisfies AgentSaved, status);
  };

  app.post('/api/agents', async (c) => {
    const parsed = NewAgentInputSchema.safeParse(await rawBody(c));
    if (!parsed.success) return c.json(agentRejected(issueLines(parsed.error, '(body)')), 400);
    const { id, ...input } = parsed.data;
    return changeAgent(c, { action: 'created', id, input }, 201);
  });

  app.put('/api/agents/:id', async (c) => {
    const parsed = AgentInputSchema.safeParse(await rawBody(c));
    if (!parsed.success) return c.json(agentRejected(issueLines(parsed.error, '(body)')), 400);
    return changeAgent(c, { action: 'updated', id: c.req.param('id'), input: parsed.data }, 200);
  });

  app.delete('/api/agents/:id', (c) =>
    changeAgent(c, { action: 'deleted', id: c.req.param('id') }, 200),
  );

  /**
   * Tries the agent once (`AgentTrials.run`): its CLI answers a tiny task in an empty temporary
   * directory, and the request is answered once it is over and the directory deleted, at most the
   * trial's timeout later. 200 with how it went, a failed trial too (`ok: false` and its `kind`);
   * 404 for an agent not in agents.yaml, 409 when it is disabled or invalid, being tried already,
   * or the Master is stopping. A human asks for it, as for a Run started by hand: no repo's
   * `daily_budget_usd` holds it back. What it cost is recorded in its `agent.trialed` event.
   */
  app.post('/api/agents/:id/trial', async (c) =>
    c.json((await deps.agentTrials.run(c.req.param('id'))) satisfies AgentTrialResult),
  );

  // The outages going on of the agents in agents.yaml (they could not reach their API), the
  // oldest first; an agent no longer there runs nothing that could end one.
  app.get('/api/outages', (c) => {
    const outages: AgentOutageView[] = [];
    for (const agentId of config().agents.keys()) {
      const outage = engine.outages.ongoing(agentId);
      if (!outage) continue;
      outages.push({
        agentId,
        since: outage.since,
        lastAt: outage.lastAt,
        lastError: outage.error,
        notified: outage.unreachableRecorded,
      });
    }
    outages.sort((a, b) => a.since.localeCompare(b.since) || a.agentId.localeCompare(b.agentId));
    return c.json(outages);
  });

  // ---- repos ---------------------------------------------------------------
  /**
   * Every repo's `repo.target_broken` and `repo.target_fixed`, the requirements to fix its
   * target branch filed and closed (`TARGET_REPAIR_STATE_EVENTS`), and its latest `repo.target_ci`:
   * read once per request, whatever the number of repos it shows.
   */
  const targetHealthEvents = (): EventRow[] => [
    ...TARGET_REPAIR_STATE_EVENTS.flatMap((type) => store.listEventsOfType(type, '')),
    ...store.latestGlobalEventsByRepo(TARGET_CI_EVENT),
  ];

  /**
   * A repo with the names of its environment variables and the paths of its secret files,
   * sorted, never their values or contents; whether its target branch is broken by itself now
   * (`targetBranchHealth` of its name, by `events`), and the requirement to fix it filed for this
   * time broken (`targetRepairOf`); how the CI of its target branch on its code host stands
   * (`targetCiOf`), for a repo whose CI the Master follows now (`targetCiPlatform`). The repo's
   * Runs and proposals are read only while it is broken, which a requirement is filed for.
   */
  const repoView = (repo: Repo, events = targetHealthEvents()): RepoView => {
    const targetHealth = targetBranchHealth(events, repo.name);
    const followsCi = targetCiPlatform(config().master, repo.name) !== null;
    return {
      ...repo,
      env: Object.keys(readRepoEnv(deps.paths, repo.id))
        .sort()
        .map((name) => ({ name, set: true })),
      files: Object.keys(readRepoFiles(deps.paths, repo.id))
        .sort()
        .map((path) => ({ path })),
      targetHealth,
      targetRepair:
        targetHealth.status === 'broken'
          ? targetRepairOf(
              events,
              repo.name,
              store.listRuns({ repoId: repo.id }).filter((r) => r.fixesTarget),
              store.listProposals({ repoId: repo.id }).filter((p) => p.targetRepair !== null),
            )
          : null,
      targetCi: followsCi ? targetCiOf(events, repo.name) : null,
    };
  };

  app.get('/api/repos', (c) => {
    const events = targetHealthEvents();
    return c.json(store.listRepos().map((repo) => repoView(repo, events)) satisfies RepoView[]);
  });

  // Names and paths of the registrations cloning or making their repo now: a second one with the
  // same name or path would clone in vain or into the same directory.
  const newReposPending = new Set<string>();
  const newRepos = deps.newRepos ?? new StoppableWork();

  /**
   * Registers (`register`) a repo first made at `path` by `source`: cloned (`targetBranch`
   * checked out, else the remote's default branch) or new (an empty first commit on
   * `targetBranch`, else main). Everything is checked before the disk is touched; when anything
   * fails afterwards, what was made goes. A clone stops when `signal` aborts (the Master
   * stopping), and what it cloned goes too.
   */
  const makeNewRepo = async (
    input: z.infer<typeof RepoInput>,
    path: string,
    source: RepoInputSource,
    register: (targetBranch: string) => Repo,
    signal: AbortSignal,
  ): Promise<Repo> => {
    if (store.findRepo(input.name)) throw nameTaken(input.name);
    const branch = input.targetBranch;
    if (branch !== undefined && !(await validBranchName(branch))) {
      throw new InvalidInputError(
        t({ zh: `${branch} 不是合法的分支名`, en: `${branch} is not a valid branch name` }),
      );
    }
    const state = newRepoPathState(path);
    if (state === 'taken') {
      throw new InvalidInputError(
        t({
          zh: `${path} 已经存在而且不是空目录；克隆或新建仓库要用一个不存在的路径或空目录`,
          en: `${path} already exists and is not an empty directory; cloning or making a repo needs a path that does not exist or an empty directory`,
        }),
      );
    }
    const keys = [`name:${input.name}`, `path:${path}`];
    if (keys.some((key) => newReposPending.has(key))) {
      throw new ConflictError(
        t({
          zh: `另一次登记正在用仓库名 ${input.name} 或路径 ${path} 克隆或新建仓库`,
          en: `Another registration is cloning or making a repo named ${input.name} or at ${path}`,
        }),
      );
    }
    for (const key of keys) newReposPending.add(key);
    let created: string | undefined;
    try {
      try {
        created = mkdirSync(path, { recursive: true });
      } catch (err) {
        throw new InvalidInputError(
          t({
            zh: `建不了目录 ${path}：${(err as Error).message}`,
            en: `Could not create the directory ${path}: ${(err as Error).message}`,
          }),
        );
      }
      let targetBranch: string;
      if (source.kind === 'clone') {
        const timeoutMs = config().master.defaults.command_timeout_minutes * 60_000;
        await cloneRepo(source.url, path, { branch, timeoutMs, signal });
        targetBranch = branch ?? (await currentBranch(path));
      } else {
        targetBranch = branch ?? 'main';
        await initEmptyRepo(path, targetBranch);
      }
      if (!(await branchExists(path, targetBranch))) {
        throw new InvalidInputError(noBranch(targetBranch));
      }
      // A registration without a source may have taken the name while this one cloned.
      if (store.findRepo(input.name)) throw nameTaken(input.name);
      return register(targetBranch);
    } catch (err) {
      removeNewRepo(path, state === 'missing' ? (created ?? path) : undefined);
      // Stopped with the Master: nothing wrong with what the human gave.
      if (err instanceof GitError && signal.aborted) throw new ConflictError(err.message);
      // git's failures here come from what the human gave: the address, the branch, the path.
      if (err instanceof GitError) throw new InvalidInputError(err.message);
      throw err;
    } finally {
      for (const key of keys) newReposPending.delete(key);
    }
  };

  // A repo already on this machine; or, with `source`, one the Master clones or makes first.
  app.post('/api/repos', async (c) => {
    const input = await body(c, RepoInput);
    const path = resolve(input.path);
    if (!isAbsolute(input.path)) {
      throw new InvalidInputError(
        t({ zh: 'path 必须是绝对路径', en: 'path must be an absolute path' }),
      );
    }
    const relatedOf = () => relatedRepoIds(store, input.related ?? [], { name: input.name });
    // Checked before anything is cloned or made, and again as the repo is saved: a related repo
    // may have been removed meanwhile.
    relatedOf();
    const register = (targetBranch: string): Repo =>
      store.createRepo({
        name: input.name,
        path,
        targetBranch,
        verifyCommands: input.verifyCommands,
        setupCommands: input.setupCommands,
        mergeMode: 'direct',
        serve: input.serve ?? null,
        container: input.container ?? null,
        related: relatedOf(),
      });
    let repo: Repo;
    if (input.source) {
      const source = input.source;
      repo = await newRepos.run((signal) => makeNewRepo(input, path, source, register, signal));
    } else {
      if (!existsSync(path) || !(await isGitRepo(path))) {
        throw new InvalidInputError(
          t({ zh: `${path} 不是 git 仓库`, en: `${path} is not a git repository` }),
        );
      }
      if (store.findRepo(input.name)) throw nameTaken(input.name);
      const targetBranch = input.targetBranch ?? (await currentBranch(path));
      if (!(await branchExists(path, targetBranch))) {
        throw new InvalidInputError(noBranch(targetBranch));
      }
      repo = register(targetBranch);
    }
    await deps.reposChanged?.();
    return c.json(repoView(repo) satisfies RepoView, 201);
  });

  app.patch('/api/repos/:id', async (c) => {
    const repo = store.getRepo(c.req.param('id'));
    const input = await body(c, RepoPatch);
    if (input.targetBranch && !(await branchExists(repo.path, input.targetBranch))) {
      throw new InvalidInputError(noBranch(input.targetBranch));
    }
    const { related, ...rest } = input;
    const updated = store.updateRepo(repo.id, {
      ...rest,
      ...(related !== undefined && { related: relatedRepoIds(store, related, repo) }),
    });
    await deps.reposChanged?.();
    return c.json(repoView(updated) satisfies RepoView);
  });

  // The repo's environment variables as a whole, kept in their own file under the home's
  // secrets/ (`writeRepoEnv`): a string sets a value, null keeps the one the variable has, a name
  // left out is deleted. 400 with the file untouched when a name is invalid or reserved (the
  // token variable config.yaml's `gitea.token_env` names too, which the dashboard's form does not
  // know), a value has \0 or null keeps a variable the repo does not have, saying which variables
  // (`RepoEnvRejected`). Answers the repo with the names only.
  app.put('/api/repos/:id/env', async (c) => {
    const repo = store.getRepo(c.req.param('id'));
    const raw = await rawBody(c);
    const parsed = RepoEnvBody.safeParse(raw);
    if (!parsed.success) {
      throw new InvalidInputError(joinProblems(issueLines(parsed.error, '(body)')));
    }
    const rejected = (error: string, variables: RepoEnvVarProblem[]) =>
      c.json({ error, variables } satisfies RepoEnvRejected, 400);
    const tokenVars = hostTokenEnvNames(config().master);
    const problems = repoEnvBodyProblems(raw, tokenVars);
    if (problems.length > 0) {
      return rejected(joinProblems(problems.map((p) => `env: ${p.problem}`)), problems);
    }
    const current = readRepoEnv(deps.paths, repo.id);
    const entries: [string, string][] = [];
    const missing: string[] = [];
    for (const [name, value] of Object.entries(parsed.data.env)) {
      if (typeof value === 'string') entries.push([name, value]);
      else if (Object.hasOwn(current, name)) entries.push([name, current[name] as string]);
      else missing.push(name);
    }
    if (missing.length > 0) {
      return rejected(
        t({
          zh: `仓库 ${repo.name} 没有变量 ${joinList(missing)}，没有原值可以保留（null 表示保留原值）；什么都没有改`,
          en: `Repo ${repo.name} has no ${missing.length === 1 ? 'variable' : 'variables'} ${joinList(missing)}, so there is no value to keep (null keeps the value a variable has); nothing was changed`,
        }),
        missing.map((name) => ({
          name,
          problem: t({
            zh: `仓库 ${repo.name} 没有变量 ${name}，没有原值可以保留（null 表示保留原值）`,
            en: `Repo ${repo.name} has no variable ${name}, so there is no value to keep (null keeps the value a variable has)`,
          }),
        })),
      );
    }
    // Built from entries: a name such as __proto__ stays a variable.
    const env: RepoEnv = Object.fromEntries(entries);
    writeRepoEnv(deps.paths, repo.id, env, tokenVars);
    return c.json(repoView(repo) satisfies RepoView);
  });

  // Sets or deletes some of the repo's secret files, kept in their own file under the home's
  // secrets/ (`saveRepoFiles`): a string sets or replaces the content of the file at that path,
  // null deletes it, a path left out stays as it is. Null for a path the repo has no file at is
  // let be, not an error: the file is not there either way, so deleting it twice (from two
  // tabs, a retry) changes nothing. 400 with nothing saved when a path or content is not valid,
  // two paths cannot be in one worktree (`repoFilePathsClash`), or a path to set is taken on the
  // repo's target branch: a committed file, a committed directory or a path under a committed
  // file (`committedPathConflict`), whose content the secret file would overwrite in the Runs'
  // worktrees. 409 when the target branch cannot be read. A file deleted also leaves the worktrees
  // of the repo's Runs (`Engine.removeDeletedRepoFiles`), whose next commit would have it now that
  // it is no longer kept out. Answers the repo with the paths only.
  app.put('/api/repos/:id/files', async (c) => {
    const repo = store.getRepo(c.req.param('id'));
    const input = await body(c, RepoFilesBody);
    const conflicts: string[] = [];
    for (const [path, content] of Object.entries(input.files)) {
      if (content === null) continue;
      let conflict: CommittedPathConflict | null;
      try {
        conflict = await committedPathConflict(repo.path, repo.targetBranch, path);
      } catch (err) {
        throw new InvalidStateError(
          t({
            zh: `读不到仓库 ${repo.name} 目标分支 ${repo.targetBranch} 上的文件，没法检查私密文件的路径；什么都没有改：${errorMessage(err)}`,
            en: `Could not read the files on the target branch ${repo.targetBranch} of repo ${repo.name} to check the secret files' paths; nothing was changed: ${errorMessage(err)}`,
          }),
        );
      }
      if (conflict) conflicts.push(committedConflictText(path, conflict));
    }
    if (conflicts.length > 0) {
      throw new InvalidInputError(
        t({
          zh: `仓库 ${repo.name} 的目标分支 ${repo.targetBranch} 上已经有以下路径，私密文件不能放在那里：${joinProblems(conflicts)}；什么都没有改`,
          en: `${conflicts.length === 1 ? 'This path is' : 'These paths are'} taken on the target branch ${repo.targetBranch} of repo ${repo.name}, so no secret file can go there: ${joinProblems(conflicts)}; nothing was changed`,
        }),
      );
    }
    // Read after the checks' awaits, so that what another request saved meanwhile stays. A Map:
    // a path such as __proto__ stays a path.
    const current = readRepoFiles(deps.paths, repo.id);
    const before = Object.keys(current);
    const files = new Map(Object.entries(current));
    for (const [path, content] of Object.entries(input.files)) {
      if (content === null) files.delete(path);
      else files.set(path, content);
    }
    const next: RepoFiles = Object.fromEntries(files);
    const problem = repoFilesProblem(next);
    if (problem) {
      throw new InvalidInputError(
        t({ zh: `${problem}；什么都没有改`, en: `${problem}; nothing was changed` }),
      );
    }
    saveRepoFiles(deps.paths, repo.id, next);
    // The files deleted leave the worktrees of the repo's Runs, which would commit them now.
    await deps.engine.removeDeletedRepoFiles(
      repo.id,
      before.filter((path) => !files.has(path)),
    );
    return c.json(repoView(repo) satisfies RepoView);
  });

  // Where the repo takes its requirements from: its entry under config.yaml's github.repos,
  // gitlab.repos, gitea.repos or backlog.repos (removed from the others), written by the Master
  // with the rest of the file and its comments left as they are, and put in use at once
  // (`saveRepoSource`); gitea.repos needs the gitea section's url, set by hand. Answers the new
  // GET /api/config; 400 with the problems one by one when the body or the settings it asks for
  // are wrong, 409 when the configuration does not load as it is; config.yaml unchanged in both.
  app.put('/api/repos/:id/source', async (c) => {
    const repo = store.getRepo(c.req.param('id'));
    const parsed = RepoSourceInputSchema.safeParse(await rawBody(c));
    if (!parsed.success) return c.json(sourceRejected(issueLines(parsed.error, '(body)')), 400);
    try {
      deps.saveRepoSource(repo.name, parsed.data);
    } catch (err) {
      if (err instanceof SourceEditInvalid) return c.json(sourceRejected(err.problems), 400);
      if (err instanceof SourceEditConflict) return c.json({ error: err.message }, 409);
      throw err;
    }
    return c.json(configView());
  });

  // Setup and verify commands suggested by the files at the root of the repo's target branch, as
  // committed, the variables its example env file lists, and the container image its
  // devcontainer.json or version files suggest, with why the files read gave none: a worktree's
  // uncommitted changes play no part.
  // Saves nothing.
  app.get('/api/repos/:id/detect', async (c) => {
    const repo = store.getRepo(c.req.param('id'));
    let root: CommittedRoot;
    let imageFiles: Record<string, string>;
    try {
      root = await committedRootFiles(repo.path, repo.targetBranch, DETECT_READ_FILES);
      // The same commit, even if the branch moved meanwhile.
      imageFiles = await committedFileContents(repo.path, root.commit, IMAGE_READ_FILES);
    } catch (err) {
      throw new InvalidStateError(
        t({
          zh: `读不到仓库 ${repo.name} 目标分支 ${repo.targetBranch} 上的文件：${errorMessage(err)}`,
          en: `Could not read the files on the target branch ${repo.targetBranch} of repo ${repo.name}: ${errorMessage(err)}`,
        }),
      );
    }
    return c.json({
      branch: repo.targetBranch,
      commit: root.commit,
      ...detectProjectCommands(root, hostTokenEnvNames(config().master)),
      ...detectContainerImage(imageFiles),
    } satisfies RepoDetection);
  });

  // The git remotes of the repo's clone, in `git remote`'s order, each with the URL it fetches
  // from without the user name, password or token in it: those a local backlog repo's `remote`
  // may name, which the source form offers and checks against. 409 when git cannot read them
  // (the directory gone, say). Saves nothing.
  app.get('/api/repos/:id/remotes', async (c) => {
    const repo = store.getRepo(c.req.param('id'));
    let remotes: RepoGitRemote[];
    try {
      remotes = await listRemotes(repo.path);
    } catch (err) {
      throw new InvalidStateError(
        t({
          zh: `读不到仓库 ${repo.name} 的 git 远端：${errorMessage(err)}`,
          en: `Could not read the git remotes of repo ${repo.name}: ${errorMessage(err)}`,
        }),
      );
    }
    return c.json(remotes satisfies RepoGitRemote[]);
  });

  // Runs the setup commands, then starts the service and stops it once it answers, then runs the
  // verify commands, on the commit the target branch is at, in a temporary worktree deleted
  // afterwards (`RepoTrials.start`): the body's commands and service, else the registered ones.
  // In the background: 202 at once, 409 while the repo is trying already.
  app.post('/api/repos/:id/trial', async (c) => {
    const repo = store.getRepo(c.req.param('id'));
    const input = await body(c, RepoTrialBody);
    return c.json(deps.trials.start(repo, input) satisfies RepoTrial, 202);
  });

  // The latest trial of the repo, under way or over; 404 when it has not been tried since the
  // Master started.
  app.get('/api/repos/:id/trial', (c) => {
    const repo = store.getRepo(c.req.param('id'));
    const trial = deps.trials.get(repo.id);
    if (!trial) {
      throw new NotFoundError(
        t({
          zh: `仓库 ${repo.name} 自 Master 启动以来还没有试运行过`,
          en: `Repo ${repo.name} has not been tried since the Master started`,
        }),
      );
    }
    return c.json(trial satisfies RepoTrial);
  });

  app.delete('/api/repos/:id', async (c) => {
    const repo = store.getRepo(c.req.param('id'));
    store.deleteRepo(repo.id);
    deps.trials.forget(repo.id);
    // Its variables and secret files go with it: secrets of a repo nobody can see or change any
    // more. Each is tried even when the other cannot be deleted.
    const failures: string[] = [];
    try {
      deleteRepoEnv(deps.paths, repo.id);
    } catch (err) {
      failures.push(
        t({
          zh: `删不掉它的环境变量文件：${errorMessage(err)}`,
          en: `the file of its environment variables could not be deleted: ${errorMessage(err)}`,
        }),
      );
    }
    try {
      deleteRepoFiles(deps.paths, repo.id);
    } catch (err) {
      failures.push(
        t({
          zh: `删不掉它的私密文件：${errorMessage(err)}`,
          en: `the file of its secret files could not be deleted: ${errorMessage(err)}`,
        }),
      );
    }
    await deps.reposChanged?.();
    if (failures.length > 0) {
      throw new Error(
        t({
          zh: `仓库 ${repo.name} 已经移除，但${joinProblems(failures)}`,
          en: `Repo ${repo.name} was removed, but ${joinProblems(failures)}`,
        }),
      );
    }
    return c.body(null, 204);
  });

  // ---- runs ----------------------------------------------------------------
  // There is no endpoint for creating a Run from an arbitrary goal: Runs come from requirements,
  // either GitHub or GitLab issues (IssueBridge) or proposals of the local backlog accepted on the
  // dashboard (POST /api/proposals/:id/accept), written by a human and started at once
  // (POST /api/proposals) or accepted by auto-accept (LocalBacklog); besides those, the Master
  // only creates the Runs that merge the code host's commits it could not merge itself.
  app.get('/api/runs', (c) => {
    const status = c.req.query('status') as RunStatus | undefined;
    const repo = c.req.query('repo');
    const repoId = repo ? store.getRepo(repo).id : undefined;
    const runs = store.listRuns({ status, repoId });
    // The disks' events read once for every queued Run, not once per Run and wait.
    const low = runs.some((run) => run.status === 'queued') ? engine.lowDisksNow() : [];
    return c.json(runs.map((run) => summarizeRun(store, engine, run, low)));
  });

  app.get('/api/runs/:id', async (c) => {
    const id = c.req.param('id');
    const run = store.getRun(id);
    const repo = store.getRepo(run.repoId);
    const redoAt = redoDueAt(run, sourcePollMinutes(config().master, repo.name));
    const stageRuns = store.listStageRuns(id);
    const artifacts = store.listArtifacts(id);
    return c.json({
      run,
      repo,
      stageRuns,
      tasks: store.listRunTasks(id),
      attempts: store.listRunAttempts(id),
      checks: store.listChecks(id),
      approvals: store.listApprovals(id),
      artifacts,
      acceptance: acceptanceResults(artifacts, stageRuns),
      services: stageServices(
        run,
        stageRuns,
        store.listEvents(id),
        (stageRunId) => engine.serveLogPath(id, stageRunId),
        repoSecretValues(deps.paths, run.repoId),
      ),
      times: storedRunTimes(store, run),
      ...(await engine.inspectWorkspace(run)),
      ...engine.queueWaits(run),
      redoAt: redoAt === null ? null : new Date(redoAt).toISOString(),
    } satisfies RunDetail);
  });

  app.get('/api/runs/:id/events', (c) => {
    const after = Number(c.req.query('after') ?? 0);
    return c.json(store.listEvents(c.req.param('id'), after));
  });

  // Events of no Run (restarts, pruned logs, upgrades, GitHub errors...), newest first;
  // ?before=<id> pages back.
  app.get('/api/events', (c) => {
    const { before, limit } = query(c, GlobalEventsQuery);
    return c.json(store.listGlobalEvents({ beforeId: before, limit }) satisfies EventRow[]);
  });

  // What the Run changes on its target branch, or one task commit with ?commit=<sha>.
  app.get('/api/runs/:id/diff', async (c) => {
    const run = store.getRun(c.req.param('id'));
    const repo = store.getRepo(run.repoId);
    const commit = c.req.query('commit');
    if (commit) {
      if (!store.listRunTasks(run.id).some((task) => task.commitSha === commit)) {
        throw new NotFoundError(
          t({
            zh: `提交 ${commit} 不属于这个 Run`,
            en: `Commit ${commit} does not belong to this Run`,
          }),
        );
      }
      return c.json(await diffView(repo.path, `${commit}^`, commit));
    }
    const range = await runDiffRange(repo, run, store.listEvents(run.id));
    if (!range) return c.json(null);
    return c.json(await diffView(repo.path, range.base, range.head));
  });

  app.get('/api/runs/:id/artifacts/:artifactId', (c) => {
    const artifact = store
      .listArtifacts(c.req.param('id'))
      .find((a) => a.id === c.req.param('artifactId'));
    if (!artifact) {
      throw new NotFoundError(t({ zh: '产物不存在', en: 'No such artifact' }));
    }
    return c.text(readFileSync(artifact.path, 'utf8'));
  });

  app.post('/api/runs/:id/approve', async (c) => {
    const { comment } = await body(c, CommentInput);
    return c.json(engine.approve(c.req.param('id'), comment, { source: 'dashboard' }));
  });

  app.post('/api/runs/:id/reject', async (c) => {
    const { comment } = await body(c, CommentInput);
    return c.json(engine.reject(c.req.param('id'), comment ?? '', { source: 'dashboard' }));
  });

  app.post('/api/runs/:id/retry', async (c) => {
    const input = await body(c, RetryInput);
    return c.json(await engine.retry(c.req.param('id'), input, { source: 'dashboard' }));
  });

  app.post('/api/runs/:id/pause', async (c) => c.json(await engine.pause(c.req.param('id'))));
  app.post('/api/runs/:id/resume', (c) =>
    c.json(engine.resume(c.req.param('id'), { source: 'dashboard' })),
  );
  app.post('/api/runs/:id/cancel', async (c) =>
    c.json(await engine.cancel(c.req.param('id'), { source: 'dashboard' })),
  );
  // Remove the worktree and branch a failed / cancelled Run kept.
  app.post('/api/runs/:id/cleanup', async (c) =>
    c.json(await engine.cleanupWorkspace(c.req.param('id'))),
  );

  // ---- workspaces kept by finished Runs --------------------------------
  app.get('/api/workspaces', async (c) =>
    c.json((await keptWorkspaces(store, engine)) satisfies KeptWorkspace[]),
  );

  // ---- statistics ------------------------------------------------------
  app.get('/api/stats', (c) => {
    const { range, repo } = query(c, StatsQuery);
    const repoId = repo ? store.getRepo(repo).id : null;
    return c.json(collectStats(store, { range, repoId }) satisfies StatsView);
  });

  // How much of the last day and week the Master could work. Of the Master as a whole, so neither
  // the stats page's range nor its repo applies; the work switch and the sleeps are read once.
  app.get('/api/availability', (c) => {
    const end = now();
    const at = new Date(end).toISOString();
    const records = globalTimeRecordsOf(store);
    const last = (ms: number) =>
      availability({ from: new Date(end - ms).toISOString(), to: at }, records);
    return c.json({
      at,
      day: last(AVAILABILITY_DAY_MS),
      week: last(7 * AVAILABILITY_DAY_MS),
    } satisfies AvailabilityView);
  });

  // ---- the Master upgrading itself --------------------------------------
  app.get('/api/upgrade', (c) => c.json(upgrader.status() satisfies UpgradeStatus));

  app.post('/api/upgrade/check', async (c) => {
    await upgrader.check();
    return c.json(upgrader.status() satisfies UpgradeStatus);
  });

  // ---- GitHub issues and scouts --------------------------------------
  app.get('/api/github', (c) => c.json(issues.status() satisfies GitHubStatus));

  // Look for ready issues and catch issues up now instead of at the next poll.
  app.post('/api/github/poll', async (c) => {
    await issues.poll();
    return c.json(issues.status() satisfies GitHubStatus);
  });

  // ---- GitLab issues ----------------------------------------------------
  app.get('/api/gitlab', (c) => c.json(gitlabIssues.status() satisfies GitHubStatus));

  // As /api/github/poll, for the repos of gitlab.repos.
  app.post('/api/gitlab/poll', async (c) => {
    await gitlabIssues.poll();
    return c.json(gitlabIssues.status() satisfies GitHubStatus);
  });

  // ---- Gitea issues -----------------------------------------------------
  app.get('/api/gitea', (c) => c.json(giteaIssues.status() satisfies GitHubStatus));

  // As /api/github/poll, for the repos of gitea.repos.
  app.post('/api/gitea/poll', async (c) => {
    await giteaIssues.poll();
    return c.json(giteaIssues.status() satisfies GitHubStatus);
  });

  app.get('/api/scouts', (c) => {
    const repo = c.req.query('repo');
    const repoId = repo ? store.getRepo(repo).id : undefined;
    return c.json(store.listScouts({ repoId, limit: 30 }));
  });

  // A scout started by hand, by whichever source the repo's requirements come from; with a goal,
  // a direction it plans its iteration around (409 while the repo has an iteration under way).
  app.post('/api/scouts', async (c) => {
    const { repo, goal } = await body(c, ScoutInput);
    switch (requirementSource(config().master, repo)) {
      case 'github':
        return c.json(await issues.startScout(repo, 'manual', goal), 201);
      case 'gitlab':
        return c.json(await gitlabIssues.startScout(repo, 'manual', goal), 201);
      case 'gitea':
        return c.json(await giteaIssues.startScout(repo, 'manual', goal), 201);
      case 'backlog':
        return c.json(await backlog.startScout(repo, 'manual', goal), 201);
      default:
        throw new NotFoundError(
          t({
            zh: `config.yaml 的 github.repos、gitlab.repos、gitea.repos 和 backlog.repos 里都没有 ${repo}`,
            en: `${repo} is in none of github.repos, gitlab.repos, gitea.repos and backlog.repos of config.yaml`,
          }),
        );
    }
  });

  // ---- the local backlog of the repos without GitHub -----------------------
  app.get('/api/backlog', (c) => c.json(backlog.status() satisfies BacklogStatus));

  // Accept the proposals auto-accept takes and start the scouts that may start, now instead of
  // at the next poll.
  app.post('/api/backlog/poll', async (c) => {
    await backlog.poll();
    return c.json(backlog.status() satisfies BacklogStatus);
  });

  /** What the views of proposals go by: the redo wait and each repo's max_run_attempts. */
  const settings = () => proposalSettings(config());

  // Proposals of the local backlog, newest first; ?repo= and ?status= filter, ?limit= caps.
  app.get('/api/proposals', (c) => {
    const { repo, status, limit } = query(c, ProposalsQuery);
    const repoId = repo ? store.getRepo(repo).id : undefined;
    const names = new Map(store.listRepos().map((r) => [r.id, r.name]));
    const using = settings();
    return c.json(
      store
        .listProposals({ repoId, status, limit })
        .map((p) => proposalView(store, p, using, names)) satisfies ProposalView[],
    );
  });

  // A requirement a human writes into the local backlog of a repo of backlog.repos, as a proposal
  // of author human: started at once (`start`, the default) as accepting one does, the Run in the
  // answer; or kept pending until accepted, never auto-accepted. A repo of GitHub or GitLab is
  // refused saying where to write it (409); one of no source or not registered, 404; one with
  // problems, 409. When the Run cannot be created, the proposal stays pending and the error says
  // so.
  app.post('/api/proposals', async (c) => {
    const { repo, ...requirement } = await body(c, WriteProposalInput);
    const proposal = backlog.write(repo, requirement);
    const run = proposal.runId ? store.getRun(proposal.runId) : null;
    return c.json(
      {
        proposal: proposalView(store, proposal, settings()),
        ...(run ? { run: summarizeRun(store, engine, run) } : {}),
      } satisfies ProposalWritten,
      201,
    );
  });

  // A human edits a pending proposal of its own before deciding it: any of title, what, why,
  // evidence, acceptance, category, size and risk, by the rules of writing one (400 otherwise).
  // A decided proposal or a step of an iteration, 409. A scout's proposal edited into auto_accept
  // may come back accepted already, as a poll would have accepted it.
  app.patch('/api/proposals/:id', async (c) => {
    const edit = await body(c, EditProposalInput);
    const edited = backlog.edit(c.req.param('id'), edit);
    return c.json(proposalView(store, edited, settings()) satisfies ProposalView);
  });

  // Accepting creates a Run whose goal is the proposal's text. A step of an iteration is decided
  // with its iteration (409).
  app.post('/api/proposals/:id/accept', (c) => {
    const proposal = backlog.accept(c.req.param('id'));
    const run = store.getRun(proposal.runId ?? '');
    return c.json({
      proposal: proposalView(store, proposal, settings()),
      run: summarizeRun(store, engine, run),
    } satisfies ProposalAccepted);
  });

  // Rejecting needs a reason, which the repo's next scouts are shown. A step of an iteration is
  // decided with its iteration (409).
  app.post('/api/proposals/:id/reject', async (c) => {
    const { reason } = await body(c, RejectProposalInput);
    const rejected = backlog.reject(c.req.param('id'), reason);
    return c.json(proposalView(store, rejected, settings()) satisfies ProposalView);
  });

  // Starting a failed proposal over, a step of an iteration that still wants it included: its
  // attempts count from 1 again and a Run is created at once. Any other proposal, 409.
  app.post('/api/proposals/:id/restart', async (c) => {
    const proposal = await backlog.restart(c.req.param('id'));
    const run = store.getRun(proposal.runId ?? '');
    return c.json({
      proposal: proposalView(store, proposal, settings()),
      run: summarizeRun(store, engine, run),
    } satisfies ProposalRestarted);
  });

  // Iterations of both sources, newest first; ?repo= and ?status= (one, or several separated by
  // commas) filter, ?limit= caps. Each with its steps' Runs, its progress and what it used.
  app.get('/api/iterations', (c) => {
    const { repo, status, limit } = query(c, IterationsQuery);
    const repoId = repo ? store.getRepo(repo).id : undefined;
    const names = new Map(store.listRepos().map((r) => [r.id, r.name]));
    const at = now();
    const using = settings();
    return c.json(
      store
        .listIterations({ repoId, status, limit })
        .map((it) => iterationView(store, it, at, using, names)) satisfies IterationView[],
    );
  });

  app.get('/api/iterations/:id', (c) =>
    c.json(
      iterationView(
        store,
        store.getIteration(c.req.param('id')),
        now(),
        settings(),
      ) satisfies IterationView,
    ),
  );

  // Iterations of the local backlog are decided as a whole here; those of a code host on its
  // iteration issue (409).
  // Accepting accepts every step, and the steps whose dependencies are done become Runs.
  app.post('/api/iterations/:id/accept', (c) =>
    c.json(backlog.acceptIteration(c.req.param('id')) satisfies Iteration),
  );

  // Rejecting a pending one needs a reason, which the repo's next scouts are shown.
  app.post('/api/iterations/:id/reject', async (c) => {
    const { reason } = await body(c, RejectIterationInput);
    return c.json(backlog.rejectIteration(c.req.param('id'), reason) satisfies Iteration);
  });

  // Cancelling an accepted one terminates the Runs of its steps not done.
  app.post('/api/iterations/:id/cancel', async (c) =>
    c.json((await backlog.cancelIteration(c.req.param('id'))) satisfies Iteration),
  );

  // ---- logs ----------------------------------------------------------------
  app.get('/api/attempts/:id/log', (c) => {
    const attempt = store.getAttempt(c.req.param('id'));
    if (!existsSync(attempt.logPath)) {
      const pruned = runRawLogsExpired(store.getRun(attempt.runId), now());
      const missing: RawLogMissing = {
        error: pruned
          ? t({
              zh: `原始日志已超过保留期（Run 结束 ${RAW_LOG_KEEP_DAYS} 天后）被删除，Agent 输出仍可在 Run 详情页查看`,
              en: `The raw log was deleted once past retention (${RAW_LOG_KEEP_DAYS} days after the Run ended); the agent output is still on the Run page`,
            })
          : t({ zh: '日志文件不存在', en: 'The log file does not exist' }),
        pruned,
      };
      return c.json(missing, 404);
    }
    if (c.req.query('download') !== undefined) {
      c.header('content-disposition', `attachment; filename="${attempt.id}.jsonl"`);
    }
    return c.text(readFileSync(attempt.logPath, 'utf8'));
  });

  // Normalized agent events recorded so far; live ones follow on /api/stream.
  app.get('/api/attempts/:id/events', (c) => {
    const attempt = store.getAttempt(c.req.param('id'));
    return c.json(readAttemptEvents(attempt.logPath));
  });

  // ---- live stream (Server-Sent Events) --------------------------------------
  app.get('/api/stream', (c) => {
    const runId = c.req.query('run');
    const holds = loginHolds(c);
    return streamSSE(c, async (stream) => {
      const queue: { event: string; data: string }[] = [];
      let wake: (() => void) | undefined;
      const push = (event: string, data: unknown) => {
        queue.push({ event, data: JSON.stringify(data) });
        wake?.();
      };
      const onEvent = (e: EventRow) => {
        if (!runId || e.runId === runId) push('event', e);
      };
      const onAgent = (e: LiveAgentEvent) => {
        if (!runId || e.runId === runId) push('agent', e);
      };
      // Of no Run.
      const onNotice = (n: LiveNotice) => {
        if (!runId) push('notice', n);
      };
      store.bus.on('event', onEvent);
      engine.live.on('agent', onAgent);
      deps.trials.live.on('notice', onNotice);
      let closed = false;
      const close = () => {
        closed = true;
        wake?.();
      };
      stream.onAbort(close);
      // A stream lasts no longer than the login it was opened with: a logout, a new token or the
      // session's end closes it, and the browser connecting again is asked for a login.
      const recheck = () => {
        if (!holds()) close();
      };
      loginEndWatchers.add(recheck);
      const expiry = setInterval(recheck, STREAM_LOGIN_CHECK_MS);
      expiry.unref();
      try {
        while (!closed) {
          const next = queue.shift();
          if (next) {
            await stream.writeSSE(next);
            continue;
          }
          await new Promise<void>((r) => {
            wake = r;
            setTimeout(r, 15_000); // heartbeat
          });
          wake = undefined;
          if (queue.length === 0 && !closed) await stream.writeSSE({ event: 'ping', data: '{}' });
        }
      } finally {
        loginEndWatchers.delete(recheck);
        clearInterval(expiry);
        store.bus.off('event', onEvent);
        engine.live.off('agent', onAgent);
        deps.trials.live.off('notice', onNotice);
      }
    });
  });

  mountDashboard(app, webDir);
  return app;
}

/**
 * Where each repo named in config.yaml's sources of requirements takes them from, by name: the
 * source `requirementSource` picks, with what the dashboard needs to show and link to it, and the
 * repo's entry there for the dashboard's form to start from.
 */
function repoSourceViews(master: MasterConfig): Record<string, RepoSourceView> {
  const names = new Set([
    ...Object.keys(master.github?.repos ?? {}),
    ...Object.keys(master.gitlab?.repos ?? {}),
    ...Object.keys(master.gitea?.repos ?? {}),
    ...Object.keys(master.backlog?.repos ?? {}),
  ]);
  const view = (name: string): RepoSourceView | null => {
    switch (requirementSource(master, name)) {
      case 'github': {
        const repo = master.github?.repos[name];
        if (!repo) return null;
        return {
          source: 'github',
          issuesRepo: repo.issues_repo ?? null,
          settings: hostSettings(repo),
        };
      }
      case 'gitlab': {
        const repo = master.gitlab?.repos[name];
        if (!master.gitlab || !repo) return null;
        return {
          source: 'gitlab',
          host: master.gitlab.host,
          issuesRepo: repo.issues_repo,
          settings: hostSettings(repo),
        };
      }
      case 'gitea': {
        const repo = master.gitea?.repos[name];
        if (!master.gitea || !repo) return null;
        return {
          source: 'gitea',
          url: master.gitea.url,
          issuesRepo: repo.issues_repo,
          settings: hostSettings(repo),
        };
      }
      case 'backlog': {
        const repo = master.backlog?.repos[name];
        if (!repo) return null;
        return {
          source: 'backlog',
          settings: { ...sourceSettings(repo), push: repo.push, remote: repo.remote },
        };
      }
      default:
        return null;
    }
  };
  // Built as entries, so that any repo name becomes a key of its own.
  return Object.fromEntries(
    [...names]
      .sort()
      .map((name) => [name, view(name)] as const)
      .filter((entry): entry is readonly [string, RepoSourceView] => entry[1] !== null),
  );
}

/** The fields every source's entry has, as loaded; those left out are null. */
function sourceSettings(repo: ProposalSourceConfig): RepoSourceSettings {
  const { scout, auto_accept } = repo;
  return {
    template: repo.template,
    scout: scout
      ? {
          agent: scout.agent,
          fallback_agents: scout.fallback_agents,
          auto: scout.auto,
          interval_minutes: scout.interval_minutes,
          max_proposals: scout.max_proposals,
        }
      : null,
    auto_accept: {
      max_risk: auto_accept.max_risk,
      max_size: auto_accept.max_size,
      max_per_day: auto_accept.max_per_day ?? null,
    },
    auto_merge: repo.auto_merge,
    max_run_attempts: repo.max_run_attempts,
    daily_budget_usd: repo.daily_budget_usd ?? null,
  };
}

/** The fields a GitHub, GitLab or Gitea repo's entry has, as loaded. */
function hostSettings<R extends GitHubRepoConfig | GitLabRepoConfig | GiteaRepoConfig>(
  repo: R,
): RepoHostSettings<R['deliver']> {
  return {
    ...sourceSettings(repo),
    push: repo.push,
    deliver: repo.deliver,
    watch_ci: repo.watch_ci,
  };
}

/**
 * A Run as GET /api/runs lists it. `low`: the disks low now (`Engine.lowDisksNow`), read once for
 * a list; read here when left out.
 */
function summarizeRun(
  store: Store,
  engine: Engine,
  run: ReturnType<Store['getRun']>,
  low?: readonly LowDisk[],
): RunSummary {
  const { template, ...rest } = run;
  let currentStage: { id: string; name: string; round: number } | null = null;
  if (run.currentStageRunId) {
    const sr = store.getStageRun(run.currentStageRunId);
    const def = template.stages.find((s) => s.id === sr.stageId);
    currentStage = { id: sr.stageId, name: def?.name ?? sr.stageId, round: sr.round };
  }
  return {
    ...rest,
    templateName: template.name ?? template.id,
    currentStage,
    costUnknown: store.listRunAttempts(run.id).some(isCostUnknown),
    ...engine.queueWaits(run, low),
  };
}
