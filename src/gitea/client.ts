import { execFile } from 'node:child_process';
import { z } from 'zod';
import { isGiteaRepoPath } from '../config/flow.js';
import { LABELS, labelDefs } from '../github/issues.js';
import { SECRET_MASK } from '../github/redact.js';
import {
  type ChangeRequest,
  type ChangeRequestStatus,
  type CodeHost,
  forcePushable,
  type HostAuthored,
  type HostCheck,
  type HostComment,
  type HostIssue,
  type HostReview,
  type HostReviewComment,
  type LabelDef,
  logTail,
  type ReviewState,
  type ReviewVerdict,
} from '../host/code-host.js';
import { t } from '../i18n.js';

/**
 * A failure of Gitea (or Forgejo), of the network or of git, or what Gitea answered that cannot
 * be read.
 */
export class GiteaError extends Error {
  constructor(
    message: string,
    /** The HTTP status Gitea answered with, when it answered with an error. */
    readonly status?: number,
  ) {
    super(message);
  }
}

/**
 * The most items the client asks a page of Gitea's REST API for: Gitea's own limit by default
 * (`[api] MAX_RESPONSE_ITEMS`). A Gitea set to give fewer is fine: the pages are followed by the
 * total Gitea says there is, not by their size.
 */
const MAX_PAGE = 50;

/**
 * The most pages of a list the client reads: a repo's labels, an issue's comments. They have far
 * fewer; the limit only keeps a server that ignores `page` from being asked forever.
 */
const MAX_PAGES = 20;

/** The most comments of an issue the client gives: the latest. */
const MAX_COMMENTS = 100;

/** The most issues `listIssues` gives, whatever the limit asked for. */
const MAX_ISSUES = 100;

/** The most comments on lines of a pull request's changes the client gives: the latest. */
const MAX_REVIEW_COMMENTS = 100;

/**
 * The most issues whose comments `listIssues` reads at once. A round of the bridge may read up to
 * MAX_ISSUES issues' comments, a request (or more) each: one by one they would take as many round
 * trips in a row, all at once more requests than a small Gitea may want to answer together.
 */
const COMMENT_READS_AT_ONCE = 6;

/**
 * How long the client keeps what it learned of a person's permission on a repo. Long enough that a
 * round of the bridge asks once per person, short enough that a change of the repo's
 * collaborators counts from the next rounds on.
 */
const PERMISSION_TTL_MS = 5 * 60_000;

/** How long a request to Gitea may take, its answer read in full, before it fails. */
const REQUEST_TIMEOUT_MS = 60_000;

/** The id Gitea gives the stand-in for a deleted account ("Ghost"). */
const GHOST_USER_ID = -1;

/** The permissions on a repo that can push to it: those authors are trusted. */
const TRUSTED_PERMISSIONS: readonly string[] = ['write', 'admin', 'owner'];

/** The color of a label the Master creates that `labelDefs` does not describe. */
const PLAIN_LABEL_COLOR = 'ededed';

/**
 * Who wrote something, from the login and the permission on the repo Gitea gave (none, read,
 * write, admin, owner): trusted with write and up, as those can change the repo anyway.
 * `permission` is null for somebody Gitea knows nothing of; `login` is empty when the account is
 * gone. The role is Gitea's name for the permission in capitals, NONE without one.
 */
export function giteaAuthor(
  login: string | null | undefined,
  permission: string | null | undefined,
): HostAuthored {
  if (!login) return { author: null, trusted: false, role: 'NONE' };
  const level = (permission ?? '').toLowerCase();
  if (level === '') return { author: login, trusted: false, role: 'NONE' };
  return { author: login, trusted: TRUSTED_PERMISSIONS.includes(level), role: level.toUpperCase() };
}

/**
 * The environment git pushes to and fetches from a Gitea repo with: `env` with the token as an
 * `Authorization: token …` header for `url` (the repo's https URL) alone, given through
 * GIT_CONFIG_COUNT / GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n after the ones `env` has already, so
 * that the token is in no argument (which other users of the machine can see), no remote URL and
 * no config file. An empty header first drops the headers git's config adds for that URL, so the
 * token is the only one; the credential helpers git's config names are dropped (an older login in
 * the keychain would be asked when Gitea turns the token down, and handed whatever that is), and
 * neither a terminal nor an askpass program is asked for a password: without a token that works
 * git fails rather than waits.
 */
export function giteaGitEnv(env: NodeJS.ProcessEnv, url: string, token: string): NodeJS.ProcessEnv {
  const count = (env.GIT_CONFIG_COUNT ?? '').trim();
  const start = /^\d+$/.test(count) ? Number(count) : 0;
  const config: [string, string][] = [
    ['credential.helper', ''],
    [`http.${url}.extraHeader`, ''],
    [`http.${url}.extraHeader`, `Authorization: token ${token}`],
  ];
  // An empty GIT_ASKPASS, unlike none, keeps git from falling back to core.askPass or
  // SSH_ASKPASS.
  const out: NodeJS.ProcessEnv = { ...env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '' };
  config.forEach(([key, value], i) => {
    out[`GIT_CONFIG_KEY_${start + i}`] = key;
    out[`GIT_CONFIG_VALUE_${start + i}`] = value;
  });
  out.GIT_CONFIG_COUNT = String(start + config.length);
  return out;
}

/**
 * `repo` split into its owner and name; a GiteaError for anything that is no "owner/name"
 * (`isGiteaRepoPath`), before Gitea or git is called.
 */
function repoParts(repo: string): { owner: string; name: string } {
  if (!isGiteaRepoPath(repo)) {
    throw new GiteaError(
      t({
        zh: `Gitea 仓库应写作 owner/name：${repo}`,
        en: `A Gitea repo is named owner/name: ${repo}`,
      }),
    );
  }
  const [owner = '', name = ''] = repo.split('/');
  return { owner, name };
}

/** The API path of the repo, under /api/v1: /repos/{owner}/{name}. */
function repoApi(repo: string): string {
  const { owner, name } = repoParts(repo);
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

/**
 * `fn` of each of `items`, at most `limit` of them under way at a time, the results in the order
 * of `items`. The first failure is the whole one's: what is under way then is let finish, and
 * nothing new starts.
 */
async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        results[i] = await fn(items[i] as T);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  const workers = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: workers }, worker));
  return results;
}

/** A GiteaError for a force push of a branch `forcePushable` does not allow. */
function forceRefused(branch: string): GiteaError {
  return new GiteaError(
    t({
      zh: `只能强制推送 ares1/ 开头的 Run 分支，不能强制推送 ${branch}`,
      en: `Only a Run's branch (ares1/...) may be force-pushed, not ${branch}`,
    }),
  );
}

/** Schemes of the remote URLs a Gitea repo is cloned from. */
const REMOTE_SCHEMES: readonly string[] = ['https:', 'http:', 'ssh:', 'git+ssh:', 'ssh+git:'];

/**
 * The repo's "owner/name" in a clone's remote URL: https (with a user and a port or without),
 * `ssh://[user@]host[:port]/path` or scp-like `[user@]host:path`, without ".git" and trailing
 * slashes, and without `basePath`'s segments in front (a Gitea served under a path, as
 * https://example.com/gitea, has its repos under it over https); null for anything else, a local
 * path included. The host is not read: it may be an alias of ~/.ssh/config, and which Gitea the
 * client talks to is its own setting.
 */
function remoteRepoPath(remote: string, basePath: string): string | null {
  let path: string;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(remote)) {
    let url: URL;
    try {
      url = new URL(remote);
      path = decodeURIComponent(url.pathname);
    } catch {
      return null;
    }
    if (!REMOTE_SCHEMES.includes(url.protocol)) return null;
  } else {
    // As git does, a colon before any slash makes it scp-like; anything else is a local path.
    const scp = /^(?:[^@/:]+@)?[^@/:]+:(.*)$/.exec(remote);
    if (!scp?.[1]) return null;
    path = scp[1];
  }
  let segments = path
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/, '')
    .split('/');
  const base = basePath.split('/').filter((s) => s !== '');
  if (segments.length === base.length + 2 && base.every((s, i) => segments[i] === s)) {
    segments = segments.slice(base.length);
  }
  const repo = segments.join('/');
  return isGiteaRepoPath(repo) ? repo : null;
}

/** A remote URL without the user and password it may carry, to show in an error. */
function withoutCredentials(remote: string): string {
  return remote.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]*@/i, '$1');
}

/** A label as Gitea gives it: of the repo, or of its organization on an issue. */
const RawLabel = z.object({
  id: z.number().int(),
  name: z.string(),
  /** "rrggbb", "#rrggbb" before Gitea 1.18. */
  color: z.string().nullish(),
  description: z.string().nullish(),
});
type RawLabel = z.infer<typeof RawLabel>;

/** Whether the label already has the color and description of `def`. */
function sameLabel(raw: RawLabel, def: LabelDef): boolean {
  const color = (c: string) => c.replace(/^#/, '').toLowerCase();
  return color(raw.color ?? '') === color(def.color) && (raw.description ?? '') === def.description;
}

/** The author of an issue or a comment; absent when Gitea gave none. */
const RawUser = z.object({ id: z.number().int(), login: z.string() }).nullish();
type RawUser = z.infer<typeof RawUser>;

/** The login of a user, none for an account that is gone. */
function loginOf(user: RawUser): string | null {
  if (!user || user.id === GHOST_USER_ID || user.login === '') return null;
  return user.login;
}

/** An issue as Gitea returns it; a pull request is one too, with `pull_request`. */
const RawIssue = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  body: z.string().nullish(),
  /** open or closed. */
  state: z.string(),
  labels: z.array(RawLabel).nullish(),
  html_url: z.string().min(1),
  user: RawUser,
  pull_request: z.unknown().nullish(),
});
type RawIssue = z.infer<typeof RawIssue>;

/** The names of the labels of an issue. */
function labelNames(raw: RawIssue): string[] {
  return (raw.labels ?? []).map((l) => l.name);
}

/** A comment on an issue as Gitea returns it: people's only, as the endpoint lists them. */
const RawComment = z.object({
  id: z.number().int(),
  body: z.string().nullish(),
  user: RawUser,
});
type RawComment = z.infer<typeof RawComment>;

/** An issue or a pull request Gitea created. */
const RawCreated = z.object({ number: z.number().int().positive(), html_url: z.string().min(1) });

/**
 * The states of a commit status on Gitea (and Forgejo), by how the Master counts them: pending
 * and running have not finished; success, warning and skipped passed (a warning fails nothing);
 * failure and error failed. Gitea Actions sets failure for a job that failed or was cancelled.
 */
const STATUS_OUTCOMES: ReadonlyMap<string, 'running' | 'passed' | 'failed'> = new Map([
  ['pending', 'running'],
  ['running', 'running'],
  ['success', 'passed'],
  ['warning', 'passed'],
  ['skipped', 'passed'],
  ['failure', 'failed'],
  ['error', 'failed'],
]);

/** A commit status as Gitea gives it among the latest of a commit's (`commitChecks`). */
const RawStatus = z.object({
  id: z.number().int(),
  /** Its state (`STATUS_OUTCOMES`); Gitea calls it status here, state elsewhere. */
  status: z.string(),
  /** What it checks, its name; "default" when whoever set it gave none, as Gitea has it. */
  context: z.string().nullish(),
  /** Where to see it; Gitea Actions gives one relative to the Gitea's address. */
  target_url: z.string().nullish(),
});
export type GiteaCommitStatus = z.infer<typeof RawStatus>;

/** Where a commit's statuses are: the Gitea's address, the repo (owner/name), the commit. */
export interface GiteaCommitAt {
  url: string;
  repo: string;
  sha: string;
}

/**
 * The run and the job of Gitea Actions a status's link (`link`, made whole) leads to: a page of
 * the repo `at.repo` on the same Gitea, `<url>/<owner>/<name>/actions/runs/<run>/jobs/<job>`.
 * null for any other link, another CI service's included. A known limit: an older Gitea writes the
 * run's index and the job's place in it there rather than their ids, so the job `checkLogTail`
 * reads by that number is seldom the check's, and the check gets no log. Looking the job up by its
 * name among the run's jobs instead is left out on purpose: another endpoint that differs between
 * versions, for a log the check's link leads to all the same.
 */
function actionsJobOf(link: string | null, at: GiteaCommitAt): { run: string; job: string } | null {
  const url = link === null ? null : URL.parse(link);
  const base = URL.parse(at.url);
  if (!url || !base || url.origin !== base.origin) return null;
  // Gitea takes owner and repo names whatever their case.
  const prefix = `${base.pathname.replace(/\/+$/, '')}/${at.repo}/actions/runs/`.toLowerCase();
  const path = url.pathname.toLowerCase();
  if (!path.startsWith(prefix)) return null;
  const found = /^(\d+)\/jobs\/(\d+)\/?$/.exec(path.slice(prefix.length));
  return found?.[1] && found[2] ? { run: found[1], job: found[2] } : null;
}

/**
 * The statuses of commit `at.sha` of the repo `at.repo` on the Gitea at `at.url` as checks: the
 * latest of each context (of the highest id; Gitea gives only those already, this keeps an old one
 * from counting where a Gitea gives more), in the order Gitea listed them, of the states the
 * client knows (`STATUS_OUTCOMES`): one of another state is left out, holding nothing up. A check
 * is named by its context, its conclusion is its state in capitals once it finished (SUCCESS,
 * FAILURE, ERROR, ...), its link the target URL made whole against the Gitea's address. One whose
 * link leads to a job of Gitea Actions of the repo (`actionsJobOf`) has its log read by the run,
 * the job and the commit (`logRef`, "<run>/<job>/<sha>"), which `checkLogTail` checks first.
 */
export function giteaChecks(
  statuses: readonly GiteaCommitStatus[],
  at: GiteaCommitAt,
): HostCheck[] {
  const latest = new Map<string, GiteaCommitStatus>();
  for (const status of statuses) {
    const context = status.context || 'default';
    const known = latest.get(context);
    if (!known || status.id > known.id) latest.set(context, status);
  }
  return [...latest].flatMap(([name, status]) => {
    const state = status.status.toLowerCase();
    const outcome = STATUS_OUTCOMES.get(state);
    if (!outcome) return [];
    const done = outcome !== 'running';
    const url = status.target_url ? (URL.parse(status.target_url, at.url)?.href ?? null) : null;
    const check: HostCheck = {
      name,
      done,
      failed: outcome === 'failed',
      conclusion: done ? state.toUpperCase() : null,
      url,
    };
    const job = actionsJobOf(url, at);
    if (job) check.logRef = `${job.run}/${job.job}/${at.sha}`;
    return [check];
  });
}

/** A job of Gitea Actions, as `checkLogTail` checks it is the one a status links to. */
const RawActionsJob = z.object({
  run_id: z.number().int(),
  name: z.string(),
  head_sha: z.string().nullish(),
});

/**
 * The time Gitea writes at the start of each line of a job's log it gives, with its offset from
 * UTC (Z for none).
 */
const LOG_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}) ?/gm;

/** Who wrote an issue or a comment, by the permission the client found for its author. */
type Authors = (user: RawUser) => HostAuthored;

function fromRawComment(raw: RawComment, authors: Authors): HostComment {
  return { body: raw.body ?? '', ...authors(raw.user) };
}

/**
 * Gitea closes an issue without a reason: one closed as not planned carries LABELS.notPlanned
 * (as `close` leaves it), any other closed one counts as completed.
 */
function fromRawIssue(raw: RawIssue, authors: Authors, comments: HostComment[]): HostIssue {
  const closed = raw.state === 'closed';
  const labels = labelNames(raw);
  return {
    ...authors(raw.user),
    number: raw.number,
    title: raw.title,
    body: raw.body ?? '',
    state: closed ? 'closed' : 'open',
    stateReason: closed ? (labels.includes(LABELS.notPlanned) ? 'not_planned' : 'completed') : null,
    labels,
    url: raw.html_url,
    comments,
  };
}

/** A pull request as Gitea returns it. */
const RawPull = z.object({
  number: z.number().int().positive(),
  html_url: z.string().min(1),
  title: z.string(),
  /** A merged one is closed, with `merged`. */
  state: z.enum(['open', 'closed']),
  merged: z.boolean().nullish(),
  mergeable: z.boolean().nullish(),
  merge_commit_sha: z.string().nullish(),
  head: z.object({
    ref: z.string(),
    sha: z.string(),
    /** The repo the branch is of: the repo itself, or a fork; absent once that is deleted. */
    repo: z.object({ full_name: z.string() }).nullish(),
  }),
  base: z.object({ ref: z.string() }),
});
type RawPull = z.infer<typeof RawPull>;

/**
 * What a pull request's title starts with, whatever the case, to be a work in progress on Gitea,
 * as Gitea is set by default (`[repository.pull-request] WORK_IN_PROGRESS_PREFIXES`).
 */
const WIP_PREFIXES: readonly string[] = ['WIP:', '[WIP]'];

function isWorkInProgress(title: string): boolean {
  const upper = title.toUpperCase();
  return WIP_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

/**
 * The pull request as the Master needs it. Only an open one's `mergeable` counts. Gitea says it is
 * false not only for a conflict with its base but also while it is still checking for one (or
 * failed to), which cannot be told apart from a conflict here, and for a work in progress (a title
 * with a WIP prefix), which can: that one is taken for not known.
 */
function fromRawPull(raw: RawPull): ChangeRequest {
  const merged = raw.merged === true;
  const state = merged ? 'merged' : raw.state;
  return {
    number: raw.number,
    url: raw.html_url,
    state,
    mergeable: state === 'open' && !isWorkInProgress(raw.title) ? (raw.mergeable ?? null) : null,
    mergeCommit: merged ? raw.merge_commit_sha || null : null,
    headRefName: raw.head.ref,
    baseRefName: raw.base.ref,
  };
}

/** Whether the pull request is open from `head`, a branch of `repo` itself: not a fork's. */
function openFromBranch(raw: RawPull, repo: string, head: string): boolean {
  return (
    raw.state === 'open' &&
    raw.merged !== true &&
    raw.head.ref === head &&
    raw.head.repo?.full_name.toLowerCase() === repo.toLowerCase()
  );
}

/** A review of a pull request as Gitea returns it. */
const RawReview = z.object({
  id: z.number().int(),
  /** Absent for a review asked of a team. */
  user: RawUser,
  /** APPROVED, REQUEST_CHANGES, COMMENT, PENDING, or REQUEST_REVIEW (a review asked for). */
  state: z.string(),
  body: z.string().nullish(),
  commit_id: z.string().nullish(),
  submitted_at: z.string().nullish(),
  dismissed: z.boolean().nullish(),
  /** How many comments on lines of the changes it has; absent where a Gitea does not say. */
  comments_count: z.number().int().nullish(),
});
type RawReview = z.infer<typeof RawReview>;

/** Gitea's states of a review given (or being written), by the neutral state they mean. */
const REVIEW_STATES: ReadonlyMap<string, ReviewState> = new Map([
  ['APPROVED', 'approved'],
  ['REQUEST_CHANGES', 'changes_requested'],
  ['COMMENT', 'commented'],
  ['PENDING', 'pending'],
]);

/**
 * The neutral state of a review, whatever the case: dismissed once somebody set it aside, whatever
 * it said. null for a review asked for and not given yet (REQUEST_REVIEW) and for any state Gitea
 * may add later: such reviews are left out.
 */
function reviewState(raw: RawReview): ReviewState | null {
  const state = REVIEW_STATES.get(raw.state.toUpperCase());
  if (!state) return null;
  return state !== 'pending' && raw.dismissed === true ? 'dismissed' : state;
}

/** A comment of a review on a line of a pull request's changes, as Gitea returns it. */
const RawReviewComment = z.object({
  id: z.number().int(),
  body: z.string().nullish(),
  user: RawUser,
  path: z.string(),
  commit_id: z.string().nullish(),
  /** The line in the new file; 0 for a comment on a line of the old one (a line removed). */
  position: z.number().int().nullish(),
});
type RawReviewComment = z.infer<typeof RawReviewComment>;

/**
 * Where a pull request stands with its reviews, as Gitea does not say: each reviewer (by login,
 * whatever the case) counts with their latest review that approves or asks for changes, leaving
 * out comments, pending reviews and reviews somebody dismissed. changes_requested when any
 * reviewer's is a request for changes, else approved when any reviewer's is an approval, else null.
 */
export function giteaReviewVerdict(reviews: readonly HostReview[]): ReviewVerdict | null {
  const latest = new Map<string, ReviewState>();
  for (const review of reviews) {
    if (review.state !== 'approved' && review.state !== 'changes_requested') continue;
    latest.set(review.author?.toLowerCase() ?? '', review.state);
  }
  const stances = [...latest.values()];
  if (stances.includes('changes_requested')) return 'changes_requested';
  return stances.includes('approved') ? 'approved' : null;
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** What Gitea answered a request with. */
interface Answer {
  text: string;
  headers: Headers;
}

/** The settings a GiteaClient is made with. */
export interface GiteaClientOptions {
  /** The Gitea's address, without the trailing / (config.yaml's `gitea.url`). */
  url: string;
  /** The environment variable the API token is read from (`gitea.token_env`). */
  tokenEnv: string;
  /** The account the token must belong to; checked by `viewer`. */
  account?: string | undefined;
  /** What requests go through; the global fetch by default. Tests pass their own. */
  fetch?: typeof fetch;
  /** Where the token is read from, and what git runs with; process.env by default. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Gitea (and Forgejo, Codeberg) through its REST API v1 under `${url}/api/v1`, with the token of
 * the environment variable `tokenEnv` names: read at every request, so the Master never stores it,
 * and sent in the Authorization header alone, never in a URL. Every error the client throws has
 * the token's value masked, whatever it carries (Gitea's answer, the network's error, git's
 * stderr). `repo` is "owner/name", and an issue's number is its index, the one in its link. With
 * `account`, the client checks the token is that account's. Authors (of issues, comments, reviews
 * and their comments) are trusted by their permission on the repo (`giteaAuthor`): its owner
 * always, anybody else by `/repos/{owner}/{repo}/collaborators/{user}/permission`, which only a
 * repo's admins may ask of others (so the account needs admin on the repo), kept a few minutes.
 * A commit's CI is its commit statuses (`giteaChecks`), Gitea Actions' jobs among them, whose logs
 * are read where the Gitea gives them (`checkLogTail`); an open pull request's checks are those of
 * its head commit.
 */
export class GiteaClient implements CodeHost {
  private readonly url: string;
  private readonly tokenEnv: string;
  private readonly account: string | undefined;
  private readonly fetchFn: typeof fetch;
  private readonly env: NodeJS.ProcessEnv;
  /**
   * Permissions found, by repo and login (lower case): null for somebody Gitea knows nothing of;
   * `at` is when it was found (Date.now).
   */
  private readonly permissions = new Map<string, { permission: string | null; at: number }>();

  constructor(opts: GiteaClientOptions) {
    this.url = opts.url.replace(/\/+$/, '');
    this.tokenEnv = opts.tokenEnv;
    this.account = opts.account || undefined;
    this.fetchFn = opts.fetch ?? fetch;
    this.env = opts.env ?? process.env;
  }

  /** The API token, from the environment variable `tokenEnv` names, as it is now. */
  private token(): string {
    const token = (this.env[this.tokenEnv] ?? '').trim();
    if (token === '') {
      throw new GiteaError(
        t({
          zh: `没有 Gitea 的 API 令牌：环境变量 ${this.tokenEnv} 没有设置（config.yaml 的 gitea.token_env）`,
          en: `No Gitea API token: the environment variable ${this.tokenEnv} is not set (gitea.token_env in config.yaml)`,
        }),
      );
    }
    return token;
  }

  /** `text` with the token's value masked, as every error the client throws has it. */
  private mask(text: string, token: string): string {
    return token === '' ? text : text.split(token).join(SECRET_MASK);
  }

  /**
   * A request to Gitea's REST API at `path` (under /api/v1, with its query), the body as JSON.
   * Anything but a success is a GiteaError with the status and the start of what Gitea wrote.
   */
  private async request(method: Method, path: string, body?: unknown): Promise<Answer> {
    const token = this.token();
    const command = `Gitea API ${method} ${path}`;
    const failed = (detail: string, status?: number) =>
      new GiteaError(
        this.mask(
          t({ zh: `${command} 失败：${detail}`, en: `${command} failed: ${detail}` }),
          token,
        ),
        status,
      );
    const headers: Record<string, string> = {
      Authorization: `token ${token}`,
      Accept: 'application/json',
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let text: string;
    let res: Response;
    try {
      res = await this.fetchFn(`${this.url}/api/v1${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      text = await res.text();
    } catch (err) {
      // fetch says "fetch failed"; why (the address, the connection) is in its cause.
      const cause = err instanceof Error && err.cause instanceof Error ? err.cause.message : '';
      const message = err instanceof Error ? err.message : String(err);
      throw failed(cause ? `${message}: ${cause}` : message);
    }
    if (!res.ok) {
      const said = text.trim().slice(0, 300);
      throw failed(said ? `HTTP ${res.status}: ${said}` : `HTTP ${res.status}`, res.status);
    }
    return { text, headers: res.headers };
  }

  /**
   * What Gitea answered as JSON, read with `schema`. Anything else (a proxy's HTML page, fields of
   * other types) is a GiteaError naming the fields that did not fit, so callers that handle
   * GiteaError keep working. Fields the schema does not name are left out, so ones Gitea adds
   * later change nothing.
   */
  private parse<T>(text: string, schema: z.ZodType<T>, command: string): T {
    const token = (this.env[this.tokenEnv] ?? '').trim();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new GiteaError(
        this.mask(
          t({
            zh: `${command} 返回的不是 JSON：${text.slice(0, 300)}`,
            en: `${command} returned no JSON: ${text.slice(0, 300)}`,
          }),
          token,
        ),
      );
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      const fields = [
        ...new Set(parsed.error.issues.map((i) => i.path.map(String).join('.') || '$')),
      ].join(', ');
      throw new GiteaError(
        this.mask(
          t({
            zh: `${command} 返回的数据无法识别（${fields}）：${text.slice(0, 300)}`,
            en: `${command} returned data it cannot read (${fields}): ${text.slice(0, 300)}`,
          }),
          token,
        ),
      );
    }
    return parsed.data;
  }

  /** What a GET of `path` returns, read with `schema`. */
  private async read<T>(path: string, schema: z.ZodType<T>): Promise<T> {
    const { text } = await this.request('GET', path);
    return this.parse(text, schema, `Gitea API GET ${path}`);
  }

  /** What a request with a body returns, read with `schema`. */
  private async send<T>(
    method: Method,
    path: string,
    body: unknown,
    schema: z.ZodType<T>,
  ): Promise<T> {
    const { text } = await this.request(method, path, body);
    return this.parse(text, schema, `Gitea API ${method} ${path}`);
  }

  /**
   * The entries of the list at `path` (with its query or without), each page read with `page`
   * (a list of them, or what holds one), told apart by `key`: page after page of `perPage`
   * entries, until Gitea has given as many as it says there are (X-Total-Count; without it, until
   * a page is not full), a page brings nothing new (a Gitea that ignores `page`), `enough` says
   * so, or `maxPages` were read.
   */
  private async pages<T>(
    path: string,
    page: z.ZodType<T[]>,
    key: (item: T) => number,
    opts: { perPage?: number; maxPages?: number; enough?: (found: readonly T[]) => boolean } = {},
  ): Promise<T[]> {
    const perPage = opts.perPage ?? MAX_PAGE;
    const maxPages = opts.maxPages ?? MAX_PAGES;
    const sep = path.includes('?') ? '&' : '?';
    const found: T[] = [];
    const seen = new Set<number>();
    let given = 0;
    for (let n = 1; n <= maxPages; n++) {
      const pagePath = `${path}${sep}page=${n}&limit=${perPage}`;
      const { text, headers } = await this.request('GET', pagePath);
      const items = this.parse(text, page, `Gitea API GET ${pagePath}`);
      given += items.length;
      const fresh = items.filter((item) => !seen.has(key(item)));
      for (const item of fresh) {
        seen.add(key(item));
        found.push(item);
      }
      if (items.length === 0 || fresh.length === 0) break;
      if (opts.enough?.(found)) break;
      const total = Number.parseInt(headers.get('x-total-count') ?? '', 10);
      if (Number.isInteger(total) ? given >= total : items.length < perPage) break;
    }
    return found;
  }

  /** The labels of the repo itself, which issues are labelled with by their ids. */
  private repoLabels(repo: string): Promise<RawLabel[]> {
    return this.pages(`${repoApi(repo)}/labels`, z.array(RawLabel), (l) => l.id);
  }

  /** Create the label as `def` describes it; Gitea's label is returned, with its id. */
  private createLabel(repo: string, def: LabelDef): Promise<RawLabel> {
    return this.send(
      'POST',
      `${repoApi(repo)}/labels`,
      { name: def.name, color: `#${def.color}`, description: def.description },
      RawLabel,
    );
  }

  /**
   * The ids of the labels named `names`: of the labels `known` (those an issue carries already,
   * its organization's included), else of the repo's; one neither has is created first, described
   * as `labelDefs` describes it, or plain.
   */
  private async labelIds(
    repo: string,
    names: readonly string[],
    known: readonly RawLabel[] = [],
  ): Promise<number[]> {
    const wanted = [...new Set(names)];
    if (wanted.length === 0) return [];
    const labels = [...known];
    if (wanted.some((name) => !labels.some((l) => l.name === name))) {
      labels.push(...(await this.repoLabels(repo)));
    }
    const ids: number[] = [];
    for (const name of wanted) {
      let found = labels.find((l) => l.name === name);
      if (!found) {
        const def = labelDefs().find((d) => d.name === name) ?? {
          name,
          color: PLAIN_LABEL_COLOR,
          description: '',
        };
        found = await this.createLabel(repo, def);
        labels.push(found);
      }
      ids.push(found.id);
    }
    return ids;
  }

  /** The labels the issue carries, with their ids. */
  private issueLabels(repo: string, number: number): Promise<RawLabel[]> {
    return this.read(`${repoApi(repo)}/issues/${number}/labels`, z.array(RawLabel));
  }

  /**
   * The permission on the repo of each of the logins (lower case), null for one Gitea knows
   * nothing of: the repo's owner has it all without asking; the rest from what the client found in
   * the last few minutes, else asked of Gitea one by one. An account that does not exist (404) has
   * none; any other failure is a GiteaError, never taken for "no permission".
   */
  private async permissionsOf(
    repo: string,
    logins: readonly string[],
  ): Promise<Map<string, string | null>> {
    const { owner } = repoParts(repo);
    const now = Date.now();
    const found = new Map<string, string | null>();
    for (const login of new Set(logins.map((l) => l.toLowerCase()))) {
      if (login === owner.toLowerCase()) {
        found.set(login, 'owner');
        continue;
      }
      const cacheKey = `${repo.toLowerCase()}/${login}`;
      const known = this.permissions.get(cacheKey);
      if (known && now - known.at < PERMISSION_TTL_MS) {
        found.set(login, known.permission);
        continue;
      }
      let permission: string | null;
      try {
        const path = `${repoApi(repo)}/collaborators/${encodeURIComponent(login)}/permission`;
        permission = (await this.read(path, z.object({ permission: z.string() }))).permission;
      } catch (err) {
        if (!(err instanceof GiteaError && err.status === 404)) throw err;
        permission = null;
      }
      found.set(login, permission);
      this.permissions.set(cacheKey, { permission, at: now });
    }
    return found;
  }

  /** Who wrote what the users wrote in the repo, their permissions found first. */
  private async authors(repo: string, users: readonly RawUser[]): Promise<Authors> {
    const logins = users.flatMap((u) => {
      const login = loginOf(u);
      return login ? [login] : [];
    });
    const permissions = await this.permissionsOf(repo, logins);
    return (user) => {
      const login = loginOf(user);
      return giteaAuthor(login, login ? permissions.get(login.toLowerCase()) : null);
    };
  }

  /** The latest comments (up to 100) of the issue, oldest first. */
  private async comments(repo: string, number: number): Promise<RawComment[]> {
    const all = await this.pages(
      `${repoApi(repo)}/issues/${number}/comments`,
      z.array(RawComment),
      (c) => c.id,
    );
    return all.sort((a, b) => a.id - b.id).slice(-MAX_COMMENTS);
  }

  /** The issues as the Master needs them, with their comments when `comments`. */
  private async issues(
    repo: string,
    raws: readonly RawIssue[],
    comments: boolean,
  ): Promise<HostIssue[]> {
    // A few issues at a time (COMMENT_READS_AT_ONCE), each issue's pages in turn.
    const found: RawComment[][] = comments
      ? await mapLimited(raws, COMMENT_READS_AT_ONCE, (raw) => this.comments(repo, raw.number))
      : raws.map(() => []);
    const authors = await this.authors(repo, [
      ...raws.map((r) => r.user),
      ...found.flat().map((c) => c.user),
    ]);
    const comment = (c: RawComment) => fromRawComment(c, authors);
    return raws.map((raw, i) => fromRawIssue(raw, authors, (found[i] ?? []).map(comment)));
  }

  /**
   * The issues (no pull requests) of `state` with `label`, newest first: at most `limit`, read over
   * at most as many pages as that takes and `spare` more. Pull requests, other states and other
   * labels are left out here, whatever Gitea gave: Gitea drops a label it does not know from the
   * query rather than find nothing, and would list every issue then.
   */
  private async findIssues(
    repo: string,
    query: { state: 'open' | 'closed'; label?: string | undefined; limit: number; spare: number },
  ): Promise<RawIssue[]> {
    const params = [`state=${query.state}`, 'type=issues'];
    if (query.label) params.push(`labels=${encodeURIComponent(query.label)}`);
    const fits = (raw: RawIssue) =>
      raw.pull_request == null &&
      raw.state === query.state &&
      (!query.label || labelNames(raw).includes(query.label));
    const perPage = Math.min(query.limit, MAX_PAGE);
    const found = await this.pages(
      `${repoApi(repo)}/issues?${params.join('&')}`,
      z.array(RawIssue),
      (r) => r.number,
      {
        perPage,
        maxPages: Math.ceil(query.limit / perPage) + query.spare,
        enough: (all) => all.filter(fits).length >= query.limit,
      },
    );
    // Gitea lists the newest first; an issue's number tells which is newer either way.
    return found
      .filter(fits)
      .sort((a, b) => b.number - a.number)
      .slice(0, query.limit);
  }

  async resolveRepo(path: string): Promise<string> {
    // Read from the clone's config: no credentials needed.
    const remote = await new Promise<string>((resolve, reject) => {
      execFile('git', ['remote', 'get-url', 'origin'], { cwd: path }, (err, stdout, stderr) => {
        if (err) {
          const detail = stderr.trim() || err.message;
          reject(
            new GiteaError(
              t({
                zh: `读取 ${path} 的 origin 地址失败：${detail}`,
                en: `Reading the origin URL of ${path} failed: ${detail}`,
              }),
            ),
          );
          return;
        }
        resolve(stdout.trim());
      });
    });
    const repo = remoteRepoPath(remote, URL.parse(this.url)?.pathname ?? '');
    if (!repo) {
      const shown = withoutCredentials(remote);
      throw new GiteaError(
        t({
          zh: `从 origin 的地址读不出 Gitea 仓库（owner/name）：${shown}`,
          en: `The origin URL names no Gitea repo (owner/name): ${shown}`,
        }),
      );
    }
    return repo;
  }

  /**
   * The login the token belongs to. The token says who the Master acts as, so `account` cannot be
   * chosen, only checked: acting as anybody else is an error.
   */
  async viewer(): Promise<string> {
    const { login } = await this.read('/user', z.object({ login: z.string().min(1) }));
    if (this.account && login.toLowerCase() !== this.account.toLowerCase()) {
      throw new GiteaError(
        t({
          zh: `Gitea 令牌（${this.tokenEnv}）属于账号 ${login}，不是配置的 ${this.account}`,
          en: `The Gitea token (${this.tokenEnv}) belongs to ${login}, not to the configured ${this.account}`,
        }),
      );
    }
    return login;
  }

  async ensureLabels(repo: string, labels: readonly LabelDef[]): Promise<void> {
    const api = repoApi(repo);
    if (labels.length === 0) return;
    // What exists is listed rather than told from the error a creation gets, whose text Gitea
    // may change.
    const existing = await this.repoLabels(repo);
    for (const def of labels) {
      const found = existing.find((l) => l.name === def.name);
      if (!found) {
        await this.createLabel(repo, def);
      } else if (!sameLabel(found, def)) {
        await this.request('PATCH', `${api}/labels/${found.id}`, {
          color: `#${def.color}`,
          description: def.description,
        });
      }
    }
  }

  async listIssues(
    repo: string,
    query: { state: 'open' | 'closed'; label?: string; limit: number; comments?: boolean },
  ): Promise<HostIssue[]> {
    const limit = Math.min(Math.max(query.limit, 1), MAX_ISSUES);
    const raws = await this.findIssues(repo, {
      state: query.state,
      label: query.label,
      limit,
      spare: 0,
    });
    return this.issues(repo, raws, query.comments === true);
  }

  async listNotPlannedIssues(repo: string, query: { limit: number }): Promise<HostIssue[]> {
    repoParts(repo);
    const limit = Math.max(query.limit, 0);
    if (limit === 0) return [];
    // The label selects only such issues, so the pages needed are known; one more covers those
    // reopened or relabelled meanwhile. Never page on and on.
    const raws = await this.findIssues(repo, {
      state: 'closed',
      label: LABELS.notPlanned,
      limit,
      spare: 1,
    });
    return this.issues(repo, raws, true);
  }

  async getIssue(repo: string, number: number): Promise<HostIssue> {
    const raw = await this.read(`${repoApi(repo)}/issues/${number}`, RawIssue);
    const authors = await this.authors(repo, [raw.user]);
    return fromRawIssue(raw, authors, []);
  }

  async listComments(repo: string, number: number): Promise<HostComment[]> {
    const comments = await this.comments(repo, number);
    const authors = await this.authors(
      repo,
      comments.map((c) => c.user),
    );
    return comments.map((c) => fromRawComment(c, authors));
  }

  /**
   * Gitea closes an issue without a reason, so LABELS.notPlanned says it was not planned: added
   * before the closing, or removed when it is closed as completed (as when it was reopened since).
   * The label goes first, so that an issue closed is never taken for completed for want of it.
   */
  async close(repo: string, number: number, reason: 'completed' | 'not_planned'): Promise<void> {
    const api = `${repoApi(repo)}/issues/${number}`;
    const current = await this.issueLabels(repo, number);
    const marked = current.find((l) => l.name === LABELS.notPlanned);
    if (reason === 'not_planned' && !marked) {
      const ids = await this.labelIds(repo, [LABELS.notPlanned], current);
      await this.request('POST', `${api}/labels`, { labels: ids });
    } else if (reason === 'completed' && marked) {
      await this.request('DELETE', `${api}/labels/${marked.id}`);
    }
    await this.request('PATCH', api, { state: 'closed' });
  }

  async getLabels(repo: string, number: number): Promise<string[]> {
    return (await this.issueLabels(repo, number)).map((l) => l.name);
  }

  /**
   * Gitea sets an issue's labels by their ids: those of the labels it carries already (its
   * organization's included), else of the repo's, a missing one created first. None removes them
   * all.
   */
  async setLabels(repo: string, number: number, labels: string[]): Promise<void> {
    const api = `${repoApi(repo)}/issues/${number}/labels`;
    if (labels.length === 0) {
      await this.request('DELETE', api);
      return;
    }
    const current = await this.issueLabels(repo, number);
    const ids = await this.labelIds(repo, labels, current);
    await this.request('PUT', api, { labels: ids });
  }

  async comment(repo: string, number: number, body: string): Promise<void> {
    await this.request('POST', `${repoApi(repo)}/issues/${number}/comments`, { body });
  }

  async createIssue(
    repo: string,
    issue: { title: string; body: string; labels: string[] },
  ): Promise<{ number: number; url: string }> {
    const api = repoApi(repo);
    const labels = await this.labelIds(repo, issue.labels);
    const created = await this.send(
      'POST',
      `${api}/issues`,
      { title: issue.title, body: issue.body, labels },
      RawCreated,
    );
    return { number: created.number, url: created.html_url };
  }

  async editIssue(repo: string, number: number, edit: { body: string }): Promise<void> {
    await this.request('PATCH', `${repoApi(repo)}/issues/${number}`, { body: edit.body });
  }

  /**
   * Gitea lists pull requests without asking for their head branch, so the open ones are read page
   * after page until the one from `head` turns up. A fork's branch of the same name is not the
   * Run's: only one whose head is a branch of the repo itself counts.
   */
  async findOpenChangeRequest(repo: string, head: string): Promise<ChangeRequest | null> {
    const fits = (raw: RawPull) => openFromBranch(raw, repo, head);
    const path = `${repoApi(repo)}/pulls?state=open`;
    const pulls = await this.pages(path, z.array(RawPull), (p) => p.number, {
      enough: (found) => found.some(fits),
    });
    const own = pulls.find(fits);
    return own ? fromRawPull(own) : null;
  }

  async createChangeRequest(
    repo: string,
    request: { head: string; base: string; title: string; body: string },
  ): Promise<{ number: number; url: string }> {
    // Gitea refuses a second open pull request of the branch into the same base: this fails then,
    // with what Gitea wrote.
    const created = await this.send(
      'POST',
      `${repoApi(repo)}/pulls`,
      { head: request.head, base: request.base, title: request.title, body: request.body },
      RawCreated,
    );
    return { number: created.number, url: created.html_url };
  }

  /**
   * The pull request with its reviews, oldest first, and while it is open the comments on lines of
   * its changes of its reviews submitted and not dismissed, and its checks: the commit statuses of
   * its head commit (`commitChecks`), as Gitea shows them on the pull request. Reviews asked for
   * and not given, and of states the client does not know, are left out. The verdict is the
   * client's own (`giteaReviewVerdict`): Gitea gives none.
   */
  async getChangeRequest(repo: string, number: number): Promise<ChangeRequestStatus> {
    const path = `${repoApi(repo)}/pulls/${number}`;
    const raw = await this.read(path, RawPull);
    const pr = fromRawPull(raw);
    const found = await this.pages(`${path}/reviews`, z.array(RawReview), (r) => r.id);
    const kept = found
      .flatMap((r) => {
        const state = reviewState(r);
        return state ? [{ raw: r, state }] : [];
      })
      .sort((a, b) => a.raw.id - b.raw.id);
    // What was said on the lines matters only while the work may still change, and only in the
    // reviews that stand: a pending review is not submitted (nobody else sees what it says yet),
    // and a dismissed one was set aside by somebody who may, so what it asked of the work is no
    // longer asked; its comments would otherwise reach the coding agent as feedback to rework by.
    const standing = kept
      .filter((r) => r.state !== 'pending' && r.state !== 'dismissed')
      .map((r) => r.raw);
    const open = pr.state === 'open';
    const comments = open ? await this.reviewComments(path, standing) : [];
    const checks = open ? await this.commitChecks(repo, raw.head.sha) : [];
    // Everybody the pull request involves, asked about together.
    const authors = await this.authors(repo, [
      ...kept.map((r) => r.raw.user),
      ...comments.map((c) => c.user),
    ]);
    const reviews: HostReview[] = kept.map(({ raw: r, state }) => ({
      ...authors(r.user),
      state,
      body: r.body ?? '',
      commit: r.commit_id || null,
      submittedAt: state === 'pending' ? null : r.submitted_at || null,
    }));
    const reviewComments: HostReviewComment[] = comments.map((c) => ({
      ...authors(c.user),
      body: c.body ?? '',
      path: c.path,
      line: c.position != null && c.position > 0 ? c.position : null,
      commit: c.commit_id || null,
    }));
    return {
      ...pr,
      headRefOid: raw.head.sha,
      reviewVerdict: giteaReviewVerdict(reviews),
      reviews,
      reviewComments,
      checks,
    };
  }

  /**
   * The comments on lines of the pull request's changes (at `path`) of the `reviews`: the latest
   * (up to MAX_REVIEW_COMMENTS), oldest first. Gitea gives them review by review, each review's
   * all at once, a request each: the reviews are read from the newest back until that many
   * comments are found, and one that says it has none (`comments_count`) is not asked.
   */
  private async reviewComments(
    path: string,
    reviews: readonly RawReview[],
  ): Promise<RawReviewComment[]> {
    const all: RawReviewComment[] = [];
    const newestFirst = [...reviews].sort((a, b) => b.id - a.id);
    for (const review of newestFirst) {
      if (all.length >= MAX_REVIEW_COMMENTS) break;
      if (review.comments_count === 0) continue;
      const api = `${path}/reviews/${review.id}/comments`;
      all.push(...(await this.read(api, z.array(RawReviewComment))));
    }
    return all.sort((a, b) => a.id - b.id).slice(-MAX_REVIEW_COMMENTS);
  }

  /**
   * Gitea closes a pull request without a comment, so the comment is posted on its conversation
   * first, then it is closed. One merged already is an error, before anything is posted.
   */
  async closeChangeRequest(repo: string, number: number, comment: string): Promise<void> {
    const api = repoApi(repo);
    const pr = fromRawPull(await this.read(`${api}/pulls/${number}`, RawPull));
    if (pr.state === 'closed') return;
    if (pr.state === 'merged') {
      throw new GiteaError(
        t({
          zh: `PR #${number}（${repo}）已经合并，不能关闭`,
          en: `Pull request #${number} of ${repo} is merged and cannot be closed`,
        }),
      );
    }
    await this.request('POST', `${api}/issues/${number}/comments`, { body: comment });
    await this.request('PATCH', `${api}/pulls/${number}`, { state: 'closed' });
  }

  /**
   * The commit's statuses as checks (`giteaChecks`): those of `/commits/{sha}/status`, which gives
   * the latest of each context, page after page; Gitea Actions' jobs and what other CI services
   * report alike. A commit without any has none (Gitea answers with no list then).
   */
  async commitChecks(repo: string, sha: string): Promise<HostCheck[]> {
    const page = z
      .object({ statuses: z.array(RawStatus).nullish() })
      .transform((combined) => combined.statuses ?? []);
    const path = `${repoApi(repo)}/commits/${encodeURIComponent(sha)}/status`;
    const statuses = await this.pages(path, page, (s) => s.id);
    return giteaChecks(statuses, { url: this.url, repo, sha });
  }

  /**
   * The log of the Gitea Actions job the check is (`logRef`), best effort. The job is read first
   * (`/actions/jobs/{job}`), and its log (`/actions/jobs/{job}/logs`) only when it is the check's:
   * of the run the link names, of the commit, and named in the check's context as Gitea Actions
   * names its jobs' statuses ("<workflow> / <job> (<event>)"). An older Gitea links its jobs by
   * the indexes of the run and the job rather than their ids, so another job may answer to the
   * number, and a Gitea or a Forgejo without these endpoints answers 404. Then, as for a check of
   * which no log can be read, a token that may not read the repo's Actions or any other failure,
   * null rather than an error: the requirement to fix the branch gives the check's link, which
   * leads to its log all the same. The time at the start of each line is left out, as it would
   * take up most of what is kept.
   */
  async checkLogTail(repo: string, check: HostCheck): Promise<string | null> {
    const ref = /^(\d+)\/(\d+)\/([0-9a-f]+)$/i.exec(check.logRef ?? '');
    if (!ref) return null;
    const [, run, job, sha = ''] = ref;
    try {
      const api = `${repoApi(repo)}/actions/jobs/${job}`;
      const found = await this.read(api, RawActionsJob);
      if (String(found.run_id) !== run) return null;
      if (found.head_sha && found.head_sha.toLowerCase() !== sha.toLowerCase()) return null;
      if (!check.name.includes(` / ${found.name} (`)) return null;
      const { text } = await this.request('GET', `${api}/logs`);
      return logTail(text.replace(LOG_TIMESTAMP, ''));
    } catch {
      // Best effort, and quietly. Which of these endpoints a Gitea or a Forgejo has, and what the
      // numbers in its links to jobs are, differ between versions, so a failure here is mostly a
      // server that cannot give the log this way rather than a fault anybody could fix, and
      // thrown it would be warned of on every Gitea of such a version. The requirement to fix the
      // branch gives the check's link either way; the client keeps no log of its own to note the
      // reason in.
      return null;
    }
  }

  /** The URL git reaches the repo at. A repo that is no owner/name fails here. */
  private gitUrl(repo: string): string {
    const { owner, name } = repoParts(repo);
    return `${this.url}/${owner}/${name}.git`;
  }

  /**
   * git in the clone at `path`, talking to `url` with the token as its only credential
   * (`giteaGitEnv`). `failed`: the error's text, before what git wrote to stderr, the token masked.
   */
  private gitWithToken(
    path: string,
    url: string,
    args: string[],
    failed: (detail: string) => string,
  ): Promise<string> {
    const token = this.token();
    const env = giteaGitEnv(this.env, url, token);
    return new Promise<string>((resolve, reject) => {
      execFile('git', args, { cwd: path, env }, (err, stdout, stderr) => {
        if (err) reject(new GiteaError(this.mask(failed(stderr.trim() || err.message), token)));
        else resolve(stdout.trim());
      });
    });
  }

  async push(
    path: string,
    repo: string,
    branch: string,
    opts: { force?: boolean } = {},
  ): Promise<void> {
    if (opts.force && !forcePushable(branch)) throw forceRefused(branch);
    const url = this.gitUrl(repo);
    // A leading + lets this one ref replace what Gitea has; --force-with-lease would need a
    // remote-tracking ref, which a push to a URL does not have.
    const refspec = `${opts.force ? '+' : ''}refs/heads/${branch}:refs/heads/${branch}`;
    await this.gitWithToken(path, url, ['push', '-q', url, refspec], (detail) =>
      t({
        zh: `推送 ${branch} 到 ${repo} 失败：${detail}`,
        en: `Pushing ${branch} to ${repo} failed: ${detail}`,
      }),
    );
  }

  async fetch(path: string, repo: string, branch: string): Promise<string | null> {
    const url = this.gitUrl(repo);
    const failed = (detail: string) =>
      t({
        zh: `从 ${repo} 拉取 ${branch} 失败：${detail}`,
        en: `Fetching ${branch} from ${repo} failed: ${detail}`,
      });
    const ref = `refs/heads/${branch}`;
    try {
      // Into FETCH_HEAD only: no ref of the clone changes, the caller decides what to move.
      await this.gitWithToken(path, url, ['fetch', '-q', '--no-tags', url, ref], failed);
    } catch (err) {
      // Whether Gitea lacks the branch is asked of ls-remote rather than read from fetch's
      // message, which git may write in the system's language; only after a failure, so a
      // round still costs one request.
      let heads: string;
      try {
        heads = await this.gitWithToken(path, url, ['ls-remote', '--heads', url, ref], failed);
      } catch {
        throw err;
      }
      if (heads === '') return null;
      throw err;
    }
    return this.gitWithToken(path, url, ['rev-parse', '--verify', 'FETCH_HEAD^{commit}'], failed);
  }
}
