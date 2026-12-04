# Rooms dashboard

Rooms reuses the Devices room-sensor feed and does not change Temperatures history.
Set `VICTRON_ROOM_ORDER` in the Node-RED service environment to a comma-separated
list of device names or IDs, matched case-insensitively. Unlisted rooms follow
alphabetically. The trend uses reports received in the last 30 minutes while
Node-RED has been running; it is unknown until two fresh samples are available.

## Voksen sover heater provisioning

Before deploying the Rooms flow, add the heater's actual device ID and local key
to the private `grid-control-config/tuya-devices.json` using the existing
device-record format, with `"node": true` so the periodic local poller does not
open a competing connection. Preserve that flag after rerunning Tuya device
setup, and mirror it in the heater's metadata record if present. Add
`rooms-tuya-01` to the private `tuya-nodes.json` with
that `deviceId`, the heater's LAN address as `deviceIp`, and `tuyaVersion` set to
`"3.5"`. Do not copy those values into the repository. The GX deploy preflight
blocks the new flow if the private mapping is missing or invalid. After the flow
is deployed, use the standard secret reload procedure to restart Node-RED with
the new mapping; code-only deployment does not reload service environment values.

Confirm the four boolean switch DPS in the device metadata (`switch_1` through
`switch_4`, or the corresponding named switches in the owner's Smart Life
device definition). The default mapping is `1,2,3,4`. If the metadata differs,
set `VICTRON_VOKSEN_SWITCH_DPS` in the Node-RED service environment to the four
verified IDs in switch order before reloading. Compare the dashboard's four
reported states with Smart Life before using manual controls. The dashboard
shows confirmation only after matching feedback from the device. It does not
implement an automatic switching rule or force other switches off.

## Temperatures and Stua hun

The Temperatures chart uses the existing room catalogue, including the Smart
Life Stair temperature sensor. If Stair is missing, verify its private Tuya
metadata has a temperature datapoint and that the sensor has reported locally
or through the cloud. The chart excludes Temp hp without removing its data
elsewhere. A series breaks after a gap longer than 30 minutes.

Provision `stua-tuya-01` the same way as the Rooms heater, using the private
Smart Life **Stua hun** record, `"node": true`, and protocol `"3.3"`. Confirm
that cutting and restoring power is supported by the air-to-air unit and that
the socket is rated for its load before enabling this feature. Verify the
boolean relay DP (default `1`; override with `VICTRON_STUA_SWITCH_DP`). The
temperature source defaults to the unique room sensor named `stue`;
`VICTRON_STUA_SENSOR` can select its private device ID instead.

Automation starts disabled. The target starts at 21 °C and is adjusted in
0.5 °C steps. Settings are stored in Node-RED context; retention across
restarts requires a persistent context store. Automation switches on strictly
below target minus 0.5 °C and off strictly above target plus 0.5 °C. Both
manual and automatic switching wait at least ten minutes after the last
observed change or initial connection. Missing, stale, or ambiguous
temperatures and an offline or unknown socket block automation. A stale
reading holds the last relay state, even if it is on; it does not force the
heat pump off. Check the socket manually if the sensor stops reporting.

An accepted manual command holds the chosen state until a fresh reading
enters a threshold zone again (returning from the deadband or crossing
straight to the opposite zone). An unavailable sensor cannot clear the
override. The dashboard confirms a command only after matching feedback.
