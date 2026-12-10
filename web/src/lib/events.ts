import {
  changeRequestTerms,
  DISK_LOW_EVENT,
  DISK_OK_EVENT,
  diskEventData,
  RELATED_REMOVED_EVENT,
  TARGET_CI_EVENT,
  TARGET_REPAIR_CLOSED_EVENT,
  TARGET_REPAIR_FILED_EVENT,
  type TargetCiCheck,
  targetCiData,
  targetCiDetailsData,
  targetRepairClosedData,
  targetRepairFiledData,
} from '../../../src/config/flow.js';
import { join, t, zhAfter } from '../../../src/i18n.js';
import {
  divergedCause,
  enRemote,
  eventHost,
  hostName,
  hostShort,
  LOGIN_FAILURE_NOTIFY_AFTER,
  targetCiName,
  zhRemote,
} from '../../../src/notify/notice.js';
import { type EventRow, TARGET_BROKEN_PHASES } from '../../../src/store/types.js';
import { AGENT_TRIAL_KIND, isAgentTrialKind } from './agent-trial.js';
import {
  formatBytes,
  formatCost,
  formatDuration,
  formatSpan,
  formatTime,
  shortSha,
  type Tone,
} from './format.js';
import { fallbackAgentText } from './issues.js';
import { href } from './router.js';
import { leftoverServiceKilledText } from './runs.js';
import { type CheckLink, checkLinks } from './target-ci.js';
import { targetPhaseLabel } from './target-health.js';

// The Events page: events the Master records outside any Run (restarts, pruned logs, a restored
// database, upgrades, configuration reloads, errors of GitHub, GitLab, Gitea and the local
// backlog's git remotes, failed notifications, scouts, wrong access tokens...).

/** An event's type and data; its time too where a text says how long something lasted. */
type GlobalEvent = Pick<EventRow, 'type' | 'data'> & Partial<Pick<EventRow, 'ts'>>;

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** "3 个 Run" / "3 Runs". */
function count(n: number, zh: string, one: string, many: string): string {
  return t({ zh: `${n} ${zh}`, en: `${n} ${n === 1 ? one : many}` });
}

/**
 * 「有 2 个 Run、1 个侦察在等它」 / "2 Runs and 1 scout are waiting for it", from an
 * `agent.quota_exhausted`: a part that is 0 is left out; work in general when both are.
 */
function quotaWaiting(event: GlobalEvent): string {
  const runs = Math.max(0, num(event.data.waitingRuns) ?? 0);
  const scouts = Math.max(0, num(event.data.waitingScouts) ?? 0);
  const parts = [
    runs > 0 ? count(runs, '个 Run', 'Run', 'Runs') : '',
    scouts > 0 ? count(scouts, '个侦察', 'scout', 'scouts') : '',
  ].filter(Boolean);
  if (parts.length === 0) return t({ zh: '有工作在等它', en: 'work is waiting for it' });
  const all = parts.join(t({ zh: '、', en: ' and ' }));
  return t({
    zh: `有 ${all}在等它`,
    en: `${all} ${runs + scouts === 1 ? 'is' : 'are'} waiting for it`,
  });
}

/** "The remote origin" for "the remote origin", at the start of an English sentence. */
const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** "1 step" / "3 steps", for the English texts. */
const steps = (n: number) => `${n} ${n === 1 ? 'step' : 'steps'}`;

/** 「demo」 / "demo", or a stand-in when the event does not say which repo. */
function repoOf(event: GlobalEvent): string {
  return str(event.data.repo) ?? t({ zh: '某个仓库', en: 'a repo' });
}

/** 「demo 的 main」 / "main of demo", or the repo's target branch when the event names none. */
function branchOf(event: GlobalEvent): string {
  const branch = str(event.data.branch);
  return branch
    ? t({ zh: `${repoOf(event)} 的 ${branch}`, en: `${branch} of ${repoOf(event)}` })
    : t({ zh: `${repoOf(event)} 的目标分支`, en: `the target branch of ${repoOf(event)}` });
}

/** "abc1234 → def5678" when both commits are known. */
function commits(from: unknown, to: unknown): string | null {
  const a = str(from);
  const b = str(to);
  return a && b ? `${shortSha(a)} → ${shortSha(b)}` : null;
}

/**
 * The code host or git remote a `github.*` event is about, as a sentence names it (`eventHost`):
 * GitHub; GitLab and Gitea, whose bridges record `platform: 'gitlab'` / `'gitea'`; the git remote
 * of a repo of the local backlog (`platform: 'git'`), 「远端仓库 origin」 / "the remote origin".
 */
function hostOf(event: GlobalEvent): string {
  return hostName(eventHost(event.data));
}

/** The git remote a `github.*` event of the local backlog is about, by its name; else null. */
function gitRemoteOf(event: GlobalEvent): { remoteName: string | null } | null {
  const host = eventHost(event.data);
  return host.platform === 'git' ? host : null;
}

/**
 * The host of a `github.*` event right after a Chinese word, followed by `after` (`zhAfter`):
 * 「 GitHub 上的」, spaced off the word; a git remote run on, 「远端仓库 origin 上的」 (`zhRemote`).
 */
function zhOnHost(event: GlobalEvent, after = ''): string {
  const git = gitRemoteOf(event);
  if (git) return zhAfter(zhRemote(git.remoteName, after));
  const host = hostOf(event);
  return zhAfter(after === '' ? host : `${host} ${after}`);
}

/**
 * A field of a proposal a human edited, as the `fields` of a `proposal.edited` event name it, in
 * words; a name it does not know as it is.
 */
function editFieldLabel(field: string): string {
  switch (field) {
    case 'title':
      return t({ zh: '标题', en: 'title' });
    case 'what':
      return t({ zh: '要做什么', en: 'what to do' });
    case 'why':
      return t({ zh: '为什么', en: 'why' });
    case 'evidence':
      return t({ zh: '证据', en: 'evidence' });
    case 'acceptance':
      return t({ zh: '验收标准', en: 'acceptance criteria' });
    case 'category':
      return t({ zh: '类别', en: 'category' });
    case 'size':
      return t({ zh: '大小', en: 'size' });
    case 'risk':
      return t({ zh: '风险', en: 'risk' });
    default:
      return field;
  }
}

/** "：message" / ": message", or nothing without one. */
function withMessage(message: unknown): string {
  const m = str(message);
  return m ? t({ zh: `：${m}`, en: `: ${m}` }) : '';
}

/**
 * The global event in words, from its structured data. Missing fields fall back to a general
 * sentence. null for types it does not know: the page shows the type and the raw data instead,
 * so events added later still show.
 */
export function globalEventText(event: GlobalEvent, now = new Date()): string | null {
  const d = event.data;
  const host = hostOf(event);
  switch (event.type) {
    case 'master.restarted': {
      const pid = num(d.pid);
      const startedAt = str(d.startedAt);
      const who = [
        pid === null ? null : `pid ${pid}`,
        startedAt === null
          ? null
          : t({
              zh: `${formatTime(startedAt, now)} 启动`,
              en: `started ${formatTime(startedAt, now)}`,
            }),
      ].filter((s): s is string => s !== null);
      const prev =
        who.length > 0
          ? t({
              zh: `上一个 Master（${join(who)}）`,
              en: `The previous Master (${join(who)})`,
            })
          : t({ zh: '上一个 Master ', en: 'The previous Master' });
      return t({
        zh: `${prev}没有正常退出（崩溃、被强行结束或机器重启）；之后启动了这个 Master，没做完的 Run 接着做`,
        en: `${prev} stopped without shutting down (it crashed, was killed or the machine restarted); this Master started after it and carries on with the unfinished Runs`,
      });
    }
    case 'master.node_missing': {
      const node = str(d.node);
      const commit = str(d.commit);
      const what = node
        ? t({ zh: `Master 正在用的 node（${node}）`, en: `The node this Master ran on (${node})` })
        : t({ zh: 'Master 正在用的 node ', en: 'The node this Master ran on' });
      const on = commit
        ? t({
            zh: `在当前版本 ${shortSha(commit)} 上`,
            en: ` on the same version ${shortSha(commit)}`,
          })
        : t({ zh: '在当前版本上', en: ' on the same version' });
      return t({
        zh: `${what}不见了（比如换 Node 版本时被删掉），检查命令跑不了；找到能用的 node 后${on}重启`,
        en: `${what} was gone (deleted when switching Node versions, say), so no checks could run; restarting with a usable node${on}`,
      });
    }
    case 'master.keep_awake_unavailable': {
      const program = str(d.program);
      const platform = str(d.platform);
      const why =
        d.reason === 'program_missing'
          ? program
            ? t({ zh: `PATH 里找不到 ${program}`, en: `${program} is not on the PATH` })
            : t({
                zh: 'PATH 里找不到需要的程序',
                en: 'the program it needs is not on the PATH',
              })
          : d.reason === 'unsupported_platform'
            ? platform
              ? t({
                  zh: `只支持 macOS 和 Linux，这台机器是 ${platform}`,
                  en: `only macOS and Linux are supported, and this machine runs ${platform}`,
                })
              : t({ zh: '只支持 macOS 和 Linux', en: 'only macOS and Linux are supported' })
            : null;
      return t({
        zh: `这台机器上没法阻止睡眠${why ? `（${why}）` : ''}：工作开关开着时机器照样会按系统的设置睡眠，睡着时 Master 什么也做不了`,
        en: `Cannot keep this machine from sleeping${why ? ` (${why})` : ''}: it sleeps by the system's settings even with work switched on, and the Master does nothing while it sleeps`,
      });
    }
    case 'master.slept': {
      // Recorded once the machine is awake again, the short wakes of the night joined in.
      const from = str(d.from);
      const to = str(d.to);
      return from && to && Number.isFinite(Date.parse(from)) && Number.isFinite(Date.parse(to))
        ? t({
            zh: `机器从 ${formatTime(from, now)} 到 ${formatTime(to, now)} 睡眠了 ${formatSpan(from, to)}，这段时间 Master 什么也做不了`,
            en: `The machine slept from ${formatTime(from, now)} to ${formatTime(to, now)}, for ${formatSpan(from, to)}; the Master could do nothing meanwhile`,
          })
        : t({
            zh: '机器睡眠了一段时间，这段时间 Master 什么也做不了',
            en: 'The machine slept for a while; the Master could do nothing meanwhile',
          });
    }
    case DISK_LOW_EVENT: {
      const disk = diskEventData(d);
      if (!disk) return t({ zh: '有磁盘空间偏低', en: 'A disk is low on room' });
      const free = formatBytes(disk.freeBytes);
      const total = formatBytes(disk.totalBytes);
      return t({
        zh: `${disk.path} 所在的磁盘空间偏低：只剩 ${free}（共 ${total}），低于下限 ${formatBytes(disk.lowBytes)}；写满后 Run 会接连失败，回到 ${formatBytes(disk.okBytes)} 以上才算恢复`,
        en: `The disk of ${disk.path} is low on room: ${free} left of ${total}, below ${formatBytes(disk.lowBytes)}; once it is full Runs fail one after another. It counts as fine again from ${formatBytes(disk.okBytes)} up`,
      });
    }
    case DISK_OK_EVENT: {
      const disk = diskEventData(d);
      if (!disk) return t({ zh: '磁盘空间恢复了', en: 'A disk has room enough again' });
      if (disk.retired) {
        return t({
          zh: `${disk.key} 所在的磁盘不再算偏低：Master 不再按这个路径查看它（上面的仓库移除了，或者它的路径算在了另一个磁盘里），不知道它现在还剩多少空间；Run 不再等它`,
          en: `The disk of ${disk.key} no longer counts as low: the Master no longer looks at it by that path (the repos on it were removed, or its paths count with another disk) and does not know the room on it; Runs no longer wait for it`,
        });
      }
      return t({
        zh: `${disk.path} 所在的磁盘空间恢复了：剩 ${formatBytes(disk.freeBytes)}（共 ${formatBytes(disk.totalBytes)}），回到 ${formatBytes(disk.okBytes)} 以上`,
        en: `The disk of ${disk.path} has room enough again: ${formatBytes(disk.freeBytes)} left of ${formatBytes(disk.totalBytes)}, ${formatBytes(disk.okBytes)} or more`,
      });
    }
    case 'master.working':
      if (d.on === true) {
        return t({
          zh: '打开了工作开关：Master 接着开始 Run、领取 issue、自动侦察',
          en: 'Work switched on: the Master starts Runs, takes issues and scouts by itself again',
        });
      }
      if (d.on === false) {
        return t({
          zh: '关闭了工作开关：Master 不再开始 Run、不领取 issue、不自动侦察，正在执行的做完为止',
          en: 'Work switched off: the Master starts no Run, takes no issue and scouts no more by itself; what is executing finishes',
        });
      }
      return null;
    case 'logs.pruned': {
      const files = num(d.files);
      const bytes = num(d.bytes);
      const runs = num(d.runs) ?? 0;
      const scouts = num(d.scouts) ?? 0;
      // Events recorded before there was a reason are the daily round's.
      const diskLow = d.reason === 'disk_low';
      const what = diskLow
        ? files === null
          ? t({ zh: '原始日志', en: 'raw logs' })
          : t({
              zh: ` ${files} 个原始日志`,
              en: `${files} raw log ${files === 1 ? 'file' : 'files'}`,
            })
        : files === null
          ? t({ zh: '超过保留期的原始日志', en: 'raw logs past retention' })
          : t({
              zh: ` ${files} 个超过保留期的原始日志`,
              en: `${files} raw log ${files === 1 ? 'file' : 'files'} past retention`,
            });
      const size =
        bytes === null
          ? ''
          : t({ zh: `（${formatBytes(bytes)}）`, en: ` (${formatBytes(bytes)})` });
      const from = [
        runs > 0 ? count(runs, '个 Run', 'Run', 'Runs') : null,
        scouts > 0 ? count(scouts, '次侦察', 'scout', 'scouts') : null,
      ].filter((s): s is string => s !== null);
      const of =
        from.length > 0
          ? t({ zh: `，涉及 ${join(from)}`, en: `, from ${from.join(' and ')}` })
          : '';
      // Run pages show the agent output from the kept condensed events, not from the raw logs.
      // Scouts keep no such events and their raw output was never on the dashboard, so when only
      // scouts are named, what stays is their record on the Issues page.
      const kept =
        runs === 0 && scouts > 0
          ? t({
              zh: '；「需求」页上的侦察记录不受影响',
              en: '; the scouts on the Issues page are not affected',
            })
          : t({
              zh: '；各 Run 详情页里的 Agent 输出不受影响',
              en: "; the agent output on each Run's page is not affected",
            });
      if (!diskLow) {
        return t({
          zh: `删除了${what}${size}${of}${kept}`,
          en: `Deleted ${what}${size}${of}${kept}`,
        });
      }
      const key = str(d.key);
      const freeBytes = num(d.freeBytes);
      const left =
        freeBytes === null
          ? ''
          : t({
              zh: `，清理后剩 ${formatBytes(freeBytes)}`,
              en: `, leaving ${formatBytes(freeBytes)} free`,
            });
      return t({
        zh: `${key ? `${key} 所在的磁盘` : '磁盘'}空间偏低，立即清理，从最早结束的 Run 和侦察删起：删除了${what}${size}${of}${left}${kept}`,
        en: `${key ? `The disk of ${key}` : 'A disk'} was low on room, so the Master cleaned up at once, from the Runs and scouts that ended longest ago: deleted ${what}${size}${of}${left}${kept}`,
      });
    }
    case 'service.leftover_killed':
      // Among the Master's events only once its Run is no longer there.
      return leftoverServiceKilledText(d, 'master');
    case 'store.backup_restored': {
      const backup = str(d.backup);
      const movedTo = str(d.movedTo);
      const from = num(d.fromVersion);
      const to = num(d.toVersion);
      const versions =
        from !== null && to !== null
          ? t({
              zh: `数据库版本（${from}）比 Master 支持的（${to}）更新`,
              en: `The database (version ${from}) was newer than the Master supports (version ${to})`,
            })
          : t({
              zh: '数据库版本比 Master 支持的更新',
              en: 'The database was newer than the Master supports',
            });
      const restored = backup
        ? t({
            zh: `恢复了迁移前的备份 ${backup}`,
            en: `restored the backup taken before the migration, ${backup}`,
          })
        : t({ zh: '恢复了迁移前的备份', en: 'restored the backup taken before the migration' });
      const moved = movedTo
        ? t({
            zh: `；较新的数据库移到了 ${movedTo}，以后再升级时可以从那里找回`,
            en: `; the newer database was moved to ${movedTo}, where it can be recovered after upgrading again`,
          })
        : '';
      return t({
        zh: `${versions}，多半是升级回退到了旧版本：${restored}${moved}`,
        en: `${versions}, most likely because an upgrade was rolled back: ${restored}${moved}`,
      });
    }
    case 'config.reloaded': {
      const errors = num(d.errors) ?? 0;
      if (errors > 0) {
        return t({
          zh: `重新加载了配置文件，有 ${errors} 项无效，已停用`,
          en: `Reloaded the configuration files; ${errors} ${errors === 1 ? 'item is' : 'items are'} invalid and disabled`,
        });
      }
      return t({ zh: '重新加载了配置文件', en: 'Reloaded the configuration files' });
    }
    case 'config.reload_failed':
      return t({
        zh: `配置文件有错误，重新加载失败，仍在用上一份有效配置${withMessage(d.message)}`,
        en: `The configuration files have errors and could not be reloaded; the last valid configuration stays in use${withMessage(d.message)}`,
      });
    case 'agents.changed': {
      // Written to agents.yaml through the API (POST, PUT or DELETE /api/agents).
      const agent = str(d.agent);
      const zhAgent = agent ? `Agent ${agent}` : 'Agent';
      const enAgent = agent ? `agent ${agent}` : 'an agent';
      switch (d.action) {
        case 'created':
          return t({
            zh: `在 agents.yaml 里新增了 ${zhAgent}`,
            en: `Added ${enAgent} to agents.yaml`,
          });
        case 'updated':
          return t({
            zh: `修改了 agents.yaml 里的 ${zhAgent}`,
            en: `Changed ${enAgent} in agents.yaml`,
          });
        case 'deleted':
          return t({
            zh: `从 agents.yaml 里删除了 ${zhAgent}`,
            en: `Deleted ${enAgent} from agents.yaml`,
          });
        default:
          return t({
            zh: `通过 API 改动了 agents.yaml 里的 ${zhAgent}`,
            en: `Changed ${enAgent} in agents.yaml through the API`,
          });
      }
    }
    case 'github.error': {
      const git = gitRemoteOf(event);
      if (git) {
        return t({
          zh: `访问 ${repoOf(event)} 的${zhRemote(git.remoteName, '出错')}${withMessage(d.message)}`,
          en: `A request to ${enRemote(git.remoteName)} of ${repoOf(event)} failed${withMessage(d.message)}`,
        });
      }
      return t({
        zh: `访问 ${host} 出错${withMessage(d.message)}`,
        en: `${host} request failed${withMessage(d.message)}`,
      });
    }
    case 'notify.webhook_failed':
      return t({
        zh: `webhook 通知发送失败${withMessage(d.reason)}；之后的失败不再记录，直到有通知发送成功`,
        en: `A webhook notification could not be sent${withMessage(d.reason)}; later failures are not recorded until one gets through`,
      });
    case 'notify.system_failed': {
      const command = str(d.command);
      const via = command ? t({ zh: `（${command}）`, en: ` (${command})` }) : '';
      return t({
        zh: `系统通知发送失败${via}${withMessage(d.reason)}；之后的失败不再记录，直到有通知发送成功`,
        en: `A system notification could not be sent${via}${withMessage(d.reason)}; later failures are not recorded until one gets through`,
      });
    }
    case 'github.pushed': {
      const head = str(d.head);
      const at = head ? t({ zh: `（${shortSha(head)}）`, en: ` (${shortSha(head)})` }) : '';
      const git = gitRemoteOf(event);
      return t({
        zh: git
          ? `把 ${branchOf(event)} 推送到了${zhRemote(git.remoteName)}${at}`
          : `把 ${branchOf(event)} 推送到了 ${host}${at}`,
        en: `Pushed ${branchOf(event)} to ${host}${at}`,
      });
    }
    case 'github.pulled': {
      const range = commits(d.from, d.to);
      const at = range ? t({ zh: `（${range}）`, en: ` (${range})` }) : '';
      const git = gitRemoteOf(event);
      const from = git ? zhRemote(git.remoteName, '拉取了新提交') : ` ${host} 拉取了新提交`;
      return t({
        zh: `从${from}，${branchOf(event)} 快进了过去${at}；之后的 Run 以它为基础`,
        en: `Pulled new commits from ${host} and fast-forwarded ${branchOf(event)} to them${at}; later Runs build on them`,
      });
    }
    case 'github.diverged': {
      const local = str(d.local);
      const remote = str(d.remote);
      const short = hostShort(eventHost(d));
      const at =
        local && remote
          ? t({
              zh: `（本地 ${shortSha(local)}，${short} ${shortSha(remote)}）`,
              en: ` (local ${shortSha(local)}, ${short} ${shortSha(remote)})`,
            })
          : '';
      const git = gitRemoteOf(event);
      // 「demo 的 main 和 GitHub 上的已经分叉」, 「… 和远端仓库 origin 上的已经分叉」.
      const apart = git
        ? `${branchOf(event)} 和${zhRemote(git.remoteName, '上的已经分叉')}`
        : `${branchOf(event)} 和 ${host} 上的已经分叉`;
      // A git remote of the local backlog has no issues to keep open.
      const until = git
        ? t({ zh: '在此之前不推送', en: 'until then nothing is pushed' })
        : t({
            zh: '在此之前不推送，已完成 Run 的 issue 保持打开',
            en: 'until then nothing is pushed and the issues of completed Runs stay open',
          });
      // What is left to a human: merging, and for a git remote, pushing too.
      const byHand = git
        ? t({ zh: '要你手动合并后推送', en: 'Merge them by hand and push' })
        : t({ zh: '要你手动合并', en: 'Merge them by hand' });
      const cause = divergedCause(d);
      const runId = str(d.runId);
      if (runId) {
        // Handed to a Run the Master created to merge the host's commit: nothing for a human yet.
        return t({
          zh: `${apart}${at}，${cause?.text ?? '两边各有对方没有的提交'}；已交给 Run ${runId} 处理，不用你手动合并：编码 Agent 合并两边，评审并合并后推送；${until}`,
          en: `Diverged from ${host}: ${branchOf(event)}${at} and the one on ${host} each have commits the other lacks${cause ? `, and ${cause.text}` : ''}. Run ${runId} takes it over, with nothing to merge by hand: its coding agent merges the two, pushed once the Run is reviewed and merged; ${until}`,
        });
      }
      if (cause?.kind === 'environment') {
        return t({
          zh: `${apart}${at}，${cause.text}；${cause.retry}，${until}`,
          en: `Diverged from ${host}: ${branchOf(event)}${at} and the one on ${host} each have commits the other lacks, and ${cause.text}. ${cause.retry}; ${until}`,
        });
      }
      if (cause) {
        return t({
          zh: `${apart}${at}，${cause.text}，${byHand}；${until}`,
          en: `Diverged from ${host}: ${branchOf(event)}${at} and the one on ${host} each have commits the other lacks, and ${cause.text}. ${byHand}; ${until}`,
        });
      }
      return t({
        zh: `${apart}${at}，两边各有对方没有的提交，不会自动合并，${byHand}；${until}`,
        en: `Diverged from ${host}: ${branchOf(event)}${at} and the one on ${host} each have commits the other lacks, and they are not merged by themselves. ${byHand}; ${until}`,
      });
    }
    case 'github.diverged_run': {
      const runId = str(d.runId);
      const local = str(d.local);
      const remote = str(d.remote);
      // Beside the local commit, a git remote goes by its name alone: 「origin cccc3333」.
      const short = hostShort(eventHost(d));
      const at =
        local && remote
          ? t({
              zh: `（本地 ${shortSha(local)}，${short} ${shortSha(remote)}）`,
              en: ` (local ${shortSha(local)}, ${short} ${shortSha(remote)})`,
            })
          : '';
      const run = runId
        ? t({ zh: ` Run ${runId}`, en: `Run ${runId}` })
        : t({ zh: '一个 Run', en: 'a Run' });
      const commit = remote
        ? t({
            zh: zhOnHost(event, `上的提交 ${shortSha(remote)}`),
            en: `commit ${shortSha(remote)} from ${host}`,
          })
        : t({ zh: zhOnHost(event, '上的新提交'), en: `the new commits from ${host}` });
      return t({
        zh: `${branchOf(event)} 和${zhOnHost(event, '上的分叉了')}${at}，Master 自己没能合并，建了${run}：由编码 Agent 合并${commit}，评审并合并后推送到${zhOnHost(event)}`,
        en: `Diverged from ${host}: the Master could not merge ${branchOf(event)}${at} by itself, so it created ${run}, whose coding agent merges ${commit}; pushed to ${host} once the Run is reviewed and merged`,
      });
    }
    case 'github.merged_remote': {
      const merge = str(d.merge);
      const local = str(d.local);
      const remote = str(d.remote);
      const short = hostShort(eventHost(d));
      const at =
        merge && local && remote
          ? t({
              zh: `（本地 ${shortSha(local)} 和 ${short} ${shortSha(remote)} → ${shortSha(merge)}）`,
              en: ` (local ${shortSha(local)} and ${short} ${shortSha(remote)} → ${shortSha(merge)})`,
            })
          : '';
      return t({
        zh: `${branchOf(event)} 和${zhOnHost(event, '上的分叉了')}，Master 自己合并了${zhOnHost(event, '上的新提交')}，仓库的检查通过后把分支快进到合并提交${at}，随后推送到${zhOnHost(event)}`,
        en: `${branchOf(event)} had diverged from ${host}: the Master merged the new commits from ${host}, and with the repo's checks passing, fast-forwarded the branch to the merge${at}, to be pushed to ${host}`,
      });
    }
    case 'github.pull_blocked': {
      const worktree = str(d.worktree);
      const where = worktree ? t({ zh: `在 ${worktree} `, en: ` in ${worktree}` }) : '';
      const git = gitRemoteOf(event);
      const news = git ? zhRemote(git.remoteName, '上有新提交') : `${host} 上有新提交`;
      return t({
        zh: `${news}，但 ${branchOf(event)} 检出${where}有未提交的改动，没能快进；提交或丢弃这些改动后，下一轮检查会自动拉取`,
        en: `${capitalize(host)} has new commits, but ${branchOf(event)} is checked out${where} with uncommitted changes and could not be fast-forwarded; once they are committed or discarded, the next check pulls by itself`,
      });
    }
    case 'issue.auto_accepted': {
      const issue = num(d.issue);
      const which = issue === null ? '' : ` #${issue}`;
      return t({
        zh: `自动采纳了 ${repoOf(event)} 的提案${which}，等着开工`,
        en: `Accepted proposal${which} of ${repoOf(event)} automatically; it waits to be worked on`,
      });
    }
    case 'iteration.auto_accepted':
    case 'iteration.accepted': {
      const issue = num(d.issue);
      const which = issue === null ? '' : ` #${issue}`;
      // An iteration of the local backlog: its steps are proposals, not issues.
      if (d.backlog === true) {
        return event.type === 'iteration.auto_accepted'
          ? t({
              zh: `整批自动采纳了 ${repoOf(event)} 的一个本地迭代，子项按依赖顺序开工`,
              en: `Accepted a local iteration of ${repoOf(event)} automatically as a whole; its steps start in the order of their dependencies`,
            })
          : t({
              zh: `${repoOf(event)} 的一个本地迭代已整批采纳，子项按依赖顺序开工`,
              en: `A local iteration of ${repoOf(event)} was accepted as a whole; its steps start in the order of their dependencies`,
            });
      }
      return event.type === 'iteration.auto_accepted'
        ? t({
            zh: `整批自动采纳了 ${repoOf(event)} 的迭代${which}，子 issue 按依赖顺序开工`,
            en: `Accepted iteration${which} of ${repoOf(event)} automatically as a whole; its sub-issues start in the order of their dependencies`,
          })
        : t({
            zh: `${repoOf(event)} 的迭代${which} 已整批采纳，子 issue 按依赖顺序开工`,
            en: `Iteration${which} of ${repoOf(event)} was accepted as a whole; its sub-issues start in the order of their dependencies`,
          });
    }
    case 'iteration.child_status': {
      const issue = num(d.issue);
      const position = num(d.position);
      const child = num(d.child);
      const iteration = t({
        zh: `${repoOf(event)} 的迭代${issue === null ? '' : ` #${issue}`}`,
        en: `Iteration${issue === null ? '' : ` #${issue}`} of ${repoOf(event)}`,
      });
      const step =
        position === null
          ? t({ zh: '一步', en: 'a step' })
          : t({
              zh: `第 ${position} 步${child === null ? '' : `（#${child}）`}`,
              en: `step ${position}${child === null ? '' : ` (#${child})`}`,
            });
      const what = t<Record<string, string>>({
        zh: {
          waiting: '在等它依赖的步骤完成',
          ready: '可以开工了',
          running: '开工了',
          done: '完成了',
          failed: '失败了',
          dropped: '不做了',
        },
        en: {
          waiting: 'waits for the steps it depends on',
          ready: 'can start',
          running: 'started',
          done: 'is done',
          failed: 'failed',
          dropped: 'was dropped',
        },
      })[str(d.status) ?? ''];
      const changed = what ?? t({ zh: '状态变了', en: 'changed' });
      return t({ zh: `${iteration}：${step}${changed}`, en: `${iteration}: ${step} ${changed}` });
    }
    case 'iteration.blocked': {
      const issue = num(d.issue);
      const position = num(d.position);
      const child = num(d.child);
      const step =
        position === null
          ? t({ zh: '一步', en: 'a step' })
          : t({
              zh: `第 ${position} 步${child === null ? '' : `（#${child}）`}`,
              en: `step ${position}${child === null ? '' : ` (#${child})`}`,
            });
      // A step of the local backlog fails once its Runs used up their attempts, and also when a
      // human terminated its Run or its assessment dropped it.
      const why =
        d.reason === 'failed' && d.backlog === true
          ? t({
              zh: '没有做成（Run 用完重做次数后仍然失败、被终止，或需求评估结论为不做）',
              en: 'was not done (its Runs failed until its attempts were used up, its Run was terminated, or its assessment dropped it)',
            })
          : d.reason === 'failed'
            ? t({ zh: '用完重做次数后失败了', en: 'failed after using up its attempts' })
            : d.reason === 'dropped'
              ? t({ zh: '被人关成了不做', en: 'was closed as not planned' })
              : t({ zh: '没有做成', en: 'was not done' });
      return t({
        zh: `${repoOf(event)} 的迭代${issue === null ? '' : ` #${issue} `}受阻：${step}${why}，依赖它的步骤开不了工；侦察下次会换个做法替换它`,
        en: `Iteration${issue === null ? '' : ` #${issue}`} of ${repoOf(event)} is blocked: ${step} ${why}, so the steps depending on it cannot start; the next scout replaces it with another approach`,
      });
    }
    case 'iteration.unblocked': {
      const issue = num(d.issue);
      return t({
        zh: `${repoOf(event)} 的迭代${issue === null ? '' : ` #${issue} `}不再受阻，接着按依赖开工`,
        en: `Iteration${issue === null ? '' : ` #${issue}`} of ${repoOf(event)} is no longer blocked and goes on in the order of its dependencies`,
      });
    }
    case 'iteration.cancelled': {
      const issue = num(d.issue);
      const dropped = Array.isArray(d.dropped) ? d.dropped.length : null;
      // An iteration of the local backlog: rejected before it was accepted, cancelled after.
      if (d.backlog === true) {
        if (d.pending === true) {
          const reason = str(d.reason);
          const rejected = t({
            zh: `拒绝了 ${repoOf(event)} 的一个本地迭代，它的子项随之拒绝`,
            en: `Rejected a local iteration of ${repoOf(event)}, its steps with it`,
          });
          return reason
            ? t({
                zh: `${rejected}，理由：${reason}；之后的侦察会看到这条理由`,
                en: `${rejected}, because: ${reason}; later scouts are shown the reason`,
              })
            : rejected;
        }
        const stopped =
          dropped === null || dropped === 0
            ? ''
            : t({
                zh: `，${dropped} 个没完成的子项随之不做`,
                en: `; its ${steps(dropped)} not done ${dropped === 1 ? 'was' : 'were'} dropped with it`,
              });
        return t({
          zh: `${repoOf(event)} 的一个本地迭代被人在看板上终止了${stopped}`,
          en: `A local iteration of ${repoOf(event)} was cancelled on the dashboard${stopped}`,
        });
      }
      const which = issue === null ? '' : ` #${issue}`;
      // A space between the number and the Chinese after it.
      const zhWhich = issue === null ? '' : ` #${issue} `;
      const iteration =
        d.pending === true
          ? t({
              zh: `${repoOf(event)} 等采纳的迭代${zhWhich}`,
              en: `Iteration${which} of ${repoOf(event)}, waiting to be accepted,`,
            })
          : t({
              zh: `${repoOf(event)} 的迭代${zhWhich}`,
              en: `Iteration${which} of ${repoOf(event)}`,
            });
      const closed =
        dropped === null || dropped === 0
          ? ''
          : t({
              zh: `，${dropped} 个没完成的子项随之关成不做`,
              en: `; its ${steps(dropped)} not done ${dropped === 1 ? 'was' : 'were'} closed as not planned with it`,
            });
      return t({
        zh: `${iteration}被人关掉了${closed}`,
        en: `${iteration} was closed by a human${closed}`,
      });
    }
    case 'iteration.adjusted': {
      const issue = num(d.issue);
      const added = Array.isArray(d.added) ? d.added.length : 0;
      const replaced = Array.isArray(d.replaced) ? d.replaced.length : 0;
      const leftOut = num(d.leftOut) ?? 0;
      const parts: string[] = [];
      if (added > 0) {
        parts.push(
          replaced > 0
            ? t({
                zh: `补上 ${added} 步，其中 ${replaced} 步替换没做成的步骤`,
                en: `${steps(added)} added, ${replaced} of them replacing ${replaced === 1 ? 'a step that was' : 'steps that were'} not done`,
              })
            : t({ zh: `补上 ${added} 步`, en: `${steps(added)} added` }),
        );
      }
      if (leftOut > 0) {
        parts.push(t({ zh: `${leftOut} 步没能加上`, en: `${steps(leftOut)} left out` }));
      }
      const what =
        parts.length > 0 ? t({ zh: `：${parts.join('，')}`, en: `: ${parts.join('; ')}` }) : '';
      return t({
        zh: `侦察调整了 ${repoOf(event)} 的迭代${issue === null ? '' : ` #${issue} `}的计划${what}`,
        en: `A scout changed the plan of ${issue === null ? 'an iteration' : `iteration #${issue}`} of ${repoOf(event)}${what}`,
      });
    }
    case 'iteration.completed': {
      const issue = num(d.issue);
      const runs = num(d.runs);
      const cost = num(d.costUsd);
      const used =
        runs === null
          ? ''
          : t({
              zh: `：用了 ${runs} 个 Run${cost === null ? '' : `，共 $${cost.toFixed(2)}`}`,
              en: `: ${runs} ${runs === 1 ? 'Run' : 'Runs'}${cost === null ? '' : `, $${cost.toFixed(2)} in all`}`,
            });
      return issue === null
        ? t({
            zh: `${repoOf(event)} 的迭代全部完成${used}`,
            en: `An iteration of ${repoOf(event)} is done${used}`,
          })
        : t({
            zh: `${repoOf(event)} 的迭代 #${issue} 全部完成${used}；总结发在了迭代 issue 上`,
            en: `Iteration #${issue} of ${repoOf(event)} is done${used}; its summary is posted on the iteration issue`,
          });
    }
    case 'proposal.created': {
      // A human's requirement, or the Master's own to fix the target branch; a scout's proposals
      // are told by scout.completed.
      if (d.author === 'master') {
        return t({
          zh: `${repoOf(event)} 的目标分支坏了，Master 在本地提案里建了一条修复它的提案`,
          en: `The target branch of ${repoOf(event)} is broken; the Master added a proposal to fix it to the local backlog`,
        });
      }
      const written = t({
        zh: `有人给 ${repoOf(event)} 写了一条需求`,
        en: `A human wrote a requirement for ${repoOf(event)}`,
      });
      if (d.started === true) {
        return t({ zh: `${written}，马上开工`, en: `${written}, to start at once` });
      }
      if (d.started === false) {
        return t({
          zh: `${written}，先存在本地提案里，等人采纳后开工`,
          en: `${written}, kept in the local backlog until a human accepts it`,
        });
      }
      return t({ zh: `${written}，存进了本地提案`, en: `${written}, kept in the local backlog` });
    }
    case 'proposal.edited': {
      const edited = t({
        zh: `有人改了 ${repoOf(event)} 的一条本地提案`,
        en: `A human edited a local proposal of ${repoOf(event)}`,
      });
      const fields = Array.isArray(d.fields)
        ? d.fields.filter((f): f is string => typeof f === 'string' && f !== '')
        : [];
      if (fields.length === 0) return edited;
      return t({
        zh: `${edited}：改了${join(fields.map(editFieldLabel))}`,
        en: `${edited}: changed its ${join(fields.map(editFieldLabel))}`,
      });
    }
    case 'proposal.auto_accepted':
    case 'proposal.accepted': {
      const runId = str(d.runId);
      const auto = event.type === 'proposal.auto_accepted';
      const repair = d.targetRepair === true;
      const accepted = auto
        ? repair
          ? t({
              zh: `自动采纳了 ${repoOf(event)} 修复目标分支的本地提案（不占当天的自动采纳额度）`,
              en: `Accepted the local proposal to fix the target branch of ${repoOf(event)} automatically (not counted toward today's auto-accept limit)`,
            })
          : t({
              zh: `自动采纳了 ${repoOf(event)} 的一条本地提案`,
              en: `Accepted a local proposal of ${repoOf(event)} automatically`,
            })
        : repair
          ? t({
              zh: `采纳了 ${repoOf(event)} 修复目标分支的本地提案`,
              en: `Accepted the local proposal to fix the target branch of ${repoOf(event)}`,
            })
          : t({
              zh: `采纳了 ${repoOf(event)} 的一条本地提案`,
              en: `Accepted a local proposal of ${repoOf(event)}`,
            });
      return runId
        ? t({
            zh: `${accepted}，用它的正文建了 Run ${runId}`,
            en: `${accepted} and created Run ${runId} from its text`,
          })
        : t({
            zh: `${accepted}，用它的正文建了 Run`,
            en: `${accepted} and created a Run from its text`,
          });
    }
    case 'proposal.redo_scheduled': {
      const runId = str(d.runId);
      const attempt = num(d.attempt);
      const max = num(d.maxAttempts);
      const redoAt = str(d.redoAt);
      const failed = runId
        ? t({
            zh: `${repoOf(event)} 一条本地提案的 Run ${runId} 失败了`,
            en: `Run ${runId} of a local proposal of ${repoOf(event)} failed`,
          })
        : t({
            zh: `${repoOf(event)} 一条本地提案的 Run 失败了`,
            en: `The Run of a local proposal of ${repoOf(event)} failed`,
          });
      const which =
        attempt === null
          ? ''
          : t({
              zh: `，开始第 ${attempt}${max === null ? '' : `/${max}`} 次尝试`,
              en: `, as attempt ${attempt}${max === null ? '' : ` of ${max}`}`,
            });
      return redoAt
        ? t({
            zh: `${failed}，预计 ${formatTime(redoAt)} 带着失败原因自动重做${which}`,
            en: `${failed}; it is redone automatically with the reason at ${formatTime(redoAt)}${which}`,
          })
        : t({
            zh: `${failed}，之后带着失败原因自动重做${which}`,
            en: `${failed}; it is redone automatically with the reason later${which}`,
          });
    }
    case 'proposal.redone': {
      const runId = str(d.runId);
      const attempt = num(d.attempt);
      const max = num(d.maxAttempts);
      const which =
        attempt === null
          ? ''
          : t({
              zh: `（第 ${attempt}${max === null ? '' : `/${max}`} 次尝试）`,
              en: ` (attempt ${attempt}${max === null ? '' : ` of ${max}`})`,
            });
      return runId
        ? t({
            zh: `自动重做了 ${repoOf(event)} 一条失败的本地提案：Run ${runId}${which}，带着之前每次失败的原因`,
            en: `Redid a failed local proposal of ${repoOf(event)} automatically: Run ${runId}${which}, told why each earlier attempt failed`,
          })
        : t({
            zh: `自动重做了 ${repoOf(event)} 一条失败的本地提案${which}`,
            en: `Redid a failed local proposal of ${repoOf(event)} automatically${which}`,
          });
    }
    case 'proposal.failed': {
      const n = num(d.attempts);
      const failed =
        n === null
          ? t({
              zh: `${repoOf(event)} 的一条本地提案用完了尝试次数（max_run_attempts）`,
              en: `A local proposal of ${repoOf(event)} used up its attempts (max_run_attempts)`,
            })
          : t({
              zh: `${repoOf(event)} 的一条本地提案失败 ${n} 次，达到尝试次数上限（max_run_attempts）`,
              en: `A local proposal of ${repoOf(event)} failed ${n === 1 ? 'once' : `${n} times`}, all the attempts it gets (max_run_attempts)`,
            });
      return t({
        zh: `${failed}，不再自动重做；之后的侦察会看到每次失败的原因`,
        en: `${failed}, and is not redone any more; later scouts are shown why each attempt failed`,
      });
    }
    case 'proposal.restarted': {
      const runId = str(d.runId);
      const n = num(d.attempts);
      const max = num(d.maxAttempts);
      const what = d.iterationId
        ? t({
            zh: `${repoOf(event)} 迭代里一步失败的本地提案`,
            en: `a failed step of an iteration of ${repoOf(event)}`,
          })
        : t({
            zh: `${repoOf(event)} 一条失败的本地提案`,
            en: `a failed local proposal of ${repoOf(event)}`,
          });
      const before =
        n === null
          ? ''
          : t({
              zh: `（之前失败 ${n} 次）`,
              en: ` (it had failed ${n === 1 ? 'once' : `${n} times`})`,
            });
      const count = t({
        zh: `次数从头算${max === null ? '' : `，最多 ${max} 次`}`,
        en: `its attempts count from 1 again${max === null ? '' : `, ${max} at most`}`,
      });
      return runId
        ? t({
            zh: `重新开始了 ${what}${before}：${count}，建了 Run ${runId}，带着之前每次失败的原因`,
            en: `Started ${what} over${before}: ${count}, with Run ${runId}, told why each earlier attempt failed`,
          })
        : t({
            zh: `重新开始了 ${what}${before}：${count}`,
            en: `Started ${what} over${before}: ${count}`,
          });
    }
    case 'proposal.rejected': {
      const rejected = t({
        zh: `拒绝了 ${repoOf(event)} 的一条本地提案`,
        en: `Rejected a local proposal of ${repoOf(event)}`,
      });
      const reason = str(d.reason);
      return reason
        ? t({
            zh: `${rejected}，理由：${reason}；之后的侦察会看到这条理由`,
            en: `${rejected} because: ${reason}; later scouts are shown the reason`,
          })
        : t({
            zh: `${rejected}；之后的侦察会看到它和拒绝的理由`,
            en: `${rejected}; later scouts are shown it with the reason`,
          });
    }
    case 'scout.started': {
      // A fallback agent took over from the agents before it, out of quota.
      const agent = str(d.agent);
      const from = Array.isArray(d.fallbackFrom)
        ? d.fallbackFrom.map(str).filter((a): a is string => a !== null)
        : [];
      const fallback =
        agent && from.length > 0
          ? t({
              zh: `，用的是${fallbackAgentText(agent, from)}`,
              en: `, with ${fallbackAgentText(agent, from)}`,
            })
          : '';
      if (d.trigger === 'auto') {
        return t({
          zh: `自动开始侦察 ${repoOf(event)}${fallback}`,
          en: `Started scouting ${repoOf(event)} by itself${fallback}`,
        });
      }
      if (d.trigger === 'manual') {
        // The direction a human gave it, if any.
        const goal = str(d.goal);
        return goal
          ? t({
              zh: `手动开始侦察 ${repoOf(event)}${fallback}，方向：${goal}`,
              en: `Started scouting ${repoOf(event)} by hand${fallback}, with the direction: ${goal}`,
            })
          : t({
              zh: `手动开始侦察 ${repoOf(event)}${fallback}`,
              en: `Started scouting ${repoOf(event)} by hand${fallback}`,
            });
      }
      return t({
        zh: `开始侦察 ${repoOf(event)}${fallback}`,
        en: `Started scouting ${repoOf(event)}${fallback}`,
      });
    }
    case 'scout.completed': {
      const created = num(d.created);
      if (created === null) {
        return t({ zh: `侦察 ${repoOf(event)} 完成`, en: `Scouting ${repoOf(event)} finished` });
      }
      // A repo of the local backlog gets proposals kept by the Master instead of issues.
      const local = d.backlog === true;
      if (created === 0) {
        return local
          ? t({
              zh: `侦察 ${repoOf(event)} 完成，没有提出新的本地提案`,
              en: `Scouting ${repoOf(event)} finished without proposing anything for the local backlog`,
            })
          : t({
              zh: `侦察 ${repoOf(event)} 完成，没有提出新的 issue`,
              en: `Scouting ${repoOf(event)} finished without proposing any issue`,
            });
      }
      const auto = num(d.auto) ?? 0;
      const pending = num(d.pending) ?? 0;
      const parts = [
        auto > 0
          ? t({
              zh: local ? `${auto} 条自动采纳` : `${auto} 个自动采纳`,
              en: `${auto} accepted automatically`,
            })
          : null,
        pending > 0
          ? t({
              zh: local ? `${pending} 条等人采纳或拒绝` : `${pending} 个等人采纳`,
              en: `${pending} waiting for a human`,
            })
          : null,
      ].filter((s): s is string => s !== null);
      const which =
        parts.length > 0 ? t({ zh: `，其中 ${join(parts)}`, en: `: ${parts.join(' and ')}` }) : '';
      return local
        ? t({
            zh: `侦察 ${repoOf(event)} 完成，写入了 ${created} 条本地提案${which}`,
            en: `Scouting ${repoOf(event)} finished with ${created} ${created === 1 ? 'proposal' : 'proposals'} for the local backlog${which}`,
          })
        : t({
            zh: `侦察 ${repoOf(event)} 完成，提出了 ${created} 个 issue${which}`,
            en: `Scouting ${repoOf(event)} finished and proposed ${created} ${created === 1 ? 'issue' : 'issues'}${which}`,
          });
    }
    case 'scout.failed': {
      const streak = num(d.streak);
      const times =
        streak !== null && streak > 1
          ? t({ zh: `（连续第 ${streak} 次）`, en: ` (${streak} times in a row)` })
          : '';
      return t({
        zh: `侦察 ${repoOf(event)} 失败${times}${withMessage(d.message)}`,
        en: `Scouting ${repoOf(event)} failed${times}${withMessage(d.message)}`,
      });
    }
    case 'scout.update_dropped': {
      // In the Master's language, as it found them.
      const problems = Array.isArray(d.problems)
        ? d.problems.map(str).filter((p): p is string => p !== null)
        : [];
      const why =
        problems.length > 0
          ? t({ zh: `：${problems.join('；')}`, en: `: ${problems.join('; ')}` })
          : '';
      return t({
        zh: `侦察 ${repoOf(event)} 时提出的计划调整不符合进行中迭代的计划，丢掉了这份调整，其余结果照常采用${why}`,
        en: `Scouting ${repoOf(event)} gave a change that does not fit the plan of the iteration under way; the change was dropped and the rest of the result taken as usual${why}`,
      });
    }
    case 'scout.rate_limited': {
      const retryAt = str(d.retryAt);
      return retryAt
        ? t({
            zh: `侦察 ${repoOf(event)} 的 Agent 额度用完或被限流，预计 ${formatTime(retryAt, now)} 恢复后再侦察`,
            en: `The agent scouting ${repoOf(event)} ran out of quota or was rate-limited; scouting again once it is back, expected at ${formatTime(retryAt, now)}`,
          })
        : t({
            zh: `侦察 ${repoOf(event)} 的 Agent 额度用完或被限流，额度恢复后再侦察`,
            en: `The agent scouting ${repoOf(event)} ran out of quota or was rate-limited; scouting again once it is back`,
          });
    }
    case 'scout.unreachable': {
      // The CLI's error as it said it.
      const agent = str(d.agentId);
      return agent
        ? t({
            zh: `侦察 ${repoOf(event)} 的 Agent ${agent} 连不上 API，不算失败，也不计入退避，等它恢复后再侦察${withMessage(d.error)}`,
            en: `Agent ${agent} scouting ${repoOf(event)} could not reach its API; not a failure and no back-off, scouting again once it is back${withMessage(d.error)}`,
          })
        : t({
            zh: `侦察 ${repoOf(event)} 的 Agent 连不上 API，不算失败，也不计入退避，等它恢复后再侦察${withMessage(d.error)}`,
            en: `The agent scouting ${repoOf(event)} could not reach its API; not a failure and no back-off, scouting again once it is back${withMessage(d.error)}`,
          });
    }
    case 'agent.unreachable': {
      // Recorded once per outage, once it has lasted; the CLI's error as it said it.
      const agent = str(d.agentId) ?? '?';
      const since = str(d.since);
      const head = since
        ? t({
            zh: `Agent ${agent} 从 ${formatTime(since, now)} 起一直连不上它的 API`,
            en: `Agent ${agent} has not reached its API since ${formatTime(since, now)}`,
          })
        : t({
            zh: `Agent ${agent} 一直连不上它的 API`,
            en: `Agent ${agent} keeps failing to reach its API`,
          });
      return t({
        zh: `${head}，已通知你；Run 和侦察都在原地等它恢复，不消耗重试和重做次数${withMessage(d.error)}`,
        en: `${head}, and you were told; Runs and scouts wait for it in place, using up no retry or attempt${withMessage(d.error)}`,
      });
    }
    case 'agent.reachable': {
      const agent = str(d.agentId) ?? '?';
      const since = str(d.since);
      const at = str(d.reachableAt);
      return since && at
        ? t({
            zh: `Agent ${agent} 又连上了 API：从 ${formatTime(since, now)} 到 ${formatTime(at, now)}，连不上了 ${formatSpan(since, at)}；等着它的 Run 和侦察接着做`,
            en: `Agent ${agent} reaches its API again: it could not from ${formatTime(since, now)} to ${formatTime(at, now)}, for ${formatSpan(since, at)}; the Runs and scouts waiting for it go on`,
          })
        : t({
            zh: `Agent ${agent} 又连上了 API；等着它的 Run 和侦察接着做`,
            en: `Agent ${agent} reaches its API again; the Runs and scouts waiting for it go on`,
          });
    }
    case 'agent.quota_exhausted': {
      // Recorded once per time out of quota, once it has lasted with work waiting for it.
      const agent = str(d.agentId) ?? '?';
      const since = str(d.since);
      const until = str(d.until);
      const head = since
        ? t({
            zh: `Agent ${agent} 从 ${formatTime(since, now)} 起额度用尽`,
            en: `Agent ${agent} has been out of quota since ${formatTime(since, now)}`,
          })
        : t({ zh: `Agent ${agent} 额度用尽`, en: `Agent ${agent} is out of quota` });
      const back = until
        ? t({
            zh: `，预计 ${formatTime(until, now)} 恢复`,
            en: `, expected back at ${formatTime(until, now)}`,
          })
        : '';
      return t({
        zh: `${head}${back}，${quotaWaiting(event)}，已通知你；它们在原地等，不消耗重试和重做次数`,
        en: `${head}${back}, and ${quotaWaiting(event)}, so you were told; they wait in place, using up no retry or attempt`,
      });
    }
    case 'agent.quota_restored': {
      const agent = str(d.agentId) ?? '?';
      const since = str(d.since);
      const at = str(d.restoredAt);
      return since && at
        ? t({
            zh: `Agent ${agent} 额度已恢复：从 ${formatTime(since, now)} 到 ${formatTime(at, now)}，额度用尽了 ${formatSpan(since, at)}；等着它的 Run 和侦察接着做`,
            en: `Agent ${agent} has its quota back: it was out of quota from ${formatTime(since, now)} to ${formatTime(at, now)}, for ${formatSpan(since, at)}; the Runs and scouts waiting for it go on`,
          })
        : t({
            zh: `Agent ${agent} 额度已恢复；等着它的 Run 和侦察接着做`,
            en: `Agent ${agent} has its quota back; the Runs and scouts waiting for it go on`,
          });
    }
    case 'agent.trialed':
      return trialText(event);
    case 'repo.target_broken': {
      // Recorded once a Run's failing command failed again on its base commit, in a clean
      // worktree: the branch is broken whatever the Run changed. Or, for a repo with watch_ci,
      // once the CI checks of the branch's commit failed on the code host (phase ci).
      const commit = str(d.commit);
      const command = str(d.command);
      const phase = TARGET_BROKEN_PHASES.find((p) => p === d.phase) ?? null;
      const label = targetPhaseLabel(phase);
      const on = commit
        ? t({ zh: `在它的提交 ${shortSha(commit)} 上`, en: ` on its commit ${shortSha(commit)}` })
        : t({ zh: '在它上面', en: '' });
      if (phase === 'ci') {
        // Named by the platform it ran on when the event says, never as a command run here.
        const ci = targetCiName(d.platform);
        const checks = command ? t({ zh: `（${command}）`, en: ` (${command})` }) : '';
        return t({
          zh: `${branchOf(event)}本身就坏了：${on}，${ci} 没通过${checks}，不是本机的命令失败；${ci} 在更新的提交上通过，就记为修好`,
          en: `${capitalize(branchOf(event))} is broken by itself: ${ci} fails${on}${checks}, no command of this machine; once ${ci} passes on a newer commit, the branch is recorded fixed`,
        });
      }
      // Spaced off the Chinese word that follows when it ends with the command.
      const zhWhat = command ? `${label} \`${command}\` ` : phase ? label : '一条命令';
      const enWhat = command ? `the ${label} \`${command}\`` : `a ${label}`;
      return t({
        zh: `${branchOf(event)}本身就坏了：Run 的${zhWhat}失败后，${on}另建干净的工作目录重新跑，同样失败，不是 Run 的改动弄坏的；目标分支前进后 Master 会在新提交上再跑这条命令，通过就记为修好`,
        en: `${capitalize(branchOf(event))} is broken by itself: after ${enWhat} failed in a Run, it failed as well when run again${on} in a clean worktree, so no Run's changes broke it; once the branch moves on, the Master runs the command again on the new commit and records the branch fixed when it passes`,
      });
    }
    case 'repo.target_fixed': {
      const commit = str(d.commit);
      const brokenAt = str(d.brokenAt);
      const at = str(event.ts);
      const on = commit
        ? t({
            zh: `在新提交 ${shortSha(commit)} 上`,
            en: ` on its new commit ${shortSha(commit)}`,
          })
        : t({ zh: '在新提交上', en: ' on a new commit' });
      const lasted =
        brokenAt && Number.isFinite(Date.parse(brokenAt))
          ? at && Number.isFinite(Date.parse(at))
            ? t({
                zh: `；从 ${formatTime(brokenAt, now)} 起坏了 ${formatSpan(brokenAt, at)}`,
                en: `; it had been broken since ${formatTime(brokenAt, now)}, for ${formatSpan(brokenAt, at)}`,
              })
            : t({
                zh: `；从 ${formatTime(brokenAt, now)} 起坏着`,
                en: `; it had been broken since ${formatTime(brokenAt, now)}`,
              })
          : '';
      // Broken by the CI on the code host: that CI passing tells it fixed.
      if (d.phase === 'ci') {
        const ci = targetCiName(d.platform);
        return t({
          zh: `${branchOf(event)}修好了：${ci} ${on}通过了${lasted}`,
          en: `${capitalize(branchOf(event))} is fixed: ${ci} passes${on}${lasted}`,
        });
      }
      return t({
        zh: `${branchOf(event)}修好了：之前本身就失败的命令${on}通过了${lasted}`,
        en: `${capitalize(branchOf(event))} is fixed: the command that failed on it by itself passes${on}${lasted}`,
      });
    }
    case RELATED_REMOVED_EVENT: {
      // One for each repo that had the removed repo among its related repos.
      const removed = str(d.removedName) ?? str(d.removed);
      const head = removed
        ? t({ zh: `仓库 ${removed} 已移除`, en: `Repo ${removed} was removed` })
        : t({ zh: '一个仓库已移除', en: 'A repo was removed' });
      return t({
        zh: `${head}，已从 ${repoOf(event)} 的相关仓库中去掉；${repoOf(event)} 的 Agent 不再拿到它的快照`,
        en: `${head} and taken out of the related repos of ${repoOf(event)}; the agents of ${repoOf(event)} no longer get a snapshot of it`,
      });
    }
    case TARGET_CI_EVENT:
      return targetCiText(event);
    case TARGET_REPAIR_FILED_EVENT: {
      // The Master opened the requirement to fix a target branch broken by itself.
      const filed = targetRepairFiledData(d);
      if (!filed) {
        return t({
          zh: `为${branchOf(event)}建了一条修复需求`,
          en: `Filed a requirement to fix ${branchOf(event)}`,
        });
      }
      const label = targetPhaseLabel(filed.phase);
      const sha = shortSha(filed.commit);
      const ci = targetCiName(filed.platform);
      const failing =
        filed.phase === 'ci'
          ? t({
              zh: `${ci} 没通过：${filed.command}`,
              en: `${ci} fails: ${filed.command}`,
            })
          : t({
              zh: `${label} \`${filed.command}\` 失败`,
              en: `the ${label} \`${filed.command}\` fails`,
            });
      const what = t({
        zh: `${branchOf(event)}在提交 ${sha} 上本身就坏了（${failing}）`,
        en: `${capitalize(branchOf(event))} is broken by itself on commit ${sha} (${failing})`,
      });
      // The code host of an issue; only an issue's text names it, never a local proposal's.
      const host = changeRequestTerms(filed.source === 'backlog' ? undefined : filed.source).host;
      const where = filed.issue
        ? t({
            zh: `，Master 在 ${host} 上开了修复它的 issue #${filed.issue.number}`,
            en: `, so the Master opened issue #${filed.issue.number} on ${host} to fix it`,
          })
        : t({
            zh: '，Master 在本地提案池里建了修复它的提案',
            en: ', so the Master filed a local proposal to fix it',
          });
      const accepted = filed.auto
        ? t({
            zh: '：仓库开了自动采纳，直接采纳，不占当天的自动采纳额度',
            en: ": accepted at once under the repo's auto-accept, not counted toward today's auto-accept limit",
          })
        : t({
            zh: '：没有自动采纳（仓库没开自动采纳，或当天的自动花费用完了），等人采纳，已通知你',
            en: "; not accepted automatically (the repo's auto-accept is off, or today's automatic spending was used up), it waits for a human, and you were told",
          });
      return `${what}${where}${accepted}`;
    }
    case TARGET_REPAIR_CLOSED_EVENT: {
      // The branch was fixed another way before the requirement to fix it was done.
      const closed = targetRepairClosedData(d);
      const on = closed
        ? t({
            zh: `在提交 ${shortSha(closed.commit)} 上`,
            en: ` on commit ${shortSha(closed.commit)}`,
          })
        : '';
      const fixed = t({
        zh: `${branchOf(event)}已经${on}被别的方式修好`,
        en: `${capitalize(branchOf(event))} was fixed another way${on}`,
      });
      const run = closed?.runId
        ? t({
            zh: `，它的 Run ${closed.runId} 已取消`,
            en: `; its Run ${closed.runId} was cancelled`,
          })
        : '';
      return closed?.issue
        ? t({
            zh: `${fixed}，修复它的 issue #${closed.issue.number} 不再需要：留言说明后关闭为 not planned${run}`,
            en: `${fixed}, so issue #${closed.issue.number} to fix it is no longer needed: closed as not planned with a comment saying why${run}`,
          })
        : t({
            zh: `${fixed}，修复它的本地提案不再需要，已标为不再需要${run}`,
            en: `${fixed}, so the local proposal to fix it was marked as no longer needed${run}`,
          });
    }
    case 'upgrade.started': {
      if (d.reason === 'node_missing') {
        const from = str(d.from);
        return from
          ? t({
              zh: `为换上能用的 node，在当前版本 ${shortSha(from)} 上重启`,
              en: `Restarting on the same version ${shortSha(from)} to run on a usable node`,
            })
          : t({
              zh: '为换上能用的 node，在当前版本上重启',
              en: 'Restarting on the same version to run on a usable node',
            });
      }
      const range = commits(d.from, d.to);
      return range
        ? t({ zh: `开始自动升级：${range}`, en: `Upgrading: ${range}` })
        : t({ zh: '开始自动升级', en: 'Upgrading' });
    }
    case 'upgrade.done': {
      const range = commits(d.from, d.to);
      return range
        ? t({ zh: `升级完成：${range}`, en: `Upgraded: ${range}` })
        : t({ zh: '升级完成', en: 'Upgraded' });
    }
    case 'upgrade.failed': {
      const range = commits(d.from, d.to);
      const what = range
        ? t({ zh: `升级 ${range} `, en: `Upgrading ${range}` })
        : t({ zh: '升级', en: 'The upgrade' });
      const failed =
        d.env === true
          ? t({
              zh: `${what}因运行环境的问题失败（比如找不到 node 或 npm），过一阵会再试`,
              en: `${what} failed for a problem of the environment (no node or npm, say) and will be tried again later`,
            })
          : t({ zh: `${what}失败`, en: `${what} failed` });
      return `${failed}${withMessage(d.message)}`;
    }
    case 'api.login_failed': {
      // A login or a script's bearer token; the event never carries the token given.
      const address = str(d.address);
      const failures = loginFailures(event);
      const what = address
        ? t({
            zh: `来自 ${address} 的登录输错了访问令牌`,
            en: `A login from ${address} gave a wrong access token`,
          })
        : t({ zh: '有登录输错了访问令牌', en: 'A login gave a wrong access token' });
      const streak =
        failures === null
          ? ''
          : t({ zh: `，连续第 ${failures} 次`, en: ` (${failures} in a row)` });
      const told =
        failures === LOGIN_FAILURE_NOTIFY_AFTER
          ? t({ zh: '，已通知你', en: ', and you were told' })
          : '';
      return `${what}${streak}${told}`;
    }
    default:
      return null;
  }
}

/** "Out of quota" for "out of quota" in the middle of a sentence; "CLI not installed" as it is. */
const midSentence = (s: string) => (/^[A-Z][a-z]/.test(s) ? s[0]?.toLowerCase() + s.slice(1) : s);

/**
 * How the CI of a repo's target branch on its code host came to stand (`repo.target_ci`): on which
 * commit, and the failed checks by name. Data it cannot read says only that the CI changed.
 */
function targetCiText(event: GlobalEvent): string {
  const ci = targetCiData(event.data);
  const host = hostOf(event);
  const zhCi = `${branchOf(event)}在${zhOnHost(event, '上的')} CI`;
  const enCi = `CI of ${branchOf(event)} on ${host}`;
  if (!ci) return t({ zh: `${zhCi} 有了变化`, en: `${enCi} changed` });
  const commit = shortSha(ci.commit);
  const on = t({ zh: `（提交 ${commit}）`, en: ` (commit ${commit})` });
  const names = join(ci.failed.map((c) => c.name));
  switch (ci.state) {
    case 'none':
      return t({
        zh: `${branchOf(event)}在${zhOnHost(event, '上的')}提交 ${commit} 没有 CI 检查`,
        en: `Commit ${commit} of ${branchOf(event)} on ${host} has no CI checks`,
      });
    case 'pending':
      return names
        ? t({
            zh: `${zhCi} 还在运行${on}，已有检查失败：${names}`,
            en: `${enCi} is still running${on}, and checks failed already: ${names}`,
          })
        : t({ zh: `${zhCi} 正在运行${on}`, en: `${enCi} is running${on}` });
    case 'passed':
      return t({ zh: `${zhCi} 通过了${on}`, en: `${enCi} passed${on}` });
    case 'failed':
      return t({
        zh: `${zhCi} 失败了${on}${names ? `：${names}` : ''}`,
        en: `${enCi} failed${on}${names ? `: ${names}` : ''}`,
      });
  }
}

/**
 * A trial run of an agent from the 「Agent」 page (`agent.trialed`): how it went, why it failed,
 * how long it took and what it cost. One whose CLI is not installed started nothing, so it took
 * no time worth saying and cost nothing.
 */
function trialText(event: GlobalEvent): string {
  const d = event.data;
  const agent = str(d.agent);
  const zhWho = agent ? `Agent ${agent}` : 'Agent';
  const enWho = agent ? `agent ${agent}` : 'an agent';
  const kind = isAgentTrialKind(d.kind) ? d.kind : null;
  const facts: string[] = [];
  const duration = num(d.durationMs);
  if (kind !== 'not_installed') {
    if (duration !== null) {
      facts.push(
        t({ zh: `用时 ${formatDuration(duration)}`, en: `took ${formatDuration(duration)}` }),
      );
    }
    const cost = num(d.costUsd);
    facts.push(cost === null ? t({ zh: '费用未知', en: 'cost unknown' }) : formatCost(cost));
  }
  const sep = t({ zh: '，', en: ', ' });
  const rest = facts.map((fact) => sep + fact).join('');
  if (d.ok === true) {
    return t({ zh: `试跑 ${zhWho}：成功${rest}`, en: `Tried ${enWho}: it worked${rest}` });
  }
  if (d.ok === false) {
    const why = kind ? AGENT_TRIAL_KIND[kind].label : null;
    return why
      ? t({
          zh: `试跑 ${zhWho} 失败：${why}${rest}`,
          en: `Trying ${enWho} failed: ${midSentence(why)}${rest}`,
        })
      : t({ zh: `试跑 ${zhWho} 失败${rest}`, en: `Trying ${enWho} failed${rest}` });
  }
  return t({ zh: `试跑了 ${zhWho}${rest}`, en: `Tried ${enWho}${rest}` });
}

/** How many wrong access tokens in a row an `api.login_failed` says its address gave; else null. */
function loginFailures(event: GlobalEvent): number | null {
  const n = num(event.data.failures);
  return n !== null && Number.isInteger(n) && n > 0 ? n : null;
}

/** Errors in red; things worth a look (a crash, a restored database, a lost node) in orange. */
export function globalEventTone(event: GlobalEvent): Tone {
  switch (event.type) {
    case 'github.error':
    case 'notify.webhook_failed':
    case 'notify.system_failed':
    case 'config.reload_failed':
    case 'upgrade.failed':
    case 'scout.failed':
    // A local proposal given up after its Runs failed: no attempt left, nothing goes on by itself.
    case 'proposal.failed':
      return 'danger';
    case 'master.restarted':
    case 'master.node_missing':
    // Work stops whenever the machine sleeps.
    case 'master.keep_awake_unavailable':
    case 'store.backup_restored':
    case 'github.diverged':
    case 'github.pull_blocked':
    case 'iteration.blocked':
    // The plan stays as it was: a blocked iteration waits for the next scout to change it.
    case 'scout.update_dropped':
    // Nothing of that agent goes on until it is over, though nothing fails meanwhile either.
    case 'agent.unreachable':
    case 'agent.quota_exhausted':
    // Every Run that runs the command fails alike until somebody fixes the branch.
    case 'repo.target_broken':
    // Runs fail one after another once the disk is full, until somebody frees up room.
    case DISK_LOW_EVENT:
      return 'attention';
    case 'repo.target_fixed':
      return 'success';
    // One the Master no longer looks at (`retired`) says nothing of the room on it.
    case DISK_OK_EVENT:
      return event.data.retired === true ? 'neutral' : 'success';
    case TARGET_CI_EVENT:
      // Red CI on the target branch is worth a look; passed, it is good news, as after a fix.
      return event.data.state === 'failed'
        ? 'attention'
        : event.data.state === 'passed'
          ? 'success'
          : 'neutral';
    case TARGET_REPAIR_FILED_EVENT:
      // Nothing moves on the repo until somebody accepts one not accepted at once.
      return event.data.auto === false ? 'attention' : 'neutral';
    case 'config.reloaded':
      return (num(event.data.errors) ?? 0) > 0 ? 'attention' : 'neutral';
    case 'agent.trialed':
      // A human asked for it and saw how it went; a failure tells of an agent not usable now.
      return event.data.ok === false ? 'attention' : 'neutral';
    case 'api.login_failed':
      // Somebody else may be trying tokens: worth a look from the first, red from as many in a
      // row as are notified.
      return (loginFailures(event) ?? 0) >= LOGIN_FAILURE_NOTIFY_AFTER ? 'danger' : 'attention';
    case 'github.diverged_run':
      // A Run took the merge over; the github.diverged recorded with it is the one to look at.
      return 'neutral';
    case 'master.slept':
      // A machine put to sleep each night sleeps each night; how much of the time it slept is
      // what to look at, not each sleep.
      return 'neutral';
    default:
      return 'neutral';
  }
}

/**
 * The output the Events page shows folded under the event's text, trimmed: its `detail`, or the
 * end of the output of the command that broke a repo's target branch (`repo.target_broken`'s
 * `outputTail`); '' when there is none. Broken by the CI, the output is kept folded even with the
 * failed checks listed and linked above it (`globalEventChecks`): under their lines it has the end
 * of their logs.
 */
export function globalEventDetail(event: GlobalEvent): string {
  const detail = str(event.data.detail)?.trim();
  if (detail) return detail;
  if (event.type === 'repo.target_broken') return str(event.data.outputTail)?.trim() ?? '';
  return '';
}

/**
 * The failed CI checks the Events page lists under an event's text, each linked to where to see
 * it on the code host when it can be (`checkLinks`): those that broke a repo's target branch
 * (`repo.target_broken` and `repo.target_repair_filed` of phase ci, as recorded since the checks
 * were kept) and those the latest read of its CI found failed (`repo.target_ci`). null for none.
 */
export function globalEventChecks(event: GlobalEvent): CheckLink[] | null {
  let checks: readonly TargetCiCheck[] = [];
  if (event.type === TARGET_CI_EVENT) {
    checks = targetCiData(event.data)?.failed ?? [];
  } else if (
    (event.type === 'repo.target_broken' || event.type === TARGET_REPAIR_FILED_EVENT) &&
    event.data.phase === 'ci'
  ) {
    checks = targetCiDetailsData(event.data).checks ?? [];
  }
  return checks.length > 0 ? checkLinks(checks) : null;
}

/** A link from an event to where to see more about it. */
export interface EventLink {
  href: string;
  label: string;
}

/**
 * Where to see more about the event: an iteration on its own page; scouts, the issues they propose
 * and the local proposals on the Issues page (a failed one with every reason, one waiting to be
 * redone with when); a divergence handed to a Run, and an accepted, redone or restarted local
 * proposal, on that Run's page; an agent's outage on the Agents page, with its latest error, and
 * its trial, where it can be tried again; a repo's target branch broken or fixed, its CI on the
 * code host changed, or a removed repo taken out of its related repos, on the Repos page, which
 * says how it stands now; the requirement to fix
 * it filed or closed on the
 * Issues page, at the proposal for a local one.
 */
export function globalEventLink(event: GlobalEvent): EventLink | null {
  const iterationId = str(event.data.iterationId);
  if (event.type.startsWith('iteration.') && iterationId) {
    return {
      href: href.iteration(iterationId),
      label: t({ zh: '查看迭代', en: 'See the iteration' }),
    };
  }
  const runId = str(event.data.runId);
  const toRun =
    event.type === 'github.diverged' ||
    event.type === 'github.diverged_run' ||
    event.type === 'proposal.accepted' ||
    event.type === 'proposal.auto_accepted' ||
    event.type === 'proposal.redone' ||
    event.type === 'proposal.restarted';
  if (toRun && runId) {
    return { href: href.run(runId), label: t({ zh: '查看 Run', en: 'See the Run' }) };
  }
  if (
    event.type === 'agent.unreachable' ||
    event.type === 'agent.reachable' ||
    event.type === 'agent.quota_exhausted' ||
    event.type === 'agent.quota_restored' ||
    event.type === 'agent.trialed' ||
    event.type === 'agents.changed'
  ) {
    return { href: href.agents, label: t({ zh: '查看 Agent', en: 'See the agents' }) };
  }
  if (
    event.type === 'repo.target_broken' ||
    event.type === 'repo.target_fixed' ||
    event.type === TARGET_CI_EVENT ||
    event.type === RELATED_REMOVED_EVENT
  ) {
    return { href: href.repos, label: t({ zh: '查看仓库', en: 'See the repos' }) };
  }
  const proposalId = str(event.data.proposalId);
  if (
    (event.type === TARGET_REPAIR_FILED_EVENT || event.type === TARGET_REPAIR_CLOSED_EVENT) &&
    proposalId
  ) {
    return {
      href: href.proposal(proposalId),
      label: t({ zh: '查看提案', en: 'See the proposal' }),
    };
  }
  if (
    event.type.startsWith('scout.') ||
    event.type.startsWith('proposal.') ||
    event.type.startsWith('iteration.') ||
    event.type === 'issue.auto_accepted' ||
    event.type === TARGET_REPAIR_FILED_EVENT ||
    event.type === TARGET_REPAIR_CLOSED_EVENT
  ) {
    return { href: href.issues, label: t({ zh: '查看需求', en: 'See issues' }) };
  }
  return null;
}

/** Global events loaded so far, newest first, and whether the oldest one is among them. */
export interface EventPages {
  events: EventRow[];
  /** No older event is left to load. */
  complete: boolean;
}

/** Newest first, each id once. */
function merged(a: EventRow[], b: EventRow[]): EventRow[] {
  const byId = new Map<number, EventRow>();
  for (const e of [...a, ...b]) byId.set(e.id, e);
  return [...byId.values()].sort((x, y) => y.id - x.id);
}

/**
 * The newest page (re)loaded: merged into what is loaded. When so many events came meanwhile
 * that a full page no longer reaches what is loaded, the events between are unknown, so it
 * starts over from that page rather than show a gap.
 */
export function withLatest(
  pages: EventPages | null,
  latest: EventRow[],
  pageSize: number,
): EventPages {
  const full = latest.length >= pageSize;
  const newestLoaded = pages?.events[0]?.id;
  const oldestLatest = latest.at(-1)?.id;
  if (
    !pages ||
    newestLoaded === undefined ||
    (full && oldestLatest !== undefined && oldestLatest > newestLoaded)
  ) {
    return { events: latest, complete: !full };
  }
  return { events: merged(pages.events, latest), complete: pages.complete || !full };
}

/**
 * An older page, asked for with `before`, arrived. Dropped when what is loaded changed meanwhile
 * (started over), since it would no longer join on.
 */
export function withOlder(
  pages: EventPages,
  before: number,
  older: EventRow[],
  pageSize: number,
): EventPages {
  if (pages.events.at(-1)?.id !== before) return pages;
  return { events: merged(pages.events, older), complete: older.length < pageSize };
}
