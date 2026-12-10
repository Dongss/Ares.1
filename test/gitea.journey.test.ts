// A repo's requirements on Gitea from start to end, through every part of Gitea's support at once:
// the config, the client (FakeGitea in its place), the bridge, the pull requests (deliver: pr) and
// the CI of the target branch (watch_ci). An ares1:ready issue becomes a Run whose pull request a
// writer sends back and then merges on Gitea, the Run completing and its issue closed; then the
// CI fails on the commit the merge put on the target branch: the Run queued meanwhile waits while
// the issue the Master files to fix it gets a Run of its own, whose pull request is merged; once
// the CI passes on that commit, the branch is fixed and the waiting Run goes on, the breakage and
// the fix each told once. In English, nothing the Master sends Gitea is in Chinese, names the home
// directory or gives the value of a repo variable.

import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  TARGET_HEALTH_EVENTS,
  TARGET_REPAIR_CANCELLED_EVENT,
  TARGET_REPAIR_CLOSED_EVENT,
  TARGET_WAIT_EVENT,
  targetBranchHealth,
} from '../src/config/flow.js';
import { writeRepoEnv } from '../src/config/repo-env.js';
import { type GiteaCommitStatus, giteaChecks } from '../src/gitea/client.js';
import { isMasterComment, LABELS, parseTargetRepair } from '../src/github/issues.js';
import type { ReviewState } from '../src/host/code-host.js';
import { setLang } from '../src/i18n.js';
import type { Run } from '../src/store/types.js';
import {
  done,
  type FakeAuthor,
  FakeGitea,
  type FakePull,
  type FakeReview,
  GITEA_WRITER,
  git,
  type Harness,
  harness,
  TEST_WORKFLOW_YAML,
  waitFor,
  writeFile,
} from './helpers.js';

type Lang = 'zh' | 'en';

/**
 * demo on Gitea, in `lang`: its Runs' work reaches the protected target branch through pull
 * requests only, the CI Gitea runs on that branch's head counts as a check of it, auto-accept takes
 * low risks (the issue to fix the branch is one), Runs open their pull request without waiting for
 * a human's approval of the merge (a human reviews and merges it on Gitea), and the system channel
 * is on, so that what is notified shows.
 */
const config = (lang: Lang) => `language: ${lang}
notify:
  system: true
gitea:
  url: https://gitea.example.com
  repos:
    demo:
      issues_repo: org/demo
      template: dev
      push: true
      deliver: pr
      watch_ci: true
      auto_accept:
        max_risk: low
      # With deliver: pr, auto_merge only drops the approval at the start of the merge stage: the
      # Run pushes its branch and opens its pull request without waiting for one. Nothing merges
      # by itself: the pull request is still reviewed and merged by a human on Gitea.
      auto_merge: true
`;

/** The test template with its names in English. */
const ENGLISH_WORKFLOW = TEST_WORKFLOW_YAML.replace('测试流程', 'Test flow')
  .replace('编码', 'Coding')
  .replace('评审', 'Review')
  .replace('合并', 'Merge');

const CJK = /[　-〿一-鿿＀-￯]/;

/** The value of the repo's variable TOKEN. */
const SECRET = 'gitea-journey-secret-7e6d5c4b';
/** A file in the home directory that people name in what they write. */
const NOTES = join(homedir(), 'notes', 'feature.md');

/**
 * FakeGitea that also keeps every text the Master sends it, oldest first: the labels'
 * descriptions, the issues it opens and edits, its comments, the pull requests it opens and what
 * it says as it closes one.
 */
class RecordingGitea extends FakeGitea {
  readonly written: string[] = [];

  override async ensureLabels(...args: Parameters<FakeGitea['ensureLabels']>) {
    this.written.push(...args[1].map((label) => label.description));
    return super.ensureLabels(...args);
  }

  override async createIssue(...args: Parameters<FakeGitea['createIssue']>) {
    this.written.push(args[1].title, args[1].body);
    return super.createIssue(...args);
  }

  override async editIssue(...args: Parameters<FakeGitea['editIssue']>) {
    this.written.push(args[2].body);
    return super.editIssue(...args);
  }

  override async comment(...args: Parameters<FakeGitea['comment']>) {
    this.written.push(args[2]);
    return super.comment(...args);
  }

  override async createChangeRequest(...args: Parameters<FakeGitea['createChangeRequest']>) {
    this.written.push(args[1].title, args[1].body);
    return super.createChangeRequest(...args);
  }

  override async closeChangeRequest(...args: Parameters<FakeGitea['closeChangeRequest']>) {
    this.written.push(args[2]);
    return super.closeChangeRequest(...args);
  }
}

let h: Harness | undefined;

afterEach(async () => {
  setLang('zh');
  await h?.close();
  h = undefined;
});

/** A review `who` submits on the pull request's head as it is now. */
const reviewBy = (who: FakeAuthor, state: ReviewState, body: string): FakeReview => ({
  author: who.login,
  association: who.association,
  permission: who.permission,
  state,
  body,
});

/** The commit statuses Gitea Actions sets on a commit: lint passed, test as `test` says. */
const ci = (test: 'pending' | 'success' | 'failure'): GiteaCommitStatus[] => [
  { id: 1, status: 'success', context: 'lint', target_url: '/org/demo/actions/runs/7/jobs/21' },
  { id: 2, status: test, context: 'test', target_url: '/org/demo/actions/runs/7/jobs/22' },
];

/** The failed check as the records and the waits link it. */
function failedCheck() {
  const at = { url: 'https://gitea.example.com', repo: 'org/demo', sha: 'c0ffee' };
  const failed = giteaChecks(ci('failure'), at).find((c) => c.failed);
  if (!failed) throw new Error('no failed check');
  return { name: failed.name, url: failed.url, conclusion: failed.conclusion };
}

const eventsOfType = (t: Harness, type: string) => t.master.store.listEventsOfType(type, '');
/** The Run's events of `type`, their data, oldest first. */
const runEvents = (t: Harness, run: Run, type: string) =>
  t.master.store
    .listEvents(run.id)
    .filter((e) => e.type === type)
    .map((e) => e.data);
/** How many times the Run started executing. */
const starts = (t: Harness, run: Run) =>
  runEvents(t, run, 'run.status').filter((d) => d.status === 'running').length;
const health = (t: Harness) =>
  targetBranchHealth(
    TARGET_HEALTH_EVENTS.flatMap((type) => eventsOfType(t, type)),
    'demo',
  );
const main = (t: Harness) => git(t.repoDir, 'rev-parse', 'main');

/** The Run of the issue numbered `n`: its only one. */
function issueRun(t: Harness, n: number): Run {
  const runs = t.master.store.listRuns().filter((r) => r.issue?.number === n);
  expect(runs).toHaveLength(1);
  return runs[0] as Run;
}

/**
 * Waits until the Run is done and waits for its pull request to be merged, with a head other than
 * `before` when given (its work after a rework), and returns it.
 */
async function waitsForPr(t: Harness, run: Run, before?: string | null): Promise<Run> {
  await waitFor(() => {
    const now = t.master.store.getRun(run.id);
    return now.status === 'blocked' && now.blocked?.kind === 'pr_open' && now.headCommit !== before;
  }, `run ${run.id} to wait for its pull request`);
  return t.master.store.getRun(run.id);
}

/** The pull request from the Run's branch. */
function pullOf(ge: FakeGitea, run: Run): FakePull {
  const pull = [...ge.pulls.values()].find((p) => p.headRefName === run.branch);
  if (!pull) throw new Error(`no pull request from ${run.branch}`);
  return pull;
}

/**
 * The commit Gitea's squash of the Run's pull request puts on the target branch: the files of the
 * Run's head on top of main, made without moving the local main.
 */
const squashOf = (t: Harness, run: Run) =>
  git(t.repoDir, 'commit-tree', `${run.headCommit}^{tree}`, '-p', 'main', '-m', 'Squash PR');

interface Journey {
  t: Harness;
  ge: RecordingGitea;
  /** The titles of the notifications about the target branch, oldest first. */
  told: string[];
  /**
   * The Run of the first issue, of the issue to fix main, and of the one queued meanwhile, as they
   * ended.
   */
  runs: { first: Run; fix: Run; queued: Run };
}

/**
 * The whole journey in `lang`, checking each step on the way: the first issue's Run reworked on a
 * writer's request and merged on Gitea; the target branch broken by its CI, the issue to fix it
 * filed and accepted, the Run queued meanwhile waiting; the fix merged and the CI passing on it, the
 * branch fixed and the waiting Run merged in turn. The issues people write name a file in the home
 * directory and give the repo variable's value; so do the coder's summaries and the failed check's
 * log, for the Master to leave out of what it publishes.
 */
async function journey(lang: Lang): Promise<Journey> {
  setLang(lang);
  const say = (zh: string, en: string) => (lang === 'en' ? en : zh);
  const ge = new RecordingGitea();
  const sent: string[] = [];
  const t = await harness({
    config: config(lang),
    workflow: lang === 'en' ? ENGLISH_WORKFLOW : TEST_WORKFLOW_YAML,
    gitea: ge,
    master: { notice: (title) => sent.push(title) },
  });
  h = t;
  const { engine, store } = t.master;
  const bridge = t.master.giteaIssues;
  writeRepoEnv(t.master.paths, t.repo.id, { TOKEN: SECRET });
  // Each round writes feature.txt anew, so that each delivers a new commit.
  const prompts = new Map<string, string[]>();
  t.scripts.coder = (ctx) => {
    const run = store.listRuns().find((r) => r.worktreePath === ctx.input.workdir);
    if (!run) throw new Error(`no Run works in ${ctx.input.workdir}`);
    const mine = [...(prompts.get(run.id) ?? []), ctx.input.prompt];
    prompts.set(run.id, mine);
    writeFile(join(ctx.input.workdir, 'feature.txt'), `ok\n${run.id} ${mine.length}\n`);
    return done(
      say(
        `照 ${NOTES} 写了 feature.txt，TOKEN=${SECRET}`,
        `Wrote feature.txt as ${NOTES} says, TOKEN=${SECRET}`,
      ),
    );
  };
  t.scripts.reviewer = () => ({
    finalMessage: `\`\`\`json\n${JSON.stringify({ summary: say('没问题', 'Looks good'), issues: [] })}\n\`\`\``,
  });
  /** Looks at Gitea as the bridge's timer would. */
  const poll = async () => {
    await bridge.sync();
    await bridge.poll();
  };

  // A human's ready issue: its Run is done and opens a pull request into main.
  const firstIssue = ge.add({
    title: say('加 feature', 'Add a feature'),
    body: say(
      `照 ${NOTES} 写 feature.txt，TOKEN=${SECRET}`,
      `Write feature.txt as ${NOTES} says, TOKEN=${SECRET}`,
    ),
    labels: [LABELS.ready],
  });
  const initial = main(t);
  await poll();
  const first = issueRun(t, firstIssue.number);
  expect(first.issue).toMatchObject({ platform: 'gitea', auto: false, attempt: 1 });
  const opened = await waitsForPr(t, first);
  await poll();
  const pr = pullOf(ge, opened);
  const ref = { number: pr.number, url: pr.url };
  expect(pr).toMatchObject({
    state: 'open',
    baseRefName: 'main',
    headRefOid: opened.headCommit,
    url: `https://gitea.example.com/org/demo/pulls/${pr.number}`,
  });
  expect(pr.body.endsWith(`\n\nCloses #${firstIssue.number}`)).toBe(true);
  expect(ge.get(firstIssue.number)).toMatchObject({ state: 'open', labels: [LABELS.needsYou] });
  expect(runEvents(t, first, 'github.pr_opened')).toEqual([
    { ...ref, head: opened.branch, base: 'main', platform: 'gitea' },
  ]);

  // A writer asks for changes: the Run goes back and pushes its rework to the same pull request.
  const request = say('feature.txt 要写上 Run 的编号', "feature.txt should give the Run's id");
  ge.reviewPull(pr.number, reviewBy(GITEA_WRITER, 'changes_requested', request));
  await poll();
  expect(runEvents(t, first, 'github.pr_rework')).toEqual([
    {
      ...ref,
      head: opened.headCommit,
      kinds: ['review'],
      reviewers: ['writer'],
      checks: [],
      platform: 'gitea',
    },
  ]);
  const reworked = await waitsForPr(t, first, opened.headCommit);
  expect(prompts.get(first.id)).toHaveLength(2);
  expect(prompts.get(first.id)?.[1]).toContain(request);
  await poll();
  expect(ge.pull(pr.number)).toMatchObject({ state: 'open', headRefOid: reworked.headCommit });
  expect(ge.remoteBranches.get(reworked.branch as string)).toBe(reworked.headCommit);
  expect(ge.pulls.size).toBe(1);
  expect(runEvents(t, first, 'github.pr_updated')).toEqual([
    { ...ref, head: reworked.headCommit, platform: 'gitea' },
  ]);

  // The writer approves the rework and merges it on Gitea, whose `Closes #1` closes the issue:
  // the Run completes, and the local main has Gitea's merge.
  ge.reviewPull(pr.number, reviewBy(GITEA_WRITER, 'approved', ''));
  expect(ge.pull(pr.number).reviewVerdict).toBe('approved');
  const merged = squashOf(t, reworked);
  ge.mergePull(pr.number, merged);
  await poll();
  const completed = await t.waitStatus(first.id, 'completed');
  expect(completed.pr).toEqual(ref);
  expect(runEvents(t, first, 'github.pr_merged')).toEqual([
    { ...ref, mergeCommit: merged, platform: 'gitea' },
  ]);
  expect(main(t)).toBe(merged);
  expect(git(t.repoDir, 'rev-parse', `${merged}^`)).toBe(initial);
  expect(ge.get(firstIssue.number)).toMatchObject({ state: 'closed', stateReason: 'completed' });
  expect(runEvents(t, first, 'github.pr_rework')).toHaveLength(1);
  expect(eventsOfType(t, 'repo.target_broken')).toEqual([]);

  // Another ready issue: its Run is queued.
  engine.hold(true);
  const queuedIssue = ge.add({
    title: say('再加一个功能', 'Add another feature'),
    body: say('feature.txt 再写一行', 'Add a line to feature.txt'),
    labels: [LABELS.ready],
  });
  await poll();
  const queued = issueRun(t, queuedIssue.number);
  expect(store.getRun(queued.id).status).toBe('queued');

  // Gitea's CI fails on the commit the merge put on main: the branch is broken (phase ci), told so
  // once, and the issue to fix it is filed on Gitea and accepted at once.
  const LOG = `> npm test\nFAIL ${join(homedir(), 'src', 'demo', 'main.test.ts')}\nTOKEN=${SECRET} was refused\n`;
  ge.setCommitStatuses(merged, ci('failure'));
  ge.setCheckLog('test', LOG);
  await poll();
  await waitFor(
    () => store.listRuns().some((r) => r.fixesTarget),
    'the Run of the issue to fix main',
  );
  const fix = store.listRuns().find((r) => r.fixesTarget) as Run;
  const [broken, ...brokenAgain] = eventsOfType(t, 'repo.target_broken');
  if (!broken) throw new Error('no repo.target_broken');
  expect(brokenAgain).toEqual([]);
  const since = broken.ts;
  expect(broken.data).toMatchObject({
    repo: 'demo',
    commit: merged,
    phase: 'ci',
    command: 'test',
    platform: 'gitea',
    checks: [failedCheck()],
  });
  expect(broken.data.outputTail).toContain('TOKEN=***');
  expect(health(t)).toMatchObject({ status: 'broken', commit: merged, phase: 'ci', since });
  expect(fix.issue).toMatchObject({ platform: 'gitea', auto: true, attempt: 1 });
  const repair = ge.get(fix.issue?.number ?? 0);
  expect(repair.labels).toEqual([LABELS.proposal, LABELS.auto, LABELS.running]);
  expect(parseTargetRepair(repair.body)).toEqual({ brokenAt: since, commit: merged });
  expect(eventsOfType(t, 'repo.target_repair_filed').map((e) => e.data)).toEqual([
    expect.objectContaining({
      repo: 'demo',
      brokenAt: since,
      commit: merged,
      source: 'gitea',
      issue: { number: repair.number, url: repair.url },
      auto: true,
      platform: 'gitea',
    }),
  ]);

  // The queued Run waits for the fix, which goes first and opens its pull request.
  engine.hold(false);
  await waitFor(
    () => runEvents(t, queued, TARGET_WAIT_EVENT).length > 0,
    'the queued Run to wait for main to be fixed',
  );
  const fixOpened = await waitsForPr(t, fix);
  await poll();
  const fixPr = pullOf(ge, fixOpened);
  expect(fixPr).toMatchObject({ state: 'open', baseRefName: 'main' });
  expect(fixPr.body.endsWith(`\n\nCloses #${repair.number}`)).toBe(true);
  const wait = {
    repo: 'demo',
    commit: merged,
    phase: 'ci',
    command: 'test',
    since,
    platform: 'gitea',
    checks: [failedCheck()],
  };
  expect(runEvents(t, queued, TARGET_WAIT_EVENT)).toEqual([wait]);
  expect(engine.waitingForTarget(store.getRun(queued.id))).toEqual(wait);
  expect(store.getRun(queued.id).status).toBe('queued');
  expect(starts(t, queued)).toBe(0);

  // A human merges the fix on Gitea. The CI has yet to pass on it: still broken, the Run waits on.
  const fixed = squashOf(t, fixOpened);
  ge.mergePull(fixPr.number, fixed);
  ge.setCommitStatuses(fixed, ci('pending'));
  await poll();
  await t.waitStatus(fix.id, 'completed');
  expect(main(t)).toBe(fixed);
  expect(ge.get(repair.number)).toMatchObject({ state: 'closed', stateReason: 'completed' });
  expect(eventsOfType(t, 'repo.target_fixed')).toEqual([]);
  expect(health(t)).toMatchObject({ status: 'broken', commit: merged, since });
  expect(store.getRun(queued.id).status).toBe('queued');
  expect(starts(t, queued)).toBe(0);

  // The CI passes on it: main is fixed, and the Run goes on from there to its own pull request.
  ge.setCommitStatuses(fixed, ci('success'));
  await poll();
  expect(eventsOfType(t, 'repo.target_fixed').map((e) => e.data)).toEqual([
    { repo: 'demo', commit: fixed, brokenAt: since, phase: 'ci', platform: 'gitea', waiting: 1 },
  ]);
  expect(health(t)).toEqual({ status: 'ok' });
  const queuedOpened = await waitsForPr(t, queued);
  expect(git(t.repoDir, 'merge-base', fixed, queuedOpened.baseCommit ?? '')).toBe(fixed);
  expect(starts(t, queued)).toBe(1);
  await poll();
  const queuedPr = pullOf(ge, queuedOpened);
  const last = squashOf(t, queuedOpened);
  ge.mergePull(queuedPr.number, last);
  await poll();
  await t.waitStatus(queued.id, 'completed');
  await engine.targetChecksIdle();
  await poll();

  // Every issue got through at its first attempt and is closed as done; nothing was redone,
  // cancelled or closed as no longer needed, and main took the work through pull requests only.
  expect(main(t)).toBe(last);
  expect(ge.issues.size).toBe(3);
  for (const issue of ge.issues.values()) {
    expect(issue).toMatchObject({ state: 'closed', stateReason: 'completed' });
    expect(issue.labels).not.toContain(LABELS.notPlanned);
  }
  expect(store.listRuns()).toHaveLength(3);
  for (const run of [first, fix, queued]) {
    expect(store.getRun(run.id)).toMatchObject({ status: 'completed', error: null });
    expect(store.getRun(run.id).issue).toMatchObject({ attempt: 1 });
  }
  expect([...ge.pulls.values()].map((p) => p.state)).toEqual(['merged', 'merged', 'merged']);
  expect(eventsOfType(t, 'repo.target_broken')).toHaveLength(1);
  expect(eventsOfType(t, 'repo.target_fixed')).toHaveLength(1);
  expect(eventsOfType(t, TARGET_REPAIR_CANCELLED_EVENT)).toEqual([]);
  expect(eventsOfType(t, TARGET_REPAIR_CLOSED_EVENT)).toEqual([]);
  expect(ge.calls).not.toContain('push main');
  expect(ge.pushes).toEqual([]);
  expect([...ge.projects]).toEqual(['org/demo']);
  expect(bridge.status().lastError).toBeNull();
  // Every comment of the Master carries the marker that tells it from a human's.
  for (const issue of ge.issues.values()) {
    for (const [i, comment] of issue.comments.entries()) {
      if (issue.commentAuthors[i] === ge.master) expect(isMasterComment(comment)).toBe(true);
    }
  }
  const told = sent.filter((title) => title.startsWith(say('目标分支', 'Target branch')));
  const latest = (run: Run) => store.getRun(run.id);
  return { t, ge, told, runs: { first: latest(first), fix: latest(fix), queued: latest(queued) } };
}

/**
 * The messages of the commits the Master pushed to Gitea: those of each Run's branch, from where
 * the Run started to what Gitea has of it.
 */
function pushedCommitMessages(j: Journey): string[] {
  return Object.values(j.runs).map((run) => {
    const head = j.ge.remoteBranches.get(run.branch ?? '');
    if (!head || !run.baseCommit) throw new Error(`nothing of ${run.id} pushed`);
    return git(j.t.repoDir, 'log', '--format=%B', `${run.baseCommit}..${head}`);
  });
}

describe('gitea journey: an issue through its pull request, a target branch its CI broke and fixed', () => {
  it('reworks and merges the pull request, waits out the broken branch until the fix is merged and passes, each way told once', async () => {
    const { ge, told, runs } = await journey('zh');
    expect(told).toEqual(['目标分支在 Gitea 上的 CI 没通过：demo', '目标分支又好了：demo']);

    // The first issue heard of its pull request, the rework it needed, and the rework pushed.
    const issue = ge.get(runs.first.issue?.number ?? 0);
    const pr = pullOf(ge, runs.first);
    const said = (part: string) => issue.comments.filter((c) => c.includes(part));
    expect(said(`已开 PR #${pr.number}，合并到 \`main\``)).toHaveLength(1);
    expect(said(`PR #${pr.number} 需要返工：@writer 要求修改`)).toHaveLength(1);
    expect(said(`返工后的提交已推送到 PR #${pr.number}：${pr.url}`)).toHaveLength(1);
    expect(pr.title).toBe('#1 加 feature');
    expect(pr.body).toContain('在 Gitea 上合并这个 PR 后 Run 会自动完成');
    // The issue to fix main says what Gitea's CI said, in Gitea's words.
    const repair = ge.get(runs.fix.issue?.number ?? 0);
    expect(repair.title).toMatch(/^修复目标分支：CI 在 [0-9a-f]{8} 上失败（test）$/);
    expect(repair.body).toContain('这是 Gitea 上跑的 CI 失败了');
    // The comments, the issue and the pull requests name no other platform.
    const comments = [...ge.issues.values()].flatMap((i) =>
      i.comments.filter((_, n) => i.commentAuthors[n] === ge.master),
    );
    const pulls = [...ge.pulls.values()].flatMap((p) => [p.title, p.body, ...p.comments]);
    expect(comments.length).toBeGreaterThan(5);
    for (const text of [...comments, repair.title, repair.body, ...pulls]) {
      expect(text).not.toContain('GitHub');
      expect(text).not.toContain('GitLab');
    }
  });

  it('writes all it sends to Gitea in English, without the home directory or the values of the repo variables', async () => {
    const j = await journey('en');
    expect(j.told).toEqual(['Target branch CI failed on Gitea: demo', 'Target branch fixed: demo']);

    const commits = pushedCommitMessages(j);
    // The labels, the comments on all three issues, the issue to fix main and the three pull
    // requests, and the commits of the three Runs' branches.
    expect(j.ge.written.length).toBeGreaterThan(15);
    for (const text of [...j.ge.written, ...commits]) {
      expect(text).not.toMatch(CJK);
      expect(text).not.toContain(homedir());
      expect(text).not.toContain(SECRET);
    }
    // What gave them away is there, the home directory as ~ and the value masked: in the pull
    // request quoting the issue, in the issue to fix main quoting the CI's log, and in the commits
    // giving the coder's summary.
    const pr = pullOf(j.ge, j.runs.first);
    expect(pr.body).toContain('Write feature.txt as ~/notes/feature.md says, TOKEN=***');
    const repair = j.ge.get(j.runs.fix.issue?.number ?? 0);
    expect(repair.title).toMatch(/^Fix the target branch: /);
    expect(repair.body).toContain('FAIL ~/src/demo/main.test.ts\nTOKEN=*** was refused');
    for (const message of commits) {
      expect(message).toContain('Wrote feature.txt as ~/notes/feature.md says, TOKEN=***');
    }
    // The store keeps what people wrote as they wrote it.
    expect(j.t.master.store.getRun(j.runs.first.id).goal).toContain(`${NOTES} says, TOKEN=`);
  });
});
