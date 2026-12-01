import { homedir } from 'node:os';
import { describe, expect, it } from 'vitest';
import {
  maskSecrets,
  maskSecretsDeep,
  redactForGitHub,
  secretMasker,
  secretStream,
  withJsonEscaped,
} from '../src/github/redact.js';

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

describe('secretStream', () => {
  /** What the stream writes out for `pieces`, flushed at the end. */
  const streamed = (pieces: string[], values: string[]) => {
    const stream = secretStream(values);
    return pieces.map((piece) => stream.write(piece)).join('') + stream.flush();
  };

  /** Every way to cut `text` into two and three pieces. */
  const cuts = (text: string): string[][] => {
    const all: string[][] = [];
    for (let i = 0; i <= text.length; i++) {
      all.push([text.slice(0, i), text.slice(i)]);
      for (let j = i; j <= text.length; j++) {
        all.push([text.slice(0, i), text.slice(i, j), text.slice(j)]);
      }
    }
    return all;
  };

  it('masks a value cut between pieces, wherever the cuts fall', () => {
    const text = 'start token=s3cret-value and again s3cret-value\nend';
    const values = ['s3cret-value'];
    for (const pieces of cuts(text)) {
      expect(streamed(pieces, values)).toBe(maskSecrets(text, values));
    }
  });

  it('masks a longer value whole when a shorter one is its start, wherever the cuts fall', () => {
    const text = 'url=db.example.com:5432/app host=db.example.com.';
    const values = ['db.example.com', 'db.example.com:5432/app'];
    for (const pieces of cuts(text)) {
      expect(streamed(pieces, values)).toBe('url=*** host=***.');
    }
  });

  it('masks values that overlap, and values spread over many small pieces', () => {
    const values = ['abcdef', 'defgh', 'line1\nline2'];
    const text = 'x abcdefgh y defgh z line1\nline2 w';
    expect(streamed([...text], values)).toBe(maskSecrets(text, values));
    for (const pieces of cuts(text)) {
      expect(streamed(pieces, values)).toBe(maskSecrets(text, values));
    }
  });

  it('holds back no more than the end of what arrived, and writes the rest out at once', () => {
    const stream = secretStream(['s3cret']);
    // Five characters may be the start of the value: held back until more arrives.
    expect(stream.write('first line\nsecond ')).toBe('first line\nse');
    expect(stream.write('line s3c')).toBe('cond lin');
    expect(stream.write('ret and on')).toBe('e *** a');
    expect(stream.flush()).toBe('nd on');
    // Writing goes on after a flush.
    expect(stream.write('s3cret')).toBe('');
    expect(stream.flush()).toBe('***');
    expect(stream.flush()).toBe('');
  });

  it('never writes out half of a character outside the BMP', () => {
    const text = 'a 😀 b 😀😀 token=s3cret 😀';
    for (const pieces of cuts(text)) {
      const stream = secretStream(['s3cret']);
      const out = pieces.map((piece) => stream.write(piece));
      out.push(stream.flush());
      for (const part of out) expect(part.isWellFormed()).toBe(true);
      expect(out.join('')).toBe('a 😀 b 😀😀 token=*** 😀');
    }
  });

  it('writes pieces out as they come without values to mask, or only short ones', () => {
    for (const values of [[], ['abc', '']]) {
      const stream = secretStream(values);
      expect(stream.write('abc ')).toBe('abc ');
      expect(stream.write('def')).toBe('def');
      expect(stream.flush()).toBe('');
    }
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

describe('masking structured values and JSON text', () => {
  const SECRET = 'sk-a1b2c3d4';

  it('masks every string of a parsed value, keys and the words to keep left alone', () => {
    const value = {
      status: 'done',
      summary: `used ${SECRET}`,
      [SECRET]: 1,
      list: [`a ${SECRET}`, 2, true, null, 'done'],
      nested: { text: SECRET },
    };
    expect(maskSecretsDeep(value, [SECRET, 'done'], new Set(['done']))).toEqual({
      status: 'done',
      summary: 'used ***',
      [SECRET]: 1,
      list: ['a ***', 2, true, null, 'done'],
      nested: { text: '***' },
    });
    // Nothing to mask: the very same value.
    const plain = { summary: 'nothing here', list: ['x'] };
    expect(maskSecretsDeep(plain, [SECRET])).toBe(plain);
    expect(maskSecretsDeep(plain, [])).toBe(plain);
    // A key such as __proto__ stays a key.
    const proto = JSON.parse(`{"__proto__":"${SECRET}"}`) as Record<string, string>;
    const masked = maskSecretsDeep(proto, [SECRET]);
    expect(Object.getOwnPropertyDescriptor(masked, '__proto__')?.value).toBe('***');
  });

  it('adds each value as a JSON string writes it', () => {
    expect(withJsonEscaped(['plain', 'a "q"\nb'])).toEqual(['plain', 'a "q"\nb', 'a \\"q\\"\\nb']);
    const mask = secretMasker(withJsonEscaped(['line one\nline "two"']));
    expect(mask(JSON.stringify({ text: 'x line one\nline "two" y' }))).toBe('{"text":"x *** y"}');
  });
});
