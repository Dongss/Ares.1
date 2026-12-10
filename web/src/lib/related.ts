import type { RepoPatchInput } from '../../../src/api/types.js';
import { RELATED_REMOVED_EVENT } from '../../../src/config/flow.js';
import { t } from '../../../src/i18n.js';
import type { EventRow, Repo } from '../../../src/store/types.js';

// A repo's related repos on the dashboard (`Repo.related`, the ids of other registered repos whose
// target branch its Runs' agents get a read-only snapshot of): what the repo card shows of them,
// and the form that picks them, saved by PATCH /api/repos/:id.

/** A registered repo as the related repos' card row and form name it. */
export type RelatedRepo = Pick<Repo, 'id' | 'name'>;

/**
 * The repo's related repos that are still registered, in the order it saved them, each with its
 * name; an id no registered repo has any more is left out.
 */
export function relatedRepos(
  repo: Pick<Repo, 'related'>,
  repos: readonly RelatedRepo[],
): RelatedRepo[] {
  const byId = new Map(repos.map((r) => [r.id, r]));
  const shown: RelatedRepo[] = [];
  for (const id of repo.related) {
    const related = byId.get(id);
    if (related && !shown.some((r) => r.id === id)) shown.push({ id, name: related.name });
  }
  return shown;
}

/** The repos the form offers: every other registered repo, by name; never the repo itself. */
export function relatedChoices(
  repo: Pick<Repo, 'id'>,
  repos: readonly RelatedRepo[],
): RelatedRepo[] {
  return repos
    .filter((r) => r.id !== repo.id)
    .map((r) => ({ id: r.id, name: r.name }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The form's ticked repos to start from, by id: the related repos the card shows. */
export function relatedFormInit(
  repo: Pick<Repo, 'related'>,
  repos: readonly RelatedRepo[],
): string[] {
  return relatedRepos(repo, repos).map((r) => r.id);
}

/**
 * The ticked repos after ticking (`on`) or unticking one: a repo ticked goes last, so that the
 * repos keep the order they were picked in; ticking one already ticked changes nothing.
 */
export function relatedToggled(selected: readonly string[], id: string, on: boolean): string[] {
  const rest = selected.filter((s) => s !== id);
  return on ? [...rest, id] : rest;
}

/**
 * The body of PATCH /api/repos/:id for the ticked repos, `related` only: their ids in the order
 * they were picked, without one no longer offered (removed while the form was open), which the
 * API would refuse.
 */
export function relatedPatch(
  selected: readonly string[],
  choices: readonly RelatedRepo[],
): Pick<RepoPatchInput, 'related'> {
  const offered = new Set(choices.map((c) => c.id));
  return { related: selected.filter((id) => offered.has(id)) };
}

/**
 * Whether saving the form would change which repos are related to the repo, whatever the order:
 * the ticked repos still offered against the related repos the card shows.
 */
export function relatedFormChanged(
  selected: readonly string[],
  repo: Pick<Repo, 'id' | 'related'>,
  repos: readonly RelatedRepo[],
): boolean {
  const next = new Set(relatedPatch(selected, relatedChoices(repo, repos)).related);
  const saved = new Set(relatedFormInit(repo, repos));
  return next.size !== saved.size || [...next].some((id) => !saved.has(id));
}

/**
 * Whether a live event changes some repo's related repos without a save of this browser: a repo
 * removed elsewhere and taken out of them (`repo.related_removed`).
 */
export function relatedOutdatedBy(e: Pick<EventRow, 'type'>): boolean {
  return e.type === RELATED_REMOVED_EVENT;
}

/** The name of the card's row. */
export function relatedLabel(): string {
  return t({ zh: '相关仓库', en: 'Related repos' });
}

/** The card's row for a repo with no related repos. */
export function relatedNone(): string {
  return t({ zh: '无', en: 'None' });
}

/** The card's button opening the form: adding the first, or changing those it has. */
export function relatedEditLabel(shown: readonly RelatedRepo[]): string {
  return shown.length === 0 ? t({ zh: '添加', en: 'Add' }) : t({ zh: '修改', en: 'Change' });
}

/** What related repos are for, under the card's row. */
export function relatedHint(): string {
  return t({
    zh: '这个仓库的 Run 里，Agent 会拿到每个相关仓库目标分支的只读快照，照着它们的代码改这个仓库（比如前端照着后端的接口）；相关仓库本身不会被改动。',
    en: "In this repo's Runs, the agents get a read-only snapshot of each related repo's target branch, to change this repo by their code (a frontend by its backend's API, say); the related repos themselves are never changed.",
  });
}

/** The heading of the card's form. */
export function relatedFormTitle(): string {
  return t({ zh: '设置相关仓库', en: 'Set the related repos' });
}

/** The form's note when no other repo is registered to pick. */
export function relatedNoChoices(): string {
  return t({
    zh: '没有其他已登记的仓库可选：先登记相关的仓库，再回来勾选。',
    en: 'No other repo is registered to pick: register the related repos first, then come back to tick them.',
  });
}

/** The form's save button, while saving or not. */
export function relatedSaveLabel(busy: boolean): string {
  return busy ? t({ zh: '保存中…', en: 'Saving…' }) : t({ zh: '保存', en: 'Save' });
}
