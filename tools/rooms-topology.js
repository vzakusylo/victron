function installRooms(flows, z) {
    if (flows.some(n => n.id === 'rooms-model')) return 0;
    const devices = flows.find(n => n.id === 'dv-fn-01');
    const temperatures = flows.find(n => n.id === 'temps-tab-01');
    const order = temperatures.order + 1;
    for (const n of flows) {
        if (n.type === 'ui_tab' && n.order >= order) n.order++;
    }
    devices.wires[0].push('rooms-model');
    const nodes = [
        { id: 'rooms-tab', type: 'ui_tab', name: 'Rooms', icon: 'meeting_room', order },
        { id: 'rooms-group', type: 'ui_group', name: 'Rooms', tab: 'rooms-tab', order: 1, disp: false, width: '12' },
        { id: 'rooms-model', type: 'function', z, name: 'Rooms model', func: '', outputs: 2,
            x: 510, y: 4600, wires: [['rooms-page'], ['rooms-tuya-01']] },
        { id: 'rooms-page', type: 'ui_template', z, name: 'Rooms page', group: 'rooms-group',
            order: 1, width: 0, height: 0, format: '', storeOutMessages: false, fwdInMessages: false,
            resendOnRefresh: false, templateScope: 'local', x: 760, y: 4560, wires: [['rooms-ui-input']] },
        { id: 'rooms-ui-input', type: 'switch', z, name: 'Allow Rooms dashboard actions', property: 'topic',
            propertyType: 'msg', rules: [{ t: 'regex', v: '^rooms-(set|refresh)$', vt: 'str', case: false }],
            checkall: 'false', outputs: 1, x: 200, y: 4560, wires: [['rooms-model']] },
        { id: 'rooms-clock', type: 'inject', z, name: 'Refresh room ages', repeat: '15',
            props: [{ p: 'topic', vt: 'str' }], topic: 'rooms-tick', once: true, onceDelay: '1',
            x: 200, y: 4600, wires: [['rooms-model']] },
        { id: 'rooms-tuya-01', type: 'tuya-smart-device', z, deviceName: '4-433',
            disableAutoStart: false, deviceId: '', deviceKey: '', deviceIp: '', storeAsCreds: true,
            retryTimeout: '5000', findTimeout: '10000', tuyaVersion: '3.5', eventMode: 'event-both',
            logLevel: 'log-level-error', x: 760, y: 4640, wires: [['rooms-data'], ['rooms-status']] },
        ...['data', 'status'].map((type, i) => ({
            id: 'rooms-' + type, type: 'change', z, name: 'Heater ' + type,
            rules: [{ t: 'set', p: 'topic', pt: 'msg', to: 'rooms-' + type, tot: 'str' }],
            x: 200, y: 4640 + i * 40, wires: [['rooms-model']]
        }))
    ];
    flows.push(...nodes);
    return nodes.length + 1;
}

function stuaAvailability(flows, check = false) {
    const node = flows.find(n => n.id === 'stua-tuya-01' && n.type === 'tuya-smart-device');
    if (!node) return 0;
    const disabled = require('../lib/stua-device-policy').stuaDeviceDisabled();
    if (Boolean(node.d) === disabled) return 0;
    if (!check) {
        if (disabled) node.d = true;
        else delete node.d;
    }
    return 1;
}

function installStua(flows, z) {
    if (flows.some(n => n.id === 'stua-model')) return 0;
    flows.find(n => n.id === 'dv-fn-01').wires[0].push('stua-model');
    flows.find(n => n.id === 'temps-page-01').wires[0] = ['stua-ui'];
    const nodes = [
        { id: 'stua-model', type: 'function', z, name: 'Stua socket model', func: '', outputs: 2,
            x: 540, y: 4760, wires: [['temps-page-01'], ['stua-tuya-01']] },
        { id: 'stua-ui', type: 'switch', z, name: 'Allow Temperatures dashboard actions', property: 'topic',
            propertyType: 'msg', rules: ['ui', 'stua-action'].map(v => ({ t: 'eq', v, vt: 'str' })),
            checkall: 'false', outputs: 2, x: 230, y: 4760, wires: [['temps-fn-01'], ['stua-model']] },
        { id: 'stua-clock', type: 'inject', z, name: 'Check Stua socket automation', repeat: '15',
            props: [{ p: 'topic', vt: 'str' }], topic: 'stua-tick', once: true, onceDelay: '1',
            x: 230, y: 4800, wires: [['stua-model']] },
        { id: 'stua-tuya-01', type: 'tuya-smart-device', z, deviceName: 'Stua hun',
            disableAutoStart: false, deviceId: '', deviceKey: '', deviceIp: '', storeAsCreds: true,
            retryTimeout: '5000', findTimeout: '10000', tuyaVersion: '3.3', eventMode: 'event-both',
            logLevel: 'log-level-error', x: 780, y: 4800, wires: [['stua-data'], ['stua-status']] },
        ...['data', 'status'].map((type, i) => ({
            id: 'stua-' + type, type: 'change', z, name: 'Stua socket ' + type,
            rules: [{ t: 'set', p: 'topic', pt: 'msg', to: 'stua-' + type, tot: 'str' }],
            x: 230, y: 4840 + i * 40, wires: [['stua-model']]
        }))
    ];
    flows.push(...nodes);
    return nodes.length + 2;
}

module.exports = { installRooms, installStua, stuaAvailability };
