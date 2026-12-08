// node --test tests/
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadNode } = require('./harness');

const NOW = new Date(2026, 10, 12, 13, 30, 0).getTime();

test('05 / 06 / 07: protection settings keep zeros and reject bad values', () => {
    const save = loadNode('05 Save HV settings from dashboard.js');
    const form = {
        enabled: false, start: 56.9, release: 56, full: 57, gridSupportW: 890, gridSupportMode: 'hv-only',
        gridSupportBatteryCapacityAh: 250, gridSupportReserveAh: 0, gridSupportStartHour: 0, gridSupportEndHour: 18,
        gridSupportMaxDischargeA: 0, gridSupportForecastConfidencePct: 0, gridSupportSolarAssistGainPct: 0,
        gridSupportWeakForecastBlockAh: 0, gridSupportMinGridImportW: 200, gridSupportDisableNoSun: true,
        gridSupportDisableNoSunBelowW: 0, exportGuardEnabled: false, forceChargeEnabled: true, forceChargeGridW: 1350,
        forceChargeLimiterEnabled: true, forceChargeLimiterStart: 55.8, forceChargeLimiterRelease: 55.9, forceChargeLimiterFull: 54
    };
    const [fileMsg, statusMsg, savedMsg] = save.run({ payload: form }).result;
    assert.equal(statusMsg.hvStatus.level, 'success');
    const stored = JSON.parse(fileMsg.payload);
    for (const key of Object.keys(form)) assert.equal(stored[key], form[key], key);
    assert.equal(savedMsg.payload.source, 'dashboard');

    // the page shows the saved zeros, not the defaults
    const page = loadNode('07 Build HV dashboard state.js');
    page.flow.set('highVoltageSettings', stored);
    const ui = page.run({}).result;
    for (const key of Object.keys(form)) assert.equal(ui.payload[key], form[key], 'page ' + key);
    assert.equal(ui.meta.protectionStatus, 'Disabled');

    // the saved file loads back unchanged and is not rewritten
    const apply = loadNode('06 Apply HV settings.js');
    const [loaded, rewrite] = apply.run({ payload: fileMsg.payload }).result;
    assert.equal(rewrite, null);
    assert.deepEqual(loaded.payload, stored);

    // rejected: full below start; nothing is stored
    const bad = loadNode('05 Save HV settings from dashboard.js');
    const rejected = bad.run({ payload: Object.assign({}, form, { full: 56 }) }).result;
    assert.equal(rejected[0], null);
    assert.equal(rejected[1].hvStatus.level, 'error');
    assert.equal(bad.flow.get('highVoltageSettings'), undefined);

    // an old file without the newer keys is completed and rewritten
    const old = apply.run({ payload: JSON.stringify({ start: 55.4, release: 55.2, full: 55.6 }) }).result;
    assert.equal(old[0].payload.exportGuardEnabled, true);
    assert.ok(old[1], 'file rewritten');
});

test('24 / 25: constants are validated against one list and stored as overrides', () => {
    const page = loadNode('24 Build controller constants state.js');
    const ui = page.run({ payload: '{"MIN_GRID_SETPOINT":100,"HEAVY_LOAD_THRESHOLD_W":4000}' }).result.payload;
    assert.equal(ui.overrideCount, 1, 'a key of an older version is not counted');
    const field = ui.groups.flatMap(g => g.fields).find(f => f.key === 'MIN_GRID_SETPOINT');
    assert.deepEqual([field.value, field.defaultValue, field.isOverridden], [100, 200, true]);

    const save = loadNode('25 Save controller constants.js');
    assert.equal(save.run({ topic: 'save-controller-constants', payload: {} }).result[1].payload.ok, false, 'spec not loaded yet');
    save.flow.set('controllerConstantsSpec', page.flow.get('controllerConstantsSpec'));

    const ok = save.run({ topic: 'save-controller-constants', payload: { MAX_CHARGE_CURRENT: 30, MIN_GRID_SETPOINT: 200, WINTER_START_MMDD: 1101, UNKNOWN: 1 } }).result;
    assert.deepEqual(JSON.parse(ok[0].payload), { MAX_CHARGE_CURRENT: 30, WINTER_START_MMDD: 1101 }, 'defaults and unknown keys are not stored');
    assert.deepEqual(save.flow.get('controllerConstantsOverrides'), { MAX_CHARGE_CURRENT: 30, WINTER_START_MMDD: 1101 });

    for (const payload of [{ MAX_CHARGE_CURRENT: 99 }, { WINTER_START_MMDD: 230 }, { SUMMER_TARIFF_TIER: 1.5 }, { GRID_CURRENT_MAX_A: null }, { TARIFF_TIER_MARGIN_W: 'x' }]) {
        const result = save.run({ topic: 'save-controller-constants', payload }).result;
        assert.equal(result[0], null, JSON.stringify(payload));
        assert.equal(result[1].payload.ok, false);
    }
    assert.deepEqual(save.flow.get('controllerConstantsOverrides'), { MAX_CHARGE_CURRENT: 30, WINTER_START_MMDD: 1101 }, 'a rejected save changes nothing');
});

test('17: the daily summary adds closed hours and is restored from the energy files', () => {
    const node = loadNode('17 Update daily summary.js');
    node.run({ topic: 'hourly-energy', payload: { hourKey: '2026-11-12 12', gridWh: 1500, acWh: 1400, solarWh: 0 } }, { now: NOW });
    const history = [
        'hour,grid_wh,ac_wh,sol_wh,bill_wh,peak_w,setpoint_w,season,min',
        '2026-11-11 23,9999,9999,0,7000,9999,6440,W,60',
        '2026-11-12 10,2000,1900,50,2000,2500,4950,W,60',
        '2026-11-12 11:00 | Grid 2100Wh | AC 2000Wh | Sol 10Wh',
        '2026-11-12 12,1,1,1,1,1,4950,W,5',
        '2026-11-12 13,700,700,0,700,900,4950,W,20'
    ].join('\n');
    const out = node.run({ topic: 'tariff-history', payload: history }, { now: NOW }).result[1];
    assert.deepEqual(node.flow.get('dailySummary'), {
        dateKey: '2026-11-12',
        hours: [
            { hour: '10:00', gridWh: 2000, acWh: 1900, solarWh: 50 },
            { hour: '11:00', gridWh: 2100, acWh: 2000, solarWh: 10 },
            { hour: '12:00', gridWh: 1500, acWh: 1400, solarWh: 0 }
        ]
    }, 'yesterday and the running hour are skipped, the live 12:00 row is kept');
    assert.equal(out.summary.totalGrid, 5600);
    assert.equal(node.run({ topic: 'other', payload: 1 }, { now: NOW }).result, null);
});

test('38: heat pump history does not count meter power while the meter is stale', () => {
    const node = loadNode('38 Build heat pump history.js');
    const rows = ['#day 2026-11-11', '#hp1 2026-11-11 10 cols=t,st,115,pw', '0,CCCC,50,1000'];
    for (let t = 30; t < 1800; t += 30) rows.push(String(t));            // 30 min at 1000 W
    rows.push('1800,CCCS');                                              // meter stale, pw "unchanged"
    for (let t = 1830; t < 3600; t += 30) rows.push(String(t));
    const day = node.run({ topic: 'summary', payload: rows.join('\n') }, { now: NOW }).result.payload.days[0];
    assert.equal(day.kwh, 0.5);
    assert.equal(day.meterH, 0.5);
    assert.equal(day.coverageH, 1);
    assert.equal(day.runH, 1, 'heat pump values still count');
});

test('38: day statistics cap gaps and weight power and compressor frequency by covered time', () => {
    const node = loadNode('38 Build heat pump history.js');
    const day = '2026-11-11';
    const { stats, hourly } = node.run({ topic: 'day', day, payload: [
        '#day ' + day, '#hp1 ' + day + ' 10 cols=t,st,102,115,112,114,pw',
        '0,CCCC,30,0,0,300,0', '60,,32,40,2,,600', '360,,34,60,3,,1200'
    ].join('\n') }, { now: NOW }).result.payload;
    const { coverageH, supply, starts, avgHz, runPct, kwh, compKwh } = stats;
    assert.deepEqual({ coverageH, supply, starts, avgHz, runPct, kwh, compKwh }, {
        coverageH: 0.1, supply: { min: 30, avg: 32, max: 34 }, starts: 1,
        avgHz: 44, runPct: 71, kwh: 0.03, compKwh: 0.03
    });
    assert.equal(hourly[10].supply, supply.avg);
    assert.equal(hourly[9].kwh, null);
});

test('33: the UTCP control switch is off by default, set only by its own actions and cleared by disable', () => {
    const node = loadNode('33 MCP page.js');
    const on = node.run({ topic: 'mcp-command', payload: { action: 'utcpControlOn' } }).result[1];
    assert.match(on.payload, /printf on > "[^"]+utcp-control\.txt"/);
    const off = node.run({ topic: 'mcp-command', payload: { action: 'utcpControlOff' } }).result[1];
    assert.doesNotMatch(off.payload, /printf on/);
    assert.match(node.run({ topic: 'mcp-command', payload: { action: 'disable' } }).result[1].payload, /: > "[^"]+utcp-control\.txt"/);
    assert.equal(node.run({ topic: 'mcp-command', payload: { action: 'refresh' } }).result[0].payload.utcpControl, false);
    node.run({ topic: 'mcp-exec', mcpStep: 'load', payload: '@@TOKEN abc123\n@@UCTL on\n' });
    assert.equal(node.flow.get('utcpControl'), true);
    node.run({ topic: 'mcp-exec', mcpStep: 'load', payload: '@@TOKEN abc123\n@@UCTL \n' });
    assert.equal(node.flow.get('utcpControl'), false);
    node.run({ topic: 'mcp-exec', mcpStep: 'disable', payload: '@@TOKEN \n@@UCTL on\n' });
    assert.equal(node.flow.get('utcpControl'), false, 'no token, no control');
});

test('33: disabling MCP leaves an empty token file, so a restart does not enable it again', () => {
    const node = loadNode('33 MCP page.js');
    const disable = node.run({ topic: 'mcp-command', payload: { action: 'disable' } }).result[1];
    assert.equal(disable.mcpStep, 'disable');
    assert.doesNotMatch(disable.payload, /rm -f/);
    const load = node.run({ topic: 'mcp-start' }).result[1];
    assert.match(load.payload, /\[ -e "[^"]+mcp-token\.txt" \] \|\|/, 'a token is only created when there is no file');

    node.flow.set('mcpToken', 'abc123');
    const page = node.run({ topic: 'mcp-exec', mcpStep: 'disable', payload: '@@TOKEN \n' }).result[0].payload;
    assert.equal(page.enabled, false);
    assert.equal(page.tokenError, '');
    assert.equal(node.run({ topic: 'mcp-exec', mcpStep: 'load', payload: '@@TOKEN \n' }).result[0].payload.tokenError, '', 'disabled is not an error');
    assert.match(node.run({ topic: 'mcp-exec', mcpStep: 'regenerate', payload: '@@TOKEN \n' }).result[0].payload.tokenError, /could not be created/);
    assert.equal(node.run({ topic: 'mcp-exec', mcpStep: 'load', payload: '@@TOKEN 0a1b2c\n' }).result[0].payload.enabled, true);
});

test('50: battery DC efficiency corrects for SoC and waits for one full cycle', () => {
    const node = loadNode('50 Devices model.js');
    const read = (charged, discharged, soc, present = true) => {
        const services = present ? [{ kind: 'battery', name: 'battery.test', v: {
            '/Connected': 1, '/History/ChargedEnergy': charged, '/History/DischargedEnergy': discharged, '/Soc': soc
        } }] : [];
        const result = node.run({ topic: 'read', payload: '@@DBUSJSON ' + JSON.stringify({ services }) },
            { env: { BATTERY_USABLE_CAPACITY_KWH: '10' } }).result;
        return result[0].payload.devices.find(d => d.kind === 'battery')?.values.find(v => v.k.startsWith('DC round-trip')).v;
    };
    assert.equal(read(100, 80, 40), 'Not enough cycling');
    assert.equal(read(109, 87, 40), 'Not enough cycling');
    assert.equal(read(null, 87, 40), 'DC energy counters or SoC unavailable');
    assert.equal(read(109, 87, 40, false), undefined);
    assert.equal(read(110, 88, 40), '80.0 %');
    assert.equal(read(110, 88, 50), '88.9 %');
    assert.equal(read(110, 88, 30), '72.7 %');
    assert.equal(read(0, 0, 30), 'Not enough cycling');
});

test('32: authenticated connector can initialize and discover the overview tool', () => {
    const node = loadNode('32 MCP server.js');
    node.flow.set('mcpToken', 'secret');
    const call = (method, params) => node.run({
        req: { method: 'POST', headers: { authorization: 'Bearer secret' } },
        payload: { jsonrpc: '2.0', id: 1, method, params }
    }).result[0];
    const init = call('initialize', { protocolVersion: '2025-06-18' });
    assert.equal(init.statusCode, 200);
    assert.equal(init.payload.result.protocolVersion, '2025-06-18');
    assert.equal(init.payload.result.capabilities.tools.listChanged, false);
    assert.ok(call('tools/list', {}).payload.result.tools.some(tool => tool.name === 'get_system_overview'));
});

test('32: MCP server needs the token and serves get_heat_pump', () => {
    const node = loadNode('32 MCP server.js');
    const call = (headers, body) => node.run({ req: { method: 'POST', headers }, payload: body }).result[0];
    const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
    assert.equal(call({}, list).statusCode, 503, 'no token configured');
    node.flow.set('mcpToken', 'secret');
    assert.equal(call({}, list).statusCode, 401);
    assert.equal(call({ authorization: 'Bearer wrong' }, list).statusCode, 401);
    assert.equal(call({ authorization: 'Bearer secret', origin: 'https://evil.example', host: 'venus.local:1881' }, list).statusCode, 403);
    const auth = { 'x-mcp-token': 'secret' };
    const tools = call(auth, list).payload.result.tools.map(t => t.name);
    assert.ok(tools.includes('get_heat_pump'));

    const page = loadNode('33 MCP page.js');
    assert.deepEqual(page.run({ topic: 'mcp-command', payload: { action: 'refresh' } }).result[0].payload.tools.map(t => t.name), tools,
        'the page lists the same tools as the server');

    const heatPump = (id) => JSON.parse(call(auth, { jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'get_heat_pump' } }).payload.result.content[0].text);
    assert.equal(heatPump(2).available, false);
    node.flow.set('heatPumpModel', { updated: new Date().toISOString(), devices: [{ role: 'hp', state: 'CONNECTED' }], summary: { supply: 35, meterDps: [{ dp: '6', value: 'x' }] }, curveChart: { p23: 37, p24: 4, svg: {} } });
    const data = heatPump(3);
    assert.equal(data.summary.supply, 35);
    assert.equal(data.summary.meterDps, undefined);
    assert.deepEqual(data.curve, { p23: 37, p24: 4 });
});

test('04: file preview unpacks .gz, is size-limited and quotes the path; the state file stays small', () => {
    const node = loadNode('04 Manage root files dashboard.js');
    const dir = '/data/home/nodered/grid-control-logs';
    const list = ['@@DF', '/dev/x 1000 400 600 40% /data', '@@DU', '120 ' + dir, '@@FILES',
        '900\t' + dir + '/heatpump/2026-11-12/10.csv.gz', "50\t" + dir + "/it's $(reboot).log"].join('\n');
    const afterList = node.run({ topic: 'root-files-list', payload: list }).result;
    assert.match(afterList[4].payload, /gzip -dc .*10\.csv\.gz/);
    assert.doesNotMatch(afterList[4].payload, /head -c/, 'BusyBox on the GX has no head -c');
    const second = node.run({ topic: 'root-files-nav', payload: { action: 'next' } }).result;
    assert.equal(second[4].payload, "'dd if='\\''" + dir + "/it'\\''\\'\\'''\\''s $(reboot).log'\\'' bs=1024 count=512 2>/dev/null'");

    const done = node.run({ topic: 'root-file-content', payload: 'x'.repeat(5000), filePath: dir + '/a.log', fileName: 'a.log' }).result;
    assert.equal(done[2].payload.rawText.length, 5000);
    const persisted = JSON.parse(done[5].payload);
    assert.ok(done[5].payload.length < 500, 'no file content in the state file');
    assert.equal(persisted.content.path, dir + '/a.log');
    assert.equal(persisted.files, undefined);
});

test('52 / 50: a Qingping MQTT message becomes the Air monitor card of the Devices page', () => {
    const air = loadNode('52 Air monitor.js');
    const ts = Math.round(NOW / 1000);
    const payload = JSON.stringify({ type: '17', mac: '020000000001', timestamp: ts, sensorData: [
        { timestamp: { value: ts - 900 }, co2: { value: 500 }, pm25: { value: 3 } },
        { timestamp: { value: ts - 60 }, temperature: { value: 21.4 }, humidity: { value: 38.2 }, co2: { value: 612 }, pm25: { value: 4 }, pm10: { value: 5 }, tvoc: { value: 87 } }
    ] });
    air.run({ topic: 'qingping/020000000001/up', payload }, { now: NOW });
    air.run({ topic: 'qingping/020000000001/up', payload: '{"type":"13"}' }, { now: NOW + 1000 });   // no readings: values stay
    air.run({ topic: 'qingping/020000000001/up', payload: 'not json' }, { now: NOW + 2000 });
    const stored = air.flow.get('airMonitor')['020000000001'];
    assert.equal(stored.t, (ts - 60) * 1000);
    assert.equal(stored.values.co2, 612);

    const devices = loadNode('50 Devices model.js');
    const card = (now) => {
        devices.flow.set('airMonitor', air.flow.get('airMonitor'));
        return devices.run({ topic: 'read', payload: '' }, { now, env: { VICTRON_AIR_MONITOR_MAC: '02:00:00:00:00:01' } }).result[0].payload.devices.find((d) => d.group === 'air');
    };
    const fresh = card(NOW + 5 * 60 * 1000);
    assert.equal(fresh.online, true);
    assert.deepEqual(fresh.values.find((v) => v.k === 'CO2'), { k: 'CO2', v: '612 ppm' });
    assert.deepEqual(fresh.values.find((v) => v.k === 'Temperature'), { k: 'Temperature', v: '21.4 °C' });
    assert.equal(card(NOW + 2 * 3600 * 1000).online, false);

    // online by the GX receive time, not the monitor clock; other MACs get no card
    const skewed = JSON.parse(JSON.stringify(air.flow.get('airMonitor')));
    skewed['020000000001'].t -= 3600 * 1000;                      // monitor clock 1 h behind
    skewed.AABBCCDDEEFF = { mac: 'AABBCCDDEEFF', t: NOW, seen: NOW, values: { co2: 1 } };
    devices.flow.set('airMonitor', skewed);
    const list = devices.run({ topic: 'read', payload: '' }, { now: NOW + 3 * 60 * 1000, env: { VICTRON_AIR_MONITOR_MAC: '020000000001' } }).result[0].payload.devices.filter((d) => d.group === 'air');
    assert.equal(list.length, 1);
    assert.equal(list[0].online, true);

    const empty = loadNode('50 Devices model.js').run({ topic: 'read', payload: '' }, { now: NOW, env: { VICTRON_AIR_MONITOR_MAC: '020000000001' } }).result[0].payload.devices.find((d) => d.group === 'air');
    assert.equal(empty.online, false);
    assert.match(empty.note, /developer\.qingping\.co/);

    // d#306: without the private MAC no reading gets a card, and the note says how to set it
    devices.flow.set('airMonitor', skewed);
    const unset = devices.run({ topic: 'read', payload: '' }, { now: NOW }).result[0].payload.devices.filter((d) => d.group === 'air');
    assert.equal(unset.length, 1);
    assert.equal(unset[0].online, false);
    assert.match(unset[0].note, /air-monitor\.json/);
});
test('52 / 54: readings go to the day file once, and the Air quality page gets the day chart', async () => {
    const air = loadNode('52 Air monitor.js');
    const ts = Math.round(NOW / 1000);
    const msg = (type, rows) => ({ topic: 'qingping/020000000001/up', payload: JSON.stringify({ type, mac: '020000000001', timestamp: ts, sensorData: rows }) });
    const row = (s, co2) => ({ timestamp: { value: s }, co2: { value: co2 }, temperature: { value: 21.899999618530273 }, humidity: { value: 36.5 } });
    const first = air.run(msg('12', [row(ts - 120, 800)]), { now: NOW }).result;
    assert.equal(first[0].length, 1);
    assert.match(first[0][0].filename, /\/grid-control-logs\/air\/2026-11-12\.csv$/);
    assert.equal(first[0][0].payload, '13:28:00,800,,,,21.9,36.5\n');
    // the history message repeats the reading already written and adds a newer one
    const second = air.run(msg('17', [row(ts - 120, 800), row(ts - 60, 900)]), { now: NOW }).result;
    assert.deepEqual(second[0].map((m) => m.payload), ['13:29:00,900,,,,21.9,36.5\n']);
    assert.equal(air.run(msg('17', [row(ts - 60, 900)]), { now: NOW }).result, null, 'nothing new: nothing written');

    const text = '00:01:00,700,5,6,400,21,40\n00:01:00,700,5,6,400,21,40\n00:03:00,900,7,8,,22,\n23:59:30,1000,,,,,\n';
    const hist = loadNode('54 Air quality history.js', undefined, undefined, { fs: { promises: {
        readdir: async () => ['2026-11-10.csv', '2026-11-11.csv', 'notes.txt'],
        readFile: async path => {
            assert.equal(path, '/data/home/nodered/grid-control-logs/air/2026-11-11.csv');
            return text;
        }
    } } });
    const model = (await hist.run({ topic: 'ui', payload: { action: 'day', day: '2026-11-11' } }, { now: NOW }).result).payload;
    assert.equal(model.day, '2026-11-11');
    const cached = hist.run({ topic: 'ui', payload: { action: 'day', day: '../../etc/x' } }, { now: NOW + 10000 });
    assert.deepEqual(cached.sent, [{ topic: 'airHistory', payload: model }]);
    assert.deepEqual((await cached.result).payload, model, 'a bad day is ignored');
    assert.equal(model.count, 3, 'a reading written twice counts once');
    assert.deepEqual(model.days, ['2026-11-12', '2026-11-11', '2026-11-10'], 'today first, newest first');
    assert.equal(model.series.co2.length, 288);
    assert.equal(model.series.co2[0], 800, '00:00-00:05 bucket = average of 700 and 900');
    assert.equal(model.series.co2[287], 1000);
    assert.equal(model.series.co2[1], null);
    assert.deepEqual(model.stats.co2, { min: 700, avg: 866.7, max: 1000, last: 1000 });
    assert.deepEqual(model.stats.humidity, { min: 40, avg: 40, max: 40, last: 40 });
    assert.equal(model.first, '00:01');
    // the refresh tick reads only while today is shown
    assert.equal(hist.run({ topic: 'tick' }, { now: NOW + 60000 }).result, null);
});
test('38: two power charts, compressor (calculated) and SA1 meter (measured) with V and A from DP 6', () => {
    const node = loadNode('38 Build heat pump history.js');
    // SA1 DP 6 = 220.8 V, 7.4 A, 1617 W; compressor 6 A at a 320 V DC bus
    const rows = ['#day 2026-11-11', '#hp1 2026-11-11 10 cols=t,st,112,114,115,pw,m6', '0,CCCC,6,320,50,1617,CKAAHOgABlE='];
    for (let t = 30; t < 600; t += 30) rows.push(String(t));
    rows.push('600,CCCS');                                               // meter stale: no meter values
    for (let t = 630; t < 900; t += 30) rows.push(String(t));
    const out = node.run({ topic: 'day', day: '2026-11-11', payload: rows.join('\n') }, { now: NOW }).result.payload;
    const powers = out.chart.powers;
    assert.deepEqual(powers.map((p) => p.id), ['compressor', 'meter']);
    const s = (p, unit) => p.series.find((x) => x.unit === unit);
    const i = 10 * 30;                                                   // 10:00 bucket (2 min)
    assert.equal(s(powers[0], 'W').v[i], 1920);
    assert.equal(s(powers[0], 'A').v[i], 6);
    assert.equal(s(powers[0], 'V').v[i], 320);
    assert.equal(s(powers[1], 'W').v[i], 1617);
    assert.equal(s(powers[1], 'A').v[i], 7.4);
    assert.equal(s(powers[1], 'V').v[i], 220.8);
    assert.equal(s(powers[1], 'W').v[i + 6], null, 'stale meter: no power');
    assert.equal(s(powers[1], 'V').v[i + 6], null, 'stale meter: no voltage');
    assert.equal(s(powers[0], 'W').v[i + 6], 1920, 'the compressor still counts');
    assert.equal(out.chart.power, undefined);
});
test('47: daily devices mail lists offline devices and batteries to replace, once a day from 08:00', () => {
    const node = loadNode('47 Heat pump alerts.js');
    const at8 = new Date(2026, 10, 13, 8, 0, 30).getTime();
    node.flow.set('devicesReport', { at: at8 - 60000, devices: [
        { id: 'a', name: 'Air monitor', group: 'air', online: false, lastData: at8 - 3 * 3600000, battery: null, note: 'no reading for 180 min', link: 'MQTT' },
        { id: 'b', name: 'stue', group: 'smartlife', online: true, lastData: at8 - 600000, battery: { text: 'low', low: true }, note: '', link: 'cloud' },
        { id: 'c', name: '1st smoke detector', group: 'smartlife', online: true, lastData: at8 - 20 * 3600000, battery: { text: '30 %', low: false }, note: '', link: '' },
        { id: 'd', name: 'Heat pump', group: 'tuya', online: true, lastData: at8, battery: null, note: '', link: '' },
        { id: 'e', name: 'EV Charger', group: 'smartlife-off', online: false, lastData: 0, battery: null, note: '', link: '' }
    ] });
    assert.equal(node.run({ topic: 'tick' }, { now: at8 - 3600000 }).result, null, 'not before 08:00');
    const mail = node.run({ topic: 'tick' }, { now: at8 }).result;
    const m = JSON.parse(mail.payload);
    assert.equal(m.subject, 'Devices: 1 offline, 1 battery low, 1 battery getting low, 1 quiet > 12 h');
    assert.match(m.text, /Offline \(1\):\n- Air monitor: no reading for 180 min \(last data 3 h ago, MQTT\)/);
    assert.match(m.text, /Battery low — replace \(1\):\n- stue: battery low/);
    assert.match(m.text, /Battery getting low \(1\):\n- 1st smoke detector: battery 30 %/);
    assert.match(m.text, /3 of 5 devices online; 1 more are offline in Smart Life too \(not counted above\): EV Charger/);
    assert.equal(node.run({ topic: 'tick' }, { now: at8 + 60000 }).result, null, 'once a day');
    assert.ok(node.run({ topic: 'report' }, { now: at8 + 120000 }).result, 'on demand');
});
test('08: the solar forecast is capped by the real output of the last 14 days', () => {
    const node = loadNode('08 Adjust solar forecast for shade.js');
    const raw = { '2026-11-12 12:00:00': 2000, '2026-11-12 13:00:00': 1800, '2026-11-12 15:00:00': 500 };
    const run = () => node.run({ payload: { result: raw } }, { now: NOW }).result.payload;

    // No logged days yet: the June tables alone (12:00 -> 2000 * 0.72 = 1440 W).
    assert.equal(run().adjustedResult['2026-11-12 12:00:00'], 1440);

    const days = {};
    for (let d = 1; d <= 10; d += 1) days['2026-11-' + String(d).padStart(2, '0')] = { 12: d === 4 ? 40 : 10, 13: 20 };
    node.context.set('observedSolar', { readOn: '2026-11-12', days });
    const p = run();
    assert.equal(p.adjustedResult['2026-11-12 12:00:00'], 50, 'best 12:00 hour 40 Wh x 1.25');
    assert.equal(p.adjustedResult['2026-11-12 13:00:00'], 25);
    assert.equal(p.adjustedResult['2026-11-12 15:00:00'], 0, 'never produced at 15:00 lately');
    assert.equal(p.today.condition, 'low');
    assert.equal(p.assumptions.observedDays, 10);
});

test('40: heating power controller steps Silent → Smart while the supply lags, and down when it rises too fast', () => {
    const node = loadNode('40 Heat pump automations.js');
    const T0 = Date.parse('2026-11-14T12:00:00Z');
    const hp = (sup, ret, mode) => ({ 1: true, 2: mode, 101: ret, 102: sup, 103: -2, 108: 47, 115: 69, 116: 594, 125: 36, 112: 3, 132: '1', 133: 38, 134: 4, 15: 0 });
    const setDev = (now, dps) => node.flow.set('heatPump', {
        hp: { state: 'CONNECTED', lastData: now, dps }, valve: { state: 'CONNECTED', lastData: now, dps: { 1: false } },
        bypass: { state: 'CONNECTED', lastData: now, dps: { 1: false } } });
    node.context.set('settings', { master: true, modes: { heat: 'live' }, heatCurve: { p23: 38, p24: 4, at: 0 } });
    const writes = (call) => call.sent.filter((m) => m && m[0] === null && m[1] && m[1].payload && m[1].payload.operation === 'SET').map((m) => m[1].payload);
    let all = [];
    for (let i = 0; i <= 62; i++) {
        const now = T0 + i * 10000;
        setDev(now, hp(33, 30, 'mute'));
        all = all.concat(writes(node.run({ topic: 'tick' }, { now })));
    }
    assert.deepEqual(all, [{ operation: 'SET', dps: 2, set: 'smart' }], 'one step up to Smart');
    const view = node.flow.get('dhwView').heat;
    assert.equal(view.lag, -3);
    assert.equal(view.gap, 3);
    // Smart now, supply 0.6 °C above the point (≥ band up / 2) → after the step time one step down
    all = [];
    for (let i = 63; i <= 130; i++) {
        const now = T0 + i * 10000;
        setDev(now, hp(36.6, 30, 'smart'));
        all = all.concat(writes(node.run({ topic: 'tick' }, { now })));
    }
    assert.deepEqual(all, [{ operation: 'SET', dps: 2, set: 'mute' }], 'one step down to Silent');
});

test('40: after a node start no DHW cycle starts for 15 min (outdoor sensor may be warm from a defrost)', () => {
    const init = loadNode('40 Heat pump automations.init.js');
    const node = loadNode('40 Heat pump automations.js');
    const T0 = Date.now();
    node.context.set('settings', { master: true, modes: { dhw: 'live' }, heatCurve: { p23: 38, p24: 4, at: 0 } });
    init.run({});
    for (const k of Object.keys(init.context.data)) node.context.set(k, init.context.data[k]);
    const dps = { 1: true, 2: 'mute', 101: 30, 102: 33, 103: 17.8, 108: 40, 115: 60, 116: 600, 125: 36, 112: 3, 132: '1', 133: 38, 134: 4, 15: 0 };
    const starts = [];
    for (let i = 0; i < 30; i++) {
        const now = T0 + i * 10000;
        node.flow.set('heatPump', { hp: { state: 'CONNECTED', lastData: now, dps }, valve: { state: 'CONNECTED', lastData: now, dps: { 1: false } },
            bypass: { state: 'CONNECTED', lastData: now, dps: { 1: false } } });
        node.run({ topic: 'tick' }, { now });
        if (node.context.get('dhw').state !== 'HEATING') starts.push(i);
    }
    assert.deepEqual(starts, []);
    assert.match(node.context.get('dhw').why, /defrost now or/);
});

test('40: DHW waits for a forecast defrost and, after it, for the supply to reach the heating set point', () => {
    const node = loadNode('40 Heat pump automations.js');
    const T0 = Date.parse('2026-11-14T10:00:00Z');
    const M = 60000;
    node.context.set('settings', { master: true, modes: { dhw: 'live' }, heatCurve: { p23: 38, p24: 4, at: 0 },
        defrostStarts: [T0 - 150 * M, T0 - 100 * M, T0 - 50 * M] });   // every 50 min → next ≈ T0
    const tick = (now, over) => {
        const dps = Object.assign({ 1: true, 2: 'mute', 101: 30, 102: 36, 103: 3, 108: 40, 115: 60, 116: 600, 125: 36, 112: 3, 132: '1', 133: 38, 134: 4, 15: 0 }, over);
        node.flow.set('heatPump', { hp: { state: 'CONNECTED', lastData: now, dps }, valve: { state: 'CONNECTED', lastData: now, dps: { 1: false } },
            bypass: { state: 'CONNECTED', lastData: now, dps: { 1: false } } });
        node.run({ topic: 'tick' }, { now });
        return node.context.get('dhw');
    };
    let d;
    for (let i = 0; i < 6; i++) d = tick(T0 - 15 * M + i * 10000);
    assert.equal(d.state, 'HEATING');
    assert.match(d.why, /defrost expected/);
    for (let i = 0; i < 6; i++) d = tick(T0 + i * 10000, { 116: 0, 115: 60 });     // defrost
    assert.equal(node.context.get('settings').defrostStarts.length, 4, 'start recorded');
    for (let i = 0; i < 6; i++) d = tick(T0 + 20 * M + i * 10000, { 102: 30 });     // supply not back yet
    assert.equal(d.state, 'HEATING');
    assert.match(d.why, /after the defrost supply 30/);
    for (let i = 0; i < 6; i++) d = tick(T0 + 22 * M + i * 10000, { 102: 35.5 });   // back at set − 1
    assert.equal(d.state, 'STOP', 'cycle started right after the defrost');
});

test('40: the heating controller ignores a defrost and its recovery and keeps the samples from before', () => {
    const node = loadNode('40 Heat pump automations.js');
    const T0 = Date.parse('2026-11-14T12:00:00Z');
    node.context.set('settings', { master: true, modes: { heat: 'live' }, heatCurve: { p23: 38, p24: 4, at: 0 } });
    const sets = [];
    const tick = (now, over, byp) => {
        const dps = Object.assign({ 1: true, 2: 'mute', 101: 30, 102: 33, 103: -2, 108: 47, 115: 69, 116: 594, 125: 36, 112: 3, 132: '1', 133: 38, 134: 4, 15: 0 }, over);
        node.flow.set('heatPump', { hp: { state: 'CONNECTED', lastData: now, dps }, valve: { state: 'CONNECTED', lastData: now, dps: { 1: false } },
            bypass: { state: 'CONNECTED', lastData: now, dps: { 1: !!byp } } });
        const c = node.run({ topic: 'tick' }, { now });
        c.sent.forEach((m) => { if (m && m[1] && m[1].payload && m[1].payload.operation === 'SET') sets.push([Math.round((now - T0) / 60000), m[1].payload.set]); });
    };
    let t = T0;
    for (let i = 0; i < 36; i++, t += 10000) tick(t);                                  // 6 min lag −3
    for (let i = 0; i < 30; i++, t += 10000) tick(t, { 116: 0, 102: 22 }, true);       // 5 min defrost
    for (let i = 0; i < 120; i++, t += 10000) tick(t, { 102: 28 });                     // 20 min quiet + recovery
    assert.deepEqual(sets, [], 'no step during the defrost and the recovery');
    assert.match(node.context.get('heat').why, /ignored/);
    for (let i = 0; i < 30; i++, t += 10000) tick(t);                                  // back to −3: 5 min more
    assert.equal(sets.length, 1, 'step after 10 min outside the defrost, not 10 min after it');
    assert.equal(sets[0][1], 'smart');
});

test('40: after the top mode the heating controller raises the curve (P23 boost) and lowers the boost first', () => {
    const node = loadNode('40 Heat pump automations.js');
    const T0 = Date.parse('2026-11-14T12:00:00Z');
    node.context.set('settings', { master: true, modes: { heat: 'live' }, heatCurve: { p23: 38, p24: 4, at: 0 } });
    node.context.set('dhw', { state: 'HEATING', since: 0, outS: [], outAvg: -5, lagS: [], lastEnd: 0 });
    const sets = [];
    let p23 = 38, p24 = 4;
    const tick = (now, sup, mode) => {
        const dps = { 1: true, 2: mode, 101: sup - 3, 102: sup, 103: -5, 108: 47, 115: 69, 116: 594, 125: 36, 112: 3, 132: '1', 133: p23, 134: p24, 15: 0 };
        node.flow.set('heatPump', { hp: { state: 'CONNECTED', lastData: now, dps }, valve: { state: 'CONNECTED', lastData: now, dps: { 1: false } },
            bypass: { state: 'CONNECTED', lastData: now, dps: { 1: false } } });
        const call = node.run({ topic: 'tick' }, { now });
        for (const timer of call.timers) if (timer.ms === 1500) timer.cb();
        call.sent.forEach((m) => { if (m && m[1] && m[1].payload && m[1].payload.operation === 'SET') { sets.push(m[1].payload); if (m[1].payload.dps === 133) p23 = m[1].payload.set; if (m[1].payload.dps === 134) p24 = m[1].payload.set; } });
    };
    let t = T0;
    for (let i = 0; i < 63; i++, t += 10000) tick(t, 33, 'smart');     // Smart (top), lag −4.2 → boost
    // P23 reaches 40; heating cannot raise P24 to make up the remaining 0.2 °C.
    assert.deepEqual(sets, [{ operation: 'SET', dps: 133, set: 40 }]);
    assert.equal(node.context.get('settings').heatCurve.p23, 38, 'the boost is not stored as the owner curve');
    for (let i = 0; i < 63; i++, t += 10000) tick(t, 39, 'smart');     // above the point → boost off first
    assert.deepEqual(sets.slice(1), [{ operation: 'SET', dps: 133, set: 38 }]);
});

test('40: a defrost after 30 % of a DHW cycle ends it and plans the next one 60 min later', () => {
    const node = loadNode('40 Heat pump automations.js');
    const T0 = Date.parse('2026-11-14T10:00:00Z');
    node.context.set('settings', { master: true, modes: { dhw: 'live' }, heatCurve: { p23: 38, p24: 4, at: 0 } });
    node.context.set('dhw', { state: 'DHW', since: T0 - 20 * 60000, run: 'r', live: true, lastEnd: 0, p23Cmd: 30, p24Cmd: 12, rampAt: T0,
        startAt: T0 - 20 * 60000, startTank: 40, streak: 0, outS: [[T0, 3]], outAvg: 3, lagS: [], prog: null, defTicks: 0, fanOkSince: 0,
        valveOnSince: 0, goal: 30, want: 30, prot: null, curveFixAt: 0, why: '', waitNote: '', tankS: [], dhwMs: 20 * 60000 });
    for (let i = 0; i < 3; i++) {
        const now = T0 + i * 10000;
        node.flow.set('heatPump', { hp: { state: 'CONNECTED', lastData: now, dps: { 1: true, 2: 'mute', 101: 40, 102: 45, 103: 3, 108: 44, 115: 60, 116: 0, 125: 36, 112: 3, 132: '1', 133: 30, 134: 12, 15: 0 } },
            valve: { state: 'CONNECTED', lastData: now, dps: { 1: true } }, bypass: { state: 'CONNECTED', lastData: now, dps: { 1: false } } });
        node.run({ topic: 'tick' }, { now });
    }
    const d = node.context.get('dhw');
    assert.equal(d.state, 'HEATING', 'tank 40 → 44 of 50 = 40 % → cycle ended');
    const rt = node.context.get('settings').dhwRetry;
    assert.equal(rt.n, 0);
    assert.equal(rt.at, T0 + 10000 + 60 * 60000);
});

test('40: a DHW cycle ended by the valve switched from outside blocks new cycles until allowed again', () => {
    const node = loadNode('40 Heat pump automations.js');
    const T0 = Date.parse('2026-11-14T10:00:00Z');
    node.context.set('settings', { master: true, modes: { dhw: 'live' }, heatCurve: { p23: 38, p24: 4, at: 0 } });
    node.context.set('dhw', { state: 'DHW', since: T0 - 5 * 60000, run: 'r', live: true, lastEnd: 0, p23Cmd: 30, p24Cmd: 12, rampAt: T0,
        startAt: T0 - 5 * 60000, startTank: 40, streak: 0, outS: [[T0, 3]], outAvg: 3, lagS: [], prog: null, defTicks: 0, fanOkSince: 0,
        valveOnSince: 0, goal: 30, want: 30, prot: null, curveFixAt: 0, why: '', waitNote: '', tankS: [], dhwMs: 4 * 60000 });
    const tick = (now, valveOn) => {
        node.flow.set('heatPump', { hp: { state: 'CONNECTED', lastData: now, dps: { 1: true, 2: 'mute', 101: 40, 102: 45, 103: 3, 108: 40, 115: 60, 116: 600, 125: 36, 112: 3, 132: '1', 133: 38, 134: 4, 15: 0 } },
            valve: { state: 'CONNECTED', lastData: now, dps: { 1: valveOn } }, bypass: { state: 'CONNECTED', lastData: now, dps: { 1: false } } });
        node.run({ topic: 'tick' }, { now });
    };
    tick(T0, false);                                     // valve OFF in DHW (≥ 1 min in the state) → aborted
    assert.equal(node.context.get('dhw').state, 'HEATING');
    assert.ok(node.context.get('settings').dhwBlock, 'blocked');
    for (let i = 1; i < 6; i++) tick(T0 + 3 * 3600000 + i * 10000, false);   // 3 h later, tank cold
    assert.equal(node.context.get('dhw').state, 'HEATING');
    assert.match(node.context.get('dhw').why, /blocked: the last cycle was aborted/);
    node.run({ topic: 'ui', payload: { action: 'dhwResume' } }, { now: T0 + 3 * 3600000 + 60000 });
    assert.equal(node.context.get('settings').dhwBlock, null);
});

test('40: a supply stuck flat below its point in Silent gets a kick Smart → Silent', () => {
    const node = loadNode('40 Heat pump automations.js');
    const T0 = Date.parse('2026-11-14T12:00:00Z');
    node.context.set('settings', { master: true, modes: { heat: 'live' }, heatCurve: { p23: 38, p24: 4, at: 0 },
        heat: { lagUp: 1.5, overC: 1, gapMax: 2, stepMin: 10, ampPct: 85, allowPowerful: false, maxBoost: 4, kickMin: 10, kickSec: 60 } });
    node.context.set('dhw', { state: 'HEATING', since: 0, outS: [], outAvg: -5, lagS: [], lastEnd: 0 });
    const sets = [];
    let mode = 'mute';
    let t = T0;
    for (let i = 0; i < 75; i++, t += 10000) {
        node.flow.set('heatPump', { hp: { state: 'CONNECTED', lastData: t, dps: { 1: true, 2: mode, 101: 30, 102: 33, 103: -5, 108: 47, 115: 50, 116: 594, 125: 36, 112: 3, 132: '1', 133: 38, 134: 4, 15: 0 } },
            valve: { state: 'CONNECTED', lastData: t, dps: { 1: false } }, bypass: { state: 'CONNECTED', lastData: t, dps: { 1: false } } });
        node.run({ topic: 'tick' }, { now: t }).sent.forEach((m) => { if (m && m[1] && m[1].payload && m[1].payload.operation === 'SET') { sets.push([Math.round((t - T0) / 1000), m[1].payload.set]); if (m[1].payload.dps === 2) mode = m[1].payload.set; } });
    }
    // gap 3 > gapMax 2: the heating controller does not step up; the kick does (10 min), then back after 60 s
    assert.deepEqual(sets.map((x) => x[1]), ['smart', 'mute']);
    assert.ok(sets[1][0] - sets[0][0] >= 60 && sets[1][0] - sets[0][0] <= 70);
});

test('40: in the defrost season DHW starts only in the window right after a defrost', () => {
    const node = loadNode('40 Heat pump automations.js');
    const T0 = Date.parse('2026-11-14T10:00:00Z');
    const M = 60000;
    node.context.set('settings', { master: true, modes: { dhw: 'live' }, heatCurve: { p23: 38, p24: 4, at: 0 }, defrostStarts: [T0 - 85 * M] });
    node.context.set('lastDefrost', T0 - 80 * M);
    node.context.set('recoveredAt', T0 - 60 * M);   // window closed 30 min ago
    const tick = (now, over) => {
        const dps = Object.assign({ 1: true, 2: 'mute', 101: 30, 102: 36, 103: 3, 108: 40, 115: 60, 116: 600, 125: 36, 112: 3, 132: '1', 133: 38, 134: 4, 15: 0 }, over);
        node.flow.set('heatPump', { hp: { state: 'CONNECTED', lastData: now, dps }, valve: { state: 'CONNECTED', lastData: now, dps: { 1: false } },
            bypass: { state: 'CONNECTED', lastData: now, dps: { 1: false } } });
        node.run({ topic: 'tick' }, { now });
        return node.context.get('dhw');
    };
    let d;
    for (let i = 0; i < 6; i++) d = tick(T0 + i * 10000);
    assert.equal(d.state, 'HEATING');
    assert.match(d.why, /defrost season: start only within 30 min/);
    for (let i = 0; i < 6; i++) d = tick(T0 + M + i * 10000, { 116: 0 });          // defrost
    for (let i = 0; i < 6; i++) d = tick(T0 + 20 * M + i * 10000);                 // recovered → window open
    assert.equal(d.state, 'STOP', 'started right after the defrost');
});

test('40: a boosted curve is not stored as the owner curve when the pump goes stale for a while', () => {
    const node = loadNode('40 Heat pump automations.js');
    const T0 = Date.parse('2026-11-14T12:00:00Z');
    node.context.set('settings', { master: true, modes: { heat: 'live', dhw: 'live' }, heatCurve: { p23: 38, p24: 4, at: 0 } });
    node.context.set('heat', { samples: [], boost: 1, curveCmd: { p23: 40, p24: 5 }, p23At: T0 - 30 * 60000, lastStep: T0 - 30 * 60000, target: 37.2 });
    node.context.set('dhw', { state: 'HEATING', since: 0, outS: [], outAvg: -5, lagS: [], lastEnd: 0 });
    const curveWrites = [];
    for (let i = 0; i < 40; i++) {
        const t = T0 + i * 10000;
        const stale = i < 20;   // valve relay stale for 200 s → hold
        node.flow.set('heatPump', { hp: { state: 'CONNECTED', lastData: t, dps: { 1: true, 2: 'smart', 101: 34, 102: 37, 103: -5, 108: 47, 115: 60, 116: 594, 125: 38, 112: 3, 132: '1', 133: 40, 134: 5, 15: 0 } },
            valve: { state: stale ? 'DISCONNECTED' : 'CONNECTED', lastData: stale ? T0 - 600000 : t, dps: { 1: false } }, bypass: { state: 'CONNECTED', lastData: t, dps: { 1: false } } });
        for (const message of node.run({ topic: 'tick' }, { now: t }).sent) {
            const write = message?.[1]?.payload;
            if (write?.operation === 'SET' && [133, 134].includes(write.dps)) curveWrites.push([write.dps, write.set]);
        }
    }
    assert.deepEqual([node.context.get('settings').heatCurve.p23, node.context.get('settings').heatCurve.p24], [38, 4]);
    assert.ok(curveWrites.some(([dp, set]) => dp === 134 && set === 4), 'the legacy raised slope is corrected');
});
test('50: a mains device without an IP at setup but read by MAC shows no "IP not found" note (d#178)', () => {
    const node = loadNode('50 Devices model.js');
    const meta = { box: { name: 'Smart air box', category: 'jqbj', ip: '', mac: 'c4:82:e1:54:6f:39', cloudOnline: true, battery: false, node: false, dps: { 22: { code: 'co2_value', scale: 0 } } },
        lost: { name: 'Lost plug', category: 'cz', ip: '', mac: 'aa:bb:cc:dd:ee:ff', cloudOnline: true, battery: false, node: false, dps: {} } };
    const poll = { box: { t: NOW - 60000, ip: '192.0.2.149', version: '3.3', dps: { 22: 612 } } };
    const text = '@@META\n' + JSON.stringify(meta) + '\n@@POLL\n' + JSON.stringify(poll) + '\n';
    const devices = node.run({ topic: 'read', payload: text }, { now: NOW }).result[0].payload.devices;
    const box = devices.find((d) => d.id === 'box'), lost = devices.find((d) => d.id === 'lost');
    assert.equal(box.ip, '192.0.2.149');
    assert.equal(box.note, '');
    assert.deepEqual(box.values, [{ k: 'CO2', v: '612 ppm' }]);
    assert.match(lost.note, /IP not found/);
});