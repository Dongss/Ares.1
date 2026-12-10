import { type ChangeEvent, type FormEvent, type ReactNode, useId, useState } from 'react';
import type {
  ConfigView,
  DetectedCommands,
  DetectedEnvVars,
  DetectedImage,
  RepoDetection,
  RepoFile,
  RepoGitRemote,
  RepoTrial,
  RepoTrialInput,
  RepoView,
} from '../../../src/api/types.js';
import {
  changeRequestTerms,
  REPO_SERVE_DEFAULTS,
  REPO_SERVE_TIMEOUT_SECONDS,
  REPO_SOURCE_DEFAULTS,
  targetBranchMovedBy,
} from '../../../src/config/flow.js';
import { join, t } from '../../../src/i18n.js';
import type { Repo, RepoServe } from '../../../src/store/types.js';
import { ApiError, api } from '../lib/api.js';
import {
  adoptContainerSuggestion,
  type ContainerForm,
  containerClearWarning,
  containerEditLabel,
  containerFormBlank,
  containerFormChanged,
  containerFormInit,
  containerFormProblem,
  containerFormTitle,
  containerHint,
  containerImageLabel,
  containerNoSuggestionNote,
  containerPatch,
  containerSaveDisabled,
  containerSaveLabel,
  containerSaveTryLabel,
  containerSuggestionAdopted,
  containerSuggestionAdoptedNote,
  containerSuggestionLead,
  containerSummary,
  containerTrialRunningNote,
  containerTryDisabled,
  emptyContainerForm,
} from '../lib/container.js';
import { useAction, useReloadOn, useResource, useTick } from '../lib/hooks.js';
import {
  relatedChoices,
  relatedEditLabel,
  relatedFormChanged,
  relatedFormInit,
  relatedFormTitle,
  relatedHint,
  relatedNoChoices,
  relatedNone,
  relatedPatch,
  relatedRepos,
  relatedSaveLabel,
  relatedToggled,
} from '../lib/related.js';
import {
  adoptServeSuggestion,
  adoptSuggestionLabel,
  cardEnvNamesMissing,
  cardEnvReminder,
  detectionNote,
  type EnvForm,
  type EnvRejection,
  emptyServeForm,
  envAddNamedRow,
  envAddRow,
  envEditLabel,
  envEmptyValueNames,
  envFormChanged,
  envFormInit,
  envRejectionShown,
  envRemovedNames,
  envRemoveRow,
  envRequest,
  envRowProblems,
  envSetLabel,
  envSetRow,
  envSuggestionLabel,
  envSuggestions,
  envSuggestionsLead,
  missingProgramNote,
  newRepoInput,
  noServeNote,
  noServeSuggestionNote,
  pickedFilePath,
  pickedFileProblem,
  REPO_ORIGINS,
  type RepoOrigin,
  registerLabel,
  repoOriginHint,
  repoOriginLabel,
  repoPathLabel,
  type SecretFileForm,
  type ServeForm,
  type ServeSuggestion,
  secretFileContentProblem,
  secretFileDeletion,
  secretFilePathProblem,
  secretFileRegistered,
  secretFileRequest,
  serveFormBlank,
  serveFormProblems,
  serveHint,
  serveLabel,
  serveReadyPathHint,
  serveSuggestionAdopted,
  serveSummary,
  serveTimeoutHint,
  setupHint,
  setupLabel,
  type TrialRow,
  type TrialRowState,
  type TrialServiceView,
  targetBranchPlaceholder,
  trialEnvironmentProblem,
  trialHint,
  trialLabel,
  trialMentionsUnset,
  trialNothingNote,
  trialRowNote,
  trialRows,
  trialServiceLabel,
  trialServiceView,
  trialStatusBadge,
  trialSummary,
  trialUnsetHint,
  trialWhere,
  verifyHint,
  verifyLabel,
} from '../lib/repos.js';
import {
  fallbackAgentChoices,
  fallbackAgentRaised,
  giteaSectionMissing,
  giteaSectionNote,
  issuesRepoHint,
  MAX_RISKS,
  MAX_SIZES,
  type MaxRisk,
  maxRiskLabel,
  noScoutAgentNote,
  remoteOptionLabel,
  SOURCE_PLATFORMS,
  type SourceForm,
  type SourceSaveFailure,
  scoutAgentLabel,
  scoutAgentOptions,
  sourceCodeHost,
  sourceFormInit,
  sourceFormProblems,
  sourcePlatformFields,
  sourcePlatformHint,
  sourcePlatformLabel,
  sourceReadsRemotes,
  sourceRemotesNote,
  sourceRequest,
  sourceSaveFailure,
  sourceTemplateOptions,
  templateOptionLabel,
  watchCiNote,
  withScoutAgent,
} from '../lib/source.js';
import { Badge, Collapsible, ConfirmButton, ErrorBox, Pre } from './ui.js';

// The pieces of the Repos page that its cards and the wizard bringing a new project in share:
// registering a repo, its commands, its service, trying the commands, where its requirements
// come from, its runtime environment (the container image), and its environment variables and
// secret files.

/** A repo's commands, one `code` each; 「None」 without any. */
export function CommandList({ commands }: { commands: string[] }) {
  if (commands.length === 0) return <span className="muted">{t({ zh: '无', en: 'None' })}</span>;
  return (
    <span className="commands">
      {commands.map((c) => (
        <code key={c}>{c}</code>
      ))}
    </span>
  );
}

export function CommandsField(props: {
  label: string;
  hint: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="field">
      <span>
        {props.label}
        {t({ zh: '（每行一条）', en: ' (one per line)' })}
        <span className="hint"> {props.hint}</span>
      </span>
      <textarea
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
        rows={3}
        className="mono"
      />
    </label>
  );
}

/** The verify commands' box, then the setup commands'. */
export function CommandsFields(props: {
  verify: string;
  setup: string;
  onVerify: (value: string) => void;
  onSetup: (value: string) => void;
}) {
  return (
    <>
      <CommandsField
        label={verifyLabel()}
        hint={verifyHint()}
        value={props.verify}
        onChange={props.onVerify}
      />
      <CommandsField
        label={setupLabel()}
        hint={setupHint()}
        value={props.setup}
        onChange={props.onSetup}
      />
    </>
  );
}

/** A repo's saved service as its card shows it: the start command and its ready settings. */
export function ServeView({ serve }: { serve: RepoServe | null }) {
  if (!serve) return <span className="muted">{noServeNote()}</span>;
  return (
    <>
      <span className="commands">
        <code>{serve.command}</code>
      </span>
      <div className="hint">{serveSummary(serve)}</div>
    </>
  );
}

/**
 * The service boxes of the edit form: the start command, its ready path and timeout, what keeps
 * them from being saved, and a button that clears them (saved cleared, the repo has no service).
 * `suggestion`: what detecting from the project files suggested, once detected (null: nothing),
 * shown with a button that puts it in the boxes; detecting never fills them by itself.
 */
export function ServeFields(props: {
  value: ServeForm;
  onChange: (value: ServeForm) => void;
  disabled?: boolean;
  suggestion?: DetectedCommands['serve'];
}) {
  const { value, onChange, suggestion } = props;
  const set = <K extends keyof ServeForm>(key: K, v: ServeForm[K]) =>
    onChange({ ...value, [key]: v });
  const problems = serveFormProblems(value);
  return (
    <fieldset className="serve-fields" disabled={props.disabled}>
      <legend>{t({ zh: '服务', en: 'Service' })}</legend>
      {suggestion && (
        <ServeSuggestionBox
          suggestion={suggestion}
          adopted={serveSuggestionAdopted(value, suggestion)}
          onAdopt={() => onChange(adoptServeSuggestion(value, suggestion))}
        />
      )}
      {suggestion === null && <p className="hint">{noServeSuggestionNote()}</p>}
      <label className="field">
        <span>
          {serveLabel()}
          {t({ zh: '（可选）', en: ' (optional)' })}
          <span className="hint"> {serveHint()}</span>
        </span>
        <input
          className="mono"
          value={value.command}
          onChange={(e) => set('command', e.target.value)}
          placeholder="npm start"
        />
      </label>
      <div className="serve-row">
        <label className="field">
          <span>
            {t({ zh: '就绪路径', en: 'Ready path' })}
            <span className="hint"> {serveReadyPathHint()}</span>
          </span>
          <input
            className="mono"
            value={value.readyPath}
            onChange={(e) => set('readyPath', e.target.value)}
            placeholder={REPO_SERVE_DEFAULTS.readyPath}
          />
        </label>
        <label className="field">
          <span>
            {t({ zh: '就绪超时（秒）', en: 'Ready timeout (seconds)' })}
            <span className="hint"> {serveTimeoutHint()}</span>
          </span>
          <input
            type="number"
            value={value.readyTimeoutSeconds}
            onChange={(e) => set('readyTimeoutSeconds', e.target.value)}
            min={REPO_SERVE_TIMEOUT_SECONDS.min}
            max={REPO_SERVE_TIMEOUT_SECONDS.max}
            step={1}
            placeholder={String(REPO_SERVE_DEFAULTS.readyTimeoutSeconds)}
          />
        </label>
      </div>
      {problems.length > 0 && (
        <ul className="serve-problems">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      <div className="form-actions">
        <button
          type="button"
          onClick={() => onChange(emptyServeForm())}
          disabled={serveFormBlank(value)}
        >
          {t({ zh: '清空', en: 'Clear' })}
        </button>
        <span className="hint">
          {t({
            zh: '清空后保存，就去掉这个仓库的服务启动命令',
            en: "Clear and save to remove the repo's service start command",
          })}
        </span>
      </div>
    </fieldset>
  );
}

/**
 * The start command and ready path detecting suggested, why, and the button that puts them in
 * the boxes (not clickable while they hold them already).
 */
function ServeSuggestionBox(props: {
  suggestion: ServeSuggestion;
  adopted: boolean;
  onAdopt: () => void;
}) {
  const { suggestion } = props;
  return (
    <div className="serve-suggestion">
      <div className="serve-suggestion-head">
        <span>{t({ zh: '探测建议：', en: 'Suggested: ' })}</span>
        <code>{suggestion.command}</code>
        <span className="hint">
          {t({ zh: '就绪路径', en: 'ready path' })} <code>{suggestion.readyPath}</code>
        </span>
        <button type="button" onClick={props.onAdopt} disabled={props.adopted}>
          {adoptSuggestionLabel()}
        </button>
        {props.adopted && (
          <span className="hint">
            {t({ zh: '表单里已经是这条建议', en: 'The boxes hold it already' })}
          </span>
        )}
      </div>
      <p className="hint">{suggestion.basis}</p>
    </div>
  );
}

/**
 * The form that registers a repo (POST /api/repos): already on this machine, cloned or made new.
 * `commands`: it asks for the repo's commands too (the wizard asks for them in a step of their
 * own). `title`: the heading over it, none when omitted.
 */
export function RegisterForm(props: {
  className: string;
  title?: string;
  commands: boolean;
  onAdded: (repo: RepoView) => void;
}) {
  const [origin, setOrigin] = useState<RepoOrigin>('local');
  const [name, setName] = useState('');
  const [path, setPath] = useState('');
  const [url, setUrl] = useState('');
  const [targetBranch, setTargetBranch] = useState('');
  const [verify, setVerify] = useState('');
  const [setup, setSetup] = useState('');
  const action = useAction();
  const radios = useId();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const input = newRepoInput({ origin, name, path, url, targetBranch, verify, setup });
    const repo = await action.run(() => api.createRepo(input));
    if (repo) {
      setName('');
      setPath('');
      setUrl('');
      setTargetBranch('');
      setVerify('');
      setSetup('');
      props.onAdded(repo);
    }
  };
  return (
    <form className={props.className} onSubmit={submit}>
      {props.title && <h2>{props.title}</h2>}
      <fieldset className="field choice-group" disabled={action.busy}>
        <legend>{t({ zh: '仓库从哪来', en: 'Where the repo comes from' })}</legend>
        {REPO_ORIGINS.map((o) => (
          <label key={o} className="choice">
            <input
              type="radio"
              name={radios}
              value={o}
              checked={origin === o}
              onChange={() => setOrigin(o)}
            />
            {repoOriginLabel(o)}
          </label>
        ))}
        <p className="hint">{repoOriginHint(origin)}</p>
      </fieldset>
      {origin === 'clone' && (
        <label className="field">
          <span>{t({ zh: '远端地址', en: 'Remote address' })}</span>
          <input
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="git@github.com:me/my-repo.git"
            required
          />
        </label>
      )}
      <div className="form-row">
        <label className="field">
          <span>{t({ zh: '名称', en: 'Name' })}</span>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="ares1"
            required
          />
        </label>
        <label className="field">
          <span>{t({ zh: '目标分支（可选）', en: 'Target branch (optional)' })}</span>
          <input
            value={targetBranch}
            onChange={(e) => setTargetBranch(e.target.value)}
            placeholder={targetBranchPlaceholder(origin)}
          />
        </label>
      </div>
      <label className="field">
        <span>{repoPathLabel(origin)}</span>
        <input
          value={path}
          onChange={(e) => setPath(e.target.value)}
          placeholder="/Users/me/workspace/my-repo"
          required
        />
      </label>
      {props.commands && (
        <CommandsFields verify={verify} setup={setup} onVerify={setVerify} onSetup={setSetup} />
      )}
      <ErrorBox>{action.error}</ErrorBox>
      <div className="form-actions">
        <button type="submit" className="btn-primary" disabled={action.busy}>
          {registerLabel(origin, action.busy)}
        </button>
      </div>
    </form>
  );
}

/** What detecting the commands read, what became of the boxes, and why it suggests them. */
export function DetectionNote({ detection }: { detection: RepoDetection }) {
  return (
    <div className="hint">
      <p>{detectionNote(detection)}</p>
      <ul>
        {detection.basis.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </div>
  );
}

/** Says what the detect button reads: the files committed on the saved target branch. */
export function detectHint(branch: string): string {
  return t({
    zh: `看已保存的目标分支 ${branch} 上提交了的 package.json、pyproject.toml、manage.py、go.mod、Cargo.toml、Makefile 等文件，建议该填的准备命令、检查命令和服务启动命令`,
    en: `Suggests the setup and verify commands and the service start command from the package.json, pyproject.toml, manage.py, go.mod, Cargo.toml, Makefile and the like committed on the saved target branch ${branch}`,
  });
}

/**
 * The repo's latest trial, reloaded as it goes, and starting a new one. `trial`: null when it
 * has not been tried since the Master started, undefined while loading.
 */
export function useTrial(repoId: string) {
  const trial = useResource(() => api.repoTrial(repoId), `trial:${repoId}`);
  useReloadOn(
    trial.reload,
    () => false,
    200,
    (n) => n.type === 'repo.trial' && n.repoId === repoId,
  );
  const action = useAction();
  const running = trial.data?.status === 'running';
  const now = useTick(1000, running);
  /** `commands`: the commands to try instead of the saved ones (nothing is saved). */
  const start = async (commands?: RepoTrialInput) => {
    const started = await action.run(() => api.tryRepo(repoId, commands));
    if (started) trial.reload();
  };
  return {
    trial: trial.data,
    error: action.error ?? trial.error,
    busy: action.busy,
    running,
    now,
    start,
  };
}

/** The state of the repo's latest trial and of starting one (`useTrial`). */
export type TrialState = ReturnType<typeof useTrial>;

/**
 * The trial button and the repo's latest trial: each command's state and the service's, with the
 * end of the output of what failed. `trial`: the trial's state, which the caller holds
 * (`useTrial`) so that something else there can start a trial that shows here, such as the card's
 * runtime environment form trying, after saving or as it is. `commands`: the commands and service
 * of the edit form to try instead of the saved ones (nothing is saved); omitted on the card, which
 * tries the saved ones.
 */
export function TrialPanel(props: {
  repo: Repo;
  trial: TrialState;
  commands?: () => RepoTrialInput;
  disabled?: boolean;
}) {
  const { repo, trial } = props;
  const form = props.commands !== undefined;
  return (
    <div className="trial">
      <div className="detect-row">
        <button
          type="button"
          onClick={() => trial.start(props.commands?.())}
          disabled={trial.busy || trial.running || props.disabled}
        >
          {trialLabel(trial.running || trial.busy, form)}
        </button>
        <span className="hint">{trialHint(repo.targetBranch, form)}</span>
      </div>
      <ErrorBox>{trial.error}</ErrorBox>
      {trial.trial && <TrialResult trial={trial.trial} now={trial.now} />}
    </div>
  );
}

/**
 * A trial as it goes or went: where it runs (in containers of the repo's image or this machine's
 * shell), set apart under it what the environment kept from running (`trialEnvironmentProblem`),
 * then the setup commands, the service (started once they all passed and stopped once it
 * answered), then the verify commands. Without a start command there is no service row: most
 * repos need no service, and a row saying so on every trial is noise. When it
 * failed with output that speaks of something not set (`trialMentionsUnset`), a hint under it
 * says where the repo's variables and secret files are filled in: `unsetHint`, else the card.
 */
export function TrialResult({
  trial,
  now,
  unsetHint,
}: {
  trial: RepoTrial;
  now: number;
  unsetHint?: ReactNode;
}) {
  const badge = trialStatusBadge(trial.status);
  const rows = trialRows(trial);
  const service = trialServiceView(trial);
  const environment = trialEnvironmentProblem(trial);
  const commandRows = (kind: TrialRow['kind']) =>
    rows
      .filter((row) => row.kind === kind)
      .map((row, i) => (
        <li
          // biome-ignore lint/suspicious/noArrayIndexKey: the same command may be listed twice
          key={`${kind}-${i}`}
          className={trialRowClass(row.state)}
        >
          <TrialRowView row={row} />
        </li>
      ));
  return (
    <div className="trial-result">
      <div className="trial-head">
        <Badge tone={badge.tone}>{badge.label}</Badge>
        <span className="hint">{trialSummary(trial, now)}</span>
      </div>
      <p className="hint trial-where">{trialWhere(trial)}</p>
      {environment && <p className="trial-environment">{environment}</p>}
      <ErrorBox>{trial.error}</ErrorBox>
      {rows.length === 0 && service.state === 'none' ? (
        <p className="hint">{trialNothingNote()}</p>
      ) : (
        <ul className="checks">
          {commandRows('setup')}
          {service.state !== 'none' && (
            <li className={trialRowClass(service.row)}>
              <TrialServiceRow view={service} />
            </li>
          )}
          {commandRows('verify')}
        </ul>
      )}
      {trialMentionsUnset(trial) && (
        <p className="hint text-attention trial-unset">{unsetHint ?? trialUnsetHint('card')}</p>
      )}
      {trial.log && (
        <p className="hint">
          {t({ zh: '完整输出：', en: 'Full output: ' })}
          <code>{trial.log}</code>
        </p>
      )}
    </div>
  );
}

const TRIAL_ICONS: Record<TrialRowState, string> = {
  passed: '✓',
  failed: '✗',
  running: '…',
  waiting: '·',
  skipped: '–',
};

/** The classes of a trial's row in `state`: its color, and its icon's. */
function trialRowClass(state: TrialRowState): string {
  const check = state === 'failed' ? 'check-fail' : state === 'passed' ? 'check-pass' : '';
  return `trial-${state} ${check}`;
}

/**
 * The service's row: the start command and how it went; the end of its output opens under it
 * once it answered or was given up on.
 */
function TrialServiceRow({ view }: { view: TrialServiceView }) {
  const title = (
    <span>
      <span className="check-icon">{TRIAL_ICONS[view.row]}</span>
      {trialServiceLabel()} {view.command && <code>{view.command}</code>}{' '}
      <span className="muted">{view.note}</span>
    </span>
  );
  if (view.missingProgram) {
    return (
      <div className="trial-row">
        {title}
        <div className="hint text-attention">
          {missingProgramNote(view.missingProgram, view.container)}
        </div>
      </div>
    );
  }
  const failed = view.row === 'failed';
  if (view.outputTail === null || (!failed && view.outputTail === '')) {
    return <div className="trial-row">{title}</div>;
  }
  return (
    <Collapsible title={title}>
      <Pre>{view.outputTail || t({ zh: '（没有输出）', en: '(no output)' })}</Pre>
    </Collapsible>
  );
}

function TrialRowView({ row }: { row: TrialRow }) {
  const title = (
    <span>
      <span className="check-icon">{TRIAL_ICONS[row.state]}</span>
      {row.kind === 'setup' ? setupLabel() : verifyLabel()} <code>{row.command}</code>{' '}
      <span className="muted">{trialRowNote(row)}</span>
    </span>
  );
  const result = row.result;
  if (row.state !== 'failed' || !result) return <div className="trial-row">{title}</div>;
  if (result.missingProgram) {
    return (
      <div className="trial-row">
        {title}
        <div className="hint text-attention">
          {missingProgramNote(result.missingProgram, result.container)}
        </div>
      </div>
    );
  }
  return (
    <Collapsible title={title}>
      <Pre>{result.outputTail || t({ zh: '（没有输出）', en: '(no output)' })}</Pre>
    </Collapsible>
  );
}

/**
 * The form that sets where the repo's requirements come from: the Master rewrites the repo's
 * entry in config.yaml and reloads it. Each field is named after its key there; a local backlog
 * repo's `remote` is chosen among the remotes of its clone, which the form reads and checks the
 * name against before saving. `onSaved` gets the configuration the Master answers with, the
 * repo's new source in it. `cancelLabel`: the text of the button that leaves without saving;
 * `heading`: whether the form says what it is (false where the page around it says so already).
 * Gitea needs the gitea section of config.yaml, which the form reads (GET /api/gitea) while
 * Gitea is chosen, to say which Gitea it is or that the section is to be written first.
 */
export function SourceSettings(props: {
  repo: Repo;
  config: ConfigView;
  onSaved: (config: ConfigView) => void;
  onCancel: () => void;
  cancelLabel?: string;
  heading?: boolean;
}) {
  const { repo, config } = props;
  const [initial] = useState(() => sourceFormInit(config, repo.name));
  const [form, setForm] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<SourceSaveFailure>();
  const radios = useId();
  const remoteList = useId();
  const set = <K extends keyof SourceForm>(key: K, value: SourceForm[K]) =>
    setForm((f) => ({ ...f, [key]: value }));
  // The clone's remotes, which a local backlog repo's push may go to: read only while the form
  // asks for that remote (`sourceReadsRemotes`), again each time it comes to. Not read, nothing
  // is checked against them: the Master checks the remote on saving.
  const readsRemotes = sourceReadsRemotes(form);
  const remotes = useResource<RepoGitRemote[] | undefined>(
    () => (readsRemotes ? api.repoRemotes(repo.id) : Promise.resolve(undefined)),
    `remotes:${repo.id}:${readsRemotes}`,
  );
  const knownRemotes = remotes.error ? undefined : remotes.data;
  const remotesNote = sourceRemotesNote(knownRemotes, remotes.error !== undefined);
  // The gitea section of config.yaml, read only while Gitea is chosen, again each time it is.
  // Not read, the form says nothing of it: the Master refuses a Gitea without its address.
  const readsGitea = form.platform === 'gitea';
  const giteaStatus = useResource(
    () => (readsGitea ? api.gitea() : Promise.resolve(undefined)),
    `gitea-section:${readsGitea}`,
  );
  const gitea = giteaStatus.error ? undefined : giteaStatus.data;
  const giteaNote = readsGitea ? giteaSectionNote(gitea) : null;
  const giteaMissing = giteaSectionMissing(gitea);

  // What is set now stays offered even when it is no longer valid, so the form shows it.
  const templates = sourceTemplateOptions(config, repo.name, initial.template);
  const scoutAgents = scoutAgentOptions(config, initial.scoutAgent || undefined);
  // Those the entry names stay offered too, so that the form shows what is set.
  const fallbackOptions = scoutAgentOptions(config, initial.scoutFallbackAgents);
  const fallbackChoices = fallbackAgentChoices(fallbackOptions, form);
  const noScoutAgent = noScoutAgentNote(config);
  const problems = sourceFormProblems(
    form,
    scoutAgentOptions(config, [initial.scoutAgent, ...initial.scoutFallbackAgents]),
    knownRemotes,
    gitea,
  );
  const host = sourceCodeHost(form.platform);
  const fields = sourcePlatformFields(form.platform);
  const issuesRepo = issuesRepoHint(form.platform);
  const terms = changeRequestTerms(host ?? undefined);
  const watchCiHint = watchCiNote(form);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (problems.length > 0) return;
    setBusy(true);
    setFailure(undefined);
    let failed: SourceSaveFailure | undefined;
    let saved: ConfigView | undefined;
    try {
      saved = await api.setRepoSource(repo.id, sourceRequest(form));
    } catch (err) {
      failed = sourceSaveFailure(err);
    }
    setBusy(false);
    if (failed) setFailure(failed);
    else if (saved) props.onSaved(saved);
  };

  return (
    <form className="source-form" onSubmit={submit}>
      {props.heading !== false && (
        <h3>{t({ zh: '设置需求来源', en: 'Where requirements come from' })}</h3>
      )}
      <fieldset className="field choice-group" disabled={busy}>
        <legend>{t({ zh: '平台', en: 'Platform' })}</legend>
        {SOURCE_PLATFORMS.map((p) => (
          <label key={p} className="choice">
            <input
              type="radio"
              name={radios}
              value={p}
              checked={form.platform === p}
              onChange={() => set('platform', p)}
            />
            {sourcePlatformLabel(p)}
          </label>
        ))}
        <p className="hint">{sourcePlatformHint(form.platform)}</p>
        {giteaNote && <p className={giteaMissing ? 'hint text-attention' : 'hint'}>{giteaNote}</p>}
      </fieldset>

      {form.platform !== 'none' && (
        <fieldset className="source-fields" disabled={busy}>
          {fields.issuesRepo && (
            <label className="field">
              <span>
                <code>issues_repo</code>
                {fields.issuesRepo === 'optional'
                  ? t({ zh: '（可选）', en: ' (optional)' })
                  : t({ zh: '（必填）', en: ' (required)' })}
                <span className="hint"> {issuesRepo.hint}</span>
              </span>
              <input
                value={form.issuesRepo}
                onChange={(e) => set('issuesRepo', e.target.value)}
                placeholder={issuesRepo.placeholder}
                required={fields.issuesRepo === 'required'}
              />
            </label>
          )}

          <label className="field">
            <span>
              {t({ zh: '模板', en: 'Template' })} <code>template</code>
              <span className="hint">
                {' '}
                {t({
                  zh: '需求建成的 Run 用的流程模板',
                  en: 'The workflow template of the Runs created from requirements',
                })}
              </span>
            </span>
            <select
              value={form.template}
              onChange={(e) => set('template', e.target.value)}
              required
            >
              {templates.length === 0 && (
                <option value="">{t({ zh: '没有可用的模板', en: 'No template to use' })}</option>
              )}
              {templates.map((o) => (
                <option key={o.id} value={o.id}>
                  {templateOptionLabel(o)}
                </option>
              ))}
            </select>
          </label>

          <fieldset className="source-group">
            <legend>
              {t({ zh: '侦察', en: 'Scout' })} <code>scout</code>
            </legend>
            <label className="field">
              <span>
                <code>agent</code>
                <span className="hint">
                  {' '}
                  {t({
                    zh: 'AI 侦察读仓库和 Run 记录、提出需求，要以只读方式运行',
                    en: 'The AI scout reads the repo and its Run records and proposes requirements; it runs read-only',
                  })}
                </span>
              </span>
              <select
                value={form.scoutAgent}
                onChange={(e) => setForm((f) => withScoutAgent(f, e.target.value))}
              >
                <option value="">{t({ zh: '不侦察', en: 'No scouting' })}</option>
                {scoutAgents.map((o) => (
                  <option key={o.id} value={o.id}>
                    {scoutAgentLabel(o)}
                  </option>
                ))}
              </select>
            </label>
            {noScoutAgent && <p className="hint text-attention">{noScoutAgent}</p>}
            {form.scoutAgent && (
              <div className="field fallback-agents">
                <span>
                  <code>fallback_agents</code>
                  <span className="hint">
                    {' '}
                    {t({
                      zh: '后备 Agent：侦察的 Agent 额度用尽时，按这个顺序换下一个接着侦察',
                      en: "Fallback agents: when the scout's agent is out of quota, the next one in this order scouts instead",
                    })}
                  </span>
                </span>
                {form.scoutFallbackAgents.length > 0 && (
                  <ol>
                    {form.scoutFallbackAgents.map((id, index) => {
                      const option = fallbackOptions.find((o) => o.id === id);
                      return (
                        <li key={id}>
                          <span>{option ? scoutAgentLabel(option) : id}</span>
                          <button
                            type="button"
                            className="link"
                            disabled={index === 0}
                            onClick={() =>
                              set(
                                'scoutFallbackAgents',
                                fallbackAgentRaised(form.scoutFallbackAgents, index),
                              )
                            }
                          >
                            {t({ zh: '上移', en: 'Move up' })}
                          </button>
                          <button
                            type="button"
                            className="link"
                            onClick={() =>
                              set(
                                'scoutFallbackAgents',
                                form.scoutFallbackAgents.filter((a) => a !== id),
                              )
                            }
                          >
                            {t({ zh: '移除', en: 'Remove' })}
                          </button>
                        </li>
                      );
                    })}
                  </ol>
                )}
                {fallbackChoices.length > 0 ? (
                  <select
                    value=""
                    aria-label={t({ zh: '添加后备 Agent', en: 'Add a fallback agent' })}
                    onChange={(e) => {
                      const id = e.target.value;
                      if (id) set('scoutFallbackAgents', [...form.scoutFallbackAgents, id]);
                    }}
                  >
                    <option value="">
                      {t({ zh: '添加后备 Agent…', en: 'Add a fallback agent…' })}
                    </option>
                    {fallbackChoices.map((o) => (
                      <option key={o.id} value={o.id}>
                        {scoutAgentLabel(o)}
                      </option>
                    ))}
                  </select>
                ) : (
                  form.scoutFallbackAgents.length === 0 && (
                    <p className="hint">
                      {t({
                        zh: '没有别的能以只读方式运行、已启用的 Agent 可以当后备',
                        en: 'No other enabled agent that can run read-only to fall back to',
                      })}
                    </p>
                  )
                )}
              </div>
            )}
            {form.scoutAgent && (
              <div className="source-row">
                <label className="choice">
                  <input
                    type="checkbox"
                    checked={form.scoutAuto}
                    onChange={(e) => set('scoutAuto', e.target.checked)}
                  />
                  <span>
                    <code>auto</code>{' '}
                    {t({
                      zh: '仓库空闲时自动侦察（关掉就只能手动侦察）',
                      en: 'Scout by itself when the repo is idle (off: only by hand)',
                    })}
                  </span>
                </label>
                <label className="field">
                  <span>
                    <code>interval_minutes</code>
                    <span className="hint">
                      {' '}
                      {t({
                        zh: '两次自动侦察至少隔几分钟',
                        en: 'Minutes at least between automatic scouts',
                      })}
                    </span>
                  </span>
                  <input
                    type="number"
                    value={form.scoutIntervalMinutes}
                    onChange={(e) => set('scoutIntervalMinutes', e.target.value)}
                    min={0}
                    step="any"
                  />
                </label>
                <label className="field">
                  <span>
                    <code>max_proposals</code>
                    <span className="hint">
                      {' '}
                      {t({
                        zh: '每次最多提几条（1–20）',
                        en: 'Proposals per scout at most (1–20)',
                      })}
                    </span>
                  </span>
                  <input
                    type="number"
                    value={form.scoutMaxProposals}
                    onChange={(e) => set('scoutMaxProposals', e.target.value)}
                    min={1}
                    max={20}
                    step={1}
                  />
                </label>
              </div>
            )}
          </fieldset>

          <fieldset className="source-group">
            <legend>
              {t({ zh: '自动采纳', en: 'Auto-accept' })} <code>auto_accept</code>
            </legend>
            <div className="source-row">
              <label className="field">
                <span>
                  <code>max_risk</code>
                </span>
                <select
                  value={form.maxRisk}
                  onChange={(e) => set('maxRisk', e.target.value as MaxRisk)}
                >
                  {MAX_RISKS.map((r) => (
                    <option key={r} value={r}>
                      {maxRiskLabel(r)}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>
                  <code>max_size</code>
                </span>
                <select
                  value={form.maxSize}
                  onChange={(e) => set('maxSize', e.target.value as SourceForm['maxSize'])}
                >
                  {MAX_SIZES.map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>
                  <code>max_per_day</code>
                </span>
                <input
                  type="number"
                  value={form.maxPerDay}
                  onChange={(e) => set('maxPerDay', e.target.value)}
                  min={1}
                  step={1}
                  placeholder={t({ zh: '不限', en: 'No limit' })}
                />
              </label>
            </div>
            <p className="hint">
              {t({
                zh: '风险和大小都不超过这里的提案不等人采纳，直接开工；max_per_day 是每天最多自动采纳几条。',
                en: 'Proposals within both the risk and the size here are accepted without waiting for a human; max_per_day caps how many a day.',
              })}
            </p>
          </fieldset>

          <div className="source-row">
            <label className="choice">
              <input
                type="checkbox"
                checked={form.autoMerge}
                onChange={(e) => set('autoMerge', e.target.checked)}
              />
              <span>
                <code>auto_merge</code> {t({ zh: '合并不等人批准', en: 'Merge without approval' })}
              </span>
            </label>
            <label className="field">
              <span>
                <code>max_run_attempts</code>
                <span className="hint">
                  {' '}
                  {t({ zh: '一个需求最多做几次', en: 'Runs a requirement gets at most' })}
                </span>
              </span>
              <input
                type="number"
                value={form.maxRunAttempts}
                onChange={(e) => set('maxRunAttempts', e.target.value)}
                min={1}
                step={1}
              />
            </label>
            <label className="field">
              <span>
                <code>daily_budget_usd</code>
                <span className="hint">
                  {' '}
                  {t({
                    zh: '自动做的事每天最多花多少美元',
                    en: 'USD a day at most on what the Master does by itself',
                  })}
                </span>
              </span>
              <input
                type="number"
                value={form.dailyBudgetUsd}
                onChange={(e) => set('dailyBudgetUsd', e.target.value)}
                min={0}
                step="any"
                placeholder={t({ zh: '不限', en: 'No limit' })}
              />
            </label>
          </div>

          <div className="source-row">
            <label className="choice">
              <input
                type="checkbox"
                checked={form.push}
                onChange={(e) => set('push', e.target.checked)}
              />
              <span>
                <code>push</code>{' '}
                {host
                  ? t({
                      zh: `合并后把目标分支推送到 ${terms.host}`,
                      en: `Push the target branch to ${terms.host} after each merge`,
                    })
                  : t({
                      zh: '合并后把目标分支推送到 git 远端，每轮先从它拉取并快进',
                      en: 'Push the target branch to a git remote after each merge, pulling and fast-forwarding from it each round',
                    })}
              </span>
            </label>
            {!host && form.push && (
              <label className="field">
                <span>
                  <code>remote</code>
                  <span className="hint">
                    {' '}
                    {t({
                      zh: '本机仓库的 git 远端名（git remote 列出的），用本机 git 的凭据推送和拉取',
                      en: "The git remote of the repo's local clone, as git remote lists it; pushed to and pulled from with this machine's git credentials",
                    })}
                  </span>
                </span>
                <input
                  value={form.remote}
                  onChange={(e) => set('remote', e.target.value)}
                  placeholder={REPO_SOURCE_DEFAULTS.remote}
                  list={remoteList}
                />
                <datalist id={remoteList}>
                  {(knownRemotes ?? []).map((r) => (
                    <option key={r.name} value={r.name} label={remoteOptionLabel(r)} />
                  ))}
                </datalist>
              </label>
            )}
            {fields.deliver && (
              <label className="field">
                <span>
                  <code>deliver</code>
                </span>
                <select
                  value={form.byRequest ? terms.deliver : 'push'}
                  onChange={(e) => set('byRequest', e.target.value !== 'push')}
                >
                  <option value="push">
                    {t({
                      zh: 'push：在本地合并进目标分支',
                      en: 'push: merge into the target branch locally',
                    })}
                  </option>
                  <option value={terms.deliver}>
                    {t({
                      zh: `${terms.deliver}：开 ${terms.short}，在 ${terms.host} 上合并`,
                      en: `${terms.deliver}: open a ${terms.long} and merge it on ${terms.host}`,
                    })}
                  </option>
                </select>
              </label>
            )}
          </div>
          {fields.watchCi && (
            <div className="source-row">
              <label className="choice">
                <input
                  type="checkbox"
                  checked={form.watchCi}
                  onChange={(e) => set('watchCi', e.target.checked)}
                />
                <span>
                  <code>watch_ci</code>{' '}
                  {t({
                    zh: `目标分支在 ${terms.host} 上的 CI 失败时，记为目标分支坏了：排队的 Run 等着，修好后接着做`,
                    en: `Count the CI on ${terms.host} failing on the target branch as the branch broken: queued Runs wait until it is fixed`,
                  })}
                </span>
              </label>
            </div>
          )}
          {watchCiHint && <p className="hint source-note">{watchCiHint}</p>}
          {!host && form.push && (
            <p className="hint source-remotes">
              {remotesNote}{' '}
              <button
                type="button"
                className="link"
                onClick={remotes.reload}
                disabled={remotes.loading}
              >
                {remotes.loading
                  ? t({ zh: '读取中…', en: 'Reading…' })
                  : t({ zh: '重新读取远端', en: 'Read the remotes again' })}
              </button>
            </p>
          )}
        </fieldset>
      )}

      <p className="hint">
        {t({
          zh: '保存后 Master 改写 config.yaml 里这个仓库的条目并马上生效，文件里其余的内容和注释原样保留；和手改 config.yaml 效果相同。和默认值一样的项不写进文件。',
          en: "Saving has the Master rewrite this repo's entry in config.yaml and put it in use at once; the rest of the file and its comments stay as they are, the same as editing config.yaml by hand. Settings equal to the defaults are left out of the file.",
        })}
      </p>
      {problems.length > 0 && (
        <ul className="source-problems">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      <ErrorBox>
        {failure && (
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
        )}
      </ErrorBox>
      <div className="form-actions">
        <button type="submit" className="btn-primary" disabled={busy || problems.length > 0}>
          {busy ? t({ zh: '保存中…', en: 'Saving…' }) : t({ zh: '保存', en: 'Save' })}
        </button>
        <button type="button" onClick={props.onCancel} disabled={busy}>
          {props.cancelLabel ?? t({ zh: '取消', en: 'Cancel' })}
        </button>
      </div>
    </form>
  );
}

/** The state of the runtime environment form (`useContainerForm`). */
export type ContainerFormState = ReturnType<typeof useContainerForm>;

/**
 * The form that sets or clears the image the repo's commands and service run in, from the one it
 * registered: what keeps it from being saved (`problem`), whether saving would change anything,
 * and saving it (PATCH /api/repos/:id with `container` only), after which it starts again from
 * the image saved. What the Master answers when it refuses shows under the form (`error`).
 */
export function useContainerForm(repo: Repo) {
  const [form, setFormState] = useState<ContainerForm>(() => containerFormInit(repo.container));
  const action = useAction();
  const problem = containerFormProblem(form);
  const changed = containerFormChanged(form, repo.container);
  /** Changes the box; what the Master said was about the image as it was. */
  const setForm = (next: ContainerForm) => {
    setFormState(next);
    action.clearError();
  };
  /** Saves the form; the repo as the Master answers, or undefined when it was not saved. */
  const save = async (): Promise<RepoView | undefined> => {
    if (problem !== null) return undefined;
    const sent = containerPatch(form);
    const saved = await action.run(() => api.updateRepo(repo.id, sent));
    if (saved) setFormState(containerFormInit(saved.container));
    return saved;
  };
  return {
    form,
    setForm,
    problem,
    changed,
    /** The image the repo registered, which the form started from. */
    saved: repo.container,
    save,
    busy: action.busy,
    error: action.error,
  };
}

/**
 * The runtime environment boxes: the image the commands and service run in, a button clearing it
 * (saved cleared, they run in this machine's shell), what keeps it from being saved and what the
 * Master answered. `suggestion`: the image detecting from the project files suggested, shown with
 * its basis and a button that puts it in the box (null: detecting suggested none, which it says;
 * undefined: not detected, or the branch could not be read, which is left unsaid). `branch`: the
 * target branch detecting read. `skipped`: why the files it read gave no image
 * (`RepoDetection.imageSkipped`), said when it suggested none.
 */
export function ContainerFields(props: {
  container: ContainerFormState;
  suggestion?: DetectedImage | null;
  branch: string;
  skipped: readonly string[];
}) {
  const { container, suggestion } = props;
  const { form, setForm, problem } = container;
  const clearWarning = containerClearWarning(form, container.saved);
  return (
    <fieldset className="container-fields" disabled={container.busy}>
      {suggestion && (
        <ContainerSuggestionBox
          suggestion={suggestion}
          adopted={containerSuggestionAdopted(form, suggestion)}
          onAdopt={() => setForm(adoptContainerSuggestion(suggestion))}
        />
      )}
      {suggestion === null && (
        <p className="hint">{containerNoSuggestionNote(props.branch, props.skipped)}</p>
      )}
      <label className="field">
        <span>
          {containerImageLabel()}
          {t({ zh: '（可选）', en: ' (optional)' })}
        </span>
        <span className="container-row">
          <input
            className="mono"
            value={form.image}
            onChange={(e) => setForm({ image: e.target.value })}
            placeholder="node:24"
            aria-invalid={problem ? true : undefined}
            autoComplete="off"
            spellCheck={false}
          />
          <button
            type="button"
            onClick={() => setForm(emptyContainerForm())}
            disabled={containerFormBlank(form)}
          >
            {t({ zh: '清除', en: 'Clear' })}
          </button>
        </span>
        {problem && <span className="field-problem">{problem}</span>}
      </label>
      {clearWarning && <p className="hint text-attention">{clearWarning}</p>}
      <p className="hint">{containerHint()}</p>
      <ErrorBox>{container.error}</ErrorBox>
    </fieldset>
  );
}

/**
 * The image detecting suggested, why, and the button that puts it in the box (not clickable while
 * the box holds it already).
 */
function ContainerSuggestionBox(props: {
  suggestion: DetectedImage;
  adopted: boolean;
  onAdopt: () => void;
}) {
  const { suggestion } = props;
  return (
    <div className="serve-suggestion">
      <div className="serve-suggestion-head">
        <span>{containerSuggestionLead()}</span>
        <code>{suggestion.image}</code>
        <button type="button" onClick={props.onAdopt} disabled={props.adopted}>
          {adoptSuggestionLabel()}
        </button>
        {props.adopted && <span className="hint">{containerSuggestionAdoptedNote()}</span>}
      </div>
      <p className="hint">{suggestion.basis}</p>
    </div>
  );
}

/**
 * A repo's runtime environment on its card: the image its commands and service run in, or that
 * they run in this machine's shell, with the link that opens the form setting, changing or
 * clearing it. `detection`: what detecting from the project files found (`useRepoDetection`),
 * whose image the form suggests; `trial`: the card's trial, which the form's second button starts
 * and the card shows. `onChanged`: after saving, with the repo as the Master answers, to reload
 * the repos.
 */
export function ContainerSetting(props: {
  repo: RepoView;
  detection: RepoDetection | undefined;
  trial: TrialState;
  onChanged: (repo: RepoView) => void;
}) {
  const { repo } = props;
  const [editing, setEditing] = useState(false);
  const summary = containerSummary(repo.container);
  const open = !editing && (
    <>
      {' '}
      <button type="button" className="link" onClick={() => setEditing(true)}>
        {containerEditLabel(repo.container)}
      </button>
    </>
  );
  return (
    <>
      {summary.image === null ? (
        <>
          <span className="muted">{summary.note}</span>
          {open}
        </>
      ) : (
        <>
          <span className="commands">
            <code>{summary.image}</code>
          </span>
          {open}
          <div className="hint">{summary.note}</div>
        </>
      )}
      {editing && (
        <ContainerEditor
          repo={repo}
          detection={props.detection}
          trial={props.trial}
          onSaved={(saved) => {
            setEditing(false);
            props.onChanged(saved);
          }}
          onCancel={() => setEditing(false)}
        />
      )}
    </>
  );
}

/**
 * The card's runtime environment form: saved, or saved and then the saved commands tried in the
 * environment saved (the card's trial), or cancelled. Unchanged, its second button tries them in
 * the environment the repo registered without saving, so that trying the image again needs no
 * edit.
 */
function ContainerEditor(props: {
  repo: RepoView;
  detection: RepoDetection | undefined;
  trial: TrialState;
  onSaved: (repo: RepoView) => void;
  onCancel: () => void;
}) {
  const { repo, detection, trial } = props;
  const container = useContainerForm(repo);
  const state = {
    changed: container.changed,
    problem: container.problem,
    busy: container.busy,
    trying: trial.running || trial.busy,
  };
  const save = async (andTry: boolean) => {
    const saved = await container.save();
    if (!saved) return;
    // A trial runs what the repo registered as it starts: the environment just saved.
    if (andTry) void trial.start();
    props.onSaved(saved);
  };
  const tryIt = () => {
    if (state.changed) {
      void save(true);
      return;
    }
    // Nothing to save: the trial runs the environment the repo registered, and the form closes
    // as cancelled, the repo unchanged; the card shows the trial.
    void trial.start();
    props.onCancel();
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void save(false);
  };
  return (
    <form className="container-form" onSubmit={submit}>
      <h3>{containerFormTitle()}</h3>
      <ContainerFields
        container={container}
        suggestion={detection?.image}
        branch={detection?.branch ?? repo.targetBranch}
        skipped={detection?.imageSkipped ?? []}
      />
      <div className="form-actions">
        <button type="submit" className="btn-primary" disabled={containerSaveDisabled(state)}>
          {containerSaveLabel(container.busy)}
        </button>
        <button type="button" onClick={tryIt} disabled={containerTryDisabled(state)}>
          {containerSaveTryLabel(state.changed)}
        </button>
        <button type="button" onClick={props.onCancel} disabled={container.busy}>
          {t({ zh: '取消', en: 'Cancel' })}
        </button>
      </div>
      {state.trying && <p className="hint">{containerTrialRunningNote(state.changed)}</p>}
    </form>
  );
}

/** The state of the form that edits a repo's environment variables (`useEnvForm`). */
export type EnvFormState = ReturnType<typeof useEnvForm>;

/**
 * The form that edits the repo's environment variables, from the names it has: what keeps it
 * from being saved, row by row (`problems`), whether saving would change anything, and saving it
 * as a whole (PUT /api/repos/:id/env), after which it starts again from the names saved. What the
 * Master answers when it refuses shows on the rows it names (`rowProblem`, along with the
 * form's own), the rest under the form (`error`).
 */
export function useEnvForm(repo: RepoView) {
  const [form, setForm] = useState<EnvForm>(() => envFormInit(repo.env));
  const [rejection, setRejection] = useState<EnvRejection | null>(null);
  const action = useAction();
  const problems = envRowProblems(form);
  const changed = envFormChanged(form);
  const shown = rejection ? envRejectionShown(form, rejection) : null;
  /** Saves the form; the repo as the Master answers, or undefined when it was not saved. */
  const save = async (): Promise<RepoView | undefined> => {
    if (problems.size > 0) return undefined;
    const sent = form;
    setRejection(null);
    const saved = await action.run(async () => {
      try {
        return await api.setRepoEnv(repo.id, envRequest(sent));
      } catch (err) {
        if (err instanceof ApiError && err.variables.length > 0) {
          setRejection({ sent, variables: err.variables });
        }
        throw err;
      }
    });
    if (saved) setForm(envFormInit(saved.env));
    return saved;
  };
  return {
    form,
    setForm,
    problems,
    /** What to show on the row `id`: the form's own problem, else what the Master said of it. */
    rowProblem: (id: number) => problems.get(id) ?? shown?.byRow.get(id),
    changed,
    save,
    busy: action.busy,
    error: shown
      ? shown.rest.length > 0
        ? shown.rest.join(t({ zh: '；', en: '; ' }))
        : undefined
      : action.error,
  };
}

/**
 * What the files committed on the repo's target branch suggest (GET /api/repos/:id/detect), read
 * once for all that uses it: the variables its example env file lists (`envVars`) and the
 * container image its devcontainer.json or version files suggest (`image`). Loaded for the repo
 * and its target branch apart from the list of repos, so that listing them reads no git, and
 * again once a target branch moves (`targetBranchMovedBy`: a merge or a pull, which may have
 * changed the files) or the configuration is reloaded. Undefined while first loading and when the
 * branch could not be read, which is left unsaid: it only adds suggestions.
 */
export function useRepoDetection(repo: Repo): RepoDetection | undefined {
  const detection = useResource(
    () => api.detectRepo(repo.id),
    `detect:${repo.id}:${repo.targetBranch}`,
  );
  // Any repo's branch: the events do not all say which repo, and a detection reads little.
  useReloadOn(
    detection.reload,
    (e) => targetBranchMovedBy(e.type) || e.type === 'config.reloaded',
    1000,
  );
  return detection.data;
}

/**
 * A repo's environment variables on its card: their names, each 「set」 (the Master never gives a
 * value back), the variables the project's example env file lists that it has not registered
 * (`suggested`), and the form that edits them. `onChanged`: after saving, to reload the repos.
 */
export function EnvVars(props: {
  repo: RepoView;
  suggested: DetectedEnvVars | null;
  onChanged: (repo: RepoView) => void;
}) {
  const { repo, suggested } = props;
  const [editing, setEditing] = useState(false);
  const missing = cardEnvNamesMissing(suggested, repo);
  return (
    <>
      {repo.env.length === 0 ? (
        <span className="muted">{t({ zh: '无', en: 'None' })}</span>
      ) : (
        <ul className="env-vars">
          {repo.env.map((v) => (
            <li key={v.name}>
              <code>{v.name}</code> <span className="muted">{envSetLabel()}</span>
            </li>
          ))}
        </ul>
      )}
      {suggested && missing.length > 0 && (
        <div className="hint text-attention">
          {cardEnvReminder(suggested.file, missing, repo.env)}
        </div>
      )}
      <div className="hint">
        {t({
          zh: '只列名字：值保存在 Master 的数据目录里，看板读不到。Run 里运行代码的命令、服务和 Agent，以及试运行，都拿得到这些变量。',
          en: "Names only: the values stay in the Master's data directory, out of the dashboard's reach. The commands, services and agents that run code in Runs, and trials, get these variables.",
        })}
      </div>
      {editing ? (
        <EnvEditor
          repo={repo}
          suggested={suggested}
          onSaved={(saved) => {
            setEditing(false);
            props.onChanged(saved);
          }}
          onCancel={() => setEditing(false)}
        />
      ) : (
        <button type="button" className="link" onClick={() => setEditing(true)}>
          {envEditLabel(repo.env)}
        </button>
      )}
    </>
  );
}

/** The card's form that edits the repo's variables, saved as a whole or cancelled. */
function EnvEditor(props: {
  repo: RepoView;
  suggested: DetectedEnvVars | null;
  onSaved: (repo: RepoView) => void;
  onCancel: () => void;
}) {
  const env = useEnvForm(props.repo);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const saved = await env.save();
    if (saved) props.onSaved(saved);
  };
  return (
    <form className="secret-file-form" onSubmit={submit}>
      <h3>{t({ zh: '编辑环境变量', en: 'Edit environment variables' })}</h3>
      <EnvFields env={env} suggested={props.suggested} files={props.repo.files} />
      <div className="form-actions">
        <button
          type="submit"
          className="btn-primary"
          disabled={env.busy || env.problems.size > 0 || !env.changed}
        >
          {env.busy ? t({ zh: '保存中…', en: 'Saving…' }) : t({ zh: '保存', en: 'Save' })}
        </button>
        <button type="button" onClick={props.onCancel} disabled={env.busy}>
          {t({ zh: '取消', en: 'Cancel' })}
        </button>
      </div>
    </form>
  );
}

/**
 * The rows of the variables' form: a variable the repo has shows its name, 「set」 and a blank
 * value box (blank keeps its value); a row added takes a name and a value. Each row can be
 * removed, and says what keeps it from being saved, or what the Master answered of it when it
 * refused a save; the rest of what the Master answers shows under them.
 * Values go in password boxes, which a switch shows as text. Over them, the variables the
 * project's example env file lists (`suggested`), each marked set, in the form or not registered,
 * which a click adds a row for; `files`: the repo's secret files, a `.env` among which may give
 * them.
 */
export function EnvFields({
  env,
  suggested,
  files,
}: {
  env: EnvFormState;
  suggested: DetectedEnvVars | null;
  files: readonly RepoFile[];
}) {
  const { form, setForm } = env;
  const [shown, setShown] = useState(false);
  const removed = envRemovedNames(form);
  const unfilled = envEmptyValueNames(form);
  const valueType = shown ? 'text' : 'password';
  return (
    <fieldset className="env-fields" disabled={env.busy}>
      {suggested && suggested.names.length > 0 && (
        <div className="env-suggestions">
          <p className="hint">{envSuggestionsLead(suggested.file, files)}</p>
          <ul>
            {envSuggestions(form, suggested.names).map(({ name, state }) => (
              <li key={name}>
                <code>{name}</code>{' '}
                <span className={state === 'missing' ? 'text-attention' : 'muted'}>
                  {envSuggestionLabel(state)}
                </span>
                {state === 'missing' && (
                  <>
                    {' '}
                    <button
                      type="button"
                      className="link"
                      onClick={() => setForm((f) => envAddNamedRow(f, name))}
                    >
                      {t({ zh: '加一行', en: 'Add a row' })}
                    </button>
                  </>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {form.rows.length > 0 && (
        <ul className="env-rows">
          {form.rows.map((row) => {
            const problem = env.rowProblem(row.id);
            return (
              <li key={row.id} className={problem ? 'env-row env-row-bad' : 'env-row'}>
                <div className="env-row-fields">
                  {row.saved ? (
                    <span className="env-row-name">
                      <code>{row.name}</code> <span className="muted">{envSetLabel()}</span>
                    </span>
                  ) : (
                    <input
                      className="mono"
                      value={row.name}
                      onChange={(e) => {
                        const name = e.target.value;
                        setForm((f) => envSetRow(f, row.id, { name }));
                      }}
                      placeholder="API_KEY"
                      aria-label={t({ zh: '变量名', en: 'Variable name' })}
                      aria-invalid={problem ? true : undefined}
                      autoComplete="off"
                      spellCheck={false}
                    />
                  )}
                  <input
                    className="mono"
                    type={valueType}
                    value={row.value}
                    onChange={(e) => {
                      const value = e.target.value;
                      setForm((f) => envSetRow(f, row.id, { value }));
                    }}
                    placeholder={
                      row.saved
                        ? t({
                            zh: '留空保留原值，填了就换成新值',
                            en: 'Blank keeps the value; type to replace it',
                          })
                        : t({ zh: '值', en: 'Value' })
                    }
                    aria-label={t({
                      zh: `${row.name || '变量'} 的值`,
                      en: `Value of ${row.name || 'the variable'}`,
                    })}
                    autoComplete="new-password"
                    spellCheck={false}
                  />
                  <button type="button" onClick={() => setForm((f) => envRemoveRow(f, row.id))}>
                    {t({ zh: '删除', en: 'Remove' })}
                  </button>
                </div>
                {problem && <div className="env-row-problem">{problem}</div>}
              </li>
            );
          })}
        </ul>
      )}
      <div className="form-actions">
        <button type="button" onClick={() => setForm(envAddRow)}>
          {t({ zh: '添加一行', en: 'Add a row' })}
        </button>
        <label className="choice">
          <input type="checkbox" checked={shown} onChange={(e) => setShown(e.target.checked)} />
          {t({ zh: '显示输入的值', en: 'Show the values typed' })}
        </label>
      </div>
      {removed.length > 0 && (
        <p className="hint text-attention">
          {t({
            zh: `保存后会删掉：${join(removed)}`,
            en: `Saving deletes ${join(removed)}`,
          })}
        </p>
      )}
      {unfilled.length > 0 && (
        <p className="hint text-attention">
          {t({
            zh: `${join(unfilled)} 的值还空着：这样保存，值就是空的`,
            en: `${join(unfilled)} ${unfilled.length === 1 ? 'has' : 'have'} no value yet: saved like this, the value is empty`,
          })}
        </p>
      )}
      <p className="hint">
        {t({
          zh: '名字只能有字母、数字和 _，不能以数字开头；PATH、HOME、PORT、CI，代码托管平台的凭据（GH_TOKEN、GITLAB_TOKEN 等），以及以 ARES1_、GIT_CONFIG_ 开头的是保留名，不能用。保存后看板只看得到名字，值保存在 Master 的数据目录里；输出和发出去的文字里出现的值会换成 ***。',
          en: "A name may have letters, digits and _ only, and may not start with a digit; PATH, HOME, PORT, CI, the code hosts' credentials (GH_TOKEN, GITLAB_TOKEN and the like) and names starting with ARES1_ or GIT_CONFIG_ are reserved. Once saved, the dashboard sees the names only, the values staying in the Master's data directory; a value showing in output or in what is published becomes ***.",
        })}
      </p>
      <ErrorBox>{env.error}</ErrorBox>
    </fieldset>
  );
}

/**
 * A repo's secret files on its card: their paths, replacing one's content, deleting one (asked
 * twice) and adding one, each saved at once (PUT /api/repos/:id/files). The Master never gives a
 * content back, so the dashboard shows none. `onChanged`: after each save, with the repo as the
 * Master answers, to reload the repos.
 */
export function SecretFiles(props: { repo: RepoView; onChanged: (repo: RepoView) => void }) {
  const { repo, onChanged } = props;
  // The path whose content the form replaces; null: the form adds a file; undefined: no form.
  const [editing, setEditing] = useState<string | null>();
  const action = useAction();
  const open = (path: string | null) => {
    action.clearError();
    setEditing(path);
  };
  const remove = async (path: string) => {
    const saved = await action.run(() => api.setRepoFiles(repo.id, secretFileDeletion(path)));
    if (saved) onChanged(saved);
  };
  return (
    <>
      {repo.files.length === 0 ? (
        <span className="muted">{t({ zh: '无', en: 'None' })}</span>
      ) : (
        <ul className="secret-files">
          {repo.files.map((file) => (
            <li key={file.path}>
              <code>{file.path}</code>
              <button
                type="button"
                onClick={() => open(file.path)}
                disabled={action.busy || editing !== undefined}
              >
                {t({ zh: '替换内容', en: 'Replace content' })}
              </button>
              <ConfirmButton
                label={t({ zh: '删除', en: 'Delete' })}
                confirmLabel={t({
                  zh: `确认删除 ${file.path}`,
                  en: `Confirm deleting ${file.path}`,
                })}
                disabled={action.busy || editing !== undefined}
                onConfirm={() => void remove(file.path)}
              />
            </li>
          ))}
        </ul>
      )}
      <div className="hint">
        {t({
          zh: '只列路径：内容保存在 Master 的数据目录里，看板读不到。这些文件会写进 Run 和试运行的工作目录，Master 的提交里永远没有它们。',
          en: "Paths only: the contents stay in the Master's data directory, out of the dashboard's reach. The files are written into the worktrees of Runs and trials, and never go into the Master's commits.",
        })}
      </div>
      <ErrorBox>{action.error}</ErrorBox>
      {editing === undefined ? (
        <button type="button" className="link" onClick={() => open(null)} disabled={action.busy}>
          {t({ zh: '添加私密文件', en: 'Add a secret file' })}
        </button>
      ) : (
        <SecretFileEditor
          repo={repo}
          replacing={editing}
          onSaved={(saved) => {
            setEditing(undefined);
            onChanged(saved);
          }}
          onCancel={() => setEditing(undefined)}
        />
      )}
    </>
  );
}

/**
 * The form that adds a secret file or replaces one's content (`replacing`: its path, which the
 * form does not change; null when it adds one). The content is typed in, or read from a file on
 * this computer; either way the box holds what is saved.
 */
function SecretFileEditor(props: {
  repo: RepoView;
  replacing: string | null;
  onSaved: (repo: RepoView) => void;
  onCancel: () => void;
}) {
  const { repo, replacing } = props;
  const [form, setForm] = useState<SecretFileForm>({ path: replacing ?? '', content: '' });
  // The path box stays quiet until something is typed in it or saving is tried.
  const [pathTouched, setPathTouched] = useState(false);
  const [pickError, setPickError] = useState<string>();
  const action = useAction();
  const pathProblem = replacing === null ? secretFilePathProblem(form, repo.files) : null;
  const contentProblem = secretFileContentProblem(form);
  const invalid = pathProblem !== null || contentProblem !== null;
  const replaces = replacing === null && secretFileRegistered(form, repo.files);
  // What the Master answers is about the path (taken on the target branch, say) when the form
  // adds a file: it shows by the path box, as the form's own check does.
  const pathError = replacing === null ? action.error : undefined;

  const pick = async (e: ChangeEvent<HTMLInputElement>) => {
    const input = e.currentTarget;
    const file = input.files?.[0];
    // Cleared, so that picking the same file again (changed meanwhile) reads it again.
    input.value = '';
    if (!file) return;
    const problem = pickedFileProblem(file.name, file.size);
    setPickError(problem ?? undefined);
    if (problem) return;
    try {
      const content = await file.text();
      setForm((f) => ({ path: replacing ?? pickedFilePath(f.path, file.name), content }));
      setPathTouched(true);
    } catch (err) {
      setPickError(
        t({
          zh: `读不了 ${file.name}：${err instanceof Error ? err.message : String(err)}`,
          en: `Could not read ${file.name}: ${err instanceof Error ? err.message : String(err)}`,
        }),
      );
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setPathTouched(true);
    if (invalid) return;
    const saved = await action.run(() => api.setRepoFiles(repo.id, secretFileRequest(form)));
    if (saved) props.onSaved(saved);
  };

  return (
    <form className="secret-file-form" onSubmit={submit}>
      <h3>
        {replacing === null
          ? t({ zh: '添加私密文件', en: 'Add a secret file' })
          : t({ zh: `替换 ${replacing} 的内容`, en: `Replace the content of ${replacing}` })}
      </h3>
      <fieldset className="secret-file-fields" disabled={action.busy}>
        {replacing === null && (
          <label className="field">
            <span>
              {t({ zh: '路径', en: 'Path' })}
              <span className="hint">
                {' '}
                {t({
                  zh: `相对仓库根目录，各级之间用 /，比如 .env 或 config/local.json；不能有 ..，不能在 .git 下，也不能是目标分支 ${repo.targetBranch} 上已经提交的文件`,
                  en: `Relative to the repo's root with / between its parts, such as .env or config/local.json; no .., nothing under .git, and not a file committed on the target branch ${repo.targetBranch}`,
                })}
              </span>
            </span>
            <input
              className="mono"
              value={form.path}
              onChange={(e) => {
                const path = e.target.value;
                setForm((f) => ({ ...f, path }));
                setPathTouched(true);
                // What the Master said was about the path as it was.
                action.clearError();
              }}
              placeholder=".env"
              aria-invalid={pathTouched && pathProblem ? true : undefined}
              autoComplete="off"
              spellCheck={false}
              required
            />
            {pathTouched && pathProblem && <span className="field-problem">{pathProblem}</span>}
            {!pathProblem && pathError && <span className="field-problem">{pathError}</span>}
          </label>
        )}
        {replaces && (
          <p className="hint text-attention">
            {t({
              zh: '这个路径已经登记过，保存会替换它的内容。',
              en: 'This path is registered already: saving replaces its content.',
            })}
          </p>
        )}
        <label className="field">
          <span>
            {t({ zh: '内容', en: 'Content' })}
            <span className="hint">
              {' '}
              {replacing === null
                ? t({
                    zh: '文件的完整内容，原样写入',
                    en: "The file's whole content, written as it is",
                  })
                : t({
                    zh: '新的完整内容：看板读不到原来的内容，这里从空白开始',
                    en: 'The whole new content: the dashboard cannot read the old one, so this starts blank',
                  })}
            </span>
          </span>
          <textarea
            className="mono"
            value={form.content}
            onChange={(e) => setForm((f) => ({ ...f, content: e.target.value }))}
            rows={8}
            aria-invalid={contentProblem ? true : undefined}
            autoComplete="off"
            spellCheck={false}
          />
          {contentProblem && <span className="field-problem">{contentProblem}</span>}
        </label>
        <label className="field">
          <span>
            {t({ zh: '或者从本机的文件读入', en: 'Or read it from a file on this computer' })}
            <span className="hint">
              {' '}
              {t({
                zh: '文件的文本会填进上面的内容框，保存前可以检查',
                en: 'Its text goes into the content box above, to check before saving',
              })}
            </span>
          </span>
          <input type="file" className="secret-file-pick" onChange={(e) => void pick(e)} />
        </label>
      </fieldset>
      <ErrorBox>{pickError}</ErrorBox>
      <p className="hint">
        {t({
          zh: '内容保存在 Master 的数据目录里（只有 Master 的系统用户能读），保存后看板读不到。Run 开始执行、工作目录重置或回退之后、试运行时都会把它写进工作目录；它不会进入 Master 的提交，Agent 自己 git add 了也一样。',
          en: "The content is kept in the Master's data directory (readable by the Master's system user only) and is out of the dashboard's reach once saved. It is written into the worktree when a Run starts executing, after each reset or rollback of its worktree, and in trials; it never goes into the Master's commits, even when an agent git-adds it.",
        })}
      </p>
      {/* Adding a file, the Master's answer shows by the path box instead. */}
      {replacing !== null && <ErrorBox>{action.error}</ErrorBox>}
      <div className="form-actions">
        <button type="submit" className="btn-primary" disabled={action.busy || invalid}>
          {action.busy ? t({ zh: '保存中…', en: 'Saving…' }) : t({ zh: '保存', en: 'Save' })}
        </button>
        <button type="button" onClick={props.onCancel} disabled={action.busy}>
          {t({ zh: '取消', en: 'Cancel' })}
        </button>
      </div>
    </form>
  );
}

/**
 * A repo's related repos on its card: their names, in the order saved (an id no registered repo
 * has any more is not shown), what they are for, and the form that picks them among the other
 * registered repos (`repos`: every registered repo, this one included). `onChanged`: after
 * saving, with the repo as the Master answers, to reload the repos.
 */
export function RelatedRepos(props: {
  repo: RepoView;
  repos: readonly RepoView[];
  onChanged: (repo: RepoView) => void;
}) {
  const { repo, repos } = props;
  const [editing, setEditing] = useState(false);
  const shown = relatedRepos(repo, repos);
  return (
    <>
      {shown.length === 0 ? (
        <span className="muted">{relatedNone()}</span>
      ) : (
        <ul className="related-repos">
          {shown.map((r) => (
            <li key={r.id}>
              <code>{r.name}</code>
            </li>
          ))}
        </ul>
      )}
      {!editing && (
        <>
          {' '}
          <button type="button" className="link" onClick={() => setEditing(true)}>
            {relatedEditLabel(shown)}
          </button>
        </>
      )}
      <div className="hint">{relatedHint()}</div>
      {editing && (
        <RelatedEditor
          repo={repo}
          repos={repos}
          onSaved={(saved) => {
            setEditing(false);
            props.onChanged(saved);
          }}
          onCancel={() => setEditing(false)}
        />
      )}
    </>
  );
}

/**
 * The card's form that picks the repo's related repos: a box to tick for each other registered
 * repo, saved as a whole (PATCH /api/repos/:id), the Master's answer under the boxes when it
 * refuses, or cancelled.
 */
function RelatedEditor(props: {
  repo: RepoView;
  repos: readonly RepoView[];
  onSaved: (repo: RepoView) => void;
  onCancel: () => void;
}) {
  const { repo, repos } = props;
  const choices = relatedChoices(repo, repos);
  const [selected, setSelected] = useState<string[]>(() => relatedFormInit(repo, repos));
  const action = useAction();
  const changed = relatedFormChanged(selected, repo, repos);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const saved = await action.run(() => api.updateRepo(repo.id, relatedPatch(selected, choices)));
    if (saved) props.onSaved(saved);
  };
  return (
    <form className="related-form" onSubmit={submit}>
      <h3>{relatedFormTitle()}</h3>
      {choices.length === 0 ? (
        <p className="muted">{relatedNoChoices()}</p>
      ) : (
        <fieldset className="related-choices" disabled={action.busy}>
          {choices.map((choice) => (
            <label key={choice.id} className="choice">
              <input
                type="checkbox"
                checked={selected.includes(choice.id)}
                onChange={(e) => {
                  const on = e.target.checked;
                  setSelected((s) => relatedToggled(s, choice.id, on));
                }}
              />
              <code>{choice.name}</code>
            </label>
          ))}
        </fieldset>
      )}
      <ErrorBox>{action.error}</ErrorBox>
      <div className="form-actions">
        <button type="submit" className="btn-primary" disabled={action.busy || !changed}>
          {relatedSaveLabel(action.busy)}
        </button>
        <button type="button" onClick={props.onCancel} disabled={action.busy}>
          {t({ zh: '取消', en: 'Cancel' })}
        </button>
      </div>
    </form>
  );
}
