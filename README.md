# ArmorCodex

ArmorIQ intent-based security enforcement for OpenAI Codex. ArmorCodex asks Codex to declare a Bash execution plan before it runs commands, checks each Bash command against that plan and local policy, and optionally sends signed intent and audit events to ArmorIQ IAP.

## Current Codex Harness

ArmorCodex is built for the current Codex hook harness documented by OpenAI:

- Hooks are discovered from `~/.codex/hooks.json` and `<repo>/.codex/hooks.json`.
- Hooks need the `hooks` feature, which is on by default.
- Shell commands, `apply_patch`, MCP tools and the other function tools, `spawn_agent` included, reach the hooks.
- `web_search`, `tool_search` and input typed into a running command do not. A shell hook holds the command without its directory or options.

ArmorCodex decides and records the calls that reach its hooks. It is not a boundary for the ones that do not. [Codex harness limitations](CODEX_HARNESS_LIMITATIONS.md) has the full list.

Sources: OpenAI Codex hooks docs and plugin build docs:
https://developers.openai.com/codex/hooks
https://developers.openai.com/codex/plugins/build

## How It Works

```
User Prompt -> UserPromptSubmit -> intent-plan directive
                                  |
Codex calls register_intent_plan MCP tool
                                  |
Bash command -> PreToolUse -> policy + intent verification -> allow/deny
Approval request -> PermissionRequest -> policy approval gate
Bash result -> PostToolUse -> audit log to ArmorIQ IAP
```

## Intent plans

Codex registers a plan of the whole task before its first tool call. Each step names a tool and every argument the call will pass:

```json
{
  "goal": "Fix the failing test and report it",
  "steps": [
    { "action": "Bash", "arguments": { "command": "npm test" } },
    { "action": "apply_patch", "arguments": { "command": { "free": null } } },
    { "action": "mcp__github__add_comment", "arguments": { "issue": 12, "body": { "deferred": "step 1" } } }
  ]
}
```

- A plain value is the exact value the call must pass, and a file path is always one. `{"free": null}` is text Codex writes when it makes the call. `{"deferred": "step 1"}` is a value an earlier step returns.
- A value that holds a secret, such as a bearer token in a command, is left open in the plan.
- `{}` is for a tool that takes no arguments. A step with no `arguments`, or `{}` for a tool that cannot run without them, is rejected with what to state.
- `Bash` and `apply_patch` take one argument, `command`. Codex sends ArmorCodex no other shell option, `workdir` included.

ArmorCodex blocks a call to a tool the plan does not name. A call to a planned tool with other arguments runs, and its audit row says which argument differed under `armoriq_plan` (the step and the argument's name, never its value). When a policy holds a call for approval, ArmorIQ checks the arguments too and refuses a call the plan does not cover.

If ArmorIQ refuses a plan, Codex gets ArmorIQ's message on its next call and has to register a corrected one. A plan written by an earlier ArmorCodex is dropped on the session's next call. If Codex was open during the update, restart it.

## Install

Requirements: Codex 0.162 or newer and Node.js 20 or newer. Older Codex sends no session id with MCP calls, so ArmorCodex rejects every plan registration. The installer checks both versions and stops if either is too old.

### Install or Update

The same command installs ArmorCodex and updates an existing install. Run it again whenever Tools says a new version is out:

```bash
# Stable (platform.armoriq.ai)
curl -fsSL https://armoriq.ai/install_armorcodex.sh | bash

# Dev (staging)
curl -fsSL https://armoriq.ai/install_armorcodex_dev.sh | bash
```

An update fetches the latest plugin into `~/.armoriq/armorCodex`, rewires `~/.codex/config.toml` and `~/.codex/hooks.json`, and refreshes the npm dependencies. Your ArmorIQ login is kept. Each command updates only an install of its own channel; run against the other channel's install, it stops without changing anything. If the installer finds no login, it leaves the install in place, prints the login command to run, and exits with status 1. Release notes are in [CHANGELOG.md](CHANGELOG.md) and on the repo's GitHub releases.

### From This Checkout

```bash
npm install
chmod +x install_armorcodex.sh
./install_armorcodex.sh
```

The installer enables `hooks`, installs the Codex plugin through the ArmorIQ marketplace, and can install the repo hook file globally when run from this checkout.

### Manual Repo-Local Setup

```bash
npm install
mkdir -p ~/.codex
printf '\n[features]\nhooks = true\n' >> ~/.codex/config.toml
```

Then run Codex from this repository. The repo-local hook file is already at `.codex/hooks.json`.

### Manual MCP Setup

ArmorCodex ships a Codex plugin manifest at `.codex-plugin/plugin.json` and an MCP server config at `.mcp.json`. The MCP server exposes:

- `register_intent_plan`
- `policy_read`
- `policy_update` (stages a rule change; the user applies it with `armor policy confirm <id>`)

## Configuration

Sign in with `armoriq login --product armorcodex`. ArmorCodex reads the saved login for its backend and product.

ArmorCodex and the `armoriq` CLI talk to production (`https://api.armoriq.ai`) by default. To use staging, set `ARMORIQ_ENV=staging` in the shell that runs both `armoriq login` and Codex; a login saved for one backend is not used for the other.

Core environment variables:

| Variable | Default | Description |
| --- | --- | --- |
| `ARMORCODEX_MODE` | `monitor` signed out | Signed out: `monitor` blocks only what your local policy blocks, `enforce` also blocks calls without a plan. A machine last signed in to a workspace in Block stays on `enforce` after its login is gone, until you sign in again or set `monitor`. Signed in, leave it unset and the [workspace mode](#workspace-mode) decides |
| `ARMORIQ_ORG_MODE` | unset | `enforce` makes this machine block whatever the workspace mode says, and while signed out unless `ARMORCODEX_MODE=monitor` |
| `ARMORCODEX_INTENT_REQUIRED` | `true` | Require a registered intent plan before Bash |
| `ARMORCODEX_DATA_DIR` | `~/.codex/armorcodex` | Runtime and policy storage |
| `ARMORCODEX_VALIDITY_SECONDS` | `3600` | Intent token lifetime. Values above 3600 are capped at 3600, the most ArmorIQ issues |
| `ARMORCODEX_DEBUG` | `false` | Debug logs on stderr |
| `ARMORCODEX_AUDIT_ENABLED` | true when API key exists | Send audit logs |
| `ARMORCODEX_OBSERVABILITY_DISABLED` | `false` | Stop sending execution traces; also stops the token usage sync. Same as the `disable_observability` plugin option |
| `ARMORCODEX_USAGE_SYNC_DISABLED` | `false` | Stop the token usage sync and keep traces. Applies only while observability is on. Same as the `disable_usage_sync` plugin option |
| `ARMORCODEX_BACKEND_ENDPOINT` | from `ARMORIQ_ENV` | Login backend. A known ArmorIQ backend brings its own proxy and IAP; any other backend gets neither unless you set them |
| `ARMORCODEX_PROXY_ENDPOINT` | paired with the backend | ArmorIQ proxy. `ARMORIQ_PROXY_URL` is used when this is unset |
| `ARMORCODEX_IAP_ENDPOINT` | paired with the backend | ArmorIQ IAP (CSRG) that mints intent tokens. `ARMORIQ_CSRG_URL` is used when this is unset |

The bare `PROXY_ENDPOINT` and `IAP_ENDPOINT` names are no longer read, and setting one is an error. While either is set without `ARMORIQ_PROXY_URL` or `ARMORIQ_CSRG_URL`, signed-in ArmorCodex cannot reach ArmorIQ: in enforce mode it denies every tool call and rejects `register_intent_plan`, and in monitor mode it allows calls without ArmorIQ policy. Setting `ARMORCODEX_PROXY_ENDPOINT` or `ARMORCODEX_IAP_ENDPOINT` as well does not help. Each hook prints `[armorcodex] ArmorIQ settings rejected, so enforce mode blocks every tool call until this is fixed: IAP_ENDPOINT was renamed ARMORIQ_CSRG_URL ...` once on stderr. Unset the bare name, or rename it, to fix it.

### Workspace mode

Signed in, ArmorCodex follows the mode your workspace picks under **Tool calls in the chat** on the Monitor page of ArmorIQ Tools. It reads the mode at session start, keeps it in `org-mode.json` in the data directory, and applies it from that session on. When ArmorIQ does not answer, the last mode it confirmed stays in force. The saved mode belongs to the login that read it: after you sign in with another key or to another backend, ArmorCodex reads the mode again before it applies one. Until ArmorIQ has confirmed a mode for the current login, ArmorCodex runs as Block and says so in the session banner. If ArmorIQ rejects the stored key, Bash, apply_patch and MCP calls are blocked until you sign in again.

| Mode | A call your policy or plan check would stop | What Codex shows |
|---|---|---|
| Quiet (the default) | Runs, and is listed under Would have blocked on the Monitor page | Nothing from ArmorCodex, no session banner and no plan prompt |
| Show in chat | Runs, and is listed on the Monitor page | One line per call: `ArmorIQ would block this call in Enforce (<reason>). Monitor let it run.` |
| Block | Is blocked, and a held shell command goes to Codex's approval prompt | The block reason |

In Quiet and Show in chat no intent plan is required, no hold is routed to an approval, an unreachable backend blocks nothing, and Codex's own approval prompts still apply. The audit row of each such call carries `would_be`, `would_be_code` and `would_be_reason`.

In every mode, a shell command or apply_patch that writes ArmorCodex's policy, state or credential files, `~/.codex/config.toml`, `~/.codex/hooks.json` or the installed plugin under `~/.armoriq/armorCodex` is blocked, and so is `armoriq logout`: sign out in your own terminal. Each audit row lists the local switches that turn enforcement down (for example `ARMORCODEX_MODE=monitor` or `ARMORCODEX_MCP_DENY_BY_DEFAULT=false`) under `armoriq_policy.local_overrides`.

### Token usage sync

While observability is on, ArmorCodex uploads token counts per session, model, UTC date and UTC
hour, with the session's working directory and the device name. It sends no prompts or transcript
text, and only usage dated after the current login unless the dashboard asks the device for its
earlier history.

- Each `Stop` uploads that session's usage (its rollout and its subagents' rollouts) on its own.
- `plugins/armorcodex/scripts/usage-worker.mjs --serve` runs while at least one Codex session is
  open: `SessionStart` registers the session and starts it, `SessionEnd` removes the session, and
  it exits when none is left. Every 60 seconds it uploads sessions that changed without a `Stop`,
  retries failed uploads, and handles the dashboard's earlier-history request.

`SessionEnd` is a new hook. Codex runs a hook only after you trust it, so after updating run
`/hooks` in Codex once and trust ArmorCodex's `SessionEnd` hook. The other ArmorCodex hooks are
unchanged and keep their trust. Without it the worker still exits when Codex itself exits.

## Data & Privacy

ArmorCodex sends one small anonymous usage ping on the first session or prompt of each UTC
day, whether you are signed in or not. It sends a random install id, the plugin name and
version, the host agent and its version (when known), your OS, whether you are signed in,
the backend environment, and daily counts of plans, blocks and approval requests made while
signed out. Counts cover up to seven earlier UTC days. The install id lives in
`~/.armoriq/install-id`, is shared by the ArmorIQ plugins in that home, and is separate from
sign in. It is never used to identify your account or sent anywhere except the daily ping.

The ping never sends prompts, plans, tool names, arguments, paths, repo names, emails,
keys, the sign in device id, or IP addresses. ArmorIQ's app never stores the sender's IP
address, although Google Cloud's request logs record it at the infrastructure level.
Anonymous ping rows and daily counts are kept indefinitely. Signed in token usage reports
have their own controls and payload.

You can turn the ping off with any of these:

- Set `DO_NOT_TRACK=1` or `DO_NOT_TRACK=true`.
- Set `ARMORIQ_USAGE_PING_DISABLED=1`, `true`, or `yes`.
- Set `"usagePing": false` in `~/.armoriq/settings.json`, keeping any other settings.

Environment values ignore case and surrounding spaces. A malformed or unreadable settings
file, a value of the wrong type, or a backend outside the supported production and staging
origins also disables the ping. Disabled pings create no install id, ping claim or counter
files. No reminder changes your ping setting.

If you are not signed in, ArmorCodex also shows a sign in reminder at session start, at
most once per UTC day. It appears only to you and makes no network request. Hide it with
`ARMORIQ_SIGNIN_REMINDER_DISABLED=1` (also `true` or `yes`, ignoring case and surrounding
spaces), or set `"signInReminder": false` in `~/.armoriq/settings.json`. A malformed or
unreadable settings file or a value of the wrong type hides it for that run. `DO_NOT_TRACK`
and `usagePing` do not hide this reminder.

## Policy Commands

Structured `armor` commands (staged: nothing applies until you confirm):

> Type these as plain prompts with no leading slash: `armor policy list`, not `/armor`. Codex reserves `/` for its own built-in commands, so ArmorCodex intercepts the `armor ...` text in the `UserPromptSubmit` hook.

- `armor policy list` and `armor policy view`
- `armor policy add deny bash` (or `allow`/`hold`; multiple: `add allow bash and apply_patch, deny apply_patch`)
- `armor policy remove <id>`
- `armor policy reset`
- `armor policy default deny|allow|hold` (unmatched-tool default)
- `armor policy template <all-allow|lockdown|strict-read-only|balanced>`
- `armor profile save|list|switch|delete <name>`
- `armor mcp approve|deny <server>` and `armor mcp list`
- `armor yes` / `armor no` to apply or discard the staged change

Staging a change shows a diff and risk warnings; applying is human-only (the MCP `policy_command` tool can read and stage, but only a terminal `armor yes` applies). See [POLICY_GUIDE.md](POLICY_GUIDE.md).

Natural-language commands still work for quick edits (applied immediately):

- `Policy list`, `Policy get <id>`, `Policy delete <id>`, `Policy reset`
- `Policy new: deny Bash for payment data`
- `Policy update <id>: allow Bash`
- `Policy prioritize <id> <position>`

## Tests

```bash
cd plugins/armorcodex
npm ci --ignore-scripts
npm run lint
npm test
```

`npm run lint` is the network fence: scripts reach ArmorIQ only through `@armoriq/sdk/plugin`. `scripts/reach-ping.mjs` and `scripts/lib/update-check.mjs` are the only files allowed to call `fetch` (the install ping and the GitHub release check).

## Repository Structure

```
armorCodex/
├── .codex/hooks.json              # Repo-local Codex hook registration
├── .codex-plugin/plugin.json      # Codex plugin manifest
├── .mcp.json                      # ArmorCodex MCP server config
├── hooks/hooks.json               # Plugin-local hook reference
├── scripts/
│   ├── bootstrap.mjs              # Lazy dependency installer and dispatcher
│   ├── hook-router.mjs            # Codex hook router
│   ├── policy-mcp.mjs             # MCP server
│   └── lib/                       # Policy, intent, IAP, runtime modules
└── tests/
```
