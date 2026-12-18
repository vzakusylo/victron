# AUTO1 dev loop

**Known gap.** AUTO1 still reads the public archive and can select stale tasks without checking the [private backlog](https://github.com/vzakusylo/victron-private/blob/main/BACKLOG.md). Keep autonomous task pickup paused until private ACTIVE assignment verification is implemented and tested. The instructions below describe existing behavior. This documentation does not change the running service.

`tools/dev-loop/` adds a lightweight autonomous runner for the Omarchy box:

1. Read GitHub state (open PRs, Test GX status, Deploy GX status + D-R14 post-deploy health).
2. Pick exactly one next eligible backlog item when the repository is idle.
3. Start one background Copilot worker in its own worktree.
4. Watch for merge + green checks + green deploy health, with one retry on failure.
5. Notify only blockers (noisy success paths are suppressed).

On Windows, run the same loop in a terminal with [Herdr workers](dev-loop-windows.md).
Linux also supports `python -m victron_loop.main --config config.toml serve`
as a foreground alternative to the existing systemd units.

## Guardrails

- One worker and one PR at a time.
- Daily worker budget (`max_worker_runs_per_day`, default 3).
- Hard live-control rows need explicit `approve <row>` in state first.
- No local Docker/Test GX runs, no live GX writes, no secrets handling, no merges by loop.
- `--dry-run` disables worktree creation, Copilot execution, and notifications.

## Runtime layout

The picker writes the worker brief; the worker remains Copilot. Linux defaults to
`picker_backend = "copilot"` (review tier). To use Claude Code, set
`picker_backend = "claude"` and optionally `claude_bin`, `picker_model` (default
`claude-opus-5-5`), or `picker_effort` (default `"low"`, always passed to Claude).
The CLI is discovered on PATH, then under `~/.local/bin`.

On the loop machine, run `claude auth login` (or `claude` and then `/login`), or run `claude setup-token`
and supply the long-lived token as `CLAUDE_CODE_OAUTH_TOKEN` in the loop process's
environment. Keep it out of TOML and commits. Run `victron-loop check-picker`
with your loop config to check Claude independently. On authentication failure,
the picker notifies once and skips the pick unless `picker_fallback = "copilot"`
is configured. Opus runs once per picked task, not per cycle.

- Config: `~/victron-loop/config.toml`
- GitHub token file: `~/victron-loop/token` (passed as `GH_TOKEN` to the loop's `gh` calls; no fallback by default)
- Venv: `~/victron-loop/venv`
- State: `${XDG_STATE_HOME:-~/.local/state}/victron-loop/state.json`
- Decision log: `${XDG_STATE_HOME:-~/.local/state}/victron-loop/decisions.jsonl`
- Timer: `~/.config/systemd/user/victron-loop.timer`

## Control page (AUTO2)

Set `web_bind` to the Omarchy box's Tailscale IPv4 plus `:8790`; the server
refuses wildcard and public addresses. Start `victron-loop-web.service` with
`systemctl --user start victron-loop-web.service` and visit
`http://<tailscale-ip>:8790/` from the tailnet. Use tailnet ACLs to restrict access.
The Host header must match the bound IP or an exact name in `web_hosts`, with
the configured port. The default allows `http://omarchy:8790/`; add your actual
MagicDNS FQDN with `web_hosts = ["omarchy", "omarchy.example-tailnet.ts.net"]`.
Use `web_hosts = []` for IP-only access.

Dry runs preserve worker state but record GitHub observations for the dashboard.
Pending approval is shown as pending, and GitHub read errors appear in status
and the decision log (with a deduplicated blocker notification in live mode).

The dashboard's Start/Pause toggle reports the result immediately. **Run now**
queues the same systemd unit as the timer and refuses to start while a tick is
active; it does not resume a paused loop. The page shows the timer's last and
next activation. The Logs tabs filter the most recent 500 lines per source,
refresh every 15 seconds, and redact recognized secrets before display. The
loop keeps the last 50 run outputs under the state directory's `runs/` folder;
these local files can contain raw output and should not be shared.

**victron-langchain-dev-dashboard** deploys the loop and the page on the `omarchy`
runner after a master push that changes `tools/dev-loop` or the workflow.
Manual dispatch defaults to `dry_run_only: true`: it tests the checked-out
code against an existing installation without refreshing or restarting services.
Turn it off to install or deploy. Dry runs use temporary config and state and
upload their output as an artifact.

On the first install, the workflow enables and starts the timer and page.
Later deploys leave the timer alone and restart the page only if enabled.
The deployment probes the enabled page's `/api/status` on its configured bind
(default `127.0.0.1:8790`) and summarizes `paused`, `phase`, and the last result.
The probe does not use credentials; enabling optional web token authentication
makes it fail closed.

For optional extra authentication, set `web_token_file` to a mode-0600 file
outside the install directory containing a random URL-safe token (at least 16
characters). In the browser, open `/login` to enter the token and set the
session cookie. API clients can use `Authorization: Bearer …`. Don't put the
token in a URL or an owner note. Without a token, anyone allowed to reach the
port by your tailnet ACLs can read and operate the controls.

**Pause** leaves the worker running but disables picks and retries; timer ticks
only observe repo status. **Stop now** confirms, sends SIGTERM to the tracked
worker group, records `stopped`, and pauses. It doesn't undo pushes or close
PRs. **Start** clears the pause flag; the timer still determines when the
next tick runs. The page shows the current phase, checks, budget and recent
logs. The next-task list is a deterministic preview, not a bypass for the
tick's PR, deployment-health, worker or budget gates.

Hard rows and other owner-gated rows require **Approve** before they become
eligible. Use **Skip** / **Unskip** to override the manual skip,
and **Pin as next** to prioritize an eligible row for one launch. The owner note
is used on the next launch. Dry-run ticks never launch a worker, so they leave
the pin and note pending. Send plan changes to the private task owner. Do not resume automatic pickup from the archive.
Over SSH, the equivalent CLI commands are `pause`, `resume`, `approve <row>`,
`skip <row>`, `unskip <row>`, `pin <row>`, and `note "<text>"`.


## One-time setup on Omarchy

Create a **fine-grained** token in GitHub Settings → Developer settings →
Personal access tokens → Fine-grained tokens. Select only `vzakusylo/victron`,
choose 90 days, and grant **Contents** and **Pull requests** read/write,
**Actions** read, and **Workflows** read/write. **Metadata** read is automatic.
Keep the token ready to paste into the hidden prompt; do not put it in a command.

From the PC:

```bash
scp tools/dev-loop/setup-omarchy.sh tools/dev-loop/rotate-token.sh omarchy:~/
ssh -t omarchy 'bash ~/setup-omarchy.sh'
```

Setup checks `actions-runner-victron.service`, calls `rotate-token.sh` to
validate and save `~/victron-loop/token` with mode 600, and checks the Copilot
login, loop installation, and timer. If the loop isn't installed, dispatch
`victron-langchain-dev-dashboard` with `dry_run_only` off. After checking the
dry-run log, enable live mode:

```bash
ssh -t omarchy 'bash ~/setup-omarchy.sh --live'
```

This sets `dry_run = false` in `~/victron-loop/config.toml`. The page uses
`web_bind` from that file. See [Loop token maintenance](dev-loop-token.md) for
rotation, rollback, and troubleshooting.

