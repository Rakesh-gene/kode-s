# Kode-S

Kode-S is a VS Code extension that lets a developer hand a feature to a coding agent and get back working code in the folders they already have open, along with proof that the code does what the spec says. The proof is integration tests or UI automation, whichever fits the feature. Kode-S is a working name.

```text
describe a feature -> the agent plans a spec -> you approve it
  -> the agent implements it in your folders
  -> the agent writes integration tests or UI automation that check the spec
  -> Kode-S runs your build and those tests
  -> passed / failed (with limited automatic repair) / blocked
```

Two variations sit beside that flow:

- **Without proof.** When a folder has no build or test commands yet, a feature can be planned and implemented without proof. Kode-S then runs nothing and the feature ends as *implemented, not proven*; proof can be added later.
- **Chats.** For questions about the code and small changes, **Ask Kode-S** opens a chat with Claude about the folders. It has no spec, approval or proof, reads only by default, and every command or edit it is allowed to make waits for the user's approval.

The agent is **Claude**, run through the **Claude Agent SDK** (`@anthropic-ai/claude-agent-sdk`). The SDK ships the agent runtime with it, so users do not need to install the `claude` CLI. They only provide an Anthropic API key (or a cloud provider such as Amazon Bedrock, Google Cloud Vertex AI or Microsoft Foundry). Anyone who already has the `claude` CLI installed can point Kode-S at it instead of the bundled runtime.

## Documents

| Document | What it settles |
| --- | --- |
| [product.md](product.md) | Who it is for, what it does, what is in and out of scope |
| [concepts.md](concepts.md) | The words used everywhere: kodespace, agents, folder setup, feature (with and without proof), chat, spec, proof, repair, agent request, credentials |
| [architecture.md](architecture.md) | Components inside the extension, the Claude connection, permissions, storage and security |
| [ux.md](ux.md) | Views, commands, first-run setup and the approval flow |
| [milestones.md](milestones.md) | Build order with acceptance criteria for each slice |
| [decisions.md](decisions.md) | Decisions taken, and the open ones |
| [progress.md](progress.md) | Implementation status per milestone, and notes for whoever continues the work |
| [validation.md](validation.md) | The live qualification checklist (real API key) and packaging record |

## Principles

1. **Work in place.** The agent edits the user's real folders. Kode-S never copies them, creates worktrees or initializes Git.
2. **The user decides.** A spec is implemented only after explicit approval. Every agent permission request needs an explicit click, and Kode-S never turns on permission modes that skip the user.
3. **Proof, not claims.** Each spec names how it will be proven: integration tests for behaviour that can be checked through code (APIs, services, data, CLIs), or UI automation for behaviour a user sees and clicks through. A feature passes only when the declared build passes on the current source and every integration test or UI automation check named in the spec reports as passed. What the agent says about its own work never counts. A feature the user chose to implement without proof can never show as passed.
4. **Keep source folders clean.** Kode-S stores its own state in the extension's storage, not in the user's folders.
5. **Stay small.** The Claude agent owns its coding loop, tools and context. Kode-S coordinates, shows progress and checks results.
6. **The folders configure their agents.** An agent working in a folder picks up that folder's own `CLAUDE.md`, `.claude/` settings, hooks, skills, commands and subagents, just as Claude would when run there by hand. Model and effort are set per agent in the kodespace.
7. **The user's key, the user's spend.** API keys are kept in VS Code's secret storage, and Kode-S shows cost per task and per feature and enforces budgets.
