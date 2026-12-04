import { chmodSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LoadedConfig } from '../config/load.js';
import type { MasterConfig, WebhookConfig } from '../config/schema.js';
import { maskSecrets, redactForGitHub } from '../github/redact.js';
import { t } from '../i18n.js';
import type { Store } from '../store/store.js';
import type { EventRow } from '../store/types.js';
import { errorMessage, nowIso } from '../util.js';
import { dashboardLink, type Notice, type NoticeKind, noticeFor, noticePath } from './notice.js';

/** The part of the global fetch the notifier uses (tests may replace it). */
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** A webhook that does not answer is given up on: the Master never waits for it. */
export const WEBHOOK_TIMEOUT_MS = 10_000;

/**
 * The kinds of webhook notifications: those of the Master (notice.ts); `master_down`, which only
 * the scripts send (scripts/webhook.sh) when the Master is down and they cannot start it; and
 * `test`, the test notification a human asks for on the dashboard. No event makes either of the
 * last two, so they are not NoticeKinds.
 */
export type WebhookKind = NoticeKind | 'master_down' | 'test';

/** A notification as it goes to the webhook: one of the Master's (notice.ts) or a test one. */
export interface WebhookNotice extends Omit<Notice, 'kind'> {
  kind: WebhookKind;
}

/** The event type of the test notification, as `eventType` of its JSON body. */
export const TEST_NOTICE_EVENT = 'notify.test';

/** The JSON body of a webhook notification (`format: json`). */
export interface WebhookPayload {
  kind: WebhookKind;
  title: string;
  body: string;
  /**
   * "title\nbody": what services that show one text (a Slack incoming webhook) display; with a
   * link to the dashboard, its line (webhookLinkLine) after them.
   */
  text: string;
  runId: string | null;
  about: Notice['about'];
  /** The event that caused it, e.g. run.blocked. */
  eventType: string;
  /** When the event happened (ISO time). */
  at: string;
  /**
   * The dashboard's page it is about (noticePath) under `master.dashboard_url`; only when that is
   * set, so that without it the body stays as it was.
   */
  url?: string;
}

/** The line a link to the dashboard goes on, after the title and the body of a notification. */
export function webhookLinkLine(link: string): string {
  return t({ zh: `看板：${link}`, en: `Dashboard: ${link}` });
}

/**
 * The request headers of a notification: the content type of the format, which a header
 * configured with the same name (in any case) replaces, and the other configured headers.
 */
export function webhookHeaders(webhook: WebhookConfig): Headers {
  const headers = new Headers({
    'content-type': webhook.format === 'text' ? 'text/plain; charset=utf-8' : 'application/json',
  });
  for (const [name, value] of Object.entries(webhook.headers)) headers.set(name, value);
  return headers;
}

/**
 * The request for a notification. The texts leave the machine for a service of the user's, so
 * they go as they would on GitHub (`redactForGitHub`): `secrets` (the values of the repos'
 * variables) masked, and paths under the home directory (`home`) turned into `~`, so that the
 * system user name stays private. Headers configured with the same name (in any case) replace
 * the default ones.
 *
 * With `dashboardUrl` (`master.dashboard_url`), the notification links to the dashboard's page
 * it is about (noticePath of the event and the notice; Home for one about nothing in
 * particular): `url` in JSON, and a line after the title and the body in the text of either
 * format. The link is added after the texts are redacted: it is no secret, the schema keeps
 * user names and passwords out of it, and masking or `~` must not break it. Without it the body
 * is the same as before there were links.
 */
export function webhookRequest(
  webhook: WebhookConfig,
  notice: WebhookNotice,
  event: Pick<EventRow, 'type' | 'ts'> & { data?: EventRow['data'] },
  opts: { home?: string; secrets?: readonly string[]; dashboardUrl?: string } = {},
): { headers: Headers; body: string } {
  const { home, secrets = [], dashboardUrl } = opts;
  const title = redactForGitHub(notice.title, home, secrets);
  const body = redactForGitHub(notice.body, home, secrets);
  const url = dashboardUrl
    ? dashboardLink(dashboardUrl, noticePath({ type: event.type, data: event.data ?? {} }, notice))
    : undefined;
  const text = `${title}\n${body}${url ? `\n${webhookLinkLine(url)}` : ''}`;
  const headers = webhookHeaders(webhook);
  if (webhook.format === 'text') return { headers, body: text };
  const payload: WebhookPayload = {
    kind: notice.kind,
    title,
    body,
    text,
    runId: notice.runId ?? null,
    about: notice.about,
    eventType: event.type,
    at: event.ts,
  };
  if (url) payload.url = url;
  return { headers, body: JSON.stringify(payload) };
}

/**
 * Where the Master leaves the webhook's settings for the scripts that notify when it is down
 * (keepalive.sh and self-upgrade.sh, through scripts/webhook.sh): `<home>/webhook.curl`.
 */
export function webhookCurlFile(home: string): string {
  return join(home, 'webhook.curl');
}

/** The escapes curl reads inside double quotes in a config file (`curl -K`). */
const CURL_ESCAPES: Record<string, string> = {
  '\\': '\\\\',
  '"': '\\"',
  '\t': '\\t',
  '\n': '\\n',
  '\r': '\\r',
  '\v': '\\v',
};

/**
 * A value as it goes between double quotes in a curl config file: backslashes and quotes
 * escaped, and the line breaks and tabs curl knows written as \n, \r, \t and \v, so that the
 * value stays on its line and reads back the same.
 */
export function escapeCurlConfigValue(value: string): string {
  return value.replace(/[\\"\t\n\r\v]/g, (c) => CURL_ESCAPES[c] ?? c);
}

/** The comment line of webhookCurlConfig that tells the scripts the format, e.g. `json`. */
export const WEBHOOK_FORMAT_COMMENT = '# ares1-format:';

/**
 * The comment line of webhookCurlConfig that gives the scripts the link to the dashboard's Home
 * (`dashboardLink` of `master.dashboard_url`), when that is set.
 */
export const WEBHOOK_LINK_COMMENT = '# ares1-dashboard-link:';

/**
 * The webhook's settings as a curl config file (`curl -K`): the address, a POST, and one line
 * per request header, merged as webhookRequest merges them; the format, and with `dashboardUrl`
 * the link to the dashboard's Home, are in comment lines (WEBHOOK_FORMAT_COMMENT,
 * WEBHOOK_LINK_COMMENT), which curl skips. The scripts add the body, the timeout and where the
 * answer goes. The address is written as fetch requests it (parsed, so with spaces and quotes
 * percent-encoded), which curl would otherwise refuse or send differently.
 */
export function webhookCurlConfig(webhook: WebhookConfig, dashboardUrl?: string): string {
  const quoted = (value: string) => `"${escapeCurlConfigValue(value)}"`;
  const lines = [
    '# Written by the Master from notify.webhook in config.yaml, for keepalive.sh and',
    '# self-upgrade.sh to notify when the Master is down; rewritten when the configuration changes.',
    `${WEBHOOK_FORMAT_COMMENT} ${webhook.format}`,
  ];
  // A parsed address: percent-encoded, so on one line without spaces.
  if (dashboardUrl) lines.push(`${WEBHOOK_LINK_COMMENT} ${dashboardLink(dashboardUrl)}`);
  lines.push(
    `url = ${quoted(URL.parse(webhook.url)?.href ?? webhook.url)}`,
    'request = "POST"',
    // Brackets and braces in the address are part of it, not a pattern of addresses.
    'globoff',
  );
  for (const [name, value] of webhookHeaders(webhook)) {
    // curl drops a header given as "Name:" with nothing after it; "Name;" sends it empty.
    lines.push(`header = ${quoted(value ? `${name}: ${value}` : `${name};`)}`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Leaves the webhook's settings in `<home>/webhook.curl` (webhookCurlConfig), or deletes the file
 * when there is no webhook. Only its owner may read it: the address and the headers may carry
 * tokens. Written to a temporary file that is renamed over it, so that a script never reads half
 * of it. `dashboardUrl` (`master.dashboard_url`) gives the scripts the dashboard's link. Throws
 * when it cannot.
 */
export function writeWebhookCurlFile(
  home: string,
  webhook: WebhookConfig | undefined,
  dashboardUrl?: string,
): void {
  const file = webhookCurlFile(home);
  if (!webhook) {
    rmSync(file, { force: true });
    return;
  }
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    // Created anew, so that it never has the wider mode of one left over.
    rmSync(tmp, { force: true });
    writeFileSync(tmp, webhookCurlConfig(webhook, dashboardUrl), { mode: 0o600, flag: 'wx' });
    // The umask may have taken away the owner's bits, which the scripts need.
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * writeWebhookCurlFile at start and after each reload of the configuration, with the webhook
 * and the dashboard's address of `master`. A failure is logged, without the file's contents, and
 * the Master goes on: only the scripts' webhook notifications miss it.
 */
export function saveWebhookCurlFile(
  home: string,
  master: Pick<MasterConfig, 'notify' | 'dashboard_url'>,
  log: (message: string) => void = (message) => console.warn(message),
): void {
  try {
    writeWebhookCurlFile(home, master.notify.webhook, master.dashboard_url);
  } catch (err) {
    log(
      t({
        zh: `[通知] 无法更新保活和升级脚本用的 webhook 设置（${webhookCurlFile(home)}）：${errorMessage(err)}`,
        en: `[notify] Could not update the webhook settings the keepalive and upgrade scripts use (${webhookCurlFile(home)}): ${errorMessage(err)}`,
      }),
    );
  }
}

/** Why a request failed, without the address or the headers (they may carry tokens). */
function failureReason(err: unknown, webhook: WebhookConfig, timeoutMs: number): string {
  let reason: string;
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
    reason = t({
      zh: `${timeoutMs / 1000} 秒内没有响应`,
      en: `no response within ${timeoutMs / 1000} seconds`,
    });
  } else if (err instanceof Error) {
    // fetch says only "fetch failed"; the cause tells why (ECONNREFUSED, ENOTFOUND, ...).
    const cause = err.cause as { code?: unknown; message?: unknown } | undefined;
    const detail =
      typeof cause?.message === 'string' && cause.message
        ? cause.message
        : typeof cause?.code === 'string'
          ? cause.code
          : '';
    reason = detail ? `${err.message} (${detail})` : err.message;
  } else {
    reason = String(err);
  }
  const secrets = [webhook.url, ...Object.values(webhook.headers)];
  try {
    secrets.push(new URL(webhook.url).href);
  } catch {
    // The schema only lets valid URLs through.
  }
  for (const secret of secrets) {
    if (secret.length >= 4) reason = reason.split(secret).join('***');
  }
  return reason;
}

/** Why a request failed: words without the address or the headers, and the HTTP status if any. */
interface Failure {
  reason: string;
  status: number | null;
  /** Cut off by `drain`: the Master is stopping, the webhook did not fail. */
  stopped?: true;
}

/** How a request went: a failure, or the HTTP status of the webhook's answer. */
type Outcome = Failure | { reason: null; status: number };

/** How the test notification went (the dashboard's button). */
export interface WebhookTestOutcome {
  /** The webhook answered with a 2xx status. */
  ok: boolean;
  /** The HTTP status of the answer; null when there was none. */
  status: number | null;
  /** Why it failed, without the address or the headers; null when it did not. */
  reason: string | null;
}

/**
 * Notifications POSTed to the address in `notify.webhook` (config.yaml), so that a human is
 * reached even away from this machine or on a server without a desktop: only when a human is
 * needed (see notice.ts). Read on every event, so a reloaded configuration applies at once.
 * A failure is never retried, never throws and never stops the Master. It is logged and
 * recorded as the global event notify.webhook_failed (on the Events page, where a human coming
 * back sees that notifications stopped) once per streak of failures: a dead webhook does not
 * fill the log with one line per notification, and one that comes back and breaks again is told
 * again. That event notifies nobody (see noticeFor), so a failure cannot set off another POST.
 * When the Master stops, `drain` lets the notifications already sent finish before the store
 * closes, for at most the timeout of a request.
 */
export class WebhookNotifier {
  /**
   * The address whose failure was told in the current streak of failures; cleared when a
   * notification gets through, so another address or a new streak is told again.
   */
  private failingUrl: string | undefined;
  private readonly pending = new Set<Promise<void>>();
  /** Aborted by `drain` when the requests still out at its deadline are given up on. */
  private readonly closing = new AbortController();
  private readonly fetch: Fetch;
  private readonly log: (message: string) => void;
  private readonly timeoutMs: number;
  private readonly home: string | undefined;
  private readonly secrets: (runId: string | null) => readonly string[];

  private readonly onEvent = (e: EventRow) => {
    const { master } = this.config();
    const webhook = master.notify.webhook;
    if (!webhook) return;
    const goal = e.runId ? this.goal(e.runId) : undefined;
    const notice = noticeFor(e, goal);
    if (!notice) return;
    const sent = this.post(webhook, notice, e, master.dashboard_url);
    this.pending.add(sent);
    void sent.finally(() => this.pending.delete(sent));
  };

  constructor(
    private readonly store: Store,
    private readonly config: () => LoadedConfig,
    opts: {
      fetch?: Fetch;
      log?: (message: string) => void;
      /** How long to wait for an answer (tests shorten it). */
      timeoutMs?: number;
      /** The home directory hidden as `~` (default the user's). */
      home?: string;
      /**
       * The values masked in a notification about Run `runId` (`webhookRequest`), as the
       * variables are when it is sent: its repo's; for one about no Run (null), every repo's.
       * None if omitted.
       */
      secrets?: (runId: string | null) => readonly string[];
    } = {},
  ) {
    this.fetch = opts.fetch ?? ((url, init) => fetch(url, init));
    this.log = opts.log ?? ((message: string) => console.warn(message));
    this.timeoutMs = opts.timeoutMs ?? WEBHOOK_TIMEOUT_MS;
    this.home = opts.home;
    this.secrets = opts.secrets ?? (() => []);
  }

  /**
   * The goal of Run `runId` for its notice, with its repo's values masked before the notice cuts
   * it to its first line, which could leave part of a value that masking the notice no longer
   * finds.
   */
  private goal(runId: string): string | undefined {
    try {
      return maskSecrets(this.store.getRun(runId).goal, this.secrets(runId));
    } catch {
      return undefined;
    }
  }

  /** Never rejects: every failure ends in `failed`. */
  private async post(
    webhook: WebhookConfig,
    notice: Notice,
    event: EventRow,
    dashboardUrl: string | undefined,
  ): Promise<void> {
    try {
      const outcome = await this.send(webhook, notice, event, dashboardUrl);
      if (outcome.reason !== null) {
        // Given up on by `drain`: nothing to tell, and the streak of failures stays as it was.
        if (!outcome.stopped) this.failed(webhook, outcome);
      } else {
        // It got through: the next failure starts a new streak, told again.
        this.failingUrl = undefined;
      }
    } catch {
      // Logging and recording must not fail the Master either. The Master drains the requests
      // before it closes the store, but a notifier used without `drain` may outlive it.
    }
  }

  /**
   * POSTs one notification, linking to the dashboard under `dashboardUrl` if any; never rejects:
   * a webhook that gave no answer is a failure too.
   */
  private async send(
    webhook: WebhookConfig,
    notice: WebhookNotice,
    event: Pick<EventRow, 'type' | 'ts'> & { data?: EventRow['data'] },
    dashboardUrl: string | undefined,
  ): Promise<Outcome> {
    try {
      const { headers, body } = webhookRequest(webhook, notice, event, {
        home: this.home,
        secrets: this.secrets(notice.runId ?? null),
        dashboardUrl,
      });
      const response = await this.fetch(webhook.url, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.any([AbortSignal.timeout(this.timeoutMs), this.closing.signal]),
      });
      // Nothing is read from the answer; let the connection go.
      await response.body?.cancel().catch(() => {});
      if (response.ok) return { reason: null, status: response.status };
      return {
        reason: `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`,
        status: response.status,
      };
    } catch (err) {
      if (this.stoppedBy(err)) {
        return {
          reason: t({ zh: 'Master 正在停止', en: 'the Master is stopping' }),
          status: null,
          stopped: true,
        };
      }
      return { reason: failureReason(err, webhook, this.timeoutMs), status: null };
    }
  }

  /**
   * Whether a request failed because `drain` gave up on it. Its own timeout ends it with a
   * TimeoutError, so after the abort an AbortError can only come from there.
   */
  private stoppedBy(err: unknown): boolean {
    const { signal } = this.closing;
    if (!signal.aborted) return false;
    return err === signal.reason || (err instanceof Error && err.name === 'AbortError');
  }

  /**
   * POSTs a test notification (kind `test`, eventType `notify.test`) to the webhook of the
   * configuration in use, for the dashboard's button, and resolves with how it went; null
   * without a webhook. Never rejects. It notifies of no event: a failure goes back to the button
   * only, neither logged nor recorded, and the streak of failures of the real notifications
   * stays as it was, so that their next failure is told as it would have been. `drain` does not
   * wait for it, but aborts it along with the notifications it gives up on.
   */
  async sendTest(title: string, body: string): Promise<WebhookTestOutcome | null> {
    const { master } = this.config();
    const webhook = master.notify.webhook;
    if (!webhook) return null;
    // About nothing in particular: with a dashboard address, it links to Home.
    const notice: WebhookNotice = { kind: 'test', title, body, runId: null, about: 'master' };
    const { reason, status } = await this.send(
      webhook,
      notice,
      { type: TEST_NOTICE_EVENT, ts: nowIso() },
      master.dashboard_url,
    );
    return { ok: reason === null, status, reason };
  }

  /** The first failure of a streak (or of another address) is logged and recorded; later ones not. */
  private failed(webhook: WebhookConfig, { reason, status }: Failure): void {
    if (this.failingUrl === webhook.url) return;
    this.failingUrl = webhook.url;
    this.log(
      t({
        zh: `[通知] webhook 通知发送失败：${reason}。之后的失败不再记录，直到有通知发送成功。`,
        en: `[notify] Sending a webhook notification failed: ${reason}. Later failures are not logged until a notification gets through.`,
      }),
    );
    // The reason names neither the address nor the headers: they may carry tokens.
    this.store.tx(() => this.store.event(null, 'notify.webhook_failed', { reason, status }));
  }

  /** Resolves when the requests sent so far have ended (tests wait for it). */
  async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }

  start(): void {
    this.store.bus.on('event', this.onEvent);
  }

  /** Sends no more notifications; the requests already out go on (see `drain`). */
  stop(): void {
    this.store.bus.off('event', this.onEvent);
  }

  /**
   * For the Master's shutdown, before the store closes: sends no more notifications and waits
   * for the requests already out, for at most `maxMs` (default the timeout of a request), so that
   * a notification sent just before the stop still gets through and a failure of one is still
   * recorded. Those still out at the deadline are aborted, and waited for until they end so that
   * none touches the store after it; they are logged in one line but not recorded as
   * notify.webhook_failed: the Master stopping is no fault of the webhook. Resolves at once with
   * nothing out; never rejects.
   */
  async drain(maxMs = this.timeoutMs): Promise<void> {
    this.stop();
    if (this.pending.size === 0) return;
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<'late'>((resolve) => {
      timer = setTimeout(() => resolve('late'), maxMs);
    });
    try {
      const ended = await Promise.race([this.idle().then(() => 'idle' as const), deadline]);
      if (ended === 'idle' || this.pending.size === 0) return;
      const count = this.pending.size;
      this.closing.abort();
      await this.idle();
      const seconds = maxMs / 1000;
      this.log(
        t({
          zh: `[通知] Master 停止时还有 ${count} 条 webhook 通知 ${seconds} 秒内没有发完，已放弃。`,
          en: `[notify] The Master stopped with ${count === 1 ? 'a webhook notification' : `${count} webhook notifications`} still unsent after ${seconds} seconds; gave up on ${count === 1 ? 'it' : 'them'}.`,
        }),
      );
    } finally {
      clearTimeout(timer);
    }
  }
}
