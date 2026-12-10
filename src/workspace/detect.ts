// Setup and verify commands suggested for a repo by the files at its root: which ecosystems it is
// (Node, Python, Go, Rust, a Makefile) and, for those, which package manager, scripts and tools.
// Also the start command of its service and the ready path, when the files tell it with some
// confidence: package.json's dev or else start script, or Django's manage.py, which wins over
// package.json since such a project's package.json usually only builds the frontend assets.
// Nothing for Go, Rust or a Makefile, whose files do not say how the service starts.
// And the names of the environment variables the project's example env file (.env.example and
// the like) lists, for people to register; never their values.
// And a container image for the repo's commands (`detectContainerImage`): the image field of its
// devcontainer.json (.devcontainer/devcontainer.json, else .devcontainer.json; JSON with comments
// and trailing commas, nothing from one built from a Dockerfile or with a variable in its image),
// else the official image of the first language its version files name (.nvmrc, .node-version,
// .python-version, .tool-versions): node:<major>, python:<major.minor>, golang:<major.minor>,
// rust:<major.minor>; nothing from an alias such as lts/*, and nothing that does not pass
// `containerImageProblem`. With or without an image, why each file read gave none.
// The rules follow the tables of docs/examples/README.md ("在看板上登记仓库"), the one place they
// are written for people; change both together.
//
// Keep this file pure logic, importing no Node module (fs, child_process, path, ...) and nothing
// that does: the caller reads the files (`committedRootFiles` and `committedFileContents` in
// src/workspace/git.ts), so the rules are tested on plain objects, and they stay free to be
// shared with the dashboard, which cannot bundle Node modules. The types the API returns,
// `DetectedCommands` and `ImageDetection`, live in src/api/types.ts, which the dashboard imports.

import type {
  DetectedCommands,
  DetectedEnvVars,
  DetectedImage,
  ImageDetection,
} from '../api/types.js';
import {
  containerImageProblem,
  isEnvName,
  isReservedEnvName,
  repoEnvNameProblem,
} from '../config/flow.js';
import { join, t } from '../i18n.js';

/**
 * The example env files at the root whose variables are suggested, in the order looked for: one
 * is read, the first there as a regular file.
 */
export const ENV_EXAMPLE_FILES = ['.env.example', '.env.sample', '.env.template', '.env.dist'];

/** The files at the root whose content the rules read, when they are there. */
export const DETECT_READ_FILES: readonly string[] = [
  'package.json',
  'pyproject.toml',
  'requirements.txt',
  'GNUmakefile',
  'makefile',
  'Makefile',
  ...ENV_EXAMPLE_FILES,
];

export interface ProjectFiles {
  /** Names of the files at the repo's root (directories left out), symlinks among them. */
  files: readonly string[];
  /**
   * Content of the files of `DETECT_READ_FILES` that are there as regular files, by name. A
   * symlink is in `files` but not here: its content is not read, since it may point anywhere.
   */
  contents: Readonly<Record<string, string>>;
}

/** A start command suggested for the repo's service. */
type Serve = NonNullable<DetectedCommands['serve']>;

/** What one ecosystem adds. */
interface Found {
  setup: string[];
  verify: string[];
  basis: string;
  /**
   * The start command it suggests; else why it suggests none, or the file that says nothing of
   * how the service starts (the files of several ecosystems are named together).
   */
  serve: Serve | { none: string } | { unclear: string };
}

/** The ready path of the start commands suggested: any answer from the root will do. */
const READY_PATH = '/';

type NodeManager = 'npm' | 'pnpm' | 'yarn' | 'bun';

/** Lock files and the package manager each means, in the order looked for. */
const NODE_LOCKS: readonly (readonly [string, NodeManager])[] = [
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'],
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
];

/** The package.json scripts made into verify commands, in this order. */
const NODE_SCRIPTS = ['build', 'test', 'lint'] as const;

/** The package.json scripts that may start the service, in the order preferred. */
const NODE_SERVE_SCRIPTS = ['dev', 'start'] as const;

/**
 * The setup and verify commands the files at a repo's root suggest, ecosystem after ecosystem
 * (Node, Python, Go, Rust, Makefile), with no command twice, and the start command of its
 * service: Django's (Python's) before Node's, null when neither suggests one. Empty lists, no
 * start command and a basis telling so when no ecosystem is recognised. Then the variables its
 * example env file lists, with a last line of basis on it; null and no line without one. The
 * token variables config.yaml names (`tokenVars`: `hostTokenEnvNames`) count as reserved there.
 */
export function detectProjectCommands(
  project: ProjectFiles,
  tokenVars: readonly string[] = [],
): DetectedCommands {
  const has = new Set(project.files);
  const env = detectEnvVars(has, project.contents, tokenVars);
  const envVars = env?.envVars ?? null;
  const envBasis = env ? [env.basis] : [];
  const node = detectNode(has, project.contents);
  const python = detectPython(has, project.contents);
  const found = [
    node,
    python,
    detectGo(has),
    detectRust(has),
    detectMake(has, project.contents),
  ].filter((f): f is Found => f !== undefined);
  if (found.length === 0) {
    return {
      setup: [],
      verify: [],
      serve: null,
      envVars,
      basis: [
        t({
          zh: '根目录下没有认得出的项目文件（package.json、pyproject.toml、requirements.txt、go.mod、Cargo.toml、带 test 目标的 Makefile），建议不出准备命令、检查命令和启动命令，请按项目实际情况填写',
          en: 'No project file recognised at the root (package.json, pyproject.toml, requirements.txt, go.mod, Cargo.toml, a Makefile with a test target), so no setup, verify or start command to suggest; fill them in by hand',
        }),
        ...envBasis,
      ],
    };
  }
  const serve = chooseServe(suggested(python), suggested(node));
  const basis = found.map((f) => f.basis);
  if (serve === null) {
    const reasons = found.flatMap((f) => ('none' in f.serve ? [f.serve.none] : []));
    const unclear = found.flatMap((f) => ('unclear' in f.serve ? [f.serve.unclear] : []));
    if (unclear.length > 0) reasons.push(tellsNoService(unclear));
    basis.push(
      t({
        zh: `没有建议启动命令：${reasons.join('；')}；项目要起服务时请按实际情况填写`,
        en: `No start command suggested: ${reasons.join('; ')}; fill one in if the project has a service to start`,
      }),
    );
  }
  return {
    setup: unique(found.flatMap((f) => f.setup)),
    verify: unique(found.flatMap((f) => f.verify)),
    serve,
    envVars,
    basis: [...basis, ...envBasis],
  };
}

/** The start command an ecosystem suggests, if it suggests one. */
function suggested(found: Found | undefined): Serve | undefined {
  return found && 'command' in found.serve ? found.serve : undefined;
}

/** Why the files suggest no start command: they do not say which program or target serves. */
function tellsNoService(files: string[]): string {
  return t({
    zh: `从 ${join(files)} 看不出服务怎么起`,
    en: `${join(files)} ${files.length === 1 ? 'does' : 'do'} not tell how the service starts`,
  });
}

/**
 * Django's start command before Node's: next to a manage.py, package.json usually only builds
 * the frontend assets, which the basis says when Node suggested one too.
 */
function chooseServe(django: Serve | undefined, node: Serve | undefined): Serve | null {
  if (django === undefined) return node ?? null;
  if (node === undefined) return django;
  return {
    ...django,
    basis: t({
      zh: `${django.basis}；package.json 也能用 ${code(node.command)} 起服务，但有 manage.py 的项目里 package.json 通常只用来构建前端资源，所以用 manage.py`,
      en: `${django.basis}; package.json could start one with ${code(node.command)} too, but next to a manage.py it usually only builds the frontend assets, so manage.py it is`,
    }),
  };
}

function unique(commands: string[]): string[] {
  return [...new Set(commands)];
}

/** `name` in backquotes, for the basis. */
function code(name: string): string {
  return `\`${name}\``;
}

// ---- Node ------------------------------------------------------------------------------------

function detectNode(has: Set<string>, contents: ProjectFiles['contents']): Found | undefined {
  if (!has.has('package.json')) return undefined;
  // There but not read: a symlink.
  const text = contents['package.json'];
  const pkg = text === undefined ? undefined : parsePackageJson(text);

  const lock = NODE_LOCKS.find(([file]) => has.has(file));
  const declared = declaredManager(pkg?.packageManager);
  const manager: NodeManager = declared?.name ?? lock?.[1] ?? 'npm';
  // The lock file of the manager used: a frozen install needs it.
  const ownLock = NODE_LOCKS.find(([file, m]) => m === manager && has.has(file))?.[0];
  // Yarn 2 and later (Berry) replaced --frozen-lockfile with --immutable. Without the field
  // nothing tells the versions apart, and yarn 1 is the one to install by default.
  const berry = manager === 'yarn' && (declared?.major ?? 1) >= 2;
  const setup = [nodeInstall(manager, ownLock !== undefined, berry)];

  const scripts =
    pkg?.scripts && typeof pkg.scripts === 'object' && !Array.isArray(pkg.scripts)
      ? (pkg.scripts as Record<string, unknown>)
      : {};
  const hasScript = (name: string) => {
    const script = scripts[name];
    return typeof script === 'string' && script.trim() !== '';
  };
  const present = NODE_SCRIPTS.filter(
    (name) =>
      hasScript(name) &&
      // The placeholder test `npm init` writes fails on purpose.
      !(name === 'test' && String(scripts.test).includes('no test specified')),
  );
  const verify = present.map((name) => nodeRun(manager, name));

  const why =
    declared !== undefined
      ? t({
          zh: `packageManager 字段是 ${code(String(pkg?.packageManager))}`,
          en: `the packageManager field is ${code(String(pkg?.packageManager))}`,
        })
      : lock
        ? t({ zh: `有 ${code(lock[0])}`, en: `${code(lock[0])} is there` })
        : t({ zh: '没找到锁文件，按 npm 处理', en: 'no lock file found, so npm' });
  const what =
    text === undefined
      ? t({
          zh: 'package.json 是符号链接，没有读它的内容，没有生成检查命令',
          en: 'package.json is a symlink, whose content is not read, so no verify commands',
        })
      : pkg === undefined
        ? t({
            zh: 'package.json 解析不了，没有生成检查命令',
            en: 'package.json could not be parsed, so no verify commands',
          })
        : present.length > 0
          ? t({
              zh: `scripts 里有 ${join(present)}`,
              en: `scripts has ${join(present)}`,
            })
          : t({
              zh: 'scripts 里没有 build、test、lint，没有生成检查命令',
              en: 'scripts has no build, test or lint, so no verify commands',
            });
  return {
    setup,
    verify,
    basis: t({
      zh: `Node（${manager}）：package.json，${why}；${what}`,
      en: `Node (${manager}): package.json, ${why}; ${what}`,
    }),
    serve: nodeServe(manager, text, pkg, NODE_SERVE_SCRIPTS.find(hasScript)),
  };
}

/**
 * The start command of package.json's `script` (dev, else start) run with the manager, or why
 * there is none: package.json not read (`text` undefined: a symlink), not parsed, or without
 * either script.
 */
function nodeServe(
  manager: NodeManager,
  text: string | undefined,
  pkg: unknown,
  script: (typeof NODE_SERVE_SCRIPTS)[number] | undefined,
): Found['serve'] {
  if (text === undefined) {
    return {
      none: t({
        zh: 'package.json 是符号链接，没有读它的 scripts',
        en: 'package.json is a symlink whose scripts were not read',
      }),
    };
  }
  if (pkg === undefined) {
    return { none: t({ zh: 'package.json 解析不了', en: 'package.json could not be parsed' }) };
  }
  if (script === undefined) {
    return {
      none: t({
        zh: 'package.json 的 scripts 里没有 dev、start',
        en: "package.json's scripts has no dev or start",
      }),
    };
  }
  const which =
    script === 'dev'
      ? t({ zh: 'scripts 里有 dev', en: 'scripts has dev' })
      : t({ zh: 'scripts 里没有 dev，有 start', en: 'scripts has start and no dev' });
  return {
    command: nodeRun(manager, script),
    readyPath: READY_PATH,
    basis: t({
      zh: `Node：package.json 的 ${which}，用 ${manager} 运行它；服务要在 127.0.0.1 上监听环境变量 PORT 给的端口，脚本不是这样时请改命令（比如 vite 要加 --host 127.0.0.1 --port $PORT）`,
      en: `Node: package.json's ${which}, run with ${manager}; the service must listen on 127.0.0.1 at the port the PORT environment variable gives, so change the command if the script does not (vite, for one, needs --host 127.0.0.1 --port $PORT)`,
    }),
  };
}

/** package.json's fields the rules read; undefined when the text is not a JSON object. */
function parsePackageJson(
  text: string,
): { packageManager?: unknown; scripts?: unknown } | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The manager the packageManager field ("pnpm@9.1.0", "yarn@4.1.0+sha512.…") names, if one
 * known, and the major version it gives, if it gives one.
 */
function declaredManager(field: unknown): { name: NodeManager; major?: number } | undefined {
  if (typeof field !== 'string') return undefined;
  const [rawName, version = ''] = field.split('@');
  const name = rawName?.trim();
  if (name !== 'npm' && name !== 'pnpm' && name !== 'yarn' && name !== 'bun') return undefined;
  const major = /^\s*v?(\d+)/.exec(version)?.[1];
  return major === undefined ? { name } : { name, major: Number(major) };
}

/** `berry`: yarn 2 or later, whose frozen install is `--immutable`. */
function nodeInstall(manager: NodeManager, locked: boolean, berry: boolean): string {
  switch (manager) {
    case 'npm':
      return locked ? 'npm ci' : 'npm install';
    case 'pnpm':
      return locked ? 'pnpm install --frozen-lockfile' : 'pnpm install';
    case 'yarn':
      if (!locked) return 'yarn install';
      return berry ? 'yarn install --immutable' : 'yarn install --frozen-lockfile';
    case 'bun':
      return 'bun install';
  }
}

function nodeRun(
  manager: NodeManager,
  script: (typeof NODE_SCRIPTS)[number] | (typeof NODE_SERVE_SCRIPTS)[number],
): string {
  switch (manager) {
    case 'npm':
      return script === 'test' || script === 'start' ? `npm ${script}` : `npm run ${script}`;
    case 'pnpm':
      return `pnpm ${script}`;
    case 'yarn':
      return `yarn ${script}`;
    case 'bun':
      // `bun test` is bun's own test runner, not the script.
      return `bun run ${script}`;
  }
}

// ---- Python ----------------------------------------------------------------------------------

function detectPython(has: Set<string>, contents: ProjectFiles['contents']): Found | undefined {
  const pyproject = has.has('pyproject.toml') ? (contents['pyproject.toml'] ?? '') : undefined;
  const requirements = has.has('requirements.txt')
    ? (contents['requirements.txt'] ?? '')
    : undefined;
  if (pyproject === undefined && requirements === undefined) return undefined;
  const ruff =
    has.has('ruff.toml') ||
    has.has('.ruff.toml') ||
    (pyproject !== undefined && pyprojectUsesRuff(pyproject)) ||
    (requirements !== undefined && requirementsListRuff(requirements));
  const ruffWhy = ruff
    ? t({ zh: '项目里配置了 ruff', en: 'the project sets up ruff' })
    : t({
        zh: '没看到 ruff 的配置或依赖，不加 ruff 的检查',
        en: 'no ruff setup or dependency seen, so no ruff checks',
      });

  if (pyproject !== undefined && has.has('uv.lock')) {
    return {
      setup: ['uv sync'],
      verify: [
        ...(ruff ? ['uv run ruff check .', 'uv run ruff format --check .'] : []),
        'uv run pytest',
      ],
      basis: t({
        zh: `Python（uv）：pyproject.toml 和 uv.lock；${ruffWhy}`,
        en: `Python (uv): pyproject.toml and uv.lock; ${ruffWhy}`,
      }),
      serve: djangoServe(has, true),
    };
  }
  const verify = [
    ...(ruff ? ['.venv/bin/ruff check .', '.venv/bin/ruff format --check .'] : []),
    '.venv/bin/pytest',
  ];
  if (pyproject !== undefined) {
    const dev = hasDevExtra(pyproject)
      ? ''
      : t({
          zh: '；pyproject.toml 里没看到 dev 可选依赖，`.[dev]` 请按项目实际情况改',
          en: '; no dev optional dependencies seen in pyproject.toml, so adjust `.[dev]` to the project',
        });
    return {
      setup: ['python3 -m venv .venv', ".venv/bin/pip install -e '.[dev]'"],
      verify,
      basis: t({
        zh: `Python（pip + venv）：pyproject.toml，没有 uv.lock；${ruffWhy}${dev}`,
        en: `Python (pip + venv): pyproject.toml without uv.lock; ${ruffWhy}${dev}`,
      }),
      serve: djangoServe(has, false),
    };
  }
  return {
    setup: ['python3 -m venv .venv', '.venv/bin/pip install -r requirements.txt'],
    verify,
    basis: t({
      zh: `Python（pip + venv）：只有 requirements.txt；${ruffWhy}`,
      en: `Python (pip + venv): only requirements.txt; ${ruffWhy}`,
    }),
    serve: djangoServe(has, false),
  };
}

/**
 * Django's development server on $PORT when manage.py is at the root (its content is not read),
 * run with the Python the setup commands install into: uv's environment, else the .venv.
 */
function djangoServe(has: Set<string>, uv: boolean): Found['serve'] {
  if (!has.has('manage.py')) {
    return {
      none: t({
        zh: '根目录没有 Django 的 manage.py',
        en: 'there is no Django manage.py at the root',
      }),
    };
  }
  const python = uv ? 'uv run python' : '.venv/bin/python';
  return {
    command: `${python} manage.py runserver 127.0.0.1:$PORT`,
    readyPath: READY_PATH,
    basis: uv
      ? t({
          zh: 'Django：根目录有 manage.py，在 uv 的环境里用 runserver 起服务，监听 127.0.0.1 上 $PORT 给的端口',
          en: "Django: manage.py is at the root, so runserver in uv's environment, listening on 127.0.0.1 at $PORT",
        })
      : t({
          zh: 'Django：根目录有 manage.py，用准备命令建的 .venv 里的 python 运行 runserver 起服务，监听 127.0.0.1 上 $PORT 给的端口',
          en: 'Django: manage.py is at the root, so runserver with the python of the .venv the setup commands make, listening on 127.0.0.1 at $PORT',
        }),
  };
}

/** The `[section]` headers of a TOML text and the lines under each, by header. */
function tomlSections(text: string): Map<string, string[]> {
  const sections = new Map<string, string[]>();
  let lines: string[] = [];
  sections.set('', lines);
  for (const line of text.split(/\r?\n/)) {
    const header = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/.exec(line);
    if (header?.[1]) {
      const name = header[1].replace(/\s*\.\s*/g, '.').replace(/["']/g, '');
      lines = sections.get(name) ?? [];
      sections.set(name, lines);
      continue;
    }
    lines.push(line);
  }
  return sections;
}

/** ruff configured (`[tool.ruff]`) or named among the dependencies, as `"ruff…"`. */
function pyprojectUsesRuff(text: string): boolean {
  for (const name of tomlSections(text).keys()) {
    if (name === 'tool.ruff' || name.startsWith('tool.ruff.')) return true;
  }
  return /["']ruff(?![\w.-])/.test(text);
}

/** A requirements line that installs ruff. */
function requirementsListRuff(text: string): boolean {
  return /^\s*ruff(?![\w.-])/im.test(text);
}

/** `[project.optional-dependencies]` has a `dev` entry. */
function hasDevExtra(text: string): boolean {
  const lines = tomlSections(text).get('project.optional-dependencies') ?? [];
  return lines.some((line) => /^\s*["']?dev["']?\s*=/.test(line));
}

// ---- Go and Rust -----------------------------------------------------------------------------

function detectGo(has: Set<string>): Found | undefined {
  if (!has.has('go.mod')) return undefined;
  return {
    setup: ['go mod download'],
    verify: ['go build ./...', 'go vet ./...', 'go test ./...'],
    basis: t({ zh: 'Go：go.mod', en: 'Go: go.mod' }),
    serve: { unclear: 'go.mod' },
  };
}

function detectRust(has: Set<string>): Found | undefined {
  if (!has.has('Cargo.toml')) return undefined;
  return {
    setup: ['cargo fetch'],
    verify: [
      'cargo build --all-targets',
      'cargo clippy --all-targets -- -D warnings',
      'cargo test',
      'cargo fmt --check',
    ],
    basis: t({ zh: 'Rust：Cargo.toml', en: 'Rust: Cargo.toml' }),
    serve: { unclear: 'Cargo.toml' },
  };
}

// ---- Makefile --------------------------------------------------------------------------------

/** The makefiles make reads, in the order it looks for them. */
const MAKEFILES = ['GNUmakefile', 'makefile', 'Makefile'] as const;

function detectMake(has: Set<string>, contents: ProjectFiles['contents']): Found | undefined {
  const file = MAKEFILES.find((name) => has.has(name));
  if (file === undefined || !makeTargets(contents[file] ?? '').has('test')) return undefined;
  return {
    setup: [],
    verify: ['make test'],
    basis: t({
      zh: `Makefile：${file} 里有 test 目标`,
      en: `Makefile: ${file} has a test target`,
    }),
    serve: { unclear: file },
  };
}

/**
 * The targets a makefile's rules name: `name …:` at the start of a line, not a recipe line
 * (tab), a comment, or a variable assignment (`:=`, `::=`).
 */
function makeTargets(text: string): Set<string> {
  const targets = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const rule = /^([^:=#\s][^:=#]*?)\s*::?(?![:=])/.exec(line);
    if (!rule?.[1]) continue;
    for (const target of rule[1].split(/\s+/)) targets.add(target);
  }
  return targets;
}

// ---- Environment variables -------------------------------------------------------------------

/**
 * The variables the example env file at the root lists and the line of basis on it: the first of
 * `ENV_EXAMPLE_FILES` there as a regular file, else the first there at all, a symlink whose
 * content is not read (no names). Undefined when there is none.
 */
function detectEnvVars(
  has: Set<string>,
  contents: ProjectFiles['contents'],
  tokenVars: readonly string[],
): { envVars: DetectedEnvVars; basis: string } | undefined {
  const present = ENV_EXAMPLE_FILES.filter((name) => has.has(name));
  const file = present.find((name) => contents[name] !== undefined) ?? present[0];
  if (file === undefined) return undefined;
  const text = contents[file];
  if (text === undefined) {
    return {
      envVars: { names: [], file },
      basis: t({
        zh: `环境变量：${code(file)} 是符号链接，没有读它的内容，建议不出变量名`,
        en: `Environment variables: ${code(file)} is a symlink, whose content is not read, so no names to suggest`,
      }),
    };
  }
  const { names, reserved } = envExampleNames(text, tokenVars);
  const lead =
    names.length > 0
      ? t({
          zh: `环境变量：${code(file)} 列了 ${join(names)}，环境变量表单里会列出它们，标出还没登记的`,
          en: `Environment variables: ${code(file)} lists ${join(names)}, which the environment variables form lists, marking those not registered yet`,
        })
      : reserved.length > 0
        ? t({
            zh: `环境变量：${code(file)} 里没有仓库能登记的变量，建议不出变量名`,
            en: `Environment variables: ${code(file)} has no variable a repo can register, so no names to suggest`,
          })
        : t({
            zh: `环境变量：${code(file)} 里没有认得出的变量（KEY=… 这样的行），建议不出变量名`,
            en: `Environment variables: ${code(file)} has no variable recognised (lines such as KEY=…), so no names to suggest`,
          });
  const skipped =
    reserved.length === 0
      ? ''
      : t({
          zh: `；${join(reserved)} 是保留名，Master 自己设置或者不让仓库设置，没有列出`,
          en: `; ${join(reserved)} ${reserved.length === 1 ? 'is a reserved name' : 'are reserved names'}, which the Master sets itself or keeps from repos, so not listed`,
        });
  return { envVars: { names, file }, basis: `${lead}${skipped}` };
}

/**
 * The names the `KEY=…` lines of an example env file give (`export KEY=…` too, spaces around the
 * `=` allowed), each once, in the file's order: `names` a repo may register, and `reserved` the
 * reserved ones (`isReservedEnvName`, with the token variables config.yaml names: `tokenVars`),
 * which it may not. Blank lines, comments (`#`) and lines that are not a valid name and an `=`
 * are skipped, and values are never kept. A value opening a quote it does not close on its line
 * goes on to the line that closes it, as dotenv reads it, so that the lines of a multi-line value
 * are not taken for variables.
 */
export function envExampleNames(
  text: string,
  tokenVars: readonly string[] = [],
): { names: string[]; reserved: string[] } {
  const names: string[] = [];
  const reserved: string[] = [];
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] as string).trimStart();
    if (line === '' || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const quote = openQuote(line.slice(eq + 1));
    if (quote !== undefined) {
      // Closed on a later line: the lines up to it are the value's. Never closed: dotenv takes
      // the quote as part of a value on this line alone.
      const end = lines.findIndex((later, j) => j > i && closesQuote(later, quote));
      if (end > i) i = end;
    }
    const name = line
      .slice(0, eq)
      .replace(/^export\s+/, '')
      .trimEnd();
    if (!isEnvName(name)) continue;
    const list = isReservedEnvName(name, tokenVars) ? reserved : names;
    // Nor a name that cannot be registered for another reason (__proto__).
    if (list === names && repoEnvNameProblem(name) !== null) continue;
    if (!list.includes(name)) list.push(name);
  }
  return { names, reserved };
}

/** The quote a value opens and does not close on its line (`"`, `'` or a backquote), if any. */
function openQuote(value: string): string | undefined {
  const quote = value.trimStart()[0];
  if (quote !== '"' && quote !== "'" && quote !== '`') return undefined;
  return closesQuote(value.trimStart().slice(1), quote) ? undefined : quote;
}

/** Whether `text` has `quote`, one a backslash does not escape when it is a double quote. */
function closesQuote(text: string, quote: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (quote === '"' && text[i] === '\\') {
      i++;
      continue;
    }
    if (text[i] === quote) return true;
  }
  return false;
}

// ---- Container image -------------------------------------------------------------------------

/** The devcontainer files whose image field is suggested, in the order looked for. */
export const DEVCONTAINER_FILES = ['.devcontainer/devcontainer.json', '.devcontainer.json'];

/** The version files at the root whose languages are suggested, in the order looked for. */
export const VERSION_FILES = ['.nvmrc', '.node-version', '.python-version', '.tool-versions'];

/**
 * The files `detectContainerImage` reads, from the repo's root: the caller reads those committed
 * as regular files (`committedFileContents` in src/workspace/git.ts).
 */
export const IMAGE_READ_FILES: readonly string[] = [...DEVCONTAINER_FILES, ...VERSION_FILES];

type Language = 'node' | 'python' | 'golang' | 'rust';

/** An image a version file names, and where. */
interface VersionImage {
  image: string;
  /** For people: the file, and the line of .tool-versions (`.tool-versions` 的 golang). */
  source: string;
  /** The version as written. */
  version: string;
  language: Language;
}

/** The languages .tool-versions has, by the name asdf and mise give them. */
const TOOL_LANGUAGES: Readonly<Record<string, Language>> = {
  nodejs: 'node',
  python: 'python',
  golang: 'golang',
  rust: 'rust',
};

/** Language names for the basis, the same in every language. */
const LANGUAGE_NAMES: Readonly<Record<Language, string>> = {
  node: 'Node',
  python: 'Python',
  golang: 'Go',
  rust: 'Rust',
};

/**
 * The container image the files of `IMAGE_READ_FILES` (`contents`: by path, only those there as
 * regular files) suggest for a repo's commands, and the basis for people; null when they suggest
 * none. First the image field of .devcontainer/devcontainer.json, then of .devcontainer.json:
 * read as JSON with comments (JSONC) and trailing commas; nothing from a file that does not
 * parse, has no image (a devcontainer built from a Dockerfile, `build` / `dockerFile`), or one
 * with a variable (`${…}`). Then the official image of the language the version files name, in
 * the order .nvmrc, .node-version, .python-version, .tool-versions (its lines in order):
 * node:<major>, python:<major.minor>, golang:<major.minor>, rust:<major.minor>, skipping what
 * names no exact version (`lts/*`, `system`, `pypy3.10`). One image only: the first; the basis
 * says which others were ignored, and why the files there suggested nothing. Any image suggested
 * passes `containerImageProblem`. `imageSkipped`: why each file read gave no image, in the order
 * read, whether an image was suggested or not; every file there that gave none has at least one
 * reason, so it is empty only without any of the files.
 */
export function detectContainerImage(contents: Readonly<Record<string, string>>): ImageDetection {
  // What was there but suggests nothing, for people, and for the basis of an image suggested
  // from a later file.
  const skipped: string[] = [];
  for (const file of DEVCONTAINER_FILES) {
    const text = contents[file];
    if (text === undefined) continue;
    const found = devcontainerImage(file, text);
    if ('image' in found) {
      const image: DetectedImage = {
        image: found.image,
        basis: withSkipped(
          t({
            zh: `${code(file)} 的 image 字段是 ${code(found.image)}，和项目的开发容器用同一个镜像`,
            en: `The image field of ${code(file)} is ${code(found.image)}, the image of the project's dev container`,
          }),
          skipped,
        ),
      };
      return { image, imageSkipped: skipped };
    }
    skipped.push(found.skipped);
  }

  const named: VersionImage[] = [];
  for (const file of VERSION_FILES) {
    const text = contents[file];
    if (text === undefined) continue;
    const found = file === '.tool-versions' ? toolVersions(text) : versionFile(file, text);
    named.push(...found.named);
    skipped.push(...found.skipped);
  }
  const [chosen, ...rest] = named;
  if (chosen === undefined) return { image: null, imageSkipped: skipped };
  const others: VersionImage[] = [];
  for (const other of rest) {
    if (other.image !== chosen.image && !others.some((o) => o.image === other.image)) {
      others.push(other);
    }
  }
  const lead = t({
    zh: `${chosen.source} 指定 ${LANGUAGE_NAMES[chosen.language]} ${code(chosen.version)}，用 Docker 官方的 ${code(chosen.image)} 镜像`,
    en: `${upperFirst(chosen.source)} asks for ${LANGUAGE_NAMES[chosen.language]} ${code(chosen.version)}, so Docker's official ${code(chosen.image)} image`,
  });
  const listed = others.map((o) => `${code(o.image)}（${o.source}）`);
  const listedEn = others.map((o) => `${code(o.image)} (${o.source})`);
  const ignored =
    others.length === 0
      ? ''
      : t({
          zh: `；${join(listed)}被忽略了：只建议排在最前面的一个，项目要几种工具链时请换成都装好了的镜像`,
          en: `; ${join(listedEn)} ${others.length === 1 ? 'was' : 'were'} ignored, as only the first is suggested: if the project needs several toolchains, pick an image that has them all`,
        });
  return {
    image: { image: chosen.image, basis: withSkipped(`${lead}${ignored}`, skipped) },
    imageSkipped: skipped,
  };
}

function upperFirst(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** `basis` and, when some files suggested nothing, why. */
function withSkipped(basis: string, skipped: string[]): string {
  if (skipped.length === 0) return basis;
  return t({
    zh: `${basis}；没有用的：${skipped.join('；')}`,
    en: `${basis}; not used: ${skipped.join('; ')}`,
  });
}

/** The image field of a devcontainer file, else why it suggests none. */
function devcontainerImage(file: string, text: string): { image: string } | { skipped: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonc(text));
  } catch {
    parsed = undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      skipped: t({ zh: `${code(file)} 解析不了`, en: `${code(file)} could not be parsed` }),
    };
  }
  const fields = parsed as Record<string, unknown>;
  const image = typeof fields.image === 'string' ? fields.image.trim() : undefined;
  if (image === undefined || image === '') {
    const built = 'build' in fields || 'dockerFile' in fields || 'dockerfile' in fields;
    const compose = 'dockerComposeFile' in fields;
    return {
      skipped: built
        ? t({
            zh: `${code(file)} 用 Dockerfile 构建镜像，没有 image 字段`,
            en: `${code(file)} builds its image from a Dockerfile and has no image field`,
          })
        : compose
          ? t({
              zh: `${code(file)} 用 Docker Compose，没有 image 字段`,
              en: `${code(file)} uses Docker Compose and has no image field`,
            })
          : t({ zh: `${code(file)} 没有 image 字段`, en: `${code(file)} has no image field` }),
    };
  }
  if (image.includes('${')) {
    return {
      skipped: t({
        zh: `${code(file)} 的 image 字段 ${code(image)} 里有变量`,
        en: `the image field ${code(image)} of ${code(file)} has a variable in it`,
      }),
    };
  }
  const problem = containerImageProblem(image);
  if (problem !== null) {
    return {
      skipped: t({
        zh: `${code(file)} 的 image 字段不能登记：${problem}`,
        en: `the image field of ${code(file)} cannot be registered: ${problem}`,
      }),
    };
  }
  return { image };
}

/**
 * JSON with comments (`//` to the end of the line, `/* … *\/`) and trailing commas, as VS Code
 * writes devcontainer.json, made plain JSON: the comments become blanks and the commas before a
 * `}` or `]` go. Strings are copied as they are, so a `//` in one (a URL) stays. A byte order
 * mark is dropped.
 */
export function stripJsonc(text: string): string {
  const out: string[] = [];
  // Where in `out` the last character that is not whitespace is, to drop a trailing comma.
  let last = -1;
  let i = text.startsWith('﻿') ? 1 : 0;
  while (i < text.length) {
    const c = text[i] as string;
    if (c === '"') {
      let end = i + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      out.push(text.slice(i, end + 1));
      last = out.length - 1;
      i = end + 1;
      continue;
    }
    if (c === '/' && text[i + 1] === '/') {
      const end = text.indexOf('\n', i);
      i = end < 0 ? text.length : end;
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      out.push(' ');
      i = end < 0 ? text.length : end + 2;
      continue;
    }
    if ((c === '}' || c === ']') && last >= 0 && out[last] === ',') out[last] = ' ';
    out.push(c);
    if (!/\s/.test(c)) last = out.length - 1;
    i++;
  }
  return out.join('');
}

/** The lines of a version file that say something: `#` comments and blank lines left out. */
function versionLines(text: string): string[] {
  return text
    .replace(/^﻿/, '')
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*/, '').trim())
    .filter((line) => line !== '');
}

/** The image of .nvmrc, .node-version or .python-version: its first version. */
function versionFile(file: string, text: string): { named: VersionImage[]; skipped: string[] } {
  const language: Language = file === '.python-version' ? 'python' : 'node';
  // pyenv lists several versions, the first the one used; the others are fallbacks.
  const version = versionLines(text)[0]?.split(/\s+/)[0];
  if (version === undefined) {
    return {
      named: [],
      skipped: [t({ zh: `${code(file)} 是空的`, en: `${code(file)} is empty` })],
    };
  }
  return versionImage(language, version, code(file));
}

/**
 * The images of the lines of .tool-versions for the languages known, in the file's order; when it
 * has no line with a version of one (only other tools, or none at all), a reason saying so.
 */
function toolVersions(text: string): { named: VersionImage[]; skipped: string[] } {
  const named: VersionImage[] = [];
  const skipped: string[] = [];
  for (const line of versionLines(text)) {
    const [tool = '', version] = line.split(/\s+/);
    const language = Object.hasOwn(TOOL_LANGUAGES, tool) ? TOOL_LANGUAGES[tool] : undefined;
    if (language === undefined || version === undefined) continue;
    const found = versionImage(
      language,
      version,
      t({
        zh: `${code('.tool-versions')} 的 ${tool}`,
        en: `the ${tool} line of ${code('.tool-versions')}`,
      }),
    );
    named.push(...found.named);
    skipped.push(...found.skipped);
  }
  if (named.length === 0 && skipped.length === 0) {
    const languages = Object.values(LANGUAGE_NAMES);
    skipped.push(
      t({
        zh: `${code('.tool-versions')} 里没有 ${join(languages)} 的版本`,
        en: `${code('.tool-versions')} names no version of ${languages.slice(0, -1).join(', ')} or ${languages.at(-1)}`,
      }),
    );
  }
  return { named, skipped };
}

/**
 * The official image of `language` at `version`, its major version for Node and its major and
 * minor ones for the others; else why there is none: the version names no exact one (an alias
 * such as `lts/*`, `system`, another implementation such as `pypy3.10`), or the image would not
 * pass `containerImageProblem`.
 */
function versionImage(
  language: Language,
  version: string,
  source: string,
): { named: VersionImage[]; skipped: string[] } {
  const tag = versionTag(language, version);
  const image = tag === undefined ? undefined : `${language}:${tag}`;
  if (image === undefined || containerImageProblem(image) !== null) {
    return {
      named: [],
      skipped: [
        t({
          zh: `${source} 的 ${code(version)} 推不出具体的 ${LANGUAGE_NAMES[language]} 版本`,
          en: `${source}'s ${code(version)} names no exact ${LANGUAGE_NAMES[language]} version`,
        }),
      ],
    };
  }
  return { named: [{ image, source, version, language }], skipped: [] };
}

/** The tag of the language's official image for `version`, if it names an exact one. */
function versionTag(language: Language, version: string): string | undefined {
  if (language === 'node') {
    // 20, v20.11.0, 20.x
    return /^v?(\d+)(?:\.(?:\d+|x|\*))*$/i.exec(version)?.[1];
  }
  // 3.12, 3.12.1, 3.13.0rc1 for Python; 1.22.3 for Go and Rust.
  const pattern =
    language === 'python'
      ? /^(\d+)\.(\d+)(?:\.\d+)?(?:(?:a|b|rc)\d+)?$/
      : /^v?(\d+)\.(\d+)(?:\.\d+)?$/;
  const match = pattern.exec(version);
  return match ? `${match[1]}.${match[2]}` : undefined;
}
