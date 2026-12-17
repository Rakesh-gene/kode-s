# Kode-S

Hand a feature to Claude and get back working code in the folders you already have, **proven against its spec** by integration tests or UI automation that Kode-S runs itself.

> **Preview.** Kode-S works end to end, but it is new: expect rough edges and please report them in [Issues](https://github.com/Rakesh-gene/kode-s/issues). Kode-S is an independent project and is not affiliated with or endorsed by Anthropic.

![The feature chat: Claude has planned the feature and the spec sheet waits for approval](media/screenshots/approval.png)

```text
describe a feature → Claude plans a spec (OpenSpec) → you approve it
  → Claude implements it in your folders, writing the tests the spec names
  → Kode-S runs your build and those tests and reads their reports
  → passed / failed (after automatic repair cycles, three by default) / blocked
  → you review it: Accept, or ask for rework and Claude continues where it stopped
```

Bugs follow their own flow: **New Bug Fix** has Claude find the cause, write tests that reproduce the bug and **fail** first, and only then fix it, so the passing tests show the fix works.

For questions about your code and small changes, **Ask Kode-S** opens a chat instead, with no spec or proof.

## What you get

- **A spec you approve before anything changes.** Claude reads your code read-only and writes a spec sheet: acceptance criteria as [OpenSpec](https://github.com/Fission-AI/OpenSpec) requirements with GIVEN/WHEN/THEN scenarios, tasks per folder and agent, and for every criterion the exact tests that must pass. Nothing is written until you click **Approve spec**. Specs can be exported as an OpenSpec change into any folder.
- **Proof, not promises.** A feature passes only when your build passes and every test ID the spec names is present once in a fresh test report and passed. What Claude says about its own work never counts. Failures get automatic repair cycles (three by default, `kodeS.maxRepairCycles`), each continuing the session that wrote the code, then **Fix** with your note. When a folder has no tests yet, a feature can be implemented **without proof** and proven later.
- **Done when you say so.** A feature that passed (or was implemented without proof) waits for your review under **Needs you**. **Accept** closes it. To change anything, write it in the chat and press **Request rework**: Claude continues the session that built each folder, Kode-S proves the feature again, and it comes back for your review. **Re-plan** is there for a change of scope, and keeps the tasks already done.
- **Claude checks its own work first.** While it works, Claude runs the folder's declared commands through Kode-S's own `check` tool: no permission prompt, and only the failing tests and error lines come back. Before a task or fix may finish, Kode-S runs the folder's build and the spec's tests itself and sends any failures straight back (twice at most, `kodeS.finishChecks`), so most failures are fixed in the same session instead of in a repair cycle. The planner submits its spec through a tool that checks it at once, so a spec Kode-S can't approve is corrected in the same turn.
- **Bug fixes that prove themselves.** **New Bug Fix** starts the *Bug fix* workflow: an `investigator` agent finds the root cause read-only (it can run your tests and read git history to see the failure and when it started) and plans the tests that reproduce the bug and the smallest fix. Those tests are written first, and Kode-S checks they **fail** before the fix starts. Then the fix makes them pass.
- **Workflows you configure.** The **Workflows** view holds each kodespace's ways of working: the built-in *Feature* and *Bug fix*, and your own. A workflow names the agents that plan, code and diagnose, and turns stages on or off: spec approval, tests first, proof, your review, the number of automatic repairs, and instructions for the planner. A *Quick change* workflow, for example, can approve its spec and accept passing work on its own.
- **Tools for your agents.** Give an agent read-only git history, your folders' build and test commands in planning and investigation, web search, or the MCP servers you add to the kodespace (from the folders' `.mcp.json`, or your own, with secrets as `${env:NAME}`). What an agent is given runs without asking.
- **Several folders and agents.** A *kodespace* groups the folders a feature may touch (an API and a web app, say), each with its own commands. Agents have their own model, effort, instructions, budget and time limit. Each folder's `CLAUDE.md`, skills and `.claude` settings apply to runs in it.
- **You decide.** Every command Kode-S did not pre-approve, every edit outside the task's folder and every question from Claude comes to you, with **Allow once**, **Allow for this task** or **Deny**.
- **See what changed.** The Folders view lists each folder's files the way the Explorer does, including folders outside your workspace, with Git's change letters and colors, dimmed gitignored files, and **Open Changes** for a side-by-side diff.
- **Budgets.** Every feature has a budget (US$10 by default) and every run shows its cost and tokens.

![The spec sheet: requirements with scenarios, tasks and the tests that prove them](media/screenshots/spec-sheet.png)

![The Folders view with Git markers, and Open Changes on a modified file](media/screenshots/folders-diff.png)

## Requirements

- VS Code 1.140 or later, in a trusted workspace.
- An **Anthropic API key** from the [Claude Console](https://platform.claude.com/). Usage is billed to your own account. Or your **company's LLM gateway** (`ANTHROPIC_BASE_URL`), for example the one the Claude Code extension is set up with. Amazon Bedrock, Google Vertex AI and Microsoft Foundry can be chosen too; they are in preview and not yet verified.
- Internet access to `registry.npmjs.org` **once**: the first time Kode-S needs Claude, it downloads Anthropic's Claude runtime (about 150 MB) and checks it against the hash Kode-S was built with. Behind a firewall that blocks it, see [Behind a corporate proxy or firewall](#behind-a-corporate-proxy-or-firewall). You don't need to install the `claude` CLI otherwise.
- For proof, in each folder, a test command that writes a report: Vitest/Jest JSON, Playwright JSON, JUnit XML, TRX, Mocha, RSpec or Dart JSON. Folder setup suggests one from your project files (npm, .NET, Python, Java, Go, Rust, Ruby, PHP, C/C++, Swift, Dart, Elixir) and explains what's missing. Without these commands you can still have a feature implemented [without proof](#without-proof).
- Git is optional. It is used for the change markers and **Open Changes** in the Folders view.

## Get started

1. Install Kode-S from the Marketplace.
2. Run **Kode-S: Connect to Claude** and paste your API key. It is stored only in VS Code secret storage. Kode-S checks it with one small call (and downloads the runtime the first time). To replace the key later, run **Kode-S: Update API Key**, or use the links under **Provider** in Settings (Extensions › Kode-S) or the Folders view's **…** menu. If your company sends Claude traffic through a gateway, choose **Company gateway** instead (see below).
3. Run **Kode-S: Create Kodespace** and choose the folders a feature may touch. **Add Folder** adds any other local folder. Kodespaces are saved by name: **Open Kodespace** lists them in any window.
4. Expand each folder in the **Folders** view and click **Set up commands…** to review its build and test commands. **Try commands** runs them once so you can see they work.
5. Run **Kode-S: New Feature** and describe what you want. Answer Claude's questions, review the spec sheet, click **Approve spec**, then **Implement**.
6. Follow the work in the chat. Answer permission requests there. When the proof passes, the changes are in your folders and in Source Control.
7. Review the changes. Click **Accept** when they are what you want, or describe what should change and press **Request rework**.

For questions and small changes, use **Ask Kode-S** instead (see below).

## Fix a bug

Run **Kode-S: New Bug Fix** (the bug icon in the Features view), or choose **Bug fix** as the type in a new feature chat, and describe what you did, what happened and what you expected.

1. The `investigator` looks for the cause, read-only. It can run your folders' declared commands to see the failure and read git history, and may ask you questions.
2. Its spec names the **cause**, the correct behaviour, the tests that reproduce the bug and the fix. You approve it.
3. The tests are written first. Kode-S runs them, and every one must **fail**: that proves they reproduce the bug. If one passes already, the feature stops so the tests can be fixed (or you can **Continue without reproducing**).
4. Claude fixes the cause, and Kode-S proves the tests pass now. You review and accept it as for a feature.

The Result tab shows the reproduction next to the proof: how each test failed before the fix, and that it passes after.

## Workflows and agent tools

The **Workflows** view lists the kodespace's workflows. Click one to change it, or **+** to add your own (a kind of *feature* or *bug*, with its own title):

| Setting | Meaning |
| --- | --- |
| Plans, Implements, Diagnoses failures | The agents that plan the work, write it (tasks may still name another agent), and diagnose failed proofs |
| You approve the spec | Off: a valid spec is approved and implemented at once (a spec that adds commands to a folder setup still waits for you) |
| Tests first (for bugs: Reproduce the bug first) | The required tests are written first and must fail before the change |
| Proven by tests | Off: new work starts without proof |
| You accept the finished work | Off: work is accepted as soon as it passes |
| Automatic repair cycles | For this workflow (empty: `kodeS.maxRepairCycles`) |
| Planning rules | Added to the planning prompt |

Built-in workflows can be changed and reset, but not deleted. The chat for new work lets you choose the workflow, and its header shows the workflow's stages.

In an agent's form, **Tools** gives the agent `commands` (run the folders' declared commands in planning, investigation and diagnosis), `git` (read-only git history), `web` (WebSearch and WebFetch) and MCP servers. **Add MCP Server** in the Agents view adds a server to the kodespace, from a folder's `.mcp.json` or pasted as JSON; write secrets as `${env:NAME}` and set them in VS Code's environment. The tools an agent is given run without asking in its runs.

## Ask Kode-S

Not everything is a feature. **Ask Kode-S** (`+` in the **Chats** view) opens a chat about your kodespace folders: how sign-in works across the API and the web app, where the order total is calculated, what a change would involve, or a review of a file. There is no spec, approval or proof. **Ask Kode-S About This** on a folder or file in the Folders view, and **Ask Kode-S About Selection** in the editor, start a chat about it.

- Kode-S answers (running on Claude) and only reads, unless you turn on **Commands** (your declared commands run; anything else asks) or **Edits** (every edit asks, with a diff), under the message box.
- Answers are formatted as they are written: headings, lists, tables, and code with syntax highlighting and a **Copy** button. File references, such as `src/cart.ts:12`, open the file at that line.
- What Kode-S looked at is folded into one line per step of work ("Read 3 files, searched 2 times"); open it to see each file, search and command, with its output.
- The agent, model, reasoning effort and working folder are chosen under the message box. Enter sends, Shift+Enter adds a line, ↑ brings back your last message, and Esc stops an answer.
- Follow-up messages continue the conversation. Chats are saved with the kodespace and listed in the Chats view.
- When the answer turns into real work, **Turn into feature…** starts New Feature from the chat, to plan, approve, implement and prove it.

## How proof works

Each acceptance criterion in a spec names its proof:

| Kind | Used for | Typical report |
| --- | --- | --- |
| `integration` | Behaviour checked through code: functions, APIs, services, data, CLIs | Vitest/Jest JSON, JUnit XML, TRX |
| `ui` | Behaviour a user sees and clicks through | Playwright JSON |

Before a proof, Kode-S deletes old reports, runs the folder's build and the named test commands, reads the fresh reports, and checks that every named test ID is present exactly once and passed. It records a fingerprint of the source, so a passed feature whose code changes later shows as **stale** until it is proven again.

### Without proof

When a folder has no build or test commands yet, or you just want the code written, check **Without proof** when you describe the feature (it starts checked when a folder is not set up), or click **Continue without proof** on a feature that stopped. Claude still plans the feature, you still approve the spec, and Claude implements it, but Kode-S runs no build or tests: the feature ends as **implemented, not proven**, and checking the changes is up to you. Later, set up the folders and click **Add proof**: Claude re-plans the proofs and writes any tests still missing, without redoing the finished tasks, and Kode-S proves the feature as usual.

## Data and privacy

- **What Claude sees.** The feature description, your answers, a local project map of each folder (file paths, endpoints, UI routes, signatures and test names, never file contents), and the files Claude reads or edits while it plans and implements. Requests go to Anthropic's API, or to your cloud provider if you chose one. Secret-looking files and files your `.claude` settings deny are left out of the maps.
- **Your API key** is kept in VS Code secret storage and passed only to the runtime process. It is never written to settings, files, logs or the chat, and activity text is redacted of it.
- **Kode-S's own data** (kodespaces, specs, chats, reports, costs) lives in VS Code's extension storage, not in your folders: one folder per kodespace under `globalStorage/rakeshrajaiah.kode-s/kodespaces/` in your VS Code user data. **Show Where Kodespaces Are Saved** opens it. Your folders change only through edits and commands you approved, the test commands in your folder setup, and **Export as OpenSpec** when you use it.
- **No telemetry.** Kode-S sends nothing anywhere except to Claude (as above) and, once, to `registry.npmjs.org` for the runtime.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `kodeS.provider` | `anthropic` | Where Kode-S reaches Claude: `anthropic`, `gateway`, `bedrock`, `vertex` or `foundry` (the last three in preview) |
| `kodeS.gateway.source` | `claudeCode` | For a gateway: the Claude Code extension's `claudeCode.environmentVariables`, or `kodeS` (the settings below) |
| `kodeS.gateway.url`, `kodeS.gateway.auth`, `kodeS.gateway.environmentVariables` | empty, `bearer`, none | A gateway entered in Kode-S: its address, how it takes the token (the token itself is in secret storage), and extra variables such as the gateway's model names |
| `kodeS.bedrock.region`, `kodeS.vertex.projectId`, `kodeS.vertex.region`, `kodeS.foundry.resource` | empty | Cloud provider details (set by **Connect to Claude**) |
| `kodeS.defaultModel` | `claude-opus-5-5` | Model given to newly created agents |
| `kodeS.defaultEffort` | `high` | Effort given to newly created agents |
| `kodeS.featureBudgetUsd` | `10` | Default budget per feature, in US dollars |
| `kodeS.chatBudgetUsd` | `2` | Default budget per chat, in US dollars |
| `kodeS.taskTimeoutMinutes` | `60` | Active work per task run or chat answer; time waiting on you is not counted |
| `kodeS.maxRepairCycles` | `3` | Automatic repair cycles after a failed proof (0 to 10; 0 turns automatic repair off, **Fix** still works). A workflow can set its own |
| `kodeS.finishChecks` | `2` | How many times Kode-S's build-and-test check may send a finishing task or fix back to work (0 to 5; 0 turns it off, the `check` tool stays) |
| `kodeS.claudeExecutable` | empty | An installed `claude` to use instead of the downloaded runtime |
| `kodeS.proxy` | empty | The proxy the Claude runtime uses, for example `http://proxy.example.com:8080` (see below) |
| `kodeS.runtimeRegistry` | empty | An npm registry mirror to download the runtime from instead of registry.npmjs.org |

The API key is not a setting: it stays in secret storage. The **Provider** setting links to **Update API key**, **Change credentials**, **Remove API key** and **Check setup**.

## Company gateway

If your company sends all Claude traffic through its own gateway (`ANTHROPIC_BASE_URL`), run **Kode-S: Connect to Claude** and choose **Company gateway**:

- **Use the Claude Code extension's settings**: Kode-S gives its Claude runtime exactly what the Claude Code extension gives it, from `claudeCode.environmentVariables`: the gateway address, the gateway token (`ANTHROPIC_AUTH_TOKEN`, sent as a Bearer token), the gateway's model names (`ANTHROPIC_DEFAULT_OPUS_MODEL` and the others), extra headers, and the proxy settings (`HTTPS_PROXY`, `NO_PROXY`). They are read each time, so a new token there applies to Kode-S too, and Kode-S keeps no copy.
- **Enter the gateway address and token**: for gateways not set up in the Claude Code extension. The token is kept in VS Code secret storage; choose whether it is sent as `Authorization: Bearer` or `x-api-key`. Put the gateway's model names and any other variables in `kodeS.gateway.environmentVariables`.

Agents set to a Claude Opus, Sonnet or Haiku model use the gateway's model of the same family. Kode-S turns off the runtime's optional background requests to Anthropic, so nothing bypasses the gateway. **Check Setup** names the gateway in its messages; **Update API Key** replaces the gateway token (or says where to change it).

## Behind a corporate proxy or firewall

Kode-S makes two kinds of connections, and they are set up differently:

- **The runtime download** (once, about 150 MB) goes through VS Code, so it uses the same proxy as VS Code: `http.proxy`, or the system proxy including auto-config (PAC) scripts. If your network blocks registry.npmjs.org:
  - set `kodeS.runtimeRegistry` to your company's npm registry (Artifactory, Nexus, …), or
  - run the `npm pack` command shown in the error (it uses your own npm settings) and then **Kode-S: Install Claude Runtime from File…**, or
  - set `kodeS.claudeExecutable` to an installed `claude`.

  Whatever the source, Kode-S installs the runtime only if it matches the hash it was built with.
- **Calls to Claude** come from the runtime, a separate program that can't use VS Code's proxy detection. Kode-S gives it a proxy from, in order: `kodeS.proxy`, VS Code's `http.proxy`, the `HTTPS_PROXY` environment variable, or the fixed proxy in the Windows or macOS settings. If your computer gets its proxy from an auto-config (PAC) script, the runtime can't use it: set `kodeS.proxy`. Your IT department can tell you the address.
  - A proxy that needs a password: `http://user:password@host:port` (kept out of the Kode-S log). Proxies that accept only Windows sign-in (NTLM or Kerberos) are not supported by the runtime.
  - A network that inspects HTTPS: the runtime trusts the system's certificate store, so the company's root certificate must be installed there, or set `NODE_EXTRA_CA_CERTS` to a PEM file before starting VS Code. Client certificates use `CLAUDE_CODE_CLIENT_CERT` and `CLAUDE_CODE_CLIENT_KEY`.

**Kode-S: Check Setup** tests the connection. When it fails, it names the proxy the runtime used and what to change. The log (**Kode-S: Show Log**) shows which proxy each check used.

## Commands

All commands are under **Kode-S:** in the Command Palette: Connect to Claude, Update API Key, Change Credentials, Remove API Key, Check Setup, Install Claude Runtime from File, Create Kodespace, Open Kodespace, Import Kodespace from File, Close Kodespace, Delete Kodespace, Show Where Kodespaces Are Saved, Add Folder, Set Up Folder, Add Agent, Edit Agent, Add MCP Server, Add Workflow, Edit Workflow, New Feature, New Bug Fix, Open Feature, Show Activity, Approve Spec, Implement, Continue, Fix Failures, Continue Without Reproducing, Accept Feature, Request Rework, Cancel Feature, Re-plan, Export Spec as OpenSpec, Ask Kode-S, Open Chat, Ask Kode-S About Selection, Show Requests, Review Request and Show Log. The Folders view adds **Ask Kode-S About This** on folders and files, and the Chats view has Rename, Delete and Stop.

## Known limitations

- One feature runs at a time. While it runs, chats can only read, and a chat that may run commands or edit files keeps features from starting until it has answered.
- A feature implemented without proof ends as **implemented, not proven**: nothing was run to check it.
- Amazon Bedrock, Google Vertex AI and Microsoft Foundry have not been verified with live runs yet.
- Change markers and **Open Changes** need Git; folders outside Git show only gitignored entries, dimmed.
- Exported OpenSpec changes add requirements (`## ADDED Requirements`). If your project's OpenSpec specs already have a requirement the feature changes, edit it into `## MODIFIED Requirements` by hand.

## Troubleshooting

- **"Kode-S could not download the Claude runtime"**: the download goes to `registry.npmjs.org` (or `kodeS.runtimeRegistry`) and uses VS Code's proxy settings. Retry with **Kode-S: Check Setup**, or see [Behind a corporate proxy or firewall](#behind-a-corporate-proxy-or-firewall).
- **"Claude could not be reached"**: the runtime's connection failed. The message says which proxy it used; see [Behind a corporate proxy or firewall](#behind-a-corporate-proxy-or-firewall).
- **"The API key was rejected"**: check the key in the Claude Console and run **Kode-S: Update API Key**.
- **Anything else**: **Kode-S: Show Log** opens the full log (command output and diagnostics; keys are never printed).

## Develop

```sh
npm install
npm run typecheck
npm test                  # Vitest: core logic, real commands in temporary folders, recorded SDK streams
npm run test:integration  # VS Code Extension Development Host: commands, views, webviews, request flow, live runtime
npx vsce package          # one VSIX for every platform (about 1.6 MB); the runtime is downloaded on first use
```

Design documents are in [docs/](docs/README.md), and implementation status is in [docs/progress.md](docs/progress.md).

## License

[MIT](LICENSE). Third-party software and its terms are listed in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md). Claude is a trademark of Anthropic PBC.
