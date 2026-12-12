//! D-Bus read-back and channel configuration for the grid controller (01).
const feedbackChannels = [
    { name: 'DVCC', topic: 'charge-current-limit', path: '/Settings/SystemSetup/MaxChargeCurrent', gap: 10100, tolerance: 0.01 },
    { name: 'ESS', topic: 'grid-setpoint', path: '/Settings/CGwacs/AcPowerSetPoint', gap: 10100, tolerance: 0 },
    { name: 'VE.Bus', topic: 'ac-input-current-limit', path: '/Ac/In/1/CurrentLimit', gap: 0, tolerance: 0.01 }
];

async function withGridBus(operation, onClose) {
    return withVictronBus((invoke, listNames) => operation(listNames, async (destination, path) => {
        const value = await invoke({ destination, path, interface: 'com.victronenergy.BusItem', member: 'GetValue' });
        return value?.[1]?.[0];
    }), 3000, 'D-Bus read-back timed out', onClose);
}

async function readGridOutput(channel) {
    const value = await withGridBus(async (listNames, read) => {
        if (channel.name !== 'VE.Bus') return read('com.victronenergy.settings', channel.path);
        // Match the exact instance configured on the existing VE.Bus writer.
        const names = await listNames();
        const matches = await Promise.allSettled(names.filter(name => name.startsWith('com.victronenergy.vebus.'))
            .map(async name => await read(name, '/DeviceInstance') === 276 ? name : undefined));
        const destinations = matches.filter(m => m.status === 'fulfilled' && m.value);
        if (destinations.length !== 1) throw new Error('VE.Bus instance 276 unavailable or ambiguous');
        return read(destinations[0].value, channel.path);
    });
    if (!Number.isFinite(value)) throw new Error('D-Bus returned no numeric value');
    return { value };
}
