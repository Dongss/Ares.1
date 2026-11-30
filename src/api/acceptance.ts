import { readFileSync } from 'node:fs';
import { AcceptanceReportSchema } from '../engine/contracts.js';
import type { Artifact, StageRun } from '../store/types.js';
import type { AcceptanceResultView } from './types.js';

/**
 * What the Run's acceptance rounds found, in the order of `artifacts` (oldest first): each
 * `acceptance` artifact the engine saved, the report as JSON, with the stage and round of its
 * stage run. An artifact whose file is gone or holds no valid report, or of no known stage run, is
 * left out: the dashboard still lists it among the artifacts.
 */
export function acceptanceResults(
  artifacts: Artifact[],
  stageRuns: StageRun[],
): AcceptanceResultView[] {
  const results: AcceptanceResultView[] = [];
  for (const artifact of artifacts) {
    if (artifact.kind !== 'acceptance' || artifact.stageRunId === null) continue;
    const sr = stageRuns.find((s) => s.id === artifact.stageRunId);
    if (!sr) continue;
    const report = AcceptanceReportSchema.safeParse(readJson(artifact.path));
    if (!report.success) continue;
    const { verdict, checks, summary } = report.data;
    results.push({
      artifactId: artifact.id,
      stageRunId: sr.id,
      stageId: sr.stageId,
      round: sr.round,
      verdict,
      checks,
      summary,
    });
  }
  return results;
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}
