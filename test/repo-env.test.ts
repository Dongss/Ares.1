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
import { homePaths } from '../src/config/load.js';
import {
  allRepoSecretValues,
  deleteRepoEnv,
  RepoEnvNameSchema,
  RepoEnvSchema,
  readRepoEnv,
  repoEnvFile,
  repoEnvNameProblem,
  repoEnvProblem,
  repoSecretValues,
  writeRepoEnv,
} from '../src/config/repo-env.js';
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
    expect(RepoEnvSchema.parse(env)).toEqual(env);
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
    ]) {
      expect(repoEnvProblem({ FOO: 'bar', [name]: 'value' }), name).toContain(name);
      expect(RepoEnvNameSchema.safeParse(name).success, name).toBe(false);
    }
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
