# Codex Harness Limitations

ArmorCodex sees what Codex sends to its hooks and nothing else. This page lists what Codex 0.180.0 sends, read from its source (tag `rust-v0.180.0`), and what it leaves out.

## What Reaches The Hooks

Codex sends `PreToolUse` and `PostToolUse` for every function tool unless the tool opts out. ArmorCodex registers for all of them.

| Tool | Name in the hook | Input in the hook |
|---|---|---|
| Shell command (`exec_command`) | `Bash` | `{"command": ...}` and nothing else |
| File edits (`apply_patch`) | `apply_patch` | `{"command": <the patch>}` |
| MCP tool | `mcp__<server>__<tool>` | the call's arguments |
| Other function tools: `view_image`, plan, goal, MCP resources, sub-agents | the tool's name, `spawn_agent` included | the call's arguments |

Older versions sent hooks for the first three rows only. On Codex 0.125.0 the rest of the table runs without ArmorCodex seeing it.

## What Does Not Reach The Hooks

- `web_search` runs at the model provider, so there is no local call to hook.
- `tool_search` looks up tool names. Codex sends no hook for it.
- `write_stdin` sends input to a shell command that is already running. Codex checks the command when it starts and sends no hook for later input.
- `wait` in code mode. The tools called from code mode send their own hooks.

## What A Shell Hook Leaves Out

Codex sends only the command text in `tool_input`. These options of `exec_command` are not in it:

- `workdir`, `environment_id`
- `shell`, `login`, `tty`
- `timeout_ms`, `yield_time_ms`, `max_output_tokens`
- `sandbox_permissions`, `additional_permissions`, `prefix_rule`, `justification`

For a local command Codex puts the resolved `workdir` in the hook's `cwd`. For a remote one `cwd` stays the host's.

What follows for ArmorCodex:

- A planned command matches in any directory. If the directory matters, put it in the command: `git -C /srv/app status`.
- A policy rule on `Bash` can test the command and cannot test the directory, the environment or the options above.
- The audit row of a shell call holds the command without the directory or those options.

## Other Limits

- Hooks run while the `hooks` feature is on. It is on by default. `[features] hooks = false` in `~/.codex/config.toml` turns ArmorCodex off. Versions before 0.142 call it `codex_hooks`.
- Codex starts all hooks for one event at the same time, so another hook can run on a call that ArmorCodex blocks.
- Codex ignores a matcher on `UserPromptSubmit` and `Stop`.
- Codex rejects `suppressOutput` from `PreToolUse`, `PermissionRequest` and `PostToolUse` hooks.
- Codex can run hooks on Windows. ArmorCodex is not tested there.

ArmorCodex decides and records the calls in the first table. It is not a boundary for the ones in the second list.

Sources:

- Codex source: https://github.com/openai/codex/tree/rust-v0.180.0/codex-rs (`core/src/tools/registry.rs`, `core/src/tools/handlers/`)
- OpenAI Codex hooks docs: https://developers.openai.com/codex/hooks
