# Live qualification (M8)

These checks use a real API key and cost real money, so they are run by hand before each release. Record the date, platform, version, result and cost of each run here.

## Not yet run

Everything below still needs a run with a real API key. The automated suites (`npm test`, `npm run test:integration`) already cover the same flows with a scripted agent. They also start the real bundled runtime, list its models and confirm that an invalid key is rejected.

## Checklist

| # | Check | Result | Cost |
| --- | --- | --- | --- |
| 1 | On a clean machine without the `claude` CLI, install `kode-s-<platform>.vsix`, connect with only an API key, and **Check Setup** reports a working key | | |
| 2 | "Add a multiply(a, b) function" goes from description to **passed** on a disposable npm folder (Vitest report), using only the UI | | |
| 3 | A disposable two-folder project (`api` + `web`) passes a cross-folder feature | | |
| 4 | Its tasks use two agents with different models and effort | | |
| 5 | The web folder's `CLAUDE.md` rule is followed | | |
| 6 | A skill defined only in the `api` folder is used by the web task (read-only runs: the `Skill` tool) | | |
| 7 | A folder's `.claude/settings.json` allow rule pre-approves its command (no request shown) | | |
| 8 | At least one permission request is answered through the modal | | |
| 9 | A web criterion is proven with **UI automation** (`kind: "ui"`, Playwright JSON report) | | |
| 10 | Runs 2–9 pass again with `kodeS.claudeExecutable` set to an installed `claude` | | |
| 11 | Cost per completed feature is recorded, to revisit the starter agent defaults (D5) | | |

## Packaging

`npx vsce package` builds one VSIX for every platform: the runtime is downloaded on first use (pinned version and sha512). Check on each platform that the first **Check Setup** downloads it and starts it.

| Platform | Built | Size |
| --- | --- | --- |
| win32-x64 | 2026-11-10 | 164 MB with the runtime inside (before 0.2.0) |
| all (universal) | 2026-11-28 | 1.6 MB; win32-x64 checked in a clean VS Code 1.143.1: 154 MB downloaded on first Check Setup, hash checked, runtime started |
| darwin-arm64 | | |
| linux-x64 | | |
