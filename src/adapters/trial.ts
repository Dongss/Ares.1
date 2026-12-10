// Trial runs of an agent from the dashboard: its CLI, through its adapter, given a tiny task in an
// empty directory under the system's temporary directory, to tell whether the agent can be used
// on this machine now, before a Run spends more on it. A CLI found on this machine may still not
// be logged in, out of quota, or kept from its API by the network; the trial tells which
// (`trialFailureKind`) for a few cents. Like a scout's, the CLI gets the environment agents get
// (`prepareAgentEnv`: no code host credentials) and none of any repo's variables or files;
// the directory is deleted whatever comes of it. One agent tries once at a time; different agents
// try at once. Each trial is recorded as a global `agent.trialed` event, which also holds its cost.

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentTrialResult, CliInfo } from '../api/types.js';
import { AGENT_TRIAL_TIMEOUT_MS, hostTokenEnvNames } from '../config/flow.js';
import type { HomePaths, LoadedConfig } from '../config/load.js';
import { allRepoSecretValues } from '../config/repo-env.js';
import type { AgentConfig } from '../config/schema.js';
import { estimateCost } from '../engine/engine.js';
import { redactForGitHub } from '../github/redact.js';
import { join as joinList, t } from '../i18n.js';
import { ConflictError, NotFoundError, type Store } from '../store/store.js';
import { errorMessage } from '../util.js';
import { prepareAgentEnv } from './process.js';
import { trialFailureKind } from './rate-limit.js';
import type { AgentAdapter, AgentExecution, AgentResult } from './types.js';

/** The longest `message` of a trial, in characters; a longer one is cut, marked with "…". */
export const AGENT_TRIAL_MESSAGE_MAX = 500;

/** The prefix of a trial's temporary directory, under the temporary directory root. */
export const AGENT_TRIAL_DIR_PREFIX = 'ares1-agent-trial-';

export interface AgentTrialsDeps {
  store: Store;
  paths: HomePaths;
  config: () => LoadedConfig;
  /** The adapters, by the CLI they start (agents.yaml's `cli`). */
  adapters: ReadonlyMap<string, AgentAdapter>;
  /** What the check of the CLIs on this machine found (`CliChecks.list`). */
  clis: () => readonly CliInfo[];
  /** The clock trials are timed by, in epoch milliseconds; default `Date.now`. */
  now?: () => number;
  /** Where the trials' temporary directories are made; default the system's (`os.tmpdir()`). */
  tmpRoot?: string;
}

/** A trial under way. */
interface Trial {
  /** Its CLI, once started; stopped when the Master stops. */
  exec?: AgentExecution;
  /** Settles once it is over and its directory is deleted. */
  done?: Promise<AgentTrialResult>;
}

/** The trials of the agents in agents.yaml. */
export class AgentTrials {
  /** The trials under way, by agent id. */
  private readonly running = new Map<string, Trial>();
  /** Aborted when the Master stops: no trial starts any more, and those under way are stopped. */
  private readonly stopped = new AbortController();

  constructor(private readonly deps: AgentTrialsDeps) {}

  /**
   * Tries the agent with id `agentId` once, and resolves with how it went, once its temporary
   * directory is deleted. Rejects with NotFoundError when agents.yaml has no such agent, and with
   * ConflictError when it is disabled or invalid, its CLI has no adapter, it is being tried
   * already, or the Master is stopping; all of these are told before anything starts.
   *
   * When the check of the CLIs found its executable missing, or not executable, nothing is
   * started: the result is `not_installed`, at no cost. Otherwise its adapter starts it in an
   * empty directory made under the temporary directory root (`ares1-agent-trial-*`), its raw
   * output written beside it and its TMPDIR a directory beside it too (so that what the CLI
   * leaves there is deleted with the rest), with the environment agents get and no repo's
   * variables, asking it only to answer `{"ok": true}`, as the agent's model, effort and args
   * say: read-only where the CLI can be (`supportsReadOnly`), and `safe` permission in any case,
   * for at most
   * `AGENT_TRIAL_TIMEOUT_MS` rather than the agent's `timeout_minutes`. It is `ok` when the CLI
   * finished its turn; otherwise `kind` says why (`trialFailureKind`), and `message` what the CLI
   * said, through `redactForGitHub` with every registered repo's secret values, then cut to
   * `AGENT_TRIAL_MESSAGE_MAX`. Its cost is what the CLI reported, else estimated from the agent's
   * `price`, else unknown (left out); an executable found missing at spawn started nothing, so it
   * is `not_installed` at no cost and with no model, as when the check found it missing. Each
   * trial is recorded as a global `agent.trialed` event.
   */
  async run(agentId: string): Promise<AgentTrialResult> {
    // Told and taken before the first await, so that two requests at once never both start.
    const { agent, adapter } = this.trialAgent(agentId);
    if (this.stopped.signal.aborted) {
      throw new ConflictError(
        t({
          zh: 'Master 正在停止，不能试跑 Agent',
          en: 'The Master is stopping; no agent can be tried',
        }),
      );
    }
    if (this.running.has(agentId)) {
      throw new ConflictError(
        t({
          zh: `Agent ${agentId} 正在试跑，等这次跑完再试`,
          en: `Agent ${agentId} is being tried now; try again once this trial is over`,
        }),
      );
    }
    const trial: Trial = {};
    this.running.set(agentId, trial);
    trial.done = this.execute(agent, adapter, trial).finally(() => {
      this.running.delete(agentId);
    });
    return trial.done;
  }

  /**
   * Refuses new trials, stops the CLIs of those under way, and waits until each is over and its
   * directory deleted; those stopped end as `failed`, saying the Master stopped them. Never
   * rejects.
   */
  async stop(): Promise<void> {
    this.stopped.abort();
    const trials = [...this.running.values()];
    await Promise.allSettled(
      trials.flatMap((trial) => [(async () => trial.exec?.stop())(), trial.done]),
    );
  }

  /** The agent with id `agentId` and its adapter, when it can be tried; throws otherwise. */
  private trialAgent(agentId: string): { agent: AgentConfig; adapter: AgentAdapter } {
    const entry = this.deps.config().agentEntries.find((e) => e.id === agentId);
    if (!entry) {
      throw new NotFoundError(
        t({ zh: `agents.yaml 里没有 Agent ${agentId}`, en: `agents.yaml has no agent ${agentId}` }),
      );
    }
    if (entry.state === 'disabled') {
      throw new ConflictError(
        t({
          zh: `Agent ${agentId} 已停用，启用后才能试跑`,
          en: `Agent ${agentId} is disabled; enable it to try it`,
        }),
      );
    }
    if (entry.state === 'invalid' || !entry.config) {
      const problems = joinList(entry.errors);
      throw new ConflictError(
        t({
          zh: `Agent ${agentId} 的配置有错误，改好后才能试跑${problems ? `：${problems}` : ''}`,
          en: `Agent ${agentId} has configuration errors; fix them to try it${problems ? `: ${problems}` : ''}`,
        }),
      );
    }
    const agent = entry.config;
    const adapter = this.deps.adapters.get(agent.cli);
    if (!adapter) {
      throw new ConflictError(
        t({
          zh: `Master 没有 CLI ${agent.cli} 的适配器，不能试跑 Agent ${agentId}`,
          en: `The Master has no adapter for the CLI ${agent.cli}; agent ${agentId} cannot be tried`,
        }),
      );
    }
    return { agent, adapter };
  }

  private async execute(
    agent: AgentConfig,
    adapter: AgentAdapter,
    trial: Trial,
  ): Promise<AgentTrialResult> {
    const now = this.deps.now ?? Date.now;
    const started = now();
    const missing = missingCli(this.deps.clis(), agent.cli, adapter);
    if (missing !== undefined) {
      return this.record(agent, {
        ok: false,
        durationMs: now() - started,
        costUsd: 0,
        kind: 'not_installed',
        message: this.message(missing),
      });
    }
    let dir: string | undefined;
    try {
      dir = mkdtempSync(join(this.deps.tmpRoot ?? tmpdir(), AGENT_TRIAL_DIR_PREFIX));
      // Empty, with the raw output beside it rather than in it.
      const workdir = join(dir, 'work');
      mkdirSync(workdir);
      // The CLI's TMPDIR: what it leaves there goes with the trial's directory.
      const tmp = join(dir, 'tmp');
      mkdirSync(tmp);
      let model = agent.model;
      const exec = adapter.start({
        workdir,
        prompt: trialPrompt(),
        model: agent.model,
        effort: agent.effort,
        permission: 'safe',
        ...(adapter.supportsReadOnly ? { readOnly: true } : {}),
        outputSchema: TRIAL_OUTPUT_SCHEMA,
        timeoutMs: AGENT_TRIAL_TIMEOUT_MS,
        extraArgs: agent.args,
        // No repo's variables and no binDir: the trial is no repo's.
        env: prepareAgentEnv(
          this.deps.paths.agentGhConfigDir,
          {},
          { tmpDir: tmp, dropEnv: hostTokenEnvNames(this.deps.config().master) },
        ),
        logPath: join(dir, 'agent.jsonl'),
        onEvent: (event) => {
          if (event.type === 'model') model = event.model;
        },
      });
      trial.exec = exec;
      const result = await exec.result;
      const durationMs = now() - started;
      // Its executable missing at spawn, nothing was started: no model, at no cost, as when the
      // check found it missing beforehand.
      const costUsd = result.notInstalled
        ? 0
        : (result.costUsd ?? estimateCost(agent, result.usage));
      const base = {
        durationMs,
        ...(costUsd !== undefined ? { costUsd } : {}),
        ...(result.notInstalled ? {} : { model }),
      };
      if (result.status === 'completed') return this.record(agent, { ok: true, ...base });
      if (this.stopped.signal.aborted) {
        return this.record(agent, {
          ok: false,
          ...base,
          kind: 'failed',
          message: t({
            zh: 'Master 停止了，试跑被中止',
            en: 'The Master stopped, which ended the trial',
          }),
        });
      }
      return this.record(agent, {
        ok: false,
        ...base,
        kind: trialFailureKind(result) ?? 'failed',
        message: this.message(failureText(result)),
      });
    } catch (err) {
      // The directory could not be made, or the adapter could not start the CLI or read its end.
      return this.record(agent, {
        ok: false,
        durationMs: now() - started,
        kind: 'failed',
        message: this.message(errorMessage(err)),
      });
    } finally {
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    }
  }

  /** Records `result` as an `agent.trialed` event, and returns it. */
  private record(agent: AgentConfig, result: AgentTrialResult): AgentTrialResult {
    this.deps.store.event(null, 'agent.trialed', {
      agent: agent.id,
      ok: result.ok,
      kind: result.kind ?? null,
      costUsd: result.costUsd ?? null,
      durationMs: result.durationMs,
    });
    return result;
  }

  /**
   * `text` as a trial's message: the home directory as `~` and the secret values of every
   * registered repo masked (none of them went to the CLI, but its account or a proxy might echo
   * one), then cut short.
   */
  private message(text: string): string {
    const { paths, store } = this.deps;
    const secrets = allRepoSecretValues(
      paths,
      store.listRepos().map((repo) => repo.id),
    );
    return cutMessage(redactForGitHub(text.trim(), undefined, secrets));
  }
}

/** What the trial asks the CLI to answer with: `{"ok": true}`. */
const TRIAL_OUTPUT_SCHEMA = {
  type: 'object',
  properties: { ok: { type: 'boolean' } },
  required: ['ok'],
  additionalProperties: false,
};

/** The trial's prompt, in the Master's language. */
function trialPrompt(): string {
  return t({
    zh: '这是一次试跑，只为确认你现在能正常工作。不要读写任何文件，也不要执行任何命令。只用这个 JSON 回答，不要别的内容：{"ok": true}',
    en: 'This is a trial run, only to confirm that you can work right now. Do not read or write any files, and do not run any commands. Answer with this JSON only, nothing else: {"ok": true}',
  });
}

/**
 * What the check of the CLIs found wrong with `cli`'s executable, as a sentence; undefined when
 * it found the executable, has not checked yet, or checks none (an adapter with no `bin`).
 */
function missingCli(
  clis: readonly CliInfo[],
  cli: string,
  adapter: AgentAdapter,
): string | undefined {
  const info = clis.find((c) => c.cli === cli);
  if (info?.found !== false) return undefined;
  const bin = info.bin ?? adapter.bin ?? cli;
  if (info.problem === 'not_executable') {
    const path = info.path ?? bin;
    return t({
      zh: `找到了 CLI ${cli} 的可执行文件 ${path}，但它不能执行`,
      en: `The executable of the CLI ${cli} was found at ${path}, but it cannot be executed`,
    });
  }
  return t({
    zh: `在本机找不到 CLI ${cli} 的可执行文件 ${bin}`,
    en: `The executable ${bin} of the CLI ${cli} is not on this machine`,
  });
}

/** What a failed trial's CLI said: its error, else its final message, else how it ended. */
function failureText(result: AgentResult): string {
  const said = result.error?.trim() || result.finalMessage.trim();
  if (said) return said;
  if (result.status === 'timeout') {
    const minutes = AGENT_TRIAL_TIMEOUT_MS / 60_000;
    return t({
      zh: `${minutes} 分钟内没有答完`,
      en: `No answer within ${minutes} minutes`,
    });
  }
  return t({
    zh: `CLI 没有正常结束（${result.status}，退出码 ${result.exitCode ?? '无'}），也没有说原因`,
    en: `The CLI did not end normally (${result.status}, exit code ${result.exitCode ?? 'none'}) and said nothing of why`,
  });
}

/** `text` cut to `AGENT_TRIAL_MESSAGE_MAX` characters, marked with "…" when it was. */
function cutMessage(text: string): string {
  if (text.length <= AGENT_TRIAL_MESSAGE_MAX) return text;
  let end = AGENT_TRIAL_MESSAGE_MAX;
  // Not between the two halves of a character outside the BMP (an emoji, say).
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}
