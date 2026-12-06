function installInfluxWriter(flows, z) {
    const id = 'influx-writer';
    const installed = flows.some(n => n.id === id);
    const grid = flows.find(n => n.id === 'e4766632305fb432');
    const gridPower = flows.find(n => n.id === '751d13b6d943e5e5');
    const temperatures = flows.find(n => n.id === 'virtual-temperatures');
    if (!grid || !gridPower || !temperatures) throw new Error('Influx writer requires GX telemetry sources');
    const gridReader = {
        id: 'influx-grid-power', type: 'victron-input-system', z, name: 'Influx grid power',
        service: gridPower.service, serviceObj: gridPower.serviceObj, path: gridPower.path, pathObj: gridPower.pathObj,
        onlyChanges: false, roundValues: gridPower.roundValues, wires: [[id]], x: 180, y: 5200
    };
    const tick = 'influx-tick';
    const request = 'influx-request';
    const summary = 'influx-grid-summary';
    const readers = [
        gridReader,
        ...[['soc', 'SOC', '/Dc/Battery/Soc', 'State of charge (%)'],
            ['power', 'power', '/Dc/Battery/Power', 'Battery power (W)']]
            .map(([key, label, path, pathName], index) => ({
                ...gridReader, id: `influx-battery-${key}`, name: `Influx battery ${label}`,
                path, pathObj: { path, type: 'float', name: pathName }, roundValues: '1', y: 5120 + 40 * index
            }))
    ];
    // Keep unchanged readings fresh without invoking the writer on every D-Bus update.
    const inputNodes = readers.flatMap(reader => {
        const limiter = `${reader.id}-rate`;
        return [{ ...reader, wires: [[limiter]] }, {
            id: limiter, type: 'delay', z, name: 'At most once per second',
            pauseType: 'rate', rate: '1', nbRateUnits: '1', rateUnits: 'second',
            drop: true, allowrate: false, outputs: 1, wires: [[id]], x: 440, y: reader.y
        }];
    });
    if (installed) {
        let changed = 0;
        for (const node of inputNodes) {
            const existing = flows.find(n => n.id === node.id);
            if (!existing) flows.push(node);
            else if (Object.keys(node).every(key => JSON.stringify(existing[key]) === JSON.stringify(node[key]))) continue;
            else Object.assign(existing, node);
            changed++;
        }
        return changed;
    }
    grid.wires[9].push(summary);
    temperatures.outputs++;
    temperatures.wires.push([id]);
    const nodes = [
        { id, type: 'function', z, name: 'Influx writer', func: '', outputs: 1, wires: [[request]], x: 830, y: 5080 },
        { id: tick, type: 'inject', z, name: 'Write Influx batch', repeat: '10', once: true, onceDelay: '1',
            props: [{ p: 'topic', vt: 'str' }], topic: tick, wires: [[id]], x: 180, y: 5080 },
        { id: summary, type: 'change', z, name: 'Influx grid summary',
            rules: [{ t: 'set', p: 'topic', pt: 'msg', to: summary, tot: 'str' }], wires: [[id]], x: 440, y: 5040 },
        { id: request, type: 'http request', z, name: 'Write to InfluxDB', method: 'POST', url: '', ret: 'txt',
            paytoqs: 'ignore', tls: '', persist: false, senderr: true, headers: [], wires: [[id]], x: 1090, y: 5080 },
        { id: 'influx-request-error', type: 'catch', z, name: 'Influx transport error',
            scope: [request], uncaught: false, wires: [[id]], x: 590, y: 5120 },
        ...inputNodes
    ];
    flows.push(...nodes);
    return nodes.length + 2;
}

module.exports = { installInfluxWriter };
