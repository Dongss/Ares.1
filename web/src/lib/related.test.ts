import { afterEach, describe, expect, it } from 'vitest';
import { setLang } from '../../../src/i18n.js';
import {
  relatedChoices,
  relatedEditLabel,
  relatedFormChanged,
  relatedFormInit,
  relatedFormTitle,
  relatedHint,
  relatedLabel,
  relatedNoChoices,
  relatedNone,
  relatedOutdatedBy,
  relatedPatch,
  relatedRepos,
  relatedSaveLabel,
  relatedToggled,
} from './related.js';

afterEach(() => setLang('zh'));

const API = { id: 'repo-api', name: 'api' };
const LIB = { id: 'repo-lib', name: 'lib' };
const WEB = { id: 'repo-web', name: 'web' };
const REPOS = [WEB, LIB, API];
/** web, related to lib and api in that order. */
const web = (related: string[] = ['repo-lib', 'repo-api']) => ({ ...WEB, related });

describe('relatedRepos', () => {
  it('names the related repos in the order saved', () => {
    expect(relatedRepos(web(), REPOS)).toEqual([LIB, API]);
    expect(relatedRepos(web(['repo-api', 'repo-lib']), REPOS)).toEqual([API, LIB]);
    expect(relatedRepos(web([]), REPOS)).toEqual([]);
  });

  it('leaves out an id no registered repo has any more, and an id saved twice', () => {
    expect(relatedRepos(web(['repo-gone', 'repo-api', 'repo-api']), REPOS)).toEqual([API]);
    expect(relatedRepos(web(), [WEB])).toEqual([]);
  });
});

describe('relatedChoices', () => {
  it('offers every other registered repo by name, never the repo itself', () => {
    expect(relatedChoices(WEB, REPOS)).toEqual([API, LIB]);
    expect(relatedChoices(API, REPOS)).toEqual([LIB, WEB]);
    expect(relatedChoices(WEB, [WEB])).toEqual([]);
  });
});

describe('the related repos form', () => {
  it('starts from the related repos the card shows', () => {
    expect(relatedFormInit(web(), REPOS)).toEqual(['repo-lib', 'repo-api']);
    expect(relatedFormInit(web(['repo-gone', 'repo-api']), REPOS)).toEqual(['repo-api']);
  });

  it('puts a repo ticked last, and takes one unticked out', () => {
    expect(relatedToggled(['repo-lib'], 'repo-api', true)).toEqual(['repo-lib', 'repo-api']);
    expect(relatedToggled(['repo-lib', 'repo-api'], 'repo-lib', false)).toEqual(['repo-api']);
    // Ticking one ticked, or unticking one not ticked, keeps each once.
    expect(relatedToggled(['repo-lib'], 'repo-lib', true)).toEqual(['repo-lib']);
    expect(relatedToggled(['repo-lib'], 'repo-api', false)).toEqual(['repo-lib']);
  });

  it('saves the ticked repos in the order picked, without one no longer offered', () => {
    const choices = relatedChoices(WEB, REPOS);
    expect(relatedPatch(['repo-api', 'repo-lib'], choices)).toEqual({
      related: ['repo-api', 'repo-lib'],
    });
    expect(relatedPatch([], choices)).toEqual({ related: [] });
    // Removed while the form was open, or the repo itself: the API would refuse it.
    expect(relatedPatch(['repo-gone', 'repo-web', 'repo-lib'], choices)).toEqual({
      related: ['repo-lib'],
    });
  });

  it('tells a change of which repos are related, whatever the order', () => {
    const repo = web();
    expect(relatedFormChanged(['repo-lib', 'repo-api'], repo, REPOS)).toBe(false);
    expect(relatedFormChanged(['repo-api', 'repo-lib'], repo, REPOS)).toBe(false);
    expect(relatedFormChanged(['repo-api'], repo, REPOS)).toBe(true);
    expect(relatedFormChanged([], repo, REPOS)).toBe(true);
    expect(relatedFormChanged([], web([]), REPOS)).toBe(false);
    expect(relatedFormChanged(['repo-lib'], web([]), REPOS)).toBe(true);
    // A repo removed since is neither shown nor saved: no change by itself.
    expect(relatedFormChanged(['repo-api'], web(['repo-gone', 'repo-api']), REPOS)).toBe(false);
    expect(relatedFormChanged(['repo-api', 'repo-gone'], web(['repo-api']), REPOS)).toBe(false);
  });
});

describe('relatedOutdatedBy', () => {
  it('reloads the repos when a removed repo was taken out of related repos, and on no other', () => {
    expect(relatedOutdatedBy({ type: 'repo.related_removed' })).toBe(true);
    expect(relatedOutdatedBy({ type: 'repo.target_fixed' })).toBe(false);
    expect(relatedOutdatedBy({ type: 'run.created' })).toBe(false);
  });
});

describe('related repos texts', () => {
  const texts = () => [
    relatedLabel(),
    relatedNone(),
    relatedEditLabel([]),
    relatedEditLabel([API]),
    relatedHint(),
    relatedFormTitle(),
    relatedNoChoices(),
    relatedSaveLabel(false),
    relatedSaveLabel(true),
  ];

  it('adds the first related repo, and changes those there are', () => {
    expect(relatedLabel()).toBe('相关仓库');
    expect(relatedNone()).toBe('无');
    expect(relatedEditLabel([])).toBe('添加');
    expect(relatedEditLabel([API])).toBe('修改');
    expect(relatedSaveLabel(true)).toBe('保存中…');
    setLang('en');
    expect(relatedLabel()).toBe('Related repos');
    expect(relatedNone()).toBe('None');
    expect(relatedEditLabel([])).toBe('Add');
    expect(relatedEditLabel([API])).toBe('Change');
    expect(relatedSaveLabel(false)).toBe('Save');
  });

  it('leaves no Chinese in English', () => {
    setLang('en');
    for (const text of texts()) {
      expect(text).toBeTruthy();
      expect(text).not.toMatch(/[　-〿一-鿿＀-￯]/);
    }
  });
});
