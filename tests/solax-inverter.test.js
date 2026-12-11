const test = require('node:test');
const assert = require('node:assert/strict');
const { solaxDecode, solaxReply, solaxRequest } = require('../lib/solax/protocol');
const { solaxDecision } = require('../lib/solax/control');
const { loadNode, readSource } = require('./harness');

const now = 100000;
const state = { online: true, at: now, runMode: 2, useMode: 0, soc: 77 };
const grid = { at: now, budgetW: 2000, measuredW: 3300 };
const decide = (input = {}) => solaxDecision({ mode: 'On', now, state, grid, packC: 5, ...input });
const request = solaxRequest;

test('telemetry scales registers and decodes signed low-word-first power', () => {
    const input = Object.assign(Array(38).fill(0), { 0: 2312, 1: 8, 2: 65535, 7: 5002,
        9: 2, 20: 3787, 21: 65525, 22: 65091, 28: 77, 36: 15, 37: 25 });
    const remote = [1, 0, 65036, 65535, 0, 0, 65091, 65535, 0, 0, 5500, 0, 60036, 65535];
    assert.deepEqual(solaxDecode(input, remote, [3, 0, 0, 0, 0, 30, 40]), {
        gridV: 231.2, gridA: 0.8, inverterW: -1, hz: 50.02, inverterC: 0, runMode: 2,
        batteryV: 378.7, batteryA: -1.1, batteryW: -445, soc: 77, bmsChargeA: 1.5, bmsDischargeA: 2.5,
        remoteMode: 1, finish: 0, targetW: -500, realW: -445, upperW: 5500, lowerW: -5500,
        useMode: 3, chargeMaxA: 3, dischargeMaxA: 4
    });
});

test('FC16 allow-list and exact signed lease and release encoding', () => {
    const pdu = request(16, 0x7c, 13, -500);
    assert.equal(pdu.subarray(0, 6).toString('hex'), '10007c000d1a');
    assert.deepEqual(Array.from({ length: 13 }, (_, i) => pdu.readUInt16BE(6 + 2 * i)),
        [1, 1, 65036, 65535, 0, 0, 30, 0, 0, 0, 0, 0, 30]);
    assert.deepEqual(request(16, 0x7c, 13, 0).subarray(6), Buffer.alloc(26));
    for (let fc = 0; fc < 256; fc++) {
        if (fc !== 16) assert.throws(() => request(fc, 0x7c, 13, 1), /denied/);
    }
    for (const [address, count, watts] of [[0x7b, 13, 1], [0x7d, 13, 1], [0x7c, 12, 1],
        [0x7c, 14, 1], [0x7c, 13, 501], [0x7c, 13, -501], [0x7c, 13, 1.5]]) {
        assert.throws(() => request(16, address, count, watts), /denied/);
    }
});

test('Modbus replies validate transaction, exceptions, lengths and write acknowledgements', () => {
    const read = request(4, 0, 1);
    assert.deepEqual(solaxReply(Buffer.from('0001000000050104020908', 'hex'), 1, 1, read), [2312]);
    assert.throws(() => solaxReply(Buffer.from('000100000003018402', 'hex'), 1, 1, read), /exception 2/);
    assert.throws(() => solaxReply(Buffer.from('0002000000050104020908', 'hex'), 1, 1, read), /header/);
    assert.throws(() => solaxReply(Buffer.from('0001000000050104040908', 'hex'), 1, 1, read), /read length/);
    const write = request(16, 0x7c, 13, 500);
    assert.equal(solaxReply(Buffer.from('0001000000060110007c000d', 'hex'), 1, 1, write), undefined);
    assert.throws(() => solaxReply(Buffer.from('0001000000060110007d000d', 'hex'), 1, 1, write), /acknowledgement/);
});

test('slow incremental control clamps, unwinds and backs off on export', () => {
    assert.equal(decide(), -250);
    assert.equal(decide({ previousW: -450 }), -500);
    assert.equal(decide({ grid: { ...grid, measuredW: 2410 } }), -110);
    assert.equal(decide({ previousW: 450, grid: { ...grid, measuredW: 100 } }), 500);
});

test('push holds through the inclusive deadband across successive cycles', () => {
    let previousW = -500;
    for (const measuredW of [2200, 2300, 2400, 2250, 2350]) {
        previousW = decide({ previousW, grid: { ...grid, measuredW } });
        assert.equal(previousW, -500);
    }
});

test('push unwinds by 250 W per cycle below the deadband or on export', () => {
    for (const sample of [{ ...grid, measuredW: 2199 }, { ...grid, measuredW: -1 }]) {
        const previousW = decide({ previousW: -500, grid: sample });
        assert.equal(previousW, -250);
        assert.equal(decide({ previousW, grid: sample }), null);
    }
    assert.equal(decide({ previousW: -150, grid: { ...grid, measuredW: -1 } }), null);
});

test('Off, stale/offline inputs, use/run mode, SOC and temperature guards', () => {
    for (const input of [{ mode: 'Off' }, { mode: 'Test' }, { state: { ...state, online: false } },
        { state: { ...state, at: now - 30001 } }, { state: { ...state, useMode: 3 } },
        { state: { ...state, runMode: 1 } }, { state: { ...state, soc: 20 } },
        { grid: { ...grid, at: now - 10001 } }, { grid: null }]) assert.equal(decide(input), null);
    const chargeGrid = { ...grid, measuredW: 100 };
    for (const packC of [null, 4.99]) {
        assert.equal(decide({ grid: chargeGrid, packC, previousW: 500 }), null);
    }
    assert.equal(decide({ grid: chargeGrid, state: { ...state, soc: 95 } }), null);
    assert.equal(decide({ grid: chargeGrid, state: { ...state, soc: 94 } }), 250);
});

test('node polls at ten seconds, refreshes the cap and releases only once', async () => {
    const source = readSource('77 SolaX inverter.js');
    const model = loadNode('77 SolaX inverter.js', `return (async () => { ${source}\n })();`);
    const writes = [];
    let active = 0;
    let loseAck = false;
    const runtime = { mode: 'Off', state: {}, next: 0, failures: 0, client: { async exchange(pdu) {
        if (pdu[0] === 16) {
            active = (pdu.readUInt16BE(12) << 16) | pdu.readUInt16BE(10);
            writes.push(active);
            if (active && loseAck) throw Error('Lost acknowledgement');
        } else if (pdu.readUInt16BE(1) === 0x100) {
            return [Number(Boolean(active)), 0, active & 65535, active >>> 16, ...Array(10).fill(0)];
        } else if (pdu[0] === 3) return Array(7).fill(0);
        else return Object.assign(Array(38).fill(0), { 9: 2, 28: 77 });
    } } };
    model.context.set('solaxRuntime', runtime);
    async function tick(offset, warnings = []) {
        model.flow.set('solaxGrid', { ...grid, at: now + offset });
        const call = model.run({ topic: 'solax-tick' }, { now: now + offset });
        await call.result;
        assert.deepEqual(call.warnings, warnings);
        return call;
    }
    await tick(0);
    runtime.mode = 'Test';
    const preview = await tick(10000);
    assert.match(preview.logs[0], /-250 W/);
    assert.deepEqual(writes, []);
    runtime.mode = 'On';
    for (const offset of [20000, 29999, 30000, 39999, 40000]) await tick(offset);
    assert.deepEqual(writes, [-250, -500, -500]);
    runtime.mode = 'Off';
    await tick(50000);
    await tick(60000);
    assert.deepEqual(writes, [-250, -500, -500, 0]);
    runtime.mode = 'On';
    loseAck = true;
    const failed = await tick(70000, ['SolaX communication: Lost acknowledgement']);
    assert.equal(failed.sent.at(-1).payload.online, false);
    assert.equal(failed.sent.at(-1).payload.lastCommand.watts, 0);
    await tick(79999);
    assert.deepEqual(writes, [-250, -500, -500, 0, -250, 0]);
});
