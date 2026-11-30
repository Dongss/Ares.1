import { Fragment, type ReactNode } from 'react';
import { runsNoCommands } from '../../../src/config/flow.js';
import { t } from '../../../src/i18n.js';
import {
  type AgentConfigState,
  assessInDoubt,
  candidatesRuleText,
  FLOW_STATUS,
  type FlowProgress,
  type FlowStage,
  type FlowStageAgent,
  planningText,
  reworkText,
  serveText,
  tierCostText,
} from '../lib/flow.js';
import { Badge } from './ui.js';

/**
 * The stages of a workflow in order. With `progress`, each stage also shows its status
 * and rounds; stages that have started can be clicked (`onSelect`).
 */
export function FlowChart(props: {
  stages: FlowStage[];
  progress?: Record<string, FlowProgress>;
  onSelect?: (stage: FlowStage, progress: FlowProgress) => void;
}) {
  return (
    <ol className="flow" aria-label={t({ zh: '流程', en: 'Flow' })}>
      {props.stages.map((stage, i) => {
        const progress = props.progress?.[stage.id];
        const select = props.onSelect;
        const body = <FlowStageBody stage={stage} progress={progress} />;
        const className = `flow-stage flow-${progress?.status ?? 'plain'}`;
        return (
          <Fragment key={stage.id}>
            {i > 0 && <li className="flow-arrow" aria-hidden="true" />}
            <li className={className}>
              {select && progress?.latestStageRunId ? (
                <button
                  type="button"
                  className="flow-stage-body"
                  title={t({
                    zh: '查看这个阶段的执行记录',
                    en: 'See what ran in this stage',
                  })}
                  onClick={() => select(stage, progress)}
                >
                  {body}
                </button>
              ) : (
                <div className="flow-stage-body">{body}</div>
              )}
            </li>
          </Fragment>
        );
      })}
    </ol>
  );
}

function FlowStageBody({ stage, progress }: { stage: FlowStage; progress?: FlowProgress }) {
  const status = progress && FLOW_STATUS[progress.status];
  const planning = planningText(stage.planning);
  const serve = serveText(stage);
  return (
    <>
      <span className="flow-head">
        <span className="flow-name">{stage.name}</span>
        {status && <Badge tone={status.tone}>{status.label}</Badge>}
        {progress && progress.rounds > 0 && (
          <span className="flow-rounds">
            {t({
              zh: `已跑 ${progress.rounds} 轮`,
              en: `${progress.rounds} ${progress.rounds === 1 ? 'round' : 'rounds'}`,
            })}
          </span>
        )}
      </span>
      {stage.kind === 'review' && (
        <Line label={kindLabel()}>{t({ zh: '评审', en: 'Review' })}</Line>
      )}
      {stage.kind === 'acceptance' && (
        <Line label={kindLabel()}>
          {t({ zh: '验收', en: 'Acceptance' })}
          <span className="flow-sub">
            {stage.serve
              ? t({
                  zh: '对着跑起来的服务逐条核对验收标准，附上证据，不改代码',
                  en: 'Checks the acceptance criteria one by one against the running service, with evidence, without changing code',
                })
              : t({
                  zh: '运行项目自己的命令逐条核对验收标准，附上证据，不改代码',
                  en: "Checks the acceptance criteria one by one with the project's own commands, with evidence, without changing code",
                })}
          </span>
        </Line>
      )}
      {stage.kind === 'assess' && (
        <Line label={kindLabel()}>
          {t({ zh: '需求评估', en: 'Requirement assessment' })}
          <span className="flow-sub">
            {t({
              zh: '只读：需求合理就开工，有疑问先和人讨论',
              en: 'Read-only: starts when the requirement makes sense, discusses with a human when in doubt',
            })}
          </span>
        </Line>
      )}
      {stage.kind === 'merge' && (
        <Line label={kindLabel()}>
          {t({ zh: '合并到目标分支', en: 'Merge into the target branch' })}
        </Line>
      )}
      {stage.kind === 'command' && (
        <Line label={kindLabel()}>
          {t({ zh: '命令', en: 'Command' })}
          <span className="flow-sub">
            {t({
              zh: 'Master 运行下面的命令，不调用 Agent',
              en: 'The Master runs the commands below, without an agent',
            })}
          </span>
        </Line>
      )}
      {stage.kind === 'placeholder' && (
        <Line label={kindLabel()}>
          {t({ zh: '占位', en: 'Placeholder' })}
          <span className="flow-sub">
            {t({
              zh: '暂未实现，执行到这一步直接通过',
              en: 'Not implemented yet; passes right away',
            })}
          </span>
        </Line>
      )}
      {stage.byDifficulty ? (
        <Candidates agents={stage.agents} />
      ) : (
        stage.agents.map((agent) => (
          <Line key={agent.id} label="Agent">
            {agent.id}
            <span className="flow-sub">{agentModelText(agent)}</span>
          </Line>
        ))
      )}
      {serve && <Line label={t({ zh: '服务', en: 'Service' })}>{serve}</Line>}
      {!runsNoCommands(stage.kind) && (
        <Line label={t({ zh: '检查', en: 'Checks' })}>
          {stage.commands === null ? (
            <span className="flow-sub">
              {t({ zh: '仓库默认的检查命令', en: "The repo's default verify commands" })}
            </span>
          ) : stage.commands.length === 0 ? (
            <span className="flow-sub">{t({ zh: '无', en: 'None' })}</span>
          ) : (
            stage.commands.map((c) => (
              <code key={c} className="flow-command">
                {c}
              </code>
            ))
          )}
          {stage.commandsFromRepo && stage.commands !== null && stage.commands.length > 0 && (
            <span className="flow-sub">{t({ zh: '仓库默认', en: 'repo default' })}</span>
          )}
          {/* null: the repo default, which may have commands */}
          {stage.kind === 'merge' && stage.commands?.length !== 0 && (
            <span className="flow-sub">
              {t({
                zh: '目标分支有新提交时运行',
                en: 'Run when the target branch has new commits',
              })}
            </span>
          )}
          {stage.kind === 'command' && stage.commands?.length === 0 && (
            <span className="flow-sub">
              {t({ zh: '没有要运行的命令，直接通过', en: 'Nothing to run, so it passes' })}
            </span>
          )}
        </Line>
      )}
      {planning && <Line label={t({ zh: '拆分', en: 'Steps' })}>{planning}</Line>}
      {stage.kind === 'agent' && (
        <Line label={failLabel()}>{reworkText(stage.maxRetries, stage.onExhausted)}</Line>
      )}
      {stage.kind === 'assess' && (
        <Line label={t({ zh: '有疑问', en: 'In doubt' })}>
          {assessInDoubt(stage.replyTimeoutHours)}
        </Line>
      )}
      {stage.onFail && <Line label={failLabel()}>{backTo(stage.onFail.name)}</Line>}
      {stage.kind === 'merge' && (
        <Line label={t({ zh: '冲突', en: 'Conflicts' })}>
          {stage.onConflict
            ? t({
                zh: `回到「${stage.onConflict.name}」，由 Agent 解决`,
                en: `Back to "${stage.onConflict.name}", where the agent resolves them`,
              })
            : t({
                zh: '没有 Agent 能解决：结束 Run，标为失败',
                en: 'No agent can resolve them: the Run ends as failed',
              })}
        </Line>
      )}
      {stage.gate && (
        <Line label={t({ zh: '审批', en: 'Approval' })} tone="attention">
          {stage.kind === 'merge'
            ? t({ zh: '合并前人工审批', en: 'A human approves before merging' })
            : stage.kind === 'command'
              ? t({ zh: '命令通过后人工审批', en: 'A human approves once the commands pass' })
              : stage.kind === 'acceptance'
                ? t({ zh: '验收通过后人工审批', en: 'A human approves once it is accepted' })
                : t({ zh: '完成后人工审批', en: 'A human approves when done' })}
        </Line>
      )}
      {stage.onReject && (
        <Line label={t({ zh: '驳回', en: 'Rejected' })}>{backTo(stage.onReject.name)}</Line>
      )}
    </>
  );
}

function kindLabel(): string {
  return t({ zh: '类型', en: 'Type' });
}

function failLabel(): string {
  return t({ zh: '不通过', en: 'Fails' });
}

function backTo(stage: string): string {
  return t({ zh: `回到「${stage}」`, en: `Back to "${stage}"` });
}

/**
 * The candidates of a stage with `agent_candidates`, in the template's order, each with its model,
 * effort, tier and cost, and how a round picks one of them. Spans only: the stage body may be a
 * button, which holds no lists.
 */
function Candidates({ agents }: { agents: FlowStageAgent[] }) {
  return (
    <span className="flow-line flow-line-block">
      <span className="flow-label">{t({ zh: '候选 Agent', en: 'Agent candidates' })}</span>
      <span className="flow-candidates">
        {agents.map((agent) => {
          const levels = tierCostText(agent);
          return (
            <span key={agent.id} className="flow-candidate">
              <span>{agent.id}</span>
              <span className="flow-sub">{agentModelText(agent)}</span>
              {levels && <span className="flow-sub">{levels}</span>}
            </span>
          );
        })}
      </span>
      <span className="flow-sub">{candidatesRuleText()}</span>
    </span>
  );
}

/** 「opus · xhigh」, or why the agent's configuration is not known. */
function agentModelText(agent: FlowStageAgent): string {
  if (agent.config !== 'ok') return agentConfigText(agent.config);
  return `${agent.model ?? t({ zh: '默认模型', en: 'default model' })} · ${
    agent.effort ?? t({ zh: '默认 effort', en: 'default effort' })
  }`;
}

function agentConfigText(state: Exclude<AgentConfigState, 'ok'>): string {
  switch (state) {
    case 'missing':
      return t({ zh: 'Agent 不存在或未启用', en: 'The agent does not exist or is disabled' });
    case 'loading':
      return '…';
    case 'error':
      return t({ zh: '配置加载失败', en: 'Could not load the configuration' });
  }
}

function Line(props: { label: string; tone?: 'attention'; children: ReactNode }) {
  return (
    <span className={`flow-line ${props.tone ? `flow-line-${props.tone}` : ''}`}>
      <span className="flow-label">{props.label}</span>
      <span className="flow-value">{props.children}</span>
    </span>
  );
}
