# GX virtual temperatures

Deploying the flow registers three temperature devices automatically in the GX device list with the installed Victron Node-RED palette (verified against 1.6.31):

| GX name | GX type | Source |
|---|---|---|
| Air monitor temperature | Room | Air monitor temperature channel in the Rooms model |
| Outdoor temperature | Outdoor | Heat pump outdoor sensor, DP 103 |
| Boiler temperature | Generic | Heat pump boiler tank sensor, DP 108 |

The room channel is explicitly selected by its stable Rooms model key. Other room sensors are discovered at runtime and need a configured node and a stable mapping before they can be published. Keep the existing virtual node IDs when editing the flow: the palette uses them to look up persistent GX/VRM device instances, and handles instance conflicts itself.

Only fresh finite temperatures are sent, at most once per 10 seconds per device. When readings stop, the publisher stops updating the device; it does not replace the previous value with zero or remove the device.

On a GX linked to VRM, check **Device list** on GX and **Advanced** in VRM after telemetry has had time to upload. Test GX uses palette 1.6.65. The Rooms scenario checks registration and temperature values on the simulator's D-Bus; the simulator has no VRM uplink.

The same readings can be recorded independently in [Grafana via InfluxDB](grafana.md).

Heat pump power is not published: the live palette has neither a virtual heat-pump device nor a generic virtual energy meter. It requires an owner-managed palette upgrade to at least 1.6.65.
