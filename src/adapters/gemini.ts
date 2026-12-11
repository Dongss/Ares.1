import { CLI_TRAITS } from '../config/clis.js';
import { t } from '../i18n.js';
import { runProcess } from './process.js';
import { failureFromText } from './rate-limit.js';
import { summarizeToolInput } from './tool-summary.js';
import {
  type AgentAdapter,
  type AgentEvent,
  type AgentExecution,
  type AgentResult,
  type AgentUsage,
  EMPTY_USAGE,
  type StartInput,
} from './types.js';

/**
 * Gemini CLI adapter (command line checked against `gemini --help` of Gemini CLI 0.46.0; the
 * modes and event shapes below as its source has them):
 *   gemini --output-format stream-json --model <m> --approval-mode <yolo|auto_edit> --skip-trust
 *     --extensions none --allowed-mcp-server-names ares1-none [--include-directories <dir> ...]
 *     [--resume <session id>] [<args>]
 * The prompt is sent on stdin: with no -p and stdin not a terminal, the CLI runs without one and
 * takes stdin as the prompt. The workdir is the process's cwd.
 * - Directories outside the workdir (`addDirs`): its tools refuse any path outside the workspace,
 *   so each is added to it with `--include-directories`. The CLI caps them at 5 only in its own
 *   macOS sandbox, which is never switched on here.
 * - "full": yolo, every tool approved, as nobody could approve one. "safe": auto_edit, which
 *   approves file edits only; without a terminal, what would need an approval (shell commands)
 *   is denied. That is not strict: the model may enter plan mode and approve its own plan to leave
 *   it, which switches it to yolo; loading agents.yaml warns about it.
 * - Read-only: none. Plan mode only lets the model read, but without a terminal the CLI lets it
 *   approve its own plan (exit_plan_mode) and then approves every tool, so it is no read-only mode
 *   the CLI enforces: `supportsReadOnly` is false. A read-only run, which the engine never asks of
 *   it, is at least not resumed.
 * - Effort: none; the CLI has no such setting.
 * - --skip-trust: with folder trust switched on, the CLI would refuse a run without a terminal in
 *   a worktree it was never told to trust, or fall back to the approval mode that asks for each
 *   tool.
 * - The user's extensions and MCP servers are left out, as Codex leaves out the user's config:
 *   personal MCP servers and extensions (which may carry credentials, or add tools and hooks)
 *   stay out of agent runs. `--extensions none` turns every extension off; the MCP allowlist names
 *   a server nobody has (the CLI refuses an empty name). The user's own hooks, policies and
 *   settings in ~/.gemini still apply: the CLI has no flag to leave them out. So does the login.
 * - Sessions are kept per project directory, so a rework in the same worktree resumes by id; the
 *   CLI has no flag to keep none.
 * - With an expired Google login, the CLI asks on stdin whether to open a browser: the prompt's
 *   first line answers no, and the run fails ("Authentication cancelled by user" on stderr).
 * Gemini reports tokens but no cost; the Master estimates it from the agent's price, if any.
 */
export class GeminiAdapter implements AgentAdapter {
  readonly cli = 'gemini';
  readonly supportsReadOnly = CLI_TRAITS.gemini.readOnly;
  readonly extraDirs = CLI_TRAITS.gemini.extraDirs;

  constructor(readonly bin: string = CLI_TRAITS.gemini.bin) {}

  buildArgs(input: StartInput): string[] {
    const args = [
      '--output-format',
      'stream-json',
      '--model',
      input.model,
      '--approval-mode',
      input.permission === 'full' ? 'yolo' : 'auto_edit',
      '--skip-trust',
      '--extensions',
      'none',
      '--allowed-mcp-server-names',
      NO_MCP_SERVER,
    ];
    // One option for each. The CLI splits a value at its commas, which a snapshot's own name never
    // has (`relatedSnapshotName`).
    for (const dir of input.addDirs ?? []) args.push('--include-directories', dir);
    const resume = input.readOnly ? undefined : input.resumeSessionId;
    if (resume) args.push('--resume', resume);
    // No effort, whatever the input says: the CLI has none.
    args.push(...input.extraArgs);
    return args;
  }

  start(input: StartInput): AgentExecution {
    const parser = new GeminiStreamParser(input.onEvent);
    const resumed = input.readOnly ? undefined : input.resumeSessionId;
    const proc = runProcess({
      bin: this.bin,
      args: this.buildArgs(input),
      cwd: input.workdir,
      env: input.env,
      stdin: input.prompt,
      timeoutMs: input.timeoutMs,
      logPath: input.logPath,
      secrets: input.secrets,
      onStdoutLine: (line) => parser.feed(line),
      onStderr: (text) => input.onEvent?.({ type: 'stderr', text }),
    });

    const result = proc.done.then((outcome): AgentResult => {
      const parsed = parser.toResult(outcome.exitCode);
      if (!parsed.sessionId && resumed) parsed.sessionId = resumed;
      // Not started, stopped or timed out: a limit or a network error the CLI reported on the way
      // is not why it ended.
      const { errorKind: _kind, retryAt: _at, ...ended } = parsed;
      const base = outcome.ended === 'exit' ? parsed : ended;
      if (outcome.ended === 'spawn_error') {
        return {
          ...base,
          status: 'failed',
          error: t({
            zh: `无法启动 ${this.bin}：${outcome.spawnError}`,
            en: `Cannot start ${this.bin}: ${outcome.spawnError}`,
          }),
          ...(outcome.spawnErrorCode === 'ENOENT' ? { notInstalled: true as const } : {}),
        };
      }
      if (outcome.ended === 'stopped') {
        // An error event on the way (a warning, say) is not why it ended.
        const { error: _error, ...stopped } = base;
        return { ...stopped, status: 'stopped' };
      }
      if (outcome.ended === 'timeout') {
        return { ...base, status: 'timeout', error: t({ zh: '执行超时', en: 'Timed out' }) };
      }
      if (base.status === 'failed' && !base.error) {
        // No result and no error event but warnings: e.g. a bad argument or a failed login, the
        // reason on stderr.
        const stderr = outcome.stderrTail.trim();
        return {
          ...base,
          error:
            stderr ||
            t({
              zh: `进程退出码 ${outcome.exitCode}，没有输出结果`,
              en: `The process exited with code ${outcome.exitCode} and no result`,
            }),
          ...failureFromText(stderr),
        };
      }
      return base;
    });

    return { pid: proc.pid, command: proc.command, result, stop: proc.stop };
  }
}

/**
 * The MCP allowlist's one name: a server nobody has, so that no MCP server is started. The CLI
 * refuses an empty name.
 */
const NO_MCP_SERVER = 'ares1-none';

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/**
 * Parses `gemini --output-format stream-json` output (one JSON object per line). Event shapes as
 * Gemini CLI 0.46.0 writes them: init (session_id, model), message (role user or assistant,
 * content; the assistant's in pieces with delta: true), tool_use (tool_name, tool_id,
 * parameters), tool_result (tool_id, status, output), error (severity: warning, which the run
 * goes on after, or error; message), and result (status success or error, error.message, stats
 * with the tokens: input_tokens, which has the cached ones, cached, input = input_tokens - cached,
 * output_tokens, total_tokens, and the same per model in models).
 */
export class GeminiStreamParser {
  sessionId: string | undefined;
  private model: string | undefined;
  /** The assistant's reply so far, until a tool call or the end. */
  private pending = '';
  private lastMessage = '';
  private usage: AgentUsage | undefined;
  /** The result's status; undefined until it came. */
  private status: string | undefined;
  /** The CLI's own error texts: of the result, and the last error event that is no warning. */
  private failure: string | undefined;
  private lastError: string | undefined;
  /** Tool calls already shown. */
  private readonly shown = new Set<string>();

  constructor(private readonly onEvent?: (e: AgentEvent) => void) {}

  feed(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let event: unknown;
    try {
      event = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!isRecord(event)) return;
    switch (event.type) {
      case 'init': {
        const sid = text(event.session_id);
        if (sid && sid !== this.sessionId) {
          this.sessionId = sid;
          this.onEvent?.({ type: 'session', sessionId: sid });
        }
        const model = text(event.model);
        if (model) this.reportModel(model);
        break;
      }
      case 'message':
        // The user's message is the prompt, as it was sent.
        if (event.role === 'assistant') this.pending += text(event.content) ?? '';
        break;
      case 'tool_use': {
        this.flush();
        const id = text(event.tool_id);
        if (id && this.shown.has(id)) break;
        if (id) this.shown.add(id);
        this.onEvent?.({
          type: 'tool',
          name: text(event.tool_name) ?? '?',
          summary: summarizeToolInput(event.parameters ?? {}),
        });
        break;
      }
      case 'error': {
        const message = text(event.message)?.trim();
        if (!message) break;
        // A warning (a loop detected, say) is shown but is no reason the run failed: the run
        // goes on after it, and what failed it later may be something else altogether.
        if (event.severity !== 'warning') this.lastError = message;
        this.onEvent?.({ type: 'stderr', text: message });
        break;
      }
      case 'result': {
        this.flush();
        this.status = text(event.status) ?? 'error';
        const error = isRecord(event.error) ? text(event.error.message)?.trim() : undefined;
        if (error) this.failure = error;
        if (isRecord(event.stats)) this.readStats(event.stats);
        break;
      }
    }
  }

  /** The reply so far, as one message. */
  private flush(): void {
    const message = this.pending;
    this.pending = '';
    if (!message.trim()) return;
    this.lastMessage = message;
    this.onEvent?.({ type: 'message', text: message });
  }

  private reportModel(model: string): void {
    if (model === this.model) return;
    this.model = model;
    this.onEvent?.({ type: 'model', model });
  }

  private readStats(stats: Record<string, unknown>): void {
    const prompt = count(stats.input_tokens);
    const cached = count(stats.cached);
    const candidates = count(stats.output_tokens);
    // Thinking is billed as output but not counted in output_tokens; total_tokens has it (and the
    // prompts of the API's own tools, which are rare).
    const thoughts = Math.max(0, count(stats.total_tokens) - prompt - candidates);
    this.usage = {
      // input_tokens has the cached ones; here they are counted apart, as elsewhere.
      inputTokens:
        typeof stats.input === 'number' ? count(stats.input) : Math.max(0, prompt - cached),
      outputTokens: candidates + thoughts,
      cachedTokens: cached,
    };
    // The model that did the most of the work: the one behind an alias such as auto, or the one
    // the CLI fell back to. Other models in the list did small side tasks (routing, say).
    let main: string | undefined;
    let most = -1;
    for (const [name, m] of Object.entries(isRecord(stats.models) ? stats.models : {})) {
      const tokens = isRecord(m) ? count(m.total_tokens) : 0;
      if (tokens > most) {
        main = name;
        most = tokens;
      }
    }
    if (main) this.reportModel(main);
  }

  toResult(exitCode: number | null): AgentResult {
    // Cut short in the middle of a reply: what came of it.
    this.flush();
    const failed = this.status !== 'success';
    // The CLI's own error text, the result's first; the agent's replies are never looked at, they
    // may well talk about rate limits or networks. Warnings are not looked at either, nor the
    // errors of a run that succeeded.
    const errorText = failed ? (this.failure ?? this.lastError) : undefined;
    return {
      status: failed ? 'failed' : 'completed',
      sessionId: this.sessionId,
      // No structured result: the Master reads the JSON report from the final message.
      finalMessage: this.lastMessage,
      usage: this.usage ?? { ...EMPTY_USAGE },
      permissionDenials: [],
      exitCode,
      error: errorText,
      ...(failed ? failureFromText(errorText) : {}),
    };
  }
}
