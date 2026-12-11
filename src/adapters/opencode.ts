import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLI_TRAITS } from '../config/clis.js';
import { t } from '../i18n.js';
import { type ProcessOutcome, type RunningProcess, runProcess } from './process.js';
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
 * OpenCode adapter (command line checked against `opencode run --help` of OpenCode 2.1.2, and its
 * behavior against runs of that version):
 *   opencode run --standalone --format json --model <provider/model[#variant]>
 *     [--session <session id> --fork] [<args>]
 * and, once that exited with a session, to read what the session used:
 *   opencode api --standalone session.get --param sessionID=<session id>
 * The prompt is sent on stdin, which the CLI reads when it is not a terminal. The workdir is the
 * process's cwd, and its PWD too: OpenCode takes its directory from PWD before its cwd.
 * - --standalone: a private server started with this process's environment, in its process group.
 *   Without it the CLI hands the run to the background service the user may have running, which
 *   has an environment of its own: none of the settings below would reach it.
 * - Permissions go in a config passed in OPENCODE_CONFIG_CONTENT (`openCodeConfig`); nothing is
 *   written in the workdir. "full": every tool allowed. "safe": every tool denied but reading,
 *   searching and editing, so no shell, no subagent and no code mode. Read-only: reading and
 *   searching only. OpenCode leaves a denied tool out of what the model is offered, so these hold:
 *   `supportsReadOnly` is true and "safe" is strict. "safe" and read-only also switch formatters
 *   and language servers off, which run programs of the repo.
 * - A path outside the workdir takes the `external_directory` permission besides the tool's own:
 *   "full" has it everywhere; "safe" and read-only only below the directories in `addDirs`.
 * - Nothing else loosens them: OPENCODE_CONFIG_DIR is an empty directory of this execution (under
 *   the Run's TMPDIR), so the user's own config directory (~/.config/opencode: providers,
 *   permissions, plugins, MCP servers) is not read, nor is a config file named in OPENCODE_CONFIG;
 *   the repo's opencode.json and .opencode directory are not read (OPENCODE_DISABLE_PROJECT_CONFIG),
 *   nor is Claude Code's ~/.claude (OPENCODE_DISABLE_CLAUDE_CODE). Leaving the repo's config out
 *   leaves its AGENTS.md out too, so the config names it (else CLAUDE.md) as instructions. The
 *   logins `opencode auth login` keeps in its data directory, and the providers' API keys in the
 *   environment, still apply.
 * - Effort: the model's variant, written in the model (provider/model#variant); no other setting.
 * - Sessions are kept in OpenCode's database. A rework resumes the session as a fork of it, which
 *   has its history but counts only its own tokens and cost. A read-only run is never resumed and
 *   keeps no session: its database is a file of this execution, removed with it.
 * - Version 2.1.2 often leaves the last step's step_finish (its tokens and cost) out of the
 *   stream, and reports the model in none of its events; the session's totals and model, read
 *   after the run, fill them in (`OpenCodeJsonParser.readSession`).
 * - OpenCode retries a rate limit and a lost connection by itself (up to 10 times, waiting what
 *   the provider says, at most 15 minutes) before it reports the error.
 * OpenCode reports the cost of each step, from the prices it knows of the model.
 */
export class OpenCodeAdapter implements AgentAdapter {
  readonly cli = 'opencode';
  readonly supportsReadOnly = CLI_TRAITS.opencode.readOnly;
  readonly extraDirs = CLI_TRAITS.opencode.extraDirs;

  constructor(readonly bin: string = CLI_TRAITS.opencode.bin) {}

  buildArgs(input: StartInput): string[] {
    const args = ['run', '--standalone', '--format', 'json', '--model', input.model];
    const resume = input.readOnly ? undefined : input.resumeSessionId;
    if (resume) args.push('--session', resume, '--fork');
    // No effort, whatever the input says: it is the variant in the model.
    args.push(...input.extraArgs);
    return args;
  }

  start(input: StartInput): AgentExecution {
    const dir = mkdtempSync(join(input.env.TMPDIR || tmpdir(), 'ares1-opencode-'));
    const env = openCodeEnv(input, dir);
    const parser = new OpenCodeJsonParser(input.onEvent);
    const resumed = input.readOnly ? undefined : input.resumeSessionId;
    /** Both commands log where the run logs, and their stderr goes to the live view. */
    const common = {
      bin: this.bin,
      cwd: input.workdir,
      env,
      logPath: input.logPath,
      secrets: input.secrets,
      onStderr: (text: string) => input.onEvent?.({ type: 'stderr', text }),
    };
    const proc = runProcess({
      ...common,
      args: this.buildArgs(input),
      stdin: input.prompt,
      timeoutMs: input.timeoutMs,
      onStdoutLine: (line) => parser.feed(line),
    });
    let lookup: RunningProcess | undefined;
    let stopping = false;

    const result = (async (): Promise<AgentResult> => {
      try {
        const outcome = await proc.done;
        const sessionId = parser.sessionId;
        if (outcome.ended === 'exit' && sessionId && !stopping) {
          // Whatever it fails of, the steps the stream had stand.
          lookup = runProcess({
            ...common,
            args: sessionGetArgs(sessionId),
            timeoutMs: SESSION_LOOKUP_TIMEOUT_MS,
            onStdoutLine: (line) => parser.readSession(line),
          });
          await lookup.done;
        }
        return this.finish(parser, outcome, resumed, stopping);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    })();

    return {
      pid: proc.pid,
      command: proc.command,
      result,
      stop: async () => {
        stopping = true;
        await proc.stop();
        await lookup?.stop();
        await result.catch(() => {});
      },
    };
  }

  private finish(
    parser: OpenCodeJsonParser,
    outcome: ProcessOutcome,
    resumed: string | undefined,
    /** Whether it was asked to stop: maybe after the run had ended, while reading the session. */
    stopping: boolean,
  ): AgentResult {
    const parsed = parser.toResult(outcome.exitCode);
    if (!parsed.sessionId && resumed) parsed.sessionId = resumed;
    // Stopped once the run had ended on its own (while its session was read, say): stopped all
    // the same, as whoever stopped it expects.
    const how = stopping && outcome.ended === 'exit' ? 'stopped' : outcome.ended;
    // Not started, stopped or timed out: a limit or a network error the CLI reported on the way
    // is not why it ended.
    const { errorKind: _kind, retryAt: _at, ...ended } = parsed;
    const base = how === 'exit' ? parsed : ended;
    if (how === 'spawn_error') {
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
    if (how === 'stopped') {
      const { error: _error, ...stopped } = base;
      return { ...stopped, status: 'stopped' };
    }
    if (how === 'timeout') {
      return { ...base, status: 'timeout', error: t({ zh: '执行超时', en: 'Timed out' }) };
    }
    if (base.status === 'failed' && !base.error) {
      // No error event: e.g. a bad argument, the reason on stderr.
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
  }
}

/** How long reading a session's totals after a run may take. */
const SESSION_LOOKUP_TIMEOUT_MS = 30_000;

/** The command line that reads a session (`opencode api`): its model, tokens and cost. */
export function sessionGetArgs(sessionId: string): string[] {
  return ['api', '--standalone', 'session.get', '--param', `sessionID=${sessionId}`];
}

/** The tools reading and searching take: the only ones a read-only run has. */
const READ_TOOLS = ['read', 'glob', 'grep'] as const;
/** The tools editing takes, whichever of them the model is offered. */
const EDIT_TOOLS = ['edit', 'write', 'patch'] as const;

type PermissionAction = 'allow' | 'deny';

/** OpenCode's permissions by what the agent may do; the last rule that matches a tool wins. */
const PERMISSIONS: Record<'full' | 'safe' | 'readOnly', Record<string, PermissionAction>> = {
  full: { '*': 'allow' },
  safe: {
    '*': 'deny',
    ...Object.fromEntries([...READ_TOOLS, ...EDIT_TOOLS].map((tool) => [tool, 'allow' as const])),
  },
  readOnly: {
    '*': 'deny',
    ...Object.fromEntries(READ_TOOLS.map((tool) => [tool, 'allow' as const])),
  },
};

/** The OpenCode config an execution runs with: what it passes in OPENCODE_CONFIG_CONTENT. */
export interface OpenCodeConfig {
  /** The repo's own instructions, which leaving its config out would leave out. */
  instructions?: string[];
  autoupdate: false;
  share: 'disabled';
  /** No snapshots of the workdir in OpenCode's data directory: the Master commits the work. */
  snapshot: false;
  /** With "safe" and read-only: no formatter and no language server, which run programs. */
  formatter?: false;
  lsp?: false;
  /** A tool's action, or its actions by the pattern of what it touches (a path, say). */
  permission: Record<string, PermissionAction | Record<string, PermissionAction>>;
}

/**
 * The config of an execution: its permissions (all for "full"; reading, searching and editing
 * for "safe"; reading and searching for a read-only run), and the repo's AGENTS.md (else its
 * CLAUDE.md) as instructions, by absolute path. A tool that touches a path outside the workdir
 * needs the `external_directory` permission too, which "safe" and read-only runs have only for
 * the directories in `addDirs` (`externalDirectories`).
 */
export function openCodeConfig(
  input: Pick<StartInput, 'workdir' | 'permission' | 'readOnly' | 'addDirs'>,
): OpenCodeConfig {
  const mode = input.readOnly ? 'readOnly' : input.permission;
  const instructions = ['AGENTS.md', 'CLAUDE.md']
    .map((name) => join(input.workdir, name))
    .find((path) => existsSync(path));
  const external = externalDirectories(input.addDirs ?? []);
  return {
    ...(instructions ? { instructions: [instructions] } : {}),
    autoupdate: false,
    share: 'disabled',
    snapshot: false,
    ...(mode === 'full' ? {} : { formatter: false as const, lsp: false as const }),
    permission: external
      ? { ...PERMISSIONS[mode], external_directory: external }
      : PERMISSIONS[mode],
  };
}

/**
 * The `external_directory` rules that let tools touch what is in `dirs`, by each directory's path
 * and, when it differs, its real path, whichever the tool goes by. OpenCode asks the permission
 * for `<the directory touched>/*`, and its `*` matches any path below, slashes included. Undefined
 * without directories, so the config stays as it was. They come after `*` in the config, so they
 * win over its deny: the last rule that matches decides.
 */
function externalDirectories(
  dirs: readonly string[],
): Record<string, PermissionAction> | undefined {
  if (dirs.length === 0) return undefined;
  const paths = dirs.flatMap((dir) => {
    try {
      return [dir, realpathSync(dir)];
    } catch {
      return [dir];
    }
  });
  return Object.fromEntries([...new Set(paths)].map((path) => [join(path, '*'), 'allow' as const]));
}

/**
 * The environment of an execution: the one it is given, with OpenCode's settings over it (see the
 * adapter). `dir` is the execution's own directory, which it removes once done: its empty config
 * directory, and the database of a read-only run.
 */
export function openCodeEnv(input: StartInput, dir: string): Record<string, string | undefined> {
  const configDir = join(dir, 'config');
  mkdirSync(configDir, { recursive: true });
  const env: Record<string, string | undefined> = {
    ...input.env,
    PWD: input.workdir,
    OPENCODE_CONFIG_DIR: configDir,
    OPENCODE_CONFIG_CONTENT: JSON.stringify(openCodeConfig(input)),
    // The first is taken over the second when both are set.
    OPENCODE_CONFIG_PROJECT_DISABLE: '1',
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    OPENCODE_DISABLE_CLAUDE_CODE: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
  };
  delete env.OPENCODE_CONFIG;
  if (input.readOnly) env.OPENCODE_DB = join(dir, 'opencode.db');
  return env;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** A step's or a session's tokens as OpenCode counts them. */
function usageOf(tokens: Record<string, unknown>): AgentUsage {
  const cache = isRecord(tokens.cache) ? tokens.cache : {};
  return {
    // input leaves out the cached tokens; the ones written to the cache are input too.
    inputTokens: count(tokens.input) + count(cache.write),
    // Thinking is billed as output.
    outputTokens: count(tokens.output) + count(tokens.reasoning),
    cachedTokens: count(cache.read),
  };
}

/** The error types of OpenCode's that say what kind of failure it was. */
const RATE_LIMITED_TYPES = new Set([
  'provider.rate-limit',
  'provider.quota',
  'provider.free-limit',
]);
const UNREACHABLE_TYPES = new Set(['provider.transport', 'provider.timeout']);
/** A login error: a human has to act, whatever its text says. */
const AUTH_TYPE = 'provider.auth';

interface OpenCodeError {
  type: string | undefined;
  message: string;
  /** When the error came, in epoch milliseconds, and how long the provider said to wait. */
  at: number;
  retryAfterMs: number | undefined;
}

/**
 * Parses `opencode run --format json` output (one JSON object per line). Event shapes as OpenCode
 * 2.1.2 writes them, each with type, timestamp (epoch milliseconds) and sessionID: step_start
 * (part: messageID; again for each retry of a step), text (part: messageID, text: a whole part of
 * the reply), tool_use (part: id, tool, state with status completed or error, input, output),
 * step_finish (part: messageID, reason, cost in USD, tokens: input without the cached ones,
 * output, reasoning, cache.read, cache.write), and error (error: type, such as
 * provider.rate-limit, provider.quota, provider.free-limit, provider.transport, provider.auth,
 * provider.no-route or unknown, message, and with some retryAfterMs). Then `readSession` takes
 * the session as `opencode api session.get` prints it ({"data": {...}}: id, model with
 * providerID, id and variant, cost, tokens), which has what the stream left out.
 */
export class OpenCodeJsonParser {
  sessionId: string | undefined;
  /** The reply's parts since the last tool call, of the step they came in. */
  private reply: { messageId: string | undefined; texts: string[] } | undefined;
  private lastMessage = '';
  /** Tokens and cost of each step, by its message. */
  private readonly steps = new Map<string, { usage: AgentUsage; costUsd: number | undefined }>();
  /** The session's totals, once read. */
  private session: { usage: AgentUsage; costUsd: number | undefined } | undefined;
  private error: OpenCodeError | undefined;
  /** Tool calls already shown. */
  private readonly shown = new Set<string>();
  private model: string | undefined;

  constructor(
    private readonly onEvent?: (e: AgentEvent) => void,
    private readonly now: () => number = Date.now,
  ) {}

  feed(line: string): void {
    const event = parseLine(line);
    if (!event) return;
    const sid = text(event.sessionID);
    if (sid && sid !== this.sessionId) {
      this.sessionId = sid;
      this.onEvent?.({ type: 'session', sessionId: sid });
    }
    const part = isRecord(event.part) ? event.part : {};
    switch (event.type) {
      case 'text': {
        const reply = text(part.text);
        if (!reply?.trim()) break;
        this.onEvent?.({ type: 'message', text: reply });
        const messageId = text(part.messageID);
        if (this.reply && this.reply.messageId === messageId) this.reply.texts.push(reply);
        else this.reply = { messageId, texts: [reply] };
        this.lastMessage = this.reply.texts.join('\n\n');
        break;
      }
      case 'tool_use': {
        this.reply = undefined;
        const id = text(part.id) ?? text(part.partID);
        if (id && this.shown.has(id)) break;
        if (id) this.shown.add(id);
        const state = isRecord(part.state) ? part.state : {};
        this.onEvent?.({
          type: 'tool',
          name: text(part.tool) ?? '?',
          summary: summarizeToolInput(state.input ?? {}),
        });
        break;
      }
      case 'step_finish': {
        const key = text(part.messageID) ?? text(part.id) ?? String(this.steps.size);
        this.steps.set(key, {
          usage: usageOf(isRecord(part.tokens) ? part.tokens : {}),
          costUsd:
            typeof part.cost === 'number' && Number.isFinite(part.cost) ? part.cost : undefined,
        });
        break;
      }
      case 'error': {
        const error = isRecord(event.error) ? event.error : {};
        const message = text(error.message)?.trim();
        if (!message) break;
        this.error = {
          type: text(error.type),
          message,
          at: typeof event.timestamp === 'number' ? event.timestamp : this.now(),
          retryAfterMs:
            typeof error.retryAfterMs === 'number' && error.retryAfterMs > 0
              ? error.retryAfterMs
              : undefined,
        };
        this.onEvent?.({ type: 'stderr', text: message });
        break;
      }
    }
  }

  /**
   * A line of `opencode api session.get`: the model the session ran with, and its totals, which
   * are what this run used (a resumed session is a fork, which counts only its own). Only the
   * session the stream was of.
   */
  readSession(line: string): void {
    const parsed = parseLine(line);
    const info = parsed && isRecord(parsed.data) ? parsed.data : parsed;
    if (!info || !this.sessionId || text(info.id) !== this.sessionId) return;
    if (isRecord(info.model)) {
      const provider = text(info.model.providerID);
      const id = text(info.model.id);
      const variant = text(info.model.variant);
      if (provider && id) {
        this.reportModel(
          `${provider}/${id}${variant && variant !== 'default' ? `#${variant}` : ''}`,
        );
      }
    }
    if (isRecord(info.tokens)) {
      this.session = {
        usage: usageOf(info.tokens),
        costUsd:
          typeof info.cost === 'number' && Number.isFinite(info.cost) ? info.cost : undefined,
      };
    }
  }

  private reportModel(model: string): void {
    if (model === this.model) return;
    this.model = model;
    this.onEvent?.({ type: 'model', model });
  }

  /** Tokens and cost: the session's when read, else the steps' that came. */
  private totals(): { usage: AgentUsage; costUsd: number | undefined } {
    if (this.session) return this.session;
    const usage = { ...EMPTY_USAGE };
    let costUsd: number | undefined;
    for (const step of this.steps.values()) {
      usage.inputTokens += step.usage.inputTokens;
      usage.outputTokens += step.usage.outputTokens;
      usage.cachedTokens += step.usage.cachedTokens;
      if (step.costUsd !== undefined) costUsd = (costUsd ?? 0) + step.costUsd;
    }
    return { usage, costUsd };
  }

  toResult(exitCode: number | null): AgentResult {
    // The CLI's own error, never the agent's replies: they may well talk about rate limits.
    const error = this.error;
    const failed = exitCode !== 0 || error !== undefined;
    const { usage, costUsd } = this.totals();
    return {
      status: failed ? 'failed' : 'completed',
      sessionId: this.sessionId,
      // No structured result: the Master reads the JSON report from the final message.
      finalMessage: this.lastMessage,
      usage,
      ...(costUsd !== undefined ? { costUsd } : {}),
      permissionDenials: [],
      exitCode,
      ...(failed && error ? { error: error.message, ...this.failureKind(error) } : {}),
    };
  }

  /**
   * The kind of an error: by its type when OpenCode's says it (with the wait the provider gave),
   * else by its text.
   */
  private failureKind(error: OpenCodeError): Pick<AgentResult, 'errorKind' | 'retryAt'> {
    if (error.type === AUTH_TYPE) return {};
    if (error.type && RATE_LIMITED_TYPES.has(error.type)) {
      const back = error.retryAfterMs !== undefined ? error.at + error.retryAfterMs : undefined;
      if (back !== undefined && back > this.now()) {
        return { errorKind: 'rate_limited', retryAt: new Date(back).toISOString() };
      }
      const fromText = failureFromText(error.message);
      return {
        errorKind: 'rate_limited',
        ...(fromText.errorKind === 'rate_limited' && fromText.retryAt
          ? { retryAt: fromText.retryAt }
          : {}),
      };
    }
    if (error.type && UNREACHABLE_TYPES.has(error.type)) return { errorKind: 'unreachable' };
    return failureFromText(error.message);
  }
}

/** A line of JSON output as an object; undefined for anything else. */
function parseLine(line: string): Record<string, unknown> | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  try {
    const value: unknown = JSON.parse(trimmed);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}
