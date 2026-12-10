import { type ReactNode, useEffect } from 'react';
import type { AgentOutageView, ConfigView, RepoView, RunSummary } from '../../../src/api/types.js';
import {
  DISK_CHECK_MS,
  ITERATION_OPEN_STATUSES,
  type TargetRepairState,
} from '../../../src/config/flow.js';
import { t } from '../../../src/i18n.js';
import type { HostPlatform, Repo } from '../../../src/store/types.js';
import { AgentProblemsPanel } from '../components/AgentProblems.js';
import { IterationCard } from '../components/IterationCard.js';
import { Badge, CheckLinks, Empty, ErrorBox, Pre } from '../components/ui.js';
import { api } from '../lib/api.js';
import {
  AVAILABILITY_REFRESH_MS,
  availabilityOutdatedBy,
  sleepTip,
  sleepTipNotes,
  sleepTipTitle,
} from '../lib/availability.js';
import { repoSourceOf } from '../lib/config.js';
import {
  disksOutdatedBy,
  lowDiskAlso,
  lowDisks,
  lowDisksNote,
  lowDisksTitle,
  lowDiskTitle,
} from '../lib/disks.js';
import {
  countRunFilters,
  effectiveRunFilter,
  filterRuns,
  homeSections,
  RUN_STATUS_FILTERS,
  type RunListFilter,
  type RunStatusFilter,
  runListHref,
  useRunListFilter,
} from '../lib/filters.js';
import {
  BLOCK_KIND,
  blockKindText,
  formatRunCost,
  formatSpan,
  formatTime,
  goalTitle,
  messageExcerpt,
  RUN_STATUS,
} from '../lib/format.js';
import { useReloadOn, useResource, useTick } from '../lib/hooks.js';
import { iterationsOutdatedBy, openIterations } from '../lib/iterations.js';
import {
  outageError,
  outageErrorSummary,
  outageStatusText,
  outagesNote,
  outagesOutdatedBy,
  outagesTitle,
  outageTitle,
} from '../lib/outages.js';
import {
  agentsOutOfQuota,
  quotasNote,
  quotasOutdatedBy,
  quotasTitle,
  quotaTitle,
} from '../lib/quota.js';
import { href } from '../lib/router.js';
import {
  conflictWaitText,
  diskWaitCardText,
  fixesTargetHint,
  fixesTargetLabel,
  maxRunsWaitText,
  prWaitHint,
  prWaitTitle,
  queueRanks,
  rateLimitText,
  runPlatform,
  runStatusBadge,
  targetWaitText,
  waitingForPr,
} from '../lib/runs.js';
import {
  brokenRepos,
  brokenReposNote,
  brokenReposTitle,
  brokenRepoText,
  targetBrokenSince,
  targetRepairLine,
} from '../lib/target-health.js';

export function HomePage({
  runs,
  repos,
  maxRuns,
  config,
}: {
  runs: RunSummary[];
  /** With whether each one's target branch is broken by itself, reloaded on its events. */
  repos: RepoView[];
  /** config.yaml's `concurrency.max_runs`; null = no limit, or the configuration is not loaded. */
  maxRuns: number | null;
  /** Where repos' requirements come from, for the code host of a Run of no issue. */
  config: Pick<ConfigView, 'repoSources'> | undefined;
}) {
  const filter = effectiveRunFilter(
    useRunListFilter(),
    repos.map((repo) => repo.id),
  );
  const counts = countRunFilters(filterRuns(runs, { status: 'all', repoId: filter.repoId }));
  const sections = homeSections(runs, filter, maxRuns);
  // The queue is global. Ranks come from every run, not the filtered list.
  const ranks = queueRanks(runs);
  const repoName = (id: string) => repos.find((r) => r.id === id)?.name ?? id;
  /** The code host the Run goes with: GitLab's words (MR !N) for its merge request there. */
  const platformOf = (run: RunSummary) =>
    runPlatform(run, config ? repoSourceOf(config, repoName(run.repoId)) : null);
  useTick(
    1000,
    sections.some((section) => section.id === 'running' && section.runs.length > 0),
  );

  if (runs.length === 0) {
    return (
      <div className="home">
        <AgentProblemsPanel />
        <DisksPanel />
        <TargetBrokenPanel repos={repos} runs={runs} />
        <OutagesPanel />
        <QuotasPanel />
        <SleepPanel />
        <OpenIterations repoId={null} />
        <Empty>
          {t({
            zh: (
              <>
                还没有 Run。Run 从 GitHub、GitLab 或 Gitea 的 issue、或本地提案池来：
                {repos.length === 0 ? (
                  <>
                    先<a href={href.repos}>登记仓库</a>，再
                  </>
                ) : null}
                在 GitHub、GitLab 或 Gitea 上提 issue 并加上 <code>ares1:ready</code>
                ；不接这些平台的仓库由 AI 侦察写本地提案，采纳后建 Run。需求来源、issue 和本地提案见
                <a href={href.issues}>「需求」页</a>。
              </>
            ),
            en: (
              <>
                No Runs yet. Runs come from GitHub, GitLab or Gitea issues or the local backlog:{' '}
                {repos.length === 0 ? (
                  <>
                    <a href={href.repos}>register a repo</a>, then{' '}
                  </>
                ) : null}
                open an issue on GitHub, GitLab or Gitea labeled <code>ares1:ready</code>; for a
                repo on none of them, the AI scout writes local proposals, which become Runs once
                accepted. Where requirements come from, the issues and the local proposals are on
                the <a href={href.issues}>Issues</a> page.
              </>
            ),
          })}
        </Empty>
      </div>
    );
  }

  const card = (run: RunSummary, extra?: ReactNode) => (
    <RunCard
      key={run.id}
      run={run}
      repo={repoName(run.repoId)}
      platform={platformOf(run)}
      extra={extra}
      after={waitingForPr(run) ? <PrWaitNote run={run} platform={platformOf(run)} /> : undefined}
    />
  );

  return (
    <div className="home">
      <AgentProblemsPanel />
      <DisksPanel />
      <TargetBrokenPanel repos={repos} runs={runs} />
      <OutagesPanel />
      <QuotasPanel />
      <SleepPanel />
      <RunFilters filter={filter} counts={counts} repos={repos} />
      <OpenIterations repoId={filter.repoId} />
      {sections.length === 0 ? (
        <Empty>{t({ zh: '没有符合条件的 Run。', en: 'No Runs match.' })}</Empty>
      ) : (
        sections.map((section) => (
          <Section
            key={section.id}
            title={section.title}
            count={section.runs.length}
            highlight={section.highlight}
            note={section.note}
          >
            {section.runs.length === 0 ? (
              <Empty>{section.emptyText}</Empty>
            ) : (
              section.runs.map((run) =>
                card(
                  run,
                  section.id === 'queued'
                    ? queueExtra(run, ranks.get(run.id), maxRuns)
                    : section.id === 'attention'
                      ? attentionExtra(run, platformOf(run))
                      : undefined,
                ),
              )
            )}
          </Section>
        ))
      )}
    </div>
  );
}

/**
 * The repos whose target branch is broken by itself now, each with the commit and the command
 * that fails on it (or the platform whose CI fails, its failed checks linked there), since when,
 * leading to the Repos page, and the requirement the Master filed to fix it: those waiting for a
 * human to accept it first. Nothing when every one's is ok.
 */
function TargetBrokenPanel(props: {
  repos: readonly RepoView[];
  /** Every Run, for the status of a repair's Run. */
  runs: readonly RunSummary[];
}) {
  const broken = brokenRepos(props.repos);
  // How long each has lasted goes on counting between events.
  useTick(30_000, broken.length > 0);
  if (broken.length === 0) return null;
  return (
    <section className="panel panel-attention targets-broken" aria-live="polite">
      <h2>{brokenReposTitle(broken.length)}</h2>
      <ul className="target-broken-list">
        {broken.map((repo) => {
          // Broken by the CI on its code host, the failed checks link there, after the line.
          const line = brokenRepoText(repo);
          return (
            <li key={repo.repoId} className="target-broken-row">
              <a href={href.repos}>{line.before}</a>
              <CheckLinks checks={line.checks} />
              {line.after}
              <span className="hint"> {targetBrokenSince(repo.health)}</span>
              {repo.repair && <TargetRepairNote repair={repo.repair} runs={props.runs} />}
            </li>
          );
        })}
      </ul>
      <p className="hint">{brokenReposNote(broken)}</p>
    </section>
  );
}

/**
 * The requirement to fix a broken repo's target branch, under the repo: its issue or proposal,
 * linked, and whether it waits for you to accept it (catching the eye) or its Run is at it.
 */
function TargetRepairNote(props: { repair: TargetRepairState; runs: readonly RunSummary[] }) {
  const line = targetRepairLine(props.repair);
  const run = line.runId ? props.runs.find((r) => r.id === line.runId) : undefined;
  return (
    <div className={line.waiting ? 'target-repair target-repair-waiting' : 'target-repair'}>
      {line.external ? (
        <a href={line.href} target="_blank" rel="noreferrer">
          {line.name}
        </a>
      ) : (
        <a href={line.href}>{line.name}</a>
      )}{' '}
      {line.status}
      {line.runId && (
        <>
          {' '}
          <a href={href.run(line.runId)}>Run {line.runId}</a>
          {run && (
            <>
              {' '}
              <Badge tone={RUN_STATUS[run.status].tone}>{RUN_STATUS[run.status].label}</Badge>
            </>
          )}
        </>
      )}
    </div>
  );
}

/**
 * The agents that cannot reach their API now, each since when, how long, whether you were told and
 * its latest error; nothing when every agent reaches its API. Nobody needs to act: their Runs and
 * scouts wait in place and go on by themselves.
 */
function OutagesPanel() {
  const outages = useResource(() => api.outages(), 'agent-outages');
  useReloadOn(outages.reload, (e) => outagesOutdatedBy(e.type));
  const list = outages.data ?? [];
  // How long each has lasted goes on counting between events.
  useTick(30_000, list.length > 0);
  if (!outages.data) return <ErrorBox>{outages.error}</ErrorBox>;
  if (list.length === 0) return null;
  const now = new Date();
  return (
    <section className="panel panel-attention outages" aria-live="polite">
      <h2>{outagesTitle(list.length)}</h2>
      <ul className="outage-list">
        {list.map((outage) => (
          <OutageRow key={outage.agentId} outage={outage} now={now} />
        ))}
      </ul>
      <p className="hint outages-note">{outagesNote()}</p>
    </section>
  );
}

/**
 * The agents out of quota or rate-limited now, each since when and when it is expected back;
 * nothing when none is. Nobody needs to act: their Runs and scouts wait in place and go on by
 * themselves.
 */
function QuotasPanel() {
  const agents = useResource(() => api.agents(), 'agents');
  useReloadOn(agents.reload, quotasOutdatedBy, 500);
  // Gone once the quota is expected back, between events too.
  useTick(30_000, agents.data?.some((a) => a.quota !== null) ?? false);
  if (!agents.data) return <ErrorBox>{agents.error}</ErrorBox>;
  const now = new Date();
  const rows = agentsOutOfQuota(agents.data, now);
  if (rows.length === 0) return null;
  return (
    <section className="panel panel-attention quotas" aria-live="polite">
      <h2>{quotasTitle(rows.length)}</h2>
      <ul className="quota-list">
        {rows.map((row) => (
          <li key={row.agentId} className="quota">
            {quotaTitle(row, now)}
          </li>
        ))}
      </ul>
      <p className="hint quotas-note">{quotasNote()}</p>
    </section>
  );
}

/**
 * The disks low on room now, each with how much is left of how much and since when, the other
 * paths on it, and what to do; nothing when none is, nor when the health cannot be loaded.
 */
function DisksPanel() {
  const health = useResource(() => api.health(), 'health');
  useReloadOn(health.reload, (e) => disksOutdatedBy(e.type));
  const low = lowDisks(health.data?.disks);
  // The room left changes between the two events: read again as often as the Master looks.
  const watching = low.length > 0;
  const { reload } = health;
  useEffect(() => {
    if (!watching) return;
    const timer = setInterval(reload, DISK_CHECK_MS);
    return () => clearInterval(timer);
  }, [watching, reload]);
  if (low.length === 0) return null;
  const now = new Date();
  return (
    <section className="panel panel-attention disks-low" aria-live="polite">
      <h2>{lowDisksTitle(low.length)}</h2>
      <ul className="disk-list">
        {low.map((disk) => {
          const also = lowDiskAlso(disk);
          return (
            <li key={disk.key} className="disk">
              <div className="disk-title">{lowDiskTitle(disk, now)}</div>
              {also && <div className="hint">{also}</div>}
            </li>
          );
        })}
      </ul>
      <p className="hint disks-note">{lowDisksNote()}</p>
    </section>
  );
}

/** One agent's outage: since when, how long, and the latest error, the whole of it when opened. */
function OutageRow({ outage, now }: { outage: AgentOutageView; now: Date }) {
  const summary = outageErrorSummary(outage);
  return (
    <li className="outage">
      <div className="outage-title">{outageTitle(outage, now)}</div>
      <div className="hint">{outageStatusText(outage, now)}</div>
      {summary &&
        (summary.more ? (
          <details className="outage-error">
            <summary>
              <code>{summary.text}</code>
            </summary>
            <Pre>{outageError(outage)}</Pre>
          </details>
        ) : (
          <div className="outage-error">
            <code>{summary.text}</code>
          </div>
        ))}
    </li>
  );
}

/**
 * When the machine slept with work switched on for more than SLEEP_TIP_SHARE of the last 24 hours:
 * how long, how much work that cost, why the Master did not keep it awake if it could not, and
 * what to do. Nothing otherwise, nor when the figures cannot be loaded: the stats page shows them.
 */
function SleepPanel() {
  // The day ends now: a night's sleep leaves the last 24 hours as the day goes on.
  const tick = useTick(AVAILABILITY_REFRESH_MS);
  const availability = useResource(() => api.availability(), `availability:${tick}`);
  const health = useResource(() => api.health(), 'health');
  useReloadOn(
    () => {
      availability.reload();
      health.reload();
    },
    (e) => availabilityOutdatedBy(e.type),
  );
  const tip = availability.data ? sleepTip(availability.data.day) : null;
  if (!tip) return null;
  return (
    <section className="panel panel-attention sleep-tip" aria-live="polite">
      <h2>{sleepTipTitle()}</h2>
      <p>{tip}</p>
      {sleepTipNotes(health.data?.keepAwake).map((note) => (
        <p key={note} className="hint">
          {note}
        </p>
      ))}
      <p className="hint">
        <a href={href.stats}>
          {t({
            zh: '在统计页看最近 7 天能干活的时间',
            en: 'Time able to work over the last 7 days, on the Stats page',
          })}
        </a>
      </p>
    </section>
  );
}

/**
 * The iterations not over (waiting to be accepted, under way or blocked), of the repo the Runs are
 * filtered by or of all, each with its progress and what blocks it; nothing when there are none.
 */
function OpenIterations({ repoId }: { repoId: string | null }) {
  const iterations = useResource(
    () => api.iterations({ status: ITERATION_OPEN_STATUSES }),
    'open-iterations',
  );
  useReloadOn(iterations.reload, (e) => iterationsOutdatedBy(e.type));
  if (!iterations.data) return <ErrorBox>{iterations.error}</ErrorBox>;
  const list = openIterations(iterations.data, repoId);
  if (list.length === 0) return null;
  return (
    <Section
      title={t({ zh: '进行中的迭代', en: 'Iterations in progress' })}
      count={list.length}
      highlight={list.some((it) => it.status === 'blocked')}
      note={t({
        zh: '每个迭代是围绕一个大目标的一组需求，按依赖顺序开工',
        en: 'Each is a set of requirements around one larger goal, started in the order of their dependencies',
      })}
    >
      {list.map((it) => (
        <IterationCard key={it.id} iteration={it} />
      ))}
    </Section>
  );
}

function queueExtra(run: RunSummary, rank: number | undefined, maxRuns: number | null): ReactNode {
  if (rank === undefined) return null;
  const place = t({ zh: `第 ${rank} 个执行`, en: `#${rank} in line` });
  if (
    !run.rateLimited &&
    !run.waitingForMaxRuns &&
    !run.waitingForConflict &&
    !run.waitingForTarget &&
    !run.waitingForDisk
  ) {
    return <div className="run-card-note">{place}</div>;
  }
  // Text only: the card is a link, and the Run waited for is linked from the Run's page.
  return (
    <div className="run-card-note">
      <div className="run-card-note-title">{place}</div>
      {run.rateLimited && (
        <div className="run-card-note-detail">{rateLimitText(run.rateLimited)}</div>
      )}
      {run.waitingForDisk && (
        <div className="run-card-note-detail">{diskWaitCardText(run.waitingForDisk)}</div>
      )}
      {run.waitingForTarget && (
        <div className="run-card-note-detail">{targetWaitText(run.waitingForTarget)}</div>
      )}
      {run.waitingForConflict && (
        <div className="run-card-note-detail">{conflictWaitText(run.waitingForConflict)}</div>
      )}
      {run.waitingForMaxRuns && (
        <div className="run-card-note-detail">{maxRunsWaitText(maxRuns)}</div>
      )}
    </div>
  );
}

/**
 * A Run waiting for its pull request: 「等 PR 合并 #N」 linking to it on GitHub, 「等 MR 合并 !N」 on
 * GitLab (`platform`). Rendered after the card's link to the Run, since a link cannot sit inside
 * another.
 */
function PrWaitNote({ run, platform }: { run: RunSummary; platform: HostPlatform }) {
  return (
    <div className="run-card-note run-card-after">
      <div className="run-card-note-title">
        {run.pr ? (
          <a href={run.pr.url} target="_blank" rel="noreferrer">
            {prWaitTitle(run, platform)}
          </a>
        ) : (
          prWaitTitle(run, platform)
        )}
      </div>
      <div className="run-card-note-detail">{prWaitHint(platform)}</div>
    </div>
  );
}

/** `platform`: the code host the Run goes with, whose words name a block of its pull request. */
function attentionExtra(run: RunSummary, platform: HostPlatform): ReactNode {
  // Said after the card's link (PrWaitNote), with the link to the pull request.
  if (waitingForPr(run)) return null;
  if (run.status === 'waiting_approval') {
    return (
      <div className="run-card-note">
        {t({ zh: '等待审批：', en: 'Waiting for approval: ' })}
        {run.currentStage?.name ?? ''}
      </div>
    );
  }
  if (run.blocked) {
    return (
      <div className="run-card-note" title={run.blocked.message}>
        <div className="run-card-note-title">
          {run.blocked.kind === 'discussion'
            ? t({
                zh: '需求待讨论，等你回复',
                en: 'Requirement under discussion, waiting for your reply',
              })
            : run.blocked.kind === 'untrusted_issue'
              ? BLOCK_KIND.untrusted_issue
              : t({
                  zh: `卡住：${blockKindText(run.blocked.kind, platform)}`,
                  en: `Stuck: ${blockKindText(run.blocked.kind, platform)}`,
                })}
        </div>
        <div className="run-card-note-detail">{messageExcerpt(run.blocked.message)}</div>
      </div>
    );
  }
  return <div className="run-card-note">{t({ zh: '卡住了', en: 'Stuck' })}</div>;
}

function RunFilters(props: {
  filter: RunListFilter;
  counts: Record<RunStatusFilter, number>;
  repos: Repo[];
}) {
  const { filter, counts, repos } = props;
  return (
    <div className="run-filters">
      <nav className="filter-row" aria-label={t({ zh: '按状态筛选', en: 'Filter by status' })}>
        {RUN_STATUS_FILTERS.map((item) => (
          <a
            key={item.id}
            href={runListHref({ status: item.id, repoId: filter.repoId })}
            className={filter.status === item.id ? 'filter-chip active' : 'filter-chip'}
            aria-current={filter.status === item.id ? 'page' : undefined}
          >
            {item.label}
            <span className="filter-count">{counts[item.id]}</span>
          </a>
        ))}
      </nav>
      {repos.length > 1 && (
        <nav className="filter-row" aria-label={t({ zh: '按仓库筛选', en: 'Filter by repo' })}>
          <a
            href={runListHref({ status: filter.status, repoId: null })}
            className={filter.repoId === null ? 'filter-chip active' : 'filter-chip'}
            aria-current={filter.repoId === null ? 'page' : undefined}
          >
            {t({ zh: '全部仓库', en: 'All repos' })}
          </a>
          {repos.map((repo) => (
            <a
              key={repo.id}
              href={runListHref({ status: filter.status, repoId: repo.id })}
              className={filter.repoId === repo.id ? 'filter-chip active' : 'filter-chip'}
              aria-current={filter.repoId === repo.id ? 'page' : undefined}
            >
              {repo.name}
            </a>
          ))}
        </nav>
      )}
    </div>
  );
}

function Section(props: {
  title: string;
  count: number;
  highlight?: boolean;
  note?: string;
  children: ReactNode;
}) {
  return (
    <section className={`section ${props.highlight && props.count > 0 ? 'section-highlight' : ''}`}>
      <h2>
        {props.title}
        {props.count > 0 && <span className="count">{props.count}</span>}
        {props.note && <span className="hint section-note">{props.note}</span>}
      </h2>
      <div className="run-list">{props.children}</div>
    </section>
  );
}

function RunCard(props: {
  run: RunSummary;
  repo: string;
  /** The code host the Run goes with, whose words its badge uses while it waits for a merge. */
  platform: HostPlatform;
  /** Inside the link to the Run. */
  extra?: ReactNode;
  /** Below it, outside the link: for content with links of its own. */
  after?: ReactNode;
}) {
  const { run, repo, extra, after } = props;
  const status = runStatusBadge(run, props.platform);
  const finished = run.finishedAt !== null;
  return (
    <div className="run-card">
      <a className="run-card-link" href={href.run(run.id)}>
        <div className="run-card-top">
          <Badge tone={status.tone}>{status.label}</Badge>
          {run.fixesTarget && (
            <span title={fixesTargetHint()}>
              <Badge tone="attention">{fixesTargetLabel()}</Badge>
            </span>
          )}
          <span className="run-card-goal">{goalTitle(run.goal)}</span>
        </div>
        <div className="run-card-meta">
          <span>{repo}</span>
          {run.issue && <span>issue #{run.issue.number}</span>}
          <span>{run.templateName}</span>
          {run.currentStage && !finished && (
            <span>
              {run.currentStage.name}
              {run.currentStage.round > 1
                ? t({
                    zh: `（第 ${run.currentStage.round} 轮）`,
                    en: ` (round ${run.currentStage.round})`,
                  })
                : ''}
            </span>
          )}
          <span>{formatRunCost(run.costUsd, run.costUnknown)}</span>
          <span title={run.createdAt}>
            {formatTime(run.createdAt)}
            {run.status === 'running' || finished
              ? ` · ${formatSpan(run.createdAt, run.finishedAt)}`
              : ''}
          </span>
        </div>
        {extra}
      </a>
      {after}
    </div>
  );
}
