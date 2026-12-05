# Anenji inverter and SolarAssistant handoff

## Goal
A read-only Anenji inverter dashboard on the GX, fed by SolarAssistant's local MQTT broker and isolated from
grid control. The optional PV charge gate is a separate, explicitly armed write path.

## Done
- **Done — #236 (d#275 / i#105):** Added the read-only dashboard, synthetic MQTT fixture, unit tests, and Test GX scenario.
- **Done — #238 (d#279 / i#107):** Aligned the read-side topic names, units, battery sign and availability with the
  real capture. MQTT login comes from private `settings-user.js` environment variables; no GX editor changes are needed.
- **Done — #240 (d#281 / i#109):** Added an opt-in PV charge gate with a time-weighted 10-minute mean, hysteresis,
  hold, SoC limits, and write pacing. Off and Test never publish. On writes only the selected advertised setting,
  checks read-back, and interlocks on failure. No Victron or heat-pump output is wired to it.

## Setup and remaining checks

- Configure the broker host and MQTT login through the [private settings workflow](../scripts/SECRETS.md).
  The page remains offline until it receives broker data. Energy-total reset timing was not verified.
- The owner restarted the broker after an initial capture connected and subscribed but received no messages in
  60 seconds. If it recurs, check the SolarAssistant Configuration page for broker state and inverter connectivity,
  then repeat a read-only subscription to `solar_assistant/#`. Never publish while diagnosing telemetry.
- Keep the PV gate in Test until the effects of both selected values have been checked on the actual loads and a
  recovery path has been verified. No setting has a verified safe default: remote Off may cut both output and wake
  telemetry, power saving may cut output, and priority settings are not a substitute for a bypass or drain control.

Read-only broker diagnostics can confirm whether Mosquitto is listening and has established clients on TCP 1883.
Manage SolarAssistant settings and authorized SSH keys through its UI, not through SSH.

## Real MQTT capture (2026-12-03 ~20:47 UTC, after the owner restarted the broker)
The subscription saw 60 topics under `solar_assistant/`: inverter PV, battery, grid, load, and output measurements;
inverter mode, priorities, and limits; battery voltage, current, power, SoC, and capacity; energy totals; grid prices,
weather, system information, and `status`. PV measurements under `inverter_1/` use `pv_power`, `pv_voltage`, and
`pv_current` without an extra `_1` suffix. Payloads are plain numbers or strings. Battery current and power are
**negative when discharging**: the capture observed -0.7 A and -38 W at night with PV and load both at zero.
