'use strict';

const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const { join, posix } = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');
const { assertFlagOffMatchesMaster } = require('./flag-contract');
const { loadNode, readSource } = require('./harness');
const { aggregate, publish } = require('../tools/omarchy/payback-history');

const id = 'omarchy-payback-history';
const now = Date.UTC(2026, 10, 25, 12);
const files = {
    'energy-2026-11.csv': '2026-11-25 09,1000,2000,300,1000\n',
    'energy-2026-11-25.log': '2026-11-25 09:00 | Grid 3000Wh | AC 4000Wh | Sol 123Wh\n' +
        '2026-11-25 22:00 | Grid 900Wh | AC 1900Wh | Sol 0Wh\n'
};
const artifactName = 'omarchy-payback-history.json';
const artifactDir = '/data/home/nodered/omarchy-artifacts';
const artifactPath = `${artifactDir}/${artifactName}`;
const tick = { topic: 'tick' };
const aggregateFixture = () => aggregate({ files, capturedAt: now, config: '' });
function writtenSettings(write) {
    const { omarchyPaybackWriteId, ...settings } = JSON.parse(write.payload);
    assert.ok(omarchyPaybackWriteId);
    return settings;
}

function fixture(flags, artifact, { beforeArtifactRead, beforeHistoryRead, config, history = files, clock, shortRead = Infinity,
    regular = true, size } = {}) {
    const opened = [];
    let reads = 0;
    const fakeFs = { constants: fs.constants, promises: {
        async readdir() {
            await beforeHistoryRead?.();
            return Object.keys(history).map(name => ({ name, isFile: () => true }));
        },
        async open(file) {
            const name = file.split('/').pop();
            opened.push(name);
            if (name === artifactName) {
                assert.equal(file, artifactPath);
                await beforeArtifactRead?.();
            }
            const value = name === artifactName ? artifact : name === 'payback.json' ? config : history[name];
            const data = typeof value === 'function' ? value() : value;
            if (data === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
            const input = Buffer.from(data);
            return {
                createReadStream: () => Readable.from([input]),
                readFile: async () => data,
                stat: async () => ({ size: size ?? input.length, isFile: () => regular }),
                async read(bytes, offset, length, position) {
                    reads++;
                    return { bytesRead: input.copy(bytes, offset, position, position + Math.min(length, shortRead)) };
                },
                close: async () => {}
            };
        }
    } };
    const file = '48 Payback model.js';
    const node = loadNode(file, clock && `Date.now = clock;\n${readSource(file)}`, undefined, {
        fs: fakeFs, crypto: { randomUUID }, clock
    });
    node.global.set('featureFlags', flags);
    return { ...node, opened, reads: () => reads };
}

test('OFF and unset reproduce master cold, cached, save and reset outputs', async () => {
    // SHA-256 of the fixture replay on origin/master (d#326).
    await assertFlagOffMatchesMaster(id, '1c1698e19e6c2276c330a467f4aaaedbaf79de377da130c793e896d229163b52', async flags => {
        const n = fixture(flags, JSON.stringify(aggregateFixture()));
        const first = await n.run(tick, { now }).result;
        const next = n.run(tick, { now });
        const outputs = { first, sent: next.sent, next: await next.result };
        for (const payload of [{ action: 'save', settings: { energyPrice: 3 } }, { action: 'reset' }]) {
            const call = n.run({ topic: 'ui', payload }, { now });
            outputs[payload.action] = { sent: call.sent, result: call.result };
        }
        assert.ok(!n.opened.includes(artifactName));
        return createHash('sha256').update(JSON.stringify(outputs)).digest('hex');
    });
});

const on = { [id]: { enabled: true } };

test('OFF and unset reproduce first-message save and reset frames from master', async () => {
    await assertFlagOffMatchesMaster(id, 'e440cc1d3c5c8ef32c967d9171956e8a3a65f8029f9ff0cdf99af0c630759826', flags => {
        const outputs = {};
        for (const payload of [{ action: 'save', settings: { energyPrice: 3 } }, { action: 'reset' }]) {
            const n = fixture(flags, JSON.stringify(aggregateFixture()));
            const call = n.run({ topic: 'ui', payload }, { now });
            assert.ok(Array.isArray(call.result), 'the first settings action must return synchronously');
            assert.deepEqual(n.opened, []);
            outputs[payload.action] = { sent: call.sent, result: call.result };
        }
        return createHash('sha256').update(JSON.stringify(outputs)).digest('hex');
    });
});

test('OFF and unset reproduce master history error frames, including cached totals', async () => {
    await assertFlagOffMatchesMaster(id, '15216df299d19276e61aa7a4abe2428bf3c3cf15ea872dee26109de47d870aa3', async flags => {
        let failing = false;
        const options = { beforeHistoryRead() { if (failing) throw new Error('history unavailable'); } };
        const n = fixture(flags, undefined, options);
        const [initial] = await n.run(tick, { now }).result;
        failing = true;
        const frames = async node => {
            const call = node.run(tick, { now });
            return { sent: call.sent, result: await call.result, warnings: call.warnings };
        };
        const warm = await frames(n);
        const cold = await frames(fixture(flags, undefined, options));
        assert.deepEqual(warm.result[0].payload, { ...initial.payload, error: 'Could not read payback history' });
        return createHash('sha256').update(JSON.stringify({ warm, cold })).digest('hex');
    });
});

test('fresh Omarchy aggregation matches local history without opening hourly files', async () => {
    const local = await fixture().run(tick, { now }).result;
    const n = fixture(on, JSON.stringify(aggregateFixture()));
    assert.deepEqual(await n.run(tick, { now }).result, local);
    assert.deepEqual(n.opened, [artifactName, 'payback.json', 'elvenett-statistics.json']);
    assert.equal(n.context.get('hourSeries'), undefined);
});

test('turning the flag OFF during an artifact read uses local history instead', async () => {
    const read = Promise.withResolvers();
    const n = fixture(on, JSON.stringify(aggregateFixture()), { beforeArtifactRead: () => read.promise });
    const refresh = n.run(tick, { now });
    assert.deepEqual(n.opened, [artifactName]);
    n.global.set('featureFlags', { [id]: { enabled: false } });
    read.resolve();
    assert.deepEqual(await refresh.result, await fixture().run(tick, { now }).result);
    assert.ok(n.opened.includes('energy-2026-11.csv'));
    assert.equal(n.context.get('omarchyPaybackUsed'), undefined);
});

test('disabling during an artifact read preserves cached totals if the local reread fails', async () => {
    const read = Promise.withResolvers();
    let failing = false;
    const n = fixture(undefined, JSON.stringify(aggregateFixture()), {
        beforeArtifactRead: () => read.promise,
        beforeHistoryRead() { if (failing) throw new Error('history unavailable'); }
    });
    const [initial] = await n.run(tick, { now }).result;
    failing = true;
    n.global.set('featureFlags', on);
    const refresh = n.run(tick, { now });
    assert.equal(n.opened.at(-1), artifactName);
    n.global.set('featureFlags', { [id]: { enabled: false } });
    read.resolve();
    const [fallback] = await refresh.result;
    assert.deepEqual(fallback.payload, { ...initial.payload, error: 'Could not read payback history' });
    assert.match(refresh.warnings[0], /history unavailable/);
});

test('a failed reread after disabling does not replace newer artifact totals with older local totals', async () => {
    let failing = false;
    const newer = { ...files, 'energy-2026-11.csv': '2026-11-25 09,2000,4000,300,2000\n' };
    const n = fixture(undefined, JSON.stringify(aggregate({ capturedAt: now, files: newer, config: '' })), {
        beforeHistoryRead() { if (failing) throw new Error('history unavailable'); }
    });
    const [local] = await n.run(tick, { now }).result;
    n.global.set('featureFlags', on);
    const [remote] = await n.run(tick, { now }).result;
    assert.notEqual(remote.payload.gridKWh, local.payload.gridKWh);
    n.global.set('featureFlags', { [id]: { enabled: false } });
    failing = true;
    const fallback = n.run(tick, { now });
    assert.equal(await fallback.result, null);
    assert.deepEqual(fallback.sent, []);
    assert.match(fallback.warnings[0], /history unavailable/);
});

test('saved settings remain authoritative while their config write is pending', async () => {
    let config = '{}';
    let artifact = JSON.stringify(aggregate({ capturedAt: now, files, config }));
    const n = fixture(undefined, () => artifact, { config: () => config });
    const [initial] = await n.run(tick, { now }).result;
    n.global.set('featureFlags', on);
    const save = n.run({ topic: 'ui', payload: { action: 'save', settings: { energyPrice: 3 } } }, { now });
    const [saved, , write] = save.result;
    assert.notEqual(saved.payload.settings.energyPrice, initial.payload.settings.energyPrice);
    assert.equal(writtenSettings(write).energyPrice, 3);

    // Hold the file-node write: both the config and artifact still describe the old settings.
    const openedBefore = n.opened.length;
    assert.deepEqual((await n.run(tick, { now }).result)[0], saved);
    assert.equal(n.context.get('settings').energyPrice, 3);
    assert.ok(n.opened.slice(openedBefore).includes('energy-2026-11.csv'));
    assert.equal(n.context.get('omarchyPaybackUsed'), undefined);

    config = write.payload;
    artifact = JSON.stringify(aggregate({ capturedAt: now, files, config }));
    const confirmedAt = n.opened.length;
    assert.deepEqual((await n.run(tick, { now }).result)[0], saved);
    assert.ok(!n.opened.slice(confirmedAt).includes('energy-2026-11.csv'));
    assert.equal(n.context.get('omarchyPaybackPendingSettings'), undefined);
});

test('stale, invalid, mismatched and missing artifacts fall back during an outage', async () => {
    const local = await fixture().run(tick, { now }).result;
    const good = aggregateFixture();
    for (const artifact of [
        JSON.stringify({ ...good, capturedAt: now - 900_001 }),
        JSON.stringify({ ...good, calculated: { ...good.calculated, saved: null } }),
        JSON.stringify({ ...good, settingsKey: '{}' }),
        '{',
        undefined
    ]) {
        const n = fixture(on, artifact);
        assert.deepEqual(await n.run(tick, { now }).result, local);
        assert.ok(n.opened.includes('energy-2026-11.csv'));
    }

    let release;
    const outage = new Promise(resolve => { release = resolve; });
    const n = fixture(on, undefined, { beforeArtifactRead: () => outage });
    const refresh = n.run(tick, { now }).result;
    // Other work runs while Payback awaits asynchronous local I/O.
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(n.run(tick, { now }).result, null);
    assert.deepEqual(n.opened, [artifactName]);
    release();
    assert.deepEqual(await refresh, local);
});

test('artifact reader handles short reads and rejects oversized and non-regular files', async () => {
    const artifact = JSON.stringify(aggregateFixture());
    const local = await fixture().run(tick, { now }).result;
    const short = fixture(on, artifact, { shortRead: 11 });
    assert.deepEqual(await short.run(tick, { now }).result, local);
    assert.ok(short.reads() > 2);
    assert.ok(!short.opened.includes('energy-2026-11.csv'));
    for (const [data, options, expectedReads] of [
        [artifact, { regular: false }, 0],
        [artifact, { size: 65537 }, 0],
        [artifact.padEnd(65537), { size: artifact.length }, 1]
    ]) {
        const n = fixture(on, data, options);
        assert.deepEqual(await n.run(tick, { now }).result, local);
        assert.equal(n.reads(), expectedReads);
        assert.ok(n.opened.includes('energy-2026-11.csv'));
    }
});

test('an artifact that expires during async I/O is not used', async () => {
    let gxTime = now;
    const n = fixture(on, JSON.stringify(aggregateFixture()), {
        clock: () => gxTime, beforeArtifactRead: () => { gxTime += 900_001; }
    });
    const call = n.run(tick, { now });
    assert.deepEqual(await call.result, await fixture().run(tick, { now }).result);
    assert.match(call.warnings[0], /stale or invalid/);
    assert.ok(n.opened.includes('energy-2026-11.csv'));
});

test('Omarchy and GX agree across a month boundary with non-default settings', async () => {
    const at = new Date(2026, 11, 1, 0, 1).getTime();
    const config = JSON.stringify({ energyPrice: 3.4, gridNight: 0.8, nightFactor: 0.3,
        eurNok: 10, items: [{ name: 'Custom battery', eur: 600 }] });
    const history = {
        'energy-2026-11.csv': '2026-11-30 23,1100,3500,100,900',
        'energy-2026-12.csv': '2026-12-01 00,1200,2400,0,500'
    };
    const artifact = JSON.stringify(aggregate({ capturedAt: at, files: history, config }));
    const [local] = await fixture(undefined, undefined, { config, history }).run(tick, { now: at }).result;
    const n = fixture(on, artifact, { config, history });
    const [remote] = await n.run(tick, { now: at }).result;
    assert.deepEqual(remote, local);
    assert.deepEqual(remote.payload.months.map(row => [row.month, row.current]), [['2026-12', true], ['2026-11', false]]);
    assert.equal(remote.payload.settings.energyPrice, 3.4);
    assert.ok(!n.opened.some(name => name.startsWith('energy-')));

    const previous = JSON.stringify(aggregate({ capturedAt: at - 120_000, files: history, config }));
    const fallback = fixture(on, previous, { config, history });
    assert.deepEqual((await fallback.run(tick, { now: at }).result)[0], local);
    assert.ok(fallback.opened.includes('energy-2026-12.csv'));
});

test('ON saves and resets write in request order and discard a superseded history refresh', async () => {
    const reads = [Promise.withResolvers(), Promise.withResolvers()];
    let started = 0;
    const n = fixture(on, JSON.stringify(aggregateFixture()), { beforeHistoryRead: () => reads[started++].promise });
    const [initial] = await n.run(tick, { now }).result;
    const save = n.run({ topic: 'ui', payload: { action: 'save', settings: { energyPrice: 3 } } }, { now });
    const reset = n.run({ topic: 'ui', payload: { action: 'reset' } }, { now });
    assert.equal(started, 2);
    assert.equal(JSON.parse(save.sent[0][2].payload).energyPrice, 3);
    assert.deepEqual(writtenSettings(reset.sent[0][2]), initial.payload.settings);
    assert.equal(n.run(tick, { now }).result, null);
    reads[1].resolve();
    assert.deepEqual(await reset.result, [initial, null, null]);
    reads[0].resolve();
    assert.equal(await save.result, null);
    assert.deepEqual(n.context.get('settings'), initial.payload.settings);
});

test('resetting after turning the flag OFF invalidates an in-flight ON save refresh', async () => {
    const reads = [Promise.withResolvers(), Promise.withResolvers()];
    let started = 0;
    const n = fixture(on, JSON.stringify(aggregateFixture()), { beforeHistoryRead: () => reads[started++].promise });
    const [initial] = await n.run(tick, { now }).result;
    assert.ok(!n.opened.some(name => name.startsWith('energy-')));
    const save = n.run({ topic: 'ui', payload: { action: 'save', settings: { energyPrice: 3 } } }, { now });
    assert.equal(JSON.parse(save.sent[0][2].payload).energyPrice, 3);
    n.global.set('featureFlags', { [id]: { enabled: false } });
    const reset = n.run({ topic: 'ui', payload: { action: 'reset' } }, { now });
    assert.equal(started, 2);
    assert.equal(reset.sent[0][0], null);
    assert.deepEqual(writtenSettings(reset.sent[0][2]), initial.payload.settings);
    const local = fixture();
    await local.run(tick, { now }).result;
    const [expected] = local.run({ topic: 'ui', payload: { action: 'reset' } }, { now }).result;
    reads[1].resolve();
    assert.deepEqual(await reset.result, [expected, null, null]);
    reads[0].resolve();
    assert.equal(await save.result, null);
    assert.deepEqual(n.context.get('settings'), initial.payload.settings);
    assert.ok(expected.payload.hoursCount > 0);
});

test('a save during the first artifact read writes immediately and waits for local totals', async () => {
    const artifactRead = Promise.withResolvers();
    const historyRead = Promise.withResolvers();
    const n = fixture(on, JSON.stringify(aggregateFixture()), {
        beforeArtifactRead: () => artifactRead.promise,
        beforeHistoryRead: () => historyRead.promise
    });
    const refresh = n.run(tick, { now });
    const msg = { topic: 'ui', payload: { action: 'save', settings: { energyPrice: 3 } } };
    const save = n.run(msg, { now });
    assert.equal(save.sent.length, 1);
    assert.equal(save.sent[0][0], null);
    assert.equal(JSON.parse(save.sent[0][2].payload).energyPrice, 3);
    assert.equal(n.context.get('hourSeries'), undefined);
    artifactRead.resolve();
    assert.equal(await refresh.result, null);
    historyRead.resolve();
    const local = fixture();
    await local.run(tick, { now }).result;
    const [expected] = local.run(msg, { now }).result;
    assert.deepEqual(await save.result, [expected, null, null]);
    assert.ok(expected.payload.hoursCount > 0);
});

test('rejected local reads after a cold artifact hit do not replace the previous totals', async () => {
    const n = fixture(on, JSON.stringify(aggregateFixture()), {
        beforeHistoryRead: () => { throw new Error('history unavailable'); }
    });
    const [initial] = await n.run(tick, { now }).result;
    assert.ok(initial.payload.hoursCount > 0);
    assert.equal(n.context.get('hourSeries'), undefined);

    const reset = n.run({ topic: 'ui', payload: { action: 'reset' } }, { now });
    assert.deepEqual(writtenSettings(reset.sent[0][2]), initial.payload.settings);
    assert.equal(reset.sent[0][0], null);
    assert.equal(await reset.result, null);
    assert.match(reset.warnings[0], /history unavailable/);

    const fallback = n.run(tick, { now: now + 900_001 });
    assert.equal(await fallback.result, null);
    assert.deepEqual(fallback.sent, []);
    assert.ok(fallback.warnings.some(warning => warning.includes('history unavailable')));
});

for (const failure of [null, 'write', 'rename']) {
    test(`publisher only writes inside the artifact directory (${failure ?? 'success'})`, () => {
        const entries = new Map([[artifactPath, 'previous']]);
        let temporary;
        const access = file => assert.equal(posix.dirname(file), artifactDir);
        let mode;
        const umask = 0o077;
        const fs = {
            openSync(file, flags, requestedMode) {
                access(file);
                assert.equal(flags, 'wx');
                mode = requestedMode & ~umask;
                temporary = file;
                entries.set(file, '');
                return 1;
            },
            writeFileSync(fd, text) {
                assert.equal(fd, 1);
                entries.set(temporary, failure === 'write' ? text.slice(0, 1) : text);
                if (failure === 'write') throw new Error('write failed');
            },
            fchmodSync(fd, requestedMode) {
                assert.equal(fd, 1);
                mode = requestedMode;
            },
            closeSync(fd) { assert.equal(fd, 1); },
            renameSync(from, to) {
                access(from);
                access(to);
                assert.equal(from, temporary);
                if (failure === 'rename') throw new Error('rename failed');
                assert.equal(mode, 0o644);
                entries.set(to, entries.get(from));
                entries.delete(from);
            },
            rmSync(file) { access(file); entries.delete(file); }
        };
        if (failure) assert.throws(() => publish('replacement', fs), new RegExp(`${failure} failed`));
        else publish('replacement', fs);
        assert.deepEqual([...entries], [[artifactPath, failure ? 'previous' : 'replacement']]);
    });
}

test('published artifact mode is 0644 under a restrictive umask', { skip: process.platform === 'win32' }, t => {
    const dir = fs.mkdtempSync(join(os.tmpdir(), 'payback-mode-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const local = file => join(dir, posix.basename(file));
    const previous = process.umask(0o077);
    try {
        publish('{}', {
            ...fs,
            openSync: (file, flags, mode) => fs.openSync(local(file), flags, mode),
            renameSync: (from, to) => fs.renameSync(local(from), local(to)),
            rmSync: (file, options) => fs.rmSync(local(file), options)
        });
    } finally { process.umask(previous); }
    assert.equal(fs.statSync(local(artifactPath)).mode & 0o777, 0o644);
});
