# Product

## Problem

Coding agents can implement whole features, but using them on real projects has gaps:

- The agent starts coding before anyone has agreed on what "done" means.
- A feature often spans several repositories, for example an API and a web app, and the agent works in one at a time.
- "I implemented it and the tests pass" is a claim. Developers re-run everything themselves to find out whether it is true.
- Permission prompts and questions arrive in a separate terminal and are easy to miss, so the agent stalls.
- Getting started means installing and signing in to a separate CLI tool.

## Users

A developer who works on one or more local repositories in VS Code and wants Claude to implement a feature across them while staying in control of scope, permissions, acceptance and cost, and to answer questions about those repositories along the way.

## What Kode-S does

1. **Connect to Claude.** On first use the user pastes an Anthropic API key, or chooses a cloud provider that is already configured. Nothing else needs to be installed.
2. **Set up a kodespace.** The user groups the folders a feature may touch into a kodespace. Kode-S offers the open workspace folders, and any other local folder can be added. For each folder it suggests commands (install, build, test) from project files such as `package.json` and `*.csproj`. The user reviews them in a form before anything runs.
3. **Configure agents.** The kodespace has named agents, such as a planner, a coder and a UI coder. Each has its own model, effort and optional instructions. Agents automatically use each folder's own Claude configuration (`CLAUDE.md`, `.claude/` settings, hooks, skills, commands and subagents), so a team's existing setup works without changes.
4. **Plan a feature.** The user describes the feature. Claude inspects the folders without changing anything, may ask clarifying questions, and returns a spec: acceptance criteria, ordered tasks per folder with an agent for each, and the tests that will prove each criterion.
5. **Approve the spec.** The spec opens as a readable page. The user can edit it, re-plan it or approve it. Approval is tied to the exact spec and folder setup the user saw.
6. **Implement.** Claude works through the tasks one folder at a time and streams its messages, tool calls and edits. Edited files appear in VS Code's Source Control view as normal.
7. **Answer requests.** When Claude needs permission (for example to run a command that isn't pre-approved) or asks a question, Kode-S shows a notification. The decision view shows exactly what Claude wants to do.
8. **Prove.** Kode-S runs each folder's build and test commands itself and checks that the tests named in the spec ran and passed. On failure, it asks Claude to diagnose and fix the problem, three times by default (a setting), and then stops with a clear reason. Each fix continues the session that wrote the code.
9. **Continue.** A stopped feature resumes from the first unfinished task, and that task resumes its own agent session when possible.
10. **Or skip proof.** When a folder has no tests to prove with, the user can have a feature implemented without proof. Nothing is run and the feature ends as *implemented, not proven*; **Add proof** re-plans the proofs later.
11. **Ask.** Outside features, **Ask Kode-S** opens a chat about the folders: how something works, where it is, what a change would involve, or a small change. Chats read only unless the user allows commands or edits, and each of those needs an explicit click. A chat can be turned into a feature.

## Version 1 scope

**In scope**
- VS Code desktop, local folders, trusted workspaces only.
- Claude through the Claude Agent SDK, authenticated with:
  - an Anthropic API key (default), or
  - Amazon Bedrock, Google Cloud Vertex AI or Microsoft Foundry credentials already set up on the machine.
- The bundled agent runtime by default, or optionally an installed `claude` executable.
- One feature running at a time per VS Code window, and chats beside it (read-only while a feature runs).
- Cost shown per task, per feature and per chat, with a budget limit for each feature and each chat.
- Windows, macOS and Linux. Windows is tested first.
- Installation from the Visual Studio Marketplace (publisher RakeshRajaiah) or a local `.vsix` file.

**Out of scope**
- Signing in with a Claude.ai subscription (see [decisions.md](decisions.md), T4).
- Other agent vendors (the adapter interface leaves room).
- Parallel features.
- Remote, WSL or Codespaces hosts.

## Success criteria

- With only an API key, a feature goes from description to **passed** without leaving VS Code or opening a terminal.
- No permission or answer is ever sent without an explicit click.
- A feature can't show **passed** unless its required tests ran in the current session against the current source and passed. A feature implemented without proof shows **implemented, not proven**, never passed.
- A chat changes nothing in the folders unless the user allowed edits for it and approved each edit.
- The API key never appears in logs, settings files, storage files or the user's folders.
- Closing the window stops the agent and any processes Kode-S started.
