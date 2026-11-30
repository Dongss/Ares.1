import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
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
 * The service each round of the Run's stages with `serve: true` ran against, in the order of
 * `stageRuns` (oldest first). Its state goes by the round's last `stage.service_ready`,
 * `stage.service_not_ready` or `stage.no_service` event; without one, a round whose log exists is
 * starting its service while it executes in a running Run, and did not get it ready otherwise
 * (stopped before it answered). A round with neither event nor log has not come to its service
 * and is left out, as
 * is a round of a stage without `serve: true`. `logPath`: where the engine writes a round's
 * service log (`Engine.serveLogPath`).
 */
export function stageServices(
  run: Pick<Run, 'template' | 'status'>,
  stageRuns: StageRun[],
  events: Pick<EventRow, 'type' | 'data'>[],
  logPath: (stageRunId: string) => string,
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
    const tail = readTail(logPath(sr.id));
    let state: StageServiceState;
    if (last) state = OUTCOMES.get(last.type) as StageServiceState;
    else if (!tail) continue;
    else if (sr.status === 'executing' && run.status === 'running') state = 'starting';
    else state = 'not_ready';
    const url = state === 'ready' && typeof last?.data.url === 'string' ? last.data.url : null;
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
 * without reading it all; null when it cannot be read (there is none).
 */
function readTail(path: string): { text: string; truncated: boolean } | null {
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
    let text = buf.toString('utf8', 0, read);
    let truncated = length < size;
    // Read from the middle of the file: its first line may be cut, a character too.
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
