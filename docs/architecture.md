# Architecture

## Shape

Everything Kode-S itself does runs in the VS Code extension host, written in TypeScript. Agent work and build/test commands run in child processes, so the host never blocks.

```text
Extension host
├── UI layer
│   ├── tree views (Folders, Agents, Features, Chats, Requests), status bar, notifications
│   └── webview panels (Folder setup, Feature: Chat / Spec sheet / Result, Chat, Agent form)
├── Kodespace              folders, aliases, agent profiles (model, effort, instructions)
├── Coordinator            feature state machine, approval binding, repair loop, budgets
├── ChatService            chats: one message at a time, session continued, access, budget
├── RequestBroker          every pending question and permission request (features and chats)
├── Prompts                builds task prompts and parses spec/diagnosis JSON
├── Credentials            SecretStorage key, cloud provider settings → runtime environment
├── AgentAdapter (interface)
│   └── ClaudeAdapter      @anthropic-ai/claude-agent-sdk query(), canUseTool, hooks
├── CommandRunner          runs declared commands, streams output, timeouts, process-tree kill
├── ProofChecker           report parsing, required test IDs, source fingerprints
├── SetupDiscovery         suggests folder commands from project files (read-only)
└── Store                  JSON files in the extension's workspace storage
        │
        ├── Claude agent runtime   (child process started by the SDK, one per task run)
        └── build/test commands    (child processes)
```

The UI layer only reads state and sends user intents. The Coordinator is the only component that changes feature state. This keeps the rules in one place and makes them testable without VS Code.

## Components

**Coordinator.** It owns the feature lifecycle described in [concepts.md](concepts.md):

- runs tasks in order;
- records each task run (session ID, status, cost, handoff), so Continue resumes rather than restarting;
- hands work on: every task, fix and rework records its HANDOFF (`runHandoff`: the last one Claude wrote, also when the finish check sent it back afterwards), and later runs get the record of them, oldest first (`workLog`): tasks all of it, the diagnoser all of it with the user's rework requests, a fix or rework in a new session its folder's part. The user's answers to Claude's questions are kept on the feature (`answers`) and given to tasks, re-plans and new sessions;
- checks the approval hash before each step;
- runs proof and repair;
- holds a finished feature for the user's review (`review: 'pending'`) until they accept it, and runs **rework**: the user's request runs in each of the feature's folders in turn, resuming the session of the newest task, fix or rework there (`repairSession`), then the feature is proven again (automatic repairs are counted per rework round) and waits for review;
- keeps tasks already done through a re-plan: the planner is told their IDs, and a spec that changes one is sent back;
- follows the feature's **workflow** (`src/core/workflows.ts`): `resolveWorkflow` merges the kodespace's `workflows` settings over the defaults of the kind (`feature` or `bug`), and the Coordinator takes from it the planner, the default coder, the diagnoser, the number of repair cycles, whether a valid spec is approved automatically (`approveAutomatically`, after planning) and whether finished work is accepted without review (`finishedReview`). With tests first, `implement` runs the spec's `phase: "test"` tasks first, each with a finish check that wants their tests to fail (`FolderChecker.failingFirstCheck`), then `checkFailingFirst` runs the required tests itself and records the result as the feature's `reproduction`: confirmed, or the feature stops until the tests are fixed or the user waives it (`continueWithoutReproduction`). The change tasks get the reproduction in their prompt;
- gives each run its agent's tools (`agentTools`, from `src/core/agentTools.ts`): `git` and, in read-only runs, `run_command` as Kode-S tools, `web` as the runtime's WebSearch and WebFetch, and the agent's MCP servers with `${env:NAME}` filled in (`resolveMcpServers`; a variable that is not set blocks the run), plus a note in the system prompt that lists them;
- enforces cost budgets.

It emits typed events (`featureChanged`, `activity`, `runningChanged`) that the UI subscribes to.

**ChatService** (`src/core/chat.ts`). It runs chats, which have no spec, approval or proof. Each message is one run in `chat` mode in the chat's working folder, with the other folders added. The first message of a session carries the folders, their project maps and their Claude setup; later messages continue the session with `resume`. When a session can't be continued, a new one is started from the transcript. A chat has its own budget and active-time limit, records its runs and cost like a feature, and keeps its transcript in order (writes are queued per chat). It refuses to act (commands or edits) while a feature runs, and while a chat that may act is answering, the Coordinator refuses to start a feature (`blockedBy`).

**RequestBroker** (`src/core/requests.ts`). The one place requests live. Feature runs and chats hand it their run's request stream (`host`); it gives each request a Kode-S ID, answers "allow for this task/chat" from the owner's memory, and cancels what is still pending when a run ends. The Requests view, the status bar, notifications, the modal and both chat panels read and decide through it. Each request carries its owner (`feature` or `chat`) and the kodespace folders, so paths are shown as `alias/path`.

**AgentAdapter.** The interface the Coordinator uses. It keeps Claude SDK types out of the rest of the code:

```ts
interface AgentAdapter {
  start(run: {
    folder: string;              // working directory
    otherFolders: string[];      // the rest of the kodespace: readable, skills loaded, not editable
    prompt: string;
    mode: 'read-only' | 'write' | 'chat';
    chatAccess?: { commands: boolean; edits: boolean }; // chat runs only
    allowedCommands: string[][]; // declared commands, pre-approved
    agent: {                     // the Kode-S agent profile for this run
      name: string; model: string;
      effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
      instructions?: string;
    };
    maxBudgetUsd: number;
    timeoutMinutes: number;
    resumeSessionId?: string;
    tools?: KodesTool[];         // Kode-S's own tools (check, submit_spec, git, run_command)
    web?: boolean;               // WebSearch and WebFetch, allowed
    mcpServers?: Record<string, McpServerConfig>; // the agent's MCP servers; their tools are allowed
  }): AgentRun;
}
interface AgentRun {
  sessionId: Promise<string>;
  events: AsyncIterable<AgentEvent>;     // text, tool call, tool result, file edit, usage
  requests: AsyncIterable<AgentRequest>; // permission or questions, awaiting a decision
  decide(requestId: string, decision: Decision): void;
  cancel(reason: string): Promise<void>;
  result: Promise<{ status: 'completed' | 'failed' | 'cancelled' | 'budget';
                    finalMessage: string; costUsd: number }>;
}
```

### ClaudeAdapter

It calls `query({ prompt, options })` from `@anthropic-ai/claude-agent-sdk` once per task run and consumes the returned message stream:

| Concern | How it is set up |
| --- | --- |
| Working folder | `cwd` set to the task's folder. The other kodespace folders are passed as `additionalDirectories`, so Claude can read them and their skills, commands and subagents load. Write runs deny edits to them (see Permissions). |
| Runtime | Anthropic's Claude Code binary for the platform, downloaded on first use (see Packaging), or the user's `kodeS.claudeExecutable`. Either is passed as `pathToClaudeCodeExecutable`. |
| Credentials | `env: { ...process.env without inherited CLAUDE*/provider variables, ...credentialEnv }`, where `credentialEnv` is `ANTHROPIC_API_KEY` from `SecretStorage`, or the variables for Bedrock (`CLAUDE_CODE_USE_BEDROCK=1`), Vertex (`CLAUDE_CODE_USE_VERTEX=1`) or Foundry (`CLAUDE_CODE_USE_FOUNDRY=1`). The key exists only in that child process's environment. Inherited Claude session variables are removed so the runtime can't borrow another sign-in (its network settings `CLAUDE_CODE_CERT_STORE` and `CLAUDE_CODE_CLIENT_*` are kept), and a run stops if the runtime reports a key source other than the API key. |
| Gateway | `kodeS.provider: gateway` gives the runtime a gateway's variables: the Claude Code extension's `claudeCode.environmentVariables` (read on every run, never copied) or Kode-S's `kodeS.gateway.*` settings with the token in `SecretStorage`. It needs `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN` (Bearer) or `ANTHROPIC_API_KEY`; a Claude subscription sign-in (`CLAUDE_CODE_OAUTH*`) and `CLAUDE_CONFIG_DIR` are dropped, and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` is added. Claude Opus/Sonnet/Haiku model IDs are sent as the gateway's `ANTHROPIC_DEFAULT_*_MODEL`, also in the features' and chats' model checks. With a Bearer token the runtime reports no API key, which is accepted; its own Claude sign-ins are still refused. |
| Network | The runtime process does not get VS Code's proxy support, and reads only `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY`. `src/core/network.ts` chooses a proxy (`kodeS.proxy`, `http.proxy` with `http.noProxy`, the environment, then the Windows or macOS fixed proxy) and passes it in those variables, replacing inherited ones. PAC scripts are detected and reported but not run. With a company gateway, the gateway's own `HTTPS_PROXY`/`NO_PROXY` come first, and a gateway taken from the Claude Code extension's settings gets nothing Kode-S would add (`http.proxy`, the system proxy), so the runtime behaves as it does there. Check Setup uses `CLAUDE_CODE_MAX_RETRIES=1` and turns the runtime's connection, certificate and proxy errors into advice that names the proxy used and the destination (the gateway, or api.anthropic.com). The runtime download runs in the extension host, where VS Code's proxy support applies; `kodeS.runtimeRegistry` and **Install Claude Runtime from File** cover registries that are blocked, with the pinned hash checked either way. |
| Model and effort | `model` and `effort` from the run's agent profile. The kodespace editor offers the models the runtime reports through `supportedModels()`, and an unknown model blocks the run before it starts. |
| Instructions | `systemPrompt: { type: 'preset', preset: 'claude_code', append: <Kode-S role and rules> + <agent instructions> }`. The task itself goes in `prompt`. |
| Folder configuration | `settingSources: ['project', 'local']`. This loads the task folder's `CLAUDE.md`/`CLAUDE.local.md` and rules (with parent directories), its `.claude/settings.json` and `settings.local.json` (permission rules, hooks, environment), and skills, commands and subagents from the task folder and from every `additionalDirectories` folder. `~/.claude` user configuration is not loaded (D2). The full table is in [concepts.md](concepts.md). |
| Streaming | `includePartialMessages: true` for live text. Assistant, user (tool result) and result messages map to `AgentEvent`s. |
| Cancel | An `abortController` per run. Stop task aborts it. |
| Cost | `maxBudgetUsd` per run, and usage/cost from the result message added to the feature total |
| Resume | `resume: <sessionId>` when continuing an interrupted task |

### Permissions

Kode-S configures the SDK so that only safe or pre-declared actions run without asking, and everything else reaches the user:

| Run | Permission setup |
| --- | --- |
| **Planning, diagnosis** (read-only) | `permissionMode: 'default'`. The `tools` list holds read-only file tools, `AskUserQuestion` and the tool Claude uses to invoke skills (M4 confirms its exact name). There are no edits and no shell, so nothing can change. Questions reach the user. |
| **Implementation, repair fix, rework** (write) | `permissionMode: 'acceptEdits'`: edits inside the task's folder run without asking. `allowedTools` contains a scoped `Bash(...)` rule for each declared command of that folder. Edits to the other kodespace folders are denied with `Edit(//<folder>/**)` rules, because `acceptEdits` would otherwise auto-approve them as added directories. The deny message tells Claude that folder belongs to its own task. Edits outside the kodespace, other shell commands, web access and MCP tools fall through to `canUseTool`, which means the user. |
| **Kode-S's own tools and hooks** | Each run can carry tools Kode-S serves itself, as the in-process MCP server `kodes` (`createSdkMcpServer`, always loaded): planning gets `submit_spec` (Kode-S checks the spec at once and answers with what it can't approve), tasks, fixes and reworks get `check` (runs one of the folder's declared commands through the `CommandRunner` and `ProofChecker`, and returns the required tests' statuses and only the error lines and last lines of the output). `canUseTool` allows exactly the run's own `mcp__kodes__*` tools; other MCP tools still ask. Tasks, fixes and reworks also get a `Stop` hook, the **finish check**: it runs the folder's verify commands and required tests and, when they fail, blocks with the failures so Claude keeps working in the same session (at most `kodeS.finishChecks` times, then the proof decides). A `PreToolUse` hook on `Bash` refuses shell file edits and declared commands wrapped in pipes or chains, with what to use instead; anything else goes on to the rules and the user as before. See `src/core/selfCheck.ts`. |
| **Agent tools** | An agent's `tools` and `mcp` (see [concepts.md](concepts.md#agent-tools-and-mcp-servers)). `git` and `run_command` are Kode-S tools in the `kodes` server, allowed like the others. `web` adds `WebSearch` and `WebFetch` to `tools` (read-only and chat runs) and to `allowedTools`. The agent's MCP servers go into `mcpServers` next to `kodes`, and `canUseTool` allows the tools of those servers (`mcp__<server>__*`) without asking; any other MCP tool still asks. |
| **Chat** | `permissionMode: 'default'`. Read-only by default: the `tools` list is the planning one. **Allow commands** adds `Bash`, with a scoped `Bash(...)` rule for each declared command of the working folder; other commands ask. **Allow edits** adds the edit tools with no allow rule, so every edit, in any kodespace folder, asks the user (the request says "a chat edit: you approve every edit", or that it is outside the kodespace folders). There is no edit guard hook: a chat is not confined to one folder. |
| **Always** | `disallowedTools` contains deny rules for Kode-S's storage directory (`Read(//<storage>/**)`, `Edit(//<storage>/**)`). Kode-S sets `permissionMode` explicitly on every run, and never uses `bypassPermissions`, `auto` or `dontAsk`. |

**Folder settings and Kode-S rules together.** A folder's `.claude/settings.json` can add its own allow, ask and deny rules, hooks and environment, and those apply to runs in that folder. That is how a repository pre-approves its own routine commands. Deny rules are checked before allow rules, so a folder's allow rule can't override Kode-S's deny rules for storage and for other folders. A folder's hooks run as the user, just as they would in the user's own Claude sessions there. The Folders tree shows when a folder has `.claude/` configuration, so the user knows it is in effect.

`canUseTool(toolName, input, { signal, suggestions })` turns each call into an `AgentRequest` and waits for the user's decision:

- **Allow once** returns `{ behavior: 'allow', updatedInput: input }`.
- **Allow for this task** returns the same, and Kode-S remembers the exact tool and input pattern for the rest of the run, so a matching call is answered from that memory. Kode-S never returns `updatedPermissions`, because a `localSettings` suggestion would write `.claude/settings.local.json` into the user's folder.
- **Deny** returns `{ behavior: 'deny', message }` with the user's optional explanation, which Claude reads and adapts to.
- **Stop task** denies the call and aborts the run.
- **Questions** (`toolName === 'AskUserQuestion'`) return `{ behavior: 'allow', updatedInput: { questions, answers } }`, where `answers` maps each question's text to the chosen label or labels, or to the user's own text.

The callback may wait as long as the user needs. Its `signal` cancels the pending request in the UI if the run is aborted. The per-task active-time limit pauses while a request waits.

Shell commands Claude runs itself are not proof: Kode-S re-runs the declared commands after implementation.

### Other components

**CommandRunner.** It runs commands without a shell (`child_process.spawn` with an argument array) in the folder, streams output to the Activity tab and the output channel, and enforces timeouts. On cancel it kills the whole process tree (`taskkill /T` on Windows, a process group elsewhere). It stops only processes it started.

**ProofChecker.** It parses reports (Vitest/Jest JSON, Playwright JSON, JUnit XML, TRX and the minimal format), checks the required IDs, and computes source fingerprints. Integration test and UI automation proofs go through the same checks. The fingerprint is a SHA-256 over file paths and contents, skipping `.git`, dependency and build folders (`node_modules`, `bin`, `obj`, `dist`, `target`, `vendor`, …), hidden tool folders other than source ones such as `.github`, files the folder's `.gitignore` ignores, and declared report paths (files or folders).

**SetupDiscovery.** It reads `package.json`, `*.sln`/`*.csproj`, `pyproject.toml`, `go.mod` and `Cargo.toml` to suggest commands. It never executes project code during discovery. It also estimates how many tokens the folder's `CLAUDE.md` and skills add to every run, for the setup panel.

**Project context** (`src/core/context/`). It builds a compact index of each folder locally, with no model calls, so agents don't spend tokens rediscovering what can be read for free:
- `projectMap.ts` lists files (`git ls-files` when the folder is a Git repository, otherwise the fingerprint's walk). It reads manifests (`package.json`, `*.csproj`, `*.sln`), ASP.NET endpoints (`[Route]`/`[Http…]`, minimal APIs), React Router routes, public C# types and interface members, and JS/TS exports with their parameters. Only paths and signatures are kept, never file contents. Secret-looking files, files the folder's `.claude` settings deny reading, and dependency and tool folders are left out.
- `staticTests.ts` reads test IDs from source: xUnit `DisplayName` or `Namespace.Class.Method`, NUnit and MSTest, `describe`/`it` titles (strings and comments are skipped), and a runner's `ids` list.
- `inventory.ts` holds the exact IDs each proof command reports, from the newest report Kode-S stored (a proof, or **Collect test inventory** in the setup panel).
- `render.ts` turns a map and inventory into prompt text within a size budget (about 2,000 tokens per folder for planning and 1,200 for a task). It adds sections in priority order (endpoints, UI routes, tests, packages, signatures, files) and names what was left out.

Maps are cached in `context/<alias>.map.json` and keyed by the folder fingerprint, so a map is rebuilt only when the source changes.

**Token usage.** Every run records input, output, cache read and cache write tokens, API calls, tool calls by tool, and tool-result size. They are shown in the chat's cost line and the Result tab.

## Storage

Each kodespace has its own directory under `context.globalStorageUri`, outside the user's folders, so any window can open any kodespace (`src/core/kodespaceRegistry.ts`). The window remembers its kodespace's ID in `workspaceState`.

```text
<globalStorage>/kodespaces/<name>-<4 hex>/
  .opened                          when it was last opened (sorts Open Kodespace)
  .lock                            {pid} of the extension host that has it open
  kodespace.yaml                   folders, aliases, agent profiles, workflows, MCP servers
  setup/<alias>.yaml               reviewed folder setups
  features/<id>/feature.json       status, progress, task runs (session ID, cost, handoff), proofs, repairs
  features/<id>/spec.json          the spec (user-editable)
  features/<id>/activity.jsonl     bounded, redacted activity log
  features/<id>/reports/<sha>.json copies of proof reports
  chats/<id>/chat.json             title, agent, working folder, access, budget, cost, session ID, runs
  chats/<id>/activity.jsonl        the chat's transcript (bounded, redacted)
```

- The API key is kept only in `context.secrets` (VS Code `SecretStorage`).
- Files are written atomically: write to a temporary file, then rename.
- Switching kodespaces is refused while a feature runs or a chat answers. A switch closes feature, chat, setup and agent tabs and recovers the new kodespace's features as at start-up.
- Before 0.2.1 each VS Code workspace kept one kodespace in `context.storageUri`. On start-up that folder (and the pre-release `kode-s.kode-s` one beside it) is moved into `kodespaces/`, and absolute report paths in its features are rewritten.
- On start-up, a feature left *implementing*, *verifying* or *repairing* becomes **blocked** ("interrupted, review and continue"). Nothing restarts silently.
- Agent session transcripts are kept by the agent runtime under the user's home directory, not in the project folders. Kode-S stores only session IDs.

## Security

- `capabilities.untrustedWorkspaces: { supported: false }`: Kode-S runs commands and an agent, so it needs a trusted workspace.
- Webviews use a strict Content Security Policy, load no remote content, and talk to the host only through validated `postMessage` messages.
- The chat pages render Claude's markdown and highlight code with their own small parser and tokenizer (`src/ui/webviewMarkdown.ts`, pure functions unit-tested in Node), building elements from text nodes: no `innerHTML`, no third-party script. Web links open only through the host (`openUrl`, http and https only), file references only inside kodespace folders (`openFile`), and Copy goes through the host clipboard (`copy`).
- A decision is accepted only for a request that is still pending, and only once.
- The API key and secret answers are never logged, stored in files or shown in webviews. Activity text is redacted of the active key, of values from secret-looking environment variables, and of common token formats.
- Kode-S storage is denied to the agent through deny rules.

## Testing

- **Unit tests (Vitest)** for the Coordinator, ProofChecker, CommandRunner, SetupDiscovery, Credentials and prompt parsing. They use a scripted fake `AgentAdapter` and real child processes in temporary folders.
- **Adapter tests** for ClaudeAdapter. The SDK's `query` is replaced by recorded message streams. The tests check the options built for each run: cwd, `additionalDirectories`, `settingSources`, the agent's model, effort and instructions, tools, modes, rules, and an environment that carries the key only to the child process. They also cover `canUseTool` decisions, question answers, cancel, budget stop and resume.
- **Integration tests** (`@vscode/test-electron`) for activation, the API key flow, views, commands and the request flow.
- **Live qualification:** a manual, recorded run with a real API key on disposable folders before each release.

## Packaging

- The extension is bundled with esbuild (`vscode:prepublish` builds it minified, without sourcemaps). The VSIX holds `dist/` and the Agent SDK's own files only (about 1.6 MB), so one package serves every platform.
- **The runtime is not shipped.** The SDK's native Claude Code binary is over 300 MB per platform. The build pins each platform package's npm URL and sha512 from `package-lock.json` into `dist/runtime.json`; the first time Kode-S needs Claude, `src/core/runtime.ts` downloads that package (with progress and Cancel), checks the hash, extracts only the binary into global storage (`runtime/<version>-<platform>/`, shared by all windows), and removes older versions. A hash mismatch discards the download. A development build uses the platform package in its own `node_modules`.
- Users with an installed `claude` executable can use it instead with `kodeS.claudeExecutable`.
- **Kode-S: Check Setup** checks that the runtime starts and that the credentials work, using a minimal call.
