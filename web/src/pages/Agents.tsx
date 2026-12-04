import { useEffect } from 'react';
import type { CliInfo } from '../../../src/api/types.js';
import { t } from '../../../src/i18n.js';
import { Badge, Empty, ErrorBox } from '../components/ui.js';
import {
  type AgentPageRow,
  agentCliMissing,
  agentPageRow,
  agentStatus,
  agentTotals,
  cliCheckRow,
  clisCheckedAt,
  clisChecking,
  isAgentPageEvent,
} from '../lib/agents.js';
import { api } from '../lib/api.js';
import { formatTime } from '../lib/format.js';
import { useAction, useReloadOn, useResource } from '../lib/hooks.js';
import { href } from '../lib/router.js';

/** How often the page asks again while the Master checks the CLIs. */
const CLI_CHECK_POLL_MS = 1000;

/** Every agent with its executions, outcomes, cost and latest error. */
export function AgentsPage() {
  const agents = useResource(() => api.agents(), 'agents');
  useReloadOn(agents.reload, isAgentPageEvent, 500);
  const config = useResource(() => api.config(), 'config');
  useReloadOn(config.reload, (e) => e.type === 'config.reloaded', 500);
  const clis = config.data?.clis;
  const rows = agents.data?.map(agentPageRow) ?? [];

  // The Master checks in the background (at start, after a reload): ask again until it is done.
  const reloadConfig = config.reload;
  useEffect(() => {
    if (!clis || !clisChecking(clis)) return;
    const timer = setTimeout(reloadConfig, CLI_CHECK_POLL_MS);
    return () => clearTimeout(timer);
  }, [clis, reloadConfig]);

  return (
    <div className="agents-page">
      <h1>Agent</h1>
      <CliSection clis={clis} error={config.error} reload={reloadConfig} />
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
      <ErrorBox>{agents.error}</ErrorBox>
      {!agents.data ? (
        !agents.error && <Empty>{t({ zh: '加载中…', en: 'Loading…' })}</Empty>
      ) : rows.length === 0 ? (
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
          <AgentTable rows={rows} totals={agentTotals(agents.data)} clis={clis ?? []} />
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
  reload: () => void;
}) {
  const { clis, error, reload } = props;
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
            await action.run(() => api.refreshClis());
            reload();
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

function AgentTable(props: {
  rows: AgentPageRow[];
  totals: ReturnType<typeof agentTotals>;
  clis: readonly CliInfo[];
}) {
  const { rows, totals, clis } = props;
  const dash = <span className="muted">—</span>;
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
        {rows.map((row) => {
          const status = agentStatus(row.state);
          const cliMissing = agentCliMissing(row.cli, clis);
          return (
            <tr key={row.id} className={row.state === 'enabled' ? undefined : 'row-off'}>
              <td>
                <code>{row.id}</code>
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
