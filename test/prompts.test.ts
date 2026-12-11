import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PROPOSAL_SIZES, sizeMeanings } from '../src/config/flow.js';
import type { StageDef } from '../src/config/schema.js';
import {
  AcceptanceReportSchema,
  formatFeedback,
  formatReviewIssues,
  resultProblem,
} from '../src/engine/contracts.js';
import { commitMessage } from '../src/engine/engine.js';
import {
  acceptancePrompt,
  assessmentArtifact,
  assessPrompt,
  type MergeInProgress,
  mergeSubject,
  type PromptContext,
  planPrompt,
  type RelatedSnapshot,
  reviewPrompt,
  reworkPrompt,
  taskPrompt,
} from '../src/engine/prompts.js';
import { scoutReportJsonSchema } from '../src/github/scout.js';
import { setLang } from '../src/i18n.js';
import type {
  AssessmentEntry,
  DiscussionEntry,
  FailedAttempt,
  ReplyTimeoutEntry,
} from '../src/store/types.js';

const targetMerge = (files: string[]): MergeInProgress => ({
  source: 'target',
  target: 'main',
  targetHead: '1234567890abcdef',
  files,
});
const remoteMerge = (files: string[]): MergeInProgress => ({
  source: 'remote',
  target: 'main',
  targetHead: 'abcdef1234567890',
  files,
});

const ctx = (stage: Partial<StageDef> = {}): PromptContext => ({
  goal: '添加 feature.txt',
  stage: { id: 'implement', kind: 'agent', ...stage } as StageDef,
  inputs: [],
  stageFeedback: null,
  verifyCommands: ['npm test'],
});

describe('prompts', () => {
  it('introduces the project by its display name, not the technical one', () => {
    const prompts = {
      task: taskPrompt(ctx(), null, 'full'),
      review: reviewPrompt(ctx({ id: 'review', kind: 'review' }), 'abc123', ''),
      assess: assessPrompt(ctx({ id: 'assess', kind: 'assess' }), [], null),
    };
    expect(prompts.task.startsWith('你是战神一号调度的开发 Agent，')).toBe(true);
    expect(prompts.review.startsWith('你是战神一号调度的代码评审 Agent。')).toBe(true);
    expect(prompts.assess.startsWith('你是战神一号的「需求评估」Agent。')).toBe(true);
    for (const prompt of Object.values(prompts)) expect(prompt).not.toContain('ares1');
  });

  it('tells every agent that the issue is already in the prompt, not to read it on GitHub or GitLab', () => {
    const prompts = {
      task: taskPrompt(ctx(), null, 'full'),
      safeTask: taskPrompt(ctx(), null, 'safe'),
      review: reviewPrompt(ctx({ id: 'review', kind: 'review' }), 'abc123', ''),
      assess: assessPrompt(ctx({ id: 'assess', kind: 'assess' }), [], null),
    };
    for (const [name, prompt] of Object.entries(prompts)) {
      expect(prompt, name).toContain(
        '需求、讨论和 issue 的内容都已经写在这里，不要自己去 GitHub 或 GitLab 读 issue 或评论（比如运行 `gh issue view`、`glab issue view`）。这里没有 GitHub 和 GitLab 的登录凭据，这类命令也会失败。',
      );
    }
    // Neither the coder nor the reviewer commits or pushes.
    expect(prompts.task).toContain('不要执行 git commit、git push');
    expect(prompts.review).toContain('不要执行 git commit 或 git push');
  });

  it('asks coding agents for a Chinese summary, first time and on rework', () => {
    expect(taskPrompt(ctx(), null, 'full')).toContain('summary 用中文书写');
    expect(reworkPrompt('测试没过')).toContain('summary 用中文书写');
  });

  it('tells a full-permission agent to edit files with the edit tool, not inline scripts', () => {
    const prompt = taskPrompt(ctx(), null, 'full');
    expect(prompt).toContain('改文件请直接用编辑文件的工具');
    expect(prompt).toContain("`python3 - <<'EOF'`、`node -e`、`sed -i`");
    expect(prompt).toContain('可能被权限模式拒绝，有操作被拒绝时这次结果不算通过，要返工');
    // It may run the verify commands itself.
    expect(prompt).toContain('检查命令，全部通过才算完成：`npm test`。你可以先自己运行确认');
    expect(prompt).not.toContain('不能执行命令');
  });

  it('tells a safe agent it cannot run commands, and still lists the verify commands', () => {
    const prompt = taskPrompt(ctx(), null, 'safe');
    expect(prompt).toContain('你只能修改文件，不能执行命令');
    expect(prompt).toContain('执行命令会被拒绝，有操作被拒绝时这次结果不算通过，要返工');
    expect(prompt).toContain('检查命令由 Master 在你完成后运行，全部通过才算完成：`npm test`');
    expect(prompt).not.toContain('先自己运行确认');
    expect(prompt).not.toContain('改文件请直接用编辑文件的工具');
  });

  it('tells the agent about a merge in progress and its conflicts, only when there is one', () => {
    expect(taskPrompt(ctx(), null, 'full')).not.toContain('未完成的合并');
    const prompt = taskPrompt(ctx(), null, 'full', targetMerge(['a.ts', 'b.md']));
    expect(prompt).toContain('## 未完成的合并');
    expect(prompt).toContain('开始合并 main 的最新代码（git merge --no-commit）');
    expect(prompt).toContain('- `a.ts`\n- `b.md`');
    expect(prompt).toContain('同时保留 main 的改动和本需求的改动');
    expect(prompt).toContain('删掉所有冲突标记');
    expect(prompt).toContain('不要执行 git commit、git merge --abort、git reset');
    const clean = taskPrompt(ctx(), null, 'full', targetMerge([]));
    expect(clean).toContain('这次合并没有冲突');
    expect(clean).not.toContain('冲突的地方');
  });

  it('tells the agent of a Run merging a commit from GitHub what to merge and to keep both sides', () => {
    const prompt = taskPrompt(ctx(), null, 'full', remoteMerge(['a.ts']));
    expect(prompt).toContain('## 未完成的合并');
    expect(prompt).toContain('这个 Run 要把 GitHub 上 main 的提交 abcdef1 合并进本地的 main');
    expect(prompt).toContain('git merge --no-ff --no-commit');
    expect(prompt).toContain('- `a.ts`');
    expect(prompt).toContain('两边的改动都要保留');
    expect(prompt).toContain('合并后，检查命令要能通过');
    expect(prompt).toContain('不要执行 git commit、git merge --abort、git reset');
    expect(prompt).not.toContain('本需求的分支在合并进');
    const clean = taskPrompt(ctx(), null, 'full', remoteMerge([]));
    expect(clean).toContain('这次合并没有冲突，但合并后的代码通不过检查');
    expect(clean).not.toContain('冲突的地方');
  });

  it('tells the agent of a Run merging a commit from GitLab that it comes from GitLab', () => {
    const merge = { ...remoteMerge(['a.ts']), host: 'GitLab' } as const;
    const prompt = taskPrompt(ctx(), null, 'full', merge);
    expect(prompt).toContain('这个 Run 要把 GitLab 上 main 的提交 abcdef1 合并进本地的 main');
    expect(prompt).toContain('本地 main 上的和 GitLab 上的都不能丢');
    expect(prompt).not.toContain('GitHub 上');
    setLang('en');
    try {
      const en = taskPrompt(ctx(), null, 'full', merge);
      expect(en).toContain(
        'This Run merges commit abcdef1 from main on GitLab into the local main',
      );
      expect(en).toContain('those of the local main and those from GitLab');
      expect(en).not.toContain('from GitHub');
    } finally {
      setLang('zh');
    }
  });

  it('names what a merge brings in', () => {
    expect(mergeSubject(targetMerge([]))).toBe('main');
    expect(mergeSubject(remoteMerge([]))).toBe('GitHub 上 main 的提交 abcdef1');
    expect(mergeSubject({ ...remoteMerge([]), host: 'GitLab' })).toBe(
      'GitLab 上 main 的提交 abcdef1',
    );
    setLang('en');
    try {
      expect(mergeSubject(remoteMerge([]))).toBe('commit abcdef1 from main on GitHub');
      expect(mergeSubject({ ...remoteMerge([]), host: 'GitLab' })).toBe(
        'commit abcdef1 from main on GitLab',
      );
    } finally {
      setLang('zh');
    }
  });

  it('leaves out the verify commands when there are none, under either permission', () => {
    for (const permission of ['full', 'safe'] as const) {
      const prompt = taskPrompt({ ...ctx(), verifyCommands: [] }, null, permission);
      expect(prompt).not.toContain('检查命令');
      expect(prompt).not.toContain('先自己运行确认');
      expect(prompt).toContain('有操作被拒绝时这次结果不算通过');
    }
  });

  it('lists the verify commands that already passed for the reviewer', () => {
    const prompt = reviewPrompt(ctx({ id: 'review', kind: 'review' }), 'abc123', ' 1 file', [
      'npm run build',
      'npm test',
    ]);
    expect(prompt).toContain('## 已通过的检查');
    expect(prompt).toContain('`npm run build`、`npm test`');
    expect(prompt).toContain('不需要重复运行');
    expect(prompt).toContain('相关的单个测试');
  });

  it('leaves out the passed-checks section when nothing ran', () => {
    const prompt = reviewPrompt(ctx({ id: 'review', kind: 'review' }), 'abc123', '');
    expect(prompt).not.toContain('已通过的检查');
  });

  it("hands the previous round's review to the reviewer and asks to check it item by item", () => {
    const previous = '评审结论：还差测试\n1. [必须修改]（src/x.ts） 缺少测试';
    const prompt = reviewPrompt(ctx({ id: 'review', kind: 'review' }), 'abc123', ' 1 file', [], {
      round: 2,
      text: previous,
    });
    expect(prompt).toContain('## 上一轮评审的意见（第 2 轮）');
    expect(prompt).toContain(previous);
    expect(prompt).toContain('逐条确认上一轮的「必须修改」是否已经解决');
    expect(prompt).toContain('没有解决的，继续列为 must');
    expect(prompt).toContain('已经解决的，不要再提');
    expect(prompt).toContain('在 summary 中说明上一轮的问题各自是否已解决');
    // Right after the diff overview.
    expect(prompt.indexOf('## 改动概览')).toBeLessThan(prompt.indexOf('## 上一轮评审的意见'));
  });

  it('leaves out the previous-review section in the first round', () => {
    const prompt = reviewPrompt(ctx({ id: 'review', kind: 'review' }), 'abc123', ' 1 file');
    expect(prompt).not.toContain('上一轮评审的意见');
    expect(prompt).not.toContain('逐条确认');
  });

  it('limits must-fix issues and asks for Chinese review text', () => {
    const prompt = reviewPrompt(ctx({ id: 'review', kind: 'review' }), 'abc123', '');
    expect(prompt).toContain('must（必须修改）：只限以下情况');
    for (const s of ['没有达成目标', '破坏了已有功能', '改动的行为缺少测试', 'AGENTS.md']) {
      expect(prompt).toContain(s);
    }
    expect(prompt).toContain('超出目标范围的改进、边缘情况的打磨、风格偏好');
    expect(prompt).toContain('不要要求扩大改动范围');
    expect(prompt).toContain('summary 和每条问题的 description 都用中文书写');
  });

  const asked: AssessmentEntry = {
    role: 'assessor',
    verdict: 'ask',
    summary: '范围不清',
    questions: ['改哪些页面？'],
    suggestions: [],
    revisedGoal: null,
    proposedDrop: false,
    stageRunId: 'sr',
    at: '2026-11-20T00:00:00Z',
  };
  const timeout: ReplyTimeoutEntry = { role: 'timeout', hours: 24, at: '2026-11-21T00:00:00Z' };

  it('asks the round after nobody replied to decide on its own: go with assumptions, or drop', () => {
    const prompt = assessPrompt(ctx({ id: 'assess', kind: 'assess' }), [asked, timeout], null);
    expect(prompt).toContain('### 第 1 轮评估：需要讨论');
    expect(prompt).toContain('改哪些页面？');
    expect(prompt).toContain('### 24 小时内没有人回复');
    expect(prompt).toContain('上面的疑问 24 小时内没有人回复，这一轮由你自己决定，不能再给 ask');
    expect(prompt).toContain('逐条写明你对之前的疑问做了哪些假设');
    expect(prompt).toContain('drop（不做）：认为不该做时给出，summary 写明理由');
    expect(prompt).toContain('不要写 revisedGoal');
    expect(prompt).toContain('{"verdict": "go"');
    expect(prompt).not.toContain('verdict 三选一');
    // A stage that does not wait says so instead.
    const noWait = assessPrompt(
      ctx({ id: 'assess', kind: 'assess' }),
      [asked, { ...timeout, hours: 0 }],
      null,
    );
    expect(noWait).toContain('这个阶段不等人回复，这一轮由你自己决定');
    // While the questions still wait for a reply, the usual three verdicts apply.
    expect(assessPrompt(ctx({ id: 'assess', kind: 'assess' }), [asked], null)).toContain(
      'verdict 三选一',
    );
  });

  it('asks a go for the size of the requirement, S, M or L, in every round', () => {
    const first = assessPrompt(ctx({ id: 'assess', kind: 'assess' }), [], null);
    const alone = assessPrompt(ctx({ id: 'assess', kind: 'assess' }), [asked, timeout], null);
    for (const prompt of [first, alone]) {
      expect(prompt).toContain(
        'verdict 为 go 时还要给出 size，估计需求的规模，只能是 S、M、L 三个字母之一：\n- S：一处小改动',
      );
      expect(prompt).toContain('- M：不用拆分、一次就能做完的普通需求；');
      expect(prompt).toContain(
        '- L：要改多个模块、一次做完容易超时或返工的需求，可能先拆成几步，再一步一步做。',
      );
      expect(prompt).toContain(
        '{"verdict": "go", "size": "M", "difficulty": "mid", "touches": ["src/engine/", "docs/running.md"], "summary": ',
      );
    }
  });

  it('asks a go for the paths it expects to change, at most 20, in every round', () => {
    const replied: DiscussionEntry[] = [
      asked,
      { role: 'human', text: '只改首页', source: 'issue', at: '2026-11-20T01:00:00Z' },
    ];
    const prompts = {
      first: assessPrompt(ctx({ id: 'assess', kind: 'assess' }), [], null),
      afterReply: assessPrompt(ctx({ id: 'assess', kind: 'assess' }), replied, null),
      alone: assessPrompt(ctx({ id: 'assess', kind: 'assess' }), [asked, timeout], null),
    };
    for (const [name, prompt] of Object.entries(prompts)) {
      expect(prompt, name).toContain(
        'verdict 为 go 时还要给出 touches：预计会改的文件或目录，写仓库内的相对路径（例如 src/engine/、docs/running.md），最多 20 条。',
      );
      expect(prompt, name).toContain('同一仓库同时执行的 Run 按它避开同时改同一处');
      expect(prompt, name).toContain('宁可写到目录这一层，也不要漏');
      // Right after the difficulty rule.
      expect(prompt.indexOf('verdict 为 go 时还要给出 touches'), name).toBeGreaterThan(
        prompt.indexOf('- high：'),
      );
      expect(prompt, name).toContain('"touches": ["src/engine/", "docs/running.md"]');
    }
  });

  it('asks a go for the difficulty of the requirement, low, mid or high, in every round', () => {
    const replied: DiscussionEntry[] = [
      asked,
      { role: 'human', text: '只改首页', source: 'issue', at: '2026-11-20T01:00:00Z' },
    ];
    const prompts = {
      first: assessPrompt(ctx({ id: 'assess', kind: 'assess' }), [], null),
      afterReply: assessPrompt(ctx({ id: 'assess', kind: 'assess' }), replied, null),
      alone: assessPrompt(ctx({ id: 'assess', kind: 'assess' }), [asked, timeout], null),
    };
    for (const [name, prompt] of Object.entries(prompts)) {
      expect(prompt, name).toContain(
        'verdict 为 go 时还要给出 difficulty，估计需求的难度，只能是 low、mid、high 三者之一。',
      );
      expect(prompt, name).toContain('从候选 Agent 里挑档次够用、费用最低的一个');
      expect(prompt, name).toContain('- low：局部的小改动，比如改一处文案、补测试；');
      expect(prompt, name).toContain('- mid：跨模块的行为改动；');
      expect(prompt, name).toContain('- high：涉及核心的状态机、git 操作、数据库迁移');
      // Right after the size rule.
      expect(prompt.indexOf('verdict 为 go 时还要给出 difficulty'), name).toBeGreaterThan(
        prompt.indexOf('- L：'),
      );
      expect(prompt, name).toContain('"difficulty": "mid"');
    }
  });

  it('carries the timeout into the assessment artifact of a go decided alone', () => {
    const go: AssessmentEntry = {
      ...asked,
      verdict: 'go',
      summary: '假设只改首页',
      questions: [],
      decidedAlone: true,
    };
    const text = assessmentArtifact(go, [asked, timeout]);
    expect(text.startsWith('需求评估结论：没人回复，按评估的假设开工\n\n假设只改首页')).toBe(true);
    expect(text).toContain('#### 24 小时内没有人回复');
  });

  it('tells the assessment and the coder why the earlier attempts failed', () => {
    const earlierAttempts: FailedAttempt[] = [
      { runId: 'run_a', attempt: 1, stage: '编码', error: '测试一直没过' },
      { runId: 'run_b', attempt: 2, stage: null, error: `x${'很长'.repeat(1500)}` },
    ];
    const assess = assessPrompt(
      { ...ctx({ id: 'assess', kind: 'assess' }), earlierAttempts },
      [],
      null,
    );
    const task = taskPrompt({ ...ctx(), earlierAttempts }, null, 'full');
    for (const prompt of [assess, task]) {
      expect(prompt).toContain(
        '## 之前的尝试\n\n这个需求之前已经做过 2 次，都失败了，这是第 3 次。',
      );
      expect(prompt).toContain('### 第 1 次（Run run_a，失败在「编码」阶段）\n\n测试一直没过');
      expect(prompt).toContain('### 第 2 次（Run run_b）');
      // A long error is cut.
      expect(prompt).not.toContain('很长'.repeat(1500));
    }
    expect(assess).toContain('需求本身有问题就指出来');
    expect(task).toContain('换个做法避开同样的问题');
    // A first attempt has no such section.
    expect(taskPrompt(ctx(), null, 'full')).not.toContain('之前的尝试');
    expect(assessPrompt(ctx({ id: 'assess', kind: 'assess' }), [], null)).not.toContain(
      '之前的尝试',
    );
  });
});

describe('acceptance prompts', () => {
  afterEach(() => setLang('zh'));
  // The kind is not in the stage schema yet; the prompt only reads id, name and instructions.
  const acceptanceCtx = (extra: Partial<PromptContext> = {}): PromptContext => ({
    ...ctx({ id: 'accept', instructions: '重点看 {{goal}} 的首页' }),
    goal: '添加首页\n\n验收标准：\n- [ ] 打开 / 能看到标题',
    inputs: [{ name: 'assessment', content: '需求评估结论：按原需求开工' }],
    ...extra,
  });
  const stat = ' src/home.ts | 10 ++++\n 1 file changed, 10 insertions(+)';

  it('gives the service address and asks to check against it for real, with evidence', () => {
    const prompt = acceptancePrompt(acceptanceCtx(), 'abc123', stat, {
      url: 'http://127.0.0.1:41234',
      port: 41234,
      container: null,
    });
    expect(prompt.startsWith('你是战神一号调度的验收 Agent。')).toBe(true);
    expect(prompt).not.toContain('ares1');
    expect(prompt).toContain('相对基线 commit abc123');
    expect(prompt).toContain('`git diff abc123...HEAD`');
    // The goal with its criteria, the assessment, the changes and the stage's instructions.
    expect(prompt).toContain('## 目标\n\n添加首页\n\n验收标准：\n- [ ] 打开 / 能看到标题');
    expect(prompt).toContain('## 参考资料\n\n### assessment\n\n需求评估结论：按原需求开工');
    expect(prompt).toContain(`## 改动概览\n\n\`\`\`\n${stat}\n\`\`\``);
    expect(prompt).toContain('## 验收要求\n\n重点看 添加首页');
    expect(prompt).toContain(
      '## 服务\n\nMaster 已经在当前代码上启动了这个项目的服务，地址是 http://127.0.0.1:41234（环境变量 ARES1_SERVICE_URL 也是这个地址；环境变量 PORT 是它监听的端口 41234，要拼别的地址或协议时可以用，比如 ws://127.0.0.1:$PORT）',
    );
    expect(prompt).toContain('实际调用接口、运行命令，或者用本机已有的工具');
    expect(prompt).toContain('不要只读代码就下结论');
    expect(prompt).toContain('不要自己停掉或重启它');
    expect(prompt).not.toContain('没有启动服务');
    expect(prompt).toContain('逐条核对验收标准');
    expect(prompt).toContain('做了什么');
    expect(prompt).toContain('看到了什么');
    expect(prompt).toContain('有任何一条为 fail 时 verdict 为 fail，否则为 pass');
    expect(prompt).toContain('不要修改任何文件，也不要执行 git commit 或 git push');
    expect(prompt).toContain('验收结束后都会被丢掉');
    expect(prompt).toContain(
      '需求、讨论和 issue 的内容都已经写在这里，不要自己去 GitHub 或 GitLab 读 issue 或评论',
    );
    expect(prompt).toContain('summary 和每条的 criterion、evidence 都用中文书写');
    // The example output is valid JSON of the contract, field names and values untranslated.
    const example = prompt.match(/```json\n([\s\S]*?)```/)?.[1] ?? '';
    expect(AcceptanceReportSchema.safeParse(JSON.parse(example)).success).toBe(true);
    // Neither a previous round nor notes in the first round.
    expect(prompt).not.toContain('上一轮验收');
    expect(prompt).not.toContain('## 补充说明');
  });

  it('says when there is no service and asks to run the project’s own commands', () => {
    const prompt = acceptancePrompt(acceptanceCtx({ inputs: [] }), 'abc123', '', null);
    expect(prompt).toContain('## 服务\n\n这个阶段没有启动服务。请运行项目自己的命令去核对');
    expect(prompt).toContain('核对完把你启动的进程都停掉');
    expect(prompt).not.toContain('ARES1_SERVICE_URL');
    expect(prompt).toContain('（没有改动）');
    expect(prompt).not.toContain('## 参考资料');
    expect(prompt).not.toContain('没有登记服务启动命令');
  });

  it('says why there is no service when the stage asks for one and the repo registers no start command', () => {
    const stage = { id: 'accept', kind: 'acceptance', serve: true } as StageDef;
    const prompt = acceptancePrompt(acceptanceCtx({ stage }), 'abc123', stat, null);
    expect(prompt).toContain(
      '## 服务\n\n这个阶段要对着项目的服务验收（serve: true），但仓库没有登记服务启动命令，所以 Master 没有启动服务，环境变量里也没有 PORT 和 ARES1_SERVICE_URL；这不是服务漏启动了。请运行项目自己的命令去核对',
    );
    expect(prompt).not.toContain('这个阶段没有启动服务。');
  });

  it("hands over the notes and the previous round's result", () => {
    const previous = '验收结论：没有通过\n表单提交失败\n\n1. [没通过] 提交表单';
    const prompt = acceptancePrompt(
      acceptanceCtx({ stageFeedback: '人工重试：先看表单' }),
      'abc123',
      stat,
      null,
      { round: 1, text: previous },
    );
    expect(prompt).toContain('## 补充说明\n\n人工重试：先看表单');
    expect(prompt).toContain(`## 上一轮验收的结果（第 1 轮）`);
    expect(prompt).toContain(previous);
    expect(prompt).toContain('上一轮没通过的条目，这次要重新实际核对，不要沿用上一轮的结论');
    expect(prompt.indexOf('## 改动概览')).toBeLessThan(prompt.indexOf('## 上一轮验收的结果'));
  });

  it('writes the acceptance prompt in English, with or without a service', () => {
    setLang('en');
    const enCtx = acceptanceCtx({
      goal: 'Add a home page\n\nAcceptance criteria:\n- [ ] / shows the title',
      stage: { id: 'accept', instructions: 'Look at the home page of {{goal}}' } as StageDef,
      inputs: [{ name: 'assessment', content: 'Go ahead' }],
      stageFeedback: 'Retried by a human',
    });
    const prompts = {
      service: acceptancePrompt(enCtx, 'abc123', stat, {
        url: 'http://127.0.0.1:41234',
        port: 41234,
        container: null,
      }),
      none: acceptancePrompt(enCtx, 'abc123', '', null, { round: 2, text: 'Acceptance: failed' }),
      unregistered: acceptancePrompt(
        { ...enCtx, stage: { ...enCtx.stage, serve: true } },
        'abc123',
        stat,
        null,
      ),
    };
    const CJK = /[一-鿿]/;
    for (const [name, prompt] of Object.entries(prompts)) {
      expect(prompt, name).not.toMatch(CJK);
      expect(prompt, name).toContain('You are an acceptance agent scheduled by Ares.1.');
      expect(prompt, name).toContain('Write summary and every criterion and evidence in English.');
      expect(prompt, name).toContain(
        'do not modify any file, and do not run git commit or git push',
      );
      expect(prompt, name).toContain('do not read issues or comments on GitHub or GitLab yourself');
      const example = prompt.match(/```json\n([\s\S]*?)```/)?.[1] ?? '';
      expect(AcceptanceReportSchema.safeParse(JSON.parse(example)).success, name).toBe(true);
    }
    expect(prompts.service).toContain(
      "The Master has started this project's service on the current code, at http://127.0.0.1:41234 (the environment variable ARES1_SERVICE_URL holds the same address, and PORT the port it listens on, 41234, for any other address or protocol you need, such as ws://127.0.0.1:$PORT).",
    );
    expect(prompts.none).toContain('No service was started for this stage. Check by running');
    expect(prompts.unregistered).toContain(
      "This stage checks against the project's service (serve: true), but the repo registers no start command, so the Master started no service, and the environment has no PORT or ARES1_SERVICE_URL; the service was not left out by mistake. Check by running",
    );
    expect(prompts.none).toContain('(no changes)');
    expect(prompts.none).toContain('## The previous acceptance (round 2)');
  });
});

describe("the repo's environment in prompts", () => {
  afterEach(() => setLang('zh'));
  const CJK = /[一-鿿]/;
  // What the repo registers; only the names and paths are handed to the prompts.
  const vars = { FOO: 'secret-value', API_KEY: 'sk-another-secret' };
  const files = { 'config/local.json': '{"token":"file-secret"}', '.env': 'BAR=env-secret\n' };
  const env = { names: Object.keys(vars), files: Object.keys(files) };
  const values = [...Object.values(vars), ...Object.values(files), 'file-secret', 'env-secret'];
  const withEnv = (stage: Partial<StageDef>, repoEnvironment = env): PromptContext => ({
    ...ctx(stage),
    repoEnvironment,
  });
  const prompts = (repoEnvironment?: typeof env, goal = ctx().goal) => {
    const c = (stage: Partial<StageDef>): PromptContext => ({
      ...(repoEnvironment ? withEnv(stage, repoEnvironment) : ctx(stage)),
      goal,
    });
    return {
      task: taskPrompt(c({}), 'tests failed', 'full', targetMerge(['a.ts'])),
      safeTask: taskPrompt(c({}), null, 'safe'),
      review: reviewPrompt(c({ id: 'review', kind: 'review' }), 'abc123', ' a.ts | 1 +', ['t'], {
        round: 1,
        text: 'fix it',
      }),
      acceptance: acceptancePrompt(c({ id: 'accept', serve: true }), 'abc123', '', {
        url: 'http://127.0.0.1:5000',
        port: 5000,
        container: null,
      }),
      noService: acceptancePrompt(c({ id: 'accept' }), 'abc123', '', null),
    };
  };

  it('lists the names and paths, sorted, never a value, for coding, review and acceptance', () => {
    for (const [name, prompt] of Object.entries(prompts(env))) {
      expect(prompt, name).toContain('## 仓库的环境变量和私密文件');
      expect(prompt, name).toContain(
        '- 环境变量（已经在你的环境里，按名字读取）：`API_KEY`、`FOO`\n- 私密文件（已经写在工作目录里，路径相对仓库根目录）：`.env`、`config/local.json`\n',
      );
      expect(prompt, name).toContain(
        '- 不要把它们的值写进代码、测试或测试快照、提交、日志输出、summary 或结构化结果；需要提到时只写变量名或文件路径。',
      );
      expect(prompt, name).toContain('- 不要删除或修改这些私密文件；它们不会进入提交。');
      expect(prompt, name).toContain(
        '- 需要新的环境变量或私密文件时，不要自己造一个，在 summary 里写明要人在看板上登记什么',
      );
      for (const value of values) expect(prompt, name).not.toContain(value);
    }
  });

  it('asks the reviewer and the acceptance agent to raise a leaked value, not the coder', () => {
    const p = prompts(env);
    const reviewLeak = '作为 must 问题指出；description 里只写位置和名字，不要引用值本身。';
    const acceptanceLeak = '作为一条 fail 写进 checks；evidence 里只写位置和名字，不要写值本身。';
    expect(p.review).toContain(reviewLeak);
    expect(p.review).not.toContain(acceptanceLeak);
    for (const prompt of [p.acceptance, p.noService]) {
      expect(prompt).toContain(acceptanceLeak);
      expect(prompt).not.toContain(reviewLeak);
    }
    for (const prompt of [p.task, p.safeTask]) {
      expect(prompt).not.toContain(reviewLeak);
      expect(prompt).not.toContain(acceptanceLeak);
    }
  });

  it('lists only what the repo has, and skips reserved names as the environment does', () => {
    const namesOnly = taskPrompt(
      withEnv({}, { names: ['FOO', 'PATH', 'ARES1_X'], files: [] }),
      null,
      'full',
    );
    expect(namesOnly).toContain('- 环境变量（已经在你的环境里，按名字读取）：`FOO`\n');
    expect(namesOnly).not.toContain('私密文件（');
    expect(namesOnly).not.toContain('`PATH`');
    expect(namesOnly).not.toContain('`ARES1_X`');
    const filesOnly = reviewPrompt(
      withEnv({ id: 'review', kind: 'review' }, { names: [], files: ['.env'] }),
      'abc123',
      '',
    );
    expect(filesOnly).toContain('- 私密文件（已经写在工作目录里，路径相对仓库根目录）：`.env`\n');
    expect(filesOnly).not.toContain('环境变量（');
    // Only reserved names: nothing the agent has, so no section.
    const reserved = taskPrompt(withEnv({}, { names: ['PATH'], files: [] }), null, 'full');
    expect(reserved).toBe(taskPrompt(ctx(), null, 'full'));
    // Gitea's token variables, and the one config.yaml names, are not in its environment either.
    const tokens = taskPrompt(
      {
        ...ctx(),
        repoEnvironment: {
          names: ['FOO', 'GITEA_TOKEN', 'MY_PAT'],
          tokenVars: ['MY_PAT'],
          files: [],
        },
      },
      null,
      'full',
    );
    expect(tokens).toContain('- 环境变量（已经在你的环境里，按名字读取）：`FOO`\n');
    expect(tokens).not.toContain('`GITEA_TOKEN`');
    expect(tokens).not.toContain('`MY_PAT`');
  });

  it('leaves the prompts as they were when the repo registers nothing', () => {
    const before = prompts();
    expect(prompts({ names: [], files: [] })).toEqual(before);
    for (const [name, prompt] of Object.entries(before)) {
      expect(prompt, name).not.toContain('## 仓库的环境变量和私密文件');
    }
  });

  it('leaves it out of the prompts of agents that do not get the environment', () => {
    const others = {
      plan: planPrompt(withEnv({ planning: 'llm' }), null),
      assess: assessPrompt(withEnv({ id: 'assess', kind: 'assess' }), [], null),
      rework: reworkPrompt('tests failed'),
    };
    for (const [name, prompt] of Object.entries(others)) {
      expect(prompt, name).not.toContain('仓库的环境变量和私密文件');
      expect(prompt, name).not.toContain('FOO');
    }
  });

  it('writes it in English, with no Chinese left', () => {
    setLang('en');
    const goal = 'Add feature.txt';
    const p = prompts(env, goal);
    for (const [name, prompt] of Object.entries(p)) {
      expect(prompt, name).not.toMatch(CJK);
      expect(prompt, name).toContain("## The repository's environment variables and secret files");
      expect(prompt, name).toContain(
        '- Environment variables (already in your environment; read them by name): `API_KEY`, `FOO`\n- Secret files (already written into the working directory; paths relative to the repository root): `.env`, `config/local.json`\n',
      );
      expect(prompt, name).toContain(
        "- Never write their values into code, tests or test snapshots, commits, log output, summary or the structured result; when you have to mention one, give only the variable's name or the file's path.",
      );
      for (const value of values) expect(prompt, name).not.toContain(value);
    }
    expect(p.review).toContain('raise it as a must issue');
    expect(p.acceptance).toContain('add it to checks as a fail');
    expect(prompts({ names: [], files: [] }, goal)).toEqual(prompts(undefined, goal));
  });
});

describe('related repos in prompts', () => {
  afterEach(() => setLang('zh'));
  const CJK = /[一-鿿]/;
  const API = {
    name: 'api',
    commit: '0123456789abcdef0123456789abcdef01234567',
    path: '/data/related/r1/api-0123456789ab',
  };
  const LIB = {
    name: 'lib',
    commit: 'ba9876543210fedcba9876543210fedcba987654',
    path: '/data/related/r1/lib-ba9876543210',
  };
  /** Every agent's prompt, with these related repos or none, the goal in the language in use. */
  const prompts = (relatedRepos?: RelatedSnapshot[], goal = ctx().goal) => {
    const c = (stage: Partial<StageDef>): PromptContext => ({
      ...ctx(stage),
      goal,
      ...(relatedRepos ? { relatedRepos } : {}),
    });
    return {
      assess: assessPrompt(c({ id: 'assess', kind: 'assess' }), [], null),
      plan: planPrompt(c({ planning: 'llm' }), null),
      task: taskPrompt(c({}), 'tests failed', 'full', targetMerge(['a.ts'])),
      safeTask: taskPrompt(c({}), null, 'safe'),
      review: reviewPrompt(c({ id: 'review', kind: 'review' }), 'abc123', ' a.ts | 1 +', ['t']),
      acceptance: acceptancePrompt(c({ id: 'accept', serve: true }), 'abc123', '', {
        url: 'http://127.0.0.1:5000',
        port: 5000,
        container: null,
      }),
      noService: acceptancePrompt(c({ id: 'accept' }), 'abc123', '', null),
      rework: reworkPrompt('tests failed', relatedRepos ? { relatedRepos } : {}),
    };
  };

  it("gives every agent each related repo's name, snapshot path and full commit, in order", () => {
    for (const [name, prompt] of Object.entries(prompts([API, LIB]))) {
      expect(prompt, name).toContain('## 相关仓库');
      expect(prompt, name).toContain(
        `- \`api\`：\`${API.path}\`（提交 \`${API.commit}\`）\n- \`lib\`：\`${LIB.path}\`（提交 \`${LIB.commit}\`）\n`,
      );
      expect(prompt, name).toContain('Master 把它们目标分支上已提交的内容导出成了只读快照');
      expect(prompt, name).toContain(
        '- 快照是只读的：不要修改或删除里面的文件，不要在里面新建文件，也不要在里面运行会写文件的命令',
      );
      expect(prompt, name).toContain(
        '- 不要把快照里的文件复制进工作目录当成你的改动；改动只在你自己的工作目录里做。',
      );
      expect(prompt, name).toContain(
        '- 两轮之间快照可能换成相关仓库更新的提交，路径也会跟着变，以这里给出的路径和提交为准。',
      );
    }
  });

  it('leaves every prompt as it was without related repos', () => {
    const before = prompts();
    expect(prompts([])).toEqual(before);
    for (const [name, prompt] of Object.entries(before)) {
      expect(prompt, name).not.toContain('相关仓库');
    }
    // The section is all that is added.
    for (const [name, prompt] of Object.entries(prompts([API]))) {
      const start = prompt.indexOf('## 相关仓库');
      const end = prompt.indexOf('\n## ', start + 1) + 1;
      expect(`${prompt.slice(0, start)}${prompt.slice(end)}`, name).toBe(
        before[name as keyof typeof before],
      );
    }
  });

  it('gives a rework resuming the session the snapshots again, between the problems and the format', () => {
    const prompt = reworkPrompt('测试没过', { relatedRepos: [API] });
    expect(prompt.indexOf('## 问题')).toBeLessThan(prompt.indexOf('## 相关仓库'));
    expect(prompt.indexOf('## 相关仓库')).toBeLessThan(prompt.indexOf('## 输出格式'));
    expect(prompt).toContain(`\`${API.path}\`（提交 \`${API.commit}\`）`);
    // With the reminder of the image, both.
    const both = reworkPrompt('测试没过', {
      relatedRepos: [API],
      repoEnvironment: { names: [], files: [], image: 'node:24' },
      permission: 'full',
    });
    expect(both).toContain('## 相关仓库');
    expect(both).toContain('## 仓库的运行环境');
    expect(reworkPrompt('测试没过', { relatedRepos: [] })).toBe(reworkPrompt('测试没过'));
  });

  it('writes it in English, with no Chinese left', () => {
    setLang('en');
    const goal = 'Add feature.txt';
    for (const [name, prompt] of Object.entries(prompts([API, LIB], goal))) {
      expect(prompt, name).not.toMatch(CJK);
      expect(prompt, name).toContain('## Related repositories');
      expect(prompt, name).toContain(
        `- \`api\`: \`${API.path}\` (commit \`${API.commit}\`)\n- \`lib\`: \`${LIB.path}\` (commit \`${LIB.commit}\`)\n`,
      );
      expect(prompt, name).toContain('as read-only snapshots, outside your working directory');
      expect(prompt, name).toContain(
        '- Do not copy files from a snapshot into your working directory as your own changes; make changes only in your own working directory.',
      );
      expect(prompt, name).toContain(
        '- Between rounds, a snapshot may be replaced by a newer commit of its repository, at another path',
      );
    }
    expect(prompts([], goal)).toEqual(prompts(undefined, goal));
  });
});

describe("the repo's runtime environment (image) in prompts", () => {
  afterEach(() => setLang('zh'));
  const CJK = /[一-鿿]/;
  const IMAGE = 'ghcr.io/org/tool:1.2';
  const withImage = (stage: Partial<StageDef>, image?: string): PromptContext => ({
    ...ctx(stage),
    ...(image === undefined ? {} : { repoEnvironment: { names: [], files: [], image } }),
  });
  const service = { url: 'http://127.0.0.1:5000', port: 5000, container: 'ares1-serve-r-s' };
  const prompts = (image?: string) => ({
    task: taskPrompt(withImage({}, image), 'tests failed', 'full'),
    review: reviewPrompt(withImage({ id: 'review', kind: 'review' }, image), 'abc123', '', ['t']),
    acceptance: acceptancePrompt(
      withImage({ id: 'accept', serve: true }, image),
      'abc',
      '',
      service,
    ),
    noService: acceptancePrompt(withImage({ id: 'accept' }, image), 'abc', '', null),
  });

  it('tells coding, review and acceptance to run the commands through ares1-run, with the image', () => {
    for (const [name, prompt] of Object.entries(prompts(IMAGE))) {
      expect(prompt, name).toContain('## 仓库的运行环境');
      expect(prompt, name).toContain(
        `这个仓库登记了容器镜像 \`${IMAGE}\` 作为运行环境：Master 的准备命令和检查命令都在这个镜像的容器里运行。`,
      );
      expect(prompt, name).toContain(
        '- 项目的命令（安装依赖、构建、测试、lint、运行项目的脚本等）要通过 `ares1-run <命令>` 在仓库的运行环境里执行',
      );
      expect(prompt, name).toContain(
        `\`ares1-run\` 用 \`docker run\` 在镜像 \`${IMAGE}\` 的容器里运行命令`,
      );
      expect(prompt, name).toContain("整条命令要用引号括起来：`ares1-run 'npm ci && npm test'`");
      expect(prompt, name).toContain('git 命令，以及要用到工作目录以外文件的命令，直接在本机运行');
      // Nothing of the variables when the repo registers none.
      expect(prompt, name).not.toContain('## 仓库的环境变量和私密文件');
    }
  });

  it("shows it with the stage's first verify command, quoted for the shell", () => {
    const p = prompts(IMAGE);
    expect(p.task).toContain("执行，比如 `ares1-run 'npm test'`；不要直接在本机运行");
    const quoted = taskPrompt(
      { ...withImage({}, IMAGE), verifyCommands: ["grep -q 'ok' a.txt", 'npm test'] },
      null,
      'full',
    );
    expect(quoted).toContain("比如 `ares1-run 'grep -q '\\''ok'\\'' a.txt'`");
    // None to show: no example.
    expect(p.review).toContain('在仓库的运行环境里执行；不要直接在本机运行');
  });

  it('tells the acceptance with a service in a container that ares1-run shares its network', () => {
    const p = prompts(IMAGE);
    const line =
      '- 服务在它自己的容器里运行，端口映射到了本机的 127.0.0.1；`ares1-run` 起的容器共用服务容器的网络，所以 `$ARES1_SERVICE_URL` 在本机和 `ares1-run` 里都能连上，比如 E2E 测试可以直接用 `ares1-run` 跑。';
    expect(p.acceptance).toContain(line);
    expect(p.acceptance).toContain(
      '`ares1-run` 会因为加入不了它的网络而失败（docker 以 125 退出）',
    );
    expect(p.acceptance).not.toContain(
      '访问服务（比如 `curl "$ARES1_SERVICE_URL"`）直接在本机进行',
    );
    for (const prompt of [p.task, p.review, p.noService]) {
      expect(prompt).not.toContain(line);
      expect(prompt).not.toContain('ARES1_SERVICE_URL');
    }
  });

  it('tells the acceptance with a service on this machine to reach it there, not through ares1-run', () => {
    const prompt = acceptancePrompt(withImage({ id: 'accept', serve: true }, IMAGE), 'abc', '', {
      ...service,
      container: null,
    });
    expect(prompt).toContain(
      '- 服务直接在本机运行，地址是本机的 127.0.0.1；`ares1-run` 起的是另一个容器，那里的 127.0.0.1 是容器自己：访问服务（比如 `curl "$ARES1_SERVICE_URL"`）直接在本机进行，不要经过 `ares1-run`。',
    );
    expect(prompt).not.toContain('共用服务容器的网络');
  });

  it('tells either case in English, with no Chinese left', () => {
    setLang('en');
    const c = withImage({ id: 'accept', serve: true }, IMAGE);
    // The section alone: the test context's goal is in Chinese.
    const section = (prompt: string) =>
      prompt.slice(prompt.indexOf("## The repository's runtime environment"));
    const inContainer = section(acceptancePrompt(c, 'abc', '', service));
    const onMachine = section(acceptancePrompt(c, 'abc', '', { ...service, container: null }));
    for (const prompt of [inContainer, onMachine]) {
      expect(prompt.startsWith("## The repository's runtime environment")).toBe(true);
      expect(prompt).not.toMatch(CJK);
    }
    expect(inContainer).toContain(
      "- The service runs in a container of its own, its port published on this machine's 127.0.0.1; the containers `ares1-run` starts share the service container's network, so `$ARES1_SERVICE_URL` reaches the service both on this machine and through `ares1-run`: you can run end-to-end tests with `ares1-run`, for instance. Should the service stop meanwhile, `ares1-run` fails, unable to join its network (docker exits with 125).",
    );
    expect(inContainer).not.toContain('reach the service (with `curl "$ARES1_SERVICE_URL"`, say)');
    expect(onMachine).toContain(
      '- The service runs directly on this machine, at its 127.0.0.1; `ares1-run` starts a container, where 127.0.0.1 is that container itself: reach the service (with `curl "$ARES1_SERVICE_URL"`, say) directly on this machine, not through `ares1-run`.',
    );
    expect(onMachine).not.toContain("share the service container's network");
  });

  it('leaves it out for a coder that may not run commands, and of the other agents', () => {
    const c = withImage({ planning: 'llm' }, IMAGE);
    const others = {
      safeTask: taskPrompt(withImage({}, IMAGE), null, 'safe'),
      plan: planPrompt(c, null),
      assess: assessPrompt(withImage({ id: 'assess', kind: 'assess' }, IMAGE), [], null),
    };
    for (const [name, prompt] of Object.entries(others)) {
      expect(prompt, name).not.toContain('ares1-run');
      expect(prompt, name).not.toContain(IMAGE);
    }
  });

  it('leaves the prompts as they were without an image', () => {
    const before = prompts();
    expect(prompts('')).toEqual(before);
    expect(
      taskPrompt({ ...ctx(), repoEnvironment: { names: [], files: [] } }, 'tests failed', 'full'),
    ).toBe(before.task);
    for (const [name, prompt] of Object.entries(before)) {
      expect(prompt, name).not.toContain('ares1-run');
    }
  });

  it('reminds a rework that resumes the session to use ares1-run, between the problems and the format', () => {
    const env = { names: ['FOO'], files: ['.env'], image: IMAGE };
    const prompt = reworkPrompt('测试没过', { repoEnvironment: env, permission: 'full' });
    const reminder = `## 仓库的运行环境\n\n这个仓库登记了容器镜像 \`${IMAGE}\` 作为运行环境。项目的命令（安装依赖、构建、测试、lint 等）用 \`ares1-run '<命令>'\` 在它的容器里运行，不要直接在本机跑；git 命令照常在本机运行。\n\n`;
    expect(prompt).toBe(reworkPrompt('测试没过').replace('## 输出格式', `${reminder}## 输出格式`));
    expect(prompt.indexOf('## 问题')).toBeLessThan(prompt.indexOf('## 仓库的运行环境'));
    // Brief: not the first prompt's whole section, nor the variables.
    expect(prompt).not.toContain('`ares1-run` 用 `docker run`');
    expect(prompt).not.toContain('FOO');
  });

  it('leaves the rework prompt as it was without an image, or for an agent that may not run commands', () => {
    const before = reworkPrompt('tests failed');
    const variants = {
      noOptions: reworkPrompt('tests failed', {}),
      noEnvironment: reworkPrompt('tests failed', { permission: 'full' }),
      noImage: reworkPrompt('tests failed', {
        repoEnvironment: { names: ['FOO'], files: ['.env'] },
        permission: 'full',
      }),
      emptyImage: reworkPrompt('tests failed', {
        repoEnvironment: { names: [], files: [], image: '' },
        permission: 'full',
      }),
      safe: reworkPrompt('tests failed', {
        repoEnvironment: { names: [], files: [], image: IMAGE },
        permission: 'safe',
      }),
    };
    for (const [name, prompt] of Object.entries(variants)) expect(prompt, name).toBe(before);
    expect(before).not.toContain('ares1-run');
  });

  it('reminds a rework in English too, with no Chinese left', () => {
    setLang('en');
    const prompt = reworkPrompt('tests failed', {
      repoEnvironment: { names: [], files: [], image: IMAGE },
      permission: 'full',
    });
    expect(prompt).not.toMatch(CJK);
    expect(prompt).toContain(
      `## The repository's runtime environment\n\nThis repository registers the container image \`${IMAGE}\` as its runtime environment. Run the project's commands (installing dependencies, building, testing, linting and so on) in its containers with \`ares1-run '<command>'\`, not directly on this machine; run git on this machine as usual.\n\n## Output format`,
    );
    expect(
      reworkPrompt('tests failed', {
        repoEnvironment: { names: [], files: [], image: IMAGE },
        permission: 'safe',
      }),
    ).toBe(reworkPrompt('tests failed'));
  });

  it('writes it in English, with no Chinese left', () => {
    setLang('en');
    const p = prompts(IMAGE);
    for (const [name, prompt] of Object.entries(p)) {
      const section = prompt.slice(prompt.indexOf("## The repository's runtime environment"));
      expect(section.startsWith("## The repository's runtime environment"), name).toBe(true);
      expect(section, name).not.toMatch(CJK);
      expect(prompt, name).toContain(
        `This repository registers the container image \`${IMAGE}\` as its runtime environment`,
      );
      expect(prompt, name).toContain(
        "in the repository's runtime environment with `ares1-run <command>`",
      );
      expect(prompt, name).toContain(`runs the command in a container of the image \`${IMAGE}\``);
    }
    expect(p.task).toContain("with `ares1-run <command>`, e.g. `ares1-run 'npm test'`;");
    expect(p.acceptance).toContain(
      "- The service runs in a container of its own, its port published on this machine's 127.0.0.1",
    );
    expect(prompts('')).toEqual(prompts());
  });
});

describe('size meanings', () => {
  afterEach(() => setLang('zh'));

  // The assessment's prompt and the scout's output format, both in the language in use.
  const texts = (goal: string) => {
    const properties = scoutReportJsonSchema().properties.proposals.items.properties;
    return {
      assess: assessPrompt({ ...ctx({ id: 'assess', kind: 'assess' }), goal }, [], null),
      scout: properties.size.description,
    };
  };

  it('gives the assessment and the scout the same meaning of S, M and L, from one place', () => {
    const meanings = sizeMeanings();
    const { assess, scout } = texts('添加 feature.txt');
    for (const size of PROPOSAL_SIZES) {
      expect(assess).toContain(`- ${size}：${meanings[size]}`);
      expect(scout).toContain(`${size}：${meanings[size]}`);
    }
    expect(scout).toBe(`S：${meanings.S}；M：${meanings.M}；L：${meanings.L}`);
    // Sizes are judged by scope, not by hours.
    expect(scout).not.toMatch(/小时|半天/);
  });

  it('does the same in English', () => {
    setLang('en');
    const meanings = sizeMeanings();
    const { assess, scout } = texts('Add feature.txt');
    for (const size of PROPOSAL_SIZES) {
      expect(assess).toContain(`- ${size}: ${meanings[size]}`);
      expect(scout).toContain(`${size}: ${meanings[size]}`);
    }
    expect(scout).toBe(`S: ${meanings.S}; M: ${meanings.M}; L: ${meanings.L}`);
    expect(scout).not.toMatch(/hour/);
    expect(`${JSON.stringify(meanings)}${scout}${assess}`).not.toMatch(/[一-鿿]/);
  });
});

describe('planning prompts', () => {
  const planned = (stage: Partial<StageDef> = {}) =>
    ctx({ name: '编码', planning: 'llm', instructions: '实现 {{goal}}，补上测试。', ...stage });

  it('asks a read-only planner for ordered steps that each pass the checks on their own', () => {
    const prompt = planPrompt(
      {
        ...planned(),
        inputs: [{ name: 'assessment', content: '评估：开工' }],
        stageFeedback: '「评审」没有通过：\n1. [必须修改] 少了测试',
      },
      'JSON 结果不符合约定：tasks: 太少',
    );
    expect(prompt.startsWith('你是战神一号的「任务拆分」Agent。阶段「编码」开始之前')).toBe(true);
    expect(prompt).toContain('你只能读文件和搜索，不能修改任何文件，也不能执行命令');
    expect(prompt).toContain('## 目标\n\n添加 feature.txt');
    // The stage's own instructions, inputs and the reason the last round was sent back.
    expect(prompt).toContain('## 阶段要求\n\n实现 添加 feature.txt，补上测试。');
    expect(prompt).toContain('### assessment\n\n评估：开工');
    expect(prompt).toContain(
      '计划要覆盖下面的每一条问题：\n\n「评审」没有通过：\n1. [必须修改] 少了测试',
    );
    expect(prompt).toContain('## 上一次拆分没有完成\n\nJSON 结果不符合约定：tasks: 太少');
    expect(prompt).toContain('Master 运行检查命令（`npm test`），全部通过后单独提交');
    expect(prompt).toContain('需求本来就小时只给一步，不要硬拆。最多 8 步');
    expect(prompt).toContain('不要自己去 GitHub 或 GitLab 读 issue 或评论');
    expect(prompt).toContain('{"tasks": [{"title": "这一步的标题"');
    expect(prompt).toContain('title 和 instructions 用中文书写');
    expect(prompt).not.toContain('ares1');
  });

  it('leaves out what a plan does not have', () => {
    const prompt = planPrompt({ ...ctx(), verifyCommands: [] }, null);
    expect(prompt).not.toContain('## 阶段要求');
    expect(prompt).not.toContain('## 参考资料');
    expect(prompt).not.toContain('## 上一轮被打回的原因');
    expect(prompt).not.toContain('## 上一次拆分没有完成');
    expect(prompt).toContain('完成后 Master 单独提交');
  });

  it("tells a step's agent what the step is, what is done and what is left to later steps", () => {
    const step = {
      index: 2,
      total: 3,
      steps: [
        { title: '加接口', summary: '加了 GET /api/x，返回值用 zod 校验。' },
        { title: '接上存储', summary: null },
        { title: '补文档', summary: null },
      ],
      instructions: '把接口接到 store 上',
    };
    const prompt = taskPrompt(planned(), null, 'full', undefined, step);
    // Still the goal and the stage's instructions, then the step.
    expect(prompt).toContain('## 目标\n\n添加 feature.txt');
    expect(prompt).toContain('## 当前阶段：编码\n\n实现 添加 feature.txt，补上测试。');
    expect(prompt).toContain('## 这一步：第 2 步（共 3 步）「接上存储」');
    expect(prompt).toContain('这次只做这一步：\n\n把接口接到 store 上');
    // The steps done carry what their agents wrote they did.
    expect(prompt).toContain(
      '1. 加接口（已完成）\n   结果：加了 GET /api/x，返回值用 zod 校验。\n2. 接上存储 ← 这一步\n3. 补文档\n',
    );
    expect(prompt).toContain('每一步下面的「结果」是做那一步的 Agent 完成后写的 summary');
    expect(prompt).toContain('后面的步骤由之后的 Task 完成，现在不要做');
    // A stage that is not planned has no step.
    expect(taskPrompt(planned(), null, 'full')).not.toContain('## 这一步');
  });

  it("cuts each step's summary to size and keeps a multi-line one under its step", () => {
    const long = `${'很长的说明'.repeat(100)}结尾`;
    const prompt = taskPrompt(planned(), null, 'full', undefined, {
      index: 3,
      total: 3,
      steps: [
        { title: '一', summary: `第一行\n第二行` },
        { title: '二', summary: long },
        { title: '三', summary: null },
      ],
      instructions: '做三',
    });
    expect(prompt).toContain(
      '1. 一（已完成）\n   结果：第一行\n   第二行\n2. 二（已完成）\n   结果：很长',
    );
    const cut = /2\. 二（已完成）\n {3}结果：(.*)\n3\. 三 ← 这一步/.exec(prompt)?.[1] ?? '';
    expect(cut).toBe(`${long.slice(0, 400)}…`);
    expect(prompt).not.toContain('结尾');
    // A step done without a summary is listed without a result.
    const bare = taskPrompt(planned(), null, 'full', undefined, {
      index: 2,
      total: 2,
      steps: [
        { title: '一', summary: '  ' },
        { title: '二', summary: null },
      ],
      instructions: '做二',
    });
    expect(bare).toContain('1. 一（已完成）\n2. 二 ← 这一步');
  });

  it('gives a plan after the round was sent back the previous plan, and asks only for changes', () => {
    const prompt = planPrompt(
      { ...planned(), stageFeedback: '「评审」没有通过：\n1. [必须修改] 少了测试' },
      null,
      {
        round: 1,
        steps: [
          {
            title: '加接口',
            instructions: '在 src/api 加 GET /api/x',
            passed: true,
            summary: '加了接口。',
          },
          { title: '补文档', instructions: '写 docs', passed: false, summary: null },
        ],
      },
    );
    expect(prompt).toContain('## 上一轮被打回的原因');
    expect(prompt).toContain(
      '## 上一轮的计划（第 1 轮）\n\n这个阶段上一轮的计划共 2 步，下面是每一步的说明、是否通过，以及做完后写的 summary（「结果」）。通过的步骤都已经提交，它们的改动都还在工作目录里',
    );
    expect(prompt).toContain(
      '### 第 1 步：加接口（已通过）\n\n在 src/api 加 GET /api/x\n\n结果：加了接口。\n\n### 第 2 步：补文档（未通过）\n\n写 docs\n\n这一轮只列出这次需要做的修改步骤',
    );
    expect(prompt).toContain('已经通过、和打回原因无关的步骤不要重做');
    // A step did not pass: its changes may not be there, so the plan goes by the code.
    expect(prompt).toContain(
      '这一轮在这些代码的基础上修改，不是从头再做。未通过的步骤的改动不一定还在工作目录里：可能没有提交，也可能已经回滚，要以当前代码为准。\n\n### 第 1 步',
    );
    // After why the round was sent back.
    expect(prompt.indexOf('## 上一轮的计划')).toBeGreaterThan(
      prompt.indexOf('## 上一轮被打回的原因'),
    );
    // A previous round that was not planned is its one task, with no instructions of its own.
    const single = planPrompt(planned(), null, {
      round: 2,
      steps: [{ title: '编码', instructions: null, passed: true, summary: '做完了。' }],
    });
    expect(single).toContain('## 上一轮的计划（第 2 轮）\n\n这个阶段上一轮的计划共 1 步');
    expect(single).toContain('### 第 1 步：编码（已通过）\n\n结果：做完了。\n\n这一轮只列出');
    // Every step passed: the text stays as it was.
    expect(single).toContain(
      '通过的步骤都已经提交，它们的改动都还在工作目录里：这一轮在这些代码的基础上修改，不是从头再做。\n\n### 第 1 步',
    );
    expect(single).not.toContain('未通过的步骤的改动');
    // The first round has none.
    expect(planPrompt(planned(), null)).not.toContain('## 上一轮的计划');
  });
});

describe('commitMessage', () => {
  const base = {
    stageName: '编码',
    round: 1,
    goal: '改进提示词\n详细说明',
    summary: '改了提示词。',
    runId: 'run-1',
    agent: { id: 'claude-coder', cli: 'claude-code' },
    attempt: { model: 'opus', actualModel: 'claude-opus-5-5', effort: 'high' },
  };

  it('keeps the first round title plain and records model and effort', () => {
    expect(commitMessage(base)).toBe(
      '编码: 改进提示词\n\n改了提示词。\n\nRun: run-1\nAgent: claude-coder (claude-code, model: claude-opus-5-5, effort: high)\n',
    );
  });

  it('marks later rounds in the title', () => {
    expect(commitMessage({ ...base, round: 2 }).split('\n')[0]).toBe('编码（第 2 轮）: 改进提示词');
  });

  it("names a planned task's step before the summary", () => {
    expect(commitMessage({ ...base, step: { index: 2, total: 3, title: '接上存储' } })).toBe(
      '编码: 改进提示词\n\n第 2/3 步：接上存储\n\n改了提示词。\n\nRun: run-1\nAgent: claude-coder (claude-code, model: claude-opus-5-5, effort: high)\n',
    );
  });

  it('falls back to the configured model and the default effort', () => {
    const msg = commitMessage({
      ...base,
      attempt: { model: 'opus', actualModel: null, effort: null },
    });
    expect(msg).toContain('Agent: claude-coder (claude-code, model: opus, effort: 默认)');
  });

  it('leaves the home directory out of the goal and the summary', () => {
    const dir = join(homedir(), '.ares1', 'worktrees', 'run-1');
    const msg = commitMessage({ ...base, goal: `修 ${dir}/a.ts`, summary: `改了 ${dir}/a.ts。` });
    expect(msg).toContain(
      '修 ~/.ares1/worktrees/run-1/a.ts\n\n改了 ~/.ares1/worktrees/run-1/a.ts。',
    );
    expect(msg).not.toContain(homedir());
    // The title is cut after the home directory is gone, never in the middle of it.
    const long = commitMessage({ ...base, goal: `${'x'.repeat(55)} ${homedir()}/a` });
    expect(long.split('\n')[0]).toBe(`编码: ${'x'.repeat(55)} ~/a`);
  });
});

describe('prompts in English', () => {
  afterEach(() => setLang('zh'));
  const CJK = /[\u4e00-\u9fff]/;
  const enCtx = (stage: Partial<StageDef> = {}): PromptContext => ({
    ...ctx(stage),
    goal: 'Add feature.txt',
  });
  const earlier: FailedAttempt[] = [
    { runId: 'run_a', attempt: 1, stage: 'Coding', error: 'tests kept failing' },
  ];

  it('writes the task, rework, review and assessment prompts all in English', () => {
    setLang('en');
    const prompts = {
      task: taskPrompt(enCtx(), 'tests failed', 'full'),
      safeTask: taskPrompt(enCtx(), null, 'safe'),
      rework: reworkPrompt('tests failed'),
      review: reviewPrompt(enCtx({ id: 'review', kind: 'review' }), 'abc123', '', ['npm test'], {
        round: 1,
        text: 'fix the tests',
      }),
      assess: assessPrompt(enCtx({ id: 'assess', kind: 'assess' }), [], 'no JSON'),
      assessAfterReply: assessPrompt(
        enCtx({ id: 'assess', kind: 'assess' }),
        [{ role: 'human', text: 'yes, do it', source: 'issue', at: '2026-11-20T00:00:00Z' }],
        null,
      ),
      assessAlone: assessPrompt(
        enCtx({ id: 'assess', kind: 'assess' }),
        [{ role: 'timeout', hours: 2, at: '2026-11-20T00:00:00Z' }],
        'asked again',
      ),
      redoTask: taskPrompt({ ...enCtx(), earlierAttempts: earlier }, null, 'full'),
      redoAssess: assessPrompt(
        { ...enCtx({ id: 'assess', kind: 'assess' }), earlierAttempts: earlier },
        [],
        null,
      ),
      mergeTask: taskPrompt(enCtx(), null, 'full', targetMerge(['a.ts'])),
      cleanMergeTask: taskPrompt(enCtx(), null, 'safe', targetMerge([])),
      remoteMergeTask: taskPrompt(enCtx(), null, 'full', remoteMerge(['a.ts'])),
      cleanRemoteMergeTask: taskPrompt(enCtx(), null, 'safe', remoteMerge([])),
    };
    for (const [name, prompt] of Object.entries(prompts)) {
      expect(prompt, name).not.toMatch(CJK);
    }
    expect(prompts.task.startsWith('You are a development agent scheduled by Ares.1')).toBe(true);
    expect(prompts.task).toContain('Write the summary in English.');
    expect(prompts.review).toContain('Write summary and every issue');
    expect(prompts.assess).toContain(
      'Write summary, questions, suggestions and revisedGoal in English.',
    );
    expect(prompts.assess).toContain('the goals in the README are the basis');
    for (const prompt of [prompts.assess, prompts.assessAlone]) {
      expect(prompt).toContain(
        'With verdict go, also give size, how big you judge the requirement, as one of the letters S, M and L:',
      );
      expect(prompt).toContain('- L: changes across several modules');
      expect(prompt).toContain(
        '{"verdict": "go", "size": "M", "difficulty": "mid", "touches": ["src/engine/", "docs/running.md"], "summary": ',
      );
    }
    for (const prompt of [prompts.assess, prompts.assessAfterReply, prompts.assessAlone]) {
      expect(prompt).toContain(
        'With verdict go, also give touches: the files or directories you expect the Run to change, as paths relative to the repo (such as src/engine/ or docs/running.md), at most 20.',
      );
      expect(prompt).toContain('name their directory rather than leave anything out');
      expect(prompt).toContain(
        'With verdict go, also give difficulty, how hard you judge the requirement, as one of low, mid and high.',
      );
      expect(prompt).toContain('the cheapest one capable enough');
      expect(prompt).toContain('- low: a small, local change, such as rewording some text');
      expect(prompt).toContain('- mid: a change of behavior across modules;');
      expect(prompt).toContain('- high: changes to a core state machine, git operations');
    }
    expect(prompts.assessAlone).toContain('### Nobody replied within 2 hours');
    expect(prompts.assessAlone).toContain(
      'Nobody replied to the questions above within 2 hours, so you decide this round on your own, and ask is not allowed.',
    );
    expect(prompts.assessAlone).toContain('Write summary in English.');
    expect(prompts.redoTask).toContain(
      '## Earlier attempts\n\nThis requirement was attempted once before, and it failed; this is attempt 2.',
    );
    expect(prompts.redoTask).toContain(
      '### Attempt 1 (Run run_a, failed in the "Coding" stage)\n\ntests kept failing',
    );
    expect(prompts.redoAssess).toContain('if the requirement itself is the problem, say so');
    expect(prompts.mergeTask).toContain('## A merge in progress');
    expect(prompts.mergeTask).toContain('- `a.ts`');
    expect(prompts.mergeTask).toContain('Do not run git commit, git merge --abort or git reset');
    expect(prompts.cleanMergeTask).toContain('This merge has no conflicts');
    for (const name of ['task', 'safeTask', 'review', 'assess'] as const) {
      expect(prompts[name], name).toContain(
        'do not read issues or comments on GitHub or GitLab yourself (with `gh issue view` or `glab issue view`, for example). There are no GitHub or GitLab credentials here',
      );
    }
    expect(prompts.review).toContain('do not run git commit or git push');
  });

  it('reports result problems and review issues in English, still parsed back', () => {
    setLang('en');
    expect(formatFeedback('No JSON')).toBe(
      'No JSON. Give the JSON result in your last reply, as "Output format" asks.',
    );
    const denied = resultProblem({ ok: true, value: { status: 'done', summary: 'ok' } }, [
      'rm -rf x',
    ]);
    expect(denied?.message).not.toMatch(CJK);
    const issues = formatReviewIssues({
      summary: 'Mostly fine',
      issues: [
        { severity: 'must', file: 'src/x.ts', description: 'breaks the build' },
        { severity: 'suggestion', description: 'rename y' },
      ],
    });
    expect(issues).toBe(
      'Review: Mostly fine\n1. [Must fix] (src/x.ts) breaks the build\n2. [Suggestion] rename y',
    );
  });

  it('writes the assessment artifact in English', () => {
    setLang('en');
    const text = assessmentArtifact(
      {
        role: 'assessor',
        verdict: 'ask',
        summary: 'Unclear scope',
        questions: ['Which pages?'],
        suggestions: ['Start with the home page'],
        revisedGoal: null,
        proposedDrop: false,
        stageRunId: 'sr',
        at: '2026-11-20T00:00:00Z',
      },
      [],
    );
    expect(text).toBe(
      'Requirement assessment: needs discussion\n\nUnclear scope\n\nQuestions and concerns:\n1. Which pages?\n\nSuggestions:\n- Start with the home page\n',
    );
  });

  it('marks later rounds and unknown models in English commit messages', () => {
    setLang('en');
    const msg = commitMessage({
      stageName: 'Coding',
      round: 2,
      goal: 'Add feature.txt',
      summary: 'Added it',
      runId: 'r1',
      agent: { id: 'claude-coder', cli: 'claude-code' },
      attempt: { model: null, actualModel: null, effort: null },
    });
    expect(msg.startsWith('Coding (round 2): Add feature.txt')).toBe(true);
    expect(msg).toContain('model: unknown, effort: default');
    const step = commitMessage({
      stageName: 'Coding',
      round: 1,
      goal: 'Add feature.txt',
      summary: 'Added it',
      runId: 'r1',
      agent: { id: 'claude-coder', cli: 'claude-code' },
      attempt: { model: null, actualModel: null, effort: null },
      step: { index: 1, total: 2, title: 'Add the API' },
    });
    expect(step).toContain('Add feature.txt\n\nStep 1/2: Add the API\n\nAdded it');
    expect(step).not.toMatch(CJK);
  });

  it('writes the planning prompt and the step of a planned task in English', () => {
    setLang('en');
    const stage = { name: 'Coding', planning: 'llm', instructions: 'Implement {{goal}}.' } as const;
    const prompts = {
      plan: planPrompt(
        {
          ...enCtx(stage),
          inputs: [{ name: 'assessment', content: 'Go ahead' }],
          stageFeedback: '"Review" did not pass:\n1. [Must fix] add tests',
          earlierAttempts: earlier,
        },
        'The JSON result does not match the agreed format: tasks: too small',
      ),
      planBare: planPrompt({ ...enCtx(), verifyCommands: [] }, null),
      replan: planPrompt(
        { ...enCtx(stage), stageFeedback: '"Review" did not pass:\n1. [Must fix] add tests' },
        null,
        {
          round: 1,
          steps: [
            {
              title: 'Add the API',
              instructions: 'Add GET /api/x',
              passed: true,
              summary: 'Added the endpoint.',
            },
            { title: 'Document it', instructions: 'Write docs', passed: false, summary: null },
          ],
        },
      ),
      replanSingle: planPrompt(enCtx(stage), null, {
        round: 2,
        steps: [{ title: 'Coding', instructions: null, passed: true, summary: 'Done.' }],
      }),
      step: taskPrompt(enCtx(stage), null, 'full', undefined, {
        index: 2,
        total: 3,
        steps: [
          { title: 'Add the API', summary: 'Added GET /api/x,\nvalidated with zod.' },
          { title: 'Wire up the store', summary: null },
          { title: 'Document it', summary: null },
        ],
        instructions: 'Connect the API to the store',
      }),
    };
    for (const [name, prompt] of Object.entries(prompts)) expect(prompt, name).not.toMatch(CJK);
    expect(prompts.plan.startsWith('You are the planning agent of Ares.1.')).toBe(true);
    expect(prompts.plan).toContain('At most 8 steps');
    expect(prompts.plan).toContain('Write title and instructions in English.');
    expect(prompts.plan).not.toContain("## The previous round's plan");
    expect(prompts.replan).toContain(
      "## The previous round's plan (round 1)\n\nThis stage's previous round had a plan of 2 steps.",
    );
    expect(prompts.replan).toContain(
      '### Step 1: Add the API (passed)\n\nAdd GET /api/x\n\nResult: Added the endpoint.\n\n### Step 2: Document it (did not pass)\n\nWrite docs\n\nIn this round, list only the steps of the changes needed now',
    );
    expect(prompts.replan).toContain('Do not redo the steps that passed');
    expect(prompts.replan).toContain(
      'it does not start over. The changes of steps that did not pass may not be in the working directory: they may be uncommitted or rolled back, so go by the current code.\n\n### Step 1',
    );
    expect(prompts.replanSingle).toContain('had a plan of one step.');
    expect(prompts.replanSingle).toContain('it does not start over.\n\n### Step 1');
    expect(prompts.replanSingle).not.toContain('did not pass may not be');
    expect(prompts.step).toContain('## This step: step 2 of 3, "Wire up the store"');
    expect(prompts.step).toContain(
      '1. Add the API (done)\n   Result: Added GET /api/x,\n   validated with zod.\n2. Wire up the store ← this step\n3. Document it',
    );
    expect(prompts.step).toContain(
      'The "Result" under each of them is the summary its agent wrote',
    );
  });
});
