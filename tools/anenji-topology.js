function anenjiTopology(z) {
    const broker = 'anenji-broker';
    const tab = 'anenji-tab';
    const group = 'anenji-group';
    const model = 'anenji-model';
    const page = 'anenji-page';
    return [
        { id: broker, type: 'mqtt-broker', name: 'SolarAssistant', broker: '${VICTRON_SOLAR_ASSISTANT_HOST}',
            port: '1883', clientid: 'victron-anenji-dashboard', autoConnect: false, usetls: false,
            protocolVersion: '4', keepalive: '60', cleansession: true },
        { id: tab, type: 'ui_tab', name: 'Anenji inverter', icon: 'solar_power', order: 20 },
        { id: group, type: 'ui_group', name: 'Telemetry', tab, order: 1, disp: false, width: '12' },
        ...['inverter_1', 'battery_1', 'total'].map((source, i) => ({
            id: 'anenji-input-' + source, type: 'mqtt in', z, name: 'SolarAssistant ' + source,
            topic: 'solar_assistant/' + source + '/+/state', qos: '0', datatype: 'utf8', broker,
            x: 180, y: 4400 + 40 * i, wires: [[model]]
        })),
        { id: 'anenji-clock', type: 'inject', z, name: 'Refresh Anenji data age',
            props: [{ p: 'topic', vt: 'str' }], topic: 'anenji-refresh', repeat: '2',
            once: true, onceDelay: '0.5', x: 180, y: 4520, wires: [[model]] },
        { id: 'anenji-input-status', type: 'mqtt in', z, name: 'SolarAssistant availability',
            topic: 'solar_assistant/status', qos: '0', datatype: 'utf8', broker,
            x: 180, y: 4560, wires: [[model]] },
        { id: 'anenji-connection-status', type: 'status', z, name: 'SolarAssistant connection status',
            scope: ['anenji-input-status'], x: 180, y: 4600, wires: [[model]] },
        { id: 'anenji-connect', type: 'inject', z, name: 'Connect SolarAssistant',
            props: [{ p: 'topic', vt: 'str' }], topic: 'anenji-connect', once: true, onceDelay: '1',
            x: 180, y: 4640, wires: [[model]] },
        { id: model, type: 'function', z, name: 'Anenji inverter', func: '', outputs: 2,
            x: 460, y: 4440, wires: [[page], ['anenji-output']] },
        { id: 'anenji-output', type: 'mqtt out', z, name: 'SolarAssistant connection and PV gate',
            topic: '', qos: '0', retain: 'false', broker, x: 730, y: 4480, wires: [] },
        { id: page, type: 'ui_template', z, name: 'Anenji inverter page', group, order: 1,
            width: 0, height: 0, format: '', storeOutMessages: false, fwdInMessages: false,
            resendOnRefresh: true, templateScope: 'local', x: 700, y: 4440, wires: [[model]] }
    ];
}

const anenjiTopologyUpdates = {
    'anenji-broker': ['autoConnect'],
    'anenji-model': ['outputs', 'wires'],
    'anenji-page': ['storeOutMessages', 'wires']
};

module.exports = { anenjiTopology, anenjiTopologyUpdates };
