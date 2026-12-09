import {
  ciCheckLink,
  type TargetCi,
  type TargetCiCheck,
  type TargetCiState,
} from '../../../src/config/flow.js';
import { join, t } from '../../../src/i18n.js';
import { formatTime, shortSha, type Tone } from './format.js';

// The CI of a repo's target branch on its code host (`targetCiOf`, the API's `targetCi`): what the
// Repos page says under the repo, and the Events page's texts of `repo.target_ci`, share these
// words. So do the texts that name the failed checks of a target branch broken by that CI
// (`ChecksText`), each linked to where to see it.

/** A failed CI check as the dashboard names it: linked where it can be (`targetCiCheckHref`). */
export interface CheckLink {
  name: string;
  /** Its link when it is a web page; null for none. */
  href: string | null;
}

/** `checks` as the dashboard names them, in their order. */
export function checkLinks(checks: readonly Pick<TargetCiCheck, 'name' | 'url'>[]): CheckLink[] {
  return checks.map((check) => ({ name: check.name, href: targetCiCheckHref(check) }));
}

/**
 * A text that names the failed CI checks a target branch broke by: `before` them, the checks
 * each linked where it can be, joined as the language joins a list (`join`), then `after`.
 * `checks` is empty when they cannot be named one by one (an event recorded before they were
 * kept, or a phase other than ci): `before` is then the whole text, any names in it.
 */
export interface ChecksText {
  before: string;
  checks: CheckLink[];
  after: string;
}

/** Stands for the names while a sentence is split around them; no text holds it. */
const NAMES = '\u0000';

/**
 * The `ChecksText` of `sentence`, a sentence given the names of the failed checks: split around
 * them when `checks` names them one by one, else `sentence(names)` as a whole, `names` being what
 * was recorded (`command`, the names joined).
 */
export function checksText(
  sentence: (names: string) => string,
  names: string,
  checks: readonly Pick<TargetCiCheck, 'name' | 'url'>[] | undefined,
): ChecksText {
  if (!checks || checks.length === 0) return { before: sentence(names), checks: [], after: '' };
  const [before = '', after = ''] = sentence(NAMES).split(NAMES);
  return { before, checks: checkLinks(checks), after };
}

/** A `ChecksText` without links: on a card that is a link as a whole, in a test. */
export function checksPlain(text: ChecksText): string {
  return `${text.before}${join(text.checks.map((c) => c.name))}${text.after}`;
}

/** The label of the Repos page's line on the CI of the repo's target branch. */
export function targetCiLabel(): string {
  return t({ zh: '目标分支的 CI', en: 'Target branch CI' });
}

/** How the checks stand as a whole, in a word or two: what the badge says. */
export function targetCiStateLabel(state: TargetCiState): string {
  switch (state) {
    case 'none':
      return t({ zh: '没有检查', en: 'no checks' });
    case 'pending':
      return t({ zh: '运行中', en: 'running' });
    case 'passed':
      return t({ zh: '通过', en: 'passed' });
    case 'failed':
      return t({ zh: '失败', en: 'failed' });
  }
}

/** The badge's tone: red once failed, green once passed, running while pending. */
export function targetCiTone(state: TargetCiState): Tone {
  switch (state) {
    case 'none':
      return 'muted';
    case 'pending':
      return 'active';
    case 'passed':
      return 'success';
    case 'failed':
      return 'danger';
  }
}

/**
 * 「提交 abc12345，从 12-07 09:30 起」 / "commit abc12345, since 12-07 09:30": the commit the target
 * branch pointed at on the code host, and since when its CI has stood so (the time it was
 * recorded).
 */
export function targetCiWhere(ci: Pick<TargetCi, 'commit' | 'at'>, now = new Date()): string {
  const at = formatTime(ci.at, now);
  return t({
    zh: `提交 ${shortSha(ci.commit)}，从 ${at} 起`,
    en: `commit ${shortSha(ci.commit)}, since ${at}`,
  });
}

/**
 * The title of the failed checks listed under the badge: all of them once failed, those failed
 * so far while the others still run; null when none failed.
 */
export function targetCiFailedTitle(ci: Pick<TargetCi, 'state' | 'failed'>): string | null {
  if (ci.failed.length === 0) return null;
  return ci.state === 'pending'
    ? t({ zh: '已经失败的检查（其余还在跑）：', en: 'Failed so far (the others still run):' })
    : t({ zh: '失败的检查：', en: 'Failed checks:' });
}

/**
 * The link to a check, only when it is a web page (http or https, `ciCheckLink`): a commit
 * status's link is whatever the service that set it gave, and a link of another scheme must not
 * run in the dashboard. null for none.
 */
export function targetCiCheckHref(check: Pick<TargetCiCheck, 'url'>): string | null {
  return ciCheckLink(check.url);
}

/** The title of the failed checks an event lists under its text, each linked where it can be. */
export function failedChecksTitle(): string {
  return t({ zh: '失败的检查：', en: 'Failed checks: ' });
}
