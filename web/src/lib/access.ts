import type { AccessView } from '../../../src/api/types.js';
import { t } from '../../../src/i18n.js';
import type { Tone } from './format.js';

// The Config page's remote access block: where the Master listens, whether other devices reach
// it, where the access token is kept, and replacing the token. Pure logic only.

/** `listen:port` as a URL writes it: an IPv6 address in brackets. */
export function listenAddress(view: Pick<AccessView, 'listen' | 'port'>): string {
  const host = view.listen.includes(':') ? `[${view.listen}]` : view.listen;
  return `${host}:${view.port}`;
}

/** Whether other devices reach the Master directly, as a badge beside the address. */
export function listenBadge(view: Pick<AccessView, 'remote'>): { label: string; tone: Tone } {
  return view.remote
    ? { label: t({ zh: '别的设备能连上', en: 'Open to other devices' }), tone: 'active' }
    : { label: t({ zh: '只有本机', en: 'This machine only' }), tone: 'muted' };
}

/** The guide's line on where the Master listens now. */
export function accessNow(view: Pick<AccessView, 'listen' | 'port' | 'remote'>): string {
  const at = listenAddress(view);
  return view.remote
    ? t({
        zh: `现在 Master 在 ${at} 上监听，别的设备能直接连上，用访问令牌登录。`,
        en: `The Master now listens on ${at}: other devices reach it directly and log in with the access token.`,
      })
    : t({
        zh: `现在 Master 只在本机的 ${at} 上监听，别的设备要经 SSH 隧道或反向代理才连得上。`,
        en: `The Master now listens on ${at} of this machine only: other devices reach it only through an SSH tunnel or a reverse proxy.`,
      });
}

/** The SSH tunnel to the Master listening on `port`, run on the other computer. */
export function sshTunnelCommand(port: number): string {
  const target = t({ zh: '<用户>@<Master 所在的机器>', en: "<user>@<the Master's machine>" });
  return `ssh -N -L ${port}:127.0.0.1:${port} ${target}`;
}

/** Replacing the token from a shell on the Master's machine, the Master listening on `port`. */
export function rotateCommand(port: number): string {
  return `curl -X POST http://127.0.0.1:${port}/api/session/rotate`;
}

/** What listening there means for opening the dashboard from elsewhere. */
export function listenText(view: Pick<AccessView, 'remote'>): string {
  return view.remote
    ? t({
        zh: '别的设备能直接连上 Master，在浏览器里打开这个地址后用访问令牌登录。',
        en: 'Other devices reach the Master directly: they open this address in a browser and log in with the access token.',
      })
    : t({
        zh: '只有这台机器能直接连上 Master。要在手机或别的电脑上打开看板，在 config.yaml 里设置 listen（或启动时加 --listen）后重启 Master，用访问令牌登录；或者经 SSH 隧道连过来，不用令牌；或者经反向代理连过来，要用访问令牌登录。',
        en: 'Only this machine reaches the Master directly. To open the dashboard on a phone or another computer, set listen in config.yaml (or start with --listen) and restart the Master, then log in with the access token; or come through an SSH tunnel, which needs no token; or through a reverse proxy, which needs the token to log in.',
      });
}

/** Whether requests from elsewhere need the token, in words. */
export function tokenRequiredText(view: Pick<AccessView, 'tokenRequired'>): string {
  return view.tokenRequired
    ? t({
        zh: '要用访问令牌登录，经本机的反向代理转发来的也一样',
        en: 'Must log in with the access token, including those a reverse proxy on this machine forwards',
      })
    : t({ zh: '不用登录', en: 'No login needed' });
}

/** Whether the token file holds a token, as a badge beside its path. */
export function tokenBadge(view: Pick<AccessView, 'tokenExists'>): { label: string; tone: Tone } {
  return view.tokenExists
    ? { label: t({ zh: '已有令牌', en: 'Token set' }), tone: 'success' }
    : { label: t({ zh: '还没有令牌', en: 'No token yet' }), tone: 'attention' };
}

/** What a missing token means, and how to make one; null when there is one. */
export function tokenMissingText(
  view: Pick<AccessView, 'remote' | 'tokenExists' | 'local'>,
): string | null {
  if (view.tokenExists) return null;
  const make = view.local
    ? t({ zh: '点下面的「生成令牌」生成一个。', en: 'Make one with "Make a token" below.' })
    : t({
        zh: '在 Master 所在的机器上打开看板生成一个。',
        en: "Make one on the dashboard opened on the Master's machine.",
      });
  return view.remote
    ? t({
        zh: `令牌文件不在，或者里面不像令牌：从别的设备登录都不会成功。${make}`,
        en: `The token file is missing or holds no valid token: no login from another device succeeds. ${make}`,
      })
    : t({
        zh: `还没有令牌。只经 SSH 隧道打开看板时用不到它；要经反向代理从别的设备打开看板，先生成一个。${make}`,
        en: `There is no token yet. Opening the dashboard through an SSH tunnel alone needs none; before coming from another device through a reverse proxy, make one. ${make}`,
      });
}

/** Where this browser opened the dashboard, in a few words. */
export function viewerLabel(view: Pick<AccessView, 'local'>): string {
  return view.local
    ? t({ zh: '在 Master 所在的机器上，不用登录', en: "On the Master's machine, no login needed" })
    : t({ zh: '从别的设备登录的', en: 'Logged in from another device' });
}

/** Why a browser logged in from elsewhere is offered no new token. */
export function rotateLocalOnlyText(): string {
  return t({
    zh: '换令牌只能在 Master 所在的机器上做（从 127.0.0.1 或 localhost 打开看板）：拿到令牌的人不能用它换一个令牌，把你锁在外面。',
    en: "The token can only be replaced on the Master's machine (the dashboard opened at 127.0.0.1 or localhost): whoever got hold of the token cannot use it to replace the token and lock you out.",
  });
}

/** The button replacing the token, or making the first one. */
export function rotateLabels(view: Pick<AccessView, 'tokenExists'>): {
  label: string;
  confirmLabel: string;
  busy: string;
} {
  return view.tokenExists
    ? {
        label: t({ zh: '换令牌', en: 'Replace the token' }),
        confirmLabel: t({ zh: '确认换令牌', en: 'Replace it now' }),
        busy: t({ zh: '换令牌中…', en: 'Replacing…' }),
      }
    : {
        label: t({ zh: '生成令牌', en: 'Make a token' }),
        confirmLabel: t({ zh: '确认生成令牌', en: 'Make it now' }),
        busy: t({ zh: '生成中…', en: 'Making…' }),
      };
}

/** What replacing the token does, said before the button. */
export function rotateHint(view: Pick<AccessView, 'tokenExists'>): string {
  return view.tokenExists
    ? t({
        zh: '怀疑令牌泄露时（比如收到「看板登录连续输错」的通知，又不是你自己）换掉它：旧令牌马上失效，所有从别的设备的登录都要用新令牌重新登录，脚本也要换上新的 Bearer 令牌。',
        en: 'Replace the token when you suspect it leaked (say a notification of wrong logins in a row that were not yours): the old one stops working at once, every login from another device must log in again with the new one, and scripts need the new bearer token.',
      })
    : t({
        zh: '生成的令牌写进上面的文件，从别的设备打开看板时用它登录。',
        en: 'The token made is written to the file above; log in with it when opening the dashboard on another device.',
      });
}

/** What became of replacing the token, `file` holding the new one. */
export function rotatedText(file: string, hadToken: boolean): string {
  return hadToken
    ? t({
        zh: `新令牌已写进 ${file}，到这个文件里取。旧令牌和所有从别的设备的登录都已失效：那里的看板要用新令牌重新登录，脚本也要换上新令牌。`,
        en: `The new token is in ${file}; read it there. The old token and every login from another device have ended: dashboards there must log in again with the new token, and scripts need it too.`,
      })
    : t({
        zh: `令牌已生成，写在 ${file}，到这个文件里取，用它在别的设备上登录。`,
        en: `The token is made, in ${file}; read it there and log in with it on another device.`,
      });
}
