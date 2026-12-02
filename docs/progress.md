# Implementation progress

Working log for building Kode-S against [milestones.md](milestones.md). A session that resumes work reads this file first, picks the first unchecked item, and updates the file as items finish.

## How proof is done for Kode-S itself

Kode-S is proven against its own spec the same way it proves user features:

- **Unit and component tests (Vitest)** in `test/unit/` for everything in `src/core/` (no VS Code needed): real child processes and temporary folders, a scripted fake agent, and recorded SDK streams for the Claude adapter.
- **Integration and UI automation tests (`@vscode/test-electron` + Mocha)** in `test/integration/` drive the real extension in an Extension Development Host: activation, views, commands, the API key flow and the request flow.

Commands: `npm test` (unit), `npm run test:integration` (VS Code host), `npm run typecheck`, `npm run build`.

## Status

- [x] M0 Skeleton: activation, views, output channel, esbuild, Vitest, test-electron. CI (`.github/workflows/ci.yml`) runs on Windows, macOS and Linux for every push to https://github.com/Rakesh-gene/kode-s.
- [x] M1 Credentials: SecretStorage key, masked input, remove, Check Setup (no credentials / invalid key / missing runtime), key absent from files, log and webviews.
- [x] M2 Kodespace, agents, folder setup: storage-only state, remove deletes nothing, agents from runtime models, `.claude` badge and skills, npm/.NET/Python/Go/Cargo discovery, Try commands with zero installs when healthy.
- [x] M3 Proof: missing/skipped/failed/duplicate IDs, stale report deleted, source change during proof, stale after pass. Reports: Vitest/Jest, Playwright (UI automation), JUnit, TRX, minimal.
- [x] M4 Claude adapter: options for read-only and write runs, canUseTool decisions, questions, cancel, budget, resume, recorded streams. Live (no billing): bundled runtime starts in the extension host and lists models; an invalid key is reported as invalid.
  - [ ] Live checks that need a real key: Skill tool in read-only runs, cross-folder skill, folder allow rule (see [validation.md](validation.md)).
- [x] M5 Plan and approve.
- [x] M6 Implement and requests (incl. "closed modal leaves the request pending" through the UI).
- [x] M7 Verify, repair (three cycles by default, `kodeS.maxRepairCycles` since 0.2.5; repeated strategy rejected), budgets with raise-and-continue, Result tab, status bar.
- [ ] M8 Live qualification: win32-x64 VSIX builds. The recorded live runs need a real API key and spend, so they wait for the user ([validation.md](validation.md)).

## Log

- 2026-11-10: core done in `src/core/` (types, store, kodespace, setupDiscovery, commandRunner, reports, fingerprint, proofChecker, spec, prompts, coordinator, claudeAdapter, credentials, redact). 64 Vitest tests green (`test/unit/`). Next: VS Code layer in `src/ui/` + `src/extension.ts`, then integration tests in `test/integration/`.

- 2026-11-10: VS Code layer done (`src/ui/`, `src/extension.ts`). 67 Vitest + 22 integration/UI automation tests green. Found and fixed in testing: request IDs reused across runs, cancel racing run start, the lock held during cleanup, and the runtime borrowing an inherited Claude session sign-in (now stripped and checked, T16).

- 2026-11-11: minimum VS Code lowered from 1.144 to 1.140 (`@types/vscode` 1.140.0; there is no 1.143 types package) so the package installs on VS Code 1.143.1. Typecheck, 67 unit tests and 22 integration tests on 1.143.1 (`KODES_VSCODE_VERSION=1.143.1`) green. Installed in the user's VS Code for manual testing.
- 2026-11-11: from user testing: the feature panel is now a chat (describe, questions and permission requests answered inline, spec-sheet approval card, live activity, stage bar, state-dependent message box), agents are added and edited in one form (name, model, effort, …), `Fix` runs one targeted fix of the last proof's failures guided by the user's note, and every repair prompt is limited to the failing tests. `Show Activity` opens the running feature's chat. 71 unit + 26 integration tests green; the chat and agent pages were also driven in headless Chromium (Playwright) with screenshots.
- 2026-11-11: from user testing (a login-page spec that could not be proven): the planning prompt now states per folder which commands can prove criteria (and flags folders that can prove nothing), points to each folder's CLAUDE.md and skills, and asks to plan the gap from existing code and reuse existing test IDs; specs can add proof commands under `setup` (saved on approval); invalid specs are sent back to the planner up to twice (T17). 80 unit + 26 integration tests green.
- 2026-11-11: token reduction, phase 2 (T18):
  - **Step 0:** per-run token usage (input, output, cache read and write, calls, tool calls, result size) in the chat and Result tab. Baseline, from the session transcripts of the earlier login planning run: 5 calls, 85.8k cached and 35.7k cache-write tokens, 4.5k output; 6 Reads (31k characters) and 2 Globs (9.5k characters).
  - **Steps 1–2:** project map and test inventory (`src/core/context/`). The maps of a sample .NET backend and a sample React frontend build in under 0.4 seconds: 13 endpoints and 32 tests, and 4 routes and 9 runner IDs.
  - **Steps 3–4:** maps in the planning and task prompts; `files` and `size` per task; spec check of task files and of tests that must already exist.
  - **Step 5:** context sizes in the setup panel. Both repos are within limits.
  - Tests: 97 unit + 27 integration green, and the pages were driven in headless Chromium.
  - The live comparison needs a run in the user's VS Code (the key is in its secret storage).
- 2026-11-11: from the todo-list run (v0.1.3), version 0.1.4:
  - **Cost of resumed sessions:** a resumed run reported the session's total, so it was counted twice (todo: $0.84 shown, about $0.68 spent; login: $0.87 shown, about $0.69 spent). A resumed run now records only what it added, and its limit is raised by the session's earlier cost. Costs stored before 0.1.4 are not corrected.
  - **Task files:** the planner lists only the files a task changes or creates plus at most three to read; `CLAUDE.md`, `.claude/` and other folders' files are dropped instead of triggering a spec correction (the todo run paid $0.06 for one); the task prompt asks to read each file once and lean on the map.
  - 99 unit tests green.
- 2026-11-11: any repo, version 0.1.5 (T19). From a survey of 23 local repositories:
  - **Listing:** without Git, every folder used to be walked, so kode-s indexed 6,148 files (mostly `.vscode-test`, 35 s) and another repository 19,988 (`.data`, 47 s). Hidden tool folders and `.gitignore` entries are now skipped in the map and the fingerprint: 70 files in 0.25 s and 130 files in 1.2 s.
  - **Languages:** signatures, endpoints, UI routes, manifests and static test IDs for Python, Java, Kotlin, Scala, Go, Rust, Ruby, PHP, C/C++, Swift, Dart and Elixir, plus Express/NestJS/Next.js/Nuxt/SvelteKit/Vue/Angular for JavaScript.
  - **Discovery:** commands with reports for every ecosystem above; mixed folders get both ecosystems' commands; folders without a project file list the subfolders that have one.
  - **Reports:** report folders (Maven, Gradle, Cypress), Mocha, RSpec and Dart JSON, Gradle's `name()` test names.
  - **Live:** a Python project proven through ProofChecker with real pytest (failing, then passing after a fix). Other toolchains (Java, Go, Rust, Ruby, PHP, C++, Swift, Dart, Elixir) are not installed here; they are covered by unit tests with sample sources and reports.
  - 120 unit tests green.
- 2026-11-28: browse a folder's files, version 0.1.6. From user testing: the files of an added folder (especially one outside the workspace) could not be seen in Kode-S.
  - **Folders tree:** a folder expands to a *Set up commands…* step (until ready), a *Claude configuration* group (skills, commands, subagents), then its files and subfolders as the Explorer lists them: folders first, natural name order, `files.exclude` hidden, file icons from the icon theme (`src/core/fileList.ts`). Clicking a file opens it. Clicking the folder now expands it instead of opening the setup panel; setup stays on the gear.
  - **Refresh:** each expanded directory gets a non-recursive watcher, so files created or deleted outside VS Code (by Claude or a terminal) refresh only that directory. A Refresh title action, and `files.exclude` changes, refresh the whole tree.
  - **Context menu:** Open to the Side, Reveal in File Explorer / Finder, Copy Path.
  - **Fix:** panels no longer post to a closed webview (an unhandled "Webview is disposed" when the setup panel's project map finished after the panel closed).
  - 125 unit + 28 integration tests green (VS Code 1.148.0).
- 2026-11-28: Explorer-style decorations, version 0.1.7 (T20). From user testing: gitignored files could not be told apart and edited files had no indicator.
  - **Git:** `src/core/gitStatus.ts` reads `git status -z -uall` and `git check-ignore` (read only, no fsmonitor) and maps codes to the Git extension's letters, theme colors and tooltips. `src/ui/fileDecorations.ts` decorates the tree's `kodes-file:` URIs: changes propagate to folders (colored, with a dot), ignored entries are dimmed, ignore checks of shown entries are batched, and `git.decorations.enabled` is respected. Without Git, the folder's `.gitignore` dims entries.
  - **Refresh:** watchers on listed directories (change events too) and on the `.git` folder, plus saves, window focus and Kode-S tool results. Reads are throttled (400 ms), so a stream of changes can't postpone them.
  - **Fix:** removing a folder now stops its watchers at once. Before, a hidden tree kept them, and on Windows a watched folder can't be deleted or renamed.
  - **Tried and dropped:** one recursive watcher per folder. VS Code's file watcher process crashed (access violation) once in the tests with it; per-directory watchers never did.
  - **Seen in VS Code 1.143.1** (Playwright over CDP): the Kode-S tree shows the same letters, colors, dots and dimming as the Explorer for the same repository.
  - 130 unit + 30 integration tests green (VS Code 1.148.0). Test note: the extension host's `fs.rmSync` can't delete Git's read-only object files on Windows, so tests make them writable first.
- 2026-11-28: Cancel feature and "nothing to build", version 0.1.8. From user testing: a "Todo persistence" feature sat in *Needs you* with no way to cancel it. Its planner had concluded nothing needed building (the todos already save to SQLite and the user declined PostgreSQL), returned a spec with no tasks, was sent back twice for corrections ($0.12 in all) and said "I'm cancelling this feature", which a planner can't do; Kode-S then blocked it as an invalid spec.
  - **Cancel feature:** in the chat header for every unfinished feature that is not running (running ones already had Cancel), on the *Stopped* card, and as an inline and context action in the Features tree. A cancelled feature moves to *Done*; Continue and Re-plan still work.
  - **Nothing to build:** a spec with no tasks stops planning at once, without correction runs, with "Claude found nothing to build", the planner's summary and what to do; the planning prompt asks for exactly that answer. The chat shows a *Nothing to build* card and no *Approve spec*. Re-checking the spec (its file watcher, kodespace or setup changes) keeps that reason; seen in VS Code 1.143.1, where the first version lost it to the watcher.
  - **Fix** shows in the tree only where it can run (an approved feature whose last proof failed).
  - 132 unit + 31 integration tests green (VS Code 1.148.0).
- 2026-11-28: Open Changes, version 0.1.9. From user testing: an edited or added file should show what changed, not only that it changed.
  - **Open Changes** (inline `git-compare` button and first context-menu item on files with a Git change) opens VS Code's diff editor: HEAD on the left, the file on disk (editable) on the right, titled `name (HEAD ↔ Working Tree)`. A new file compares with an empty side; a rename compares with its old path (`git status` now keeps the origin). Clicking a file still opens it, as in the Explorer.
  - The left side comes from Kode-S's own `kodes-git:` content provider (`git cat-file -p <commit>:<path>`, read only), so it works for folders outside the workspace, where the Git extension's `git:` URIs don't. The commit ID is in the URI, so a later commit opens fresh content.
  - Files are listed as `file-changed` when they have a change, and a status change re-lists their directory, so the button follows edits made by Claude, a terminal or the editor.
  - Seen in VS Code 1.143.1: the button on hover next to the M/U badge, the diff of a modified file, and a new file shown fully added.
  - 133 unit + 31 integration tests green (VS Code 1.148.0).
- 2026-11-28: smaller package and OpenSpec specs, version 0.2.0 (T3 revised, T21).
  - **Size:** the VSIX went from 164 MB (6,005 files, Windows only) to 1.6 MB (28 files, every platform). The Claude runtime (331 MB) is no longer shipped: `esbuild.mjs` pins each platform package's npm URL and sha512 from `package-lock.json` into `dist/runtime.json`, and `src/core/runtime.ts` downloads it on first use with progress and Cancel, checks the hash, streams only the binary out of the tarball into global storage, and removes older versions. The SDK's peer packages (`@anthropic-ai/sdk`, MCP SDK, zod: about 5,700 files its code never imports) and `yaml` (bundled) are excluded. `vscode:prepublish` builds minified without sourcemaps.
  - **Proven live:** the real win32-x64 package (154 MB) downloaded in 13 s, matched the pin, and is byte-identical to the npm-installed binary (`2.1.322 (Claude Code)`); the packaged VSIX in a clean VS Code 1.143.1 downloaded it on the first Check Setup and started it (a dummy key was rejected by the API).
  - **OpenSpec:** specs carry `change` and `why`, and each criterion a `name`, `capability`, SHALL/MUST text and GIVEN/WHEN/THEN scenarios; the planner is asked for this and Kode-S checks OpenSpec's strict rules (taken from its validator's source) before approval. Every spec is also written as an OpenSpec change (proposal, design, tasks with live checkboxes, delta specs per capability) in storage; the spec sheet shows the scenarios and has **Open as OpenSpec** and **Export as OpenSpec…** (also a command and a Features menu item). Task prompts carry the scenarios.
  - Running OpenSpec's own CLI (`openspec validate --strict`) was not allowed in this session; the rules are re-implemented in `checkOpenSpec` and the generated files pass them.
  - **Fix:** the feature panel no longer sets the title of a closed panel ("Webview is disposed").
  - 150 unit + 32 integration tests green (VS Code 1.148.0).
- 2026-11-28: ready to publish (0.2.0, MIT). LICENSE and THIRD-PARTY-NOTICES.md (Agent SDK terms, yaml ISC); README rewritten for users (requirements, data and privacy, settings, limitations, troubleshooting, three screenshots from VS Code 1.143.1); CHANGELOG; 256×256 icon; `preview`, categories AI and Testing, keywords, repository, homepage and bugs in package.json; Bedrock, Vertex and Foundry marked preview in Connect. `vsce package` gives no warnings (32 files, 1.6 MB). Public repository https://github.com/Rakesh-gene/kode-s. CI (three OSes plus packaging) and a release workflow (publishes on a `v*` tag with the `VSCE_PAT` secret) were committed but could not be pushed: the GitHub token lacks the `workflow` scope.
- 2026-11-28: 0.2.1 (tag v0.2.1). Kodespaces saved by name in global storage (Open Kodespace lists them, per-window lock, older kodespaces migrated); one Add Folder (open workspace folders first, Browse… for others); integration tests stop at the first failure. Publishing stays manual (`vsce package`, upload), so the release workflow was removed; CI runs on Windows, macOS and Linux. CI's first macOS/Windows runs found: Git status keyed by Git's real path (symlinks resolved, short names expanded), so a folder reached another way got no markers (fixed: the repo root keeps the folder's spelling); and concurrent runtime downloads could start without the first caller's progress callback (fixed: the shared download is registered before any await).
- 2026-11-28: 0.2.2 (tag v0.2.2). From user testing: an API key in a format Kode-S did not recognise was blocked although the message said Enter would use it. It is now a warning, pasted whitespace is removed, and a Claude subscription token (`sk-ant-oat…`) is explained instead of failing later.
- 2026-11-28: 0.2.3 (tag v0.2.3). From user testing: **Add Agent** failed with "Cannot read properties of undefined (reading 'model')" when an agent was selected, because VS Code passes the selected row to a view-title action and it was taken for a preset. Reproduced in VS Code 1.143.1 before the fix. 160 unit + 33 integration tests green.
- 2026-11-29: 0.2.4 (commit 682b411, not tagged). The starting agents get a description and detailed role instructions (`src/core/defaultAgents.ts`: workflow, quality bar, mistakes to avoid). Planning, task, fix and diagnosis prompts tell each run to use the folder's `CLAUDE.md`, skills and subagents, listed with their front matter descriptions (subagents by their front matter `name`). The agent form's Instructions box is taller. 164 unit tests green. An integration test that did not restore the planner's instructions was only found and fixed in 0.2.5: run both suites before a release.
- 2026-12-01: 0.2.5 (tag v0.2.5). From user requests:
  - **Without proof** (T23): a feature can be planned and implemented with no folder commands; the spec has no proofs, Kode-S runs nothing, and the feature ends as `implemented`. **Add proof** re-plans with proof and keeps finished tasks. The choice is part of the approval hash.
  - **Ask Kode-S chats** (T24): `ChatService`, `ChatPanel`, a Chats view and the `assistant` role agent. Read-only by default; **Allow commands** (declared commands pre-approved) and **Allow edits** (every edit asks, in any folder) per chat. Sessions continue across messages and restart from the transcript when gone; per-chat budget, Stop, file references that open in the editor, Turn into feature, Ask Kode-S About This / About Selection.
  - **One request broker** (`src/core/requests.ts`) for features and chats; requests show paths as `alias/path`.
  - **Repair fixes continue the session** of the last completed task or fix in that folder by that agent, with a fresh session as fallback.
  - **`kodeS.maxRepairCycles`** (default 3, 0–10; 0 turns automatic repair off).
  - **Fixes:** the feature chat stayed in its busy state after a run ended (panels now refresh on `runningChanged`); the header repeated the status; the Requests view repeated the tool name; a feature started while an acting chat answered was left in *planning*.
  - Seen in VS Code 1.143.1 (Playwright over CDP): the without-proof draft, approval, *implemented* and blocked cards; the chat welcome, an answer with file links, an edit request in the chat, the Chats view.
  - 193 unit + 41 integration tests green. Chat mode, resumed repair sessions and edits approved in an added folder are not yet run against the real runtime ([validation.md](validation.md) checks 12–17).
- 2026-12-02: 0.2.6 (tag v0.2.6). **Model** and **Reasoning** per chat (override the agent's for that chat; the session continues and the change is noted). A code review of that change found, and this release fixes:
  - **The chat page waited for the runtime's model list on every refresh**, and a failed lookup was never cached, so each refresh could start a runtime process (the extension host was once reported unresponsive in the integration run). The page now posts at once and refreshes when the list arrives; lookups share one call in flight, remember a failure for ten minutes and give up after 30 seconds (also the coordinator's model check).
  - **Refreshes could post out of order** (an old cost after a new one): a refresh that finishes after a newer one now posts nothing, and values are read after the wait.
  - **A chat's model was not checked against the runtime's models**, and a failure after choosing a new model was taken for an expired session (session dropped, restarted from history). Both fixed; a failed new choice keeps the conversation.
  - Smaller: settings are validated before anything changes; no wait between the "not while answering" check and the change; a deleted agent resolves to `assistant` in the pickers and notes; open chats refresh when an agent is edited; Model is a text box when the runtime can't list models; Reasoning is off for models without an effort setting.
  - 203 unit + 42 integration tests green.
- 2026-12-02: 0.2.7 (tag v0.2.7). From user testing: once a key was saved there was no visible way to change it. **Kode-S: Update API Key** goes straight to the masked input (no provider choice), replaces the saved key and checks it; Escape keeps the saved key. The `kodeS.provider` setting (now first in Settings) links to Update API Key, Change Credentials, Remove API Key and Check Setup, and the Folders view's **…** menu lists them when they apply (`kodeS.hasApiKey` context key).
  - 203 unit + 44 integration tests green. Unit tests must be run from `C:\MyData\...` (uppercase drive): from a lowercase `c:` working directory vitest loads itself twice and every suite fails with "Cannot read properties of undefined (reading 'config')".

## Notes

- SDK `@anthropic-ai/claude-agent-sdk` 0.3.322 is ESM-only and ships its runtime as a platform package. It is kept external to the esbuild bundle and loaded with a dynamic `import()`.
- The tool Claude uses to invoke skills is `Skill` (SDK `skills` option docs).
- Run Vitest from PowerShell, not Git Bash: under Git Bash the `/c/...` cwd loads Vitest twice and every suite fails with "Cannot read properties of undefined (reading 'config')".
- Integration tests clear `ELECTRON_RUN_AS_NODE` (set when launched from VS Code's terminal), or Electron starts as plain Node.
- The runtime reports model aliases (`opus`, `default`); Kode-S lists them as canonical IDs via `resolvedModel`.
- Where `code` on the PATH is another editor (Cursor on the development machine), install a build into VS Code with `%LOCALAPPDATA%\Programs\Microsoft VS Code\bin\code.cmd --install-extension kode-s.vsix --force`.
- A resumed session reports its cost since the session began; `runCost` records only what a run added. Scripted agents in tests must report cumulative cost for resumed sessions too.
