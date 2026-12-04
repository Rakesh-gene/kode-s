# User experience

## Surfaces

| Surface | Contents |
| --- | --- |
| **Activity bar: Kode-S** | View container with the five trees below. The title shows the open kodespace. |
| **Folders** tree | One node per kodespace folder: alias, path, setup state (✓ ready / ⚠ no test report / ✗ not set up), and a `.claude` badge when the folder has its own `CLAUDE.md` or `.claude/` configuration. Expanding a folder shows a *Set up commands…* step until the setup is ready, a *Claude configuration* group with its skills, commands and subagents, and then the folder's files and subfolders as the Explorer lists them (folders first, `files.exclude` hidden), so folders outside the workspace can be browsed too. Entries are decorated as in the Explorer: Git status letters and colors (**M** modified, **U** untracked, **A** added, **R** renamed, **!** conflict), folders colored with a dot when they contain changes, dimmed gitignored entries, and a `path • Modified` tooltip. A folder outside Git gets no change letters, and entries its `.gitignore` lists are dimmed. Clicking a file opens it. Directories are read when expanded and refresh when files are created or deleted, including by Claude. Title actions: Add folder, Add open workspace folders, Refresh. Inline actions: Set up, Remove from kodespace. A changed file (in Git) has an inline **Open Changes** button, also first in its context menu: VS Code's diff editor with the last commit on the left (its old path for a rename, empty for a new file) and the file on disk, still editable, on the right, titled `name (HEAD ↔ Working Tree)`. File and folder context menu: Open Changes (changed files), Open to the Side (files), Reveal in File Explorer / Finder, Copy Path. |
| **Agents** tree | One node per agent profile: name, model, effort and role (planner, diagnoser, chats, or used by N tasks). Actions: Add agent, Edit, Duplicate, Delete (blocked for the planner, diagnoser and assistant, and while a spec uses it). |
| **Features** tree | Groups *Active*, *Needs you* (awaiting approval, blocked, failed) and *Done*. Each feature shows its status icon, progress text and cost so far. Expanding it shows tasks (done / running / pending) and proofs (passed / failed / not run). Inline and context actions: *Cancel feature* on every unfinished feature (a running one stops; a cancelled one moves to *Done* and can still be continued or re-planned), and *Fix failures* only where Fix can run. The feature chat offers *Cancel feature* in its header and on the *Stopped* / *Nothing to build* card. |
| **Chats** tree | The kodespace's chats, newest first: title, cost, when last used, and whether the chat may run commands or edit. A spinner and *answering* while Claude answers, with an inline Stop. Title action: Ask Kode-S (`+`). Context menu: Rename, Delete. |
| **Requests** tree | Pending agent requests first, then recent history, from features and chats (chat requests are marked *chat*). Paths show as `alias/path`. The view badge shows the pending count. |
| **Feature chat** (webview) | One panel per feature with the tabs **Chat**, **Spec sheet** and **Result**. A stage bar (Describe → Plan → Approve spec → Implement → Prove → Done) shows where the feature is and highlights the approval gate. The Chat tab is the conversation and the live activity: your messages, Claude's messages as they stream, tool steps, Claude's questions and permission requests (answered with buttons in place), and a card for the next step. A message box at the bottom does what the state allows: describe the feature, ask for changes to the spec sheet, or describe what to fix. |
| **Chat** (webview) | One panel per chat: the conversation with Claude about the folders, with no spec, approval or proof. The header has the title, what the chat may do, the cost against the budget (with a bar), the budget and **Turn into feature…**. Under the message box (which grows as you type) are the chat's settings as chips: the agent (default `assistant`), model, reasoning effort, working folder (whose `CLAUDE.md` loads and whose declared commands may run), **Commands** and **Edits** (you approve each), and a round Send button that becomes Stop while Claude answers (Esc also stops). Each answer is one block: Claude, the label and the time; the answer as markdown (headings, lists, tables, quotes, links; code with syntax highlighting, its language and **Copy**); the tool steps folded into one line with a spinner and the current step while Claude works; and the cost line, with **Copy answer** on hover. Before the first words, *Thinking* shows. File references such as `src/cart.ts:12`, also in code spans and links, open the file at that line; web links open in the browser. A new chat shows example questions to start from. Questions and permission requests are answered in place, as in the feature chat (*Allow for this chat*, *View diff*, *Stop answer*). The feature chat shows its runs the same way, one block per task or agent, with build and test commands marked passed or failed. |
| **Agent form** (webview) | One form to add or edit an agent: name, model (from the runtime's list, or any model ID), reasoning effort, description, instructions, budget and time limit |
| **Folder setup panel** (webview) | Form for reviewing and editing a folder's commands |
| **Status bar** | `$(beaker) Kode-S: implementing 2/3 · $0.84`; `$(bell) 1 request` when Claude is waiting, and clicking it opens the request; `$(key) Kode-S: not connected` until credentials are set |
| **Output channel** | Full command output and diagnostics. Keys are never printed. |

Product wording follows Anthropic's branding rules: Kode-S never presents itself as "Claude Code". In chats the one answering is **Kode-S** (it runs on Claude); descriptions of the feature workflow say that Claude plans and implements and Kode-S runs the build and tests.

## Main flow

1. **Connect.** The welcome view shows **Connect to Claude** when no credentials are set. Choose:
   - **API key**: a masked input box; the key is saved to VS Code secret storage and checked with a minimal call.
   - **Company gateway**: *Use the Claude Code extension's settings* (offered when `claudeCode.environmentVariables` has `ANTHROPIC_BASE_URL`; shows the gateway host and the variable names, never the token), or *Enter the gateway address and token* (address, masked token saved to secret storage, Bearer or x-api-key).
   - **Amazon Bedrock / Google Vertex AI / Microsoft Foundry**: a short form for region, project or resource; the existing cloud credentials on the machine are used.

   **Kode-S: Update API Key** goes straight to the masked input and replaces the saved key (Escape keeps it). **Kode-S: Change Credentials** (choose the provider again) and **Kode-S: Remove API Key** are always available. The Folders view's **…** menu lists all three when they apply, and the `kodeS.provider` setting links to them in the Settings editor.
2. **Kodespace.** **Create kodespace** asks for a name and offers the open workspace folders as checkboxes. **Add folder** accepts any other local folder and suggests an alias. A new kodespace starts with the `planner`, `coder` and `diagnoser` agents, using the defaults from settings, and the `assistant` for chats (at medium effort).
3. **Agents.** **Add agent** or **Edit** (the pencil on an agent) opens the agent form with every field on one page:
   - name and a one-line description (the `planner` and `diagnoser` keep their names; their model and effort can change);
   - model, from the models the runtime reports (↻ asks again), or *Other model ID…*;
   - reasoning effort;
   - optional instructions, budget per run and active-time limit.

   Errors appear next to the field; **Save** keeps the form open so further changes can be made.
4. **Folder setup.** The panel's **Project context** section shows:
   - what Kode-S indexed (files, endpoints, UI routes, tests found in source);
   - the tests each proof command reports today;
   - how many tokens the folder's `CLAUDE.md` and skills add, with a warning when one is large.

   **Collect test inventory** runs the commands that write reports once and records the exact test IDs.

   Each folder needs a setup before a feature with proof can be planned (a feature **without proof** needs none; see [concepts.md](concepts.md#without-proof)). The panel lists suggested commands with checkboxes and editable arguments, plus fields for the dependency check/install pair, the `verify` list and the test report path. A banner explains, before planning, that at least one test command must write a report and why. **Save** stores the setup. Nothing runs until the user clicks **Try commands**, which runs them once and shows the results.
5. **New feature.** `Kode-S: New Feature` (or `+` in the Features title) opens an empty feature chat that explains the steps. Type the description and press **Plan feature** (the budget field defaults to the setting). The feature appears under *Active* as *planning*, and the chat shows Claude reading the code.
6. **Clarifying questions.** Claude's questions appear in the chat as a card: one button per option (several can be chosen for multi-select questions), *Other…* for typing a different answer, then **Send answers**. *Skip* lets Claude continue on its own judgment. A notification with **Review** also offers the quick-pick form, for when the chat is not open.
7. **Spec sheet and approval.** When planning ends, the chat shows a **Spec sheet ready for your approval** card with the summary and criteria, and the **Spec sheet** tab shows the full sheet: the Why and the OpenSpec change name with **Open as OpenSpec** (the generated proposal, design, tasks and delta specs, from Kode-S storage) and **Export as OpenSpec…** (into `openspec/changes/<change>/` of a chosen folder; also in the Features context menu and as **Kode-S: Export Spec as OpenSpec**), criteria as OpenSpec requirements (name, capability, SHALL text and GIVEN/WHEN/THEN scenarios), tasks with their folders and agents (with each agent's model and effort; a dropdown changes the agent), the proofs with exact test IDs, and the planning cost. **Approve spec** records the approval; it does not start work. To change the plan, type the feedback in the message box (**Request changes**), and Claude re-plans. **Edit spec JSON** opens `spec.json`.
8. **Implement.** **Implement** starts the work and keeps the chat open. The chat streams Claude's messages, skills used, tool steps (file reads, edits, commands) with results, and the running cost; *Tool steps* hides the steps. **Show Activity** (the pulse icon in the Features title, or the status bar while running) opens the running feature's chat from anywhere. Changed files are visible in Source Control.
9. **Permission request.** The chat shows a card with the tool and its input (full input on demand), the folder, the agent and why a request was needed (for example "not a declared command" or "outside the task folder"). Buttons: *Allow once*, *Allow for this task*, *View diff* (for edits), *Stop task*, and *Deny* with an optional message to Claude. A notification with **Review** also opens the modal dialog with the same choices; closing either leaves the request pending.
10. **Verification.** The status reads *verifying*. Each command and proof appears in the chat with its result.
11. **Result.** The Result tab lists each criterion with its proofs, the test IDs and their statuses, failure output, the repairs and fixes (diagnosis, strategy, your note, outcome), links to the stored reports, and the cost per run.
12. **Failures: fix only the failure.** When proof fails, Kode-S first repairs automatically (up to three diagnose-and-fix cycles by default; `kodeS.maxRepairCycles`, 0 for none). Each repair is told to change only what the failing tests need. If it still fails, the chat shows a **Proof failed** card listing the failing tests, and the message box becomes **Fix**: describe what is wrong (optional) and Kode-S runs one targeted diagnosis and fix for exactly those failures, then proves once more. No task is re-implemented and no automatic cycles follow. **Continue** resumes unfinished tasks after a stop; **Re-plan…** changes the spec. When the budget ran out, **Raise budget and continue** appears.

## Chats

For everything that is not a feature: questions about the code, finding things, reviews, and small changes.

1. **Ask Kode-S** (`+` in the Chats view, or the command) opens an empty chat with examples. **Ask Kode-S About This** on a folder or file in the Folders view, and **Ask Kode-S About Selection** in the editor, open one with the reference (and the selected code) already typed, and that folder as the working folder.
2. The first message gives Claude the folders, their project maps and their own Claude setup. Follow-ups continue the same session, so Claude remembers the conversation. If the session can't be continued (for example after a long break), a new one starts with the conversation so far.
3. **Model** and **Reasoning** in the chat header choose the model and reasoning effort for this chat only; *Agent's* (the default) uses the agent's. They change between answers, not during one; the session continues and the change is noted in the transcript. The list is the runtime's models; when the runtime can't list them, Model is a text box (empty for the agent's). Reasoning is off for a model the runtime says has no effort setting. A model the runtime does not offer stops the message with what to do, and if a newly chosen model or effort fails at start, the conversation is kept so another can be chosen.
4. A chat **reads only** by default. **Allow commands** lets Claude run commands: the working folder's declared commands without asking, anything else after you allow it. **Allow edits** lets Claude change files in any kodespace folder, each edit only after you allow it (with **View diff**). Claude is told when these change. While a feature runs, a chat can only read, and while a chat that may act is answering, no feature starts.
5. **Turn into feature…** opens New Feature with what you asked and Claude's last answer as the description, to edit and send.
6. Chats are saved with the kodespace. The budget per chat defaults to `kodeS.chatBudgetUsd`; when it is spent, raise it in the header to continue.

## Commands

All are prefixed `Kode-S:`:

- Setup: `Connect to Claude`, `Update API Key`, `Change Credentials`, `Remove API Key`, `Check Setup`, `Install Claude Runtime from File`
- Kodespace: `Create Kodespace`, `Open Kodespace` (the saved kodespaces, plus Create, Import from File and Show Where Kodespaces Are Saved), `Import Kodespace from File`, `Close Kodespace`, `Delete Kodespace`, `Show Where Kodespaces Are Saved`, `Add Folder`, `Set Up Folder`, `Add Agent`, `Edit Agent`
- Feature: `New Feature`, `Open Feature`, `Show Activity`, `Approve Spec`, `Implement`, `Continue`, `Fix Failures`, `Cancel Feature`, `Re-plan`
- Chat: `Ask Kode-S`, `Open Chat`, `Ask Kode-S About Selection` (and, in the views, Ask Kode-S About This, Rename Chat, Delete Chat, Stop Answer)
- Other: `Show Requests`, `Show Log`

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `kodeS.provider` | `anthropic` | `anthropic`, `gateway`, `bedrock`, `vertex` or `foundry` |
| `kodeS.gateway.source` | `claudeCode` | `claudeCode`: the Claude Code extension's `claudeCode.environmentVariables`, read on every run; `kodeS`: the three settings below |
| `kodeS.gateway.url` / `.auth` / `.environmentVariables` | empty / `bearer` / none | A gateway entered in Kode-S; the token is in secret storage |
| `kodeS.defaultModel` | `claude-opus-5-5` | Model given to newly created agents (D5) |
| `kodeS.defaultEffort` | `high` | Effort given to newly created agents |
| `kodeS.featureBudgetUsd` | `10` | Default budget per feature |
| `kodeS.chatBudgetUsd` | `2` | Default budget per chat |
| `kodeS.maxRepairCycles` | `3` | Automatic repair cycles per approval when proof fails (0 to 10; 0 turns automatic repair off, Fix still works). A rejected repeated strategy counts as a cycle. |
| `kodeS.taskTimeoutMinutes` | `60` | Default active work per task run for agents without their own limit; time waiting on the user is not counted |

Model and effort used by a run always come from that run's agent profile in the kodespace. The two defaults only seed new agents.
| `kodeS.claudeExecutable` | empty | Path to an installed `claude` executable to use instead of the runtime Kode-S downloads on first use (for machines that can't reach registry.npmjs.org) |
| `kodeS.proxy` | empty | The proxy the Claude runtime process uses. Empty: `http.proxy`, then `HTTPS_PROXY`, then the system's fixed proxy (Windows, macOS). A PAC script can't be used by the runtime. |
| `kodeS.runtimeRegistry` | empty | npm registry mirror for the runtime download; the pinned hash is still checked |

Check Setup failures offer the place to fix them: **Connect to Claude** for credentials, **Proxy Setting** and **Show Log** for network failures (the message names the proxy used and what to change), **Install Runtime from File…** and **Registry Mirror Setting** when the runtime can't be downloaded.

The API key is not a setting. It lives only in secret storage; the `kodeS.provider` setting's description links to Update API Key, Change Credentials, Remove API Key and Check Setup.

## Principles

- Notifications never decide anything. They only open the place where the user decides.
- Every state shows its next step: the button for the most likely action sits at the top of the Feature panel.
- Cost is always visible while work is running.
- Kode-S uses VS Code's own views for files, diffs, Source Control and terminals instead of building its own.
- Statuses use the same words everywhere (see [concepts.md](concepts.md)).
