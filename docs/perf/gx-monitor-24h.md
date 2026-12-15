# Daily GX telemetry digest

For scheduled GX collection, deploy verification, the flag ledger and change-only email on Omarchy, see
[GX verification from Omarchy](../gx-omarchy-verification.md). This page describes the standalone staged-file digest.

Run the digest on the off-GX host. It reads staged files only, then uses the existing SMTP helper to send a short
plain-text report. It never connects to the GX, calls an AI service, sends raw log messages, or writes settings.
The report is advisory; changes to control settings require owner approval.

## Inputs

The owner must arrange a **read-only export** to a private staging directory outside any repository or Docker image.
Refresh the files before 00:20 UTC and publish completed copies, not files being written by the exporter.
Do not stage a Node-RED backup, credentials, or unrelated files.

| File relative to input directory | Format |
| --- | --- |
| `node-red/current` and optionally `node-red/@….s` | TAI64N Node-RED log files copied from `/var/log/node-red-venus/`. Keep 48 h if possible so the digest can compare error groups with the preceding day. |
| `post-deploy-health.json` | The GX health history (`deploys[].samples[]`), from `/data/home/nodered/post-deploy-health.json`. |
| `perf-YYYY-MM-DD.jsonl` | Current snapshot format from `grid-control-logs/perf/`; contains process memory, instrumented node totals, and recent stalls. Retain the files overlapping the reporting window. |
| `cpu.jsonl` (optional) | Off-GX process collector export, one object per measurement, e.g. `{"at":1796601600000,"cpuPct":4.2}`. `at` is Unix milliseconds and `cpuPct` is Node-RED process CPU as a percentage of one core. Absent data is reported as unavailable. |

The default UTC window is the previous complete day. Error groups use a known repository node label and a fixed error
class, never the log message or arbitrary source label. Groups absent from incomplete preceding logs are labeled
accordingly; a group is not necessarily one distinct fault. CPU and memory trends compare means in each half-day and
report the sample counts. The node ranking uses elapsed-time counter deltas between comparable snapshots, not OS CPU.
Stalls come from the bounded snapshot ring; the report counts only observed, deduplicated events.

## Owner installation on Omarchy

1. Place the reviewed checkout at `~/.local/share/victron`. Stage the files at
   `~/.local/state/gx-monitor-24h/input` with access restricted to the service user.
2. Preview without SMTP:
   `node tools/gx/monitor-24h.js ~/.local/state/gx-monitor-24h/input`.
   Optionally pass an ISO UTC window end as the second argument to replay a particular day.
3. Provision `~/.config/gx-monitor-24h/email.json` with mode `600`, using the existing private `send-mail.js`
   configuration format. Do not copy credentials into the checkout. Confirm the destination belongs to the owner.
4. Install `tools/omarchy/gx-monitor-24h.{service,timer}` into `~/.config/systemd/user/`, run
   `systemctl --user daemon-reload`, then `systemctl --user enable --now gx-monitor-24h.timer`.
   To send a one-off digest of the latest completed day, run `systemctl --user start gx-monitor-24h.service`.
   Check failures in `journalctl --user -u gx-monitor-24h.service`; invalid or missing required input prevents mail.

The timer does not install a collector, access GX, or backfill individual missed days. An owner must provision
the read-only export and mail transport before enabling it.
