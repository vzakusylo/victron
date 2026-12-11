function installSolax(flows, z) {
    const nodes = [
        { id: 'solax-tab', type: 'ui_tab', name: 'SolaX inverter', icon: 'solar_power', order: 21 },
        { id: 'solax-group', type: 'ui_group', name: 'Telemetry and control', tab: 'solax-tab',
            order: 1, disp: false, width: '12' },
        { id: 'solax-clock', type: 'inject', z, name: 'Poll SolaX inverter', topic: 'solax-tick',
            props: [{ p: 'topic', vt: 'str' }], repeat: '1', once: true, onceDelay: '1',
            x: 180, y: 4800, wires: [['solax-model']] },
        { id: 'solax-model', type: 'function', z, name: 'SolaX inverter', func: '', outputs: 1,
            x: 440, y: 4800, wires: [['solax-page']] },
        { id: 'solax-page', type: 'ui_template', z, name: 'SolaX inverter page', group: 'solax-group',
            order: 1, width: 0, height: 0, format: '', storeOutMessages: false, fwdInMessages: false,
            resendOnRefresh: true, templateScope: 'local', x: 690, y: 4800, wires: [['solax-model']] }
    ].filter(node => !flows.some(existing => existing.id === node.id));
    flows.push(...nodes);
    return nodes.length;
}

module.exports = { installSolax };
