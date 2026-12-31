'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { loadNode, readSource } = require('./harness');
const { registry, preloadFlagsOn, assertAllFlagsOff } = require('./flag-contract');
const { unknownFlagCalls } = require('../tools/flags-check');

const id = 'perf-output-stage-reuse';
const flagIndex = Object.keys(registry).indexOf(id);
const now = Date.parse('2026-12-15T00:00:00Z');
const day = 86400000;
const deployment = { id, deployedAt: now, enabled: false };
const change = { ...deployment, enabled: true, changedAt: now + day, changedBy: 'owner', reason: 'Checks passed' };
const line = entry => JSON.stringify(entry) + '\n';
const deployments = Object.keys(registry).map(id => line({ ...deployment, id })).join('');
const ioError = code => Object.assign(new Error(code), { code });

test('every registry entry has default-OFF metadata and structured checks', () => {
    const nonBlank = value => typeof value === 'string' && value.trim().length > 0;
    for (const [id, flag] of Object.entries(registry)) {
        assert.ok(nonBlank(id));
        assert.equal(flag.id, id);
        assert.ok(nonBlank(flag.title), `${id}: missing title`);
        assert.ok(nonBlank(flag.description), `${id}: missing description`);
        assert.equal(flag.default, false, `${id}: default must be false`);
        assert.ok(nonBlank(flag.createdAt) && Number.isFinite(Date.parse(flag.createdAt)), `${id}: invalid createdAt`);
        assert.ok(Array.isArray(flag.checks) && flag.checks.length > 0, `${id}: missing structured checks`);
        for (const check of flag.checks) {
            assert.ok(nonBlank(check?.metric) && nonBlank(check?.criterion), `${id}: invalid check`);
        }
    }
});

test('flag checker accepts registered literals and ignores comments and strings', () => {
    const source = [
        "// featureEnabled('ignored')",
        `const example = "featureEnabled('ignored')";`,
        `featureEnabled('${id}'); featureEnabled(\`${id}\`);`,
        `feature\\u0045nabled('${id}');`
    ].join('\n');
    assert.deepEqual(unknownFlagCalls(source, registry), []);
});

test('flag checker rejects unknown literal IDs, including escaped callee names', () => {
    const source = [
        'if (featureEnabled /* rollout */ (',
        '    "typo")) {}',
        'featureEnabled(`another-typo`);',
        'feature\\u0045nabled("escaped-typo");'
    ].join('\n');
    assert.deepEqual(unknownFlagCalls(source, registry), [
        '1: unregistered feature flag "typo"',
        '3: unregistered feature flag "another-typo"',
        '4: unregistered feature flag "escaped-typo"'
    ]);
});

test('flag checker rejects missing and nonliteral IDs', () => {
    for (const arg of ['', 'dynamicId', '"perf-" + "output-stage-reuse"', '`perf-${suffix}`', 'false', '...ids']) {
        assert.deepEqual(unknownFlagCalls(`featureEnabled(${arg});`, registry), [
            '1: featureEnabled requires a string literal as its first argument'
        ], arg);
    }
});

test('flag checker rejects indirect references, even with a registered ID', () => {
    for (const source of [
        `featureEnabled.call(null, '${id}');`,
        `featureEnabled.apply(null, ['${id}']);`,
        `featureEnabled.bind(null, '${id}');`,
        'const gate = featureEnabled;',
        'runGate(featureEnabled);',
        'const gate = feature\\u0045nabled;',
        `globalThis.featureEnabled('${id}');`
    ]) {
        assert.deepEqual(unknownFlagCalls(source, registry), [
            '1: featureEnabled may only be used as a direct call'
        ], source);
    }
});

test('flag checker rejects property keys and module renames that expose the gate', () => {
    for (const source of [
        "const { 'featureEnabled': gate } = globalThis; gate(dynamicId);",
        'const { [`featureEnabled`]: gate } = globalThis;',
        "globalThis['featureEnabled'](dynamicId);",
        'globalThis[`featureEnabled`](dynamicId);',
        "import { featureEnabled as gate } from './flags.js';",
        "import { 'featureEnabled' as gate } from './flags.js';",
        "export { featureEnabled as gate } from './flags.js';",
        "export { gate as 'featureEnabled' } from './flags.js';"
    ]) {
        assert.deepEqual(unknownFlagCalls(source, registry), [
            '1: featureEnabled may only be used as a direct call'
        ], source);
    }
});

test('only the registry source can declare featureEnabled', () => {
    const source = 'function featureEnabled(id) {}';
    assert.deepEqual(unknownFlagCalls(source, registry, 'lib/feature-flags.js'), []);
    assert.deepEqual(unknownFlagCalls(source, registry, 'lib/other.js'), [
        '1: featureEnabled may only be used as a direct call'
    ]);
});

test('flag checker rejects the gate name stored in a string or template constant', () => {
    for (const literal of ["'featureEnabled'", '`featureEnabled`']) {
        const source = `const gateKey = ${literal}; globalThis[gateKey]('${id}');`;
        assert.deepEqual(unknownFlagCalls(source, registry), [
            '1: featureEnabled may only be used as a direct call'
        ]);
        assert.deepEqual(unknownFlagCalls(source, registry, 'lib/feature-flags.js'), []);
    }
});

function fixture(initial = '', platform = 'linux') {
    let journal = initial;
    let staged;
    let committing = false;
    const disk = {
        async mkdir() {},
        async readFile(path) {
            assert.match(path, /feature-flags\.jsonl$/);
            if (journal === undefined) throw ioError('ENOENT');
            return journal;
        },
        async access(path) {
            assert.match(path, /feature-flags\.jsonl\.committing$/);
            if (!committing) throw ioError('ENOENT');
        },
        async unlink(path) {
            if (path.endsWith('.committing')) {
                assert.equal(committing, true);
                committing = false;
                return;
            }
            assert.match(path, /feature-flags\.jsonl\.pending$/);
            staged = undefined;
        },
        async open(path, flags) {
            if (path.endsWith('/grid-control-logs')) {
                assert.equal(flags, 'r');
                return disk.openDirectory();
            }
            if (path.endsWith('.committing')) {
                assert.equal(flags, 'wx');
                if (committing) throw ioError('EEXIST');
                committing = true;
                return { async close() {} };
            }
            assert.match(path, /feature-flags\.jsonl\.pending$/);
            assert.equal(flags, 'wx');
            return { writeFile: async data => { staged = data; }, sync: disk.sync, close: disk.close };
        },
        async openDirectory() { return { sync: disk.syncDirectory, close: disk.closeDirectory }; },
        async syncDirectory() {},
        async closeDirectory() {},
        async sync() {},
        async close() {},
        async rename(from, to) {
            assert.equal(from, to + '.pending');
            journal = staged;
            staged = undefined;
        }
    };
    const modules = { flagFs: { promises: disk }, flagProcess: { platform } };
    const model = loadNode('79 Feature flags model.js', undefined, undefined, modules);
    const start = loadNode('79 Feature flags model.init.js', readSource('79 Feature flags model.init.js'), undefined, modules);
    const mcp = loadNode('32 MCP server.js', undefined, model.flow, modules);
    const errors = [];
    mcp.flow.set('mcpToken', 'synthetic-token');
    const opts = at => ({ now: at, global: model.global });
    const boot = async () => {
        const call = start.run({}, opts(now));
        await call.result;
        return call.warnings;
    };
    const call = async (method, params, at, token = 'synthetic-token') => {
        const invocation = mcp.run({
            req: { method: 'POST', headers: { authorization: `Bearer ${token}` } },
            payload: { jsonrpc: '2.0', id: 1, method, params }
        }, opts(at));
        const result = await invocation.result;
        errors.push(...invocation.warnings);
        return result[0];
    };
    return {
        boot, call, disk, errors, global: model.global,
        journal: () => journal,
        staged: () => staged,
        committing: () => committing,
        replaceJournal: value => { journal = value; },
        async write(args, at = now, token) {
            return (await call('tools/call', { name: 'set_feature_flag', arguments: args }, at, token)).payload.result;
        },
        async read(at = now) {
            const result = await call('tools/call', { name: 'list_feature_flags' }, at);
            return JSON.parse(result.payload.result.content[0].text);
        },
        async owner(payload, overrideEarly, at = now) {
            const invocation = model.run({ topic: 'feature-flags-toggle', payload, overrideEarly }, opts(at));
            const result = await invocation.result;
            errors.push(...invocation.warnings);
            return result.payload;
        },
        refresh(at = now) {
            return model.run({ topic: 'feature-flags-refresh' }, opts(at)).result.payload;
        }
    };
}

test('only the owner can override early enables; MCP writes have exact arguments and token attribution', async () => {
    const f = fixture(line({ id: 'removed-flag', enabled: true }));
    assert.deepEqual(await f.boot(), []);
    assert.deepEqual((await f.read()).flags.map(flag => [flag.id, flag.state.enabled]),
        Object.keys(registry).map(id => [id, false]));
    const initial = f.journal();
    assert.deepEqual((await f.call('tools/list', {}, now)).payload.result.tools
        .filter(tool => !tool.annotations.readOnlyHint).map(tool => tool.name), ['set_feature_flag']);
    const enable = { id, enabled: true, reason: 'Rollout' };
    assert.equal((await f.call('tools/call', { name: 'set_feature_flag', arguments: enable }, now, 'wrong')).statusCode, 401);
    for (const args of [
        { ...enable, id: 'removed-flag' }, { ...enable, reason: ' ' }, { ...enable, enabled: 'true' },
        { ...enable, overrideEarly: true }, { ...enable, changedBy: 'owner' }
    ]) assert.equal((await f.write(args, now + day)).isError, true);
    assert.match((await f.write(enable, now + day - 1)).content[0].text, /24 hours/);
    assert.match((await f.owner(enable, false)).error, /24 hours/);
    assert.match((await f.owner({ ...enable, reason: '' }, true)).error, /reason/);
    assert.equal(f.journal(), initial);

    const owner = await f.owner(enable, true);
    assert.equal(owner.flags[flagIndex].enabledEarly, true);
    assert.deepEqual(owner.flags[flagIndex].state, { enabled: true, changedAt: now, changedBy: 'owner', reason: 'Rollout' });
    assert.equal((await f.write({ id, enabled: false, reason: 'Disable before 24h' }, now + 1)).isError, false);
    assert.equal((await f.write(enable, now + day)).isError, false);
    assert.deepEqual(await f.boot(), []);
    const { journalHealth, flags } = await f.read(now + day);
    assert.equal(journalHealth, 'healthy');
    assert.equal(flags[flagIndex].monitoring, false);
    assert.deepEqual(flags[flagIndex].state, { enabled: true, changedAt: now + day, changedBy: 'mcp-token', reason: 'Rollout' });
    assert.deepEqual(f.journal().trim().split('\n').map(JSON.parse).filter(row => row.changedBy), [
        { ...deployment, enabled: true, changedAt: now, changedBy: 'owner', reason: 'Rollout', overrideEarly: true },
        { ...deployment, changedAt: now + 1, changedBy: 'mcp-token', reason: 'Disable before 24h' },
        { ...change, changedBy: 'mcp-token', reason: 'Rollout' }
    ]);
});

for (const [label, invalid, prefix = line(deployment)] of [
    ['a torn append after a valid enable', '{"id":', line(deployment) + line(change)],
    ['malformed JSON', '{bad}\n'],
    ['an enabled deployment record', line({ ...deployment, enabled: true }), ''],
    ['an unaudited enable', line({ ...deployment, enabled: true })],
    ['an invalid audit actor', line({ ...change, changedBy: 'fake' })],
    ['an invalid audit time', line({ ...change, changedAt: 'not a timestamp' })],
    ['a blank audit reason', line({ ...change, reason: ' ' })],
    ['an early MCP enable', line({ ...change, changedAt: now, changedBy: 'mcp-token', overrideEarly: true })]
]) {
    test(`restore fails closed on ${label}, even with a preloaded ON flag`, async () => {
        const f = fixture(prefix + invalid);
        preloadFlagsOn(f.global);
        f.global.set('featureFlagJournalHealth', 'healthy');
        assert.equal((await f.boot()).length, 1);
        const report = await f.read();
        assert.equal(report.journalHealth, 'unhealthy');
        assertAllFlagsOff(f.global, report);
        const before = f.journal();
        assert.match((await f.write({ id, enabled: false, reason: 'Disable' })).content[0].text, /not healthy/);
        assert.equal(f.journal(), before);
        f.replaceJournal(line(deployment) + line(change));
        assert.deepEqual(await f.boot(), []);
        assert.equal((await f.read(now + day)).flags[flagIndex].state.enabled, true);
    });
}

test('journal persistence serializes toggles and failed disables force flags OFF', async () => {
    const f = fixture(line(deployment));
    await f.boot();
    const initial = f.journal();
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    f.disk.sync = async () => {
        entered.resolve();
        await release.promise;
    };
    let acknowledged = false;
    const enable = f.write({ id, enabled: true, reason: 'Enable' }, now + day).then(result => {
        acknowledged = true;
        return result;
    });
    await entered.promise;
    const disable = f.owner({ id, enabled: false, reason: 'Disable' }, false, now + day + 1);
    assert.equal((await f.read()).flags[flagIndex].state.enabled, false);
    assert.equal(acknowledged, false);
    assert.equal(f.journal(), initial, 'the enable has not committed yet');
    assert.equal(f.staged().trim().split('\n').length, initial.trim().split('\n').length + 1, 'disable has not started writing yet');
    release.resolve();
    assert.equal((await enable).isError, false);
    assert.equal((await disable).flags[flagIndex].state.reason, 'Disable');

    assert.equal((await f.write({ id, enabled: true, reason: 'Enable again' }, now + day + 2)).isError, false);
    f.disk.open = async () => { throw new Error('Journal is not writable'); };
    const journalBeforeFailure = f.journal();
    assert.match((await f.write({ id, enabled: false, reason: 'Disable again' }, now + day + 3)).content[0].text,
        /not persisted: Journal is not writable/);
    assert.equal(f.journal(), journalBeforeFailure);
    assert.equal((await f.read()).flags[flagIndex].state.enabled, false);
    assert.equal((await f.read()).journalHealth, 'unhealthy');
});

for (const phase of ['sync', 'close']) {
    test(`a failed enable cannot restore after ${phase} fails with bytes already written`, async () => {
        const f = fixture(line(deployment));
        assert.deepEqual(await f.boot(), []);
        const initial = f.journal();
        f.disk[phase] = async () => {
            assert.equal(JSON.parse(f.staged().trim().split('\n').at(-1)).enabled, true);
            throw new Error(`${phase} failed`);
        };
        const result = await f.write({ id, enabled: true, reason: 'Rejected enable' }, now + day);
        assert.equal(result.isError, true);
        assert.match(result.content[0].text, new RegExp(`not persisted: ${phase} failed`));
        assert.equal(f.journal(), initial);
        assert.equal((await f.read()).journalHealth, 'unhealthy');
        assert.equal((await f.read()).flags[flagIndex].state.enabled, false);

        assert.deepEqual(await f.boot(), []);
        assert.equal((await f.read(now + day)).flags[flagIndex].state.enabled, false);
        f.disk[phase] = async () => {};
        assert.equal((await f.write({ id, enabled: true, reason: 'Committed enable' }, now + day + 1)).isError, false);
        assert.deepEqual(await f.boot(), []);
        assert.equal((await f.read(now + day + 1)).flags[flagIndex].state.reason, 'Committed enable');
    });
}

test('a disable is acknowledged only after syncing the rename and then the marker removal', async () => {
    const f = fixture(line(deployment) + line(change));
    await f.boot();
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const oldJournal = f.journal();
    let syncedAfterRename = false;
    let syncedAfterUnlink = false;
    const closedPhases = [];
    f.disk.syncDirectory = async () => {
        if (f.journal() === oldJournal) return;
        if (f.committing()) {
            syncedAfterRename = true;
            return;
        }
        entered.resolve();
        await release.promise;
        syncedAfterUnlink = true;
    };
    f.disk.closeDirectory = async () => {
        if (syncedAfterUnlink) closedPhases.push('unlink');
        else if (syncedAfterRename) closedPhases.push('rename');
    };
    let acknowledged = false;
    const write = f.write({ id, enabled: false, reason: 'Disable' }, now + day + 1).then(result => {
        acknowledged = true;
        return result;
    });
    await entered.promise;
    assert.deepEqual(closedPhases, ['rename']);
    assert.equal(f.committing(), false);
    assert.equal(JSON.parse(f.journal().trim().split('\n').at(-1)).enabled, false);
    assert.equal((await f.read()).flags[flagIndex].state.enabled, true);
    assert.equal(acknowledged, false);
    release.resolve();
    assert.equal((await write).isError, false);
    assert.deepEqual(closedPhases, ['rename', 'unlink']);
    assert.deepEqual(await f.boot(), []);
    assert.equal((await f.read()).flags[flagIndex].state.enabled, false);
});

for (const [phase, code] of [['openDirectory', 'EISDIR'], ['openDirectory', 'EPERM'], ['syncDirectory', 'EINVAL']]) {
    for (const platform of ['linux', 'win32']) {
        test(`${platform} directory sync compatibility (${phase}: ${code})`, async () => {
            const f = fixture(line(deployment) + line(change), platform);
            await f.boot();
            f.disk[phase] = async () => { throw ioError(code); };
            const result = await f.write({ id, enabled: false, reason: 'Disable' }, now + day + 1);
            const report = await f.read();
            assert.equal(result.isError, platform === 'linux');
            assert.equal(report.journalHealth, platform === 'linux' ? 'unhealthy' : 'healthy');
            assert.equal(report.flags[flagIndex].state.enabled, false);
        });
    }
}

test('an unexpected post-rename sync failure cannot restore a rejected enable', async () => {
    const f = fixture(line(deployment));
    await f.boot();
    const initial = f.journal();
    f.disk.syncDirectory = async () => {
        if (f.journal() !== initial) throw ioError('EIO');
    };
    const result = await f.write({ id, enabled: true, reason: 'Rejected enable' }, now + day);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /not persisted: EIO/);
    assert.equal((await f.read()).flags[flagIndex].state.enabled, false);
    assert.match((await f.boot())[0], /Unconfirmed/);
    const restored = await f.read();
    assert.equal(restored.journalHealth, 'unhealthy');
    assert.equal(restored.flags[flagIndex].state.enabled, false);
});

test('a failure syncing marker removal blocks restore of the rejected enable', async () => {
    const f = fixture(line(deployment));
    await f.boot();
    f.disk.syncDirectory = async () => {
        if (!f.committing()) throw ioError('EIO');
    };
    const result = await f.write({ id, enabled: true, reason: 'Rejected enable' }, now + day);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /not persisted: EIO/);
    assert.equal(f.committing(), true);
    assert.equal((await f.read()).flags[flagIndex].state.enabled, false);
    assert.match((await f.boot())[0], /Unconfirmed/);
});

test('only startup can create a missing journal; a toggle after deletion fails closed', async () => {
    const f = fixture();
    f.replaceJournal(undefined);
    preloadFlagsOn(f.global);
    assert.deepEqual(await f.boot(), []);
    assertAllFlagsOff(f.global, await f.read());
    assert.equal(f.journal(), deployments);
    assert.equal((await f.write({ id, enabled: true, reason: 'Enable' }, now + day)).isError, false);
    f.replaceJournal(undefined);
    const result = await f.write({ id, enabled: false, reason: 'Disable' }, now + day + 1);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /not persisted: ENOENT/);
    assert.equal(f.journal(), undefined);
    const reported = await f.read();
    assert.equal(reported.journalHealth, 'unhealthy');
    assertAllFlagsOff(f.global, reported);
});

for (const [label, initial, replacement, expectedError] of [
    ['empty journal', line(deployment), '', /Missing feature flag deployment record/],
    ['truncated change history', line(deployment) + line(change), deployments, /does not match runtime state/],
    ['changed audit reason', line(deployment) + line(change), deployments + line({ ...change, reason: 'Edited' }),
        /does not match runtime state/],
    ['invalid change history', line(deployment), line(deployment) + line({ ...deployment, enabled: true }),
        /Invalid feature flag journal entry/]
]) {
    test(`a toggle fails closed after an external journal edit: ${label}`, async () => {
        const f = fixture(initial);
        assert.deepEqual(await f.boot(), []);
        const wasEnabled = (await f.read()).flags[flagIndex].state.enabled;
        f.replaceJournal(replacement);
        const result = await f.write({ id, enabled: !wasEnabled, reason: 'Toggle after edit' }, now + day + 1);
        assert.equal(result.isError, true);
        assert.match(result.content[0].text, expectedError);
        assert.equal(f.journal(), replacement);
        assert.equal(f.staged(), undefined);
        const report = await f.read();
        assert.equal(report.journalHealth, 'unhealthy');
        assertAllFlagsOff(f.global, report);
    });
}

test('storage failures log exactly once with the flag ID and stay visible on dashboard refresh', async () => {
    for (const [label, error] of [
        ['EROFS', ioError('EROFS')],
        ['EIO', ioError('EIO')],
        ['ENOSPC', ioError('ENOSPC')],
        ['commit marker', new AggregateError([ioError('EIO'), ioError('EROFS')], 'commit marker')]
    ]) {
        const f = fixture(line(deployment) + line(change));
        await f.boot();
        assert.equal(f.refresh().lastWriteError, null);
        f.disk.open = async () => { throw error; };
        const disable = { id, enabled: false, reason: 'Safety disable' };
        const at = now + day + 1;
        if (label === 'EROFS') assert.match((await f.owner(disable, false, at)).error, /not persisted/);
        else assert.equal((await f.write(disable, at)).isError, true);
        assert.deepEqual(f.errors, ['feature flag journal unwritable: ' + id]);
        const report = f.refresh(at + 1);
        assert.deepEqual(report.lastWriteError, { id, at, message: 'Feature flag change was not persisted: ' + label });
        assert.equal(report.flags[flagIndex].state.enabled, false);
    }
    const page = readSource('80 Feature flags page.html');
    assert.match(page, /Last write error[\s\S]*\{\{msg\.payload\.lastWriteError\.message\}\}/);
});

test('external curve commissioning lock blocks both enable paths, never disable', async () => {
    const f = fixture();
    assert.deepEqual(await f.boot(), []);
    const request = { id: 'hp-external-curves', enabled: true, reason: 'Commissioning' };
    const before = f.journal();
    assert.match((await f.owner(request, true)).error, /verified pump handover/);
    const response = await f.write(request, now + 2 * day);
    assert.equal(response.isError, true);
    assert.match(response.content[0].text, /verified pump handover/);
    assert.equal(f.journal(), before);
    assert.equal((await f.write({ ...request, enabled: false }, now + 2 * day)).isError, false);
});
