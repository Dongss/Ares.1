import { cpSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import type { AgentInput } from '../src/api/types.js';
import { defaultConfigYaml } from '../src/config/defaults.js';
import {
  type AgentChange,
  AgentEditConflict,
  AgentEditInvalid,
  AgentInUseError,
  AgentNotFound,
  agentEditDeps,
  agentUses,
  editAgent,
  reloadFailedWarning,
  saveAgent,
} from '../src/config/edit-agents.js';
import {
  AGENT_QUOTA_NOTIFY_AFTER_MS,
  AGENT_UNREACHABLE_NOTIFY_AFTER_MS,
  agentOutage,
  agentQuotaLimit,
  attemptApiContact,
  attemptLimitEvent,
  attemptsAllowed,
  authorDecides,
  BASELINE_RECHECK_WORD,
  backoffMs,
  baselineRecheckKey,
  baselineRecheckWorktreeName,
  budgetPauses,
  changeRequestTerms,
  childReady,
  chooseStageAgent,
  ciCheckLink,
  conflictBlocker,
  containerImageProblem,
  deliversByPr,
  discussionReplyWait,
  effectiveDependencies,
  GITHUB_TOKEN_VARS,
  GITLAB_TOKEN_VARS,
  gitRemoteNameProblem,
  holdsScout,
  humanAskedToTry,
  ITERATION_OPEN_STATUSES,
  isAutoAcceptable,
  isGiteaRepoPath,
  issueRunOverrides,
  iterationKind,
  iterationProgress,
  iterationStatusOf,
  knownQuotaWait,
  leftoverRelatedSnapshots,
  leftoverRunTmpDirs,
  leftoverServiceContainers,
  leftoverTrialWorktrees,
  leftoverWorkspaces,
  levelRank,
  limitedScout,
  loopsExhausted,
  MAX_CONTAINER_IMAGE_LENGTH,
  MAX_GIT_REMOTE_NAME_LENGTH,
  MAX_ITERATION_CHILDREN,
  MAX_TOUCHES,
  normalizeTouches,
  outageEventDue,
  outageTold,
  outcomesInARow,
  plansStage,
  proposalAwaitingRedo,
  proposalEditable,
  proposalRedoAllowed,
  proposalRedoDueAt,
  proposalRestartable,
  quotaAnsweredAt,
  quotaEventDue,
  quotaLimitEventsFrom,
  quotaNotifyAt,
  quotaRestoredAt,
  quotaTold,
  RATE_LIMIT_WAIT,
  REDO_BACKOFF_MAX_HOURS,
  RELATED_SNAPSHOTS_EVENT,
  rateLimitDelayMs,
  recordedLimitWait,
  redoDelayMs,
  redoDueAfter,
  redoDueAt,
  relatedSnapshotName,
  relatedSnapshotsData,
  relatedSnapshotsDue,
  repoDeliversByPr,
  requirementSource,
  resolveTemplate,
  roomUnderMaxRuns,
  runPlatform,
  runsAgent,
  runsNoCommands,
  type ScoutAgentState,
  SERVICE_CONTAINER_PREFIX,
  scoutAgentChoice,
  scoutAgentOrder,
  scoutAgentsWait,
  scoutApiContact,
  scoutBackoff,
  scoutFailureStreak,
  scoutLimitWait,
  scoutStartAgent,
  scoutWaitingSince,
  scoutWaitKind,
  serviceContainerName,
  sourceConfigKey,
  sourcePollMinutes,
  splitUnfinishedRuns,
  stageAgentIds,
  startOrder,
  TARGET_BROKEN_CHECKS_MAX,
  TARGET_BROKEN_TAIL_MAX,
  TARGET_CI_EVENT,
  TARGET_CI_LOGS_MAX,
  TARGET_CI_STATES,
  TARGET_HEALTH_EVENTS,
  TARGET_WAIT_EVENT,
  type TargetHealth,
  TRIAL_SERVICE_CONTAINER_PREFIX,
  TRIAL_WORKTREE_PREFIX,
  targetBranchHealth,
  targetBrokenStart,
  targetBrokenTail,
  targetBrokenToRecord,
  targetCiChanged,
  targetCiData,
  targetCiDetailsData,
  targetCiHealthChange,
  targetCiOf,
  targetCiOutput,
  targetCiPlatform,
  targetCiState,
  targetWaitData,
  targetWaitLifted,
  templateSplits,
  touchesOverlap,
  trialServiceContainerName,
  trialWorktreeName,
  trialWorktreeRepo,
  UNREACHABLE_WAIT,
  unmetDependencies,
  waitsForMaxRuns,
  waitsForTargetFix,
} from '../src/config/flow.js';
import {
  backlogConfigKey,
  ConfigError,
  findTemplate,
  giteaConfigKey,
  githubConfigKey,
  gitlabConfigKey,
  homePaths,
  initHome,
  type LoadedConfig,
  loadConfig,
  type RepoRemotes,
  type RepoTemplateSource,
  relatedSnapshotsDir,
} from '../src/config/load.js';
import {
  agentEffort,
  BacklogRepoSchema,
  defaultRollbackTarget,
  effectiveStage,
  failTarget,
  GiteaRepoSchema,
  GitHubRepoSchema,
  GitLabRepoSchema,
  listenAddressProblem,
  ProposalSourceSchema,
  replyTimeoutHours,
  rollbackTarget,
  stageVerifyCommands,
  TemplateSchema,
  type WorkflowTemplate,
} from '../src/config/schema.js';
import { ConfigWatcher } from '../src/config/watch.js';
import { setLang } from '../src/i18n.js';
import { BUILTIN_CLIS, BUILTIN_READ_ONLY_CLIS } from '../src/master.js';
import {
  type AssessmentEntry,
  type Attempt,
  type BlockKind,
  DIFFICULTIES,
  type Difficulty,
  type DiscussionEntry,
  type IterationChild,
  type IterationChildStatus,
  type IterationStatus,
  type Proposal,
  type RedoState,
  type Run,
  type RunStatus,
  type Scout,
  type ScoutProposal,
  TARGET_BROKEN_PHASES,
} from '../src/store/types.js';
import { ASSESS_WORKFLOW_YAML, TEST_WORKFLOW_YAML, tmpDir, writeFile } from './helpers.js';

afterEach(() => setLang('zh'));

function home(): ReturnType<typeof homePaths> {
  const paths = homePaths(tmpDir('ares1-cfg-'));
  initHome(paths);
  return paths;
}

describe('config', () => {
  it('initHome writes usable defaults: two Claude agents and the self-dev template', () => {
    const paths = home();
    expect(readdirSync(paths.workflowsDir)).toEqual(['self-dev.yaml']);
    const cfg = loadConfig(paths, ['claude-code'], ['claude-code']);
    expect(cfg.errors).toEqual({});
    expect(cfg.warnings).toEqual({});
    expect([...cfg.agents.keys()]).toEqual(['claude-coder', 'claude-reviewer']);
    const coder = cfg.agents.get('claude-coder');
    expect(coder?.model).toBe('opus');
    expect(coder?.effort).toBe('xhigh');
    expect(cfg.master.port).toBe(4870);
    expect(cfg.master.defaults.timeout_minutes).toBe(60);
    const comments = readFileSync(paths.configFile, 'utf8');
    expect(comments.startsWith('# 战神一号全局配置。')).toBe(true);
    expect(comments).toContain('说明见战神一号仓库的 docs/running/github.md');
    const t = cfg.templates.get('self-dev');
    expect(t?.stages.map((s) => `${s.id}:${s.kind}`)).toEqual([
      'assess:assess',
      'implement:agent',
      'review:review',
      'e2e:acceptance',
      'merge:merge',
    ]);
    // Acceptance against the repo's service, by an agent that may run commands; a failure goes back
    // to coding with what failed.
    const e2e = t?.stages.find((s) => s.id === 'e2e');
    expect(e2e).toMatchObject({
      name: '验收',
      agent: 'claude-reviewer',
      serve: true,
      on_fail: 'implement',
      inputs: ['assessment'],
    });
    // Nobody replying to the assessment does not stop the Run for good.
    expect(t?.stages[0]?.reply_timeout_hours).toBe(24);
    // Coding and review work from the requirement as the assessment confirmed it.
    expect(t?.stages.find((s) => s.id === 'implement')?.inputs).toEqual(['assessment']);
    expect(t?.stages.find((s) => s.id === 'review')?.inputs).toEqual(['diff', 'assessment']);
    // Coding is split into steps when the assessment sized the requirement L.
    expect(t?.stages.find((s) => s.id === 'implement')?.planning).toBe('auto');
    // The assessment runs read-only, which only some CLIs can.
    expect(loadConfig(paths, ['claude-code']).errors['workflows/self-dev.yaml']?.[0]).toMatch(
      /assess（需求评估）阶段要以只读方式运行/,
    );
  });

  it('initHome writes the English defaults the same way, without Chinese left', () => {
    setLang('en');
    const paths = home();
    const text = readFileSync(join(paths.workflowsDir, 'self-dev.yaml'), 'utf8');
    expect(text).not.toMatch(/[一-鿿]/);
    const cfg = loadConfig(paths, ['claude-code'], ['claude-code']);
    expect(cfg.errors).toEqual({});
    expect(cfg.warnings).toEqual({});
    const t = cfg.templates.get('self-dev');
    expect(t?.stages.map((s) => `${s.id}:${s.kind}`)).toEqual([
      'assess:assess',
      'implement:agent',
      'review:review',
      'e2e:acceptance',
      'merge:merge',
    ]);
    expect(t?.stages.find((s) => s.id === 'e2e')).toMatchObject({
      name: 'Acceptance',
      agent: 'claude-reviewer',
      serve: true,
      on_fail: 'implement',
    });
  });

  it('does not overwrite existing files', () => {
    const paths = home();
    writeFile(paths.configFile, 'port: 5000\n');
    initHome(paths);
    expect(readFileSync(paths.configFile, 'utf8')).toBe('port: 5000\n');
  });

  it("leaves workflows/ empty once its templates were deleted, to use the repos' own", () => {
    const paths = home();
    rmSync(join(paths.workflowsDir, 'self-dev.yaml'));
    // Every start runs it: a template written again would override the repo's of the same id.
    initHome(paths);
    expect(readdirSync(paths.workflowsDir)).toEqual([]);
    expect(loadConfig(paths, ['claude-code'], ['claude-code']).templates.size).toBe(0);
    // A home without workflows/ is new, and gets the default again.
    rmSync(paths.workflowsDir, { recursive: true });
    initHome(paths);
    expect(readdirSync(paths.workflowsDir)).toEqual(['self-dev.yaml']);
  });

  it('an invalid config.yaml stops the Master', () => {
    const paths = home();
    writeFile(paths.configFile, 'port: "abc"\n');
    expect(() => loadConfig(paths, ['claude-code'])).toThrow(ConfigError);
    writeFile(paths.configFile, 'port: [\n');
    expect(() => loadConfig(paths, ['claude-code'])).toThrow(/YAML/);
  });

  it('warns about unknown keys of config.yaml and ignores them instead of failing', () => {
    const paths = home();
    writeFile(
      paths.configFile,
      `port: 4900
upgarde: { auto: true }
notfy: { system: true }
defaults:
  timeout_minute: 5
  command_timeout_minutes: 10
`,
    );
    const cfg = loadConfig(paths, ['claude-code'], ['claude-code']);
    expect(cfg.master.port).toBe(4900);
    expect(cfg.master.upgrade.auto).toBe(false);
    expect(cfg.master.notify.system).toBe(false);
    expect(cfg.master.defaults).toEqual({ timeout_minutes: 60, command_timeout_minutes: 10 });
    expect(cfg.warnings['config.yaml']).toEqual([
      '未知的配置项 upgarde，已忽略（是不是写错了？可用：language、port、listen、dashboard_url、bins、defaults、concurrency、github、gitlab、gitea、backlog、notify、upgrade、keep_awake）',
      '未知的配置项 notfy，已忽略（是不是写错了？可用：language、port、listen、dashboard_url、bins、defaults、concurrency、github、gitlab、gitea、backlog、notify、upgrade、keep_awake）',
      '未知的配置项 defaults.timeout_minute，已忽略（是不是写错了？可用：timeout_minutes、command_timeout_minutes）',
    ]);
    expect(cfg.errors).toEqual({});
  });

  it('reports configuration problems in English when config.yaml says so', () => {
    const paths = home();
    writeFile(paths.configFile, 'language: en\nupgarde: { auto: true }\n');
    writeFile(
      paths.agentsFile,
      'agents:\n  c: { cli: nope, model: m }\n  d: { cli: claude-code }\n',
    );
    writeFile(join(paths.workflowsDir, 'bad.yaml'), 'id: bad\nname: Bad\nstages:\n  - id: Bad\n');
    try {
      const cfg = loadConfig(paths, ['claude-code'], ['claude-code']);
      expect(cfg.warnings['config.yaml']?.[0]).toMatch(
        /^Unknown setting upgarde, ignored \(a typo\? Available: language, port, /,
      );
      expect(cfg.errors['agents.yaml#c']).toEqual([
        'Unsupported cli: nope (available: claude-code)',
      ]);
      // zod's own messages follow the language too.
      expect(cfg.errors['agents.yaml#d']).toEqual([
        'model: Invalid input: expected string, received undefined',
      ]);
      expect(cfg.errors['workflows/bad.yaml']).toEqual([
        'stages.0.id: a stage id may only contain lowercase letters, digits, - and _',
      ]);
    } finally {
      // Back to the default language, zod's messages included, for the other tests.
      writeFile(paths.configFile, 'port: 4870\n');
      loadConfig(paths, ['claude-code']);
    }
  });

  it('a config.yaml with only known keys has no warnings', () => {
    const paths = home();
    writeFile(
      paths.configFile,
      `port: 4870
bins: { claude-code: /opt/bin/claude }
defaults: { timeout_minutes: 30, command_timeout_minutes: 10 }
concurrency: { per_repo: 2 }
github:
  account: me
  poll_minutes: 5
  repos:
    app: { template: self-dev, push: true }
backlog:
  poll_minutes: 10
  repos:
    local: { template: self-dev }
notify: { system: true }
upgrade: { auto: true }
`,
    );
    const cfg = loadConfig(paths, ['claude-code'], ['claude-code']);
    expect(cfg.warnings).toEqual({});
    expect(cfg.errors).toEqual({});
    // An empty file has no keys at all.
    writeFile(paths.configFile, '');
    expect(loadConfig(paths, ['claude-code'], ['claude-code']).warnings).toEqual({});
    // Strict sections still reject typos: unlike the top level, they never ignored them.
    writeFile(paths.configFile, 'upgrade: { autto: true }\n');
    expect(() => loadConfig(paths, ['claude-code'])).toThrow(/autto/);
  });

  it('executes one Run of a repo at a time by default, more with concurrency.per_repo', () => {
    const paths = home();
    // The default config.yaml leaves it out.
    expect(loadConfig(paths, ['claude-code']).master.concurrency).toEqual({ per_repo: 1 });
    writeFile(paths.configFile, 'concurrency: {}\n');
    expect(loadConfig(paths, ['claude-code']).master.concurrency).toEqual({ per_repo: 1 });
    writeFile(paths.configFile, 'concurrency: { per_repo: 3 }\n');
    const cfg = loadConfig(paths, ['claude-code'], ['claude-code']);
    expect(cfg.master.concurrency.per_repo).toBe(3);
    expect(cfg.warnings).toEqual({});
    // At least one, a whole number; a typo in the section is an error, as in the other sections.
    for (const bad of ['0', '-1', '1.5', '"2"', 'null']) {
      writeFile(paths.configFile, `concurrency: { per_repo: ${bad} }\n`);
      expect(() => loadConfig(paths, ['claude-code']), bad).toThrow(/concurrency\.per_repo/);
    }
    writeFile(paths.configFile, 'concurrency: { per_rep: 2 }\n');
    expect(() => loadConfig(paths, ['claude-code'])).toThrow(/per_rep/);
  });

  it('keeps the machine awake unless keep_awake is false, as the default config.yaml shows', () => {
    const paths = home();
    expect(loadConfig(paths, ['claude-code']).master.keep_awake).toBe(true);
    for (const language of ['zh', 'en'] as const) {
      setLang(language);
      const text = defaultConfigYaml();
      // Shown commented out, set the other way round.
      expect(text.split('\n')).toContain('# keep_awake: false');
      writeFile(paths.configFile, text.replace('# keep_awake: false', 'keep_awake: false'));
      const cfg = loadConfig(paths, ['claude-code'], ['claude-code']);
      expect(cfg.master.keep_awake).toBe(false);
      expect(cfg.warnings).toEqual({});
    }
    setLang('zh');
    writeFile(paths.configFile, 'keep_awake: "no"\n');
    expect(() => loadConfig(paths, ['claude-code'])).toThrow(/keep_awake/);
  });

  it('listens on 127.0.0.1 unless listen says otherwise, as the default config.yaml shows', () => {
    const paths = home();
    expect(loadConfig(paths, ['claude-code']).master.listen).toBe('127.0.0.1');
    for (const language of ['zh', 'en'] as const) {
      setLang(language);
      const text = defaultConfigYaml();
      // Shown commented out.
      expect(text.split('\n')).toContain('# listen: 0.0.0.0');
      writeFile(paths.configFile, text.replace('# listen: 0.0.0.0', 'listen: 0.0.0.0'));
      const cfg = loadConfig(paths, ['claude-code'], ['claude-code']);
      expect(cfg.master.listen).toBe('0.0.0.0');
      expect(cfg.warnings).toEqual({});
    }
    setLang('zh');
  });

  it('takes an IP address or a hostname as listen, and nothing with a port, scheme or path', () => {
    const paths = home();
    const longest = `${'a.'.repeat(126)}a`;
    expect(longest).toHaveLength(253);
    const valid = [
      '0.0.0.0',
      '::',
      '::1',
      '127.0.0.1',
      '192.168.1.20',
      '100.64.0.1',
      'fd7a:115c:a1e0::1',
      '::ffff:192.168.1.20',
      'localhost',
      'my-mac',
      'my-mac.tail1234.ts.net',
      '1password.example',
      'a'.repeat(63),
      longest,
    ];
    for (const value of valid) {
      expect(listenAddressProblem(value), value).toBeNull();
      writeFile(paths.configFile, `listen: ${JSON.stringify(value)}\n`);
      expect(loadConfig(paths, ['claude-code']).master.listen, value).toBe(value);
    }
    const invalid = [
      '',
      ' 0.0.0.0',
      '0.0.0.0:4870',
      'localhost:4870',
      '[::1]',
      '[::]:4870',
      'http://0.0.0.0',
      'https://my-mac.ts.net',
      'my-mac/dashboard',
      '256.1.1.1',
      '01.2.3.4',
      '1.2.3',
      '1::2::3',
      '-host',
      'host-',
      'a..b',
      'host.',
      'under_score',
      'a'.repeat(64),
      `${longest}b`,
    ];
    for (const value of invalid) {
      const problem = listenAddressProblem(value);
      expect(problem, value).toBe(
        `${JSON.stringify(value)} 不是有效的监听地址：要填 IP 地址（比如 0.0.0.0、::、100.64.0.1）或主机名，不带端口、协议和路径（端口另外设，IPv6 地址不加方括号）`,
      );
      writeFile(paths.configFile, `listen: ${JSON.stringify(value)}\n`);
      expect(() => loadConfig(paths, ['claude-code']), value).toThrow(ConfigError);
    }
    writeFile(paths.configFile, 'listen: 0.0.0.0:4870\n');
    expect(() => loadConfig(paths, ['claude-code'])).toThrow(
      /listen: "0\.0\.0\.0:4870" 不是有效的监听地址/,
    );
    writeFile(paths.configFile, 'listen: 4870\n');
    expect(() => loadConfig(paths, ['claude-code'])).toThrow(/listen/);

    setLang('en');
    try {
      const problem = listenAddressProblem('0.0.0.0:4870') ?? '';
      expect(problem).toBe(
        '"0.0.0.0:4870" is not a valid listen address: give an IP address (such as 0.0.0.0, :: or 100.64.0.1) or a hostname, without a port, scheme or path (the port is set apart; no brackets around an IPv6 address)',
      );
      expect(problem).not.toMatch(/[一-鿿]/);
    } finally {
      setLang('zh');
    }
  });

  it('limits Runs across repos only with concurrency.max_runs', () => {
    const paths = home();
    // Left out (also by the default config.yaml): no limit.
    expect(loadConfig(paths, ['claude-code']).master.concurrency.max_runs).toBeUndefined();
    writeFile(paths.configFile, 'concurrency: { max_runs: 3 }\n');
    const cfg = loadConfig(paths, ['claude-code'], ['claude-code']);
    expect(cfg.master.concurrency).toEqual({ per_repo: 1, max_runs: 3 });
    expect(cfg.warnings).toEqual({});
    writeFile(paths.configFile, 'concurrency: { per_repo: 2, max_runs: 1 }\n');
    expect(loadConfig(paths, ['claude-code']).master.concurrency).toEqual({
      per_repo: 2,
      max_runs: 1,
    });
    // At least one, a whole number.
    for (const bad of ['0', '-1', '1.5', '"2"', 'null']) {
      writeFile(paths.configFile, `concurrency: { max_runs: ${bad} }\n`);
      expect(() => loadConfig(paths, ['claude-code']), bad).toThrow(/concurrency\.max_runs/);
    }
  });

  it('takes a webhook with an http or https address, JSON by default', () => {
    const paths = home();
    expect(loadConfig(paths, ['claude-code']).master.notify).toEqual({ system: false });
    writeFile(paths.configFile, 'notify:\n  webhook:\n    url: https://ntfy.sh/my-topic\n');
    const cfg = loadConfig(paths, ['claude-code'], ['claude-code']);
    expect(cfg.master.notify).toEqual({
      system: false,
      webhook: { url: 'https://ntfy.sh/my-topic', headers: {}, format: 'json' },
    });
    expect(cfg.warnings).toEqual({});
    writeFile(
      paths.configFile,
      `notify:
  system: true
  webhook:
    url: http://127.0.0.1:8080/hook
    headers: { Authorization: Bearer tk_1, X-Priority: high }
    format: text
`,
    );
    expect(loadConfig(paths, ['claude-code']).master.notify).toEqual({
      system: true,
      webhook: {
        url: 'http://127.0.0.1:8080/hook',
        headers: { Authorization: 'Bearer tk_1', 'X-Priority': 'high' },
        format: 'text',
      },
    });
  });

  it('rejects a webhook address that is not http or https, or carries credentials', () => {
    const paths = home();
    const invalid = (webhook: string) => {
      writeFile(paths.configFile, `notify:\n  webhook: ${webhook}\n`);
      try {
        loadConfig(paths, ['claude-code']);
      } catch (err) {
        expect(err).toBeInstanceOf(ConfigError);
        return (err as Error).message;
      }
      throw new Error(`accepted ${webhook}`);
    };
    for (const url of ['ftp://example.com/x', 'file:///etc/passwd', 'not a url', 'ntfy.sh/x']) {
      expect(invalid(`{ url: "${url}" }`)).toContain(
        'notify.webhook.url: 应为 http:// 或 https:// 开头的地址',
      );
    }
    const credentials = invalid('{ url: "https://me:secret@example.com/x" }');
    expect(credentials).toContain('notify.webhook.url: 地址里不能带用户名和密码');
    expect(credentials).not.toContain('secret');
    expect(invalid('{}')).toContain('notify.webhook.url');
    expect(invalid('{ url: "https://example.com", format: xml }')).toContain(
      'notify.webhook.format',
    );
    expect(invalid('{ url: "https://example.com", method: PUT }')).toContain('method');
    expect(invalid('{ url: "https://example.com", headers: { "a b": x } }')).toContain(
      'notify.webhook.headers.a b',
    );
    // The value is not repeated in the message: it may be a token.
    const value = invalid('{ url: "https://example.com", headers: { X-Token: "tk\\nsecret" } }');
    expect(value).toContain('请求头的值不能有换行');
    expect(value).not.toContain('secret');
  });

  it('takes the dashboard address of other devices: http or https, without credentials', () => {
    const paths = home();
    writeFile(paths.configFile, 'language: zh\n');
    expect(loadConfig(paths, ['claude-code']).master.dashboard_url).toBeUndefined();
    writeFile(paths.configFile, 'dashboard_url: https://ares.example.com/ares1/\n');
    const cfg = loadConfig(paths, ['claude-code']);
    expect(cfg.master.dashboard_url).toBe('https://ares.example.com/ares1/');
    expect(cfg.warnings).toEqual({});

    const invalid = (url: string) => {
      writeFile(paths.configFile, `dashboard_url: "${url}"\n`);
      try {
        loadConfig(paths, ['claude-code']);
      } catch (err) {
        expect(err).toBeInstanceOf(ConfigError);
        return (err as Error).message;
      }
      throw new Error(`accepted ${url}`);
    };
    for (const url of ['ftp://example.com/x', 'not a url', 'localhost:4870']) {
      expect(invalid(url)).toContain('dashboard_url: 应为 http:// 或 https:// 开头的地址');
    }
    const credentials = invalid('https://me:secret@example.com/');
    expect(credentials).toContain('dashboard_url: 看板地址里不能带用户名和密码');
    expect(credentials).not.toContain('secret');
    setLang('en');
    const english = invalid('https://me:secret@example.com/');
    expect(english).toContain(
      'dashboard_url: the dashboard address cannot carry a user name and password',
    );
    expect(english).not.toMatch(/\p{Script=Han}/u);
  });

  it('sets the interval between automatic scouts in minutes; the old key in hours is an error', () => {
    const paths = home();
    const scoutConfig = (scout: string) => `github:
  repos:
    app:
      template: self-dev
      scout: { agent: claude-reviewer, ${scout} }
`;
    writeFile(paths.configFile, scoutConfig('interval_minutes: 15'));
    const cfg = loadConfig(paths, ['claude-code'], ['claude-code']);
    expect(cfg.master.github?.repos.app?.scout?.interval_minutes).toBe(15);
    expect(cfg.errors).toEqual({});
    expect(cfg.warnings).toEqual({});

    // The old key in hours is no longer accepted, like any other unknown key of the scout, and
    // the error names it. Built from parts so that a search for the old key finds no use left.
    const oldKey = ['interval', 'hours'].join('_');
    writeFile(paths.configFile, scoutConfig(`${oldKey}: 6`));
    expect(() => loadConfig(paths, ['claude-code'])).toThrow(ConfigError);
    expect(() => loadConfig(paths, ['claude-code'])).toThrow(new RegExp(`\\b${oldKey}\\b`));

    const scout = (s: object) =>
      GitHubRepoSchema.safeParse({ template: 'x', scout: { agent: 'a', ...s } });
    expect(scout({}).data?.scout?.interval_minutes).toBe(0);
    expect(scout({ interval_minutes: 7.5 }).data?.scout?.interval_minutes).toBe(7.5);
    expect(scout({ interval_minutes: -1 }).success).toBe(false);
  });

  describe('auto-accepting size L with a template that cannot split it', () => {
    /** A template doing the coding in one go, whatever the size. */
    const WHOLE = `id: whole
stages:
  - { id: implement, agent: claude-coder }
  - { id: review, kind: review, agent: claude-reviewer }
  - { id: merge, kind: merge }
`;
    const LLM = WHOLE.replace('id: whole', 'id: llm').replace(
      'agent: claude-coder }',
      'agent: claude-coder, planning: llm }',
    );
    function load(repo: string, extra = '') {
      const paths = home();
      writeFile(join(paths.workflowsDir, 'whole.yaml'), WHOLE);
      writeFile(join(paths.workflowsDir, 'llm.yaml'), LLM);
      writeFile(paths.configFile, `${extra}github:\n  repos:\n    app: ${repo}\n`);
      return loadConfig(paths, ['claude-code'], ['claude-code']);
    }
    const WARNING =
      '仓库 app 会自动采纳大小为 L 的提案（auto_accept.max_size: L），但它用的模板 whole 没有 planning: auto 或 llm 的 Agent 阶段：L 的需求会整个交给一个 Run 一次做完，容易超时或返工。建议编码阶段用 planning: auto，或者把 max_size 调成 M，让 L 的提案留给人';

    it('warns when auto-accept takes L, max_size by default or written', () => {
      for (const accept of ['{ max_risk: low }', '{ max_risk: high, max_size: L }']) {
        const cfg = load(`{ template: whole, auto_accept: ${accept} }`);
        expect(cfg.warnings, accept).toEqual({ 'config.yaml': [WARNING] });
        // Only a warning: the repo and its template keep working.
        expect(cfg.errors, accept).toEqual({});
        expect(cfg.templates.has('whole')).toBe(true);
        expect(cfg.master.github?.repos.app?.auto_accept.max_size).toBe('L');
      }
    });

    it('joins the warnings about unknown keys instead of replacing them', () => {
      const cfg = load('{ template: whole, auto_accept: { max_risk: mid } }', 'upgarde: {}\n');
      expect(cfg.warnings['config.yaml']).toEqual([
        expect.stringMatching(/^未知的配置项 upgarde，已忽略/),
        WARNING,
      ]);
    });

    it('does not warn with a template that splits, or when auto-accept leaves L to a human', () => {
      for (const repo of [
        // The default self-dev template plans its coding stage (planning: auto).
        '{ template: self-dev, auto_accept: { max_risk: high } }',
        '{ template: llm, auto_accept: { max_risk: high } }',
        '{ template: whole, auto_accept: { max_risk: high, max_size: M } }',
        '{ template: whole, auto_accept: { max_risk: low, max_size: S } }',
        '{ template: whole, auto_accept: { max_risk: none } }',
        '{ template: whole }',
      ]) {
        const cfg = load(repo);
        expect(cfg.warnings, repo).toEqual({});
        expect(cfg.errors, repo).toEqual({});
      }
    });

    it('a missing template gets only its error', () => {
      const cfg = load('{ template: nope, auto_accept: { max_risk: high } }');
      expect(cfg.warnings).toEqual({});
      expect(cfg.errors).toEqual({ [githubConfigKey('app')]: ['模板 nope 不存在或无效'] });
    });

    it('warns in English when config.yaml says so', () => {
      try {
        const cfg = load('{ template: whole, auto_accept: { max_risk: low } }', 'language: en\n');
        expect(cfg.warnings).toEqual({
          'config.yaml': [
            'Repo app auto-accepts size L proposals (auto_accept.max_size: L), but its template whole has no agent stage with planning: auto or llm: an L requirement goes to one Run as a whole, done in one go and likely to time out or need rework. Better set planning: auto on the coding stage, or lower max_size to M to leave L proposals to a human',
          ],
        });
        expect(cfg.warnings['config.yaml']?.[0]).not.toMatch(/[一-鿿]/);
      } finally {
        // Back to the default language, zod's messages included, for the other tests.
        load('{ template: whole }');
      }
    });
  });

  describe("repos' own templates", () => {
    /** A template the default agents can run, without warnings. */
    const X = `id: x
stages:
  - { id: implement, agent: claude-coder }
  - { id: review, kind: review, agent: claude-reviewer }
  - { id: merge, kind: merge }
`;
    const BROKEN_YAML = 'id: x\nstages: [\n';
    const UNKNOWN_AGENT = X.replace('agent: claude-coder', 'agent: nobody');
    const SHA1 = '1'.repeat(40);
    const SHA2 = '2'.repeat(40);
    const SHA3 = '3'.repeat(40);

    function source(sha: string, files: Record<string, string>): RepoTemplateSource {
      return {
        branch: 'main',
        sha,
        files: Object.entries(files).map(([file, source]) => ({ file, source })),
      };
    }

    /** Load with `repos` registered for GitHub and the repos' files `sources`. */
    function load(
      paths: ReturnType<typeof homePaths>,
      repos: string,
      sources: Record<string, RepoTemplateSource>,
      previous?: LoadedConfig,
    ) {
      writeFile(paths.configFile, `github:\n  repos:\n${repos}`);
      return loadConfig(paths, ['claude-code'], ['claude-code'], {
        repoSources: new Map(Object.entries(sources)),
        previous,
      });
    }

    it("finds a repo's template by the repo's template id, only for that repo", () => {
      const paths = home();
      const repos = '    app: { template: x }\n    other: { template: x }\n';
      const cfg = load(paths, repos, { app: source(SHA1, { 'x.yaml': X }) });
      // The other repo does not see app's template.
      expect(cfg.errors).toEqual({ [githubConfigKey('other')]: ['模板 x 不存在或无效'] });
      expect(cfg.warnings).toEqual({});
      expect(cfg.templates.has('x')).toBe(false);
      expect(findTemplate(cfg, 'app', 'x')).toMatchObject({
        source: 'repo',
        template: { id: 'x' },
      });
      expect(findTemplate(cfg, 'other', 'x')).toBeNull();
      // The home directory's templates are seen by every repo.
      expect(findTemplate(cfg, 'other', 'self-dev')?.source).toBe('home');
      expect(cfg.repoTemplates.get('app')).toMatchObject({
        repo: 'app',
        branch: 'main',
        sha: SHA1,
        files: [
          {
            key: 'app:.ares1/workflows/x.yaml',
            file: 'x.yaml',
            path: '.ares1/workflows/x.yaml',
            source: X,
            templateId: 'x',
            errors: [],
            warnings: [],
          },
        ],
      });
      expect([...(cfg.repoTemplates.get('app')?.templates.keys() ?? [])]).toEqual(['x']);
      expect(cfg.repoTemplates.has('other')).toBe(false);

      // Each repo has its own, even with the same id.
      const both = load(paths, repos, {
        app: source(SHA1, { 'x.yaml': X }),
        other: source(SHA2, { 'x.yaml': X.replace('{ id: merge', '{ id: land') }),
      });
      expect(both.errors).toEqual({});
      expect(findTemplate(both, 'other', 'x')?.template.stages.map((s) => s.id)).toContain('land');
      expect(findTemplate(both, 'app', 'x')?.template.stages.map((s) => s.id)).toContain('merge');

      // Without the repos' files, nothing changes from before.
      const without = loadConfig(paths, ['claude-code'], ['claude-code']);
      expect(without.repoTemplates.size).toBe(0);
      expect(without.errors).toEqual({
        [githubConfigKey('app')]: ['模板 x 不存在或无效'],
        [githubConfigKey('other')]: ['模板 x 不存在或无效'],
      });
    });

    it("prefers the home directory's template with the same id, and warns", () => {
      const paths = home();
      const repoSelfDev = X.replace('id: x', 'id: self-dev');
      const cfg = load(paths, '    app: { template: self-dev }\n', {
        app: source(SHA1, { 'self-dev.yaml': repoSelfDev }),
      });
      expect(cfg.errors).toEqual({});
      const found = findTemplate(cfg, 'app', 'self-dev');
      expect(found?.source).toBe('home');
      expect(found?.template).toBe(cfg.templates.get('self-dev'));
      const key = 'app:.ares1/workflows/self-dev.yaml';
      expect(cfg.warnings).toEqual({
        [key]: [
          '数据目录里也有 id 为 self-dev 的模板（workflows/self-dev.yaml），用的是数据目录那份，仓库里这份没有生效。想改用仓库里的，就删掉数据目录里的那个文件',
        ],
      });
      const [file] = cfg.repoTemplates.get('app')?.files ?? [];
      expect(file).toMatchObject({ key, templateId: 'self-dev', shadowed: true });
      // The file keeps its template's own warnings only; `shadowed` says the rest.
      expect(file?.warnings).toEqual([]);
    });

    it('keeps the version that last loaded when a file breaks, and warns', () => {
      const paths = home();
      const repos = '    app: { template: x }\n';
      const key = 'app:.ares1/workflows/x.yaml';
      const first = load(paths, repos, { app: source(SHA1, { 'x.yaml': X }) });
      const good = first.repoTemplates.get('app')?.templates.get('x');

      // Invalid YAML on the target branch: the template of SHA1 stays in use.
      const broken = load(paths, repos, { app: source(SHA2, { 'x.yaml': BROKEN_YAML }) }, first);
      expect(broken.errors).toEqual({});
      expect(findTemplate(broken, 'app', 'x')?.template).toEqual(good);
      const [file] = broken.repoTemplates.get('app')?.files ?? [];
      expect(file).toMatchObject({
        key,
        source: BROKEN_YAML,
        templateId: 'x',
        errors: [],
        warnings: [],
        lastGood: { sha: SHA1, source: X },
      });
      expect(file?.lastGood?.errors).toEqual([
        expect.stringMatching(/^app:\.ares1\/workflows\/x\.yaml 不是合法的 YAML：/),
      ]);
      expect(broken.warnings[key]).toEqual([
        `这次加载失败，继续使用上次加载成功的版本（提交 1111111）。失败原因：${file?.lastGood?.errors[0]}`,
      ]);

      // Still broken on the next commit, in another way: still the version of SHA1.
      const still = load(paths, repos, { app: source(SHA3, { 'x.yaml': UNKNOWN_AGENT }) }, broken);
      expect(still.errors).toEqual({});
      expect(findTemplate(still, 'app', 'x')?.template).toEqual(good);
      expect(still.repoTemplates.get('app')?.files[0]?.lastGood).toEqual({
        sha: SHA1,
        source: X,
        errors: ['阶段 implement：Agent nobody 不存在或未启用'],
      });
      expect(still.warnings[key]?.[0]).toBe(
        '这次加载失败，继续使用上次加载成功的版本（提交 1111111）。失败原因：阶段 implement：Agent nobody 不存在或未启用',
      );

      // Fixed: the file as written is used again.
      const fixed = X.replace('{ id: merge', '{ id: land');
      const again = load(paths, repos, { app: source(SHA3, { 'x.yaml': fixed }) }, still);
      expect(again.warnings).toEqual({});
      expect(again.repoTemplates.get('app')?.files[0]?.lastGood).toBeUndefined();
      expect(findTemplate(again, 'app', 'x')?.template.stages.map((s) => s.id)).toContain('land');
    });

    it("keeps on the file only its template's own warnings, and tells the rest in order", () => {
      const paths = home();
      const repos = '    app: { template: self-dev }\n';
      const key = 'app:.ares1/workflows/self-dev.yaml';
      // Reviewed by its own coder: a warning of the template itself.
      const own = X.replace('id: x', 'id: self-dev').replace(
        'agent: claude-reviewer',
        'agent: claude-coder',
      );
      const first = load(paths, repos, { app: source(SHA1, { 'self-dev.yaml': own }) });
      const ownWarning = '阶段 review：评审 Agent claude-coder 与编码 Agent 相同，建议换一个';
      const broken = load(
        paths,
        repos,
        { app: source(SHA2, { 'self-dev.yaml': BROKEN_YAML }) },
        first,
      );
      const [file] = broken.repoTemplates.get('app')?.files ?? [];
      expect(file).toMatchObject({ shadowed: true, lastGood: { sha: SHA1 } });
      expect(file?.warnings).toEqual([ownWarning]);
      expect(broken.warnings[key]).toEqual([
        expect.stringMatching(/^这次加载失败，继续使用上次加载成功的版本（提交 1111111）/),
        ownWarning,
        expect.stringMatching(/^数据目录里也有 id 为 self-dev 的模板/),
      ]);
    });

    it('treats a file that never loaded as missing', () => {
      const paths = home();
      const repos = '    app: { template: x }\n';
      const key = 'app:.ares1/workflows/x.yaml';
      const first = load(paths, repos, { app: source(SHA1, { 'x.yaml': UNKNOWN_AGENT }) });
      expect(first.errors).toEqual({
        [key]: ['阶段 implement：Agent nobody 不存在或未启用'],
        [githubConfigKey('app')]: ['模板 x 不存在或无效'],
      });
      expect(first.warnings).toEqual({});
      expect(findTemplate(first, 'app', 'x')).toBeNull();
      expect(first.repoTemplates.get('app')?.files[0]).toMatchObject({ key, templateId: null });

      // Still broken: there is no earlier version to fall back to.
      const second = load(paths, repos, { app: source(SHA2, { 'x.yaml': BROKEN_YAML }) }, first);
      expect(second.errors[key]).toEqual([expect.stringMatching(/不是合法的 YAML/)]);
      expect(findTemplate(second, 'app', 'x')).toBeNull();

      // A version that loaded once but no longer does with the agents of now stands in for
      // nothing either.
      const loaded = load(paths, repos, { app: source(SHA1, { 'x.yaml': X }) });
      writeFile(
        paths.agentsFile,
        readFileSync(paths.agentsFile, 'utf8').replace(/claude-reviewer:/, 'claude-reviewer-2:'),
      );
      const gone = load(paths, repos, { app: source(SHA2, { 'x.yaml': BROKEN_YAML }) }, loaded);
      expect(gone.errors[key]).toEqual([expect.stringMatching(/不是合法的 YAML/)]);
      expect(gone.repoTemplates.get('app')?.files[0]?.lastGood).toBeUndefined();
      expect(findTemplate(gone, 'app', 'x')).toBeNull();
    });

    it("rejects the same id twice in one repo, and checks auto-accepting L with the repo's", () => {
      const paths = home();
      const cfg = load(paths, '    app: { template: x, auto_accept: { max_risk: low } }\n', {
        app: source(SHA1, { 'a.yaml': X, 'b.yaml': X }),
      });
      expect(cfg.errors).toEqual({ 'app:.ares1/workflows/b.yaml': ['模板 id x 与其他模板重复'] });
      expect(cfg.warnings['config.yaml']).toEqual([
        expect.stringMatching(/^仓库 app 会自动采纳大小为 L 的提案/),
      ]);
    });

    it('warns in English when config.yaml says so', () => {
      const paths = home();
      try {
        writeFile(join(paths.workflowsDir, 'x.yaml'), X);
        writeFile(
          paths.configFile,
          'language: en\ngithub:\n  repos:\n    app: { template: x }\n    web: { template: y }\n',
        );
        const cfg = loadConfig(paths, ['claude-code'], ['claude-code'], {
          repoSources: new Map([
            ['app', source(SHA1, { 'x.yaml': X })],
            ['web', source(SHA2, { 'y.yaml': X.replace('id: x', 'id: y') })],
          ]),
        });
        expect(cfg.errors).toEqual({});
        expect(cfg.warnings).toEqual({
          'app:.ares1/workflows/x.yaml': [
            "The home directory also has a template with id x (workflows/x.yaml), which is the one in use: this one in the repo has no effect. To use the repo's, delete that file from the home directory",
          ],
        });
        const broken = loadConfig(paths, ['claude-code'], ['claude-code'], {
          repoSources: new Map([['web', source(SHA3, { 'y.yaml': UNKNOWN_AGENT })]]),
          previous: cfg,
        });
        const warning = broken.warnings['web:.ares1/workflows/y.yaml'];
        expect(warning).toEqual([
          `Failed to load, so the version that last loaded (commit ${SHA2.slice(0, 7)}) stays in use. Why it failed: Stage implement: agent nobody does not exist or is disabled`,
        ]);
        expect(JSON.stringify([cfg.warnings, broken.warnings])).not.toMatch(/[一-鿿]/);
      } finally {
        // Back to the default language, zod's messages included, for the other tests.
        loadConfig(home(), ['claude-code'], ['claude-code']);
      }
    });
  });

  it('resolveTemplate looks in the home directory first, then in the repo', () => {
    const fromHome = new Map([['a', 'home a']]);
    const fromRepo = new Map([
      ['a', 'repo a'],
      ['b', 'repo b'],
    ]);
    expect(resolveTemplate('a', fromHome, fromRepo)).toEqual({
      template: 'home a',
      source: 'home',
    });
    expect(resolveTemplate('b', fromHome, fromRepo)).toEqual({
      template: 'repo b',
      source: 'repo',
    });
    expect(resolveTemplate('b', fromHome, undefined)).toBeNull();
    expect(resolveTemplate('c', fromHome, fromRepo)).toBeNull();
  });

  it('gives an issue 3 Runs by default, and at least 1', () => {
    expect(GitHubRepoSchema.parse({ template: 'self-dev' }).max_run_attempts).toBe(3);
    expect(GitHubRepoSchema.parse({ template: 'x', max_run_attempts: 1 }).max_run_attempts).toBe(1);
    for (const bad of [0, 2.5, -1]) {
      expect(GitHubRepoSchema.safeParse({ template: 'x', max_run_attempts: bad }).success).toBe(
        false,
      );
    }
  });

  describe('deliver', () => {
    function load(repo: string, extra = '') {
      const paths = home();
      writeFile(paths.configFile, `${extra}github:\n  repos:\n    app: ${repo}\n`);
      return loadConfig(paths, ['claude-code'], ['claude-code']);
    }
    const PR_NEEDS_PUSH =
      'deliver: pr 要求 push: true：开 PR 要先把 Run 的分支推送到 GitHub，PR 合并后还要从 GitHub 拉取目标分支';

    it('delivers by push unless pr is written, and takes no other value', () => {
      expect(GitHubRepoSchema.parse({ template: 'x' }).deliver).toBe('push');
      expect(GitHubRepoSchema.parse({ template: 'x', deliver: 'pr' }).deliver).toBe('pr');
      for (const bad of ['merge', 'PR', true, null]) {
        expect(GitHubRepoSchema.safeParse({ template: 'x', deliver: bad }).success).toBe(false);
      }
      for (const repo of [
        '{ template: self-dev }',
        '{ template: self-dev, deliver: push }',
        '{ template: self-dev, deliver: push, push: true }',
        '{ template: self-dev, deliver: pr, push: true }',
      ]) {
        const cfg = load(repo);
        expect(cfg.errors, repo).toEqual({});
        expect(cfg.warnings, repo).toEqual({});
      }
      expect(load('{ template: self-dev }').master.github?.repos.app?.deliver).toBe('push');
      expect(
        load('{ template: self-dev, deliver: pr, push: true }').master.github?.repos.app,
      ).toMatchObject({ deliver: 'pr', push: true });
    });

    it('disables a repo delivering by pull request without push, and says why', () => {
      for (const repo of [
        '{ template: self-dev, deliver: pr }',
        '{ template: self-dev, deliver: pr, push: false }',
      ]) {
        const cfg = load(repo);
        expect(cfg.errors, repo).toEqual({ [githubConfigKey('app')]: [PR_NEEDS_PUSH] });
        expect(cfg.warnings, repo).toEqual({});
      }
      // Told together with the repo's other problems.
      expect(load('{ template: nope, deliver: pr }').errors).toEqual({
        [githubConfigKey('app')]: ['模板 nope 不存在或无效', PR_NEEDS_PUSH],
      });
    });

    it('says so in English when config.yaml says so', () => {
      try {
        const cfg = load('{ template: self-dev, deliver: pr }', 'language: en\n');
        const problems = cfg.errors[githubConfigKey('app')];
        expect(problems).toEqual([
          "deliver: pr needs push: true: a pull request needs the Run's branch pushed to GitHub, and the target branch pulled from GitHub once it is merged",
        ]);
        for (const problem of problems ?? []) expect(problem).not.toMatch(/[一-鿿]/);
      } finally {
        // Back to the default language, zod's messages included, for the other tests.
        load('{ template: self-dev }');
      }
    });
  });

  describe('watch_ci', () => {
    function load(repo: string, extra = '') {
      const paths = home();
      writeFile(paths.configFile, `${extra}github:\n  repos:\n    app: ${repo}\n`);
      return loadConfig(paths, ['claude-code'], ['claude-code']);
    }
    const WITHOUT_PUSH =
      '仓库 app 开了 watch_ci，但没开 push: true：Master 只读 push: true 的仓库的目标分支在 GitHub 上的 CI，所以 watch_ci 不起作用。想让 CI 失败记为目标分支坏了，就同时开 push: true';

    it('is off unless written, and takes a boolean only', () => {
      expect(GitHubRepoSchema.parse({ template: 'x' }).watch_ci).toBe(false);
      expect(GitHubRepoSchema.parse({ template: 'x', watch_ci: true }).watch_ci).toBe(true);
      for (const bad of ['yes', 1, null]) {
        expect(GitHubRepoSchema.safeParse({ template: 'x', watch_ci: bad }).success).toBe(false);
      }
      for (const repo of [
        '{ template: self-dev }',
        '{ template: self-dev, watch_ci: false }',
        '{ template: self-dev, watch_ci: true, push: true }',
        '{ template: self-dev, watch_ci: true, push: true, deliver: pr }',
      ]) {
        const cfg = load(repo);
        expect(cfg.errors, repo).toEqual({});
        expect(cfg.warnings, repo).toEqual({});
      }
      expect(load('{ template: self-dev }').master.github?.repos.app?.watch_ci).toBe(false);
      expect(
        load('{ template: self-dev, watch_ci: true, push: true }').master.github?.repos.app,
      ).toMatchObject({ watch_ci: true, push: true });
    });

    it('warns of it without push, where it has no effect, and keeps the repo working', () => {
      for (const repo of [
        '{ template: self-dev, watch_ci: true }',
        '{ template: self-dev, watch_ci: true, push: false }',
      ]) {
        const cfg = load(repo);
        expect(cfg.errors, repo).toEqual({});
        expect(cfg.warnings, repo).toEqual({ 'config.yaml': [WITHOUT_PUSH] });
        expect(cfg.master.github?.repos.app?.watch_ci).toBe(true);
      }
      // Beside the repo's problems, which disable it.
      const broken = load('{ template: nope, watch_ci: true }');
      expect(broken.errors).toEqual({ [githubConfigKey('app')]: ['模板 nope 不存在或无效'] });
      expect(broken.warnings).toEqual({ 'config.yaml': [WITHOUT_PUSH] });
    });

    it('says so in English when config.yaml says so', () => {
      try {
        const warnings = load('{ template: self-dev, watch_ci: true }', 'language: en\n').warnings[
          'config.yaml'
        ];
        expect(warnings).toEqual([
          'Repo app has watch_ci on but not push: true: the Master reads the CI of the target branch on GitHub only for repos with push: true, so watch_ci has no effect. To have the CI failing count as the target branch broken, turn on push: true too',
        ]);
        for (const warning of warnings ?? []) expect(warning).not.toMatch(/[一-鿿]/);
      } finally {
        // Back to the default language, zod's messages included, for the other tests.
        load('{ template: self-dev }');
      }
    });
  });

  describe('backlog', () => {
    function load(
      config: string,
      sources: Record<string, RepoTemplateSource> = {},
      remotes?: Record<string, RepoRemotes>,
    ) {
      const paths = home();
      writeFile(paths.configFile, config);
      return loadConfig(paths, ['claude-code'], ['claude-code'], {
        repoSources: new Map(Object.entries(sources)),
        repoRemotes: remotes && new Map(Object.entries(remotes)),
      });
    }
    /** The reason told when a repo is in both github.repos and backlog.repos. */
    const BOTH =
      '仓库 app 同时写在 github.repos 和 backlog.repos 里：一个仓库只能选一种需求来源（GitHub issue、GitLab issue、Gitea issue 或本地提案池）。backlog.repos 里的设置没有生效，GitHub 一侧照常工作；想改用本地提案池，就把它从 github.repos 里删掉';

    it('is off unless written, and reads its repos with the defaults of github.repos', () => {
      expect(load('port: 4870\n').master.backlog).toBeUndefined();
      expect(load('backlog: {}\n').master.backlog).toEqual({ poll_minutes: 5, repos: {} });
      const cfg = load(`backlog:
  repos:
    app: { template: self-dev }
    busy:
      template: self-dev
      scout: { agent: claude-reviewer }
      auto_accept: { max_risk: low, max_size: M, max_per_day: 2 }
      auto_merge: true
      daily_budget_usd: 7.5
      max_run_attempts: 2
`);
      expect(cfg.errors).toEqual({});
      expect(cfg.warnings).toEqual({});
      expect(cfg.master.github).toBeUndefined();
      expect(cfg.master.backlog).toEqual({
        poll_minutes: 5,
        repos: {
          app: {
            template: 'self-dev',
            auto_accept: { max_risk: 'none', max_size: 'L' },
            auto_merge: false,
            max_run_attempts: 3,
            push: false,
            remote: 'origin',
          },
          busy: {
            template: 'self-dev',
            scout: {
              agent: 'claude-reviewer',
              fallback_agents: [],
              auto: true,
              interval_minutes: 0,
              max_proposals: 5,
            },
            auto_accept: { max_risk: 'low', max_size: 'M', max_per_day: 2 },
            auto_merge: true,
            daily_budget_usd: 7.5,
            max_run_attempts: 2,
            push: false,
            remote: 'origin',
          },
        },
      });
      expect(load('backlog: { poll_minutes: 0.5 }\n').master.backlog?.poll_minutes).toBe(0.5);
    });

    it('validates the fields it shares with github.repos the same way, and has none of the rest', () => {
      const shared = {
        template: 'x',
        scout: { agent: 'a', interval_minutes: 30 },
        auto_accept: { max_risk: 'mid' },
        daily_budget_usd: 3,
        max_run_attempts: 4,
      };
      const local = BacklogRepoSchema.parse(shared);
      expect(local).toEqual({
        ...ProposalSourceSchema.parse(shared),
        push: false,
        remote: 'origin',
      });
      expect(local.max_run_attempts).toBe(4);
      expect(BacklogRepoSchema.parse({ template: 'x' }).max_run_attempts).toBe(3);
      // GitHub reads the same fields alike, push too, and keeps its own defaults.
      const { remote: _remote, ...withoutRemote } = local;
      expect(GitHubRepoSchema.parse(shared)).toEqual({
        ...withoutRemote,
        deliver: 'push',
        watch_ci: false,
      });
      for (const bad of [
        { template: '' },
        { template: 'x', scout: { agent: 'a', max_proposals: 21 } },
        { template: 'x', scout: { agent: 'a', interval_minutes: -1 } },
        { template: 'x', scout: { agent: 'a', every: 6 } },
        { template: 'x', auto_accept: { max_risk: 'huge' } },
        { template: 'x', auto_accept: { max_size: 'XL' } },
        { template: 'x', auto_accept: { max_per_day: 0 } },
        { template: 'x', daily_budget_usd: 0 },
        { template: 'x', max_run_attempts: 0 },
        { template: 'x', max_run_attempts: 1.5 },
      ]) {
        const what = JSON.stringify(bad);
        expect(BacklogRepoSchema.safeParse(bad).success, what).toBe(false);
        expect(GitHubRepoSchema.safeParse(bad).success, what).toBe(false);
      }
      // What only GitHub does is not a setting of the local backlog: it has no platform CI either.
      expect(BacklogRepoSchema.safeParse({ template: 'x', watch_ci: true }).success).toBe(false);
      for (const key of ['issues_repo', 'deliver', 'watch_ci']) {
        expect(
          () => load(`backlog:\n  repos:\n    app: { template: x, ${key}: 1 }\n`),
          key,
        ).toThrow(new RegExp(`\\b${key}\\b`));
      }
      // Nor is the local backlog's remote a setting of the code hosts', who push to their own.
      expect(GitHubRepoSchema.safeParse({ template: 'x', remote: 'origin' }).success).toBe(false);
      expect(
        GitLabRepoSchema.safeParse({ template: 'x', issues_repo: 'g/n', remote: 'origin' }).success,
      ).toBe(false);
      for (const bad of ['poll_minutes: 0', 'poll_minutes: -1', 'pol_minutes: 5']) {
        expect(() => load(`backlog: { ${bad} }\n`), bad).toThrow(ConfigError);
      }
    });

    it('disables a repo in both github.repos and backlog.repos on the backlog side, saying why', () => {
      const cfg = load(`github:
  repos:
    app: { template: self-dev }
backlog:
  repos:
    app: { template: nope, scout: { agent: nobody } }
    local: { template: self-dev }
`);
      // Only the conflict is told: these settings are not used either way.
      expect(cfg.errors).toEqual({ [backlogConfigKey('app')]: [BOTH] });
      expect(cfg.warnings).toEqual({});
      // GitHub keeps the repo, and the other backlog repo is fine.
      expect(cfg.errors[githubConfigKey('app')]).toBeUndefined();
      expect(cfg.errors[backlogConfigKey('local')]).toBeUndefined();
      expect(backlogConfigKey('app')).toBe('config.yaml#backlog.repos.app');
    });

    it('disables only the repo whose template or scout agent is missing', () => {
      const cfg = load(`backlog:
  repos:
    app: { template: nope, scout: { agent: nobody } }
    scouted: { template: self-dev, scout: { agent: nobody } }
    local: { template: self-dev, scout: { agent: claude-reviewer } }
`);
      expect(cfg.errors).toEqual({
        [backlogConfigKey('app')]: [
          '模板 nope 不存在或无效',
          '侦察用的 Agent nobody 不存在或未启用',
        ],
        [backlogConfigKey('scouted')]: ['侦察用的 Agent nobody 不存在或未启用'],
      });
      expect(cfg.warnings).toEqual({});
      expect(Object.keys(cfg.master.backlog?.repos ?? {})).toEqual(['app', 'scouted', 'local']);
    });

    describe("the scout's agents", () => {
      /** The default agents, and others of every CLI; claude-code and codex run read-only. */
      function loadScouts(repos: string, lang = '') {
        const paths = home();
        const agents = readFileSync(paths.agentsFile, 'utf8');
        writeFile(
          paths.agentsFile,
          `${agents}
  codex-reviewer: { cli: codex, model: gpt-5 }
  grok: { cli: cursor-agent, model: grok }
  off: { cli: claude-code, model: haiku, enabled: false }
`,
        );
        writeFile(paths.configFile, `${lang}backlog:\n  repos:\n${repos}`);
        return loadConfig(
          paths,
          ['claude-code', 'codex', 'cursor-agent'],
          ['claude-code', 'codex'],
        );
      }

      it('takes fallback agents in order, none by default', () => {
        const cfg = loadScouts(`    a: { template: self-dev, scout: { agent: claude-reviewer } }
    b:
      template: self-dev
      scout: { agent: claude-reviewer, fallback_agents: [codex-reviewer, claude-coder] }
`);
        expect(cfg.errors).toEqual({});
        const repos = cfg.master.backlog?.repos ?? {};
        expect(repos.a?.scout?.fallback_agents).toEqual([]);
        expect(repos.b?.scout?.fallback_agents).toEqual(['codex-reviewer', 'claude-coder']);
      });

      it('disables the repo whose scout or fallback agent is missing, disabled or not read-only', () => {
        const cfg = loadScouts(`    writer: { template: self-dev, scout: { agent: grok } }
    fallbacks:
      template: self-dev
      scout:
        agent: claude-reviewer
        fallback_agents: [nobody, off, grok, claude-reviewer, codex-reviewer, codex-reviewer]
    fine: { template: self-dev, scout: { agent: codex-reviewer, fallback_agents: [claude-coder] } }
`);
        expect(cfg.errors).toEqual({
          [backlogConfigKey('writer')]: [
            '侦察要以只读方式运行，Agent grok 的 CLI cursor-agent 不支持，请换用 claude-code、codex 的 Agent',
          ],
          [backlogConfigKey('fallbacks')]: [
            '侦察的后备 Agent nobody 不存在或未启用',
            '侦察的后备 Agent off 不存在或未启用',
            '侦察要以只读方式运行，后备 Agent grok 的 CLI cursor-agent 不支持，请换用 claude-code、codex 的 Agent',
            '侦察的后备 Agent claude-reviewer 就是 scout.agent 本身，换不了：从 fallback_agents 里删掉它',
            '侦察的后备 Agent codex-reviewer 在 fallback_agents 里写了两次',
          ],
        });
        expect(cfg.warnings).toEqual({});
        // What the schema refuses stops config.yaml as a whole, as with any other field.
        expect(() =>
          loadScouts('    x: { template: self-dev, scout: { agent: a, fallback_agents: [""] } }\n'),
        ).toThrow(/fallback_agents/);
        expect(() =>
          loadScouts('    x: { template: self-dev, scout: { agent: a, fallback_agents: b } }\n'),
        ).toThrow(/fallback_agents/);
      });

      it('says so in English', () => {
        const cfg = loadScouts(
          '    x: { template: self-dev, scout: { agent: grok, fallback_agents: [grok, off, codex-reviewer, codex-reviewer] } }\n',
          'language: en\n',
        );
        const problems = cfg.errors[backlogConfigKey('x')] ?? [];
        expect(problems).toEqual([
          'The scout runs read-only, which the CLI cursor-agent of agent grok does not support; use an agent of claude-code, codex',
          "The scout's fallback agent grok is scout.agent itself, so nothing to switch to: remove it from fallback_agents",
          "The scout's fallback agent off does not exist or is disabled",
          "The scout's fallback agent codex-reviewer is in fallback_agents twice",
        ]);
        for (const problem of problems) expect(problem).not.toMatch(/[一-鿿]/);
      });
    });

    it('reads push and the remote it goes by, and refuses a remote name git may not take', () => {
      const cfg = load(`backlog:
  repos:
    app: { template: self-dev, push: true }
    fork: { template: self-dev, push: true, remote: my-fork.lan }
    quiet: { template: self-dev, remote: upstream }
`);
      expect(cfg.errors).toEqual({});
      const repos = cfg.master.backlog?.repos ?? {};
      expect([repos.app?.push, repos.app?.remote]).toEqual([true, 'origin']);
      expect([repos.fork?.push, repos.fork?.remote]).toEqual([true, 'my-fork.lan']);
      expect([repos.quiet?.push, repos.quiet?.remote]).toEqual([false, 'upstream']);
      for (const [bad, told] of [
        ['remote: ""', '远端名不能为空'],
        ['remote: a/b', '只能包含英文字母、数字和 . _ -'],
        ['remote: "-u"', '不能以 - 或 . 开头'],
        ['remote: a..b', '不能包含 ..'],
        ['remote: origin.lock', '不能以 .lock 结尾'],
        ['remote: 1', 'remote'],
        ['push: "yes"', 'push'],
      ]) {
        expect(
          () => load(`backlog:\n  repos:\n    app: { template: self-dev, ${bad} }\n`),
          bad,
        ).toThrow(told);
      }
    });

    it('disables only a repo with push whose clone lacks its remote, saying where and how', () => {
      const cfg = load(
        `backlog:
  repos:
    app: { template: self-dev, push: true }
    fork: { template: self-dev, push: true, remote: upstream }
    bare: { template: self-dev, push: true }
    broken: { template: nope, push: true }
    quiet: { template: self-dev }
    unread: { template: self-dev, push: true }
`,
        {},
        {
          app: { path: '/repos/app', names: ['upstream', 'backup'] },
          fork: { path: '/repos/fork', names: ['origin', 'upstream'] },
          bare: { path: '/repos/bare', names: [] },
          broken: { path: '/repos/broken', names: ['upstream'] },
          quiet: { path: '/repos/quiet', names: [] },
          // `unread`'s remotes could not be read, or it is not registered: it is not checked.
        },
      );
      const missing = (path: string, has: string) =>
        `push: true 要推送到远端 origin 并从它拉取，但 ${path} 的 git 仓库没有这个远端（${has}）。用 git remote add origin <地址> 加上它，或者把 remote 改成已有的远端名`;
      expect(cfg.errors).toEqual({
        [backlogConfigKey('app')]: [missing('/repos/app', '它现有的远端：upstream、backup')],
        [backlogConfigKey('bare')]: [missing('/repos/bare', '它还没有任何远端')],
        [backlogConfigKey('broken')]: [
          '模板 nope 不存在或无效',
          missing('/repos/broken', '它现有的远端：upstream'),
        ],
      });
      expect(cfg.warnings).toEqual({});
      // Without any remotes given, nothing is checked.
      expect(
        load('backlog:\n  repos:\n    app: { template: self-dev, push: true }\n').errors,
      ).toEqual({});
    });

    it('says what remote is missing in English when config.yaml says so', () => {
      try {
        const cfg = load(
          `language: en
backlog:
  repos:
    app: { template: self-dev, push: true, remote: upstream }
    bare: { template: self-dev, push: true }
`,
          {},
          {
            app: { path: '/repos/app', names: ['origin', 'backup'] },
            bare: { path: '/repos/bare', names: [] },
          },
        );
        expect(cfg.errors).toEqual({
          [backlogConfigKey('app')]: [
            'push: true pushes to and pulls from the remote upstream, but the git repo at /repos/app has no such remote (its remotes: origin, backup). Add it with git remote add upstream <url>, or set remote to one it has',
          ],
          [backlogConfigKey('bare')]: [
            'push: true pushes to and pulls from the remote origin, but the git repo at /repos/bare has no such remote (it has no remote yet). Add it with git remote add origin <url>, or set remote to one it has',
          ],
        });
        for (const problem of Object.values(cfg.errors).flat()) {
          expect(problem).not.toMatch(/[一-鿿]/);
        }
        expect(() =>
          load('language: en\nbacklog:\n  repos:\n    app: { template: self-dev, remote: a/b }\n'),
        ).toThrow('"a/b" is not a valid remote name');
      } finally {
        load('port: 4870\n');
      }
    });

    it("finds the repo's own templates, and warns about auto-accepting L it cannot split", () => {
      const X = `id: x
stages:
  - { id: implement, agent: claude-coder }
  - { id: review, kind: review, agent: claude-reviewer }
  - { id: merge, kind: merge }
`;
      const source = {
        branch: 'main',
        sha: '1'.repeat(40),
        files: [{ file: 'x.yaml', source: X }],
      };
      const config = (accept: string) =>
        `backlog:\n  repos:\n    app: { template: x, ${accept} }\n`;
      const whole = load(config('auto_accept: { max_risk: low }'), { app: source });
      expect(whole.errors).toEqual({});
      expect(whole.warnings).toEqual({
        'config.yaml': [
          '仓库 app 会自动采纳大小为 L 的提案（auto_accept.max_size: L），但它用的模板 x 没有 planning: auto 或 llm 的 Agent 阶段：L 的需求会整个交给一个 Run 一次做完，容易超时或返工。建议编码阶段用 planning: auto，或者把 max_size 调成 M，让 L 的提案留给人',
        ],
      });
      const leftToHuman = load(config('auto_accept: { max_risk: low, max_size: M }'), {
        app: source,
      });
      expect(leftToHuman.errors).toEqual({});
      expect(leftToHuman.warnings).toEqual({});
      // Another repo's templates are not this one's.
      expect(load(config('auto_merge: true'), { other: source }).errors).toEqual({
        [backlogConfigKey('app')]: ['模板 x 不存在或无效'],
      });
    });

    it('says so in English when config.yaml says so', () => {
      try {
        const cfg = load(`language: en
github:
  repos:
    app: { template: self-dev }
backlog:
  repos:
    app: { template: self-dev }
    local: { template: nope, scout: { agent: nobody } }
`);
        expect(cfg.errors).toEqual({
          [backlogConfigKey('app')]: [
            'Repo app is in both github.repos and backlog.repos: a repo takes its requirements from one source only (GitHub issues, GitLab issues, Gitea issues or the local backlog). The settings in backlog.repos are not in effect and GitHub keeps working as before; to use the local backlog instead, remove the repo from github.repos',
          ],
          [backlogConfigKey('local')]: [
            'Template nope does not exist or is invalid',
            'Scout agent nobody does not exist or is disabled',
          ],
        });
        for (const problem of Object.values(cfg.errors).flat()) {
          expect(problem).not.toMatch(/[一-鿿]/);
        }
      } finally {
        // Back to the default language, zod's messages included, for the other tests.
        load('port: 4870\n');
      }
    });
  });

  describe('gitlab', () => {
    function load(config: string, sources: Record<string, RepoTemplateSource> = {}) {
      const paths = home();
      writeFile(paths.configFile, config);
      return loadConfig(paths, ['claude-code'], ['claude-code'], {
        repoSources: new Map(Object.entries(sources)),
      });
    }
    const PATH_FORMAT = '格式应为 group/name 或 group/subgroup/name';
    /** The reason told when repo `name` is in `kept`'s repos and also in `dropped`'s. */
    function inBoth(name: string, kept: 'github' | 'gitlab', dropped: 'gitlab' | 'backlog') {
      const side = kept === 'github' ? 'GitHub' : 'GitLab';
      const use = dropped === 'gitlab' ? '改用 GitLab issue' : '改用本地提案池';
      return `仓库 ${name} 同时写在 ${kept}.repos 和 ${dropped}.repos 里：一个仓库只能选一种需求来源（GitHub issue、GitLab issue、Gitea issue 或本地提案池）。${dropped}.repos 里的设置没有生效，${side} 一侧照常工作；想${use}，就把它从 ${kept}.repos 里删掉`;
    }

    it('is shown, commented out, in the default config.yaml, and loads once uncommented', () => {
      for (const language of ['zh', 'en'] as const) {
        setLang(language);
        const text = defaultConfigYaml();
        if (language === 'en') expect(text).not.toMatch(/[一-鿿]/);
        const lines = text.split('\n');
        const start = lines.indexOf('# gitlab:');
        expect(start, language).toBeGreaterThan(-1);
        const end = lines.findIndex((line, i) => i > start && line === '');
        const section = lines.slice(start, end).map((line) => line.replace(/^# ?/, ''));
        const cfg = load(`language: ${language}\n${section.join('\n')}\n`);
        expect(cfg.errors, language).toEqual({});
        expect(cfg.warnings, language).toEqual({});
        expect(cfg.master.gitlab?.host).toBe('gitlab.com');
        expect(cfg.master.gitlab?.repos['my-gitlab-repo']).toMatchObject({
          issues_repo: 'my-group/my-gitlab-repo',
          template: 'self-dev',
          push: false,
          deliver: 'push',
        });
      }
    });

    it('is off unless written, and reads its repos with the defaults of github.repos', () => {
      expect(load('port: 4870\n').master.gitlab).toBeUndefined();
      const empty = load('gitlab: {}\n');
      expect(empty.master.gitlab).toEqual({ host: 'gitlab.com', poll_minutes: 5, repos: {} });
      expect(empty.warnings).toEqual({});
      const cfg = load(`gitlab:
  host: gitlab.example.com:8443
  account: ares1-bot
  poll_minutes: 2
  repos:
    app: { issues_repo: acme/app, template: self-dev }
    deep:
      issues_repo: acme/platform/tools/deep
      template: self-dev
      scout: { agent: claude-reviewer, auto: false }
      auto_accept: { max_risk: low, max_size: M, max_per_day: 2 }
      auto_merge: true
      daily_budget_usd: 4
      max_run_attempts: 2
      push: true
      deliver: push
      watch_ci: true
`);
      expect(cfg.errors).toEqual({});
      expect(cfg.warnings).toEqual({});
      expect(cfg.master.github).toBeUndefined();
      expect(cfg.master.gitlab).toEqual({
        host: 'gitlab.example.com:8443',
        account: 'ares1-bot',
        poll_minutes: 2,
        repos: {
          app: {
            issues_repo: 'acme/app',
            template: 'self-dev',
            auto_accept: { max_risk: 'none', max_size: 'L' },
            auto_merge: false,
            max_run_attempts: 3,
            push: false,
            deliver: 'push',
            watch_ci: false,
          },
          deep: {
            issues_repo: 'acme/platform/tools/deep',
            template: 'self-dev',
            scout: {
              agent: 'claude-reviewer',
              fallback_agents: [],
              auto: false,
              interval_minutes: 0,
              max_proposals: 5,
            },
            auto_accept: { max_risk: 'low', max_size: 'M', max_per_day: 2 },
            auto_merge: true,
            daily_budget_usd: 4,
            max_run_attempts: 2,
            push: true,
            deliver: 'push',
            watch_ci: true,
          },
        },
      });
      expect(requirementSource(cfg.master, 'deep')).toBe('gitlab');
    });

    it('validates the fields it shares with github.repos the same way', () => {
      const shared = {
        template: 'x',
        scout: { agent: 'a', interval_minutes: 30 },
        auto_accept: { max_risk: 'mid' },
        daily_budget_usd: 3,
        max_run_attempts: 4,
      };
      expect(GitLabRepoSchema.parse({ issues_repo: 'acme/app', ...shared })).toEqual({
        issues_repo: 'acme/app',
        ...ProposalSourceSchema.parse(shared),
        push: false,
        deliver: 'push',
        watch_ci: false,
      });
      for (const bad of [
        { template: '' },
        { template: 'x', scout: { agent: 'a', max_proposals: 21 } },
        { template: 'x', auto_accept: { max_size: 'XL' } },
        { template: 'x', daily_budget_usd: 0 },
        { template: 'x', max_run_attempts: 0 },
        { template: 'x', push: 'yes' },
        { template: 'x', watch_ci: 'yes' },
      ]) {
        const what = JSON.stringify(bad);
        expect(GitLabRepoSchema.safeParse({ issues_repo: 'acme/app', ...bad }).success, what).toBe(
          false,
        );
      }
    });

    it('needs the project path, with as many subgroups as it has', () => {
      for (const path of ['acme/app', 'acme/sub/app', 'a/b/c/d/e', 'my-group/my.project_1']) {
        expect(GitLabRepoSchema.parse({ issues_repo: path, template: 'x' }).issues_repo).toBe(path);
      }
      for (const bad of [
        'app',
        '',
        '/app',
        'acme/',
        'acme//app',
        'acme/app/',
        'https://gitlab.com/acme/app',
        'acme/my app',
        'acme/app#1',
      ]) {
        const parsed = GitLabRepoSchema.safeParse({ issues_repo: bad, template: 'x' });
        expect(
          parsed.error?.issues.map((i) => i.message),
          bad,
        ).toEqual([PATH_FORMAT]);
      }
      // Nothing resolves it from the remotes, as gh does for GitHub.
      expect(() => load('gitlab:\n  repos:\n    app: { template: self-dev }\n')).toThrow(
        /gitlab\.repos\.app\.issues_repo/,
      );
      expect(() => load('gitlab:\n  repos:\n    app: { issues_repo: app, template: x }\n')).toThrow(
        `gitlab.repos.app.issues_repo: ${PATH_FORMAT}`,
      );
    });

    describe('deliver', () => {
      const MR_NEEDS_PUSH =
        'deliver: mr 要求 push: true：开 MR 要先把 Run 的分支推送到 GitLab，MR 合并后还要从 GitLab 拉取目标分支';
      const repo = (fields: string) =>
        `gitlab:\n  repos:\n    app: { issues_repo: a/b, template: self-dev${fields} }\n`;

      it("delivers by push unless mr is written, and takes no other value, GitHub's pr neither", () => {
        expect(GitLabRepoSchema.parse({ issues_repo: 'a/b', template: 'x' }).deliver).toBe('push');
        const mr = { issues_repo: 'a/b', template: 'x', deliver: 'mr' };
        expect(GitLabRepoSchema.parse(mr).deliver).toBe('mr');
        for (const bad of ['pr', 'MR', 'merge', true, null]) {
          const parsed = { issues_repo: 'a/b', template: 'x', deliver: bad };
          expect(GitLabRepoSchema.safeParse(parsed).success, String(bad)).toBe(false);
        }
        // Nor does GitHub take GitLab's word.
        expect(GitHubRepoSchema.safeParse({ template: 'x', deliver: 'mr' }).success).toBe(false);
        expect(() => load(repo(', deliver: pr, push: true'))).toThrow(
          /gitlab\.repos\.app\.deliver/,
        );
        for (const fields of ['', ', deliver: push', ', deliver: push, push: true']) {
          const cfg = load(repo(fields));
          expect(cfg.errors, fields).toEqual({});
          expect(cfg.warnings, fields).toEqual({});
        }
        const cfg = load(repo(', deliver: mr, push: true'));
        expect(cfg.errors).toEqual({});
        expect(cfg.warnings).toEqual({});
        expect(cfg.master.gitlab?.repos.app).toMatchObject({ deliver: 'mr', push: true });
      });

      it('disables a repo delivering by merge request without push, and says why', () => {
        for (const fields of [', deliver: mr', ', deliver: mr, push: false']) {
          const cfg = load(repo(fields));
          expect(cfg.errors, fields).toEqual({ [gitlabConfigKey('app')]: [MR_NEEDS_PUSH] });
          expect(cfg.warnings, fields).toEqual({});
        }
        // Told together with the repo's other problems.
        expect(
          load('gitlab:\n  repos:\n    app: { issues_repo: a/b, template: nope, deliver: mr }\n')
            .errors,
        ).toEqual({ [gitlabConfigKey('app')]: ['模板 nope 不存在或无效', MR_NEEDS_PUSH] });
      });

      it('says so in English when config.yaml says so', () => {
        try {
          const problems = load(`language: en\n${repo(', deliver: mr')}`).errors[
            gitlabConfigKey('app')
          ];
          expect(problems).toEqual([
            "deliver: mr needs push: true: a merge request needs the Run's branch pushed to GitLab, and the target branch pulled from GitLab once it is merged",
          ]);
          for (const problem of problems ?? []) expect(problem).not.toMatch(/[一-鿿]/);
        } finally {
          // Back to the default language, zod's messages included, for the other tests.
          load('port: 4870\n');
        }
      });
    });

    describe('watch_ci', () => {
      const repo = (fields: string) =>
        `gitlab:\n  repos:\n    app: { issues_repo: a/b, template: self-dev${fields} }\n`;

      it('is off unless written, and warns of it without push, the repo still working', () => {
        const base = { issues_repo: 'a/b', template: 'x' };
        expect(GitLabRepoSchema.parse(base).watch_ci).toBe(false);
        expect(GitLabRepoSchema.parse({ ...base, watch_ci: true }).watch_ci).toBe(true);
        for (const fields of ['', ', watch_ci: false', ', watch_ci: true, push: true']) {
          const cfg = load(repo(fields));
          expect(cfg.errors, fields).toEqual({});
          expect(cfg.warnings, fields).toEqual({});
        }
        expect(load(repo(', watch_ci: true, push: true')).master.gitlab?.repos.app).toMatchObject({
          watch_ci: true,
          push: true,
        });
        const cfg = load(repo(', watch_ci: true'));
        expect(cfg.errors).toEqual({});
        expect(cfg.warnings).toEqual({
          'config.yaml': [
            '仓库 app 开了 watch_ci，但没开 push: true：Master 只读 push: true 的仓库的目标分支在 GitLab 上的 CI，所以 watch_ci 不起作用。想让 CI 失败记为目标分支坏了，就同时开 push: true',
          ],
        });
        expect(cfg.master.gitlab?.repos.app?.watch_ci).toBe(true);
      });
    });

    it('takes a host name, with a port if it has one, and checks the rest of the section', () => {
      for (const host of ['gitlab.com', 'gitlab.example.com', 'localhost:8080', 'git-lab.io']) {
        expect(load(`gitlab: { host: ${host} }\n`).master.gitlab?.host).toBe(host);
      }
      for (const bad of [
        '"https://gitlab.example.com"',
        'gitlab.example.com/',
        '""',
        '"git lab"',
        '-gitlab.com',
        'gitlab.com:port',
      ]) {
        expect(() => load(`gitlab: { host: ${bad} }\n`), bad).toThrow(
          'gitlab.host: 应为主机名，如 gitlab.example.com，不带 https://',
        );
      }
      for (const bad of ['poll_minutes: 0', 'poll_minutes: -1', 'account: ""', 'acount: x']) {
        expect(() => load(`gitlab: { ${bad} }\n`), bad).toThrow(ConfigError);
      }
    });

    it('disables only the repo whose template or scout agent is missing', () => {
      const X = `id: x
stages:
  - { id: implement, agent: claude-coder }
  - { id: review, kind: review, agent: claude-reviewer }
  - { id: merge, kind: merge }
`;
      const source = {
        branch: 'main',
        sha: '1'.repeat(40),
        files: [{ file: 'x.yaml', source: X }],
      };
      const cfg = load(
        `gitlab:
  repos:
    app: { issues_repo: acme/app, template: nope, scout: { agent: nobody } }
    own: { issues_repo: acme/own, template: x, auto_accept: { max_risk: low } }
    fine: { issues_repo: acme/fine, template: self-dev, scout: { agent: claude-reviewer } }
`,
        { own: source },
      );
      expect(cfg.errors).toEqual({
        [gitlabConfigKey('app')]: [
          '模板 nope 不存在或无效',
          '侦察用的 Agent nobody 不存在或未启用',
        ],
      });
      // The repo's own templates count, and what works but likely not as meant is warned about.
      expect(cfg.warnings).toEqual({
        'config.yaml': [expect.stringMatching(/^仓库 own 会自动采纳大小为 L 的提案/)],
      });
      expect(gitlabConfigKey('app')).toBe('config.yaml#gitlab.repos.app');
    });

    it('keeps a repo in two or three sources in the first of github, gitlab, backlog only', () => {
      const cfg = load(`github:
  repos:
    hub: { template: self-dev }
    all: { template: self-dev }
gitlab:
  repos:
    hub: { issues_repo: acme/hub, template: nope }
    all: { issues_repo: acme/all, template: self-dev }
    lab: { issues_repo: acme/lab, template: self-dev }
    labbed: { issues_repo: acme/labbed, template: self-dev }
backlog:
  repos:
    all: { template: self-dev }
    labbed: { template: nope, scout: { agent: nobody } }
    local: { template: self-dev }
`);
      // Only the conflicts are told: the later entries' settings are not used either way.
      expect(cfg.errors).toEqual({
        [gitlabConfigKey('hub')]: [inBoth('hub', 'github', 'gitlab')],
        [gitlabConfigKey('all')]: [inBoth('all', 'github', 'gitlab')],
        [backlogConfigKey('all')]: [inBoth('all', 'github', 'backlog')],
        [backlogConfigKey('labbed')]: [inBoth('labbed', 'gitlab', 'backlog')],
      });
      expect(cfg.warnings).toEqual({});
      // The first source keeps each repo; the others' repos are fine.
      const sources = ['hub', 'all', 'lab', 'labbed', 'local'].map((name) =>
        requirementSource(cfg.master, name),
      );
      expect(sources).toEqual(['github', 'github', 'gitlab', 'gitlab', 'backlog']);
    });

    it('says so in English when config.yaml says so', () => {
      try {
        const cfg = load(`language: en
github:
  repos:
    all: { template: self-dev }
gitlab:
  repos:
    all: { issues_repo: acme/all, template: self-dev }
    lab: { issues_repo: acme/lab, template: nope }
backlog:
  repos:
    lab: { template: self-dev }
`);
        expect(cfg.errors).toEqual({
          [gitlabConfigKey('all')]: [
            'Repo all is in both github.repos and gitlab.repos: a repo takes its requirements from one source only (GitHub issues, GitLab issues, Gitea issues or the local backlog). The settings in gitlab.repos are not in effect and GitHub keeps working as before; to use GitLab issues instead, remove the repo from github.repos',
          ],
          [gitlabConfigKey('lab')]: ['Template nope does not exist or is invalid'],
          [backlogConfigKey('lab')]: [
            'Repo lab is in both gitlab.repos and backlog.repos: a repo takes its requirements from one source only (GitHub issues, GitLab issues, Gitea issues or the local backlog). The settings in backlog.repos are not in effect and GitLab keeps working as before; to use the local backlog instead, remove the repo from gitlab.repos',
          ],
        });
        // An invalid config.yaml keeps the language in use: English, from the load above.
        const bad = (config: string) => {
          try {
            load(`language: en\n${config}`);
          } catch (err) {
            return (err as Error).message;
          }
          return '';
        };
        const messages = [
          bad('gitlab:\n  repos:\n    app: { issues_repo: app, template: x }\n'),
          bad('gitlab: { host: "https://gitlab.example.com" }\n'),
        ];
        expect(messages[0]).toContain('gitlab.repos.app.issues_repo: should be group/name');
        expect(messages[1]).toContain(
          'gitlab.host: should be a host name such as gitlab.example.com, without https://',
        );
        for (const text of [...Object.values(cfg.errors).flat(), ...messages]) {
          expect(text).not.toMatch(/[一-鿿]/);
        }
      } finally {
        // Back to the default language, zod's messages included, for the other tests.
        load('port: 4870\n');
      }
    });
  });

  describe('gitea', () => {
    function load(config: string) {
      const paths = home();
      writeFile(paths.configFile, config);
      return loadConfig(paths, ['claude-code'], ['claude-code']);
    }
    /** What loading `config` throws, or '' when it loads. */
    function loadError(config: string): string {
      try {
        load(config);
      } catch (err) {
        expect(err).toBeInstanceOf(ConfigError);
        return (err as Error).message;
      }
      return '';
    }
    const URL_CREDENTIALS =
      'gitea.url: 地址里不能带用户名和密码，API 令牌请放在 token_env 指定的环境变量里';
    const URL_SCHEME = 'gitea.url: 应为 http:// 或 https:// 开头的地址';
    const PR_NEEDS_PUSH =
      'deliver: pr 要求 push: true：开 PR 要先把 Run 的分支推送到 Gitea，PR 合并后还要从 Gitea 拉取目标分支';
    /** The reason told when repo `name` is in `kept`'s repos and also in `dropped`'s. */
    function inBoth(name: string, kept: 'github' | 'gitlab' | 'gitea', dropped: string) {
      const side = { github: 'GitHub', gitlab: 'GitLab', gitea: 'Gitea' }[kept];
      const use = dropped === 'gitea' ? '改用 Gitea issue' : '改用本地提案池';
      return `仓库 ${name} 同时写在 ${kept}.repos 和 ${dropped}.repos 里：一个仓库只能选一种需求来源（GitHub issue、GitLab issue、Gitea issue 或本地提案池）。${dropped}.repos 里的设置没有生效，${side} 一侧照常工作；想${use}，就把它从 ${kept}.repos 里删掉`;
    }

    it('is off unless written, and reads its section and repos with their defaults', () => {
      expect(load('port: 4870\n').master.gitea).toBeUndefined();
      const empty = load('gitea: { url: "https://codeberg.org" }\n');
      expect(empty.master.gitea).toEqual({
        url: 'https://codeberg.org',
        token_env: 'GITEA_TOKEN',
        poll_minutes: 5,
        repos: {},
      });
      expect(empty.errors).toEqual({});
      expect(empty.warnings).toEqual({});
      const cfg = load(`gitea:
  url: https://git.example.com/gitea/
  token_env: CODEBERG_PAT
  account: ares1-bot
  poll_minutes: 2
  repos:
    app: { issues_repo: acme/app, template: self-dev }
    full:
      issues_repo: acme/full.repo_1
      template: self-dev
      scout: { agent: claude-reviewer, auto: false }
      auto_accept: { max_risk: low, max_size: M, max_per_day: 2 }
      auto_merge: true
      daily_budget_usd: 4
      max_run_attempts: 2
      push: true
      deliver: push
      watch_ci: false
`);
      expect(cfg.errors).toEqual({});
      expect(cfg.warnings).toEqual({});
      expect(cfg.master.gitea).toEqual({
        // The trailing / is left out, the path the Gitea is served under kept.
        url: 'https://git.example.com/gitea',
        token_env: 'CODEBERG_PAT',
        account: 'ares1-bot',
        poll_minutes: 2,
        repos: {
          app: {
            issues_repo: 'acme/app',
            template: 'self-dev',
            auto_accept: { max_risk: 'none', max_size: 'L' },
            auto_merge: false,
            max_run_attempts: 3,
            push: false,
            deliver: 'push',
            watch_ci: false,
          },
          full: {
            issues_repo: 'acme/full.repo_1',
            template: 'self-dev',
            scout: {
              agent: 'claude-reviewer',
              fallback_agents: [],
              auto: false,
              interval_minutes: 0,
              max_proposals: 5,
            },
            auto_accept: { max_risk: 'low', max_size: 'M', max_per_day: 2 },
            auto_merge: true,
            daily_budget_usd: 4,
            max_run_attempts: 2,
            push: true,
            deliver: 'push',
            watch_ci: false,
          },
        },
      });
      expect(requirementSource(cfg.master, 'full')).toBe('gitea');
    });

    it('takes an http or https address, written the same way however it ends', () => {
      for (const [url, written] of [
        ['https://codeberg.org', 'https://codeberg.org'],
        ['https://codeberg.org/', 'https://codeberg.org'],
        ['HTTPS://Codeberg.ORG/', 'https://codeberg.org'],
        ['http://localhost:3000', 'http://localhost:3000'],
        ['https://example.com:8443/git//', 'https://example.com:8443/git'],
      ]) {
        expect(load(`gitea: { url: "${url}" }\n`).master.gitea?.url, url).toBe(written);
      }
    });

    it('refuses an address with a user name or password, of another scheme, or none', () => {
      for (const url of ['https://me:secret@codeberg.org', 'https://token@codeberg.org']) {
        expect(loadError(`gitea: { url: "${url}" }\n`), url).toContain(URL_CREDENTIALS);
      }
      for (const url of ['ftp://codeberg.org', 'codeberg.org', 'ssh://git@codeberg.org', '']) {
        expect(loadError(`gitea: { url: "${url}" }\n`), url).toContain(URL_SCHEME);
      }
      for (const url of ['https://codeberg.org/?page=1', 'https://codeberg.org/#top']) {
        expect(loadError(`gitea: { url: "${url}" }\n`), url).toContain(
          'gitea.url: 地址里不能带 ? 或 # 之后的部分',
        );
      }
      // It has no default: which Gitea is the user's to say.
      expect(loadError('gitea: {}\n')).toContain('gitea.url');
    });

    it('takes an environment variable name as token_env, and checks the rest of the section', () => {
      for (const name of ['GITEA_TOKEN', 'FORGEJO_TOKEN', 'my_token_2', '_T']) {
        const cfg = load(`gitea: { url: "https://codeberg.org", token_env: ${name} }\n`);
        expect(cfg.master.gitea?.token_env).toBe(name);
      }
      for (const bad of ['', '2TOKEN', 'MY-TOKEN', 'MY TOKEN', '$GITEA_TOKEN', '__proto__']) {
        expect(
          loadError(`gitea: { url: "https://codeberg.org", token_env: "${bad}" }\n`),
          bad,
        ).toContain('gitea.token_env: 应为环境变量名：字母、数字和 _，不以数字开头');
      }
      for (const bad of ['poll_minutes: 0', 'account: ""', 'host: codeberg.org']) {
        expect(loadError(`gitea: { url: "https://codeberg.org", ${bad} }\n`), bad).not.toBe('');
      }
    });

    it('refuses as token_env a variable the Master uses otherwise, or a GitHub or GitLab token', () => {
      for (const name of [
        'PATH',
        'HOME',
        'TMPDIR',
        'PORT',
        'CI',
        'NO_COLOR',
        'GIT_CONFIG_COUNT',
        'GIT_CONFIG_GLOBAL',
        'GIT_TERMINAL_PROMPT',
        'GIT_ASKPASS',
        'GH_CONFIG_DIR',
        'ARES1_GITEA_TOKEN',
        'ARES1_SERVICE_URL',
        ...GITHUB_TOKEN_VARS,
        ...GITLAB_TOKEN_VARS,
      ]) {
        const error = loadError(`gitea: { url: "https://codeberg.org", token_env: ${name} }\n`);
        expect(error, name).toContain(`gitea.token_env: ${name} 不能用`);
        expect(error, name).toContain('GITEA_TOKEN');
      }
      setLang('en');
      const error = loadError('gitea: { url: "https://codeberg.org", token_env: GH_TOKEN }\n');
      expect(error).toContain(
        'gitea.token_env: GH_TOKEN cannot be used: the Master sets it itself or finds programs and logins with it, or it is a GitHub or GitLab token variable; use GITEA_TOKEN or another variable kept for the Gitea token',
      );
      expect(error).not.toMatch(/[一-鿿]/);
    });

    it('needs the repo as owner/name', () => {
      for (const path of ['acme/app', 'my-org/my.repo_1']) {
        expect(GiteaRepoSchema.parse({ issues_repo: path, template: 'x' }).issues_repo).toBe(path);
      }
      const bad = [
        'app',
        '',
        '/app',
        'acme/',
        'acme/sub/app',
        'https://codeberg.org/a/b',
        // Of the characters names have, but leading the client's URLs elsewhere: refused when
        // config.yaml loads, not only once the client is called.
        '../x',
        './name',
        'acme/..',
        'acme/.',
      ];
      for (const path of bad) {
        const parsed = GiteaRepoSchema.safeParse({ issues_repo: path, template: 'x' });
        expect(
          parsed.error?.issues.map((i) => i.message),
          path,
        ).toEqual(['格式应为 owner/name，两段都不能是 . 或 ..']);
        expect(isGiteaRepoPath(path), path).toBe(false);
      }
      // Dots inside a name are fine, as Gitea has them.
      for (const path of ['a.b/c', '.github/x', 'acme/..hidden', 'acme/v1.0']) {
        expect(isGiteaRepoPath(path), path).toBe(true);
        expect(GiteaRepoSchema.safeParse({ issues_repo: path, template: 'x' }).success).toBe(true);
      }
      const section = (repo: string) =>
        `gitea:\n  url: https://codeberg.org\n  repos:\n    app: ${repo}\n`;
      // Nothing resolves it from the remotes, as gh does for GitHub.
      expect(loadError(section('{ template: self-dev }'))).toContain('gitea.repos.app.issues_repo');
      expect(loadError(section('{ issues_repo: app, template: x }'))).toContain(
        'gitea.repos.app.issues_repo: 格式应为 owner/name，两段都不能是 . 或 ..',
      );
      expect(loadError(section('{ issues_repo: ../x, template: x }'))).toContain(
        'gitea.repos.app.issues_repo: 格式应为 owner/name，两段都不能是 . 或 ..',
      );
    });

    it('delivers by pull request with push, and disables a repo asking for one without push', () => {
      const repo = (fields: string, template = 'self-dev') =>
        `gitea:\n  url: https://codeberg.org\n  repos:\n    app: { issues_repo: a/b, template: ${template}${fields} }\n`;
      for (const fields of [
        '',
        ', deliver: push, push: true',
        ', watch_ci: false',
        ', deliver: pr, push: true',
      ]) {
        const cfg = load(repo(fields));
        expect(cfg.errors, fields).toEqual({});
        expect(cfg.warnings, fields).toEqual({});
      }
      const byPr = load(repo(', deliver: pr, push: true')).master;
      expect(byPr.gitea?.repos.app).toMatchObject({ deliver: 'pr', push: true });
      expect(deliversByPr(byPr, 'app')).toBe(true);
      // A pull request needs the Run's branch on Gitea, which only repos with push have.
      for (const fields of [', deliver: pr', ', deliver: pr, push: false']) {
        const cfg = load(repo(fields));
        expect(cfg.errors, fields).toEqual({ [giteaConfigKey('app')]: [PR_NEEDS_PUSH] });
        expect(cfg.warnings, fields).toEqual({});
      }
      // Told together with the repo's other problems.
      expect(load(repo(', deliver: pr', 'nope')).errors).toEqual({
        [giteaConfigKey('app')]: ['模板 nope 不存在或无效', PR_NEEDS_PUSH],
      });
      // GitLab's word is no Gitea's.
      expect(loadError(repo(', deliver: mr'))).toContain('gitea.repos.app.deliver');
      expect(loadError(repo(', deliver: mr, push: true'))).toContain('gitea.repos.app.deliver');
    });

    describe('watch_ci', () => {
      const repo = (fields: string) =>
        `gitea:\n  url: https://codeberg.org\n  repos:\n    app: { issues_repo: a/b, template: self-dev${fields} }\n`;

      it('is off unless written, and warns of it without push, the repo still working', () => {
        const base = { issues_repo: 'a/b', template: 'x' };
        expect(GiteaRepoSchema.parse(base).watch_ci).toBe(false);
        expect(GiteaRepoSchema.parse({ ...base, watch_ci: true }).watch_ci).toBe(true);
        for (const fields of ['', ', watch_ci: false', ', watch_ci: true, push: true']) {
          const cfg = load(repo(fields));
          expect(cfg.errors, fields).toEqual({});
          expect(cfg.warnings, fields).toEqual({});
        }
        expect(load(repo(', watch_ci: true, push: true')).master.gitea?.repos.app).toMatchObject({
          watch_ci: true,
          push: true,
        });
        const cfg = load(repo(', watch_ci: true'));
        expect(cfg.errors).toEqual({});
        expect(cfg.warnings).toEqual({
          'config.yaml': [
            '仓库 app 开了 watch_ci，但没开 push: true：Master 只读 push: true 的仓库的目标分支在 Gitea 上的 CI，所以 watch_ci 不起作用。想让 CI 失败记为目标分支坏了，就同时开 push: true',
          ],
        });
        expect(cfg.master.gitea?.repos.app?.watch_ci).toBe(true);
        try {
          expect(load(`language: en\n${repo(', watch_ci: true')}`).warnings).toEqual({
            'config.yaml': [
              'Repo app has watch_ci on but not push: true: the Master reads the CI of the target branch on Gitea only for repos with push: true, so watch_ci has no effect. To have the CI failing count as the target branch broken, turn on push: true too',
            ],
          });
        } finally {
          setLang('zh');
        }
      });
    });

    it('disables only the repo whose template or scout agent is missing', () => {
      const cfg = load(`gitea:
  url: https://codeberg.org
  repos:
    app: { issues_repo: acme/app, template: nope, scout: { agent: nobody } }
    fine: { issues_repo: acme/fine, template: self-dev, scout: { agent: claude-reviewer } }
`);
      expect(cfg.errors).toEqual({
        [giteaConfigKey('app')]: ['模板 nope 不存在或无效', '侦察用的 Agent nobody 不存在或未启用'],
      });
    });

    it('keeps a repo in two sources in the first of github, gitlab, gitea, backlog only', () => {
      const cfg = load(`github:
  repos:
    hub: { template: self-dev }
gitlab:
  repos:
    lab: { issues_repo: acme/lab, template: self-dev }
gitea:
  url: https://codeberg.org
  repos:
    hub: { issues_repo: acme/hub, template: nope }
    lab: { issues_repo: acme/lab, template: self-dev, deliver: pr }
    tea: { issues_repo: acme/tea, template: self-dev }
    teatwo: { issues_repo: acme/teatwo, template: self-dev }
backlog:
  repos:
    teatwo: { template: self-dev }
    local: { template: self-dev }
`);
      // Only the conflicts are told: the later entries' settings are not used either way.
      expect(cfg.errors).toEqual({
        [giteaConfigKey('hub')]: [inBoth('hub', 'github', 'gitea')],
        [giteaConfigKey('lab')]: [inBoth('lab', 'gitlab', 'gitea')],
        [backlogConfigKey('teatwo')]: [inBoth('teatwo', 'gitea', 'backlog')],
      });
      expect(cfg.warnings).toEqual({});
      const sources = ['hub', 'lab', 'tea', 'teatwo', 'local'].map((name) =>
        requirementSource(cfg.master, name),
      );
      expect(sources).toEqual(['github', 'gitlab', 'gitea', 'gitea', 'backlog']);
    });

    it('says so in English when config.yaml says so', () => {
      try {
        const cfg = load(`language: en
github:
  repos:
    hub: { template: self-dev }
gitea:
  url: https://codeberg.org
  repos:
    hub: { issues_repo: acme/hub, template: self-dev }
    pr: { issues_repo: acme/pr, template: self-dev, deliver: pr }
    pushed: { issues_repo: acme/pushed, template: self-dev, deliver: pr, push: true }
    ci: { issues_repo: acme/ci, template: self-dev, watch_ci: true, push: true }
    both: { issues_repo: acme/both, template: self-dev }
backlog:
  repos:
    both: { template: self-dev }
`);
        expect(cfg.errors).toEqual({
          [giteaConfigKey('hub')]: [
            'Repo hub is in both github.repos and gitea.repos: a repo takes its requirements from one source only (GitHub issues, GitLab issues, Gitea issues or the local backlog). The settings in gitea.repos are not in effect and GitHub keeps working as before; to use Gitea issues instead, remove the repo from github.repos',
          ],
          [giteaConfigKey('pr')]: [
            "deliver: pr needs push: true: a pull request needs the Run's branch pushed to Gitea, and the target branch pulled from Gitea once it is merged",
          ],
          [backlogConfigKey('both')]: [
            'Repo both is in both gitea.repos and backlog.repos: a repo takes its requirements from one source only (GitHub issues, GitLab issues, Gitea issues or the local backlog). The settings in backlog.repos are not in effect and Gitea keeps working as before; to use the local backlog instead, remove the repo from gitea.repos',
          ],
        });
        const messages = [
          loadError('language: en\ngitea: { url: "https://me:secret@codeberg.org" }\n'),
          loadError('language: en\ngitea: { url: "ftp://codeberg.org" }\n'),
          loadError('language: en\ngitea: { url: "https://codeberg.org/?a=1" }\n'),
          loadError('language: en\ngitea: { url: "https://codeberg.org", token_env: "2X" }\n'),
          loadError(
            'language: en\ngitea:\n  url: https://codeberg.org\n  repos:\n    app: { issues_repo: app, template: x }\n',
          ),
        ];
        expect(messages[0]).toContain(
          'gitea.url: the address cannot carry a user name and password; put the API token in the environment variable token_env names',
        );
        expect(messages[1]).toContain('gitea.url: should be an http:// or https:// URL');
        expect(messages[2]).toContain(
          'gitea.url: the address cannot have a query (?) or a fragment (#)',
        );
        expect(messages[3]).toContain(
          'gitea.token_env: should be an environment variable name: letters, digits and _, not starting with a digit',
        );
        expect(messages[4]).toContain(
          'gitea.repos.app.issues_repo: should be owner/name, neither part . or ..',
        );
        for (const text of [...Object.values(cfg.errors).flat(), ...messages]) {
          expect(text).not.toMatch(/[一-鿿]/);
        }
      } finally {
        // Back to the default language, zod's messages included, for the other tests.
        load('port: 4870\n');
      }
    });
  });

  it('disables invalid agents and templates instead of failing', () => {
    const paths = home();
    writeFile(
      paths.agentsFile,
      `agents:
  ok: { cli: claude-code, model: sonnet }
  typo: { cli: claude-code, model: sonnet, tierr: high }
  unknown: { cli: nope, model: x }
  off: { cli: claude-code, model: sonnet, enabled: false }
`,
    );
    writeFile(
      join(paths.workflowsDir, 'bad.yaml'),
      `id: bad
stages:
  - id: a
    agent: off
  - id: b
    agent_candidates: [ok]
  - id: r
    kind: review
    agent: ok
    planning: llm
  - id: m
    kind: merge
  - id: c
    agent: ok
    on_fail: nowhere
`,
    );
    const cfg = loadConfig(paths, ['claude-code']);
    expect([...cfg.agents.keys()]).toEqual(['ok']);
    expect(cfg.errors['agents.yaml#typo']?.[0]).toMatch(/tierr/);
    expect(cfg.errors['agents.yaml#unknown']?.[0]).toMatch(/不支持的 cli/);
    const bad = cfg.errors['workflows/bad.yaml'] ?? [];
    expect(bad.join('\n')).toMatch(/Agent off 不存在或未启用/);
    // Candidates are fine on an agent stage.
    expect(bad.join('\n')).not.toMatch(/阶段 b：/);
    expect(bad.join('\n')).toMatch(/planning: llm（拆分任务）只能用在 agent（编码）阶段/);
    expect(bad.join('\n')).toMatch(/merge 阶段必须是最后一个/);
    expect(bad.join('\n')).toMatch(/回退目标 nowhere 不存在/);
    expect(cfg.templates.has('bad')).toBe(false);
    // self-dev refers to agents that are now missing
    expect(cfg.errors['workflows/self-dev.yaml']).toBeDefined();

    // Every entry is still listed, with why it is not in use (shown on the config page).
    expect(cfg.agentEntries.map((e) => [e.id, e.state, e.config?.model ?? null, e.rawCli])).toEqual(
      [
        ['ok', 'enabled', 'sonnet', 'claude-code'],
        ['typo', 'invalid', null, 'claude-code'],
        ['unknown', 'invalid', 'x', 'nope'],
        ['off', 'disabled', 'sonnet', 'claude-code'],
      ],
    );
    expect(cfg.agentEntries[1]?.errors).toEqual(cfg.errors['agents.yaml#typo']);
    expect(cfg.agentEntries[1]?.rawModel).toBe('sonnet');
    expect(cfg.agentEntries[3]?.errors).toEqual([]);
  });

  it("keeps an invalid agent's enabled as written, when it is true or false", () => {
    const paths = home();
    writeFile(
      paths.agentsFile,
      `agents:
  off: { cli: claude-code, model: sonnet, tierr: high, enabled: false }
  on: { cli: claude-code, model: sonnet, tierr: high, enabled: true }
  unsaid: { cli: claude-code, model: sonnet, tierr: high }
  wrong: { cli: claude-code, model: sonnet, enabled: 'no' }
  fine: { cli: claude-code, model: sonnet, enabled: false }
`,
    );
    const cfg = loadConfig(paths, ['claude-code']);
    expect(cfg.agentEntries.map((e) => [e.id, e.state, e.rawEnabled])).toEqual([
      ['off', 'invalid', false],
      ['on', 'invalid', true],
      ['unsaid', 'invalid', null],
      ['wrong', 'invalid', null],
      ['fine', 'disabled', false],
    ]);
  });

  it('lists every template file with its path and source, valid or not', () => {
    const paths = home();
    writeFile(join(paths.workflowsDir, 'broken.yaml'), 'id: [\n');
    writeFile(join(paths.workflowsDir, 'notes.txt'), 'ignored');
    const cfg = loadConfig(paths, ['claude-code'], ['claude-code']);
    expect(cfg.dir).toBe(paths.home);
    expect(cfg.configFile).toEqual({
      path: paths.configFile,
      source: readFileSync(paths.configFile, 'utf8'),
    });
    expect(cfg.agentsFile.source).toMatch(/claude-coder/);
    expect(cfg.templateFiles.map((f) => [f.key, f.templateId])).toEqual([
      ['workflows/broken.yaml', null],
      ['workflows/self-dev.yaml', 'self-dev'],
    ]);
    const [broken, selfDev] = cfg.templateFiles;
    expect(broken?.source).toBe('id: [\n');
    expect(broken?.errors[0]).toMatch(/不是合法的 YAML/);
    expect(broken?.errors).toEqual(cfg.errors['workflows/broken.yaml']);
    expect(selfDev).toMatchObject({
      file: 'self-dev.yaml',
      path: join(paths.workflowsDir, 'self-dev.yaml'),
      source: readFileSync(join(paths.workflowsDir, 'self-dev.yaml'), 'utf8'),
      errors: [],
      warnings: [],
    });
  });

  it('accepts an effort field, but not together with --effort in args', () => {
    const paths = home();
    writeFile(
      paths.agentsFile,
      `agents:
  plain: { cli: claude-code, model: sonnet }
  high: { cli: claude-code, model: opus, effort: high }
  legacy: { cli: claude-code, model: opus, args: [--effort, max] }
  both: { cli: claude-code, model: opus, effort: high, args: [--effort, low] }
  both_eq: { cli: claude-code, model: opus, effort: high, args: [--effort=low] }
  bad: { cli: claude-code, model: opus, effort: extreme }
`,
    );
    const cfg = loadConfig(paths, ['claude-code']);
    expect([...cfg.agents.keys()]).toEqual(['plain', 'high', 'legacy']);
    expect(cfg.agents.get('plain')?.effort).toBeUndefined();
    expect(cfg.agents.get('high')?.effort).toBe('high');
    expect(cfg.errors['agents.yaml#both']?.join('\n')).toMatch(/不能同时配置/);
    expect(cfg.errors['agents.yaml#both_eq']?.join('\n')).toMatch(/不能同时配置/);
    expect(cfg.errors['agents.yaml#bad']?.[0]).toMatch(/^effort:/);

    // The effort an agent effectively runs with, also from older args-only configs.
    const effort = (id: string) => {
      const a = cfg.agents.get(id);
      return a && agentEffort(a);
    };
    expect(effort('plain')).toBeUndefined();
    expect(effort('high')).toBe('high');
    expect(effort('legacy')).toBe('max');
    expect(agentEffort({ args: ['--verbose', '--effort=xhigh'] })).toBe('xhigh');
  });

  it('accepts cursor-agent agents, with the effort in the model name only', () => {
    const paths = home();
    writeFile(
      paths.agentsFile,
      `agents:
  grok: { cli: cursor-agent, model: grok-4.7-high }
  grok_effort: { cli: cursor-agent, model: grok-4.7, effort: high }
`,
    );
    const cfg = loadConfig(paths, ['claude-code', 'cursor-agent']);
    expect([...cfg.agents.keys()]).toEqual(['grok']);
    expect(cfg.errors['agents.yaml#grok_effort']?.join('\n')).toMatch(/写进 model/);
    // Unknown CLIs are still rejected.
    expect(loadConfig(paths, ['claude-code']).errors['agents.yaml#grok']?.[0]).toMatch(
      /不支持的 cli：cursor-agent/,
    );
  });

  it('accepts codex agents for read-only stages, the scout and coding, warning about "safe"', () => {
    const paths = home();
    writeFile(
      paths.agentsFile,
      `agents:
  codex-coder: { cli: codex, model: gpt-5.5, effort: max }
  codex-reviewer: { cli: codex, model: gpt-5.5, effort: high }
  codex-docs: { cli: codex, model: gpt-5.5, permission: safe }
`,
    );
    // The default template names claude agents.
    rmSync(join(paths.workflowsDir, 'self-dev.yaml'));
    writeFile(
      join(paths.workflowsDir, 'codex.yaml'),
      `id: codex
stages:
  - { id: assess, kind: assess, agent: codex-reviewer }
  - { id: implement, kind: agent, agent: codex-coder, planning: auto, inputs: [assessment] }
  - { id: review, kind: review, agent: codex-reviewer, inputs: [diff, assessment], on_fail: implement }
  - { id: merge, kind: merge, gate: true }
`,
    );
    writeFile(
      paths.configFile,
      `github:
  repos:
    app:
      template: codex
      scout: { agent: codex-reviewer }
`,
    );
    const cfg = loadConfig(paths, BUILTIN_CLIS, BUILTIN_READ_ONLY_CLIS);
    expect(BUILTIN_CLIS).toContain('codex');
    expect(BUILTIN_READ_ONLY_CLIS).toContain('codex');
    expect([...cfg.agents.keys()]).toEqual(['codex-coder', 'codex-reviewer', 'codex-docs']);
    expect(cfg.errors).toEqual({});
    expect(cfg.templates.has('codex')).toBe(true);
    // "safe" runs, but Codex cannot keep it from running commands: said where it is shown.
    const docs = cfg.agentEntries.find((e) => e.id === 'codex-docs');
    expect(docs?.state).toBe('enabled');
    expect(docs?.warnings).toHaveLength(1);
    expect(docs?.warnings[0]).toMatch(/Codex 没有「只改文件、不执行命令」的模式/);
    expect(cfg.warnings).toEqual({ 'agents.yaml#codex-docs': docs?.warnings });
    expect(cfg.agentEntries.find((e) => e.id === 'codex-coder')?.warnings).toEqual([]);

    // Loading follows config.yaml's language.
    writeFile(paths.configFile, 'language: en\n');
    const en = loadConfig(paths, BUILTIN_CLIS, BUILTIN_READ_ONLY_CLIS);
    const warning = en.warnings['agents.yaml#codex-docs']?.join('\n') ?? '';
    expect(warning).toMatch(/Codex has no "edits only, no commands" mode/);
    expect(warning).not.toMatch(/[一-鿿]/);
  });

  it('accepts gemini agents for coding and review, refusing an effort and warning about "safe"', () => {
    const paths = home();
    writeFile(
      paths.agentsFile,
      `agents:
  gemini-coder: { cli: gemini, model: gemini-2.5-pro }
  gemini-reviewer: { cli: gemini, model: gemini-2.5-flash }
  gemini-docs: { cli: gemini, model: gemini-2.5-flash, permission: safe }
  gemini-effort: { cli: gemini, model: gemini-2.5-pro, effort: high }
`,
    );
    // The default template names claude agents.
    rmSync(join(paths.workflowsDir, 'self-dev.yaml'));
    writeFile(
      join(paths.workflowsDir, 'gemini.yaml'),
      `id: gemini
stages:
  - { id: implement, kind: agent, agent: gemini-coder }
  - { id: review, kind: review, agent: gemini-reviewer, inputs: [diff], on_fail: implement }
  - { id: merge, kind: merge, gate: true }
`,
    );
    const cfg = loadConfig(paths, BUILTIN_CLIS, BUILTIN_READ_ONLY_CLIS);
    expect(BUILTIN_CLIS).toContain('gemini');
    // Gemini CLI enforces no read-only run of its own.
    expect(BUILTIN_READ_ONLY_CLIS).not.toContain('gemini');
    expect([...cfg.agents.keys()]).toEqual(['gemini-coder', 'gemini-reviewer', 'gemini-docs']);
    expect(cfg.templates.has('gemini')).toBe(true);
    for (const id of ['gemini-coder', 'gemini-reviewer']) {
      expect(cfg.agentEntries.find((e) => e.id === id)?.warnings, id).toEqual([]);
    }
    // "safe" runs, but Gemini CLI cannot keep it from running commands: said where it is shown.
    const docs = cfg.agentEntries.find((e) => e.id === 'gemini-docs');
    expect(docs?.state).toBe('enabled');
    expect(docs?.warnings).toHaveLength(1);
    expect(docs?.warnings[0]).toMatch(/Gemini CLI 的 permission: safe 用 auto_edit 模式/);
    expect(cfg.warnings).toEqual({ 'agents.yaml#gemini-docs': docs?.warnings });
    // The CLI has no effort at all.
    expect(Object.keys(cfg.errors)).toEqual(['agents.yaml#gemini-effort']);
    expect(cfg.errors['agents.yaml#gemini-effort']?.join('\n')).toMatch(
      /gemini 不能配置 effort，请去掉 effort 字段/,
    );
    expect(cfg.agentEntries.find((e) => e.id === 'gemini-effort')?.state).toBe('invalid');

    // Loading follows config.yaml's language.
    writeFile(paths.configFile, 'language: en\n');
    const en = loadConfig(paths, BUILTIN_CLIS, BUILTIN_READ_ONLY_CLIS);
    const warning = en.warnings['agents.yaml#gemini-docs']?.join('\n') ?? '';
    expect(warning).toMatch(/Gemini CLI runs permission: safe in its auto_edit mode/);
    expect(warning).not.toMatch(/[一-鿿]/);
    const error = en.errors['agents.yaml#gemini-effort']?.join('\n') ?? '';
    expect(error).toMatch(/gemini does not take an effort: remove the effort field/);
    expect(error).not.toMatch(/[一-鿿]/);
  });

  it('refuses gemini agents where a stage or the scout runs read-only', () => {
    const paths = home();
    writeFile(paths.agentsFile, 'agents:\n  gemini: { cli: gemini, model: gemini-2.5-pro }\n');
    rmSync(join(paths.workflowsDir, 'self-dev.yaml'));
    writeFile(
      join(paths.workflowsDir, 'assess.yaml'),
      `id: assess
stages:
  - { id: assess, kind: assess, agent: gemini }
  - { id: implement, kind: agent, agent: gemini, inputs: [assessment] }
`,
    );
    const cfg = loadConfig(paths, BUILTIN_CLIS, BUILTIN_READ_ONLY_CLIS);
    expect(cfg.templates.has('assess')).toBe(false);
    expect(cfg.errors['workflows/assess.yaml']?.join('\n')).toMatch(
      /Agent gemini 的 CLI gemini 不支持，请换用 claude-code、codex、opencode 的 Agent/,
    );
  });

  it('accepts opencode agents of any provider for every stage and the scout, refusing an effort', () => {
    const paths = home();
    writeFile(
      paths.agentsFile,
      `agents:
  opencode-coder: { cli: opencode, model: anthropic/claude-sonnet-4-5#high }
  opencode-reviewer: { cli: opencode, model: openrouter/qwen/qwen3-coder }
  opencode-docs: { cli: opencode, model: deepseek/deepseek-chat, permission: safe }
  opencode-effort: { cli: opencode, model: openai/gpt-5.5, effort: high }
`,
    );
    // The default template names claude agents.
    rmSync(join(paths.workflowsDir, 'self-dev.yaml'));
    writeFile(
      join(paths.workflowsDir, 'opencode.yaml'),
      `id: opencode
stages:
  - { id: assess, kind: assess, agent: opencode-reviewer }
  - { id: implement, kind: agent, agent: opencode-coder, inputs: [assessment], planning: auto }
  - id: review
    kind: review
    agent: opencode-reviewer
    inputs: [assessment, diff]
    on_fail: implement
  - { id: merge, kind: merge, gate: true }
`,
    );
    writeFile(
      paths.configFile,
      'backlog:\n  repos:\n    demo: { template: opencode, scout: { agent: opencode-reviewer } }\n',
    );
    const cfg = loadConfig(paths, BUILTIN_CLIS, BUILTIN_READ_ONLY_CLIS);
    expect(BUILTIN_CLIS).toContain('opencode');
    // Its adapter's permissions keep a read-only run read-only.
    expect(BUILTIN_READ_ONLY_CLIS).toContain('opencode');
    expect([...cfg.agents.keys()]).toEqual([
      'opencode-coder',
      'opencode-reviewer',
      'opencode-docs',
    ]);
    expect(cfg.agents.get('opencode-coder')?.model).toBe('anthropic/claude-sonnet-4-5#high');
    expect(cfg.templates.has('opencode')).toBe(true);
    expect(cfg.master.backlog?.repos.demo?.scout?.agent).toBe('opencode-reviewer');
    // "safe" is exactly what it does: no warning.
    for (const id of ['opencode-coder', 'opencode-reviewer', 'opencode-docs']) {
      expect(cfg.agentEntries.find((e) => e.id === id)?.warnings, id).toEqual([]);
    }
    expect(cfg.warnings).toEqual({});
    // The effort is the model's variant, in the model.
    expect(Object.keys(cfg.errors)).toEqual(['agents.yaml#opencode-effort']);
    expect(cfg.errors['agents.yaml#opencode-effort']?.join('\n')).toMatch(
      /opencode 的 effort 包含在模型名里（如 anthropic\/claude-sonnet-4-5#high），请写进 model，不要配置 effort 字段/,
    );
    expect(cfg.agentEntries.find((e) => e.id === 'opencode-effort')?.state).toBe('invalid');

    writeFile(
      paths.configFile,
      'language: en\nbacklog:\n  repos:\n    demo: { template: opencode, scout: { agent: opencode-reviewer } }\n',
    );
    const en = loadConfig(paths, BUILTIN_CLIS, BUILTIN_READ_ONLY_CLIS);
    const error = en.errors['agents.yaml#opencode-effort']?.join('\n') ?? '';
    expect(error).toMatch(/opencode's effort is part of the model name/);
    expect(error).not.toMatch(/[一-鿿]/);
  });

  it('accepts placeholder stages, which take no agent and no checks', () => {
    const paths = home();
    const tpl = (extra: string) => `id: p
stages:
  - { id: implement, kind: agent, agent: claude-coder }
  - { id: e2e, kind: placeholder${extra} }
  - { id: merge, kind: merge }
`;
    writeFile(join(paths.workflowsDir, 'ok.yaml'), tpl(', name: E2E, gate: true'));
    writeFile(
      join(paths.workflowsDir, 'agent.yaml'),
      tpl(', agent: claude-coder').replace('id: p', 'id: p2'),
    );
    writeFile(
      join(paths.workflowsDir, 'verify.yaml'),
      tpl(', verify: { commands: [npm test] }').replace('id: p', 'id: p3'),
    );
    const cfg = loadConfig(paths, ['claude-code']);
    expect(cfg.templates.has('p')).toBe(true);
    expect(cfg.errors['workflows/agent.yaml']?.join('\n')).toMatch(/不能指定 agent/);
    expect(cfg.errors['workflows/verify.yaml']?.join('\n')).toMatch(/不能配置检查命令/);

    const t = cfg.templates.get('p') as WorkflowTemplate;
    expect(failTarget(t, 'e2e')).toBeNull();
    expect(
      stageVerifyCommands(t.stages[1] as WorkflowTemplate['stages'][number], ['npm test']),
    ).toEqual([]);
    // A rejected placeholder approval goes back to the nearest agent stage.
    expect(rollbackTarget(t, 'e2e', 'reject')).toBe('implement');
    expect(rollbackTarget(t, 'merge', 'reject')).toBe('implement');
  });

  describe('agent_candidates', () => {
    const AGENTS = `agents:
  cheap: { cli: claude-code, model: haiku, tier: low, cost: low }
  strong: { cli: claude-code, model: opus, tier: high, cost: high }
  grok: { cli: cursor-agent, model: grok-4.7-high, tier: mid, cost: low }
  reviewer: { cli: claude-code, model: sonnet }
  off: { cli: claude-code, model: sonnet, enabled: false }
`;
    const load = (files: Record<string, string>) => {
      const paths = home();
      writeFile(paths.agentsFile, AGENTS);
      for (const [file, yaml] of Object.entries(files)) {
        writeFile(join(paths.workflowsDir, file), yaml);
      }
      return loadConfig(paths, ['claude-code', 'cursor-agent'], ['claude-code']);
    };

    it('load on assess, agent and review stages, whichever CLI a review candidate has', () => {
      const cfg = load({
        'ok.yaml': `id: ok
stages:
  - { id: assess, kind: assess, agent_candidates: [cheap, strong] }
  - { id: implement, agent_candidates: [cheap, strong], planning: auto, inputs: [assessment] }
  - { id: review, kind: review, agent_candidates: [grok, reviewer], inputs: [diff, assessment] }
  - { id: merge, kind: merge }
`,
      });
      expect(cfg.errors['workflows/ok.yaml']).toBeUndefined();
      expect(cfg.warnings['workflows/ok.yaml']).toBeUndefined();
      const tpl = cfg.templates.get('ok') as WorkflowTemplate;
      expect(tpl.stages.map(stageAgentIds)).toEqual([
        ['cheap', 'strong'],
        ['cheap', 'strong'],
        ['grok', 'reviewer'],
        [],
      ]);
    });

    it('cannot go with agent, be empty or repeat a candidate, and some stage needs one or the other', () => {
      const cfg = load({
        'both.yaml': `id: both
stages:
  - { id: implement, agent: cheap, agent_candidates: [cheap, strong] }
`,
        'empty.yaml': `id: empty
stages:
  - { id: implement, agent_candidates: [] }
`,
        'repeated.yaml': `id: repeated
stages:
  - { id: implement, agent_candidates: [cheap, strong, cheap, strong, cheap] }
`,
        'none.yaml': `id: none
stages:
  - { id: implement, agent: cheap }
  - { id: review, kind: review }
`,
      });
      const errors = (file: string) => cfg.errors[`workflows/${file}`];
      expect(errors('both.yaml')).toEqual([
        '阶段 implement：agent 和 agent_candidates 只能写一个：agent 总用同一个 Agent，agent_candidates 按需求的难度从候选里挑',
      ]);
      expect(errors('empty.yaml')).toEqual([
        '阶段 implement：agent_candidates 是空列表，没有可选的 Agent',
      ]);
      expect(errors('repeated.yaml')).toEqual([
        '阶段 implement：agent_candidates 里 cheap、strong 写了不止一次',
      ]);
      expect(errors('none.yaml')).toEqual([
        '阶段 review：需要指定 agent，或者用 agent_candidates 列出按难度挑选的候选 Agent',
      ]);
      for (const id of ['both', 'empty', 'repeated', 'none']) {
        expect(cfg.templates.has(id)).toBe(false);
      }
    });

    it('cannot be on stages the Master runs by itself', () => {
      const tpl = (id: string, stage: string) => `id: ${id}
stages:
  - { id: implement, agent: cheap }
  - ${stage}
  - { id: merge, kind: merge }
`;
      const cfg = load({
        'command.yaml': tpl('c1', '{ id: e2e, kind: command, agent_candidates: [cheap] }'),
        'placeholder.yaml': tpl('c2', '{ id: e2e, kind: placeholder, agent_candidates: [cheap] }'),
        'both.yaml': tpl(
          'c3',
          '{ id: e2e, kind: placeholder, agent: cheap, agent_candidates: [] }',
        ),
        'merge.yaml': `id: c4
stages:
  - { id: implement, agent: cheap }
  - { id: merge, kind: merge, agent_candidates: [cheap, strong] }
`,
      });
      const errors = (file: string) => cfg.errors[`workflows/${file}`];
      expect(errors('command.yaml')).toEqual([
        '阶段 e2e：command（命令）阶段只运行命令、不调用 Agent，不能指定 agent_candidates',
      ]);
      expect(errors('placeholder.yaml')).toEqual([
        '阶段 e2e：placeholder（占位）阶段不执行任何操作，不能指定 agent_candidates',
      ]);
      expect(errors('both.yaml')).toEqual([
        '阶段 e2e：placeholder（占位）阶段不执行任何操作，不能指定 agent、agent_candidates',
      ]);
      expect(errors('merge.yaml')).toEqual([
        '阶段 merge：merge 阶段由 Master 执行，不能指定 agent_candidates',
      ]);
      for (const id of ['c1', 'c2', 'c3', 'c4']) expect(cfg.templates.has(id)).toBe(false);
    });

    it('needs every candidate enabled, and read-only where the stage runs read-only', () => {
      const cfg = load({
        'missing.yaml': `id: missing
stages:
  - { id: implement, agent_candidates: [cheap, off, nobody] }
`,
        'assess.yaml': `id: assess
stages:
  - { id: assess, kind: assess, agent_candidates: [cheap, grok] }
  - { id: implement, agent: cheap, inputs: [assessment] }
`,
        'plan.yaml': `id: plan
stages:
  - { id: implement, agent_candidates: [grok, strong], planning: llm }
`,
        // A single task runs with edits, so any CLI does.
        'single.yaml': `id: single
stages:
  - { id: implement, agent_candidates: [grok, strong] }
`,
      });
      const errors = (file: string) => cfg.errors[`workflows/${file}`];
      expect(errors('missing.yaml')).toEqual([
        '阶段 implement：Agent off 不存在或未启用',
        '阶段 implement：Agent nobody 不存在或未启用',
      ]);
      expect(errors('assess.yaml')).toEqual([
        '阶段 assess：assess（需求评估）阶段要以只读方式运行，Agent grok 的 CLI cursor-agent 不支持，请换用 claude-code 的 Agent',
      ]);
      expect(errors('plan.yaml')).toEqual([
        '阶段 implement：planning: llm 先以只读方式运行阶段的 Agent 来拆分任务，Agent grok 的 CLI cursor-agent 不支持，请换用 claude-code 的 Agent',
      ]);
      expect(errors('single.yaml')).toBeUndefined();
      expect([...cfg.templates.keys()].sort()).toEqual(['single']);
    });

    it('warn when a review candidate is also a coding candidate', () => {
      const tpl = (id: string, implement: string, review: string) => `id: ${id}
stages:
  - { id: implement, ${implement} }
  - { id: docs, kind: placeholder }
  - { id: review, kind: review, ${review} }
  - { id: merge, kind: merge }
`;
      const files = {
        'many.yaml': tpl(
          'many',
          'agent_candidates: [cheap, grok]',
          'agent_candidates: [grok, strong, cheap]',
        ),
        'one.yaml': tpl('one', 'agent_candidates: [cheap, strong]', 'agent: strong'),
        'apart.yaml': tpl('apart', 'agent_candidates: [cheap, grok]', 'agent_candidates: [strong]'),
      };
      const cfg = load(files);
      for (const file of Object.keys(files))
        expect(cfg.errors[`workflows/${file}`]).toBeUndefined();
      expect(cfg.warnings['workflows/many.yaml']).toEqual([
        '阶段 review：评审 Agent grok、cheap 与编码 Agent 相同，建议换一个',
      ]);
      expect(cfg.warnings['workflows/one.yaml']).toEqual([
        '阶段 review：评审 Agent strong 与编码 Agent 相同，建议换一个',
      ]);
      expect(cfg.warnings['workflows/apart.yaml']).toBeUndefined();

      setLang('en');
      const en = load({
        ...files,
        'both.yaml': `id: both
stages:
  - { id: implement, agent: cheap, agent_candidates: [cheap] }
`,
        'repeated.yaml': `id: repeated
stages:
  - { id: implement, agent_candidates: [cheap, cheap] }
`,
      });
      expect(en.warnings['workflows/many.yaml']).toEqual([
        'Stage review: reviewers grok, cheap are also coding agents; better use others',
      ]);
      expect(en.warnings['workflows/one.yaml']).toEqual([
        'Stage review: reviewer strong is also a coding agent; better use another one',
      ]);
      expect(en.errors['workflows/both.yaml']).toEqual([
        "Stage implement: agent and agent_candidates cannot both be set: agent always uses the same agent, agent_candidates picks one of the candidates by the requirement's difficulty",
      ]);
      expect(en.errors['workflows/repeated.yaml']).toEqual([
        'Stage implement: agent_candidates lists cheap more than once',
      ]);
      const texts = [...Object.values(en.errors), ...Object.values(en.warnings)].flat();
      expect(texts.join('\n')).not.toMatch(/[一-鿿]/);
    });
  });

  describe('command stages', () => {
    const tpl = (id: string, extra: string) => `id: ${id}
stages:
  - { id: implement, kind: agent, agent: claude-coder }
  - { id: docs, kind: agent, agent: claude-coder }
  - { id: e2e, kind: command${extra} }
  - { id: merge, kind: merge }
`;
    const load = (files: Record<string, string>) => {
      const paths = home();
      for (const [file, yaml] of Object.entries(files)) {
        writeFile(join(paths.workflowsDir, file), yaml);
      }
      return loadConfig(paths, ['claude-code']);
    };
    const e2eOf = (t: WorkflowTemplate) => t.stages[2] as WorkflowTemplate['stages'][number];

    it('load with their own commands or the repo default, and fail back like a review', () => {
      const cfg = load({
        'own.yaml': tpl(
          'own',
          ', name: E2E, gate: true, verify: { commands: [npx playwright test] }',
        ),
        'repo.yaml': tpl('repo', ''),
        'back.yaml': tpl('back', ', on_fail: implement'),
      });
      for (const file of ['own.yaml', 'repo.yaml', 'back.yaml']) {
        expect(cfg.errors[`workflows/${file}`]).toBeUndefined();
        expect(cfg.warnings[`workflows/${file}`]).toBeUndefined();
      }
      const own = cfg.templates.get('own') as WorkflowTemplate;
      expect(stageVerifyCommands(e2eOf(own), ['npm test'])).toEqual(['npx playwright test']);
      const repo = cfg.templates.get('repo') as WorkflowTemplate;
      expect(stageVerifyCommands(e2eOf(repo), ['npm test'])).toEqual(['npm test']);
      // The nearest earlier agent stage, unless on_fail says otherwise.
      expect(defaultRollbackTarget(own, 'e2e')).toBe('docs');
      expect(failTarget(own, 'e2e')).toBe('docs');
      expect(failTarget(cfg.templates.get('back') as WorkflowTemplate, 'e2e')).toBe('implement');
      expect(rollbackTarget(own, 'e2e', 'reject')).toBe('docs');
    });

    it('cannot have what only an agent uses, nor an empty list of commands', () => {
      const cfg = load({
        'agent.yaml': tpl('a1', ', agent: claude-coder'),
        'candidates.yaml': tpl('a2', ', agent_candidates: [claude-coder]'),
        'planning.yaml': tpl('a3', ', planning: llm'),
        'all.yaml': tpl('a4', ', agent: claude-coder, planning: llm, verify: { llm_check: true }'),
        'empty.yaml': tpl('a5', ', verify: { commands: [] }'),
      });
      const errors = (file: string) => cfg.errors[`workflows/${file}`];
      expect(errors('agent.yaml')).toEqual([
        '阶段 e2e：command（命令）阶段只运行命令、不调用 Agent，不能指定 agent',
      ]);
      expect(errors('candidates.yaml')).toEqual([
        '阶段 e2e：command（命令）阶段只运行命令、不调用 Agent，不能指定 agent_candidates',
      ]);
      expect(errors('planning.yaml')).toEqual([
        '阶段 e2e：command（命令）阶段只运行命令、不调用 Agent，不能指定 planning: llm',
      ]);
      expect(errors('all.yaml')).toEqual([
        '阶段 e2e：command（命令）阶段只运行命令、不调用 Agent，不能指定 agent、planning: llm、verify.llm_check',
      ]);
      expect(errors('empty.yaml')).toEqual([
        '阶段 e2e：command（命令）阶段的 verify.commands 是空列表，没有要运行的命令；不写 verify.commands 时运行仓库登记的检查命令',
      ]);
      for (const id of ['a1', 'a2', 'a3', 'a4', 'a5']) expect(cfg.templates.has(id)).toBe(false);

      setLang('en');
      const en = load({ 'all.yaml': tpl('a4', ', agent: claude-coder, verify: { commands: [] }') });
      expect(en.errors['workflows/all.yaml']).toEqual([
        'Stage e2e: a command stage only runs commands and calls no agent, it cannot have agent',
        "Stage e2e: a command stage's verify.commands is an empty list, so there is nothing to run; without verify.commands it runs the repo's verify commands",
      ]);
    });

    it('may start a service with serve, which no other kind of stage may have', () => {
      const files: Record<string, string> = {
        'on.yaml': tpl('on', ', serve: true, verify: { commands: ["curl -f $ARES1_SERVICE_URL"] }'),
        'off.yaml': tpl('off', ', serve: false'),
        'none.yaml': tpl('none', ''),
        'agent.yaml': `id: a1
stages:
  - { id: implement, kind: agent, agent: claude-coder, serve: true }
  - { id: merge, kind: merge }
`,
        'review.yaml': `id: a2
stages:
  - { id: implement, agent: claude-coder }
  - { id: review, kind: review, agent: claude-reviewer, serve: false }
  - { id: merge, kind: merge }
`,
        'assess.yaml': `id: a3
stages:
  - { id: assess, kind: assess, agent: claude-reviewer, serve: true }
  - { id: implement, agent: claude-coder, inputs: [assessment] }
`,
        'placeholder.yaml': `id: a4
stages:
  - { id: implement, agent: claude-coder }
  - { id: e2e, kind: placeholder, serve: false }
`,
        'merge.yaml': `id: a5
stages:
  - { id: implement, agent: claude-coder }
  - { id: merge, kind: merge, serve: true }
`,
      };
      const paths = home();
      for (const [file, yaml] of Object.entries(files)) {
        writeFile(join(paths.workflowsDir, file), yaml);
      }
      const load = () => loadConfig(paths, ['claude-code'], ['claude-code']);
      const cfg = load();
      const errors = (file: string) => cfg.errors[`workflows/${file}`];
      for (const file of ['on.yaml', 'off.yaml', 'none.yaml']) {
        expect(errors(file)).toBeUndefined();
        expect(cfg.warnings[`workflows/${file}`]).toBeUndefined();
      }
      const serveOf = (id: string) => e2eOf(cfg.templates.get(id) as WorkflowTemplate).serve;
      expect(serveOf('on')).toBe(true);
      expect(serveOf('off')).toBe(false);
      // Not written means no service, like false.
      expect(serveOf('none')).toBeUndefined();

      // Even serve: false is refused elsewhere, as if the stage could have a service.
      expect(errors('agent.yaml')).toEqual([
        '阶段 implement：serve（为 Run 起服务）只能用在 command（命令）或 acceptance（验收）阶段，agent 阶段不能用',
      ]);
      expect(errors('review.yaml')).toEqual([
        '阶段 review：serve（为 Run 起服务）只能用在 command（命令）或 acceptance（验收）阶段，review 阶段不能用',
      ]);
      expect(errors('assess.yaml')).toEqual([
        '阶段 assess：serve（为 Run 起服务）只能用在 command（命令）或 acceptance（验收）阶段，assess 阶段不能用',
      ]);
      expect(errors('placeholder.yaml')).toEqual([
        '阶段 e2e：serve（为 Run 起服务）只能用在 command（命令）或 acceptance（验收）阶段，placeholder 阶段不能用',
      ]);
      expect(errors('merge.yaml')).toEqual([
        '阶段 merge：serve（为 Run 起服务）只能用在 command（命令）或 acceptance（验收）阶段，merge 阶段不能用',
      ]);
      for (const id of ['a1', 'a2', 'a3', 'a4', 'a5']) expect(cfg.templates.has(id)).toBe(false);

      // config.yaml sets the language in use while loading.
      writeFile(paths.configFile, 'language: en\n');
      const en = load();
      expect(en.errors['workflows/agent.yaml']).toEqual([
        'Stage implement: serve (starting a service for the Run) only applies to command and acceptance stages, not to an agent stage',
      ]);
      expect(en.errors['workflows/assess.yaml']).toEqual([
        'Stage assess: serve (starting a service for the Run) only applies to command and acceptance stages, not to an assess stage',
      ]);
      expect(en.errors['workflows/review.yaml']).toEqual([
        'Stage review: serve (starting a service for the Run) only applies to command and acceptance stages, not to a review stage',
      ]);
      expect(en.errors['workflows/merge.yaml']).toEqual([
        'Stage merge: serve (starting a service for the Run) only applies to command and acceptance stages, not to a merge stage',
      ]);
      expect(Object.values(en.errors).flat().join('\n')).not.toMatch(/[一-鿿]/);
    });

    it('warn when a failure goes back to no agent stage, and never about waiting or the budget', () => {
      const cfg = load({
        'alone.yaml': `id: alone
stages:
  - { id: e2e, kind: command }
  - { id: merge, kind: merge }
`,
        'review.yaml': `id: to-review
stages:
  - { id: implement, agent: claude-coder }
  - { id: review, kind: review, agent: claude-reviewer }
  - { id: e2e, kind: command, on_fail: review }
  - { id: merge, kind: merge }
`,
        // No agent runs there: nothing errors, is reworked or checks the budget.
        'escalate.yaml': tpl(
          'escalate',
          ', escalate: { on_exhausted: human, on_agent_error: human, on_budget_exceeded: pause }',
        ),
      });
      expect(cfg.templates.has('alone')).toBe(true);
      // Without an agent stage, the merge stage cannot have conflicts resolved either.
      expect(cfg.warnings['workflows/alone.yaml']).toEqual([
        expect.stringMatching(/^阶段 merge：合并阶段失败时没有可回退的 Agent 阶段。/),
        '阶段 e2e：命令阶段失败时没有可回退的 Agent 阶段。命令失败后没有 Agent 按失败输出修改代码，只会重新运行同样的代码，直到超过 max_loops。想让 Agent 修复，就把 on_fail 指向一个 Agent 阶段（kind: agent）',
      ]);
      expect(cfg.warnings['workflows/review.yaml']).toEqual([
        expect.stringMatching(/^阶段 e2e：命令阶段失败时回退到的 review 不是 Agent 阶段。/),
      ]);
      expect(cfg.warnings['workflows/escalate.yaml']).toBeUndefined();
      expect(budgetPauses(cfg.templates.get('escalate') as WorkflowTemplate, {})).toBe(false);
    });
  });

  describe('acceptance stages', () => {
    const tpl = (id: string, extra: string) => `id: ${id}
stages:
  - { id: implement, kind: agent, agent: claude-coder }
  - { id: docs, kind: agent, agent: claude-coder }
  - { id: accept, kind: acceptance${extra} }
  - { id: merge, kind: merge }
`;
    const load = (files: Record<string, string>) => {
      const paths = home();
      for (const [file, yaml] of Object.entries(files)) {
        writeFile(join(paths.workflowsDir, file), yaml);
      }
      return { paths, cfg: loadConfig(paths, ['claude-code'], ['claude-code']) };
    };
    const acceptOf = (t: WorkflowTemplate) => t.stages[2] as WorkflowTemplate['stages'][number];

    it('load with an agent or candidates, and fail back like a review', () => {
      const { cfg } = load({
        'one.yaml': tpl(
          'one',
          ', name: 验收, agent: claude-reviewer, gate: true, instructions: 打开首页核对, escalate: { max_retries: 1 }',
        ),
        'candidates.yaml': tpl('candidates', ', agent_candidates: [claude-reviewer, claude-coder]'),
        'back.yaml': tpl('back', ', agent: claude-reviewer, on_fail: implement'),
        'serve.yaml': tpl('serve', ', agent: claude-reviewer, serve: true'),
        'no-serve.yaml': tpl('no-serve', ', agent: claude-reviewer, serve: false'),
      });
      for (const file of [
        'one.yaml',
        'candidates.yaml',
        'back.yaml',
        'serve.yaml',
        'no-serve.yaml',
      ]) {
        expect(cfg.errors[`workflows/${file}`]).toBeUndefined();
        expect(cfg.warnings[`workflows/${file}`]).toBeUndefined();
      }
      const one = cfg.templates.get('one') as WorkflowTemplate;
      const accept = acceptOf(one);
      expect(accept.kind).toBe('acceptance');
      expect(accept.gate).toBe(true);
      expect(accept.instructions).toBe('打开首页核对');
      expect(stageAgentIds(accept)).toEqual(['claude-reviewer']);
      expect(stageAgentIds(acceptOf(cfg.templates.get('candidates') as WorkflowTemplate))).toEqual([
        'claude-reviewer',
        'claude-coder',
      ]);
      // An agent runs it, it changes no code and runs no verify commands.
      expect(runsAgent('acceptance')).toBe(true);
      expect(runsNoCommands('acceptance')).toBe(true);
      expect(stageVerifyCommands(accept, ['npm test'])).toEqual([]);
      // It may start the repo's service for its agent.
      expect(accept.serve).toBeUndefined();
      expect(acceptOf(cfg.templates.get('serve') as WorkflowTemplate).serve).toBe(true);
      expect(acceptOf(cfg.templates.get('no-serve') as WorkflowTemplate).serve).toBe(false);
      // The nearest earlier agent stage, unless on_fail says otherwise.
      expect(defaultRollbackTarget(one, 'accept')).toBe('docs');
      expect(failTarget(one, 'accept')).toBe('docs');
      expect(failTarget(cfg.templates.get('back') as WorkflowTemplate, 'accept')).toBe('implement');
      expect(rollbackTarget(one, 'accept', 'reject')).toBe('docs');
    });

    it('need an agent, and cannot split into tasks or run verify commands', () => {
      const { paths, cfg } = load({
        'none.yaml': tpl('a1', ''),
        'planning.yaml': tpl('a2', ', agent: claude-reviewer, planning: llm'),
        'auto.yaml': tpl('a3', ', agent: claude-reviewer, planning: auto'),
        'verify.yaml': tpl('a4', ', agent: claude-reviewer, verify: { commands: [npm test] }'),
        'both.yaml': tpl('a6', ', agent: claude-reviewer, agent_candidates: [claude-coder]'),
        'missing.yaml': tpl('a7', ', agent: nobody'),
        // An empty list runs nothing either: the same as not writing it.
        'empty.yaml': tpl('ok', ', agent: claude-reviewer, verify: { commands: [] }'),
      });
      const errors = (file: string) => cfg.errors[`workflows/${file}`];
      expect(errors('none.yaml')).toEqual([
        '阶段 accept：需要指定 agent，或者用 agent_candidates 列出按难度挑选的候选 Agent',
      ]);
      expect(errors('planning.yaml')).toEqual([
        '阶段 accept：planning: llm（拆分任务）只能用在 agent（编码）阶段，acceptance 阶段不能用',
      ]);
      expect(errors('auto.yaml')).toEqual([
        '阶段 accept：planning: auto（拆分任务）只能用在 agent（编码）阶段，acceptance 阶段不能用',
      ]);
      expect(errors('verify.yaml')).toEqual([
        '阶段 accept：acceptance（验收）阶段由 Agent 实际操作产品来核对验收标准，不改代码，不运行检查命令，不能配置 verify.commands；要运行命令核对，请另加一个 command（命令）阶段',
      ]);
      expect(errors('both.yaml')?.join('\n')).toMatch(/agent 和 agent_candidates 只能写一个/);
      expect(errors('missing.yaml')).toEqual(['阶段 accept：Agent nobody 不存在或未启用']);
      for (const id of ['a1', 'a2', 'a3', 'a4', 'a6', 'a7']) {
        expect(cfg.templates.has(id)).toBe(false);
      }
      expect(errors('empty.yaml')).toBeUndefined();
      expect(cfg.templates.has('ok')).toBe(true);

      writeFile(paths.configFile, 'language: en\n');
      const en = loadConfig(paths, ['claude-code'], ['claude-code']);
      expect(en.errors['workflows/planning.yaml']).toEqual([
        'Stage accept: planning: llm (splitting the stage into tasks) only applies to agent stages, not to an acceptance stage',
      ]);
      expect(en.errors['workflows/verify.yaml']).toEqual([
        'Stage accept: an acceptance stage has an agent check the acceptance criteria by using the product; it changes no code and runs no verify commands, so it cannot have verify.commands. To check with commands, add a command stage',
      ]);
      expect(Object.values(en.errors).flat().join('\n')).not.toMatch(/[一-鿿]/);
    });

    it('warn when a failure goes back to no agent stage', () => {
      const { paths, cfg } = load({
        'alone.yaml': `id: alone
stages:
  - { id: accept, kind: acceptance, agent: claude-reviewer }
  - { id: merge, kind: merge }
`,
        'review.yaml': `id: to-review
stages:
  - { id: implement, agent: claude-coder }
  - { id: review, kind: review, agent: claude-reviewer }
  - { id: accept, kind: acceptance, agent: claude-reviewer, on_fail: review }
  - { id: merge, kind: merge }
`,
      });
      expect(cfg.templates.has('alone')).toBe(true);
      expect(cfg.templates.has('to-review')).toBe(true);
      expect(cfg.warnings['workflows/alone.yaml']).toEqual([
        expect.stringMatching(/^阶段 merge：合并阶段失败时没有可回退的 Agent 阶段。/),
        '阶段 accept：验收阶段失败时没有可回退的 Agent 阶段。验收没通过后没有 Agent 按没通过的条目和证据修改代码，只会对着同样的代码重新验收，直到超过 max_loops。想让 Agent 修复，就把 on_fail 指向一个 Agent 阶段（kind: agent）',
      ]);
      expect(cfg.warnings['workflows/review.yaml']).toEqual([
        '阶段 accept：验收阶段失败时回退到的 review 不是 Agent 阶段。验收没通过后没有 Agent 按没通过的条目和证据修改代码，只会对着同样的代码重新验收，直到超过 max_loops。想让 Agent 修复，就把 on_fail 指向一个 Agent 阶段（kind: agent）',
      ]);

      writeFile(paths.configFile, 'language: en\n');
      const en = loadConfig(paths, ['claude-code'], ['claude-code']);
      expect(en.warnings['workflows/review.yaml']).toEqual([
        'Stage accept: the acceptance stage goes back to review when it fails, which is not an agent stage. After the acceptance fails, no agent changes the code by the failed criteria and their evidence, so the same code is checked again until max_loops is reached. To have an agent fix it, point on_fail at an agent stage (kind: agent)',
      ]);
    });

    it('produce the acceptance artifact, and should take the assessment after an assess stage', () => {
      const { cfg } = load({
        'inputs.yaml': `id: inputs
stages:
  - { id: assess, kind: assess, agent: claude-reviewer }
  - { id: implement, agent: claude-coder, inputs: [assessment] }
  - { id: accept, kind: acceptance, agent: claude-reviewer }
  - { id: docs, agent: claude-coder, inputs: [assessment, acceptance] }
  - { id: merge, kind: merge }
`,
      });
      expect(cfg.errors['workflows/inputs.yaml']).toBeUndefined();
      // acceptance is produced, so docs may name it; accept lacks the assessment.
      expect(cfg.warnings['workflows/inputs.yaml']).toEqual([
        '阶段 accept：模板有需求评估阶段，但这个阶段的 inputs 没有 assessment，讨论后修改的需求不会交给它',
      ]);
    });
  });

  it('accepts assess stages run by an agent that can run read-only, without checks', () => {
    const paths = home();
    writeFile(
      paths.agentsFile,
      `agents:
  claude: { cli: claude-code, model: opus }
  grok: { cli: cursor-agent, model: grok-4.7-high }
`,
    );
    const tpl = (id: string, assess: string) => `id: ${id}
stages:
  - { id: assess, name: 需求评估, kind: assess${assess} }
  - { id: implement, kind: agent, agent: claude, inputs: [assessment] }
  - { id: merge, kind: merge }
`;
    writeFile(join(paths.workflowsDir, 'self-dev.yaml'), tpl('ok', ', agent: claude, gate: true'));
    writeFile(join(paths.workflowsDir, 'noagent.yaml'), tpl('a2', ''));
    writeFile(join(paths.workflowsDir, 'cursor.yaml'), tpl('a3', ', agent: grok'));
    writeFile(
      join(paths.workflowsDir, 'verify.yaml'),
      tpl('a4', ', agent: claude, verify: { commands: [npm test] }'),
    );
    const cfg = loadConfig(paths, ['claude-code', 'cursor-agent'], ['claude-code']);
    expect(cfg.errors['workflows/self-dev.yaml']).toBeUndefined();
    expect(cfg.warnings['workflows/self-dev.yaml']).toBeUndefined();
    expect(cfg.errors['workflows/noagent.yaml']?.join('\n')).toMatch(/需要指定 agent/);
    expect(cfg.errors['workflows/cursor.yaml']?.join('\n')).toMatch(
      /Agent grok 的 CLI cursor-agent 不支持，请换用 claude-code 的 Agent/,
    );
    expect(cfg.errors['workflows/verify.yaml']?.join('\n')).toMatch(/不能配置检查命令/);

    // It changes no code: no checks, it never fails; a rejected approval assesses again.
    const t = cfg.templates.get('ok') as WorkflowTemplate;
    const assess = t.stages[0] as WorkflowTemplate['stages'][number];
    expect(stageVerifyCommands(assess, ['npm test'])).toEqual([]);
    expect(failTarget(t, 'assess')).toBeNull();
    expect(rollbackTarget(t, 'assess', 'reject')).toBe('assess');
  });

  it('accepts planning: llm on agent stages whose agent can run read-only, and nowhere else', () => {
    const paths = home();
    writeFile(
      paths.agentsFile,
      `agents:
  claude: { cli: claude-code, model: opus }
  grok: { cli: cursor-agent, model: grok-4.7-high }
`,
    );
    const files: Record<string, string> = {
      'self-dev.yaml': `id: ok
stages:
  - { id: implement, name: 编码, agent: claude, planning: llm }
  - { id: review, kind: review, agent: grok }
  - { id: merge, kind: merge }
`,
      'cursor.yaml': `id: a2
stages:
  - { id: implement, agent: grok, planning: llm }
`,
      'review.yaml': `id: a3
stages:
  - { id: implement, agent: claude }
  - { id: review, kind: review, agent: grok, planning: llm }
`,
      'assess.yaml': `id: a4
stages:
  - { id: assess, kind: assess, agent: claude, planning: llm }
  - { id: implement, agent: claude, inputs: [assessment] }
`,
      'placeholder.yaml': `id: a5
stages:
  - { id: implement, agent: claude }
  - { id: e2e, kind: placeholder, planning: llm }
`,
      'merge.yaml': `id: a6
stages:
  - { id: implement, agent: claude }
  - { id: merge, kind: merge, planning: llm }
`,
    };
    for (const [file, yaml] of Object.entries(files)) {
      writeFile(join(paths.workflowsDir, file), yaml);
    }
    const load = () => loadConfig(paths, ['claude-code', 'cursor-agent'], ['claude-code']);
    const cfg = load();
    const errors = (file: string) => cfg.errors[`workflows/${file}`];
    // No longer "not implemented yet".
    expect(errors('self-dev.yaml')).toBeUndefined();
    expect(cfg.warnings['workflows/self-dev.yaml']).toBeUndefined();
    expect(cfg.templates.get('ok')?.stages[0]?.planning).toBe('llm');
    // The plan runs the stage's agent read-only, which only some CLIs can.
    expect(errors('cursor.yaml')).toEqual([
      '阶段 implement：planning: llm 先以只读方式运行阶段的 Agent 来拆分任务，Agent grok 的 CLI cursor-agent 不支持，请换用 claude-code 的 Agent',
    ]);
    // Only work that is checked and committed is split.
    expect(errors('review.yaml')).toEqual([
      '阶段 review：planning: llm（拆分任务）只能用在 agent（编码）阶段，review 阶段不能用',
    ]);
    expect(errors('assess.yaml')).toEqual([
      '阶段 assess：planning: llm（拆分任务）只能用在 agent（编码）阶段，assess 阶段不能用',
    ]);
    expect(errors('placeholder.yaml')).toEqual([
      '阶段 e2e：planning: llm（拆分任务）只能用在 agent（编码）阶段，placeholder 阶段不能用',
    ]);
    expect(errors('merge.yaml')).toEqual([
      '阶段 merge：planning: llm（拆分任务）只能用在 agent（编码）阶段，merge 阶段不能用',
    ]);
    expect([...cfg.templates.keys()]).toEqual(['ok']);

    // config.yaml sets the language in use while loading.
    writeFile(paths.configFile, 'language: en\n');
    const en = load();
    expect(en.errors['workflows/cursor.yaml']).toEqual([
      "Stage implement: planning: llm first runs the stage's agent read-only to split the stage into tasks, which the CLI cursor-agent of agent grok does not support; use an agent of claude-code",
    ]);
    expect(en.errors['workflows/review.yaml']).toEqual([
      'Stage review: planning: llm (splitting the stage into tasks) only applies to agent stages, not to a review stage',
    ]);
  });

  it('checks planning: auto as planning: llm, naming the value it has', () => {
    const paths = home();
    writeFile(
      paths.agentsFile,
      `agents:
  claude: { cli: claude-code, model: opus }
  grok: { cli: cursor-agent, model: grok-4.7-high }
`,
    );
    const files: Record<string, string> = {
      'self-dev.yaml': `id: ok
stages:
  - { id: assess, kind: assess, agent: claude }
  - { id: implement, agent: claude, planning: auto, inputs: [assessment] }
`,
      'no-assess.yaml': `id: ok2
stages:
  - { id: implement, agent: claude, planning: auto }
`,
      'cursor.yaml': `id: a2
stages:
  - { id: implement, agent: grok, planning: auto }
`,
      'review.yaml': `id: a3
stages:
  - { id: implement, agent: claude }
  - { id: review, kind: review, agent: grok, planning: auto }
`,
      'command.yaml': `id: a4
stages:
  - { id: implement, agent: claude }
  - { id: e2e, kind: command, planning: auto, verify: { commands: ['npm test'] } }
`,
    };
    for (const [file, yaml] of Object.entries(files)) {
      writeFile(join(paths.workflowsDir, file), yaml);
    }
    const load = () => loadConfig(paths, ['claude-code', 'cursor-agent'], ['claude-code']);
    const cfg = load();
    const errors = (file: string) => cfg.errors[`workflows/${file}`];
    expect(errors('self-dev.yaml')).toBeUndefined();
    expect(cfg.warnings['workflows/self-dev.yaml']).toBeUndefined();
    expect(cfg.templates.get('ok')?.stages[1]?.planning).toBe('auto');
    // Without an assessment it never splits, which is no error.
    expect(errors('no-assess.yaml')).toBeUndefined();
    expect(cfg.warnings['workflows/no-assess.yaml']).toBeUndefined();
    expect(errors('cursor.yaml')).toEqual([
      '阶段 implement：planning: auto 先以只读方式运行阶段的 Agent 来拆分任务，Agent grok 的 CLI cursor-agent 不支持，请换用 claude-code 的 Agent',
    ]);
    expect(errors('review.yaml')).toEqual([
      '阶段 review：planning: auto（拆分任务）只能用在 agent（编码）阶段，review 阶段不能用',
    ]);
    expect(errors('command.yaml')).toEqual([
      '阶段 e2e：command（命令）阶段只运行命令、不调用 Agent，不能指定 planning: auto',
    ]);
    expect([...cfg.templates.keys()].sort()).toEqual(['ok', 'ok2']);

    writeFile(paths.configFile, 'language: en\n');
    const en = load();
    expect(en.errors['workflows/cursor.yaml']).toEqual([
      "Stage implement: planning: auto first runs the stage's agent read-only to split the stage into tasks, which the CLI cursor-agent of agent grok does not support; use an agent of claude-code",
    ]);
    expect(en.errors['workflows/review.yaml']).toEqual([
      'Stage review: planning: auto (splitting the stage into tasks) only applies to agent stages, not to a review stage',
    ]);
    expect(en.errors['workflows/command.yaml']).toEqual([
      'Stage e2e: a command stage only runs commands and calls no agent, it cannot have planning: auto',
    ]);
  });

  it('reads how long an assess stage waits for a reply: 24 hours unless it says otherwise', () => {
    const stage = (extra: object) =>
      TemplateSchema.safeParse({
        id: 'dev',
        stages: [{ id: 'assess', kind: 'assess', agent: 'claude', ...extra }],
      });
    const hours = (extra: object) => {
      const parsed = stage(extra);
      if (!parsed.success) throw parsed.error;
      return replyTimeoutHours(parsed.data.stages[0] as WorkflowTemplate['stages'][number]);
    };
    expect(hours({})).toBe(24);
    expect(hours({ reply_timeout_hours: 2.5 })).toBe(2.5);
    // 0 = do not wait; null = wait however long it takes.
    expect(hours({ reply_timeout_hours: 0 })).toBe(0);
    expect(hours({ reply_timeout_hours: null })).toBeNull();
    expect(stage({ reply_timeout_hours: -1 }).success).toBe(false);
    expect(stage({ reply_timeout_hours: '24' }).success).toBe(false);

    // Only an assessment waits for replies: elsewhere it is a warning, the template stays.
    const paths = home();
    writeFile(
      join(paths.workflowsDir, 'self-dev.yaml'),
      `id: self-dev
stages:
  - { id: assess, kind: assess, agent: claude-reviewer, reply_timeout_hours: null }
  - { id: implement, agent: claude-coder, inputs: [assessment], reply_timeout_hours: 1 }
  - { id: merge, kind: merge }
`,
    );
    const cfg = loadConfig(paths, ['claude-code'], ['claude-code']);
    expect(cfg.templates.has('self-dev')).toBe(true);
    expect(cfg.warnings['workflows/self-dev.yaml']).toEqual([
      '阶段 implement：reply_timeout_hours 只对需求评估阶段（kind: assess）有效，这里不起作用',
    ]);
  });

  it('warns when the reviewer is the same agent as the coder', () => {
    const paths = home();
    writeFile(
      join(paths.workflowsDir, 'self-dev.yaml'),
      `id: self-dev
stages:
  - id: implement
    agent: claude-coder
  - id: review
    kind: review
    agent: claude-coder
`,
    );
    const cfg = loadConfig(paths, ['claude-code']);
    expect(cfg.templates.has('self-dev')).toBe(true);
    expect(cfg.warnings['workflows/self-dev.yaml']?.[0]).toMatch(/评审 Agent claude-coder/);
  });

  it('warns about inputs no stage produces, but keeps the template', () => {
    const paths = home();
    writeFile(
      join(paths.workflowsDir, 'self-dev.yaml'),
      `id: self-dev
stages:
  - id: design
    agent: claude-coder
    inputs: [review]
    outputs: [design_doc]
  - id: implement
    agent: claude-coder
    inputs: [design_doc, assesment, assessment, assesment]
  - id: review
    kind: review
    agent: claude-reviewer
    inputs: [diff, review]
    outputs: [notes]
  - id: docs
    agent: claude-coder
    inputs: [notes]
  - id: merge
    kind: merge
`,
    );
    const cfg = loadConfig(paths, ['claude-code']);
    expect(cfg.errors['workflows/self-dev.yaml']).toBeUndefined();
    expect(cfg.templates.has('self-dev')).toBe(true);
    // design reads `review` produced by a later stage (after a rollback): not warned.
    // A review stage does not save its `outputs`, so `notes` is never produced.
    const available = '（可用：design_doc、review、diff）';
    expect(cfg.warnings['workflows/self-dev.yaml']).toEqual([
      `阶段 implement：inputs 里的 assesment 没有阶段会产出，不会放进提示词${available}`,
      `阶段 implement：inputs 里的 assessment 没有阶段会产出，不会放进提示词${available}`,
      `阶段 docs：inputs 里的 notes 没有阶段会产出，不会放进提示词${available}`,
    ]);
    const file = cfg.templateFiles.find((f) => f.key === 'workflows/self-dev.yaml');
    expect(file?.warnings).toEqual(cfg.warnings['workflows/self-dev.yaml']);

    // Without a review stage, `review` is not produced either; `diff` always is.
    writeFile(
      join(paths.workflowsDir, 'self-dev.yaml'),
      `id: self-dev
stages:
  - id: implement
    agent: claude-coder
    inputs: [diff, review]
`,
    );
    expect(loadConfig(paths, ['claude-code']).warnings['workflows/self-dev.yaml']).toEqual([
      '阶段 implement：inputs 里的 review 没有阶段会产出，不会放进提示词（可用：diff）',
    ]);
  });

  it('warns when a stage after the assess stage does not read the assessment', () => {
    const paths = home();
    const tpl = (implement: string, review: string) => `id: self-dev
stages:
  - { id: before, agent: claude-coder }
  - { id: assess, kind: assess, agent: claude-reviewer }
  - { id: implement, agent: claude-coder${implement} }
  - { id: review, kind: review, agent: claude-reviewer${review} }
  - { id: e2e, kind: placeholder }
  - { id: merge, kind: merge }
`;
    const warnings = (yaml: string) => {
      writeFile(join(paths.workflowsDir, 'self-dev.yaml'), yaml);
      const cfg = loadConfig(paths, ['claude-code'], ['claude-code']);
      expect(cfg.errors['workflows/self-dev.yaml']).toBeUndefined();
      expect(cfg.templates.has('self-dev')).toBe(true);
      return cfg.warnings['workflows/self-dev.yaml'];
    };
    // Only coding and review stages after the assessment; placeholder and merge run no agent.
    expect(warnings(tpl('', ', inputs: [diff]'))).toEqual([
      '阶段 implement：模板有需求评估阶段，但这个阶段的 inputs 没有 assessment，讨论后修改的需求不会交给它',
      '阶段 review：模板有需求评估阶段，但这个阶段的 inputs 没有 assessment，讨论后修改的需求不会交给它',
    ]);
    expect(warnings(tpl(', inputs: [assessment]', ''))).toEqual([
      '阶段 review：模板有需求评估阶段，但这个阶段的 inputs 没有 assessment，讨论后修改的需求不会交给它',
    ]);
    expect(warnings(tpl(', inputs: [assessment]', ', inputs: [diff, assessment]'))).toBeUndefined();
  });

  it('keeps templates using on_agent_error: human, with a warning that the Run waits for a human', () => {
    const paths = home();
    // What self-dev.yaml said before switch_agent was its default: installed copies keep it.
    writeFile(
      join(paths.workflowsDir, 'defaults.yaml'),
      `id: by-default
defaults:
  escalate: { max_retries: 2, on_agent_error: human }
stages:
  - id: implement
    agent: claude-coder
`,
    );
    writeFile(
      join(paths.workflowsDir, 'stage.yaml'),
      `id: by-stage
stages:
  - id: implement
    agent: claude-coder
    escalate: { max_retries: 3, on_agent_error: human }
  - id: review
    kind: review
    agent: claude-reviewer
    escalate: { on_agent_error: switch_agent }
  - id: merge
    kind: merge
    escalate: { on_agent_error: human }
`,
    );
    const cfg = loadConfig(paths, ['claude-code']);
    expect(cfg.errors['workflows/defaults.yaml']).toBeUndefined();
    expect(cfg.errors['workflows/stage.yaml']).toBeUndefined();
    expect(cfg.templates.has('by-default')).toBe(true);
    expect(cfg.templates.has('by-stage')).toBe(true);

    const byDefault = cfg.warnings['workflows/defaults.yaml'] ?? [];
    expect(byDefault).toHaveLength(1);
    expect(byDefault[0]).toMatch(/^defaults\.escalate：on_agent_error: human：/);
    expect(byDefault[0]).toMatch(/自动重试 max_retries 次后，Run 会卡住等人处理/);
    expect(byDefault[0]).toMatch(/建议改成 switch_agent/);

    // Only the stage that runs an agent; merge never calls one. switch_agent is not warned about.
    const byStage = cfg.warnings['workflows/stage.yaml'] ?? [];
    expect(byStage).toHaveLength(1);
    expect(byStage[0]).toMatch(/^阶段 implement：on_agent_error: human：/);

    // The config page shows the warnings on the template's card.
    const file = cfg.templateFiles.find((f) => f.key === 'workflows/stage.yaml');
    expect(file?.templateId).toBe('by-stage');
    expect(file?.warnings).toEqual(byStage);
  });

  it('warns about on_agent_error: human in English too', () => {
    setLang('en');
    const paths = home();
    writeFile(
      join(paths.workflowsDir, 'self-dev.yaml'),
      `id: self-dev
defaults:
  escalate: { on_agent_error: human }
stages:
  - id: implement
    agent: claude-coder
`,
    );
    const warnings = loadConfig(paths, ['claude-code']).warnings['workflows/self-dev.yaml'] ?? [];
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^defaults\.escalate: on_agent_error: human: /);
    expect(warnings[0]).toContain('Better use switch_agent');
    expect(warnings[0]).not.toMatch(/[一-鿿]/);
  });

  it('does not wait for a human on agent errors by default', () => {
    const paths = home();
    const cfg = loadConfig(paths, ['claude-code'], ['claude-code']);
    const selfDev = cfg.templates.get('self-dev') as WorkflowTemplate;
    expect(selfDev.defaults?.escalate?.on_agent_error).toBe('switch_agent');
    // A template that does not say gets the system default.
    const bare = TemplateSchema.parse({ id: 't', stages: [{ id: 'a', agent: 'x' }] });
    expect(effectiveStage(bare, 'a', {}).escalate.on_agent_error).toBe('switch_agent');
  });

  it('the default self-dev template hands work out of quota to another agent, with only Claude agents too', () => {
    for (const lang of ['zh', 'en'] as const) {
      setLang(lang);
      const paths = home();
      // The default agents.yaml has two claude-code agents only: the template loads as it is.
      const cfg = loadConfig(paths, ['claude-code'], ['claude-code']);
      expect([...cfg.agents.values()].map((a) => a.cli)).toEqual(['claude-code', 'claude-code']);
      expect(cfg.warnings['workflows/self-dev.yaml']).toBeUndefined();
      expect(cfg.errors['workflows/self-dev.yaml']).toBeUndefined();
      const selfDev = cfg.templates.get('self-dev') as WorkflowTemplate;
      expect(selfDev.defaults?.escalate?.on_rate_limit).toBe('switch_agent');
      for (const stage of selfDev.stages) {
        expect(effectiveStage(selfDev, stage.id, {}).escalate.on_rate_limit, stage.id).toBe(
          'switch_agent',
        );
      }
      // The comment says what the other choice does.
      const source = readFileSync(join(paths.workflowsDir, 'self-dev.yaml'), 'utf8');
      expect(source).toMatch(/on_rate_limit: switch_agent +# .*wait = /);
    }
    setLang('zh');
    // So does this repo's own template, the one Ares.1 develops itself with.
    const own = TemplateSchema.parse(
      parseYaml(
        readFileSync(
          fileURLToPath(new URL('../.ares1/workflows/self-dev.yaml', import.meta.url)),
          'utf8',
        ),
      ),
    );
    expect(effectiveStage(own, 'implement', {}).escalate.on_rate_limit).toBe('switch_agent');
  });

  it('does not wait for a human once reworks or rollbacks are used up by default', () => {
    for (const lang of ['zh', 'en'] as const) {
      setLang(lang);
      const paths = home();
      const cfg = loadConfig(paths, ['claude-code'], ['claude-code']);
      const selfDev = cfg.templates.get('self-dev') as WorkflowTemplate;
      expect(selfDev.defaults?.escalate?.on_exhausted).toBe('fail');
      expect(loopsExhausted(selfDev)).toBe('fail');
      expect(cfg.warnings['workflows/self-dev.yaml']).toBeUndefined();
      // The comment says what the other choice does.
      const source = readFileSync(join(paths.workflowsDir, 'self-dev.yaml'), 'utf8');
      expect(source).toMatch(/on_exhausted: fail +# .*human = /);
    }
    setLang('zh');
    // A template that does not say gets the system default.
    const bare = TemplateSchema.parse({ id: 't', stages: [{ id: 'a', agent: 'x' }] });
    expect(effectiveStage(bare, 'a', {}).escalate.on_exhausted).toBe('fail');
    expect(loopsExhausted(bare)).toBe('fail');
    // Rollbacks follow the template's defaults only; reworks the stage's effective setting.
    const set = TemplateSchema.parse({
      id: 't',
      defaults: { escalate: { on_exhausted: 'human' } },
      stages: [{ id: 'a', agent: 'x', escalate: { on_exhausted: 'fail' } }],
    });
    expect(loopsExhausted(set)).toBe('human');
    expect(effectiveStage(set, 'a', {}).escalate.on_exhausted).toBe('fail');
    const o = { stages: { a: { escalate: { on_exhausted: 'human' as const } } } };
    expect(effectiveStage(bare, 'a', o).escalate.on_exhausted).toBe('human');
    expect(() =>
      TemplateSchema.parse({
        id: 't',
        defaults: { escalate: { on_exhausted: 'wait' } },
        stages: [{ id: 'a', agent: 'x' }],
      }),
    ).toThrow();
  });

  it('warns about on_exhausted: human in the defaults and in stages that run an agent', () => {
    const paths = home();
    writeFile(
      join(paths.workflowsDir, 'defaults.yaml'),
      `id: by-default
defaults:
  escalate: { on_agent_error: human, on_exhausted: human }
stages:
  - id: implement
    agent: claude-coder
`,
    );
    writeFile(
      join(paths.workflowsDir, 'stage.yaml'),
      `id: by-stage
stages:
  - id: implement
    agent: claude-coder
    escalate: { on_exhausted: human }
  - id: review
    kind: review
    agent: claude-reviewer
    escalate: { on_exhausted: fail }
  - id: merge
    kind: merge
    escalate: { on_exhausted: human }
`,
    );
    const cfg = loadConfig(paths, ['claude-code']);
    expect(cfg.templates.has('by-default')).toBe(true);
    expect(cfg.templates.has('by-stage')).toBe(true);

    const byDefault = cfg.warnings['workflows/defaults.yaml'] ?? [];
    expect(byDefault).toHaveLength(2);
    expect(byDefault[0]).toMatch(/^defaults\.escalate：on_agent_error: human：/);
    expect(byDefault[1]).toMatch(/^defaults\.escalate：on_exhausted: human：/);
    expect(byDefault[1]).toContain('返工 max_retries 次后仍未通过，或回退超过 max_loops 时');
    expect(byDefault[1]).toContain('建议改成 fail');

    // Only the stage that runs an agent; merge never reworks. fail is not warned about.
    expect(cfg.warnings['workflows/stage.yaml']).toEqual([
      expect.stringMatching(/^阶段 implement：on_exhausted: human：/),
    ]);
  });

  it('warns about on_exhausted: human in English too', () => {
    setLang('en');
    const paths = home();
    writeFile(
      join(paths.workflowsDir, 'self-dev.yaml'),
      `id: self-dev
defaults:
  escalate: { on_exhausted: human }
stages:
  - id: implement
    agent: claude-coder
`,
    );
    const warnings = loadConfig(paths, ['claude-code']).warnings['workflows/self-dev.yaml'] ?? [];
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^defaults\.escalate: on_exhausted: human: /);
    expect(warnings[0]).toContain('Better use fail');
    expect(warnings[0]).not.toMatch(/[一-鿿]/);
  });

  it('does not wait for a human over budget by default', () => {
    for (const lang of ['zh', 'en'] as const) {
      setLang(lang);
      const paths = home();
      // A budget alone, with nothing said about what happens over it: no warning.
      writeFile(
        join(paths.workflowsDir, 'budget.yaml'),
        `id: budget
defaults:
  budget_usd: 5
stages:
  - id: implement
    agent: claude-coder
`,
      );
      const cfg = loadConfig(paths, ['claude-code'], ['claude-code']);
      expect(cfg.warnings['workflows/budget.yaml']).toBeUndefined();
      expect(cfg.warnings['workflows/self-dev.yaml']).toBeUndefined();
      const selfDev = cfg.templates.get('self-dev') as WorkflowTemplate;
      expect(budgetPauses(selfDev, {})).toBe(false);
      const budget = cfg.templates.get('budget') as WorkflowTemplate;
      expect(effectiveStage(budget, 'implement', {}).escalate.on_budget_exceeded).toBe('abort');
      expect(budgetPauses(budget, {})).toBe(false);
    }
    setLang('zh');
    // A Run override can still make it wait.
    const bare = TemplateSchema.parse({ id: 't', stages: [{ id: 'a', agent: 'x' }] });
    const o = { stages: { a: { escalate: { on_budget_exceeded: 'pause' as const } } } };
    expect(effectiveStage(bare, 'a', o).escalate.on_budget_exceeded).toBe('pause');
    expect(budgetPauses(bare, o)).toBe(true);
  });

  it('warns about on_budget_exceeded: pause in the defaults and in stages that run an agent', () => {
    const paths = home();
    writeFile(
      join(paths.workflowsDir, 'defaults.yaml'),
      `id: by-default
defaults:
  budget_usd: 5
  escalate: { on_agent_error: switch_agent, on_budget_exceeded: pause }
stages:
  - id: implement
    agent: claude-coder
`,
    );
    writeFile(
      join(paths.workflowsDir, 'stage.yaml'),
      `id: by-stage
stages:
  - id: implement
    agent: claude-coder
    escalate: { on_budget_exceeded: pause }
  - id: review
    kind: review
    agent: claude-reviewer
    escalate: { on_budget_exceeded: abort }
  - id: merge
    kind: merge
    escalate: { on_budget_exceeded: pause }
`,
    );
    const cfg = loadConfig(paths, ['claude-code']);
    expect(cfg.errors['workflows/defaults.yaml']).toBeUndefined();
    expect(cfg.errors['workflows/stage.yaml']).toBeUndefined();
    expect(cfg.templates.has('by-default')).toBe(true);
    expect(cfg.templates.has('by-stage')).toBe(true);

    const byDefault = cfg.warnings['workflows/defaults.yaml'] ?? [];
    expect(byDefault).toHaveLength(1);
    expect(byDefault[0]).toMatch(/^defaults\.escalate：on_budget_exceeded: pause：/);
    expect(byDefault[0]).toContain('卡住等人调高预算，没人在场时就停在那里');
    expect(byDefault[0]).toContain('建议改成 abort');
    expect(byDefault[0]).toContain(
      '从 issue 或单独的本地提案来的 Run 会在 max_run_attempts 和 daily_budget_usd',
    );

    // Only the stage that runs an agent; merge never checks the budget. abort is not warned about.
    expect(cfg.warnings['workflows/stage.yaml']).toEqual([
      expect.stringMatching(/^阶段 implement：on_budget_exceeded: pause：/),
    ]);
  });

  it('warns about on_budget_exceeded: pause in English too', () => {
    setLang('en');
    const paths = home();
    writeFile(
      join(paths.workflowsDir, 'self-dev.yaml'),
      `id: self-dev
defaults:
  escalate: { on_budget_exceeded: pause }
stages:
  - id: implement
    agent: claude-coder
    escalate: { on_budget_exceeded: pause }
`,
    );
    const warnings = loadConfig(paths, ['claude-code']).warnings['workflows/self-dev.yaml'] ?? [];
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/^defaults\.escalate: on_budget_exceeded: pause: /);
    expect(warnings[1]).toMatch(/^Stage implement: on_budget_exceeded: pause: /);
    for (const warning of warnings) {
      expect(warning).toContain('waits for a human to raise the budget');
      expect(warning).toContain('Better use abort');
      expect(warning).not.toMatch(/[一-鿿]/);
    }
  });

  /** Templates whose merge stage has no agent stage to go back to for a conflict, and one that has. */
  const writeMergeTemplates = (workflowsDir: string) => {
    writeFile(
      join(workflowsDir, 'to-review.yaml'),
      `id: to-review
stages:
  - id: implement
    agent: claude-coder
  - id: review
    kind: review
    agent: claude-reviewer
  - id: merge
    kind: merge
    on_fail: review
`,
    );
    writeFile(
      join(workflowsDir, 'merge-only.yaml'),
      `id: merge-only
stages:
  - id: merge
    kind: merge
`,
    );
    writeFile(
      join(workflowsDir, 'to-coding.yaml'),
      `id: to-coding
stages:
  - id: implement
    agent: claude-coder
  - id: review
    kind: review
    agent: claude-reviewer
  - id: merge
    kind: merge
    on_fail: implement
`,
    );
  };

  it('warns when a merge conflict has no agent stage to resolve it', () => {
    const paths = home();
    writeMergeTemplates(paths.workflowsDir);
    const cfg = loadConfig(paths, ['claude-code']);
    for (const id of ['to-review', 'merge-only', 'to-coding']) {
      expect(cfg.errors[`workflows/${id}.yaml`]).toBeUndefined();
      expect(cfg.templates.has(id)).toBe(true);
    }

    const toReview = cfg.warnings['workflows/to-review.yaml'] ?? [];
    expect(toReview).toEqual([
      '阶段 merge：合并阶段失败时回退到的 review 不是 Agent 阶段。合并目标分支的最新代码发生冲突时，没有 Agent 能解决，Run 会直接结束、标为失败，从 issue 或单独的本地提案来的 Run 会在 max_run_attempts 的限制内基于目标分支的最新代码自动重做。想让 Agent 解决冲突，就把 on_fail 指向一个 Agent 阶段（kind: agent）',
    ]);
    expect(cfg.warnings['workflows/merge-only.yaml']).toEqual([
      expect.stringMatching(/^阶段 merge：合并阶段失败时没有可回退的 Agent 阶段。合并目标分支/),
    ]);
    // Going back to an agent stage, explicitly or by default (the self-dev template): no warning.
    expect(cfg.warnings['workflows/to-coding.yaml']).toBeUndefined();
    expect(cfg.warnings['workflows/self-dev.yaml']).toBeUndefined();
  });

  it('warns when a merge conflict has no agent stage to resolve it in English too', () => {
    setLang('en');
    const paths = home();
    writeMergeTemplates(paths.workflowsDir);
    const cfg = loadConfig(paths, ['claude-code']);
    expect(cfg.warnings['workflows/to-review.yaml']).toEqual([
      'Stage merge: the merge stage goes back to review when it fails, which is not an agent stage. When merging the latest target branch runs into conflicts, no agent can resolve them, so the Run ends as failed, and a Run from an issue or a local proposal of its own is redone on the latest target branch within max_run_attempts. To have an agent resolve conflicts, point on_fail at an agent stage (kind: agent)',
    ]);
    const mergeOnly = cfg.warnings['workflows/merge-only.yaml'] ?? [];
    expect(mergeOnly).toEqual([
      expect.stringMatching(/^Stage merge: the merge stage has no agent stage to go back to\. /),
    ]);
    for (const warning of [...(cfg.warnings['workflows/to-review.yaml'] ?? []), ...mergeOnly]) {
      expect(warning).not.toMatch(/[一-鿿]/);
    }
    expect(cfg.warnings['workflows/to-coding.yaml']).toBeUndefined();
    expect(cfg.warnings['workflows/self-dev.yaml']).toBeUndefined();
  });

  it('resolves stage settings: system default → template → stage → run override', () => {
    const t: WorkflowTemplate = TemplateSchema.parse({
      id: 't',
      defaults: { escalate: { max_retries: 5 } },
      stages: [
        { id: 'a', agent: 'x', escalate: { on_agent_error: 'human' } },
        { id: 'r', kind: 'review', agent: 'y' },
        { id: 'm', kind: 'merge', gate: true },
      ],
    });
    expect(effectiveStage(t, 'a', {}).escalate).toEqual({
      max_retries: 5,
      on_agent_error: 'human',
      on_budget_exceeded: 'abort',
      on_exhausted: 'fail',
      on_rate_limit: 'wait',
    });
    const o = { stages: { a: { escalate: { max_retries: 1 } }, m: { gate: false } } };
    expect(effectiveStage(t, 'a', o).escalate.max_retries).toBe(1);
    expect(effectiveStage(t, 'm', {}).gate).toBe(true);
    expect(effectiveStage(t, 'm', o).gate).toBe(false);
    expect(defaultRollbackTarget(t, 'a')).toBe('a');
    expect(defaultRollbackTarget(t, 'r')).toBe('a');
    expect(defaultRollbackTarget(t, 'm')).toBe('a');
  });

  it('resolves on_rate_limit like the other escalate settings; left out, it waits', () => {
    const t: WorkflowTemplate = TemplateSchema.parse({
      id: 't',
      defaults: { escalate: { on_rate_limit: 'switch_agent' } },
      stages: [
        { id: 'a', agent: 'x' },
        { id: 'b', agent: 'x', escalate: { on_rate_limit: 'wait' } },
      ],
    });
    expect(effectiveStage(t, 'a', {}).escalate.on_rate_limit).toBe('switch_agent');
    expect(effectiveStage(t, 'b', {}).escalate.on_rate_limit).toBe('wait');
    const o = { stages: { b: { escalate: { on_rate_limit: 'switch_agent' as const } } } };
    expect(effectiveStage(t, 'b', o).escalate.on_rate_limit).toBe('switch_agent');
    const bare = TemplateSchema.parse({ id: 't', stages: [{ id: 'a', agent: 'x' }] });
    expect(effectiveStage(bare, 'a', {}).escalate.on_rate_limit).toBe('wait');
    expect(() =>
      TemplateSchema.parse({
        id: 't',
        defaults: { escalate: { on_rate_limit: 'human' } },
        stages: [{ id: 'a', agent: 'x' }],
      }),
    ).toThrow();
  });

  it('resolves rollback targets and verify commands', () => {
    const t: WorkflowTemplate = TemplateSchema.parse({
      id: 't',
      stages: [
        { id: 'design', agent: 'x' },
        { id: 'code', agent: 'x', verify: { commands: ['npm test'] }, on_reject: 'design' },
        { id: 'review', kind: 'review', agent: 'y', verify: { commands: ['ignored'] } },
        { id: 'merge', kind: 'merge', gate: true, on_fail: 'design' },
      ],
    });
    expect(rollbackTarget(t, 'code', 'reject')).toBe('design');
    expect(rollbackTarget(t, 'code', 'fail')).toBe('code');
    expect(rollbackTarget(t, 'review', 'fail')).toBe('code');
    expect(rollbackTarget(t, 'merge', 'fail')).toBe('design');
    expect(rollbackTarget(t, 'merge', 'reject')).toBe('code');
    expect(failTarget(t, 'design')).toBeNull();
    expect(failTarget(t, 'code')).toBeNull();
    expect(failTarget(t, 'review')).toBe('code');
    expect(failTarget(t, 'merge')).toBe('design');
    expect(failTarget(t, 'missing')).toBeNull();
    const stage = (id: string) => effectiveStage(t, id, {}).def;
    expect(stageVerifyCommands(stage('design'), ['npm run lint'])).toEqual(['npm run lint']);
    expect(stageVerifyCommands(stage('code'), ['npm run lint'])).toEqual(['npm test']);
    expect(stageVerifyCommands(stage('review'), ['npm run lint'])).toEqual([]);
    expect(stageVerifyCommands(stage('merge'), ['npm run lint'])).toEqual(['npm run lint']);
  });
});

describe('plansStage', () => {
  const SIZES = [undefined, 'S', 'M', 'L'] as const;

  it('splits planning: llm always, auto only for an L, single never', () => {
    for (const size of SIZES) {
      expect(plansStage({ kind: 'agent', planning: 'llm' }, size)).toBe(true);
      expect(plansStage({ kind: 'agent', planning: 'auto' }, size)).toBe(size === 'L');
      expect(plansStage({ kind: 'agent', planning: 'single' }, size)).toBe(false);
    }
  });

  it('never splits stages other than agent stages', () => {
    const kinds = ['review', 'assess', 'merge', 'command', 'placeholder'] as const;
    for (const kind of kinds) {
      for (const planning of ['single', 'llm', 'auto'] as const) {
        expect(plansStage({ kind, planning }, 'L')).toBe(false);
      }
    }
  });

  it('a template splits an L when some agent stage plans, auto or llm', () => {
    const tpl = (...plannings: ('single' | 'llm' | 'auto')[]) =>
      TemplateSchema.parse({
        id: 't',
        stages: [
          ...plannings.map((planning, i) => ({ id: `code${i}`, agent: 'x', planning })),
          { id: 'review', kind: 'review', agent: 'y' },
          { id: 'merge', kind: 'merge' },
        ],
      });
    expect(templateSplits(tpl('single'))).toBe(false);
    expect(templateSplits(tpl('auto'))).toBe(true);
    expect(templateSplits(tpl('llm'))).toBe(true);
    expect(templateSplits(tpl('single', 'auto'))).toBe(true);
    expect(templateSplits(tpl('single', 'single'))).toBe(false);
    const parsed = (stages: object[]) => templateSplits(TemplateSchema.parse({ id: 't', stages }));
    // Planning unset is single.
    expect(parsed([{ id: 'a', agent: 'x' }])).toBe(false);
    // Only agent stages split, whatever another kind of stage says.
    expect(parsed([{ id: 'r', kind: 'review', agent: 'y', planning: 'auto' }])).toBe(false);
  });

  it('takes a stage as the template parses it: single unless it says', () => {
    const t = TemplateSchema.parse({
      id: 't',
      stages: [
        { id: 'a', agent: 'x' },
        { id: 'b', agent: 'x', planning: 'auto' },
      ],
    });
    expect(plansStage(effectiveStage(t, 'a', {}).def, 'L')).toBe(false);
    expect(plansStage(effectiveStage(t, 'b', {}).def, 'L')).toBe(true);
    expect(plansStage(effectiveStage(t, 'b', {}).def, 'M')).toBe(false);
  });
});

describe('stageAgentIds', () => {
  it("lists a stage's candidates, else its agent, else nothing", () => {
    expect(stageAgentIds({ agent_candidates: ['a', 'b'] })).toEqual(['a', 'b']);
    expect(stageAgentIds({ agent: 'a' })).toEqual(['a']);
    expect(stageAgentIds({})).toEqual([]);
    expect(stageAgentIds({ agent: '' })).toEqual([]);
  });

  it('ranks levels low < mid < high', () => {
    expect(DIFFICULTIES.map(levelRank)).toEqual([0, 1, 2]);
  });
});

describe('chooseStageAgent', () => {
  const agents = (...list: [id: string, tier: Difficulty, cost: Difficulty][]) =>
    new Map(list.map(([id, tier, cost]) => [id, { id, tier, cost }]));
  const all = () => true;
  const AGENTS = agents(
    ['strong', 'high', 'high'],
    ['middle', 'mid', 'mid'],
    ['cheap', 'low', 'low'],
  );
  const LIST = ['strong', 'middle', 'cheap'];

  it('takes the cheapest candidate whose tier is at least the difficulty', () => {
    expect(chooseStageAgent(LIST, AGENTS, 'low', all)).toEqual({ id: 'cheap', reason: 'fit' });
    expect(chooseStageAgent(LIST, AGENTS, 'mid', all)).toEqual({ id: 'middle', reason: 'fit' });
    expect(chooseStageAgent(LIST, AGENTS, 'high', all)).toEqual({ id: 'strong', reason: 'fit' });
    // A tier above the difficulty is fine when it costs less.
    const bargain = agents(['pricey', 'mid', 'high'], ['bargain', 'high', 'low']);
    expect(chooseStageAgent(['pricey', 'bargain'], bargain, 'mid', all)).toEqual({
      id: 'bargain',
      reason: 'fit',
    });
  });

  it('takes the first usable candidate without a difficulty', () => {
    expect(chooseStageAgent(LIST, AGENTS, undefined, all)).toEqual({
      id: 'strong',
      reason: 'first',
    });
    expect(chooseStageAgent(['gone', ...LIST], AGENTS, undefined, (id) => id !== 'strong')).toEqual(
      { id: 'middle', reason: 'first' },
    );
  });

  it('takes the highest tier when none is high enough, then the cheapest, then the order', () => {
    const weak = agents(['a', 'low', 'low'], ['b', 'mid', 'high'], ['c', 'mid', 'mid']);
    expect(chooseStageAgent(['a', 'b', 'c'], weak, 'high', all)).toEqual({
      id: 'c',
      reason: 'highest',
    });
    const same = agents(['a', 'low', 'low'], ['b', 'mid', 'mid'], ['c', 'mid', 'mid']);
    expect(chooseStageAgent(['a', 'b', 'c'], same, 'high', all)).toEqual({
      id: 'b',
      reason: 'highest',
    });
    expect(chooseStageAgent(['a', 'c', 'b'], same, 'high', all)).toEqual({
      id: 'c',
      reason: 'highest',
    });
    // Only the usable ones count.
    expect(chooseStageAgent(LIST, AGENTS, 'high', (id) => id !== 'strong')).toEqual({
      id: 'middle',
      reason: 'highest',
    });
  });

  it('goes by the list order between equal costs', () => {
    const twins = agents(['x', 'high', 'mid'], ['y', 'high', 'mid'], ['z', 'low', 'low']);
    for (const difficulty of ['mid', 'high'] as const) {
      expect(chooseStageAgent(['x', 'y', 'z'], twins, difficulty, all)?.id).toBe('x');
      expect(chooseStageAgent(['y', 'x', 'z'], twins, difficulty, all)?.id).toBe('y');
    }
  });

  it('skips candidates that are disabled or cannot run the stage', () => {
    // `off` is not among the enabled agents.
    expect(chooseStageAgent(['off', ...LIST], AGENTS, 'low', all)).toEqual({
      id: 'cheap',
      reason: 'fit',
    });
    expect(chooseStageAgent(LIST, AGENTS, 'low', (id) => id !== 'cheap')).toEqual({
      id: 'middle',
      reason: 'fit',
    });
    expect(chooseStageAgent(LIST, AGENTS, 'low', (id) => id === 'strong')).toEqual({
      id: 'strong',
      reason: 'fit',
    });
  });

  it('chooses nobody when no candidate is usable', () => {
    for (const difficulty of [undefined, ...DIFFICULTIES]) {
      expect(chooseStageAgent(LIST, AGENTS, difficulty, () => false)).toBeUndefined();
      expect(chooseStageAgent(['off', 'gone'], AGENTS, difficulty, all)).toBeUndefined();
      expect(chooseStageAgent([], AGENTS, difficulty, all)).toBeUndefined();
    }
  });

  it('passes over candidates out of quota, unless all of them are', () => {
    const limited =
      (...ids: string[]) =>
      (id: string) =>
        ids.includes(id);
    expect(chooseStageAgent(LIST, AGENTS, 'low', all, limited('cheap'))).toEqual({
      id: 'middle',
      reason: 'fit',
    });
    expect(chooseStageAgent(LIST, AGENTS, undefined, all, limited('strong'))).toEqual({
      id: 'middle',
      reason: 'first',
    });
    expect(chooseStageAgent(LIST, AGENTS, 'high', all, limited('strong'))).toEqual({
      id: 'middle',
      reason: 'highest',
    });
    // Every usable one is: chosen as if none were.
    const every = limited(...LIST);
    expect(chooseStageAgent(LIST, AGENTS, 'low', all, every)).toEqual({
      id: 'cheap',
      reason: 'fit',
    });
    expect(
      chooseStageAgent(LIST, AGENTS, 'low', (id) => id !== 'cheap', limited('strong', 'middle')),
    ).toEqual({ id: 'middle', reason: 'fit' });
    // One that cannot run the stage is no choice, with quota or not.
    expect(
      chooseStageAgent(LIST, AGENTS, 'low', (id) => id !== 'cheap', limited('strong')),
    ).toEqual({ id: 'middle', reason: 'fit' });
  });
});

describe('issueRunOverrides', () => {
  const t = TemplateSchema.parse({
    id: 't',
    stages: [
      { id: 'code', agent: 'a', gate: true },
      { id: 'merge', kind: 'merge', gate: true },
    ],
  });

  it('turns off only the merge approvals with auto_merge', () => {
    expect(issueRunOverrides(t, false)).toBeUndefined();
    const o = issueRunOverrides(t, true);
    expect(o).toEqual({ stages: { merge: { gate: false } } });
    expect(effectiveStage(t, 'merge', o ?? {}).gate).toBe(false);
    expect(effectiveStage(t, 'code', o ?? {}).gate).toBe(true);
  });

  it('has nothing to override without a merge stage or a template', () => {
    const noMerge = TemplateSchema.parse({ id: 'n', stages: [{ id: 'code', agent: 'a' }] });
    expect(issueRunOverrides(noMerge, true)).toBeUndefined();
    expect(issueRunOverrides(undefined, true)).toBeUndefined();
  });
});

describe('redo after a failure', () => {
  const MIN = 60_000;
  const MAX = REDO_BACKOFF_MAX_HOURS * 60 * MIN;

  it('waits poll_minutes after the first failure and doubles the wait with each one after', () => {
    expect(redoDelayMs(1, 5)).toBe(5 * MIN);
    expect(redoDelayMs(2, 5)).toBe(10 * MIN);
    expect(redoDelayMs(3, 5)).toBe(20 * MIN);
    expect(redoDelayMs(4, 5)).toBe(40 * MIN);
    expect(redoDelayMs(3, 1.5)).toBe(6 * MIN);
  });

  it('waits at most REDO_BACKOFF_MAX_HOURS', () => {
    expect(REDO_BACKOFF_MAX_HOURS).toBe(2);
    expect(redoDelayMs(5, 5)).toBe(80 * MIN);
    expect(redoDelayMs(6, 5)).toBe(MAX);
    expect(redoDelayMs(100, 5)).toBe(MAX);
    expect(redoDelayMs(5_000, 5)).toBe(MAX);
    // A poll interval longer than the cap is capped too.
    expect(redoDelayMs(1, 180)).toBe(MAX);
  });

  it('counts from when the failed Run ended, only while its issue waits for the redo', () => {
    const finishedAt = '2026-11-20T00:00:00.000Z';
    const ended = Date.parse(finishedAt);
    const failed = (attempt: number | undefined, redo?: RedoState) => ({
      status: 'failed' as const,
      finishedAt,
      updatedAt: '2026-11-20T00:30:00.000Z',
      issue: { repo: 'me/demo', number: 1, url: '', auto: false, attempt, redo },
    });
    expect(redoDueAt(failed(1, 'pending'), 5)).toBe(ended + 5 * MIN);
    expect(redoDueAt(failed(2, 'pending'), 5)).toBe(ended + 10 * MIN);
    // Runs from before attempts were counted are the first.
    expect(redoDueAt(failed(undefined, 'pending'), 5)).toBe(ended + 5 * MIN);
    expect(redoDueAt({ ...failed(1, 'pending'), finishedAt: null }, 5)).toBe(
      Date.parse('2026-11-20T00:30:00.000Z') + 5 * MIN,
    );
    for (const redo of [undefined, 'redone', 'exhausted', 'abandoned'] as const) {
      expect(redoDueAt(failed(1, redo), 5)).toBeNull();
    }
    expect(redoDueAt({ ...failed(1, 'pending'), status: 'cancelled' }, 5)).toBeNull();
    expect(redoDueAt({ ...failed(1, 'pending'), issue: null }, 5)).toBeNull();
  });

  it('waits the same for an issue and a local proposal', () => {
    const finishedAt = '2026-11-20T00:00:00.000Z';
    const ended = Date.parse(finishedAt);
    expect(redoDueAfter(1, finishedAt, 5)).toBe(ended + 5 * MIN);
    expect(redoDueAfter(3, finishedAt, 5)).toBe(ended + 20 * MIN);
    expect(redoDueAfter(10, finishedAt, 5)).toBe(ended + MAX);

    const run = { finishedAt, updatedAt: '2026-11-20T00:30:00.000Z' };
    const waiting = {
      id: 'proposal-1',
      status: 'accepted' as const,
      iterationId: null,
      redo: 'pending' as const,
      attempt: 2,
    };
    expect(proposalAwaitingRedo(waiting, null)).toBe(true);
    expect(proposalRedoDueAt(waiting, null, run, 5)).toBe(ended + 10 * MIN);
    expect(proposalRedoDueAt(waiting, null, run, 5)).toBe(
      redoDueAt(
        {
          status: 'failed',
          ...run,
          issue: { repo: 'me/demo', number: 1, url: '', auto: false, attempt: 2, redo: 'pending' },
        },
        5,
      ),
    );
    expect(proposalRedoDueAt(waiting, null, { ...run, finishedAt: null }, 5)).toBe(
      Date.parse(run.updatedAt) + 10 * MIN,
    );
    // Not waiting: its failure not recorded yet, given up, failed.
    for (const p of [
      { ...waiting, redo: null },
      { ...waiting, redo: 'exhausted' as const },
      { ...waiting, status: 'failed' as const },
    ]) {
      expect(proposalAwaitingRedo(p, null)).toBe(false);
      expect(proposalRedoDueAt(p, null, run, 5)).toBeNull();
    }
  });

  it('redoes a step of an iteration only while its iteration still wants it', () => {
    const run = { finishedAt: '2026-11-20T00:00:00.000Z', updatedAt: '2026-11-20T00:30:00.000Z' };
    const step = {
      id: 'proposal-2',
      status: 'accepted' as const,
      iterationId: 'iteration-1',
      redo: 'pending' as const,
      attempt: 1,
    };
    const child = (patch: Partial<IterationChild> = {}): IterationChild => ({
      position: 1,
      title: '第一步',
      category: 'feature',
      size: 'M',
      risk: 'low',
      why: '',
      evidence: [],
      what: '',
      acceptance: [],
      criteria: [],
      dependsOn: [],
      closeout: false,
      proposalId: 'proposal-2',
      status: 'running',
      runIds: [],
      ...patch,
    });
    const iteration = (status: IterationStatus, patch: Partial<IterationChild> = {}) => ({
      status,
      children: [child({ position: 2, proposalId: 'proposal-3' }), child(patch)],
    });
    // Accepted and not over: running, or blocked by another step, or failed before (an
    // iteration from before steps were redone).
    for (const it of [
      iteration('active'),
      iteration('blocked'),
      iteration('blocked', { status: 'failed' }),
    ]) {
      expect(proposalRedoAllowed(step, it)).toBe(true);
      expect(proposalAwaitingRedo(step, it)).toBe(true);
      expect(proposalRedoDueAt(step, it, run, 5)).toBe(Date.parse(run.finishedAt) + 5 * MIN);
    }
    // Cancelled (turned down) or over, the step dropped or replaced, not in the plan, or the
    // iteration not known.
    for (const it of [
      iteration('cancelled', { status: 'dropped' }),
      iteration('done'),
      iteration('pending'),
      iteration('active', { status: 'dropped' }),
      iteration('blocked', { status: 'failed', replacedBy: 3 }),
      { status: 'active' as const, children: [child({ proposalId: 'proposal-9' })] },
      null,
      undefined,
    ]) {
      expect(proposalRedoAllowed(step, it)).toBe(false);
      expect(proposalAwaitingRedo(step, it)).toBe(false);
      expect(proposalRedoDueAt(step, it, run, 5)).toBeNull();
    }
    // A proposal of its own does not look at any iteration.
    expect(proposalRedoAllowed({ id: 'proposal-1', iterationId: null }, null)).toBe(true);

    // Given up, a step may be started over by hand while its iteration still wants it.
    const givenUp = { ...step, status: 'failed' as const };
    expect(proposalRestartable(givenUp, iteration('blocked', { status: 'failed' }))).toBe(true);
    for (const it of [
      iteration('cancelled', { status: 'failed' }),
      iteration('done'),
      iteration('blocked', { status: 'failed', replacedBy: 3 }),
      iteration('active', { status: 'dropped' }),
      null,
    ]) {
      expect(proposalRestartable(givenUp, it)).toBe(false);
    }
    // Not given up: there is nothing to start over.
    expect(proposalRestartable(step, iteration('blocked', { status: 'failed' }))).toBe(false);
  });

  it('starts over by hand only a proposal given up, counting attempts of as many as it gets', () => {
    const own = { id: 'proposal-1', iterationId: null };
    expect(proposalRestartable({ ...own, status: 'failed' }, null)).toBe(true);
    for (const status of ['pending', 'accepted', 'rejected'] as const) {
      expect(proposalRestartable({ ...own, status }, null), status).toBe(false);
    }
    expect(attemptsAllowed(3, 1)).toBe(3);
    expect(attemptsAllowed(3, 3)).toBe(3);
    // max_run_attempts lowered since it started: never fewer than the attempts made.
    expect(attemptsAllowed(2, 3)).toBe(3);
  });
});

describe('concurrency.max_runs', () => {
  it('leaves room below the limit, always without one', () => {
    expect(roomUnderMaxRuns(0, 1)).toBe(true);
    expect(roomUnderMaxRuns(1, 1)).toBe(false);
    expect(roomUnderMaxRuns(2, 3)).toBe(true);
    // Over it after the limit was lowered: still no room.
    expect(roomUnderMaxRuns(4, 2)).toBe(false);
    for (const none of [undefined, null]) expect(roomUnderMaxRuns(100, none)).toBe(true);
  });

  it('says a queued Run waits for it only when the total is reached and no quota holds it', () => {
    const queued = { status: 'queued' as const };
    expect(waitsForMaxRuns(queued, false, 2, 2)).toBe(true);
    expect(waitsForMaxRuns(queued, false, 1, 2)).toBe(false);
    expect(waitsForMaxRuns(queued, false, 5, undefined)).toBe(false);
    expect(waitsForMaxRuns(queued, false, 5, null)).toBe(false);
    // Waiting for its agent's quota first.
    expect(waitsForMaxRuns(queued, true, 2, 2)).toBe(false);
    for (const status of ['running', 'paused', 'blocked', 'waiting_approval'] as const) {
      expect(waitsForMaxRuns({ status }, false, 2, 2), status).toBe(false);
    }
  });
});

describe('normalizeTouches', () => {
  it('drops items that name nothing inside the repo', () => {
    expect(
      normalizeTouches([
        '',
        '   ',
        '.',
        './',
        '/',
        '/etc/passwd',
        '\\abs\\path',
        'C:',
        'C:/Windows',
        'c:\\Users',
        'D:relative',
        '..',
        '../outside',
        'src/../../outside',
        'src/..',
        'a\\..\\b',
        'src/a',
      ]),
    ).toEqual(['src/a']);
  });

  it('tidies ./, \\, repeated and trailing slashes and surrounding blanks', () => {
    expect(normalizeTouches(['./src/a.ts'])).toEqual(['src/a.ts']);
    expect(normalizeTouches(['././src/'])).toEqual(['src']);
    expect(normalizeTouches(['.//src'])).toEqual(['src']);
    expect(normalizeTouches(['src\\engine\\engine.ts'])).toEqual(['src/engine/engine.ts']);
    expect(normalizeTouches(['.\\web\\src\\'])).toEqual(['web/src']);
    expect(normalizeTouches(['src//config///flow.ts'])).toEqual(['src/config/flow.ts']);
    expect(normalizeTouches(['docs/'])).toEqual(['docs']);
    expect(normalizeTouches(['  src/a  \n'])).toEqual(['src/a']);
    expect(normalizeTouches(['src/./a'])).toEqual(['src/a']);
    // Names that only look like the dropped ones stay.
    expect(normalizeTouches(['.github/workflows', '..foo', 'a..b/c'])).toEqual([
      '.github/workflows',
      '..foo',
      'a..b/c',
    ]);
  });

  it('keeps the first place of duplicates', () => {
    expect(normalizeTouches(['src/b', 'src/a', './src/b/', 'src\\a', 'docs'])).toEqual([
      'src/b',
      'src/a',
      'docs',
    ]);
  });

  it(`keeps the first ${MAX_TOUCHES} paths`, () => {
    expect(MAX_TOUCHES).toBe(20);
    const many = Array.from({ length: 30 }, (_, i) => `src/f${i}.ts`);
    expect(normalizeTouches(many)).toEqual(many.slice(0, MAX_TOUCHES));
    // Dropped items and duplicates do not count toward the limit.
    const mixed = ['/abs', ...many.slice(0, 5), ...many.slice(0, 5), '../x', ...many.slice(5)];
    expect(normalizeTouches(mixed)).toEqual(many.slice(0, MAX_TOUCHES));
  });

  it('gives undefined when nothing is left or there is no list', () => {
    expect(normalizeTouches(undefined)).toBeUndefined();
    expect(normalizeTouches([])).toBeUndefined();
    expect(normalizeTouches(['', '/abs', '../up', 'C:/x', '.'])).toBeUndefined();
  });
});

describe('touchesOverlap', () => {
  it('overlaps on the same path', () => {
    expect(touchesOverlap(['src/a.ts'], ['src/a.ts'])).toEqual(['src/a.ts']);
    expect(touchesOverlap(['docs', 'src/a.ts'], ['web', 'src/a.ts'])).toEqual(['src/a.ts']);
  });

  it('overlaps a directory with what is inside it, giving the more specific path', () => {
    expect(touchesOverlap(['src'], ['src/a'])).toEqual(['src/a']);
    expect(touchesOverlap(['src/a'], ['src'])).toEqual(['src/a']);
    expect(touchesOverlap(['src'], ['src/engine/engine.ts'])).toEqual(['src/engine/engine.ts']);
    expect(touchesOverlap(['src/engine/engine.ts'], ['src/engine'])).toEqual([
      'src/engine/engine.ts',
    ]);
  });

  it('compares whole segments, not string prefixes', () => {
    expect(touchesOverlap(['src/a'], ['src/ab'])).toEqual([]);
    expect(touchesOverlap(['src/ab'], ['src/a'])).toEqual([]);
    expect(touchesOverlap(['src'], ['srcs/a'])).toEqual([]);
    expect(touchesOverlap(['docs', 'web/src'], ['src', 'web/srcs'])).toEqual([]);
  });

  it('overlaps nothing when either side has no touches', () => {
    expect(touchesOverlap(undefined, ['src'])).toEqual([]);
    expect(touchesOverlap(['src'], undefined)).toEqual([]);
    expect(touchesOverlap(undefined, undefined)).toEqual([]);
    expect(touchesOverlap([], ['src'])).toEqual([]);
    expect(touchesOverlap(['src'], [])).toEqual([]);
  });

  it('gives each path once, in the order of the first side', () => {
    expect(
      touchesOverlap(['web', 'src', 'docs/running.md'], ['src/b', 'docs', 'src/a', 'web/x']),
    ).toEqual(['web/x', 'src/b', 'src/a', 'docs/running.md']);
    expect(touchesOverlap(['src/a', 'src'], ['src/a', 'src'])).toEqual(['src/a', 'src']);
    expect(touchesOverlap(['src', 'src/a'], ['src/a'])).toEqual(['src/a']);
  });
});

describe('conflictBlocker', () => {
  const others = [
    { runId: 'run-docs', touches: ['docs'] },
    { runId: 'run-none', touches: undefined },
    { runId: 'run-engine', touches: ['src/engine/engine.ts', 'test'] },
    { runId: 'run-src', touches: ['src'] },
  ];

  it('gives the first Run that overlaps, with the overlapping paths', () => {
    expect(conflictBlocker(['src/engine', 'web'], others, new Set())).toEqual({
      runId: 'run-engine',
      paths: ['src/engine/engine.ts'],
    });
    expect(conflictBlocker(['docs/running.md', 'src/a'], others, new Set())).toEqual({
      runId: 'run-docs',
      paths: ['docs/running.md'],
    });
  });

  it('passes over the Runs it has outlasted', () => {
    expect(conflictBlocker(['src/engine'], others, new Set(['run-engine']))).toEqual({
      runId: 'run-src',
      paths: ['src/engine'],
    });
    expect(conflictBlocker(['src/engine'], others, new Set(['run-engine', 'run-src']))).toBeNull();
  });

  it('gives null when nothing overlaps or the Run has no touches', () => {
    expect(conflictBlocker(['web', 'README.md'], others, new Set())).toBeNull();
    expect(conflictBlocker(['src/ab'], [{ runId: 'r', touches: ['src/a'] }], new Set())).toBeNull();
    expect(conflictBlocker(undefined, others, new Set())).toBeNull();
    expect(conflictBlocker([], others, new Set())).toBeNull();
    expect(conflictBlocker(['src'], [], new Set())).toBeNull();
  });
});

describe('leftoverWorkspaces', () => {
  type IssueRun = Pick<Run, 'id' | 'status' | 'issue'>;
  const run = (id: string, status: RunStatus, number: number | null, redo?: RedoState) =>
    ({
      id,
      status,
      issue:
        number === null
          ? null
          : { repo: 'me/demo', number, url: '', auto: false, attempt: 1, redo },
    }) satisfies IssueRun;
  const event = (runId: string, type: string, data: Record<string, unknown> = {}) => ({
    runId,
    type,
    data,
  });

  it('lists the failed attempts a later Run of the issue completed after', () => {
    const runs = [
      run('a1', 'failed', 1, 'redone'),
      run('a2', 'failed', 1, 'redone'),
      run('a3', 'completed', 1),
      // Failed after the completion: a redo is still to come, nothing supersedes it.
      run('a4', 'failed', 1, 'pending'),
      run('a5', 'completed', 1),
      // Another issue completed: not this one's.
      run('b1', 'failed', 2, 'pending'),
      run('c1', 'completed', 3),
    ];
    expect(leftoverWorkspaces(runs, [])).toEqual([
      { runId: 'a1', why: { reason: 'superseded', supersededBy: 'a3' } },
      { runId: 'a2', why: { reason: 'superseded', supersededBy: 'a3' } },
      { runId: 'a4', why: { reason: 'superseded', supersededBy: 'a5' } },
    ]);
  });

  it('keeps only the last attempt once the newest Run of the issue used up its attempts', () => {
    const runs = [
      run('a1', 'failed', 1, 'redone'),
      run('a2', 'cancelled', 1),
      run('a3', 'failed', 1, 'redone'),
      run('a4', 'failed', 1, 'exhausted'),
      // Recorded issue.retries_exhausted: its redo state does not matter then.
      run('b1', 'failed', 2, 'redone'),
      run('b2', 'failed', 2),
      // The newest still goes on, or failed with a redo to come: nothing yet.
      run('c1', 'failed', 3, 'exhausted'),
      run('c2', 'running', 3),
      run('d1', 'failed', 4, 'redone'),
      run('d2', 'failed', 4, 'pending'),
    ];
    const events = [event('b2', 'issue.retries_exhausted', { runIds: ['b1', 'b2'] })];
    expect(leftoverWorkspaces(runs, events)).toEqual([
      { runId: 'a1', why: { reason: 'retries_exhausted', keptRun: 'a4' } },
      { runId: 'a3', why: { reason: 'retries_exhausted', keptRun: 'a4' } },
      { runId: 'b1', why: { reason: 'retries_exhausted', keptRun: 'b2' } },
    ]);
  });

  it('lists the attempts an issue.retries_exhausted named even after the issue started over', () => {
    const runs = [
      run('a1', 'failed', 1, 'redone'),
      run('a2', 'failed', 1, 'redone'),
      run('a3', 'failed', 1, 'exhausted'),
      // A human started the issue over with ares1:ready; the new Run still goes on.
      run('a4', 'running', 1),
    ];
    const events = [event('a3', 'issue.retries_exhausted', { runIds: ['a1', 'a2', 'a3'] })];
    expect(leftoverWorkspaces(runs, events)).toEqual([
      { runId: 'a1', why: { reason: 'retries_exhausted', keptRun: 'a3' } },
      { runId: 'a2', why: { reason: 'retries_exhausted', keptRun: 'a3' } },
    ]);
    // Used up again: everything before the newest goes, the earlier last attempt too.
    const again = [...runs.slice(0, 3), run('a4', 'failed', 1, 'exhausted')];
    expect(leftoverWorkspaces(again, events)).toEqual([
      { runId: 'a1', why: { reason: 'retries_exhausted', keptRun: 'a4' } },
      { runId: 'a2', why: { reason: 'retries_exhausted', keptRun: 'a4' } },
      { runId: 'a3', why: { reason: 'retries_exhausted', keptRun: 'a4' } },
    ]);
  });

  it('lists the Runs terminated because their issue changed, not those a human terminated', () => {
    const runs = [
      run('a1', 'cancelled', 1),
      run('a2', 'cancelled', 1),
      run('a3', 'queued', 1),
      run('b1', 'cancelled', 2),
    ];
    const events = [
      event('a2', 'run.goal_changed', { repo: 'me/demo', issue: 1, newRun: 'a3' }),
      // Not a Run of an issue: nothing to go by.
      event('x1', 'run.goal_changed', { newRun: 'x2' }),
    ];
    expect(leftoverWorkspaces(runs, events)).toEqual([
      { runId: 'a2', why: { reason: 'goal_changed', newRun: 'a3' } },
    ]);
  });

  it('passes by what was removed, Runs not from an issue and every other status', () => {
    const runs = [
      run('a1', 'failed', 1, 'redone'),
      run('a2', 'failed', 1, 'redone'),
      run('a3', 'cancelled', 1),
      run('a4', 'completed', 1),
      run('l1', 'failed', null),
      run('l2', 'completed', null),
      ...(['queued', 'running', 'paused', 'blocked', 'waiting_approval', 'dropped'] as const).map(
        (status, i) => run(`s${i}`, status, 9),
      ),
      run('s9', 'completed', 9),
    ];
    const events = [
      event('a1', 'workspace.removed', { reason: 'superseded', supersededBy: 'a4' }),
      event('a3', 'run.goal_changed', { newRun: 'a4' }),
      event('a3', 'workspace.removed', { reason: 'goal_changed', newRun: 'a4' }),
      // Other events and events without a Run change nothing.
      event('a2', 'workspace.cleanup_failed', { reason: 'superseded', supersededBy: 'a4' }),
      { runId: null, type: 'workspace.removed', data: {} },
    ];
    expect(leftoverWorkspaces(runs, events)).toEqual([
      { runId: 'a2', why: { reason: 'superseded', supersededBy: 'a4' } },
    ]);
  });

  describe("a local proposal's Runs", () => {
    /** A proposal whose failed attempts are `failed` and latest Run `runId`. */
    const proposal = (
      id: string,
      runId: string | null,
      failed: string[],
      redo: Proposal['redo'] = null,
    ) => ({
      id,
      runId,
      redo,
      failures: failed.map((r, i) => ({ runId: r, attempt: i + 1, stage: '编码', error: 'x' })),
    });

    it('lists the failed attempts a later Run of the proposal completed after', () => {
      const runs = [
        run('p1', 'failed', null),
        run('q1', 'failed', null),
        run('p2', 'failed', null),
        run('p3', 'completed', null),
        // Of no proposal: passed by.
        run('x1', 'failed', null),
        run('q2', 'running', null),
      ];
      const proposals = [
        proposal('prop_p', 'p3', ['p1', 'p2']),
        proposal('prop_q', 'q2', ['q1']),
        // Never started: nothing of it.
        proposal('prop_r', null, []),
      ];
      expect(leftoverWorkspaces(runs, [], proposals)).toEqual([
        {
          runId: 'p1',
          why: { reason: 'superseded', supersededBy: 'p3', proposalId: 'prop_p' },
        },
        {
          runId: 'p2',
          why: { reason: 'superseded', supersededBy: 'p3', proposalId: 'prop_p' },
        },
      ]);
      // Without the proposals, Runs of no issue are nobody's.
      expect(leftoverWorkspaces(runs, [])).toEqual([]);
    });

    it('keeps only the last attempt once the proposal used up its attempts', () => {
      const runs = [
        run('p1', 'failed', null),
        run('p2', 'failed', null),
        run('p3', 'failed', null),
        // Waiting for a redo: nothing yet.
        run('q1', 'failed', null),
        run('q2', 'failed', null),
        // Its latest Run a human terminated: it stays, and so do the attempts before it.
        run('c1', 'failed', null),
        run('c2', 'cancelled', null),
      ];
      const proposals = [
        proposal('prop_p', 'p3', ['p1', 'p2', 'p3'], 'exhausted'),
        proposal('prop_q', 'q2', ['q1', 'q2'], 'pending'),
        proposal('prop_c', 'c2', ['c1']),
      ];
      const exhausted = { reason: 'retries_exhausted', keptRun: 'p3', proposalId: 'prop_p' };
      expect(leftoverWorkspaces(runs, [], proposals)).toEqual([
        { runId: 'p1', why: exhausted },
        { runId: 'p2', why: exhausted },
      ]);
      // What was removed is passed by.
      const removed = [{ runId: 'p1', type: 'workspace.removed', data: exhausted }];
      expect(leftoverWorkspaces(runs, removed, proposals)).toEqual([
        { runId: 'p2', why: exhausted },
      ]);
    });

    it('goes by the newest attempts once a human started the proposal over', () => {
      // p1–p2 used up the attempts, p2 kept; started over, p3 failed and p4 goes on.
      const before = [
        run('p1', 'failed', null),
        run('p2', 'failed', null),
        run('p3', 'failed', null),
      ];
      const failed = {
        runId: null,
        type: 'proposal.failed',
        data: {
          proposalId: 'prop_p',
          runId: 'p2',
          failures: [{ runId: 'p1' }, { runId: 'p2' }],
        },
      };
      const going = [proposal('prop_p', 'p4', ['p1', 'p2', 'p3'], null)];
      const kept = (keptRun: string) => ({
        reason: 'retries_exhausted',
        keptRun,
        proposalId: 'prop_p',
      });
      // The attempts the first round's proposal.failed names, as removing them then would have.
      expect(leftoverWorkspaces([...before, run('p4', 'running', null)], [failed], going)).toEqual([
        { runId: 'p1', why: kept('p2') },
      ]);
      // The new round completed: every failed attempt, the earlier round's last one too.
      const superseded = { reason: 'superseded', supersededBy: 'p4', proposalId: 'prop_p' };
      expect(
        leftoverWorkspaces([...before, run('p4', 'completed', null)], [failed], going),
      ).toEqual([
        { runId: 'p1', why: superseded },
        { runId: 'p2', why: superseded },
        { runId: 'p3', why: superseded },
      ]);
      // The new round used up its attempts too: only its last one is kept.
      const givenUp = [proposal('prop_p', 'p4', ['p1', 'p2', 'p3', 'p4'], 'exhausted')];
      expect(leftoverWorkspaces([...before, run('p4', 'failed', null)], [failed], givenUp)).toEqual(
        [
          { runId: 'p1', why: kept('p4') },
          { runId: 'p2', why: kept('p4') },
          { runId: 'p3', why: kept('p4') },
        ],
      );
    });

    it("lists the attempts before a proposal's last one by its proposal.failed alone", () => {
      const runs = [run('p1', 'failed', null), run('p2', 'failed', null)];
      // Not recorded as given up on the proposal (yet), but its event says so.
      const proposals = [proposal('prop_p', 'p2', ['p1', 'p2'], 'pending')];
      const failed = {
        runId: null,
        type: 'proposal.failed',
        data: { runId: 'p2', failures: [{ runId: 'p1' }, { runId: 'p2' }, 'junk', null] },
      };
      expect(leftoverWorkspaces(runs, [failed], proposals)).toEqual([
        {
          runId: 'p1',
          why: { reason: 'retries_exhausted', keptRun: 'p2', proposalId: 'prop_p' },
        },
      ]);
    });

    it("groups an issue's Runs and a proposal's apart", () => {
      const runs = [
        run('a1', 'failed', 1, 'redone'),
        run('p1', 'failed', null),
        run('a2', 'completed', 1),
        run('p2', 'running', null),
      ];
      const proposals = [proposal('prop_p', 'p2', ['p1'])];
      expect(leftoverWorkspaces(runs, [], proposals)).toEqual([
        { runId: 'a1', why: { reason: 'superseded', supersededBy: 'a2' } },
      ]);
    });
  });
});

describe('trial worktrees', () => {
  it('names them after the repo, which can be read back', () => {
    const name = trialWorktreeName('repo-0123456789', 'beef');
    expect(name).toBe('trial-repo-0123456789-beef');
    expect(name.startsWith(TRIAL_WORKTREE_PREFIX)).toBe(true);
    expect(trialWorktreeRepo(name)).toBe('repo-0123456789');
    expect(trialWorktreeRepo('trial-junk')).toBeNull();
    expect(trialWorktreeRepo('trial--beef')).toBeNull();
    expect(trialWorktreeRepo('run-0123456789')).toBeNull();
  });

  it('lists those of repos not trying now, and nothing else under worktrees/', () => {
    const names = [
      'run-0123456789',
      'scouts',
      'trial-repo-aaaaaaaaaa-01',
      'trial-repo-aaaaaaaaaa-02',
      'trial-repo-bbbbbbbbbb-03',
      'trial-junk',
      'trial-',
    ];
    expect(leftoverTrialWorktrees(names, new Set())).toEqual([
      'trial-repo-aaaaaaaaaa-01',
      'trial-repo-aaaaaaaaaa-02',
      'trial-repo-bbbbbbbbbb-03',
      'trial-junk',
      'trial-',
    ]);
    // A repo trying now may be using any worktree named after it.
    expect(leftoverTrialWorktrees(names, new Set(['repo-aaaaaaaaaa']))).toEqual([
      'trial-repo-bbbbbbbbbb-03',
      'trial-junk',
      'trial-',
    ]);
    expect(leftoverTrialWorktrees(['run-x', 'scouts'], new Set())).toEqual([]);
  });
});

describe("Runs' temporary directories", () => {
  it("lists those of Runs not executing, never a trial's", () => {
    const names = [
      'run-0123456789',
      'run-aaaaaaaaaa',
      'trial-repo-aaaaaaaaaa-01',
      'trial-junk',
      'junk',
    ];
    expect(leftoverRunTmpDirs(names, new Set())).toEqual([
      'run-0123456789',
      'run-aaaaaaaaaa',
      'junk',
    ]);
    // An executing Run is using its own.
    expect(leftoverRunTmpDirs(names, new Set(['run-aaaaaaaaaa']))).toEqual([
      'run-0123456789',
      'junk',
    ]);
    // The trials' go with their own sweep, whatever is executing.
    expect(leftoverRunTmpDirs(['trial-repo-aaaaaaaaaa-01'], new Set())).toEqual([]);
    expect(leftoverRunTmpDirs([], new Set(['run-0123456789']))).toEqual([]);
  });
});

describe('related repo snapshots', () => {
  it('names a snapshot after its repo and the start of its commit', () => {
    const commit = '0123456789abcdef0123456789abcdef01234567';
    expect(relatedSnapshotName('backend', commit)).toBe('backend-0123456789ab');
    expect(relatedSnapshotName('my.lib-2', commit)).toBe('my.lib-2-0123456789ab');
    // Another commit is another snapshot.
    expect(relatedSnapshotName('backend', `f${commit.slice(1)}`)).not.toBe(
      relatedSnapshotName('backend', commit),
    );
    // Always a single path segment, whatever the name.
    expect(relatedSnapshotName('a/b c', commit)).toBe('a_b_c-0123456789ab');
  });

  it("keeps each Run's own directory under the data directory", () => {
    const paths = homePaths('/home/x');
    expect(paths.relatedDir).toBe(join('/home/x', 'data', 'related'));
    expect(relatedSnapshotsDir(paths, 'run-0123456789')).toBe(
      join('/home/x', 'data', 'related', 'run-0123456789'),
    );
  });

  it('lists those of finished Runs and of Runs not in the store', () => {
    const statuses: Record<string, RunStatus> = {
      'run-queued': 'queued',
      'run-running': 'running',
      'run-paused': 'paused',
      'run-blocked': 'blocked',
      'run-approval': 'waiting_approval',
      'run-completed': 'completed',
      'run-failed': 'failed',
      'run-cancelled': 'cancelled',
      'run-dropped': 'dropped',
    };
    const names = [...Object.keys(statuses), 'run-gone', 'junk'];
    expect(leftoverRelatedSnapshots(names, (id) => statuses[id])).toEqual([
      'run-completed',
      'run-failed',
      'run-cancelled',
      'run-dropped',
      'run-gone',
      'junk',
    ]);
    expect(leftoverRelatedSnapshots([], () => undefined)).toEqual([]);
  });

  const record = (name: string, commit: string, reused = false) => ({
    repoId: `repo-${name}`,
    name,
    commit,
    path: `/data/related/run-1/${relatedSnapshotName(name, commit)}`,
    reused,
  });
  const A1 = 'a'.repeat(40);
  const A2 = 'b'.repeat(40);

  it("reads a run.related_snapshots event's data back, or null when it is not of that shape", () => {
    const data = {
      stageRunId: 'sr-1',
      stageId: 'implement',
      repos: [record('api', A1)],
      skipped: [{ repoId: 'repo-web', name: 'web', error: 'gone' }],
    };
    expect(RELATED_SNAPSHOTS_EVENT).toBe('run.related_snapshots');
    expect(relatedSnapshotsData(data)).toEqual(data);
    // skipped is left out when every repo got its snapshot.
    const { skipped: _, ...allGiven } = data;
    expect(relatedSnapshotsData(allGiven)).toEqual(allGiven);
    for (const bad of [
      {},
      { ...data, stageRunId: 1 },
      { ...data, repos: 'api' },
      { ...data, repos: [{ ...record('api', A1), reused: 'no' }] },
      { ...data, repos: [null] },
      { ...data, skipped: [{ repoId: 'repo-web', name: 'web' }] },
      { ...data, skipped: 'web' },
    ]) {
      expect(relatedSnapshotsData(bad)).toBeNull();
    }
  });

  it("records a round's snapshots first, then only when what its agents get changes", () => {
    const round = (
      repos: ReturnType<typeof record>[],
      skipped?: string[],
      stageRunId = 'sr-1',
    ) => ({
      stageRunId,
      repos,
      ...(skipped
        ? { skipped: skipped.map((name) => ({ repoId: `repo-${name}`, name, error: 'x' })) }
        : {}),
    });
    const first = round([record('api', A1), record('lib', A1)]);
    // Nothing recorded yet, or the latest of another round.
    expect(relatedSnapshotsDue(null, first)).toBe(true);
    expect(relatedSnapshotsDue(round(first.repos, undefined, 'sr-0'), first)).toBe(true);
    // The same snapshots again, reused this time, or the same repo skipped for other words.
    expect(
      relatedSnapshotsDue(first, round([record('api', A1, true), record('lib', A1, true)])),
    ).toBe(false);
    const withSkipped = round([record('api', A1)], ['lib']);
    expect(
      relatedSnapshotsDue(withSkipped, {
        ...withSkipped,
        skipped: [{ repoId: 'repo-lib', name: 'lib', error: 'other words' }],
      }),
    ).toBe(false);
    // A target branch moved on, a repo lost or got its snapshot, or one more is related.
    expect(relatedSnapshotsDue(first, round([record('api', A2), record('lib', A1)]))).toBe(true);
    expect(relatedSnapshotsDue(first, withSkipped)).toBe(true);
    expect(relatedSnapshotsDue(withSkipped, first)).toBe(true);
    expect(relatedSnapshotsDue(first, round([...first.repos, record('web', A1)]))).toBe(true);
  });
});

describe('targetBranchHealth', () => {
  let nextId = 1;
  const broken = (data: Record<string, unknown>, ts = '2026-12-01T10:00:00.000Z') => ({
    id: nextId++,
    type: 'repo.target_broken',
    ts,
    data: {
      repo: 'acme/app',
      commit: 'c0ffee',
      phase: 'verify',
      command: 'npm test',
      outputTail: 'FAIL test/a.test.ts',
      ...data,
    },
  });
  const fixed = (data: Record<string, unknown>, ts = '2026-12-01T11:00:00.000Z') => ({
    id: nextId++,
    type: 'repo.target_fixed',
    ts,
    data: { repo: 'acme/app', commit: 'beef01', brokenAt: '2026-12-01T10:00:00.000Z', ...data },
  });

  it('reads the two events it is told by', () => {
    expect([...TARGET_HEALTH_EVENTS]).toEqual(['repo.target_broken', 'repo.target_fixed']);
  });

  it('is ok with no events', () => {
    expect(targetBranchHealth([], 'acme/app')).toEqual({ status: 'ok' });
  });

  it('is broken after repo.target_broken, with its fields and its time', () => {
    const e = broken({ phase: 'setup', command: 'npm ci' }, '2026-12-02T08:30:00.000Z');
    expect(targetBranchHealth([e], 'acme/app')).toEqual({
      status: 'broken',
      commit: 'c0ffee',
      phase: 'setup',
      command: 'npm ci',
      outputTail: 'FAIL test/a.test.ts',
      since: '2026-12-02T08:30:00.000Z',
    });
  });

  it('knows the phases a command or the CI on the code host breaks it in', () => {
    expect([...TARGET_BROKEN_PHASES]).toEqual(['setup', 'verify', 'ci']);
  });

  it('is broken after repo.target_broken of phase ci, with the failed checks and their links', () => {
    const outputTail = 'build: FAILURE https://ci.example/1\ntest: FAILURE https://ci.example/2';
    const e = broken(
      { phase: 'ci', commit: 'feed03', command: 'build、test', outputTail },
      '2026-12-02T09:00:00.000Z',
    );
    expect(targetBranchHealth([e], 'acme/app')).toEqual({
      status: 'broken',
      commit: 'feed03',
      phase: 'ci',
      command: 'build、test',
      outputTail,
      since: '2026-12-02T09:00:00.000Z',
    });
    // Fixed by its CI passing on a newer commit, the phase kept with it or not.
    expect(targetBranchHealth([e, fixed({ commit: 'feed04', phase: 'ci' })], 'acme/app')).toEqual({
      status: 'ok',
    });
    expect(targetBranchHealth([e, fixed({ commit: 'feed04' })], 'acme/app')).toEqual({
      status: 'ok',
    });
  });

  it('is ok once repo.target_fixed follows, broken again when it breaks once more', () => {
    const first = broken({});
    const back = fixed({});
    expect(targetBranchHealth([first, back], 'acme/app')).toEqual({ status: 'ok' });
    const again = broken({ commit: 'dead02' }, '2026-12-01T12:00:00.000Z');
    expect(targetBranchHealth([first, back, again], 'acme/app')).toMatchObject({
      status: 'broken',
      commit: 'dead02',
      since: '2026-12-01T12:00:00.000Z',
    });
  });

  it('goes by event id, whatever order the events come in', () => {
    const first = broken({});
    const back = fixed({});
    expect(targetBranchHealth([back, first], 'acme/app')).toEqual({ status: 'ok' });
    const again = broken({ commit: 'dead02' });
    expect(targetBranchHealth([again, back, first], 'acme/app')).toMatchObject({
      status: 'broken',
      commit: 'dead02',
    });
  });

  it("is not told by another repo's events, nor by other events", () => {
    const other = broken({ repo: 'acme/other' });
    expect(targetBranchHealth([other], 'acme/app')).toEqual({ status: 'ok' });
    const mine = broken({});
    const otherFixed = fixed({ repo: 'acme/other' });
    expect(targetBranchHealth([mine, otherFixed], 'acme/app')).toMatchObject({
      status: 'broken',
      commit: 'c0ffee',
    });
    expect(targetBranchHealth([other], 'acme/other')).toMatchObject({ status: 'broken' });
    const unrelated = { id: nextId++, type: 'repo.trial', ts: mine.ts, data: { repo: 'acme/app' } };
    expect(targetBranchHealth([mine, unrelated], 'acme/app')).toMatchObject({
      status: 'broken',
    });
  });

  it('skips events a field of which is missing or of another type', () => {
    const good = broken({});
    for (const data of [
      { commit: undefined },
      { commit: 42 },
      { phase: 'deploy' },
      { phase: undefined },
      { command: null },
      { outputTail: undefined },
      { repo: undefined },
    ]) {
      expect(targetBranchHealth([broken(data)], 'acme/app')).toEqual({ status: 'ok' });
      // A broken event that is skipped does not hide the one before it.
      expect(targetBranchHealth([good, broken(data)], 'acme/app')).toMatchObject({
        status: 'broken',
        commit: 'c0ffee',
      });
    }
    for (const data of [{ commit: undefined }, { brokenAt: 7 }, { repo: 1 }]) {
      // A fixed event that is skipped leaves the branch broken.
      expect(targetBranchHealth([good, fixed(data)], 'acme/app')).toMatchObject({
        status: 'broken',
      });
    }
  });

  describe('targetBrokenStart', () => {
    it('is null while the branch is ok', () => {
      expect(targetBrokenStart([], 'acme/app')).toBeNull();
      expect(targetBrokenStart([broken({}), fixed({})], 'acme/app')).toBeNull();
    });

    it('is the time of the first repo.target_broken since the latest repo.target_fixed', () => {
      const first = broken({}, '2026-12-01T10:00:00.000Z');
      // Another command found failing meanwhile: the same time broken.
      const other = broken({ command: 'npm run lint', repeated: true }, '2026-12-01T10:30:00.000Z');
      expect(targetBrokenStart([first, other], 'acme/app')).toBe('2026-12-01T10:00:00.000Z');
      // By event id, whatever order the events come in.
      expect(targetBrokenStart([other, first], 'acme/app')).toBe('2026-12-01T10:00:00.000Z');
      const back = fixed({});
      const again = broken({ commit: 'dead02' }, '2026-12-01T12:00:00.000Z');
      expect(targetBrokenStart([first, other, back, again], 'acme/app')).toBe(
        '2026-12-01T12:00:00.000Z',
      );
    });

    it('starts with the CI on the code host failing, a command found failing since repeated', () => {
      const ci = broken({ phase: 'ci', command: 'build' }, '2026-12-01T10:00:00.000Z');
      const verify = broken({ repeated: true }, '2026-12-01T10:30:00.000Z');
      expect(targetBrokenStart([ci, verify], 'acme/app')).toBe('2026-12-01T10:00:00.000Z');
      expect(targetBranchHealth([ci, verify], 'acme/app')).toMatchObject({ phase: 'verify' });
    });

    it("skips another repo's events and those a field of which is missing", () => {
      const first = broken({ repo: 'acme/other' }, '2026-12-01T09:00:00.000Z');
      const skipped = broken({ phase: 'deploy' }, '2026-12-01T09:30:00.000Z');
      const mine = broken({}, '2026-12-01T10:00:00.000Z');
      expect(targetBrokenStart([first, skipped, mine], 'acme/app')).toBe(
        '2026-12-01T10:00:00.000Z',
      );
      // A fixed event of another repo does not start it over.
      const otherFixed = fixed({ repo: 'acme/other' });
      const later = broken({ command: 'npm run lint' }, '2026-12-01T11:00:00.000Z');
      expect(targetBrokenStart([mine, otherFixed, later], 'acme/app')).toBe(
        '2026-12-01T10:00:00.000Z',
      );
    });
  });
});

describe('waiting for the target branch to be fixed', () => {
  const ok: TargetHealth = { status: 'ok' };
  const broken: TargetHealth = {
    status: 'broken',
    commit: 'c0ffee',
    phase: 'setup',
    command: 'npm ci',
    outputTail: 'npm ERR! missing script',
    since: '2026-12-01T10:00:00.000Z',
  };
  const brokenSince = '2026-12-01T10:00:00.000Z';
  const earlier = '2026-11-30T08:00:00.000Z';

  const plain = { fixesTarget: false, mergeRemote: null };
  /** A `run.waiting_target` of the time broken since `since`. */
  const waitEvent = (since: string | undefined) => ({
    type: TARGET_WAIT_EVENT,
    data: { repo: 'acme/app', commit: 'c0ffee', phase: 'setup', command: 'npm ci', since },
  });

  it('holds a queued Run back while its target branch is broken', () => {
    const queued = { status: 'queued' as const, ...plain };
    expect(waitsForTargetFix(queued, broken, [])).toBe(true);
    expect(waitsForTargetFix(queued, ok, [])).toBe(false);
    // Broken by the CI on the code host alike.
    const ci: TargetHealth = { ...broken, phase: 'ci', command: 'build' };
    expect(waitsForTargetFix(queued, ci, [])).toBe(true);
  });

  it('holds back only a queued Run', () => {
    for (const status of [
      'running',
      'paused',
      'blocked',
      'waiting_approval',
      'completed',
      'failed',
      'cancelled',
    ] as const) {
      expect(waitsForTargetFix({ status, ...plain }, broken, []), status).toBe(false);
    }
  });

  it('never holds back a Run that fixes the target branch; any other waits', () => {
    const fixing = { status: 'queued' as const, fixesTarget: true, mergeRemote: null };
    expect(waitsForTargetFix(fixing, broken, [])).toBe(false);
    expect(waitsForTargetFix({ status: 'queued', ...plain }, broken, [])).toBe(true);
    expect(waitsForTargetFix(fixing, ok, [])).toBe(false);
    // Not even once it recorded a wait of its own.
    expect(waitsForTargetFix(fixing, broken, [waitEvent(brokenSince)])).toBe(false);
  });

  it("lets a Run merging the remote's commit through until it found this breakage itself", () => {
    const merging = { status: 'queued' as const, fixesTarget: false, mergeRemote: 'abc1234' };
    // The fix may be in that commit: not held back before it tried.
    expect(waitsForTargetFix(merging, broken, [])).toBe(false);
    expect(waitsForTargetFix(merging, ok, [])).toBe(false);
    // Back in the queue after its own command failed on the broken branch: it waits.
    expect(waitsForTargetFix(merging, broken, [waitEvent(brokenSince)])).toBe(true);
    expect(waitsForTargetFix(merging, ok, [waitEvent(brokenSince)])).toBe(false);
    // A wait of an earlier time broken, or one whose data cannot be read, is not this one.
    expect(waitsForTargetFix(merging, broken, [waitEvent(earlier)])).toBe(false);
    expect(waitsForTargetFix(merging, broken, [waitEvent(undefined)])).toBe(false);
    // Its latest wait decides, whatever came after it.
    const after = { type: 'run.status', data: { status: 'queued' } };
    const latest = [waitEvent(earlier), waitEvent(brokenSince), after];
    expect(waitsForTargetFix(merging, broken, latest)).toBe(true);
    const stale = [waitEvent(brokenSince), waitEvent(earlier)];
    expect(waitsForTargetFix(merging, broken, stale)).toBe(false);
  });

  describe('startOrder', () => {
    let n = 0;
    const run = (id: string, repoId: string, queuePos: number | null, fixesTarget = false) => ({
      id,
      repoId,
      queuePos,
      fixesTarget,
      createdAt: `2026-12-01T10:00:0${n++}.000Z`,
    });
    const ids = (runs: readonly { id: string }[]) => runs.map((r) => r.id);

    it('keeps queue order when no Run fixes a target branch', () => {
      const runs = [run('c', 'r1', 3), run('a', 'r1', 1), run('b', 'r2', 2)];
      expect(ids(startOrder(runs))).toEqual(['a', 'b', 'c']);
    });

    it('breaks ties of the queue position by age', () => {
      const older = run('older', 'r1', 1);
      const newer = run('newer', 'r1', 1);
      expect(ids(startOrder([newer, older]))).toEqual(['older', 'newer']);
    });

    it("puts a repo's Runs fixing its target branch before its other Runs, in their places", () => {
      const runs = [
        run('a1', 'a', 1),
        run('b1', 'b', 2),
        run('a2', 'a', 3),
        run('b2', 'b', 4),
        run('fixA', 'a', 5, true),
        run('a3', 'a', 6),
      ];
      // Repo b keeps its places; repo a fills its own, the fixing Run first.
      expect(ids(startOrder(runs))).toEqual(['fixA', 'b1', 'a1', 'b2', 'a2', 'a3']);
    });

    it('keeps queue order among the fixing Runs and among the others', () => {
      const runs = [
        run('a1', 'a', 1),
        run('fix2', 'a', 4, true),
        run('a2', 'a', 2),
        run('fix1', 'a', 3, true),
      ];
      expect(ids(startOrder(runs))).toEqual(['fix1', 'fix2', 'a1', 'a2']);
    });

    it('does not reorder the array it is given', () => {
      const runs = [run('a1', 'a', 2), run('fix', 'a', 1, true)];
      startOrder(runs);
      expect(ids(runs)).toEqual(['a1', 'fix']);
      expect(startOrder([])).toEqual([]);
    });
  });

  describe('targetWaitData', () => {
    const data = {
      repo: 'acme/app',
      commit: 'c0ffee',
      phase: 'verify',
      command: 'npm test',
      since: '2026-12-01T10:00:00.000Z',
    };

    it('reads the event of a wait, with the task it stopped before or without', () => {
      expect(TARGET_WAIT_EVENT).toBe('run.waiting_target');
      expect(targetWaitData(data)).toEqual(data);
      const task = { ...data, taskId: 'task-1', stageRunId: 'sr-1' };
      expect(targetWaitData(task)).toEqual(task);
      // Fields it does not know are left behind.
      expect(targetWaitData({ ...data, outputTail: 'FAIL' })).toEqual(data);
    });

    it('reads a wait for the CI on the code host to pass (phase ci)', () => {
      const ci = { ...data, phase: 'ci', command: 'build、test' };
      expect(targetWaitData(ci)).toEqual(ci);
      // With the platform and the failed checks, kept since they were recorded.
      const checks = [{ name: 'build', url: 'https://ci.example/1', conclusion: 'FAILURE' }];
      const full = { ...ci, platform: 'gitlab', checks };
      expect(targetWaitData(full)).toEqual(full);
      // Of another type, they are left out: the wait is read all the same.
      expect(targetWaitData({ ...ci, platform: 'svn', checks: [{ name: 1 }] })).toEqual(ci);
    });

    it('is null when a field is missing or of another type', () => {
      for (const changed of [
        { repo: undefined },
        { commit: 42 },
        { phase: 'deploy' },
        { phase: undefined },
        { command: null },
        { since: undefined },
        { since: 1 },
        // The task and its stage round come together.
        { taskId: 'task-1' },
        { stageRunId: 'sr-1' },
        { taskId: 'task-1', stageRunId: 2 },
        { taskId: null, stageRunId: 'sr-1' },
      ]) {
        expect(targetWaitData({ ...data, ...changed }), JSON.stringify(changed)).toBeNull();
      }
    });
  });

  describe('targetWaitLifted', () => {
    const status = (s: string) => ({ type: 'run.status', data: { status: s } });
    const other = (type: string) => ({ type, data: {} });
    const waited = [other(TARGET_WAIT_EVENT), status('queued')];
    const paused = [status('paused'), status('queued'), other('run.resumed')];
    const retried = [status('blocked'), other('run.retry'), status('queued')];

    it('after a pause or a retry once the Run waited', () => {
      expect(targetWaitLifted([...waited, ...paused])).toBe(true);
      expect(targetWaitLifted([...waited, ...retried])).toBe(true);
      // Still lifted while the Run goes on, until it records another wait.
      const going = [...waited, ...paused, status('running'), other('attempt.started')];
      expect(targetWaitLifted(going)).toBe(true);
      expect(targetWaitLifted([...going, ...waited])).toBe(false);
      expect(targetWaitLifted([...going, ...waited, ...retried])).toBe(true);
    });

    it('not without a wait, nor for a pause or a retry before the latest wait', () => {
      expect(targetWaitLifted([])).toBe(false);
      expect(targetWaitLifted(paused)).toBe(false);
      expect(targetWaitLifted(retried)).toBe(false);
      expect(targetWaitLifted(waited)).toBe(false);
      expect(targetWaitLifted([...paused, ...waited])).toBe(false);
      expect(targetWaitLifted([...retried, ...waited])).toBe(false);
      // Moved on by the Master itself (started, an approval, a resume): no human let it through.
      expect(
        targetWaitLifted([
          ...waited,
          status('running'),
          status('waiting_approval'),
          status('queued'),
          other('run.resumed'),
        ]),
      ).toBe(false);
      // Only a wait for the target branch: a pause after a wait for a quota lifts nothing here.
      expect(targetWaitLifted([other('task.rate_limited'), status('queued'), ...paused])).toBe(
        false,
      );
    });
  });
});

describe('baseline rechecks', () => {
  it("names the worktree like a trial's, which the sweeps read and pick", () => {
    const name = baselineRecheckWorktreeName('repo-0123456789', 'beef');
    expect(name).toBe(`trial-repo-0123456789-${BASELINE_RECHECK_WORD}beef`);
    expect(trialWorktreeRepo(name)).toBe('repo-0123456789');
    // Never the name of a trial of the same repo.
    expect(name).not.toBe(trialWorktreeName('repo-0123456789', 'beef'));
    // Left over once the repo is neither trying nor rechecking; kept while it is.
    expect(leftoverTrialWorktrees([name], new Set())).toEqual([name]);
    expect(leftoverTrialWorktrees([name], new Set(['repo-0123456789']))).toEqual([]);
    // Its temporary directory under tmp/ goes with the trials' sweep, never the Runs'.
    expect(leftoverRunTmpDirs([name, 'run-0123456789'], new Set())).toEqual(['run-0123456789']);
  });

  it('tells rechecks apart by repo, commit, phase and command', () => {
    const key = baselineRecheckKey('repo-a', 'c0ffee', 'verify', 'npm test');
    expect(baselineRecheckKey('repo-a', 'c0ffee', 'verify', 'npm test')).toBe(key);
    const others = [
      baselineRecheckKey('repo-b', 'c0ffee', 'verify', 'npm test'),
      baselineRecheckKey('repo-a', 'beef01', 'verify', 'npm test'),
      baselineRecheckKey('repo-a', 'c0ffee', 'setup', 'npm test'),
      baselineRecheckKey('repo-a', 'c0ffee', 'verify', 'npm run lint'),
    ];
    expect(new Set([key, ...others]).size).toBe(5);
    // Separators inside the parts do not make two keys alike.
    expect(baselineRecheckKey('a', 'b', 'verify', 'c d')).not.toBe(
      baselineRecheckKey('a b', '', 'verify', 'c d'),
    );
  });

  it("keeps the end of a failing command's output", () => {
    expect(targetBrokenTail('short')).toBe('short');
    const exact = 'x'.repeat(TARGET_BROKEN_TAIL_MAX);
    expect(targetBrokenTail(exact)).toBe(exact);
    const long = `${'a'.repeat(5000)}ERROR: the end`;
    const cut = targetBrokenTail(long);
    expect(cut.length).toBe(TARGET_BROKEN_TAIL_MAX);
    expect(cut.startsWith('…')).toBe(true);
    expect(cut.endsWith('ERROR: the end')).toBe(true);
    expect(targetBrokenTail('0123456789', 5)).toBe('…6789');
    // A cut between the halves of a surrogate pair drops the lone half.
    expect(targetBrokenTail('a😀bcd', 5)).toBe('…bcd');
  });
});

describe('service containers', () => {
  it("names a Run's after the Run and the stage round, a trial's after the repo and its word", () => {
    expect(serviceContainerName('run-0123456789', 'stage-abcdef0123')).toBe(
      'ares1-serve-run-0123456789-stage-abcdef0123',
    );
    expect(serviceContainerName('run-0123456789', 'stage-abcdef0123')).toMatch(
      new RegExp(`^${SERVICE_CONTAINER_PREFIX}`),
    );
    expect(trialServiceContainerName('repo-0123456789', 'beef0123')).toBe(
      'ares1-trial-repo-0123456789-beef0123',
    );
    expect(trialServiceContainerName('repo-0123456789', 'beef0123')).toMatch(
      new RegExp(`^${TRIAL_SERVICE_CONTAINER_PREFIX}`),
    );
    // The trial's container and worktree share the word.
    expect(trialServiceContainerName('repo-0123456789', 'beef0123').slice('ares1-'.length)).toBe(
      trialWorktreeName('repo-0123456789', 'beef0123'),
    );
  });

  it("never takes a command's container (ares1-<hex>) for a service's", () => {
    // Commands' containers are named newId('ares1'): ares1- and ten hex digits.
    for (const name of ['ares1-0123456789', 'ares1-abcdefabcd', 'ares1-5e7e0aaaaa']) {
      expect(name.startsWith(SERVICE_CONTAINER_PREFIX)).toBe(false);
      expect(name.startsWith(TRIAL_SERVICE_CONTAINER_PREFIX)).toBe(false);
    }
    expect(SERVICE_CONTAINER_PREFIX.startsWith(TRIAL_SERVICE_CONTAINER_PREFIX)).toBe(false);
    expect(TRIAL_SERVICE_CONTAINER_PREFIX.startsWith(SERVICE_CONTAINER_PREFIX)).toBe(false);
  });

  describe('leftoverServiceContainers', () => {
    const left = serviceContainerName('run-aaaaaaaaaa', 'stage-0000000001');
    const leftToo = serviceContainerName('run-aaaaaaaaaa', 'stage-0000000002');
    const executing = serviceContainerName('run-bbbbbbbbbb', 'stage-0000000003');
    const triedBefore = trialServiceContainerName('repo-cccccccccc', 'beef0001');
    const trying = trialServiceContainerName('repo-dddddddddd', 'beef0002');
    const names = [
      left,
      leftToo,
      executing,
      triedBefore,
      trying,
      // Commands' containers, whether their command still runs or not.
      'ares1-0123456789',
      'ares1-abcdefabcd',
      // Not told by the name: a trial's without its repo, and the bare prefixes.
      'ares1-trial-junk',
      'ares1-trial-',
      'ares1-serve-',
      // Anything else docker's name filter (a substring) lets through.
      'my-ares1-serve-run-aaaaaaaaaa-stage-x',
      'ares1',
      'postgres',
    ];

    it('lists the services of Runs not executing and of repos not trying, and nothing else', () => {
      expect(
        leftoverServiceContainers(names, ['run-bbbbbbbbbb'], new Set(['repo-dddddddddd'])),
      ).toEqual([left, leftToo, triedBefore, 'ares1-trial-junk', 'ares1-trial-', 'ares1-serve-']);
    });

    it('takes every service of this Master when nothing executes or tries', () => {
      expect(leftoverServiceContainers(names, [], new Set())).toEqual([
        left,
        leftToo,
        executing,
        triedBefore,
        trying,
        'ares1-trial-junk',
        'ares1-trial-',
        'ares1-serve-',
      ]);
    });

    it('keeps every service of a Run executing, whatever its stage round', () => {
      expect(
        leftoverServiceContainers(
          [left, leftToo, executing],
          new Set(['run-aaaaaaaaaa', 'run-bbbbbbbbbb']),
          new Set(),
        ),
      ).toEqual([]);
    });

    it("never takes a Run's id for the start of another's", () => {
      // run-aaaaaaaaaa executing keeps its own, not run-aaaaaaaaaab's.
      const longer = serviceContainerName('run-aaaaaaaaaab', 'stage-0000000004');
      expect(leftoverServiceContainers([longer, left], ['run-aaaaaaaaaa'], new Set())).toEqual([
        longer,
      ]);
    });

    it('takes no command container and nothing that is not a service', () => {
      expect(
        leftoverServiceContainers(
          ['ares1-0123456789', 'ares1-abcdefabcd', 'postgres', 'ares1', 'xares1-serve-run-a-b'],
          [],
          new Set(),
        ),
      ).toEqual([]);
    });
  });
});

describe('scoutBackoff', () => {
  const MIN = 60_000;
  const at = (min: number) => new Date(Date.UTC(2026, 10, 20, 0, min)).toISOString();
  /** A scout that started at minute `min` and ran a minute. */
  const scout = (
    min: number,
    status: Scout['status'],
    proposals: Pick<ScoutProposal, 'issue' | 'local'>[] = [],
  ) => ({
    status,
    proposals: proposals as ScoutProposal[],
    startedAt: at(min),
    endedAt: status === 'running' ? null : at(min + 1),
  });
  const filed = [{ issue: { number: 1, url: '', auto: false } }];

  it('has none before any scout, or after a scout that filed an issue', () => {
    expect(scoutBackoff([], 5)).toBeNull();
    expect(scoutBackoff([scout(10, 'completed', filed), scout(0, 'failed')], 5)).toBeNull();
  });

  it('ends the streak at a scout that wrote a proposal into the local backlog, like an issue', () => {
    const local = [{ local: { id: 'proposal-1', auto: false } }];
    expect(scoutBackoff([scout(10, 'completed', local), scout(0, 'failed')], 5)).toBeNull();
    const scouts = [scout(30, 'failed'), scout(20, 'completed'), scout(10, 'completed', local)];
    expect(scoutBackoff(scouts, 5)).toEqual({ count: 2, until: at(31 + 10) });
    // Accepted without a human or not, it found a requirement all the same.
    const auto = [{ local: { id: 'proposal-2', auto: true } }];
    expect(scoutBackoff([scout(10, 'completed', auto)], 5)).toBeNull();
  });

  it('ends the streak at a scout that wrote out an iteration, though it filed no proposal', () => {
    const planned = new Set(['scout-planned']);
    const iteration = { ...scout(10, 'completed'), id: 'scout-planned' };
    expect(scoutBackoff([iteration, scout(0, 'failed')], 5, undefined, planned)).toBeNull();
    const scouts = [scout(30, 'failed'), scout(20, 'completed'), iteration, scout(0, 'failed')];
    expect(scoutBackoff(scouts, 5, undefined, planned)).toEqual({ count: 2, until: at(31 + 10) });
    // Without its iteration written out, it found nothing.
    expect(scoutBackoff(scouts, 5)).toEqual({ count: 4, until: at(31 + 40) });
    // A failed scout counts whatever its id.
    const failed = { ...scout(10, 'failed'), id: 'scout-planned' };
    expect(scoutBackoff([failed], 5, undefined, planned)).toEqual({ count: 1, until: at(16) });
  });

  it('doubles poll_minutes with every scout in a row that found nothing or failed', () => {
    const one = [scout(20, 'completed')];
    expect(scoutBackoff(one, 5)).toEqual({ count: 1, until: at(21 + 5) });
    // Proposals that filed no issue (duplicates, GitHub failing) found nothing either.
    const two = [scout(30, 'completed', [{}]), ...one];
    expect(scoutBackoff(two, 5)).toEqual({ count: 2, until: at(31 + 10) });
    const three = [scout(40, 'failed'), ...two, scout(10, 'completed', filed), scout(0, 'failed')];
    expect(scoutBackoff(three, 5)).toEqual({ count: 3, until: at(41 + 20) });
  });

  it('waits 6 hours at most, however long the streak', () => {
    const scouts = Array.from({ length: 80 }, (_, i) => scout(1000 - i * 10, 'failed'));
    const backoff = scoutBackoff(scouts, 5);
    expect(backoff?.count).toBe(80);
    expect(backoff?.until).toBe(new Date(Date.parse(at(1001)) + 6 * 60 * MIN).toISOString());
  });

  it('skips scouts the Master cut short, or still running, and counts from the one before', () => {
    const scouts = [
      scout(50, 'running'),
      scout(40, 'interrupted'),
      scout(30, 'failed'),
      scout(20, 'interrupted'),
      scout(10, 'completed'),
    ];
    expect(scoutBackoff(scouts, 5)).toEqual({ count: 2, until: at(31 + 10) });
    expect(scoutBackoff([scout(10, 'interrupted')], 5)).toBeNull();
  });

  it('counts only scouts started after the target branch last changed', () => {
    const scouts = [scout(30, 'failed'), scout(20, 'completed'), scout(10, 'failed')];
    expect(scoutBackoff(scouts, 5, Date.parse(at(15)))).toEqual({ count: 2, until: at(31 + 10) });
    expect(scoutBackoff(scouts, 5, Date.parse(at(30)))).toEqual({ count: 1, until: at(31 + 5) });
    expect(scoutBackoff(scouts, 5, Date.parse(at(35)))).toBeNull();
  });

  it('counts from the start of a scout that has no end', () => {
    const scouts = [{ ...scout(10, 'failed'), endedAt: null }];
    expect(scoutBackoff(scouts, 5)).toEqual({ count: 1, until: at(15) });
  });

  it('neither counts nor ends the streak at scouts whose agent hit a limit', () => {
    const scouts = [
      scout(60, 'rate_limited'),
      scout(50, 'rate_limited'),
      scout(40, 'failed'),
      scout(30, 'rate_limited'),
      scout(20, 'completed'),
      scout(10, 'completed', filed),
    ];
    // The streak counted from the failure at 40, as if the limited scouts had not been.
    expect(scoutBackoff(scouts, 5)).toEqual({ count: 2, until: at(41 + 10) });
    expect(scoutBackoff([scout(10, 'rate_limited')], 5)).toBeNull();
    expect(scoutBackoff([scout(20, 'rate_limited'), scout(10, 'completed', filed)], 5)).toBeNull();
  });

  it('neither counts nor ends the streak at scouts whose agent could not reach its API', () => {
    const scouts = [
      scout(60, 'unreachable'),
      scout(50, 'unreachable'),
      scout(40, 'failed'),
      scout(35, 'rate_limited'),
      scout(30, 'unreachable'),
      scout(20, 'completed'),
      scout(10, 'completed', filed),
    ];
    // The streak counted from the failure at 40, as if the scouts that waited had not been.
    expect(scoutBackoff(scouts, 5)).toEqual({ count: 2, until: at(41 + 10) });
    expect(scoutBackoff([scout(10, 'unreachable')], 5)).toBeNull();
    // An outage of hours leaves no back-off behind.
    const outage = Array.from({ length: 30 }, (_, i) => scout(1000 - i * 15, 'unreachable'));
    expect(scoutBackoff([...outage, scout(10, 'completed', filed)], 5)).toBeNull();
  });
});

describe('holdsScout', () => {
  const kinds = (['low', 'mid', 'high'] as const).flatMap((risk) =>
    (['S', 'M', 'L'] as const).map((size) => ({ risk, size })),
  );

  it('counts every proposal without auto-accept: a human decides them all', () => {
    for (const max_size of ['S', 'M', 'L'] as const) {
      for (const kind of kinds) expect(holdsScout(kind, { max_risk: 'none', max_size })).toBe(true);
      expect(holdsScout(null, { max_risk: 'none', max_size })).toBe(true);
    }
  });

  it('counts only what auto-accept would take, and proposals of an unknown kind', () => {
    const holding = (max_risk: 'low' | 'mid' | 'high', max_size: 'S' | 'M' | 'L') =>
      kinds
        .filter((kind) => holdsScout(kind, { max_risk, max_size }))
        .map((k) => `${k.risk}/${k.size}`);
    expect(holding('low', 'M')).toEqual(['low/S', 'low/M']);
    expect(holding('mid', 'S')).toEqual(['low/S', 'mid/S']);
    expect(holding('high', 'L')).toEqual(kinds.map((k) => `${k.risk}/${k.size}`));
    // Without a scout record its kind is not known: it counts, to stay safe.
    expect(holdsScout(null, { max_risk: 'low', max_size: 'S' })).toBe(true);
  });
});

describe('authorDecides', () => {
  it("leaves only a human's pending proposal to its author", () => {
    expect(authorDecides({ author: 'human', status: 'pending' })).toBe(true);
    for (const status of ['accepted', 'rejected', 'failed'] as const) {
      expect(authorDecides({ author: 'human', status })).toBe(false);
    }
    for (const status of ['pending', 'accepted', 'rejected', 'failed'] as const) {
      expect(authorDecides({ author: 'scout', status })).toBe(false);
    }
  });
});

describe('proposalEditable', () => {
  it('lets a human edit only a pending proposal of its own', () => {
    expect(proposalEditable({ status: 'pending', iterationId: null })).toBe(true);
    for (const status of ['accepted', 'rejected', 'failed'] as const) {
      expect(proposalEditable({ status, iterationId: null }), status).toBe(false);
    }
    // A step of an iteration is decided with its iteration, pending or not.
    for (const status of ['pending', 'accepted', 'rejected', 'failed'] as const) {
      expect(proposalEditable({ status, iterationId: 'iteration-1' }), status).toBe(false);
    }
  });
});

describe('iterations', () => {
  type Place = Pick<IterationChild, 'position' | 'dependsOn' | 'status' | 'replacedBy'>;
  const step = (
    position: number,
    status: IterationChildStatus,
    dependsOn: number[] = [],
    replacedBy?: number,
  ): Place => ({ position, status, dependsOn, ...(replacedBy ? { replacedBy } : {}) });

  it('plans at most 8 children, and a repo has one open iteration while it waits, works or is stuck', () => {
    expect(MAX_ITERATION_CHILDREN).toBe(8);
    expect(ITERATION_OPEN_STATUSES).toEqual(['pending', 'active', 'blocked']);
  });

  it('is judged as a whole by auto-accept: the highest risk and the largest size of its children', () => {
    expect(
      iterationKind([
        { risk: 'low', size: 'L' },
        { risk: 'mid', size: 'S' },
        { risk: 'low', size: 'M' },
      ]),
    ).toEqual({ risk: 'mid', size: 'L' });
    expect(iterationKind([{ risk: 'high', size: 'S' }])).toEqual({ risk: 'high', size: 'S' });
    expect(iterationKind([])).toEqual({ risk: 'low', size: 'S' });
    // One child beyond the limits keeps the whole iteration for a human.
    const limits = { max_risk: 'low', max_size: 'M' } as const;
    const small = [
      { risk: 'low', size: 'S' },
      { risk: 'low', size: 'M' },
    ] as const;
    expect(isAutoAcceptable(iterationKind(small), limits)).toBe(true);
    expect(isAutoAcceptable(iterationKind([...small, { risk: 'low', size: 'L' }]), limits)).toBe(
      false,
    );
    expect(isAutoAcceptable(iterationKind([...small, { risk: 'mid', size: 'S' }]), limits)).toBe(
      false,
    );
  });

  it('waits for the children it depends on until each is done', () => {
    const plan = [
      step(1, 'done'),
      step(2, 'running', [1]),
      step(3, 'waiting', [1, 2]),
      step(4, 'waiting', [1]),
    ];
    const [, second, third, fourth] = plan as [Place, Place, Place, Place];
    expect(effectiveDependencies(third, plan)).toEqual([1, 2]);
    expect(unmetDependencies(third, plan)).toEqual([2]);
    expect(childReady(third, plan)).toBe(false);
    expect(unmetDependencies(fourth, plan)).toEqual([]);
    expect(childReady(fourth, plan)).toBe(true);
    // Already started: nothing to start.
    expect(unmetDependencies(second, plan)).toEqual([]);
    expect(childReady(second, plan)).toBe(false);
    // Once the second is done, the third may start; already marked ready, it still is.
    const later = plan.map((c) => (c.position === 2 ? { ...c, status: 'done' as const } : c));
    expect(childReady(third, later)).toBe(true);
    expect(childReady({ ...third, status: 'ready' }, later)).toBe(true);
    // Not before the iteration is accepted, nor once it ended.
    for (const status of ['planned', 'done', 'failed', 'dropped'] as const) {
      expect(childReady({ ...third, status }, later)).toBe(false);
    }
  });

  it('waits for the child that replaced a dependency instead, as far as replacements go', () => {
    const plan = [
      step(1, 'done'),
      step(2, 'failed', [1], 4),
      step(3, 'waiting', [2]),
      step(4, 'dropped', [1], 5),
      step(5, 'running', [1]),
    ];
    const third = plan[2] as Place;
    expect(effectiveDependencies(third, plan)).toEqual([5]);
    expect(unmetDependencies(third, plan)).toEqual([5]);
    expect(childReady(third, plan)).toBe(false);
    const done = plan.map((c) => (c.position === 5 ? { ...c, status: 'done' as const } : c));
    expect(childReady(third, done)).toBe(true);
    // A replaced child does not start itself.
    expect(childReady({ ...(plan[1] as Place), status: 'waiting' }, done)).toBe(false);
  });

  it('leaves out positions not in the plan, the child itself, repeats and loops of replacements', () => {
    const plan = [step(1, 'done'), step(2, 'failed', [], 3), step(3, 'waiting', [2, 2, 9, 1, 3])];
    // 2 is replaced by 3, which is the child itself.
    expect(effectiveDependencies(plan[2] as Place, plan)).toEqual([1]);
    expect(childReady(plan[2] as Place, plan)).toBe(true);
    const loop = [step(1, 'failed', [], 2), step(2, 'failed', [], 1), step(3, 'waiting', [1])];
    expect(effectiveDependencies(loop[2] as Place, loop)).toHaveLength(1);
    expect(childReady(loop[2] as Place, loop)).toBe(false);
  });

  it('counts its progress without the children that were replaced', () => {
    expect(iterationProgress([])).toEqual({ done: 0, total: 0 });
    expect(
      iterationProgress([
        step(1, 'done'),
        step(2, 'failed', [], 4),
        step(3, 'running'),
        step(4, 'done'),
        step(5, 'waiting'),
      ]),
    ).toEqual({ done: 2, total: 4 });
  });

  it('is done once every child is, blocked by a failed or dropped child nothing replaced', () => {
    expect(iterationStatusOf([step(1, 'done'), step(2, 'done')])).toBe('done');
    expect(iterationStatusOf([step(1, 'done'), step(2, 'failed', [], 3), step(3, 'done')])).toBe(
      'done',
    );
    expect(iterationStatusOf([step(1, 'done'), step(2, 'running'), step(3, 'waiting')])).toBe(
      'active',
    );
    expect(iterationStatusOf([step(1, 'ready'), step(2, 'planned')])).toBe('active');
    expect(iterationStatusOf([step(1, 'failed'), step(2, 'running')])).toBe('blocked');
    expect(iterationStatusOf([step(1, 'done'), step(2, 'dropped')])).toBe('blocked');
    // Replaced: goes on with the replacement.
    expect(iterationStatusOf([step(1, 'failed', [], 2), step(2, 'running')])).toBe('active');
    expect(iterationStatusOf([])).toBe('done');
  });
});

describe('the CI of a target branch', () => {
  const check = (done: boolean, failed = false) => ({ done, failed });
  let nextId = 1;
  const ciEvent = (data: Record<string, unknown>, ts = '2026-12-01T10:00:00.000Z') => ({
    id: nextId++,
    type: TARGET_CI_EVENT,
    ts,
    data: { repo: 'acme/app', commit: 'c0ffee', state: 'passed', failed: [], ...data },
  });
  const lint = { name: 'lint', url: 'https://ci.example/1', conclusion: 'FAILURE' };
  const test = { name: 'test', url: null, conclusion: 'TIMED_OUT' };

  it('sums the checks up: none, pending, failed, passed', () => {
    expect(TARGET_CI_EVENT).toBe('repo.target_ci');
    expect([...TARGET_CI_STATES]).toEqual(['none', 'pending', 'passed', 'failed']);
    expect(targetCiState([])).toBe('none');
    expect(targetCiState([check(true), check(false)])).toBe('pending');
    // Pending while any still runs, even with a failure already in.
    expect(targetCiState([check(true, true), check(false)])).toBe('pending');
    expect(targetCiState([check(true), check(true, true)])).toBe('failed');
    expect(targetCiState([check(true), check(true)])).toBe('passed');
  });

  it("reads the repo's latest repo.target_ci by event id, whatever the order", () => {
    expect(targetCiOf([], 'acme/app')).toBeNull();
    const first = ciEvent({ state: 'failed', failed: [lint] }, '2026-12-01T10:00:00.000Z');
    const later = ciEvent({ commit: 'beef01', state: 'passed' }, '2026-12-01T11:00:00.000Z');
    const other = ciEvent({ repo: 'acme/web', state: 'pending' });
    expect(targetCiOf([first], 'acme/app')).toEqual({
      commit: 'c0ffee',
      state: 'failed',
      failed: [lint],
      at: '2026-12-01T10:00:00.000Z',
    });
    expect(targetCiOf([later, other, first], 'acme/app')).toEqual({
      commit: 'beef01',
      state: 'passed',
      failed: [],
      at: '2026-12-01T11:00:00.000Z',
    });
    expect(targetCiOf([later, other, first], 'acme/web')?.state).toBe('pending');
    expect(targetCiOf([later, other, first], 'acme/none')).toBeNull();
  });

  it('skips events of other types and data it cannot read', () => {
    const good = ciEvent({ state: 'failed', failed: [test] });
    const bad = [
      ciEvent({ state: 'red' }),
      ciEvent({ commit: 7 }),
      ciEvent({ failed: 'lint' }),
      ciEvent({ failed: [{ name: 'lint', url: 3, conclusion: 'FAILURE' }] }),
      ciEvent({ failed: [{ name: 'lint', url: null }] }),
      ciEvent({ failed: [null] }),
      { ...ciEvent({}), type: 'repo.target_broken' },
    ];
    for (const e of bad) {
      expect(targetCiOf([good, e], 'acme/app')?.failed).toEqual([test]);
      if (e.type === TARGET_CI_EVENT) expect(targetCiData(e.data)).toBeNull();
    }
    expect(targetCiData(good.data)).toEqual({
      repo: 'acme/app',
      commit: 'c0ffee',
      state: 'failed',
      failed: [test],
    });
  });

  it('counts a change of commit, state or the names of the failed checks', () => {
    const last = { commit: 'c0ffee', state: 'failed' as const, failed: [lint, test] };
    expect(targetCiChanged(null, last)).toBe(true);
    expect(targetCiChanged(last, { ...last })).toBe(false);
    // Another order, links or conclusions: the same failed checks.
    const relinked = [
      { ...test, url: 'https://ci.example/9' },
      { ...lint, conclusion: 'CANCELLED' },
    ];
    expect(targetCiChanged(last, { ...last, failed: relinked })).toBe(false);
    expect(targetCiChanged(last, { ...last, commit: 'beef01' })).toBe(true);
    expect(targetCiChanged(last, { ...last, state: 'pending' })).toBe(true);
    expect(targetCiChanged(last, { ...last, failed: [lint] })).toBe(true);
    expect(targetCiChanged(last, { ...last, failed: [lint, { ...test, name: 'e2e' }] })).toBe(true);
  });

  it('follows the repos of GitHub and GitLab that push, none of the local backlog', () => {
    const master = {
      github: { repos: { gh: { push: true }, quiet: { push: false } } },
      gitlab: { repos: { gl: { push: true }, gh: { push: true } } },
      backlog: { repos: { local: {} } },
    } as never;
    expect(targetCiPlatform(master, 'gh')).toBe('github');
    expect(targetCiPlatform(master, 'gl')).toBe('gitlab');
    expect(targetCiPlatform(master, 'quiet')).toBeNull();
    expect(targetCiPlatform(master, 'local')).toBeNull();
    expect(targetCiPlatform(master, 'nowhere')).toBeNull();
    expect(targetCiPlatform({}, 'gh')).toBeNull();
  });

  it('follows the repos of Gitea that push, as those of GitHub and GitLab', () => {
    const master = {
      github: { repos: { hub: { push: true } } },
      gitea: {
        repos: { tea: { push: true, watch_ci: true }, quiet: { push: false }, hub: { push: true } },
      },
    } as never;
    expect(targetCiPlatform(master, 'tea')).toBe('gitea');
    expect(targetCiPlatform(master, 'quiet')).toBeNull();
    // A repo in two sources is the first's: its CI is followed there only.
    expect(targetCiPlatform(master, 'hub')).toBe('github');
  });

  it('reads the code host and the checks of an event, Gitea included', () => {
    const checks = [{ name: 'test', url: null, conclusion: 'failure' }];
    for (const platform of ['github', 'gitlab', 'gitea'] as const) {
      expect(targetCiDetailsData({ platform, checks })).toEqual({ platform, checks });
    }
    // One of another type, or none, is left out.
    expect(targetCiDetailsData({ platform: 'bitbucket', checks })).toEqual({ checks });
    expect(targetCiDetailsData({})).toEqual({});
  });
});

describe('targetCiHealthChange', () => {
  let nextId = 1;
  const broken = (data: Record<string, unknown>, ts = '2026-12-01T10:00:00.000Z') => ({
    id: nextId++,
    type: 'repo.target_broken',
    ts,
    data: {
      repo: 'acme/app',
      commit: 'c0ffee',
      phase: 'verify',
      command: 'npm test',
      outputTail: 'FAIL test/a.test.ts',
      ...data,
    },
  });
  const fixed = (data: Record<string, unknown>, ts = '2026-12-01T11:00:00.000Z') => ({
    id: nextId++,
    type: 'repo.target_fixed',
    ts,
    data: { repo: 'acme/app', commit: 'beef01', brokenAt: '2026-12-01T10:00:00.000Z', ...data },
  });
  const lint = { name: 'lint', url: 'https://ci.example/1', conclusion: 'FAILURE' };
  const test = { name: 'test', url: null, conclusion: 'TIMED_OUT' };
  const red = (commit = 'c0ffee', failed = [lint, test]) => ({
    commit,
    state: 'failed' as const,
    failed,
  });
  const green = (commit: string) => ({ commit, state: 'passed' as const, failed: [] });
  const asIs = (text: string) => text;
  const change = (
    events: Parameters<typeof targetCiHealthChange>[2],
    ci: Parameters<typeof targetCiHealthChange>[3],
    watchCi = true,
  ) => targetCiHealthChange('acme/app', { platform: 'github', watchCi }, events, ci, asIs);

  it('records nothing for a red CI of a repo that does not watch it', () => {
    expect(change([], red(), false)).toEqual({ change: 'none' });
  });

  it('records the repo broken in phase ci by a red CI, a line for each failed check', () => {
    // The same check name twice (two jobs of it): named once in the command, a line for each.
    const again = { name: 'lint', url: 'https://ci.example/3', conclusion: 'CANCELLED' };
    const unworded = { name: 'e2e', url: null, conclusion: '' };
    expect(change([], red('c0ffee', [lint, test, again, unworded]))).toEqual({
      change: 'broken',
      data: {
        repo: 'acme/app',
        commit: 'c0ffee',
        phase: 'ci',
        command: 'lint、test、e2e',
        outputTail:
          'lint: FAILURE https://ci.example/1\ntest: TIMED_OUT\nlint: CANCELLED https://ci.example/3\ne2e',
        // The platform and each failed check as listed, which the dashboard links.
        platform: 'github',
        checks: [lint, test, again, unworded],
      },
    });
  });

  it('records the platform it follows the CI on, and keeps the first checks only', () => {
    const many = Array.from({ length: TARGET_BROKEN_CHECKS_MAX + 5 }, (_, i) => ({
      name: `job-${i}`,
      url: `https://gitlab.example/jobs/${i}`,
      conclusion: 'failed',
    }));
    const result = targetCiHealthChange(
      'acme/app',
      { platform: 'gitlab', watchCi: true },
      [],
      red('c0ffee', many),
      asIs,
    );
    if (result.change !== 'broken') throw new Error('expected broken');
    expect(result.data.platform).toBe('gitlab');
    expect(result.data.checks).toEqual(many.slice(0, TARGET_BROKEN_CHECKS_MAX));
    // The command still names them all.
    expect(result.data.command.split('、')).toHaveLength(many.length);
  });

  it('masks the output before cutting it, and the checks it keeps', () => {
    const secret = 'TOPSECRETVALUE';
    const long = {
      name: 'build',
      url: `https://ci.example/${secret}/log`,
      conclusion: `${'a'.repeat(50)}${secret}${'b'.repeat(1990)}`,
    };
    const mask = (text: string) => text.split(secret).join('***');
    const result = targetCiHealthChange(
      'acme/app',
      { platform: 'github', watchCi: true },
      [],
      red('c0ffee', [long]),
      mask,
    );
    if (result.change !== 'broken') throw new Error('expected broken');
    const { outputTail, checks } = result.data;
    expect(outputTail.startsWith('…')).toBe(true);
    expect(outputTail).toHaveLength(TARGET_BROKEN_TAIL_MAX);
    expect(outputTail).toContain('***');
    // Cut first, the end of the value would be left where the mask no longer finds it.
    expect(outputTail).not.toContain('VALUE');
    expect(checks?.[0]?.url).toBe('https://ci.example/***/log');
    expect(JSON.stringify(checks)).not.toContain(secret);
  });

  it('masks the names in the command as in the checks, so the two name a check alike', () => {
    const secret = 'TOPSECRETVALUE';
    const mask = (text: string) => text.split(secret).join('***');
    const named = { name: `deploy-${secret}`, url: null, conclusion: 'FAILURE' };
    const result = targetCiHealthChange(
      'acme/app',
      { platform: 'github', watchCi: true },
      [],
      red('c0ffee', [lint, named, { ...named, conclusion: 'CANCELLED' }]),
      mask,
    );
    if (result.change !== 'broken') throw new Error('expected broken');
    expect(result.data.command).toBe('lint、deploy-***');
    expect(result.data.checks?.map((c) => c.name)).toEqual(['lint', 'deploy-***', 'deploy-***']);
    expect(JSON.stringify(result.data)).not.toContain(secret);
  });

  it('records a red CI with repeated: true while the repo is broken by other failed checks', () => {
    const first = broken({ phase: 'ci', command: 'e2e', commit: 'c0ffee' });
    expect(change([first], red('beef01'))).toEqual({
      change: 'broken',
      data: {
        repo: 'acme/app',
        commit: 'beef01',
        phase: 'ci',
        command: 'lint、test',
        outputTail: 'lint: FAILURE https://ci.example/1\ntest: TIMED_OUT',
        platform: 'github',
        checks: [lint, test],
        repeated: true,
      },
    });
  });

  it('records nothing for a red CI while the repo is broken by a setup or verify command', () => {
    // Left to the rerun of that command on this machine, which the CI does not run.
    expect(change([broken({})], red('beef01'))).toEqual({ change: 'none' });
    expect(change([broken({ phase: 'setup', command: 'npm ci' })], red())).toEqual({
      change: 'none',
    });
    // Broken in phase ci first, a verify command found failing since: the same.
    const ci = broken({ phase: 'ci', command: 'e2e', commit: 'c0ffee' });
    const verify = broken({ phase: 'verify', command: 'npm test', repeated: true });
    expect(change([ci, verify], red('beef01'))).toEqual({ change: 'none' });
  });

  it('leaves a time broken that began with a command to its rerun, a red CI then a green one notwithstanding', () => {
    const verify = broken({ phase: 'verify', command: 'npm test', commit: 'c0ffee' });
    // The CI fails too, then passes on a newer commit: neither changes anything.
    expect(change([verify], red('beef01'))).toEqual({ change: 'none' });
    expect(change([verify], green('dead02'))).toEqual({ change: 'none' });
    expect(targetBranchHealth([verify], 'acme/app')).toMatchObject({ phase: 'verify' });
    // Fixed on this machine, a CI still red on that commit starts a time broken of its own.
    const back = fixed({ commit: 'beef01', phase: 'verify' });
    expect(change([verify, back], red('beef01'))).toMatchObject({
      change: 'broken',
      data: { commit: 'beef01', phase: 'ci', command: 'lint、test' },
    });
    const started = change([verify, back], red('beef01'));
    if (started.change !== 'broken') throw new Error('expected broken');
    expect(started.data).not.toHaveProperty('repeated');
  });

  it('records nothing while the repo is broken by the same failed checks', () => {
    const first = broken({ phase: 'ci', command: 'lint、test' });
    // A newer commit failing the same checks: the same time broken, as it was found.
    expect(change([first], red('beef01'))).toEqual({ change: 'none' });
    // Whatever phase found that command failing.
    expect(change([broken({ command: 'lint、test' })], red('beef01'))).toEqual({ change: 'none' });
  });

  it('records phase ci on a commit once, a time broken that ended not started again by it', () => {
    const first = broken({ phase: 'ci', command: 'lint', commit: 'c0ffee' });
    // Read again, failing other checks now: still nothing.
    expect(change([first], red('c0ffee'))).toEqual({ change: 'none' });
    // Fixed since (say, on this machine), the same old commit's red CI does not break it again.
    const back = fixed({ commit: 'beef01', phase: 'ci' });
    expect(change([first, back], red('c0ffee'))).toEqual({ change: 'none' });
    // Another commit's red CI does.
    expect(change([first, back], red('dead02'))).toMatchObject({
      change: 'broken',
      data: { commit: 'dead02', phase: 'ci' },
    });
    // Another repo's phase ci on that commit says nothing of this one.
    const other = broken({ repo: 'acme/web', phase: 'ci', commit: 'c0ffee' });
    expect(change([other], red('c0ffee'))).toMatchObject({ change: 'broken' });
  });

  it('records the repo fixed when its CI passes on a newer commit than it broke on', () => {
    const first = broken(
      { phase: 'ci', command: 'lint', commit: 'c0ffee', outputTail: 'lint: FAILURE' },
      '2026-12-02T08:00:00.000Z',
    );
    expect(change([first], green('beef01'))).toEqual({
      change: 'fixed',
      commit: 'beef01',
      broken: {
        status: 'broken',
        commit: 'c0ffee',
        phase: 'ci',
        command: 'lint',
        outputTail: 'lint: FAILURE',
        since: '2026-12-02T08:00:00.000Z',
      },
    });
    // Recorded with its platform and checks, the health carries them on to the fix.
    const kept = broken({
      phase: 'ci',
      command: 'lint',
      commit: 'c0ffee',
      platform: 'gitlab',
      checks: [lint],
    });
    expect(change([kept], green('beef01'))).toMatchObject({
      change: 'fixed',
      broken: { platform: 'gitlab', checks: [lint] },
    });
  });

  it('reads the platform and checks of repo.target_broken only when they have their types', () => {
    const health = (data: Record<string, unknown>) =>
      targetBranchHealth([broken({ phase: 'ci', command: 'lint', ...data })], 'acme/app');
    expect(health({ platform: 'github', checks: [lint, test] })).toMatchObject({
      status: 'broken',
      platform: 'github',
      checks: [lint, test],
    });
    // Either of another type is left out, the breakage read all the same.
    for (const bad of [
      { platform: 'bitbucket', checks: [{ name: 'lint', url: 3, conclusion: 'x' }] },
      { platform: 1, checks: 'lint' },
    ]) {
      const read = health(bad);
      expect(read).toMatchObject({ status: 'broken', phase: 'ci', command: 'lint' });
      expect(read).not.toHaveProperty('platform');
      expect(read).not.toHaveProperty('checks');
    }
    // An event recorded before they were kept has neither.
    expect(Object.keys(health({}))).not.toContain('platform');
  });

  it('records nothing when the CI passes on the commit it broke on', () => {
    const first = broken({ phase: 'ci', command: 'lint', commit: 'c0ffee' });
    expect(change([first], green('c0ffee'))).toEqual({ change: 'none' });
  });

  it('leaves a repo broken in another phase to the rerun on this machine', () => {
    const ci = broken({ phase: 'ci', command: 'lint', commit: 'c0ffee' });
    // A verify command found failing meanwhile: the CI does not run it.
    const verify = broken({ phase: 'verify', command: 'npm test', repeated: true });
    expect(change([ci, verify], green('beef01'))).toEqual({ change: 'none' });
    expect(change([broken({ phase: 'setup', command: 'npm ci' })], green('beef01'))).toEqual({
      change: 'none',
    });
    // Nor anything for a repo that is not broken.
    expect(change([], green('beef01'))).toEqual({ change: 'none' });
    expect(change([ci, fixed({ phase: 'ci' })], green('dead02'))).toEqual({ change: 'none' });
  });

  it('records the fix by the CI after watch_ci was turned off', () => {
    const first = broken({ phase: 'ci', command: 'lint', commit: 'c0ffee' });
    expect(change([first], green('beef01'), false)).toMatchObject({
      change: 'fixed',
      commit: 'beef01',
      broken: { phase: 'ci', commit: 'c0ffee' },
    });
  });

  it('records nothing for a CI pending, with no check, or not read', () => {
    const first = broken({ phase: 'ci', command: 'lint', commit: 'c0ffee' });
    for (const events of [[], [first]]) {
      const pending = { commit: 'beef01', state: 'pending' as const, failed: [lint] };
      expect(change(events, pending)).toEqual({ change: 'none' });
      expect(change(events, { commit: 'beef01', state: 'none', failed: [] })).toEqual({
        change: 'none',
      });
      expect(change(events, null)).toEqual({ change: 'none' });
    }
  });

  it('joins the failed checks as English does', () => {
    setLang('en');
    const result = change([], red());
    expect(result).toMatchObject({ change: 'broken', data: { command: 'lint, test' } });
    expect(JSON.stringify(result)).not.toMatch(/\p{Script=Han}/u);
  });

  describe("with the end of the failed checks' logs (targetCiOutput)", () => {
    const e2e = { name: 'e2e', url: null, conclusion: 'FAILURE' };
    /** A log of `n` numbered lines, each starting with `c`. */
    const numbered = (c: string, n = 1000) =>
      Array.from({ length: n }, (_, i) => `${c}${i}`).join('\n');

    it('puts the end of each log under its check, a blank line between checks', () => {
      const logs = new Map([
        ['lint', 'src/a.ts:1 error\nlint failed\n\n'],
        ['test', '\n  \nFAIL a.test.ts'],
      ]);
      const result = targetCiHealthChange(
        'acme/app',
        { platform: 'github', watchCi: true },
        [],
        red(),
        asIs,
        logs,
      );
      expect(result).toEqual({
        change: 'broken',
        data: {
          repo: 'acme/app',
          commit: 'c0ffee',
          phase: 'ci',
          command: 'lint、test',
          outputTail:
            'lint: FAILURE https://ci.example/1\nsrc/a.ts:1 error\nlint failed\n\ntest: TIMED_OUT\nFAIL a.test.ts',
          // The logs go in the output only: the checks keep their names, links and conclusions.
          platform: 'github',
          checks: [lint, test],
        },
      });
    });

    it('is the lines as they are without a log, whatever logs of other checks there are', () => {
      const lines = 'lint: FAILURE https://ci.example/1\ntest: TIMED_OUT';
      expect(targetCiOutput([lint, test], new Map(), asIs)).toBe(lines);
      expect(targetCiOutput([lint, test], new Map([['e2e', 'boom']]), asIs)).toBe(lines);
      expect(targetCiOutput([lint, test], new Map([['lint', ' \n\t\n']]), asIs)).toBe(lines);
    });

    it('keeps every line whole and shares the rest out, the first log not crowding the others out', () => {
      const logs = new Map([
        ['lint', numbered('a')],
        ['test', numbered('b')],
        ['e2e', 'short end'],
      ]);
      const output = targetCiOutput([lint, test, e2e], logs, asIs);
      expect(output).toHaveLength(TARGET_BROKEN_TAIL_MAX);
      const [first, second, third, ...more] = output.split('\n\n');
      expect(more).toEqual([]);
      // Each log cut at its start, its end kept.
      expect(first?.startsWith('lint: FAILURE https://ci.example/1\n…')).toBe(true);
      expect(first?.endsWith('\na999')).toBe(true);
      expect(second?.startsWith('test: TIMED_OUT\n…')).toBe(true);
      expect(second?.endsWith('\nb999')).toBe(true);
      // A short log keeps all of it; the long ones share the rest alike.
      expect(third).toBe('e2e: FAILURE\nshort end');
      const firstLog = (first?.length ?? 0) - 'lint: FAILURE https://ci.example/1\n'.length;
      const secondLog = (second?.length ?? 0) - 'test: TIMED_OUT\n'.length;
      expect(Math.abs(firstLog - secondLog)).toBeLessThanOrEqual(1);
    });

    it('masks each line and log before cutting it', () => {
      const secret = 'TOPSECRETVALUE';
      const mask = (text: string) => text.split(secret).join('***');
      // Cut before masking, the end of the value would be left at the start of what is kept.
      const log = `head ${secret}${'z'.repeat(1955)}`;
      const shown = { ...lint, url: `https://ci.example/${secret}/1` };
      const output = targetCiOutput([shown], new Map([['lint', log]]), mask);
      expect(output).toHaveLength(TARGET_BROKEN_TAIL_MAX);
      expect(output.startsWith('lint: FAILURE https://ci.example/***/1\n…')).toBe(true);
      expect(output).toContain('***zzz');
      expect(output).not.toContain('ALUE');
    });

    it(`gives each name its log once, to the first ${TARGET_CI_LOGS_MAX} checks with one`, () => {
      const check = (name: string, conclusion = 'FAILURE') => ({ name, url: null, conclusion });
      const names = ['a', 'b', 'c', 'd', 'e'];
      const logs = new Map(names.slice(1).map((n) => [n, `${n} log`]));
      const output = targetCiOutput(
        [...names.map((n) => check(n)), check('b', 'CANCELLED')],
        logs,
        asIs,
      );
      expect(TARGET_CI_LOGS_MAX).toBe(3);
      expect(output).toBe(
        [
          'a: FAILURE',
          'b: FAILURE\nb log',
          'c: FAILURE\nc log',
          'd: FAILURE\nd log',
          'e: FAILURE',
          'b: CANCELLED',
        ].join('\n\n'),
      );
    });

    it('leaves the logs out when the lines leave them too little room', () => {
      const many = Array.from({ length: 60 }, (_, i) => ({
        name: `job-${i}`,
        url: `https://ci.example/jobs/${i}`,
        conclusion: 'failed',
      }));
      const output = targetCiOutput(many, new Map([['job-0', 'boom']]), asIs);
      expect(output).toBe(targetCiOutput(many, new Map(), asIs));
      expect(output).toHaveLength(TARGET_BROKEN_TAIL_MAX);
      expect(output).not.toContain('boom');
      expect(output).not.toContain('\n\n');
      // Room left, but less than a log is worth: the lines alone, one under the other.
      const tight = targetCiOutput(
        many.slice(0, 2),
        new Map([['job-0', numbered('x')]]),
        asIs,
        100,
      );
      expect(tight).toBe(
        'job-0: failed https://ci.example/jobs/0\njob-1: failed https://ci.example/jobs/1',
      );
    });
  });

  describe('targetBrokenToRecord', () => {
    const found = {
      repo: 'acme/app',
      commit: 'c0ffee',
      phase: 'verify' as const,
      command: 'npm test',
      outputTail: 'FAIL',
    };

    it('records what was found while the repo is ok, repeated while broken by another command', () => {
      expect(targetBrokenToRecord([], found)).toEqual(found);
      expect(targetBrokenToRecord([broken({ command: 'npm ci' })], found)).toEqual({
        ...found,
        repeated: true,
      });
      expect(targetBrokenToRecord([broken({ commit: 'beef01' })], found)).toBeNull();
    });

    it('records a command found failing again on the same commit after a fix', () => {
      // Only phase ci is recorded once per commit: a command is rechecked on purpose.
      const events = [broken({}), fixed({})];
      expect(targetBrokenToRecord(events, found)).toEqual(found);
      const ci = { ...found, phase: 'ci' as const, command: 'lint' };
      const ciEvents = [broken({ phase: 'ci', command: 'lint' }), fixed({})];
      expect(targetBrokenToRecord(ciEvents, ci)).toBeNull();
    });

    it("keeps phase ci's platform and checks, repeated or not, and adds none to a command", () => {
      const checks = [{ name: 'lint', url: 'https://ci.example/1', conclusion: 'FAILURE' }];
      const ci = { ...found, phase: 'ci' as const, command: 'lint', platform: 'github' as const };
      expect(targetBrokenToRecord([], { ...ci, checks })).toEqual({ ...ci, checks });
      const other = broken({ phase: 'ci', command: 'e2e', commit: 'beef01' });
      expect(targetBrokenToRecord([other], { ...ci, checks })).toEqual({
        ...ci,
        checks,
        repeated: true,
      });
      expect(Object.keys(targetBrokenToRecord([], found) ?? {})).toEqual(Object.keys(found));
    });

    it('records no phase ci while the repo is broken by a setup or verify command', () => {
      const ci = { ...found, phase: 'ci' as const, commit: 'dead02', command: 'lint' };
      expect(targetBrokenToRecord([broken({})], ci)).toBeNull();
      expect(targetBrokenToRecord([broken({ phase: 'setup', command: 'npm ci' })], ci)).toBeNull();
      // A command found failing still is recorded, repeated, while broken in phase ci.
      const red = broken({ phase: 'ci', command: 'e2e', commit: 'beef01' });
      expect(targetBrokenToRecord([red], found)).toEqual({ ...found, repeated: true });
      // Once it is fixed, the red CI is recorded, a time broken of its own.
      expect(targetBrokenToRecord([broken({}), fixed({})], ci)).toEqual(ci);
    });
  });
});

describe('ciCheckLink', () => {
  it('gives web links only', () => {
    expect(ciCheckLink('https://github.com/me/demo/runs/1')).toBe(
      'https://github.com/me/demo/runs/1',
    );
    expect(ciCheckLink('http://jenkins.local:8080/job/1/')).toBe(
      'http://jenkins.local:8080/job/1/',
    );
    for (const url of [null, '', 'javascript:alert(1)', 'data:text/html,x', 'not a url']) {
      expect(ciCheckLink(url), String(url)).toBeNull();
    }
  });
});

describe('requirementSource', () => {
  const source = (
    github: string[] | null,
    backlog: string[] | null,
    name: string,
    gitlab: string[] | null = null,
  ) => {
    const repos = (names: string[] | null) =>
      names ? ({ repos: Object.fromEntries(names.map((n) => [n, {}])) } as never) : undefined;
    return requirementSource(
      { github: repos(github), gitlab: repos(gitlab), backlog: repos(backlog) },
      name,
    );
  };

  it('tells GitHub issues from the local backlog, GitHub keeping a repo in both', () => {
    expect(source(['a'], ['b'], 'a')).toBe('github');
    expect(source(['a'], ['b'], 'b')).toBe('backlog');
    expect(source(null, ['b'], 'b')).toBe('backlog');
    // In both: a configuration error that disables only the backlog entry.
    expect(source(['a'], ['a'], 'a')).toBe('github');
    expect(source(['a'], ['b'], 'c')).toBeNull();
    expect(source(null, null, 'a')).toBeNull();
    // Names of the object's prototype are no repos.
    expect(source([], [], 'constructor')).toBeNull();
  });

  it('tells GitLab issues apart, in the order github, gitlab, backlog', () => {
    expect(source(['a'], ['b'], 'g', ['g'])).toBe('gitlab');
    expect(source(null, null, 'g', ['g'])).toBe('gitlab');
    expect(source(['a'], ['b'], 'b', ['g'])).toBe('backlog');
    // In more than one: the first keeps it, the later entries are configuration errors.
    expect(source(['a'], null, 'a', ['a'])).toBe('github');
    expect(source(['a'], ['a'], 'a', ['a'])).toBe('github');
    expect(source(null, ['g'], 'g', ['g'])).toBe('gitlab');
    expect(source([], [], 'constructor', [])).toBeNull();
  });

  it('tells Gitea issues apart, in the order github, gitlab, gitea, backlog', () => {
    const repos = (...names: string[]) =>
      ({ repos: Object.fromEntries(names.map((n) => [n, {}])) }) as never;
    const master = {
      github: repos('hub', 'all'),
      gitlab: repos('lab', 'all', 'labtea'),
      gitea: repos('tea', 'all', 'labtea', 'tealocal'),
      backlog: repos('local', 'all', 'tealocal'),
    };
    const sources = ['hub', 'lab', 'tea', 'local', 'all', 'labtea', 'tealocal', 'x'].map((name) =>
      requirementSource(master, name),
    );
    expect(sources).toEqual([
      'github',
      'gitlab',
      'gitea',
      'backlog',
      'github',
      'gitlab',
      'gitea',
      null,
    ]);
    expect(requirementSource({ gitea: repos('tea') }, 'tea')).toBe('gitea');
    expect(requirementSource({ gitea: repos('tea') }, 'constructor')).toBeNull();
  });

  it("keys each source's entry problems the way loading records them", () => {
    expect(sourceConfigKey('github', 'app')).toBe(githubConfigKey('app'));
    expect(sourceConfigKey('gitlab', 'app')).toBe(gitlabConfigKey('app'));
    expect(sourceConfigKey('gitea', 'app')).toBe(giteaConfigKey('app'));
    expect(sourceConfigKey('backlog', 'app')).toBe(backlogConfigKey('app'));
    expect(sourceConfigKey('backlog', 'app')).toBe('config.yaml#backlog.repos.app');
    expect(giteaConfigKey('app')).toBe('config.yaml#gitea.repos.app');
  });
});

describe('runPlatform', () => {
  const issue = (platform?: 'gitlab' | 'gitea') => ({
    repo: 'acme/app',
    number: 1,
    url: 'https://example.com/acme/app/issues/1',
    auto: false,
    ...(platform ? { platform } : {}),
  });

  it("goes with the issue's code host, GitHub's when the issue names none", () => {
    expect(runPlatform({ issue: issue() }, 'gitea')).toBe('github');
    expect(runPlatform({ issue: issue('gitlab') }, null)).toBe('gitlab');
    expect(runPlatform({ issue: issue('gitea') }, null)).toBe('gitea');
    expect(runPlatform({ issue: issue('gitea') }, 'github')).toBe('gitea');
  });

  it("goes with the repo's source for a Run of no issue", () => {
    expect(runPlatform({ issue: null }, 'gitea')).toBe('gitea');
    expect(runPlatform({ issue: null }, 'gitlab')).toBe('gitlab');
    expect(runPlatform({ issue: null }, 'github')).toBe('github');
    expect(runPlatform({ issue: null }, 'backlog')).toBe('github');
    expect(runPlatform({ issue: null }, null)).toBe('github');
  });
});

describe('changeRequestTerms', () => {
  it("names Gitea's pull requests as GitHub's are named, under Gitea", () => {
    const gitea = changeRequestTerms('gitea');
    expect({ ...gitea, number: gitea.number(12) }).toEqual({
      host: 'Gitea',
      short: 'PR',
      long: 'pull request',
      longCapital: 'Pull request',
      deliver: 'pr',
      number: '#12',
    });
    expect(changeRequestTerms('github').host).toBe('GitHub');
    expect(changeRequestTerms(undefined).host).toBe('GitHub');
    expect(changeRequestTerms('gitlab').number(12)).toBe('!12');
  });
});

describe('deliversByPr', () => {
  const github = {
    repos: {
      pr: { deliver: 'pr' },
      push: { deliver: 'push' },
      both: { deliver: 'pr' },
      hub: { deliver: 'push' },
    },
  } as never;
  const gitlab = {
    repos: {
      lab: { deliver: 'push' },
      mr: { deliver: 'mr' },
      both: { deliver: 'push' },
      hub: { deliver: 'mr' },
    },
  } as never;

  it('is true for a repo of github.repos set to deliver: pr', () => {
    expect(deliversByPr({ github, gitlab }, 'pr')).toBe(true);
    expect(deliversByPr({ github, gitlab }, 'push')).toBe(false);
    expect(deliversByPr({ github, gitlab }, 'nope')).toBe(false);
    expect(deliversByPr({ github, gitlab }, 'constructor')).toBe(false);
    expect(deliversByPr({}, 'pr')).toBe(false);
  });

  it('is true for a repo of gitlab.repos set to deliver: mr', () => {
    expect(deliversByPr({ github, gitlab }, 'mr')).toBe(true);
    expect(deliversByPr({ github, gitlab }, 'lab')).toBe(false);
    expect(deliversByPr({ gitlab }, 'mr')).toBe(true);
    expect(deliversByPr({ github }, 'mr')).toBe(false);
  });

  it('goes by the settings of the source that keeps the repo', () => {
    // GitHub keeps a repo GitLab names too, whichever way either delivers.
    expect(deliversByPr({ github, gitlab }, 'both')).toBe(true);
    expect(deliversByPr({ github, gitlab }, 'hub')).toBe(false);
    // A backlog repo has no code host, whatever a name it shares says elsewhere.
    const backlog = { repos: { app: {} } } as never;
    expect(deliversByPr({ github, backlog }, 'app')).toBe(false);
    expect(deliversByPr({ backlog }, 'app')).toBe(false);
  });

  it('tells a repo that delivers through a pull request or merge request by its settings', () => {
    expect(repoDeliversByPr({ deliver: 'pr' })).toBe(true);
    expect(repoDeliversByPr({ deliver: 'mr' })).toBe(true);
    expect(repoDeliversByPr({ deliver: 'push' })).toBe(false);
  });

  it('goes by gitea.repos for a repo of Gitea, by push or pull request', () => {
    const gitea = {
      repos: { tea: { deliver: 'push' }, pr: { deliver: 'pr' }, hub: { deliver: 'pr' } },
    } as never;
    expect(deliversByPr({ gitea }, 'tea')).toBe(false);
    expect(deliversByPr({ github, gitea }, 'tea')).toBe(false);
    expect(deliversByPr({ gitea }, 'pr')).toBe(true);
    // GitHub keeps a name Gitea shares, and delivers it by push.
    expect(deliversByPr({ github, gitea }, 'hub')).toBe(false);
    expect(deliversByPr({ gitea }, 'nope')).toBe(false);
  });
});

describe('sourcePollMinutes', () => {
  it("polls by the poll_minutes of the source the repo's requirements come from", () => {
    const master = {
      github: { poll_minutes: 1, repos: { hub: {}, all: {} } },
      gitlab: { poll_minutes: 2, repos: { lab: {}, all: {} } },
      gitea: { poll_minutes: 4, repos: { tea: {}, all: {}, both: {} } },
      backlog: { poll_minutes: 3, repos: { local: {}, all: {}, both: {} } },
    } as never;
    const minutes = ['hub', 'lab', 'tea', 'local', 'all', 'both', 'none', 'constructor'].map(
      (name) => sourcePollMinutes(master, name),
    );
    // A repo in more than one source is the first's; one in none waits the default.
    expect(minutes).toEqual([1, 2, 4, 3, 1, 4, 5, 5]);
    expect(sourcePollMinutes({}, 'hub')).toBe(5);
  });
});

describe('containerImageProblem', () => {
  it('takes the image names docker takes: tags, registries, ports and digests', () => {
    for (const image of [
      'node',
      'node:24',
      'node:24-bookworm-slim',
      'library/python:3.13',
      'ghcr.io/org/team/tool:1.2.3',
      'registry.local:5000/app:latest',
      `alpine@sha256:${'a'.repeat(64)}`,
      'x'.repeat(MAX_CONTAINER_IMAGE_LENGTH),
    ]) {
      expect(containerImageProblem(image), image).toBeNull();
    }
  });

  it('says why a name cannot be an image: empty, split, an option, or too long', () => {
    expect(containerImageProblem('')).toBe('镜像名不能为空');
    for (const image of [
      'node 24',
      ' node',
      'node\t',
      'node:24\nrm -rf /',
      'a\u0000b',
      'a\u007f',
    ]) {
      expect(containerImageProblem(image), JSON.stringify(image)).toContain(
        '不能包含空白或控制字符',
      );
    }
    // Unicode spaces split a name as much as ASCII ones do.
    expect(containerImageProblem('node 24')).toContain('不能包含空白或控制字符');
    expect(containerImageProblem('node　')).toContain('不能包含空白或控制字符');
    for (const image of ['-v', '--privileged', '-node:24']) {
      expect(containerImageProblem(image), image).toContain('不能以 - 开头');
    }
    expect(containerImageProblem('x'.repeat(MAX_CONTAINER_IMAGE_LENGTH + 1))).toBe(
      `镜像名太长：最多 ${MAX_CONTAINER_IMAGE_LENGTH} 个字符`,
    );
    // The name is shown, quoted, so that a stray character can be seen.
    expect(containerImageProblem('node 24')).toContain('"node 24"');
  });

  it('says it in English, with no Chinese left', () => {
    setLang('en');
    const problems = [
      containerImageProblem(''),
      containerImageProblem('node 24'),
      containerImageProblem('--privileged'),
      containerImageProblem('x'.repeat(MAX_CONTAINER_IMAGE_LENGTH + 1)),
    ];
    expect(problems).toEqual([
      'The image name is empty',
      'The image name "node 24" may not contain whitespace or control characters',
      'The image name "--privileged" may not start with -: docker would take it for an option',
      `The image name is too long: at most ${MAX_CONTAINER_IMAGE_LENGTH} characters`,
    ]);
    for (const problem of problems) expect(problem).not.toMatch(/[一-鿿]/);
  });
});

describe('gitRemoteNameProblem', () => {
  it('takes the usual remote names: letters, digits, . _ - inside', () => {
    for (const name of [
      'origin',
      'upstream',
      'my-fork',
      'gitea_2',
      'backup.lan',
      'a.b-c_d',
      'Origin9',
      'x'.repeat(MAX_GIT_REMOTE_NAME_LENGTH),
    ]) {
      expect(gitRemoteNameProblem(name), name).toBeNull();
    }
  });

  it('says why a name cannot be a remote: empty, odd characters, a leading - or ., .., .lock, too long', () => {
    expect(gitRemoteNameProblem('')).toBe('远端名不能为空');
    for (const name of [
      'a/b',
      'origin/',
      'a b',
      ' origin',
      'a:b',
      'a\\b',
      'ori~gin',
      'a\nb',
      '源',
    ]) {
      expect(gitRemoteNameProblem(name), JSON.stringify(name)).toContain(
        '只能包含英文字母、数字和 . _ -',
      );
    }
    for (const name of ['-v', '--upload-pack', '.hidden', '.']) {
      expect(gitRemoteNameProblem(name), name).toContain('不能以 - 或 . 开头');
    }
    expect(gitRemoteNameProblem('a..b')).toContain('不能包含 ..');
    expect(gitRemoteNameProblem('origin.lock')).toContain('不能以 .lock 结尾');
    expect(gitRemoteNameProblem('x'.repeat(MAX_GIT_REMOTE_NAME_LENGTH + 1))).toBe(
      `远端名太长：最多 ${MAX_GIT_REMOTE_NAME_LENGTH} 个字符`,
    );
    // The name is shown, quoted, so that a stray character can be seen.
    expect(gitRemoteNameProblem('a b')).toContain('"a b"');
  });

  it('says it in English, with no Chinese left', () => {
    setLang('en');
    const problems = [
      gitRemoteNameProblem(''),
      gitRemoteNameProblem('a/b'),
      gitRemoteNameProblem('-v'),
      gitRemoteNameProblem('a..b'),
      gitRemoteNameProblem('origin.lock'),
      gitRemoteNameProblem('x'.repeat(MAX_GIT_REMOTE_NAME_LENGTH + 1)),
    ];
    expect(problems).toEqual([
      'The remote name is empty',
      '"a/b" is not a valid remote name: it may only contain letters, digits, ., _ and -',
      '"-v" is not a valid remote name: it may not start with - or .',
      '"a..b" is not a valid remote name: it may not contain ..',
      '"origin.lock" is not a valid remote name: it may not end in .lock',
      `The remote name is too long: at most ${MAX_GIT_REMOTE_NAME_LENGTH} characters`,
    ]);
    for (const problem of problems) expect(problem).not.toMatch(/[一-鿿]/);
  });
});

describe('scoutFailureStreak', () => {
  const scouts = (...statuses: Scout['status'][]) => statuses.map((status) => ({ status }));

  it('is 0 without scouts, or when the newest that ended completed', () => {
    expect(scoutFailureStreak([])).toBe(0);
    expect(scoutFailureStreak(scouts('completed', 'failed', 'failed'))).toBe(0);
    expect(scoutFailureStreak(scouts('running', 'completed', 'failed'))).toBe(0);
  });

  it('counts failures in a row from the newest, up to a completed scout', () => {
    expect(scoutFailureStreak(scouts('failed'))).toBe(1);
    expect(scoutFailureStreak(scouts('failed', 'failed', 'failed'))).toBe(3);
    expect(scoutFailureStreak(scouts('failed', 'failed', 'completed', 'failed'))).toBe(2);
  });

  it('skips scouts still running, cut short by the Master, or that hit a limit', () => {
    const mixed = scouts(
      'running',
      'failed',
      'rate_limited',
      'interrupted',
      'failed',
      'rate_limited',
      'failed',
      'completed',
      'failed',
    );
    expect(scoutFailureStreak(mixed)).toBe(3);
    expect(scoutFailureStreak(scouts('rate_limited', 'interrupted', 'running'))).toBe(0);
  });

  it('skips scouts whose agent could not reach its API, however many', () => {
    const outage = Array.from({ length: 7 }, () => 'unreachable' as const);
    expect(scoutFailureStreak(scouts(...outage))).toBe(0);
    expect(scoutFailureStreak(scouts(...outage, 'completed', 'failed'))).toBe(0);
    expect(scoutFailureStreak(scouts('failed', ...outage, 'failed', 'completed'))).toBe(2);
  });
});

describe('scoutWaitKind', () => {
  it('names what a scout that ended so waits for; none for the other statuses', () => {
    expect(scoutWaitKind('rate_limited')).toBe('rate_limited');
    expect(scoutWaitKind('unreachable')).toBe('unreachable');
    for (const status of ['running', 'completed', 'failed', 'interrupted'] as const) {
      expect(scoutWaitKind(status), status).toBeNull();
    }
  });
});

describe('scoutLimitWait', () => {
  const at = (min: number) => new Date(Date.UTC(2026, 10, 20, 0, min)).toISOString();
  /** A scout that started at minute `min` and ran a minute. */
  const scout = (min: number, status: Scout['status']) => ({
    status,
    startedAt: at(min),
    endedAt: status === 'running' ? null : at(min + 1),
  });
  const limitedInARow = (n: number) =>
    Array.from({ length: n }, (_, i) => scout(1000 - i * 100, 'rate_limited'));

  it('waits only while the newest scout that ended hit a limit', () => {
    expect(scoutLimitWait([])).toBeNull();
    expect(scoutLimitWait([scout(10, 'completed')])).toBeNull();
    expect(scoutLimitWait([scout(20, 'failed'), scout(10, 'rate_limited')])).toBeNull();
    // A reset time left over from an older limit does not hold a scout that ended otherwise.
    const after = [scout(20, 'completed'), scout(10, 'rate_limited')];
    expect(scoutLimitWait(after, Date.parse(at(300)))).toBeNull();
  });

  it('waits until the reset time the CLI gave, plus a minute', () => {
    const scouts = [scout(10, 'rate_limited'), scout(0, 'rate_limited')];
    expect(scoutLimitWait(scouts, Date.parse(at(200)))).toEqual({
      kind: 'rate_limited',
      count: 2,
      until: at(201),
    });
    // A reset time already past when the scout ended: as without one.
    expect(scoutLimitWait(scouts, Date.parse(at(5)))).toEqual({
      kind: 'rate_limited',
      count: 2,
      until: at(11 + 10),
    });
  });

  it('without a reset time waits 5, 10, 20, 40 minutes, then hourly, over the limits in a row', () => {
    const waits = [1, 2, 3, 4, 5, 6].map((n) => scoutLimitWait(limitedInARow(n)));
    expect(waits.map((w) => w?.kind)).toEqual(Array(6).fill('rate_limited'));
    expect(waits.map((w) => w?.count)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(waits.map((w) => w?.until)).toEqual([5, 10, 20, 40, 60, 60].map((m) => at(1001 + m)));
    // The same rule as a Run whose agent hit a limit.
    expect(waits.map((w) => Date.parse(w?.until ?? '') - Date.parse(at(1001)))).toEqual(
      [1, 2, 3, 4, 5, 6].map((n) => rateLimitDelayMs(RATE_LIMIT_WAIT, 0, undefined, n)),
    );
  });

  it('skips scouts the Master cut short or still running, and stops counting at any other', () => {
    const scouts = [
      scout(50, 'running'),
      scout(40, 'interrupted'),
      scout(30, 'rate_limited'),
      scout(20, 'interrupted'),
      scout(15, 'rate_limited'),
      scout(10, 'failed'),
      scout(5, 'rate_limited'),
    ];
    expect(scoutLimitWait(scouts)).toEqual({
      kind: 'rate_limited',
      count: 2,
      until: at(31 + 10),
    });
    expect(scoutLimitWait([scout(10, 'interrupted')])).toBeNull();
  });

  it('counts from the start of a scout that has no end', () => {
    const scouts = [{ ...scout(10, 'rate_limited'), endedAt: null }];
    expect(scoutLimitWait(scouts)).toEqual({ kind: 'rate_limited', count: 1, until: at(15) });
  });

  it('scoutWaitingSince: the end of the first scout of the row the wait counts', () => {
    expect(scoutWaitingSince([])).toBeNull();
    expect(scoutWaitingSince([scout(20, 'completed'), scout(10, 'rate_limited')])).toBeNull();
    expect(scoutWaitingSince([scout(10, 'rate_limited')])).toBe(Date.parse(at(11)));
    const scouts = [
      scout(50, 'running'),
      scout(40, 'interrupted'),
      scout(30, 'rate_limited'),
      scout(20, 'interrupted'),
      scout(15, 'rate_limited'),
      scout(10, 'failed'),
      scout(5, 'rate_limited'),
    ];
    expect(scoutWaitingSince(scouts)).toBe(Date.parse(at(16)));
    // A wait for the API counts its own row.
    expect(
      scoutWaitingSince([
        scout(30, 'unreachable'),
        scout(20, 'unreachable'),
        scout(10, 'rate_limited'),
      ]),
    ).toBe(Date.parse(at(21)));
  });

  it('limitedScout: the newest scout that waits for its agent, which the wait counts from', () => {
    const newest = { ...scout(30, 'rate_limited'), id: 'newest' };
    const scouts = [scout(50, 'running'), scout(40, 'interrupted'), newest, scout(10, 'failed')];
    expect(limitedScout(scouts)).toBe(newest);
    expect(limitedScout([scout(20, 'failed'), scout(10, 'rate_limited')])).toBeUndefined();
    expect(limitedScout([scout(10, 'interrupted')])).toBeUndefined();
    expect(limitedScout([])).toBeUndefined();
    const unreachable = { ...scout(30, 'unreachable'), id: 'unreachable' };
    expect(limitedScout([scout(40, 'interrupted'), unreachable, newest])).toBe(unreachable);
    expect(limitedScout([scout(20, 'completed'), unreachable])).toBeUndefined();
  });

  describe('when the agent could not reach its API', () => {
    const unreachableInARow = (n: number) =>
      Array.from({ length: n }, (_, i) => scout(1000 - i * 100, 'unreachable'));

    it('waits 1, 2, 4, 8 minutes, then every 15, over the scouts in a row', () => {
      const waits = [1, 2, 3, 4, 5, 6, 40].map((n) => scoutLimitWait(unreachableInARow(n)));
      expect(waits.map((w) => w?.kind)).toEqual(Array(7).fill('unreachable'));
      expect(waits.map((w) => w?.count)).toEqual([1, 2, 3, 4, 5, 6, 40]);
      expect(waits.map((w) => w?.until)).toEqual([1, 2, 4, 8, 15, 15, 15].map((m) => at(1001 + m)));
      // The same backoff as a Run whose agent could not reach its API.
      expect(waits.map((w) => Date.parse(w?.until ?? '') - Date.parse(at(1001)))).toEqual(
        [1, 2, 3, 4, 5, 6, 40].map((n) => backoffMs(UNREACHABLE_WAIT, n)),
      );
    });

    it('takes no reset time, and goes by the backoff it is given', () => {
      const scouts = unreachableInARow(2);
      expect(scoutLimitWait(scouts, Date.parse(at(1300)))).toEqual({
        kind: 'unreachable',
        count: 2,
        until: at(1001 + 2),
      });
      const wait = { firstMs: 1000, maxMs: 1000 };
      expect(scoutLimitWait(scouts, undefined, RATE_LIMIT_WAIT, wait)?.until).toBe(
        new Date(Date.parse(at(1001)) + 1000).toISOString(),
      );
    });

    it('counts only the scouts in a row that could not reach it, skipping those cut short', () => {
      const scouts = [
        scout(50, 'running'),
        scout(40, 'unreachable'),
        scout(30, 'interrupted'),
        scout(20, 'unreachable'),
        scout(15, 'rate_limited'),
        scout(10, 'unreachable'),
      ];
      expect(scoutLimitWait(scouts)).toEqual({ kind: 'unreachable', count: 2, until: at(41 + 2) });
      // A limit after an outage waits for the quota, counting only the limits.
      const limited = [scout(60, 'rate_limited'), ...scouts];
      expect(scoutLimitWait(limited)).toEqual({
        kind: 'rate_limited',
        count: 1,
        until: at(61 + 5),
      });
      // A scout that ended otherwise ends the wait.
      expect(scoutLimitWait([scout(60, 'failed'), ...scouts])).toBeNull();
      expect(scoutLimitWait([scout(60, 'completed'), ...scouts])).toBeNull();
    });
  });
});

describe("the scout's fallback agents", () => {
  const at = (min: number) => Date.UTC(2026, 10, 20, 0, min);
  const iso = (min: number) => new Date(at(min)).toISOString();
  /** Every agent usable and with its quota, but those of `limits` (agent → quota back at minute). */
  const states =
    (limits: Record<string, number> = {}, unusable: string[] = []) =>
    (id: string): ScoutAgentState => ({
      usable: !unusable.includes(id),
      quotaUntil: limits[id] === undefined ? null : at(limits[id]),
    });
  const scout = { agent: 'a', fallback_agents: ['b', 'c'] };

  it('takes the agent, then the fallback agents in order, each once', () => {
    expect(scoutAgentOrder(scout)).toEqual(['a', 'b', 'c']);
    expect(scoutAgentOrder({ agent: 'a', fallback_agents: [] })).toEqual(['a']);
    expect(scoutAgentOrder({ agent: 'a', fallback_agents: ['b', 'a', 'b'] })).toEqual(['a', 'b']);
  });

  it('chooses the first usable agent with its quota, telling those passed over for theirs', () => {
    expect(scoutAgentChoice(scout, states())).toEqual({
      agentId: 'a',
      outOfQuota: [],
      until: null,
    });
    expect(scoutAgentChoice(scout, states({ a: 300 }))).toEqual({
      agentId: 'b',
      outOfQuota: ['a'],
      until: null,
    });
    // An agent that cannot scout is passed over without being told.
    expect(scoutAgentChoice(scout, states({ a: 300 }, ['b']))).toEqual({
      agentId: 'c',
      outOfQuota: ['a'],
      until: null,
    });
    // The agents a scout already ran with that hit a limit count as out of quota.
    expect(scoutAgentChoice(scout, states(), ['a'])).toEqual({
      agentId: 'b',
      outOfQuota: ['a'],
      until: null,
    });
    expect(scoutAgentChoice(scout, states({ b: 90 }), ['a'])).toEqual({
      agentId: 'c',
      outOfQuota: ['a', 'b'],
      until: null,
    });
  });

  it('chooses none once every one is out of quota, telling when the first is back', () => {
    expect(scoutAgentChoice(scout, states({ a: 300, b: 120, c: 200 }))).toEqual({
      agentId: null,
      outOfQuota: ['a', 'b', 'c'],
      until: at(120),
    });
    // A tried agent whose limit says no time counts all the same, with no time of its own.
    expect(scoutAgentChoice(scout, states({ b: 120, c: 200 }), ['a'])).toEqual({
      agentId: null,
      outOfQuota: ['a', 'b', 'c'],
      until: at(120),
    });
    expect(scoutAgentChoice(scout, states({}, ['a', 'b', 'c']))).toEqual({
      agentId: null,
      outOfQuota: [],
      until: null,
    });
    // Without fallback agents, once its agent hit a limit there is nothing to switch to.
    expect(scoutAgentChoice({ agent: 'a', fallback_agents: [] }, states(), ['a'])).toEqual({
      agentId: null,
      outOfQuota: ['a'],
      until: null,
    });
  });

  it('starts a scout with its agent unless a fallback agent takes over from it', () => {
    // Without fallback agents: its agent, out of quota or not, as ever.
    expect(scoutStartAgent({ agent: 'a', fallback_agents: [] }, states({ a: 300 }))).toEqual({
      agentId: 'a',
      fallbackFrom: [],
    });
    expect(scoutStartAgent(scout, states())).toEqual({ agentId: 'a', fallbackFrom: [] });
    expect(scoutStartAgent(scout, states({ a: 300, b: 100 }))).toEqual({
      agentId: 'c',
      fallbackFrom: ['a', 'b'],
    });
    // Every one out of quota: its agent all the same.
    expect(scoutStartAgent(scout, states({ a: 300, b: 100, c: 200 }))).toEqual({
      agentId: 'a',
      fallbackFrom: [],
    });
  });

  describe('scoutAgentsWait', () => {
    /** A scout of `agentId` that started at minute `min` and ran a minute. */
    const record = (min: number, status: Scout['status'], agentId = 'a') => ({
      agentId,
      status,
      startedAt: iso(min),
      endedAt: iso(min + 1),
    });
    // a hit its limit first, then b took over and hit its own: b's is the newest.
    const chain = [record(11, 'rate_limited', 'b'), record(10, 'rate_limited')];

    it('waits as before without fallback agents', () => {
      const alone = { agent: 'a', fallback_agents: [] };
      expect(scoutAgentsWait(chain, alone, states({ a: 30 }), at(200))).toEqual(
        scoutLimitWait(chain, at(200)),
      );
      expect(scoutAgentsWait(chain, alone, states({ a: 30 }))).toEqual({
        kind: 'rate_limited',
        count: 2,
        until: iso(12 + 10),
      });
      expect(scoutAgentsWait([record(10, 'completed')], alone, states({ a: 30 }))).toBeNull();
    });

    it('waits for the first of the agents to come back, not for the newest scout', () => {
      // a's quota is back at minute 60, b's (the newest scout's) at 180.
      expect(scoutAgentsWait(chain, scout, states({ a: 60, b: 180, c: 120 }), at(180))).toEqual({
        kind: 'rate_limited',
        count: 2,
        until: iso(60),
        agents: ['a', 'b', 'c'],
      });
    });

    it('does not wait while one of them has its quota', () => {
      expect(scoutAgentsWait(chain, scout, states({ a: 60, b: 180 }), at(180))).toBeNull();
      expect(scoutAgentsWait(chain, scout, states({ a: 60, b: 180 }, ['c']), at(180))).toEqual({
        kind: 'rate_limited',
        count: 2,
        until: iso(60),
        agents: ['a', 'b'],
      });
    });

    it('waits for an unreachable API as before: a fallback agent is for a quota', () => {
      const outage = [record(12, 'unreachable'), ...chain];
      expect(scoutAgentsWait(outage, scout, states())).toEqual(scoutLimitWait(outage));
      expect(scoutAgentsWait(outage, scout, states())).toMatchObject({ kind: 'unreachable' });
    });

    it("waits for the newest scout's own limit when no agent tells when it is back", () => {
      const none = states({}, ['a', 'b', 'c']);
      expect(scoutAgentsWait(chain, scout, none, at(180))).toEqual(
        scoutLimitWait(chain.slice(0, 1), at(180)),
      );
      expect(scoutAgentsWait(chain, scout, none, at(180))?.until).toBe(
        scoutLimitWait(chain, at(180))?.until,
      );
      // Without a reset time, only its own agent's scouts in the row count toward the backoff:
      // a's limit before it in the chain does not make b's wait longer.
      expect(scoutAgentsWait(chain, scout, none)).toEqual({
        kind: 'rate_limited',
        count: 1,
        until: iso(12 + 5),
      });
      // b's own limits in the row count, those of other agents between them passed over; a scout
      // that ended otherwise ends the row.
      const again = [...chain, record(9, 'rate_limited', 'b'), record(8, 'completed', 'b')];
      expect(scoutAgentsWait(again, scout, none)).toEqual({
        kind: 'rate_limited',
        count: 2,
        until: iso(12 + 10),
      });
      expect(scoutLimitWait(again)).toMatchObject({ count: 3 });
    });
  });
});

describe('UNREACHABLE_WAIT', () => {
  it('waits 1, 2, 4, 8 minutes, then every 15, without end', () => {
    expect([1, 2, 3, 4, 5, 6, 100].map((n) => backoffMs(UNREACHABLE_WAIT, n))).toEqual([
      60_000, 120_000, 240_000, 480_000, 900_000, 900_000, 900_000,
    ]);
  });
});

describe('outcomesInARow', () => {
  const at = (minute: number) => `2026-11-20T10:${String(minute).padStart(2, '0')}:00.000Z`;
  const attempt = (outcome: Attempt['outcome'], minute: number) => ({
    outcome,
    startedAt: at(minute),
  });

  it('counts the latest attempts in a row that ended the same, and when the first started', () => {
    const attempts = [
      attempt('unreachable', 0),
      attempt('passed', 1),
      attempt('unreachable', 2),
      attempt('unreachable', 3),
      attempt('unreachable', 5),
    ];
    expect(outcomesInARow(attempts, 'unreachable')).toEqual({ count: 3, since: at(2) });
    expect(outcomesInARow(attempts, 'rate_limited')).toEqual({ count: 0, since: null });
  });

  it('another outcome, a stopped attempt or a limit ends the series', () => {
    expect(
      outcomesInARow(
        [attempt('unreachable', 0), attempt('rate_limited', 1), attempt('unreachable', 2)],
        'unreachable',
      ),
    ).toEqual({ count: 1, since: at(2) });
    expect(
      outcomesInARow(
        [attempt('rate_limited', 0), attempt(null, 1), attempt('rate_limited', 2)],
        'rate_limited',
      ),
    ).toEqual({ count: 1, since: at(2) });
    expect(outcomesInARow([], 'unreachable')).toEqual({ count: 0, since: null });
  });
});

describe('agent outages', () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 2, 13, minute)).toISOString();
  const BLOCKED =
    "API Error: Request blocked before it reached Anthropic's API (HTTP 403) · the network this request came from isn't allowed";
  /** An attempt that ended at `minute`, having started a minute before. */
  const attempt = (
    status: Attempt['status'],
    outcome: Attempt['outcome'],
    minute: number,
    error: string | null = null,
  ) => ({ status, outcome, error, startedAt: at(minute - 1), endedAt: at(minute) });
  const unreachable = (minute: number, error: string | null = BLOCKED) =>
    attempt('failed', 'unreachable', minute, error);
  const scout = (status: Scout['status'], minute: number, error: string | null = null) => ({
    status,
    error,
    startedAt: at(minute - 1),
    endedAt: at(minute),
  });
  const event = (type: string, minute: number) => ({ type, ts: at(minute) });

  it('reads what attempts and scouts say of the API', () => {
    expect(attemptApiContact({ status: 'failed', outcome: 'unreachable' })).toBe('unreachable');
    // Ran to the end, whatever came of it: the API answered.
    for (const outcome of ['passed', 'rework', 'agent_error', null] as const) {
      expect(attemptApiContact({ status: 'completed', outcome })).toBe('answered');
    }
    // A limit is an answer of the API.
    expect(attemptApiContact({ status: 'failed', outcome: 'rate_limited' })).toBe('answered');
    // Neither: stopped, interrupted, timed out, any other error, still running.
    for (const status of ['stopped', 'interrupted', 'timeout', 'running'] as const) {
      expect(attemptApiContact({ status, outcome: null })).toBeNull();
    }
    expect(attemptApiContact({ status: 'failed', outcome: 'agent_error' })).toBeNull();
    expect(attemptApiContact({ status: 'timeout', outcome: 'agent_error' })).toBeNull();

    expect(scoutApiContact({ status: 'unreachable' })).toBe('unreachable');
    expect(scoutApiContact({ status: 'completed' })).toBe('answered');
    expect(scoutApiContact({ status: 'rate_limited' })).toBe('answered');
    for (const status of ['failed', 'interrupted', 'running'] as const) {
      expect(scoutApiContact({ status })).toBeNull();
    }
  });

  it('has none for an agent that always reached its API', () => {
    expect(agentOutage([], [], [])).toBeNull();
    expect(
      agentOutage(
        [attempt('completed', 'passed', 1), attempt('failed', 'agent_error', 2)],
        [scout('completed', 3)],
        [],
      ),
    ).toBeNull();
  });

  it('begins with the first that could not reach the API, the latest error kept', () => {
    const outage = agentOutage(
      [
        attempt('completed', 'passed', 0),
        unreachable(5, 'connect ECONNREFUSED 1.2.3.4:443'),
        unreachable(9),
        // Nothing said: the error of the one before stays.
        unreachable(20, null),
      ],
      [],
      [],
    );
    expect(outage).toEqual({
      since: at(5),
      lastAt: at(20),
      error: BLOCKED,
      endedAt: null,
      unreachableRecorded: false,
      reachableRecorded: false,
    });
  });

  it('is over with the first that got an answer after it, a limit included', () => {
    const attempts = [unreachable(5), unreachable(9), attempt('completed', 'rework', 40)];
    expect(agentOutage(attempts, [], [])).toMatchObject({
      since: at(5),
      lastAt: at(9),
      endedAt: at(40),
    });
    expect(
      agentOutage([unreachable(5), attempt('failed', 'rate_limited', 12)], [], []),
    ).toMatchObject({ since: at(5), endedAt: at(12) });
    // A new outage after it is the latest.
    expect(agentOutage([...attempts, unreachable(45, 'fetch failed')], [], [])).toEqual({
      since: at(45),
      lastAt: at(45),
      error: 'fetch failed',
      endedAt: null,
      unreachableRecorded: false,
      reachableRecorded: false,
    });
  });

  it('is neither begun nor ended by an attempt stopped, interrupted, timed out or failing otherwise', () => {
    const others = [
      attempt('stopped', null, 10),
      attempt('interrupted', null, 11),
      attempt('timeout', 'agent_error', 12),
      attempt('failed', 'agent_error', 13, 'boom'),
    ];
    expect(
      agentOutage(others, [scout('failed', 14, 'bad output'), scout('interrupted', 15)], []),
    ).toBeNull();
    expect(agentOutage([unreachable(5), ...others, unreachable(20)], [], [])).toMatchObject({
      since: at(5),
      lastAt: at(20),
      error: BLOCKED,
      endedAt: null,
    });
  });

  it('goes by attempts and scouts together, in the order they ended', () => {
    // The scout could not reach it first; an attempt that ended later still could not; a scout
    // got an answer last. An attempt that started first but ended last is taken at its end.
    const outage = agentOutage(
      [unreachable(9), { ...attempt('completed', 'passed', 50), startedAt: at(1) }],
      [scout('unreachable', 5, 'overloaded_error'), scout('completed', 30)],
      [],
    );
    expect(outage).toMatchObject({ since: at(5), lastAt: at(9), error: BLOCKED, endedAt: at(30) });
    // In any order given.
    expect(
      agentOutage(
        [attempt('completed', 'passed', 30), unreachable(5)],
        [scout('unreachable', 9)],
        [],
      ),
    ).toMatchObject({ since: at(5), lastAt: at(9), endedAt: at(30) });
  });

  it('tells which events were recorded for it, not for an outage before', () => {
    const attempts = [
      unreachable(0),
      unreachable(31),
      attempt('completed', 'passed', 35),
      unreachable(40),
      unreachable(55),
    ];
    // The previous outage's pair does not go with this one.
    const before = [event('agent.unreachable', 31), event('agent.reachable', 35)];
    expect(agentOutage(attempts, [], before)).toMatchObject({
      since: at(40),
      unreachableRecorded: false,
      reachableRecorded: false,
    });
    const told = [...before, event('agent.unreachable', 55)];
    expect(agentOutage(attempts, [], told)).toMatchObject({ unreachableRecorded: true });
    const over = [...attempts, attempt('completed', 'passed', 59)];
    expect(agentOutage(over, [], told)).toMatchObject({
      endedAt: at(59),
      unreachableRecorded: true,
      reachableRecorded: false,
    });
    expect(agentOutage(over, [], [...told, event('agent.reachable', 59)])).toMatchObject({
      reachableRecorded: true,
    });
  });

  it('is due agent.unreachable once it has lasted, once; agent.reachable only after that', () => {
    expect(AGENT_UNREACHABLE_NOTIFY_AFTER_MS).toBe(30 * 60_000);
    const outage = (
      attempts: ReturnType<typeof attempt>[],
      events = [] as { type: string; ts: string }[],
    ) => agentOutage(attempts, [], events);
    expect(outageEventDue(null)).toBeNull();
    // 29 minutes is a blip: nothing is due, and nothing when it is over.
    expect(outageEventDue(outage([unreachable(0), unreachable(29)]))).toBeNull();
    expect(
      outageEventDue(outage([unreachable(0), unreachable(29), attempt('completed', 'passed', 30)])),
    ).toBeNull();
    // 30 minutes from its start to the latest that could not reach the API.
    const lasting = [unreachable(0), unreachable(30)];
    expect(outageEventDue(outage(lasting))).toBe('agent.unreachable');
    expect(outageEventDue(outage(lasting, [event('agent.unreachable', 30)]))).toBeNull();
    // Shorter when asked.
    expect(outageEventDue(outage([unreachable(0)]), 0)).toBe('agent.unreachable');
    expect(outageEventDue(outage([unreachable(0), unreachable(5)]), 10 * 60_000)).toBeNull();

    const over = [...lasting, attempt('completed', 'passed', 45)];
    expect(outageEventDue(outage(over))).toBeNull();
    expect(outageEventDue(outage(over, [event('agent.unreachable', 30)]))).toBe('agent.reachable');
    expect(
      outageEventDue(outage(over, [event('agent.unreachable', 30), event('agent.reachable', 45)])),
    ).toBeNull();
  });

  it('tells whether a human was told of an outage whose end is not recorded', () => {
    expect(outageTold([])).toBe(false);
    expect(outageTold([{ type: 'agent.unreachable' }])).toBe(true);
    expect(outageTold([{ type: 'agent.unreachable' }, { type: 'agent.reachable' }])).toBe(false);
    expect(
      outageTold([
        { type: 'agent.unreachable' },
        { type: 'agent.reachable' },
        { type: 'agent.unreachable' },
      ]),
    ).toBe(true);
  });
});

describe('agentQuotaLimit', () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 2, 13, minute)).toISOString();
  const NOW = Date.parse(at(30));
  /** An attempt of `taskId` that ended at `minute`, having started a minute before. */
  const attempt = (
    taskId: string,
    status: Attempt['status'],
    outcome: Attempt['outcome'],
    minute: number,
  ) => ({ taskId, status, outcome, startedAt: at(minute - 1), endedAt: at(minute) });
  const limited = (taskId: string, minute: number) =>
    attempt(taskId, 'failed', 'rate_limited', minute);
  const completed = (taskId: string, minute: number) =>
    attempt(taskId, 'completed', 'passed', minute);
  /** The `task.rate_limited` of a limit at `minute`: its Run goes on at `retryMinute`. */
  const taskLimit = (taskId: string, minute: number, retryMinute: number) => ({
    type: 'task.rate_limited',
    ts: at(minute),
    data: {
      taskId,
      agentId: 'coder',
      retryAt: at(retryMinute),
      delayMs: (retryMinute - minute) * 60_000,
      since: at(minute - 1),
      error: 'You have hit your limit',
    },
  });
  const scout = (id: string, status: Scout['status'], minute: number) => ({
    id,
    status,
    startedAt: at(minute - 1),
    endedAt: at(minute),
  });
  /** The `scout.rate_limited` of a scout, with the CLI's reset time when given. */
  const scoutLimit = (scoutId: string, minute: number, resetMinute?: number) => ({
    type: 'scout.rate_limited',
    ts: at(minute),
    data: {
      scoutId,
      repo: 'acme/app',
      ...(resetMinute === undefined ? {} : { retryAt: at(resetMinute) }),
    },
  });

  it('is out of quota after a limit alone: since the limit, until its Run goes on', () => {
    expect(agentQuotaLimit([], [], [], NOW)).toBeNull();
    expect(
      agentQuotaLimit([completed('t1', 5)], [scout('s1', 'completed', 6)], [], NOW),
    ).toBeNull();
    expect(agentQuotaLimit([limited('t1', 10)], [], [taskLimit('t1', 10, 60)], NOW)).toEqual({
      since: at(10),
      until: at(60),
    });
    // Completed before the limit: out of quota all the same.
    expect(
      agentQuotaLimit(
        [completed('t0', 5), limited('t1', 10)],
        [scout('s0', 'completed', 7)],
        [taskLimit('t1', 10, 60)],
        NOW,
      ),
    ).toEqual({ since: at(10), until: at(60) });
    // A scout's limit alone: until the reset time the CLI gave plus a minute.
    expect(
      agentQuotaLimit([], [scout('s1', 'rate_limited', 10)], [scoutLimit('s1', 10, 90)], NOW),
    ).toEqual({ since: at(10), until: at(91) });
  });

  it('is not once an attempt or a scout completed after the limit', () => {
    const events = [taskLimit('t1', 10, 60)];
    expect(agentQuotaLimit([limited('t1', 10), completed('t2', 20)], [], events, NOW)).toBeNull();
    expect(
      agentQuotaLimit([limited('t1', 10)], [scout('s1', 'completed', 20)], events, NOW),
    ).toBeNull();
    // Whatever came of it: sent back for rework, or its output not in the agreed format.
    for (const outcome of ['rework', 'agent_error', null] as const) {
      expect(
        agentQuotaLimit(
          [limited('t1', 10), attempt('t2', 'completed', outcome, 20)],
          [],
          events,
          NOW,
        ),
        String(outcome),
      ).toBeNull();
    }
    // A limit after it begins another.
    expect(
      agentQuotaLimit(
        [limited('t1', 10), completed('t2', 15), limited('t3', 20)],
        [],
        [...events, taskLimit('t3', 20, 50)],
        NOW,
      ),
    ).toEqual({ since: at(20), until: at(50) });
  });

  it('is not ended by attempts or scouts that tell nothing of the quota', () => {
    const attempts = [
      limited('t1', 10),
      attempt('t2', 'failed', 'unreachable', 11),
      attempt('t3', 'failed', 'agent_error', 12),
      attempt('t4', 'timeout', 'agent_error', 13),
      attempt('t5', 'stopped', null, 14),
      attempt('t6', 'interrupted', null, 15),
      { ...attempt('t7', 'running', null, 16), endedAt: null },
    ];
    const scouts = [
      scout('s1', 'failed', 17),
      scout('s2', 'interrupted', 18),
      scout('s3', 'unreachable', 19),
      { ...scout('s4', 'running', 20), endedAt: null },
    ];
    expect(agentQuotaLimit(attempts, scouts, [taskLimit('t1', 10, 60)], NOW)).toEqual({
      since: at(10),
      until: at(60),
    });
  });

  it('is not once the quota is expected back', () => {
    const attempts = [limited('t1', 10)];
    const events = [taskLimit('t1', 10, 60)];
    expect(agentQuotaLimit(attempts, [], events, Date.parse(at(59)))).toEqual({
      since: at(10),
      until: at(60),
    });
    expect(agentQuotaLimit(attempts, [], events, Date.parse(at(60)))).toBeNull();
    expect(agentQuotaLimit(attempts, [], events, Date.parse(at(61)))).toBeNull();
    // A scout's limit without a reset time: the automatic scout's backoff, 5 minutes for one.
    const scouts = [scout('s1', 'rate_limited', 10)];
    const noReset = [scoutLimit('s1', 10)];
    expect(agentQuotaLimit([], scouts, noReset, Date.parse(at(14)))).toEqual({
      since: at(10),
      until: at(15),
    });
    expect(agentQuotaLimit([], scouts, noReset, Date.parse(at(15)))).toBeNull();
  });

  it("counts Runs' and scouts' limits together: since the first, until the newest says", () => {
    // A scout hit the limit first, then a Run.
    expect(
      agentQuotaLimit(
        [limited('t1', 12)],
        [scout('s1', 'rate_limited', 5)],
        [scoutLimit('s1', 5, 100), taskLimit('t1', 12, 72)],
        NOW,
      ),
    ).toEqual({ since: at(5), until: at(72) });
    // A Run first, then a scout.
    expect(
      agentQuotaLimit(
        [limited('t1', 5)],
        [scout('s1', 'rate_limited', 12)],
        [taskLimit('t1', 5, 40), scoutLimit('s1', 12, 100)],
        NOW,
      ),
    ).toEqual({ since: at(5), until: at(101) });
    // The scouts' backoff counts the agent's scouts in a row that hit a limit: 5, then 10 minutes.
    expect(
      agentQuotaLimit(
        [],
        [scout('s1', 'rate_limited', 10), scout('s2', 'rate_limited', 22)],
        [scoutLimit('s1', 10), scoutLimit('s2', 22)],
        NOW,
      ),
    ).toEqual({ since: at(10), until: at(32) });
    // With the wait given.
    expect(
      agentQuotaLimit([], [scout('s1', 'rate_limited', 10)], [scoutLimit('s1', 10)], NOW, {
        firstMs: 3_600_000,
        maxMs: 3_600_000,
        marginMs: 0,
      }),
    ).toEqual({ since: at(10), until: at(70) });
  });

  it("matches each attempt's limit with its task's event recorded from its end on", () => {
    // The same task hit the limit twice: the newest limit's Run goes on at minute 50.
    expect(
      agentQuotaLimit(
        [limited('t1', 10), limited('t1', 22)],
        [],
        [taskLimit('t1', 10, 20), taskLimit('t1', 22, 50)],
        NOW,
      ),
    ).toEqual({ since: at(10), until: at(50) });
    // Without an event of its own, a limit tells no time the quota is expected back: passed over.
    expect(agentQuotaLimit([limited('t1', 10)], [], [taskLimit('t2', 10, 60)], NOW)).toBeNull();
    expect(agentQuotaLimit([limited('t1', 10)], [], [taskLimit('t1', 9, 60)], NOW)).toBeNull();
    // Nor does another scout's event give a scout's limit its reset time: the backoff instead.
    expect(
      agentQuotaLimit(
        [],
        [scout('s1', 'rate_limited', 10)],
        [scoutLimit('s2', 10, 90)],
        Date.parse(at(12)),
      ),
    ).toEqual({ since: at(10), until: at(15) });
  });

  it('takes when the agent is back from the switch away from it after a limit (on_rate_limit: switch_agent)', () => {
    const switched = (taskId: string, minute: number, retryMinute: number, more = {}) => ({
      type: 'task.agent_switched',
      ts: at(minute),
      data: {
        taskId,
        from: 'coder',
        to: 'coder2',
        reason: 'rate_limited',
        retryAt: at(retryMinute),
        ...more,
      },
    });
    expect(agentQuotaLimit([limited('t1', 10)], [], [switched('t1', 10, 60)], NOW)).toEqual({
      since: at(10),
      until: at(60),
    });
    // The first of its task's events from its end on, whichever kind.
    expect(
      agentQuotaLimit(
        [limited('t1', 10), limited('t1', 22)],
        [],
        [taskLimit('t1', 10, 20), switched('t1', 22, 50)],
        NOW,
      ),
    ).toEqual({ since: at(10), until: at(50) });
    // A switch for an error, or for an agent that cannot run, tells nothing of the quota.
    for (const reason of [undefined, 'unavailable']) {
      expect(
        agentQuotaLimit([limited('t1', 10)], [], [switched('t1', 10, 60, { reason })], NOW),
      ).toBeNull();
    }
    // Nor do the events recorded with no attempt made: they only repeat a quota known already.
    expect(
      agentQuotaLimit(
        [limited('t1', 10)],
        [],
        [switched('t1', 10, 60, { quotaKnown: true }), taskLimit('t1', 11, 70)],
        NOW,
      ),
    ).toEqual({ since: at(10), until: at(70) });
    const wait = taskLimit('t1', 10, 60);
    const known = { ...wait, data: { ...wait.data, quotaKnown: true } };
    expect(agentQuotaLimit([limited('t1', 10)], [], [known], NOW)).toBeNull();
  });

  it('attemptLimitEvent: the wait or the switch an attempt that hit a limit recorded', () => {
    expect(attemptLimitEvent({ type: 'task.rate_limited', data: {} })).toBe(true);
    expect(attemptLimitEvent({ type: 'task.rate_limited', data: { quotaKnown: true } })).toBe(
      false,
    );
    const switched = (data: Record<string, unknown>) => ({ type: 'task.agent_switched', data });
    expect(attemptLimitEvent(switched({ reason: 'rate_limited' }))).toBe(true);
    expect(attemptLimitEvent(switched({ reason: 'rate_limited', quotaKnown: true }))).toBe(false);
    expect(attemptLimitEvent(switched({ reason: 'unavailable' }))).toBe(false);
    expect(attemptLimitEvent(switched({}))).toBe(false);
    expect(attemptLimitEvent({ type: 'task.unreachable', data: {} })).toBe(false);
    expect(attemptLimitEvent({ type: 'scout.rate_limited', data: {} })).toBe(false);
  });

  it('quotaAnsweredAt: the end of the latest attempt or scout that completed', () => {
    expect(quotaAnsweredAt([], [])).toBe(Number.NEGATIVE_INFINITY);
    expect(quotaAnsweredAt([limited('t1', 10)], [scout('s1', 'failed', 12)])).toBe(
      Number.NEGATIVE_INFINITY,
    );
    expect(
      quotaAnsweredAt(
        [completed('t1', 10), limited('t2', 20)],
        [scout('s1', 'completed', 15), scout('s2', 'rate_limited', 25)],
      ),
    ).toBe(Date.parse(at(15)));
  });

  it('quotaLimitEventsFrom: from the start of the first limit since the latest completion', () => {
    // No limit, or none since the latest attempt or scout that completed: no event to read.
    expect(quotaLimitEventsFrom([], [])).toBeNull();
    expect(quotaLimitEventsFrom([completed('t1', 10)], [scout('s1', 'failed', 12)])).toBeNull();
    expect(
      quotaLimitEventsFrom(
        [limited('t1', 10), completed('t2', 20)],
        [scout('s1', 'rate_limited', 15)],
      ),
    ).toBeNull();
    // The first limit's start, whether an attempt's or a scout's.
    expect(quotaLimitEventsFrom([completed('t0', 5), limited('t1', 10)], [])).toBe(at(9));
    expect(
      quotaLimitEventsFrom(
        [limited('t1', 12)],
        [scout('s0', 'completed', 5), scout('s1', 'rate_limited', 8)],
      ),
    ).toBe(at(7));
    // A limit still running tells from its start.
    expect(
      quotaLimitEventsFrom([{ ...limited('t1', 12), endedAt: null }, limited('t2', 20)], []),
    ).toBe(at(11));

    // Reading only the events from then on changes nothing of the quota, whatever came before.
    const cases: [
      Parameters<typeof agentQuotaLimit>[0],
      Parameters<typeof agentQuotaLimit>[1],
      Parameters<typeof agentQuotaLimit>[2],
    ][] = [
      [[limited('t1', 10)], [], [taskLimit('t1', 10, 60)]],
      [
        [limited('t0', 3), completed('t1', 6), limited('t2', 22)],
        [scout('s0', 'rate_limited', 4), scout('s1', 'rate_limited', 12)],
        [
          taskLimit('t0', 3, 100),
          scoutLimit('s0', 4, 100),
          scoutLimit('s1', 12, 80),
          taskLimit('t2', 22, 70),
        ],
      ],
      [
        [],
        [scout('s1', 'rate_limited', 10), scout('s2', 'rate_limited', 22)],
        [scoutLimit('s1', 10), scoutLimit('s2', 22)],
      ],
      [
        [limited('t1', 10), limited('t1', 22)],
        [],
        [taskLimit('t1', 10, 20), taskLimit('t1', 22, 50)],
      ],
    ];
    for (const [attempts, scouts, events] of cases) {
      const from = quotaLimitEventsFrom(attempts, scouts) ?? '';
      const read = events.filter((e) => e.ts >= from);
      expect(read.length).toBeLessThanOrEqual(events.length);
      expect(agentQuotaLimit(attempts, scouts, read, NOW)).toEqual(
        agentQuotaLimit(attempts, scouts, events, NOW),
      );
      expect(agentQuotaLimit(attempts, scouts, read, NOW)).not.toBeNull();
    }
  });
});

describe('telling a human of an agent out of quota with work waiting', () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 2, 13, minute)).toISOString();
  const limit = { since: at(10), until: at(100) };
  const RUN = { runs: 1, scouts: 0, since: null };
  const SCOUT = { runs: 0, scouts: 1, since: null };
  const NONE = { runs: 0, scouts: 0, since: null };
  const exhausted = (since = at(10)) => ({
    type: 'agent.quota_exhausted',
    data: { agentId: 'coder', since, until: at(100), waitingRuns: 1, waitingScouts: 0 },
  });
  const restored = (since = at(10)) => ({
    type: 'agent.quota_restored',
    data: { agentId: 'coder', since, restoredAt: at(80) },
  });
  /** No attempt or scout completed yet. */
  const NEVER = Number.NEGATIVE_INFINITY;

  it('waits 30 minutes by default', () => {
    expect(AGENT_QUOTA_NOTIFY_AFTER_MS).toBe(30 * 60_000);
    expect(quotaNotifyAt(limit, [], RUN)).toBe(Date.parse(at(40)));
  });

  it('is due agent.quota_exhausted once out of quota that long with work waiting, once', () => {
    expect(quotaEventDue(limit, NEVER, [], RUN, Date.parse(at(39)))).toBeNull();
    expect(quotaEventDue(limit, NEVER, [], RUN, Date.parse(at(40)))).toBe('agent.quota_exhausted');
    expect(quotaEventDue(limit, NEVER, [], SCOUT, Date.parse(at(70)))).toBe(
      'agent.quota_exhausted',
    );
    // Told: limited again meanwhile is the same time out of quota, from the same since.
    expect(quotaEventDue(limit, NEVER, [exhausted()], RUN, Date.parse(at(90)))).toBeNull();
    expect(quotaNotifyAt(limit, [exhausted()], RUN)).toBeNull();
    // Shortened, as tests do.
    expect(quotaEventDue(limit, NEVER, [], RUN, Date.parse(at(10)), 0)).toBe(
      'agent.quota_exhausted',
    );
  });

  it('counts from when the work began to wait for the quota, when that is later', () => {
    // Out of quota since minute 10 with nothing waiting (only scouts by hand hit its limit, say);
    // a Run began to wait at minute 60: told at 90, not at once.
    const late = { runs: 1, scouts: 0, since: Date.parse(at(60)) };
    expect(quotaNotifyAt(limit, [], late)).toBe(Date.parse(at(90)));
    expect(quotaEventDue(limit, NEVER, [], late, Date.parse(at(89)))).toBeNull();
    expect(quotaEventDue(limit, NEVER, [], late, Date.parse(at(90)))).toBe('agent.quota_exhausted');
    // Work waiting since before the agent's own since (the start of the attempts that hit the
    // limit): from the since, as before.
    const early = { runs: 0, scouts: 1, since: Date.parse(at(8)) };
    expect(quotaNotifyAt(limit, [], early)).toBe(Date.parse(at(40)));
    // Told once for the time out of quota, whenever the work began to wait.
    expect(quotaNotifyAt(limit, [exhausted()], late)).toBeNull();
  });

  it('is not due while nothing waits for the quota, or none is out', () => {
    // Another agent took the work over, or there was none: no work stopped.
    expect(quotaEventDue(limit, NEVER, [], NONE, Date.parse(at(90)))).toBeNull();
    expect(quotaNotifyAt(limit, [], NONE)).toBeNull();
    expect(quotaEventDue(null, NEVER, [], RUN, Date.parse(at(90)))).toBeNull();
    expect(quotaNotifyAt(null, [], RUN)).toBeNull();
  });

  it('is due agent.quota_restored once an attempt or scout completed after a told one, once', () => {
    const told = [exhausted()];
    // Expected back, but nothing used the quota yet: not told.
    expect(quotaEventDue(null, NEVER, told, NONE, Date.parse(at(120)))).toBeNull();
    // A completion from before it ran out tells nothing.
    expect(quotaEventDue(null, Date.parse(at(5)), told, NONE, Date.parse(at(120)))).toBeNull();
    expect(quotaEventDue(null, Date.parse(at(80)), told, NONE, Date.parse(at(120)))).toBe(
      'agent.quota_restored',
    );
    // Whatever waits, the end comes first.
    expect(quotaEventDue(limit, Date.parse(at(80)), told, RUN, Date.parse(at(120)))).toBe(
      'agent.quota_restored',
    );
    const over = [exhausted(), restored()];
    expect(quotaEventDue(null, Date.parse(at(80)), over, NONE, Date.parse(at(120)))).toBeNull();
    // Out of quota again after: a new time, told on its own.
    const again = { since: at(90), until: at(200) };
    expect(quotaEventDue(again, Date.parse(at(80)), over, RUN, Date.parse(at(119)))).toBeNull();
    expect(quotaEventDue(again, Date.parse(at(80)), over, RUN, Date.parse(at(120)))).toBe(
      'agent.quota_exhausted',
    );
    expect(quotaNotifyAt(again, over, RUN)).toBe(Date.parse(at(120)));
    // That time told already: nothing more.
    expect(
      quotaEventDue(
        again,
        Date.parse(at(80)),
        [...over, exhausted(at(90))],
        RUN,
        Date.parse(at(150)),
      ),
    ).toBeNull();
  });

  it('quotaTold: the since of the latest agent.quota_exhausted not over yet', () => {
    expect(quotaTold([])).toBeNull();
    expect(quotaTold([exhausted()])).toBe(at(10));
    expect(quotaTold([exhausted(), restored()])).toBeNull();
    expect(quotaTold([exhausted(), restored(), exhausted(at(90))])).toBe(at(90));
    // Other events say nothing.
    expect(quotaTold([exhausted(), { type: 'agent.reachable', data: {} }])).toBe(at(10));
  });

  it('quotaRestoredAt: the end of the first attempt or scout that completed after', () => {
    const record = <S extends string>(status: S, minute: number) => ({
      status,
      startedAt: at(minute - 1),
      endedAt: at(minute),
    });
    expect(quotaRestoredAt([], [], at(10))).toBeNull();
    expect(quotaRestoredAt([record('completed', 5), record('failed', 20)], [], at(10))).toBeNull();
    expect(
      quotaRestoredAt(
        [record('completed', 5), record('completed', 40)],
        [record('completed', 30), record('rate_limited', 25)],
        at(10),
      ),
    ).toBe(at(30));
  });
});

describe('recordedLimitWait', () => {
  const now = Date.parse('2026-11-20T10:00:00.000Z');
  const retryAt = '2026-11-20T12:01:00.000Z';
  const since = '2026-11-20T09:00:00.000Z';
  /** When the events were recorded. */
  const ts = '2026-11-20T09:40:00.000Z';
  const queued = { status: 'queued' as const };
  const limited = (data: Record<string, unknown> = {}) => ({
    type: 'task.rate_limited',
    ts,
    data: {
      taskId: 'task_1',
      agentId: 'coder',
      retryAt,
      delayMs: 1,
      resetAt: null,
      since,
      error: 'You have hit your limit',
      ...data,
    },
  });
  const unreachable = (data: Record<string, unknown> = {}) => ({
    type: 'task.unreachable',
    ts,
    data: {
      taskId: 'task_1',
      agentId: 'coder',
      retryAt,
      delayMs: 1,
      since,
      error: 'API Error: Connection error.',
      ...data,
    },
  });
  const status = (s: string) => ({ type: 'run.status', ts, data: { status: s } });
  const other = (type: string) => ({ type, ts, data: {} });
  /** As waitForAgent leaves them: the limit, then the Run queued in the same transaction. */
  const waiting = [status('running'), other('attempt.started'), limited(), status('queued')];
  const attempt = (taskId: string, outcome: Attempt['outcome'], startedAt = since) => ({
    taskId,
    outcome,
    startedAt,
  });
  const attempts = [attempt('task_0', 'passed'), attempt('task_1', 'rate_limited')];

  it('gives back what for, the agent, the time the Run goes on, since when and the error', () => {
    // It began to wait with the first of the attempts in a row that hit the limit.
    expect(recordedLimitWait(queued, waiting, attempts, now)).toEqual({
      kind: 'rate_limited',
      agentId: 'coder',
      until: Date.parse(retryAt),
      since,
      error: 'You have hit your limit',
      began: Date.parse(since),
    });
    // Events that do not touch the Run's status leave the wait as it was.
    const later = [...waiting, other('issue.commented')];
    expect(recordedLimitWait(queued, later, attempts, now)?.until).toBe(Date.parse(retryAt));
  });

  it('gives back a wait for an unreachable API the same way', () => {
    const events = [status('running'), unreachable(), status('queued')];
    const failed = [attempt('task_0', 'passed'), attempt('task_1', 'unreachable')];
    expect(recordedLimitWait(queued, events, failed, now)).toEqual({
      kind: 'unreachable',
      agentId: 'coder',
      until: Date.parse(retryAt),
      since,
      error: 'API Error: Connection error.',
      began: Date.parse(since),
    });
    expect(
      recordedLimitWait(queued, [unreachable({ error: null }), status('queued')], failed, now)
        ?.error,
    ).toBeNull();
  });

  it('only the latest of either kind counts, and its task must still have ended that way', () => {
    const again = [
      ...waiting,
      status('running'),
      limited({ agentId: 'coder2', retryAt: '2026-11-20T11:00:00.000Z' }),
      status('queued'),
    ];
    expect(recordedLimitWait(queued, again, attempts, now)).toMatchObject({
      kind: 'rate_limited',
      agentId: 'coder2',
      until: Date.parse('2026-11-20T11:00:00.000Z'),
    });

    // A limit, then the API unreachable on the next try: the newer event is the wait.
    const then = [...waiting, status('running'), unreachable(), status('queued')];
    const both = [...attempts, attempt('task_1', 'unreachable')];
    expect(recordedLimitWait(queued, then, both, now)?.kind).toBe('unreachable');
    // The event says unreachable, the task's latest attempt hit a limit: no wait.
    expect(recordedLimitWait(queued, then, attempts, now)).toBeNull();
    // And the other way round.
    const back = [...then, status('running'), limited(), status('queued')];
    expect(recordedLimitWait(queued, back, both, now)).toBeNull();
    expect(
      recordedLimitWait(queued, back, [...both, attempt('task_1', 'rate_limited')], now)?.kind,
    ).toBe('rate_limited');
  });

  it('an event recorded before it had `since` waits since the first of the attempts in a row', () => {
    const { since: _, ...old } = limited().data;
    const events = [{ type: 'task.rate_limited', ts, data: old }, status('queued')];
    const series = [
      attempt('task_1', 'passed', '2026-11-20T08:00:00.000Z'),
      attempt('task_1', 'rate_limited', '2026-11-20T08:30:00.000Z'),
      attempt('task_1', 'rate_limited', '2026-11-20T09:30:00.000Z'),
    ];
    expect(recordedLimitWait(queued, events, series, now)).toMatchObject({
      since: '2026-11-20T08:30:00.000Z',
      began: Date.parse('2026-11-20T08:30:00.000Z'),
    });
  });

  it('no wait once anything changed the Run status after the limit', () => {
    // Paused and resumed, recovered after a restart while running, started again.
    for (const after of [
      [status('paused'), status('queued'), other('run.resumed')],
      [status('running'), status('queued'), other('run.recovered')],
      [status('running')],
    ]) {
      expect(recordedLimitWait(queued, [...waiting, ...after], attempts, now)).toBeNull();
    }
    expect(recordedLimitWait({ status: 'paused' }, waiting, attempts, now)).toBeNull();
    expect(recordedLimitWait({ status: 'running' }, waiting, attempts, now)).toBeNull();
  });

  it('no wait without a limit, past its time, or once the task got further', () => {
    expect(recordedLimitWait(queued, [status('queued')], attempts, now)).toBeNull();
    expect(recordedLimitWait(queued, waiting, attempts, Date.parse(retryAt))).toBeNull();
    const passed = [...attempts, attempt('task_1', 'passed')];
    expect(recordedLimitWait(queued, waiting, passed, now)).toBeNull();
    expect(recordedLimitWait(queued, waiting, [], now)).toBeNull();
    // Not as waitForAgent writes it: without the queued status after the limit.
    expect(recordedLimitWait(queued, [limited()], attempts, now)).toBeNull();
    for (const data of [{ retryAt: 'not a time' }, { retryAt: null }, { agentId: 1 }]) {
      expect(
        recordedLimitWait(queued, [limited(data), status('queued')], attempts, now),
      ).toBeNull();
    }
  });

  it('gives back a wait for a quota known to be used up, with no attempt of the task made', () => {
    const limit = { since, until: retryAt };
    const known = {
      type: 'task.rate_limited',
      ts,
      data: knownQuotaWait('task_2', 'coder', limit),
    };
    const events = [status('running'), known, status('queued')];
    // Since when the agent has been out of quota, but the Run waits only since it was recorded.
    const expected = {
      kind: 'rate_limited',
      agentId: 'coder',
      until: Date.parse(retryAt),
      since,
      began: Date.parse(ts),
    };
    // The task never ran, or ran before and was sent back for rework.
    expect(recordedLimitWait(queued, events, attempts, now)).toEqual({ ...expected, error: null });
    expect(
      recordedLimitWait(queued, events, [...attempts, attempt('task_2', 'rework')], now),
    ).toEqual({ ...expected, error: null });
    // Lifted as any wait: by a change of the Run's status, or once its time is past.
    expect(
      recordedLimitWait(queued, [...events, status('paused'), status('queued')], attempts, now),
    ).toBeNull();
    expect(recordedLimitWait(queued, events, attempts, Date.parse(retryAt))).toBeNull();
    // Only a limit can be known so: an unreachable API is always tried.
    const unknown = { type: 'task.unreachable', ts, data: { ...known.data } };
    expect(recordedLimitWait(queued, [unknown, status('queued')], attempts, now)).toBeNull();
  });
});

describe('humanAskedToTry', () => {
  const status = (s: string) => ({ type: 'run.status', data: { status: s } });
  const other = (type: string) => ({ type, data: {} });

  /** The Run starts waiting for its agent's quota, after an attempt that hit it or without one. */
  const waited = [other('task.rate_limited'), status('queued')];
  const paused = [status('paused'), status('queued'), other('run.resumed')];

  it('after a pause or a retry while the Run waits for the quota, until an attempt starts', () => {
    expect(humanAskedToTry([])).toBe(false);
    expect(humanAskedToTry([status('running'), other('attempt.started')])).toBe(false);
    // Paused and resumed while waiting, after an attempt that hit the limit or without one.
    expect(humanAskedToTry([...waited, ...paused])).toBe(true);
    expect(
      humanAskedToTry([other('attempt.started'), ...waited, ...paused, status('running')]),
    ).toBe(true);
    expect(
      humanAskedToTry([...waited, ...paused, status('running'), other('attempt.started')]),
    ).toBe(false);
    // Retried while waiting.
    const retried = [status('blocked'), other('run.retry'), status('queued')];
    expect(humanAskedToTry([...waited, ...retried])).toBe(true);
    expect(humanAskedToTry([...waited, ...retried, other('attempt.started')])).toBe(false);
    // Resumed by the Master itself (an approval, a reply): no human asked to try the agent.
    expect(humanAskedToTry([...waited, status('waiting_approval'), other('run.resumed')])).toBe(
      false,
    );
  });

  it('not for a pause or a retry before the Run waited, or once it got past its wait', () => {
    // Paused before its first attempt, or retried after being blocked, with no wait for a quota.
    expect(humanAskedToTry(paused)).toBe(false);
    expect(humanAskedToTry([status('blocked'), other('run.retry'), status('queued')])).toBe(false);
    expect(humanAskedToTry([...paused, ...waited])).toBe(false);
    // Waited, went on once the quota was back, then paused for something else.
    const past = [...waited, status('running'), other('attempt.started')];
    expect(humanAskedToTry([...past, ...paused])).toBe(false);
    // Only a wait for a quota: one for the API asks nothing of it.
    expect(humanAskedToTry([other('task.unreachable'), status('queued'), ...paused])).toBe(false);
  });
});

describe('splitUnfinishedRuns', () => {
  const asked = '2026-11-20T00:00:00.000Z';
  const ask: AssessmentEntry = {
    role: 'assessor',
    verdict: 'ask',
    summary: '不清楚',
    questions: ['写什么？'],
    suggestions: [],
    revisedGoal: null,
    proposedDrop: false,
    stageRunId: 'sr-assess',
    at: asked,
  };
  const reply: DiscussionEntry = { role: 'human', text: '写这个', source: 'issue', at: asked };
  const template = (reply_timeout_hours?: number | null): WorkflowTemplate =>
    TemplateSchema.parse({
      id: 't',
      stages: [
        { id: 'assess', kind: 'assess', agent: 'x', reply_timeout_hours },
        { id: 'code', agent: 'x' },
      ],
    });
  /** The stage runs of the fixtures: sr-assess belongs to the assess stage. */
  const stageIdOf = (id: string) => (id === 'sr-assess' ? 'assess' : undefined);
  type Fixture = Pick<Run, 'status' | 'blocked' | 'discussion' | 'template' | 'issue'> & {
    id: string;
  };
  const run = (
    id: string,
    status: RunStatus,
    kind?: BlockKind,
    opts: {
      hours?: number | null;
      discussion?: DiscussionEntry[];
      stageRunId?: string;
      redo?: RedoState;
    } = {},
  ): Fixture => ({
    id,
    status,
    blocked: kind
      ? { kind, message: '', stageRunId: 'stageRunId' in opts ? opts.stageRunId : 'sr-assess' }
      : null,
    discussion: opts.discussion ?? (kind === 'discussion' ? [ask] : []),
    template: template(opts.hours),
    issue: { repo: 'me/demo', number: 1, url: '', auto: false, attempt: 1, redo: opts.redo },
  });
  const ids = (runs: Fixture[]) => runs.map((r) => r.id);

  it('waits for queued and running Runs, and counts the ones only a human moves on', () => {
    const { moving, stuck } = splitUnfinishedRuns(
      [
        run('queued', 'queued'),
        run('running', 'running'),
        run('approval', 'waiting_approval'),
        run('paused', 'paused'),
        run('error', 'blocked', 'error'),
        run('setup', 'blocked', 'setup_failed'),
        run('budget', 'blocked', 'budget'),
        run('stranger', 'blocked', 'untrusted_issue'),
        run('completed', 'completed'),
        run('failed', 'failed'),
        run('cancelled', 'cancelled'),
        run('dropped', 'dropped'),
      ],
      stageIdOf,
    );
    expect(ids(moving)).toEqual(['queued', 'running']);
    expect(ids(stuck)).toEqual(['approval', 'paused', 'error', 'setup', 'budget', 'stranger']);
  });

  it('waits for failed Runs whose issue is to be redone, and never counts them as stuck', () => {
    const { moving, redo, stuck } = splitUnfinishedRuns(
      [
        run('pending', 'failed', undefined, { redo: 'pending' }),
        run('redone', 'failed', undefined, { redo: 'redone' }),
        run('exhausted', 'failed', undefined, { redo: 'exhausted' }),
        run('abandoned', 'failed', undefined, { redo: 'abandoned' }),
        // Not caught up on the issue yet: nothing is decided about a redo.
        run('unsynced', 'failed'),
        { ...run('no-issue', 'failed'), issue: null },
        run('queued', 'queued'),
      ],
      stageIdOf,
    );
    expect(ids(redo)).toEqual(['pending']);
    expect(ids(moving)).toEqual(['queued']);
    expect(ids(stuck)).toEqual([]);
  });

  it('lets a Run waiting for changes on its target branch to clear move on, as the engine does', () => {
    const { moving, stuck } = splitUnfinishedRuns(
      [
        run('dirty', 'blocked', 'target_dirty'),
        run('conflict', 'blocked', 'merge_conflict'),
        run('workspace', 'blocked', 'workspace'),
      ],
      stageIdOf,
    );
    expect(ids(moving)).toEqual(['dirty']);
    expect(ids(stuck)).toEqual(['conflict', 'workspace']);
  });

  it('lets a Run waiting for a reply move on only when the reply times out, as the engine does', () => {
    const { moving, stuck } = splitUnfinishedRuns(
      [
        run('default', 'blocked', 'discussion'),
        run('half-hour', 'blocked', 'discussion', { hours: 0.5 }),
        run('forever', 'blocked', 'discussion', { hours: null }),
        // Not waiting on the questions any more: a human replied after them.
        run('replied', 'blocked', 'discussion', { discussion: [ask, reply] }),
        // The stage is unknown: nothing times it out.
        run('no-stage', 'blocked', 'discussion', { stageRunId: 'sr-gone' }),
        run('no-stage-run', 'blocked', 'discussion', { stageRunId: undefined }),
      ],
      stageIdOf,
    );
    expect(ids(moving)).toEqual(['default', 'half-hour']);
    expect(ids(stuck)).toEqual(['forever', 'replied', 'no-stage', 'no-stage-run']);
  });

  it('works out when the reply times out', () => {
    const at = Date.parse(asked);
    expect(discussionReplyWait(run('d', 'blocked', 'discussion'), stageIdOf)).toEqual({
      deadline: at + 24 * 3_600_000,
      hours: 24,
    });
    expect(discussionReplyWait(run('d', 'blocked', 'discussion', { hours: 0 }), stageIdOf)).toEqual(
      { deadline: at, hours: 0 },
    );
    expect(
      discussionReplyWait(run('d', 'blocked', 'discussion', { hours: null }), stageIdOf),
    ).toBeNull();
    expect(discussionReplyWait(run('e', 'blocked', 'error'), stageIdOf)).toBeNull();
    const notBlocked = { ...run('d', 'blocked', 'discussion'), status: 'running' as const };
    expect(discussionReplyWait(notBlocked, stageIdOf)).toBeNull();
  });
});

/** docs/examples, laid out like a Master home, with an agents.yaml full of comments. */
const EXAMPLES_DIR = fileURLToPath(new URL('../docs/examples/', import.meta.url));
const EXAMPLE_AGENTS = readFileSync(join(EXAMPLES_DIR, 'agents.yaml'), 'utf8');

/** The examples' agents.yaml with `from` replaced by `to`, once: checked to be there. */
function exampleWith(from: string, to: string): string {
  expect(EXAMPLE_AGENTS.split(from)).toHaveLength(2);
  return EXAMPLE_AGENTS.replace(from, to);
}

/** The examples' agents.yaml from the line starting with `first` to before the one with `next`. */
function exampleWithout(first: string, next: string | null): string {
  const from = EXAMPLE_AGENTS.indexOf(first);
  const to = next === null ? EXAMPLE_AGENTS.length : EXAMPLE_AGENTS.indexOf(next);
  expect(from).toBeGreaterThan(0);
  expect(to).toBeGreaterThan(from);
  return EXAMPLE_AGENTS.slice(0, from) + EXAMPLE_AGENTS.slice(to);
}

/** The examples' claude-coder as an API body, with `changes`. */
function claudeCoder(changes: Partial<AgentInput> = {}): AgentInput {
  return {
    cli: 'claude-code',
    model: 'opus',
    effort: 'xhigh',
    tier: 'high',
    cost: 'high',
    tags: ['coding'],
    timeout_minutes: 90,
    args: ['--fallback-model', 'sonnet'],
    ...changes,
  };
}

describe('editAgent', () => {
  it('adds an agent after the others, set off as they are, leaving the file before it as written', () => {
    const out = editAgent(EXAMPLE_AGENTS, 'codex-docs', {
      cli: 'codex',
      model: 'gpt-5.5',
      effort: 'high',
      tags: ['docs'],
      price: { input: 1.25, output: 10 },
    });
    expect(out).toBe(
      `${EXAMPLE_AGENTS}\n  codex-docs:\n    cli: codex\n    model: gpt-5.5\n    effort: high\n    tags: [docs]\n    price:\n      input: 1.25\n      output: 10\n`,
    );
    // Without blank lines between the agents, none before the new one either.
    const tight = 'agents:\n  a:\n    cli: fake\n    model: a\n  b:\n    cli: fake\n    model: b\n';
    expect(editAgent(tight, 'c', { cli: 'fake', model: 'c' })).toBe(
      `${tight}  c:\n    cli: fake\n    model: c\n`,
    );
  });

  it('changes only the lines of the fields that change, the comments after them in their column', () => {
    expect(editAgent(EXAMPLE_AGENTS, 'claude-coder', claudeCoder({ effort: 'max' }))).toBe(
      exampleWith(
        '    effort: xhigh             # 推理强度',
        '    effort: max               # 推理强度',
      ),
    );
    // A list keeps its line and comment too; a value too long for the room leaves one space.
    expect(
      editAgent(EXAMPLE_AGENTS, 'claude-coder', claudeCoder({ tags: ['coding', 'docs'] })),
    ).toBe(
      exampleWith('    tags: [coding]            # 标签', '    tags: [coding, docs]      # 标签'),
    );
    expect(
      editAgent(EXAMPLE_AGENTS, 'claude-coder', claudeCoder({ model: 'claude-opus-5-5-latest' })),
    ).toBe(
      exampleWith(
        '    model: opus               # 传给 claude --model',
        '    model: claude-opus-5-5-latest # 传给 claude --model',
      ),
    );
    // A mapping written in block style is gone through field by field.
    const grok: AgentInput = {
      cli: 'cursor-agent',
      model: 'grok-4.7-high',
      tier: 'high',
      cost: 'mid',
      tags: ['coding', 'review'],
      price: { input: 3, output: 20 },
      timeout_minutes: 60,
    };
    expect(editAgent(EXAMPLE_AGENTS, 'cursor-grok', grok)).toBe(
      exampleWith('      output: 15              # 这里', '      output: 20              # 这里'),
    );
    // Nothing changes: nothing moves.
    expect(editAgent(EXAMPLE_AGENTS, 'claude-coder', claudeCoder())).toBe(EXAMPLE_AGENTS);
  });

  it('removes the fields the body leaves out and adds new ones after the fields before them', () => {
    const docs: AgentInput = {
      cli: 'claude-code',
      model: 'haiku',
      tier: 'low',
      cost: 'low',
      tags: ['docs'],
      enabled: false,
      permission: 'safe',
    };
    expect(editAgent(EXAMPLE_AGENTS, 'claude-docs', docs)).toBe(
      exampleWith('    tags: [docs]\n', '    tags: [docs]\n    enabled: false\n'),
    );
    // effort left out: the line goes, and the schema's default (the CLI's own) applies.
    const reviewer: AgentInput = {
      cli: 'claude-code',
      model: 'sonnet',
      tier: 'mid',
      cost: 'mid',
      tags: ['review', 'assess', 'scout'],
    };
    expect(editAgent(EXAMPLE_AGENTS, 'claude-reviewer', reviewer)).toBe(
      exampleWith('    model: sonnet\n    effort: high\n', '    model: sonnet\n'),
    );
    // A field before every other.
    const flat = 'agents:\n  a:\n    model: a   # mine\n';
    expect(editAgent(flat, 'a', { cli: 'fake', model: 'a', enabled: false })).toBe(
      'agents:\n  a:\n    cli: fake\n    model: a   # mine\n    enabled: false\n',
    );
  });

  it('removes an agent with the comment lines above it, leaving one blank line between the others', () => {
    // In the middle, at the start and at the end of the file.
    expect(editAgent(EXAMPLE_AGENTS, 'cursor-grok', null)).toBe(
      exampleWithout('  # 另一家的模型（通过 cursor-agent 运行）', '  # 停用的 Agent'),
    );
    expect(editAgent(EXAMPLE_AGENTS, 'claude-coder', null)).toBe(
      exampleWithout('  # 主力编码', '  # 评审、需求评估、侦察'),
    );
    expect(editAgent(EXAMPLE_AGENTS, 'claude-max', null)).toBe(
      exampleWithout('\n  # 停用的 Agent', null),
    );
    // An agent it does not have: nothing to do.
    expect(editAgent(EXAMPLE_AGENTS, 'ghost', null)).toBe(EXAMPLE_AGENTS);
  });

  it('keeps the other agents byte for byte, the comments between them included', () => {
    const out = editAgent(EXAMPLE_AGENTS, 'claude-reviewer', {
      cli: 'codex',
      model: 'gpt-5.5',
      effort: 'medium',
    });
    const start = out.indexOf('  claude-reviewer:');
    const end = out.indexOf('  # 只改文件、不执行命令的 Agent');
    expect(out.slice(0, start)).toBe(EXAMPLE_AGENTS.slice(0, start));
    expect(out.slice(end)).toBe(EXAMPLE_AGENTS.slice(EXAMPLE_AGENTS.indexOf(out.slice(end))));
    expect(parseYaml(out).agents['claude-reviewer']).toEqual({
      cli: 'codex',
      model: 'gpt-5.5',
      effort: 'medium',
    });
    const others = (text: string) => {
      const { 'claude-reviewer': _, ...rest } = parseYaml(text).agents;
      return rest;
    };
    expect(others(out)).toEqual(others(EXAMPLE_AGENTS));
    // Every comment line of the file is still there.
    for (const line of EXAMPLE_AGENTS.split('\n').filter((l) => l.trimStart().startsWith('#'))) {
      expect(out).toContain(line.trim());
    }
  });

  it('writes only the fields given, in a fixed order, with the agents section made when missing', () => {
    const body: AgentInput = {
      timeout_minutes: 30,
      price: { output: 2, input: 1 },
      args: ['-c', 'model_verbosity=low'],
      permission: 'safe',
      enabled: true,
      tags: [],
      cost: 'low',
      tier: 'low',
      effort: 'low',
      model: 'gpt-5.5',
      cli: 'codex',
    };
    expect(editAgent('', 'codex', body)).toBe(
      'agents:\n  codex:\n    cli: codex\n    model: gpt-5.5\n    effort: low\n    tier: low\n    cost: low\n    tags: []\n    enabled: true\n    permission: safe\n    args: [-c, model_verbosity=low]\n    price:\n      input: 1\n      output: 2\n    timeout_minutes: 30\n',
    );
    expect(editAgent('# none yet\n', 'a', { cli: 'fake', model: 'a' })).toBe(
      '# none yet\n\nagents:\n  a:\n    cli: fake\n    model: a\n',
    );
    expect(editAgent('agents: {}   # none yet\n', 'a', { cli: 'fake', model: 'a' })).toBe(
      'agents:\n  a:\n    cli: fake\n    model: a\n  # none yet\n',
    );
    // The last agent removed leaves an empty mapping, which loads.
    expect(editAgent('agents:\n  a: { cli: fake, model: a }\n', 'a', null)).toBe('agents: {}\n');
    // An agent written on one line stays on one line.
    expect(
      editAgent('agents:\n  a: { cli: fake, model: a }   # mine\n', 'a', {
        cli: 'fake',
        model: 'b',
      }),
    ).toBe('agents:\n  a: { cli: fake, model: b } # mine\n');
  });

  it('refuses a file that is not valid YAML, or agents that is not a mapping', () => {
    const body = { cli: 'fake', model: 'a' };
    expect(() => editAgent('agents: [\n', 'a', body)).toThrow(/^agents\.yaml 不是合法的 YAML/);
    expect(() => editAgent('agents: [a]\n', 'a', body)).toThrow(
      new ConfigError('agents.yaml 的 agents 应为映射'),
    );
    expect(() => editAgent('- a\n', 'a', body)).toThrow(
      new ConfigError('agents.yaml 的顶层应为映射'),
    );
  });

  it('leaves the examples loading without any error or warning', () => {
    const edits: [string, AgentInput | null][] = [
      ['codex-coder', { cli: 'codex', model: 'gpt-5.5', effort: 'high', tags: ['coding'] }],
      ['claude-coder', claudeCoder({ effort: 'max', tags: ['coding', 'main'] })],
      ['claude-max', null],
      ['cursor-grok', { cli: 'cursor-agent', model: 'grok-4.7-low', tier: 'mid', cost: 'low' }],
    ];
    let text = EXAMPLE_AGENTS;
    for (const [id, input] of edits) {
      text = editAgent(text, id, input);
      const dir = tmpDir('ares1-examples-');
      cpSync(EXAMPLES_DIR, dir, { recursive: true });
      writeFile(join(dir, 'agents.yaml'), text);
      const cfg = loadConfig(homePaths(dir), BUILTIN_CLIS, BUILTIN_READ_ONLY_CLIS);
      expect(cfg.errors, id).toEqual({});
      expect(cfg.warnings, id).toEqual({});
      expect(cfg.agentEntries.find((e) => e.id === id)?.config ?? null, id).toEqual(
        input && expect.objectContaining({ id, ...input }),
      );
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('agentUses', () => {
  it('lists the template stages and the scouts that use an agent', () => {
    const cfg = loadConfig(homePaths(EXAMPLES_DIR), BUILTIN_CLIS, BUILTIN_READ_ONLY_CLIS);
    expect(agentUses(cfg, 'claude-docs')).toEqual({
      templates: [
        { repo: null, file: 'cross-review.yaml', template: 'cross-review', stages: ['implement'] },
        { repo: null, file: 'light.yaml', template: 'light', stages: ['implement'] },
      ],
      scouts: [],
    });
    expect(agentUses(cfg, 'codex-reviewer').scouts).toEqual([
      { repo: 'my-web', source: 'github', fallback: true },
      { repo: 'my-api', source: 'github', fallback: false },
    ]);
    expect(agentUses(cfg, 'claude-max')).toEqual({ templates: [], scouts: [] });
  });
});

describe('saveAgent', () => {
  const KNOWN = ['fake', 'claude-code', 'cursor-agent', 'codex'];
  const READ_ONLY = ['fake', 'claude-code', 'codex'];
  const AGENTS = `# my agents
agents:
  # writes the code
  coder:
    cli: fake
    model: coder      # the coding model

  reviewer:
    cli: fake
    model: reviewer
  scout: { cli: fake, model: scout }   # read-only
  spare:
    cli: fake
    model: spare
`;
  const CONFIG =
    'backlog:\n  repos:\n    demo:\n      template: dev\n      scout:\n        agent: scout\n';
  /** A template a repo keeps in its own .ares1/workflows/, with a stage of agent candidates. */
  const OWN = TEST_WORKFLOW_YAML.replace('id: dev', 'id: own').replace(
    '    agent: coder\n',
    '    agent_candidates: [spare, coder]\n',
  );

  function home() {
    const paths = homePaths(tmpDir('ares1-agents-'));
    writeFile(paths.agentsFile, AGENTS);
    writeFile(paths.configFile, CONFIG);
    writeFile(join(paths.workflowsDir, 'dev.yaml'), TEST_WORKFLOW_YAML);
    const initial = loadConfig(paths, KNOWN, READ_ONLY);
    expect(initial.errors).toEqual({});
    const watcher = new ConfigWatcher(paths, KNOWN, initial, undefined, READ_ONLY);
    const save = (change: AgentChange) =>
      saveAgent(agentEditDeps(watcher, paths.agentsFile), change);
    const text = () => readFileSync(paths.agentsFile, 'utf8');
    const leftovers = () => readdirSync(paths.home).filter((f) => f.endsWith('.tmp'));
    return { paths, watcher, save, text, leftovers };
  }

  /** The problems a save refuses with; fails when it does not refuse. */
  function refusal(save: () => unknown): readonly string[] {
    try {
      save();
    } catch (err) {
      expect(err).toBeInstanceOf(AgentEditInvalid);
      return (err as AgentEditInvalid).problems;
    }
    throw new Error('saved');
  }

  it('adds, changes and deletes agents, putting each change in use at once', () => {
    const { watcher, save, text, leftovers } = home();
    const created = save({
      action: 'created',
      id: 'codex',
      input: { cli: 'codex', model: 'gpt-5.5', permission: 'safe' },
    });
    expect(created.reloaded).toBe(true);
    expect(watcher.current.agents.get('codex')).toMatchObject({ cli: 'codex', model: 'gpt-5.5' });
    expect(text()).toBe(
      `${AGENTS}  codex:\n    cli: codex\n    model: gpt-5.5\n    permission: safe\n`,
    );
    // A setting its CLI cannot honor exactly is told, not refused.
    expect(created.warnings).toEqual([
      expect.stringMatching(/^Codex 没有「只改文件、不执行命令」的模式/),
    ]);
    expect(created.notice).toBeNull();
    expect(leftovers()).toEqual([]);

    const updated = save({
      action: 'updated',
      id: 'coder',
      input: { cli: 'fake', model: 'coder2', effort: 'high' },
    });
    expect(updated.uses.templates).toEqual([
      { repo: null, file: 'dev.yaml', template: 'dev', stages: ['implement'] },
    ]);
    expect(updated.warnings).toEqual([]);
    expect(watcher.current.agents.get('coder')).toMatchObject({ model: 'coder2', effort: 'high' });
    const edited = AGENTS.replace(
      '    model: coder      # the coding model\n',
      '    model: coder2     # the coding model\n    effort: high\n',
    );
    expect(text()).toBe(
      `${edited}  codex:\n    cli: codex\n    model: gpt-5.5\n    permission: safe\n`,
    );

    save({ action: 'deleted', id: 'codex' });
    expect(watcher.current.agents.has('codex')).toBe(false);
    expect(text()).toBe(edited);
    expect(leftovers()).toEqual([]);
  });

  it("refuses what the loading rules find in the agent's own entry, leaving agents.yaml as it was", () => {
    const { watcher, save, text, leftovers } = home();
    const create = (input: AgentInput) => () => save({ action: 'created', id: 'new', input });
    expect(refusal(create({ cli: 'cursor-agent', model: 'auto', effort: 'high' }))).toEqual([
      'cursor-agent 的 effort 包含在模型名里（如 grok-4.7-high），请写进 model，不要配置 effort 字段',
    ]);
    expect(refusal(create({ cli: 'nope', model: 'x' }))).toEqual([
      '不支持的 cli：nope（可用：fake、claude-code、cursor-agent、codex）',
    ]);
    expect(
      refusal(
        create({ cli: 'claude-code', model: 'opus', effort: 'high', args: ['--effort', 'max'] }),
      ),
    ).toEqual(['effort: effort 与 args 里的 --effort 不能同时配置，请只保留 effort']);
    expect(
      refusal(() => save({ action: 'updated', id: 'coder', input: { cli: 'nope', model: 'x' } })),
    ).toEqual(['不支持的 cli：nope（可用：fake、claude-code、cursor-agent、codex）']);
    expect(
      refusal(() => save({ action: 'created', id: 'coder', input: { cli: 'fake', model: 'x' } })),
    ).toEqual(['Agent coder 已经存在：换一个 id，或者用 PUT /api/agents/coder 修改它']);
    expect(() =>
      save({ action: 'updated', id: 'ghost', input: { cli: 'fake', model: 'x' } }),
    ).toThrow(new AgentNotFound('agents.yaml 里没有 Agent ghost'));
    expect(() => save({ action: 'deleted', id: 'ghost' })).toThrow(AgentNotFound);
    expect(text()).toBe(AGENTS);
    expect(leftovers()).toEqual([]);
    expect(watcher.current.agents.has('new')).toBe(false);
    expect(watcher.current.agents.get('coder')?.cli).toBe('fake');
  });

  it('refuses to delete an agent templates or scouts use, and tells what disabling one stops', () => {
    const { watcher, save, text } = home();
    const files = [{ file: 'own.yaml', source: OWN }];
    watcher.setRepoSources(new Map([['demo', { branch: 'main', sha: 'abc', files }]]), {
      notify: false,
    });
    let refused: unknown;
    try {
      save({ action: 'deleted', id: 'coder' });
    } catch (err) {
      refused = err;
    }
    expect(refused).toBeInstanceOf(AgentInUseError);
    expect((refused as AgentInUseError).uses).toEqual({
      templates: [
        { repo: null, file: 'dev.yaml', template: 'dev', stages: ['implement'] },
        { repo: 'demo', file: 'own.yaml', template: 'own', stages: ['implement'] },
      ],
      scouts: [],
    });
    expect((refused as AgentInUseError).message).toBe(
      'Agent coder 还在用，不能删除：模板 dev（workflows/dev.yaml）的阶段 implement；模板 own（demo:.ares1/workflows/own.yaml）的阶段 implement。先让这些地方换用别的 Agent，或者只停用它（enabled: false）',
    );
    expect(() => save({ action: 'deleted', id: 'scout' })).toThrow(
      /^Agent scout 还在用，不能删除：仓库 demo 的侦察（config\.yaml 的 backlog\.repos\.demo\.scout\.agent）/,
    );
    expect(text()).toBe(AGENTS);

    // Disabling is saved, and says what stops with it until it is enabled again.
    const disabled = save({
      action: 'updated',
      id: 'coder',
      input: { cli: 'fake', model: 'coder', enabled: false },
    });
    expect(disabled.notice).toBe(
      'Agent coder 已停用；重新启用它之前，用到它的模板和需求来源都会停用：模板 dev（workflows/dev.yaml）的阶段 implement；模板 own（demo:.ares1/workflows/own.yaml）的阶段 implement',
    );
    expect(disabled.uses.templates).toHaveLength(2);
    expect(watcher.current.agents.has('coder')).toBe(false);
    expect(watcher.current.templates.has('dev')).toBe(false);
    expect(watcher.current.errors['workflows/dev.yaml']).toBeDefined();
    // Disabled already, it stops nothing more: other settings change without the notice again.
    const stillDisabled = save({
      action: 'updated',
      id: 'coder',
      input: { cli: 'fake', model: 'coder2', enabled: false },
    });
    expect(stillDisabled.notice).toBeNull();
    expect(stillDisabled.uses.templates).toHaveLength(2);
    expect(stillDisabled.warnings).toEqual([]);
    expect(text()).toContain('    model: coder2');
    // Still in agents.yaml, so still not to be deleted.
    expect(() => save({ action: 'deleted', id: 'coder' })).toThrow(AgentInUseError);

    const enabled = save({
      action: 'updated',
      id: 'coder',
      input: { cli: 'fake', model: 'coder' },
    });
    expect(enabled.notice).toBeNull();
    expect(watcher.current.templates.has('dev')).toBe(true);
    // A candidate of a repo's own template is a use too; once the repo has it no more, it goes.
    expect(() => save({ action: 'deleted', id: 'spare' })).toThrow(
      'Agent spare 还在用，不能删除：模板 own（demo:.ares1/workflows/own.yaml）的阶段 implement。',
    );
    watcher.setRepoSources(new Map(), { notify: false });
    save({ action: 'deleted', id: 'spare' });
    expect(text()).toBe(AGENTS.replace('  spare:\n    cli: fake\n    model: spare\n', ''));
  });

  it('warns of problems a change brings to what uses the agent, saving all the same', () => {
    const { paths, watcher, save } = home();
    // A review stage runs any CLI: nothing to tell.
    const review = save({
      action: 'updated',
      id: 'reviewer',
      input: { cli: 'cursor-agent', model: 'auto' },
    });
    expect(review.warnings).toEqual([]);
    // An assess stage runs read-only, which cursor-agent cannot.
    writeFile(
      join(paths.workflowsDir, 'dev.yaml'),
      ASSESS_WORKFLOW_YAML.replace('agent: assessor', 'agent: spare'),
    );
    save({ action: 'updated', id: 'reviewer', input: { cli: 'fake', model: 'reviewer' } });
    expect(watcher.current.templates.has('dev')).toBe(true);
    const broken = save({
      action: 'updated',
      id: 'spare',
      input: { cli: 'cursor-agent', model: 'auto' },
    });
    // The template, and the repo whose Runs use it, with where each problem is.
    expect(broken.warnings).toEqual([
      expect.stringMatching(/^workflows\/dev\.yaml: .*Agent spare 的 CLI cursor-agent 不支持/),
      'config.yaml#backlog.repos.demo: 模板 dev 不存在或无效',
    ]);
    expect(watcher.current.templates.has('dev')).toBe(false);
  });

  it('saves all the same when the configuration then fails to load, and says so first', () => {
    const { paths, watcher, text } = home();
    // config.yaml broken between the check of the edited file and the reload.
    const deps = agentEditDeps(watcher, paths.agentsFile);
    const breaking = {
      ...deps,
      reload: () => {
        writeFile(paths.configFile, 'backlog: [\n');
        return deps.reload();
      },
    };
    const saved = saveAgent(breaking, {
      action: 'updated',
      id: 'reviewer',
      input: { cli: 'codex', model: 'gpt-5.5', permission: 'safe' },
    });
    expect(saved.reloaded).toBe(false);
    expect(saved.warnings[0]).toMatch(
      /^agents\.yaml 已经保存，但重新加载配置失败了，Master 仍在用上一份有效配置；配置能加载之后这次改动才生效：.*config\.yaml/,
    );
    // The entry's own warning comes after it.
    expect(saved.warnings.slice(1)).toEqual([
      expect.stringMatching(/^Codex 没有「只改文件、不执行命令」的模式/),
    ]);
    expect(text()).toContain('  reviewer:\n    cli: codex\n');
    // The configuration loaded before stays in use until config.yaml loads again.
    expect(watcher.current.agents.get('reviewer')?.cli).toBe('fake');
    writeFile(paths.configFile, CONFIG);
    expect(watcher.reload()).toBe(true);
    expect(watcher.current.agents.get('reviewer')?.cli).toBe('codex');

    // A delete likewise.
    const deleted = saveAgent(breaking, { action: 'deleted', id: 'spare' });
    expect(deleted.reloaded).toBe(false);
    expect(deleted.warnings).toEqual([expect.stringMatching(/^agents\.yaml 已经保存/)]);
    expect(text()).not.toContain('spare');

    expect(reloadFailedWarning('')).toBe(
      'agents.yaml 已经保存，但重新加载配置失败了，Master 仍在用上一份有效配置；配置能加载之后这次改动才生效',
    );
    setLang('en');
    expect(reloadFailedWarning('config.yaml: bad')).toBe(
      'agents.yaml was saved, but loading the configuration again failed, so the Master still uses the last configuration that loaded; the change takes effect once the configuration loads: config.yaml: bad',
    );
  });

  it('refuses to touch agents.yaml while the configuration does not load', () => {
    const { paths, watcher, save, text } = home();
    writeFile(paths.agentsFile, 'agents: [\n');
    expect(watcher.reload()).toBe(false);
    writeFile(paths.agentsFile, AGENTS);
    expect(() => save({ action: 'deleted', id: 'spare' })).toThrow(AgentEditConflict);
    expect(() => save({ action: 'deleted', id: 'spare' })).toThrow(/^配置现在加载不了/);
    expect(text()).toBe(AGENTS);
    // agents that is not a mapping loads, the agents all invalid; nothing to edit either.
    const { paths: other, save: saveOther } = home();
    writeFile(other.agentsFile, 'agents: [a]\n');
    expect(() =>
      saveOther({ action: 'created', id: 'a', input: { cli: 'fake', model: 'a' } }),
    ).toThrow(AgentEditConflict);
    expect(readFileSync(other.agentsFile, 'utf8')).toBe('agents: [a]\n');
  });

  it('tells the problems and the uses in English', () => {
    // The Master's language is config.yaml's, set again by every load.
    const { paths, watcher, save } = home();
    writeFile(paths.configFile, `language: en\n${CONFIG}`);
    expect(watcher.reload()).toBe(true);
    expect(
      refusal(() =>
        save({
          action: 'created',
          id: 'new',
          input: { cli: 'cursor-agent', model: 'a', effort: 'low' },
        }),
      ),
    ).toEqual([
      "cursor-agent's effort is part of the model name (e.g. grok-4.7-high): put it in model and do not set the effort field",
    ]);
    expect(() => save({ action: 'deleted', id: 'coder' })).toThrow(
      'Agent coder is in use and cannot be deleted: stage implement of template dev (workflows/dev.yaml). Have these use another agent first, or only disable it (enabled: false)',
    );
    const disabled = save({
      action: 'updated',
      id: 'scout',
      input: { cli: 'fake', model: 'scout', enabled: false },
    });
    expect(disabled.notice).toBe(
      'Agent scout is disabled; until it is enabled again, the templates and requirements sources that use it are disabled too: the scout of repo demo (backlog.repos.demo.scout.agent in config.yaml)',
    );
    expect(disabled.notice).not.toMatch(/[一-鿿]/);
  });
});
