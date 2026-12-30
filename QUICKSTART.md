# ArmorCodex Quickstart

## 1. Enable Codex Hooks

```toml
# ~/.codex/config.toml
[features]
hooks = true
```

## 2. Install Dependencies

```bash
npm install
```

## 3. Run Codex From This Repo

The repository includes `.codex/hooks.json`, so Codex loads ArmorCodex hooks when started from this checkout:

```bash
codex
```

Try:

```text
Policy list
```

Then ask Codex to run a shell command. ArmorCodex will inject an instruction to register an intent plan first, and will block Bash commands that do not match the registered plan in enforce mode.

## 4. Optional ArmorIQ Backend

```bash
# production (the default)
armoriq login --product armorcodex
# staging: set ARMORIQ_ENV=staging in the shell that runs both this and Codex
ARMORIQ_ENV=staging armoriq login --product armorcodex
```

Without a saved login, ArmorCodex performs local policy and local plan enforcement. After login, it can request signed intent tokens and send audit logs.

## Update

A stable install updates itself: the session after a release prepares it, and the next session switches to it. To update now, re-run the installer you installed with. It updates the existing install in place and keeps your login:

```bash
curl -fsSL https://armoriq.ai/install_armorcodex.sh | bash       # stable
curl -fsSL https://armoriq.ai/install_armorcodex_dev.sh | bash   # dev
```

If it finds no ArmorIQ login, it keeps the install and prints the login command to run.

## Current Limitation

ArmorCodex gates shell commands, `apply_patch`, MCP tools and the other function tools. `web_search`, `tool_search` and input typed into a running command do not reach its hooks.

For the full list see [Codex harness limitations](CODEX_HARNESS_LIMITATIONS.md).
