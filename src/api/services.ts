import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { maskSecrets } from '../github/redact.js';
import type { EventRow, Run, StageRun } from '../store/types.js';
import type { StageServiceState, StageServiceView } from './types.js';

/** Lines of a service's log the dashboard gets: its end. */
const LOG_LINES = 50;
/** Characters of a service's log the dashboard gets at most, of those lines. */
const LOG_CHARS = 4000;

/** The events that tell how a start of a round's service went. */
const OUTCOMES = new Map<string, StageServiceState>([
  ['stage.service_ready', 'ready'],
  ['stage.service_not_ready', 'not_ready'],
  ['stage.no_service', 'none'],
]);

/**
 * The line `startService` writes to the log once the service answered, with its address; one
 * starting with `$ ` begins each start of it.
 */
const READY_LINE = /^\[ready after \d+ms at (\S+)\]$/;
const START_LINE = '$ ';

/**
 * The address the round's last start of its service answered at, by the end of its log: the
 * ready line after the last start line there; null when the last start did not answer (or its
 * ready line is not in the end).
 */
function readyInLog(log: string): string | null {
  const lines = log.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] as string;
    if (line.startsWith(START_LINE)) return null;
    const ready = READY_LINE.exec(line);
    if (ready) return ready[1] as string;
  }
  return null;
}

/**
 * The service each round of the Run's stages with `serve: true` ran against, in the order of
 * `stageRuns` (oldest first). Its state goes by the round's last `stage.service_ready`,
 * `stage.service_not_ready` or `stage.no_service` event. Without one, a round whose log exists is
 * starting its service while it executes in a running Run; otherwise it goes by its log
 * (`readyInLog`): ready at the address there when its last start answered, as for the Runs from
 * before these events named their round (they had no `stage.service_ready`), and not ready when
 * it was stopped before it answered. A round with neither event nor log has not come to its
 * service and is left out, as is a round of a stage without `serve: true`. `logPath`: where the
 * engine writes a round's service log (`Engine.serveLogPath`). `secrets`: the values of the
 * variables the Run's repo has now, masked in the log's end (`maskSecrets`) although the log was
 * masked as it was written: a value may have been set since.
 */
export function stageServices(
  run: Pick<Run, 'template' | 'status'>,
  stageRuns: StageRun[],
  events: Pick<EventRow, 'type' | 'data'>[],
  logPath: (stageRunId: string) => string,
  secrets: readonly string[] = [],
): StageServiceView[] {
  const serving = new Set(
    run.template.stages
      .filter((s) => (s.kind === 'command' || s.kind === 'acceptance') && s.serve === true)
      .map((s) => s.id),
  );
  if (serving.size === 0) return [];
  const views: StageServiceView[] = [];
  for (const sr of stageRuns) {
    if (!serving.has(sr.stageId)) continue;
    const last = events.findLast((e) => OUTCOMES.has(e.type) && e.data.stageRunId === sr.id);
    const tail = readTail(logPath(sr.id), secrets);
    let state: StageServiceState;
    let url: string | null = null;
    if (last) {
      state = OUTCOMES.get(last.type) as StageServiceState;
      if (state === 'ready' && typeof last.data.url === 'string') url = last.data.url;
    } else if (!tail) continue;
    else if (sr.status === 'executing' && run.status === 'running') state = 'starting';
    else {
      url = readyInLog(tail.text);
      state = url === null ? 'not_ready' : 'ready';
    }
    views.push({
      stageRunId: sr.id,
      stageId: sr.stageId,
      round: sr.round,
      state,
      url,
      log: tail?.text ?? '',
      logTruncated: tail?.truncated ?? false,
    });
  }
  return views;
}

/**
 * The last `LOG_LINES` lines of the file, `LOG_CHARS` characters at most, read from its end
 * without reading it all, `secrets` masked before it is cut to them, so that no cut leaves part
 * of a value; null when it cannot be read (there is none).
 */
function readTail(
  path: string,
  secrets: readonly string[],
): { text: string; truncated: boolean } | null {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch {
    return null;
  }
  try {
    const size = fstatSync(fd).size;
    // UTF-8 takes up to 4 bytes a character.
    const length = Math.min(size, LOG_CHARS * 4);
    const buf = Buffer.alloc(length);
    const read = readSync(fd, buf, 0, length, size - length);
    let text = maskSecrets(buf.toString('utf8', 0, read), secrets);
    let truncated = length < size;
    // Read from the middle of the file: its first line may be cut, a character or a value too.
    if (truncated) text = text.slice(text.indexOf('\n') + 1);
    text = text.replace(/\n+$/, '');
    const lines = text.split('\n');
    if (lines.length > LOG_LINES) {
      text = lines.slice(-LOG_LINES).join('\n');
      truncated = true;
    }
    if (text.length > LOG_CHARS) {
      text = text.slice(-LOG_CHARS);
      truncated = true;
    }
    return { text, truncated };
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}
