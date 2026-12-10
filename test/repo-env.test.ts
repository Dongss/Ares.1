import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  MAX_REPO_FILE_BYTES,
  repoEnvNameProblem,
  repoFilePathProblem,
  repoFilePathsClash,
} from '../src/config/flow.js';
import { homePaths } from '../src/config/load.js';
import {
  allRepoSecretValues,
  deleteRepoEnv,
  deleteRepoFiles,
  envFileValues,
  RepoEnvNameSchema,
  RepoFilesSchema,
  readRepoEnv,
  readRepoFiles,
  readRepoSecrets,
  repoEnvFile,
  repoEnvProblem,
  repoEnvSchema,
  repoFileContentProblem,
  repoFileSecretValues,
  repoFilesFile,
  repoFilesProblem,
  repoSecretValues,
  saveRepoFiles,
  writeRepoEnv,
} from '../src/config/repo-env.js';
import { maskSecrets } from '../src/github/redact.js';
import { setLang } from '../src/i18n.js';
import { tmpDir, writeFile } from './helpers.js';

const CJK = /[一-鿿]/;

const homes: string[] = [];

afterEach(() => setLang('zh'));

afterAll(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function paths() {
  const home = tmpDir('ares1-repo-env-');
  homes.push(home);
  return homePaths(home);
}

/** Runs `fn` with `mask` as the umask, setting the previous one back afterwards. */
function withUmask<T>(mask: number, fn: () => T): T {
  const previous = process.umask(mask);
  try {
    return fn();
  } finally {
    process.umask(previous);
  }
}

const mode = (path: string) => statSync(path).mode & 0o777;

describe('repo env storage', () => {
  it('keeps each repo in secrets/<id>.json under the home directory', () => {
    const p = paths();
    expect(p.secretsDir).toBe(join(p.home, 'secrets'));
    expect(repoEnvFile(p, 'repo-0a1b2c3d4e')).toBe(join(p.home, 'secrets', 'repo-0a1b2c3d4e.json'));
    // Never a path out of the directory.
    for (const id of ['../x', 'a/b', '', '.hidden', 'a\\b']) {
      expect(() => repoEnvFile(p, id), id).toThrow();
    }
  });

  it('reads back what it wrote; nothing for a repo without a file', () => {
    const p = paths();
    expect(readRepoEnv(p, 'repo-a')).toEqual({});
    const env = { FOO: 'bar', DATABASE_URL: 'postgres://u:p@db/x', EMPTY: '', MULTI: 'a\nb "c"' };
    writeRepoEnv(p, 'repo-a', env);
    expect(readRepoEnv(p, 'repo-a')).toEqual(env);
    expect(readRepoEnv(p, 'repo-b')).toEqual({});
    // Saving replaces what was there.
    writeRepoEnv(p, 'repo-a', { FOO: 'baz' });
    expect(readRepoEnv(p, 'repo-a')).toEqual({ FOO: 'baz' });
    expect(readdirSync(p.secretsDir)).toEqual(['repo-a.json']);
  });

  for (const umask of [0o077, 0o022]) {
    it(`makes the file 0600 and the directory 0700 with umask 0${umask.toString(8)}`, () => {
      const p = paths();
      withUmask(umask, () => writeRepoEnv(p, 'repo-a', { FOO: 'bar' }));
      expect(mode(p.secretsDir)).toBe(0o700);
      expect(mode(repoEnvFile(p, 'repo-a'))).toBe(0o600);
      withUmask(umask, () => writeRepoEnv(p, 'repo-a', { FOO: 'baz' }));
      expect(mode(repoEnvFile(p, 'repo-a'))).toBe(0o600);
    });
  }

  it('narrows a directory made wider and replaces a temporary file left over, whatever its mode', () => {
    const p = paths();
    mkdirSync(p.secretsDir, { mode: 0o755 });
    chmodSync(p.secretsDir, 0o755);
    const file = repoEnvFile(p, 'repo-a');
    writeFile(`${file}.${process.pid}.tmp`, 'left over');
    chmodSync(`${file}.${process.pid}.tmp`, 0o644);
    // A umask that would take away the owner's own bits too.
    withUmask(0o277, () => writeRepoEnv(p, 'repo-a', { FOO: 'bar' }));
    expect(mode(p.secretsDir)).toBe(0o700);
    expect(mode(file)).toBe(0o600);
    expect(readdirSync(p.secretsDir)).toEqual(['repo-a.json']);
    expect(readRepoEnv(p, 'repo-a')).toEqual({ FOO: 'bar' });
  });

  it('deletes the file when a repo is left without variables, and with deleteRepoEnv', () => {
    const p = paths();
    writeRepoEnv(p, 'repo-a', { FOO: 'bar' });
    writeRepoEnv(p, 'repo-a', {});
    expect(existsSync(repoEnvFile(p, 'repo-a'))).toBe(false);
    // Nothing to delete is no error.
    writeRepoEnv(p, 'repo-a', {});
    writeRepoEnv(p, 'repo-a', { FOO: 'bar' });
    writeRepoEnv(p, 'repo-b', { BAR: 'baz' });
    deleteRepoEnv(p, 'repo-a');
    deleteRepoEnv(p, 'repo-a');
    expect(existsSync(repoEnvFile(p, 'repo-a'))).toBe(false);
    expect(readRepoEnv(p, 'repo-b')).toEqual({ BAR: 'baz' });
  });

  it('refuses to save variables that are not valid, changing nothing', () => {
    const p = paths();
    writeRepoEnv(p, 'repo-a', { FOO: 'bar' });
    expect(() => writeRepoEnv(p, 'repo-a', { FOO: 'x', GH_TOKEN: 'gho_x' })).toThrow(/GH_TOKEN/);
    expect(() => writeRepoEnv(p, 'repo-a', { FOO: 'a\0b' })).toThrow(/FOO/);
    expect(readRepoEnv(p, 'repo-a')).toEqual({ FOO: 'bar' });
  });

  it('skips entries written by hand that are not valid, warning without the values', () => {
    const p = paths();
    const file = repoEnvFile(p, 'repo-a');
    writeFile(
      file,
      JSON.stringify({
        FOO: 'bar',
        GH_TOKEN: 'gho_secret_value',
        'BAD-NAME': 'secret-bad-name',
        NUM: 987654321,
        NUL: 'a\0secret-nul',
      }),
    );
    const warnings: string[] = [];
    expect(readRepoEnv(p, 'repo-a', (m) => warnings.push(m))).toEqual({ FOO: 'bar' });
    expect(warnings).toHaveLength(4);
    const text = warnings.join('\n');
    for (const name of ['GH_TOKEN', 'BAD-NAME', 'NUM', 'NUL']) expect(text).toContain(name);
    for (const value of ['gho_secret_value', 'secret-bad-name', '987654321', 'secret-nul']) {
      expect(text).not.toContain(value);
    }
  });

  it('goes without variables when the file is not a JSON object, quoting none of it', () => {
    const p = paths();
    const file = repoEnvFile(p, 'repo-a');
    for (const content of ['{"FOO": hidden-in-broken-json', '["hidden-in-array"]', '"hidden"']) {
      writeFile(file, content);
      const warnings: string[] = [];
      expect(readRepoEnv(p, 'repo-a', (m) => warnings.push(m))).toEqual({});
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(file);
      expect(warnings[0]).not.toContain('hidden');
    }
  });

  it("gives the values to mask, a repo's and several repos' together", () => {
    const p = paths();
    expect(repoSecretValues(p, 'repo-a')).toEqual([]);
    writeRepoEnv(p, 'repo-a', { FOO: 'bar-value', SHARED: 'same-value' });
    writeRepoEnv(p, 'repo-b', { BAZ: 'baz-value', SHARED: 'same-value' });
    expect(repoSecretValues(p, 'repo-a')).toEqual(['bar-value', 'same-value']);
    expect(allRepoSecretValues(p, ['repo-a', 'repo-b', 'repo-c']).sort()).toEqual([
      'bar-value',
      'baz-value',
      'same-value',
    ]);
    expect(allRepoSecretValues(p, [])).toEqual([]);
  });

  it('never writes the variables into config.yaml or the database', () => {
    const p = paths();
    writeRepoEnv(p, 'repo-a', { FOO: 'secret-in-the-right-place' });
    const others = [p.configFile, p.dbFile].filter(existsSync);
    for (const file of others) expect(readFileSync(file, 'utf8')).not.toContain('secret-in');
    expect(readdirSync(p.home)).toEqual(['secrets']);
  });
});

describe('repo env validation', () => {
  it('takes names shells take that the Master does not reserve, and string values', () => {
    const env = { FOO: 'bar', _x: '', DATABASE_URL: 'postgres://db', Api_Key2: 'k' };
    expect(repoEnvSchema().parse(env)).toEqual(env);
    expect(repoEnvProblem(env)).toBeNull();
    expect(repoEnvProblem({})).toBeNull();
    expect(RepoEnvNameSchema.safeParse('FOO').success).toBe(true);
  });

  it('refuses reserved names', () => {
    for (const name of [
      'GH_TOKEN',
      'GITHUB_TOKEN',
      'GITLAB_TOKEN',
      'CI_JOB_TOKEN',
      'GITEA_TOKEN',
      'FORGEJO_TOKEN',
      'GIT_ASKPASS',
      'GH_CONFIG_DIR',
      'GIT_TERMINAL_PROMPT',
      'GIT_CONFIG_COUNT',
      'GIT_CONFIG_KEY_0',
      'PORT',
      'ARES1_SERVICE_URL',
      'ARES1_X',
      'CI',
      'FORCE_COLOR',
      'NO_COLOR',
      'PATH',
      'HOME',
      'TMPDIR',
    ]) {
      expect(repoEnvProblem({ FOO: 'bar', [name]: 'value' }), name).toContain(name);
      expect(RepoEnvNameSchema.safeParse(name).success, name).toBe(false);
    }
    // TMPDIR is the Run's own temporary directory, which the Master sets.
    expect(repoEnvNameProblem('TMPDIR')).toContain('TMPDIR 是保留的');
  });

  it('refuses the token variable config.yaml names for Gitea, saying so', () => {
    const tokenVars = ['MY_GITEA_PAT'];
    // Not reserved whatever the config: the dashboard's form takes it, the Master does not.
    expect(repoEnvNameProblem('MY_GITEA_PAT')).toBeNull();
    expect(repoEnvProblem({ MY_GITEA_PAT: 'x' })).toBeNull();
    const problem = repoEnvNameProblem('MY_GITEA_PAT', tokenVars);
    expect(problem).toContain('MY_GITEA_PAT');
    expect(problem).toContain('gitea.token_env');
    expect(repoEnvProblem({ FOO: 'bar', MY_GITEA_PAT: 'x' }, tokenVars)).toBe(problem);
    expect(repoEnvSchema(tokenVars).safeParse({ MY_GITEA_PAT: 'x' }).success).toBe(false);
    expect(repoEnvProblem({ FOO: 'bar' }, tokenVars)).toBeNull();
    // The default one says the same, rather than the reserved names' text.
    expect(repoEnvNameProblem('GITEA_TOKEN', ['GITEA_TOKEN'])).toContain('gitea.token_env');

    const p = paths();
    expect(() => writeRepoEnv(p, 'repo-a', { MY_GITEA_PAT: 'x' }, tokenVars)).toThrow(
      'gitea.token_env',
    );
    expect(existsSync(repoEnvFile(p, 'repo-a'))).toBe(false);
    // One saved before token_env named it is still listed, for a human to delete.
    writeRepoEnv(p, 'repo-a', { MY_GITEA_PAT: 'x', FOO: 'bar' });
    const warnings: string[] = [];
    expect(readRepoEnv(p, 'repo-a', (m) => warnings.push(m))).toEqual({
      MY_GITEA_PAT: 'x',
      FOO: 'bar',
    });
    expect(warnings).toEqual([]);

    setLang('en');
    const english = repoEnvNameProblem('MY_GITEA_PAT', tokenVars);
    expect(english).toBe(
      'MY_GITEA_PAT cannot be used: the Master reads the Gitea API token from this variable (gitea.token_env in config.yaml), which agents and commands never get, so a repo cannot set it',
    );
    expect(english).not.toMatch(CJK);
  });

  it('refuses names that are not valid', () => {
    for (const name of ['', '1FOO', 'FOO-BAR', 'FOO BAR', 'FOO=BAR', 'ÄPFEL', 'A.B', 'X\n']) {
      expect(repoEnvProblem({ [name]: 'value' }), name).not.toBeNull();
      expect(RepoEnvNameSchema.safeParse(name).success, name).toBe(false);
    }
  });

  it('refuses values that are not strings or hold a null character, naming the variable only', () => {
    expect(repoEnvProblem({ FOO: 'a\0secret' })).toContain('FOO');
    expect(repoEnvProblem({ FOO: 'a\0secret' })).not.toContain('secret');
    for (const value of [1, true, null, { a: 1 }, ['x']]) {
      expect(repoEnvProblem({ FOO: value })).toContain('FOO');
    }
    for (const input of [null, 'FOO=bar', ['FOO'], 1]) expect(repoEnvProblem(input)).not.toBeNull();
  });

  it('says what is wrong in Chinese', () => {
    expect(repoEnvNameProblem('GH_TOKEN')).toMatch(CJK);
    expect(repoEnvNameProblem('1FOO')).toMatch(CJK);
    expect(repoEnvProblem({ FOO: 'a\0b' })).toMatch(CJK);
    expect(repoEnvProblem({ FOO: 1 })).toMatch(CJK);
    expect(repoEnvProblem('x')).toMatch(CJK);
  });

  it('says what is wrong in English, without any Chinese left', () => {
    setLang('en');
    const problems = [
      repoEnvNameProblem('GH_TOKEN'),
      repoEnvNameProblem('1FOO'),
      repoEnvProblem({ FOO: 'a\0b' }),
      repoEnvProblem({ FOO: 1 }),
      repoEnvProblem('x'),
    ];
    expect(problems[0]).toBe(
      "GH_TOKEN is reserved: the Master sets it itself or uses it to keep agents and commands away from the code hosts' credentials, so a repo cannot set it",
    );
    expect(problems[1]).toBe(
      '"1FOO" is not a valid variable name: it may only contain letters, digits and _, and may not start with a digit',
    );
    expect(problems[2]).toBe('The value of FOO may not contain a null character (\\0)');
    expect(problems[3]).toBe('The value of FOO should be a string');
    expect(problems[4]).toBe('Should be an object of variable names to values');
    for (const problem of problems) expect(problem).not.toMatch(CJK);

    const p = paths();
    writeFile(repoEnvFile(p, 'repo-a'), JSON.stringify({ PORT: '1' }));
    const warnings: string[] = [];
    readRepoEnv(p, 'repo-a', (m) => warnings.push(m));
    writeFile(repoEnvFile(p, 'repo-a'), '[');
    readRepoEnv(p, 'repo-a', (m) => warnings.push(m));
    expect(warnings).toHaveLength(2);
    for (const warning of warnings) expect(warning).not.toMatch(CJK);
  });
});

describe('repo file paths', () => {
  it('takes paths relative to the repo root that stay out of .git', () => {
    for (const path of [
      '.env',
      '.env.local',
      'config/local.json',
      'keys/service-account.json',
      'a/b/c/d.txt',
      '.github/secret.txt',
      '.gitignore.local',
      'a..b',
      '...',
      'sub/.gitx/y',
      '中文/配置.json',
      'with space.txt',
    ]) {
      expect(repoFilePathProblem(path), path).toBeNull();
    }
  });

  it('refuses paths outside the worktree, into .git, or not plain', () => {
    for (const path of [
      '',
      '../x',
      './x',
      '..',
      '.',
      'a/../b',
      'a/./b',
      'a/..',
      'a//b',
      '/abs',
      '/etc/passwd',
      'a\\b',
      '..\\x',
      '.git',
      '.git/config',
      '.GIT/x',
      '.Git/hooks/pre-commit',
      'sub/.git/x',
      'sub/.git',
      // macOS leaves these code points out when it compares names: still .git there.
      '.g‌it/config',
      '﻿.git/config',
      'x/',
      'a/b/',
      'a\0b',
      'a\nb',
      'a\rb',
      'a\tb',
      'a\u007fb',
    ]) {
      expect(repoFilePathProblem(path), JSON.stringify(path)).not.toBeNull();
    }
  });

  it('names the path in what it says', () => {
    expect(repoFilePathProblem('../x')).toContain('"../x"');
    expect(repoFilePathProblem('.git/config')).toContain('.git/config');
    expect(repoFilePathProblem('a\0b')).toContain('"a\\u0000b"');
  });

  it('takes string contents without \\0 up to the limit, naming the path only', () => {
    expect(repoFileContentProblem('.env', '')).toBeNull();
    expect(repoFileContentProblem('.env', 'FOO=bar\n')).toBeNull();
    expect(repoFileContentProblem('.env', 'x'.repeat(MAX_REPO_FILE_BYTES))).toBeNull();
    const problems = [
      repoFileContentProblem('.env', 'x'.repeat(MAX_REPO_FILE_BYTES + 1)),
      // Counted in bytes: three each.
      repoFileContentProblem('.env', '密'.repeat(Math.floor(MAX_REPO_FILE_BYTES / 3) + 1)),
      repoFileContentProblem('.env', 'secret-before\0secret-after'),
      repoFileContentProblem('.env', 12345678),
      repoFileContentProblem('.env', null),
      repoFileContentProblem('.env', { FOO: 'secret-in-object' }),
    ];
    for (const problem of problems) {
      expect(problem).toContain('.env');
      expect(problem).not.toContain('secret');
      expect(problem).not.toContain('12345678');
    }
  });

  it('checks a whole set of files, saying which path is wrong', () => {
    const files = { '.env': 'FOO=bar\n', 'config/local.json': '{}' };
    expect(RepoFilesSchema.parse(files)).toEqual(files);
    expect(repoFilesProblem(files)).toBeNull();
    expect(repoFilesProblem({})).toBeNull();
    expect(repoFilesProblem({ ...files, '../x': 'y' })).toContain('../x');
    expect(repoFilesProblem({ '.env': 'a\0secret' })).toContain('.env');
    expect(repoFilesProblem({ '.env': 'a\0secret' })).not.toContain('secret');
    for (const input of [null, 'x', ['.env'], 1]) expect(repoFilesProblem(input)).not.toBeNull();
  });

  it('refuses files that cannot be in one worktree together', () => {
    for (const paths of [
      ['.env', 'config/local.json', 'config/other.json', 'configs', 'a/b/c', 'a/bc'],
      ['x'],
      [],
    ]) {
      expect(repoFilePathsClash(paths), paths.join(' ')).toBeNull();
    }
    // One in a directory that another is.
    expect(repoFilePathsClash(['config/local.json', 'config'])).toBe(
      '私密文件 config/local.json 会在 config 这个目录里，而 config 自己也是私密文件',
    );
    expect(repoFilePathsClash(['a', 'b', 'a/b/c'])).toContain('a/b/c 会在 a 这个目录里');
    // One file where case is not told apart, nor Unicode normalization.
    expect(repoFilePathsClash(['.env', '.ENV'])).toContain('.env 和 .ENV 只有大小写不同');
    expect(repoFilePathsClash(['Config', 'config/x'])).toContain('config/x 会在 Config 这个目录里');
    expect(repoFilePathsClash(['café', 'café'])).not.toBeNull();
    expect(repoFilesProblem({ config: 'x', 'config/local.json': 'y' })).toContain('config');
    expect(repoFilesProblem({ '.env': 'x', '.Env': 'y' })).toContain('.Env');
    expect(() => saveRepoFiles(paths(), 'repo-a', { a: 'x', 'a/b': 'y' })).toThrow('a/b');

    setLang('en');
    expect(repoFilePathsClash(['config', 'config/local.json'])).toBe(
      'The secret file config/local.json would be in config, which is a secret file itself',
    );
    expect(repoFilePathsClash(['.env', '.ENV'])).toBe(
      'The secret files .env and .ENV differ in case only, which makes them one file where case is not told apart (macOS, say)',
    );
  });

  it('says what is wrong in Chinese', () => {
    for (const problem of [
      repoFilePathProblem(''),
      repoFilePathProblem('a\0b'),
      repoFilePathProblem('a\\b'),
      repoFilePathProblem('/abs'),
      repoFilePathProblem('a//b'),
      repoFilePathProblem('../x'),
      repoFilePathProblem('.git/config'),
      repoFileContentProblem('.env', 1),
      repoFileContentProblem('.env', 'a\0b'),
      repoFileContentProblem('.env', 'x'.repeat(MAX_REPO_FILE_BYTES + 1)),
      repoFilesProblem('x'),
    ]) {
      expect(problem).toMatch(CJK);
    }
  });

  it('says what is wrong in English, without any Chinese left', () => {
    setLang('en');
    const problems = [
      repoFilePathProblem(''),
      repoFilePathProblem('a\0b'),
      repoFilePathProblem('a\\b'),
      repoFilePathProblem('/abs'),
      repoFilePathProblem('a//b'),
      repoFilePathProblem('../x'),
      repoFilePathProblem('.git/config'),
      repoFileContentProblem('.env', 1),
      repoFileContentProblem('.env', 'a\0b'),
      repoFileContentProblem('.env', 'x'.repeat(MAX_REPO_FILE_BYTES + 1)),
      repoFilesProblem('x'),
    ];
    expect(problems[5]).toBe(
      'The secret file path "../x" may not have . or .. as a part: the file goes inside the repo\'s worktree',
    );
    expect(problems[6]).toBe(
      'The secret file path ".git/config" may not lead into .git, which is git\'s own directory',
    );
    expect(problems[9]).toBe('The secret file ".env" is larger than the limit of 1 MiB');
    expect(problems[10]).toBe('Should be an object of paths to file contents');
    for (const problem of problems) {
      expect(problem).not.toBeNull();
      expect(problem).not.toMatch(CJK);
    }

    const p = paths();
    writeFile(repoFilesFile(p, 'repo-a'), JSON.stringify({ '../x': 'y' }));
    const warnings: string[] = [];
    readRepoFiles(p, 'repo-a', (m) => warnings.push(m));
    writeFile(repoFilesFile(p, 'repo-a'), '[');
    readRepoFiles(p, 'repo-a', (m) => warnings.push(m));
    expect(warnings).toHaveLength(2);
    for (const warning of warnings) expect(warning).not.toMatch(CJK);
  });
});

describe('repo files storage', () => {
  it('keeps each repo in secrets/<id>.files.json, next to its variables', () => {
    const p = paths();
    expect(repoFilesFile(p, 'repo-0a1b2c3d4e')).toBe(
      join(p.home, 'secrets', 'repo-0a1b2c3d4e.files.json'),
    );
    for (const id of ['../x', 'a/b', '', '.hidden', 'a\\b', 'a.files']) {
      expect(() => repoFilesFile(p, id), id).toThrow();
    }
    writeRepoEnv(p, 'repo-a', { FOO: 'bar' });
    saveRepoFiles(p, 'repo-a', { '.env': 'FOO=bar\n' });
    expect(readdirSync(p.secretsDir).sort()).toEqual(['repo-a.files.json', 'repo-a.json']);
    // Each its own: neither reads the other's.
    expect(readRepoEnv(p, 'repo-a')).toEqual({ FOO: 'bar' });
    expect(readRepoFiles(p, 'repo-a')).toEqual({ '.env': 'FOO=bar\n' });
  });

  it('reads back what it saved; nothing for a repo without a file', () => {
    const p = paths();
    expect(readRepoFiles(p, 'repo-a')).toEqual({});
    const files = {
      '.env': 'export TOKEN="abc def"\n# comment\n',
      'config/local.json': '{\n  "key": "va\\"lue"\n}\n',
      'empty.txt': '',
      '中文.txt': '内容\r\n',
    };
    saveRepoFiles(p, 'repo-a', files);
    expect(readRepoFiles(p, 'repo-a')).toEqual(files);
    expect(readRepoFiles(p, 'repo-b')).toEqual({});
    saveRepoFiles(p, 'repo-a', { '.env': 'X=1\n' });
    expect(readRepoFiles(p, 'repo-a')).toEqual({ '.env': 'X=1\n' });
    expect(readdirSync(p.secretsDir)).toEqual(['repo-a.files.json']);
  });

  for (const umask of [0o077, 0o022, 0o277]) {
    it(`makes the file 0600 and the directory 0700 with umask 0${umask.toString(8)}`, () => {
      const p = paths();
      mkdirSync(p.secretsDir, { mode: 0o755 });
      chmodSync(p.secretsDir, 0o755);
      const file = repoFilesFile(p, 'repo-a');
      writeFile(`${file}.${process.pid}.tmp`, 'left over');
      chmodSync(`${file}.${process.pid}.tmp`, 0o644);
      withUmask(umask, () => saveRepoFiles(p, 'repo-a', { '.env': 'FOO=bar\n' }));
      expect(mode(p.secretsDir)).toBe(0o700);
      expect(mode(file)).toBe(0o600);
      withUmask(umask, () => saveRepoFiles(p, 'repo-a', { '.env': 'FOO=baz\n' }));
      expect(mode(file)).toBe(0o600);
      expect(readdirSync(p.secretsDir)).toEqual(['repo-a.files.json']);
    });
  }

  it('deletes the file when a repo is left without files, and with deleteRepoFiles', () => {
    const p = paths();
    saveRepoFiles(p, 'repo-a', { '.env': 'FOO=bar\n' });
    saveRepoFiles(p, 'repo-a', {});
    expect(existsSync(repoFilesFile(p, 'repo-a'))).toBe(false);
    saveRepoFiles(p, 'repo-a', {});
    saveRepoFiles(p, 'repo-a', { '.env': 'FOO=bar\n' });
    saveRepoFiles(p, 'repo-b', { '.env': 'BAR=baz\n' });
    writeRepoEnv(p, 'repo-a', { FOO: 'bar' });
    deleteRepoFiles(p, 'repo-a');
    deleteRepoFiles(p, 'repo-a');
    expect(existsSync(repoFilesFile(p, 'repo-a'))).toBe(false);
    // The variables stay: deleting them is deleteRepoEnv's.
    expect(readRepoEnv(p, 'repo-a')).toEqual({ FOO: 'bar' });
    expect(readRepoFiles(p, 'repo-b')).toEqual({ '.env': 'BAR=baz\n' });
  });

  it('refuses to save files that are not valid, changing nothing', () => {
    const p = paths();
    saveRepoFiles(p, 'repo-a', { '.env': 'FOO=bar\n' });
    expect(() => saveRepoFiles(p, 'repo-a', { '.env': 'x', '../x': 'y' })).toThrow(/\.\.\/x/);
    expect(() => saveRepoFiles(p, 'repo-a', { '.git/config': 'y' })).toThrow(/\.git\/config/);
    expect(() => saveRepoFiles(p, 'repo-a', { '.env': 'a\0b' })).toThrow(/\.env/);
    expect(readRepoFiles(p, 'repo-a')).toEqual({ '.env': 'FOO=bar\n' });
  });

  it('skips entries written by hand that are not valid, warning with the paths only', () => {
    const p = paths();
    writeFile(
      repoFilesFile(p, 'repo-a'),
      JSON.stringify({
        '.env': 'FOO=bar\n',
        '../outside': 'secret-outside',
        '.git/config': 'secret-git-config',
        'number.txt': 987654321,
        'nul.txt': 'a\0secret-nul',
        'x/': 'secret-dir',
      }),
    );
    const warnings: string[] = [];
    expect(readRepoFiles(p, 'repo-a', (m) => warnings.push(m))).toEqual({ '.env': 'FOO=bar\n' });
    expect(warnings).toHaveLength(5);
    const text = warnings.join('\n');
    for (const path of ['../outside', '.git/config', 'number.txt', 'nul.txt', 'x/']) {
      expect(text).toContain(path);
    }
    expect(text).not.toContain('secret-');
    expect(text).not.toContain('987654321');
  });

  it('goes without files when the file is not a JSON object, quoting none of it', () => {
    const p = paths();
    const file = repoFilesFile(p, 'repo-a');
    for (const content of ['{".env": hidden-in-broken-json', '["hidden-in-array"]', '"hidden"']) {
      writeFile(file, content);
      const warnings: string[] = [];
      expect(readRepoFiles(p, 'repo-a', (m) => warnings.push(m))).toEqual({});
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(file);
      expect(warnings[0]).not.toContain('hidden');
    }
  });

  it('never writes the files into config.yaml or the database', () => {
    const p = paths();
    saveRepoFiles(p, 'repo-a', { '.env': 'FOO=secret-in-the-right-place\n' });
    const others = [p.configFile, p.dbFile].filter(existsSync);
    for (const file of others) expect(readFileSync(file, 'utf8')).not.toContain('secret-in');
    expect(readdirSync(p.home)).toEqual(['secrets']);
  });
});

describe('what to mask of the secret files', () => {
  it('reads the values of KEY=VALUE lines as dotenv does', () => {
    const content = [
      '# a comment=not-a-value',
      '   # an indented comment=not-either',
      '',
      'PLAIN=plain-value',
      'export EXPORTED=exported-value',
      'export   SPACED  =   spaced-value   ',
      'DOUBLE="double quoted"',
      "SINGLE='single quoted'",
      'BACKTICK=`backtick quoted`',
      'QUOTED_COMMENT="quoted-value" # trailing comment',
      'UNQUOTED_COMMENT=unquoted-value # trailing comment',
      'HASH=pass#word',
      'URL=https://user:pw@db.example.com:5432/x?a=b',
      'ESCAPED="line one\\nline two \\"q\\""',
      'EMPTY=',
      'EMPTY_QUOTED=""',
      'spring.datasource.password = props-value',
      'not an assignment',
      'MULTI="first line',
      'second line"',
      'AFTER=after-multi',
    ].join('\n');
    expect(envFileValues(content)).toEqual([
      'plain-value',
      'exported-value',
      'spaced-value',
      'double quoted',
      'single quoted',
      'backtick quoted',
      'quoted-value',
      'unquoted-value',
      'pass#word',
      'pass',
      'https://user:pw@db.example.com:5432/x?a=b',
      'line one\\nline two \\"q\\"',
      'line one\nline two "q"',
      'props-value',
      'first line\nsecond line',
      'after-multi',
    ]);
  });

  it('takes CRLF line ends and a quote never closed', () => {
    expect(envFileValues('A=crlf-value\r\nB="never closed\r\nC=c-value\r\n')).toEqual([
      'crlf-value',
      'never closed',
      'c-value',
    ]);
    expect(envFileValues('')).toEqual([]);
    expect(envFileValues('{"key": "json-value"}')).toEqual([]);
  });

  it("gives each file's whole content and the values it assigns, each once", () => {
    const env = '\nexport API_KEY="sk-file-value"\nSHARED=same-value\n';
    const json = '{"private_key": "-----BEGIN KEY-----"}';
    expect(
      repoFileSecretValues({ '.env': env, 'key.json': json, 'other.env': 'SHARED=same-value' }),
    ).toEqual([env, env.trim(), 'sk-file-value', 'same-value', json, 'SHARED=same-value']);
    expect(repoFileSecretValues({})).toEqual([]);
    expect(repoFileSecretValues({ 'empty.txt': '', 'blank.txt': '\n' })).toEqual(['\n']);
  });

  it('masks them, leaving values too short to mask', () => {
    const files = { '.env': 'LONG=long-secret\nSHORT=abc\n' };
    const secrets = repoFileSecretValues(files);
    expect(maskSecrets('key long-secret, short abc', secrets)).toBe('key ***, short abc');
    expect(maskSecrets(`cat:\n${files['.env']}`, secrets)).toBe('cat:\n***');
  });

  it("gives the values to mask of a repo's variables and files together, of several repos too", () => {
    const p = paths();
    writeRepoEnv(p, 'repo-a', { FOO: 'bar-value', SHARED: 'same-value' });
    saveRepoFiles(p, 'repo-a', { '.env': 'TOKEN=file-value\nSHARED=same-value' });
    saveRepoFiles(p, 'repo-b', { 'key.txt': 'only-content' });
    expect(repoSecretValues(p, 'repo-a')).toEqual([
      'bar-value',
      'same-value',
      'TOKEN=file-value\nSHARED=same-value',
      'file-value',
    ]);
    expect(repoSecretValues(p, 'repo-b')).toEqual(['only-content']);
    expect(allRepoSecretValues(p, ['repo-a', 'repo-b', 'repo-c']).sort()).toEqual(
      [
        'bar-value',
        'same-value',
        'TOKEN=file-value\nSHARED=same-value',
        'file-value',
        'only-content',
      ].sort(),
    );
    expect(readRepoSecrets(p, 'repo-a')).toEqual({
      vars: { FOO: 'bar-value', SHARED: 'same-value' },
      files: { '.env': 'TOKEN=file-value\nSHARED=same-value' },
      secrets: repoSecretValues(p, 'repo-a'),
    });
    expect(readRepoSecrets(p, 'repo-c')).toEqual({ vars: {}, files: {}, secrets: [] });
  });
});
