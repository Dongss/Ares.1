import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { setLang } from '../src/i18n.js';
import {
  detectContainerImage,
  detectProjectCommands,
  IMAGE_READ_FILES,
  type ProjectFiles,
  stripJsonc,
  VERSION_FILES,
} from '../src/workspace/detect.js';

afterEach(() => setLang('zh'));

const PACKAGE_JSON = JSON.stringify({
  name: 'demo',
  scripts: { lint: 'biome check .', test: 'vitest run', build: 'tsc', dev: 'vite' },
});

const PYPROJECT = `[project]
name = "demo"
dependencies = ["httpx"]

[project.optional-dependencies]
dev = ["pytest", "ruff"]

[tool.ruff]
line-length = 100
`;

const MAKEFILE = `.PHONY: build test
build:
\tgo build ./...

test: build
\tgo test ./...
`;

/** A project of these root files; `contents` for the ones the rules read. */
function project(files: string[], contents: Record<string, string> = {}): ProjectFiles {
  return { files: [...files, ...Object.keys(contents)], contents };
}

/** One project per row of the table in docs/examples/README.md, by its first cell. */
const TABLE_PROJECTS: Record<string, ProjectFiles> = {
  npm: project(['package-lock.json'], { 'package.json': PACKAGE_JSON }),
  pnpm: project(['pnpm-lock.yaml'], { 'package.json': PACKAGE_JSON }),
  'yarn 1': project(['yarn.lock'], { 'package.json': PACKAGE_JSON }),
  'yarn 2 及以上（Berry）': project(['yarn.lock'], {
    'package.json': JSON.stringify({ ...JSON.parse(PACKAGE_JSON), packageManager: 'yarn@4.5.0' }),
  }),
  bun: project(['bun.lock'], { 'package.json': PACKAGE_JSON }),
  'Python（uv）': project(['uv.lock'], { 'pyproject.toml': PYPROJECT }),
  'Python（pip + venv）': project([], { 'pyproject.toml': PYPROJECT }),
  'Python（只有 requirements.txt）': project([], { 'requirements.txt': 'httpx\npytest\n' }),
  'Django（manage.py）': project(['manage.py'], { 'requirements.txt': 'django\npytest\n' }),
  Go: project(['go.mod', 'go.sum']),
  Rust: project(['Cargo.toml', 'Cargo.lock']),
  'Makefile（有 test 目标）': project([], { Makefile: MAKEFILE }),
};

interface TableRow {
  setup: string[];
  verify: string[];
  /** The start command; null for （无）. */
  serve: string | null;
}

/** The rows of the commands table in docs/examples/README.md: name, setup, verify, start. */
function tableRows(): Map<string, TableRow> {
  const readme = readFileSync(join(import.meta.dirname, '../docs/examples/README.md'), 'utf8');
  const rows = new Map<string, TableRow>();
  for (const line of readme.split('\n')) {
    const cells = /^\| (.+?) \| (.+?) \| (.+?) \| (.+?) \|$/.exec(line);
    if (!cells?.[1] || !(cells[1] in TABLE_PROJECTS)) continue;
    const commands = (cell: string) => [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1] as string);
    const serve = commands(cells[4] ?? '');
    expect(serve.length).toBeLessThanOrEqual(1);
    rows.set(cells[1], {
      setup: commands(cells[2] ?? ''),
      verify: commands(cells[3] ?? ''),
      serve: serve[0] ?? null,
    });
  }
  return rows;
}

describe('detectProjectCommands', () => {
  it('gives the commands of every row of the table in docs/examples/README.md', () => {
    const rows = tableRows();
    expect([...rows.keys()].sort()).toEqual(Object.keys(TABLE_PROJECTS).sort());
    for (const [name, files] of Object.entries(TABLE_PROJECTS)) {
      const found = detectProjectCommands(files);
      expect({
        name,
        setup: found.setup,
        verify: found.verify,
        serve: found.serve?.command ?? null,
      }).toEqual({ name, ...rows.get(name) });
      expect(found.serve?.readyPath ?? '/').toBe('/');
      // One line for the ecosystem, and one more saying why there is no start command.
      expect(found.basis).toHaveLength(found.serve ? 1 : 2);
    }
  });

  it('chooses the Node package manager by lock file', () => {
    const pkg = { 'package.json': PACKAGE_JSON };
    expect(detectProjectCommands(project(['package-lock.json'], pkg))).toMatchObject({
      setup: ['npm ci'],
      verify: ['npm run build', 'npm test', 'npm run lint'],
    });
    expect(detectProjectCommands(project(['npm-shrinkwrap.json'], pkg)).setup).toEqual(['npm ci']);
    expect(detectProjectCommands(project(['pnpm-lock.yaml'], pkg))).toMatchObject({
      setup: ['pnpm install --frozen-lockfile'],
      verify: ['pnpm build', 'pnpm test', 'pnpm lint'],
    });
    expect(detectProjectCommands(project(['yarn.lock'], pkg))).toMatchObject({
      setup: ['yarn install --frozen-lockfile'],
      verify: ['yarn build', 'yarn test', 'yarn lint'],
    });
    for (const lock of ['bun.lock', 'bun.lockb']) {
      expect(detectProjectCommands(project([lock], pkg))).toMatchObject({
        setup: ['bun install'],
        verify: ['bun run build', 'bun run test', 'bun run lint'],
      });
    }
    const basis = detectProjectCommands(project(['pnpm-lock.yaml'], pkg)).basis;
    expect(basis).toEqual([
      'Node（pnpm）：package.json，有 `pnpm-lock.yaml`；scripts 里有 build、test、lint',
    ]);
  });

  it('takes npm without a lock file and says so', () => {
    const found = detectProjectCommands(project([], { 'package.json': PACKAGE_JSON }));
    expect(found.setup).toEqual(['npm install']);
    expect(found.verify).toEqual(['npm run build', 'npm test', 'npm run lint']);
    expect(found.basis[0]).toContain('没找到锁文件');
  });

  it('prefers the packageManager field to the lock files', () => {
    const pkg = JSON.stringify({ packageManager: 'pnpm@9.1.0', scripts: { test: 'vitest' } });
    const locked = detectProjectCommands(
      project(['pnpm-lock.yaml', 'package-lock.json'], { 'package.json': pkg }),
    );
    expect(locked).toMatchObject({
      setup: ['pnpm install --frozen-lockfile'],
      verify: ['pnpm test'],
    });
    expect(locked.basis[0]).toContain('pnpm@9.1.0');
    // The lock file there is another manager's: no frozen install.
    const yarn = JSON.stringify({ packageManager: 'yarn@1.22.0', scripts: { build: 'tsc' } });
    expect(
      detectProjectCommands(project(['package-lock.json'], { 'package.json': yarn })),
    ).toMatchObject({ setup: ['yarn install'], verify: ['yarn build'] });
    // An unknown manager falls back to the lock files.
    const other = JSON.stringify({ packageManager: 'deno@2', scripts: { test: 'x' } });
    expect(detectProjectCommands(project(['yarn.lock'], { 'package.json': other })).setup).toEqual([
      'yarn install --frozen-lockfile',
    ]);
  });

  it('installs yarn 2 and later with --immutable, by the major version of packageManager', () => {
    const setup = (packageManager: string | undefined, files = ['yarn.lock']) =>
      detectProjectCommands(
        project(files, {
          'package.json': JSON.stringify({ packageManager, scripts: { test: 'jest' } }),
        }),
      ).setup;
    for (const version of ['yarn@2.4.3', 'yarn@3.6.4', 'yarn@4.5.0+sha512.abc123', 'yarn@10.0.0']) {
      expect({ version, setup: setup(version) }).toEqual({
        version,
        setup: ['yarn install --immutable'],
      });
    }
    // yarn 1, a field with no version and no field at all: yarn 1's flag.
    for (const version of ['yarn@1.22.22', 'yarn', 'yarn@latest', undefined]) {
      expect({ version, setup: setup(version) }).toEqual({
        version,
        setup: ['yarn install --frozen-lockfile'],
      });
    }
    // Without yarn's lock file, no frozen install of either kind.
    expect(setup('yarn@4.5.0', ['package-lock.json'])).toEqual(['yarn install']);
    // The version of another manager changes nothing.
    expect(setup('pnpm@9.1.0', ['pnpm-lock.yaml'])).toEqual(['pnpm install --frozen-lockfile']);
  });

  it('makes verify commands only of the scripts there, build, test, lint in that order', () => {
    const pkg = (scripts: Record<string, string>) => ({
      'package.json': JSON.stringify({ scripts }),
    });
    expect(
      detectProjectCommands(project(['package-lock.json'], pkg({ lint: 'eslint', test: 'jest' })))
        .verify,
    ).toEqual(['npm test', 'npm run lint']);
    // npm init's placeholder test fails on purpose; a blank script does nothing.
    expect(
      detectProjectCommands(
        project(
          ['package-lock.json'],
          pkg({ test: 'echo "Error: no test specified" && exit 1', build: ' ' }),
        ),
      ),
    ).toMatchObject({ setup: ['npm ci'], verify: [] });
    const none = detectProjectCommands(project(['package-lock.json'], pkg({ start: 'node .' })));
    expect(none.verify).toEqual([]);
    expect(none.basis[0]).toContain('scripts 里没有 build、test、lint');
  });

  it('still installs when package.json cannot be parsed', () => {
    const found = detectProjectCommands(project(['pnpm-lock.yaml'], { 'package.json': '{ oops' }));
    expect(found).toMatchObject({ setup: ['pnpm install --frozen-lockfile'], verify: [] });
    expect(found.basis[0]).toContain('解析不了');
  });

  it('says a symlinked package.json was not read rather than that it could not be parsed', () => {
    // Listed among the files with no content: a symlink, as committedRootFiles reports one.
    const found = detectProjectCommands({ files: ['package.json', 'yarn.lock'], contents: {} });
    expect(found).toMatchObject({
      setup: ['yarn install --frozen-lockfile'],
      verify: [],
      serve: null,
    });
    expect(found.basis).toEqual([
      'Node（yarn）：package.json，有 `yarn.lock`；package.json 是符号链接，没有读它的内容，没有生成检查命令',
      '没有建议启动命令：package.json 是符号链接，没有读它的 scripts；项目要起服务时请按实际情况填写',
    ]);
    expect(found.basis.join('\n')).not.toContain('解析不了');
    setLang('en');
    expect(detectProjectCommands({ files: ['package.json'], contents: {} }).basis).toEqual([
      'Node (npm): package.json, no lock file found, so npm; package.json is a symlink, whose content is not read, so no verify commands',
      'No start command suggested: package.json is a symlink whose scripts were not read; fill one in if the project has a service to start',
    ]);
  });

  it('adds ruff to Python only when the project sets it up', () => {
    const bare = '[project]\nname = "demo"\n';
    expect(detectProjectCommands(project(['uv.lock'], { 'pyproject.toml': bare }))).toMatchObject({
      setup: ['uv sync'],
      verify: ['uv run pytest'],
    });
    const ruffVerify = ['uv run ruff check .', 'uv run ruff format --check .', 'uv run pytest'];
    // Configured in pyproject.toml, its own file, or among the dependencies.
    for (const files of [
      project(['uv.lock'], { 'pyproject.toml': `${bare}\n[tool.ruff.lint]\nselect = ["E"]\n` }),
      project(['uv.lock', 'ruff.toml'], { 'pyproject.toml': bare }),
      project(['uv.lock', '.ruff.toml'], { 'pyproject.toml': bare }),
      project(['uv.lock'], {
        'pyproject.toml': `${bare}\n[dependency-groups]\ndev = ["pytest>=8", "ruff>=0.6"]\n`,
      }),
    ]) {
      expect(detectProjectCommands(files).verify).toEqual(ruffVerify);
    }
    // Another package whose name starts with ruff is not ruff.
    expect(
      detectProjectCommands(
        project(['uv.lock'], { 'pyproject.toml': `${bare}dependencies = ["ruff-lsp"]\n` }),
      ).verify,
    ).toEqual(['uv run pytest']);
    expect(
      detectProjectCommands(project([], { 'requirements.txt': 'pytest\nruff==0.6.0\n' })).verify,
    ).toEqual(['.venv/bin/ruff check .', '.venv/bin/ruff format --check .', '.venv/bin/pytest']);
  });

  it('installs a pyproject.toml project with pip, and says when it has no dev extra', () => {
    const withDev = detectProjectCommands(project([], { 'pyproject.toml': PYPROJECT }));
    expect(withDev.setup).toEqual(['python3 -m venv .venv', ".venv/bin/pip install -e '.[dev]'"]);
    expect(withDev.basis[0]).not.toContain('dev 可选依赖');
    const noDev = detectProjectCommands(
      project([], { 'pyproject.toml': '[project]\nname = "x"\n' }),
    );
    expect(noDev.setup).toEqual(['python3 -m venv .venv', ".venv/bin/pip install -e '.[dev]'"]);
    expect(noDev.verify).toEqual(['.venv/bin/pytest']);
    expect(noDev.basis[0]).toContain('dev 可选依赖');
    // pyproject.toml wins over requirements.txt; uv.lock without pyproject.toml is not uv.
    expect(
      detectProjectCommands(
        project([], { 'pyproject.toml': PYPROJECT, 'requirements.txt': 'pytest\n' }),
      ).setup,
    ).toEqual(['python3 -m venv .venv', ".venv/bin/pip install -e '.[dev]'"]);
    expect(
      detectProjectCommands(project(['uv.lock'], { 'requirements.txt': 'pytest\n' })).setup,
    ).toEqual(['python3 -m venv .venv', '.venv/bin/pip install -r requirements.txt']);
  });

  it('adds make test only for a makefile with a test target', () => {
    const make = (text: string, file = 'Makefile') =>
      detectProjectCommands(project([], { [file]: text }));
    expect(make('test:\n\tpytest\n').verify).toEqual(['make test']);
    expect(make('unit test: deps\n\tx\n').verify).toEqual(['make test']);
    expect(make('test::\n\tx\n').verify).toEqual(['make test']);
    expect(make('check:\n\tx\n', 'makefile').verify).toEqual([]);
    // Not targets: variables, recipe lines, comments, prerequisites, .PHONY's list.
    for (const text of [
      'test := 1\nall:\n\techo\n',
      'test ::= 1\n',
      'all:\n\ttest: x\n',
      '# test: x\n',
      'all: test\n',
      '.PHONY: test\n',
    ]) {
      expect(make(text)).toMatchObject({ setup: [], verify: [] });
    }
    // make reads GNUmakefile before Makefile.
    const both = detectProjectCommands(
      project([], { GNUmakefile: 'all:\n\tx\n', Makefile: 'test:\n\tx\n' }),
    );
    expect(both.verify).toEqual([]);
    const basis = make('test:\n\tx\n').basis;
    expect(basis).toEqual([
      'Makefile：Makefile 里有 test 目标',
      '没有建议启动命令：从 Makefile 看不出服务怎么起；项目要起服务时请按实际情况填写',
    ]);
  });

  it('puts the ecosystems of a mixed project together in a fixed order, no command twice', () => {
    const found = detectProjectCommands(
      project(['Cargo.toml', 'go.mod', 'uv.lock', 'pnpm-lock.yaml'], {
        Makefile: MAKEFILE,
        'pyproject.toml': '[project]\nname = "x"\n',
        'package.json': JSON.stringify({ scripts: { test: 'make test' } }),
      }),
    );
    expect(found.setup).toEqual([
      'pnpm install --frozen-lockfile',
      'uv sync',
      'go mod download',
      'cargo fetch',
    ]);
    expect(found.verify).toEqual([
      'pnpm test',
      'uv run pytest',
      'go build ./...',
      'go vet ./...',
      'go test ./...',
      'cargo build --all-targets',
      'cargo clippy --all-targets -- -D warnings',
      'cargo test',
      'cargo fmt --check',
      'make test',
    ]);
    expect(found.basis.map((line) => line.split('：')[0])).toEqual([
      'Node（pnpm）',
      'Python（uv）',
      'Go',
      'Rust',
      'Makefile',
      '没有建议启动命令',
    ]);
    expect(found.serve).toBeNull();
  });

  it('keeps a command the ecosystems share once', () => {
    const found = detectProjectCommands({
      files: ['package.json', 'package-lock.json', 'Makefile'],
      contents: {
        'package.json': JSON.stringify({ scripts: { test: 'make test' } }),
        Makefile: 'test:\n\tnpm test\n',
      },
    });
    expect(found.verify).toEqual(['npm test', 'make test']);
    const twice = detectProjectCommands(project(['go.mod', 'go.mod']));
    expect(twice.verify).toEqual(['go build ./...', 'go vet ./...', 'go test ./...']);
  });

  it('suggests nothing when it recognises nothing, and says so', () => {
    for (const files of [
      project([]),
      project(['README.md', 'main.c', 'CMakeLists.txt']),
      project([], { Makefile: 'all:\n\tcc main.c\n' }),
      // manage.py alone is not a Python project: nothing would install Django.
      project(['manage.py']),
    ]) {
      const found = detectProjectCommands(files);
      expect(found.setup).toEqual([]);
      expect(found.verify).toEqual([]);
      expect(found.serve).toBeNull();
      // The start command is in the one line saying nothing was recognised.
      expect(found.basis).toHaveLength(1);
      expect(found.basis[0]).toContain('没有认得出的项目文件');
      expect(found.basis[0]).toContain('启动命令');
    }
  });

  it('writes the basis in English with no Chinese left', () => {
    setLang('en');
    const cases = [
      project(['pnpm-lock.yaml'], { 'package.json': PACKAGE_JSON }),
      project([], { 'package.json': '{' }),
      project([], { 'package.json': JSON.stringify({ packageManager: 'bun@1.1.0' }) }),
      project([], { 'package.json': JSON.stringify({ scripts: { start: 'node .' } }) }),
      project(['package.json']),
      project(['uv.lock'], { 'pyproject.toml': PYPROJECT }),
      project([], { 'pyproject.toml': '[project]\nname = "x"\n' }),
      project([], { 'requirements.txt': 'pytest\n' }),
      project(['manage.py', 'uv.lock'], { 'pyproject.toml': PYPROJECT }),
      project(['manage.py'], { 'requirements.txt': 'django\n', 'package.json': PACKAGE_JSON }),
      project(['go.mod', 'Cargo.toml'], { Makefile: MAKEFILE }),
      project(['README.md']),
    ];
    for (const files of cases) {
      const found = detectProjectCommands(files);
      for (const line of [...found.basis, found.serve?.basis ?? '']) {
        expect(line).not.toMatch(/[一-鿿]/);
      }
    }
    expect(
      detectProjectCommands(project(['yarn.lock'], { 'package.json': PACKAGE_JSON })).basis,
    ).toEqual(['Node (yarn): package.json, `yarn.lock` is there; scripts has build, test, lint']);
    expect(detectProjectCommands(project(['go.mod', 'Cargo.toml'])).basis[2]).toBe(
      'No start command suggested: go.mod, Cargo.toml do not tell how the service starts; fill one in if the project has a service to start',
    );
  });
});

describe('the start command detectProjectCommands suggests', () => {
  const node = (scripts: Record<string, string> | undefined, files: string[] = []) =>
    detectProjectCommands(project(files, { 'package.json': JSON.stringify({ scripts }) }));

  it("runs package.json's dev script, else its start script, from the root", () => {
    expect(node({ dev: 'vite' }).serve).toEqual({
      command: 'npm run dev',
      readyPath: '/',
      basis: expect.stringContaining('scripts 里有 dev'),
    });
    expect(node({ start: 'node server.js' }).serve).toEqual({
      command: 'npm start',
      readyPath: '/',
      basis: expect.stringContaining('scripts 里没有 dev，有 start'),
    });
    expect(node({ start: 'node server.js', dev: 'nodemon server.js' }).serve?.command).toBe(
      'npm run dev',
    );
    // A blank dev script is no script.
    expect(node({ dev: ' ', start: 'node .' }).serve?.command).toBe('npm start');
    // The service has its own basis; the ecosystems' lines stay one each.
    expect(node({ dev: 'vite', test: 'vitest' }, ['package-lock.json']).basis).toEqual([
      'Node（npm）：package.json，有 `package-lock.json`；scripts 里有 test',
    ]);
  });

  it('says the script must listen on 127.0.0.1 at $PORT', () => {
    const basis = node({ dev: 'vite' }, ['pnpm-lock.yaml']).serve?.basis;
    expect(basis).toBe(
      'Node：package.json 的 scripts 里有 dev，用 pnpm 运行它；服务要在 127.0.0.1 上监听环境变量 PORT 给的端口，脚本不是这样时请改命令（比如 vite 要加 --host 127.0.0.1 --port $PORT）',
    );
  });

  it('runs the script with the package manager detected', () => {
    const managers: [string, string, string][] = [
      ['package-lock.json', 'npm run dev', 'npm start'],
      ['pnpm-lock.yaml', 'pnpm dev', 'pnpm start'],
      ['yarn.lock', 'yarn dev', 'yarn start'],
      ['bun.lock', 'bun run dev', 'bun run start'],
    ];
    for (const [lock, dev, start] of managers) {
      expect({ lock, dev: node({ dev: 'x' }, [lock]).serve?.command }).toEqual({ lock, dev });
      expect({ lock, start: node({ start: 'x' }, [lock]).serve?.command }).toEqual({
        lock,
        start,
      });
    }
    // The packageManager field decides, as for the other commands.
    const pkg = JSON.stringify({ packageManager: 'yarn@4.5.0', scripts: { dev: 'next dev' } });
    expect(
      detectProjectCommands(project(['package-lock.json'], { 'package.json': pkg })).serve?.command,
    ).toBe('yarn dev');
  });

  it('suggests none for a package.json without dev or start, and says why', () => {
    // What npm init writes.
    const init = {
      test: 'echo "Error: no test specified" && exit 1',
    };
    for (const scripts of [init, { build: 'tsc', serve: 'node .' }, undefined]) {
      const found = node(scripts, ['package-lock.json']);
      expect(found.serve).toBeNull();
      expect(found.basis[1]).toBe(
        '没有建议启动命令：package.json 的 scripts 里没有 dev、start；项目要起服务时请按实际情况填写',
      );
    }
  });

  it('suggests none for a package.json it cannot read or parse', () => {
    const symlink = detectProjectCommands(project(['package.json', 'pnpm-lock.yaml']));
    expect(symlink.serve).toBeNull();
    expect(symlink.basis[1]).toContain('package.json 是符号链接，没有读它的 scripts');
    // Not even a dev script mentioned in an unparsable text.
    const broken = detectProjectCommands(
      project([], { 'package.json': '{ "scripts": { "dev": "vite" }' }),
    );
    expect(broken.serve).toBeNull();
    expect(broken.basis[1]).toContain('package.json 解析不了');
    const array = detectProjectCommands(project([], { 'package.json': '["dev"]' }));
    expect(array.serve).toBeNull();
  });

  it("runs Django's manage.py with the Python the setup commands install", () => {
    const uv = detectProjectCommands(
      project(['manage.py', 'uv.lock'], { 'pyproject.toml': PYPROJECT }),
    );
    expect(uv.setup).toEqual(['uv sync']);
    expect(uv.serve).toEqual({
      command: 'uv run python manage.py runserver 127.0.0.1:$PORT',
      readyPath: '/',
      basis: expect.stringContaining('uv 的环境'),
    });
    expect(uv.basis).toHaveLength(1);
    const venvProjects: Record<string, string>[] = [
      { 'pyproject.toml': PYPROJECT },
      { 'requirements.txt': 'django\n' },
    ];
    for (const contents of venvProjects) {
      const venv = detectProjectCommands(project(['manage.py'], contents));
      expect(venv.setup[0]).toBe('python3 -m venv .venv');
      expect(venv.serve).toEqual({
        command: '.venv/bin/python manage.py runserver 127.0.0.1:$PORT',
        readyPath: '/',
        basis: expect.stringContaining('.venv'),
      });
    }
    // uv.lock without pyproject.toml is not uv, for the service as for the setup.
    expect(
      detectProjectCommands(project(['manage.py', 'uv.lock'], { 'requirements.txt': 'django\n' }))
        .serve?.command,
    ).toBe('.venv/bin/python manage.py runserver 127.0.0.1:$PORT');
    // Without manage.py, Python suggests none.
    const plain = detectProjectCommands(project(['uv.lock'], { 'pyproject.toml': PYPROJECT }));
    expect(plain.serve).toBeNull();
    expect(plain.basis[1]).toContain('根目录没有 Django 的 manage.py');
  });

  it("prefers manage.py to package.json's script and says why", () => {
    const found = detectProjectCommands(
      project(['manage.py', 'package-lock.json'], {
        'requirements.txt': 'django\n',
        'package.json': PACKAGE_JSON,
      }),
    );
    expect(found.serve?.command).toBe('.venv/bin/python manage.py runserver 127.0.0.1:$PORT');
    expect(found.serve?.basis).toContain('`npm run dev`');
    expect(found.serve?.basis).toContain('通常只用来构建前端资源');
    // Both setups and the ecosystems' lines are kept.
    expect(found.setup).toEqual([
      'npm ci',
      'python3 -m venv .venv',
      '.venv/bin/pip install -r requirements.txt',
    ]);
    expect(found.basis).toHaveLength(2);
    // Node's start command when Python has no manage.py.
    expect(
      detectProjectCommands(
        project(['package-lock.json'], {
          'requirements.txt': 'pytest\n',
          'package.json': PACKAGE_JSON,
        }),
      ).serve?.command,
    ).toBe('npm run dev');
  });

  it('suggests none for Go, Rust or a Makefile, naming their files together', () => {
    for (const [files, why] of [
      [project(['go.mod']), '从 go.mod 看不出服务怎么起'],
      [project(['Cargo.toml']), '从 Cargo.toml 看不出服务怎么起'],
      [project([], { Makefile: MAKEFILE }), '从 Makefile 看不出服务怎么起'],
      [project(['go.mod'], { Makefile: MAKEFILE }), '从 go.mod、Makefile 看不出服务怎么起'],
    ] as const) {
      const found = detectProjectCommands(files);
      expect(found.serve).toBeNull();
      expect(found.basis.at(-1)).toBe(`没有建议启动命令：${why}；项目要起服务时请按实际情况填写`);
    }
    // Every reason, Node's and Python's first.
    const mixed = detectProjectCommands(
      project(['go.mod'], { 'package.json': '{}', 'requirements.txt': 'x\n' }),
    );
    expect(mixed.basis.at(-1)).toBe(
      '没有建议启动命令：package.json 的 scripts 里没有 dev、start；根目录没有 Django 的 manage.py；从 go.mod 看不出服务怎么起；项目要起服务时请按实际情况填写',
    );
    // Go's or Rust's files do not stop Node's suggestion.
    expect(
      detectProjectCommands(project(['go.mod', 'Cargo.toml'], { 'package.json': PACKAGE_JSON }))
        .serve?.command,
    ).toBe('npm run dev');
  });
});

describe('the variables detectProjectCommands reads from an example env file', () => {
  const env = (contents: Record<string, string>, files: string[] = []) =>
    detectProjectCommands(project(files, contents));

  it('takes the names of KEY= lines, skipping comments and blank lines', () => {
    const found = env({ '.env.example': '# 数据库连接串\nDATABASE_URL=\n' });
    expect(found.envVars).toEqual({ names: ['DATABASE_URL'], file: '.env.example' });
    expect(found.basis.at(-1)).toBe(
      '环境变量：`.env.example` 列了 DATABASE_URL，环境变量表单里会列出它们，标出还没登记的',
    );
  });

  it('never reads the values', () => {
    const found = env({
      '.env.example':
        'DATABASE_URL=postgres://user:hunter2@localhost/db\n  API_KEY = "sk-example" # 注释\nEMPTY=\n',
    });
    expect(found.envVars?.names).toEqual(['DATABASE_URL', 'API_KEY', 'EMPTY']);
    const all = JSON.stringify(found);
    expect(all).not.toContain('hunter2');
    expect(all).not.toContain('sk-example');
  });

  it('takes export KEY= lines, Windows line ends and a BOM, each name once in order', () => {
    const found = env({
      '.env.example': '﻿export B_KEY=1\r\n\r\nA_KEY=2\r\n\t# C_KEY=3\r\nexport\tB_KEY=4\r\n',
    });
    expect(found.envVars?.names).toEqual(['B_KEY', 'A_KEY']);
  });

  it('leaves out names a repo cannot have, and says which reserved ones it left out', () => {
    const found = env({
      '.env.example':
        'PORT=3000\nNODE_ENV=development\n1BAD=x\nmy-var=y\nno equals sign\nGH_TOKEN=\nARES1_X=\n=nameless\n__proto__=x\n',
    });
    expect(found.envVars?.names).toEqual(['NODE_ENV']);
    expect(found.basis.at(-1)).toBe(
      '环境变量：`.env.example` 列了 NODE_ENV，环境变量表单里会列出它们，标出还没登记的；PORT、GH_TOKEN、ARES1_X 是保留名，Master 自己设置或者不让仓库设置，没有列出',
    );
  });

  it("counts Gitea's token variables and the one config.yaml names as reserved", () => {
    const example = { '.env.example': 'API_KEY=\nGITEA_TOKEN=\nMY_PAT=\n' };
    const found = detectProjectCommands(project([], example), ['MY_PAT']);
    expect(found.envVars?.names).toEqual(['API_KEY']);
    expect(found.basis.at(-1)).toContain('GITEA_TOKEN、MY_PAT 是保留名');
    // Without a gitea section naming it, the name is the repo's to register.
    expect(env(example).envVars?.names).toEqual(['API_KEY', 'MY_PAT']);
  });

  it('does not take the lines of a multi-line quoted value for variables', () => {
    const found = env({
      '.env.example': [
        'PRIVATE_KEY="-----BEGIN KEY-----',
        'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A==',
        'QUOTED=\\"still the value\\"',
        '-----END KEY-----"',
        "SINGLE='a",
        'NOT_A_VAR=b',
        "'",
        'AFTER=1',
        // Never closed: dotenv takes the quote as part of this line's value.
        'OPEN="unclosed',
        'LAST=1',
      ].join('\n'),
    });
    expect(found.envVars?.names).toEqual(['PRIVATE_KEY', 'SINGLE', 'AFTER', 'OPEN', 'LAST']);
  });

  it('reads the first example file there, in the order .env.example, .sample, .template, .dist', () => {
    const files = {
      '.env.dist': 'D=\n',
      '.env.template': 'C=\n',
      '.env.sample': 'B=\n',
      '.env.example': 'A=\n',
    };
    expect(env(files).envVars).toEqual({ names: ['A'], file: '.env.example' });
    const { '.env.example': _a, ...noExample } = files;
    expect(env(noExample).envVars).toEqual({ names: ['B'], file: '.env.sample' });
    expect(env({ '.env.dist': 'D=\n' }).envVars).toEqual({ names: ['D'], file: '.env.dist' });
    expect(env({ '.env.template': 'C=\n' }).envVars).toEqual({
      names: ['C'],
      file: '.env.template',
    });
    // Only one line of basis, on the file read.
    expect(env(files).basis.filter((line) => line.startsWith('环境变量'))).toHaveLength(1);
    // .env itself and other files are not example files.
    expect(env({}, ['.env', '.env.local', '.env.production']).envVars).toBeNull();
  });

  it('skips a symlinked example file for a regular one, and does not read it otherwise', () => {
    // A symlink is in the files but its content is not read.
    expect(env({ '.env.sample': 'B=\n' }, ['.env.example']).envVars).toEqual({
      names: ['B'],
      file: '.env.sample',
    });
    const linked = env({}, ['.env.example']);
    expect(linked.envVars).toEqual({ names: [], file: '.env.example' });
    expect(linked.basis.at(-1)).toBe(
      '环境变量：`.env.example` 是符号链接，没有读它的内容，建议不出变量名',
    );
  });

  it('says when the file has no variable to suggest', () => {
    const empty = env({ '.env.example': '# 什么都没有\n\n' });
    expect(empty.envVars).toEqual({ names: [], file: '.env.example' });
    expect(empty.basis.at(-1)).toBe(
      '环境变量：`.env.example` 里没有认得出的变量（KEY=… 这样的行），建议不出变量名',
    );
    const reserved = env({ '.env.example': 'PORT=3000\n' });
    expect(reserved.envVars).toEqual({ names: [], file: '.env.example' });
    expect(reserved.basis.at(-1)).toBe(
      '环境变量：`.env.example` 里没有仓库能登记的变量，建议不出变量名；PORT 是保留名，Master 自己设置或者不让仓库设置，没有列出',
    );
  });

  it('leaves the rest of the detection as it was without an example file', () => {
    for (const files of [...Object.values(TABLE_PROJECTS), project([]), project(['.env'])]) {
      const found = detectProjectCommands(files);
      expect(found.envVars).toBeNull();
      const withExample = detectProjectCommands({
        files: [...files.files, '.env.example'],
        contents: { ...files.contents, '.env.example': 'DATABASE_URL=\n' },
      });
      // The same commands, and the basis with one more line, last.
      expect({ ...withExample, envVars: null, basis: withExample.basis.slice(0, -1) }).toEqual(
        found,
      );
      expect(withExample.basis).toHaveLength(found.basis.length + 1);
    }
  });

  it('writes the basis in English with no Chinese left', () => {
    setLang('en');
    const cases = [
      env({ '.env.example': 'DATABASE_URL=\nAPI_KEY=\nPORT=1\n' }),
      env({ '.env.example': 'PORT=1\nCI=1\n' }),
      env({ '.env.example': '' }),
      env({}, ['.env.example']),
    ];
    for (const found of cases) {
      for (const line of found.basis) expect(line).not.toMatch(/[一-鿿]/);
    }
    expect(cases[0]?.basis.at(-1)).toBe(
      'Environment variables: `.env.example` lists DATABASE_URL, API_KEY, which the environment variables form lists, marking those not registered yet; PORT is a reserved name, which the Master sets itself or keeps from repos, so not listed',
    );
    expect(cases[1]?.basis.at(-1)).toBe(
      'Environment variables: `.env.example` has no variable a repo can register, so no names to suggest; PORT, CI are reserved names, which the Master sets itself or keeps from repos, so not listed',
    );
  });
});

/** The image `detectContainerImage` suggests, null when none; its reasons are tested apart. */
function suggested(contents: Record<string, string>) {
  return detectContainerImage(contents).image;
}

describe('the container image detectContainerImage suggests', () => {
  const DEVCONTAINER = '.devcontainer/devcontainer.json';

  it('takes the image field of .devcontainer/devcontainer.json before .devcontainer.json', () => {
    expect(
      suggested({
        [DEVCONTAINER]: '{ "image": "golang:1.22" }',
        '.devcontainer.json': '{ "image": "rust:1.78" }',
        '.nvmrc': '20\n',
      }),
    ).toEqual({
      image: 'golang:1.22',
      basis:
        '`.devcontainer/devcontainer.json` 的 image 字段是 `golang:1.22`，和项目的开发容器用同一个镜像',
    });
    expect(suggested({ '.devcontainer.json': '{ "image": "rust:1.78" }' })?.image).toBe(
      'rust:1.78',
    );
  });

  it('reads JSON with comments, leaving a // inside a string alone', () => {
    const text = [
      '// For format details, see https://aka.ms/devcontainer.json.',
      '{',
      '  /* The name',
      '     shown in VS Code. */',
      '  "name": "Demo // not a comment /* nor this */",',
      '  "image": "mcr.microsoft.com/devcontainers/typescript-node:1-20-bookworm", // the image',
      '  "postCreateCommand": "echo \\"//\\" && npm ci"',
      '}',
    ].join('\n');
    expect(suggested({ [DEVCONTAINER]: text })?.image).toBe(
      'mcr.microsoft.com/devcontainers/typescript-node:1-20-bookworm',
    );
    expect(JSON.parse(stripJsonc(text))).toEqual({
      name: 'Demo // not a comment /* nor this */',
      image: 'mcr.microsoft.com/devcontainers/typescript-node:1-20-bookworm',
      postCreateCommand: 'echo "//" && npm ci',
    });
    // A byte order mark and Windows line ends too.
    expect(suggested({ [DEVCONTAINER]: '\uFEFF{\r\n"image": "node:22" // x\r\n}' })).toMatchObject({
      image: 'node:22',
    });
  });

  it('allows trailing commas, after a comment too', () => {
    const text = `{
  "image": "python:3.12",
  "features": { "ghcr.io/devcontainers/features/node:1": {}, },
  "forwardPorts": [3000, 8000,],
  "customizations": {}, // last
}`;
    expect(suggested({ [DEVCONTAINER]: text })?.image).toBe('python:3.12');
    // A comma in a string is no trailing comma.
    expect(JSON.parse(stripJsonc('{ "a": "x,}", }'))).toEqual({ a: 'x,}' });
  });

  it('suggests nothing from a devcontainer built from a Dockerfile, and goes on', () => {
    const built = '{ "build": { "dockerfile": "Dockerfile" } }';
    expect(suggested({ [DEVCONTAINER]: built })).toBeNull();
    expect(suggested({ [DEVCONTAINER]: '{ "dockerFile": "Dockerfile" }' })).toBeNull();
    expect(suggested({ [DEVCONTAINER]: '{ "dockerComposeFile": "compose.yaml" }' })).toBeNull();
    expect(suggested({ [DEVCONTAINER]: built, '.nvmrc': 'v20.11.0\n' })).toEqual({
      image: 'node:20',
      basis:
        '`.nvmrc` 指定 Node `v20.11.0`，用 Docker 官方的 `node:20` 镜像；没有用的：`.devcontainer/devcontainer.json` 用 Dockerfile 构建镜像，没有 image 字段',
    });
    // The other devcontainer file comes next.
    expect(
      suggested({ [DEVCONTAINER]: built, '.devcontainer.json': '{"image":"node:22"}' }),
    ).toMatchObject({ image: 'node:22' });
  });

  it('suggests nothing from a devcontainer.json it cannot parse or without an image', () => {
    for (const text of [
      '{ "image": "node:20" ',
      '{ "image": node:20 }',
      '"node:20"',
      '["node:20"]',
      '',
      '{ "name": "demo" }',
      '{ "image": 20 }',
      '{ "image": "  " }',
    ]) {
      expect(suggested({ [DEVCONTAINER]: text })).toBeNull();
    }
    expect(
      suggested({ [DEVCONTAINER]: '{ "image": ', '.python-version': '3.12\n' })?.basis,
    ).toContain('没有用的：`.devcontainer/devcontainer.json` 解析不了');
  });

  it('suggests nothing from an image with a variable in it', () => {
    // A devcontainer variable, which only the dev container tools fill in.
    const text = `{ "image": "mcr.microsoft.com/devcontainers/base:\${localEnv:VARIANT}" }`;
    expect(suggested({ [DEVCONTAINER]: text })).toBeNull();
    expect(suggested({ [DEVCONTAINER]: text, '.nvmrc': '22' })).toMatchObject({
      image: 'node:22',
      basis: expect.stringContaining('里有变量'),
    });
  });

  it('suggests no image that cannot be registered', () => {
    for (const image of ['--privileged', 'node 20', `node:${'2'.repeat(600)}`]) {
      const text = JSON.stringify({ image });
      expect(suggested({ [DEVCONTAINER]: text })).toBeNull();
      expect(suggested({ [DEVCONTAINER]: text, '.nvmrc': '20' })).toMatchObject({
        image: 'node:20',
        basis: expect.stringContaining('的 image 字段不能登记：'),
      });
    }
    // Nor one a version file would make too long.
    expect(suggested({ '.nvmrc': `${'2'.repeat(600)}\n` })).toBeNull();
  });

  it('takes the major version of .nvmrc and .node-version', () => {
    for (const version of ['20', 'v20', '20.11.0', 'v20.11.0', '20.x', '  20.11.1  ']) {
      expect(suggested({ '.nvmrc': `${version}\n` })?.image).toBe('node:20');
      expect(suggested({ '.node-version': version })?.image).toBe('node:20');
    }
    expect(suggested({ '.nvmrc': '# the LTS\n\n22.1.0 # current\n' })).toEqual({
      image: 'node:22',
      basis: '`.nvmrc` 指定 Node `22.1.0`，用 Docker 官方的 `node:22` 镜像',
    });
    // .nvmrc first.
    expect(suggested({ '.nvmrc': '18', '.node-version': '18' })?.basis).toMatch(/^`\.nvmrc`/);
  });

  it('takes the major and minor version of .python-version', () => {
    for (const version of ['3.12', '3.12.4', '3.13.0rc1', '3.12.4\n3.11.9\n']) {
      expect(suggested({ '.python-version': version })?.image).toMatch(/^python:3\.1[23]$/);
    }
    expect(suggested({ '.python-version': '3.12.4\n3.11.9\n' })?.image).toBe('python:3.12');
    expect(suggested({ '.python-version': '3' })).toBeNull();
  });

  it('takes nodejs, python, golang and rust from .tool-versions in its line order', () => {
    const cases: [string, string][] = [
      ['nodejs 20.11.0', 'node:20'],
      ['python 3.12.4 2.7.18', 'python:3.12'],
      ['golang 1.22.3', 'golang:1.22'],
      ['rust 1.78.0', 'rust:1.78'],
    ];
    for (const [line, image] of cases) {
      expect(suggested({ '.tool-versions': `${line}\n` })?.image).toBe(image);
    }
    expect(
      suggested({
        '.tool-versions': '# tools\nterraform 1.7.0\nruby 3.3.0\ngolang 1.22.3 # go\n',
      }),
    ).toEqual({
      image: 'golang:1.22',
      basis: '`.tool-versions` 的 golang 指定 Go `1.22.3`，用 Docker 官方的 `golang:1.22` 镜像',
    });
    // Tools it does not know, a line without a version and versions it cannot make an image of.
    expect(suggested({ '.tool-versions': 'java 21\nnodejs\nrust stable\ngolang 1\n' })).toBeNull();
  });

  it('skips what names no exact version, such as lts/*, system or pypy', () => {
    for (const [file, text] of [
      ['.nvmrc', 'lts/*'],
      ['.nvmrc', 'lts/iron'],
      ['.nvmrc', 'node'],
      ['.node-version', 'stable'],
      ['.nvmrc', '>=18'],
      ['.nvmrc', ''],
      ['.python-version', 'system'],
      ['.python-version', 'pypy3.10-7.3.12'],
      ['.python-version', '3.12-dev'],
      ['.tool-versions', 'nodejs lts\npython system\n'],
    ] as const) {
      expect(suggested({ [file]: text })).toBeNull();
    }
    expect(suggested({ '.nvmrc': 'lts/*\n', '.python-version': '3.12\n' })).toEqual({
      image: 'python:3.12',
      basis:
        '`.python-version` 指定 Python `3.12`，用 Docker 官方的 `python:3.12` 镜像；没有用的：`.nvmrc` 的 `lts/*` 推不出具体的 Node 版本',
    });
  });

  it('suggests only the first language named, and says the others were ignored', () => {
    expect(
      suggested({
        '.nvmrc': '20\n',
        '.node-version': '20.11.0\n',
        '.python-version': '3.12\n',
        '.tool-versions': 'nodejs 20.11.0\npython 3.12.4\ngolang 1.22.3\nnodejs 18.0.0\n',
      }),
    ).toEqual({
      image: 'node:20',
      basis:
        '`.nvmrc` 指定 Node `20`，用 Docker 官方的 `node:20` 镜像；`python:3.12`（`.python-version`）、`golang:1.22`（`.tool-versions` 的 golang）、`node:18`（`.tool-versions` 的 nodejs）被忽略了：只建议排在最前面的一个，项目要几种工具链时请换成都装好了的镜像',
    });
    // The devcontainer's image is the project's own: nothing is said of the version files.
    expect(
      suggested({ [DEVCONTAINER]: '{"image":"node:20"}', '.python-version': '3.12' })?.basis,
    ).not.toContain('python');
  });

  it('suggests nothing without any of its files', () => {
    expect(suggested({})).toBeNull();
    expect(suggested({ 'package.json': '{}', '.env.example': 'A=1' })).toBeNull();
    expect(IMAGE_READ_FILES).toEqual([
      '.devcontainer/devcontainer.json',
      '.devcontainer.json',
      '.nvmrc',
      '.node-version',
      '.python-version',
      '.tool-versions',
    ]);
  });

  it('gives the image of every row of the version files table in docs/examples/README.md', () => {
    const readme = readFileSync(join(import.meta.dirname, '../docs/examples/README.md'), 'utf8');
    let rows = 0;
    for (const line of readme.split('\n')) {
      const cells = /^\s*\| (`\.[^|]+) \| `([^`]+)` \| `([^`]+)` \|$/.exec(line);
      if (!cells?.[1]) continue;
      const files = [...cells[1].matchAll(/`([^`]+)`/g)].map((m) => m[1] as string);
      for (const file of files) {
        expect(VERSION_FILES).toContain(file);
        expect(suggested({ [file]: `${cells[2]}\n` })?.image, line).toBe(cells[3]);
        rows++;
      }
    }
    expect(rows).toBe(7);
  });

  it('writes the basis in English with no Chinese left', () => {
    setLang('en');
    const cases = [
      suggested({ [DEVCONTAINER]: '{"image":"node:20"}' }),
      suggested({
        [DEVCONTAINER]: '{ "build": {} }',
        '.devcontainer.json': `{ "image": "a:\${x}" }`,
        '.nvmrc': 'lts/*',
        '.node-version': '',
        '.python-version': 'system',
        '.tool-versions': 'golang 1.22.3\npython 3.12.1\nrust 1.78.0\n',
      }),
      suggested({ [DEVCONTAINER]: '{', '.nvmrc': '20' }),
      suggested({ [DEVCONTAINER]: '{"dockerComposeFile":"x"}', '.nvmrc': '20' }),
      suggested({ [DEVCONTAINER]: '{"name":"x"}', '.nvmrc': '20' }),
      suggested({ [DEVCONTAINER]: '{"image":"-x"}', '.nvmrc': '20' }),
      suggested({ '.tool-versions': 'nodejs 20\npython 3.12\n' }),
    ];
    for (const found of cases) {
      expect(found).not.toBeNull();
      expect(found?.basis).not.toMatch(/[一-鿿]/);
    }
    expect(cases[0]?.basis).toBe(
      "The image field of `.devcontainer/devcontainer.json` is `node:20`, the image of the project's dev container",
    );
    expect(cases[1]).toEqual({
      image: 'golang:1.22',
      basis: [
        "The golang line of `.tool-versions` asks for Go `1.22.3`, so Docker's official `golang:1.22` image",
        '`python:3.12` (the python line of `.tool-versions`), `rust:1.78` (the rust line of `.tool-versions`) were ignored, as only the first is suggested: if the project needs several toolchains, pick an image that has them all',
        'not used: `.devcontainer/devcontainer.json` builds its image from a Dockerfile and has no image field',
        `the image field \`a:\${x}\` of \`.devcontainer.json\` has a variable in it`,
        "`.nvmrc`'s `lts/*` names no exact Node version",
        '`.node-version` is empty',
        "`.python-version`'s `system` names no exact Python version",
      ].join('; '),
    });
    expect(cases[6]?.basis).toContain(
      '`python:3.12` (the python line of `.tool-versions`) was ignored',
    );
  });
});

describe('why the files detectContainerImage reads gave no image', () => {
  const DEVCONTAINER = '.devcontainer/devcontainer.json';

  it('gives the reasons when it suggests none, such as an .nvmrc of lts/*', () => {
    expect(detectContainerImage({ '.nvmrc': 'lts/*\n' })).toEqual({
      image: null,
      imageSkipped: ['`.nvmrc` 的 `lts/*` 推不出具体的 Node 版本'],
    });
  });

  it('gives none without any of its files', () => {
    expect(detectContainerImage({})).toEqual({ image: null, imageSkipped: [] });
    expect(detectContainerImage({ 'package.json': '{}', '.env.example': 'A=1' })).toEqual({
      image: null,
      imageSkipped: [],
    });
  });

  it('gives a reason for every file there, in the order read', () => {
    expect(
      detectContainerImage({
        [DEVCONTAINER]: '{ "build": { "dockerfile": "Dockerfile" } }',
        '.devcontainer.json': '{',
        '.nvmrc': 'lts/*',
        '.node-version': '',
        '.python-version': 'system',
        '.tool-versions': 'ruby 3.3.0\nterraform 1.7.0\n',
      }),
    ).toEqual({
      image: null,
      imageSkipped: [
        '`.devcontainer/devcontainer.json` 用 Dockerfile 构建镜像，没有 image 字段',
        '`.devcontainer.json` 解析不了',
        '`.nvmrc` 的 `lts/*` 推不出具体的 Node 版本',
        '`.node-version` 是空的',
        '`.python-version` 的 `system` 推不出具体的 Python 版本',
        '`.tool-versions` 里没有 Node、Python、Go、Rust 的版本',
      ],
    });
  });

  it('says why a .tool-versions without a version of a known language gave none', () => {
    const none = ['`.tool-versions` 里没有 Node、Python、Go、Rust 的版本'];
    for (const text of ['', '# tools\n', 'java 21\nnodejs\n']) {
      expect(detectContainerImage({ '.tool-versions': text }).imageSkipped).toEqual(none);
    }
    // A line of a known language that names no exact version says so itself, and nothing more.
    expect(detectContainerImage({ '.tool-versions': 'ruby 3.3\nrust stable\n' })).toEqual({
      image: null,
      imageSkipped: ['`.tool-versions` 的 rust 的 `stable` 推不出具体的 Rust 版本'],
    });
    // Beside a suggested image, the basis says it too.
    expect(detectContainerImage({ '.nvmrc': '20', '.tool-versions': 'ruby 3.3\n' })).toEqual({
      image: {
        image: 'node:20',
        basis:
          '`.nvmrc` 指定 Node `20`，用 Docker 官方的 `node:20` 镜像；没有用的：`.tool-versions` 里没有 Node、Python、Go、Rust 的版本',
      },
      imageSkipped: ['`.tool-versions` 里没有 Node、Python、Go、Rust 的版本'],
    });
  });

  it('gives the same reasons as the basis of an image suggested', () => {
    const built = '{ "dockerFile": "Dockerfile" }';
    const found = detectContainerImage({ [DEVCONTAINER]: built, '.python-version': '3.12' });
    expect(found.image?.image).toBe('python:3.12');
    expect(found.imageSkipped).toEqual([
      '`.devcontainer/devcontainer.json` 用 Dockerfile 构建镜像，没有 image 字段',
    ]);
    expect(found.image?.basis).toContain(`没有用的：${found.imageSkipped[0]}`);
    // A devcontainer's image is taken before any version file is read.
    expect(
      detectContainerImage({ '.devcontainer.json': '{"image":"node:22"}', '.nvmrc': 'lts/*' }),
    ).toEqual({
      image: {
        image: 'node:22',
        basis: '`.devcontainer.json` 的 image 字段是 `node:22`，和项目的开发容器用同一个镜像',
      },
      imageSkipped: [],
    });
  });

  it('gives the reasons in English with no Chinese left', () => {
    setLang('en');
    const found = detectContainerImage({
      [DEVCONTAINER]: '{ "dockerComposeFile": "compose.yaml" }',
      '.devcontainer.json': `{ "image": "a:\${x}" }`,
      '.nvmrc': 'lts/*',
      '.node-version': '',
      '.python-version': 'pypy3.10-7.3.12',
      '.tool-versions': 'java 21\n',
    });
    expect(found).toEqual({
      image: null,
      imageSkipped: [
        '`.devcontainer/devcontainer.json` uses Docker Compose and has no image field',
        `the image field \`a:\${x}\` of \`.devcontainer.json\` has a variable in it`,
        "`.nvmrc`'s `lts/*` names no exact Node version",
        '`.node-version` is empty',
        "`.python-version`'s `pypy3.10-7.3.12` names no exact Python version",
        '`.tool-versions` names no version of Node, Python, Go or Rust',
      ],
    });
    expect(found.imageSkipped.join('\n')).not.toMatch(/[一-鿿]/);
  });
});
