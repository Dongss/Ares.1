import type {
  AccessView,
  AgentEventRecord,
  AgentInput,
  AgentOutageView,
  AgentSaved,
  AgentScoutUse,
  AgentSummary,
  AgentTemplateUse,
  AgentTrialResult,
  AgentUses,
  AvailabilityView,
  BacklogStatus,
  CliInfo,
  ConfigView,
  DiffView,
  GitHubStatus,
  HealthView,
  IterationView,
  KeptWorkspace,
  LoginReason,
  NewAgentInput,
  NotifyTestResult,
  ProposalAccepted,
  ProposalRestarted,
  ProposalView,
  ProposalWritten,
  RepoDetection,
  RepoEnvInput,
  RepoEnvVarProblem,
  RepoFilesInput,
  RepoGitRemote,
  RepoInput,
  RepoPatchInput,
  RepoSourceInput,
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
} from '../../../src/api/types.js';
import { t } from '../../../src/i18n.js';
import type {
  EventRow,
  Iteration,
  IterationStatus,
  ProposalStatus,
  Run,
  Scout,
  ScoutProposal,
} from '../../../src/store/types.js';
import { loginGeneration, loginRequiredReason, markLoginNeeded } from './session.js';
import { type StatsFilter, statsQuery } from './stats.js';

/** What an error answer says besides its message and problems, by its structured fields. */
export interface ApiErrorDetails {
  /** A 429's wait before the source address may try a token again (`LoginLocked`). */
  retryAfterMs?: number | null;
  /** A 401's reason when it asks for a login (`LoginRequired`). */
  loginReason?: LoginReason | null;
  /** A 409's templates and scouts that use the agent it would not delete (`AgentInUse`). */
  uses?: AgentUses | null;
}

export class ApiError extends Error {
  /** A 429's wait before the source address may try a token again; null for other answers. */
  readonly retryAfterMs: number | null;
  /** Why the API asks for a login, when this is a 401 that does; else null. */
  readonly loginReason: LoginReason | null;
  /** Where the agent a 409 would not delete is used; null for other answers. */
  readonly uses: AgentUses | null;

  constructor(
    message: string,
    readonly status: number,
    /** The problems one by one, when the answer lists them (`RepoSourceRejected`); else empty. */
    readonly problems: readonly string[] = [],
    /** The variables with a problem, when the answer says which (`RepoEnvRejected`); else empty. */
    readonly variables: readonly RepoEnvVarProblem[] = [],
    details: ApiErrorDetails = {},
  ) {
    super(message);
    this.retryAfterMs = details.retryAfterMs ?? null;
    this.loginReason = details.loginReason ?? null;
    this.uses = details.uses ?? null;
  }
}

/**
 * Whether a source of `ConfigView.repoSources` is one the dashboard can show: of a source it
 * knows, with the fields it names and links it by (a GitLab's host, a Gitea's http or https
 * address, the issues' repo) and its settings.
 */
export function knownRepoSource(source: unknown): source is RepoSourceView {
  if (!source || typeof source !== 'object') return false;
  const s = source as Record<string, unknown>;
  if (!s.settings || typeof s.settings !== 'object') return false;
  const str = (v: unknown): v is string => typeof v === 'string' && v !== '';
  switch (s.source) {
    case 'github':
      return s.issuesRepo === null || str(s.issuesRepo);
    case 'gitlab':
      return str(s.host) && str(s.issuesRepo);
    case 'gitea':
      return str(s.url) && /^https?:\/\//.test(s.url) && str(s.issuesRepo);
    case 'backlog':
      return true;
    default:
      return false;
  }
}

/**
 * The configuration with the sources of `repoSources` the dashboard cannot show left out
 * (`knownRepoSource`), so that their repos show as of no source rather than break a page; a
 * view without `repoSources` stays as it is.
 */
export function withKnownSources<V extends Partial<Pick<ConfigView, 'repoSources'>>>(view: V): V {
  const sources: unknown = view.repoSources;
  if (!sources || typeof sources !== 'object') return view;
  // Built as entries, so that any repo name stays a key of its own.
  const kept = Object.entries(sources).filter(([, source]) => knownRepoSource(source));
  const repoSources: Record<string, RepoSourceView> = Object.fromEntries(kept);
  return { ...view, repoSources };
}

/** The `uses` of a 409's answer (`AgentInUse`), its templates and scouts as listed; else null. */
function usesOf(status: number, data: unknown): AgentUses | null {
  if (status !== 409 || !data || typeof data !== 'object' || !('uses' in data)) return null;
  const { uses } = data as { uses: unknown };
  if (!uses || typeof uses !== 'object') return null;
  const { templates, scouts } = uses as { templates?: unknown; scouts?: unknown };
  if (!Array.isArray(templates) || !Array.isArray(scouts)) return null;
  const str = (v: unknown) => typeof v === 'string';
  return {
    templates: templates.filter(
      (u): u is AgentTemplateUse =>
        !!u &&
        typeof u === 'object' &&
        (u.repo === null || str(u.repo)) &&
        str(u.file) &&
        (u.template === null || str(u.template)) &&
        Array.isArray(u.stages) &&
        u.stages.every(str),
    ),
    scouts: scouts.filter(
      (u): u is AgentScoutUse =>
        !!u &&
        typeof u === 'object' &&
        str(u.repo) &&
        ['github', 'gitlab', 'gitea', 'backlog'].includes(u.source) &&
        typeof u.fallback === 'boolean',
    ),
  };
}

/** The `retryAfterMs` of a 429's answer (`LoginLocked`); null when it has none. */
function retryAfterOf(status: number, data: unknown): number | null {
  if (status !== 429 || !data || typeof data !== 'object' || !('retryAfterMs' in data)) return null;
  const { retryAfterMs } = data as { retryAfterMs: unknown };
  return typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs >= 0
    ? retryAfterMs
    : null;
}

/** The `problems` of an error answer: its strings, when it has such a list. */
function problemsOf(data: unknown): string[] {
  if (!data || typeof data !== 'object' || !('problems' in data)) return [];
  const { problems } = data as { problems: unknown };
  return Array.isArray(problems) ? problems.filter((p) => typeof p === 'string') : [];
}

/** The `variables` of an error answer: those with a name and a problem, when it has such a list. */
function variablesOf(data: unknown): RepoEnvVarProblem[] {
  if (!data || typeof data !== 'object' || !('variables' in data)) return [];
  const { variables } = data as { variables: unknown };
  if (!Array.isArray(variables)) return [];
  return variables.filter(
    (v): v is RepoEnvVarProblem =>
      typeof v === 'object' &&
      v !== null &&
      typeof (v as { name?: unknown }).name === 'string' &&
      typeof (v as { problem?: unknown }).problem === 'string',
  );
}

/**
 * A request of the API. An error answer throws an ApiError; a 401 asking for a login also marks
 * the dashboard as needing one, so that it shows its login page.
 */
async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { 'content-type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const since = loginGeneration();
  let res: Response;
  try {
    res = await fetch(path, init);
  } catch {
    throw new ApiError(
      t({
        zh: '连接不上 Master，请确认它在运行',
        en: 'Cannot reach the Master; make sure it is running',
      }),
      0,
    );
  }
  const isJson = (res.headers.get('content-type') ?? '').includes('application/json');
  const data: unknown = isJson ? await res.json() : await res.text();
  if (!res.ok) {
    const message =
      data && typeof data === 'object' && 'error' in data
        ? String((data as { error: unknown }).error)
        : t({
            zh: `请求失败（HTTP ${res.status}）`,
            en: `Request failed (HTTP ${res.status})`,
          });
    const loginReason = loginRequiredReason(res.status, data);
    if (loginReason !== null) markLoginNeeded(loginReason, since);
    throw new ApiError(message, res.status, problemsOf(data), variablesOf(data), {
      retryAfterMs: retryAfterOf(res.status, data),
      loginReason,
      uses: usesOf(res.status, data),
    });
  }
  return data as T;
}

const id = encodeURIComponent;

/**
 * A requirement a human writes into the local backlog of a repo of backlog.repos (POST
 * /api/proposals). Left out: `category` feature, `size` M, `risk` mid, `start` true.
 */
export interface RequirementInput {
  repo: string;
  title: string;
  what: string;
  why?: string;
  evidence?: string[];
  acceptance?: string[];
  category?: ScoutProposal['category'];
  size?: ScoutProposal['size'];
  risk?: ScoutProposal['risk'];
  /** Accept it at once, a Run created from it; false keeps it pending for the human to start. */
  start?: boolean;
}

/**
 * An edit of a pending proposal of its own (PATCH /api/proposals/:id): the fields of a
 * requirement to change, the others left out; at least one.
 */
export type ProposalEdit = Partial<Omit<RequirementInput, 'repo' | 'start'>>;

export const api = {
  health: () => request<HealthView>('GET', '/api/health'),
  /** Whether this browser needs no login (it is on the Master's machine), and is logged in. */
  session: () => request<SessionView>('GET', '/api/session'),
  /**
   * Logs in with the access token: the Master sets a session cookie. A wrong token is a 401; a
   * source address locked out after wrong ones a 429 with `retryAfterMs`.
   */
  login: (token: string) => request<{ ok: true }>('POST', '/api/session', { token }),
  /** Ends this browser's session; the Master drops its cookie. */
  logout: () => request<{ ok: true }>('DELETE', '/api/session'),
  /** Where the Master listens and where the access token is kept; never the token. */
  access: () => request<AccessView>('GET', '/api/access'),
  /**
   * A new access token, on the Master's machine only (a 403 elsewhere): the old one and every
   * login end. Answers the file to read the new one from.
   */
  rotateToken: () => request<TokenRotated>('POST', '/api/session/rotate'),
  setWorking: (on: boolean) => request<HealthView>('PUT', '/api/working', { on }),
  /** Sends a test notification through each channel the Master notifies by. */
  notifyTest: () => request<NotifyTestResult>('POST', '/api/notify/test'),
  config: async () => withKnownSources(await request<ConfigView>('GET', '/api/config')),
  /** Looks again whether each CLI is on this machine; answers once the check has ended. */
  refreshClis: () => request<CliInfo[]>('POST', '/api/clis/refresh'),
  agents: () => request<AgentSummary[]>('GET', '/api/agents'),
  /**
   * A new agent in agents.yaml, put in use at once. A 400's ApiError carries the problems one by
   * one; the answer, the agents as they are now and what to know.
   */
  createAgent: (input: NewAgentInput) => request<AgentSaved>('POST', '/api/agents', input),
  /**
   * The agent's whole entry in agents.yaml, rewritten: a field left out is removed from it, so
   * that the schema's default applies. Disabling and enabling again are this with `enabled`.
   */
  updateAgent: (agentId: string, input: AgentInput) =>
    request<AgentSaved>('PUT', `/api/agents/${id(agentId)}`, input),
  /**
   * The agent taken out of agents.yaml. Refused with a 409 while templates or scouts use it: its
   * ApiError carries them (`uses`).
   */
  deleteAgent: (agentId: string) => request<AgentSaved>('DELETE', `/api/agents/${id(agentId)}`),
  /**
   * Tries the agent once: its CLI answers a tiny task in an empty temporary directory. Answers
   * once the trial is over (at most `AGENT_TRIAL_TIMEOUT_MS`), a failed one too (`ok: false` and
   * its `kind`); a 404 for an agent not in agents.yaml, a 409 when it is disabled or invalid,
   * being tried already, or the Master is stopping.
   */
  trialAgent: (agentId: string) =>
    request<AgentTrialResult>('POST', `/api/agents/${id(agentId)}/trial`),
  /** The agents' outages going on: they could not reach their API. */
  outages: () => request<AgentOutageView[]>('GET', '/api/outages'),

  repos: () => request<RepoView[]>('GET', '/api/repos'),
  createRepo: (input: RepoInput) => request<RepoView>('POST', '/api/repos', input),
  updateRepo: (repoId: string, patch: RepoPatchInput) =>
    request<RepoView>('PATCH', `/api/repos/${id(repoId)}`, patch),
  /**
   * The repo's environment variables as a whole: a string sets a value, null keeps the one it
   * has, a name left out is deleted. Answers the repo with the names only.
   */
  setRepoEnv: (repoId: string, env: RepoEnvInput['env']) =>
    request<RepoView>('PUT', `/api/repos/${id(repoId)}/env`, { env } satisfies RepoEnvInput),
  /**
   * Some of the repo's secret files: a string sets or replaces the content at its path, null
   * deletes the file, a path left out stays. Answers the repo with the paths only.
   */
  setRepoFiles: (repoId: string, files: RepoFilesInput['files']) =>
    request<RepoView>('PUT', `/api/repos/${id(repoId)}/files`, {
      files,
    } satisfies RepoFilesInput),
  deleteRepo: (repoId: string) => request<string>('DELETE', `/api/repos/${id(repoId)}`),
  /**
   * Where the repo's requirements come from: its entry in config.yaml, rewritten by the Master
   * and put in use at once. Answers the configuration as reloaded; a 400's ApiError carries the
   * problems one by one.
   */
  setRepoSource: async (repoId: string, input: RepoSourceInput) =>
    withKnownSources(await request<ConfigView>('PUT', `/api/repos/${id(repoId)}/source`, input)),
  /** Setup and verify commands suggested by the files committed on the repo's target branch. */
  detectRepo: (repoId: string) => request<RepoDetection>('GET', `/api/repos/${id(repoId)}/detect`),
  /** The git remotes of the repo's clone, their URLs without user names or passwords. */
  repoRemotes: (repoId: string) =>
    request<RepoGitRemote[]>('GET', `/api/repos/${id(repoId)}/remotes`),
  /**
   * Starts trying the repo's setup and verify commands: `commands` instead of the registered
   * ones, which stay as they are.
   */
  tryRepo: (repoId: string, commands?: RepoTrialInput) =>
    request<RepoTrial>('POST', `/api/repos/${id(repoId)}/trial`, commands ?? {}),
  /** The repo's latest trial; null when it has not been tried since the Master started. */
  repoTrial: (repoId: string) =>
    request<RepoTrial>('GET', `/api/repos/${id(repoId)}/trial`).catch((err: unknown) => {
      if (err instanceof ApiError && err.status === 404) return null;
      throw err;
    }),

  runs: () => request<RunSummary[]>('GET', '/api/runs'),
  run: (runId: string) => request<RunDetail>('GET', `/api/runs/${id(runId)}`),
  runEvents: (runId: string) => request<EventRow[]>('GET', `/api/runs/${id(runId)}/events`),
  /** Events of no Run, newest first; `before`: only those older than that event id. */
  globalEvents: (opts: { before?: number; limit?: number } = {}) => {
    const q = new URLSearchParams();
    if (opts.before !== undefined) q.set('before', String(opts.before));
    if (opts.limit !== undefined) q.set('limit', String(opts.limit));
    const qs = q.toString();
    return request<EventRow[]>('GET', `/api/events${qs ? `?${qs}` : ''}`);
  },
  diff: (runId: string, commit?: string) =>
    request<DiffView | null>(
      'GET',
      `/api/runs/${id(runId)}/diff${commit ? `?commit=${id(commit)}` : ''}`,
    ),
  attemptEvents: (attemptId: string) =>
    request<AgentEventRecord[]>('GET', `/api/attempts/${id(attemptId)}/events`),

  approve: (runId: string, comment?: string) =>
    request<Run>('POST', `/api/runs/${id(runId)}/approve`, { comment }),
  reject: (runId: string, comment: string) =>
    request<Run>('POST', `/api/runs/${id(runId)}/reject`, { comment }),
  retry: (runId: string, input: { agentId?: string; note?: string; budgetUsd?: number }) =>
    request<Run>('POST', `/api/runs/${id(runId)}/retry`, input),
  pause: (runId: string) => request<Run>('POST', `/api/runs/${id(runId)}/pause`),
  resume: (runId: string) => request<Run>('POST', `/api/runs/${id(runId)}/resume`),
  cancel: (runId: string) => request<Run>('POST', `/api/runs/${id(runId)}/cancel`),
  cleanup: (runId: string) => request<Run>('POST', `/api/runs/${id(runId)}/cleanup`),
  workspaces: () => request<KeptWorkspace[]>('GET', '/api/workspaces'),

  github: () => request<GitHubStatus>('GET', '/api/github'),
  githubPoll: () => request<GitHubStatus>('POST', '/api/github/poll'),
  gitlab: () => request<GitHubStatus>('GET', '/api/gitlab'),
  gitlabPoll: () => request<GitHubStatus>('POST', '/api/gitlab/poll'),
  gitea: () => request<GitHubStatus>('GET', '/api/gitea'),
  giteaPoll: () => request<GitHubStatus>('POST', '/api/gitea/poll'),
  upgrade: () => request<UpgradeStatus>('GET', '/api/upgrade'),
  upgradeCheck: () => request<UpgradeStatus>('POST', '/api/upgrade/check'),
  scouts: () => request<Scout[]>('GET', '/api/scouts'),
  stats: (filter: StatsFilter) => request<StatsView>('GET', `/api/stats?${statsQuery(filter)}`),
  /**
   * How much of the last day and week the Master could work (work switched on, the machine
   * awake); of the Master as a whole, whatever the stats page's range and repo.
   */
  availability: () => request<AvailabilityView>('GET', '/api/availability'),
  /**
   * A scout by hand, whichever source the repo's requirements come from (GitHub, GitLab, Gitea or
   * the backlog); `goal`: a direction it plans its iteration around, refused while the repo has an
   * iteration under way.
   */
  startScout: (repo: string, goal?: string) =>
    request<Scout>('POST', '/api/scouts', goal === undefined ? { repo } : { repo, goal }),

  /** The local backlog of the repos without GitHub (backlog.repos). */
  backlog: () => request<BacklogStatus>('GET', '/api/backlog'),
  backlogPoll: () => request<BacklogStatus>('POST', '/api/backlog/poll'),
  /** Proposals of the local backlog, newest first. */
  proposals: (opts: { repo?: string; status?: ProposalStatus; limit?: number } = {}) => {
    const q = new URLSearchParams();
    if (opts.repo !== undefined) q.set('repo', opts.repo);
    if (opts.status !== undefined) q.set('status', opts.status);
    if (opts.limit !== undefined) q.set('limit', String(opts.limit));
    const qs = q.toString();
    return request<ProposalView[]>('GET', `/api/proposals${qs ? `?${qs}` : ''}`);
  },
  /**
   * A requirement a human writes, as a proposal of author human: started (`start` true, the
   * default), its Run in the answer; or kept pending until accepted.
   */
  writeProposal: (input: RequirementInput) =>
    request<ProposalWritten>('POST', '/api/proposals', input),
  /**
   * Edits a pending proposal of its own; one a scout proposed may come back accepted already,
   * the edit having put it within auto-accept.
   */
  editProposal: (proposalId: string, edit: ProposalEdit) =>
    request<ProposalView>('PATCH', `/api/proposals/${id(proposalId)}`, edit),
  /** Accepting creates a Run whose goal is the proposal's text. */
  acceptProposal: (proposalId: string) =>
    request<ProposalAccepted>('POST', `/api/proposals/${id(proposalId)}/accept`),
  /** The reason is required; the repo's next scouts are shown it. */
  rejectProposal: (proposalId: string, reason: string) =>
    request<ProposalView>('POST', `/api/proposals/${id(proposalId)}/reject`, { reason }),
  /** A failed proposal (or step) started over: attempts from 1 again, a Run created at once. */
  restartProposal: (proposalId: string) =>
    request<ProposalRestarted>('POST', `/api/proposals/${id(proposalId)}/restart`),

  /** Iterations of both sources, newest first; `status`: any of these. */
  iterations: (
    opts: { repo?: string; status?: readonly IterationStatus[]; limit?: number } = {},
  ) => {
    const q = new URLSearchParams();
    if (opts.repo !== undefined) q.set('repo', opts.repo);
    if (opts.status !== undefined) q.set('status', opts.status.join(','));
    if (opts.limit !== undefined) q.set('limit', String(opts.limit));
    const qs = q.toString();
    return request<IterationView[]>('GET', `/api/iterations${qs ? `?${qs}` : ''}`);
  },
  iteration: (iterationId: string) =>
    request<IterationView>('GET', `/api/iterations/${id(iterationId)}`),
  /** A pending iteration of the local backlog, as a whole: its steps start by dependencies. */
  acceptIteration: (iterationId: string) =>
    request<Iteration>('POST', `/api/iterations/${id(iterationId)}/accept`),
  /** A pending iteration of the local backlog, with every step; the reason is required. */
  rejectIteration: (iterationId: string, reason: string) =>
    request<Iteration>('POST', `/api/iterations/${id(iterationId)}/reject`, { reason }),
  /** An accepted iteration of the local backlog: the Runs of its steps not done are terminated. */
  cancelIteration: (iterationId: string) =>
    request<Iteration>('POST', `/api/iterations/${id(iterationId)}/cancel`),
};

export const urls = {
  log: (attemptId: string, download = false) =>
    `/api/attempts/${id(attemptId)}/log${download ? '?download' : ''}`,
  artifact: (runId: string, artifactId: string) =>
    `/api/runs/${id(runId)}/artifacts/${id(artifactId)}`,
};
