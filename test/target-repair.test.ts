import { afterEach, describe, expect, it } from 'vitest';
import {
  TARGET_REPAIR_KIND,
  TARGET_REPAIR_TITLE_COMMAND_MAX,
  targetRepairRequirement,
} from '../src/backlog/target-repair.js';
import {
  TARGET_REPAIR_CLOSED_EVENT,
  TARGET_REPAIR_FILED_EVENT,
  type TargetRepairBasis,
  targetRepairBasis,
  targetRepairClosedData,
  targetRepairDue,
  targetRepairFiledData,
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
