import { afterEach, describe, expect, it } from 'vitest';
import type { BacklogRepoStatus, ProposalView, RunSummary } from '../../../src/api/types.js';
import {
  REQUIREMENT_ITEMS_MAX,
  REQUIREMENT_TEXT_MAX,
  REQUIREMENT_TITLE_MAX,
} from '../../../src/config/flow.js';
import { setLang } from '../../../src/i18n.js';
import { formatTime } from './format.js';
import { pollText } from './issues.js';
import {
  acceptBlocker,
  attemptsText,
  attemptText,
  backlogOutdatedBy,
  canReject,
  decidedText,
  draftOf,
  editBlocker,
  editedAtText,
  editedMark,
  editedResultText,
  editLists,
  emptyDraft,
  failureLabel,
  failureLabels,
  failuresHeading,
  humanMark,
  lineItems,
  listFill,
  mergeProposals,
  obsoleteText,
  PROPOSAL_STATUS,
  pendingText,
  proposalCountsText,
  proposalEdit,
  proposalGroups,
  proposalRedoText,
  type RequirementDraft,
  remoteSyncOutdatedBy,
  requirementInput,
  resplitOnEdit,
  resplitText,
  restartBlocker,
  restartHint,
  restartLabels,
  saveEditBlocker,
  scoutProposalFiled,
  sortProposals,
  stepRestartBlocker,
  targetRepairMark,
  targetRepairOpen,
  writeBlocker,
  writtenText,
} from './proposals.js';

afterEach(() => setLang('zh'));

const CHINESE = /[一-鿿]/;
const NOW = new Date('2026-11-25T12:00:00');

function proposal(over: Partial<ProposalView> & Pick<ProposalView, 'id'>): ProposalView {
  return {
    repoId: 'repo-1',
    repo: 'demo',
    scoutId: 'scout-1',
    author: 'scout',
    title: `Proposal ${over.id}`,
    category: 'feature',
    size: 'M',
    risk: 'low',
    why: 'why',
    evidence: [],
    what: 'what',
    acceptance: [],
    status: 'pending',
    rejectReason: null,
    auto: false,
    runId: null,
    attempt: 1,
    failures: [],
    redo: null,
    iterationId: null,
    dependsOn: [],
    createdAt: '2026-11-25T08:00:00.000Z',
    decidedAt: null,
    editedAt: null,
    targetRepair: null,
    runStatus: null,
    redoAt: null,
    maxAttempts: 3,
    restartable: false,
    ...over,
  };
}

function repo(name: string, over: Partial<BacklogRepoStatus> = {}): BacklogRepoStatus {
  return {
    name,
    template: 'self-dev',
    problems: [],
    scout: null,
    autoAccept: { maxRisk: 'low', maxSize: 'M', maxPerDay: null, usedToday: 0 },
    autoMerge: false,
    budget: { dailyUsd: null, spentToday: 0, reached: false },
    maxRunAttempts: 3,
    pendingProposals: 0,
    push: false,
    remote: 'origin',
    remoteSync: null,
    ...over,
  };
}

describe('the order of local proposals', () => {
  it('puts the pending ones first, newest first, then the most recently decided', () => {
    const ps = [
      proposal({
        id: 'accepted-early',
        status: 'accepted',
        createdAt: '2026-11-20T08:00:00.000Z',
        decidedAt: '2026-11-21T08:00:00.000Z',
      }),
      proposal({ id: 'pending-old', createdAt: '2026-11-19T08:00:00.000Z' }),
      proposal({
        id: 'rejected-late',
        status: 'rejected',
        createdAt: '2026-11-18T08:00:00.000Z',
        decidedAt: '2026-11-24T08:00:00.000Z',
      }),
      proposal({ id: 'pending-new', createdAt: '2026-11-24T09:00:00.000Z' }),
    ];
    expect(sortProposals(ps).map((p) => p.id)).toEqual([
      'pending-new',
      'pending-old',
      'rejected-late',
      'accepted-early',
    ]);
    // The input is left alone.
    expect(ps[0]?.id).toBe('accepted-early');
  });

  it('puts the proposals to fix the target branch not over yet before all others', () => {
    const repair = {
      brokenAt: '2026-11-24T07:00:00.000Z',
      commit: 'abcdef1234567890',
      phase: 'verify',
      command: 'npm test',
    } as const;
    const ps = [
      proposal({ id: 'pending-new', createdAt: '2026-11-24T09:00:00.000Z' }),
      proposal({
        id: 'repair-done',
        targetRepair: repair,
        status: 'accepted',
        runId: 'run-0',
        runStatus: 'completed',
        createdAt: '2026-11-20T08:00:00.000Z',
        decidedAt: '2026-11-20T08:00:00.000Z',
      }),
      proposal({
        id: 'repair-pending',
        targetRepair: repair,
        createdAt: '2026-11-19T08:00:00.000Z',
      }),
      proposal({
        id: 'repair-running',
        targetRepair: repair,
        status: 'accepted',
        runId: 'run-1',
        runStatus: 'running',
        createdAt: '2026-11-18T08:00:00.000Z',
        decidedAt: '2026-11-18T09:00:00.000Z',
      }),
      proposal({
        id: 'repair-obsolete',
        targetRepair: repair,
        status: 'obsolete',
        createdAt: '2026-11-17T08:00:00.000Z',
        decidedAt: '2026-11-25T08:00:00.000Z',
      }),
    ];
    expect(sortProposals(ps).map((p) => p.id)).toEqual([
      // Not over: the repo's other Runs wait for them.
      'repair-pending',
      'repair-running',
      'pending-new',
      // Over: with the decided ones.
      'repair-obsolete',
      'repair-done',
    ]);
    expect(ps.map((p) => targetRepairOpen(p))).toEqual([false, false, true, true, false]);
    // Failed with a redo to come: not over.
    expect(
      targetRepairOpen({
        targetRepair: repair,
        status: 'accepted',
        redo: 'pending',
        runStatus: 'failed',
      }),
    ).toBe(true);
    expect(
      targetRepairOpen({
        targetRepair: repair,
        status: 'accepted',
        redo: 'exhausted',
        runStatus: 'failed',
      }),
    ).toBe(false);
  });

  it('merges the pending and the recent lists, each proposal once', () => {
    const a = proposal({ id: 'a' });
    const b = proposal({ id: 'b', status: 'accepted' });
    const merged = mergeProposals([a], [b, { ...a, title: 'again' }]);
    expect(merged.map((p) => p.id)).toEqual(['a', 'b']);
    expect(merged[0]?.title).toBe('Proposal a');
    expect(mergeProposals()).toEqual([]);
  });
});

describe('proposalGroups', () => {
  it('lists every repo of backlog.repos in order, then repos taken out that have proposals', () => {
    const ps = [
      proposal({ id: 'z1', repo: 'zeta' }),
      proposal({ id: 'd1', repo: 'demo', status: 'accepted', decidedAt: NOW.toISOString() }),
      proposal({ id: 'd2', repo: 'demo' }),
      proposal({ id: 'a1', repo: 'alpha-gone' }),
      proposal({ id: 'z2', repo: 'zz-gone' }),
    ];
    const groups = proposalGroups([repo('zeta'), repo('demo'), repo('empty')], ps);
    expect(
      groups.map((g) => [g.repo, g.status?.name ?? null, g.proposals.map((p) => p.id)]),
    ).toEqual([
      ['zeta', 'zeta', ['z1']],
      ['demo', 'demo', ['d2', 'd1']],
      ['empty', 'empty', []],
      ['alpha-gone', null, ['a1']],
      ['zz-gone', null, ['z2']],
    ]);
    expect(proposalGroups([], [])).toEqual([]);
  });
});

describe('deciding a proposal', () => {
  it('rejects only a pending proposal, and only with a reason', () => {
    const pending = proposal({ id: 'p' });
    expect(canReject(pending, '')).toBe(false);
    expect(canReject(pending, '   \n ')).toBe(false);
    expect(canReject(pending, '重复了')).toBe(true);
    expect(canReject({ ...pending, status: 'accepted' }, '重复了')).toBe(false);
    expect(canReject({ ...pending, status: 'rejected' }, '重复了')).toBe(false);
  });

  it('says why a pending proposal cannot be accepted, as the Master would refuse it', () => {
    const pending = proposal({ id: 'p' });
    expect(acceptBlocker(pending, repo('demo'))).toBeNull();
    // Decided ones have nothing to accept.
    expect(acceptBlocker({ ...pending, status: 'accepted' }, null)).toBeNull();
    expect(acceptBlocker(pending, null)).toBe(
      'demo 已经不在 config.yaml 的 backlog.repos 里，不能再采纳它的提案；拒绝还可以',
    );
    expect(acceptBlocker(pending, repo('demo', { problems: ['模板不存在'] }))).toMatch(
      /^这个仓库的配置有问题/,
    );
    setLang('en');
    expect(acceptBlocker(pending, null)).toBe(
      'demo is no longer in backlog.repos of config.yaml, so its proposals cannot be accepted; they can still be rejected',
    );
    expect(acceptBlocker(pending, repo('demo', { problems: ['x'] }))).not.toMatch(CHINESE);
  });

  it('says whether auto-accept takes a pending proposal later or it waits for a human', () => {
    const auto = { maxRisk: 'low', maxSize: 'M' } as const;
    const within = proposal({ id: 'p', risk: 'low', size: 'S' });
    expect(pendingText(within, auto)).toMatch(/^在自动采纳范围内，还没采纳/);
    expect(pendingText({ ...within, size: 'L' }, auto)).toBe('超出自动采纳的范围，等你采纳或拒绝');
    expect(pendingText({ ...within, risk: 'mid' }, auto)).toBe(
      '超出自动采纳的范围，等你采纳或拒绝',
    );
    expect(pendingText(within, { maxRisk: 'none', maxSize: 'L' })).toBe(
      '超出自动采纳的范围，等你采纳或拒绝',
    );
    expect(pendingText({ ...within, status: 'accepted' }, auto)).toBeNull();
    expect(pendingText(within, null)).toBeNull();
    setLang('en');
    expect(pendingText(within, auto)).toMatch(/^Within auto-accept but not accepted yet/);
    expect(pendingText({ ...within, size: 'L' }, auto)).toBe(
      'Beyond auto-accept, so it waits for you to accept or reject it',
    );
  });

  it('leaves the draft a human wrote to them, within auto-accept or not, and marks it', () => {
    const auto = { maxRisk: 'high', maxSize: 'L' } as const;
    const draft = proposal({ id: 'p', author: 'human', scoutId: null, risk: 'low', size: 'S' });
    expect(pendingText(draft, auto)).toBe(
      '你写下先存着的需求：不会自动采纳，也不挡自动侦察；想开工就采纳，不做了就拒绝',
    );
    expect(pendingText({ ...draft, status: 'accepted' }, auto)).toBeNull();
    expect(humanMark(draft)).toBe('人写的');
    // Marked whatever became of it.
    expect(humanMark(proposal({ id: 'r', author: 'human', status: 'accepted' }))).toBe('人写的');
    expect(humanMark(proposal({ id: 'q' }))).toBeNull();
    setLang('en');
    expect(pendingText(draft, auto)).toBe(
      'A requirement you wrote and kept for later: it is never accepted automatically and does not hold the automatic scout back; accept it to start, or reject it',
    );
    expect(humanMark(draft)).toBe('Human-written');
  });

  it('marks a proposal to fix the target branch and says what it waits for', () => {
    const fix = proposal({
      id: 'p',
      author: 'master',
      scoutId: null,
      category: 'bug',
      size: 'S',
      targetRepair: {
        brokenAt: '2026-11-24T07:00:00.000Z',
        commit: 'abcdef1234567890',
        phase: 'verify',
        command: 'npm test',
      },
    });
    expect(targetRepairMark(fix)).toBe('修复目标分支');
    // Marked whatever became of it.
    const accepted: ProposalView = { ...fix, status: 'accepted' };
    expect(targetRepairMark(accepted)).toBe('修复目标分支');
    expect(targetRepairMark(proposal({ id: 'q' }))).toBeNull();
    const off = { maxRisk: 'none', maxSize: 'L' } as const;
    const on = { maxRisk: 'low', maxSize: 'S' } as const;
    expect(pendingText(fix, off)).toBe(
      'Master 发现目标分支坏了建的修复提案：这个仓库没开自动采纳，等你采纳；采纳后它的 Run 排在这个仓库其他 Run 前面，其他 Run 都在等它修好',
    );
    // Whatever its risk and size under auto-accept.
    expect(pendingText({ ...fix, risk: 'high', size: 'L' }, on)).toMatch(
      /^Master 发现目标分支坏了建的修复提案：开了自动采纳时不看风险、大小和当天条数直接采纳/,
    );
    expect(pendingText({ ...fix, status: 'accepted' }, on)).toBeNull();
    setLang('en');
    expect(targetRepairMark(fix)).toBe('Fixes the target branch');
    const english = [pendingText(fix, off), pendingText(fix, on), targetRepairMark(fix)];
    expect(english[0]).toBe(
      "The Master filed it on finding the target branch broken: the repo's auto-accept is off, so it waits for you to accept it; once accepted, its Run goes before the repo's other Runs, which all wait for the fix",
    );
    for (const s of english) expect(s).not.toMatch(CHINESE);
  });

  it('says how and when a proposal was decided', () => {
    const at = '2026-11-20T09:30:00.000Z';
    const time = formatTime(at, NOW);
    const accepted = proposal({ id: 'p', status: 'accepted', decidedAt: at });
    expect(decidedText(proposal({ id: 'p' }), NOW)).toBeNull();
    expect(decidedText(accepted, NOW)).toBe(`${time} 采纳`);
    expect(decidedText({ ...accepted, auto: true }, NOW)).toBe(`${time} 自动采纳`);
    expect(decidedText({ ...accepted, status: 'rejected' }, NOW)).toBe(`${time} 拒绝`);
    expect(decidedText({ ...accepted, decidedAt: null }, NOW)).toBe('采纳');
    setLang('en');
    expect(decidedText(accepted, NOW)).toBe(`Accepted ${time}`);
    expect(decidedText({ ...accepted, auto: true }, NOW)).toBe(`Accepted automatically ${time}`);
    expect(decidedText({ ...accepted, status: 'rejected', decidedAt: null }, NOW)).toBe('Rejected');
  });
});

describe('writing a requirement', () => {
  const filled = (over: Partial<RequirementDraft> = {}): RequirementDraft => ({
    ...emptyDraft(),
    title: 'Export the Run list as CSV',
    what: 'Add an export button to the Run list',
    ...over,
  });

  it('starts empty, as feature, M and mid', () => {
    expect(emptyDraft()).toEqual({
      title: '',
      what: '',
      why: '',
      evidence: '',
      acceptance: '',
      category: 'feature',
      size: 'M',
      risk: 'mid',
    });
  });

  it('takes the acceptance criteria one per line, without list marks or blank lines', () => {
    expect(lineItems('')).toEqual([]);
    expect(lineItems('  \n\n \t ')).toEqual([]);
    expect(lineItems('能导出\n  有测试  \r\n\n文档写清楚')).toEqual([
      '能导出',
      '有测试',
      '文档写清楚',
    ]);
    expect(
      lineItems(
        [
          '- [ ] 能导出',
          '- [x] 有测试',
          '* 星号',
          '+ 加号',
          '• 圆点',
          '1. 编号',
          '2) 括号',
          '3、顿号',
          '[ ] 只有框',
          '-',
          '- [ ]',
        ].join('\n'),
      ),
    ).toEqual(['能导出', '有测试', '星号', '加号', '圆点', '编号', '括号', '顿号', '只有框']);
    // What only looks like a mark keeps its first character.
    expect(lineItems('-1 表示不限\n1.5 秒内返回\n*重要*\n--verbose 能用')).toEqual([
      '-1 表示不限',
      '1.5 秒内返回',
      '*重要*',
      '--verbose 能用',
    ]);
  });

  it('can be sent once there is a title and what to do, within the limits', () => {
    const ok = repo('demo');
    expect(writeBlocker(ok, filled())).toBeNull();
    expect(writeBlocker(ok, emptyDraft())).toBe('先写标题');
    expect(writeBlocker(ok, filled({ title: '   ' }))).toBe('先写标题');
    expect(writeBlocker(ok, filled({ what: ' \n ' }))).toBe('写清楚要做什么');
    expect(writeBlocker(ok, filled({ title: 'x'.repeat(REQUIREMENT_TITLE_MAX) }))).toBeNull();
    // Counted once trimmed, as the Master counts.
    expect(
      writeBlocker(ok, filled({ title: ` ${'x'.repeat(REQUIREMENT_TITLE_MAX)} ` })),
    ).toBeNull();
    expect(writeBlocker(ok, filled({ title: 'x'.repeat(REQUIREMENT_TITLE_MAX + 1) }))).toBe(
      `标题最多 ${REQUIREMENT_TITLE_MAX} 个字`,
    );
    const long = 'x'.repeat(REQUIREMENT_TEXT_MAX + 1);
    expect(writeBlocker(ok, filled({ what: long }))).toBe(
      `「要做什么」最多 ${REQUIREMENT_TEXT_MAX} 个字`,
    );
    expect(writeBlocker(ok, filled({ why: long }))).toBe(
      `「为什么」最多 ${REQUIREMENT_TEXT_MAX} 个字`,
    );
    expect(writeBlocker(ok, filled({ acceptance: `ok\n${long}` }))).toBe(
      `每条验收标准最多 ${REQUIREMENT_TEXT_MAX} 个字`,
    );
    const lines = (n: number) => Array.from({ length: n }, (_, i) => `- ${i}`).join('\n');
    expect(writeBlocker(ok, filled({ acceptance: lines(REQUIREMENT_ITEMS_MAX) }))).toBeNull();
    // Blank lines are not criteria.
    expect(
      writeBlocker(ok, filled({ acceptance: `${lines(REQUIREMENT_ITEMS_MAX)}\n\n  \n` })),
    ).toBeNull();
    expect(writeBlocker(ok, filled({ acceptance: lines(REQUIREMENT_ITEMS_MAX + 1) }))).toBe(
      `验收标准最多 ${REQUIREMENT_ITEMS_MAX} 条`,
    );
    // The evidence goes by the same limits.
    expect(writeBlocker(ok, filled({ evidence: lines(REQUIREMENT_ITEMS_MAX) }))).toBeNull();
    expect(writeBlocker(ok, filled({ evidence: lines(REQUIREMENT_ITEMS_MAX + 1) }))).toBe(
      `证据最多 ${REQUIREMENT_ITEMS_MAX} 条`,
    );
    expect(writeBlocker(ok, filled({ evidence: `ok\n${long}` }))).toBe(
      `每条证据最多 ${REQUIREMENT_TEXT_MAX} 个字`,
    );
  });

  it('shows how full a list is under its field while it is typed', () => {
    const lines = (n: number) => Array.from({ length: n }, (_, i) => `- ${i}`).join('\n');
    expect(listFill('')).toEqual({
      count: 0,
      over: false,
      text: `最多 ${REQUIREMENT_ITEMS_MAX} 条`,
    });
    // Counted as sent: blank lines and list marks are not items.
    expect(listFill('- 能导出\n\n  \n1. 有测试')).toEqual({
      count: 2,
      over: false,
      text: `已有 2 条，最多 ${REQUIREMENT_ITEMS_MAX} 条`,
    });
    expect(listFill(lines(REQUIREMENT_ITEMS_MAX)).over).toBe(false);
    expect(listFill(lines(REQUIREMENT_ITEMS_MAX + 1))).toEqual({
      count: REQUIREMENT_ITEMS_MAX + 1,
      over: true,
      text: `已有 ${REQUIREMENT_ITEMS_MAX + 1} 条，超过了上限 ${REQUIREMENT_ITEMS_MAX} 条`,
    });
    const long = 'x'.repeat(REQUIREMENT_TEXT_MAX + 1);
    expect(listFill(`ok\n${long}`)).toEqual({
      count: 2,
      over: true,
      text: `已有 2 条，最多 ${REQUIREMENT_ITEMS_MAX} 条；有 1 条超过 ${REQUIREMENT_TEXT_MAX} 个字`,
    });
    // Over whenever the Master would refuse the list, as writeBlocker says.
    const ok = repo('demo');
    for (const text of ['', lines(3), lines(REQUIREMENT_ITEMS_MAX + 1), `ok\n${long}`]) {
      expect(listFill(text).over).toBe(writeBlocker(ok, filled({ acceptance: text })) !== null);
    }
    setLang('en');
    const texts = [
      listFill('').text,
      listFill('one').text,
      listFill(lines(3)).text,
      listFill(lines(REQUIREMENT_ITEMS_MAX + 1)).text,
      listFill(`${long}\n${long}`).text,
      listFill(`ok\n${long}`).text,
    ];
    expect(texts).toEqual([
      `At most ${REQUIREMENT_ITEMS_MAX} items`,
      `1 of at most ${REQUIREMENT_ITEMS_MAX} items`,
      `3 of at most ${REQUIREMENT_ITEMS_MAX} items`,
      `${REQUIREMENT_ITEMS_MAX + 1} items, over the limit of ${REQUIREMENT_ITEMS_MAX}`,
      `2 of at most ${REQUIREMENT_ITEMS_MAX} items; 2 items are longer than ${REQUIREMENT_TEXT_MAX} characters`,
      `2 of at most ${REQUIREMENT_ITEMS_MAX} items; 1 item is longer than ${REQUIREMENT_TEXT_MAX} characters`,
    ]);
    for (const text of texts) expect(text).not.toMatch(CHINESE);
  });

  it('cannot be sent while the repo has problems, whatever the draft', () => {
    const broken = repo('demo', { problems: ['模板 self-dev 不存在或无效'] });
    const reason = '这个仓库的配置有问题（见上面），改好之后才能写需求';
    expect(writeBlocker(broken, filled())).toBe(reason);
    expect(writeBlocker(broken, emptyDraft())).toBe(reason);
  });

  it('says why in English too', () => {
    setLang('en');
    const ok = repo('demo');
    const long = 'x'.repeat(REQUIREMENT_TEXT_MAX + 1);
    const reasons = [
      writeBlocker(repo('demo', { problems: ['broken'] }), filled()),
      writeBlocker(ok, emptyDraft()),
      writeBlocker(ok, filled({ title: 'x'.repeat(REQUIREMENT_TITLE_MAX + 1) })),
      writeBlocker(ok, filled({ what: '' })),
      writeBlocker(ok, filled({ what: long })),
      writeBlocker(ok, filled({ why: long })),
      writeBlocker(ok, filled({ acceptance: long })),
      writeBlocker(
        ok,
        filled({
          acceptance: Array.from({ length: REQUIREMENT_ITEMS_MAX + 1 }, () => 'a').join('\n'),
        }),
      ),
      writeBlocker(ok, filled({ evidence: long })),
      writeBlocker(
        ok,
        filled({
          evidence: Array.from({ length: REQUIREMENT_ITEMS_MAX + 1 }, () => 'a').join('\n'),
        }),
      ),
    ];
    expect(reasons).toEqual([
      'The repo has problems (see above); fix them before writing a requirement',
      'Write a title first',
      `A title has at most ${REQUIREMENT_TITLE_MAX} characters`,
      'Say what to do',
      `"What to do" has at most ${REQUIREMENT_TEXT_MAX} characters`,
      `"Why" has at most ${REQUIREMENT_TEXT_MAX} characters`,
      `Each acceptance criterion has at most ${REQUIREMENT_TEXT_MAX} characters`,
      `At most ${REQUIREMENT_ITEMS_MAX} acceptance criteria`,
      `Each item of evidence has at most ${REQUIREMENT_TEXT_MAX} characters`,
      `At most ${REQUIREMENT_ITEMS_MAX} items of evidence`,
    ]);
    for (const r of reasons) expect(r).not.toMatch(CHINESE);
  });

  it('sends the texts trimmed, the criteria as a list, and leaves blanks out', () => {
    const draft = filled({
      title: '  导出 CSV ',
      what: '\n加一个按钮\n',
      why: '  要发给别人 ',
      evidence: ' web/src/pages/Home.tsx \n\n- 现在只能截图',
      acceptance: '- [ ] 能导出\n\n- 有测试',
      category: 'bug',
      size: 'S',
      risk: 'low',
    });
    expect(requirementInput('demo', draft, true)).toEqual({
      repo: 'demo',
      title: '导出 CSV',
      what: '加一个按钮',
      why: '要发给别人',
      evidence: ['web/src/pages/Home.tsx', '现在只能截图'],
      acceptance: ['能导出', '有测试'],
      category: 'bug',
      size: 'S',
      risk: 'low',
      start: true,
    });
    const bare = requirementInput(
      'demo',
      filled({ why: '  ', evidence: ' \n', acceptance: '\n- \n' }),
      false,
    );
    expect(bare).toEqual({
      repo: 'demo',
      title: 'Export the Run list as CSV',
      what: 'Add an export button to the Run list',
      category: 'feature',
      size: 'M',
      risk: 'mid',
      start: false,
    });
    expect('why' in bare).toBe(false);
    expect('evidence' in bare).toBe(false);
    expect('acceptance' in bare).toBe(false);
  });

  it('says what became of the requirement written', () => {
    const pending = proposal({ id: 'p', author: 'human', scoutId: null, title: '导出 CSV' });
    const started = { ...pending, status: 'accepted' as const, runId: 'run-1' };
    const run = { id: 'run-1' } as RunSummary;
    expect(writtenText({ proposal: started, run })).toBe(
      '写好了「导出 CSV」，Run run-1 已经建好开工',
    );
    expect(writtenText({ proposal: pending })).toBe(
      '写好了「导出 CSV」，先存在下面的提案里；想开工时点「采纳」',
    );
    setLang('en');
    const english = { ...pending, title: 'Export CSV' };
    expect(writtenText({ proposal: { ...english, status: 'accepted' }, run })).toBe(
      'Wrote "Export CSV"; Run run-1 was created to work on it',
    );
    expect(writtenText({ proposal: english })).toBe(
      'Wrote "Export CSV" and kept it in the proposals below; accept it when you want it started',
    );
  });
});

describe('editing a pending proposal', () => {
  const scouted = proposal({
    id: 'p',
    title: '导出 CSV',
    what: '加一个按钮',
    why: '要发给别人',
    evidence: ['web/src/pages/Home.tsx'],
    acceptance: ['- 能导出', '有测试'],
    category: 'feature',
    size: 'L',
    risk: 'mid',
  });

  it('cannot be done while the repo left backlog.repos or has problems', () => {
    expect(editBlocker(scouted, repo('demo'))).toBeNull();
    expect(editBlocker(scouted, repo('demo', { problems: ['broken'] }))).toBe(
      '这个仓库的配置有问题（见上面），改好之后才能修改提案',
    );
    expect(editBlocker(scouted, null)).toBe(
      'demo 已经不在 config.yaml 的 backlog.repos 里，不能再修改它的提案；拒绝还可以',
    );
    // Not editable at all: nothing to block.
    expect(editBlocker({ ...scouted, status: 'accepted' }, null)).toBeNull();
    setLang('en');
    const reasons = [
      editBlocker(scouted, repo('demo', { problems: ['broken'] })),
      editBlocker(scouted, null),
    ];
    expect(reasons).toEqual([
      'The repo has problems (see above); fix them before editing a proposal',
      'demo is no longer in backlog.repos of config.yaml, so its proposals cannot be edited; they can still be rejected',
    ]);
    for (const r of reasons) expect(r).not.toMatch(CHINESE);
  });

  it('opens the form filled with what the proposal says, the lists one item per line', () => {
    expect(draftOf(scouted)).toEqual({
      title: '导出 CSV',
      what: '加一个按钮',
      why: '要发给别人',
      evidence: 'web/src/pages/Home.tsx',
      acceptance: '- 能导出\n有测试',
      category: 'feature',
      size: 'L',
      risk: 'mid',
    });
  });

  it('sends only the fields changed, as the Master takes them', () => {
    const before = draftOf(scouted);
    // Untouched, a list whose item looks like a list mark is kept as it was: not sent at all.
    expect(proposalEdit(before, before)).toEqual({});
    expect(proposalEdit(before, { ...before, title: '  导出 CSV ' })).toEqual({});
    expect(
      proposalEdit(before, {
        ...before,
        title: '导出成  CSV',
        acceptance: `${before.acceptance}\n- [ ] 文档写清楚`,
        size: 'M',
        risk: 'low',
      }),
    ).toEqual({
      title: '导出成 CSV',
      acceptance: ['能导出', '有测试', '文档写清楚'],
      size: 'M',
      risk: 'low',
    });
    // Emptying an optional field sends it empty.
    expect(proposalEdit(before, { ...before, why: ' ', evidence: '' })).toEqual({
      why: '',
      evidence: [],
    });
  });

  it('can be saved once something changed and the draft is one the Master takes', () => {
    const before = draftOf(scouted);
    expect(saveEditBlocker(before, before)).toBe('还没有改动');
    expect(saveEditBlocker(before, { ...before, size: 'M' })).toBeNull();
    expect(saveEditBlocker(before, { ...before, title: ' ' })).toBe('先写标题');
    expect(saveEditBlocker(before, { ...before, what: '' })).toBe('写清楚要做什么');
    setLang('en');
    expect(saveEditBlocker(before, before)).toBe('Nothing changed yet');
  });

  it('checks only the fields changed against the limits, as the Master does', () => {
    // A scout's lists may be longer than a human may write: they are kept when not changed.
    const long = 'x'.repeat(REQUIREMENT_TEXT_MAX + 1);
    const many = Array.from({ length: REQUIREMENT_ITEMS_MAX + 1 }, (_, i) => `第 ${i} 条`);
    const big = proposal({
      ...scouted,
      title: 't'.repeat(REQUIREMENT_TITLE_MAX + 1),
      why: long,
      evidence: [long],
      acceptance: many,
    });
    const before = draftOf(big);
    expect(saveEditBlocker(before, { ...before, risk: 'low' })).toBeNull();
    const retitled = { ...before, title: '短标题' };
    expect(saveEditBlocker(before, retitled)).toBeNull();
    expect(proposalEdit(before, retitled)).toEqual({ title: '短标题' });
    // A field changed is checked, the others still not.
    expect(saveEditBlocker(before, { ...before, acceptance: `${before.acceptance}\n再一条` })).toBe(
      `验收标准最多 ${REQUIREMENT_ITEMS_MAX} 条`,
    );
    expect(saveEditBlocker(before, { ...before, acceptance: '一条就够' })).toBeNull();
    expect(saveEditBlocker(before, { ...before, evidence: `${long}y` })).toBe(
      `每条证据最多 ${REQUIREMENT_TEXT_MAX} 个字`,
    );
    expect(saveEditBlocker(before, { ...before, why: `${long}y` })).toBe(
      `「为什么」最多 ${REQUIREMENT_TEXT_MAX} 个字`,
    );
    expect(saveEditBlocker(before, { ...before, title: `${before.title}t` })).toBe(
      `标题最多 ${REQUIREMENT_TITLE_MAX} 个字`,
    );
    // A title and what to do are needed whatever changed.
    expect(saveEditBlocker(before, { ...before, title: '' })).toBe('先写标题');
    expect(saveEditBlocker(before, { ...before, what: ' ' })).toBe('写清楚要做什么');

    // Under the fields: a list left alone is not marked over the limit, and says it is kept.
    const untouched = editLists(big, before, { ...before, title: '短标题' });
    expect(untouched.acceptance.checked).toBe(false);
    expect(listFill(before.acceptance, untouched.acceptance.checked)).toEqual({
      count: REQUIREMENT_ITEMS_MAX + 1,
      over: false,
      text: `已有 ${REQUIREMENT_ITEMS_MAX + 1} 条，超过了上限 ${REQUIREMENT_ITEMS_MAX} 条；这一栏没改动，原样保留，不受上限限制`,
    });
    // Changed, it is.
    const more = { ...before, acceptance: `${before.acceptance}\n再一条` };
    const touched = editLists(big, before, more);
    expect(touched.acceptance.checked).toBe(true);
    expect(listFill(more.acceptance, touched.acceptance.checked).over).toBe(true);
    // Within the limits, nothing more is said either way.
    expect(listFill('一条', false)).toEqual(listFill('一条'));
    setLang('en');
    const kept = listFill(before.evidence, false).text;
    expect(kept).toBe(
      `1 of at most ${REQUIREMENT_ITEMS_MAX} items; 1 item is longer than ${REQUIREMENT_TEXT_MAX} characters; left unchanged, it is kept as it is whatever the limit`,
    );
  });

  it('tells which lists would be split into other items once their field changes', () => {
    expect(resplitOnEdit([])).toBe(false);
    expect(resplitOnEdit(['web/src/pages/Home.tsx', '能导出'])).toBe(false);
    // An item with a line break in it, or starting with a list mark.
    expect(resplitOnEdit(['第一行\n第二行'])).toBe(true);
    expect(resplitOnEdit(scouted.acceptance)).toBe(true);
    expect(resplitOnEdit(['1. 先做这个'])).toBe(true);
    // Marks that are not list marks stay.
    expect(resplitOnEdit(['-1 表示不限', '1.5 秒内返回'])).toBe(false);
    // The edit form warns under each list field it holds for.
    const before = draftOf(scouted);
    expect(editLists(scouted, before, before)).toEqual({
      evidence: { checked: false, resplit: false },
      acceptance: { checked: false, resplit: true },
    });
    expect(editLists(scouted, before, { ...before, evidence: '另一个文件' })).toEqual({
      evidence: { checked: true, resplit: false },
      acceptance: { checked: false, resplit: true },
    });
    expect(resplitText()).toContain('不动这一栏就原样保留');
    setLang('en');
    expect(resplitText()).not.toMatch(CHINESE);
  });

  it('marks a proposal a human edited, and says when', () => {
    expect(editedMark(scouted)).toBeNull();
    expect(editedAtText(scouted)).toBeNull();
    const at = '2026-11-25T10:30:00.000Z';
    const edited = { ...scouted, editedAt: at };
    expect(editedMark(edited)).toBe('改过');
    expect(editedAtText(edited, NOW)).toBe(`${formatTime(at, NOW)} 有人改过这条提案`);
    // Still marked once decided.
    const decided: ProposalView = { ...edited, status: 'accepted' };
    expect(editedMark(decided)).toBe('改过');
    setLang('en');
    expect(editedMark(edited)).toBe('Edited');
    expect(editedAtText(edited, NOW)).toBe(`Edited by a human ${formatTime(at, NOW)}`);
  });

  it('says what became of the proposal edited', () => {
    expect(editedResultText(scouted)).toBe('改好了');
    const accepted = { ...scouted, status: 'accepted' as const, auto: true, runId: 'run-1' };
    expect(editedResultText(accepted)).toBe(
      '改好了；改过之后在自动采纳范围内，已经自动采纳，建了 Run run-1',
    );
    setLang('en');
    const texts = [editedResultText(scouted), editedResultText(accepted)];
    expect(texts).toEqual([
      'Saved',
      'Saved; the edit put it within auto-accept, so it was accepted automatically and Run run-1 was created',
    ]);
    for (const text of texts) expect(text).not.toMatch(CHINESE);
  });
});

describe('local proposal labels', () => {
  it('counts the proposals of a repo by status', () => {
    const ps = [
      proposal({ id: '1' }),
      proposal({ id: '2' }),
      proposal({ id: '3', status: 'accepted' }),
      proposal({ id: '4', status: 'rejected' }),
    ];
    expect(proposalCountsText(ps)).toBe('2 条待处理、1 条已采纳、1 条已拒绝');
    expect(proposalCountsText(ps.slice(2))).toBe('1 条已采纳、1 条已拒绝');
    expect(proposalCountsText([])).toBeNull();
    setLang('en');
    expect(proposalCountsText(ps)).toBe('2 pending, 1 accepted, 1 rejected');
  });

  it('labels the statuses in the language in use', () => {
    expect(PROPOSAL_STATUS.pending).toMatchObject({ label: '待处理', tone: 'attention' });
    expect(PROPOSAL_STATUS.accepted).toMatchObject({ label: '已采纳', tone: 'success' });
    expect(PROPOSAL_STATUS.rejected).toMatchObject({ label: '已拒绝', tone: 'muted' });
    expect(PROPOSAL_STATUS.failed).toMatchObject({ label: '已失败', tone: 'danger' });
    expect(PROPOSAL_STATUS.obsolete).toMatchObject({ label: '不再需要', tone: 'muted' });
    setLang('en');
    expect(Object.values(PROPOSAL_STATUS).map((s) => s.label)).toEqual([
      'Pending',
      'Accepted',
      'Rejected',
      'Failed',
      'No longer needed',
    ]);
  });

  it('counts the failed ones too', () => {
    const ps = [proposal({ id: '1', status: 'accepted' }), proposal({ id: '2', status: 'failed' })];
    expect(proposalCountsText(ps)).toBe('1 条已采纳、1 条已失败');
    setLang('en');
    expect(proposalCountsText(ps)).toBe('1 accepted, 1 failed');
  });

  it('counts, dates and explains the ones no longer needed', () => {
    const at = '2026-11-20T09:30:00.000Z';
    const time = formatTime(at, NOW);
    const ps = [
      proposal({ id: '1', status: 'accepted' }),
      proposal({ id: '2', status: 'obsolete', decidedAt: at }),
    ];
    expect(proposalCountsText(ps)).toBe('1 条已采纳、1 条不再需要');
    expect(decidedText(ps[1] as ProposalView, NOW)).toBe(`${time} 不再需要`);
    expect(decidedText({ ...(ps[1] as ProposalView), decidedAt: null }, NOW)).toBe('不再需要');
    const pending = proposal({ id: '3' });
    expect(obsoleteText(pending)).toBeNull();
    expect(obsoleteText({ ...pending, status: 'failed' })).toBeNull();
    expect(obsoleteText({ status: 'obsolete', runId: null })).toBe(
      '要修的目标分支已经被别的方式修好（比如有人直接在目标分支上修好了），这条修复提案不再需要',
    );
    expect(obsoleteText({ status: 'obsolete', runId: 'run-1' })).toContain(
      '它的 Run 没做完，不再接着做，也不重做',
    );
    setLang('en');
    expect(proposalCountsText(ps)).toBe('1 accepted, 1 no longer needed');
    expect(decidedText(ps[1] as ProposalView, NOW)).toBe(`No longer needed since ${time}`);
    const english = [
      obsoleteText({ status: 'obsolete', runId: null }),
      obsoleteText({ status: 'obsolete', runId: 'run-1' }),
    ];
    expect(english[0]).toBe(
      'The target branch it was to fix was fixed another way (someone fixed it on the branch directly, say), so this proposal is no longer needed',
    );
    expect(english[1]).toContain('its Run, not done, is neither carried on nor redone');
    expect(english.join('\n')).not.toMatch(/\p{Script=Han}/u);
  });

  it('tells the attempts at a proposal, the redo to come and why each attempt failed', () => {
    const failures = [
      { runId: 'run-1', attempt: 1, stage: '编码', error: '模型额度用完了' },
      { runId: 'run-2', attempt: 2, stage: null, error: '准备命令失败' },
    ];
    const first = proposal({ id: 'p', status: 'accepted', runId: 'run-1' });
    expect(attemptsText(first)).toBeNull();
    expect(attemptsText(proposal({ id: 'p' }))).toBeNull();
    // Its first Run failed and waits to be redone: of as many attempts as the API says it gets.
    const waiting = { ...first, failures: failures.slice(0, 1), redo: 'pending' as const };
    expect(attemptsText(waiting)).toBe('第 1/3 次尝试');
    const redone = { ...first, runId: 'run-3', attempt: 3, failures };
    expect(attemptsText(redone)).toBe('第 3/3 次尝试');
    expect(attemptsText({ ...redone, maxAttempts: 5 })).toBe('第 3/5 次尝试');
    // Without the setting once the repo left backlog.repos.
    expect(attemptsText({ ...redone, maxAttempts: null })).toBe('第 3 次尝试');
    const failed = {
      ...redone,
      status: 'failed' as const,
      failures: [...failures, { runId: 'run-3', attempt: 3, stage: null, error: '又失败了' }],
    };
    expect(attemptsText(failed)).toBe(
      '失败 3 次，达到尝试次数上限（max_run_attempts），不再自动重做',
    );
    // Started over once, its attempts from 1 again, and failed again: counted since.
    const again = {
      ...failed,
      attempt: 2,
      maxAttempts: 2,
      failures: [
        ...failed.failures,
        { runId: 'run-4', attempt: 1, stage: '编码', error: '还是不行' },
        { runId: 'run-5', attempt: 2, stage: null, error: '还是不行' },
      ],
    };
    expect(attemptsText(again)).toBe(
      '重新开始后又失败 2 次，达到尝试次数上限（max_run_attempts），不再自动重做',
    );
    // Started over and at work again: which attempt of this round.
    const restarted = { ...again, status: 'accepted' as const, runId: 'run-6', attempt: 1 };
    expect(attemptsText({ ...restarted, maxAttempts: 3 })).toBe('第 1/3 次尝试');

    expect(proposalRedoText(first, NOW)).toBeNull();
    const redoAt = '2026-11-25T12:30:00.000Z';
    expect(proposalRedoText({ ...waiting, redoAt }, NOW)).toBe(
      `预计 ${formatTime(redoAt, NOW)} 自动重做，开始第 2 次尝试`,
    );
    expect(proposalRedoText({ ...waiting, redoAt: '2026-11-25T03:00:00.000Z' }, NOW)).toBe(
      '下一次检查时自动重做，开始第 2 次尝试',
    );
    // A step of GitHub has no attempts of a proposal.
    expect(proposalRedoText({ attempt: null, redoAt }, NOW)).toBeNull();

    expect(failures.map((f) => failureLabel(f))).toEqual([
      '第 1 次，失败在「编码」阶段',
      '第 2 次',
    ]);
    expect(failureLabels(again.failures)).toEqual([
      '第 1 次，失败在「编码」阶段',
      '第 2 次',
      '第 3 次',
      '第 2 轮第 1 次，失败在「编码」阶段',
      '第 2 轮第 2 次',
    ]);
    setLang('en');
    expect(attemptsText(redone)).toBe('Attempt 3 of 3');
    expect(attemptsText(failed)).toBe(
      'Failed 3 times, the most attempts it gets (max_run_attempts); not redone any more',
    );
    expect(attemptsText(again)).toBe(
      'Failed 2 more times after being started over, the most attempts it gets (max_run_attempts); not redone any more',
    );
    expect(failureLabels(again.failures)).toEqual([
      'Attempt 1, failed in the "编码" stage',
      'Attempt 2',
      'Attempt 3',
      'Round 2, attempt 1, failed in the "编码" stage',
      'Round 2, attempt 2',
    ]);
  });

  it('offers to start a failed proposal over, and says why it cannot be now', () => {
    const failed = proposal({ id: 'p', status: 'failed', restartable: true });
    expect(restartHint(proposal({ id: 'p', status: 'accepted' }))).toBeNull();
    expect(restartHint(failed)).toBe(
      '不再自动重做了。修好原因后可以重新开始：次数从头算，马上建一个新的 Run，它会看到之前每次失败的原因',
    );
    expect(restartHint({ ...failed, iterationId: 'iteration-1' })).toContain(
      '迭代没有别的步骤卡住时回到进行中',
    );
    expect(restartBlocker(failed, repo('demo'))).toBeNull();
    expect(restartBlocker({ ...failed, restartable: false }, null)).toBeNull();
    expect(restartBlocker(failed, null)).toBe(
      'demo 已经不在 config.yaml 的 backlog.repos 里，不能再重新开始它的提案',
    );
    expect(restartBlocker(failed, repo('demo', { problems: ['x'] }))).toBe(
      '这个仓库的配置有问题（见上面），改好之后才能重新开始',
    );
    expect(restartLabels()).toEqual({
      label: '重新开始',
      confirm: '确认重新开始：次数从头算，马上建 Run',
    });
    expect(failuresHeading(3)).toBe('失败的尝试（3 次）及原因');
    setLang('en');
    expect(restartLabels().label).toBe('Start over');
    expect(restartBlocker(failed, repo('demo', { problems: ['模板 x 不存在', 'y'] }), false)).toBe(
      'demo has problems; fix them before starting it over: 模板 x 不存在; y',
    );
    expect(restartHint({ ...failed, iterationId: 'iteration-1' })).toBe(
      'It is not redone automatically any more. Once the cause is fixed, start it over: its attempts count from 1 again, and a new Run is created at once, told why each earlier attempt failed; the iteration goes on again unless another step still blocks it',
    );
  });

  it("says why a failed step cannot be started over, by its iteration's repo in the backlog", () => {
    const step = { restartable: true };
    const backlog = {
      repos: [repo('other', { problems: ['别的仓库的问题'] }), repo('demo', { problems: [] })],
    };
    // Not known yet: nothing held back on a guess.
    expect(stepRestartBlocker(step, 'demo', undefined)).toBeNull();
    expect(stepRestartBlocker(step, 'demo', backlog)).toBeNull();
    expect(stepRestartBlocker({ restartable: false }, 'gone', backlog)).toBeNull();
    expect(stepRestartBlocker(step, 'gone', backlog)).toBe(
      'gone 已经不在 config.yaml 的 backlog.repos 里，不能再重新开始它的提案',
    );
    // The iteration's page does not show the repo's problems: they are spelled out.
    expect(stepRestartBlocker(step, 'other', backlog)).toBe(
      'other 的配置有问题，改好之后才能重新开始：别的仓库的问题',
    );
    const broken = { repos: [repo('demo', { problems: ['模板 x 不存在', 'demo 没有注册'] })] };
    expect(stepRestartBlocker(step, 'demo', broken)).toBe(
      'demo 的配置有问题，改好之后才能重新开始：模板 x 不存在；demo 没有注册',
    );
  });

  it('has no Chinese left in English', () => {
    setLang('en');
    const pending = proposal({ id: 'p' });
    const auto = { maxRisk: 'low', maxSize: 'M' } as const;
    const texts = [
      ...Object.values(PROPOSAL_STATUS).map((s) => s.label),
      acceptBlocker(pending, null),
      acceptBlocker(pending, repo('demo', { problems: ['x'] })),
      pendingText(pending, auto),
      pendingText({ ...pending, risk: 'high' }, auto),
      proposalCountsText([
        pending,
        { ...pending, status: 'accepted' },
        { ...pending, status: 'rejected' },
      ]),
      decidedText(
        { ...pending, status: 'accepted', auto: true, decidedAt: NOW.toISOString() },
        NOW,
      ),
      decidedText({ ...pending, status: 'rejected', decidedAt: NOW.toISOString() }, NOW),
      pollText(5, NOW.toISOString(), NOW),
      proposalCountsText([{ status: 'failed' }]),
      attemptsText({ status: 'accepted', attempt: 2, maxAttempts: 3, failures: [] }),
      attemptsText({ status: 'failed', attempt: 1, maxAttempts: 1, failures: [] }),
      attemptsText({
        status: 'failed',
        attempt: 1,
        maxAttempts: 1,
        failures: [{ attempt: 1 }, { attempt: 1 }],
      }),
      attemptText(2, null),
      proposalRedoText({ attempt: 1, redoAt: NOW.toISOString() }, NOW),
      failureLabel({ attempt: 1, stage: 'coding' }),
      ...failureLabels([
        { attempt: 1, stage: null },
        { attempt: 1, stage: 'coding' },
      ]),
      failuresHeading(1),
      restartHint({ restartable: true, iterationId: null }),
      restartHint({ restartable: true, iterationId: 'iteration-1' }),
      restartBlocker({ restartable: true, repo: 'demo' }, null),
      restartBlocker({ restartable: true, repo: 'demo' }, repo('demo', { problems: ['x'] })),
      stepRestartBlocker({ restartable: true }, 'gone', { repos: [] }),
      stepRestartBlocker({ restartable: true }, 'demo', {
        repos: [repo('demo', { problems: ['x'] })],
      }),
      restartLabels().label,
      restartLabels().confirm,
    ];
    for (const s of texts) {
      expect(s).toBeTruthy();
      expect(s).not.toMatch(CHINESE);
    }
  });
});

describe('scoutProposalFiled', () => {
  it('tells an issue, a local proposal, and one filed nowhere apart', () => {
    expect(scoutProposalFiled({ issue: { number: 3, url: 'u', auto: true } })).toEqual({
      where: 'issue',
      auto: true,
    });
    expect(scoutProposalFiled({ local: { id: 'proposal-1', auto: false } })).toEqual({
      where: 'local',
      auto: false,
    });
    expect(scoutProposalFiled({ local: { id: 'proposal-1', auto: true } })).toEqual({
      where: 'local',
      auto: true,
    });
    expect(scoutProposalFiled({})).toEqual({ where: null, auto: false });
  });
});

describe('backlogOutdatedBy', () => {
  it('reloads the local backlog on proposals, iterations, scouts, new Runs, Run statuses and reloads', () => {
    for (const type of [
      'proposal.auto_accepted',
      'proposal.accepted',
      'proposal.rejected',
      'iteration.accepted',
      'iteration.cancelled',
      'scout.started',
      'scout.completed',
      'run.created',
      'run.status',
      'config.reloaded',
      'repo.target_repair_filed',
      'repo.target_repair_closed',
    ]) {
      expect(backlogOutdatedBy(type), type).toBe(true);
    }
    for (const type of ['attempt.started', 'github.error', 'upgrade.done', 'run.blocked']) {
      expect(backlogOutdatedBy(type), type).toBe(false);
    }
  });

  it("reloads what is seen of a repo's git remote on its events, not on a code host's", () => {
    const git = { platform: 'git', remoteName: 'origin', repo: 'demo' };
    for (const type of ['github.pushed', 'github.pulled', 'github.diverged', 'github.error']) {
      expect(remoteSyncOutdatedBy({ type, data: git }), type).toBe(true);
      expect(remoteSyncOutdatedBy({ type, data: { repo: 'demo' } }), type).toBe(false);
      expect(remoteSyncOutdatedBy({ type, data: { platform: 'gitlab' } }), type).toBe(false);
    }
    expect(remoteSyncOutdatedBy({ type: 'proposal.accepted', data: git })).toBe(false);
  });
});

describe('pollText', () => {
  it('says how often the Master checks and when it last did', () => {
    expect(pollText(5, null, NOW)).toBe('每 5 分钟检查一次');
    expect(pollText(5, '2026-11-25T09:30:00', NOW)).toBe('每 5 分钟检查一次 · 上次 09:30:00');
    setLang('en');
    expect(pollText(1, null, NOW)).toBe('Checks every 1 minute');
    expect(pollText(5, '2026-11-25T09:30:00', NOW)).toBe('Checks every 5 minutes · last 09:30:00');
  });
});
