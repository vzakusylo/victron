# AGENTS.md

All coding agents (Claude Code, GitHub Copilot, others) follow [CLAUDE.md](CLAUDE.md): structure, commands and rules.
Copilot-specific rules are in [.github/copilot-instructions.md](.github/copilot-instructions.md).

Follow the [coordination protocol](https://github.com/vzakusylo/victron-private/blob/main/planning/coordination/protocol.md). Before starting work here, the task owner must commit and push the ACTIVE assignment to the [private backlog](https://github.com/vzakusylo/victron-private/blob/main/BACKLOG.md) and verify it on remote main. Workers confirm the claim directly or through the owner. Report changes to that owner. Keep assignments and evidence private.

See [Development and rollout](docs/dev-process.md) for the end-to-end process.

## Feature flags

Ship new features and behavior changes behind a registered flag, default off. State the flag ID and checks in the PR.
Enable only after those checks pass on about 24 hours of live data, via the Feature flags page or `set_feature_flag`,
with a reason. The owner or Claude may toggle flags without further approval; the Omarchy monitor follows the
[monitor rules](docs/gx-omarchy-verification.md#monitor-decisions). Other GX writes still require the owner.
Only the owner dashboard can override the 24-hour gate, via its explicit checkbox and a reason; MCP cannot.
Remove the flag and old path in a later cleanup PR once stable.
