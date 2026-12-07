import { afterEach, describe, expect, it } from 'vitest';
import type { AgentSaved, AgentUses, CliInfo } from '../../../src/api/types.js';
import { agentSettingWarnings } from '../../../src/config/flow.js';
import { type AgentEntry, AgentSchema } from '../../../src/config/schema.js';
import { setLang } from '../../../src/i18n.js';
import {
  type AgentForm,
  agentFormFields,
  agentFormOf,
  agentFormProblems,
  agentFormShown,
  agentRequest,
  agentRowActions,
  agentSavedNote,
  agentSaveFailure,
  agentToggleRequest,
  agentUsesLines,
  cliChoiceNote,
  cliOptions,
  newAgentForm,
  newAgentRequest,
  pendingHint,
  unloadedEntryNote,
} from './agent-form.js';
import { ApiError } from './api.js';

afterEach(() => setLang('zh'));

const CHINESE = /[一-鿿]/;

/** A CLI as GET /api/config tells it, found on this machine unless said otherwise. */
const cli = (name: string, more: Partial<CliInfo> = {}): CliInfo => ({
  cli: name,
  readOnly: name !== 'cursor-agent',
  bin: name,
  found: true,
  path: `/usr/local/bin/${name}`,
  version: '1.0.0',
  problem: null,
  checkedAt: '2026-12-01T08:00:00.000Z',
  checking: false,
  ...more,
});

const CLIS: CliInfo[] = [
  cli('claude-code', { found: false, path: null, version: null, problem: 'not_found' }),
  cli('cursor-agent'),
  cli('codex'),
];

/** An entry of agents.yaml as GET /api/agents tells it, loaded from `raw`. */
const entry = (id: string, raw: Record<string, unknown>): AgentEntry => {
  const config = { ...AgentSchema.parse(raw), id };
  return {
    id,
    state: config.enabled ? 'enabled' : 'disabled',
    config,
    rawCli: String(raw.cli),
    rawModel: String(raw.model),
    rawEnabled: typeof raw.enabled === 'boolean' ? raw.enabled : null,
    errors: [],
    warnings: agentSettingWarnings(config),
  };
};

/** An entry that does not match the schema, with no `enabled` written. */
const invalid: AgentEntry = {
  id: 'broken',
  state: 'invalid',
  config: null,
  rawCli: 'codex',
  rawModel: 'gpt-5.5',
  rawEnabled: null,
  errors: ['tier: 无效的选项'],
  warnings: [],
};

const FULL = {
  cli: 'codex',
  model: 'gpt-5.5',
  effort: 'high',
  tier: 'high',
  cost: 'low',
  tags: ['coding', 'docs'],
  enabled: false,
  permission: 'safe',
  args: ['-c', 'model_verbosity=low'],
  price: { input: 1.25, output: 10 },
  timeout_minutes: 60,
};

describe('the form of a new agent', () => {
  it('starts from the first CLI found and the defaults of agents.yaml', () => {
    expect(newAgentForm(CLIS)).toEqual({
      id: '',
      cli: 'cursor-agent',
      model: '',
      effort: '',
      tier: 'mid',
      cost: 'mid',
      tags: '',
      enabled: true,
      permission: 'full',
      args: '',
      priceInput: '',
      priceOutput: '',
      timeoutMinutes: '',
    });
    // None found yet (still checking): the first the Master has; none at all: none chosen.
    expect(newAgentForm([cli('codex', { found: null }), cli('x', { found: null })]).cli).toBe(
      'codex',
    );
    expect(newAgentForm([]).cli).toBe('');
  });

  it('sends the id and only the fields that differ from the defaults', () => {
    const form: AgentForm = { ...newAgentForm(CLIS), id: ' codex-coder ', cli: 'codex' };
    expect(newAgentRequest({ ...form, model: ' gpt-5.5 ' })).toEqual({
      id: 'codex-coder',
      cli: 'codex',
      model: 'gpt-5.5',
    });
  });
});

describe('the form of an agent in agents.yaml', () => {
  it('starts from what the entry is set to', () => {
    expect(agentFormOf(entry('codex', FULL))).toEqual({
      id: 'codex',
      cli: 'codex',
      model: 'gpt-5.5',
      effort: 'high',
      tier: 'high',
      cost: 'low',
      tags: 'coding, docs',
      enabled: false,
      permission: 'safe',
      args: '-c\nmodel_verbosity=low',
      priceInput: '1.25',
      priceOutput: '10',
      timeoutMinutes: '60',
    });
  });

  it('starts an entry that does not load from its cli and model as written', () => {
    expect(agentFormOf(invalid)).toEqual({
      ...newAgentForm([]),
      id: 'broken',
      cli: 'codex',
      model: 'gpt-5.5',
    });
    expect(agentFormOf({ ...invalid, rawCli: null, rawModel: null })).toMatchObject({
      cli: '',
      model: '',
    });
  });

  it('keeps the enabled an entry that does not load has written, so that saving it does not enable it', () => {
    const off = { ...invalid, rawEnabled: false };
    expect(agentFormOf(off).enabled).toBe(false);
    expect(agentRequest(agentFormOf(off))).toEqual({
      cli: 'codex',
      model: 'gpt-5.5',
      enabled: false,
    });
    expect(agentFormOf({ ...invalid, rawEnabled: true }).enabled).toBe(true);
    // Not written, or not as true or false: the default, enabled.
    expect(agentFormOf(invalid).enabled).toBe(true);
    expect('enabled' in agentRequest(agentFormOf(invalid))).toBe(false);
  });

  it('says what the form of an entry that does not load starts from, and whether saving enables it', () => {
    expect(unloadedEntryNote(entry('codex', FULL))).toBeNull();
    expect(unloadedEntryNote({ ...invalid, rawEnabled: false })).toBe(
      '这一项现在加载不了，表单只认得出它的 cli、model 和 enabled: false，其余各项从默认值开始；保存会按表单整项改写它，它仍然停用。',
    );
    expect(unloadedEntryNote(invalid)).toMatch(/保存后它是启用的/);
    expect(unloadedEntryNote({ ...invalid, rawEnabled: true })).toBe(unloadedEntryNote(invalid));
    setLang('en');
    expect(unloadedEntryNote({ ...invalid, rawEnabled: false })).toMatch(/it stays disabled\.$/);
    expect(unloadedEntryNote(invalid)).toMatch(/and enables it/);
    expect(unloadedEntryNote(invalid)).not.toMatch(CHINESE);
  });

  it('sends back what it was given: the same entry once agents.yaml fills in the defaults', () => {
    for (const raw of [
      FULL,
      { cli: 'claude-code', model: 'opus' },
      { cli: 'claude-code', model: 'opus', tier: 'mid', cost: 'mid', enabled: true, tags: [] },
      { cli: 'cursor-agent', model: 'grok-4.7-high', tier: 'low' },
      { cli: 'claude-code', model: 'opus', args: ['--effort', 'high'] },
    ]) {
      const e = entry('a', raw);
      const body = agentRequest(agentFormOf(e));
      const { id: _id, ...config } = e.config ?? { id: '' };
      expect(AgentSchema.parse(body), JSON.stringify(raw)).toEqual(config);
    }
  });

  it('leaves out of the body the fields equal to the defaults, and empty ones', () => {
    const e = entry('a', { cli: 'claude-code', model: 'opus', tier: 'mid', permission: 'full' });
    expect(agentRequest(agentFormOf(e))).toEqual({ cli: 'claude-code', model: 'opus' });
    expect(agentRequest(agentFormOf(entry('codex', FULL)))).toEqual(FULL);
  });

  it('reads tags by commas, arguments by lines, and numbers', () => {
    const form: AgentForm = {
      ...newAgentForm(CLIS),
      cli: 'claude-code',
      model: 'opus',
      tags: ' coding，review, ,docs ',
      args: '--verbose\r\n\n  --add-dir  \n/tmp/x\n',
      priceInput: '0',
      priceOutput: ' 2.5 ',
      timeoutMinutes: '90',
    };
    expect(agentRequest(form)).toEqual({
      cli: 'claude-code',
      model: 'opus',
      tags: ['coding', 'review', 'docs'],
      args: ['--verbose', '--add-dir', '/tmp/x'],
      price: { input: 0, output: 2.5 },
      timeout_minutes: 90,
    });
  });

  it('sends no effort for a CLI whose effort is part of its model names', () => {
    const form: AgentForm = {
      ...newAgentForm(CLIS),
      cli: 'cursor-agent',
      model: 'grok-4.7-high',
      effort: 'high',
    };
    expect(agentRequest(form)).toEqual({ cli: 'cursor-agent', model: 'grok-4.7-high' });
    expect(agentRequest({ ...form, cli: 'claude-code' }).effort).toBe('high');
  });
});

describe('which fields a CLI has', () => {
  it('has no effort box for cursor-agent, saying the effort goes in the model', () => {
    const fields = agentFormFields({ cli: 'cursor-agent', permission: 'full' });
    expect(fields.effort).toBe(false);
    expect(fields.effortNote).toMatch(/cursor-agent 的 effort 包含在模型名里/);
    expect(agentFormFields({ cli: 'claude-code', permission: 'full' })).toEqual({
      effort: true,
      effortNote: null,
      permissionNotes: [],
    });
    expect(agentFormFields({ cli: 'codex', permission: 'full' }).effort).toBe(true);
  });

  it("says what Codex's safe cannot do, as loading agents.yaml warns", () => {
    const notes = agentFormFields({ cli: 'codex', permission: 'safe' }).permissionNotes;
    expect(notes).toEqual(entry('c', { cli: 'codex', model: 'm', permission: 'safe' }).warnings);
    expect(notes[0]).toMatch(/Codex 没有「只改文件、不执行命令」的模式/);
    expect(agentFormFields({ cli: 'claude-code', permission: 'safe' }).permissionNotes).toEqual([]);
  });
});

describe('the CLIs offered', () => {
  it('marks each with what the check found and whether it runs read-only', () => {
    expect(cliOptions(CLIS)).toEqual([
      { cli: 'claude-code', label: 'claude-code（没找到，能以只读方式运行）', supported: true },
      { cli: 'cursor-agent', label: 'cursor-agent（找到了，不能以只读方式运行）', supported: true },
      { cli: 'codex', label: 'codex（找到了，能以只读方式运行）', supported: true },
    ]);
  });

  it('offers the CLI an entry names when the Master has no adapter for it, marked', () => {
    expect(cliOptions(CLIS, 'codex')).toHaveLength(3);
    expect(cliOptions(CLIS, 'gemini').at(-1)).toEqual({
      cli: 'gemini',
      label: 'gemini（Master 不支持）',
      supported: false,
    });
  });

  it('says under the box what to do about the CLI chosen and what read-only means', () => {
    const missing = cliChoiceNote('claude-code', CLIS);
    expect(missing?.status).toEqual({ label: '没找到', tone: 'danger' });
    expect(missing?.note).toMatch(/^没找到 claude-code：安装它/);
    expect(missing?.readOnly).toMatch(/^能以只读方式运行/);
    const found = cliChoiceNote('cursor-agent', CLIS);
    expect(found).toMatchObject({ status: { tone: 'success' }, note: null });
    expect(found?.readOnly).toMatch(/^不能以只读方式运行/);
    expect(cliChoiceNote('gemini', CLIS)).toBeNull();
  });
});

describe('agentFormProblems', () => {
  const ok: AgentForm = { ...newAgentForm(CLIS), id: 'new', model: 'm' };
  const opts = { isNew: true, ids: ['coder', 'reviewer'], clis: CLIS };

  it('lets a complete form through', () => {
    expect(agentFormProblems(ok, opts)).toEqual([]);
    expect(
      agentFormProblems({ ...ok, priceInput: '1', priceOutput: '2', timeoutMinutes: '5' }, opts),
    ).toEqual([]);
  });

  it("checks a new agent's id: given, by the rule of ids, not taken", () => {
    expect(agentFormProblems({ ...ok, id: ' ' }, opts)).toEqual(['请填写 id']);
    expect(agentFormProblems({ ...ok, id: 'Big Coder' }, opts)).toEqual([
      'Agent 的 id 要以小写字母开头，只能包含小写字母、数字、- 和 _',
    ]);
    expect(agentFormProblems({ ...ok, id: 'coder' }, opts)).toEqual([
      'agents.yaml 里已经有 coder 了（停用的、无效的也算）',
    ]);
    // Editing: the id is the agent's, not checked.
    expect(agentFormProblems({ ...ok, id: 'coder' }, { ...opts, isNew: false })).toEqual([]);
  });

  it('wants a CLI the Master has and a model', () => {
    expect(agentFormProblems({ ...ok, cli: '' }, opts)).toEqual(['请选择 cli']);
    expect(agentFormProblems({ ...ok, cli: 'gemini' }, opts)).toEqual([
      'Master 不支持 cli gemini，请从列表里另选一个',
    ]);
    // The CLIs not loaded yet: not checked.
    expect(agentFormProblems({ ...ok, cli: 'gemini' }, { ...opts, clis: undefined })).toEqual([]);
    expect(agentFormProblems({ ...ok, model: '  ' }, opts)).toEqual(['请填写 model']);
  });

  it('wants both prices or neither, and numbers', () => {
    expect(agentFormProblems({ ...ok, priceInput: '1' }, opts)).toEqual([
      'price 的输入和输出要么都填，要么都不填',
    ]);
    expect(agentFormProblems({ ...ok, priceInput: 'x', priceOutput: '1' }, opts)).toEqual([
      'price 要填数字',
    ]);
    expect(agentFormProblems({ ...ok, timeoutMinutes: 'soon' }, opts)).toEqual([
      'timeout_minutes 要填数字',
    ]);
  });
});

describe('agentFormShown', () => {
  const opts = { isNew: true, ids: ['coder'], clis: CLIS };
  const none = new Set<keyof AgentForm>();

  it('only names the blank required boxes of a form just opened, telling no problem yet', () => {
    const fresh = newAgentForm(CLIS);
    // Save stays disabled all the same.
    expect(agentFormProblems(fresh, opts)).toEqual(['请填写 id', '请填写 model']);
    expect(agentFormShown(fresh, { ...opts, touched: none })).toEqual({
      problems: [],
      pending: ['id', 'model'],
    });
    expect(pendingHint(['id', 'model'])).toBe('还没填：id、model，填好才能保存');
    expect(pendingHint([])).toBeNull();
    // No CLI to choose from: the cli box too.
    expect(agentFormShown(newAgentForm([]), { ...opts, touched: none }).pending).toEqual([
      'id',
      'cli',
      'model',
    ]);
  });

  it('tells a blank required box once it was changed, and other problems at once', () => {
    const typed: AgentForm = { ...newAgentForm(CLIS), id: 'Big' };
    expect(agentFormShown(typed, { ...opts, touched: new Set(['id']) })).toEqual({
      problems: ['Agent 的 id 要以小写字母开头，只能包含小写字母、数字、- 和 _'],
      pending: ['model'],
    });
    // Typed in, then emptied again: told now.
    const emptied: AgentForm = { ...newAgentForm(CLIS), id: 'new' };
    expect(agentFormShown(emptied, { ...opts, touched: new Set(['id', 'model']) })).toEqual({
      problems: ['请填写 model'],
      pending: [],
    });
    // Not a required box's problem: told before anything was changed.
    const priced: AgentForm = { ...newAgentForm(CLIS), priceInput: '1' };
    expect(agentFormShown(priced, { ...opts, touched: none })).toEqual({
      problems: ['price 的输入和输出要么都填，要么都不填'],
      pending: ['id', 'model'],
    });
    // Complete: nothing to tell or name.
    const complete: AgentForm = { ...newAgentForm(CLIS), id: 'new', model: 'm' };
    expect(agentFormShown(complete, { ...opts, touched: none })).toEqual({
      problems: [],
      pending: [],
    });
  });

  it('names the boxes in English', () => {
    setLang('en');
    expect(pendingHint(['id', 'model'])).toBe('Still to fill in before saving: id, model');
  });
});

describe('the buttons of an agent', () => {
  const coder = entry('coder', { cli: 'claude-code', model: 'opus' });
  const off = entry('off', { cli: 'codex', model: 'gpt-5.5', enabled: false });

  it('edits, disables or enables, and deletes an agent in agents.yaml', () => {
    expect(agentRowActions({ state: 'enabled', entry: coder })).toEqual({
      edit: true,
      toggle: 'disable',
      delete: true,
    });
    expect(agentRowActions({ state: 'disabled', entry: off })).toEqual({
      edit: true,
      toggle: 'enable',
      delete: true,
    });
  });

  it('has no switch for an entry that does not load, and nothing for one no longer there', () => {
    expect(agentRowActions({ state: 'invalid', entry: invalid })).toEqual({
      edit: true,
      toggle: null,
      delete: true,
    });
    expect(agentRowActions({ state: 'removed', entry: null })).toEqual({
      edit: false,
      toggle: null,
      delete: false,
    });
  });

  it('writes back the whole entry, only enabled changed', () => {
    const full = entry('codex', { ...FULL, enabled: true });
    expect(agentToggleRequest(full, false)).toEqual(FULL);
    expect(agentToggleRequest(entry('codex', FULL), true)).toEqual({
      ...FULL,
      enabled: undefined,
    });
    expect(agentToggleRequest(coder, false)).toEqual({
      cli: 'claude-code',
      model: 'opus',
      enabled: false,
    });
    expect(agentToggleRequest(invalid, false)).toBeNull();
  });

  it('keeps arguments exactly as the entry has them', () => {
    const odd = entry('odd', { cli: 'codex', model: 'm', args: ['  spaced ', ''] });
    expect(agentToggleRequest(odd, false)?.args).toEqual(['  spaced ', '']);
  });
});

const USES: AgentUses = {
  templates: [
    { repo: null, file: 'self-dev.yaml', template: 'self-dev', stages: ['implement', 'review'] },
    { repo: 'demo', file: 'dev.yaml', template: null, stages: ['assess'] },
  ],
  scouts: [
    { repo: 'demo', source: 'backlog', fallback: false },
    { repo: 'ares', source: 'github', fallback: true },
  ],
};

describe('what the page shows of the answer', () => {
  const answer: AgentSaved = {
    agents: [],
    reloaded: true,
    uses: USES,
    notice: '模板 self-dev 跟着停用',
    warnings: ['workflows/dev.yaml: 不能只读'],
  };

  it('says what was done, with the notice and the warnings of the Master', () => {
    expect(agentSavedNote('disabled', 'coder', answer)).toEqual({
      message: '已停用 Agent coder，agents.yaml 已改写并生效。',
      notice: '模板 self-dev 跟着停用',
      warnings: ['workflows/dev.yaml: 不能只读'],
    });
    for (const action of ['created', 'updated', 'enabled', 'deleted'] as const) {
      expect(agentSavedNote(action, 'coder', answer).message).toMatch(/Agent coder/);
    }
  });

  it('does not say the change is in use when the configuration failed to load again', () => {
    const failed: AgentSaved = {
      ...answer,
      reloaded: false,
      notice: null,
      warnings: ['agents.yaml 已经保存，但重新加载配置失败了'],
    };
    expect(agentSavedNote('updated', 'coder', failed)).toEqual({
      message: '已保存 Agent coder，agents.yaml 已改写，但还没生效，见下面的警告。',
      notice: null,
      warnings: ['agents.yaml 已经保存，但重新加载配置失败了'],
    });
    setLang('en');
    const en = agentSavedNote('updated', 'coder', failed).message;
    expect(en).toBe(
      'Saved agent coder; agents.yaml was rewritten but is not in use yet: see the warnings below.',
    );
    expect(agentSavedNote('updated', 'coder', answer).message).toBe(
      'Saved agent coder; agents.yaml was rewritten and is in use.',
    );
  });

  it('lists where an agent is used', () => {
    expect(agentUsesLines(USES)).toEqual([
      '模板 self-dev（workflows/self-dev.yaml）的阶段 implement、review',
      '模板 dev.yaml（demo:.ares1/workflows/dev.yaml）的阶段 assess',
      '仓库 demo 的侦察（本地提案池）',
      '仓库 ares 的侦察的后备 Agent（GitHub）',
    ]);
    expect(agentUsesLines({ templates: [], scouts: [] })).toEqual([]);
  });

  it("shows a 400's problems one by one", () => {
    const err = new ApiError('设置有问题：a；b', 400, ['a', 'b']);
    expect(agentSaveFailure(err, 'coder')).toEqual({
      error: '设置有问题，agents.yaml 没有改动：',
      problems: ['a', 'b'],
    });
  });

  it('lists where an agent is used when deleting it was refused', () => {
    const err = new ApiError('还在用', 409, [], [], { uses: USES });
    const failure = agentSaveFailure(err, 'coder');
    expect(failure.error).toMatch(/^还有模板或侦察用着 coder，没有删除/);
    expect(failure.problems).toEqual(agentUsesLines(USES));
  });

  it('shows the message of anything else', () => {
    expect(agentSaveFailure(new ApiError('配置现在加载不了', 409), 'coder')).toEqual({
      error: '配置现在加载不了',
      problems: [],
    });
    expect(agentSaveFailure(new Error('连接不上 Master'), 'coder')).toEqual({
      error: '连接不上 Master',
      problems: [],
    });
  });
});

describe('in English', () => {
  it('leaves no Chinese', () => {
    setLang('en');
    const texts = [
      ...cliOptions(CLIS, 'gemini').map((o) => o.label),
      ...CLIS.flatMap((c) => {
        const note = cliChoiceNote(c.cli, CLIS);
        return note ? [note.status.label, note.note ?? '', note.readOnly] : [];
      }),
      agentFormFields({ cli: 'cursor-agent', permission: 'full' }).effortNote ?? '',
      ...agentFormFields({ cli: 'codex', permission: 'safe' }).permissionNotes,
      ...agentFormProblems(
        { ...newAgentForm(CLIS), id: 'Bad', cli: 'gemini', priceInput: '1' },
        { isNew: true, ids: [], clis: CLIS },
      ),
      ...agentFormProblems(
        { ...newAgentForm(CLIS), id: 'coder', cli: '', priceInput: 'x', timeoutMinutes: 'x' },
        { isNew: true, ids: ['coder'], clis: CLIS },
      ),
      ...agentFormProblems(newAgentForm([]), { isNew: true, ids: [], clis: CLIS }),
      ...(['created', 'updated', 'disabled', 'enabled', 'deleted'] as const).map(
        (a) =>
          agentSavedNote(a, 'coder', {
            agents: [],
            reloaded: true,
            uses: USES,
            notice: null,
            warnings: [],
          }).message,
      ),
      ...agentUsesLines(USES),
      agentSaveFailure(new ApiError('x', 400, ['p']), 'coder').error,
      agentSaveFailure(new ApiError('x', 409, [], [], { uses: USES }), 'coder').error,
    ];
    for (const text of texts) expect(text, text).not.toMatch(CHINESE);
    expect(agentUsesLines(USES)).toEqual([
      'Template self-dev (workflows/self-dev.yaml): stages implement, review',
      'Template dev.yaml (demo:.ares1/workflows/dev.yaml): stage assess',
      'The scout of repo demo (local backlog)',
      'A fallback agent of the scout of repo ares (GitHub)',
    ]);
    expect(cliOptions(CLIS)[1]?.label).toBe('cursor-agent — Found, cannot run read-only');
  });
});
