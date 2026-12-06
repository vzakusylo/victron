# GX virtual temperatures

Deploying the flow registers three temperature devices automatically in the GX device list:

| GX name | GX type | Source |
|---|---|---|
| Air monitor temperature | Room | Air monitor temperature channel in the Rooms model |
| Outdoor temperature | Outdoor | Heat pump outdoor sensor, DP 103 |
| Boiler temperature | WaterHeater | Heat pump boiler tank sensor, DP 108 |

The room channel is explicitly selected by its stable Rooms model key. Other room sensors are discovered at runtime and need a configured node and a stable mapping before they can be published. Keep the existing virtual node IDs when editing the flow: the palette uses them to look up persistent GX/VRM device instances, and handles instance conflicts itself.

Only fresh finite temperatures are sent, at most once per 10 seconds per device. The freshness of new Qingping realtime temperatures uses GX receive time so a slow monitor clock does not suppress publication. Historical samples keep their device timestamps, and heartbeats and reports without temperature do not refresh the temperature. When readings stop, the publisher stops updating the device; it does not replace the previous value with zero or remove the device.

## Venus OS Large palette upgrade

The installed 1.6.31 palette registers the virtual services but its [virtual input handler](https://github.com/victronenergy/node-red-contrib-victron/blob/v1.6.31/src/nodes/victron-virtual.js) is empty, so flow messages cannot update `/Temperature`. Test GX pins [1.6.65](https://github.com/victronenergy/node-red-contrib-victron/blob/v1.6.65/src/nodes/victron-virtual.js), which handles those messages. A passing Rooms scenario verifies simulator D-Bus values, not compatibility with 1.6.31 or VRM.

On ordinary Node-RED 3.1.15, the [registry prefers a directly installed local module](https://github.com/node-red/node-red/blob/3.1.15/packages/node_modules/@node-red/registry/lib/localfilesystem.js) and filters out the same global package name; registering the same node type twice is not a fallback. On Venus OS Large v3.67, which ships palette 1.6.31, the [launcher removes the userDir `@victronenergy` directory before Node-RED starts](https://github.com/victronenergy/meta-victronenergy/blob/v3.67/meta-venus/recipes-extended/node-red-venus/files/node-red-venus.sh) and the [palette settings deny updates to the bundled module](https://github.com/victronenergy/meta-victronenergy/blob/v3.67/meta-venus/recipes-extended/node-red-venus/files/venus-settings.js). The bundled image copy loads after restart. Do not remove the launcher guard or install an npm overlay. Victron's [installation guide](https://github.com/victronenergy/node-red-contrib-victron/blob/master/docs/INSTALL.md) documents the preinstalled palette for Venus OS Large and npm installation for standalone setups.

1. From the PC, the owner can run the read-only inventory below. It defaults to `-DryRun`, uses the existing Cerbo SSH key, and tries `-TailscaleHost` only on an SSH transport failure. Use `GX_SSH_HOST` for the direct LAN default rather than committing a private address. `-Apply` and `-Rollback` refuse after inventory (even with `-Force`); the script does not install packages, write a backup or log on the GX, or restart Node-RED.

   ```powershell
   .\scripts\gx-palette-upgrade.ps1 -GxHost 'root@<GX_LAN_HOST>' -TailscaleHost 'root@<GX_TAILSCALE_HOST>'
   ```

2. Upgrade using the GX's supported Venus OS **Large** firmware procedure, during a maintenance window with no active DHW or defrost. Confirm the firmware for your hardware bundles at least 1.6.65; for example, the [v3.80 recipe](https://github.com/victronenergy/meta-victronenergy/blob/v3.80/meta-ve-software/recipes-ve/node-red-contrib-victron_1.7.27.bb) pins 1.7.27. Back up the GX configuration and flow beforehand. If necessary, roll back via the GX firmware restore/backup-firmware procedure, not `npm` or the diagnostic script; recheck the loaded palette and control operation after rollback. Restoring a firmware with 1.6.31 restores the virtual-input limitation.

3. After firmware upgrade or rollback, rerun inventory and confirm the loaded palette version in Node-RED **Manage palette**. Once all three inputs are fresh, check that all three virtual `com.victronenergy.temperature.virtual_virtual_*_temperature` services have numeric `/Temperature` within two minutes. Check `/data/home/nodered/grid-control-logs/grid-hour-budget/progress.json` twice within the same hour and confirm `second` advances. Check **Device list** on GX and **Advanced** in VRM after upload. Investigate missing or stale source readings separately from a palette failure.

`node tools/test-gx/palette-compatibility.js` checks the flow against the recorded live palette in `tools/test-gx/fixture-versions.json` and exits nonzero for the known 1.6.31 mismatch. The Test GX image inventory also reports this as `DIFF` for a backup with that mismatch. Update the recorded version only after verifying the upgraded live GX; keep the emulator pin independent.

The same readings can be recorded independently in [Grafana via InfluxDB](grafana.md).

Heat pump power is not published by this flow.
