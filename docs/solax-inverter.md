# SolaX X1-Hybrid G4 on the GX

See the [operating handoff](solax-operations.md) for wiring, device-test observations and operating procedures.

Set `VICTRON_SOLAX_HOST` in the private `settings-user.js` startup environment and optionally set
`VICTRON_SOLAX_UNIT` (default 1). The GX connects on the LAN to TCP port 502. Do not expose Modbus TCP
to the internet or allow competing writers. The dashboard works in **Off** without sending writes.

| Function | Registers | Telemetry |
|---|---|---|
| FC04 | `0x00`, `0x01`, `0x02`, `0x07`–`0x09` | Grid V/A ×0.1, inverter signed W, Hz ×0.01, inverter °C, run mode (2 = Normal, 20 = Normal (R) under remote control) |
| FC04 | `0x14`–`0x16`, `0x1C`, `0x24`–`0x25` | Battery V and signed A ×0.1, signed W, SOC %, BMS charge/discharge A ×0.1 |
| FC04 | `0x100`, `0x101`, `0x102`, `0x106`, `0x10A`, `0x10C` | Remote mode, finish flag, target, actual, upper and lower bounds |
| FC03 | `0x8B`, `0x90`–`0x91` | Use mode (0 = Self Use, 3 = Manual), charge/discharge A ×0.1 |
| FC16 | `0x7C` (13 words) | Mode 1, Set 1, active W low/high, reactive 0/0, duration 30 s, SOC 0, energy 0/0, charge/discharge 0/0, timeout 30 s |

Signed 32-bit values put the low word first. Negative battery or command power means discharge;
positive command power means charge. Negative house CT power means grid export. The dashboard
separates the last acknowledged write from the inverter's reported remote target. A release is 13 zero words.

## Control and safety

Node 01 publishes its existing scheduled setpoint (the hour-budget target when active) and its measured
house CT sample. The CT already includes SolaX power, including in the export guard. Nothing is added
to that reading and the MultiPlus ESS retains its fast loop. Every 10 s SolaX can take a further step of
up to 250 W toward discharge if import minus budget minus 300 W exceeds 100 W. If that difference
falls below −100 W it steps toward zero. Inside the ±100 W deadband it holds the previous target.
Export takes the unwind path immediately on the next decision. The write range is −500 to 0 W;
**the GX never commands charging**.

Discharge requires both **SOC >60% and pack voltage >370.0 V** measured at the inverter.
If either guard trips, the target goes straight to zero and push resumes only above **62% and
372.0 V**. A GX restart also requires both resume thresholds. Readings above 420 V are implausible
for this 96-cell pack and block push; this is a telemetry validity check, not an overvoltage limit.
Voltage is an additional guard against incorrect emulated LEAF SOC, not a substitute
for independent BMS limits. The owner must limit the inverter's autonomous charging to **80%**
and verify independent cold-charge protection. Self Use can charge when the GX is not holding.

**Off** (default), **Test** (log only), and **On** persist in `grid-control-config/solax-control.json`.
On sends a new mode-1 lease every 10 s with a 30 s duration and timeout, even at the power cap.
With fresh Self Use telemetry but no push (including a stale grid budget or non-Normal run mode),
it holds **0 W** to prevent autonomous charging and discharging while remaining ready. This is
not the all-zero release. Off/Test, stale or offline inverter telemetry, or leaving Self Use
releases an outstanding lease; if a release cannot reach the inverter, the timeout is the fallback.

The SolaX page's supervised restart requires explicit confirmation, releases remote control, pauses
normal control writes, and then uses only the allow-listed FC06 unlock (`0x00=2014`) and System Off/On
register (`0x1C=0/1`) writes. It is rate-limited to one restart per 10 minutes and keeps recovery status
in the durable journal. Confirmation uses the same existing dashboard access/trust boundary as the
SolaX On/Off/Test controls; it is an accidental-operation guard, not separate operator authorization.

A true low-power wait state is not implemented. Manual/stop mode changes write EEPROM settings
and block remote control (SX6 run 4); a different wait strategy needs a supervised bench test (SX10).

## Daily history

The SolaX page plots inverter and battery power, the GX target, pack voltage and SOC; use Previous,
Today and Next to select the day. Samples follow the per-minute telemetry summary and are written
as JSONL under `/data/home/nodered/grid-control-config/solax-history`. Files use Oslo calendar
dates and retain today plus the previous 30 days.

## Owner commissioning (not yet verified on hardware)

Leave normal operation Off until the owner has verified the 30 s deadline on this firmware. During
an attended commissioning window, verify independent battery limits, use Test to inspect the proposed
target, and enable On only for the supervised trial with a local way to stop the inverter. Confirm
negative remote and battery power and the corresponding reduction at the house CT. Verify that a 0 W hold
prevents autonomous charging and discharging, including outside Normal, before unattended use. Interrupt
GX-to-SolaX communication while a nonzero command is active so no release can arrive. Measure from
the last accepted write: remote mode and target must return to zero within 30 s, and commanded power
must stop. Distinguish any autonomous Self Use behavior from remote power. Disable control if any
check fails; verify recovery with Off before unattended use. Only the 60 s discharge lease has been
observed on the device so far.
