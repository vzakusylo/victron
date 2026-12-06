const assert = require('node:assert/strict');
const test = require('node:test');
const { loadNode } = require('./harness');

const now = Date.parse('2026-12-06T12:00:00Z');
const air = { key: 'air-monitor:Temperature', value: 21.4, t: now };
const temperature = Temperature => ({ payload: { Temperature } });

function fixture() {
    const node = loadNode('74 Virtual devices.js');
    const hp = { state: 'CONNECTED', dps: { '103': '-2.5', '108': 48 },
        dpObservedAt: { '103': now, '108': now } };
    node.flow.set('heatPump', { hp });
    return { hp, run: (rooms, at = now) => node.run({ payload: { rooms } }, { now: at }).result };
}

test('routes each temperature and throttles independently for ten seconds', () => {
    const { hp, run } = fixture();
    hp.dpObservedAt['108'] = now + 1;
    assert.deepEqual(run([air]), [temperature(21.4), temperature(-2.5), null]);
    assert.deepEqual(run([air], now + 1), [null, null, temperature(48)]);
    assert.deepEqual(run([air], now + 9999), [null, null, null]);
    assert.deepEqual(run([air], now + 10000), [temperature(21.4), temperature(-2.5), null]);
});

test('ignores stale, missing, unconfigured and non-finite samples', () => {
    const { hp, run } = fixture();
    hp.dpObservedAt['103'] = now - 180001;
    hp.dps['108'] = NaN;
    assert.deepEqual(run([{ ...air, t: now - 900001 }, { ...air, key: 'other:Temperature' }]), [null, null, null]);
    hp.state = 'DISCONNECTED';
    hp.dpObservedAt['103'] = now;
    hp.dps['108'] = 48;
    assert.deepEqual(run([{ ...air, value: NaN }]), [null, null, null]);
});
