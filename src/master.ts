import { spawn } from 'node:child_process';
import { openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { serve } from '@hono/node-server';
import type { Context, Hono } from 'hono';
import { ClaudeCodeAdapter } from './adapters/claude-code.js';
import { CodexAdapter } from './adapters/codex.js';
import { CursorAgentAdapter } from './adapters/cursor-agent.js';
import { CliChecks } from './adapters/detect.js';
import { GeminiAdapter } from './adapters/gemini.js';
import { OpenCodeAdapter } from './adapters/opencode.js';
import { agentEnv } from './adapters/process.js';
import { AgentTrials } from './adapters/trial.js';
import { type AgentAdapter, readOnlyClis as readOnlyClisOf } from './adapters/types.js';
import {
  answersAtLocalhost,
  ensureApiToken,
  isLoopbackListen,
  LoginLimiter,
  Sessions,
} from './api/auth.js';
import { createApi, type Listening } from './api/server.js';
import { defaultWebDir } from './api/static.js';
import { LocalBacklog } from './backlog/local.js';
import { Scouting } from './backlog/scouting.js';
import { brandName } from './brand.js';
import { CLI_TRAITS, type KnownCli } from './config/clis.js';
import { saveRepoSource, watcherDeps } from './config/edit.js';
import { agentEditDeps, saveAgent } from './config/edit-agents.js';
import {
  type Backoff,
  DISK_LOW_EVENT,
  DISK_OK_EVENT,
  hostTokenEnvNames,
  type RateLimitWait,
  requirementSource,
  targetBranchMovedBy,
} from './config/flow.js';
import {
  type HomePaths,
  homePaths,
  initHome,
  type LoadedConfig,
  loadConfig,
} from './config/load.js';
import { allRepoSecretValues, repoSecretValues } from './config/repo-env.js';
import { RepoWorkflows } from './config/repo-workflows.js';
import { ConfigWatcher } from './config/watch.js';
import { Engine, leftoverRelatedSnapshotsWarning } from './engine/engine.js';
import { IssueBridge } from './github/bridge.js';
import type { CodeHost } from './host/code-host.js';
import { type DiskProbe, DiskWatch, type DiskWatchTimer } from './host/disk-watch.js';
import { KeepAwake, type KeepAwakeSystem } from './host/keep-awake.js';
import { SleepWatch, type SleepWatchTimer } from './host/sleep-watch.js';
import { type Lang, lang, setLang, t } from './i18n.js';
import { RawLogPruner } from './logs/prune.js';
import { type ExecFile, type SendNotice, SystemNotifier } from './notify/system.js';
import { type Fetch, saveWebhookCurlFile, WebhookNotifier } from './notify/webhook.js';
import { backupRestoredNotice, Store } from './store/store.js';
import type { EventRow, HostPlatform, Repo } from './store/types.js';
import {
  copyUpgradeScript,
  execPathMissing,
  type UpgradePlan,
  Upgrader,
} from './upgrade/upgrader.js';
import { errorMessage, newId, nowIso, parseJson, StoppableWork } from './util.js';
import { dockerBin, sweepEnvFileDirs } from './verify/commands.js';
import { leftoverServiceGroupsWarning, removeLeftoverServiceContainers } from './verify/serve.js';
import { RepoTrials } from './verify/trial.js';
import { git, revParse } from './workspace/git.js';
import { removeLeftoverMergeDirs } from './workspace/remote-merge.js';

/**
 * The built-in adapters, with the executables config.yaml's `bins` sets, else each CLI's default
 * (`CLI_TRAITS`).
 */
export function builtinAdapters(bins: Record<string, string> = {}): AgentAdapter[] {
  const bin = (cli: KnownCli): string => bins[cli] ?? CLI_TRAITS[cli].bin;
  return [
    new ClaudeCodeAdapter(bin('claude-code')),
    new CursorAgentAdapter(bin('cursor-agent')),
    new CodexAdapter(bin('codex')),
    new GeminiAdapter(bin('gemini')),
    new OpenCodeAdapter(bin('opencode')),
  ];
}

/** CLIs with a built-in adapter. */
export const BUILTIN_CLIS = builtinAdapters().map((a) => a.cli);
/** Built-in CLIs whose adapter can run an agent read-only (`supportsReadOnly`). */
export const BUILTIN_READ_ONLY_CLIS = readOnlyClisOf(builtinAdapters());

export interface MasterOptions {
  home: string;
  /** Overrides config.yaml's port; 0 picks a free port. */
  port?: number;
  /** Replace the built-in adapters (tests use FakeAdapter). */
  adapters?: AgentAdapter[];
  /** Built dashboard directory; defaults to `<package>/dist/web`. */
  webDir?: string;
  /** Reload the configuration when its files change (default true). */
  watchConfig?: boolean;
  /** Replace GitHub's client, gh (tests use an in-memory GitHub). */
  github?: CodeHost;
  /** Replace GitLab's client, glab (tests use an in-memory GitLab). */
  gitlab?: CodeHost;
  /** Replace Gitea's client, its REST API (tests use an in-memory Gitea). */
  gitea?: CodeHost;
  /**
   * Poll GitHub, GitLab, Gitea and the local backlog on a timer (default true); tests call
   * `issues.poll()`, `gitlabIssues.poll()`, `giteaIssues.poll()` and `backlog.poll()` themselves.
   */
  pollIssues?: boolean;
  /**
   * The git checkout this Master was built from, for upgrading itself; null/omitted =
   * cannot upgrade itself. The CLI passes it when running from `dist/`.
   */
  installDir?: string | null;
  /** Check for upgrades on a timer (default true); tests call `upgrader.check()` themselves. */
  upgradeTimer?: boolean;
  /** Start the upgrade script (tests replace it); the Master closes and exits after it. */
  launchUpgrade?: (plan: UpgradePlan) => void;
  /** End the process after handing over to the upgrade script (default process.exit). */
  exit?: () => void;
  /**
   * Whether the node this Master runs on is gone, e.g. deleted by a version manager (tests
   * replace it); default: `process.execPath` no longer exists.
   */
  nodeMissing?: () => boolean;
  /** Send a system notification (tests replace it); default: the platform's (notify/system.ts). */
  notice?: SendNotice;
  /**
   * Run the system notification command of the dashboard's test notification (tests replace it);
   * default child_process.execFile.
   */
  execFile?: ExecFile;
  /** Send the webhook's requests (tests replace it); default the global fetch. */
  fetch?: Fetch;
  /**
   * Platform the API reports system notifications as supported on (default process.platform);
   * tests change it. Where they are not, the dashboard sends its own.
   */
  platform?: NodeJS.Platform;
  /**
   * The clock for reply timeouts, for the retention of raw agent logs and for telling that the
   * machine slept, in epoch milliseconds (tests move it on).
   */
  now?: () => number;
  /**
   * Where leftover env-files of containers are swept from (`sweepEnvFileDirs`); default the
   * system's temporary directory, where they are written. Tests give one of their own: the
   * machine's may hold a great many entries, gone through again by each Master they open.
   */
  envFileRoot?: string;
  /** How long the engine waits before retrying an agent that errored (tests shorten it). */
  agentRetryBackoff?: Backoff;
  /** How long a Run waits for its rate-limited agent's quota (tests shorten it). */
  rateLimitWait?: RateLimitWait;
  /** How long a Run waits for its agent's API after it could not reach it (tests shorten it). */
  unreachableWait?: Backoff;
  /**
   * How long an agent's outage (it could not reach its API) lasts before a human is told
   * (tests shorten it).
   */
  agentUnreachableNotifyAfterMs?: number;
  /**
   * How long an agent stays out of quota with Runs or scouts waiting for it before a human is
   * told (tests shorten it).
   */
  agentQuotaNotifyAfterMs?: number;
  /**
   * How often a Run blocked on uncommitted changes on its target branch looks again whether they
   * are gone (tests shorten it).
   */
  dirtyTargetCheckMs?: number;
  /**
   * How often, while a repo's target branch is broken by itself, the engine looks whether it has
   * moved on to a commit that fixes it (tests shorten it).
   */
  targetHealthCheckMs?: number;
  /**
   * Whether a Run's setup or verify command that failed for its code runs again on the Run's base
   * commit, to tell whether the target branch is broken by itself; default true (tests whose
   * verify command checks for the Run's own work, which the target branch never has, turn it off).
   */
  recheckBaseline?: boolean;
  /**
   * Language of the default config files written on first start (the CLI passes the system's);
   * omitted = the default. After that, config.yaml's `language` is the one in use.
   */
  language?: Lang;
  /**
   * Stand-ins for what the lock against sleep (keep_awake) uses of the system: the platform, how
   * its program is found and started, the timers (tests never start caffeinate or
   * systemd-inhibit). Omitted parts are the real ones.
   */
  keepAwake?: Partial<KeepAwakeSystem>;
  /**
   * The timer that looks at the clock to tell that the machine slept (tests fire it themselves);
   * default a real one, every SLEEP_CHECK_MS.
   */
  sleepTimer?: SleepWatchTimer;
  /**
   * How a path's disk and the room on it are looked at (tests give a fake one); default node:fs's
   * stat and statfs.
   */
  diskProbe?: DiskProbe;
  /**
   * The timer of the looks at the disks (tests fire it themselves); default a real one, every
   * DISK_CHECK_MS.
   */
  diskTimer?: DiskWatchTimer;
  /**
   * The peer address of a request of the API, which tells whether it comes from this machine
   * (tests give one to requests made in-process); default the connection's (`socketAddress`).
   */
  remoteAddress?: (c: Context) => string | undefined;
}

/**
 * Start scripts/self-upgrade.sh detached; it waits for this process to exit. `process.execPath`
 * may be gone (deleted by a version manager): the script then finds another node itself.
 */
function launchUpgradeScript(paths: HomePaths, port: number, plan: UpgradePlan): void {
  // Copies, so that `git pull` does not rewrite the script while bash reads it. The script
  // sources find-node.sh and webhook.sh from its own directory, so those go first.
  for (const sourced of ['find-node.sh', 'webhook.sh']) {
    copyUpgradeScript(join(plan.installDir, 'scripts', sourced), join(paths.dataDir, sourced));
  }
  const script = join(paths.dataDir, 'self-upgrade.sh');
  copyUpgradeScript(join(plan.installDir, 'scripts', 'self-upgrade.sh'), script);
  const log = openSync(join(paths.home, 'upgrade.log'), 'a');
  spawn(
    'bash',
    [
      script,
      plan.installDir,
      paths.home,
      String(process.pid),
      plan.from,
      plan.resultFile,
      process.execPath,
      String(port),
      brandName(),
      lang(),
      plan.to,
    ],
    { detached: true, stdio: ['ignore', log, log], env: process.env },
  ).unref();
}

/**
 * A file in the data directory while a Master runs, removed when it closes. Still there when the
 * next one starts, it tells that the last one ended without closing: crashed, killed (`kill -9`,
 * out of memory), or the machine went down.
 */
export function runningFile(paths: HomePaths): string {
  return join(paths.dataDir, 'master-running.json');
}

interface RunningMark {
  pid?: unknown;
  startedAt?: unknown;
  /** Tells this Master's mark from one written by another Master on the same home since. */
  token?: unknown;
}

/**
 * Records `master.restarted` if the last Master on this home did not close, then leaves this
 * one's mark. Returns the mark's token.
 */
function markRunning(paths: HomePaths, store: Store): string {
  const file = runningFile(paths);
  let previous: RunningMark | null = null;
  try {
    previous = parseJson<RunningMark>(readFileSync(file, 'utf8'), {});
  } catch {}
  if (previous) {
    store.event(null, 'master.restarted', {
      pid: typeof previous.pid === 'number' ? previous.pid : null,
      startedAt: typeof previous.startedAt === 'string' ? previous.startedAt : null,
    });
  }
  const token = newId('master');
  writeFileSync(file, `${JSON.stringify({ pid: process.pid, startedAt: nowIso(), token })}\n`);
  return token;
}

/**
 * The values masked in a webhook notification about Run `runId`, as the variables are now: its
 * repo's. One about no Run (a scout, the code host) or about a Run no longer there may quote
 * any repo's output: every registered repo's, better too much masked than a value sent.
 */
function noticeSecrets(paths: HomePaths, store: Store, runId: string | null): string[] {
  let repoId: string | undefined;
  if (runId) {
    try {
      repoId = store.getRun(runId).repoId;
    } catch {
      // Deleted meanwhile.
    }
  }
  if (repoId !== undefined) return repoSecretValues(paths, repoId);
  return allRepoSecretValues(
    paths,
    store.listRepos().map((repo) => repo.id),
  );
}

/** Removes this Master's mark: it closed. */
function unmarkRunning(paths: HomePaths, token: string): void {
  const file = runningFile(paths);
  try {
    if (parseJson<RunningMark>(readFileSync(file, 'utf8'), {}).token === token) rmSync(file);
  } catch {}
}

/** Where the Master listens beyond this machine (`Master.remoteListen`). */
export interface RemoteListen {
  /** The address it listens on: config.yaml's `listen` or the CLI's `--listen`. */
  host: string;
  /** The file of the access token, which requests from elsewhere than this machine need. */
  tokenFile: string;
  /** The token was made on this start: there was none before. */
  tokenCreated: boolean;
}

/** Wires config, store, engine and API together. */
export class Master {
  /** The HTTP servers `listen` started: on its address, and on 127.0.0.1 when that is apart. */
  private servers: Server[] = [];
  /** Token of the mark this Master left in the data directory (`runningFile`). */
  private runningToken: string | undefined;
  private readonly onEvent = (e: EventRow) => {
    // A target branch moved, merged into or pulled: the templates it keeps may have changed.
    if (targetBranchMovedBy(e.type)) void this.repoWorkflows.refresh();
    // The work switch or keep_awake may have changed: take the lock against sleep or let it go.
    if (e.type === 'master.working' || e.type === 'config.reloaded') this.keepAwake.refresh();
    // A target branch found broken by itself: the requirement to fix it is filed now, not at the
    // next poll of the repo's source. A `repeated` one is the same time broken, filed already.
    // Turning the work switch on polls every source, which files those due meanwhile.
    if (
      e.type === 'repo.target_broken' &&
      e.data.repeated !== true &&
      typeof e.data.repo === 'string'
    ) {
      this.fileTargetRepair(e.data.repo);
    }
    // Found fixed: the requirement to fix it, if fixed another way, is closed now rather than at
    // the next poll (the engine cancels its Run itself).
    if (e.type === 'repo.target_fixed' && typeof e.data.repo === 'string') {
      this.closeTargetRepairs(e.data.repo);
    }
    // A disk found low: the queued Runs record their wait for room now, not at the next kick. Fine
    // again: they start now. Not before the engine recovered the Runs the last Master left, which
    // it kicks for once done.
    if ((e.type === DISK_LOW_EVENT || e.type === DISK_OK_EVENT) && this.engineStarted) {
      this.engine.kick();
    }
  };
  /** The engine recovered the Runs the last Master left (`Engine.start`): it may be kicked. */
  private engineStarted = false;
  /** The sweeps of leftover service containers: `close` kills their docker call and waits. */
  private readonly containerSweeps = new StoppableWork();
  /** The `sweepServiceContainers` in progress; a second call joins it. */
  private sweepingContainers: Promise<string[]> | undefined;

  private constructor(
    readonly paths: HomePaths,
    readonly configWatcher: ConfigWatcher,
    /** The templates the repos keep in .ares1/workflows/, kept in step with their branches. */
    readonly repoWorkflows: RepoWorkflows,
    readonly store: Store,
    readonly engine: Engine,
    /** The scouts of every repo, whichever source their proposals go to. */
    readonly scouting: Scouting,
    /** The issues on GitHub of the repos of github.repos. */
    readonly issues: IssueBridge,
    /** The issues on GitLab of the repos of gitlab.repos; polls apart from GitHub's. */
    readonly gitlabIssues: IssueBridge,
    /** The issues on Gitea of the repos of gitea.repos; polls apart from the others. */
    readonly giteaIssues: IssueBridge,
    /** The proposals of the repos on no code host (backlog.repos). */
    readonly backlog: LocalBacklog,
    readonly notifier: SystemNotifier,
    readonly webhook: WebhookNotifier,
    readonly upgrader: Upgrader,
    readonly logPruner: RawLogPruner,
    /** Trial runs of the repos' setup and verify commands, from the dashboard. */
    readonly trials: RepoTrials,
    /** The dashboard's registrations cloning or making their repo. */
    readonly newRepos: StoppableWork,
    /** The lock against the machine sleeping while work is switched on (keep_awake). */
    readonly keepAwake: KeepAwake,
    /** Tells when the machine slept, and records it (`master.slept`). */
    readonly sleepWatch: SleepWatch,
    /** Looks how much room is left on the disks, and records a disk low or fine again. */
    readonly diskWatch: DiskWatch,
    /** Whether the adapters' CLIs are on this machine, checked in the background. */
    readonly cliChecks: CliChecks,
    /** Trial runs of the agents from the dashboard, each a tiny task in an empty directory. */
    readonly agentTrials: AgentTrials,
    readonly app: Hono,
  ) {}

  /** The configuration in use; reloaded when the files change. */
  get config(): LoadedConfig {
    return this.configWatcher.current;
  }

  /**
   * Has the source of the repo named `repoName`'s requirements (`requirementSource`) file the
   * requirement to fix its target branch if one is due, in the background: GitHub's, GitLab's or
   * Gitea's bridge opens an issue, the local backlog adds a proposal. A repo of no source gets
   * none.
   */
  private fileTargetRepair(repoName: string): void {
    const source = requirementSource(this.config.master, repoName);
    if (source === 'backlog') void this.backlog.fileTargetRepairNow(repoName);
    else if (source !== null) void this.bridgeOf(source).fileTargetRepairNow(repoName);
  }

  /**
   * Has the source of the repo named `repoName`'s requirements (`requirementSource`) close the
   * requirements to fix its target branch no longer needed, in the background: GitHub's,
   * GitLab's or Gitea's bridge closes the issue, the local backlog marks the proposal obsolete.
   */
  private closeTargetRepairs(repoName: string): void {
    const source = requirementSource(this.config.master, repoName);
    if (source === 'backlog') void this.backlog.closeTargetRepairsNow(repoName);
    else if (source !== null) void this.bridgeOf(source).closeTargetRepairsNow(repoName);
  }

  /**
   * The requirements a registered repo has already on the source of its requirements
   * (`requirementSource`), for the scout of a repo it is related to
   * (`ScoutingDeps.relatedRequirements`): GitHub's, GitLab's or Gitea's bridge gives its issues,
   * the local backlog its proposals, trusted authors only. null when it has no source in
   * config.yaml; rejects when they could not be read.
   */
  async relatedRequirements(repo: Repo): Promise<string | null> {
    const source = requirementSource(this.config.master, repo.name);
    if (source === null) return null;
    if (source === 'backlog') return this.backlog.requirementsDigest(repo);
    return this.bridgeOf(source).requirementsDigest(repo);
  }

  /** The bridge of the code host's issues. */
  private bridgeOf(platform: HostPlatform): IssueBridge {
    switch (platform) {
      case 'github':
        return this.issues;
      case 'gitlab':
        return this.gitlabIssues;
      case 'gitea':
        return this.giteaIssues;
    }
  }

  /**
   * Removes the containers of the services (`serve: true` stages, trials) a previous Master left
   * behind, having stopped before it removed them (`removeLeftoverServiceContainers`): those
   * labelled as this home's, of no Run executing now and of no repo trying now. Called with the
   * leftover worktrees: at start, once the engine has recovered the Runs, and then daily. A
   * recovered Run's service starts anew in a container of the same name, which goes first, so
   * one the sweep leaves to an executing Run never outlives its next start. docker is called
   * only when a repo registered an image (`Repo.container`), or when this Master has started a
   * service in a container that no sweep has seen gone since (`Store.serviceContainersUsed`), so
   * that what a repo left is still swept once its image was dropped or the repo removed; with
   * neither, no service runs in a container nor can one be left. With no repo registering an
   * image, a sweep that leaves none of this home's service containers there (none kept for a Run
   * executing or a repo trying, none it could not remove) clears that mark, and docker is not
   * called again until a service starts in a container. Through the docker executable
   * config.yaml names (`dockerBin`), with the agents' environment (no GitHub or GitLab
   * credentials); without it, nothing to do, and the mark stays. A call while one is in progress
   * joins it. Resolves with the names removed; rejects naming the containers it could not
   * remove, or when docker does not answer.
   */
  sweepServiceContainers(): Promise<string[]> {
    const imaged = () => this.store.listRepos().some((repo) => repo.container);
    this.sweepingContainers ??= this.containerSweeps
      // Async, so that the store failing rejects rather than throws into the pruner's round.
      .run(async (signal) => {
        if (!imaged() && !this.store.serviceContainersUsed) return [];
        const { removed, remaining } = await removeLeftoverServiceContainers({
          bin: dockerBin(this.config.master.bins),
          env: agentEnv(
            process.env,
            this.paths.agentGhConfigDir,
            {},
            {
              dropEnv: hostTokenEnvNames(this.config.master),
            },
          ),
          home: this.paths.home,
          activeRunIds: () => this.engine.activeRunIds,
          trying: () => this.trials.trying(),
          signal,
        });
        // Read again, not before: while a repo registers an image, a service may start in a
        // container of it at any time.
        if (!remaining && !imaged()) this.store.setServiceContainersUsed(false);
        return removed;
      })
      .finally(() => {
        this.sweepingContainers = undefined;
      });
    return this.sweepingContainers;
  }

  /** Open the home directory, load config and recover state. Throws if config.yaml is invalid. */
  static async open(opts: MasterOptions): Promise<Master> {
    const paths = homePaths(opts.home);
    if (opts.language) setLang(opts.language);
    initHome(paths);
    const knownClis = opts.adapters ? opts.adapters.map((a) => a.cli) : BUILTIN_CLIS;
    const readOnlyClis = opts.adapters ? readOnlyClisOf(opts.adapters) : BUILTIN_READ_ONLY_CLIS;
    const initial = loadConfig(paths, knownClis, readOnlyClis);
    // For the scripts that notify when this Master is down (keepalive.sh, self-upgrade.sh).
    saveWebhookCurlFile(paths.home, initial.master);
    const adapters = new Map(
      (opts.adapters ?? builtinAdapters(initial.master.bins)).map((a) => [a.cli, a]),
    );
    // The executables the adapters were made with: a change of `bins` needs a restart, so a reload
    // only looks again whether they are there. `--version` gets the agents' environment (no code
    // host credentials) through `agentEnv` rather than `prepareAgentEnv`, whose emptying of the
    // agents' gh config directory is for agents and the commands run on their work, so that one
    // does not inherit a login another wrote there. `--version` is neither: it runs no repo's
    // code nor any agent's, never calls gh, and its GH_TOKEN, which gh takes before any login kept
    // in that directory, is an invalid one all the same.
    const cliChecks = new CliChecks([...adapters.values()], {
      env: agentEnv(
        process.env,
        paths.agentGhConfigDir,
        {},
        {
          dropEnv: hostTokenEnvNames(initial.master),
        },
      ),
      now: opts.now,
    });
    const store = new Store(paths.dbFile);
    if (store.restoredBackup) console.warn(backupRestoredNotice(store.restoredBackup));
    const watcher = new ConfigWatcher(
      paths,
      knownClis,
      initial,
      (change) => {
        if (change.type === 'reloaded') {
          // A reload that failed keeps the configuration in use, and so the file.
          saveWebhookCurlFile(paths.home, change.config.master);
          store.event(null, 'config.reloaded', {
            errors: Object.keys(change.config.errors).length,
          });
          // A higher concurrency.per_repo or concurrency.max_runs starts queued Runs at once; a
          // lower one stops no executing Run, only starts none until fewer execute.
          engine.kick();
          // In the background: a CLI may have been installed since, to go with the new agents.
          void cliChecks.refresh();
        } else {
          store.event(null, 'config.reload_failed', { message: change.message });
        }
      },
      readOnlyClis,
    );
    const config = () => watcher.current;
    // The first read, at startup, is taken without telling: telling kicks the engine, which must
    // not start queued Runs before it has recovered them.
    let started = false;
    const repoWorkflows = new RepoWorkflows({
      repos: () => store.listRepos(),
      apply: (sources) => watcher.setRepoSources(sources, { notify: started }),
      applyRemotes: (remotes) => watcher.setRepoRemotes(remotes, { notify: started }),
      warn: (message) => console.warn(message),
    });
    const refreshTemplates = () => repoWorkflows.refresh();
    const nodeMissing = opts.nodeMissing ?? execPathMissing;
    const engine = new Engine({
      store,
      paths,
      config,
      adapters,
      now: opts.now,
      agentRetryBackoff: opts.agentRetryBackoff,
      rateLimitWait: opts.rateLimitWait,
      unreachableWait: opts.unreachableWait,
      agentUnreachableNotifyAfterMs: opts.agentUnreachableNotifyAfterMs,
      agentQuotaNotifyAfterMs: opts.agentQuotaNotifyAfterMs,
      dirtyTargetCheckMs: opts.dirtyTargetCheckMs,
      targetHealthCheckMs: opts.targetHealthCheckMs,
      recheckBaseline: opts.recheckBaseline,
      nodeMissing,
      // The DiskWatch is made below: the engine asks for a look only while it drives a Run, which
      // it starts doing once the Master is open.
      checkDisks: () => diskWatch.check(),
    });
    const installDir = opts.installDir ?? null;
    // Where the install directory pulls from tells which registered repo is the Master's source.
    const originUrl = installDir
      ? await git(installDir, ['remote', 'get-url', 'origin']).catch(() => null)
      : null;
    const masterOrigin = installDir && originUrl ? { installDir, url: originUrl } : null;
    const scouting = new Scouting({
      store,
      engine,
      paths,
      config,
      adapters,
      masterOrigin,
      // The bridges and the local backlog are made below, and the Master with them, before any
      // scout can start: read when a scout asks.
      relatedRequirements: async (repo) => {
        if (!master) {
          throw new Error(t({ zh: 'Master 还没有打开', en: 'The Master is not open yet' }));
        }
        return master.relatedRequirements(repo);
      },
    });
    // One bridge per code host: each polls, keeps its timers and records its errors on its own.
    const bridge = (platform: HostPlatform, host: CodeHost | undefined) =>
      new IssueBridge({
        store,
        engine,
        paths,
        config,
        scouting,
        platform,
        host,
        nodeMissing,
        refreshTemplates,
      });
    const issues = bridge('github', opts.github);
    const gitlabIssues = bridge('gitlab', opts.gitlab);
    const giteaIssues = bridge('gitea', opts.gitea);
    const backlog = new LocalBacklog({
      store,
      engine,
      paths,
      config,
      scouting,
      nodeMissing,
      refreshTemplates,
    });
    const notifier = new SystemNotifier(store, config, opts.notice);
    const webhook = new WebhookNotifier(store, config, {
      fetch: opts.fetch,
      secrets: (runId) => noticeSecrets(paths, store, runId),
    });
    let master: Master | undefined;
    const upgrader = new Upgrader({
      store,
      engine,
      paths,
      config,
      installDir,
      busy: () => scouting.running,
      nodeMissing,
      now: opts.now,
      launch: async (plan) => {
        const launch =
          opts.launchUpgrade ?? ((p) => launchUpgradeScript(paths, master?.port ?? 0, p));
        launch(plan);
        await master?.close();
        (opts.exit ?? (() => process.exit(0)))();
      },
    });
    const version = installDir ? await revParse(installDir, 'HEAD').catch(() => null) : null;
    // The baseline rechecks' worktrees and temporary directories are named like a trial's: the
    // trials' sweep leaves those of the repos rechecking alone.
    const trials = new RepoTrials({
      store,
      paths,
      config,
      busy: () => engine.rechecks.rechecking(),
    });
    // The engine's adapters, and what the checks found of their CLIs: a CLI known missing is not
    // started.
    const agentTrials = new AgentTrials({
      store,
      paths,
      config,
      adapters,
      clis: () => cliChecks.list(),
      now: opts.now,
    });
    const newRepos = new StoppableWork();
    const keepAwake = new KeepAwake({
      enabled: () => watcher.current.master.keep_awake,
      working: () => store.working,
      unavailable: (data) => {
        store.event(null, 'master.keep_awake_unavailable', data);
      },
      system: opts.keepAwake,
    });
    const sleepWatch = new SleepWatch({ store, now: opts.now, timer: opts.sleepTimer });
    // Leftover worktrees of failed and cancelled Runs, and of trials a Master stopped in, go with
    // the raw logs: at start, once the engine has recovered the Runs, and then daily; so do the
    // temporary directories of the Runs not executing and of those trials, the related repo
    // snapshots of the Runs that ended, the services a Master stopped in, their process groups on
    // this machine and their containers, and the env-files of containers left a day in the
    // system's temporary directory. Settled together, which a round for a disk recorded low waits
    // for before it looks at the disk again.
    const logPruner = new RawLogPruner(store, opts.now, () =>
      Promise.allSettled([
        engine.sweepLeftoverServiceGroups().catch((err) => {
          console.warn(leftoverServiceGroupsWarning(err));
        }),
        engine.sweepLeftoverWorkspaces().catch((err) => {
          console.warn(
            t({
              zh: `[工作目录] 补删失败尝试和改过需求的旧 Run 留下的工作目录失败：${errorMessage(err)}`,
              en: `[workspaces] Could not remove the leftover working directories of failed attempts and of Runs whose issue changed: ${errorMessage(err)}`,
            }),
          );
        }),
        engine.sweepLeftoverRunTmpDirs().catch((err) => {
          console.warn(
            t({
              zh: `[临时目录] 补删不在执行中的 Run 留下的临时目录失败：${errorMessage(err)}`,
              en: `[temporary directories] Could not remove the leftover temporary directories of Runs not executing: ${errorMessage(err)}`,
            }),
          );
        }),
        engine.sweepLeftoverRelatedSnapshots().catch((err) => {
          console.warn(leftoverRelatedSnapshotsWarning(err));
        }),
        trials.sweepLeftovers().catch((err) => {
          console.warn(
            t({
              zh: `[工作目录] 补删试运行留下的工作目录和临时目录失败：${errorMessage(err)}`,
              en: `[workspaces] Could not remove the leftover working and temporary directories of trials: ${errorMessage(err)}`,
            }),
          );
        }),
        master?.sweepServiceContainers().catch((err) => {
          console.warn(
            t({
              zh: `[容器] 补删服务留下的容器失败：${errorMessage(err)}`,
              en: `[containers] Could not remove the leftover containers of services: ${errorMessage(err)}`,
            }),
          );
        }),
        sweepEnvFileDirs({ root: opts.envFileRoot, now: (opts.now ?? Date.now)() }).catch((err) => {
          console.warn(
            t({
              zh: `[容器] 补删系统临时目录里留下的 env-file 目录（ares1-env-*）失败：${errorMessage(err)}`,
              en: `[containers] Could not remove the leftover env-file directories (ares1-env-*) in the system's temporary directory: ${errorMessage(err)}`,
            }),
          );
        }),
      ]),
    );
    // A disk just recorded low: the round above right away, and when it is the data directory's,
    // the raw logs of the Runs and scouts that are over too, oldest first, until it has room
    // enough again.
    const dataDir = resolve(paths.home);
    const diskWatch = new DiskWatch({
      store,
      paths,
      probe: opts.diskProbe,
      timer: opts.diskTimer,
      onLow: (disk) => {
        void logPruner.roundNow({
          key: disk.key,
          holdsLogs: disk.paths.includes(dataDir),
          freeBytes: async () => (await disk.look()).freeBytes,
        });
      },
    });
    const app = createApi({
      store,
      engine,
      issues,
      gitlabIssues,
      giteaIssues,
      backlog,
      upgrader,
      trials,
      paths,
      newRepos,
      version,
      config,
      configStatus: () => watcher.status(),
      webDir: opts.webDir ?? defaultWebDir(),
      platform: opts.platform,
      webhook,
      execFile: opts.execFile,
      now: opts.now,
      reposChanged: refreshTemplates,
      saveRepoSource: (repo, input) => {
        saveRepoSource(watcherDeps(watcher, paths.configFile), repo, input);
      },
      saveAgent: (change) => saveAgent(agentEditDeps(watcher, paths.agentsFile), change),
      clis: cliChecks,
      agentTrials,
      keepAwake: () => keepAwake.state(),
      disks: () => diskWatch.disks(),
      sessions: new Sessions(opts.now),
      loginLimiter: new LoginLimiter(opts.now),
      remoteAddress: opts.remoteAddress,
      listening: () => master?.listening ?? null,
    });
    master = new Master(
      paths,
      watcher,
      repoWorkflows,
      store,
      engine,
      scouting,
      issues,
      gitlabIssues,
      giteaIssues,
      backlog,
      notifier,
      webhook,
      upgrader,
      logPruner,
      trials,
      newRepos,
      keepAwake,
      sleepWatch,
      diskWatch,
      cliChecks,
      agentTrials,
      app,
    );
    // In the background, neither opening nor listening waits for it: GET /api/config tells the
    // CLIs as checking meanwhile.
    void cliChecks.refresh();
    // Before the engine recovers the Runs the last Master left, so that the event comes first.
    master.runningToken = markRunning(paths, store);
    notifier.start();
    webhook.start();
    // The Runs the engine recovers and the first poll see the templates the repos keep.
    await refreshTemplates();
    started = true;
    store.bus.on('event', master.onEvent);
    // As the work switch and keep_awake are; after an upgrade or a restart, the new Master's.
    keepAwake.refresh();
    // From now on: the time before this Master started, it cannot tell whether the machine slept.
    sleepWatch.start();
    // A look now, in the background (a slow disk holds nothing up), then every DISK_CHECK_MS.
    diskWatch.start();
    await engine.start();
    // A disk found low or fine again kicks the engine from now on: its start kicked once done, by
    // the disks' events recorded until then.
    master.engineStarted = true;
    // Before the polls, which may start scouts: the scouts the last Master left are put to rest.
    await scouting.start();
    // Once for every registered repo, whichever source it takes its requirements from: the
    // bridges and the local backlog all merge a remote's commits in such worktrees.
    await removeLeftoverMergeDirs(store);
    issues.start({ poll: opts.pollIssues !== false });
    gitlabIssues.start({ poll: opts.pollIssues !== false });
    giteaIssues.start({ poll: opts.pollIssues !== false });
    backlog.start({ poll: opts.pollIssues !== false });
    upgrader.start({ timer: opts.upgradeTimer !== false });
    logPruner.start();
    if (opts.watchConfig !== false) watcher.start();
    return master;
  }

  /** The port the HTTP server listens on; 0 before `listen`. */
  port = 0;

  /**
   * Where `listen` listens beyond this machine, and the file of the access token requests from
   * elsewhere need; null before `listen`, or when it listens on a loopback address only. Never
   * the token itself.
   */
  remoteListen: RemoteListen | null = null;

  /** The address `listen` listens on; null before it does. */
  private listenHost: string | null = null;

  /** Where `listen` listens (GET /api/access); null before it does. */
  get listening(): Listening | null {
    if (this.listenHost === null) return null;
    return { host: this.listenHost, port: this.port, remote: this.remoteListen !== null };
  }

  /**
   * Start the HTTP server on `host` (default config.yaml's `listen`). Other than a loopback
   * address, the access token is made first when there is none, so that it exists before any
   * request from elsewhere comes. Unless the server answers at 127.0.0.1 already (bound to it or
   * to every address), the same port is listened on there too, where the scripts look for the
   * Master. Resolves with the dashboard's URL on 127.0.0.1; rejects, listening nowhere, when
   * either address cannot be listened on.
   */
  async listen(port = this.config.master.port, host = this.config.master.listen): Promise<string> {
    const token = isLoopbackListen(host) ? null : ensureApiToken(this.paths);
    try {
      const bound = await this.serveOn(host, port);
      if (!answersAtLocalhost(bound.address)) await this.serveOn('127.0.0.1', bound.port);
      this.port = bound.port;
    } catch (err) {
      await this.closeServers();
      throw err;
    }
    this.remoteListen = token ? { host, tokenFile: token.file, tokenCreated: token.created } : null;
    this.listenHost = host;
    return `http://127.0.0.1:${this.port}`;
  }

  /** Starts a server of the API on `hostname`:`port`; resolves with where it is bound. */
  private serveOn(hostname: string, port: number): Promise<AddressInfo> {
    return new Promise((resolve, reject) => {
      const server = serve({ fetch: this.app.fetch, hostname, port }, resolve) as Server;
      server.once('error', reject);
      this.servers.push(server);
    });
  }

  /** Closes every server `listen` started, cutting the connections still open. */
  private async closeServers(): Promise<void> {
    const servers = this.servers.splice(0);
    await Promise.all(
      servers.map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections?.();
          }),
      ),
    );
  }

  /**
   * Graceful shutdown: let the lock against sleep go, record the sleep of the machine not recorded
   * yet, stop the active agents (their Runs are requeued), let the webhook notifications already
   * sent finish (at most the webhook's timeout), close server and database.
   */
  async close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = this.doClose();
    return this.closing;
  }

  private closing: Promise<void> | undefined;

  private async doClose(): Promise<void> {
    this.store.bus.off('event', this.onEvent);
    this.keepAwake.stop();
    // While the store is open: a sleep it saw and had not recorded yet is recorded now.
    this.sleepWatch.stop();
    // A look in progress records nothing once the store may be closing.
    this.diskWatch.stop();
    this.configWatcher.stop();
    this.upgrader.stop();
    this.logPruner.stop();
    this.notifier.stop();
    // Meanwhile the rest stops: the webhook notifications already sent get through (or their
    // failure is recorded) before the store closes, at most the webhook's timeout later. Never
    // rejects.
    const drained = this.webhook.drain();
    // Together: the scouts record that they were cut short and delete their temporary worktrees
    // while the bridges and the local backlog finish their rounds; the trials' commands are
    // killed and their worktrees deleted; the agents' trials have their CLIs stopped, are recorded
    // and their temporary directories deleted; the clones of repos being registered are stopped,
    // with the programs git started, and what they cloned removed; the docker call of a sweep of
    // leftover service containers is killed, the rest left to the next Master's.
    await Promise.all([
      this.issues.stop(),
      this.gitlabIssues.stop(),
      this.giteaIssues.stop(),
      this.backlog.stop(),
      this.scouting.stop(),
      this.trials.stop(),
      this.agentTrials.stop(),
      this.newRepos.stop(),
      this.containerSweeps.stop(),
      this.cliChecks.stop(),
    ]);
    await this.engine.stop();
    await this.repoWorkflows.stop();
    await this.closeServers();
    await drained;
    this.store.close();
    if (this.runningToken) unmarkRunning(this.paths, this.runningToken);
  }
}
