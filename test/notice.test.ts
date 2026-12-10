// The notifications of a disk low on room and of one with room again (src/notify/notice.ts), and
// how they reach a human through the system notifications and the webhook; and how the
// notifications name the code host an event is about.

import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DISK_LOW_FREE_BYTES, DISK_OK_FREE_BYTES } from '../src/config/flow.js';
import { homePaths } from '../src/config/load.js';
import { DiskWatch, type DiskWatchOptions } from '../src/host/disk-watch.js';
import { setLang } from '../src/i18n.js';
import {
  eventHost,
  hostName,
  hostShort,
  NOTICE_KINDS,
  noticeFor,
  noticePath,
  sizeText,
  targetCiHost,
  targetCiName,
} from '../src/notify/notice.js';
import type { Fetch, WebhookPayload } from '../src/notify/webhook.js';
import type { EventRow } from '../src/store/types.js';
import { fakeDiskProbe, fakeSleepTimer, GiB, type Harness, harness } from './helpers.js';

let h: Harness | undefined;

afterEach(async () => {
  setLang('zh');
  await h?.close();
  h = undefined;
});

/** `s` matched as it is in a regular expression. */
const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const HOME = '/h/.ares1';
// In local time, which the notification shows.
const lowSince = new Date(2026, 11, 2, 21, 25).toISOString();
const okAt = new Date(2026, 11, 2, 23, 46).toISOString();

const diskData = (data: Record<string, unknown> = {}) => ({
  key: HOME,
  path: HOME,
  paths: [HOME, `${HOME}/worktrees`, `${HOME}/tmp`, '/work/demo'],
  freeBytes: 1.5 * GiB,
  totalBytes: 500 * GiB,
  lowBytes: DISK_LOW_FREE_BYTES,
  okBytes: DISK_OK_FREE_BYTES,
  ...data,
});

const low = (data: Record<string, unknown> = {}): EventRow => ({
  id: 21,
  runId: null,
  ts: lowSince,
  type: 'master.disk_low',
  data: diskData(data),
});

const ok = (data: Record<string, unknown> = {}): EventRow => ({
  id: 22,
  runId: null,
  ts: okAt,
  type: 'master.disk_ok',
  data: diskData({ freeBytes: 6 * GiB, lowSince, ...data }),
});

/** What a low disk's notice says of the Master's cleanup when its event does not say what it freed. */
const CLEANING = 'Master 已经开始清理它自己留下的东西（遗留的工作目录和临时目录、原始日志）。';

const ADVICE =
  '磁盘写满后，Run 建工作目录、安装依赖、构建和写日志都会失败。docker 镜像、包管理器缓存这类东西 Master 管不到，要你清理：比如不用的 docker 镜像和容器（docker system df 看占了多少），npm、pnpm、pip、Cargo 等包管理器的缓存，构建缓存和不用的大文件；或者给磁盘扩容。空间恢复后 Master 再通知你。';

describe('sizes on a disk', () => {
  it('are in GiB from 1 GiB up, else in whole MiB', () => {
    expect(sizeText(2 * GiB)).toBe('2 GiB');
    expect(sizeText(1.5 * GiB)).toBe('1.50 GiB');
    expect(sizeText(500 * GiB)).toBe('500 GiB');
    expect(sizeText(512 * 1024 ** 2)).toBe('512 MiB');
    expect(sizeText(0)).toBe('0 MiB');
  });
});

describe('a disk low on room', () => {
  it('is told with the disk, the room left of how much, the marks and what to clean up', () => {
    expect(noticeFor(low(), undefined)).toEqual({
      kind: 'disk',
      title: '磁盘空间不足：/h/.ares1',
      body: `/h/.ares1 所在的磁盘只剩 1.50 GiB（共 500 GiB），低于下限 2 GiB，回到 5 GiB 以上才算恢复。这个磁盘上还有：/h/.ares1/worktrees、/h/.ares1/tmp、/work/demo。${CLEANING}${ADVICE}`,
      runId: null,
      about: 'master',
    });
    // The title starts with its kind's label, as the guide lists it.
    expect(noticeFor(low(), undefined)?.title.startsWith(NOTICE_KINDS.disk.label)).toBe(true);
    // A disk with no other path on it; less than a GiB left.
    expect(
      noticeFor(
        low({
          key: '/mnt/data',
          path: '/mnt/data',
          paths: ['/mnt/data'],
          freeBytes: 300 * 1024 ** 2,
        }),
        undefined,
      )?.body,
    ).toBe(
      `/mnt/data 所在的磁盘只剩 300 MiB（共 500 GiB），低于下限 2 GiB，回到 5 GiB 以上才算恢复。${CLEANING}${ADVICE}`,
    );
  });

  it('says how many Runs wait and what a cleanup freed only when the event carries them', () => {
    const body = (data: Record<string, unknown>) => noticeFor(low(data), undefined)?.body ?? '';
    // Not carried, as the Master records none: no number, only that its cleanup has begun.
    expect(body({})).not.toMatch(/在等它腾出空间|清理.*腾出|没腾出空间/);
    expect(body({})).toContain(`/work/demo。${CLEANING}磁盘写满后`);
    expect(body({ freedBytes: 0 })).not.toContain(CLEANING);
    expect(body({ waitingRuns: 3, freedBytes: 800 * 1024 ** 2 })).toContain(
      '/work/demo。有 3 个 Run 在等它腾出空间。Master 清理自己的东西已经腾出 800 MiB，还不够。磁盘写满后',
    );
    expect(body({ waitingRuns: 0, freedBytes: 0 })).toContain(
      '/work/demo。没有 Run 在等它腾出空间。Master 清理了自己的东西，没腾出空间。磁盘写满后',
    );
    // Fields of another type are as if they were not there: no number made up.
    expect(body({ waitingRuns: 1.5, freedBytes: 'lots' })).toBe(body({}));
    expect(body({ waitingRuns: -1, freedBytes: -1 })).toBe(body({}));
  });

  it('still says a disk is low when the data lacks a field', () => {
    expect(noticeFor(low({ freeBytes: 'little' }), undefined)).toEqual({
      kind: 'disk',
      title: '磁盘空间不足：/h/.ares1',
      body: `/h/.ares1 所在的磁盘空间不足。${CLEANING}${ADVICE}`,
      runId: null,
      about: 'master',
    });
    const bare: EventRow = { ...low(), data: {} };
    expect(noticeFor(bare, undefined)).toMatchObject({
      title: '磁盘空间不足',
      body: `有磁盘空间不足。${CLEANING}${ADVICE}`,
    });
  });

  it('is told once more when it has room again, with how long it was low', () => {
    expect(noticeFor(ok(), undefined)).toEqual({
      kind: 'disk',
      title: '磁盘空间恢复了：/h/.ares1',
      body: '从 2026-12-02 21:25 到 2026-12-02 23:46，/h/.ares1 所在的磁盘空间偏低了 2 小时 21 分钟；现在剩 6 GiB（共 500 GiB），回到了 5 GiB 以上。',
      runId: null,
      about: 'master',
    });
    // Recorded before since when was kept, or with it of another type: how much it has now.
    for (const since of [undefined, 'yesterday', 7]) {
      expect(noticeFor(ok({ lowSince: since }), undefined)?.body).toBe(
        '/h/.ares1 所在的磁盘现在剩 6 GiB（共 500 GiB），回到了 5 GiB 以上，不再偏低。',
      );
    }
    expect(noticeFor({ ...ok(), data: { key: HOME } }, undefined)).toMatchObject({
      title: '磁盘空间恢复了：/h/.ares1',
      body: '/h/.ares1 所在的磁盘不再偏低。',
    });
    expect(noticeFor({ ...ok(), data: {} }, undefined)).toMatchObject({
      title: '磁盘空间恢复了',
      body: '偏低的磁盘空间恢复了。',
    });
  });

  it('is not told when the Master only stopped looking at the disk', () => {
    // The repos on it removed: nothing says it has room, and a human did it.
    expect(noticeFor(ok({ freeBytes: 1.5 * GiB, retired: true }), undefined)).toBeNull();
    // Of another type: read as a disk with room again.
    expect(noticeFor(ok({ retired: 'yes' }), undefined)?.title).toBe('磁盘空间恢复了：/h/.ares1');
  });

  it('leads to Home, which lists the low disks at its top', () => {
    for (const event of [low(), ok()]) {
      const notice = noticeFor(event, undefined);
      expect(notice && noticePath(event, notice)).toBe('#/');
    }
  });

  it('says when it is sent: below the low mark, once each way', () => {
    expect(NOTICE_KINDS.disk.when).toContain('低于 2 GiB');
    expect(NOTICE_KINDS.disk.when).toContain('回到 5 GiB 以上');
    expect(NOTICE_KINDS.disk.when).toContain('每次偏低只通知这一对');
  });

  it('is told in English without Chinese', () => {
    setLang('en');
    expect(noticeFor(low({ waitingRuns: 1, freedBytes: 0 }), undefined)).toEqual({
      kind: 'disk',
      title: 'Disk running out of room: /h/.ares1',
      body: "The disk of /h/.ares1 has only 1.50 GiB left of 500 GiB, below the low mark of 2 GiB; it counts as fine again from 5 GiB up. Also on this disk: /h/.ares1/worktrees, /h/.ares1/tmp, /work/demo. 1 Run is waiting for room on it. The Master cleaned up what is its own and freed no room. Once it is full, Runs fail to make their working directories, install, build and write logs. Docker images, package managers' caches and the like are beyond the Master, so free up room yourself: unused docker images and containers (docker system df shows how much they take), the caches of npm, pnpm, pip, Cargo and other package managers, build caches and big files no longer needed; or enlarge the disk. The Master tells you again once it has room enough.",
      runId: null,
      about: 'master',
    });
    expect(noticeFor(low({ waitingRuns: 2, freedBytes: GiB }), undefined)?.body).toContain(
      '2 Runs are waiting for room on it. The Master freed 1 GiB cleaning up what is its own, which is not enough.',
    );
    expect(noticeFor(low(), undefined)?.body).toContain(
      '/work/demo. The Master has begun cleaning up what it leaves behind (leftover working and temporary directories, raw logs). Once it is full',
    );
    expect(noticeFor(ok(), undefined)).toMatchObject({
      title: 'Disk has room again: /h/.ares1',
      body: 'The disk of /h/.ares1 was low on room from 2026-12-02 21:25 to 2026-12-02 23:46, for 2 hours 21 minutes; it now has 6 GiB left of 500 GiB, 5 GiB or more.',
    });
    const texts = [
      noticeFor(low(), undefined),
      noticeFor(low({ waitingRuns: 0, freedBytes: 3 * 1024 ** 2 }), undefined),
      noticeFor(low({ freeBytes: 'little' }), undefined),
      noticeFor({ ...low(), data: {} }, undefined),
      noticeFor(ok(), undefined),
      noticeFor(ok({ lowSince: undefined }), undefined),
      noticeFor({ ...ok(), data: { key: HOME } }, undefined),
      noticeFor({ ...ok(), data: {} }, undefined),
    ].map((n) => `${n?.title}\n${n?.body}`);
    texts.push(`${NOTICE_KINDS.disk.label}\n${NOTICE_KINDS.disk.when}`);
    for (const text of texts) expect(text).not.toMatch(/[一-鿿]/);
  });

  describe('through the channels', () => {
    /** A Master with system notifications and a webhook, each recording what it sends. */
    async function notifiedMaster() {
      const system: string[] = [];
      const posted: WebhookPayload[] = [];
      const fetch: Fetch = async (_url, init) => {
        posted.push(JSON.parse(String(init.body)) as WebhookPayload);
        return new Response('ok');
      };
      h = await harness({
        config:
          'dashboard_url: https://ares.example.com\nnotify:\n  system: true\n  webhook:\n    url: https://hook.example.com/ares1\n',
        master: { notice: (title, body) => system.push(`${title}|${body}`), fetch },
      });
      return { master: h.master, system, posted };
    }

    /**
     * A look at disks under the user's home directory, recording into `store`: a probe only, which
     * never touches them.
     */
    function homeDiskWatch(store: DiskWatchOptions['store']) {
      const disks = fakeDiskProbe();
      const dataDir = join(homedir(), '.ares1-disk-notice-test');
      const watch = new DiskWatch({
        store,
        paths: homePaths(dataDir),
        probe: disks.probe,
        timer: fakeSleepTimer().timer,
        warn: () => {},
      });
      return { disks, dataDir, watch };
    }

    it('tells each once, however many looks find the disk low, by both channels', async () => {
      const { master, system, posted } = await notifiedMaster();
      const { disks, dataDir, watch } = homeDiskWatch(master.store);
      disks.room(GiB);
      await watch.check();
      // Still low, lower still, between the marks: no more notifications.
      await watch.check();
      disks.room(GiB / 2);
      await watch.check();
      disks.room(3 * GiB);
      await watch.check();
      await master.webhook.idle();
      expect(system).toHaveLength(1);
      expect(posted).toHaveLength(1);

      disks.room(6 * GiB);
      await watch.check();
      await watch.check();
      await master.webhook.idle();
      watch.stop();

      const [lowEvent] = master.store.listGlobalEventsOfType('master.disk_low');
      const [okEvent] = master.store.listGlobalEventsOfType('master.disk_ok');
      // The end of a time low carries its start, which the notification counts from.
      expect(okEvent?.data.lowSince).toBe(lowEvent?.ts);

      // The system notification shows on this machine only: the path as it is.
      const dir = literal(dataDir);
      expect(system).toEqual([
        expect.stringMatching(new RegExp(`^磁盘空间不足：${dir}\\|${dir} 所在的磁盘只剩 1 GiB`)),
        expect.stringMatching(new RegExp(`^磁盘空间恢复了：${dir}\\|`)),
      ]);
      // The webhook leaves the machine: the home directory as ~, a link to Home. The harness's
      // repo is on the same fake disk, listed after the data directory's paths.
      const tilde = join('~', '.ares1-disk-notice-test');
      const link = 'https://ares.example.com/#/';
      expect(posted).toEqual([
        expect.objectContaining({
          kind: 'disk',
          title: `磁盘空间不足：${tilde}`,
          about: 'master',
          eventType: 'master.disk_low',
          url: link,
        }),
        expect.objectContaining({
          kind: 'disk',
          title: `磁盘空间恢复了：${tilde}`,
          about: 'master',
          eventType: 'master.disk_ok',
          url: link,
        }),
      ]);
      expect(posted[0]?.body).toMatch(
        new RegExp(
          `^${literal(tilde)} 所在的磁盘只剩 1 GiB（共 500 GiB），低于下限 2 GiB.*这个磁盘上还有：${literal(join(tilde, 'worktrees'))}、${literal(join(tilde, 'tmp'))}、`,
        ),
      );
      expect(posted[1]?.body).toMatch(
        new RegExp(`${literal(tilde)} 所在的磁盘空间偏低了 1 分钟；现在剩 6 GiB`),
      );
      expect(posted[1]?.text).toBe(`${posted[1]?.title}\n${posted[1]?.body}\n看板：${link}`);
      for (const p of posted) expect(JSON.stringify(p)).not.toContain(homedir());
    });

    it('tells a disk low again after it had room, once more each way', async () => {
      const { master, posted } = await notifiedMaster();
      const { disks, watch } = homeDiskWatch(master.store);
      for (const free of [GiB, 6 * GiB, GiB, GiB, 6 * GiB]) {
        disks.room(free);
        await watch.check();
      }
      await master.webhook.idle();
      watch.stop();
      expect(posted.map((p) => p.eventType)).toEqual([
        'master.disk_low',
        'master.disk_ok',
        'master.disk_low',
        'master.disk_ok',
      ]);
    });

    it('goes in English without Chinese, the home directory as ~', async () => {
      const { master, system, posted } = await notifiedMaster();
      setLang('en');
      const { disks, watch } = homeDiskWatch(master.store);
      disks.room(GiB);
      await watch.check();
      disks.room(6 * GiB);
      await watch.check();
      await master.webhook.idle();
      watch.stop();
      expect(posted.map((p) => p.title)).toEqual([
        `Disk running out of room: ${join('~', '.ares1-disk-notice-test')}`,
        `Disk has room again: ${join('~', '.ares1-disk-notice-test')}`,
      ]);
      for (const p of posted) {
        expect(p.text).not.toMatch(/[一-鿿]/);
        expect(p.text).not.toContain(homedir());
      }
      for (const s of system) expect(s).not.toMatch(/[一-鿿]/);
    });
  });
});

describe('the code host of an event', () => {
  it('tells GitHub, GitLab, Gitea and a git remote apart by the platform the event records', () => {
    expect(eventHost({})).toEqual({ platform: 'github', name: 'GitHub' });
    expect(eventHost({ platform: 'github' })).toEqual({ platform: 'github', name: 'GitHub' });
    expect(eventHost({ platform: 'gitlab' })).toEqual({ platform: 'gitlab', name: 'GitLab' });
    expect(eventHost({ platform: 'gitea' })).toEqual({ platform: 'gitea', name: 'Gitea' });
    expect(eventHost({ platform: 'git', remoteName: 'origin' })).toEqual({
      platform: 'git',
      remoteName: 'origin',
    });
    // A platform it does not know is GitHub's, as the events recorded before others were.
    expect(eventHost({ platform: 'bitbucket' })).toEqual({ platform: 'github', name: 'GitHub' });
  });

  it('names Gitea as it is, in every language', () => {
    for (const lang of ['zh', 'en'] as const) {
      setLang(lang);
      const gitea = eventHost({ platform: 'gitea' });
      expect(hostName(gitea)).toBe('Gitea');
      expect(hostShort(gitea)).toBe('Gitea');
    }
  });

  it('names the CI a target branch broke by on Gitea, and leaves one it does not know unnamed', () => {
    expect(targetCiHost('gitea')).toBe('Gitea');
    expect(targetCiHost('gitlab')).toBe('GitLab');
    expect(targetCiHost('github')).toBe('GitHub');
    expect(targetCiHost(undefined)).toBeNull();
    expect(targetCiHost('bitbucket')).toBeNull();
    expect(targetCiName('gitea')).toBe('Gitea 上的 CI');
    setLang('en');
    expect(targetCiName('gitea')).toBe('the CI on Gitea');
  });

  it("titles a Gitea event's notice by Gitea, in Chinese and in English", () => {
    const ev = (type: string, data: Record<string, unknown>): EventRow => ({
      id: 9,
      runId: null,
      ts: '2026-12-01T00:00:00.000Z',
      type,
      data: { repo: 'demo', branch: 'main', platform: 'gitea', ...data },
    });
    const error = ev('github.error', { message: '401 Unauthorized' });
    const blocked = ev('github.pull_blocked', { reason: 'dirty', worktree: '/w/demo' });
    expect(noticeFor(error, undefined)).toMatchObject({ kind: 'github', title: 'Gitea 访问失败' });
    expect(noticeFor(blocked, undefined)).toMatchObject({
      kind: 'pull',
      title: '没能拉取 Gitea 上的新提交：demo',
    });
    setLang('en');
    const notices = [error, blocked].map((e) => noticeFor(e, undefined));
    expect(notices.map((n) => n?.title)).toEqual([
      'Gitea access failed',
      'Could not pull new commits from Gitea: demo',
    ]);
    for (const notice of notices) {
      const text = `${notice?.title}\n${notice?.body}`;
      expect(text).not.toContain('GitHub');
      expect(text).not.toContain('GitLab');
      expect(text).not.toMatch(/[一-鿿]/);
    }
  });

  it("names Gitea where a Gitea repo's proposals and requirement to fix its target branch wait", () => {
    const ev = (type: string, data: Record<string, unknown>): EventRow => ({
      id: 10,
      runId: null,
      ts: '2026-12-01T00:00:00.000Z',
      type,
      data: { repo: 'demo', ...data },
    });
    // As the Gitea bridge records them: the scout's with platform, the requirement's with source.
    const completed = ev('scout.completed', {
      scoutId: 'scout_1',
      created: 3,
      auto: 1,
      pending: 2,
      platform: 'gitea',
    });
    const filed = ev('repo.target_repair_filed', {
      brokenAt: '2026-12-01T00:00:00.000Z',
      commit: 'abc12345def67890',
      phase: 'verify',
      command: 'npm test',
      source: 'gitea',
      issue: { number: 4, url: 'https://gitea.example.com/org/demo/issues/4' },
      auto: false,
    });
    const blocked = ev('iteration.blocked', {
      iterationId: 'it-1',
      issue: 1,
      platform: 'gitea',
      position: 1,
      child: 2,
      reason: 'failed',
    });
    expect(noticeFor(completed, undefined)).toMatchObject({
      kind: 'proposals',
      body: '这些提案不能自动采纳（太大或超出自动采纳的风险），去 Gitea 上采纳或关闭',
      about: 'issues',
    });
    expect(noticeFor(filed, undefined)?.body).toContain(
      'Master 在 Gitea 上开了修复它的 issue #4（https://gitea.example.com/org/demo/issues/4）',
    );
    expect(noticeFor(blocked, undefined)).toMatchObject({ kind: 'iteration', about: 'issues' });
    for (const [e, path] of [
      [completed, '#/issues'],
      [filed, '#/issues'],
      [blocked, '#/iterations/it-1'],
    ] as const) {
      const notice = noticeFor(e, undefined);
      expect(notice && noticePath(e, notice)).toBe(path);
      expect(`${notice?.title}\n${notice?.body}`).not.toMatch(/GitHub|GitLab/);
    }
    setLang('en');
    expect(noticeFor(completed, undefined)?.body).toBe(
      'These proposals cannot be accepted automatically (too large or above the auto-accept risk); accept or close them on Gitea',
    );
    expect(noticeFor(filed, undefined)?.body).toContain(
      'the Master opened issue #4 on Gitea to fix it (https://gitea.example.com/org/demo/issues/4)',
    );
    for (const e of [completed, filed, blocked]) {
      const notice = noticeFor(e, undefined);
      expect(`${notice?.title}\n${notice?.body}`).not.toMatch(/GitHub|GitLab|[一-鿿]/);
    }
  });
});
