'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const schema = require('../tools/gx/evidence-schema');

test('evidence ranges distinguish zero, signed power, fractions and integer counters', () => {
    for (const [field, validate, valid, invalid] of [
        ['interval p95', schema.cadence, [1, 10000], [0, -1, 10001, '1']],
        ['age or elapsed time', schema.nonnegative, [0, 0.5], [-1, Infinity, '0']],
        ['bytes or calls', schema.count, [0, 1], [-1, 0.5, 2 ** 53, '1']],
        ['fraction', schema.fraction, [0, 1], [-1, 1.01, '1']],
        ['percentage', schema.percent, [0, 100], [-1, 101, '100']],
        ['signed power', schema.signed, [-1, 0, 1], [Infinity, NaN, '0']]
    ]) {
        for (const value of valid) assert.equal(validate(value), true, `${field}: ${value}`);
        for (const value of [...invalid, null, undefined]) assert.equal(validate(value), false, `${field}: ${value}`);
    }
});

test('JSONL validation retains a complete last record after malformed evidence', () => {
    const result = schema.parseRecords('{"t":\n{"t":1,"rule":"grid_feedback"}', row => schema.count(row?.t));
    assert.deepEqual(result, { rows: [{ t: 1, rule: 'grid_feedback' }], malformed: true });
    assert.deepEqual(schema.parseRecords('{"t":1}', row => schema.count(row?.t)), {
        rows: [{ t: 1 }], malformed: false
    });

    test('CPU evidence requires observed samples consistent with idle and low counters', () => {
        const good = { at: 1, idlePct: 20, samples: 5, low: 0 };
        for (const [overrides, valid] of [
            [{}, true], [{ samples: 1 }, true], [{ samples: 0 }, false], [{ samples: -1 }, false],
            [{ samples: undefined }, false], [{ samples: '5' }, false], [{ low: 6 }, false],
            [{ low: 5 }, false], [{ idlePct: 0 }, false], [{ idlePct: 0, low: 1 }, true],
            [{ idlePct: 10, low: 5 }, true]
        ]) assert.equal(schema.cpu({ ...good, ...overrides }), valid, JSON.stringify(overrides));
    });
});
