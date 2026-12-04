#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { brandName } from './brand.js';
import { ConfigError } from './config/load.js';
import { listenAddressProblem } from './config/schema.js';
import { langOfLocale, setLang, t } from './i18n.js';
import { Master } from './master.js';

function usage(): string {
  return t({
    zh: `用法：ares1 [--home <目录>] [--port <端口>] [--listen <地址>]

启动${brandName()} Master 服务。

  --home     数据目录，默认 $ARES1_HOME 或 ~/.ares1
  --port     端口，默认使用 config.yaml 中的 port（4870）
  --listen   监听地址（IP 地址或主机名），默认使用 config.yaml 中的 listen（127.0.0.1，只有本机能访问）。
             不是回环地址时，本机以外的访问要用访问令牌登录，令牌在数据目录的 secrets/api-token，
             没有时启动会生成；填的是具体地址时，Master 也在 127.0.0.1 上监听同一个端口
`,
    en: `Usage: ares1 [--home <dir>] [--port <port>] [--listen <address>]

Start the ${brandName()} Master.

  --home     data directory, default $ARES1_HOME or ~/.ares1
  --port     port, default config.yaml's port (4870)
  --listen   address to listen on (an IP address or a hostname), default config.yaml's listen
             (127.0.0.1: this machine only). Other than a loopback address, access from elsewhere
             than this machine needs the access token, kept in the data directory's
             secrets/api-token and made on start when there is none; given a specific address,
             the Master listens on the same port of 127.0.0.1 too
`,
  });
}

/** The language the system asks for, used until config.yaml's is loaded. */
function systemLang() {
  const env = process.env;
  return (
    langOfLocale(env.LC_ALL || env.LC_MESSAGES || env.LANG) ??
    langOfLocale(Intl.DateTimeFormat().resolvedOptions().locale)
  );
}

async function main(): Promise<void> {
  const language = systemLang() ?? undefined;
  if (language) setLang(language);
  const { values } = parseArgs({
    options: {
      home: { type: 'string' },
      port: { type: 'string' },
      listen: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    process.stdout.write(usage());
    return;
  }
  const home = values.home ?? process.env.ARES1_HOME ?? join(homedir(), '.ares1');
  const port = values.port === undefined ? undefined : Number(values.port);
  if (port !== undefined && !Number.isInteger(port))
    throw new ConfigError(t({ zh: '--port 必须是整数', en: '--port must be an integer' }));
  const listen = values.listen;
  const listenProblem = listen === undefined ? null : listenAddressProblem(listen);
  if (listenProblem !== null) {
    throw new ConfigError(
      t({ zh: `--listen：${listenProblem}`, en: `--listen: ${listenProblem}` }),
    );
  }

  // Running from a build (dist/cli.js) in a git checkout: that checkout can be upgraded.
  const here = fileURLToPath(new URL('.', import.meta.url));
  const root = fileURLToPath(new URL('..', import.meta.url));
  const installDir =
    /[/\\]dist[/\\]$/.test(here) && existsSync(join(root, '.git'))
      ? root.replace(/[/\\]$/, '')
      : null;

  const master = await Master.open({ home, installDir, language });
  for (const [key, errors] of Object.entries(master.config.errors)) {
    console.warn(
      t({
        zh: `[配置] ${key} 已禁用：\n  ${errors.join('\n  ')}`,
        en: `[config] ${key} is disabled:\n  ${errors.join('\n  ')}`,
      }),
    );
  }
  for (const [key, warnings] of Object.entries(master.config.warnings)) {
    console.warn(
      t({
        zh: `[配置] ${key}：\n  ${warnings.join('\n  ')}`,
        en: `[config] ${key}:\n  ${warnings.join('\n  ')}`,
      }),
    );
  }
  const url = await master.listen(port, listen);
  console.log(
    t({
      zh: `${brandName()} Master 已启动，看板：${url}（数据目录 ${home}）`,
      en: `${brandName()} Master started, dashboard: ${url} (data directory ${home})`,
    }),
  );
  const remote = master.remoteListen;
  if (remote) {
    // The file only: this output ends up in master.out, which the token must never reach.
    const where = remote.host.includes(':')
      ? `[${remote.host}]:${master.port}`
      : `${remote.host}:${master.port}`;
    console.log(
      remote.tokenCreated
        ? t({
            zh: `Master 也在 ${where} 上监听，本机以外的访问要用访问令牌登录；令牌刚生成，在 ${remote.tokenFile}`,
            en: `The Master also listens on ${where}; access from elsewhere than this machine needs the access token to log in. The token was just made, in ${remote.tokenFile}`,
          })
        : t({
            zh: `Master 也在 ${where} 上监听，本机以外的访问要用访问令牌登录；令牌沿用已有的，在 ${remote.tokenFile}`,
            en: `The Master also listens on ${where}; access from elsewhere than this machine needs the access token to log in. The existing token is kept, in ${remote.tokenFile}`,
          }),
    );
  }

  // The upgrade script tells a deliberate stop (exit code 0) from a crash (anything else, rolled
  // back), so the exit code must be decided here and never left to an unhandled rejection.
  let closing = false;
  const shutdown = (signal: string) => {
    if (closing) return;
    closing = true;
    const stop = async () => {
      console.log(
        t({
          zh: `收到 ${signal}，正在停止（正在执行的 Run 都会回到队首）…`,
          en: `Got ${signal}, stopping (executing Runs go back to the head of the queue)…`,
        }),
      );
      await master.close();
    };
    stop().then(
      () => process.exit(0),
      (err: unknown) => {
        console.error(t({ zh: '停止时出错：', en: 'Stopping failed:' }), err);
        process.exit(1);
      },
    );
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err: unknown) => {
  console.error(err instanceof ConfigError ? err.message : err);
  process.exit(1);
});
