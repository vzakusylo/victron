'use strict';

const { loadNode, readSource } = require('../../tests/harness');

// The benchmark extracts one function from the built flow. Since #308 it also
// needs the timing helpers, with tracing disabled just as on the full-node path.
const timing = readSource('lib/grid/perf-blocks.js');

function loadChartEncoder(file, body) {
    const encoder = body?.match(/^function gridLiveHighResolution\(model\) \{[\s\S]*?^\}/m)?.[0];
    if (!encoder) throw new Error('Missing grid-live chart encoder');
    const prefix = encoder.includes('gridBlockStart(') ? 'const __perfTrace = null;\n' + timing + '\n' : '';
    return loadNode(file, prefix + encoder + '\nreturn gridLiveHighResolution(msg.model);');
}

module.exports = { loadChartEncoder };
