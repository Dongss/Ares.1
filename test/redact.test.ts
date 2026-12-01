import { homedir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { maskSecrets, redactForGitHub } from '../src/github/redact.js';

describe('redactForGitHub', () => {
  const home = '/Users/me';
  const r = (text: string, h = home) => redactForGitHub(text, h);

  it('turns the home directory at the start of a path into ~, everywhere in the text', () => {
    expect(
      r("ENOENT: no such file, open '/Users/me/.ares1/worktrees/run-1/src/a.ts'\nin /Users/me/x"),
    ).toBe("ENOENT: no such file, open '~/.ares1/worktrees/run-1/src/a.ts'\nin ~/x");
  });

  it('takes the home directory itself where the path ends with it', () => {
    expect(r('/Users/me')).toBe('~');
    expect(r('cd /Users/me; ls "/Users/me" (/Users/me), /Users/me: /Users/me.')).toBe(
      'cd ~; ls "~" (~), ~: ~.',
    );
    expect(r('/Users/me/')).toBe('~/');
  });

  it('leaves other directories alone, even when they start or end the same', () => {
    expect(r('/Users/meg/x /Users/me-2/x /Users/me_x /Users/me.old/x /Users/me3')).toBe(
      '/Users/meg/x /Users/me-2/x /Users/me_x /Users/me.old/x /Users/me3',
    );
    // Not under the home directory: inside another path, or relative.
    expect(r('/mnt/Users/me/x /mnt//Users/me/x ./Users/me/x Users/me/x')).toBe(
      '/mnt/Users/me/x /mnt//Users/me/x ./Users/me/x Users/me/x',
    );
    expect(r('/tmp/ares1-home-1/worktrees/run-1')).toBe('/tmp/ares1-home-1/worktrees/run-1');
  });

  it('accepts a home directory given with a trailing slash', () => {
    expect(r('/Users/me/x', '/Users/me/')).toBe('~/x');
  });

  it('escapes the home directory: its characters mean themselves', () => {
    expect(r('/home/a.b+c (1)/x /home/aXb+c (1)/x', '/home/a.b+c (1)')).toBe(
      '~/x /home/aXb+c (1)/x',
    );
  });

  it('changes nothing without a home directory, or when it is the root', () => {
    const text = '/Users/me/x /etc/hosts C:\\x';
    for (const h of ['', '/', '//', 'C:\\', 'C:', 'relative/dir']) expect(r(text, h)).toBe(text);
  });

  it('handles Windows paths: either separator, escaped backslashes, any case', () => {
    const win = 'C:\\Users\\Me';
    expect(r('at C:\\Users\\Me\\.ares1\\x.ts', win)).toBe('at ~\\.ares1\\x.ts');
    expect(r('c:/users/me/x', win)).toBe('~/x');
    expect(r('"C:\\\\Users\\\\Me\\\\x"', win)).toBe('"~\\\\x"');
    expect(r('C:\\Users\\Meg\\x D:\\Users\\Me\\x', win)).toBe('C:\\Users\\Meg\\x D:\\Users\\Me\\x');
  });

  it("uses this machine's home directory by default", () => {
    expect(redactForGitHub(`${homedir()}/.ares1/x`)).toBe('~/.ares1/x');
  });
});

describe('maskSecrets', () => {
  it('masks every occurrence of each value, leaving shorter ones than four characters', () => {
    expect(maskSecrets('token=s3cret; again s3cret; abc and xyz', ['s3cret', 'abc', 'xy'])).toBe(
      'token=***; again ***; abc and xyz',
    );
    expect(maskSecrets('abcd', ['abcd'])).toBe('***');
    expect(maskSecrets('nothing here', [])).toBe('nothing here');
    expect(maskSecrets('empty', [''])).toBe('empty');
  });

  it('masks a longer value whole when it contains a shorter one, and the shorter one too', () => {
    const values = ['pass', 'my-password-1'];
    expect(maskSecrets('a my-password-1 b pass c password', values)).toBe('a *** b *** c ***word');
    // Each value once, whatever the order or repeats.
    expect(maskSecrets('my-password-1', ['pass', 'pass', 'my-password-1'])).toBe('***');
  });

  it('matches values literally, not as patterns', () => {
    expect(maskSecrets('k=a.b*c+(d)$1 akbbbc+(d)$1', ['a.b*c+(d)$1'])).toBe('k=*** akbbbc+(d)$1');
    expect(maskSecrets('x $& y $$ z', ['$& y $$'])).toBe('x *** z');
    expect(maskSecrets('[^a]|b \\d+', ['[^a]|b', '\\d+'])).toBe('*** \\d+');
    expect(maskSecrets('[^a]|b \\d+\\', ['\\d+\\'])).toBe('[^a]|b ***');
  });
});

describe('redactForGitHub with secrets', () => {
  it('masks the values and turns the home directory into ~', () => {
    expect(
      redactForGitHub(
        'FOO=s3cret-value in /Users/me/.ares1/worktrees/run-1 (s3cret-value)',
        '/Users/me',
        ['s3cret-value', 'abc'],
      ),
    ).toBe('FOO=*** in ~/.ares1/worktrees/run-1 (***)');
  });

  it('masks a value that is a path under the home directory whole', () => {
    expect(
      redactForGitHub('key at /Users/me/.keys/api', '/Users/me', ['/Users/me/.keys/api']),
    ).toBe('key at ***');
  });

  it('masks nothing without secrets, as before', () => {
    expect(redactForGitHub('s3cret /Users/me/x', '/Users/me')).toBe('s3cret ~/x');
  });
});
