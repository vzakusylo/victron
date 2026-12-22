'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadNode } = require('./harness.js');
const { evaluate, logStats, readLog, runWindow, sampleRemote, sourceLabels, completionFor, validate } = require('../tools/gx/post-deploy-health.js');

const config = validate(require('../config/health-checks.json'));
const flows = require('../flows.json');
const owned = sourceLabels(flows);
const MIN = 60000;
const startedAt = Date.UTC(2026, 10, 25);
const now = startedAt + 30 * MIN;
const view = { at: now - 1000, state: 'HEATING', outAvg: -10, outHeld: false, heatCurve: { p23: 30, p24: 4 } };
const hp = { state: 'CONNECTED', lastData: now - 1000, dps: { 133: '30', 134: 4 } };
const deploy = { id: '1-1', tab: 'target-tab', commit: 'a'.repeat(40), version: 'd#243',
    startedAt, windowStartedAt: startedAt, endsAt: startedAt + 60 * MIN };
const baseline = { at: startedAt - 1000, line: '[info] Started flows' };
const event = (min, line) => ({ at: startedAt + min * MIN, line });
const lifecycle = (min, text) => event(min, `[info] ${text}`);
const getCheck = id => config.checks.find(check => check.id === id);

function check(id, values, state = {}, previous) {
    const definition = getCheck(id);
    const sources = [].concat(definition.source);
    return evaluate({ checks: [definition] }, new Map(sources.map((source, i) => [source, values[i]])),
        { now, restartedAt: startedAt, owned, ...state }, previous)[0];
}

test('tick freshness requires a post-restart tick and becomes a failure after grace', () => {
    const restartedAt = now - MIN;
    assert.equal(check('tick', [{ tickAt: now - 1000 }, view], { restartedAt }).level, 'OK');
    assert.equal(check('tick', [{ tickAt: restartedAt - 1 }, view], { restartedAt }).level, 'WAIT');
    assert.equal(check('tick', [{ tickAt: now - 2 * MIN - 1 }, view]).level, 'FAIL');
    assert.equal(check('tick', [{ tickAt: now + 1 }, view]).level, 'FAIL');
});

test('tick accepts a fresh view only while the DHW controller is Off', () => {
    const stale = { tickAt: startedAt - 60 * MIN };
    const off = { ...view, mode: 'off' };
    for (const dhw of [stale, {}]) assert.equal(check('tick', [dhw, off]).level, 'OK');
    for (const mode of ['live', 'dry', undefined]) assert.equal(check('tick', [stale, { ...view, mode }]).level, 'FAIL');
    for (const at of [now - 2 * MIN - 1, now + 1, undefined]) assert.equal(check('tick', [stale, { ...off, at }]).level, 'FAIL');
    assert.equal(check('tick', [stale, { ...off, at: now - MIN - 1 }], { restartedAt: now - MIN }).level, 'WAIT');
    assert.equal(check('tick', [stale, undefined]).level, 'FAIL');
});

test('tick check matches the heat pump node: DHW Off publishes a view without stamping tickAt', () => {
    const node = loadNode('40 Heat pump automations.js');
    node.run({ topic: 'load', payload: '{}' }, { now });
    node.run({ topic: 'tick' }, { now });
    const dhw = node.context.get('dhw'), published = node.flow.get('dhwView');
    assert.equal(published.mode, 'off');
    assert.equal(published.at, now);
    assert.equal(dhw.tickAt, undefined);
    assert.equal(check('tick', [dhw, published]).level, 'OK');
});

test('outdoor recovery accepts freezing temperatures and fails at the configured grace boundary', () => {
    assert.equal(check('outdoor', [view]).level, 'OK');
    const missing = { ...view, outAvg: null };
    assert.equal(check('outdoor', [missing], { restartedAt: now - 20 * MIN + 1 }).level, 'WAIT');
    assert.equal(check('outdoor', [missing], { restartedAt: now - 20 * MIN }).level, 'FAIL');
    assert.equal(check('outdoor', [{ ...view, at: startedAt - 1 }]).level, 'FAIL');
});

test('curve compares both live coefficients, exempts DHW and defrost, and verifies a heating override', () => {
    const mismatch = { ...hp, dps: { ...hp.dps, 134: 5 } };
    const override = { boost: 1, curveCmd: { p23: 30, p24: 5 } };
    assert.equal(check('curve', [view, hp, null]).level, 'OK');
    assert.equal(check('curve', [view, mismatch, null]).level, 'FAIL');
    assert.equal(check('curve', [{ ...view, state: 'DHW' }, mismatch, null]).level, 'SKIP');
    assert.equal(check('curve', [{ ...view, outHeld: true }, mismatch, null]).level, 'SKIP');
    assert.match(check('curve', [view, mismatch, override]).detail, /active heating override/);
    assert.equal(check('curve', [view, { ...mismatch, lastData: startedAt }, override]).level, 'FAIL');
    assert.equal(check('curve', [view, mismatch, { ...override, curveCmd: { p23: 31, p24: 5 } }]).level, 'FAIL');
    assert.equal(check('curve', [view, { ...hp, dps: { 133: '', 134: 4 } }, null]).level, 'FAIL');
});

test('unconfirmed curve state must persist beyond its threshold; a new request resets it', () => {
    const ownerCurveResult = { ok: false, text: 'heat pump did not confirm both coefficients', requestId: 'private-id' };
    const unconfirmed = { ...view, ownerCurveResult };
    const first = check('curve-confirmation', [unconfirmed]);
    assert.equal(first.level, 'WAIT');
    assert.equal(check('curve-confirmation', [unconfirmed], {}, [{ ...first, since: now - 10 * MIN }]).level, 'WAIT');
    const prior = [{ ...first, since: now - 10 * MIN - 1 }];
    assert.equal(check('curve-confirmation', [unconfirmed], {}, prior).level, 'FAIL');
    assert.equal(check('curve-confirmation', [{ ...unconfirmed, ownerCurveResult: { ...ownerCurveResult, requestId: 'new' } }], {}, prior).level, 'WAIT');
    assert.equal(check('curve-confirmation', [{ ...unconfirmed, ownerCurveResult: { ...ownerCurveResult, ok: true } }], {}, prior).level, 'OK');
});

test('curve health checks the actual pump target against the configured cap, even for an acknowledged override', () => {
    const pump = { ...hp, dps: { 133: 40, 134: 7 } };
    const stored = { ...view, heatCurve: { p23: 26, p24: 6 }, heat: { cfg: { maxCurveOffset: 3.6 } } };
    const safe = { ...pump, dps: { 133: 32, 134: 6 } };
    assert.equal(check('curve-offset', [stored, safe]).level, 'OK');
    assert.equal(check('curve-offset', [stored, pump]).level, 'FAIL');
    assert.equal(check('curve-offset', [{ ...stored, state: 'DHW' }, pump]).level, 'SKIP');
    assert.equal(check('curve-offset', [{ ...stored, outHeld: true }, pump]).level, 'SKIP');
    assert.equal(check('curve-offset', [{ ...stored, outAvg: null }, pump]).level, 'FAIL');
    assert.equal(check('curve-offset', [{ ...stored, outAvg: -100 }, pump]).level, 'OK', 'both targets clamp at 60 °C');
});

test('BMS watchdog must be OK and recent and SerialBattery must be connected independently', () => {
    const watchdog = { status: 'ok', checkedAt: new Date(now - MIN).toISOString() };
    assert.equal(check('bms', [watchdog]).level, 'OK');
    assert.equal(check('bms', [{ ...watchdog, status: 'warning' }]).level, 'FAIL');
    assert.equal(check('bms', [{ ...watchdog, checkedAt: new Date(startedAt).toISOString() }]).level, 'FAIL');
    assert.equal(check('battery', [1]).level, 'OK');
    assert.equal(check('battery', [0]).level, 'FAIL');
    assert.equal(check('battery', [undefined], { restartedAt: now - MIN }).level, 'WAIT');
});

test('only new owned-node errors count and meter connectivity errors are WARN', () => {
    const meter = '[tuya-smart-device:SA1 power meter (heat pump)]';
    const disconnected = "Device not connected. Can't send the GET commmand";
    const rows = [baseline, { ...baseline, line: '[error] [function:Heat pump automations] predeploy' },
        event(1, '[error] [function:Unowned] ignored'), event(2, `[error] ${meter} EHOSTUNREACH private-data`),
        event(3, `[error] ${meter} ${disconnected}`)];
    const stats = () => logStats(config, rows, startedAt, now);
    const result = check('node-errors', [stats()]);
    assert.equal(result.level, 'WARN');
    assert.equal(result.detail, '0 owned error(s), 2 classified warning(s)');
    assert.deepEqual(result.diagnostics.map(row => [row.kind, row.nodeId, row.nodeName, row.message]), [
        ['classified-warning', 'hp-tuya-meter-01', 'SA1 power meter (heat pump)', 'EHOSTUNREACH [redacted host]'],
        ['classified-warning', 'hp-tuya-meter-01', 'SA1 power meter (heat pump)', disconnected]
    ]);
    rows.push(event(4, `[error] [function:Heat pump automations] ${disconnected}`));
    assert.equal(check('node-errors', [stats()]).level, 'FAIL');
    rows.push(event(5, `[error] ${meter} authentication issue`));
    rows.push(event(6, '[error] [function:Heat pump automations] EHOSTUNREACH'));
    assert.match(check('node-errors', [stats()]).detail, /^2 owned error\(s\), 3 classified/);
    assert.equal(check('node-errors', [stats()]).level, 'FAIL');
    assert.equal(check('node-errors', [logStats(config, rows.slice(2), startedAt, now)]).level, 'FAIL');
});

test('every SA1 meter error is a warning, while other Tuya node errors still fail', () => {
    const meter = '[tuya-smart-device:SA1 power meter (heat pump)]';
    const pump = '[tuya-smart-device:Heating pump]';
    const reconnect = 'Error from tuyaDevice. shouldTryReconnect = true, error  = {}';
    const timeout = 'Error: connection timed out';
    const connect = 'connectDevice(): An error had occurred with tuya API on connect method : {}';
    const entry = (ms, text, source = meter) => ({ at: startedAt + MIN + ms, line: `[error] ${source} ${text}` });
    const sample = (...rows) => check('node-errors', [logStats(config, [baseline, ...rows], startedAt, now)]);
    const warn = (result, count) => {
        assert.equal(result.level, 'WARN');
        assert.equal(result.detail, `0 owned error(s), ${count} classified warning(s)`);
    };
    const burst = [entry(62, reconnect), entry(75, timeout), entry(81, connect)];
    warn(sample(...burst, ...burst.map(row => ({ ...row, at: row.at + 16 * MIN }))), 6);
    warn(sample(entry(62, reconnect), entry(81, connect)), 2);
    warn(sample(...burst, entry(82, 'Error: invalid session key')), 4);
    const unreachable = 'Error: Error from socket: connect EHOSTUNREACH [redacted IP]';
    const failedConnect = 'connectDevice(): An error had occurred with tuya API on connect method : ' +
        '{"errno":-113,"code":"EHOSTUNREACH","syscall":"connect"}';
    warn(sample(entry(62, reconnect), entry(63, unreachable), entry(66, failedConnect)), 3);
    const pumpFailure = sample(entry(62, reconnect), entry(75, timeout, pump));
    assert.equal(pumpFailure.level, 'FAIL');
    assert.equal(pumpFailure.diagnostics.filter(row => row.kind === 'owned-error').reduce((sum, row) => sum + row.count, 0), 1);
});

test('Device not connected is a warning at any time for every managed Tuya node, not other node types', () => {
    const disconnected = "Device not connected. Can't send the GET commmand";
    const valve = `[error] [tuya-smart-device:Boiler valve relay] ${disconnected}`;
    const pump = '[error] [hp-tuya-pump-01] Device not connected';
    const sample = (...rows) => check('node-errors', [logStats(config, [baseline, ...rows], startedAt, now)]);
    const result = sample(event(2, valve), event(20, valve), event(25, pump));
    assert.equal(result.level, 'WARN');
    assert.equal(result.detail, '0 owned error(s), 3 classified warning(s)');
    assert.deepEqual(result.diagnostics.map(({ nodeId, count }) => [nodeId, count]),
        [['hp-tuya-valve-01', 2], ['hp-tuya-pump-01', 1]]);
    assert.equal(sample(event(20, `[error] [function:Heat pump automations] ${disconnected}`)).level, 'FAIL');
    assert.equal(sample(event(20, '[error] [hp-tuya-valve-01] Invalid session key')).level, 'FAIL');
    for (const selector of [{}, { nodeType: '' }, { nodeType: 1 }, { node: 'node-id', nodeType: 'tuya-smart-device' }]) {
        const invalid = structuredClone(config);
        invalid.checks.find(c => c.id === 'node-errors').warningSources.push({ ...selector, pattern: disconnected });
        assert.throws(() => validate(invalid), /Invalid warning source: node-errors/);
    }
});

test('only an isolated, paired 4-433 short-frame error warns', () => {
    const frame = 'RangeError [ERR_OUT_OF_RANGE]: The value of "offset" is out of range. It must be >= 0 and <= 6. Received 8';
    const wrapper = 'Error from tuyaDevice. shouldTryReconnect = true, error = {"code":"ERR_OUT_OF_RANGE"}';
    const entry = (ms, text, name = '4-433') => ({
        at: startedAt + MIN + ms, line: `[error] [tuya-smart-device:${name}] ${text}`
    });
    const sample = (...rows) => check('node-errors', [logStats(config, [baseline, ...rows], startedAt, now)]);
    const pair = [entry(0, wrapper), entry(3, frame)];
    assert.equal(sample(...pair).detail, '0 owned error(s), 2 classified warning(s)');
    assert.equal(sample(...pair, entry(6000, wrapper), entry(6003, frame)).detail,
        '4 owned error(s), 0 classified warning(s)');
    assert.equal(sample(...pair, entry(6003, frame)).level, 'FAIL');
    assert.equal(sample(entry(0, wrapper)).level, 'FAIL');
    assert.equal(sample(entry(3, frame)).level, 'FAIL');
    assert.equal(sample(entry(0, wrapper), entry(1001, frame)).level, 'FAIL');
    assert.equal(sample(entry(0, wrapper), entry(3, frame, 'Stua hun')).detail,
        '1 owned error(s), 1 classified warning(s)');
    assert.equal(sample(entry(0, wrapper), entry(3, frame.replace('Received 8', 'Received 9'))).level, 'FAIL');
    assert.equal(sample(...pair, entry(100, 'Error: failed to set switch')).level, 'FAIL');
});

test('all Stua errors warn based on node ID, including repeats and unexpected messages', () => {
    const prefix = '[error] [tuya-smart-device:Stua hun] ';
    const rows = [
        event(1, prefix + 'Error from tuyaDevice. shouldTryReconnect = true, error = {}'),
        event(1, prefix + 'Error: connection timed out'),
        event(1, prefix + 'connectDevice(): An error had occurred with tuya API on connect method : {}'),
        event(2, prefix + 'Unexpected authentication failure'),
        event(3, prefix + 'Unexpected authentication failure')
    ];
    const stats = logStats(config, [baseline, ...rows], startedAt, now);
    const result = check('node-errors', [stats]);
    assert.equal(result.level, 'WARN');
    assert.equal(result.detail, '0 owned error(s), 5 classified warning(s)');
    assert.ok(result.diagnostics.every(row => row.nodeId === 'stua-tuya-01' && row.kind === 'classified-warning'));
    const other = owned.find(node => node.id === 'stua-tuya-01');
    const wrongId = owned.map(node => node === other ? { ...node, id: 'other-tuya' } : node);
    assert.equal(check('node-errors', [stats], { owned: wrongId }).level, 'FAIL');
});

test('the known 4-433 key error warns, even when repeated, but is not global', () => {
    const keyError = 'TypeError: Key is missing or incorrect.';
    const sample = (...rows) => check('node-errors', [logStats(config, [baseline, ...rows], startedAt, now)]);
    const prefix = '[error] [tuya-smart-device:4-433] ';
    const first = event(0.11, prefix + keyError);
    assert.equal(sample(first).level, 'WARN');
    const repeated = sample(first, event(12, prefix + keyError));
    assert.equal(repeated.level, 'WARN');
    assert.equal(repeated.detail, '0 owned error(s), 2 classified warning(s)');
    assert.equal(repeated.diagnostics[0].message, keyError);
    assert.equal(sample(first, event(12, prefix + 'TypeError: unexpected error')).level, 'FAIL');
    assert.equal(sample(event(1, `[error] [tuya-smart-device:Heating pump] ${keyError}`)).level, 'FAIL');
});

test('owned diagnostics group repeated messages and redact sensitive values before truncation', () => {
    const prefix = '[error] [function:Heat pump automations] ';
    const ip = [192, 168, 101, 33].join('.');
    const ipv6 = ['fd00', 'abcd', '', 'a'].join(':');
    const host = ['hidden-gx', 'internal'].join('.');
    const password = 'synthetic value that is not public';
    const message = `connect ${ip}:502 [${ipv6}]:1880 ${host} host=private-box`;
    const rows = [baseline, event(1, prefix + message), event(4, prefix + message),
        event(5, prefix + 'x '.repeat(73) + `local_key="${password}"`),
        event(6, prefix + 'url=mqtt://user:password@private-node/topic'),
        event(7, prefix + '-----BEGIN OPENSSH PRIVATE KEY----- test-only-material'),
        event(8, prefix + 'Timeout waiting for data '.repeat(9))];
    const { diagnostics } = check('node-errors', [logStats(config, rows, startedAt, now)]);
    const node = flows.find(node => node.name === 'Heat pump automations');
    assert.deepEqual(diagnostics[0], {
        kind: 'owned-error', nodeId: node.id, nodeName: node.name,
        message: 'connect [redacted IP] [[redacted IP]]:1880 [redacted host] host=[redacted host]',
        firstAt: rows[1].at, lastAt: rows[2].at, count: 2
    });
    const json = JSON.stringify(diagnostics);
    for (const privateValue of [ip, ipv6, host, 'private-box', 'synthetic', 'user:password', 'private-node', 'test-only-material']) {
        assert.ok(!json.includes(privateValue), `leaked synthetic value: ${privateValue}`);
    }
    assert.equal(diagnostics.at(-1).message.length, 160);
});

test('legacy health-file logs still classify missing history separately from permission errors', () => {
    const prefix = '[error] [file in:Read saved health history] Error: ';
    const file = '/data/home/nodered/post-deploy-health.json';
    const rows = [baseline, event(1, `${prefix}ENOENT: no such file or directory, open '${file}'`)];
    const tab = flows.find(node => node.type === 'tab' && /\bd#\d+\b/.test(node.label));
    const legacy = sourceLabels([tab, { id: 'health-file-01', z: tab.id, type: 'file in', name: 'Read saved health history' }]);
    const sample = () => check('node-errors', [logStats(config, rows, startedAt, now)], { owned: legacy });
    assert.equal(sample().level, 'WARN');
    rows.push(event(2, `${prefix}EACCES: permission denied, open '${file}'`));
    assert.equal(sample().level, 'FAIL');
});

test('heat pump meter health states how long it has been offline despite recent watts', () => {
    const offlineSince = Date.parse('2026-01-10T11:34:00Z');
    const meter = { connection: 'DISCONNECTED', offlineSince, lastData: now - 1000, reading: { powerW: 420 } };
    assert.equal(check('hp-meter', [meter]).detail, 'meter offline since 12:34 (Oslo)');
    assert.equal(check('hp-meter', [meter]).level, 'WARN');
    assert.equal(check('hp-meter', [{ ...meter, connection: 'CONNECTED', offlineSince: null }]).level, 'OK');
    assert.equal(check('hp-meter', [{ connection: 'CONNECTED', lastData: now - 6 * MIN }]).level, 'WARN');
});

test('notification health fails only on new errors from the GX notification output', () => {
    const error = "[error] [victron-output-custom:GX notification output] TypeError: Cannot read properties of undefined (reading 'disabled')";
    const rows = [baseline, { ...baseline, line: error }, event(1, '[error] [function:Heat pump automations] unrelated')];
    const sample = () => check('gx-notification', [logStats(config, rows, startedAt, now)]);
    assert.equal(sample().level, 'OK');
    rows.push(event(2, error));
    assert.equal(sample().level, 'FAIL');
    assert.equal(sample().detail, '1 node error(s)');
});

test('downtime includes the interval through Started flows and sums repeated restarts', () => {
    const rows = [baseline, lifecycle(1, 'Stopping flows'), lifecycle(2, 'Starting flows'), lifecycle(3, 'Started flows')];
    assert.equal(check('downtime', [logStats(config, rows, startedAt, now)]).level, 'OK');
    assert.equal(check('starts', [logStats(config, rows, startedAt, now)]).level, 'OK');
    rows.push(lifecycle(4, 'Stopping modified nodes'), lifecycle(4.5, 'Starting modified nodes'), lifecycle(5, 'Started modified nodes'));
    const stats = logStats(config, rows, startedAt, now);
    assert.equal(stats.restartedAt, startedAt + 5 * MIN);
    assert.match(check('downtime', [stats]).detail, /180\.0 s/);
    assert.equal(check('downtime', [stats]).level, 'WARN');
    assert.equal(check('starts', [stats]).level, 'WARN');
    rows.push(lifecycle(25, 'Stopping flows'));
    assert.equal(logStats(config, rows, startedAt, now).downtime, 8 * MIN);
});

function temporary(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'post-deploy-health-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

test('log timestamps and coverage survive a multilog rotation', (t) => {
    const dir = temporary(t);
    const stamp = at => '@' + (BigInt(Math.floor(at / 1000)) + (1n << 62n) + 10n).toString(16) +
        ((at % 1000) * 1e6).toString(16).padStart(8, '0');
    const write = (file, at, text) => fs.writeFileSync(path.join(dir, file), `${stamp(at)} ${text}\n`);
    write(`${stamp(startedAt)}.s`, startedAt - 1, '[info] Stopping flows');
    write('current', startedAt + 154, '[info] Started flows');
    const stats = logStats(config, readLog(path.join(dir, 'current')), startedAt - 1, now);
    assert.equal(stats.covered, true);
    assert.equal(stats.downtime, 155);
    assert.equal(stats.starts, 1);
});

test('remote samples collect configured GETs and D-Bus values, persist bounded history and omit request IDs from output', async (t) => {
    const file = path.join(temporary(t), 'health.json');
    const calls = [];
    const change = { time: new Date(now - 1000).toISOString(), oslo: '2026-11-25 12:00:00',
        dp: 133, old: 24, new: 40, writer: 'heating controller' };
    const readings = {
        '/context/node/hpa-fn-01/dhw': { tickAt: now - 1000 },
        '/context/node/hpa-fn-01/heat': {},
        '/context/flow/target-tab/dhwView': { ...view, recentCurveChanges: [change],
            ownerCurveResult: { ok: false, text: 'did not confirm', requestId: 'private-id' } },
        '/context/flow/target-tab/heatPump': { hp, meter: { connection: 'CONNECTED', lastData: now - 1000, reading: { powerW: 420 } } },
        '/context/flow/target-tab/bmsWatchdogState': { status: 'ok', checkedAt: new Date(now - MIN).toISOString() }
    };
    const options = { file, now, readLog: () => [baseline], readDbus: match => {
        assert.deepEqual(match.slice(1), ['com.victronenergy.battery.tty', '*', '/Connected']);
        return 1;
    }, api: async (method, url) => {
        calls.push(url);
        assert.equal(method, 'GET');
        assert.ok(Object.hasOwn(readings, url));
        return JSON.stringify({ msg: JSON.stringify(readings[url]) });
    } };
    const first = await sampleRemote(config, deploy, owned, false, options);
    assert.equal(calls.length, 5);
    assert.equal(first.status, 'WAIT');
    assert.equal(first.completion, null);
    assert.deepEqual(first.curveChanges, [change]);
    assert.equal(first.checks.some(c => c.level === 'FAIL' || c.key !== undefined), false);
    await sampleRemote(config, deploy, owned, true, options);
    const [completed] = JSON.parse(fs.readFileSync(file, 'utf8')).deploys;
    assert.equal(completed.commit, deploy.commit);
    assert.equal(completed.finishedAt, now);
    assert.equal(completed.completion, 'failure');
    assert.equal(completed.samples.at(-1).status, 'FAIL');
    assert.match(completed.samples.at(-1).checks.find(c => c.id === 'curve-confirmation').detail, /deadline/);
    await sampleRemote({ ...config, historyLimit: 2 }, { ...deploy, id: '2-1' }, owned, false, options);
    await sampleRemote({ ...config, historyLimit: 2 }, { ...deploy, id: '3-1' }, owned, false, options);
    const history = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(history.deploys.map(d => d.id), ['3-1', '2-1']);
    assert.deepEqual(history.deploys[0].samples[0].curveChanges, [change]);
    assert.doesNotMatch(JSON.stringify(history), /private-id|target-tab/);
});

test('remote samples persist early completion for stable health or a confirmed failure', async t => {
    const file = path.join(temporary(t), 'health.json');
    const tickOnly = { ...config, checks: [getCheck('tick')] };
    const sample = async (deploy, minute, fresh) => {
        const at = startedAt + minute * MIN;
        return sampleRemote(tickOnly, deploy, owned, false, {
            file, now: at, readLog: () => [baseline],
            api: async () => JSON.stringify({ msg: { tickAt: fresh ? at - 100 : startedAt } })
        });
    };
    for (const minute of [5, 10, 15]) assert.equal((await sample(deploy, minute, true)).completion, null);
    assert.equal((await sample(deploy, 20, true)).completion, 'stable');
    const repeated = await sampleRemote(tickOnly, deploy, owned, true, { file, unavailable: true, now: startedAt + 21 * MIN });
    assert.deepEqual([repeated.status, repeated.at, repeated.completion], ['OK', startedAt + 20 * MIN, 'stable']);
    const failed = await sample({ ...deploy, id: '2-1' }, 5, false);
    assert.deepEqual([failed.status, failed.completion], ['FAIL', 'failure']);
    const [fault, stable] = JSON.parse(fs.readFileSync(file, 'utf8')).deploys;
    assert.deepEqual([fault.finishedAt, stable.finishedAt], [startedAt + 5 * MIN, startedAt + 20 * MIN]);
});

test('monitor requires stable levels for each check, not just the overall WARN verdict', async () => {
    const observed = [];
    let clock = startedAt, report;
    const status = await runWindow(config, deploy, async final => {
        const minute = (clock - startedAt) / MIN;
        const levels = minute < 5 ? ['WARN', 'WAIT'] : minute < 10 ? ['WARN', 'OK'] : ['OK', 'WARN'];
        const latest = { at: clock, status: 'WARN', checks: levels.map((level, id) => ({ id, level })) };
        const completion = completionFor(config, observed, latest, final);
        observed.push(latest);
        return { ...latest, completion };
    }, value => { report = value; }, () => clock, async ms => { clock += ms; });
    assert.equal(status, 'WARN');
    assert.equal(report.completion, 'stable');
    assert.deepEqual(report.samples.map(s => (s.at - startedAt) / MIN), [0, 5, 10, 15, 20, 25]);
    assert.equal(report.finishedAt, startedAt + 25 * MIN);
});

test('a newer flow start resets the stable window even with the same check levels', () => {
    const sample = (minute, restart = 0) => ({
        at: startedAt + minute * MIN, restartedAt: startedAt + restart * MIN,
        status: 'OK', checks: [{ id: 'tick', level: 'OK' }]
    });
    assert.equal(completionFor(config, [sample(0), sample(5), sample(10)], sample(15, 12), false), null);
    assert.equal(completionFor(config, [sample(15, 12), sample(20, 12), sample(25, 12)], sample(30, 12), false), 'stable');
});

test('changing healthy levels use the deadline without extending the configured schedule', async () => {
    assert.throws(() => validate({ ...config, stableMin: 16 }), /Invalid health monitor schedule/);
    let clock = startedAt, report;
    const observed = [];
    const status = await runWindow(config, deploy, async final => {
        const level = (clock - startedAt) / MIN % 10 ? 'OK' : 'WARN';
        const latest = { at: clock, status: level, checks: [{ id: 'tick', level }] };
        const completion = completionFor(config, observed, latest, final);
        observed.push(latest);
        return { ...latest, completion };
    }, value => { report = value; }, () => clock, async ms => { clock += ms; });
    assert.equal(status, 'WARN');
    assert.equal(report.completion, 'deadline');
    assert.equal(report.finishedAt, deploy.endsAt);
    assert.equal(report.samples.length, 13);
});

test('monitor retries transport once, then closes the GX entry without running checks again', async t => {
    for (const recovered of [false, true]) {
        const file = path.join(temporary(t), 'health.json');
        let clock = startedAt, report, attempts = 0;
        const status = await runWindow(config, deploy, async (final, unavailable) => {
            attempts++;
            if (unavailable) {
                assert.equal(final, true);
                return sampleRemote(config, deploy, owned, final, { file, unavailable, now: clock + 300 });
            }
            if (attempts === 1 || !recovered) throw new Error('private SSH diagnostic');
            return { at: clock, status: 'FAIL', completion: 'failure', checks: [
                { id: 'tick', level: 'FAIL', detail: 'Confirmed stale' }
            ] };
        }, value => { report = value; }, () => clock, async ms => { clock += ms; });
        assert.equal(status, 'FAIL');
        assert.equal(attempts, recovered ? 2 : 3);
        assert.equal(report.finishedAt, startedAt + (recovered ? 5000 : 5300));
        assert.equal(report.samples.length, 1);
        assert.match(report.samples[0].checks[0].detail, recovered ? /Confirmed stale/ : /unavailable.*retry/);
        assert.doesNotMatch(JSON.stringify(report), /private SSH diagnostic/);
        if (!recovered) {
            const [saved] = JSON.parse(fs.readFileSync(file, 'utf8')).deploys;
            assert.equal(saved.finishedAt, report.finishedAt);
            assert.equal(saved.samples[0].status, 'FAIL');
        }
    }
});

test('Health page uses the latest saved checks and exposes neither raw file errors nor internal fields', () => {
    let mtimeMs = 1, reads = 0, code;
    const deployRunUrl = 'https://github.com/vzakusylo/victron/actions/runs/123';
    let source = JSON.stringify({ deploys: [{ ...deploy, deployRunUrl, testRunUrl: 'javascript:alert(1)', finishedAt: now, samples: [
        { at: now - MIN, status: 'FAIL', checks: [] },
        { at: now, status: 'OK', checks: [{ id: 'tick', name: 'Tick', level: 'OK', detail: 'Fresh', key: 'internal' }] }
    ] }, { ...deploy, id: 'old', commit: undefined, samples: [
        { at: startedAt, status: 'WARN', checks: [{ id: 'battery', name: 'Battery', level: 'WARN', detail: 'Old result' }] }
    ] }] });
    const node = loadNode('66 Read deploy health.js', undefined, undefined, {
        __perfProcess: {}, fs: {
            lstatSync: () => undefined,
            statSync: () => {
                if (code) throw Object.assign(new Error('private path'), { code });
                return { mtimeMs, size: source.length, ino: 1 };
            },
            readFileSync: () => { reads++; return source; }
        }
    });
    const poll = () => node.run({ topic: 'health' }).result.payload;
    const r = poll();
    assert.equal(r.deploys[0].checks[0].level, 'OK');
    assert.equal(r.deploys[0].commit, deploy.commit);
    assert.equal(r.deploys[0].deployRunUrl, deployRunUrl);
    assert.equal(r.deploys[0].testRunUrl, undefined);
    assert.equal(r.deploys[0].checks[0].key, undefined);
    assert.equal(r.deploys[1].commit, undefined);
    assert.equal(r.deploys[1].checks[0].detail, 'Old result');
    assert.deepEqual(poll().deploys, r.deploys);
    assert.equal(reads, 1);
    source = source.replace('Fresh', 'Aged!');
    mtimeMs++;
    assert.equal(poll().deploys[0].checks[0].detail, 'Aged!');
    assert.equal(reads, 2);
    code = 'ENOENT';
    assert.match(poll().message, /No deployments/);
    code = 'EACCES';
    assert.doesNotMatch(JSON.stringify(poll()), /private path/);
    const widget = flows.find(n => n.id === 'health-page-01');
    assert.match(widget.format, /ng-repeat="check in deploy\.checks track by check\.id"/);
    assert.match(widget.format, /ng-href="{{deploy\.deployRunUrl}}".+>Deploy run/);
    assert.deepEqual(widget.wires, [['health-read-01']]);
    assert.equal(widget.fwdInMessages, false);
    assert.deepEqual(flows.find(n => n.id === 'health-poll-01').wires, [['health-read-01']]);
});

test('public report redaction hides passwords after short options and opaque tokens', () => {
    const { redactDiagnostic } = require('../tools/gx/post-deploy-health.js');
    for (const raw of ['mosquitto_pub --passwd hunter2secret -t x', 'curl -p hunter2secret', 'connect failed tok AbCdEf0123456789AbCdEf0123456789']) {
        const out = redactDiagnostic(raw);
        assert.ok(!/hunter2secret|AbCdEf0123456789AbCdEf/.test(out), out);
    }
});
