function installVirtualDevices(flows, z) {
    if (flows.some(n => n.id === 'virtual-temperatures')) {
        const boiler = flows.find(n => n.id === 'virtual_boiler_temperature');
        if (!boiler) throw new Error('Missing installed virtual boiler temperature');
        if (boiler.temperature_type === 5) return 0;
        boiler.temperature_type = 5;
        return 1;
    }
    const rooms = flows.find(n => n.id === 'rooms-model');
    if (!rooms) throw new Error('Virtual temperatures require the Rooms model');
    // The palette embeds these IDs in D-Bus settings paths, which cannot contain hyphens.
    const devices = [
        ['virtual_air_temperature', 'Air monitor temperature', 3],
        ['virtual_outdoor_temperature', 'Outdoor temperature', 4],
        ['virtual_boiler_temperature', 'Boiler temperature', 5]
    ];
    rooms.wires[0].push('virtual-temperatures');
    flows.push({
        id: 'virtual-temperatures', type: 'function', z, name: 'Virtual devices',
        func: '', outputs: devices.length, x: 830, y: 4880, wires: devices.map(([id]) => [id])
    }, ...devices.map(([id, name, temperature_type], index) => ({
        id, type: 'victron-virtual', z, name, device: 'temperature', temperature_type,
        default_values: false, outputs: 1, x: 1100, y: 4840 + index * 40, wires: [[]]
    })));
    return devices.length + 2;
}

module.exports = { installVirtualDevices };
