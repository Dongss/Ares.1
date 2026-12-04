// Editing the Master's own YAML files (config.yaml, agents.yaml) for the dashboard, and saving
// them once the result loads: what `edit.ts` and `edit-agents.ts` share.
//
// The files are the user's as much as the dashboard's, so an edit leaves everything else as it
// is written: top-level sections it does not touch stay byte for byte, and in those it touches
// the other entries and every comment stay. An entry edited where it already is keeps the nodes,
// and so the comments, of the lines that stay (`syncMap`).
//
// Saving writes the edited text to a file beside the original, has the caller load it as the
// Master would, and only then lets it take the original's place in one rename, so nothing ever
// reads it half written.

import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  Document,
  isMap,
  isNode,
  isPair,
  isScalar,
  isSeq,
  type Node,
  Pair,
  parseDocument,
  YAMLMap,
} from 'yaml';
import { t } from '../i18n.js';
import { errorMessage } from '../util.js';
import { ConfigError } from './load.js';

// ---------------------------------------------------------------------------
// The edit
// ---------------------------------------------------------------------------

export type FieldValue = string | number | boolean | readonly string[] | Fields;
export interface Fields {
  [field: string]: FieldValue;
}

/** Options of the text written: long values stay on one line, as they were. */
const STRINGIFY = { lineWidth: 0 } as const;

/**
 * The fields of a request body that go into an entry, in the order of `fields`: those given, the
 * mappings among them (`nested`, by field: their own fields in order) picked the same way. null
 * and an empty mapping are as good as left out.
 */
export function pickFields(
  given: object,
  fields: readonly string[],
  nested: Readonly<Record<string, readonly string[]>> = {},
): Fields {
  const picked: Fields = {};
  for (const field of fields) {
    const value: unknown = (given as Record<string, unknown>)[field];
    if (value === undefined || value === null) continue;
    const inner = nested[field];
    if (inner && typeof value === 'object') {
      const fields = pickFields(value, inner);
      if (Object.keys(fields).length > 0) picked[field] = fields;
    } else if (!inner) {
      picked[field] = value as FieldValue;
    }
  }
  return picked;
}

/**
 * What an edit does to a parsed file (`editYaml`): changes `doc` and returns the top-level
 * sections whose values it changed, each one of the `sections` it was given.
 */
export type YamlEdit = (doc: Document) => Set<string>;

/**
 * `text` (the file named `file`, for the messages) with `edit` applied, the top-level `sections`
 * it may touch written anew when it touches them and the rest of the text as it was. When the
 * top level is not one that can be kept so (a flow mapping, say), the whole document is written
 * anew. `compact`: lists in flow style written without spaces inside the brackets (`[coding]`).
 * Throws a ConfigError when the text is not valid YAML; `edit` may throw one too. The result is
 * not validated: that is the caller's.
 */
export function editYaml(
  text: string,
  file: string,
  sections: readonly string[],
  edit: YamlEdit,
  compact = false,
): string {
  return spliced(text, file, sections, edit, compact) ?? rewritten(text, file, edit, compact);
}

/** `text` parsed, as the file named `file`; a ConfigError when it is not valid YAML. */
export function parseYamlText(text: string, file: string): Document {
  const doc = parseDocument(text);
  const [error] = doc.errors;
  if (error) {
    throw new ConfigError(
      t({
        zh: `${file} 不是合法的 YAML：${error.message}`,
        en: `${file} is not valid YAML: ${error.message}`,
      }),
    );
  }
  return doc;
}

/** The whole document written anew: when the top level is not one that `spliced` can keep. */
function rewritten(text: string, file: string, edit: YamlEdit, compact: boolean): string {
  const doc = parseYamlText(text, file);
  edit(doc);
  return doc.toString({ ...STRINGIFY, flowCollectionPadding: !compact });
}

/** Where a top-level section is in the text, and the comment lines it ends with. */
interface Region {
  start: number;
  end: number;
  trailing: string;
}

/**
 * The edit with only the sections it touches written anew, and the rest of the text as it was:
 * the yaml package would otherwise realign the comments at the ends of lines everywhere, and
 * indent the comments that end a section (often a commented-out section after it) as if they
 * were inside it. The comment lines at the end of a touched section are kept as written too.
 * null when the top level is not a block mapping, or the result does not read back the same.
 */
function spliced(
  text: string,
  file: string,
  sections: readonly string[],
  edit: YamlEdit,
  compact: boolean,
): string | null {
  const doc = parseYamlText(text, file);
  const top = doc.contents;
  if (top !== null && !(isMap(top) && !top.flow)) return null;
  const original = top ? [...top.items] : [];
  const isSection = (pair: Pair) => sections.includes(keyName(pair));
  const regions = new Map<Pair, Region>();
  for (const pair of original) {
    if (!isScalar(pair.key) || !pair.key.range) return null;
    const value = isNode(pair.value) ? pair.value : null;
    const start = pair.key.range[0];
    const end = value?.range ? value.range[2] : pair.key.range[2];
    const trailing = isSection(pair) ? detachTrailing(text, value, end) : '';
    regions.set(pair, { start, end, trailing });
  }

  const touched = edit(doc);
  const indent = detectIndent(text, original);
  try {
    let out = '';
    let at = 0;
    for (const pair of original) {
      const region = regions.get(pair) as Region;
      out += text.slice(at, region.start);
      const written = text.slice(region.start, region.end);
      const changed = isSection(pair) && touched.has(keyName(pair));
      const rendered = changed && renderPair(pair, indent, compact) + region.trailing;
      out += rendered ? matchEnd(rendered, written) : written;
      at = region.end;
    }
    out += text.slice(at);
    const root = doc.contents;
    for (const pair of isMap(root) ? root.items : []) {
      if (!original.includes(pair)) out = separated(out) + renderPair(pair, indent, compact);
    }

    const check = parseDocument(out);
    if (check.errors.length > 0 || !isDeepStrictEqual(check.toJS(), doc.toJS())) return null;
    return out;
  } catch {
    // An alias in a section to an anchor outside it, say: the whole document then.
    return null;
  }
}

/**
 * The comment lines a section ends with, as written, taken off the nodes they belong to so that
 * the section's new text does not have them twice: the comments after the last item of each
 * block collection on the way to the section's last value, and that value's own lines after it.
 */
function detachTrailing(text: string, value: Node | null, end: number): string {
  if (!value) return '';
  const path: Node[] = [value];
  for (let node: unknown = value; (isMap(node) || isSeq(node)) && !node.flow; ) {
    const last = node.items.at(-1);
    node = isPair(last) ? (last.value ?? last.key) : last;
    if (!isNode(node)) break;
    path.push(node);
  }
  const leaf = path.at(-1) as Node;
  if (!leaf.range) return '';
  for (const node of path.slice(0, -1)) node.comment = undefined;
  const lineEnd = text.indexOf('\n', leaf.range[1]);
  const sameLine = text.slice(leaf.range[1], lineEnd < 0 ? text.length : lineEnd);
  // A comment on the value's own line stays with it.
  if (leaf.comment) leaf.comment = sameLine.includes('#') ? leaf.comment.split('\n')[0] : undefined;
  return lineEnd < 0 || lineEnd + 1 >= end ? '' : text.slice(lineEnd + 1, end);
}

/** The new text of a section, ending in a line break only when the old one did. */
function matchEnd(rendered: string, written: string): string {
  return rendered.endsWith('\n') && !written.endsWith('\n') ? rendered.slice(0, -1) : rendered;
}

/**
 * One top-level item on its own; the comments above it stay in the text before it. `compact`:
 * lists on one line without spaces inside the brackets (`[coding]`), as for what the edit makes.
 */
function renderPair(pair: Pair, indent: number, compact = false): string {
  let key = pair.key;
  if (isScalar(pair.key)) {
    const clone = pair.key.clone();
    clone.commentBefore = undefined;
    clone.spaceBefore = undefined;
    key = clone;
  }
  const map = new YAMLMap();
  map.items = [new Pair(key, pair.value)];
  const single = new Document();
  single.contents = map;
  return single.toString({ ...STRINGIFY, indent, flowCollectionPadding: !compact });
}

/** The text with a blank line at its end, for a section added after it. */
function separated(text: string): string {
  if (text.trim() === '') return text;
  const ended = text.endsWith('\n') ? text : `${text}\n`;
  return ended.endsWith('\n\n') ? ended : `${ended}\n`;
}

/** How far the document indents a mapping in a top-level section; 2 when nothing says. */
function detectIndent(text: string, items: Pair[]): number {
  for (const pair of items) {
    const first = isMap(pair.value) && !pair.value.flow ? pair.value.items[0]?.key : undefined;
    if (!isNode(first) || !first.range) continue;
    const column = first.range[0] - (text.lastIndexOf('\n', first.range[0] - 1) + 1);
    if (column >= 1 && column <= 8) return column;
  }
  return 2;
}

// ---------------------------------------------------------------------------
// One entry of a section
// ---------------------------------------------------------------------------

/**
 * `text` (the file named `file`) with the entry `key` of the top-level mapping `section` holding
 * exactly `fields` (`setSectionEntry`), or removed when `fields` is null. Only that entry's lines
 * change: the other entries, the comments between them and the rest of the file stay byte for
 * byte, which matters when the section is most of the file (agents.yaml's `agents`), since the
 * yaml package ties the comments between two entries to the one before and writing the section
 * anew would realign or re-indent them all. Inside the entry, only the lines of the fields that
 * change do (`fieldSplices`) when it is laid out the same way. A new entry goes after the last,
 * set off by a blank line when the last is; a removed one goes with the comment lines right above
 * it. When the
 * section is not laid out so (missing, empty, in flow style, its entries not one per line in one
 * column), or for the last entry removed, the section is written anew (`editYaml`). Throws a
 * ConfigError when the text is not valid YAML or what it needs to write into is not a mapping.
 */
export function editSectionEntry(
  text: string,
  file: string,
  section: string,
  key: string,
  fields: Fields | null,
): string {
  const edit: YamlEdit = (doc) => setSectionEntry(doc, file, section, key, fields);
  return (
    splicedEntry(text, file, section, key, fields) ?? editYaml(text, file, [section], edit, true)
  );
}

/**
 * Makes the entry `key` of the top-level mapping `section` hold exactly `fields`, or removes it
 * when `fields` is null. The section is made when missing or empty; an entry already there keeps
 * its nodes (`syncMap`), a new one goes last. Returns the sections changed.
 */
export function setSectionEntry(
  doc: Document,
  file: string,
  section: string,
  key: string,
  fields: Fields | null,
): Set<string> {
  if (!fields) {
    const map = mapAt(doc.contents, section);
    const index = map ? indexOf(map, key) : -1;
    if (!map || index < 0) return new Set();
    // The entry goes with what yaml counts as its own: the comments above it, on its lines and
    // inside it.
    map.items.splice(index, 1);
    return new Set([section]);
  }
  const map = childMap(doc, rootMap(doc, file), section, section, file);
  // A block mapping cannot go in a flow one.
  map.flow = false;
  const entry = map.items[indexOf(map, key)];
  if (entry && isMap(entry.value)) syncMap(doc, entry.value, fields);
  else if (entry) entry.value = replacing(entry.value, createValueNode(doc, fields));
  else {
    const node = doc.createNode(key);
    // Set off by a blank line when the last entry is from the one before it.
    const last = map.items.length > 1 ? map.items.at(-1)?.key : undefined;
    node.spaceBefore = isNode(last) && last.spaceBefore === true;
    map.items.push(new Pair(node, createValueNode(doc, fields)));
  }
  return new Set([section]);
}

/** Where an item of a block mapping is in the text. */
interface ItemRegion {
  pair: Pair;
  /** The start of its key's line. */
  start: number;
  /**
   * Just after its last line: the lines after its value go with it while they are comments
   * indented deeper than its key (a comment continued below a value); blank lines and comments
   * no deeper than the key go with what follows.
   */
  end: number;
  /** The start of the comment lines right above its key, in its key's column; `start` if none. */
  headerStart: number;
}

/** A block mapping whose items are each on lines of their own, their keys in one column. */
interface MapLayout {
  /** The column of the items' keys. */
  column: number;
  items: ItemRegion[];
}

/**
 * The items of the block mapping `map` in the text, which has them between `floor` (the start of
 * the line after the one with the mapping's own key) and `limit` (the start of the line of what
 * follows the mapping); null when they are not laid out so (`MapLayout`).
 */
function mapLayout(text: string, map: YAMLMap, floor: number, limit: number): MapLayout | null {
  if (map.flow || map.items.length === 0) return null;
  let column = -1;
  const starts: number[] = [];
  for (const pair of map.items) {
    if (!isScalar(pair.key) || !pair.key.range) return null;
    const at = pair.key.range[0];
    const start = lineStart(text, at);
    if (text.slice(start, at).trim() !== '' || (column >= 0 && at - start !== column)) return null;
    if (start < floor || start >= limit) return null;
    column = at - start;
    starts.push(start);
  }

  const items: ItemRegion[] = [];
  let above = floor;
  map.items.forEach((pair, i) => {
    const start = starts[i] as number;
    let end = nextLine(text, start);
    for (let at = end; at < (starts[i + 1] ?? limit); at = nextLine(text, at)) {
      const line = lineAt(text, at);
      const loose = line.trim() === '' || (isComment(line) && indentOf(line) <= column);
      if (!loose) end = nextLine(text, at);
    }
    let headerStart = start;
    while (headerStart > above) {
      const from = lineStart(text, headerStart - 1);
      const line = lineAt(text, from);
      if (!isComment(line) || indentOf(line) !== column) break;
      headerStart = from;
    }
    items.push({ pair, start, end, headerStart });
    above = end;
  });
  return { column, items };
}

/**
 * The section's entries in the text, with how far an entry's own mapping is indented from its key
 * (2 when nothing says); null when the section is not laid out so (`mapLayout`).
 */
function sectionLayout(
  text: string,
  doc: Document,
  section: string,
): (MapLayout & { indent: number }) | null {
  const top = doc.contents;
  if (!isMap(top) || top.flow) return null;
  const index = indexOf(top, section);
  const sectionKey = top.items[index]?.key;
  const map = top.items[index]?.value;
  if (!isScalar(sectionKey) || !sectionKey.range || !isMap(map)) return null;
  const next = top.items[index + 1]?.key;
  if (next !== undefined && !(isScalar(next) && next.range)) return null;
  const limit = isScalar(next) && next.range ? lineStart(text, next.range[0]) : text.length;
  const layout = mapLayout(text, map, nextLine(text, sectionKey.range[0]), limit);
  if (!layout) return null;

  let indent = 2;
  for (const { pair } of layout.items) {
    const first = isMap(pair.value) && !pair.value.flow ? pair.value.items[0]?.key : undefined;
    if (!isNode(first) || !first.range) continue;
    const deeper = first.range[0] - lineStart(text, first.range[0]) - layout.column;
    if (deeper >= 1 && deeper <= 8) indent = deeper;
    break;
  }
  return { ...layout, indent };
}

/** The edit of one entry with only its lines changed; null when `sectionLayout` cannot tell. */
function splicedEntry(
  text: string,
  file: string,
  section: string,
  key: string,
  fields: Fields | null,
): string | null {
  const doc = parseYamlText(text, file);
  const layout = sectionLayout(text, doc, section);
  if (!layout) return null;
  const { column, indent, items } = layout;
  const index = items.findIndex((item) => keyName(item.pair) === key);
  const entry = items[index];
  // What the file should read as afterwards: anything else is thrown away.
  const expected = parseYamlText(text, file);
  setSectionEntry(expected, file, section, key, fields);
  const checked = (out: string | null): string | null => {
    if (out === null) return null;
    try {
      const check = parseDocument(out);
      if (check.errors.length > 0 || !isDeepStrictEqual(check.toJS(), expected.toJS())) return null;
    } catch {
      return null;
    }
    return out;
  };

  if (!fields) {
    if (!entry) return text;
    // The section would be left empty, which is written `{}`.
    if (items.length === 1) return null;
    return checked(withoutEntry(text, entry, index === 0));
  }
  if (!entry) {
    const last = items.at(-1) as ItemRegion;
    // Set off by a blank line when the last entry is from the one before it.
    const blankBefore = items.length > 1 && text.slice(0, last.headerStart).endsWith('\n\n');
    const before = text.slice(0, last.end);
    const pair = new Pair(doc.createNode(key), createValueNode(doc, fields));
    return checked(
      (before.endsWith('\n') ? before : `${before}\n`) +
        (blankBefore ? '\n' : '') +
        indented(renderPair(pair, indent, true), column) +
        text.slice(last.end),
    );
  }

  // Field by field first: the lines of the fields that stay as they were are kept as written.
  const value = entry.pair.value;
  if (isMap(value)) {
    const floor = nextLine(text, entry.start);
    const splices = fieldSplices(text, doc, value, floor, entry.end, fields, indent);
    const out = splices && checked(applySplices(text, splices));
    if (out) return out;
  }
  // Else the entry written anew, with the comment lines it ends with as written.
  const trailing = detachTrailing(text, isNode(value) ? value : null, entry.end);
  if (isMap(value)) syncMap(doc, value, fields);
  else entry.pair.value = replacing(value, createValueNode(doc, fields));
  const written = text.slice(entry.start, entry.end);
  const rendered = indented(renderPair(entry.pair, indent), column) + trailing;
  return checked(text.slice(0, entry.start) + matchEnd(rendered, written) + text.slice(entry.end));
}

/** Text from `from` to `to` replaced by `insert`. */
type Splice = [from: number, to: number, insert: string];

/** `text` with the splices made; they may touch but not overlap. */
function applySplices(text: string, splices: readonly Splice[]): string {
  // From the end, so that the offsets before stay right; at one offset, what is removed goes
  // first, so that what is put there is not removed with it.
  const ordered = [...splices].sort((a, b) => b[0] - a[0] || b[1] - a[1]);
  let out = text;
  for (const [from, to, insert] of ordered) out = out.slice(0, from) + insert + out.slice(to);
  return out;
}

/**
 * The splices that make the block mapping `map` (between `floor` and `limit`, as `mapLayout`
 * takes them) hold exactly `fields`, touching only the lines of the fields that change: a field
 * left out goes with the comment lines right above it; a value that changes is replaced where it
 * is written, on one line, the comment after it kept in its column when there is room (a mapping
 * written in block style is gone through the same way); a new field goes after the fields before
 * it in the order of `fields`, a mapping of its own indented by `indent`. null when something is
 * not laid out so, or a value cannot be written on one line.
 */
function fieldSplices(
  text: string,
  doc: Document,
  map: YAMLMap,
  floor: number,
  limit: number,
  fields: Fields,
  indent: number,
): Splice[] | null {
  const layout = mapLayout(text, map, floor, limit);
  if (!layout) return null;
  const { column, items } = layout;
  const splices: Splice[] = [];
  for (const item of items) {
    const name = keyName(item.pair);
    const old = item.pair.value;
    if (!Object.hasOwn(fields, name)) {
      splices.push([item.headerStart, item.end, '']);
      continue;
    }
    const value = fields[name] as FieldValue;
    if (!isNode(old) || !old.range) return null;
    if (isDeepStrictEqual(old.toJS(doc), value)) continue;
    if (isMap(old) && !old.flow && isFields(value)) {
      const floor = nextLine(text, item.start);
      const inner = fieldSplices(text, doc, old, floor, item.end, value, indent);
      if (!inner) return null;
      splices.push(...inner);
      continue;
    }
    if ((isMap(old) || isSeq(old)) && !old.flow) return null;
    const written = text.slice(old.range[0], old.range[1]);
    const inline = inlineValue(value, written);
    if (inline === null) return null;
    splices.push(valueSplice(text, old.range[0], old.range[1], inline));
  }

  // New fields, each after the field given before it that the mapping has.
  const at = new Map(items.map((item) => [keyName(item.pair), item.end]));
  let anchor = (items[0] as ItemRegion).headerStart;
  let pending = '';
  const flush = () => {
    if (pending === '') return;
    const broken = anchor === 0 || text[anchor - 1] === '\n';
    splices.push([anchor, anchor, (broken ? '' : '\n') + pending]);
    pending = '';
  };
  for (const [name, value] of Object.entries(fields)) {
    const end = at.get(name);
    if (end !== undefined) {
      flush();
      anchor = end;
      continue;
    }
    const pair = new Pair(doc.createNode(name), createValueNode(doc, value));
    pending += indented(renderPair(pair, indent, true), column);
  }
  flush();
  return splices;
}

/**
 * `value` written on one line as a value of a block mapping, in flow style when a list or a
 * mapping; a list keeps spaces inside its brackets when `written` (the value it replaces) had
 * them. null when it takes more than one line.
 */
function inlineValue(value: FieldValue, written: string): string | null {
  const doc = new Document(value);
  const top = doc.contents;
  let padded = false;
  if (isMap(top) || isSeq(top)) {
    const items = isMap(top) ? top.items.map((pair) => pair.value) : top.items;
    if (items.some((item) => isMap(item) || isSeq(item))) return null;
    top.flow = true;
    padded = isMap(top) || /^[[{]\s/.test(written);
  }
  const out = doc.toString({ ...STRINGIFY, flowCollectionPadding: padded }).trimEnd();
  return out.includes('\n') ? null : out;
}

/**
 * The splice that writes `inline` in place of the value from `from` to `to`, keeping a comment
 * after it on its line in its column when there is room, one space after the value at least.
 */
function valueSplice(text: string, from: number, to: number, inline: string): Splice {
  const gap = /^( +)#/.exec(text.slice(to, nextLine(text, to)));
  if (!gap) return [from, to, inline];
  const spaces = gap[1] as string;
  const room = Math.max(1, to - from + spaces.length - inline.length);
  return [from, to + spaces.length, inline + ' '.repeat(room)];
}

/**
 * The text without the entry and the comment lines right above it, leaving one blank line where
 * there were blank lines on both sides, and none after the section's key for its first entry.
 */
function withoutEntry(text: string, entry: ItemRegion, first: boolean): string {
  let before = text.slice(0, entry.headerStart);
  let after = text.slice(entry.end);
  const blankBefore = before.endsWith('\n\n');
  if ((blankBefore || first) && after.startsWith('\n')) after = after.slice(1);
  else if (blankBefore && after === '') before = before.slice(0, -1);
  return before + after;
}

/** Every line of `text` that has something on it, indented by `column` more spaces. */
function indented(text: string, column: number): string {
  const pad = ' '.repeat(column);
  return text.replace(/^(?=[^\n])/gm, pad);
}

/** The start of the line `offset` is on. */
function lineStart(text: string, offset: number): number {
  return text.lastIndexOf('\n', offset - 1) + 1;
}

/** The start of the line after the one `offset` is on; the text's length on the last line. */
function nextLine(text: string, offset: number): number {
  const end = text.indexOf('\n', offset);
  return end < 0 ? text.length : end + 1;
}

/** The line starting at `start`, without its line break. */
function lineAt(text: string, start: number): string {
  const end = text.indexOf('\n', start);
  return text.slice(start, end < 0 ? text.length : end);
}

const isComment = (line: string) => line.trimStart().startsWith('#');
const indentOf = (line: string) => line.length - line.trimStart().length;

/**
 * A node for `value`, written as the files are usually written by hand: a list of plain values
 * on one line (`tags: [coding]`), a mapping in block style.
 */
export function createValueNode(doc: Document, value: FieldValue): Node {
  const node = doc.createNode(value) as Node;
  const flowLists = (n: unknown): void => {
    if (isSeq(n)) n.flow = n.items.every((item) => isScalar(item));
    if (isMap(n)) for (const pair of n.items) flowLists(pair.value);
  };
  flowLists(node);
  return node;
}

/**
 * Makes `map` hold exactly `fields`, keeping the nodes (and so the comments) of the fields it
 * already has: values change in place, fields not given are removed, new ones go after the
 * fields before them in the order of `fields`. A value that stays as it was keeps its node as
 * written; a list written on one line stays on one line.
 */
export function syncMap(doc: Document, map: YAMLMap, fields: Fields): void {
  map.items = map.items.filter((pair) => Object.hasOwn(fields, keyName(pair)));
  let at = 0;
  for (const [key, value] of Object.entries(fields)) {
    const index = indexOf(map, key);
    const pair = map.items[index];
    if (!pair) {
      map.items.splice(at, 0, new Pair(doc.createNode(key), createValueNode(doc, value)));
      at += 1;
      continue;
    }
    at = Math.max(at, index + 1);
    const old = pair.value;
    if (isNode(old) && isDeepStrictEqual(old.toJS(doc), value)) continue;
    if (isMap(old) && isFields(value)) syncMap(doc, old, value);
    else if (isScalar(old) && !isObject(value)) old.value = value;
    else {
      const node = replacing(old, createValueNode(doc, value));
      if (isSeq(old) && isSeq(node)) node.flow = old.flow;
      pair.value = node;
    }
  }
}

const isObject = (value: FieldValue): value is Fields | readonly string[] =>
  typeof value === 'object';
const isFields = (value: FieldValue): value is Fields => isObject(value) && !Array.isArray(value);

/** `node` in place of `old`, with the comments that were around `old`. */
export function replacing(old: unknown, node: Node): Node {
  if (isNode(old)) {
    node.commentBefore = old.commentBefore;
    node.comment = old.comment;
    node.spaceBefore = old.spaceBefore;
  }
  return node;
}

/** The document's top-level mapping, made when the document has nothing but comments. */
export function rootMap(doc: Document, file: string): YAMLMap {
  const top = doc.contents;
  if (isMap(top)) return top;
  if (isEmpty(top)) {
    const map = new YAMLMap();
    doc.contents = replacing(top, map);
    return map;
  }
  throw new ConfigError(
    t({
      zh: `${file} 的顶层应为映射`,
      en: `${file} should be a mapping at the top level`,
    }),
  );
}

/**
 * The mapping under `key` of `parent`, made when it is missing or empty; `path` names it in the
 * message when it is something else.
 */
export function childMap(
  doc: Document,
  parent: YAMLMap,
  key: string,
  path: string,
  file: string,
): YAMLMap {
  const pair = parent.items[indexOf(parent, key)];
  if (pair && isMap(pair.value)) return pair.value;
  if (!pair || isEmpty(pair.value)) {
    const map = new YAMLMap();
    if (pair) pair.value = replacing(pair.value, map);
    else parent.items.push(doc.createPair(key, map));
    return map;
  }
  throw new ConfigError(
    t({
      zh: `${file} 的 ${path} 应为映射`,
      en: `${path} in ${file} should be a mapping`,
    }),
  );
}

/** The mapping under `key` of `parent`, if it is one. */
export function mapAt(parent: unknown, key: string): YAMLMap | null {
  if (!isMap(parent)) return null;
  const value = parent.items[indexOf(parent, key)]?.value;
  return isMap(value) ? value : null;
}

/** A key as the parsed object has it, so an entry named 1.0 or 123 is found too. */
export function keyName(pair: Pair): string {
  return isScalar(pair.key) ? String(pair.key.value) : '';
}

/** Index of the item with key `key` (not a path: dots in a name are part of it), or -1. */
export function indexOf(map: YAMLMap, key: string): number {
  return map.items.findIndex((pair) => isScalar(pair.key) && keyName(pair) === key);
}

function isEmpty(node: unknown): boolean {
  return node === null || node === undefined || (isScalar(node) && node.value === null);
}

// ---------------------------------------------------------------------------
// Saving
// ---------------------------------------------------------------------------

/**
 * The text of `file` once the configuration is known to load as it is: `reloadError` is why the
 * last reload failed (null if it loaded), and `load` loads the configuration as it is now,
 * throwing when it cannot. Otherwise `conflict` makes the error thrown, from the reason. A
 * missing file counts as an empty one.
 */
export function loadableText(
  file: string,
  reloadError: string | null,
  load: () => unknown,
  conflict: (reason: string) => Error,
): string {
  if (reloadError !== null) throw conflict(reloadError);
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw conflict(errorMessage(err));
  }
  try {
    load();
  } catch (err) {
    throw conflict(errorMessage(err));
  }
  return text;
}

/**
 * Writes `text` in place of `file` once `check` passes it: first to a file beside the one `file`
 * is (through a symlink, the file it points to), with its permissions, which `check` gets to load
 * and throws to refuse; then that file takes `file`'s place in one rename. Refused, nothing is
 * left behind and `file` is as it was. The file written first is named after `file` with a dot
 * before and `.tmp` after, so that watching the directory for `file` takes no notice of it.
 */
export function replaceChecked(file: string, text: string, check: (temp: string) => void): void {
  const target = resolvedPath(file);
  const temp = join(dirname(target), `.${basename(file)}.${randomBytes(6).toString('hex')}.tmp`);
  const mode = modeOf(target);
  writeFileSync(temp, text, { flag: 'wx' });
  let renamed = false;
  try {
    if (mode !== undefined) chmodSync(temp, mode);
    check(temp);
    renameSync(temp, target);
    renamed = true;
  } finally {
    if (!renamed) rmSync(temp, { force: true });
  }
}

/** The file a symlink points to, so that writing keeps the link; the path itself when missing. */
function resolvedPath(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return file;
  }
}

/** The permissions of an existing file, for the file that takes its place to keep them. */
function modeOf(file: string): number | undefined {
  try {
    return statSync(file).mode & 0o777;
  } catch {
    return undefined;
  }
}
