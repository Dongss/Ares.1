import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { tmpDir, writeFile } from './helpers.js';

// The documents link to each other by relative paths, often to a heading of another file, and the
// source, the scripts and the documents name documents and their sections in plain text. Moving a
// section to another file or renaming a file breaks those silently, so they are all checked here.

const root = fileURLToPath(new URL('../', import.meta.url));

/** Files under a directory of the repo whose names end in one of the extensions, as repo paths. */
function filesUnder(dir: string, extensions: string[]): string[] {
  return readdirSync(join(root, dir), { recursive: true, encoding: 'utf8' })
    .filter((name) => extensions.some((ext) => name.endsWith(ext)))
    .map((name) => join(dir, name))
    .sort();
}

/** The lines of a Markdown text outside fenced code blocks. */
function proseLines(text: string): string[] {
  const lines: string[] = [];
  let inFence = false;
  for (const line of text.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    else if (!inFence) lines.push(line);
  }
  return lines;
}

/** The text of each heading of a Markdown text, in order; a `#` in a code block is no heading. */
function headings(text: string): string[] {
  return proseLines(text).flatMap((line) => {
    const m = /^#{1,6}\s+(.*?)(?:\s+#+)?\s*$/.exec(line);
    return m?.[1] ? [m[1]] : [];
  });
}

/** A heading's anchor as GitHub makes it: lower case, punctuation dropped, spaces as hyphens. */
function headingSlug(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
    .replace(/ /g, '-');
}

/** The anchors of a Markdown text's headings; a repeated one gets -1, -2, … as on GitHub. */
function anchors(text: string): string[] {
  const seen = new Map<string, number>();
  return headings(text).map((heading) => {
    const slug = headingSlug(heading);
    const count = seen.get(slug) ?? 0;
    seen.set(slug, count + 1);
    return count === 0 ? slug : `${slug}-${count}`;
  });
}

/** The targets of a Markdown text's inline links and images, leaving out those in code. */
function linkTargets(text: string): string[] {
  return proseLines(text).flatMap((line) =>
    [...line.replace(/`[^`]*`/g, '').matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)].map(
      (m) => m[1] ?? '',
    ),
  );
}

/**
 * The relative links of a Markdown file that lead nowhere: to no file, or to a heading the
 * Markdown file they lead to does not have. Links with a scheme (https:, mailto:) are not checked.
 */
function brokenLinks(file: string, base = root): string[] {
  const problems: string[] = [];
  for (const target of linkTargets(readFileSync(file, 'utf8'))) {
    if (/^[a-z][a-z\d+.-]*:/i.test(target)) continue;
    const hash = target.indexOf('#');
    const path = decodeURIComponent(hash < 0 ? target : target.slice(0, hash));
    const anchor = hash < 0 ? null : decodeURIComponent(target.slice(hash + 1));
    const dest = path === '' ? file : resolve(dirname(file), path);
    const where = `${relative(base, file)}: ${target}`;
    if (!existsSync(dest)) problems.push(`${where} (no such file)`);
    else if (anchor !== null && dest.endsWith('.md')) {
      if (!anchors(readFileSync(dest, 'utf8')).includes(anchor)) {
        problems.push(`${where} (no such heading)`);
      }
    }
  }
  return problems;
}

/** Markdown files whose links are checked: every document in docs/, the README and this guide. */
function markdownFiles(): string[] {
  return ['README.md', 'AGENTS.md', ...filesUnder('docs', ['.md'])];
}

/** Text files that may name a document by its path. Tests are left out: they use paths as data. */
function textFiles(): string[] {
  return [
    ...markdownFiles(),
    ...filesUnder('docs', ['.yaml']),
    ...filesUnder('.ares1/workflows', ['.yaml']),
    ...filesUnder('src', ['.ts']),
    ...filesUnder('web/src', ['.ts', '.tsx']),
    ...filesUnder('scripts', ['.sh']),
  ];
}

const DOC_PATH = /(?<![\w./])docs\/[\w./-]*[\w-]\.(?:md|ya?ml)/g;
// A section named after its document's path: 「docs/running/upgrade.md 的「保活」」 or
// 「`docs/running/github.md` 的「…」」.
const DOC_SECTION = /(?<![\w./])(docs\/[\w./-]*[\w-]\.md)`?\s*的?\s*「([^」]+)」/g;

const withoutCode = (text: string) => text.replace(/`/g, '');

describe('documents', () => {
  it('makes anchors the way GitHub does', () => {
    expect(headingSlug('接入 GitLab')).toBe('接入-gitlab');
    expect(headingSlug('运行环境（容器镜像）')).toBe('运行环境容器镜像');
    expect(headingSlug('给 Ares.1 自己登记启动命令')).toBe('给-ares1-自己登记启动命令');
    expect(headingSlug('通过 MR 交付（`deliver: mr`）')).toBe('通过-mr-交付deliver-mr');
    expect(headingSlug('`/api/health` 和 API')).toBe('apihealth-和-api');
    expect(headingSlug('Linux：systemd timer')).toBe('linuxsystemd-timer');
    // A repeated heading gets a number; a comment in a code block is no heading.
    expect(anchors('# 配置\n\n```sh\n# 配置\n```\n\n## 配置 ##\n')).toEqual(['配置', '配置-1']);
  });

  it('tells a link to a missing file or heading from one that leads somewhere', () => {
    const dir = tmpDir();
    try {
      writeFile(join(dir, 'a.md'), '# 甲\n\n## 接入 GitLab\n');
      writeFile(
        join(dir, 'sub', 'b.md'),
        [
          '[ok](../a.md) [ok](../a.md#接入-gitlab) [ok](#本节) [web](https://example.com/x.md#y)',
          '[gone](../c.md) [no heading](../a.md#接入-github) `[in code](../d.md)`',
          '```md',
          '[in a code block](../e.md)',
          '```',
          '## 本节',
          '',
        ].join('\n'),
      );
      expect(brokenLinks(join(dir, 'sub', 'b.md'), dir)).toEqual([
        'sub/b.md: ../c.md (no such file)',
        'sub/b.md: ../a.md#接入-github (no such heading)',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('every relative link in docs/, the README and AGENTS.md leads to a file and heading that exist', () => {
    const files = markdownFiles();
    expect(files).toContain('docs/running.md');
    expect(files).toContain('docs/examples/README.md');
    expect(files.flatMap((file) => brokenLinks(join(root, file)))).toEqual([]);
  });

  it('docs/running.md is the table of contents: it links each topic file, which links back', () => {
    const toc = readFileSync(join(root, 'docs/running.md'), 'utf8');
    const linked = new Set(linkTargets(toc).map((target) => target.split('#')[0]));
    const topics = readdirSync(join(root, 'docs/running')).filter((name) => name.endsWith('.md'));
    expect(topics.length).toBeGreaterThan(1);
    for (const name of topics) {
      expect(linked.has(`running/${name}`), name).toBe(true);
      const text = readFileSync(join(root, 'docs/running', name), 'utf8');
      expect(linkTargets(text), name).toContain('../running.md');
    }
  });

  it('docs/running.md gives each topic one short line, so that Runs in parallel leave it alone', () => {
    // New behavior goes in its topic file. A line that lists details grows with every Run that
    // changes the topic, and Runs in parallel then conflict on it when they merge.
    const lines = proseLines(readFileSync(join(root, 'docs/running.md'), 'utf8'));
    const start = lines.indexOf('## 主题');
    expect(start).toBeGreaterThan(-1);
    const end = lines.findIndex((line, i) => i > start && line.startsWith('## '));
    const entries = lines.slice(start + 1, end < 0 ? undefined : end).filter((line) => line.trim());
    const topics = readdirSync(join(root, 'docs/running')).filter((name) => name.endsWith('.md'));
    expect(entries).toHaveLength(topics.length);
    const MAX_SUMMARY = 80;
    for (const line of entries) {
      const m = /^- \[[^\]]+\]\(running\/[\w-]+\.md\)：(.+)$/.exec(line);
      expect(m, line).not.toBeNull();
      const summary = m?.[1] ?? '';
      // No identifiers, event names or parenthesized expansions: only what the topic covers.
      expect(summary, line).not.toMatch(/[`（(]/);
      expect([...summary].length, line).toBeLessThanOrEqual(MAX_SUMMARY);
    }
  });

  it('every document the source, scripts and documents name by path exists, with the section named', () => {
    const problems: string[] = [];
    let sections = 0;
    for (const file of textFiles()) {
      const text = readFileSync(join(root, file), 'utf8');
      for (const [path] of text.matchAll(DOC_PATH)) {
        if (!existsSync(join(root, path))) problems.push(`${file}: ${path}`);
      }
      for (const [, path = '', section = ''] of text.matchAll(DOC_SECTION)) {
        sections++;
        if (!existsSync(join(root, path))) continue;
        const names = headings(readFileSync(join(root, path), 'utf8')).map(withoutCode);
        if (!names.includes(withoutCode(section))) problems.push(`${file}: ${path} 「${section}」`);
      }
    }
    expect(problems).toEqual([]);
    // The default config, the dashboard's guide and the examples name sections this way.
    expect(sections).toBeGreaterThan(5);
  });
});
