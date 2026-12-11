# AGENTS.md

This file is for AI agents working in this repository (Claude Code, Codex, cursor-agent, ...); people can read it too.

## What this project is

Ares.1 (Chinese name 战神一号, slogan "self-bootstrapping perpetual motion machine") is a multi-agent orchestration system: a Master process schedules agent CLIs through workflow templates to get development work done, and checks the results itself. It is built to develop itself: requirements come in as GitHub issues on this repository (written by people or proposed by the AI scout), and Ares.1 schedules agents to implement, review and merge them, then upgrades itself to the result.

- **[`README.md`](README.md) holds every requirement of the project and is the basis for every decision.** Its goals are perpetual motion, self-bootstrapping, and being usable to build any project; any change or self-evolution that serves them is allowed. Judge proposals, assessments and reviews against it.
- This repository is only one of the projects Ares.1 builds. The Master must not assume the language, package manager, commands or layout of the repository it works on; those come from the repo's registration and the workflow templates.
- How to run, configure and upgrade it: [`docs/running.md`](docs/running.md), the table of contents of the topic files in `docs/running/`.

The display name and slogan come from `src/brand.ts` in the language in use. The technical identifier is `ares1`: the `package.json` name and command, the data directory `~/.ares1`, the stable copy directory, issue labels `ares1:*`, hidden comment markers, branch names, worktree names, log file names and so on. Do not change these: existing data directories, issues, branches and a self-hosting Master that is already running all depend on them.

## Commands

```bash
npm install          # install dependencies (Node.js >= 24)
npm run build        # compile the Master to dist/, build the dashboard to dist/web/
npm test             # unit + end-to-end tests (fake agents and fake GitHub: free, offline)
npm run lint         # Biome check + TypeScript type check (Master and dashboard)
npm run format       # format and fix what can be fixed automatically
npm run dev          # start the Master from source with tsx (data dir ~/.ares1; no auto-upgrade)
npm run dev:web      # dashboard dev server (hot reload, port 4871); /api goes to the Master on 4870
npm start            # start the Master from the build (node dist/cli.js)
npm run test:real    # tests that call the real Claude Code and cursor-agent: costs money, manual only
```

**`npm run build`, `npm test` and `npm run lint` must all pass before any change is done.** They are also the check commands registered for this repository, so Ares.1 runs them when it checks a Run.

## Layout

```
.ares1/workflows/     this repo's own workflow templates, read from the target branch by the Master
                      developing it; self-dev.yaml is defaultSelfDevYaml() in Chinese, word for
                      word (a test keeps them the same: change both together)
src/
  cli.ts              start command: parses --home / --port / --listen and starts the Master
  master.ts           wires config, store, engine, GitHub bridge, notifications, upgrade and API
  i18n.ts             language in use and t({ zh, en }) (shared with the dashboard)
  brand.ts            display name and slogan in each language (shared with the dashboard)
  util.ts             ids, time and other small helpers
  config/
    schema.ts         formats of config.yaml, agents.yaml, workflows and Run overrides (zod)
    defaults.ts       default config and the self-dev template, written on first start
    load.ts           load and validate config (invalid agents and templates are only disabled)
    edit.ts           rewrite one repo's requirements source entry in config.yaml, keeping comments,
                      and save it once the result loads
    edit-agents.ts    add, rewrite or delete one agent in agents.yaml, keeping comments, save it once
                      the result loads, and where templates and scouts use an agent
    yaml-edit.ts      what both edits share: editing a YAML text with the lines left alone kept as
                      written, and replacing a file once its new text loads
    watch.ts          reload config when its files or the repos' own templates change
    repo-workflows.ts read each repo's .ares1/workflows/ as committed on its target branch, again
                      when the branch moves
    repo-env.ts       each repo's environment variables and secret files: their validation, their
                      files under the home's secrets/ (0600), apart from config.yaml and the
                      database, and what of them to mask
    flow.ts           workflow, scout, redo and retention rules (shared by Master and dashboard)
    effort.ts         helpers for agent effort (shared with the dashboard)
    clis.ts           what each agent CLI can do (shared with the dashboard)
  store/              SQLite store (node:sqlite): store.ts, migrations.ts, types.ts (entity types)
  adapters/           agent adapters: types.ts (interface), claude-code.ts, cursor-agent.ts, codex.ts,
                      gemini.ts, opencode.ts, fake.ts (tests), process.ts (processes, agents' env),
                      rate-limit.ts, tool-summary.ts, detect.ts (whether each adapter's CLI is on
                      this machine: its executable and version, checked in the background and
                      kept), trial.ts (trial runs of an agent: a tiny task in an empty temporary
                      directory)
  engine/
    engine.ts         workflow engine: queue, state machine, checks, rework, agent errors, rollback,
                      approvals, merge, recovery after restart, removing Runs' worktrees
    prompts.ts        prompts for the assess, coding and review agents
    contracts.ts      agents' structured output: contract and validation
    discussion.ts     an assessment's conclusion and discussion (shared with the dashboard)
    times.ts          how a Run's time is split into parts (shared with the dashboard)
    plan.ts           which step of its round's plan a task is (shared with the dashboard)
    outages.ts        agents' outages (they could not reach their API) across Runs and scouts, and
                      the agent.unreachable / agent.reachable events that tell a human of them
    quota.ts          whether an agent is out of quota across Runs and scouts, and when it is
                      expected back, read from the store each time, and the agent.quota_exhausted /
                      agent.quota_restored events that tell a human of one holding work up
  backlog/            where requirements come from, whatever the source (GitHub or local):
    scouting.ts       the AI scout's scheduling and runs, filing through a ProposalSource
    local.ts          the local backlog of repos without GitHub: polling, proposals, accepting,
                      and with push their target branch kept in step with a git remote
    guard.ts          the day's budget and auto-accept limits
    iterations.ts     iterations whatever the source: where their children stand, blocked or not,
                      turned down, a scout's change to the plan, cost and time, the summary once
                      done, the review suggestions the closing step goes through
    target-repair.ts  the requirement to fix a repo's broken target branch, whatever the source:
                      its title, kind and text in each language
  host/               the code host, whatever the platform, and the machine the Master runs on:
    code-host.ts      the platform-neutral code host interface (CodeHost) and its types, and how
                      much of a check's log the clients give (`logTail`)
    factory.ts        the code host's client for the config, by platform: GhCli for GitHub, GlabCli
                      for GitLab, GiteaClient for Gitea (and Forgejo)
    keep-awake.ts     the lock against the machine sleeping while work is switched on (keep_awake):
                      caffeinate on macOS, systemd-inhibit on Linux
    sleep-watch.ts    tells when the machine slept from gaps between looks at the clock, and
                      records each sleep (master.slept)
    disk-watch.ts     looks how much room is left on the disks the Master writes to, records a
                      disk low or fine again (master.disk_low / master.disk_ok), tells the Master
                      of one just found low, keeps the latest look for the API
  github/
    client.ts         GitHub through the gh CLI, implementing CodeHost: GitHub's fields turned into
                      the neutral ones (trust, review verdict, failed checks) (FakeGitHub in tests)
    bridge.ts         polling, Runs from issues, progress on issues, commands on issues, auto-accept,
                      push, auto-scout; one instance per code host (GitHub's repos, GitLab's,
                      Gitea's)
    issues.ts         labels, issue texts, hidden comment markers, `/ares1` commands, Run status ↔
                      issue (pure), on GitHub, GitLab and Gitea alike
    pr-rework.ts      whether an open pull request needs rework (reviews, CI, conflict; by the neutral
                      status) and has the rework pushed, and the feedback for the coding agent (pure)
    redact.ts         text before it is published on a code host: the user's home directory → ~
    scout.ts          the AI scout's prompt, output format and Run summary
  gitlab/
    client.ts         GitLab through the glab CLI (`glab api`), implementing CodeHost: projects by
                      their group/subgroup/name path, issues and merge requests by iid
  gitea/
    client.ts         Gitea and Forgejo through their REST API with the token of `gitea.token_env`,
                      implementing CodeHost: authors trusted by their permission on the repo
  notify/
    notice.ts         which events notify people (shared by every channel and the dashboard)
    system.ts         system notification channel: sending on each platform, recording failures
    webhook.ts        webhook channel: sending, recording failures, waiting for sends on close, the
                      test notification, the curl config file for the scripts
    test-notice.ts    the dashboard's test notification through each enabled channel
  upgrade/
    upgrader.ts       self-upgrade: finds a new version, hands over to scripts/self-upgrade.sh,
                      records failed upgrades, restarts when its node is gone
    source.ts         which registered repo is the Master's own source
  logs/prune.ts       deletes raw agent output past retention, and right away when a disk is found
                      low; each round also sweeps worktrees
  workspace/git.ts    git: worktrees, commits, rollback, merge, fast-forward, committed files,
                      cloning or making the repos registered on the dashboard, fetching from and
                      pushing to a repo's git remote, writing a repo's secret files into a
                      worktree and keeping them out of commits
  workspace/target-sync.ts keeping a repo's target branch in step with a remote, whatever reaches
                      it: pulling by fast-forward, pushing once it moved, whether a Run merges
  workspace/remote-merge.ts the target branch diverged from the remote's: the Master merges it by
                      itself or hands the merge to a Run; shared by GitHub, GitLab, local backlog
  workspace/related.ts read-only snapshots of a repo's related repos for a Run's agents: exporting
                      a target branch's commit, reusing or replacing it, removing it
  workspace/detect.ts the setup, verify and start commands a repo's root files suggest, and the
                      variables its example env file lists (pure; the rules follow the table of
                      docs/examples/README.md)
  verify/commands.ts  run check and setup commands, in this machine's shell or a container of the
                      repo's image; tell a missing program, docker or image from a failing command
  verify/serve.ts     a stage's service: a free port, the start command in its own process group or a
                      container of the repo's image, the wait, the stop; the sweep of leftover ones
  verify/trial.ts     trial runs of a repo's setup and verify commands and of its service from the
                      dashboard, kept in memory, and the sweep of the worktrees and temporary
                      directories they leave behind
  verify/recheck.ts   baseline rechecks: a Run's failed setup or verify command run again on its
                      base commit in a clean temporary worktree, once per repo, commit and command
  verify/run-script.ts `ares1-run`, with which the coding, review and acceptance agents of a repo
                      with an image run the project's commands in its container: the script and
                      its env-file of names, in the Run's directory under the data directory
  api/
    server.ts         HTTP API (Hono) and SSE
    auth.ts           who may use the API from elsewhere than this machine: the access token file,
                      sessions, the login rate limit, which requests come from this machine
    types.ts          API data types, shared by Master and dashboard
    agents.ts, stats.ts, workspaces.ts, iterations.ts, proposals.ts, diff.ts   Agents, Stats,
                      Workspaces, Iterations and local proposals data, diffs
    acceptance.ts     a Run's acceptance results, read from its acceptance stages' artifacts
    services.ts       the service each round of a Run's stages with serve: true ran against, read
                      from its events and the end of its log
    cost.ts           whether a cost is unknown (shared with the dashboard)
    static.ts         serves the built dashboard
scripts/
  self-upgrade.sh     auto-upgrade: pull, build, restart, watch the new Master, roll back on failure
  keepalive.sh        run by a timer every minute: starts the Master when it does not answer
  find-node.sh        finds the node to run the Master with (sourced by the other scripts)
  webhook.sh          the scripts' webhook notification when the Master is down
web/                  dashboard (React + Vite)
  src/App.tsx         top bar (navigation, work, notification and language switches, logout) and
                      routing; the login page instead of the pages while the API asks for a login
  src/pages/          Home, RunDetail, Issues, Iterations, Stats, Agents, Events, Workspaces, Repos,
                      Config, Guide, Login (the access token form, for a browser on another machine)
  src/components/     ui.tsx (common), AgentOutput, Attempts, DiffPanel, FlowChart, IterationCard,
                      Notifications, WorkSwitch, RepoForms (a repo's register, commands, service,
                      trial and source forms), OnboardWizard (the Repos page's wizard bringing a
                      project in), AgentProblems (what keeps agents from running: the Home page's
                      panel and the guide's check)
  src/lib/            API calls, SSE, whether a login is needed (session.ts), routing, language
                      choice, formatting, each page's pure logic
  src/styles.css      all styles
docs/                 documents for people besides the README (in Chinese)
  running.md          table of contents of running/: a line and a link for each topic
  running/            running, configuring and upgrading, one file per topic
  examples/           configuration examples laid out like a data directory
test/
  global-setup.ts     vitest's global setup: the test run's own temporary directory, TMPDIR of the
                      run, removed once it is over
  helpers.ts          temp dirs and repos, a Master with fake agents (harness), FakeGitHub,
                      FakeGitLab and FakeGitea
  *.test.ts           tests run by npm test
  real/               tests that call the real CLIs (npm run test:real)
```

## Code conventions

- TypeScript + ESM, strict mode. Relative imports end in `.js` (`import { x } from './y.js'`).
- Biome owns formatting: 2-space indent, single quotes, line width 100. Don't format by hand; run `npm run format`.
- Code comments are in English. Say the reason directly; don't cite document sections or decision numbers.
- Validate all external input (config files, HTTP requests, agents' structured output) with zod.
- Languages: everything shown to people or sent to agents exists in Chinese and English.
  - Write both texts where they are used, with `t({ zh: '…', en: '…' })` from `src/i18n.ts`. English should read naturally rather than word for word, including plurals.
  - Never call `t` at module top level; a constant would keep the language of import time. Use a function, or compute at render. Label tables that callers index (status badges, risks, filters) keep their shape and make each label a getter (`get label() { return t(...) }`), so the text is picked when it is read.
  - Join lists with `join()` from `src/i18n.ts`: Chinese uses 、, English uses ", ".
  - Protocol stays the same in every language: labels `ares1:*`, hidden comment markers, the commands humans write on issues (`/ares1 approve`, `/ares1 reject`, …), branch names, config keys, CLI flags, event types, status values, and the field names and enum values of agents' structured output.
  - The Master's language is config.yaml's `language` (default `zh`; on first start the CLI writes the system's). The dashboard uses the language chosen in the browser and falls back to the Master's.
  - Text the Master produces (config problems, error messages, scout waiting reasons) arrives in the Master's language even when the dashboard uses another. Don't make code depend on such wording; when the dashboard needs to tell cases apart, give the API a structured field.
  - Agent prompts follow the language and ask the agent to answer in it.
- Database:
  - Schema changes only **append** a new migration at the end of `src/store/migrations.ts`; never edit an existing one, because already-upgraded databases will not run it again.
  - A state change and its event (`store.event`) go in the same transaction (`store.tx`).
  - Prefer structured event data over rendered text, so that the dashboard can show events in its own language.
- In the engine, after every `await`, if the Run may have been paused or cancelled meanwhile, call `checkAbort(signal)` before changing state.
- Each rule lives in one place, shared by engine and dashboard:
  - rollback targets, effective settings, auto-accepted proposals, the automatic scout's back-off
    and what it waits for, whether a stage round is split into tasks (`plansStage`; the size it
    goes by is `assessedSize` in `src/engine/discussion.ts`), which agents a stage may run with
    and which of them does a round by the requirement's difficulty (`stageAgentIds` /
    `chooseStageAgent`; the difficulty it goes by is `assessedDifficulty` in
    `src/engine/discussion.ts`), rate-limit waits of Runs and scouts, the wait of a Run or a scout
    whose agent could not reach its API (`UNREACHABLE_WAIT`), what a queued Run's wait for its
    agent is and how it is read back after a restart (`recordedLimitWait`, by `outcomesInARow`),
    which scouts wait for their agent instead of failing and how long the automatic scout waits
    after them (`scoutWaitKind` / `limitedScout` / `scoutLimitWait`), which agent a repo's scout
    runs with when its agent is out of quota and how long it waits once all its agents are
    (`scoutAgentChoice` / `scoutStartAgent` / `scoutAgentsWait`), the scouts the back-off and
    the failures in a row count (`scoutBackoff` / `scoutFailureStreak`), an agent's outage across
    its Runs and scouts, when it begins and ends (`agentOutage`, by what an attempt or a scout says
    of the API: `attemptApiContact` / `scoutApiContact`), and which of its events is due
    (`outageEventDue` after `AGENT_UNREACHABLE_NOTIFY_AFTER_MS`, `outageTold`), whether an agent
    is out of quota across its Runs and scouts, since when and until when (`agentQuotaLimit`, after
    the latest attempt or scout that completed: `quotaAnsweredAt`; the events that say when it is
    expected back: `attemptLimitEvent`), which of the events that tell a human of it holding work
    up is due and when (`quotaEventDue` / `quotaNotifyAt` after `AGENT_QUOTA_NOTIFY_AFTER_MS` with
    the work waiting, `QuotaWaiting`; `quotaTold` / `quotaRestoredAt`), the wait a Run records
    when its task's agent is known to be out of quota before it starts (`knownQuotaWait`), and
    whether a human asked the Run to try its agent all the same (`humanAskedToTry`),
    how often the Master looks at the clock, which gap between two looks is a sleep of the
    machine and which sleeps are one (`SLEEP_CHECK_MS` / `SLEEP_GAP_MS` / `SLEEP_MERGE_MS`),
    how often the Master looks how much room is left on its disks, below how much a disk is low
    and from how much it is fine again (`DISK_CHECK_MS` / `DISK_LOW_FREE_BYTES` /
    `DISK_OK_FREE_BYTES`), whether a disk is low now and since when, by its latest
    `master.disk_low` or `master.disk_ok` (`diskHealth` / `diskEventData`), and which of the two a
    look records (`diskHealthChange`), which disks are low now (`lowDisks`), which key each disk a
    look finds goes by while low and which disks low a look ends, no longer looked at by their key
    (`diskKeys` / `retiredLowDisks`), whether a queued Run
    waits for room on them rather than start and what it waits on, which its `run.waiting_disk`
    records (`waitsForDisk` / `diskWaitOf` / `diskWaitData`), which errors and outputs say a
    disk is full (`outOfDiskSpace`), which steps' word for it counts only with a disk low
    (`fullDiskNeedsLowDisk`), and how many times in a row a Run may go back to the queue
    for one and how they are counted (`MAX_ENOSPC_REQUEUES` / `enospcRequeuesInARow`),
    how long a CLI's `--version` may take when the Master checks for it (`CLI_VERSION_TIMEOUT_MS`),
    how long a trial run of an agent may take (`AGENT_TRIAL_TIMEOUT_MS`),
    the redo wait of issues and local proposals (`redoDelayMs` / `redoDueAfter` / `redoDueAt` /
    `proposalRedoDueAt`), how many Runs a requirement gets (`attemptsAllowed`), which local
    proposals a human may start over (`proposalRestartable`) or edit (`proposalEditable`), which local proposals are a
    human's own drafts, never auto-accepted nor holding the scout back (`authorDecides`), raw log
    retention (`runRawLogsExpired` /
    `scoutRawLogExpired`), whose raw logs go before retention, in what order, when the disk of
    the data directory is still low after a round (`rawLogsToFreeSpace`, of the Runs and scouts
    that are over: `runRawLogsOver` / `scoutRawLogOver`), leftover worktrees (`leftoverWorkspaces`), how trial worktrees and their
    temporary directories are named and which are left over (`trialWorktreeName` /
    `leftoverTrialWorktrees`), which Runs'
    temporary directories under the home's tmp/ are left over (`leftoverRunTmpDirs`), how a
    related repo's snapshot is named and which Runs' directories of snapshots are left over
    (`relatedSnapshotName` / `leftoverRelatedSnapshots`), when a stage round's related repo
    snapshots are recorded, `run.related_snapshots` (`relatedSnapshotsDue` /
    `relatedSnapshotsData`), whether a
    repo's target branch is broken by itself, by its `repo.target_broken` / `repo.target_fixed`
    events (`targetBranchHealth`), and since when it has been broken the whole time
    (`targetBrokenStart`), which queued Runs wait for it to be fixed rather than start:
    every queued Run of a broken repo but one that fixes it, nor one merging the remote's commit
    before it found the breakage itself (`waitsForTargetFix`), the order
    queued Runs start in, each repo's Runs that fix its target branch first (`startOrder`), and
    when a
    human let one through all the same, having paused or retried it since its latest
    `run.waiting_target` (`targetWaitLifted`), when a requirement to fix it is due, one for each
    time broken (`targetRepairDue` / `targetRepairBasis`, by `TARGET_REPAIR_DUE_EVENTS`), whether
    a local proposal to fix it is still open (`targetRepairProposalOpen`), when a requirement to
    fix it or its Run is no longer needed, the branch fixed another way (`targetRepairObsolete`
    by `TargetRepairRunState`, with the `repo.target_fixed` that ended its time broken:
    `targetFixedOf`), where the requirement filed for the time broken now stands: its issue or
    proposal, accepted without a human or waiting for one, its Run, which the API's
    `RepoView.targetRepair` and the Home page show (`targetRepairOf`), and the events that record
    filing and closing one (`repo.target_repair_filed` / `repo.target_repair_closed`:
    `targetRepairFiledData` / `targetRepairClosedData` / `targetRepairsFiled`) and cancelling its
    Run (`run.target_repair_cancelled`: `targetRepairCancelledData`), and how a Run's
    failed command is rechecked on its
    base commit: the recheck's worktree, what tells one recheck from another, how much output is
    kept (`baselineRecheckWorktreeName` / `baselineRecheckKey` / `targetBrokenTail` /
    `TARGET_BROKEN_TAIL_MAX`), how the CI of a repo's target branch on its code host stands
    as a whole (`targetCiState`), which repos' the Master follows and on which code host
    (`targetCiPlatform`), what the latest `repo.target_ci` says of it, which the API's
    `RepoView.targetCi` shows (`targetCiOf`), and when a change of it is recorded
    (`targetCiChanged`), when that CI records the target branch broken (phase ci, a repo with
    `watch_ci`) or fixed (passing on a newer commit) (`targetCiHealthChange`), what the output
    of one broken by the CI says: the failed checks' lines and the end of their logs, sharing the
    room there is (`targetCiOutput` / `TARGET_CI_LOGS_MAX`), and which
    `repo.target_broken` a failure found, by a recheck or the CI, records, if any, `repeated` or
    not (`targetBrokenToRecord`), the code host and failed checks a time broken in phase ci
    carries on to the health, a Run's wait, the requirement to fix it and the fix
    (`targetCiDetails` / `targetCiDetailsData`, at most `TARGET_BROKEN_CHECKS_MAX` checks), which
    links of a CI check may be opened from a page or a text (`ciCheckLink`), which template a repo's
    Runs get by id, the home directory's or the repo's own (`resolveTemplate`), where a repo's
    requirements come from, GitHub, GitLab, Gitea or the local backlog (`requirementSource`: a
    name in more than one of `github.repos`, `gitlab.repos`, `gitea.repos`, `backlog.repos` is
    the first's), and how
    often that source is polled (`sourcePollMinutes`), the defaults of a repo's entry there, which
    the schema fills in and the dashboard's form starts from (`REPO_SOURCE_DEFAULTS`), the
    defaults of an agent's entry in agents.yaml, likewise (`AGENT_DEFAULTS`), which ids a new
    agent may have (`agentIdProblem`), which of an agent's settings its CLI cannot honor exactly,
    which loading warns of and the dashboard's form says (`agentSettingWarnings`), which git
    remote names a local backlog repo's `remote` may have, which the schema and the dashboard's
    form both go by (`gitRemoteNameProblem` / `MAX_GIT_REMOTE_NAME_LENGTH`), the
    defaults and limits of a repo's service settings, which the API and the dashboard's form both
    go by (`REPO_SERVE_DEFAULTS` / `serveReadyPathValid` / `serveReadyTimeoutValid`), which
    container image names a repo may register (`containerImageProblem` /
    `MAX_CONTAINER_IMAGE_LENGTH`), which names and values a repo's environment variables may
    have, the reserved names among them (`repoEnvNameProblem` / `repoEnvValueProblem` /
    `isReservedEnvName`; Gitea's token variables, `GITEA_TOKEN_VARS`, are reserved, and with the
    `tokenVars` the one config.yaml names too), and where its secret files may go
    (`repoFilePathProblem` / `repoFilePathsClash`), which the API, the agents' environment and the
    dashboard's forms all go by, the token variables config.yaml has the Master read a code host's
    token from, which never reach agents and commands (`hostTokenEnvNames`: Gitea's `token_env`),
    which names that `token_env` may have (`giteaTokenEnvProblem`), which "owner/name" a Gitea
    repo's `issues_repo` may be, for the schema and the Gitea client (`isGiteaRepoPath`), whether a
    repo delivers through pull
    requests (`deliversByPr` / `repoDeliversByPr`: GitHub repos with `deliver: pr`, GitLab repos
    with `deliver: mr`, their merge requests, Gitea repos with `deliver: pr`) and what the texts
    call them (`changeRequestTerms`: PR #N on GitHub and
    Gitea, MR !N on GitLab), which code host a Run goes with (`runPlatform`: its
    issue's, else its repo's source), the limit on Runs executing across repos
    and which queued Runs wait for it (`roomUnderMaxRuns` / `waitsForMaxRuns`), the paths a Run
    expects to change and whether two Runs' paths overlap (`normalizeTouches` /
    `touchesOverlap` / `conflictBlocker`), the rules of iterations: how many children one plans
    (`MAX_ITERATION_CHILDREN`), the kind auto-accept judges one by as a whole (`iterationKind`),
    which children a child waits for (`effectiveDependencies` / `unmetDependencies` /
    `childReady`), its progress and where it stands (`iterationProgress` / `iterationStatusOf`),
    and the like: `src/config/flow.ts`
  - what both sources of requirements (the GitHub bridge and the local backlog) do with an
    iteration once its children's outcomes are known: each child's status, blocked or not, a
    scout's change to the plan, cost and time, the summary and the closing step's review
    suggestions: `src/backlog/iterations.ts`; the iteration protocol on GitHub (the
    `ares1:iteration` label, the hidden markers in a child's footer, the plan's task list):
    `src/github/issues.ts`
  - what the requirement to fix a broken target branch says, whatever the source:
    `src/backlog/target-repair.ts`; the hidden marker that tells its issue on GitHub and GitLab
    (`targetRepairMarker` / `parseTargetRepair`) and the issue's body (`targetRepairBody`):
    `src/github/issues.ts`
  - which comments on an issue are commands, whose count and which are still to be answered
    (`parseIssueCommand` / `commandsAfterMaster`), which commands a Run takes in what it is at
    (`commandState` / `commandsFor`), and what the Master answers to them (`commandReply`):
    `src/github/issues.ts`
  - what each agent CLI can do: the executable it starts by default, whether it can run
    read-only, how it reads directories outside its workdir (an argument, its config, freely or
    not for sure: `extraDirs`), how it takes an effort (an argument, in the model name, or none),
    whether it reports its cost and whether `permission: safe` is exactly what it does
    (`CLI_TRAITS` / `cliTraits`): `src/config/clis.ts`; the built-in adapters' default
    executables, `supportsReadOnly` and `extraDirs`, `effortInModelName`, `effortFieldProblem`
    and `agentSettingWarnings` all read it
  - which CLIs take their effort in the model name, so that their agents have no `effort` field,
    and which take none (`effortInModelName` / `effortFieldProblem`, by `CLI_TRAITS`), and the
    efforts there are (`EFFORTS`): `src/config/effort.ts`
  - notification rules, and how the notifications and the dashboard name the CI a target branch
    broke by, by its platform (`targetCiHost` / `targetCiName`): `src/notify/notice.ts`
  - assessment conclusion rules: `src/engine/discussion.ts`
  - how a Run's time is split, and the names and groups of the parts: `src/engine/times.ts`
  - which step of a stage round's plan a task is, and how many steps it has: `planSteps` in
    `src/engine/plan.ts`
  - how the scripts find the node to run the Master with: `scripts/find-node.sh`
  - how the scripts send to the webhook when the Master is down: `scripts/webhook.sh`, reading
    the curl config file `webhookCurlConfig` (`src/notify/webhook.ts`) writes
  - the display name and slogan: `brandName()` / `brandSlogan()` / `brandTitle()` in `src/brand.ts`. Never write them as literals elsewhere. The exception is the `<title>` of `web/index.html`, a static file that keeps the Chinese title; a test keeps the two in sync.
- Every comment the Master posts on an issue goes through `markComment` (`src/github/issues.ts`), which adds the hidden marker that tells it apart from human replies.
- Every text the Master publishes on GitHub, GitLab or Gitea goes through `redactForGitHub` (`src/github/redact.ts`), which turns paths under the user's home directory into `~` so the system user name stays private: comments (in the bridge's `comment()`), the issues it creates and edits, pull requests, and the commit messages it makes (they may be pushed). The notifications it POSTs to a webhook (`src/notify/webhook.ts`) go through it too, and `scripts/webhook.sh` does the same in bash (`webhook_tilde`) for what the scripts send. Before publishing, it also masks the values the variables of the repo the text is about have now, and what its secret files hold (`repoSecretValues`) (`maskSecrets`, through `redactForGitHub`'s `secrets`): in the bridge, `publishable` with the Run, scout, iteration or repo the text is about; a webhook notification about no Run masks every registered repo's. Mask before cutting a text short, or part of a value is left. Store the original text: the dashboard and logs keep the full paths.
- Anybody can write on a public repo. Text read from GitHub, GitLab or Gitea (issues, comments, reviews) goes into an agent's prompt only when its author is trusted. Two places decide it together: the code host's client says whether the platform counts the author among the people who can change the repo (`trusted` on `HostAuthored`; the GitHub client, `githubAuthor` in `src/github/client.ts`, counts the repo's owner, members and collaborators; the GitLab client, `gitlabAuthor` in `src/gitlab/client.ts`, counts members of the project from Developer up, inherited from its groups too; the Gitea client, `giteaAuthor` in `src/gitea/client.ts`, counts the repo's owner and those whose permission on the repo is write, admin or owner, as `/repos/{owner}/{repo}/collaborators/{user}/permission` gives it), and `isTrusted` (`src/github/issues.ts`) adds only the account the Master acts as on that platform (`github.account` / `gitlab.account` / `gitea.account`, else the account gh or glab is logged in as, or Gitea's token belongs to). A Run from an issue by anyone else waits for a human to confirm its goal (`untrusted_issue`).
- Agents and the commands run on their work (setup and verify commands) get no GitHub, GitLab or Gitea credentials (neither gh's nor glab's login, nor a token in the environment), so they cannot read untrusted comments themselves or act as the accounts logged in on the machine. Start them only with `prepareAgentEnv` (`src/adapters/process.ts`), the one place that defines their environment; the Master's own gh, glab, Gitea API and git calls keep the credentials. Gitea's token variables (the fixed `GITEA_TOKEN_VARS`, and the one config.yaml's `gitea.token_env` names: `hostTokenEnvNames`, passed as `dropEnv`) never reach that environment, and no repo variable may have their names (`isReservedEnvName` / `repoEnvNameProblem` with the `tokenVars`); the Gitea client puts its token in request headers only, and gives it to git through `GIT_CONFIG_*` variables (`giteaGitEnv`), never in an argument, a remote URL or an error message. A repo's environment variables (`src/config/repo-env.ts`) are merged in there too, reserved names (`isReservedEnvName`) skipped, and the isolation is applied after them, so that no repo variable can undo it. In the engine, a Run's commands and service (`runEnv`) and the agents of its agent, review and acceptance stages (`execute`'s `repoEnv`) get the variables; assessments, plans and the scout go without. A command or service given them gets their values as `secrets` too (`runCommand` / `startService`), masked (`maskSecrets`, `secretStream` in `src/github/redact.ts`) before its output is logged or returned to be stored. So is every agent of a Run, whatever its environment (the secret files are in the worktree it reads): its raw log (`StartInput.secrets`), its events and its result (`maskAgentResult`) are masked in `execute` before anything is kept or used. A repo's secret files (same module) are written into worktrees only with `writeRepoFiles` (`src/workspace/git.ts`), and a commit in a worktree that has them passes their paths to `commitAll` (the engine's `keptOutPaths`) so they never go in; in the engine, reset only through `resetWorkdir` / `restoreWorkdir`, which write them back. The agents of a repo that registered an image get `ares1-run` (`src/verify/run-script.ts`) first in PATH through `prepareAgentEnv`'s `binDir`, in the engine only in `execute` with `repoEnv`; the script and its env-file live outside the worktree and hold names, never a value: docker reads the values from the agent's environment.
- No natively compiled dependencies (e.g. better-sqlite3): keep `npm install` simple.
- Dashboard:
  - Import API data types from `src/api/types.ts` and `src/store/types.ts`; don't redefine them in `web/`. These two files hold type declarations only and must not import Node modules.
  - The dashboard also imports `src/i18n.ts`, `src/brand.ts`, `src/config/flow.ts`, `src/config/effort.ts`, `src/config/clis.ts`, `src/api/cost.ts`, `src/notify/notice.ts`, `src/engine/discussion.ts`, `src/engine/times.ts` and `src/engine/plan.ts`. They may contain only pure logic and type imports. Don't even import types from files that pull in Node modules, such as `src/store/store.ts`.
  - Hash routing (`#/runs/<id>`); no router or UI component library. Styles go in `web/src/styles.css`, and colors use its CSS variables, which adapt to dark mode.
  - No browser `alert` / `confirm`; dangerous actions use `ConfirmButton` to confirm.
  - Load page data with `useResource` and refresh it on relevant events with `useReloadOn`.

## Test conventions

- New features and bug fixes come with tests. Engine behavior goes in `test/engine.e2e.test.ts` where possible, using `harness()` and fake agent scripts.
- `npm test` must not call real agent CLIs or network services; GitHub uses `FakeGitHub`, GitLab `FakeGitLab` and Gitea `FakeGitea` from `test/helpers.ts`. Tests of real CLI behavior go under `test/real/`.
- Pure dashboard logic (`web/src/lib/`) has a `*.test.ts` next to it. API changes are tested in `test/api.test.ts`.
- Tests run in Chinese by default. To test English, call `setLang('en')` and reset it with `afterEach(() => setLang('zh'))`. Check that English output has no Chinese characters left.
- Temporary directories go in the temp directory (`tmpDir()`), never in the repository. During a test run that is the run's own directory, which `test/global-setup.ts` makes in the system temp directory, points TMPDIR at (the workers and the processes tests start inherit it) and removes once the run is over, failed or not; so `tmpDir()` needs no cleanup of its own.
- `test/cli.smoke.test.ts` starts the Master as a separate process through the CLI (`dist/cli.js` when built, otherwise `src/cli.ts` through tsx) on an empty home, checks `/api/health` and the dashboard, and expects exit code 0 after SIGTERM. It is the safety net before automatic upgrades: the other tests open the Master in-process, so keep it passing whenever startup or shutdown changes.

## Documents

- `README.md` (Chinese) holds the requirements and goals. Do not change the goals.
- This file is for agents: layout, commands and conventions. Keep it in English, and update it when the layout, commands or conventions change.
- A Layout entry says only what a file or directory is for, in one or two lines. Behavior and configuration details go in the topic files of `docs/running/` and in source comments (file headers, doc comments), not in the Layout: a new feature leaves the Layout alone unless it adds, removes or renames a file or changes what a file is responsible for.
- Other documents go in `docs/`, written in Chinese only; no English copies. `docs/running/` covers running, configuring and upgrading, one file per topic (installing and the data directory, repos, each source of requirements, agents, stages, notifications, remote access, upgrading), and `docs/running.md` is their table of contents. When behavior, configuration or the API changes, update the topic file it belongs to, so that Runs in parallel seldom touch the same file; a new topic gets a file of its own and a line in `docs/running.md`. Each line there is one stable sentence naming what its topic covers, without behavior details, event names or identifiers: new behavior in an existing topic changes only its topic file, never its line in `docs/running.md`, which gets a new line only when a topic file is added (`test/docs.test.ts` keeps the lines short). Relative links between documents must lead to files and headings that exist: `test/docs.test.ts` checks every link in `docs/`.
- `docs/examples/` holds configuration examples people copy into their data directory, commented in Chinese only. Keep them in sync with the schema (`src/config/schema.ts`) and the loading rules (`src/config/load.ts`): `test/examples.test.ts` loads the directory as a Master home and fails on any error or warning, so a schema change that breaks an example also updates the example. When a new setting is worth showing, add it there too.

## Notes

- The Master's data directory (default `~/.ares1`) holds run state and configuration outside this repository. Don't read or write it while working.
- When Ares.1 schedules you for a task, don't `git commit`, `git push` or switch branches yourself; the Master makes the commits.
