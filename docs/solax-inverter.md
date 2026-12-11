# SolaX X1-Hybrid G4 on the GX

Set `VICTRON_SOLAX_HOST` in the private `settings-user.js` startup environment and optionally set
`VICTRON_SOLAX_UNIT` (default 1). The GX connects on the LAN to TCP port 502. Do not expose Modbus TCP
to the internet or allow competing writers. The dashboard works in **Off** without sending writes.

| Function | Registers | Telemetry |
|---|---|---|
| FC04 | `0x00`, `0x01`, `0x02`, `0x07`–`0x09` | Grid V/A ×0.1, inverter signed W, Hz ×0.01, inverter °C, run mode (2 = Normal) |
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
up to 250 W toward discharge if import minus budget minus 300 W exceeds 100 W. Below budget by
more than 600 W it can step toward charge if allowed. Inside the ±100 W deadband it holds the
previous target; below the deadband it otherwise steps toward zero. Export while pushing takes the
unwind path immediately on the next decision. Limits are ±500 W.

The GX sends no commands with a stale CT, stale/offline telemetry, non-normal run mode, or non-Self Use
mode. Discharge requires SOC above 20%; charge requires SOC below 95% and trusted pack temperature
of at least +5 °C. No Battery-Emulator pack temperature source is integrated, so **remote charging is
disabled**. Inverter temperature is not pack temperature. The inverter can still charge autonomously
in Self Use; the GX's charge guard does not protect against that. Verify independent BMS cold-charge
protection before enabling Self Use.

**Off** (default), **Test** (log only), and **On** persist in `grid-control-config/solax-control.json`.
On sends a new 30 s lease every 10 s, even at the power cap. Off/Test or a guard trip after commanding
triggers one explicit release; after loss of communication the lease is the fallback. No software timer
on the GX can guarantee stopping an inverter it cannot reach.

## Owner commissioning (not yet verified on hardware)

Leave normal operation Off until the owner has verified the 30 s deadline on this firmware. During
an attended commissioning window, verify independent battery limits, use Test to inspect the proposed
target, and enable On only for the supervised trial with a local way to stop the inverter. Confirm
negative remote and battery power and the corresponding reduction at the house CT. Interrupt
GX-to-SolaX communication while a nonzero command is active so no release can arrive. Measure from
the last accepted write: remote mode and target must return to zero within 30 s, and commanded power
must stop. Distinguish any autonomous Self Use behavior from remote power. Disable control if any
check fails; verify recovery with Off before unattended use. Only the 60 s discharge lease has been
observed on the device so far.
