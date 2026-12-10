import { afterEach, describe, expect, it } from 'vitest';
import {
  TARGET_REPAIR_KIND,
  TARGET_REPAIR_TITLE_COMMAND_MAX,
  targetRepairRequirement,
} from '../src/backlog/target-repair.js';
import {
  TARGET_REPAIR_CANCELLED_EVENT,
  TARGET_REPAIR_CLOSED_EVENT,
  TARGET_REPAIR_FILED_EVENT,
  type TargetRepairBasis,
  type TargetRepairRunState,
  targetFixedOf,
  targetRepairBasis,
  targetRepairCancelledData,
  targetRepairClosedData,
  targetRepairDue,
  targetRepairFiledData,
  targetRepairObsolete,
  targetRepairProposalOpen,
  targetRepairsFiled,
} from '../src/config/flow.js';
import {
  codeBlock,
  FOOTER_MARKER,
  goalFromIssue,
  LABELS,
  parseTargetRepair,
  targetRepairBody,
  targetRepairClosedComment,
  targetRepairMarker,
} from '../src/github/issues.js';
import { proposalGoal } from '../src/github/scout.js';
import { setLang } from '../src/i18n.js';
import type { Proposal, RunStatus } from '../src/store/types.js';

const HAN = /\p{Script=Han}/u;

let nextId = 1;
const broken = (data: Record<string, unknown> = {}, ts = '2026-12-01T10:00:00.000Z') => ({
  id: nextId++,
  type: 'repo.target_broken',
  ts,
  data: {
    repo: 'acme/app',
    commit: 'c0ffee0123456789',
    phase: 'verify',
    command: 'npm test',
    outputTail: 'FAIL test/a.test.ts',
    ...data,
  },
});
const fixed = (data: Record<string, unknown> = {}, ts = '2026-12-01T11:00:00.000Z') => ({
  id: nextId++,
  type: 'repo.target_fixed',
  ts,
  data: { repo: 'acme/app', commit: 'beef01', brokenAt: '2026-12-01T10:00:00.000Z', ...data },
});
const filed = (data: Record<string, unknown> = {}, ts = '2026-12-01T10:00:01.000Z') => ({
  id: nextId++,
  type: TARGET_REPAIR_FILED_EVENT,
  ts,
  data: {
    repo: 'acme/app',
    brokenAt: '2026-12-01T10:00:00.000Z',
    commit: 'c0ffee0123456789',
    phase: 'verify',
    command: 'npm test',
    source: 'github',
    issue: { number: 7, url: 'https://github.com/acme/app/issues/7' },
    auto: true,
    ...data,
  },
});

describe('the target repair events', () => {
  it('are named as the protocol says', () => {
    expect(TARGET_REPAIR_FILED_EVENT).toBe('repo.target_repair_filed');
    expect(TARGET_REPAIR_CLOSED_EVENT).toBe('repo.target_repair_closed');
  });

  it('read repo.target_repair_filed with an issue or a proposal, by its source', () => {
    expect(targetRepairFiledData(filed().data)).toEqual({
      repo: 'acme/app',
      brokenAt: '2026-12-01T10:00:00.000Z',
      commit: 'c0ffee0123456789',
      phase: 'verify',
      command: 'npm test',
      source: 'github',
      issue: { number: 7, url: 'https://github.com/acme/app/issues/7' },
      auto: true,
    });
    expect(targetRepairFiledData(filed({ source: 'gitlab' }).data)).toMatchObject({
      source: 'gitlab',
      issue: { number: 7 },
    });
    expect(targetRepairFiledData(filed({ source: 'gitea' }).data)).toMatchObject({
      source: 'gitea',
      issue: { number: 7 },
    });
    // An issue's place, never a proposal's.
    expect(
      targetRepairFiledData(
        filed({ source: 'gitea', issue: undefined, proposalId: 'proposal-1' }).data,
      ),
    ).toBeNull();
    const local = filed({ source: 'backlog', issue: undefined, proposalId: 'proposal-1' });
    expect(targetRepairFiledData(local.data)).toEqual({
      repo: 'acme/app',
      brokenAt: '2026-12-01T10:00:00.000Z',
      commit: 'c0ffee0123456789',
      phase: 'verify',
      command: 'npm test',
      source: 'backlog',
      proposalId: 'proposal-1',
      auto: true,
    });
  });

  it('read repo.target_repair_filed of a target branch broken by its CI (phase ci)', () => {
    expect(
      targetRepairFiledData(filed({ phase: 'ci', command: 'build、test' }).data),
    ).toMatchObject({ phase: 'ci', command: 'build、test', issue: { number: 7 } });
  });

  it('skip repo.target_repair_filed a field of which is missing or of another type', () => {
    for (const data of [
      { repo: undefined },
      { brokenAt: 1 },
      { commit: null },
      { phase: 'deploy' },
      { command: undefined },
      { source: 'bitbucket' },
      { auto: 'yes' },
      { auto: undefined },
      { issue: undefined },
      { issue: { number: 0, url: 'u' } },
      { issue: { number: 1.5, url: 'u' } },
      { issue: { number: 7 } },
      { issue: 'https://github.com/acme/app/issues/7' },
      // Both places, or a proposal on GitHub.
      { proposalId: 'proposal-1' },
      { issue: undefined, proposalId: 'proposal-1' },
      // An issue in the local backlog, or a proposal without its id.
      { source: 'backlog' },
      { source: 'backlog', issue: undefined, proposalId: '' },
    ]) {
      expect(targetRepairFiledData(filed(data).data)).toBeNull();
    }
  });

  it('read repo.target_repair_closed with its issue or proposal and the Run cancelled', () => {
    const issue = { number: 7, url: 'https://gitlab.com/acme/app/-/issues/7' };
    expect(
      targetRepairClosedData({
        repo: 'acme/app',
        brokenAt: '2026-12-01T10:00:00.000Z',
        commit: 'beef01',
        issue,
      }),
    ).toEqual({ repo: 'acme/app', brokenAt: '2026-12-01T10:00:00.000Z', commit: 'beef01', issue });
    expect(
      targetRepairClosedData({
        repo: 'acme/app',
        brokenAt: '2026-12-01T10:00:00.000Z',
        commit: 'beef01',
        proposalId: 'proposal-1',
        runId: 'run-0123456789',
      }),
    ).toEqual({
      repo: 'acme/app',
      brokenAt: '2026-12-01T10:00:00.000Z',
      commit: 'beef01',
      proposalId: 'proposal-1',
      runId: 'run-0123456789',
    });
  });

  it('skip repo.target_repair_closed a field of which is missing or of another type', () => {
    const good = {
      repo: 'acme/app',
      brokenAt: '2026-12-01T10:00:00.000Z',
      commit: 'beef01',
      proposalId: 'proposal-1',
    };
    expect(targetRepairClosedData(good)).not.toBeNull();
    for (const data of [
      { repo: undefined },
      { brokenAt: undefined },
      { commit: 3 },
      { runId: 42 },
      { proposalId: undefined },
      { issue: { number: 7, url: 'u' } },
      { proposalId: undefined, issue: { number: -1, url: 'u' } },
    ]) {
      expect(targetRepairClosedData({ ...good, ...data })).toBeNull();
    }
  });

  it("list a repo's filed requirements oldest first, skipping the others", () => {
    const first = filed();
    const later = filed({ brokenAt: '2026-12-02T10:00:00.000Z', issue: { number: 9, url: 'u' } });
    const other = filed({ repo: 'acme/other' });
    const bad = filed({ phase: 'deploy' });
    const list = targetRepairsFiled([first, other, bad, broken(), later].reverse(), 'acme/app');
    expect(list.map((d) => d.brokenAt)).toEqual([
      '2026-12-01T10:00:00.000Z',
      '2026-12-02T10:00:00.000Z',
    ]);
  });
});

describe('when a requirement to fix the target branch is no longer needed', () => {
  const BROKEN_AT = '2026-12-01T10:00:00.000Z';
  const state = (s: Partial<TargetRepairRunState> = {}): TargetRepairRunState => ({
    status: 'running',
    merged: false,
    merging: false,
    inFix: false,
    ...s,
  });

  it('reads the latest repo.target_fixed that ended a time broken, by event id', () => {
    const first = fixed({ commit: 'aaa111' });
    const later = fixed({ commit: 'bbb222' });
    const other = fixed({ commit: 'ccc333', brokenAt: '2026-12-02T10:00:00.000Z' });
    const elsewhere = fixed({ repo: 'acme/other', commit: 'ddd444' });
    const events = [later, other, first, elsewhere, broken()];
    expect(targetFixedOf(events, 'acme/app', BROKEN_AT)).toEqual({
      repo: 'acme/app',
      commit: 'bbb222',
      brokenAt: BROKEN_AT,
    });
    expect(targetFixedOf(events, 'acme/app', '2026-12-02T10:00:00.000Z')?.commit).toBe('ccc333');
    expect(targetFixedOf(events, 'acme/app', '2026-12-03T10:00:00.000Z')).toBeNull();
    expect(targetFixedOf([broken()], 'acme/app', BROKEN_AT)).toBeNull();
    // One missing a field is passed by.
    expect(targetFixedOf([fixed({ commit: 7 })], 'acme/app', BROKEN_AT)).toBeNull();
  });

  it('is not while the branch is broken still since that time', () => {
    expect(targetRepairObsolete(BROKEN_AT, BROKEN_AT, null)).toBe(false);
    expect(targetRepairObsolete(BROKEN_AT, BROKEN_AT, state({ status: 'queued' }))).toBe(false);
  });

  it('is once that time is over, fixed or broken again since, with no Run or one that did not fix it', () => {
    for (const since of [null, '2026-12-02T10:00:00.000Z']) {
      expect(targetRepairObsolete(BROKEN_AT, since, null)).toBe(true);
      for (const status of [
        'queued',
        'running',
        'paused',
        'blocked',
        'waiting_approval',
        'failed',
        'cancelled',
      ] as const) {
        expect(targetRepairObsolete(BROKEN_AT, since, state({ status }))).toBe(true);
      }
    }
  });

  it('is not when its Run completed or was dropped, is past its merge or merging, or has its work in the fix', () => {
    for (const s of [
      state({ status: 'completed' }),
      state({ status: 'dropped' }),
      state({ merged: true }),
      state({ status: 'waiting_approval', merged: true }),
      state({ merging: true }),
      state({ status: 'waiting_approval', inFix: true }),
      state({ status: 'cancelled', inFix: true }),
    ]) {
      expect(targetRepairObsolete(BROKEN_AT, null, s)).toBe(false);
    }
  });

  it('reads run.target_repair_cancelled only with its reason', () => {
    expect(TARGET_REPAIR_CANCELLED_EVENT).toBe('run.target_repair_cancelled');
    const data = {
      repo: 'acme/app',
      reason: 'target_fixed',
      brokenAt: BROKEN_AT,
      commit: 'beef01',
    };
    expect(targetRepairCancelledData(data)).toEqual(data);
    expect(targetRepairCancelledData({ ...data, reason: 'other' })).toBeNull();
    expect(targetRepairCancelledData({ ...data, commit: undefined })).toBeNull();
    expect(targetRepairCancelledData({ ...data, repo: 1 })).toBeNull();
  });
});

describe('the comment closing an issue to fix the target branch no longer needed', () => {
  afterEach(() => setLang('zh'));
  const input = {
    targetBranch: 'main',
    commit: 'beef0123456789',
    runId: 'run-abc',
    brokenAgain: false,
    dashboardUrl: 'http://127.0.0.1:4870/',
  };

  it('says on which commit it was fixed, that its Run did not do it and was cancelled', () => {
    const text = targetRepairClosedComment(input);
    expect(text).toContain(
      '目标分支 `main` 已经在提交 `beef0123` 上修好了，不是这条需求的 Run 修的',
    );
    expect(text).toContain('这条修复需求不再需要，关闭为 not planned。它的 Run `run-abc` 已取消。');
    expect(text).toContain('run-abc');
    expect(text).toContain('#/runs/run-abc');
    expect(text).not.toContain('又坏了');
  });

  it('says another issue comes when broken again, and leaves out a Run it has none of', () => {
    const text = targetRepairClosedComment({ ...input, runId: null, brokenAgain: true });
    expect(text).toContain('目标分支之后又坏了');
    expect(text).not.toContain('Run `');
    expect(text).not.toContain('#/runs/');
  });

  it('speaks English without Chinese left', () => {
    setLang('en');
    const text = targetRepairClosedComment({ ...input, brokenAgain: true });
    expect(text).not.toMatch(HAN);
    expect(text).toContain(
      "The target branch `main` was fixed on commit `beef0123`, and not by this issue's Run",
    );
    expect(text).toContain('closed as not planned. Its Run `run-abc` was cancelled. The target');
    expect(text).toContain('opens another issue to fix that');
  });
});

describe('targetRepairBasis', () => {
  it('is null while the branch is ok', () => {
    expect(targetRepairBasis([], 'acme/app')).toBeNull();
    expect(targetRepairBasis([broken(), fixed()], 'acme/app')).toBeNull();
  });

  it('is the time broken since and what is broken now', () => {
    const first = broken({}, '2026-12-01T10:00:00.000Z');
    expect(targetRepairBasis([first], 'acme/app')).toEqual({
      brokenAt: '2026-12-01T10:00:00.000Z',
      commit: 'c0ffee0123456789',
      phase: 'verify',
      command: 'npm test',
      outputTail: 'FAIL test/a.test.ts',
    });
    // Another command found failing meanwhile: the same time broken, the latest health.
    const lint = broken(
      { command: 'npm run lint', phase: 'verify', outputTail: 'lint error', repeated: true },
      '2026-12-01T10:30:00.000Z',
    );
    expect(targetRepairBasis([first, lint], 'acme/app')).toEqual({
      brokenAt: '2026-12-01T10:00:00.000Z',
      commit: 'c0ffee0123456789',
      phase: 'verify',
      command: 'npm run lint',
      outputTail: 'lint error',
    });
  });

  it('goes by the CI on the code host when that broke it (phase ci)', () => {
    const ci = broken(
      { phase: 'ci', command: 'build', outputTail: 'build: FAILURE https://ci.example/1' },
      '2026-12-01T10:00:00.000Z',
    );
    expect(targetRepairBasis([ci], 'acme/app')).toEqual({
      brokenAt: '2026-12-01T10:00:00.000Z',
      commit: 'c0ffee0123456789',
      phase: 'ci',
      command: 'build',
      outputTail: 'build: FAILURE https://ci.example/1',
    });
    expect(targetRepairDue([ci], 'acme/app', false)).toMatchObject({ phase: 'ci' });
  });
});

describe('targetRepairDue', () => {
  it('is due once the branch broke, with what to fix', () => {
    expect(targetRepairDue([broken()], 'acme/app', false)).toEqual({
      brokenAt: '2026-12-01T10:00:00.000Z',
      commit: 'c0ffee0123456789',
      phase: 'verify',
      command: 'npm test',
      outputTail: 'FAIL test/a.test.ts',
    });
  });

  it('is not due while the branch is ok', () => {
    expect(targetRepairDue([], 'acme/app', false)).toBeNull();
    expect(targetRepairDue([broken(), fixed()], 'acme/app', false)).toBeNull();
    // Another repo's breakage files nothing for this one.
    expect(targetRepairDue([broken({ repo: 'acme/other' })], 'acme/app', false)).toBeNull();
  });

  it('is not due while the repo has a requirement to fix it still open', () => {
    expect(targetRepairDue([broken()], 'acme/app', true)).toBeNull();
  });

  it('is not due again for the same time broken, a repeated breakage included', () => {
    const first = broken();
    const once = filed();
    // Not open (a human closed it, say), yet filed for this time broken already.
    expect(targetRepairDue([first, once], 'acme/app', false)).toBeNull();
    // Another command found failing meanwhile belongs to the same time broken.
    const lint = broken({ command: 'npm run lint', repeated: true }, '2026-12-01T10:30:00.000Z');
    expect(targetRepairDue([first, once, lint], 'acme/app', false)).toBeNull();
    // Filed in the local backlog alike.
    const local = filed({ source: 'backlog', issue: undefined, proposalId: 'proposal-1' });
    expect(targetRepairDue([first, local], 'acme/app', false)).toBeNull();
  });

  it('is due again once the branch broke anew after it was fixed', () => {
    const first = broken();
    const once = filed();
    const back = fixed();
    const again = broken({ commit: 'dead0200' }, '2026-12-01T12:00:00.000Z');
    expect(targetRepairDue([first, once, back, again], 'acme/app', false)).toMatchObject({
      brokenAt: '2026-12-01T12:00:00.000Z',
      commit: 'dead0200',
    });
    // Not while the requirement of the earlier time is still open.
    expect(targetRepairDue([first, once, back, again], 'acme/app', true)).toBeNull();
  });

  it("goes by the repo's own filed events, and skips those it cannot read", () => {
    const first = broken();
    const other = filed({ repo: 'acme/other' });
    expect(targetRepairDue([first, other], 'acme/app', false)).not.toBeNull();
    const bad = filed({ source: 'bitbucket' });
    expect(targetRepairDue([first, bad], 'acme/app', false)).not.toBeNull();
    const earlier = filed({ brokenAt: '2026-11-30T10:00:00.000Z' });
    expect(targetRepairDue([first, earlier], 'acme/app', false)).not.toBeNull();
  });
});

describe('targetRepairProposalOpen', () => {
  const repair = {
    brokenAt: '2026-12-01T10:00:00.000Z',
    commit: 'c0ffee0123456789',
    phase: 'verify',
    command: 'npm test',
  } as const;
  const proposal = (patch: Partial<Pick<Proposal, 'status' | 'redo' | 'targetRepair'>> = {}) => ({
    targetRepair: repair,
    status: 'accepted' as const,
    redo: null,
    ...patch,
  });
  const run = (status: RunStatus) => ({ status });

  it('is open while pending, or accepted with its Run not finished', () => {
    expect(targetRepairProposalOpen(proposal({ status: 'pending' }), null)).toBe(true);
    expect(targetRepairProposalOpen(proposal(), null)).toBe(true);
    expect(targetRepairProposalOpen(proposal(), run('queued'))).toBe(true);
    expect(targetRepairProposalOpen(proposal(), run('running'))).toBe(true);
    expect(targetRepairProposalOpen(proposal(), run('waiting_approval'))).toBe(true);
  });

  it('is open while its failed Run is still to be redone', () => {
    expect(targetRepairProposalOpen(proposal(), run('failed'))).toBe(true);
    expect(targetRepairProposalOpen(proposal({ redo: 'pending' }), run('failed'))).toBe(true);
  });

  it('is over once done, rejected, given up, terminated or dropped', () => {
    expect(targetRepairProposalOpen(proposal(), run('completed'))).toBe(false);
    expect(targetRepairProposalOpen(proposal(), run('cancelled'))).toBe(false);
    expect(targetRepairProposalOpen(proposal(), run('dropped'))).toBe(false);
    expect(targetRepairProposalOpen(proposal({ status: 'rejected' }), null)).toBe(false);
    const givenUp = proposal({ status: 'failed', redo: 'exhausted' });
    expect(targetRepairProposalOpen(givenUp, run('failed'))).toBe(false);
  });

  it('is never open for a proposal that does not fix the target branch', () => {
    expect(
      targetRepairProposalOpen(proposal({ targetRepair: null, status: 'pending' }), null),
    ).toBe(false);
    expect(targetRepairProposalOpen(proposal({ targetRepair: null }), run('running'))).toBe(false);
  });
});

describe('the hidden target repair marker', () => {
  const ref = { brokenAt: '2026-12-01T10:00:00.000Z', commit: 'c0ffee0123456789' };
  const body = (footer: string) => `What to do\n\n${FOOTER_MARKER}\n---\n${footer}`;

  it('is an HTML comment with the time broken and the commit', () => {
    expect(targetRepairMarker(ref)).toBe(
      '<!-- ares1:target-repair 2026-12-01T10:00:00.000Z c0ffee0123456789 -->',
    );
  });

  it('is read back from the footer', () => {
    expect(parseTargetRepair(body(targetRepairMarker(ref)))).toEqual(ref);
  });

  it('is read whatever the whitespace', () => {
    for (const marker of [
      '<!--ares1:target-repair 2026-12-01T10:00:00.000Z c0ffee0123456789-->',
      '<!--   ares1:target-repair\t2026-12-01T10:00:00.000Z    c0ffee0123456789   -->',
      '<!--\nares1:target-repair\n2026-12-01T10:00:00.000Z\nc0ffee0123456789\n-->',
    ]) {
      expect(parseTargetRepair(body(marker))).toEqual(ref);
    }
  });

  it('is not read outside the footer, nor without its parts', () => {
    // In the text a human or an agent reads as the requirement.
    expect(parseTargetRepair(`Fix it\n\n${targetRepairMarker(ref)}`)).toBeNull();
    expect(parseTargetRepair(`Fix it\n${targetRepairMarker(ref)}\n${FOOTER_MARKER}`)).toBeNull();
    expect(parseTargetRepair(body('<!-- ares1:target-repair 2026-12-01T10:00:00.000Z -->'))).toBe(
      null,
    );
    expect(parseTargetRepair(body('<!-- ares1:target-repair -->'))).toBeNull();
    expect(parseTargetRepair(body('<!-- ares1:footer -->'))).toBeNull();
    expect(parseTargetRepair('')).toBeNull();
  });

  it('is still read once a human edited the text above the footer', () => {
    const issue = targetRepairBody(
      {
        ...TARGET_REPAIR_KIND,
        why: 'Why',
        evidence: ['e'],
        what: 'What',
        acceptance: ['a'],
      },
      ref,
      false,
    );
    const edited = `A human rewrote all of this.\n\n${issue.slice(issue.indexOf(FOOTER_MARKER))}`;
    expect(parseTargetRepair(edited)).toEqual(ref);
    // With the footer gone, it is not a repair issue any more.
    expect(parseTargetRepair(edited.replace(FOOTER_MARKER, ''))).toBeNull();
  });
});

describe('the requirement to fix a target branch', () => {
  afterEach(() => setLang('zh'));

  const basis: TargetRepairBasis = {
    brokenAt: '2026-12-01T10:00:00.000Z',
    commit: 'c0ffee0123456789abcdef0123456789abcdef01',
    phase: 'verify',
    command: 'npm test',
    outputTail: '…FAIL test/a.test.ts\nExpected 1, received 2',
  };
  const at = { repo: 'acme/app', targetBranch: 'main' };
  const text = (r: ReturnType<typeof targetRepairRequirement>) =>
    [r.title, r.why, ...r.evidence, r.what, ...r.acceptance].join('\n');

  it('names the command and the short commit in its title', () => {
    expect(targetRepairRequirement(basis, at).title).toBe(
      '修复目标分支：npm test 在 c0ffee01 上失败',
    );
    setLang('en');
    expect(targetRepairRequirement(basis, at).title).toBe(
      'Fix the target branch: `npm test` fails on c0ffee01',
    );
  });

  it('is a small bug of low risk', () => {
    const r = targetRepairRequirement(basis, at);
    expect([r.category, r.size, r.risk]).toEqual(['bug', 'S', 'low']);
  });

  it('gives the commit, the phase, the command and the end of the output, in Chinese', () => {
    const r = targetRepairRequirement(basis, at);
    const all = text(r);
    expect(all).toContain(basis.commit);
    expect(all).toContain('检查命令');
    expect(all).toContain('`npm test`');
    expect(r.what).toContain(codeBlock(basis.outputTail));
    expect(r.what).toContain('只修复让这条命令在目标分支上通过所需的改动');
    expect(r.acceptance[0]).toBe('检查命令 `npm test` 在目标分支 main 上通过');
    expect(r.why).toContain('acme/app');
    const setup = text(
      targetRepairRequirement({ ...basis, phase: 'setup', command: 'npm ci' }, at),
    );
    expect(setup).toContain('准备命令 `npm ci`');
  });

  it('gives the same in English, with no Chinese left', () => {
    setLang('en');
    const r = targetRepairRequirement(basis, at);
    const all = text(r);
    expect(all).toContain(basis.commit);
    expect(all).toContain('the verify command `npm test`');
    expect(r.what).toContain(codeBlock(basis.outputTail));
    expect(r.what).toContain(
      'Only fix what it takes for this command to pass on the target branch',
    );
    expect(r.acceptance[0]).toBe('The verify command `npm test` passes on the target branch main');
    expect(all).not.toMatch(HAN);
    const setup = text(
      targetRepairRequirement({ ...basis, phase: 'setup', command: 'npm ci' }, at),
    );
    expect(setup).toContain('the setup command `npm ci`');
    expect(setup).not.toMatch(HAN);
    const silent = text(targetRepairRequirement({ ...basis, outputTail: '' }, at));
    expect(silent).toContain('with no output');
    expect(silent).not.toMatch(HAN);
  });

  it('says so when the command printed nothing', () => {
    const r = targetRepairRequirement({ ...basis, outputTail: '  \n' }, at);
    expect(r.what).toContain('没有输出');
    expect(r.what).not.toContain('```');
  });

  it('fences output with backticks in it', () => {
    const output = 'expected ```js\ncode\n``` to match';
    const r = targetRepairRequirement({ ...basis, outputTail: output }, at);
    expect(r.what).toContain(`\`\`\`\`\n${output}\n\`\`\`\``);
  });

  it('masks the command and the output before the title cuts the command', () => {
    const secret = 's3cr3t-token-value';
    // The title's cut falls inside the secret: its head is kept, unless masked first.
    const long = `deploy --token ${'x'.repeat(TARGET_REPAIR_TITLE_COMMAND_MAX - 30)}${secret} --check`;
    const mask = (s: string) => s.replaceAll(secret, '***');
    // Unmasked, the title would keep the head of the secret where the command is cut.
    const plain = targetRepairRequirement({ ...basis, command: long }, at);
    expect(plain.title).toContain('s3cr3t');
    const r = targetRepairRequirement(
      { ...basis, command: long, outputTail: `failed with ${secret}` },
      at,
      mask,
    );
    expect(text(r)).not.toContain('s3cr3t');
    expect(r.what).toContain('failed with ***');
    expect(r.why).toContain(mask(long));
  });

  it('cuts a long command in the title only', () => {
    const long = `make ${'a'.repeat(300)}`;
    const r = targetRepairRequirement({ ...basis, command: long }, at);
    expect(r.title.length).toBeLessThan(TARGET_REPAIR_TITLE_COMMAND_MAX + 40);
    expect(r.title).toContain('…');
    expect(r.why).toContain(long);
    expect(r.acceptance[0]).toContain(long);
  });

  describe('of a target branch broken by its CI on the code host (phase ci)', () => {
    // As targetCiOutput writes it: the build's log was read, the test's was not.
    const ci: TargetRepairBasis = {
      ...basis,
      phase: 'ci',
      command: 'build, test',
      outputTail:
        'build: FAILURE https://github.com/acme/app/runs/1\n…src/a.ts(3,1): error TS2304\nnpm ERR! build failed\n\ntest: FAILURE https://github.com/acme/app/runs/2',
    };

    it('names the failed checks and gives their conclusions, links and logs, in Chinese', () => {
      const r = targetRepairRequirement(ci, at);
      const all = text(r);
      expect(r.title).toBe('修复目标分支：CI 在 c0ffee01 上失败（build, test）');
      expect([r.category, r.size, r.risk]).toEqual(['bug', 'S', 'low']);
      expect(all).toContain(ci.commit);
      expect(r.why).toContain('平台上的 CI 检查');
      expect(r.why).toContain('这是代码平台上跑的 CI 失败了，不是本机的哪条命令失败了');
      expect(r.evidence).toContain(
        '这些检查跑在代码平台上，结论和日志是平台给出的，不是在本机跑出来的',
      );
      expect(r.evidence).toContain('失败的 CI 检查：build, test');
      expect(r.what).toContain(`它们在提交 ${ci.commit} 上的结论、链接和日志末尾`);
      expect(r.what).toContain(codeBlock(ci.outputTail));
      // A check whose log could not be read: look behind its link.
      expect(r.what).toContain('完整的日志要到它的链接里去看');
      // How to go about it: reproduce here first, else by the log; the CI tells it fixed.
      expect(r.what).toContain('先在本机用仓库自己的命令');
      expect(r.what).toContain('本机复现不了的');
      expect(r.what).toContain('就按日志里的报错修');
      expect(r.what).toContain('由平台上的 CI 判断修好没有');
      expect(r.acceptance[0]).toBe('这些 CI 检查（build, test）在目标分支 main 的新提交上通过');
      // The checks ran on the code host: nothing of a command run again in a clean worktree.
      expect(all).not.toContain('重跑');
      expect(all).not.toContain('干净的工作目录');
    });

    it('reads the same in English, with no Chinese left nor a rerun in a clean worktree', () => {
      setLang('en');
      const r = targetRepairRequirement(ci, at);
      const all = text(r);
      expect(r.title).toBe('Fix the target branch: CI fails on c0ffee01 (build, test)');
      expect(r.why).toContain('CI checks on the code host');
      expect(r.why).toContain(
        'It is the CI on the code host that fails, not a command on this machine.',
      );
      expect(r.evidence).toContain('Failed CI checks: build, test');
      expect(r.what).toContain(
        `Their conclusions, links and the end of their logs on commit ${ci.commit}`,
      );
      expect(r.what).toContain(codeBlock(ci.outputTail));
      expect(r.what).toContain('its full log is behind its link');
      expect(r.what).toContain("first reproduce it on this machine with the repo's own commands");
      expect(r.what).toContain('fix it by the errors in the log');
      expect(r.what).toContain('the CI on the code host tells whether it is fixed');
      expect(r.acceptance[0]).toBe(
        'These CI checks (build, test) pass on a new commit of the target branch main',
      );
      expect(all).not.toMatch(HAN);
      expect(all).not.toMatch(/clean worktree|run again/i);
      const silent = text(targetRepairRequirement({ ...ci, outputTail: '' }, at));
      expect(silent).toContain('gave no conclusion, link or log');
      expect(silent).toContain('see the CI page of that commit on the code host');
      expect(silent).not.toContain('```');
      expect(silent).not.toMatch(HAN);
    });

    it('names the code host the checks ran on when the time broken says, Gitea included', () => {
      const failed = { name: 'test', url: null, conclusion: 'FAILURE' };
      const hostCi = ['GitHub Actions', 'GitLab CI/CD', 'Gitea Actions'];
      for (const [platform, host, own] of [
        ['github', 'GitHub', 'GitHub Actions'],
        ['gitlab', 'GitLab', 'GitLab CI/CD'],
        ['gitea', 'Gitea', 'Gitea Actions'],
      ] as const) {
        const on = { ...ci, platform, checks: [failed] };
        const r = targetRepairRequirement(on, at);
        expect(r.why, platform).toContain(
          `这是 ${host} 上跑的 CI 失败了，不是本机的哪条命令失败了`,
        );
        expect(r.evidence, platform).toContain(
          `这些检查跑在 ${host} 上，结论和日志是平台给出的，不是在本机跑出来的`,
        );
        // A check with no log: one not run by the host's own CI, no other platform's named.
        expect(r.what, platform).toContain(`比如不是 ${host} 自带的 CI（${own}）跑的检查`);
        setLang('en');
        const en = targetRepairRequirement(on, at);
        expect(en.why, platform).toContain(
          `It is the CI on ${host} that fails, not a command on this machine.`,
        );
        expect(en.evidence, platform).toContain(
          `These checks run on ${host}, which gave their conclusions and logs: they did not run on this machine`,
        );
        expect(en.what, platform).toContain(`not run by ${host}'s own CI, ${own}, say`);
        expect(text(en), platform).not.toMatch(HAN);
        setLang('zh');
        for (const other of hostCi.filter((name) => name !== own)) {
          expect(text(r), platform).not.toContain(other);
          expect(text(en), platform).not.toContain(other);
        }
      }
      // Not knowing the host, it names the CI of each.
      expect(targetRepairRequirement(ci, at).what).toContain(
        '比如不是 GitHub Actions、GitLab CI/CD、Gitea Actions 这类平台自带的 CI 跑的检查',
      );
      setLang('en');
      expect(targetRepairRequirement(ci, at).what).toContain(
        "not run by the code host's own CI, such as GitHub Actions, GitLab CI/CD or Gitea Actions",
      );
    });

    it('says to look on the code host when it gave nothing of them', () => {
      const r = targetRepairRequirement({ ...ci, outputTail: ' \n' }, at);
      expect(r.what).toContain('代码平台没有给出它们在提交');
      expect(r.what).toContain('到平台上这个提交的 CI 页面去看');
      expect(r.what).not.toContain('```');
    });

    it('masks the checks, their links and their logs', () => {
      const mask = (s: string) => s.replaceAll('acme', '***');
      const r = targetRepairRequirement(
        { ...ci, command: 'acme-build', outputTail: `${ci.outputTail}\nlogin acme failed` },
        at,
        mask,
      );
      expect(r.title).toContain('***-build');
      expect([r.what, ...r.evidence].join('\n')).not.toContain('acme');
      expect(r.what).toContain('login *** failed');
    });

    it('is an issue whose text has the checks, links and logs, in English with no Chinese left', () => {
      setLang('en');
      const ref = { brokenAt: ci.brokenAt, commit: ci.commit };
      for (const auto of [true, false]) {
        const body = targetRepairBody(targetRepairRequirement(ci, at), ref, auto);
        expect(body).not.toMatch(HAN);
        expect(body).toContain(codeBlock(ci.outputTail));
        expect(body).toContain('Failed CI checks: build, test');
        expect(parseTargetRepair(body)).toEqual(ref);
      }
    });
  });

  describe('as an issue', () => {
    const ref = { brokenAt: basis.brokenAt, commit: basis.commit };

    it('has the requirement above the footer and the marker in it', () => {
      const r = targetRepairRequirement(basis, at);
      const body = targetRepairBody(r, ref, true);
      expect(parseTargetRepair(body)).toEqual(ref);
      const goal = goalFromIssue({ number: 7, title: r.title, body });
      expect(goal).toContain('只修复让这条命令在目标分支上通过所需的改动');
      expect(goal).toContain(codeBlock(basis.outputTail));
      // The footer stays out of the Run's goal, the marker with it.
      expect(goal).not.toContain('ares1:target-repair');
      expect(goal).not.toContain('类别');
      expect(body).toContain('类别：缺陷 · 大小：S · 风险：低');
    });

    it('says how to accept it when it waits for a human, and not when started', () => {
      const r = targetRepairRequirement(basis, at);
      expect(targetRepairBody(r, ref, false)).toContain(LABELS.ready);
      expect(targetRepairBody(r, ref, true)).not.toContain(LABELS.ready);
      expect(targetRepairBody(r, ref, true)).toContain('自动采纳');
    });

    it('reads in English with no Chinese left', () => {
      setLang('en');
      const r = targetRepairRequirement(basis, at);
      for (const auto of [true, false]) {
        const body = targetRepairBody(r, ref, auto);
        expect(body).not.toMatch(HAN);
        expect(body).toContain('Category: bug · Size: S · Risk: low');
        expect(parseTargetRepair(body)).toEqual(ref);
      }
    });
  });

  it("is a local proposal's goal too", () => {
    const r = targetRepairRequirement(basis, at);
    const goal = proposalGoal(r);
    expect(goal.startsWith(r.title)).toBe(true);
    expect(goal).toContain(basis.commit);
    expect(goal).toContain(codeBlock(basis.outputTail));
  });
});
