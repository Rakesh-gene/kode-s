# Milestones

The work is split into small vertical slices. Each slice ends with something that runs and must meet its acceptance criteria before the next one starts.

| Slice | Change | Acceptance criteria |
| --- | --- | --- |
| **M0: Skeleton** | Extension scaffold, esbuild, Vitest, `@vscode/test-electron`, CI on Windows/macOS/Linux. Activity bar container, an empty Folders tree, the output channel. | The extension activates in the Extension Development Host, and the Folders tree lists the open workspace folders. CI is green on all three platforms. |
| **M1: Credentials** | Connect to Claude flow, `SecretStorage`, provider settings, Check Setup | An API key entered in the masked input is stored only in secret storage, survives a reload, and can be removed. Check Setup reports a working key, an invalid key and a missing runtime with distinct, actionable messages. A test confirms the key appears in no file, log or webview message. |
| **M2: Kodespace, agents, folder setup** | Kodespace (create/open, add/remove folders), Agents tree and editor, SetupDiscovery, Folder setup panel, Store, CommandRunner, **Try commands** | A kodespace with a workspace folder and an outside folder is saved in extension storage, and removing a folder deletes nothing. Agents can be added, edited and deleted. The model list comes from the runtime, and an agent used by a spec can't be deleted. Folders with `.claude/` configuration show the badge and list their skills. For an npm folder and a .NET folder, the suggestions match their project files. Discovery runs nothing. Saved setups live outside the folders. Try commands streams output, enforces timeouts and kills process trees on cancel. A healthy dependency check causes zero installs. |
| **M3: Proof** | ProofChecker (reports, required IDs, fingerprints) | Tests with real commands in temporary folders: missing, skipped, failed or duplicate IDs fail. An old report is deleted before the run. A source change during proof fails it. A change after a pass gives **stale**. |
| **M4: Claude adapter** | ClaudeAdapter behind `AgentAdapter`: options, streaming, `canUseTool`, questions, cancel, budget, resume | Adapter tests with recorded streams verify the options for read-only and write runs:
- cwd and `additionalDirectories` (the other kodespace folders);
- `settingSources: ['project', 'local']`;
- the agent's model, effort and instructions;
- tools, `acceptEdits` and scoped `Bash(...)` rules;
- deny rules for storage and other folders;
- no bypass modes;
- the key only in the child process environment.

A live check confirms the tool name skills need in read-only runs. It also confirms that a skill defined only in another kodespace folder is available, and that a folder's `.claude/settings.json` allow rule pre-approves its command. They also verify allow/deny/stop decisions, question answers keyed by question text, cancel, a budget stop and resume by session ID. A manual check runs one read-only planning run with a real key. |
| **M5: Plan and approve** | Coordinator planning, spec validation, question form, Spec tab, approval hash, Features tree | With a scripted agent: description → (question answered) → spec → awaiting approval. An invalid spec gives a clear blocked reason. Spec JSON wrapped in prose or a code fence is accepted. Editing the spec invalidates approval. Approving does not start work. |
| **M6: Implement and requests** | Task execution, Activity tab, Requests tree, notification, modal, Continue, Cancel, cost display | A scripted permission request shows the full tool input and round-trips each decision. A closed modal leaves the request pending. *Allow for this task* answers only identical later calls in that run. No `.claude/settings.local.json` is ever written. Continue skips finished tasks and resumes an interrupted one. Cancel stops the agent and its commands. Cost totals match the per-run results. |
| **M7: Verify, repair, result** | Proof phase, repair loop (three cycles; a setting since 0.2.5), budgets, Result tab, status bar | A failing proof is repaired to a pass. Three distinct failures leave the feature **failed** with its reason. A repeated strategy is rejected. An exhausted budget leaves the feature **blocked**, and Raise budget and continue works. The Result tab matches the stored feature state. |
| **M8: Live qualification** | Per-platform `.vsix` packaging and a recorded live run | On a clean machine without the `claude` CLI, with only an API key, "Add a multiply(a, b) function" goes from description to **passed** on a disposable npm folder using only the UI. A disposable two-folder project (API and web) passes a cross-folder feature. Its tasks use two agents with different models and effort, the web folder's `CLAUDE.md` rule is followed, a skill from the API folder is used by the web task, and at least one permission request is answered through the modal. The same runs pass with `kodeS.claudeExecutable` set. Results and costs are recorded in `docs/validation.md`. |

## Delivered since version 1

Built from user testing after the milestones above; details are in [progress.md](progress.md).

| Version | Change |
| --- | --- |
| 0.2.0 | Marketplace publishing (publisher RakeshRajaiah), one 1.6 MB VSIX for every platform, runtime downloaded on first use, OpenSpec specs |
| 0.2.1 | Kodespaces saved by name and reopened from any window |
| 0.2.4 | Detailed instructions for the starting agents; runs told to use each folder's `CLAUDE.md`, skills and subagents |
| 0.2.5 | Features without proof; **Ask Kode-S** chats (read-only, commands and edits with approval); repair fixes continue their session; configurable repair cycles |
| 0.2.6 | Model and reasoning effort chosen per chat |
| 0.2.7 | **Update API Key**: replace the saved key from Settings, the Folders menu or the Command Palette |
| 0.2.10 | A richer chat: markdown answers, highlighted code with Copy, folded tool steps, streaming with a cursor, a new message box; chats answer as Kode-S |
| 0.2.9 | Company gateway: the Claude Code extension's `claudeCode.environmentVariables` or Kode-S's own gateway settings, Bearer token, gateway model names |
| 0.2.8 | Corporate proxies: a proxy for the Claude runtime (`kodeS.proxy`, `http.proxy`, environment, system), network diagnosis in Check Setup and runs, runtime registry mirror and install from file |

## After version 1

- Other agent vendors behind `AgentAdapter`
- Optional OS-level sandboxing of the agent's shell commands through the SDK's sandbox settings
- Parallel tasks in different folders
- Remote/WSL support
