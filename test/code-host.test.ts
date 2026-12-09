import { describe, expect, it } from 'vitest';
import { CHECK_LOG_TAIL_CHARS, CHECK_LOG_TAIL_LINES, logTail } from '../src/host/code-host.js';

const ESC = String.fromCharCode(27);
const BOM = String.fromCharCode(0xfeff);

describe('logTail', () => {
  it('gives the text of a log as a terminal shows it', () => {
    const log = [
      `${BOM}${ESC}[36;1mRun npm test${ESC}[0m`,
      // A progress bar written over: as it was written last.
      'Downloading 10%\rDownloading 55%\rDownloading 100%',
      // GitLab's section markers: what comes before the line is erased goes.
      `section_start:1700000000:step_script\r${ESC}[0K${ESC}[0K${ESC}[36;1mExecuting "step_script"${ESC}[0;m`,
      `${ESC}[31mFAIL${ESC}[0m test/a.test.ts`,
      `section_end:1700000001:step_script\r${ESC}[0K`,
      `${ESC}]0;a window title${String.fromCharCode(7)}Done in 3s`,
      // Windows line ends.
      'exit code 1\r',
      '',
      '   ',
    ].join('\n');
    expect(logTail(log)).toBe(
      [
        'Run npm test',
        'Downloading 100%',
        'Executing "step_script"',
        'FAIL test/a.test.ts',
        'Done in 3s',
        'exit code 1',
      ].join('\n'),
    );
  });

  it('keeps the last lines', () => {
    const lines = Array.from({ length: CHECK_LOG_TAIL_LINES + 50 }, (_, i) => `line ${i}`);
    const tail = logTail(lines.join('\n')) ?? '';
    expect(tail.split('\n')).toEqual(lines.slice(-CHECK_LOG_TAIL_LINES));
  });

  it('keeps the last characters from the start of a line, so no line is cut in half', () => {
    // A secret on a line the cut would fall in: the whole line goes, not its head only.
    const long = Array.from({ length: 150 }, (_, i) => `${i} TOKEN=s3cr3t-value ${'x'.repeat(40)}`);
    const tail = logTail(long.join('\n')) ?? '';
    expect(tail.length).toBeLessThanOrEqual(CHECK_LOG_TAIL_CHARS);
    expect(tail.length).toBeGreaterThan(CHECK_LOG_TAIL_CHARS - 100);
    for (const line of tail.split('\n')) expect(long).toContain(line);
    expect(tail.endsWith(long.at(-1) ?? '')).toBe(true);
  });

  it('cuts a last line longer than that alone, never between the halves of a character', () => {
    const line = `${'😀'.repeat(CHECK_LOG_TAIL_CHARS)}end`;
    const tail = logTail(`first\n${line}`) ?? '';
    expect(tail.length).toBeLessThanOrEqual(CHECK_LOG_TAIL_CHARS);
    expect(tail.endsWith('end')).toBe(true);
    expect(tail.startsWith('😀')).toBe(true);
  });

  it('is null for a log with nothing in it', () => {
    expect(logTail('')).toBeNull();
    expect(logTail(`${BOM}\n  \n${ESC}[0m\n`)).toBeNull();
    expect(logTail(`section_end:1:x\r${ESC}[0K`)).toBeNull();
  });
});
