'use strict';

function installFeatureFlags(flows, z) {
    if (flows.some(node => node.id === 'feature-flags-model')) return 0;
    const nodes = [
        { id: 'feature-flags-tab', type: 'ui_tab', name: 'Feature flags', icon: 'flag', order: 22 },
        { id: 'feature-flags-group', type: 'ui_group', name: 'Feature flags', tab: 'feature-flags-tab',
            order: 1, disp: false, width: '12' },
        { id: 'feature-flags-model', type: 'function', z, name: 'Feature flags model', func: '', outputs: 1,
            x: 510, y: 5000, wires: [['feature-flags-page']] },
        { id: 'feature-flags-page', type: 'ui_template', z, name: 'Feature flags page', group: 'feature-flags-group',
            order: 1, width: 0, height: 0, format: '', storeOutMessages: false, fwdInMessages: false,
            resendOnRefresh: false, templateScope: 'local', x: 760, y: 5000, wires: [['feature-flags-model']] }
    ];
    flows.push(...nodes);
    return nodes.length;
}

module.exports = { installFeatureFlags };
