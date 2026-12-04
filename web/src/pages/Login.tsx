import { type FormEvent, useEffect, useRef, useState } from 'react';
import type { LoginReason } from '../../../src/api/types.js';
import { brandName } from '../../../src/brand.js';
import { t } from '../../../src/i18n.js';
import { ErrorBox } from '../components/ui.js';
import { api } from '../lib/api.js';
import { useTick } from '../lib/hooks.js';
import { type LoginFailure, loginFailure, loginFailureText, loginLocked } from '../lib/login.js';
import { loginSucceeded } from '../lib/session.js';
import { restartStream } from '../lib/stream.js';

/**
 * The login page, shown instead of the dashboard's pages while the API asks for a login: the
 * access token for a session cookie. A login brings the pages back, mounted anew so that they
 * load their data again, and restarts the live stream with the cookie.
 */
export function LoginPage(props: { reason: LoginReason }) {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<LoginFailure | null>(null);
  // Counts a lockout down each second while it lasts.
  useTick(1000, loginLocked(failure, Date.now()));
  const now = Date.now();
  const waiting = loginLocked(failure, now);

  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    // Pasted tokens often bring a line break or spaces along; a token has none.
    const value = token.trim();
    if (!value || busy || waiting) return;
    setBusy(true);
    try {
      await api.login(value);
    } catch (err) {
      setFailure(loginFailure(err, Date.now()));
      setBusy(false);
      input.current?.select();
      return;
    }
    loginSucceeded();
    restartStream();
  };

  // Before any try, tell already what the API said when it is no token at all.
  const shown: LoginFailure | null =
    failure ?? (props.reason === 'no_token' ? { kind: 'no_token' } : null);

  return (
    <div className="login">
      <form className="card form login-card" onSubmit={(e) => void submit(e)}>
        <h2>{t({ zh: `登录${brandName()}`, en: `Log in to ${brandName()}` })}</h2>
        <p className="muted">
          {t({
            zh: '这个浏览器不在 Master 所在的机器上，要先输入访问令牌才能使用看板。',
            en: "This browser is not on the Master's machine: enter the access token to use the dashboard.",
          })}
        </p>
        <label className="field">
          <span>{t({ zh: '访问令牌', en: 'Access token' })}</span>
          <input
            ref={input}
            type="password"
            name="token"
            autoComplete="current-password"
            spellCheck={false}
            value={token}
            onChange={(e) => setToken(e.target.value)}
          />
        </label>
        <p className="hint">
          {t({
            zh: (
              <>
                令牌在 Master 数据目录的 <code>secrets/api-token</code> 文件里（默认是{' '}
                <code>~/.ares1/secrets/api-token</code>），在 Master 所在的机器上查看。
              </>
            ),
            en: (
              <>
                The token is in the file <code>secrets/api-token</code> of the Master's data
                directory (<code>~/.ares1/secrets/api-token</code> by default); read it on the
                Master's machine.
              </>
            ),
          })}
        </p>
        {shown &&
          (shown.kind === 'locked' && !waiting ? (
            <p className="hint">{loginFailureText(shown, now)}</p>
          ) : (
            <ErrorBox>{loginFailureText(shown, now)}</ErrorBox>
          ))}
        <div className="form-actions">
          <button
            type="submit"
            className="btn-primary"
            disabled={busy || waiting || token.trim() === ''}
          >
            {busy ? t({ zh: '登录中…', en: 'Logging in…' }) : t({ zh: '登录', en: 'Log in' })}
          </button>
        </div>
        <p className="hint">
          {t({
            zh: '登出、换了令牌、Master 重启或登录过期以后，要重新登录。',
            en: 'Log in again after logging out, once the token is replaced, after the Master restarts, or when the login expires.',
          })}
        </p>
      </form>
    </div>
  );
}
