import { afterEach, describe, expect, it } from 'vitest';
import { type AgentResult, EMPTY_USAGE } from '../src/adapters/types.js';
import {
  ACCEPTANCE_REPORT_JSON_SCHEMA,
  type AcceptanceReport,
  AcceptanceReportSchema,
  ASSESS_REPORT_JSON_SCHEMA,
  AssessReportSchema,
  deniedOperations,
  extractStructured,
  formatAcceptanceFailures,
  formatAcceptanceReport,
  formatPlan,
  formatReviewIssues,
  MAX_PLAN_TASKS,
  PLAN_REPORT_JSON_SCHEMA,
  PlanReportSchema,
  parseReport,
  ReviewReportSchema,
  resultProblem,
  schemaEnumValues,
  TASK_REPORT_JSON_SCHEMA,
  TaskReportSchema,
} from '../src/engine/contracts.js';
import { maskAgentResult } from '../src/engine/engine.js';
import { setLang } from '../src/i18n.js';

describe('agent output contracts', () => {
  it('prefers the CLI structured output', () => {
    expect(extractStructured({ a: 1 }, '```json\n{"a":2}\n```')).toEqual({ a: 1 });
  });

  it('lists the words the output formats fix, for masking to leave alone', () => {
    expect([...schemaEnumValues(TASK_REPORT_JSON_SCHEMA)]).toEqual(['done', 'incomplete']);
    expect(schemaEnumValues(ACCEPTANCE_REPORT_JSON_SCHEMA)).toEqual(
      new Set(['pass', 'fail', 'skipped']),
    );
    expect(schemaEnumValues(ASSESS_REPORT_JSON_SCHEMA)).toContain('go');
    expect(schemaEnumValues(ASSESS_REPORT_JSON_SCHEMA)).toContain('high');
    expect(schemaEnumValues({ properties: { a: { const: 'fixed' } } })).toEqual(new Set(['fixed']));
  });

  it('takes the last ```json block, or the whole message', () => {
    const msg = 'x\n```json\n{"a":1}\n```\nmore\n```json\n{"a":2}\n```\n';
    expect(extractStructured(undefined, msg)).toEqual({ a: 2 });
    expect(extractStructured(null, ' {"a":3} ')).toEqual({ a: 3 });
    expect(extractStructured(undefined, 'no json here')).toBeUndefined();
  });

  it('validates against the schema with readable errors', () => {
    const ok = parseReport(
      TaskReportSchema,
      undefined,
      '```json\n{"status":"done","summary":"s"}\n```',
    );
    expect(ok).toEqual({ ok: true, value: { status: 'done', summary: 's' } });
    const bad = parseReport(TaskReportSchema, { status: 'finished' }, '');
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toMatch(/status/);
  });

  it('exports a JSON schema usable with --json-schema', () => {
    expect(TASK_REPORT_JSON_SCHEMA).toMatchObject({
      type: 'object',
      required: ['status', 'summary'],
    });
    // Claude Code rejects the draft 2020-12 $schema marker (found by test/real).
    expect(TASK_REPORT_JSON_SCHEMA).not.toHaveProperty('$schema');
  });

  it('lists each denied operation on one line and reads the list back', () => {
    const done = parseReport(TaskReportSchema, { status: 'done', summary: 's' }, '');
    const denials = [
      'Bash: git commit -m "a"',
      'Bash: cat <<EOF > x\n  line one\n\tline two\nEOF',
      'Read: /etc/hosts',
    ];
    const problem = resultProblem(done, denials);
    expect(problem?.kind).toBe('denied');
    const message = problem?.message ?? '';
    expect(message.split('\n')).toHaveLength(1 + denials.length);
    expect(message).toContain('- Bash: cat <<EOF > x line one line two EOF');
    expect(deniedOperations(message)).toEqual([
      'Bash: git commit -m "a"',
      'Bash: cat <<EOF > x line one line two EOF',
      'Read: /etc/hosts',
    ]);
  });

  it('reads no denied operations from other feedback', () => {
    const incomplete = parseReport(TaskReportSchema, { status: 'incomplete', summary: '- x' }, '');
    const bad = parseReport(TaskReportSchema, undefined, 'no json');
    expect(deniedOperations(resultProblem(incomplete, ['Bash: ls'])?.message ?? '')).toEqual([]);
    expect(deniedOperations(resultProblem(bad, ['Bash: ls'])?.message ?? '')).toEqual([]);
    expect(deniedOperations('做完了')).toEqual([]);
    expect(deniedOperations('')).toEqual([]);
  });

  it('formats review issues with their severity', () => {
    const report = ReviewReportSchema.parse({
      summary: '基本可以',
      issues: [
        { severity: 'must', file: 'a.ts', description: '有 bug' },
        { severity: 'suggestion', description: '命名可以更好' },
      ],
    });
    expect(formatReviewIssues(report)).toBe(
      '评审结论：基本可以\n1. [必须修改]（a.ts） 有 bug\n2. [建议] 命名可以更好',
    );
  });

  it('takes a plan of 1 to 8 steps, each with a title and instructions', () => {
    const step = (n: number) => ({ title: ` 第 ${n} 步 `, instructions: `做第 ${n} 步` });
    const ok = parseReport(PlanReportSchema, { tasks: [step(1), step(2)] }, '');
    expect(ok).toEqual({
      ok: true,
      value: {
        tasks: [
          { title: '第 1 步', instructions: '做第 1 步' },
          { title: '第 2 步', instructions: '做第 2 步' },
        ],
      },
    });
    if (ok.ok)
      expect(formatPlan(ok.value)).toBe('1. 第 1 步\n\n做第 1 步\n\n2. 第 2 步\n\n做第 2 步');
    expect(
      parseReport(PlanReportSchema, { tasks: Array.from({ length: 8 }, (_, i) => step(i)) }, '').ok,
    ).toBe(true);
    // No step at all would leave the stage with nothing to do; more than 8 cost more than they save.
    for (const tasks of [[], Array.from({ length: MAX_PLAN_TASKS + 1 }, (_, i) => step(i))]) {
      const bad = parseReport(PlanReportSchema, { tasks }, '');
      expect(bad.ok ? '' : bad.error).toMatch(/^JSON 结果不符合约定：tasks: /);
    }
    for (const broken of [
      { title: '', instructions: 'x' },
      { title: 'x', instructions: ' ' },
      { title: 'x' },
    ]) {
      expect(parseReport(PlanReportSchema, { tasks: [broken] }, '').ok).toBe(false);
    }
    expect(PLAN_REPORT_JSON_SCHEMA).toMatchObject({
      type: 'object',
      required: ['tasks'],
      properties: { tasks: { type: 'array', minItems: 1, maxItems: MAX_PLAN_TASKS } },
    });
    expect(PLAN_REPORT_JSON_SCHEMA).not.toHaveProperty('$schema');
  });

  it('takes an optional size of S, M or L in an assessment', () => {
    const base = { verdict: 'go', summary: 'fine' };
    for (const size of ['S', 'M', 'L']) {
      const parsed = parseReport(AssessReportSchema, { ...base, size }, '');
      expect(parsed.ok && parsed.value.size).toBe(size);
    }
    const without = parseReport(AssessReportSchema, base, '');
    expect(without.ok && without.value.size).toBeUndefined();
    // Also with ask and drop.
    expect(
      parseReport(AssessReportSchema, { verdict: 'drop', summary: 's', size: 'M' }, '').ok,
    ).toBe(true);
    for (const size of ['XL', 's', '', 3]) {
      expect(parseReport(AssessReportSchema, { ...base, size }, '').ok).toBe(false);
    }
    expect(ASSESS_REPORT_JSON_SCHEMA).toMatchObject({
      properties: { size: { type: 'string', enum: ['S', 'M', 'L'] } },
    });
    expect((ASSESS_REPORT_JSON_SCHEMA as { required: string[] }).required).not.toContain('size');
  });

  it('takes an optional difficulty of low, mid or high in an assessment', () => {
    const base = { verdict: 'go', summary: 'fine' };
    for (const difficulty of ['low', 'mid', 'high']) {
      const parsed = parseReport(AssessReportSchema, { ...base, difficulty }, '');
      expect(parsed.ok && parsed.value.difficulty).toBe(difficulty);
    }
    // A go without one is not a format error.
    const without = parseReport(AssessReportSchema, base, '');
    expect(without.ok).toBe(true);
    expect(without.ok && without.value.difficulty).toBeUndefined();
    // Also with ask and drop.
    expect(
      parseReport(AssessReportSchema, { verdict: 'drop', summary: 's', difficulty: 'high' }, '').ok,
    ).toBe(true);
    for (const difficulty of ['medium', 'LOW', '低', '', 2]) {
      expect(parseReport(AssessReportSchema, { ...base, difficulty }, '').ok).toBe(false);
    }
    expect(ASSESS_REPORT_JSON_SCHEMA).toMatchObject({
      properties: { difficulty: { type: 'string', enum: ['low', 'mid', 'high'] } },
    });
    expect((ASSESS_REPORT_JSON_SCHEMA as { required: string[] }).required).not.toContain(
      'difficulty',
    );
  });

  it('takes optional touches in an assessment as written, any number of them', () => {
    const base = { verdict: 'go', summary: 'fine' };
    // Paths are taken as written: cleaning them up is normalizeTouches' job, not the contract's.
    const touches = ['src/engine/', './docs/running.md', '../outside', '/etc/passwd', ''];
    const parsed = parseReport(AssessReportSchema, { ...base, touches }, '');
    expect(parsed.ok && parsed.value.touches).toEqual(touches);
    // More than the 20 that are kept do not fail the report.
    const many = Array.from({ length: 30 }, (_, i) => `src/f${i}.ts`);
    const long = parseReport(AssessReportSchema, { ...base, touches: many }, '');
    expect(long.ok && long.value.touches).toHaveLength(30);
    const without = parseReport(AssessReportSchema, base, '');
    expect(without.ok).toBe(true);
    expect(without.ok && without.value.touches).toBeUndefined();
    // Also with ask and drop (only a go's are taken).
    expect(
      parseReport(AssessReportSchema, { verdict: 'drop', summary: 's', touches: ['src'] }, '').ok,
    ).toBe(true);
    for (const bad of ['src', [1], [null], { a: 'src' }]) {
      expect(parseReport(AssessReportSchema, { ...base, touches: bad }, '').ok).toBe(false);
    }
    expect(ASSESS_REPORT_JSON_SCHEMA).toMatchObject({
      properties: { touches: { type: 'array', items: { type: 'string' } } },
    });
    expect((ASSESS_REPORT_JSON_SCHEMA as { required: string[] }).required).not.toContain('touches');
  });
});

const acceptance = (report: Partial<AcceptanceReport> = {}): AcceptanceReport => ({
  verdict: 'fail',
  checks: [
    { criterion: '首页能打开', result: 'pass', evidence: 'curl / 返回 200' },
    {
      criterion: '提交表单后列表里有新条目',
      result: 'fail',
      evidence: 'POST /items 返回 500\n响应：{"error":"db locked"}',
    },
    { criterion: '付款成功后发邮件', result: 'skipped', evidence: '要用真实的付款账号' },
  ],
  summary: '表单提交失败',
  ...report,
});

describe('acceptance report contract', () => {
  it('takes a verdict, checks with a result and evidence each, and a summary', () => {
    const report = acceptance();
    expect(parseReport(AcceptanceReportSchema, undefined, JSON.stringify(report))).toEqual({
      ok: true,
      value: report,
    });
    const passed = acceptance({
      verdict: 'pass',
      checks: [
        { criterion: ' 首页能打开 ', result: 'pass', evidence: ' curl / 返回 200 ' },
        { criterion: '付款成功后发邮件', result: 'skipped', evidence: '要用真实的付款账号' },
      ],
    });
    const parsed = parseReport(AcceptanceReportSchema, passed, '');
    expect(parsed.ok).toBe(true);
    // Trimmed like the other contracts' texts.
    expect(parsed.ok && parsed.value.checks[0]).toEqual({
      criterion: '首页能打开',
      result: 'pass',
      evidence: 'curl / 返回 200',
    });
  });

  it('rejects missing or unknown fields and empty texts', () => {
    const check = { criterion: 'c', result: 'pass', evidence: 'e' };
    for (const bad of [
      { verdict: 'ok', checks: [check], summary: 's' },
      { verdict: 'pass', checks: [], summary: 's' },
      { verdict: 'pass', checks: [check] },
      { verdict: 'pass', checks: [check], summary: ' ' },
      { verdict: 'pass', checks: [{ ...check, result: 'passed' }], summary: 's' },
      { verdict: 'pass', checks: [{ ...check, criterion: '' }], summary: 's' },
      { verdict: 'pass', checks: [{ ...check, evidence: '  ' }], summary: 's' },
      { verdict: 'pass', checks: [{ criterion: 'c', result: 'pass' }], summary: 's' },
      { checks: [check], summary: 's' },
    ]) {
      expect(parseReport(AcceptanceReportSchema, bad, '').ok, JSON.stringify(bad)).toBe(false);
    }
  });

  it('reworks a verdict that disagrees with the checks', () => {
    const passWithFailure = parseReport(
      AcceptanceReportSchema,
      acceptance({ verdict: 'pass' }),
      '',
    );
    expect(passWithFailure.ok ? '' : passWithFailure.error).toBe(
      'JSON 结果不符合约定：verdict: 有 result 为 fail 的条目时 verdict 要为 fail',
    );
    const failWithout = parseReport(
      AcceptanceReportSchema,
      acceptance({
        checks: [{ criterion: '首页能打开', result: 'pass', evidence: 'curl / 返回 200' }],
      }),
      '',
    );
    expect(failWithout.ok ? '' : failWithout.error).toBe(
      'JSON 结果不符合约定：checks: verdict 为 fail 时要在 checks 里写明哪些条目没通过（result 为 fail）和证据',
    );
    // Skipped checks alone do not fail the acceptance.
    const skipped = acceptance({
      verdict: 'pass',
      checks: [{ criterion: '付款成功后发邮件', result: 'skipped', evidence: '要用真实账号' }],
    });
    expect(parseReport(AcceptanceReportSchema, skipped, '').ok).toBe(true);
  });

  it('exports a JSON schema usable with --json-schema, protocol words unchanged', () => {
    expect(ACCEPTANCE_REPORT_JSON_SCHEMA).toMatchObject({
      type: 'object',
      properties: {
        verdict: { type: 'string', enum: ['pass', 'fail'] },
        checks: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: { result: { type: 'string', enum: ['pass', 'fail', 'skipped'] } },
          },
        },
        summary: { type: 'string' },
      },
    });
    expect((ACCEPTANCE_REPORT_JSON_SCHEMA as { required: string[] }).required.sort()).toEqual([
      'checks',
      'summary',
      'verdict',
    ]);
    const items = (
      ACCEPTANCE_REPORT_JSON_SCHEMA as { properties: { checks: { items: { required: string[] } } } }
    ).properties.checks.items;
    expect(items.required.sort()).toEqual(['criterion', 'evidence', 'result']);
    expect(ACCEPTANCE_REPORT_JSON_SCHEMA).not.toHaveProperty('$schema');
  });

  it('formats the whole result for people, every check with its result and evidence', () => {
    expect(formatAcceptanceReport(acceptance())).toBe(
      [
        '验收结论：没有通过',
        '表单提交失败',
        '',
        '1. [通过] 首页能打开',
        '   证据：curl / 返回 200',
        '',
        '2. [没通过] 提交表单后列表里有新条目',
        '   证据：POST /items 返回 500',
        '   响应：{"error":"db locked"}',
        '',
        '3. [没有核对] 付款成功后发邮件',
        '   证据：要用真实的付款账号',
      ].join('\n'),
    );
    const passed = acceptance({
      verdict: 'pass',
      checks: [{ criterion: '首页能打开', result: 'pass', evidence: 'curl / 返回 200' }],
      summary: '都通过了',
    });
    expect(formatAcceptanceReport(passed)).toBe(
      '验收结论：通过\n都通过了\n\n1. [通过] 首页能打开\n   证据：curl / 返回 200',
    );
  });

  it('sends back only the failed checks with their evidence, after the summary', () => {
    const report = acceptance({
      checks: [
        ...acceptance().checks,
        { criterion: '删除后列表变短', result: 'fail', evidence: 'DELETE /items/1 返回 404' },
      ],
    });
    expect(formatAcceptanceFailures(report)).toBe(
      [
        '验收结论：表单提交失败',
        '',
        '以下验收条目没有通过：',
        '',
        '1. 提交表单后列表里有新条目',
        '   证据：POST /items 返回 500',
        '   响应：{"error":"db locked"}',
        '',
        '2. 删除后列表变短',
        '   证据：DELETE /items/1 返回 404',
      ].join('\n'),
    );
    const feedback = formatAcceptanceFailures(report);
    expect(feedback).not.toContain('首页能打开');
    expect(feedback).not.toContain('付款成功后发邮件');
  });
});

describe('agent output contracts in English', () => {
  afterEach(() => setLang('zh'));

  it('reads denied operations back whatever language they were written in', () => {
    const done = parseReport(TaskReportSchema, { status: 'done', summary: 'ok' }, '');
    setLang('en');
    const english = resultProblem(done, ['Bash: ls'])?.message ?? '';
    expect(english).toMatch(/^The following operations were denied/);
    setLang('zh');
    // Stored while the Master ran in English, read back after switching to Chinese.
    expect(deniedOperations(english)).toEqual(['Bash: ls']);
  });

  it('explains a missing or invalid result in English', () => {
    setLang('en');
    expect(parseReport(TaskReportSchema, undefined, 'no json')).toEqual({
      ok: false,
      error: 'No JSON result in the agreed format was found',
    });
    const bad = parseReport(TaskReportSchema, { status: 'maybe', summary: 'x' }, '');
    expect(bad.ok ? '' : bad.error).toMatch(/^The JSON result does not match the agreed format: /);
  });

  it('formats an acceptance result and its failures in English', () => {
    setLang('en');
    const report: AcceptanceReport = {
      verdict: 'fail',
      checks: [
        { criterion: 'The home page opens', result: 'pass', evidence: 'curl / gave 200' },
        { criterion: 'A new item shows up', result: 'fail', evidence: 'POST /items gave 500' },
        { criterion: 'An email is sent', result: 'skipped', evidence: 'needs a real account' },
      ],
      summary: 'Submitting the form fails',
    };
    const CJK = /[一-鿿]/;
    const text = formatAcceptanceReport(report);
    expect(text).toBe(
      [
        'Acceptance: failed',
        'Submitting the form fails',
        '',
        '1. [Passed] The home page opens',
        '   Evidence: curl / gave 200',
        '',
        '2. [Failed] A new item shows up',
        '   Evidence: POST /items gave 500',
        '',
        '3. [Not checked] An email is sent',
        '   Evidence: needs a real account',
      ].join('\n'),
    );
    const feedback = formatAcceptanceFailures(report);
    expect(feedback).toBe(
      'Acceptance: Submitting the form fails\n\nThis criterion failed:\n\n1. A new item shows up\n   Evidence: POST /items gave 500',
    );
    const two = formatAcceptanceFailures({
      ...report,
      checks: [...report.checks, { criterion: 'x', result: 'fail', evidence: 'y' }],
    });
    expect(two).toContain('These criteria failed:');
    const mismatch = parseReport(AcceptanceReportSchema, { ...report, verdict: 'pass' }, '');
    expect(mismatch.ok ? '' : mismatch.error).toBe(
      'The JSON result does not match the agreed format: verdict: with a check whose result is fail, verdict must be fail',
    );
    for (const s of [text, feedback, two, mismatch.ok ? '' : mismatch.error]) {
      expect(s).not.toMatch(CJK);
    }
  });
});

describe("masking an agent's result", () => {
  const SECRET = 'sk-a1b2c3d4';
  const result = (finalMessage: string, extra: Partial<AgentResult> = {}): AgentResult => ({
    status: 'completed',
    finalMessage,
    usage: { ...EMPTY_USAGE },
    permissionDenials: [],
    exitCode: 0,
    ...extra,
  });

  it('masks what it says and keeps what it reports parseable, with the words of the format', () => {
    const report = { status: 'done', summary: `set API_KEY=${SECRET}` };
    const raw = result(`ok\n\`\`\`json\n${JSON.stringify(report)}\n\`\`\``, {
      error: `failed with ${SECRET}`,
      permissionDenials: [`curl -H ${SECRET}`],
    });
    // A value that is a word of the format, and one that is a key of the JSON.
    const masked = maskAgentResult(raw, [SECRET, 'done', 'summary'], TASK_REPORT_JSON_SCHEMA);
    expect(masked.finalMessage).not.toContain(SECRET);
    expect(masked.finalMessage).toContain('"***":"set API_KEY=***"');
    expect(masked.structured).toEqual({ status: 'done', summary: 'set API_KEY=***' });
    expect(masked.error).toBe('failed with ***');
    expect(masked.permissionDenials).toEqual(['curl -H ***']);
    // Read again as the engine reads a stored attempt.
    const parsed = parseReport(TaskReportSchema, masked.structured, masked.finalMessage);
    expect(parsed).toEqual({ ok: true, value: { status: 'done', summary: 'set API_KEY=***' } });
    expect(raw.finalMessage).toContain(SECRET);
  });

  it('leaves a result with nothing to mask as it is', () => {
    const raw = result('```json\n{"status":"done","summary":"x"}\n```');
    expect(maskAgentResult(raw, [], TASK_REPORT_JSON_SCHEMA)).toBe(raw);
    // Too short to mask.
    expect(maskAgentResult(raw, ['x'], TASK_REPORT_JSON_SCHEMA)).toBe(raw);
    // Nothing structured to find: the text only.
    expect(maskAgentResult(result(`no json ${SECRET}`), [SECRET], {})).toEqual(
      result('no json ***'),
    );
  });
});
