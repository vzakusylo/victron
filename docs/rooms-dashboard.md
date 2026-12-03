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
