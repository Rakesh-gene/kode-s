# Changelog

## Unreleased

- **A chat's answer is saved when it ends.** A chat queues its transcript writes; the answer could end before the last of them reached the disk, so another window (or a chat reopened at once) could miss the end of the answer and its cost. An answer now ends only once its transcript is stored.

## 0.2.13

- **Activity is written in order and read in full.** Kode-S writes a feature's and a chat's activity without waiting, so entries could land out of order, a chat opened at once could miss the newest ones, and a trim of a full log could drop an entry written meanwhile. Writes to each log now run one after another, and reading waits for them.

## 0.2.12

- **+ in the Features view starts a new feature, not the selected one.** VS Code passes the selected row to the view's **+** (New Feature) and bug (New Bug Fix) buttons, and Kode-S took it for a description to start from. With a feature selected, for example one you had just cancelled, it created a feature from the row's status text and started planning it at once, and Claude carried on with the selected feature's unfinished changes. The buttons now always open an empty chat.
- **Cancel finishes before it returns.** Cancel now waits until the feature is cancelled and released, so a new feature or a re-plan can start right after it instead of being refused as "another feature is running". A new feature's chat also no longer sends with Enter while another feature runs, which lost the description.

## 0.2.11

- **Bug fixes have their own flow.** **New Bug Fix** (the bug icon in the Features view, or **Bug fix** as the type in a new feature chat) starts the *Bug fix* workflow:
  - A new `investigator` agent finds the root cause read-only. It can run the folders' declared commands to see the failure and read git history to see when it started. Its spec names the **cause**, the correct behaviour, the tests that reproduce the bug and the smallest fix. A bug spec without a cause is sent back.
  - **Reproduce first.** The tasks that write the tests (`"phase": "test"`) run first and write only the tests; their finish check wants those tests to fail. Then Kode-S runs them itself, and every one must exist and **fail** before the fix starts. A test that passes already stops the feature: fix the tests and Continue, re-plan, or **Continue without reproducing**.
  - The fix is told the cause and how each test failed. The proof then shows the same tests pass. The Result tab shows the reproduction before the proof.
  - Existing kodespaces get the `investigator` when they are opened, with the planner's model and effort.
- **Workflows you configure, per kodespace.** A new **Workflows** view lists the built-in *Feature* and *Bug fix* and your own. A workflow sets the agents that plan, implement and diagnose, and turns stages on or off: spec approval (off: a valid spec is approved and implemented at once, unless it adds setup commands), tests first, proof, your review (off: accepted when it passes), its own number of automatic repairs, and planning rules. Built-in workflows can be changed and reset; your own can be renamed and deleted when no unfinished work follows them. The feature chat lets you choose the workflow, and its header shows the workflow's stages. Features made before keep working as *Feature*.
- **Tools for agents.** An agent's form has a **Tools** section. What an agent is given runs without asking:
  - `commands`: run the kodespace folders' declared commands during planning, investigation and diagnosis (`run_command`), with a short result.
  - `git`: read git history (`log`, `show`, `blame`, `diff`, `grep`, …) in any kodespace folder; options that write or run programs are refused.
  - `web`: WebSearch and WebFetch.
  - **MCP servers**: **Add MCP Server** (Agents view) adds a server to the kodespace, from a folder's `.mcp.json` or pasted as JSON, with secrets as `${env:NAME}`. Agents are given servers by name; a variable that is not set blocks the run with its name. A server an agent uses can't be removed, and an approval binds the servers of its agents.
- An agent a workflow uses can't be deleted or renamed until the workflow uses another agent.
- **Work is handed on between agents.** Every task, fix and rework ends with a HANDOFF note, and later runs now get all of them, not just some:
  - **The diagnoser** gets what each task, fix and rework did, and the rework you asked for, so a repair keeps a change you requested instead of "fixing" it back. Before, it started from the failures alone.
  - **A fix in a new session** gets the record of its folder. Tasks added by a re-plan get the notes of fixes and reworks too, not only of earlier tasks.
  - **Your answers to Claude's questions** are kept on the feature. Tasks, fixes and reworks in new sessions, and re-plans, get them. Before, only the run that asked knew them, unless the planner copied them into the spec. The planner is now also told to write every decision into the spec.
  - **A HANDOFF is no longer lost after the finish check.** When the check sent Claude back after it had written its HANDOFF, only the short reply after the fix was kept. Kode-S now keeps the earlier HANDOFF and adds what came after, and Claude is asked to write a complete one again.
  - A task retried in a new session after an interruption is told the interrupted attempt's last message.
- **A feature is done when you accept it.** When the proof passes, or a feature without proof is implemented, it no longer closes on its own. It waits for your review under **Needs you**, with an **Accept** step in the chat:
  - **Accept** closes it (also in the Features view and as **Kode-S: Accept Feature**).
  - **Request rework**: write what should change in the chat's message box (or run **Kode-S: Request Rework**). Claude continues the session that built each of the feature's folders, so it already knows the code, with the same `check` tool and finish check as a task. Kode-S then proves the whole feature again, with automatic repair cycles of its own, and the feature comes back for your review. Without proof, it comes back implemented. A folder the rework left alone is not checked again.
  - A feature you accepted stays accepted when it is only proven again after its source went stale.
  - Rework you asked for is listed on the Result tab.
- **Re-plan continues the feature.** A re-plan, now offered on finished features too, tells the planner which tasks are already implemented. A spec that changes one of them is sent back: before, the changed task was skipped because its ID was done. Only the new tasks run.
- **Fewer failed stages, fewer tokens.** Code → build → prove now catches most failures inside the session that wrote the code:
  - **`check` tool.** Tasks and fixes run the folder's declared commands through Kode-S's own tool (`mcp__kodes__check`): no permission prompt, the same command and report Kode-S's proof uses, and only the failing tests with their messages and the error lines of the output come back, not the whole log.
  - **Finish check.** Before a task or fix may finish, Kode-S runs the folder's verify commands and the tests the spec requires there. If they fail, Claude gets the failures and keeps working in the same session, at most twice (`kodeS.finishChecks`; 0 turns it off). A task followed by another task in the same folder only builds, because some of the required tests are the later task's. Before, failures surfaced only in the final proof, which then cost a diagnosis, a fix and a new proof of every folder.
  - **Spec checked as it is submitted.** The planner submits the spec with a `submit_spec` tool and Kode-S answers at once with anything it can't approve (an unknown command, a criterion without proof, a missing file). Corrections happen in the same turn instead of in correction runs, and the spec is no longer written out twice.
  - **No waiting on shell detours.** File edits through the shell (`sed -i`, `cat > file`, `tee`) and declared commands wrapped in pipes and chains (`npm run build 2>&1 | tail`) used to wait for your approval each time. Kode-S now refuses them at once and tells Claude what to use instead: the Edit and Write tools, or the `check` tool. Other commands still ask you as before.
  - Planners no longer tell tasks not to run their tests.

## 0.2.10

- **A richer chat.** Ask Kode-S and the feature chat now look and feel like a modern AI chat:
  - Claude's answers are formatted: headings, bold and italic, lists (nested, with code inside items), tables, quotes and links. Code blocks have syntax highlighting in your theme's colours, the language and a **Copy** button.
  - Each answer is one block with Claude, the agent or task, and the time; **Copy answer** and the cost appear under it.
  - Tool steps are folded into one line ("Read 3 files, searched 2 times, ran 1 command"), with a spinner and the current step while Claude works. Open it for each step, with links to the files and the commands' output.
  - Answers render as they stream, with a cursor; *Thinking* shows before the first words.
  - Ask Kode-S has a new message box that grows as you type, with the agent, model, reasoning, working folder, Commands and Edits as chips under it and a round Send/Stop button. ↑ brings back your last message, Esc stops an answer, and a new chat offers example questions. A **Jump to latest** button appears when you scroll up.
  - File references in code spans and links open in the editor too, and web links open in the browser.
  - Answers in the chats are signed **Kode-S**, not Claude.

## 0.2.9

- **Company gateway.** **Connect to Claude › Company gateway** sends every Claude call through your company's LLM gateway (`ANTHROPIC_BASE_URL`):
  - **Use the Claude Code extension's settings**: Kode-S gives its Claude runtime exactly what that extension gives it from `claudeCode.environmentVariables`: gateway address, gateway token as a Bearer token (`ANTHROPIC_AUTH_TOKEN`), the gateway's model names, extra headers, and its `HTTPS_PROXY`/`NO_PROXY`. Read each time, never copied.
  - **Enter the gateway address and token**: token in VS Code secret storage, sent as `Authorization: Bearer` or `x-api-key`; more variables in `kodeS.gateway.environmentVariables`.
  - Agents set to Claude Opus, Sonnet or Haiku use the gateway's model of the same family, so existing kodespaces keep working. The runtime's background requests to Anthropic are turned off.
  - Check Setup, run errors and the log name the gateway; a rejected token says which variable was sent and from where. **Update API Key** replaces the gateway token, or says where to change it.
- **Fixed:** when Kode-S chose the proxy (`kodeS.proxy`, `http.proxy` or the system proxy), it replaced `NO_PROXY` instead of adding to it, so hosts meant to be reached directly went through the proxy.
- Network advice no longer tells you to ask IT about api.anthropic.com when the runtime was going to a gateway.
- The status bar shows Kode-S's state as soon as VS Code starts, instead of after the menus are updated.

## 0.2.8

- **Works behind corporate proxies.** The Claude runtime is a separate program and never got VS Code's proxy, so behind a proxy Check Setup and every run failed to reach Claude. Kode-S now gives the runtime a proxy from the new `kodeS.proxy` setting, VS Code's `http.proxy`, the `HTTPS_PROXY` environment variable, or the Windows or macOS proxy settings.
- **Clear network errors.** Check Setup reports a failed connection in seconds instead of after minutes of retries. It names the proxy the runtime used and says what to change: the proxy address, a proxy password, a PAC script the runtime can't use, or a company certificate. Runs that fail on the network say the same.
- **Download the runtime from a company registry.** `kodeS.runtimeRegistry` points the one-time download at an npm mirror (Artifactory, Nexus, …), and **Kode-S: Install Claude Runtime from File…** installs a package fetched with `npm pack`. Both are checked against the pinned hash.
- The runtime's certificate and client-certificate settings (`CLAUDE_CODE_CERT_STORE`, `CLAUDE_CODE_CLIENT_CERT`, `CLAUDE_CODE_CLIENT_KEY`, `CLAUDE_CODE_CLIENT_KEY_PASSPHRASE`) are passed on instead of being removed with other Claude variables.

## 0.2.7

- **Update the API key after connecting.** **Kode-S: Update API Key** goes straight to the masked key input and replaces the saved key, then checks it (Escape keeps the saved key). It is linked from the **Provider** setting in Settings (Extensions › Kode-S) and listed in the Folders view's **…** menu with Change Credentials and Remove API Key.

## 0.2.6

- **Choose the model and reasoning effort per chat.** **Model** and **Reasoning** in the chat header override the agent's for that chat only; *Agent's* goes back to the agent's. The session continues and the change is noted. A model the runtime does not offer stops the message with what to do, and a newly chosen model that fails keeps the conversation instead of starting over.
- The model list is looked up in the background: chats open at once, a failed lookup is not retried for ten minutes, and a lookup gives up after 30 seconds. When the runtime can't list models, Model is a text box.
- Open chats update when an agent is edited.

## 0.2.5

- **Ask Kode-S: chats about your folders.** A new **Chats** view and chat panel for questions and small changes, outside the feature workflow:
  - **Ask Kode-S**, **Ask Kode-S About This** (Folders view) and **Ask Kode-S About Selection** (editor) open a chat. Claude reads every kodespace folder, gets their project maps, and follows their `CLAUDE.md` and skills.
  - Read-only by default. **Allow commands** and **Allow edits** are per chat. Every edit, and every command that is not declared, waits for your approval in the chat, with **View diff** for edits.
  - Follow-ups continue the conversation. File references in answers open the file at that line. Each chat has a budget (`kodeS.chatBudgetUsd`, default $2) and a Stop button.
  - **Turn into feature…** starts New Feature from the chat.
  - Chats are saved with the kodespace; rename and delete them in the Chats view.
  - A new `assistant` agent (medium effort) answers chats; kodespaces made earlier get it on their first chat.
- **The number of automatic repairs is a setting.** `kodeS.maxRepairCycles` (default 3, up to 10) sets how many diagnose-and-fix cycles run after a failed proof. `0` turns automatic repair off: the feature stops at the first failed proof and **Fix failures** is up to you. A repair that repeats an earlier strategy is rejected and counts as a cycle.
- **Repairs continue the session that wrote the code.** A repair fix now continues the session of the task (or earlier fix) that last worked in that folder with that agent, so it starts from what it already knows instead of re-reading the code. If that session has expired, the fix starts a new one as before.
- Requests show paths as `folder/path` instead of full paths, and the Requests view no longer repeats the tool name.
- **Implement a feature without proof.** Folders no longer need build and test commands before you can plan:
  - Check **Without proof** when you describe a feature. It starts checked when a folder is not set up.
  - On a feature that stopped, including one whose planning stopped for folder setup, click **Continue without proof**.
  - Claude plans and implements as usual, but Kode-S runs no build or tests, and the feature ends as **implemented, not proven**.
  - **Add proof** later re-plans the proofs once the folders are set up. Finished tasks are not redone.
- Fixed: the feature chat could stay in its "Claude is working" state after a run ended, until something else refreshed it.
- Fixed: the chat header repeated the status ("awaiting approval · awaiting approval").

## 0.2.4

- **The starting agents have real instructions.** A new kodespace's `planner`, `coder` and `diagnoser` now come with a meaningful description (which the planner reads when it assigns tasks) and detailed role instructions appended to their system prompt. Edit them like any agent. Existing kodespaces are not changed, because agent settings are part of what an approval binds.
- **Runs use each folder's own CLAUDE.md, skills and subagents.**
  - The planner now gets each skill and subagent with what it is for. It is told to plan the change the way the folder's CLAUDE.md says, and to name the skills and subagents that fit in the task instructions.
  - Task and repair runs get a "This folder's own Claude setup" section: follow CLAUDE.md, load the skills that cover the work, and delegate matching parts to the folder's subagents.
  - The diagnoser uses CLAUDE.md and the skills to find the cause, and names the subagents the fix should use.
- The agent form's Instructions box is taller.

## 0.2.3

- Fixed: **Add Agent** failed with "Cannot read properties of undefined (reading 'model')" when an agent was selected in the Agents view. It now always opens the New agent form.

## 0.2.2

- **Fixed: some API keys could not be entered.** A key in a format Kode-S did not recognise was blocked, although the message said Enter would use it. Now it is only a warning, spaces and line breaks picked up when pasting are removed, and a Claude subscription token (`sk-ant-oat…`) is explained instead of failing later.
- Fixed: Git markers were missing for folders reached through a symlink or a Windows short path.
- Fixed: the Claude runtime download could start without its progress notification when two requests for it came at once.

## 0.2.1

- **Kodespaces are saved by name and can be reopened.** **Open Kodespace** lists every kodespace you made, in any window, with its folders; pick one to open it here. Creating a kodespace no longer replaces the open one. The Folders view's **…** menu has Open, Create, Import from File, Close, Delete and **Show Where Kodespaces Are Saved**.
- A kodespace open in one window is not opened in another by accident, so two windows never run the same features.
- Kodespaces from earlier versions are moved over on first start, with their features and setups.
- **One Add Folder button.** It lists this window's open folders that are not in the kodespace yet, with **Browse…** for any other local folder (replacing the separate Add Open Workspace Folders button).

## 0.2.0: first public preview

- **One small package for every platform.** The extension is about 1.6 MB instead of 164 MB per platform. Anthropic's Claude runtime is downloaded once, on first use, from registry.npmjs.org and checked against the hash recorded at build time. `kodeS.claudeExecutable` uses an installed `claude` instead.
- **Specs follow OpenSpec.** Acceptance criteria are requirements stated with SHALL or MUST, with GIVEN/WHEN/THEN scenarios, checked against OpenSpec's strict rules before approval. The spec sheet shows the scenarios, and **Open as OpenSpec** and **Export as OpenSpec** write the spec as an OpenSpec change. Task prompts include the scenarios.
- Amazon Bedrock, Google Vertex AI and Microsoft Foundry are marked as preview.
- Fixed: a closed feature chat no longer reports "Webview is disposed".

## 0.1.x: private builds

- **0.1.9:** **Open Changes** shows a changed file's diff against the last commit, for folders outside the workspace too.
- **0.1.8:** **Cancel feature** in the chat and the Features view. A planner that finds nothing to build stops at once, without paid correction rounds. **Fix** is offered only where it can run.
- **0.1.7:** The Folders view marks files like the Explorer: Git status letters and colors, colored folders, dimmed gitignored entries. Removing a folder releases it at once.
- **0.1.6:** The Folders view lists each folder's files and opens them.
- **0.1.5:** Project maps and setup suggestions for every mainstream language; hidden tool folders and `.gitignore` entries are skipped.
- **0.1.4:** Resumed runs count only their own cost; leaner task file lists.
- **0.1.0–0.1.3:** Kodespaces, agents, folder setup, planning with questions, approval, implementation with permission requests, proof from test reports (integration and UI automation), repairs, budgets, the feature chat, project maps and test inventories.
