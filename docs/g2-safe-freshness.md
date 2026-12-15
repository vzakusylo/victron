# G2-SAFE: distinguish frozen inputs from steady measurements

The [G2 input inventory and candidate paths](grid-g2-design.md) identify the
six Victron inputs. Their five-second re-emits establish delivery to Node-RED,
not acquisition by the device. Identical cached and newly sampled values are
indistinguishable without independent evidence. No deployed source stamp or
per-acquisition heartbeat has been verified for these inputs.

| Signal | What it establishes | False alarms and missed freezes |
|---|---|---|
| Driver sample sequence or timestamp | An advancing sequence or timestamp can certify a successful acquisition, even at constant power, if generated after the relevant registers are read. | A loop counter, systemcalc tick, partial read, or replayed timestamp can mask a frozen property. Clock steps, wrap, restart, and normal jitter can look like failures without epoch and clock handling. |
| D-Bus `ItemsChanged` / per-path value change | A real change is evidence of activity on that path at that instant; it is not a periodic heartbeat. | Healthy constant voltage, zero current, and night PV may never change; noise or recomputation from another input can mask an upstream freeze. |
| D-Bus unique owner and `/Connected` | Owner loss or explicit disconnect invalidates evidence immediately; a new owner requires a new acquisition. | A benign service restart briefly invalidates input; a live service can keep serving frozen registers. Reconnect alone proves nothing about the measurement. |
| Meter forward/reverse energy or MultiPlus energy counters, if exposed | Movement under sustained flow corroborates activity on that device and direction; compare the energy delta to integrated power over a window. | Zero flow, low power, quantization and reset can hold or jump counters. Energy can move while a power register is frozen; a MultiPlus counter cannot certify a separate meter or another phase. |
| Multi-signal consistency | Compare configured L1 meter to systemcalc grid, VE.Bus input/output and load with topology and sign accounted for; compare SmartShunt current and Ah trend, or charger power/current against PV aggregate. Useful as a diagnostic when other signals are independently fresh. | Sampling skew, losses, unmetered branches, low-current deadbands and transients cause mismatches. Shared caches and common failures can remain consistent. Battery current noise is not proof of fresh voltage or Ah. |

Prefer source acquisition evidence tied to the exact property and source epoch.
Verify the configured meter, SmartShunt instance, VE.Bus contributors and each
PV producer; an aggregate is not certified by one contributor or a generic
systemcalc heartbeat. Keep acquisition age separate from arrival age. Use a
local monotonic clock for evidence age; adapters must handle sequence wrap and
resets without treating duplicates as new samples. Invalidate evidence on
disconnect or epoch change. Discard the cached acquisition on every disconnect:
even a same-owner reconnect remains `unknown` until evidence stamped at or
after reconnect arrives. A replacement epoch does not inherit that cutoff:
evaluate its own acquisition stamp and reject evidence from the old epoch.
Start as `unknown`, report `fresh` only with
current-epoch evidence, and report `stale` when that evidence expires. DC
system power is informational. Candidate ages (CT and AC load 10 s, battery
30 s, PV 60 s) are replay parameters, not hardware-approved thresholds.

## Recommended reaction, pending owner approval

Use input-specific inhibit rules rather than a blanket shutdown: stale CT
must revoke export-charge boost and stop CT-dependent adjustments; stale
battery voltage or Ah must inhibit force charging and adjustments that depend
on the missing battery data; stale PV must not contribute charging headroom.
Stale AC load must inhibit load-derived manual discharge, force charging
(including its grid target, headroom and charge allowance), and load-derived
high-voltage/adaptive support targets. Do not use cached load for the daytime
high-load or overload branches. Withdraw any outstanding request derived from
those branches via the approved fallback, rather than holding the last target
or substituting zero load. Independent protection and fresh-CT overload
evidence still apply.
Treat unknown and disconnected critical data as unavailable once the mode is
armed. Keep independent protections, BMS limits and tariff clock/rollovers
running; mark accounting intervals without reliable CT evidence incomplete
rather than integrating cached power as measured or treating it as zero.
Withdraw already-issued discretionary requests through the actuator path, not
just by suppressing future writes. Publish per-input reason, age and
transitions; require sustained current-epoch evidence before re-enabling.

**OWNER DECISIONS (open; no targets or timing approved here):**

| Decision | Owner to specify |
|---|---|
| Conservative setpoints | Exact ESS AC power setpoint (W), DVCC max charge current (A), and VE.Bus AC input current limit (A), or explicit no-write policy for each actuator, per unavailable input and combined failure. |
| Actuator priorities | Which fallback wins across simultaneous faults and conflicts with schedule, manual override, and independent protections; ordering of writes and whether a conservative write may bypass existing rate limits. |
| Readback deadlines | Maximum time from invalidation to observed ESS, DVCC and VE.Bus fallback readback, including queueing, retries and rate limits; escalation if readback is missing or mismatched. |
| Recovery dwell | Minimum continuous fresh duration and required acquisition cadence for every affected input; restart dwell on another timeout, disconnect or owner change. |

## Acceptance before enabling `g2-safe-mode`

- Verify acquisition semantics and gaps read-only on the installed devices,
  including steady/zero flow, night PV, load changes and reconnects. Fail
  qualification if any critical property lacks independent evidence. Collect
  about 24 hours of shadow data with no unexplained invalidations in healthy
  operation; choose timeouts from measured cadence plus jitter.
- In Test GX, inject per-property freezes with cached re-emits, duplicates,
  disconnect, owner replacement and recovery while unrelated signals change.
  Confirm no false stale on steady samples with advancing stamps. For all
  four Phase A cases, verify the approved actuator readback deadline (including
  rate limits), no premature recovery, and preserved midnight rollover.
- Replay a fault from an active discretionary request: reach the approved
  fallback by the readback deadline; inject isolated fresh acquisitions
  separated by gaps that invalidate freshness before the approved dwell.
  Assert readbacks stay at fallback with no toggling. Then deliver sustained
  current-epoch acquisitions: assert no restoration before the full dwell
  after the last invalidation and one transition back to normal control once
  it completes.
- Register the flag default OFF with title, description, creation date and
  acceptance checks in `lib/feature-flags.js` only when implementing runtime
  behavior. Use `assertFlagOffMatchesMaster` with a golden from a named master
  commit and compare controller outputs and writes; run `flags-check`.
  Enable only after the rollout gate passes, with a reason.

The prototype is an export-only CommonJS module (`lib/grid/freshness.cjs`),
not a numbered flow's `.js` include. It is not wired into a node and no
flag is registered.
The winter-night recording supplies zero PV and elapsed time; the existing
`grid-stale-inputs.yml` and `grid-edges-stale-ct.yml` (formerly the midnight
case in `grid-edges.yml`) supply held values and freeze durations. These
fixtures have no acquisition stamps: the tests inject hypothetical evidence
to compare identical steady and frozen traffic, not to claim hardware proof.
The existing Test GX `expected_fail` annotations remain unchanged.
