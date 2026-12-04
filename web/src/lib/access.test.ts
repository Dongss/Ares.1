import { afterEach, describe, expect, it } from 'vitest';
import type { AccessView } from '../../../src/api/types.js';
import { setLang } from '../../../src/i18n.js';
import {
  accessNow,
  listenAddress,
  listenBadge,
  listenText,
  rotateCommand,
  rotatedText,
  rotateHint,
  rotateLabels,
  rotateLocalOnlyText,
  sshTunnelCommand,
  tokenBadge,
  tokenMissingText,
  tokenRequiredText,
  viewerLabel,
} from './access.js';

const CJK = /[　-〿一-鿿＀-￯]/;
const FILE = '/home/me/.ares1/secrets/api-token';

afterEach(() => setLang('zh'));

function view(over: Partial<AccessView> = {}): AccessView {
  return {
    listen: '127.0.0.1',
    port: 4870,
    remote: false,
    tokenRequired: true,
    tokenFile: FILE,
    tokenExists: false,
    local: true,
    ...over,
  };
}

/** Every text the remote access block and the guide may show of `v`. */
function texts(v: AccessView): string[] {
  const missing = tokenMissingText(v);
  return [
    accessNow(v),
    listenBadge(v).label,
    listenText(v),
    tokenRequiredText(v),
    tokenBadge(v).label,
    ...(missing === null ? [] : [missing]),
    viewerLabel(v),
    rotateLocalOnlyText(),
    ...Object.values(rotateLabels(v)),
    rotateHint(v),
    rotatedText(v.tokenFile, v.tokenExists),
    sshTunnelCommand(v.port),
  ];
}

const VIEWS: AccessView[] = [
  view(),
  view({ tokenExists: true }),
  view({ listen: '0.0.0.0', remote: true, tokenExists: true }),
  view({ listen: '100.64.0.1', remote: true, tokenExists: false }),
  view({ listen: '::', remote: true, tokenExists: true, local: false }),
  view({ remote: false, tokenExists: false, local: false }),
  view({ tokenRequired: false }),
];

describe('where the Master listens', () => {
  it('writes the address as a URL does, an IPv6 one in brackets', () => {
    expect(listenAddress(view())).toBe('127.0.0.1:4870');
    expect(listenAddress(view({ listen: '0.0.0.0', port: 8080 }))).toBe('0.0.0.0:8080');
    expect(listenAddress(view({ listen: '::' }))).toBe('[::]:4870');
    expect(listenAddress(view({ listen: 'fd7a:115c:a1e0::1' }))).toBe('[fd7a:115c:a1e0::1]:4870');
    expect(listenAddress(view({ listen: 'mac.tailnet.ts.net' }))).toBe('mac.tailnet.ts.net:4870');
  });

  it('tells whether other devices reach it directly, and how to open the dashboard if not', () => {
    expect(listenBadge(view())).toEqual({ label: '只有本机', tone: 'muted' });
    expect(listenBadge(view({ remote: true }))).toEqual({
      label: '别的设备能连上',
      tone: 'active',
    });
    const local = listenText(view());
    expect(local).toContain('config.yaml 里设置 listen（或启动时加 --listen）后重启 Master');
    expect(local).toContain('SSH 隧道');
    expect(local).toContain('反向代理');
    expect(listenText(view({ remote: true }))).toBe(
      '别的设备能直接连上 Master，在浏览器里打开这个地址后用访问令牌登录。',
    );
    expect(accessNow(view())).toBe(
      '现在 Master 只在本机的 127.0.0.1:4870 上监听，别的设备要经 SSH 隧道或反向代理才连得上。',
    );
    expect(accessNow(view({ listen: '100.64.0.1', remote: true }))).toBe(
      '现在 Master 在 100.64.0.1:4870 上监听，别的设备能直接连上，用访问令牌登录。',
    );
  });

  it('says that requests from elsewhere log in with the token, those through a proxy too', () => {
    expect(tokenRequiredText(view())).toBe('要用访问令牌登录，经本机的反向代理转发来的也一样');
    expect(tokenRequiredText(view({ tokenRequired: false }))).toBe('不用登录');
  });
});

describe('the token', () => {
  it('tells whether there is one, and what its want means', () => {
    expect(tokenBadge(view({ tokenExists: true }))).toEqual({ label: '已有令牌', tone: 'success' });
    expect(tokenBadge(view())).toEqual({ label: '还没有令牌', tone: 'attention' });
    expect(tokenMissingText(view({ tokenExists: true }))).toBeNull();
    // Listening on this machine only: needed only through a reverse proxy.
    expect(tokenMissingText(view())).toBe(
      '还没有令牌。只经 SSH 隧道打开看板时用不到它；要经反向代理从别的设备打开看板，先生成一个。点下面的「生成令牌」生成一个。',
    );
    // Listening beyond it: no login from elsewhere succeeds.
    expect(tokenMissingText(view({ remote: true }))).toBe(
      '令牌文件不在，或者里面不像令牌：从别的设备登录都不会成功。点下面的「生成令牌」生成一个。',
    );
    // A browser elsewhere cannot make one.
    expect(tokenMissingText(view({ remote: true, local: false }))).toContain(
      '在 Master 所在的机器上打开看板生成一个',
    );
  });

  it('replaces the token, or makes the first one', () => {
    expect(rotateLabels(view({ tokenExists: true }))).toEqual({
      label: '换令牌',
      confirmLabel: '确认换令牌',
      busy: '换令牌中…',
    });
    expect(rotateLabels(view())).toEqual({
      label: '生成令牌',
      confirmLabel: '确认生成令牌',
      busy: '生成中…',
    });
    expect(rotateHint(view({ tokenExists: true }))).toContain('旧令牌马上失效');
    expect(rotateHint(view())).toContain('写进上面的文件');
  });

  it('tells where to read the new token, and that every login from elsewhere ended', () => {
    expect(rotatedText(FILE, true)).toBe(
      `新令牌已写进 ${FILE}，到这个文件里取。旧令牌和所有从别的设备的登录都已失效：那里的看板要用新令牌重新登录，脚本也要换上新令牌。`,
    );
    expect(rotatedText(FILE, false)).toBe(
      `令牌已生成，写在 ${FILE}，到这个文件里取，用它在别的设备上登录。`,
    );
  });

  it('tells a browser elsewhere why it cannot replace the token', () => {
    expect(viewerLabel(view())).toBe('在 Master 所在的机器上，不用登录');
    expect(viewerLabel(view({ local: false }))).toBe('从别的设备登录的');
    expect(rotateLocalOnlyText()).toContain('只能在 Master 所在的机器上');
  });

  it('gives the commands for the tunnel and for replacing the token, on the port in use', () => {
    expect(sshTunnelCommand(8080)).toBe('ssh -N -L 8080:127.0.0.1:8080 <用户>@<Master 所在的机器>');
    expect(rotateCommand(8080)).toBe('curl -X POST http://127.0.0.1:8080/api/session/rotate');
  });
});

describe('in English', () => {
  it('words everything in English, the plain forms included', () => {
    setLang('en');
    expect(accessNow(view({ listen: '::', remote: true }))).toBe(
      'The Master now listens on [::]:4870: other devices reach it directly and log in with the access token.',
    );
    expect(rotatedText(FILE, true)).toBe(
      `The new token is in ${FILE}; read it there. The old token and every login from another device have ended: dashboards there must log in again with the new token, and scripts need it too.`,
    );
    expect(rotateLabels(view())).toEqual({
      label: 'Make a token',
      confirmLabel: 'Make it now',
      busy: 'Making…',
    });
    expect(sshTunnelCommand(4870)).toBe(
      "ssh -N -L 4870:127.0.0.1:4870 <user>@<the Master's machine>",
    );
    for (const v of VIEWS) {
      for (const text of texts(v)) expect(text).not.toMatch(CJK);
    }
  });

  it('words everything in Chinese too', () => {
    for (const v of VIEWS) {
      for (const text of texts(v)) expect(text).not.toBe('');
    }
  });
});
