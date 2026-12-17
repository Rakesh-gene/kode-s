# Concepts

## Kodespace

A named set of existing folders that one feature can span, together with the agent profiles that work in them. Folders are added explicitly. Kode-S offers the open VS Code workspace folders, but any local folder can be added. Each folder has a short **alias**, such as `api` or `web`, which specs refer to. A folder does not need to be a Git repository. Adding a folder never copies, initializes or installs anything, and removing it from the kodespace never deletes files.

A VS Code window has one kodespace open at a time and reopens it next time. Kodespaces are saved by name in global extension storage, not in any folder, so **Open Kodespace** lists every kodespace in any window, and creating one keeps the others. A kodespace open in one window is not opened in another without a warning (a lock names the window's extension host), so two windows never run the same features. The definition looks like this:

```yaml
name: checkout
folders:
  api: { path: C:/repos/shop-api }
  web: { path: C:/repos/shop-web }
agents:
  planner:   { model: claude-opus-5-5,   effort: high }
  coder:     { model: claude-opus-5-5,   effort: xhigh }
  ui-coder:
    model: claude-sonnet-5-5
    effort: high
    description: Frontend components and styling
    instructions: Follow the design system in docs/ui.md.
  diagnoser: { model: claude-opus-5-5,   effort: high }
```

## Agents

An **agent** is a named profile in the kodespace that Kode-S starts Claude with. Each agent has its own settings:

| Field | Meaning |
| --- | --- |
| `model` | Claude model ID, chosen from the models the runtime reports as available |
| `effort` | `low`, `medium`, `high`, `xhigh` or `max` |
| `description` | Optional one line telling the planner what the agent is for |
| `instructions` | Optional text appended to the agent's system prompt |
| `budget_usd` | Optional cost limit per run (default from settings) |
| `timeout_minutes` | Optional active-work limit per run (default 60) |
| `tools` | Optional tools the agent is given: `commands`, `git`, `web` (see [Agent tools](#agent-tools-and-mcp-servers)) |
| `mcp` | Optional MCP servers of the kodespace the agent is given |

Agents have roles. The [workflow](#workflows) of a feature says which agent plans, codes and diagnoses; these are the defaults:

| Role | Agent used | Runs |
| --- | --- | --- |
| Planning a feature | `planner` | Read-only |
| Investigating a bug | `investigator` | Read-only, with `commands` and `git` |
| Implementation | The agent named on each spec task (default: the workflow's coder, `coder`) | Writes in the task's folder |
| Repair diagnosis | `diagnoser` | Read-only |
| Repair fix | The failing task's agent | Writes in that folder |
| Chats | `assistant` (or another agent chosen in the chat) | Read-only unless the chat allows commands or edits, which ask (see [Chat](#chat)) |

`planner`, `investigator`, `diagnoser` and `assistant` keep their names and can't be deleted, and an agent a workflow uses can't be deleted or renamed until the workflow uses another one. A kodespace made before bug fixes existed gets the `investigator` when it is opened, with the planner's model and effort.

A new kodespace starts with the `planner`, `investigator`, `coder` and `diagnoser`, each with a description and role instructions: how to plan the gap and write provable criteria, how to keep a change in scope and write the required tests, and how to find a failure's root cause and propose the smallest fix. The texts are in `src/core/defaultAgents.ts`. Each one has a step-by-step workflow, a quality bar and the mistakes to avoid. They are ordinary agent fields, so the user can edit them. Existing kodespaces keep the texts they have.

The planner sees the list of agents with their descriptions and assigns one to each task. The user can change an assignment while reviewing the spec. Agent settings are part of what an approval binds: changing a task's agent, model or effort after approval requires approving again.

Kode-S agents are different from the **subagents** a folder may define in `.claude/agents/`. Those are Claude's own helpers. They load from the folders (see below), and Claude may use them during a run.

### Agent tools and MCP servers

Every run already has what its role needs: reading the folders, and in write runs the folder's declared commands and the `check` tool. An agent can be given more, in its form (**Tools**). What an agent is given runs **without asking**: giving it is the approval.

| Tool | What the agent gets | In which runs |
| --- | --- | --- |
| `commands` | `mcp__kodes__run_command`: run any kodespace folder's declared commands (build, tests) and get a short result: the named tests' statuses with their failure messages, and the error lines of the output. It may write build output and test reports, as when Kode-S runs it; it changes no source files | Read-only runs (planning, investigating, diagnosing); write runs have their folder's commands anyway |
| `git` | `mcp__kodes__git`: read git history in any kodespace folder: `log`, `show`, `blame`, `diff`, `status`, `grep`, `ls-files`, `shortlog`. Options that write a file or run a program (`--output`, `--ext-diff`, `--no-index`, …) are refused; output is capped at 20,000 characters | Every run, and chats |
| `web` | WebSearch and WebFetch, for documentation, error messages and known issues | Every run, and chats |

**MCP servers** are defined once per kodespace (`mcp_servers` in `kodespace.yaml`, listed under **MCP servers** in the Agents view) and given to agents by name. **Add MCP Server** offers the servers in the folders' `.mcp.json` files, or takes one pasted as JSON, in the same form: `{"command": "npx", "args": ["-y", "…"], "env": {…}}` for a local server, `{"type": "http" | "sse", "url": "https://…", "headers": {…}}` for a remote one. Secrets are written as `${env:NAME}` and filled in from VS Code's environment when a run starts; a variable that is not set blocks the run with its name, instead of starting a server without it. The name `kodes` is Kode-S's own. A server an agent still uses can't be removed. The tools of an agent's servers (`mcp__<server>__<tool>`) run without asking in that agent's runs; any other MCP tool still asks.

The system prompt of a run lists the tools it was given. An approval binds the MCP servers of the agents it binds, so changing a server's settings requires approving again.

## Workflows

A **workflow** is how a kind of work runs. Every kodespace has two built-in workflows, and can add its own in the **Workflows** view:

| Workflow | For | Planner | Tests first |
| --- | --- | --- | --- |
| **Feature** (`feature`) | New or changed behaviour | `planner` | No |
| **Bug fix** (`bug`) | Something is broken | `investigator` | Yes: the bug is reproduced before the fix |

A workflow's settings:

| Setting | Meaning | Default |
| --- | --- | --- |
| `kind` | `feature` or `bug`: how Claude is asked to plan, and the words used | (built-ins: their own) |
| `title`, `description` | Shown in the views and when describing the work | The kind's |
| `planner`, `coder`, `diagnoser` | The agents for planning, for tasks (the planner may still choose another agent per task), and for repair diagnosis | `planner` or `investigator`, `coder`, `diagnoser` |
| `approval` | You approve the spec. Off: a valid spec is approved and implemented at once, unless it adds commands to a folder setup, which always waits for you | On |
| `tests_first` | The required tests are written first and must fail before the change | Off for features, on for bugs |
| `proof` | New work starts with proof (it can still be turned off per feature) | On |
| `review` | Finished work waits for you to accept it. Off: it is accepted when it passes | On |
| `repair_cycles` | Automatic repair cycles, 0 to 10 | The `kodeS.maxRepairCycles` setting |
| `instructions` | Added to the planning prompt, for example "Check the changelog for regressions" | None |

Workflows are saved in `kodespace.yaml` under `workflows`, with only the settings that differ from the kind's defaults. Built-in workflows can be changed and reset to their defaults, but not renamed or deleted. A workflow of the kodespace's own can be deleted when no unfinished feature follows it. A feature records its workflow; a feature from before workflows, or one whose workflow was deleted, follows **Feature**.

The feature chat's header shows the workflow's stages, for example *Describe → Investigate → Approve spec → Reproduce → Fix → Prove → Accept*. A stage the workflow does automatically is marked *(auto)*.

### Bug fix

**New Bug Fix** (the bug icon in the Features view) opens the feature chat with the **Bug fix** workflow; the type can also be chosen in any new feature chat. Describe what you did, what happened and what you expected.

1. **Investigate.** The `investigator` reads the code read-only and finds the root cause: it can run the folders' declared commands to see the failure, and read git history to see when it started. It may ask you questions.
2. **Plan.** The spec names the `cause`, criteria for the correct behaviour, tasks with `"phase": "test"` that write the tests reproducing the bug, and the smallest fix. A bug spec without a cause is sent back.
3. **Approve.** As for a feature.
4. **Reproduce.** The test tasks run first and write only the tests. Before such a task may finish, Kode-S runs its tests and sends it back while any of them passes, is missing or is skipped (at most `kodeS.finishChecks` times). Then Kode-S runs the required tests itself: every one must exist and **fail**. That shows the tests reproduce the bug, so their passing later shows the fix works. The result is kept on the feature and shown on the Result tab (*Reproduction*). When a test passes already, the feature stops: fix the tests and **Continue** (Kode-S checks again), re-plan with what to change, or **Continue without reproducing**.
5. **Fix.** The other tasks fix the cause, told the cause and how each test failed.
6. **Prove** and **Accept**, as for a feature: the tests must pass now.

Without proof, nothing is reproduced or proven: the test tasks run in order with the others. Any workflow can turn `tests_first` on, and then a feature's required tests are written first and must fail before the change, in the same way.

## Folder configuration loaded by agents

Each folder can carry its own Claude configuration, and agents pick it up the same way Claude does when run in that folder by hand. For a run in folder `api`, with the other kodespace folders added as additional directories:

| Loaded | From |
| --- | --- |
| `CLAUDE.md` and `.claude/rules/*.md` | `api` and its parent directories |
| `CLAUDE.local.md` | `api` and its parent directories |
| `.claude/settings.json` (permission rules, hooks, environment) | `api` only |
| `.claude/settings.local.json` | `api`, or the repository root when `api` is inside a Git repository |
| Skills, commands and subagents (`.claude/skills/`, `.claude/commands/`, `.claude/agents/`) | `api` and parents up to the repository root, **and** every other kodespace folder |

So a frontend task can use a skill defined in the API folder. Each folder's `CLAUDE.md` and settings apply only to runs in that folder. The user's personal `~/.claude` configuration is not loaded (see [decisions.md](decisions.md), D2).

Kode-S also tells each run, in its prompt, to use this configuration wherever it applies. It reads the folders' `CLAUDE.md`, skills and subagents, with each one's front matter `name` and `description`.

| Run | What its prompt says |
| --- | --- |
| Planning | Each folder's skills and subagents with what they are for. Read a folder's `CLAUDE.md` before planning work in it, and plan the change its way. Name the skills and subagents that fit in the task instructions ("Follow the … skill", "Use the … subagent"). |
| Task and repair fix | A **This folder's own Claude setup** section: follow `CLAUDE.md` (the task and Kode-S's rules win on a conflict, which goes into the HANDOFF), load the skills that cover the work, and delegate matching parts to the subagents with the Agent tool. |
| Repair diagnosis | Use `CLAUDE.md` and the skills to find the cause. Subagents can't run read-only, so the fix instructions name the ones the fix should use. |

The starting agents' instructions say the same.

## Credentials

How Kode-S reaches Claude. Exactly one source is active:

| Source | What the user provides | Where it is kept |
| --- | --- | --- |
| **Anthropic API key** (default) | A key from the Claude Console | VS Code `SecretStorage` |
| **Amazon Bedrock** | AWS credentials already set up on the machine, plus a region | Settings hold the region; AWS keeps its own credentials |
| **Google Cloud Vertex AI** | Google Cloud application default credentials, plus a project and region | Settings hold the project and region |
| **Microsoft Foundry** | Azure credentials, plus a resource | Settings hold the resource |

Kode-S passes the active source to the agent runtime as environment variables for that run only. It does not use or offer Claude.ai subscription sign-in.

## Folder setup

Per-folder commands, each an argument array run directly without a shell:

```yaml
commands:
  install:  { run: [npm, install], timeout_seconds: 300 }
  deps-ok:  { run: [npm, ls, --depth=0] }
  build:    { run: [npm, run, build] }
  test:
    run: [npm, test, --, --reporter=json, --outputFile=reports/tests.json]
    report: reports/tests.json
dependencies: { check: deps-ok, install: install }
verify: [build, test]
```

- **dependencies**: before work starts, Kode-S runs the check. It runs install only if the check fails, then checks again. Healthy installs are reused.
- **verify**: commands that must pass before a feature can pass.
- **report**: a test report the command writes. Kode-S reads results from this file, not from console text. Supported: JUnit XML (pytest, Maven/Gradle, Go through gotestsum, cargo-nextest, PHPUnit/Pest, CTest, Swift, Deno, Bun, node:test, Cypress), Vitest/Jest, Mocha, RSpec and Dart/Flutter JSON, TRX, Playwright JSON (UI automation), and a minimal format. The path can be a folder (Maven, Gradle and Cypress write one file per test class or spec); every XML file in it is read. The minimal format:

  ```json
  { "tests": [{ "id": "todo list shows new item", "status": "passed" }] }
  ```

The declared commands are also pre-approved for the agent: Claude can run exactly these commands in that folder without asking.

## Feature

A unit of work with a description and a status:

`planning → awaiting approval → approved → implementing → verifying ⇄ repairing → passed`

A feature can also be:

- **failed**: proof still fails after the repair budget is used up.
- **blocked**: it can't proceed without the user, for example because of a missing command, a denied permission or an exhausted budget.
- **cancelled**.
- **stale**: it passed, but its source or spec changed afterwards.
- **implemented**: every task is done, but the feature was implemented **without proof**, so nothing was verified (see below).

### Review and rework

A **passed** or **implemented** feature is not closed yet: it waits for the user's review and is listed under **Needs you**. The user either:

- **accepts** it, which closes it (it moves to **Done**); or
- **asks for rework**: a message describing what should change. Claude continues the session that built each of the feature's folders, one folder at a time, with the same self-checks as a task. Kode-S then proves the feature again, with automatic repair cycles of its own, and it waits for review again. A feature without proof comes back implemented.

A change of scope (new criteria and proofs) goes through **Re-plan** instead. A re-plan continues the feature: the tasks already done keep their IDs and are not run again, and the new work becomes new tasks. A feature the user accepted stays accepted when it is only proven again after going stale, with no new work from Claude.

### Without proof

A feature can be implemented without proof, for example while a folder has no build or test commands yet. The user chooses it with **Without proof** when describing the feature (it starts checked when a kodespace folder is not set up), or with **Continue without proof** on a feature that is waiting for approval or has stopped, including one whose planning stopped because folders are not set up.

| | With proof (default) | Without proof |
| --- | --- | --- |
| Folder setup | Every folder must be set up before planning | Not needed |
| Spec | Every criterion has a proof | `proofs` is empty and there is no `setup`; proofs the planner writes anyway are dropped |
| Commands Kode-S runs | Dependency check, `verify` commands, proof commands | None |
| Prompts | Name the exact tests that must pass | Write tests the way the folder does where it has tests, check the work yourself, and say in the HANDOFF what was not checked |
| Ends as | **passed** (or **failed**, with repair) | **implemented**, with no repair or Fix |

Turning proof off removes the approval and drops the spec's proofs and added commands; the choice is part of what an approval binds. **Add proof** on an implemented feature turns proof back on and re-plans: every folder must be set up first, the tasks already done keep their IDs (so they are not run again), and the planner adds the proofs and any tasks for tests that are still missing. Then the feature is approved, implemented and proven as usual.

## Chat

A conversation with Claude about the kodespace folders, for everything that is not a feature: how the code works, where something is, what a change would involve, a review, or a small change made now. A chat has no spec, approval or proof, and is not listed under Features.

| | Default | Can be turned on |
| --- | --- | --- |
| Reading and searching every kodespace folder | Yes | |
| Running commands | No | **Allow commands**: the working folder's declared commands run without asking; anything else asks |
| Editing files | No | **Allow edits**: in any kodespace folder, and every edit asks, with a diff |

- The **working folder** (default: the first folder) is where Claude runs: its `CLAUDE.md` is loaded and its declared commands may run. Changing it starts a new session.
- The **agent** is `assistant` by default, a role agent every kodespace has (kodespaces made before chats get it on their first chat). It answers from the code and cites `path:line`; references open in the editor.
- A chat continues one Claude session across messages, and has its own **budget** (`kodeS.chatBudgetUsd`). The choice to allow commands or edits is told to Claude with the next message.
- While a feature runs, chats can only read. While a chat that may run commands or edit files is answering, no feature starts, and only one such chat answers at a time.
- **Turn into feature** starts New Feature with what was asked and Claude's last answer, when the work needs a plan and proof.

## Spec

The plan Claude produces and the user approves:

| Part | Meaning |
| --- | --- |
| `change`, `why` | The OpenSpec change name (kebab-case, verb first, for example `add-todo-persistence`) and why the change is needed (50 to 1000 characters) |
| `criteria` | What must be true when done, each with an ID, written as an OpenSpec requirement: a `name`, a kebab-case `capability`, `text` stating one behaviour with SHALL or MUST (under 500 characters), and `scenarios` with GIVEN (optional), WHEN and THEN steps. At most 10. |
| `cause` (bugs) | What causes the bug, where in the code, and why. Required by the bug workflow |
| `tasks` | Ordered assignments, each for one folder and one agent. With tests first, a task with `"phase": "test"` writes only the required tests of its folder, before the change |
| `proofs` | For each criterion: the folder's test command, the proof **kind** (`integration` or `ui`), and the exact test IDs that must pass |
| `setup` (optional) | Proof commands to **add** to folder setups, each with its report and the reason it is needed. Used when a folder has a test runner (or a task creates one) but no declared command with a report. |

Rules (for a feature with proof; [without proof](#without-proof), `proofs` is empty and there is no `setup`):

- Every criterion has at least one proof.
- Every proof says how it proves the criterion: `integration` for behaviour checked through code (functions, APIs, services, data, CLIs), or `ui` for UI automation of what a user sees and clicks (for example Playwright).
- Proof commands must declare a report, and must be commands of the folder or ones the spec adds under `setup`.
- An added command can never replace an existing one, writes its report inside the folder, and must be used by a proof.
- The spec stays proportional to the request: normally one task per folder that changes, and no tasks that only run tests, because Kode-S runs them itself.
- With tests first (the bug workflow, or a workflow with `tests_first`), a test task's folder has proofs, at least one task makes the change, and a required test a folder doesn't have yet is written by a test task in that folder.
- The spec is a valid **OpenSpec** change ([Fission-AI/OpenSpec](https://github.com/Fission-AI/OpenSpec), `spec-driven` schema) in strict mode: the rules above for `change`, `why` and each criterion are checked before approval, like every other rule, and a spec that breaks them goes back to the planner.

**OpenSpec files.** Kode-S writes every spec as an OpenSpec change next to `spec.json` in its storage (`openspec/changes/<change>/`): `proposal.md` (Why, What Changes, Impact), `design.md` (tasks with instructions and files, and the proof table), `tasks.md` (numbered checkboxes for the tasks and for each proof, checked as tasks finish and proofs pass) and one delta spec per capability, `specs/<capability>/spec.md`, with `## ADDED Requirements`, `### Requirement:` and `#### Scenario:` blocks. `spec.json` stays the source Kode-S checks and runs. **Export as OpenSpec** copies the change into `openspec/changes/<change>/` of a folder the user picks; it is the only time Kode-S writes into a source folder, and only on that request. New requirements are always written as `ADDED`; a change to requirements an exported project already has must be edited into `MODIFIED` by hand.

**Planning starts from the code that exists.** The planner is told, per folder, which commands can prove criteria today (and which folders can prove nothing yet), and to read each folder's `CLAUDE.md` and skills. It is asked to plan only the gap between the code and the request, and to prove behaviour that already exists with the existing tests' exact IDs.

**Project context.** Before planning, Kode-S indexes each folder locally into a **project map** and a **test inventory**. It reads C#, JavaScript/TypeScript, Python, Java, Kotlin, Scala, Go, Rust, Ruby, PHP, C/C++, Swift, Dart and Elixir, and the project files of their ecosystems. Dependency, build and hidden tool folders (`.venv`, `.vscode-test`, …) and anything the folder's `.gitignore` ignores are left out, with or without Git:
- **Project map:** endpoints (ASP.NET, Express/NestJS/Next.js, FastAPI/Flask/Django, Spring/JAX-RS, Go routers, axum/actix, Rails/Sinatra, Laravel/Symfony, Phoenix), UI routes (React Router, Vue Router, Angular, Next.js, Nuxt, SvelteKit), packages, public signatures and files.
- **Test inventory:** the exact IDs each proof command reported last time, plus the IDs read from test source (xUnit/NUnit/MSTest, Jest/Vitest/Mocha/Playwright, pytest/unittest, JUnit/TestNG, Go, Rust, RSpec/Minitest, PHPUnit, GoogleTest/Catch2, XCTest, Dart, ExUnit), written the way each runner's report names them.

Both go into the planning prompt, so the planner reads only the files it needs to confirm details. Each task in the spec lists the **files** its agent starts from: the files it changes or creates (with line ranges, and `new` for new files) plus at most three to read for patterns, and a **size**. `CLAUDE.md`, `.claude/` files and files in other folders are dropped from the list, because they load anyway or belong to another task. The task prompt opens with those files and the folder's map.

**Spec check.** Kode-S validates the planner's spec against the folders as they are, including two checks against the context:
- Every task file exists unless marked `new`.
- A proof in a folder that no task changes names a test that exists there today. If it can't be approved (an unknown command, a criterion without proof, a missing test ID, no JSON), the problems are sent back to the planner in the same session, up to two times, before the feature is blocked with the reasons. A spec with no tasks is not sent back: it is the planner's answer that nothing needs to change (the request is already met, or the user declined the work), so the feature stops at once with "Claude found nothing to build" and the planner's summary, and the user cancels it or re-plans.

**Approval** first saves any commands the spec adds to the folder setups (they are listed on the approval card and in the spec sheet), then records a hash of the spec, the folder setups, the settings of the agents the spec uses (and the MCP servers they use), whether the feature is implemented without proof, and whether its tests come first. If any of them changes, implementation stops and the spec needs approval again. Folder `.claude/` files are source and are not part of the hash.

## Task run

One agent session, in one folder, for one task, for planning, or for one repair diagnosis. Kode-S records each run's session ID, status, cost and short handoff (the summary the agent leaves for later tasks). A finished task is never run again on Continue. An interrupted task resumes its session when the session is still available, and otherwise starts a new session told to complete the partial work.

Agents never share a session. Each planning run, task and diagnosis starts its own, and what one run needs from another reaches it through the code on disk, the spec, the earlier tasks' handoffs and the project map. Sessions continue in these cases:

| Run | Continues |
| --- | --- |
| Spec correction (Kode-S sends the spec back) | the planning session |
| Continue after an interruption | the interrupted task's session |
| Repair fix | the newest completed task or fix session in that folder by that agent, which already knows the code (a new session when there is none, or it has expired) |
| A chat message | the chat's session |

## Proof

After the tasks finish, Kode-S runs each folder's `verify` commands, then each proof command:

1. It deletes old report files first, so a stale report can't count.
2. It checks that every required test ID is present and passed.
3. It records a fingerprint of the source files, excluding generated folders.

A source change during proof invalidates the result. A change after a pass marks the feature **stale**.

## Repair

When proof fails, Claude first diagnoses the failure read-only, then a fix is applied, then proof runs again. Each cycle must try a different approach; a diagnosis that repeats an earlier strategy is rejected without a fix and still counts as a cycle. The budget is three cycles per approval by default; `kodeS.maxRepairCycles` sets it from 0 to 10, and 0 turns automatic repair off (the feature fails at the first failed proof, and **Fix failures** still works).

A repair targets only the failures of the last proof: the diagnosis and fix prompts list the failing commands and test IDs and say to make the smallest change that makes them pass, without re-implementing the feature, redoing other tasks, refactoring or touching unrelated files.

**Fix** is a repair the user asks for (from the chat or `Kode-S: Fix Failures`) when the last proof failed. It runs one diagnosis and one fix for those failures, guided by the user's optional note, then one proof. It does not count toward the three automatic cycles, and no automatic cycles follow it.

## Agent request

Something Claude needs from the user while it works:

- **Permission**: Claude wants to use a tool that is not pre-approved, either by Kode-S or by the folder's own `.claude/settings.json`. Examples are a shell command outside the declared commands, or an edit outside the kodespace. The user can allow it once, allow matching calls for the rest of this task, deny it with an optional message that Claude reads, or stop the task.
- **Question**: Claude asks one to four multiple-choice questions. The user picks options or types their own answer.

Every request is answered by an explicit user action. Kode-S never answers on the user's behalf and never replays a request after a restart.

## Cost

Each task run reports its token usage and cost. A run that resumes a session (a spec correction, or a task continued after a stop) is charged only for what it added: the runtime reports the session's total, so Kode-S subtracts what earlier runs of that session already recorded, and raises that run's limit by the same amount. Kode-S sums the run costs per feature, shows them, and stops a task when the per-task limit is reached. A feature becomes **blocked** when its budget is spent, and the user can raise the budget and continue.
