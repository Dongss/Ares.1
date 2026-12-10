// Each repo's environment variables (name → value): API keys, database addresses and the like
// its commands, its service and its agents need. One JSON file per repo under `<home>/secrets/`,
// readable by the owner only. Not in config.yaml, which the dashboard shows, nor in the
// database, which a rolled-back upgrade rolls back. The values are never logged here.
//
// Each repo's secret files too (path relative to the repo's root → content): the files many
// projects keep out of their commits (.env, config/local.json, a service account's JSON key),
// which a worktree made from git does not have. Kept the same way, in a file of their own next to
// the variables'; their paths may show, their contents never.

import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { t } from '../i18n.js';
import { errorMessage } from '../util.js';
import {
  MAX_REPO_FILE_BYTES,
  repoEnvNameProblem,
  repoEnvValueProblem,
  repoFilePathProblem,
  repoFilePathsClash,
} from './flow.js';
import type { HomePaths } from './load.js';

/** A repo's environment variables: name → value. */
export type RepoEnv = Record<string, string>;

/** What a repo id looks like (the store's ids), so that it never names a path outside the dir. */
const REPO_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** A variable name a repo may set (`repoEnvNameProblem`). */
export const RepoEnvNameSchema = z.string().superRefine((name, ctx) => {
  const problem = repoEnvNameProblem(name);
  if (problem) ctx.addIssue({ code: 'custom', message: problem });
});

/**
 * A repo's variables: valid names that are not reserved, nor one of the token variables
 * config.yaml names (`tokenVars`: `hostTokenEnvNames`), string values without \0.
 */
export function repoEnvSchema(tokenVars: readonly string[] = []) {
  return z
    .record(z.string(), z.unknown(), {
      error: () =>
        t({
          zh: '应为变量名到值的对象',
          en: 'Should be an object of variable names to values',
        }),
    })
    .superRefine((env, ctx) => {
      for (const [name, value] of Object.entries(env)) {
        const problem = repoEnvNameProblem(name, tokenVars) ?? repoEnvValueProblem(name, value);
        if (problem) ctx.addIssue({ code: 'custom', message: problem, path: [name] });
      }
    })
    .transform((env) => env as RepoEnv);
}

/**
 * The first problem of `input` as a repo's variables (the 400 of the API), or null when it is
 * valid, a name among the token variables config.yaml names (`tokenVars`) being one. Says which
 * name, never which value.
 */
export function repoEnvProblem(input: unknown, tokenVars: readonly string[] = []): string | null {
  const parsed = repoEnvSchema(tokenVars).safeParse(input);
  return parsed.success ? null : (parsed.error.issues[0]?.message ?? null);
}

/** The file of a repo's variables: `<home>/secrets/<repo id>.json`. */
export function repoEnvFile(paths: HomePaths, repoId: string): string {
  return join(paths.secretsDir, `${checkedRepoId(repoId)}.json`);
}

/** `repoId`, when it cannot name a path outside the secrets directory; throws otherwise. */
function checkedRepoId(repoId: string): string {
  if (!REPO_ID.test(repoId)) {
    throw new Error(
      t({
        zh: `仓库 id ${JSON.stringify(repoId)} 不合法`,
        en: `${JSON.stringify(repoId)} is not a valid repo id`,
      }),
    );
  }
  return repoId;
}

/**
 * A repo's variables; none when it has no file. Entries that are not valid (a reserved name, a
 * value that is not a string, say, written by hand) are skipped with a warning, and so is a file
 * that cannot be read or is not a JSON object: the repo's commands run without them. The
 * warnings name the file and the variables, never a value. One named as a token variable
 * config.yaml names now (`hostTokenEnvNames`), saved before `gitea.token_env` named it, is kept,
 * so that the dashboard lists it for a human to delete; its commands and agents go without it
 * all the same (`AgentEnvOptions.dropEnv`, `commandContainer`'s `tokenVars`).
 */
export function readRepoEnv(
  paths: HomePaths,
  repoId: string,
  warn: (message: string) => void = (message) => console.warn(message),
): RepoEnv {
  const file = repoEnvFile(paths, repoId);
  const data = readSecretObject(file, warn, {
    unreadable: (error) =>
      t({
        zh: `[仓库变量] 无法读取 ${file}，这个仓库的命令和 Agent 这次拿不到它的变量：${error}`,
        en: `[repo env] Could not read ${file}; the repo's commands and agents go without its variables: ${error}`,
      }),
    notObject: () =>
      t({
        zh: `[仓库变量] ${file} 不是变量名到值的 JSON 对象，这个仓库的命令和 Agent 这次拿不到它的变量`,
        en: `[repo env] ${file} is not a JSON object of variable names to values; the repo's commands and agents go without its variables`,
      }),
  });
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
 * (`repoEnvProblem`, with the token variables config.yaml names: `tokenVars`) or the file cannot
 * be written.
 */
export function writeRepoEnv(
  paths: HomePaths,
  repoId: string,
  env: RepoEnv,
  tokenVars: readonly string[] = [],
): void {
  const problem = repoEnvProblem(env, tokenVars);
  if (problem) throw new Error(problem);
  writeSecretObject(paths, repoEnvFile(paths, repoId), env);
}

/** Deletes a repo's variables, when it is removed. Nothing to do when it has none. */
export function deleteRepoEnv(paths: HomePaths, repoId: string): void {
  rmSync(repoEnvFile(paths, repoId), { force: true });
}

/** A repo's secret files: path relative to the repo's root, `/` between its parts → content. */
export type RepoFiles = Record<string, string>;

/** Why `content` cannot be that of the secret file at `path`, or null when it can. */
export function repoFileContentProblem(path: string, content: unknown): string | null {
  const shown = JSON.stringify(path);
  if (typeof content !== 'string') {
    return t({
      zh: `私密文件 ${shown} 的内容应为字符串`,
      en: `The content of the secret file ${shown} should be a string`,
    });
  }
  if (content.includes('\0')) {
    return t({
      zh: `私密文件 ${shown} 的内容不能包含空字符（\\0）`,
      en: `The content of the secret file ${shown} may not contain a null character (\\0)`,
    });
  }
  if (Buffer.byteLength(content, 'utf8') > MAX_REPO_FILE_BYTES) {
    return t({
      zh: `私密文件 ${shown} 超过了 1 MiB 的上限`,
      en: `The secret file ${shown} is larger than the limit of 1 MiB`,
    });
  }
  return null;
}

/**
 * A repo's secret files: valid paths that can be in one worktree together, string contents
 * without \0 up to the size limit.
 */
export const RepoFilesSchema = z
  .record(z.string(), z.unknown(), {
    error: () =>
      t({
        zh: '应为路径到文件内容的对象',
        en: 'Should be an object of paths to file contents',
      }),
  })
  .superRefine((files, ctx) => {
    let valid = true;
    for (const [path, content] of Object.entries(files)) {
      const problem = repoFilePathProblem(path) ?? repoFileContentProblem(path, content);
      if (problem) {
        ctx.addIssue({ code: 'custom', message: problem, path: [path] });
        valid = false;
      }
    }
    const clash = valid ? repoFilePathsClash(Object.keys(files)) : null;
    if (clash) ctx.addIssue({ code: 'custom', message: clash });
  })
  .transform((files) => files as RepoFiles);

/**
 * The first problem of `input` as a repo's secret files, or null when they are valid. Says which
 * path, never what is in the file.
 */
export function repoFilesProblem(input: unknown): string | null {
  const parsed = RepoFilesSchema.safeParse(input);
  return parsed.success ? null : (parsed.error.issues[0]?.message ?? null);
}

/** The file of a repo's secret files: `<home>/secrets/<repo id>.files.json`. */
export function repoFilesFile(paths: HomePaths, repoId: string): string {
  // A repo id has no dot, so this never is another repo's variables.
  return join(paths.secretsDir, `${checkedRepoId(repoId)}.files.json`);
}

/**
 * A repo's secret files; none when it has no file of them. Entries that are not valid (a path
 * into .git, a content that is not a string, say, written by hand) are skipped with a warning,
 * and so is a file that cannot be read or is not a JSON object: the repo's Runs go without them.
 * The warnings name the file and the paths, never a content.
 */
export function readRepoFiles(
  paths: HomePaths,
  repoId: string,
  warn: (message: string) => void = (message) => console.warn(message),
): RepoFiles {
  const file = repoFilesFile(paths, repoId);
  const data = readSecretObject(file, warn, {
    unreadable: (error) =>
      t({
        zh: `[仓库私密文件] 无法读取 ${file}，这个仓库的 Run 这次拿不到它的私密文件：${error}`,
        en: `[repo files] Could not read ${file}; the repo's Runs go without its secret files: ${error}`,
      }),
    notObject: () =>
      t({
        zh: `[仓库私密文件] ${file} 不是路径到文件内容的 JSON 对象，这个仓库的 Run 这次拿不到它的私密文件`,
        en: `[repo files] ${file} is not a JSON object of paths to file contents; the repo's Runs go without its secret files`,
      }),
  });
  const entries: [string, string][] = [];
  for (const [path, content] of Object.entries(data)) {
    const problem = repoFilePathProblem(path) ?? repoFileContentProblem(path, content);
    if (problem) {
      warn(
        t({
          zh: `[仓库私密文件] 跳过 ${file} 里的一项：${problem}`,
          en: `[repo files] Skipped an entry of ${file}: ${problem}`,
        }),
      );
      continue;
    }
    entries.push([path, content as string]);
  }
  return Object.fromEntries(entries);
}

/**
 * Saves a repo's secret files, replacing what it had; with none, deletes its file. Written as
 * `writeRepoEnv` writes the variables: 0600 in a 0700 directory, renamed over the old one. Throws
 * when `files` are not valid or the file cannot be written.
 */
export function saveRepoFiles(paths: HomePaths, repoId: string, files: RepoFiles): void {
  const problem = repoFilesProblem(files);
  if (problem) throw new Error(problem);
  writeSecretObject(paths, repoFilesFile(paths, repoId), files);
}

/** Deletes a repo's secret files, when it is removed. Nothing to do when it has none. */
export function deleteRepoFiles(paths: HomePaths, repoId: string): void {
  rmSync(repoFilesFile(paths, repoId), { force: true });
}

/** Quotes a value of an env file may be in. */
const QUOTES = new Set(['"', "'", '`']);

/**
 * A line assigning a value as env files (.env), shell scripts and properties files do:
 * `KEY=value`, `export KEY=value`, `key.name = value`. The value starts after the spaces after
 * the `=`.
 */
const ASSIGNMENT = /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_.-]*\s*=\s*(.*)$/;

/**
 * The values `content` assigns in its `KEY=VALUE` lines, as a dotenv parser reads them: without
 * `export`, the spaces around the `=` and the quotes around the value; a double-quoted value with
 * its escapes (`\n`) as written and as read, and going on over the lines up to its closing quote;
 * an unquoted one up to a comment (` #`). Comments and empty lines are skipped, and so are empty
 * values.
 */
export function envFileValues(content: string): string[] {
  const lines = content.split(/\r?\n/);
  const values: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (line.trimStart().startsWith('#')) continue;
    const written = ASSIGNMENT.exec(line)?.[1];
    if (written === undefined) continue;
    const quote = written[0] ?? '';
    if (!QUOTES.has(quote)) {
      // An unquoted value ends where a comment starts: after a space, or for some parsers (npm's
      // dotenv) at any #.
      const spaced = written.search(/\s#/);
      values.push((spaced === -1 ? written : written.slice(0, spaced)).trim());
      const hash = written.indexOf('#');
      if (hash !== -1) values.push(written.slice(0, hash).trim());
      continue;
    }
    const rest = written.slice(1);
    const parts: string[] = [];
    let end = closingQuote(rest, quote);
    let last = i;
    if (end === -1) {
      // Over several lines, up to the one with the closing quote.
      parts.push(rest);
      for (let j = i + 1; j < lines.length; j++) {
        const close = closingQuote(lines[j] ?? '', quote);
        if (close !== -1) {
          parts.push((lines[j] ?? '').slice(0, close));
          last = j;
          end = close;
          break;
        }
        parts.push(lines[j] ?? '');
      }
    } else {
      parts.push(rest.slice(0, end));
    }
    if (end === -1) {
      // Never closed: what the line has after the quote.
      values.push(rest.trim());
      continue;
    }
    i = last;
    const inner = parts.join('\n');
    values.push(inner);
    if (quote === '"') values.push(unescapeDoubleQuoted(inner));
  }
  return [...new Set(values)].filter((value) => value !== '');
}

/** Where the quote closing a value that started with `quote` is in `text`, or -1. */
function closingQuote(text: string, quote: string): number {
  for (let i = 0; i < text.length; i++) {
    // In double quotes a backslash escapes the next character, a quote too.
    if (quote === '"' && text[i] === '\\') i++;
    else if (text[i] === quote) return i;
  }
  return -1;
}

const ESCAPED: Record<string, string> = {
  n: '\n',
  r: '\r',
  t: '\t',
  '"': '"',
  "'": "'",
  '\\': '\\',
};

/** A double-quoted value as a program reads it: `\n` a line break, `\"` a quote, and so on. */
function unescapeDoubleQuoted(text: string): string {
  return text.replace(/\\([nrt"'\\])/g, (_, c: string) => ESCAPED[c] ?? c);
}

/**
 * What to mask of a repo's secret files in what is published or kept: each file's whole content
 * (and without the blank around it), and the values its `KEY=VALUE` lines assign
 * (`envFileValues`), each once. Values too short to mask are left to `maskSecrets`.
 */
export function repoFileSecretValues(files: RepoFiles): string[] {
  const values = new Set<string>();
  for (const content of Object.values(files)) {
    for (const value of [content, content.trim(), ...envFileValues(content)]) {
      if (value !== '') values.add(value);
    }
  }
  return [...values];
}

/** A repo's variables and secret files, and what to mask of both (`readRepoSecrets`). */
export interface RepoSecrets {
  vars: RepoEnv;
  files: RepoFiles;
  /**
   * The values of the variables and what the files hold (`repoFileSecretValues`), each once:
   * what a command or service given them may print.
   */
  secrets: string[];
}

/** A repo's variables and secret files as it has them now, with what to mask of them. */
export function readRepoSecrets(
  paths: HomePaths,
  repoId: string,
  warn?: (message: string) => void,
): RepoSecrets {
  const vars = readRepoEnv(paths, repoId, warn);
  const files = readRepoFiles(paths, repoId, warn);
  const secrets = [...new Set([...Object.values(vars), ...repoFileSecretValues(files)])];
  return { vars, files, secrets };
}

/**
 * What to mask of a repo's in what is published or kept: the values of its variables and what
 * its secret files hold.
 */
export function repoSecretValues(paths: HomePaths, repoId: string): string[] {
  return readRepoSecrets(paths, repoId).secrets;
}

/** What to mask of all of `repoIds` (`repoSecretValues`), each once. */
export function allRepoSecretValues(paths: HomePaths, repoIds: Iterable<string>): string[] {
  const values = new Set<string>();
  for (const repoId of repoIds) {
    for (const value of repoSecretValues(paths, repoId)) values.add(value);
  }
  return [...values];
}

/**
 * The JSON object in `file`; empty when there is no file, and with a warning when it cannot be
 * read (`unreadable`, given the error) or is not a JSON object (`notObject`). The parser's own
 * message is never passed on: it quotes the text, secrets included.
 */
function readSecretObject(
  file: string,
  warn: (message: string) => void,
  messages: { unreadable: (error: string) => string; notObject: () => string },
): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    warn(messages.unreadable(errorMessage(err)));
    return {};
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = undefined;
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    warn(messages.notObject());
    return {};
  }
  return data as Record<string, unknown>;
}

/**
 * Writes `data` as JSON to `file` under the secrets directory; with no entries, deletes it. The
 * directory is 0700 and the file 0600, whatever the umask: they hold secrets. Written to a
 * temporary file that is renamed over it, so that nobody ever reads half of it.
 */
function writeSecretObject(paths: HomePaths, file: string, data: Record<string, string>): void {
  if (Object.keys(data).length === 0) {
    rmSync(file, { force: true });
    return;
  }
  writeSecretFile(paths, file, `${JSON.stringify(data, null, 2)}\n`);
}

/**
 * Writes `content` to `file` under the secrets directory, replacing what it held. The directory
 * is 0700 and the file 0600, whatever the umask: they hold secrets. Written to a temporary file
 * that is renamed over it, so that nobody ever reads half of it. Throws when it cannot be written.
 */
export function writeSecretFile(paths: HomePaths, file: string, content: string): void {
  mkdirSync(paths.secretsDir, { recursive: true, mode: 0o700 });
  // Made earlier with a wider mode, or the umask took away the owner's bits.
  chmodSync(paths.secretsDir, 0o700);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    // Created anew, so that it never has the wider mode of one left over.
    rmSync(tmp, { force: true });
    writeFileSync(tmp, content, { mode: 0o600, flag: 'wx' });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}
