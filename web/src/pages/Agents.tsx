import { type FormEvent, Fragment, type ReactNode, useEffect, useRef, useState } from 'react';
import type { AgentSaved, AgentSummary, CliInfo } from '../../../src/api/types.js';
import { EFFORTS, effortInModelName } from '../../../src/config/effort.js';
import { AGENT_LEVELS, AGENT_PERMISSIONS } from '../../../src/config/flow.js';
import type { AgentEntry } from '../../../src/config/schema.js';
import { t } from '../../../src/i18n.js';
import { Badge, ConfirmButton, Empty, ErrorBox } from '../components/ui.js';
import {
  type AgentAction,
  type AgentForm,
  type AgentSavedNote,
  type AgentSaveFailure,
  agentFormFields,
  agentFormOf,
  agentFormProblems,
  agentFormShown,
  agentRequest,
  agentRowActions,
  agentSavedNote,
  agentSaveFailure,
  agentToggleRequest,
  cliChoiceNote,
  cliOptions,
  newAgentForm,
  newAgentRequest,
  pendingHint,
  unloadedEntryNote,
} from '../lib/agent-form.js';
import {
  type AgentTrialState,
  agentTrialable,
  agentTrialSummary,
  trialTimeLimit,
  withAgentTrial,
} from '../lib/agent-trial.js';
import {
  agentCliMissing,
  agentPageRow,
  agentStatus,
  agentTotals,
  CLI_CHECK_POLL_MS,
  cliCheckRow,
  clisCheckedAt,
  clisChecking,
  isAgentPageEvent,
  newerClis,
} from '../lib/agents.js';
import { api } from '../lib/api.js';
import { formatTime } from '../lib/format.js';
import { useAction, useReloadOn, useResource, useTick } from '../lib/hooks.js';
import { agentQuotaText } from '../lib/quota.js';
import { href } from '../lib/router.js';

/** The form open on the page: a new agent's, or an agent's in agents.yaml by id. */
type Editing = { kind: 'new' } | { kind: 'edit'; id: string };

/** What the last change did: saved (with what to know), or why it was refused. */
type Outcome =
  | ({ kind: 'saved' } & AgentSavedNote)
  | { kind: 'failed'; title: string; failure: AgentSaveFailure };

/** Every agent with its executions, outcomes, cost and latest error. */
export function AgentsPage() {
  const agents = useResource(() => api.agents(), 'agents');
  useReloadOn(agents.reload, isAgentPageEvent, 500);
  // An agent's 「额度用尽」 line goes once its quota is expected back, between events too.
  useTick(30_000, agents.data?.some((a) => a.quota !== null) ?? false);
  const config = useResource(() => api.config(), 'config');
  useReloadOn(config.reload, (e) => e.type === 'config.reloaded', 500);
  // What 「重新检查」 was answered with, shown until the configuration tells a later check.
  const [checked, setChecked] = useState<CliInfo[]>();
  const clis = newerClis(config.data?.clis, checked);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  // Each agent's trial apart: several agents can be tried at once.
  const [trials, setTrials] = useState<Record<string, AgentTrialState>>({});

  // The Master checks in the background (at start, after a reload): ask again until it is done.
  const reloadConfig = config.reload;
  useEffect(() => {
    if (!clis || !clisChecking(clis)) return;
    const timer = setTimeout(reloadConfig, CLI_CHECK_POLL_MS);
    return () => clearTimeout(timer);
  }, [clis, reloadConfig]);

  const entries = (agents.data ?? []).flatMap((a) => (a.entry ? [a.entry] : []));
  const editedEntry =
    editing?.kind === 'edit' ? entries.find((e) => e.id === editing.id) : undefined;
  // An agent deleted meanwhile (here or in agents.yaml) has no form left to edit.
  const formOpen = editing?.kind === 'new' || editedEntry !== undefined;

  const saved = (action: AgentAction, id: string, answer: AgentSaved) => {
    setOutcome({ kind: 'saved', ...agentSavedNote(action, id, answer) });
    agents.reload();
  };

  /** Disables, enables or deletes an agent by its row's button. */
  const act = async (action: AgentAction, id: string, call: () => Promise<AgentSaved>) => {
    setBusyId(id);
    setOutcome(null);
    try {
      saved(action, id, await call());
    } catch (err) {
      setOutcome({
        kind: 'failed',
        title: actionTitle(action, id),
        failure: agentSaveFailure(err, id),
      });
    } finally {
      setBusyId(null);
    }
  };

  /** Tries the agent once; answered once the trial is over, at most its timeout later. */
  const tryAgent = async (id: string) => {
    setTrials((all) => withAgentTrial(all, id, { status: 'running' }));
    let state: AgentTrialState;
    try {
      state = { status: 'done', result: await api.trialAgent(id) };
    } catch (err) {
      state = { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
    setTrials((all) => withAgentTrial(all, id, state));
  };

  const rowButtons = (agent: AgentSummary) => {
    const actions = agentRowActions(agent);
    const entry = agent.entry;
    const trialable = agentTrialable(agent);
    if (!entry || (!actions.edit && !actions.toggle && !actions.delete && !trialable)) return null;
    const busy = busyId !== null;
    const toggle = actions.toggle;
    const body = toggle ? agentToggleRequest(entry, toggle === 'enable') : null;
    const trying = trials[agent.id]?.status === 'running';
    return (
      <div className="agent-actions">
        {trialable && (
          <button
            type="button"
            disabled={trying || busyId === agent.id}
            onClick={() => tryAgent(agent.id)}
          >
            {trying ? t({ zh: '试跑中…', en: 'Trying…' }) : t({ zh: '试跑', en: 'Try it' })}
          </button>
        )}
        {actions.edit && (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setOutcome(null);
              setEditing({ kind: 'edit', id: agent.id });
            }}
          >
            {t({ zh: '修改', en: 'Edit' })}
          </button>
        )}
        {toggle && body && (
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              act(toggle === 'enable' ? 'enabled' : 'disabled', agent.id, () =>
                api.updateAgent(agent.id, body),
              )
            }
          >
            {busyId === agent.id
              ? t({ zh: '保存中…', en: 'Saving…' })
              : toggle === 'enable'
                ? t({ zh: '启用', en: 'Enable' })
                : t({ zh: '停用', en: 'Disable' })}
          </button>
        )}
        {actions.delete && (
          <ConfirmButton
            label={t({ zh: '删除', en: 'Delete' })}
            confirmLabel={t({ zh: `确认删除 ${agent.id}`, en: `Delete ${agent.id}` })}
            disabled={busy}
            onConfirm={() => {
              if (editing?.kind === 'edit' && editing.id === agent.id) setEditing(null);
              act('deleted', agent.id, () => api.deleteAgent(agent.id));
            }}
          />
        )}
      </div>
    );
  };

  return (
    <div className="agents-page">
      <h1>Agent</h1>
      <CliSection clis={clis} error={config.error} onChecked={setChecked} />
      <h2>{t({ zh: 'Agent 列表', en: 'Agents' })}</h2>
      <p className="hint">
        {t({
          zh: (
            <>
              agents.yaml 中的每个 Agent（含停用和无效的），以及已经不在配置中、但留有执行记录的
              Agent。数字统计全部历史记录；按时间范围、仓库和模型分开的花费见
              <a href={href.stats}>「统计」</a>页。费用未知的执行不算作 $0，显示为「+ 未知」。
            </>
          ),
          en: (
            <>
              Every agent in agents.yaml (disabled and invalid ones included), and agents no longer
              configured that left executions on record. The numbers cover the whole history; for
              spending by time range, repo and model see the <a href={href.stats}>Stats</a> page.
              Executions of unknown cost are not counted as $0 but shown as "+ unknown".
            </>
          ),
        })}
      </p>
      <p className="hint">
        {t({
          zh: (
            <>
              「试跑」在系统临时目录的一个空目录里让启用的 Agent
              回答一个极小的任务，看它现在能不能用：CLI
              装了没有、登录了没有、额度够不够、连不连得上。试跑会真的调用 Agent 的
              API，花几分钱，最多 {trialTimeLimit()}；它不受 daily_budget_usd 限制，花费计入
              <a href={href.stats}>「统计」</a>页的「试跑」。
            </>
          ),
          en: (
            <>
              <em>Try it</em> has an enabled agent answer a tiny task in an empty temporary
              directory, to tell whether it can be used now: whether its CLI is installed and logged
              in, has quota left and reaches its API. A trial really calls the agent's API and costs
              a few cents, taking at most {trialTimeLimit()}; no daily_budget_usd holds it back, and
              its cost counts under Trials on the <a href={href.stats}>Stats</a> page.
            </>
          ),
        })}
      </p>
      <div className="agents-toolbar">
        <button
          type="button"
          className="btn-primary"
          disabled={editing?.kind === 'new' || !agents.data}
          onClick={() => {
            setOutcome(null);
            setEditing({ kind: 'new' });
          }}
        >
          {t({ zh: '新增 Agent', en: 'Add an agent' })}
        </button>
      </div>
      {formOpen && editing && (
        <AgentFormPanel
          // A fresh form for each agent: its values start from the entry it edits.
          key={editing.kind === 'new' ? '+new' : editing.id}
          entry={editedEntry}
          ids={entries.map((e) => e.id)}
          clis={clis}
          onSaved={(action, id, answer) => {
            setEditing(null);
            saved(action, id, answer);
          }}
          onCancel={() => setEditing(null)}
        />
      )}
      {outcome && <OutcomeBox outcome={outcome} onClose={() => setOutcome(null)} />}
      <ErrorBox>{agents.error}</ErrorBox>
      {!agents.data ? (
        !agents.error && <Empty>{t({ zh: '加载中…', en: 'Loading…' })}</Empty>
      ) : agents.data.length === 0 ? (
        <Empty>
          {t({
            zh: (
              <>
                没有配置 Agent，也没有执行记录（<a href={href.config}>查看配置</a>）。
              </>
            ),
            en: (
              <>
                No agents configured and no executions on record (
                <a href={href.config}>see the configuration</a>).
              </>
            ),
          })}
        </Empty>
      ) : (
        <div className={agents.loading ? 'card table-wrap reloading' : 'card table-wrap'}>
          <AgentTable
            agents={agents.data}
            totals={agentTotals(agents.data)}
            clis={clis ?? []}
            buttons={rowButtons}
            trial={(agent) => {
              const state = trials[agent.id];
              return state ? (
                <TrialBox
                  id={agent.id}
                  state={state}
                  onClose={() => setTrials((all) => withAgentTrial(all, agent.id, undefined))}
                />
              ) : null;
            }}
          />
        </div>
      )}
      <div className="hint agents-notes">
        <p>
          {t({
            zh: '通过 / 返工 / 出错：每次执行的结论，比例只算有结论的执行。被停止（暂停、终止）或被 Master 重启中断的执行没有结论，单独注明。',
            en: 'Passed / rework / error: the outcome of each execution; the rates count only executions with an outcome. Executions that were stopped (paused, cancelled) or interrupted by a Master restart have none and are noted separately.',
          })}
        </p>
        <p>
          {t({
            zh: (
              <>
                最近一次错误：Run 中最近一次记录了错误的执行，不含被停止或中断的。侦察出错请在
                <a href={href.issues}>「需求」</a>页查看。
              </>
            ),
            en: (
              <>
                Latest error: the latest execution in a Run that recorded an error, not counting
                stopped or interrupted ones. For scout errors see the{' '}
                <a href={href.issues}>Issues</a> page.
              </>
            ),
          })}
        </p>
        <p>
          {t({
            zh: '冷却中：等 Agent 额度用尽后的冷却实现以后，再加上这一列。',
            en: 'Cooling down: this column comes once cooling down after an agent runs out of quota is implemented.',
          })}
        </p>
      </div>
    </div>
  );
}

/**
 * 「本机的 CLI」: whether each CLI the Master has an adapter for is on this machine, where and
 * which version, and a button to look again (after installing one, say).
 */
function CliSection(props: {
  clis: CliInfo[] | undefined;
  error: string | undefined;
  /** What checking again found, as the Master answered once the check ended. */
  onChecked: (clis: CliInfo[]) => void;
}) {
  const { clis, error, onChecked } = props;
  const action = useAction();
  const checkedAt = clis ? clisCheckedAt(clis) : null;
  const checking = action.busy || (clis !== undefined && clisChecking(clis));
  const dash = <span className="muted">—</span>;
  return (
    <section className="agents-clis">
      <h2>{t({ zh: '本机的 CLI', en: 'CLIs on this machine' })}</h2>
      <div className="issues-poll">
        <button
          type="button"
          disabled={checking}
          onClick={async () => {
            // The answer is the list as the check left it: no need to load the configuration.
            const found = await action.run(() => api.refreshClis());
            if (found) onChecked(found);
          }}
        >
          {checking
            ? t({ zh: '检查中…', en: 'Checking…' })
            : t({ zh: '重新检查', en: 'Check again' })}
        </button>
        {checkedAt && (
          <span className="muted" title={checkedAt}>
            {t({ zh: '上次检查 ', en: 'Last checked ' })}
            {formatTime(checkedAt)}
          </span>
        )}
      </div>
      <p className="hint">
        {t({
          zh: 'Master 在启动时、配置重新加载时找一遍每个 CLI 的可执行文件（config.yaml 的 bins，没写就用默认的名字，在 Master 的 PATH 里找），再运行它的 --version 读版本，不调用任何 Agent 的 API。',
          en: "At start and whenever the configuration reloads, the Master looks for each CLI's executable (config.yaml's bins, else the default name, looked for in the Master's PATH) and runs its --version; it calls no agent's API.",
        })}
      </p>
      <ErrorBox>{error ?? action.error}</ErrorBox>
      {!clis ? (
        !error && <Empty>{t({ zh: '加载中…', en: 'Loading…' })}</Empty>
      ) : clis.length === 0 ? (
        <Empty>{t({ zh: 'Master 没有说有哪些 CLI。', en: 'The Master told no CLIs.' })}</Empty>
      ) : (
        <div className="card table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>CLI</th>
                <th>{t({ zh: '状态', en: 'State' })}</th>
                <th>{t({ zh: '可执行文件', en: 'Executable' })}</th>
                <th>{t({ zh: '版本', en: 'Version' })}</th>
                <th>{t({ zh: '能以只读方式运行', en: 'Can run read-only' })}</th>
              </tr>
            </thead>
            <tbody>
              {clis.map(cliCheckRow).map((row) => (
                <tr key={row.cli}>
                  <td>
                    <code>{row.cli}</code>
                  </td>
                  <td>
                    <Badge tone={row.status.tone}>{row.status.label}</Badge>
                    {row.note && (
                      <div
                        className={
                          row.status.tone === 'danger' ? 'text-danger hint' : 'text-attention hint'
                        }
                      >
                        {row.note}
                      </div>
                    )}
                  </td>
                  <td>{row.where ? <code>{row.where}</code> : dash}</td>
                  <td>{row.version ?? dash}</td>
                  <td>{row.readOnly}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/** The columns of the agents' table, which an agent's trial row spans. */
const AGENT_TABLE_COLUMNS = 11;

function AgentTable(props: {
  /** A row each, in this order; each row is made from its agent, so the two never part. */
  agents: AgentSummary[];
  totals: ReturnType<typeof agentTotals>;
  clis: readonly CliInfo[];
  /** The buttons under an agent's id: try it, edit, disable or enable, delete. */
  buttons: (agent: AgentSummary) => ReactNode;
  /** The agent's trial under way or over, in a row of its own under the agent's; null for none. */
  trial: (agent: AgentSummary) => ReactNode;
}) {
  const { agents, totals, clis } = props;
  const dash = <span className="muted">—</span>;
  const now = new Date();
  return (
    <table className="table agents-table">
      <thead>
        <tr>
          <th>Agent</th>
          <th>CLI</th>
          <th>{t({ zh: '模型', en: 'Model' })}</th>
          <th>effort</th>
          <th>{t({ zh: '状态', en: 'State' })}</th>
          <th className="num">{t({ zh: '执行次数', en: 'Executions' })}</th>
          <th className="num">{t({ zh: '通过 / 返工 / 出错', en: 'Passed / rework / error' })}</th>
          <th className="num">{t({ zh: 'Run 执行费用', en: 'Run cost' })}</th>
          <th className="num">{t({ zh: '侦察费用', en: 'Scout cost' })}</th>
          <th className="num">{t({ zh: '合计', en: 'Total' })}</th>
          <th>{t({ zh: '最近一次错误', en: 'Latest error' })}</th>
        </tr>
      </thead>
      <tbody>
        {agents.map((agent) => {
          const row = agentPageRow(agent);
          const status = agentStatus(row.state);
          const cliMissing = agentCliMissing(row.cli, clis);
          const quota = agentQuotaText(agent.quota, now);
          const trial = props.trial(agent);
          const rowClass = [row.state === 'enabled' ? null : 'row-off', trial ? 'has-trial' : null]
            .filter(Boolean)
            .join(' ');
          return (
            <Fragment key={row.id}>
              <tr className={rowClass || undefined}>
                <td>
                  <code>{row.id}</code>
                  {props.buttons(agent)}
                </td>
                <td>{row.cli ?? dash}</td>
                <td>{row.model ?? dash}</td>
                <td>
                  {row.effort ??
                    (row.defaultEffort ? (
                      <span className="muted">{t({ zh: '默认', en: 'default' })}</span>
                    ) : (
                      dash
                    ))}
                </td>
                <td>
                  <Badge tone={status.tone}>{status.label}</Badge>
                  {cliMissing && <div className="text-danger hint">{cliMissing}</div>}
                  {quota && <div className="text-attention hint">{quota}</div>}
                  {row.reason && (
                    <div className={row.state === 'invalid' ? 'text-danger hint' : 'hint'}>
                      {row.reason}
                    </div>
                  )}
                  {row.warnings.map((w) => (
                    <div key={w} className="text-attention hint">
                      {w}
                    </div>
                  ))}
                </td>
                <td className="num">
                  {row.attempts}
                  {row.lastAt && (
                    <div className="hint" title={row.lastAt}>
                      {t({ zh: '最近使用 ', en: 'Last used ' })}
                      {formatTime(row.lastAt)}
                    </div>
                  )}
                </td>
                <td className="num">
                  {row.outcomes ?? dash}
                  {row.rates && <div className="hint">{row.rates}</div>}
                  {row.stopped && <div className="hint">{row.stopped}</div>}
                </td>
                <td className="num">{row.runCost ?? dash}</td>
                <td className="num">
                  {row.scoutCost ?? dash}
                  {row.scouts > 0 && <div className="hint">{scoutCount(row.scouts)}</div>}
                </td>
                <td className="num">{row.totalCost}</td>
                <td className="agents-error">
                  {row.lastError ? (
                    <>
                      <div className="hint">
                        <span title={row.lastError.at}>{formatTime(row.lastError.at)}</span> ·{' '}
                        <a href={href.run(row.lastError.runId)}>{row.lastError.runId}</a>
                      </div>
                      <div className="agents-error-text text-danger" title={row.lastError.message}>
                        {row.lastError.text}
                      </div>
                    </>
                  ) : (
                    dash
                  )}
                </td>
              </tr>
              {trial && (
                <tr className="agent-trial-row">
                  <td colSpan={AGENT_TABLE_COLUMNS}>{trial}</td>
                </tr>
              )}
            </Fragment>
          );
        })}
      </tbody>
      <tfoot>
        <tr>
          <th className="agents-total" colSpan={5}>
            {t({ zh: '合计', en: 'Total' })}
          </th>
          <td className="num agents-total">{totals.attempts}</td>
          <td className="agents-total" />
          <td className="num agents-total">{totals.runCost}</td>
          <td className="num agents-total">
            {totals.scoutCost}
            {totals.scouts > 0 && <div className="hint">{scoutCount(totals.scouts)}</div>}
          </td>
          <td className="num agents-total">{totals.totalCost}</td>
          <td className="agents-total" />
        </tr>
      </tfoot>
    </table>
  );
}

/** The number of scouts, e.g. "3 scouts". */
function scoutCount(n: number): string {
  return t({ zh: `${n} 次侦察`, en: n === 1 ? '1 scout' : `${n} scouts` });
}

/** The heading of a change that failed, e.g. "Disabling coder failed". */
function actionTitle(action: AgentAction, id: string): string {
  switch (action) {
    case 'created':
      return t({ zh: `新增 ${id} 没有成功`, en: `Adding ${id} failed` });
    case 'updated':
      return t({ zh: `保存 ${id} 没有成功`, en: `Saving ${id} failed` });
    case 'disabled':
      return t({ zh: `停用 ${id} 没有成功`, en: `Disabling ${id} failed` });
    case 'enabled':
      return t({ zh: `启用 ${id} 没有成功`, en: `Enabling ${id} failed` });
    case 'deleted':
      return t({ zh: `删除 ${id} 没有成功`, en: `Deleting ${id} failed` });
  }
}

/** Why saving or deleting failed: its sentence, then the problems or the uses one by one. */
function FailureText({ failure }: { failure: AgentSaveFailure }) {
  return (
    <>
      {failure.error}
      {failure.problems.length > 0 && (
        <ul>
          {failure.problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
    </>
  );
}

/**
 * An agent's trial, under its row: under way; over, with how it went and, when it failed, why and
 * what to do; or why it could not be asked for (a 409, a 404, the Master not reachable).
 */
function TrialBox(props: { id: string; state: AgentTrialState; onClose: () => void }) {
  const { id, state } = props;
  if (state.status === 'running') {
    return (
      <div className="agent-trial" role="status">
        <div className="agent-trial-head">
          <Badge tone="active">{t({ zh: '试跑中', en: 'Trying' })}</Badge>
          <span>
            {t({
              zh: `${id} 正在临时目录里回答一个极小的任务，最多 ${trialTimeLimit()}…`,
              en: `${id} is answering a tiny task in a temporary directory, for at most ${trialTimeLimit()}…`,
            })}
          </span>
        </div>
      </div>
    );
  }
  const close = (
    <button type="button" className="link" onClick={props.onClose}>
      {t({ zh: '关闭', en: 'Close' })}
    </button>
  );
  if (state.status === 'error') {
    return (
      <div className="error-box agent-trial" role="alert">
        <strong>{t({ zh: `没能试跑 ${id}`, en: `Could not try ${id}` })}</strong>
        <div>{state.error}</div>
        {close}
      </div>
    );
  }
  const summary = agentTrialSummary(state.result);
  const facts = [summary.duration, summary.cost, summary.model].filter((f) => f !== null);
  return (
    <div
      className={state.result.ok ? 'agent-trial agent-trial-ok' : 'agent-trial agent-trial-failed'}
      role="status"
    >
      <div className="agent-trial-head">
        <strong>{t({ zh: `试跑 ${id}`, en: `Trial of ${id}` })}</strong>
        <Badge tone={summary.status.tone}>{summary.status.label}</Badge>
        {summary.kind && <strong className="text-danger">{summary.kind.label}</strong>}
        <span className="muted">{facts.join(' · ')}</span>
      </div>
      <div>
        {summary.kind
          ? summary.kind.advice
          : t({ zh: '这个 Agent 现在能用。', en: 'The agent can be used now.' })}
      </div>
      {summary.message && <pre className="agent-trial-message">{summary.message}</pre>}
      {close}
    </div>
  );
}

/**
 * What the last change did, above the table: saved, with the templates and requirements sources
 * disabled with the agent and the warnings; or why a button's change was refused.
 */
function OutcomeBox({ outcome, onClose }: { outcome: Outcome; onClose: () => void }) {
  const close = (
    <button type="button" className="link agent-outcome-close" onClick={onClose}>
      {t({ zh: '知道了', en: 'Dismiss' })}
    </button>
  );
  if (outcome.kind === 'failed') {
    return (
      <div className="error-box agent-outcome" role="alert">
        <strong>{outcome.title}</strong>
        <div>
          <FailureText failure={outcome.failure} />
        </div>
        {close}
      </div>
    );
  }
  return (
    <div className="agent-outcome agent-outcome-saved" role="status">
      <div>{outcome.message}</div>
      {outcome.notice && <p className="text-attention">{outcome.notice}</p>}
      {outcome.warnings.length > 0 && (
        <ul className="text-attention">
          {outcome.warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}
      {close}
    </div>
  );
}

/** A box's label: the field's key in agents.yaml, and what it is for. */
function FieldLabel({ name, hint }: { name: string; hint?: ReactNode }) {
  return (
    <span>
      <code>{name}</code>
      {hint && <span className="hint"> {hint}</span>}
    </span>
  );
}

/**
 * The form that adds an agent to agents.yaml (`entry` undefined) or rewrites one: each box is
 * named after its key there, and the boxes are those of the CLI chosen. The Master saves the
 * entry once it loads, and puts it in use at once; what it refuses shows in the form.
 */
function AgentFormPanel(props: {
  entry: AgentEntry | undefined;
  /** The agents in agents.yaml, which a new one's id may not be. */
  ids: readonly string[];
  /** The CLIs the Master has an adapter for; undefined while they load. */
  clis: CliInfo[] | undefined;
  onSaved: (action: AgentAction, id: string, answer: AgentSaved) => void;
  onCancel: () => void;
}) {
  const { entry, clis } = props;
  const isNew = entry === undefined;
  const [initial] = useState<AgentForm>(() =>
    entry ? agentFormOf(entry) : newAgentForm(clis ?? []),
  );
  const [form, setForm] = useState(initial);
  // The boxes changed so far: a required one left blank is told only once changed.
  const [touched, setTouched] = useState<ReadonlySet<keyof AgentForm>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<AgentSaveFailure>();
  const box = useRef<HTMLFormElement>(null);
  const set = <K extends keyof AgentForm>(key: K, value: AgentForm[K]) => {
    setForm((f) => ({ ...f, [key]: value }));
    setTouched((all) => (all.has(key) ? all : new Set([...all, key])));
  };

  // Opened from a row far down the table, the form is above it: bring it into view.
  useEffect(() => {
    box.current?.scrollIntoView({ block: 'nearest' });
  }, []);

  // A new agent's form opened before the CLIs loaded: choose one once they have.
  useEffect(() => {
    if (!isNew || !clis) return;
    setForm((f) => (f.cli ? f : { ...f, cli: newAgentForm(clis).cli }));
  }, [isNew, clis]);

  const options = cliOptions(clis ?? [], initial.cli || undefined);
  const choice = cliChoiceNote(form.cli, clis ?? []);
  const fields = agentFormFields(form);
  const context = { isNew, ids: props.ids, clis };
  // Every problem keeps Save disabled; those of required boxes not changed yet are only named.
  const problems = agentFormProblems(form, context);
  const shown = agentFormShown(form, { ...context, touched });
  const pending = pendingHint(shown.pending);
  const unloadedNote = entry ? unloadedEntryNote(entry) : null;
  const id = isNew ? form.id.trim() : initial.id;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (problems.length > 0) return;
    setBusy(true);
    setFailure(undefined);
    let answer: AgentSaved | undefined;
    let failed: AgentSaveFailure | undefined;
    try {
      // `enabled` is not a box: as the entry has it now, should its row's switch have changed it
      // since the form opened.
      const enabled = entry ? agentFormOf(entry).enabled : form.enabled;
      answer = isNew
        ? await api.createAgent(newAgentRequest(form))
        : await api.updateAgent(id, agentRequest({ ...form, enabled }));
    } catch (err) {
      failed = agentSaveFailure(err, id);
    }
    setBusy(false);
    if (failed) setFailure(failed);
    else if (answer) props.onSaved(isNew ? 'created' : 'updated', id, answer);
  };

  return (
    <form className="agent-form" onSubmit={submit} ref={box}>
      <h3>
        {isNew ? (
          t({ zh: '新增 Agent', en: 'Add an agent' })
        ) : (
          <>
            {t({ zh: '修改 Agent ', en: 'Edit agent ' })}
            <code>{initial.id}</code>
          </>
        )}
      </h3>
      {unloadedNote && <p className="hint text-attention">{unloadedNote}</p>}
      <fieldset className="agent-fields" disabled={busy}>
        {isNew && (
          <label className="field">
            <FieldLabel
              name="id"
              hint={t({
                zh: '以小写字母开头，只能有小写字母、数字、- 和 _；保存后不能改',
                en: 'Starts with a lowercase letter; lowercase letters, digits, - and _ only. It cannot be changed once saved',
              })}
            />
            <input
              value={form.id}
              onChange={(e) => set('id', e.target.value)}
              placeholder="codex-coder"
              autoComplete="off"
              spellCheck={false}
              required
            />
          </label>
        )}
        <div className="source-row">
          <label className="field">
            <FieldLabel
              name="cli"
              hint={t({ zh: '用哪个 CLI 运行它', en: 'The CLI that runs it' })}
            />
            <select value={form.cli} onChange={(e) => set('cli', e.target.value)} required>
              {options.length === 0 && (
                <option value="">
                  {clis
                    ? t({ zh: 'Master 没有说有哪些 CLI', en: 'The Master told no CLIs' })
                    : t({ zh: '加载中…', en: 'Loading…' })}
                </option>
              )}
              {options.map((o) => (
                <option key={o.cli} value={o.cli}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <FieldLabel
              name="model"
              hint={
                effortInModelName(form.cli)
                  ? t({
                      zh: '这个 CLI 认得的模型名，effort 也写在里面',
                      en: 'A model name the CLI knows, with the effort in it',
                    })
                  : t({ zh: '这个 CLI 认得的模型名', en: 'A model name the CLI knows' })
              }
            />
            <input
              value={form.model}
              onChange={(e) => set('model', e.target.value)}
              autoComplete="off"
              spellCheck={false}
              required
            />
          </label>
        </div>
        {choice && (
          <div className="agent-cli-note">
            <Badge tone={choice.status.tone}>{choice.status.label}</Badge>{' '}
            <span className="hint">{choice.readOnly}</span>
            {choice.note && (
              <div
                className={
                  choice.status.tone === 'danger' ? 'text-danger hint' : 'text-attention hint'
                }
              >
                {choice.note}
              </div>
            )}
          </div>
        )}
        <div className="source-row">
          {fields.effort ? (
            <label className="field">
              <FieldLabel name="effort" hint={t({ zh: '推理强度', en: 'Reasoning effort' })} />
              <select
                value={form.effort}
                onChange={(e) => set('effort', e.target.value as AgentForm['effort'])}
              >
                <option value="">{t({ zh: 'CLI 的默认值', en: "The CLI's default" })}</option>
                {EFFORTS.map((v) => (
                  <option key={v} value={v}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <div className="field">
              <FieldLabel name="effort" />
              <p className="hint agent-field-note">{fields.effortNote}</p>
            </div>
          )}
          <label className="field">
            <FieldLabel
              name="tier"
              hint={t({
                zh: '能力档次，按难度挑 Agent 时用',
                en: 'Capability, by which stages pick an agent for a difficulty',
              })}
            />
            <select
              value={form.tier}
              onChange={(e) => set('tier', e.target.value as AgentForm['tier'])}
            >
              {AGENT_LEVELS.map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <FieldLabel name="cost" hint={t({ zh: '费用档次', en: 'How much it costs' })} />
            <select
              value={form.cost}
              onChange={(e) => set('cost', e.target.value as AgentForm['cost'])}
            >
              {AGENT_LEVELS.map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="source-row">
          <label className="field">
            <FieldLabel name="permission" />
            <select
              value={form.permission}
              onChange={(e) => set('permission', e.target.value as AgentForm['permission'])}
            >
              {AGENT_PERMISSIONS.map((v) => (
                <option key={v} value={v}>
                  {v === 'full'
                    ? t({ zh: 'full：可以执行命令', en: 'full: may run commands' })
                    : t({
                        zh: 'safe：只改文件，不执行命令',
                        en: 'safe: edits files only, no commands',
                      })}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <FieldLabel name="tags" hint={t({ zh: '用逗号分隔', en: 'Separated by commas' })} />
            <input
              value={form.tags}
              onChange={(e) => set('tags', e.target.value)}
              placeholder="coding, review"
              autoComplete="off"
            />
          </label>
          <label className="field">
            <FieldLabel
              name="timeout_minutes"
              hint={t({
                zh: '一次执行最多几分钟，阶段写了的优先',
                en: "Minutes an execution may take; a stage's own wins",
              })}
            />
            <input
              type="number"
              value={form.timeoutMinutes}
              onChange={(e) => set('timeoutMinutes', e.target.value)}
              min={0}
              step="any"
              placeholder={t({ zh: '不写', en: 'Not set' })}
            />
          </label>
        </div>
        {fields.permissionNotes.map((n) => (
          <p key={n} className="hint text-attention agent-field-note">
            {n}
          </p>
        ))}
        <fieldset className="source-group">
          <legend>
            <code>price</code>{' '}
            <span className="hint">
              {t({
                zh: '每百万 token 多少美元，CLI 不报费用时用它算；两项都填或都不填',
                en: 'USD per million tokens, used when the CLI does not report the cost; both or neither',
              })}
            </span>
          </legend>
          <div className="source-row">
            <label className="field">
              <FieldLabel name="input" />
              <input
                type="number"
                value={form.priceInput}
                onChange={(e) => set('priceInput', e.target.value)}
                min={0}
                step="any"
              />
            </label>
            <label className="field">
              <FieldLabel name="output" />
              <input
                type="number"
                value={form.priceOutput}
                onChange={(e) => set('priceOutput', e.target.value)}
                min={0}
                step="any"
              />
            </label>
          </div>
        </fieldset>
        <label className="field">
          <FieldLabel
            name="args"
            hint={t({
              zh: '加在 CLI 命令后面的参数，每行一个，原样传过去',
              en: "Arguments added to the CLI's command as they are, one a line",
            })}
          />
          <textarea
            value={form.args}
            onChange={(e) => set('args', e.target.value)}
            rows={3}
            spellCheck={false}
          />
        </label>
      </fieldset>
      <p className="hint">
        {t({
          zh: '保存后 Master 改写 agents.yaml 里这一项并马上生效，别的 Agent 和文件里的注释原样保留，和手改 agents.yaml 效果相同。和默认值一样的项不写进文件；这一项原来有、表单里空着的字段会删掉。',
          en: 'Saving has the Master rewrite this entry in agents.yaml and put it in use at once; the other agents and the comments in the file stay as they are, the same as editing agents.yaml by hand. Settings equal to the defaults are left out of the file, and fields the entry had that the form leaves empty are removed.',
        })}
      </p>
      {shown.problems.length > 0 && (
        <ul className="source-problems">
          {shown.problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      <ErrorBox>{failure && <FailureText failure={failure} />}</ErrorBox>
      <div className="form-actions">
        <button type="submit" className="btn-primary" disabled={busy || problems.length > 0}>
          {busy ? t({ zh: '保存中…', en: 'Saving…' }) : t({ zh: '保存', en: 'Save' })}
        </button>
        <button type="button" onClick={props.onCancel} disabled={busy}>
          {t({ zh: '取消', en: 'Cancel' })}
        </button>
        {pending && <span className="hint">{pending}</span>}
      </div>
    </form>
  );
}
