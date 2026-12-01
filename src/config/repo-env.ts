// Each repo's environment variables (name → value): API keys, database addresses and the like
// its commands, its service and its agents need. One JSON file per repo under `<home>/secrets/`,
// readable by the owner only. Not in config.yaml, which the dashboard shows, nor in the
// database, which a rolled-back upgrade rolls back. The values are never logged here.

import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { isReservedEnvName } from '../adapters/process.js';
import { t } from '../i18n.js';
import { errorMessage } from '../util.js';
import type { HomePaths } from './load.js';

/** A repo's environment variables: name → value. */
export type RepoEnv = Record<string, string>;

/** What a variable name looks like: what shells take as one. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** What a repo id looks like (the store's ids), so that it never names a path outside the dir. */
const REPO_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** Why `name` cannot be a repo's variable, or null when it can. Names may show; values never. */
export function repoEnvNameProblem(name: string): string | null {
  if (!ENV_NAME.test(name)) {
    return t({
      zh: `变量名 ${JSON.stringify(name)} 不合法：只能包含字母、数字和 _，且不能以数字开头`,
      en: `${JSON.stringify(name)} is not a valid variable name: it may only contain letters, digits and _, and may not start with a digit`,
    });
  }
  if (isReservedEnvName(name)) {
    return t({
      zh: `变量名 ${name} 是保留的：Master 自己设置它，或用它把 Agent 和命令同代码托管平台的凭据隔开，仓库不能设置`,
      en: `${name} is reserved: the Master sets it itself or uses it to keep agents and commands away from the code hosts' credentials, so a repo cannot set it`,
    });
  }
  return null;
}

/** Why `value` cannot be the value of the variable `name`, or null when it can. */
export function repoEnvValueProblem(name: string, value: unknown): string | null {
  if (typeof value !== 'string') {
    return t({ zh: `变量 ${name} 的值应为字符串`, en: `The value of ${name} should be a string` });
  }
  if (value.includes('\0')) {
    return t({
      zh: `变量 ${name} 的值不能包含空字符（\\0）`,
      en: `The value of ${name} may not contain a null character (\\0)`,
    });
  }
  return null;
}

/** A variable name a repo may set. */
export const RepoEnvNameSchema = z.string().superRefine((name, ctx) => {
  const problem = repoEnvNameProblem(name);
  if (problem) ctx.addIssue({ code: 'custom', message: problem });
});

/** A repo's variables: valid names that are not reserved, string values without \0. */
export const RepoEnvSchema = z
  .record(z.string(), z.unknown(), {
    error: () =>
      t({
        zh: '应为变量名到值的对象',
        en: 'Should be an object of variable names to values',
      }),
  })
  .superRefine((env, ctx) => {
    for (const [name, value] of Object.entries(env)) {
      const problem = repoEnvNameProblem(name) ?? repoEnvValueProblem(name, value);
      if (problem) ctx.addIssue({ code: 'custom', message: problem, path: [name] });
    }
  })
  .transform((env) => env as RepoEnv);

/**
 * The first problem of `input` as a repo's variables (the 400 of the API), or null when it is
 * valid. Says which name, never which value.
 */
export function repoEnvProblem(input: unknown): string | null {
  const parsed = RepoEnvSchema.safeParse(input);
  return parsed.success ? null : (parsed.error.issues[0]?.message ?? null);
}

/** The file of a repo's variables: `<home>/secrets/<repo id>.json`. */
export function repoEnvFile(paths: HomePaths, repoId: string): string {
  if (!REPO_ID.test(repoId)) {
    throw new Error(
      t({
        zh: `仓库 id ${JSON.stringify(repoId)} 不合法`,
        en: `${JSON.stringify(repoId)} is not a valid repo id`,
      }),
    );
  }
  return join(paths.secretsDir, `${repoId}.json`);
}

/**
 * A repo's variables; none when it has no file. Entries that are not valid (a reserved name, a
 * value that is not a string, say, written by hand) are skipped with a warning, and so is a file
 * that cannot be read or is not a JSON object: the repo's commands run without them. The
 * warnings name the file and the variables, never a value.
 */
export function readRepoEnv(
  paths: HomePaths,
  repoId: string,
  warn: (message: string) => void = (message) => console.warn(message),
): RepoEnv {
  const file = repoEnvFile(paths, repoId);
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    warn(
      t({
        zh: `[仓库变量] 无法读取 ${file}，这个仓库的命令和 Agent 这次拿不到它的变量：${errorMessage(err)}`,
        en: `[repo env] Could not read ${file}; the repo's commands and agents go without its variables: ${errorMessage(err)}`,
      }),
    );
    return {};
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    // The parser's message quotes the text, values included.
    data = undefined;
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    warn(
      t({
        zh: `[仓库变量] ${file} 不是变量名到值的 JSON 对象，这个仓库的命令和 Agent 这次拿不到它的变量`,
        en: `[repo env] ${file} is not a JSON object of variable names to values; the repo's commands and agents go without its variables`,
      }),
    );
    return {};
  }
  const entries: [string, string][] = [];
  for (const [name, value] of Object.entries(data)) {
    const problem = repoEnvNameProblem(name) ?? repoEnvValueProblem(name, value);
    if (problem) {
      warn(
        t({
          zh: `[仓库变量] 跳过 ${file} 里的一项：${problem}`,
          en: `[repo env] Skipped an entry of ${file}: ${problem}`,
        }),
      );
      continue;
    }
    entries.push([name, value as string]);
  }
  return Object.fromEntries(entries);
}

/**
 * Saves a repo's variables, replacing what it had; with none, deletes its file. The directory is
 * 0700 and the file 0600, whatever the umask: they hold secrets. Written to a temporary file
 * that is renamed over it, so that nobody ever reads half of it. Throws when `env` is not valid
 * or the file cannot be written.
 */
export function writeRepoEnv(paths: HomePaths, repoId: string, env: RepoEnv): void {
  const problem = repoEnvProblem(env);
  if (problem) throw new Error(problem);
  const file = repoEnvFile(paths, repoId);
  if (Object.keys(env).length === 0) {
    rmSync(file, { force: true });
    return;
  }
  mkdirSync(paths.secretsDir, { recursive: true, mode: 0o700 });
  // Made earlier with a wider mode, or the umask took away the owner's bits.
  chmodSync(paths.secretsDir, 0o700);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    // Created anew, so that it never has the wider mode of one left over.
    rmSync(tmp, { force: true });
    writeFileSync(tmp, `${JSON.stringify(env, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** Deletes a repo's variables, when it is removed. Nothing to do when it has none. */
export function deleteRepoEnv(paths: HomePaths, repoId: string): void {
  rmSync(repoEnvFile(paths, repoId), { force: true });
}

/** The values of a repo's variables, to mask in what is published or kept. */
export function repoSecretValues(paths: HomePaths, repoId: string): string[] {
  return Object.values(readRepoEnv(paths, repoId));
}

/** The values of the variables of all of `repoIds`, each once. */
export function allRepoSecretValues(paths: HomePaths, repoIds: Iterable<string>): string[] {
  const values = new Set<string>();
  for (const repoId of repoIds) {
    for (const value of repoSecretValues(paths, repoId)) values.add(value);
  }
  return [...values];
}
