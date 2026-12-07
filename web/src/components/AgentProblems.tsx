import { useEffect } from 'react';
import { t } from '../../../src/i18n.js';
import {
  type AgentProblem,
  agentProblems,
  agentProblemsHint,
  agentProblemsNeedConfig,
  agentProblemsOutdatedBy,
  agentProblemsTitle,
  agentProblemText,
} from '../lib/agent-readiness.js';
import { CLI_CHECK_POLL_MS, clisChecking } from '../lib/agents.js';
import { api } from '../lib/api.js';
import { useReloadOn, useResource } from '../lib/hooks.js';
import { href } from '../lib/router.js';
import { Badge, ErrorBox } from './ui.js';

// What keeps agents from running (`agentProblems`): the panel at the top of the home page, and
// the guide's check. Each loads the configuration itself, so that a page opened after a CLI was
// installed and checked again on the Agent page (which records no event) shows it as it is now.

function useAgentProblems(): { problems: AgentProblem[] | undefined; error: string | undefined } {
  const config = useResource(() => api.config(), 'config');
  useReloadOn(config.reload, agentProblemsOutdatedBy, 500);
  // The Master checks the CLIs in the background (at start, after a reload): ask again until it
  // is done, as the Agent page does.
  const clis = config.data?.clis;
  const reload = config.reload;
  useEffect(() => {
    if (!clis || !clisChecking(clis)) return;
    const timer = setTimeout(reload, CLI_CHECK_POLL_MS);
    return () => clearTimeout(timer);
  }, [clis, reload]);
  return { problems: config.data && agentProblems(config.data), error: config.error };
}

/** The panel at the top of the home page; nothing when no problem is in the way. */
export function AgentProblemsPanel() {
  const { problems } = useAgentProblems();
  if (!problems || problems.length === 0) return null;
  return (
    <section className="panel panel-danger agent-problems" aria-live="polite">
      <h2>{agentProblemsTitle(problems)}</h2>
      <AgentProblemList problems={problems} />
    </section>
  );
}

/** The guide's check 「有能用的 Agent」: passed, or the problems as the home page tells them. */
export function AgentReadyCheck() {
  const { problems, error } = useAgentProblems();
  const label = t({ zh: '有能用的 Agent', en: 'A usable agent' });
  if (!problems) {
    return error ? (
      <ErrorBox>{error}</ErrorBox>
    ) : (
      <p className="guide-check">
        <Badge tone="muted">{t({ zh: '检查中…', en: 'Checking…' })}</Badge>
        <strong>{label}</strong>
      </p>
    );
  }
  if (problems.length === 0) {
    return (
      <p className="guide-check">
        <Badge tone="success">{t({ zh: '通过', en: 'Passed' })}</Badge>
        <strong>{label}</strong>
        {t({
          zh: '：有能用的 Agent，模板都已加载、每个阶段都有能用的 Agent，侦察用的 Agent 也能用。',
          en: ': there are agents that can run, every template loaded with an agent able to do each of its stages, and the scouts can run.',
        })}
      </p>
    );
  }
  return (
    <div className="guide-check-failed">
      <p className="guide-check">
        <Badge tone="danger">{t({ zh: '没通过', en: 'Failed' })}</Badge>
        <strong>{label}</strong>
        {t({ zh: '：', en: ': ' })}
        {agentProblemsTitle(problems)}
      </p>
      <AgentProblemList problems={problems} />
    </div>
  );
}

/** The problems one by one, then where to fix them. */
function AgentProblemList({ problems }: { problems: AgentProblem[] }) {
  return (
    <>
      <ul className="agent-problem-list">
        {problems.map((problem) => {
          const { text, details } = agentProblemText(problem);
          return (
            <li key={text}>
              {text}
              {details.length > 0 && (
                <ul>
                  {details.map((d) => (
                    <li key={d}>{d}</li>
                  ))}
                </ul>
              )}
            </li>
          );
        })}
      </ul>
      <p className="agent-problem-links">
        <a href={href.agents}>{t({ zh: '去 Agent 页', en: 'Go to the Agent page' })}</a>
        {agentProblemsNeedConfig(problems) && (
          <a href={href.config}>{t({ zh: '去配置页', en: 'Go to the Config page' })}</a>
        )}
      </p>
      <p className="hint">{agentProblemsHint()}</p>
    </>
  );
}
