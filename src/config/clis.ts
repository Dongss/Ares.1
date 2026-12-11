// What each agent CLI the Master has a built-in adapter for can do, in one place: the executable
// it starts by default, whether it can run read-only, how it reads directories outside its
// workdir, how it takes an effort, whether it reports its cost and whether `permission: safe` is
// exactly what it does. The adapters, the loading rules of agents.yaml (`effortFieldProblem`,
// `agentSettingWarnings`) and the dashboard's form all read it, so that adding a CLI means adding
// its entry here. Pure logic (src/i18n.ts only), so the dashboard can import it.

import { t } from '../i18n.js';

/**
 * How a CLI takes an agent's effort: `arg` = a command-line argument the adapter passes from the
 * agent's `effort` field; `model` = it is part of the model names (cursor-agent's grok-4.7-high,
 * OpenCode's variant after `#`), so the field would be ignored; `none` = the CLI has no effort at
 * all.
 */
export type EffortWay = 'arg' | 'model' | 'none';

/**
 * How a CLI gets to read directories outside its workdir (`StartInput.addDirs`: the snapshots of
 * related repos): `arg` = its adapter names each on the command line; `config` = its adapter
 * allows them in the config the CLI runs with; `free` = the CLI reads any absolute path as it is,
 * nothing to pass; `none` = it cannot, or nothing makes sure that it can. The prompt gives the
 * paths whatever the CLI.
 */
export type ExtraDirsWay = 'arg' | 'config' | 'free' | 'none';

interface CliTraitsBase {
  /** The executable its adapter starts when config.yaml's `bins` names none. */
  bin: string;
  /** Whether the CLI itself enforces a read-only run (the adapter's `supportsReadOnly`). */
  readOnly: boolean;
  /** How it reads directories outside its workdir (the adapter's `extraDirs`). */
  extraDirs: ExtraDirsWay;
  /**
   * Whether it reports what a run cost; otherwise the Master estimates it from the agent's price.
   * A description only: the Master goes by the cost a run's result has, whatever the CLI. Tests
   * hold it to what the adapter's parser makes of a run, and to the documents' table of CLIs.
   */
  reportsCost: boolean;
}

/** How a CLI takes an effort. */
type EffortTraits =
  | { effort: 'arg' | 'none' }
  | {
      effort: 'model';
      /** A model name of the CLI with an effort in it, which the texts give as an example. */
      effortExample: string;
    };

/** What a CLI can do. */
export type CliTraits = CliTraitsBase &
  EffortTraits &
  (
    | {
        /** `permission: safe` is exactly what it does: edits files, runs no commands. */
        strictSafe: true;
      }
    | {
        /** It has no mode that edits files without running commands. */
        strictSafe: false;
        /**
         * What it does with `permission: safe` instead, in the language in use: loading
         * agents.yaml warns of it. A function, so that the text is picked when it is read.
         */
        safeWarning: () => string;
      }
  );

/** The CLIs with a built-in adapter, by `cli` as agents.yaml names them. */
export const CLI_TRAITS = {
  'claude-code': {
    bin: 'claude',
    readOnly: true,
    // Its file tools read outside the working directories only with an approval nobody can give
    // in print mode; `--add-dir` makes each one a working directory.
    extraDirs: 'arg',
    effort: 'arg',
    reportsCost: true,
    strictSafe: true,
  },
  'cursor-agent': {
    bin: 'cursor-agent',
    readOnly: false,
    // The options of the version its adapter is written for name no more directories, and nothing
    // says its tools read outside the workspace without an approval, which nobody can give in
    // print mode. A `full` agent may still read them through its shell; a `safe` one maybe not.
    extraDirs: 'none',
    effort: 'model',
    effortExample: 'grok-4.7-high',
    reportsCost: false,
    strictSafe: true,
  },
  codex: {
    bin: 'codex',
    readOnly: true,
    // Both of its sandboxes (read-only, workspace-write) let it read any file; they only limit
    // writing. Its `--add-dir` would make a directory writable, which a snapshot must not be.
    extraDirs: 'free',
    effort: 'arg',
    reportsCost: false,
    // Codex edits through its shell and patch tools, so its adapter runs `safe` in the same
    // sandbox as `full`, without network access.
    strictSafe: false,
    safeWarning: () =>
      t({
        zh: 'Codex 没有「只改文件、不执行命令」的模式：permission: safe 时它在工作目录可写的沙箱里运行（不能联网），仍然能执行命令。只用它做需求评估、拆分任务和侦察（都以只读方式运行）时不受影响，可以去掉 permission: safe 消除这条警告',
        en: 'Codex has no "edits only, no commands" mode: with permission: safe it runs in the workspace-write sandbox (no network access) and can still run commands. Agents used only to assess, plan and scout (which run read-only) are not affected; remove permission: safe to get rid of this warning',
      }),
  },
  gemini: {
    bin: 'gemini',
    // Plan mode only lets the model read, but in a run without a terminal the CLI lets the model
    // approve its own plan to leave it, and then approves every tool: no read-only it enforces.
    readOnly: false,
    // Its tools refuse paths outside the workspace; `--include-directories` adds each one to it.
    extraDirs: 'arg',
    effort: 'none',
    reportsCost: false,
    // auto_edit approves edits only, but the model can leave it the same way, through plan mode.
    strictSafe: false,
    safeWarning: () =>
      t({
        zh: 'Gemini CLI 的 permission: safe 用 auto_edit 模式：只自动批准改文件，没有终端时不执行要批准的命令。但它可以先进入计划模式、再自己批准计划退出，退出后换成自动批准一切的 yolo 模式，照样能执行命令；~/.gemini 里你自己的策略和设置自动批准的命令也照样生效。所以 safe 不能保证它不执行命令',
        en: 'Gemini CLI runs permission: safe in its auto_edit mode, which approves file edits only and, without a terminal, runs no command that needs an approval. But it can enter plan mode and approve its own plan to leave it, which switches it to yolo mode, where every tool is approved, commands included; commands your own policies and settings in ~/.gemini approve run as well. So safe does not guarantee that it runs no commands',
      }),
  },
  opencode: {
    bin: 'opencode',
    // The permissions its adapter gives deny every tool but reading and searching (and editing,
    // for "safe"), and OpenCode leaves a denied tool out of what the model is offered. No config
    // of the user's or of the repo is read, so nothing loosens them.
    readOnly: true,
    // A path outside the workdir takes its `external_directory` permission, which its adapter's
    // config allows for each directory (else only "full" has it, through `*`).
    extraDirs: 'config',
    // The model's variant, after `#`: provider/model#variant. Which variants there are depends on
    // the model, and one it does not have fails the run.
    effort: 'model',
    effortExample: 'anthropic/claude-sonnet-4-5#high',
    reportsCost: true,
    strictSafe: true,
  },
} satisfies Record<string, CliTraits>;

/** A CLI described in `CLI_TRAITS`. */
export type KnownCli = keyof typeof CLI_TRAITS;

/**
 * What `cli` can do; undefined for a CLI not described here (it has no built-in adapter), and for
 * names that are only keys of the object's prototype, such as `constructor`.
 */
export function cliTraits(cli: string): CliTraits | undefined {
  return Object.hasOwn(CLI_TRAITS, cli) ? CLI_TRAITS[cli as KnownCli] : undefined;
}
