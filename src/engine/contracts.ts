import { z } from 'zod';
import { LANGUAGES, type Lang, t } from '../i18n.js';
import { DIFFICULTIES, REQUIREMENT_SIZES } from '../store/types.js';

// Structured results agents must end with (prompt contract + parse/validate,
// plus --json-schema for CLIs that support it).

export const TaskReportSchema = z.object({
  status: z.enum(['done', 'incomplete']),
  summary: z.string(),
});
export type TaskReport = z.infer<typeof TaskReportSchema>;

export const ReviewIssueSchema = z.object({
  severity: z.enum(['must', 'suggestion']),
  file: z.string().optional(),
  description: z.string(),
});

export const ReviewReportSchema = z.object({
  summary: z.string(),
  issues: z.array(ReviewIssueSchema),
});
export type ReviewReport = z.infer<typeof ReviewReportSchema>;

export const AssessReportSchema = z
  .object({
    verdict: z.enum(['go', 'ask', 'drop']),
    summary: z.string().trim().min(1),
    questions: z.array(z.string().trim().min(1)).default([]),
    suggestions: z.array(z.string().trim().min(1)).default([]),
    /** go after a discussion that changed the requirement: the complete new requirement. */
    revisedGoal: z.string().optional(),
    /**
     * How big the requirement is (`REQUIREMENT_SIZES`); asked for with go. Optional: a missing
     * size only means the stages that plan by size (`planning: auto`) do not split it.
     */
    size: z.enum(REQUIREMENT_SIZES).optional(),
    /**
     * How hard the requirement is (`DIFFICULTIES`); asked for with go. Optional: without one, the
     * stages with `agent_candidates` take their first usable candidate.
     */
    difficulty: z.enum(DIFFICULTIES).optional(),
    /**
     * The files and directories the Run is expected to change, as repo-relative paths; asked for
     * with go and only taken from a go. Runs of the same repo whose paths overlap do not work at
     * once, so they do not conflict at the merge. Optional: without them the Run is scheduled as
     * before. Taken as written here and cleaned up by `normalizeTouches` (src/config/flow.ts),
     * which drops what names nothing inside the repo and cuts off a long list: a transform would
     * keep `z.toJSONSchema` from writing the CLI schema, and a limit would fail the whole report
     * over a few paths too many.
     */
    touches: z.array(z.string()).optional(),
  })
  .superRefine((report, ctx) => {
    if (report.verdict === 'ask' && report.questions.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['questions'],
        message: t({
          zh: 'verdict 为 ask 时要在 questions 里列出疑问或顾虑',
          en: 'with verdict ask, list the questions or concerns in questions',
        }),
      });
    }
  });
export type AssessReport = z.infer<typeof AssessReportSchema>;

/** Most tasks a plan may split a stage into: more steps cost more than they save. */
export const MAX_PLAN_TASKS = 8;

export const PlannedTaskSchema = z.object({
  title: z.string().trim().min(1),
  instructions: z.string().trim().min(1),
});
export type PlannedTask = z.infer<typeof PlannedTaskSchema>;

/**
 * A stage with `planning: llm`: the ordered tasks a read-only agent split the stage into. Each one
 * is executed, checked and committed on its own, in this order.
 */
export const PlanReportSchema = z.object({
  tasks: z.array(PlannedTaskSchema).min(1).max(MAX_PLAN_TASKS),
});
export type PlanReport = z.infer<typeof PlanReportSchema>;

/** What an acceptance agent found for one criterion; `skipped` when it could not check it. */
export const ACCEPTANCE_RESULTS = ['pass', 'fail', 'skipped'] as const;
export type AcceptanceResult = (typeof ACCEPTANCE_RESULTS)[number];

export const AcceptanceCheckSchema = z.object({
  criterion: z.string().trim().min(1),
  result: z.enum(ACCEPTANCE_RESULTS),
  /** What the agent did and what it saw; for a skipped criterion, why it could not check it. */
  evidence: z.string().trim().min(1),
});
export type AcceptanceCheck = z.infer<typeof AcceptanceCheckSchema>;

/**
 * An acceptance stage: an agent checks the goal's acceptance criteria one by one against the
 * running product, with evidence. The verdict has to agree with the checks: fail exactly when a
 * check failed. A pass with a failed check would merge what the agent saw broken, and a fail
 * without one would send coding back with nothing to fix; either way the output is reworked.
 */
export const AcceptanceReportSchema = z
  .object({
    verdict: z.enum(['pass', 'fail']),
    checks: z.array(AcceptanceCheckSchema).min(1),
    summary: z.string().trim().min(1),
  })
  .superRefine((report, ctx) => {
    const failed = report.checks.some((c) => c.result === 'fail');
    if (report.verdict === 'pass' && failed) {
      ctx.addIssue({
        code: 'custom',
        path: ['verdict'],
        message: t({
          zh: '有 result 为 fail 的条目时 verdict 要为 fail',
          en: 'with a check whose result is fail, verdict must be fail',
        }),
      });
    }
    if (report.verdict === 'fail' && !failed) {
      ctx.addIssue({
        code: 'custom',
        path: ['checks'],
        message: t({
          zh: 'verdict 为 fail 时要在 checks 里写明哪些条目没通过（result 为 fail）和证据',
          en: 'with verdict fail, say in checks which criteria failed (result fail) and the evidence',
        }),
      });
    }
  });
export type AcceptanceReport = z.infer<typeof AcceptanceReportSchema>;

/**
 * JSON Schema for `claude --json-schema`. The `$schema` (draft 2020-12) marker zod adds is
 * rejected by Claude Code ("no schema with key or ref"), so it is removed.
 */
function toCliJsonSchema(schema: z.ZodType): object {
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  return rest;
}

export const TASK_REPORT_JSON_SCHEMA = toCliJsonSchema(TaskReportSchema);
export const REVIEW_REPORT_JSON_SCHEMA = toCliJsonSchema(ReviewReportSchema);
export const ASSESS_REPORT_JSON_SCHEMA = toCliJsonSchema(AssessReportSchema);
export const PLAN_REPORT_JSON_SCHEMA = toCliJsonSchema(PlanReportSchema);
export const ACCEPTANCE_REPORT_JSON_SCHEMA = toCliJsonSchema(AcceptanceReportSchema);

/**
 * The string values a JSON Schema (an output format above) fixes anywhere in it, by `enum` or
 * `const`: the words of the protocol, such as a verdict's `pass` and a status's `done`.
 */
export function schemaEnumValues(schema: unknown): Set<string> {
  const values = new Set<string>();
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (node === null || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if (key === 'enum' && Array.isArray(value)) {
        for (const item of value) if (typeof item === 'string') values.add(item);
      } else if (key === 'const' && typeof value === 'string') {
        values.add(value);
      } else {
        walk(value);
      }
    }
  };
  walk(schema);
  return values;
}

/**
 * Find the structured result: the CLI's own structured output if any, otherwise the last
 * ```json fenced block in the final message, otherwise the whole message as JSON.
 */
export function extractStructured(structured: unknown, finalMessage: string): unknown {
  if (structured !== undefined && structured !== null) return structured;
  const blocks = [...finalMessage.matchAll(/```json\s*\n([\s\S]*?)```/g)];
  const candidates = blocks.map((m) => m[1] ?? '').reverse();
  candidates.push(finalMessage);
  for (const text of candidates) {
    try {
      return JSON.parse(text.trim());
    } catch {
      // try the next candidate
    }
  }
  return undefined;
}

export type ParsedReport<T> = { ok: true; value: T } | { ok: false; error: string };

export function parseReport<T>(
  schema: z.ZodType<T>,
  structured: unknown,
  finalMessage: string,
): ParsedReport<T> {
  const raw = extractStructured(structured, finalMessage);
  if (raw === undefined) {
    return {
      ok: false,
      error: t({
        zh: '没有找到约定格式的 JSON 结果',
        en: 'No JSON result in the agreed format was found',
      }),
    };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join('.')}: ${i.message}`)
      .join(t({ zh: '；', en: '; ' }));
    return {
      ok: false,
      error: t({
        zh: `JSON 结果不符合约定：${issues}`,
        en: `The JSON result does not match the agreed format: ${issues}`,
      }),
    };
  }
  return { ok: true, value: parsed.data };
}

/** The feedback for a result that could not be parsed (`parseReport`'s error). */
export function formatFeedback(error: string): string {
  return t({
    zh: `${error}。请按「输出格式」的要求，在最后一条回复中给出 JSON 结果。`,
    en: `${error}. Give the JSON result in your last reply, as "Output format" asks.`,
  });
}

/** Why an agent task's result is not acceptable. */
export type ResultProblemKind = 'format' | 'incomplete' | 'denied';

/**
 * The feedback for denied operations: a head line, then one operation per line. Written by
 * resultProblem and read back by deniedOperations, so the format is only defined here. Read back
 * in every language: the stored feedback keeps the language it was written in.
 */
const DENIED_HEAD: Record<Lang, string> = {
  zh: '以下操作被拒绝，任务可能没有完成，请换一种方式完成：',
  en: 'The following operations were denied, so the task may not be complete; complete it another way:',
};
const DENIED_ITEM = '- ';

/** One denied operation on one line: a Bash command may span several. */
const deniedLine = (operation: string) => `${DENIED_ITEM}${operation.replace(/\s+/g, ' ').trim()}`;

/**
 * The denied operations listed in resultProblem's feedback (as stored in the detail of a failed
 * "result" check), whitespace collapsed; empty for any other text.
 */
export function deniedOperations(detail: string): string[] {
  const [head, ...items] = detail.split('\n');
  if (!LANGUAGES.some((l) => DENIED_HEAD[l] === head)) return [];
  return items
    .filter((line) => line.startsWith(DENIED_ITEM))
    .map((line) => line.slice(DENIED_ITEM.length));
}

/**
 * What is wrong with an agent task's result, with the feedback for the agent; null when the
 * result is acceptable. Shared by the engine and the scout's Run digest, so both agree.
 */
export function resultProblem(
  report: ParsedReport<TaskReport>,
  permissionDenials: string[],
): { kind: ResultProblemKind; message: string } | null {
  if (!report.ok) {
    return {
      kind: 'format',
      message: formatFeedback(report.error),
    };
  }
  if (report.value.status === 'incomplete') {
    return {
      kind: 'incomplete',
      message: t({
        zh: `你报告任务没有完成：${report.value.summary}\n请继续完成任务。`,
        en: `You reported the task as not complete: ${report.value.summary}\nPlease continue and complete it.`,
      }),
    };
  }
  if (permissionDenials.length > 0) {
    return {
      kind: 'denied',
      message: [t(DENIED_HEAD), ...permissionDenials.map(deniedLine)].join('\n'),
    };
  }
  return null;
}

/** A stage's plan as people read it: each step's title, then what it does. */
export function formatPlan(report: PlanReport): string {
  return report.tasks
    .map((task, i) => `${i + 1}. ${task.title}\n\n${task.instructions.trim()}`)
    .join('\n\n');
}

export function formatReviewIssues(report: ReviewReport): string {
  const lines = report.issues.map((issue, i) => {
    const level =
      issue.severity === 'must'
        ? t({ zh: '必须修改', en: 'Must fix' })
        : t({ zh: '建议', en: 'Suggestion' });
    const where = issue.file ? t({ zh: `（${issue.file}）`, en: ` (${issue.file})` }) : '';
    return `${i + 1}. [${level}]${where} ${issue.description}`;
  });
  const head = t({ zh: `评审结论：${report.summary}`, en: `Review: ${report.summary}` });
  return [head, ...lines].join('\n');
}

function acceptanceResultLabel(result: AcceptanceResult): string {
  switch (result) {
    case 'pass':
      return t({ zh: '通过', en: 'Passed' });
    case 'fail':
      return t({ zh: '没通过', en: 'Failed' });
    case 'skipped':
      return t({ zh: '没有核对', en: 'Not checked' });
  }
}

/**
 * One check as a numbered item: the criterion, then the evidence below it, indented so that
 * evidence over several lines (a command's output, say) stays inside the item.
 */
function acceptanceItem(check: AcceptanceCheck, n: number, label?: string): string {
  const [first = '', ...more] = check.evidence.trim().split('\n');
  const evidence = [
    t({ zh: `证据：${first}`, en: `Evidence: ${first}` }),
    ...more.map((line) => line.trimEnd()),
  ]
    .map((line) => (line ? `   ${line}` : line))
    .join('\n');
  const tag = label ? `[${label}] ` : '';
  return `${n}. ${tag}${check.criterion}\n${evidence}`;
}

/** An acceptance stage's whole result as people read it: the verdict, then every check. */
export function formatAcceptanceReport(report: AcceptanceReport): string {
  const verdict =
    report.verdict === 'pass'
      ? t({ zh: '验收结论：通过', en: 'Acceptance: passed' })
      : t({ zh: '验收结论：没有通过', en: 'Acceptance: failed' });
  const items = report.checks.map((check, i) =>
    acceptanceItem(check, i + 1, acceptanceResultLabel(check.result)),
  );
  return `${verdict}\n${report.summary.trim()}\n\n${items.join('\n\n')}`;
}

/**
 * The feedback a failed acceptance sends back to the stage it rolls back to: the summary, then
 * only the criteria that failed, each with its evidence, so that the coding agent knows what to fix
 * and how it was seen to fail.
 */
export function formatAcceptanceFailures(report: AcceptanceReport): string {
  const failed = report.checks.filter((c) => c.result === 'fail');
  const head = t({
    zh: `验收结论：${report.summary.trim()}`,
    en: `Acceptance: ${report.summary.trim()}`,
  });
  if (failed.length === 0) return head;
  const intro = t({
    zh: '以下验收条目没有通过：',
    en: failed.length === 1 ? 'This criterion failed:' : 'These criteria failed:',
  });
  const items = failed.map((check, i) => acceptanceItem(check, i + 1));
  return `${head}\n\n${intro}\n\n${items.join('\n\n')}`;
}
