# SolaX X1-Hybrid G4 integration: handoff (2026-12-12)

How the SolaX inverter is connected to the Victron GX, what was verified on the device, what runs live, and how to
operate, check and continue it. Track SX0–SX12 in the [private backlog](https://github.com/vzakusylo/victron-private/blob/main/BACKLOG.md); this file is
the operating and context guide.

## 1. Hardware and wiring
- **Inverter:** SolaX X1-Hybrid G4 (single phase, likely 5 kW: check the label). Modbus unit 1.
- **Dongle:** SolaX WiFi+LAN 2.0 on the DIR LAN, DHCP-reserved address (see the private home-network notes).
  Modbus TCP port 502 works; the dongle HTTP "local API" is off. Ping from the GX ~120 ms; occasional timeouts.
- **Battery:** Battery-Emulator (LilyGo T_2CAN, fw v12.4.0) presents a Nissan LEAF AZE0 triple pack (17 kWh, SOH
  81 %, 96s NMC) to the inverter as "SolaX Triple Power LFP" over CAN. Its web page shows SOC, cell voltages,
  temperature, limits and events. Owner set max charge / discharge current to 3 A (manual); the inverter then sees
  1.5 A / 1.5 A (half). The pack was at about −6 °C on 11–12 Dec.
- **Wiring:** separate circuit, same utility meter as the house. The Victron grid CT is on the house grid input; the
  SolaX circuit branches off **downstream** of that CT, so the Victron CT already sees the SolaX. The SolaX has its
  own CT on its circuit input. Nothing else writes to the SolaX.

## 2. Inverter settings changed on 11 Dec (owner approved)
| Register (holding) | Value | Meaning | Undo |
|---|---|---|---|
| `0x00` | 2014 | unlock settings (needed before setting writes) | — |
| `0x1F` | 0 | use mode Self Use (was 3 = Manual) | 3 |
| `0x24` | 30 | battery charge max 3.0 A (was 0) | 0 |
| `0x25` | 30 | battery discharge max 3.0 A (was 10.0 A) | 100 |
Read-back of use mode is holding `0x8B`; of the current limits holding `0x90` / `0x91` (not `0x24` / `0x25`).

## 3. What the device tests showed (SX6, 11 Dec)
- Remote power control: one FC16 write of 13 words at `0x7C`: `[1, 1, P_lo, P_hi, 0, 0, duration_s, 0, 0, 0, 0, 0,
  timeout_s]`, P = S32 watts, **low word first**, negative = battery → grid. Release = 13 zeros.
  Read-back: input `0x100` mode, `0x101` finish flag, `0x102` target, `0x106` real, `0x10A` / `0x10C` upper / lower.
- In **Manual** use mode the target is accepted but nothing happens (upper / lower 0). In **Self Use** a −500 W /
  60 s / 60 s command gave about −445 W at the battery for 60 s, then finish flag 1, target 0, and remote mode back to 0
  on its own. Self Use is required.
- Register layout source: `homeassistant-solax-modbus` (`plugin_solax.py`, Gen4 direct VPP mode 1). The official SolaX
  PDF could not be downloaded; cross-check when it is available.
- In Self Use, without a GX command, the inverter charged the cold pack in ~190 W bursts all night, alternating with
  ~130 W consumption (SolaX app graph, 12 Dec). Cause not confirmed (own CT direction, or the emulated BMS asking for
  charge). The idle 0 W hold (below) is meant to stop it.

## 4. What the integration runs
- Nodes `77 SolaX inverter.js` and `77 SolaX inverter.stop.js`, libraries `lib/solax/{protocol,client,control,restart,logging,history}.js`, page
  `78 SolaX inverter page.html` (dashboard tab "SolaX inverter").
- Host and optional unit from the private `.node-red/settings-user.js`: `VICTRON_SOLAX_HOST`, `VICTRON_SOLAX_UNIT`
  (defaults to 1).
- Poll every 10 s (4 s per-request timeout, backoff). Control defaults to Off and is saved as Off / Test / On in
  `/data/home/nodered/grid-control-config/solax-control.json` (On requires confirmation on the page).
- **Control (this PR, SX9):** push only. Node 01 publishes `flow.solaxGrid` (`measuredW` = house CT, `budgetW` =
  scheduled tier target). Every 10 s: excess = measured − budget − 300 W margin; push more in 250 W steps when excess
  > 100 W, hold inside the ±100 W deadband, unwind when below or when the CT shows export. Clamp −500…0 W.
  Push only while SOC > 60 % and battery voltage > 370 V. After a floor trip or a GX restart, both SOC > 62 %
  and voltage > 372 V are required. Implausible voltage (> 420 V) blocks push; this is not an overvoltage limit.
  In On with fresh Self Use telemetry, the GX renews a mode-1 lease every 10 s, holding **0 W** when push is
  unnecessary or blocked (including missing or stale grid data or a run mode other than 2 Normal or 20 Normal (R)).
  Mode 20 is normal under remote control, including during a 0 W hold. The GX releases its outstanding
  lease on Off / Test, stale or offline inverter telemetry, or use mode other than Self Use. Duration and timeout
  are set to 30 s; verify that timeout on hardware before unattended use.
- **Restart (SX12):** the page's Restart inverter button is a separately confirmed System Off → On request, exposed
  through the same dashboard access/trust boundary as the existing SolaX On/Off/Test controls (no separate
  authentication layer). It is accepted only with fresh online telemetry and when On control is not actively pushing. Telemetry age uses a
  monotonic clock and is checked again immediately before System Off; if it expires before the first attempt, Off is
  withheld and the unsent journal is cleared. If telemetry expires before a retry after an uncertain Off write, the
  retry is withheld but the journal stays pending while the node waits for stop telemetry or its bounded timeout,
  then continues to System On. After a lost Off acknowledgement, a retry requires a fresh On sample taken after the
  prior attempt; a recent pre-write sample cannot authorize another Off. The node first releases the
  13-word remote command, then pauses all normal control writes while the sequence runs. It writes FC06 holding
  `0x00=2014` to unlock, then `0x1C=0` for System Off. It waits up to 30 s for run mode 0 (Waiting/Off) or 3
  (treated as Off by the restart sequence per owner requirement; the G4 map's Fault classification is unverified),
  waits 10 s, unlocks again, and writes `0x1C=1` for System On. It waits up to 180 s for run mode 2 (Normal), 20
  (Normal (R)), or 9 (Idle). Run mode 9 is named Idle on the page but does not by itself authorize push control.
  The Off confirmation timeout does not abort the attempt to turn the system back on. Writes in the supervised
  sequence are retried once where the state machine permits, subject to fresh telemetry and interlocks; startup
  recovery is at-most-once and does not retry its unlock or System On attempt. The supervised System On write is also
  never retried after an ambiguous acknowledgement: it waits for On verification because the inverter may already have
  accepted the command.
  A failure before System On skips the remaining Off work and starts a best-effort unlock/On recovery. If System On is
  not acknowledged or cannot be confirmed before its deadline, the page reports the failed step and directs the operator
  to check the inverter and use its local menu to turn it On if it is Off. GX control remains paused until Normal or Idle
  telemetry returns. The poll that confirms System On
  is also held; normal control resumes only on a subsequent fresh poll. If System Off is not observed
  before its timeout, a later confirmed On is reported as an unverified restart rather than a successful restart.
  Other failures are reported with the failed step, even if recovery On is confirmed. If both System Off acknowledgements
  are lost, it still waits for stop telemetry (or the bounded timeout) and the 10-second delay before attempting On. A
  fresh On/Normal/Idle sample during startup cannot resolve a pending
  `off-sent` journal before the full 10-second recovery delay; only then can it confirm that no register write is needed.
  Before sending System Off, the node writes a mode-0600 journal to
  `/data/home/nodered/grid-control-config/solax-restart.json` through an exclusive mode-0600 temporary file, file
  `fsync`, atomic rename, and directory `fsync`. It records the phase, Off-attempt time, last restart time, and inverter host / unit identity.
  Deployment assumes one Node-RED runtime is the sole writer for this inverter journal. Keep the config directory
  writable only by that service and trusted system administrators; do not share it with another runtime or an untrusted
  local account.
  The `off-sent` journal also preserves a failed Off write and Off-confirmation timeout across a cold start, so confirming
  On during recovery cannot erase an unverified or failed result.
  A journal for a different configured inverter blocks automatic recovery until the original host and unit are
  restored. Before System On in the supervised sequence, or before either recovery write (unlock or System On), it
  durably records `on-attempted`; a later Node-RED start treats that
  phase as verification-only, so a possibly accepted On command is never replayed. Its marker stores the operating-system
  boot ID and uptime; after a same-boot Node-RED restart, verification resumes with the remaining 180-second budget.
  If the boot/uptime relationship cannot be established (including older markers), an On observation is reported with
  unverified timing rather than as a timely success. If the attempt marker was renamed
  but its directory sync fails, the node attempts to durably roll it back to `off-sent` and withholds the System On
  write. This is at-most-once recovery:
  `on-attempted` means System On may have been sent, not that it succeeded. A crash after saving the marker but before
  recovery unlock or System On can leave the inverter Off; the next start verifies but never retries the recovery
  writes, so inspect locally and turn it On if needed. The marker also retains a failed write or verification timeout,
  so a later On observation cannot erase the earlier failure. A pending `off-sent` journal waits up to 10 seconds from
  Node-RED start on a monotonic clock;
  fresh telemetry already confirming On/Normal/Idle resolves it without register writes, otherwise the node unlocks
  and attempts System On once (never System Off). Any persisted Off failure or timeout remains visible in the terminal
  result even if recovery confirms On.
  All in-process restart deadlines, active lease deadlines, and run-mode freshness checks use monotonic time. Stale
  run-mode samples cannot confirm recovery, clear its journal, or resume control. A retained legacy lease without a
  monotonic deadline is conservatively migrated to one bounded 30-second lease. The
  mode-0600 cooldown file records the remaining time,
  operating-system boot ID, and monotonic uptime so Node-RED restarts and wall-clock corrections cannot shorten the
  10-minute cooldown. A host reboot conservatively starts a fresh 10-minute cooldown when time remained; an already
  expired cooldown stays expired. The node checkpoints the new boot ID / uptime baseline before accepting it; further
  Node-RED restarts on that boot do not restart the full interval. If a
  directory sync fails after cooldown rename, the conservative ten-minute limit remains; after it expires, the page
  re-enables Restart only to retry durable persistence before a new attempt. Failed boot-change and cooldown-expiry
  checkpoints are retried while restart admission remains blocked, including when the stored remaining duration is already
  zero. The prior uptime-based file format without a boot ID is accepted conservatively for upgrades.
  A transient cooldown read failure keeps restart admission blocked
  and is retried with backoff; a repaired checkpoint is validated before admission resumes.
  Recovery is logged and normal control remains paused through the poll that confirms On, then resumes only on a
  subsequent fresh poll; a verification timeout asks the operator to check the inverter and turn it On locally if it is Off.
  If On is confirmed later, the stale local-turn-On instruction is replaced with the historical timeout outcome. When
  acknowledging a journal without a still-active monotonic cooldown deadline, the node starts a fresh 10-minute cooldown.
  An unreadable journal blocks
  automatic restart recovery and is shown on the page;
  normal control remains paused until the operator inspects the inverter and explicitly confirms On on the page.
  A journal for a different configured target cannot be acknowledged; restore its original host and unit first.
  Resolved journals are retained as durable terminal markers (`on-confirmed` or `off-not-sent`) rather than unlinked,
  so a failed directory sync cannot make a replacement forget that recovery was resolved. Acknowledgement checks
  telemetry both before and after persisting the terminal marker; if it expires during the write, control stays paused
  across restart until a fresh On sample arrives. Once Off may have been sent,
  the journal is resolved only after recovery or explicit operator confirmation; if the Off write was definitely
  withheld, an `off-not-sent` marker prevents unnecessary startup recovery. A separate mode-0600 cooldown file
  preserves the 10-minute limit. The request is
  rate-limited to one per 10 minutes, including failed attempts; concurrent requests are ignored. Status shows the
  running step, completion, or failure. This automation is supervised, not scheduled.
- **Logs:** one line per minute `SolaX grid=… delivered=… battery=… SOC=… control=… measured/budget=… decision=…`; delivered power prefers fresh inverter AC power and falls back to sign-reversed battery DC power when AC is missing, and is empty while telemetry is stale (`real` remains raw); every write
  attempt, state changes, and a timeout summary at most every 5 min (`/var/log/node-red-venus/current`).
- **History:** one sample per minute in `/data/home/nodered/grid-control-config/solax-history/YYYY-MM-DD.jsonl`.
  The page shows one Oslo calendar day with Previous / Today / Next buttons. It retains today plus 30 previous days.

## 5. Operate and check
- Set GX control mode: use the SolaX page (Off / Test / On). Off and Test stop GX control, not autonomous Self Use
  operation. Test previews the target without acquiring a lease; switching to
  Test from On can send a release. If Off or Test cannot be saved, it still takes effect now, but the prior setting
  can return after a restart. Check the dashboard for the save error.
- Restart: click **Restart inverter**, confirm the dialog, and watch the restart status until done or failed. The
  dialog warns that power conversion will be interrupted and return is not guaranteed; be ready to verify locally and
  turn the inverter On if needed. Do not start while GX control is actively pushing: set GX control to Off, then wait
  until the page says Restart is available. Eligibility accounts for push control, fresh telemetry, cooldown, and
  recovery state. The sequence writes only the unlock register
  `0x00` (value 2014) and System On/Off register `0x1C` (values 0/1), in addition to releasing the existing remote
  command at `0x7C`. These are the only FC06 writes allowed by the protocol guard. If System On is unconfirmed, check
  the inverter and use the inverter menu to turn it On if it is Off. If Node-RED restarts while the journal is pending, watch the recovery
  status and do not issue another restart. A pending Off phase waits 10 seconds after Node-RED starts, then makes one
  unlock/System On attempt; a persisted On attempt is only verified, not replayed. If verification does not confirm
  On, inspect locally and turn it On if needed. An unreadable journal requires
  manual inspection. The cooldown remains across completed restarts and Node-RED restarts. If the journal is unreadable, inspect the inverter and use
  **I verified the inverter is On**; do not acknowledge a journal for a different host or unit. Allow at least
  10 minutes before another request.
- Restart and journal acknowledgement use the same dashboard access controls as the existing SolaX On/Off/Test
  controls; confirmation is an accidental-operation guard, not a separate authorization mechanism. Restrict dashboard
  access to trusted operators.
- Live check from the PC: `ssh` to the GX (see `docs/gx-access-paths.md`), then
  `grep "SolaX grid=" /var/log/node-red-venus/current | tail` and `grep "SolaX write" … | tail`.
- After a deploy: confirm the `d#`, the per-minute lines, that `decision=` is sensible, and on the SolaX app graph
  that the overnight charge / discharge cycling has stopped while control is On.
- To stop GX control, set the GX control mode to Off on the page; it attempts to release its outstanding lease and can retry before expiry.
  Release ends the remote command, not autonomous Self Use operation. If communication fails, the inverter-side
  timeout is the fallback; use an independent local stop during commissioning.

## 6. Open items
- **SX10:** a real low-power "wait" state for the inverter needs a supervised bench test (Manual / stop modes write
  settings and block remote control).
- Verify the 0 W hold on hardware and measure the 30 s timeout from the last accepted write. Verify remote mode
  and commanded power clear; distinguish any autonomous Self Use power afterward.
- Pack temperature is not integrated (charging is never commanded anyway); a cold-pack warning on the page would help.
- The GX never commands charging. The owner must limit autonomous charging to 80% and verify independent
  cold-charge protection: the inverter can charge in Self Use whenever the GX is not holding 0 W.
- Dongle timeouts: if they grow, use a wired RS485 → TCP gateway on the inverter COM port.
- SX1 (24 h capture) and SX8 (Venus D-Bus view in VRM) are optional.

## 7. Rules for whoever continues
- Claude plans and reviews; Copilot workers (Herdr) implement on a branch from `origin/master`; one open PR at a time.
- Every write to the inverter needs the owner's explicit yes. Normal control writes the guarded `0x7C` remote-control
  lease; the supervised restart additionally writes only the guarded FC06 unlock and System On/Off values at `0x00`
  and `0x1C`.
- No private IPs, MACs or serials in the repository.
