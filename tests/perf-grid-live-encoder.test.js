'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadChartEncoder } = require('../tools/perf/grid-live-encoder');
const file = 'Battery + Grid Controller';
const body = require('../flows.json').find(n => n.type === 'function' && n.name === file).func;

test('isolated grid-live encoder returns identical bytes before and after block timing', () => {
    // Keep this test usable in shallow checkouts without the pre-#308 Git history.
    const legacy = body.replace('const encodeStart = gridBlockStart();', '')
        .replace("gridBlockEnd('gridLiveHighResolution', encodeStart);", '');
    assert.notEqual(legacy, body);
    for (const source of [legacy, body]) {
        const node = loadChartEncoder(file, source);
        const previous = { hour: 0, over: true, rows: [[0, 1, 2, 3, null, 5, 6, 1, 0]] };
        const current = { hour: 3600000, over: true, rows: [[0, 7, 8, 9, 10.6, 12, 13, 0, 1]] };
        node.context.set('gridLiveSeconds', { previous, current });
        const run = () => node.run({ model: { start: 0, end: 7200000 } }).result;
        const expected = [{ hour: 0, plot: '0,1,2,,5,6,1,0' }, { hour: 3600000, plot: '0,7,8,11,12,13,0,1' }];
        assert.deepEqual(run(), expected);
        current.rows.push([1, 1, 2, 3, 4, 5, 6, 1, 1]);
        expected[1].plot += '\n1,1,2,4,5,6,1,1';
        assert.deepEqual(run(), expected);
    }
});
