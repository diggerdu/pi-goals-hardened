# pi-goals-hardened

Goal mode for [Pi](https://pi.dev) with independent completion review, pause/resume controls, bounded retries after API failures, and an optional delayed fallback model.

[中文文档](goal/README.md)

## Installation

```sh
# Install from npm
pi install npm:pi-goals-hardened

# Try for a single session without adding to settings
pi -e npm:pi-goals-hardened

# Or install from GitHub
pi install git:github.com/diggerdu/pi-goals-hardened
```

Reload active Pi sessions with `/reload`. Avoid installing another extension that also registers `/goal`.

## Quick start

```text
/goal-check npm test
/goal Fix empty input parsing, add a regression test, and verify npm test passes.
```

| Command | Behavior |
| --- | --- |
| `/goal <objective>` | Start a goal on the current session branch. |
| `/goal` / `/goal status` | Show current goal state, verifier, and recent review history. |
| `/goal pause` | Pause the active goal and cancel any pending retry timer. |
| `/goal resume` | Resume a paused goal. |
| `/goal clear` | Clear the goal on the current branch. |
| `/goal-check [command]` | Authorize (or inspect) a fixed verification command run by the reviewer. |
| `/goal-fallback` | Show fallback status, alternate model, thinking level, and delay threshold. |
| `/goal-fallback on` | Interactively configure an alternate model, thinking level, and wait threshold (1–720 min, default 15). |
| `/goal-fallback off` | Disable automatic fallback for subsequent failures. |

## Behavior and boundaries

- **Settlement review:** The worker calls `submit_goal` when verified complete or genuinely blocked. Review runs on `agent_before_settle` (not after every tool turn). If the worker settles without calling `submit_goal`, the last assistant response from that run (up to 4,000 chars) is reviewed. User aborts and API failures do not enter completion review.
- **Independent reviewer:** Runs in a fresh in-memory Pi session using the current model at `low` thinking without auto-loading `AGENTS.md`, skills, main session history, extensions, or MCP. It receives the original objective, current submission, and up to six recent review outcomes.
- **Verdicts and evidence gate:**
  - `approve` closes the goal only when evidence is verified: an authorized `/goal-check` command must exit `0` without timeout or truncation, or (when no verifier is configured) the reviewer must read at least one workspace file via `read_evidence`.
  - `reject` returns concrete next steps to the main agent, bounded to 3 reviews per start/resume (no worker tool-turn cap).
  - `blocked` pauses the goal and records what external input or permission is needed to continue.
- **Bounded API recovery:** After Pi's native retries are exhausted in interactive/RPC sessions, Goal schedules exponential backoff starting at 2 minutes (capped at 128 minutes per wait, 12 hours cumulative). Successful turns reset the budget. Context overflow does not retry. Quota/auth errors pause by default unless `/goal-fallback on` is enabled.
- **Permissions:** The reviewer has no general shell, file-write, extension, or MCP tools. An explicitly authorized `/goal-check` command runs in the workspace with your OS user's permissions (not sandboxed) — only authorize trusted commands. Files read during review and verifier output are sent to the active model provider.
- **Persistence:** Goal state is stored on the current Pi session branch. Restoring a session, reloading, or switching branches never auto-resumes an active goal.

## Development & testing

```sh
npm test
```

Runs `node --test goal/smoke.test.mjs` against real Pi RPC processes with a local mock provider (no paid API calls). Set `PI_BIN` if Pi is not at `~/.pi/agent/bin/pi`.

## License

[Apache-2.0](LICENSE)
