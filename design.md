# ArmorCodex Design

ArmorCodex adapts ArmorIQ's intent-security model to the current OpenAI Codex hook and plugin harness.

## Key Codex Differences

The latest Codex hook docs state that hooks are found in `~/.codex/hooks.json` and `<repo>/.codex/hooks.json`, require `[features] codex_hooks = true`, and currently intercept Bash only for `PreToolUse`, `PermissionRequest`, and `PostToolUse`.

That means ArmorCodex does not attempt to claim complete tool coverage. It enforces and audits Bash, and uses MCP for plan and policy management.

## Flow

```
UserPromptSubmit
  -> store the prompt and count the turn
  -> inject instruction to call register_intent_plan

register_intent_plan MCP tool
  -> write a version 2 plan from the stated arguments, or answer with what is missing
  -> record the plan and a keeper request in runtime.json
  -> run a keeper tick at once

policy MCP server, every 5 s
  -> SDK keeper mints, refreshes or re-anchors the session's token, with the prompt and turn the plan was registered in
  -> a 4xx refusal of the mint marks the session refused until a plan is registered
  -> send the revokes SessionEnd queued for this login

PreToolUse(Bash)
  -> read the session's plan and token from runtime.json
  -> evaluate policy
  -> deny non-read calls when the token was refused, revoked, too large, or not issued or re-anchored within 60 s
  -> check that the registered plan names the tool
  -> allow or deny command

PermissionRequest(Bash)
  -> evaluate local policy before Codex prompts for approval

PostToolUse(Bash)
  -> send best-effort audit log when ArmorIQ credentials exist, with the argument the plan did not cover, if any

SessionEnd
  -> queue a revoke of the session's live token, tagged with its login
```

## Modules

| Module | Responsibility |
| --- | --- |
| `scripts/hook-router.mjs` | Reads Codex hook JSON and dispatches by event |
| `scripts/policy-mcp.mjs` | MCP tools for policy and intent-plan registration |
| `scripts/lib/engine.mjs` | Hook handlers for Codex events |
| `scripts/lib/intent-schema.mjs` | Intent plan schema, and the version 2 plan built from a registration |
| `scripts/lib/intent.mjs` | The plan rules Codex is shown, and tool matching |
| `scripts/lib/policy.mjs` | Local rule parsing and policy evaluation |
| `scripts/lib/edge.mjs` | SDK plugin edge: audit queue append and backlog |
| `scripts/lib/audit-drain.mjs` | Audit queue drain run by the policy MCP server |
| `scripts/lib/runtime-state.mjs` | File-backed session state |

## Security Posture

ArmorCodex fails closed in `enforce` mode when:

- a Bash command has no registered plan and intent is required,
- a Bash command is not declared in the registered plan,
- local policy denies the command,
- token or proof verification fails,
- a required ArmorIQ verification call fails.

`monitor` mode preserves decisions and audit behavior but does not block.
