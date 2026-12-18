'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { build, read, prune, validateDay, isRoomSensorKey } = require('../tools/sensor-history');
const { decode } = require('../tools/heatpump-decode');
const { loadNode } = require('./harness');
const { prepare, repair } = require('../tools/gx/dashboard-assets');
const { stampDeployment } = require('../tools/deploy-version');
const day = '2026-11-12', t = Date.parse('2026-11-12T12:00:00Z');
const base = '#day ' + day + '\n#hp1 ' + day + ' 13 cols=t,st,102\n0,CCCCCC,30\n30,,,,31\n';
const dashboardBundle = 'g.menu.length>0&&e("left")&&e("left").close();' +
    'angular.module("ui",["ngMaterial","ngMdIcons","ngSanitize","ngTouch","sprintf","chart.js","color.picker"]);';
const dashboardIndex = '<body ng-swipe-right="onSwipeRight();" ng-swipe-left="onSwipeLeft();" ' +
    'ng-attr-ng-swipe-disable-mouse="{{main.allowSwipe !== \'mouse\' ? \'\' : undefined}}">Dashboard</body>';

test('temperature chart includes Stair, excludes Temp hp and joins readings only across short gaps', () => {
    const meta = { stair: { name: 'stair', dps: { 1: { code: 'temp_current', scale: 1 } } } };
    const device = loadNode('50 Devices model.js').run({ topic: 'read', payload:
        '@@ROOM_EXCLUSIONS\n' + roomPolicy(meta) + '\n@@META\n' + JSON.stringify(meta) + '\n@@DBUSJSON {"services":[]}'
    }, { now: t }).result[0].payload.temperatureSensors.find(s => s.key === 'stair:Temperature');
    assert.equal(device?.name, 'stair / Temperature');
    const sensors = [{ key: 'stair:Temperature', name: 'stair / Temperature' }, { key: 'plug:Temperature', name: 'Temp hp / Temperature' }];
    const rows = [0, 900, 3000, 3900].map(sec => ({ key: sensors[0].key, sec, value: 20 }));
    rows.push({ key: sensors[1].key, sec: 60, value: 90 });
    const model = build(day, { sensors }, rows, [], false, []);
    assert.deepEqual(model.series.map(s => s.key), [sensors[0].key]);
    assert.equal(model.series[0].lines.length, 2);
    const template = fs.readFileSync(path.join(__dirname, '..', '59 Temperatures page.html'), 'utf8');
    assert.match(template, /<polyline ng-repeat="line in r\.lines/);
    assert.doesNotMatch(template, /<circle ng-repeat="p in r\.points/);
});

test('room temperature freshness and cloud fallback ignore newer battery-only activity', () => {
    const now = t;
    const temperatureAt = now - 2 * 86400000;
    const meta = { room: { name: 'Living room', battery: true, cloudOnline: true,
        dps: { 1: { code: 'temp_current', scale: 1 }, 2: { code: 'battery_percentage' } } } };
    const local = { room: { t: now, temperatureObservedAt: temperatureAt,
        dps: { 1: '200', 2: 88 }, reportedDps: { 2: 88 } } };
    const payload = `@@ROOM_EXCLUSIONS\n${roomPolicy(meta)}\n@@META\n${JSON.stringify(meta)}\n@@LAST\n${JSON.stringify(local)}\n@@DBUSJSON {"services":[]}`;
    const result = loadNode('50 Devices model.js').run({ topic: 'read', payload }, { now }).result[0].payload;
    const room = result.temperatureSensors.find(sensor => sensor.key === 'room:Temperature');
    assert.equal(room.t, temperatureAt);
    assert.equal(room.online, false, 'the device wake must not make its old temperature fresh');

    const cloudAt = now - 3600000;
    const withCloud = loadNode('50 Devices model.js').run({ topic: 'read', payload:
        payload.replace('@@DBUSJSON', `@@CLOUD\n${JSON.stringify({ devices: { room: { t: now, dpObservedAt: { 1: cloudAt, 2: now },
            temperatureObservedAt: cloudAt, temperatureObservedAtByDp: { 1: cloudAt }, dps: { 1: 221, 2: 88 } } } })}\n@@DBUSJSON`)
    }, { now }).result[0].payload.temperatureSensors.find(sensor => sensor.key === 'room:Temperature');
    assert.equal(withCloud.t, cloudAt);
    assert.equal(withCloud.online, true);
    assert.equal(withCloud.value, 22.1);
});

test('cloud room temperature requires its own known DP time and keeps a fresh low local battery', () => {
    const now = t;
    const tempOld = now - 2 * 86400000;
    const tempCloud = now - 3600000;
    const meta = { room: { name: 'Living room', battery: true, cloudOnline: true,
        dps: { 1: { code: 'temp_current', scale: 1 }, 2: { code: 'battery_percentage' } } } };
    const local = { room: { t: now, temperatureObservedAt: tempOld, temperatureObservedAtByDp: { 1: tempOld },
        dpObservedAt: { 1: tempOld, 2: now }, dps: { 1: '200', 2: 5 }, reportedDps: { 1: '200' } } };
    const cloud = { devices: { room: { t: now, dpObservedAt: { 1: tempCloud, 2: tempOld },
        temperatureObservedAt: tempCloud, temperatureObservedAtByDp: { 1: tempCloud }, dps: { 1: 221, 2: 95 } } } };
    const payload = `@@ROOM_EXCLUSIONS\n${roomPolicy(meta)}\n@@META\n${JSON.stringify(meta)}\n@@LAST\n${JSON.stringify(local)}\n` +
        `@@CLOUD\n${JSON.stringify(cloud)}\n@@DBUSJSON {"services":[]}`;
    const result = loadNode('50 Devices model.js').run({ topic: 'read', payload }, { now }).result[0].payload;
    const room = result.temperatureSensors.find(sensor => sensor.key === 'room:Temperature');
    const device = result.devices.find(sensor => sensor.id === 'room');
    assert.equal(room.value, 22.1);
    assert.equal(room.t, tempCloud);
    assert.equal(room.online, true);
    assert.equal(device.battery.text, '5 %');
    assert.equal(device.battery.low, true);
    assert.equal(result.lowBattery.includes(device.name), true);

    const unknown = { devices: { room: { t: now, dps: { 1: 221, 2: 95 }, dpObservedAt: { 2: now } } } };
    const unavailable = loadNode('50 Devices model.js').run({ topic: 'read', payload:
        `@@ROOM_EXCLUSIONS\n${roomPolicy(meta)}\n@@META\n${JSON.stringify(meta)}\n@@CLOUD\n${JSON.stringify(unknown)}\n@@DBUSJSON {"services":[]}`
    }, { now }).result[0].payload.temperatureSensors.find(sensor => sensor.key === 'room:Temperature');
    assert.equal(unavailable.value, null);
    assert.equal(unavailable.t, 0);
    assert.equal(unavailable.online, false);
});

test('Node 50 rejects a cached heat-pump temperature inconsistent with raw DP 1 but accepts zero', () => {
    const now = t;
    const run = temp => loadNode('50 Devices model.js').run({ topic: 'read', payload:
        `@@LAST\n${JSON.stringify({ plate: { role: 'plate', t: now, temp, dps: { 1: 0 } } })}\n@@DBUSJSON {"services":[]}`
    }, { now });
    const rejected = run(1);
    const badPlate = rejected.result[0].payload.devices.find(device => device.id === 'plate');
    assert.equal(badPlate.online, false);
    assert.equal(badPlate.values.some(value => value.k === 'Temperature'), false);
    assert.ok(rejected.warnings.some(warning => /cached heat-pump temperature/.test(warning)));

    const accepted = run(0).result[0].payload.devices.find(device => device.id === 'plate');
    assert.equal(accepted.online, true);
    assert.ok(accepted.values.some(value => value.k === 'Temperature' && value.v === '0 °C'));
});

function roomPolicy(meta = {}) {
    const request = loadNode('50 Devices model.js').run({ topic: 'tick' }, { now: t }).result[1];
    // Unwrap the outer sh -c argument, then execute only its local Node classifier, not the device polling.
    const script = request.payload.slice(1, -1).replaceAll("'\\''", "'");
    const [, classifier, fixedIds] = /node -e '([^']+)' [^\n]+\/sensor-history\.js '([^']+)'/.exec(script);
    return require('node:child_process').execFileSync(process.execPath,
        ['-e', classifier, path.join(__dirname, '..', 'tools', 'sensor-history.js'), fixedIds],
        { encoding: 'utf8', input: typeof meta === 'string' ? meta : JSON.stringify(meta) }).trim();
}

test('Devices reads the room exclusions from the history tool', () => {
    assert.deepEqual(JSON.parse(roomPolicy({ room: {} })), ['hp', 'acc', 'plate']);
    for (const key of ['hp:102', 'acc:Temperature', 'plate:Temperature', 'plate:x']) assert.equal(isRoomSensorKey(key), false, key);
    assert.equal(isRoomSensorKey('air-monitor:Temperature'), true);
});

test('missing or malformed Tuya metadata does not stop independent room history', () => {
    for (const meta of ['', '{"room":']) {
        const policy = roomPolicy(meta);
        assert.deepEqual(JSON.parse(policy), ['hp', 'acc', 'plate']);
        const node = loadNode('50 Devices model.js');
        const { result, warnings } = node.run({ topic: 'read',
            payload: `@@META\n${meta}\n@@ROOM_EXCLUSIONS\n${policy}\n@@DBUSJSON {"services":[]}`
        }, { now: t });
        assert.deepEqual(result[0].payload.temperatureSensors.map(s => s.key), ['air-monitor:Temperature']);
        assert.equal(warnings.some(warning => /invalid Tuya device metadata/.test(warning)), !!meta);
    }
});

test('air-monitor history uses zero when no temperature observation timestamp is present', () => {
    const meta = {};
    const policy = roomPolicy(meta);
    const result = loadNode('50 Devices model.js').run({ topic: 'read', payload:
        `@@ROOM_EXCLUSIONS\n${policy}\n@@META\n{}\n@@DBUSJSON {"services":[]}`
    }, { now: t }).result[0].payload;
    const air = result.temperatureSensors.find(sensor => sensor.key === 'air-monitor:Temperature');
    assert.equal(air.t, 0);
});

test('toilet chart uses actual PIR/clear reports, not battery wakes, other devices or cached state', () => {
    const n = loadNode('38 Build heat pump history.js');
    n.flow.set('bathroomMotion', { id: 'toilet' });
    const reports = [{ t, id: 'toilet', dps: { 101: 'pir' }, source: 'local' },
        { t, id: 'toilet', dps: { 101: 'pir' }, source: 'cloud report' },
        { t: t+1000, id: 'toilet', dps: { 102: 'high' }, source: 'local' },
        { t: t+2000, id: 'other', dps: { 101: 'pir' }, source: 'local' },
        { t: t+3000, id: 'toilet', dps: { 101: 'none' }, source: 'cloud report' }];
    const result = n.run({topic:'day',day,payload:base+'#motion available\n'+reports.map(JSON.stringify).join('\n')+'\nbad JSON'}, {now:t});
    assert.equal(result.result.payload.chart.motion.count,1);
    assert.equal(result.result.payload.chart.motion.events.length,2);
    assert.equal(result.result.payload.chart.motion.errors,1);
    assert.match(result.warnings[0],/invalid sensor reports/);
    const missing = n.run({topic:'day',day,payload:base}, {now:t}).result.payload.chart.motion;
    assert.equal(missing.available,false);
});

test('temperature recorder rejects stale/future values and does not resample a sleeping sensor', () => {
    const n = loadNode('58 Record sensor temperatures.js', undefined, undefined, { fs });
    const sensors = [{key:'room',name:'Room',t,value:21,online:true},
        {key:'stale',t,value:19,online:false},{key:'future',t:t+10000,value:20,online:true}];
    const msg = {payload:{temperatureSensors:sensors,updated:new Date(t).toISOString()}};
    assert.equal(n.run(msg,{now:t}).result[0].length,1);
    assert.equal(n.run(msg,{now:t+1000}).result[0].length,0);
});

test('temperature recorder preserves the format of each day across restarts without losing precision', test => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'temperature-format-'));
    test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const folder = path.join(dir, 'temperatures');
    fs.mkdirSync(folder);
    const old = '2026-11-11';
    const empty = '2026-11-10';
    const legacy = { key: 'room:Temperature', t: t - 86400000, value: 19.125 };
    const line = row => JSON.stringify(row) + '\n';
    const file = date => path.join(folder, date + '.jsonl');
    fs.writeFileSync(file(old), line(legacy));
    fs.writeFileSync(file(empty), '');
    const run = (...samples) => {
        const n = loadNode('58 Record sensor temperatures.js', undefined, undefined, {
            fs: { ...fs, openSync: (name, flags) => fs.openSync(path.join(folder, path.basename(name)), flags) }
        });
        const [writes, catalog] = n.run({
            payload: { temperatureSensors: samples.map(s => ({ ...s, online: true })) }
        }, { now: t + 120000 }).result;
        fs.writeFileSync(path.join(folder, 'catalog.json'), catalog.payload);
        for (const { filename, payload } of writes) fs.appendFileSync(path.join(folder, path.basename(filename)), payload);
    };
    const late = { ...legacy, t: legacy.t + 60000 };
    const fresh = { ...legacy, t, value: 21.123456789 };
    const next = { ...fresh, t: t + 60000, value: -0.125 };
    const first = { ...legacy, t: legacy.t - 86400000 };
    run(late, fresh, first);
    run(next);
    assert.equal(fs.readFileSync(file(empty), 'utf8'), line([first.key, first.t, first.value]));
    assert.equal(fs.readFileSync(file(old), 'utf8'), line(legacy) + line(late));
    const compact = fs.readFileSync(file(day), 'utf8');
    assert.equal(compact, [fresh, next].map(({ key, t, value }) => line([key, t, value])).join(''));
    const result = read(day, dir);
    assert.ok(result.days.includes(old));
    assert.equal(read(old, dir).sensors[0].samples, 2);
    const legacyText = line(fresh) + line(next);
    assert.equal(Buffer.byteLength(legacyText) - Buffer.byteLength(compact), 36);
    fs.writeFileSync(file(day), legacyText);
    assert.deepEqual(result, read(day, dir));
});

test('cloud PIR history can identify the sole known motion sensor before a local wake, without guessing among several', () => {
    const n = loadNode('50 Devices model.js');
    const meta = {toilet:{name:'Toilet PIR',dps:{101:{code:'pir_state'}}}};
    const result = n.run({topic:'read',payload:'@@META\n'+JSON.stringify(meta)+'\n@@DBUSJSON {"services":[]}'},{now:t}).result[0].payload;
    assert.equal(result.motionSensorId,'toilet');
    assert.equal(n.flow.get('motionSensorId'),'toilet');
    meta.other = meta.toilet;
    const ambiguous = n.run({topic:'read',payload:'@@META\n'+JSON.stringify(meta)+'\n@@DBUSJSON {"services":[]}'},{now:t});
    assert.equal(ambiguous.result[0].payload.motionSensorId,'');
    assert.ok(ambiguous.warnings.some(warning => /multiple PIR/.test(warning)));
});

test('Devices catalog and Temperatures chart/table keep room and Air Monitor temperatures only', () => {
    const n = loadNode('50 Devices model.js');
    n.flow.set('heatPump',{hp:{state:'CONNECTED',lastData:t,dps:{101:30,102:36,103:-2,108:47}}});
    const meta = { room: { name: 'Living room', dps: { 1: { code: 'temp_current' } } } };
    const keys = n.run({topic:'read',payload:'@@ROOM_EXCLUSIONS\n'+roomPolicy(meta)+'\n@@META\n'+JSON.stringify(meta)+'\n@@DBUSJSON {"services":[]}'},{now:t}).result[0].payload.temperatureSensors.map(s=>s.key);
    assert.deepEqual(keys, ['room:Temperature', 'air-monitor:Temperature']);
    const allKeys = ['hp:102', 'hp:103', 'acc:Temperature', 'plate:Temperature', ...keys];
    const c = { sensors: allKeys.map(key => ({ key, name: key })) };
    const s = allKeys.map(key => ({ key, name: key, t, value: 20 }));
    const r = build(day,c,s,[],false,[day]);
    assert.deepEqual(r.sensors.map(x=>x.key), keys);
    assert.deepEqual(r.series.map(x=>x.key), keys);
});

test('history keeps empty sensors, averages measured buckets and does not connect long gaps', () => {
    const c = {sensors:[{key:'room',name:'Room',value:21},{key:'empty',name:'Empty',value:null}],motionId:'toilet'};
    const s = [{key:'room',name:'Room',t,value:20},{key:'room',name:'Room',t:t+30000,value:22},
        {key:'room',name:'Room',t:t+3600000,value:23}];
    const r = build(day,c,s,[],false,[day,'2026-11-11']);
    assert.equal(r.series[0].points[0].value,21);
    assert.equal(r.series[0].lines.length,0);
    assert.equal(r.sensors.find(s=>s.key==='empty').samples,0);
    assert.equal(r.motion.available,false);
    assert.throws(()=>validateDay('2026-02-30'));
    assert.throws(()=>validateDay('../secrets'));
});

test('motion history distinguishes unavailable data from a zero-report day', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', '59 Temperatures page.html'), 'utf8');
    const statuses = [...html.matchAll(/<p class="note" ng-if="([^"]+)">(No sensor event archive|Waiting for the local toilet sensor|\{\{s\.motion\.count\}\} motion reports)/g)];
    assert.equal(statuses.length, 3);
    const visible = s => statuses.filter(([, condition]) => new Function('s', `return ${condition}`)(s)).map(([, , label]) => label);
    assert.deepEqual(visible({ motion: {} }), []);
    const day = '2026-11-14';
    assert.deepEqual(visible({ day, motion: { available: false } }), ['No sensor event archive']);
    assert.deepEqual(visible({ day, motion: { available: true, targetKnown: false } }), ['Waiting for the local toilet sensor']);
    assert.deepEqual(visible({ day, motion: { available: true, targetKnown: true, count: 0 } }), ['{{s.motion.count}} motion reports']);
});

test('day navigation ignores delayed or other-client responses for a different day', () => {
    const script = fs.readFileSync(path.join(__dirname,'..','59 Temperatures page.html'),'utf8').match(/<script>([\s\S]*)<\/script>/)[1];
    let watch;
    const scope = {$watch:(_,cb)=>watch=cb,$on:()=>{},send:()=>{}};
    new Function('scope','setTimeout','setInterval','clearTimeout','clearInterval',script)(scope,()=>0,()=>0,()=>{},()=>{});
    scope.loadTemp('2026-11-14');
    watch({topic:'sensorHistory',payload:{day:'2026-11-15'}});
    assert.equal(scope.busy,true);
    assert.equal(scope.s.day,undefined);
    watch({topic:'sensorHistory',payload:{day:'2026-11-14',days:['2026-11-15','2026-11-14']}});
    assert.equal(scope.busy,false);
    assert.equal(scope.selected,'2026-11-14');
    watch({topic:'sensorHistory',payload:{day:'2026-11-15'}});
    assert.equal(scope.selected,'2026-11-14');
    scope.loadTemp('2026-11-13');
    watch({topic:'sensorHistory',payload:{error:'Archive access denied'}});
    assert.equal(scope.busy,false);
    assert.equal(scope.selected,'2026-11-14');
    assert.deepEqual(scope.s.days,['2026-11-15','2026-11-14']);
    assert.equal(scope.s.error,'Archive access denied');
    scope.loadTemp('2026-11-13');
    assert.equal(scope.busy,true);
});

test('corrupt JSONL and invalid typed rows preserve valid history, navigation and visible diagnostics', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),'sensor-history-corrupt-'));
    try {
        fs.mkdirSync(path.join(dir,'temperatures'));
        fs.mkdirSync(path.join(dir,'sensor-events'));
        fs.writeFileSync(path.join(dir,'temperatures','catalog.json'),JSON.stringify({sensors:[{key:'room',name:'Room'}],motionId:'toilet'}));
        const samples = [{key:'room',t,value:21},{key:'room',t:'bad',value:21},null,{key:'room',t,value:'warm'}];
        fs.writeFileSync(path.join(dir,'temperatures',day+'.jsonl'),samples.map(JSON.stringify).join('\n')+'\n{"key":"room","val');
        fs.writeFileSync(path.join(dir,'temperatures','2026-11-11.jsonl'),'');
        const reports = [{t,id:'toilet',dps:{101:'pir'},source:'local'},null,{t:1e20,id:'toilet',dps:{101:'pir'}}];
        fs.writeFileSync(path.join(dir,'sensor-events',day+'.jsonl'),reports.map(JSON.stringify).join('\n')+'\n{"t":');
        const result = read(day,dir);
        assert.equal(result.invalidRows,7);
        assert.equal(result.sensors[0].samples,1);
        assert.equal(result.series[0].points[0].value,21);
        assert.equal(result.motion.count,1);
        assert.deepEqual(result.days,[day,'2026-11-11']);
        const ui = loadNode('57 Sensor history.js').run({topic:'read',payload:JSON.stringify(result)});
        assert.equal(ui.result[0].payload.invalidRows,7);
        assert.match(ui.warnings[0],/skipped 7 invalid archive rows/);
    } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test('sensor history discovers archived air and PIR days and prefers plain files during rotation', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-history-gzip-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const { gzipSync } = require('node:zlib');
    for (const folder of ['air', 'sensor-events', 'temperatures']) fs.mkdirSync(path.join(dir, folder));
    fs.writeFileSync(path.join(dir, 'temperatures', 'catalog.json'), JSON.stringify({ sensors: [], motionId: 'pir' }));
    const csv = path.join(dir, 'air', day + '.csv');
    const report = JSON.stringify({ t: Date.parse(day + 'T12:00:00Z'), id: 'pir', source: 'local', dps: { 101: 'pir' } }) + '\n';
    fs.writeFileSync(path.join(dir, 'sensor-events', day + '.jsonl.gz'), gzipSync(report));
    fs.writeFileSync(csv + '.gz', gzipSync('01:00:00,450,0,0,100,20,48\n'));
    fs.writeFileSync(path.join(dir, 'air', '2026-11-11.csv.gz'), gzipSync(''));
    const archived = read(day, dir);
    assert.equal(archived.motion.count, 1);
    assert.equal(archived.series[0].points[0].value, 20);
    assert.ok(archived.days.includes('2026-11-11'));
    fs.writeFileSync(csv, '01:00:00,450,0,0,100,23,48\n');
    assert.equal(read(day, dir).series[0].points[0].value, 23);
});

test('bad archive times and nonnumeric cells are counted without poisoning later delta samples', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),'sensor-history-cells-'));
    try {
        fs.mkdirSync(path.join(dir,'air'));
        const text = '#hp1 '+day+' 13 cols=t,st,102,104\n0,CCCCCC,30,55\noops,CCCCCC,99,99\n30,,,\n60,,bad,56\n90,,31,\n';
        fs.writeFileSync(path.join(dir,'air',day+'.csv'),'99:00:00,800,1,2,3,22\n13:00:00,800,1,2,3,bad\n13:02:00,800,1,2,3,22\n');
        const result = read(day,dir);
        assert.equal(result.invalidRows,2);
        assert.deepEqual(result.sensors.map(s=>s.key),['air-monitor:Temperature']);
        assert.equal(result.series.find(s=>s.key==='air-monitor:Temperature').points[0].value,22);
        assert.throws(()=>[...decode(text)],/invalid sample time/);
    } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test('recorder and reader count archived temperatures once, including redundant legacy JSONL rows', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),'sensor-history-recording-'));
    try {
        const sensors = [{key:'hp:102',name:'Supply',t,value:30,online:true},
            {key:'air-monitor:Temperature',name:'Air',t,value:22,online:true},
            {key:'room',name:'Room',t,value:21,online:true},
            {key:'acc:Temperature',name:'Accumulator',t,value:43,online:true},
            {key:'plate:Temperature',name:'Plate',t,value:32,online:true}];
        const n = loadNode('58 Record sensor temperatures.js', undefined, undefined, { fs });
        const msg = {payload:{temperatureSensors:sensors,updated:new Date(t).toISOString()}};
        const outputs = n.run(msg,{now:t}).result;
        const row = JSON.parse(outputs[0][0].payload);
        assert.deepEqual(row,['room',t,21]);
        assert.equal(outputs[2].topic,'prune');
        assert.equal(outputs[2].payload,'--prune');
        assert.equal(n.run(msg,{now:t+1000}).result[2],null);
        assert.equal(n.run(msg,{now:t+86400000}).result[2].topic,'prune');
        fs.mkdirSync(path.join(dir,'temperatures'));
        fs.mkdirSync(path.join(dir,'heatpump',day),{recursive:true});
        fs.mkdirSync(path.join(dir,'air'));
        fs.writeFileSync(path.join(dir,'temperatures','catalog.json'),outputs[1].payload);
        fs.writeFileSync(path.join(dir,'temperatures',day+'.jsonl'),outputs[0][0].payload+sensors.filter(s=>s.key!=='room').map(JSON.stringify).join('\n'));
        fs.writeFileSync(path.join(dir,'heatpump',day,'13.csv'),'#hp1 '+day+' 13 cols=t,st,102,atemp,xtemp\n0,CCCCCC,30,43,32\n');
        fs.writeFileSync(path.join(dir,'air',day+'.csv'),'13:00:00,800,1,2,3,22\n');
        const result = read(day,dir);
        assert.equal(result.invalidRows,0);
        assert.deepEqual(result.sensors.map(s=>[s.key,s.samples]),[['air-monitor:Temperature',1],['room',1]], 'room sensors only, each counted once');
        assert.equal(result.series.find(s=>s.key==='room').name,'Room');
    } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test('retention removes only regular dated temperature logs older than 400 days', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),'sensor-history-retention-'));
    try {
        const folder = path.join(dir,'temperatures');
        fs.mkdirSync(folder);
        const boundary = new Date(t-400*86400000).toISOString().slice(0,10);
        const expired = new Date(t-401*86400000).toISOString().slice(0,10);
        for (const file of [expired+'.jsonl',boundary+'.jsonl',day+'.jsonl','catalog.json','notes.jsonl','2025-02-30.jsonl']) {
            fs.writeFileSync(path.join(folder,file),'keep');
        }
        fs.mkdirSync(path.join(folder,'2024-01-01.jsonl'));
        fs.mkdirSync(path.join(dir,'sensor-events'));
        fs.writeFileSync(path.join(dir,'sensor-events',expired+'.jsonl'),'keep');
        assert.equal(prune(dir,t).pruned,1);
        assert.equal(fs.existsSync(path.join(folder,expired+'.jsonl')),false);
        for (const file of [boundary+'.jsonl',day+'.jsonl','catalog.json','notes.jsonl','2025-02-30.jsonl','2024-01-01.jsonl']) {
            assert.equal(fs.existsSync(path.join(folder,file)),true);
        }
        assert.equal(fs.existsSync(path.join(dir,'sensor-events',expired+'.jsonl')),true);
        const failure = loadNode('57 Sensor history.js').run({topic:'prune',payload:'{"error":"Permission denied"}'});
        assert.equal(failure.result,null);
        assert.match(failure.warnings[0],/Permission denied/);
    } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test('motion tooltips use Oslo time in winter, summer and both repeated autumn hours', () => {
    const cases = [[day,[t],['13:00:00']],['2026-07-02',[Date.parse('2026-07-01T22:30:00Z')],['00:30:00']],
        ['2026-10-25',[Date.parse('2026-10-25T00:30:00Z'),Date.parse('2026-10-25T01:30:00Z')],['02:30:00','02:30:00']]];
    for (const [d,times,expected] of cases) {
        const reports = times.map(t=>({t,id:'toilet',dps:{101:'pir'},source:'local'}));
        const result = build(d,{motionId:'toilet'},[],reports,true,[d]);
        assert.deepEqual(result.motion.events.map(e=>e.time),expected);
    }
});

test('default history day follows Oslo midnight even when the Node-RED server clock is UTC', () => {
    const before = process.env.TZ;
    process.env.TZ = 'UTC';
    try {
        const n = loadNode('57 Sensor history.js');
        for (const [now,expected] of [['2026-07-01T22:30:00Z','2026-07-02'],['2026-11-12T23:30:00Z','2026-11-13']]) {
            assert.equal(n.run({topic:'ui',payload:{}},{now}).result[1].day,expected);
            assert.equal(n.run({topic:'ui',payload:{day:'2026-11-11'}},{now}).result[1].day,'2026-11-11');
        }
    } finally {
        if (before === undefined) delete process.env.TZ;
        else process.env.TZ = before;
    }
});

test('temperature history reuses its formatter and still switches day at Oslo midnight', () => {
    const n = loadNode('57 Sensor history.js');
    const read = (now, payload) => n.run({ topic: 'ui', payload }, { now }).result;
    assert.equal(read('2026-07-01T21:59:59Z')[1].day, '2026-07-01');
    const clock = n.context.get('historyDayFormatter');
    assert.ok(clock instanceof Intl.DateTimeFormat);
    assert.equal(read('2026-07-01T22:00:00Z')[1].day, '2026-07-02');
    assert.equal(n.context.get('historyDayFormatter'), clock);
    assert.equal(read('2026-07-01T22:00:00Z', { day: '2026-02-29' })[0].payload.error, 'Invalid calendar day.');
});

test('heat pump archives are not read; the air archive still is', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),'sensor-history-'));
    try {
        fs.mkdirSync(path.join(dir,'heatpump',day),{recursive:true});
        fs.mkdirSync(path.join(dir,'air'));
        fs.writeFileSync(path.join(dir,'heatpump',day,'13.csv'),'#hp1 '+day+' 13 cols=t,st,102,104,atemp\n0,CCCCCC,30,55,42\n30,,,,56,\n');
        fs.writeFileSync(path.join(dir,'air',day+'.csv'),'13:00:00,800,1,2,3,22,40\n');
        const r = read(day,dir);
        assert.deepEqual(r.series.map(s=>s.key),['air-monitor:Temperature']);
        assert.ok(r.series.some(s=>s.key==='air-monitor:Temperature'));
        assert.equal(r.motion.available,false);
    } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test('bootstrap asset preparation is idempotent and refuses unfamiliar code', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),'dashboard-assets-'));
    try {
        fs.mkdirSync(path.join(dir,'dist','js'),{recursive:true});
        fs.writeFileSync(path.join(dir,'package.json'),'{"version":"3.6.6"}');
        const file = path.join(dir,'dist','js','app.min.js');
        fs.writeFileSync(file,dashboardBundle);
        fs.writeFileSync(path.join(dir,'dist','index.html'),dashboardIndex);
        const jobs = prepare(dir);
        assert.equal(jobs.length,3);
        const bundle = jobs[0].data.toString('utf8');
        assert.match(bundle,/waitFor/);
        const modules = [];
        const bootstrap = bundle.match(/angular\.module\("ui",\[[^\]]+\]\)/)[0];
        new Function('angular', bootstrap)({ module: (name, dependencies) => modules.push(...dependencies) });
        assert.ok(modules.includes('ngMaterial'));
        assert.ok(!modules.includes('ngTouch'), 'Material must not receive the conflicting ngTouch services');
        for (const job of jobs) fs.writeFileSync(job.dest,job.data);
        assert.equal(prepare(dir).length,0);
        fs.writeFileSync(file,dashboardBundle + dashboardBundle);
        assert.throws(()=>prepare(dir),/refusing/);
        fs.writeFileSync(file,'unexpected');
        assert.throws(()=>prepare(dir),/refusing/);
    } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test('Material swipe replacement retains touch swipes and permits mouse only in mouse mode', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),'dashboard-swipe-'));
    t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
    fs.mkdirSync(path.join(dir,'dist','js'),{recursive:true});
    fs.writeFileSync(path.join(dir,'package.json'),'{"version":"3.6.6"}');
    fs.writeFileSync(path.join(dir,'dist','js','app.min.js'),dashboardBundle);
    fs.writeFileSync(path.join(dir,'dist','index.html'),dashboardIndex);
    const html = prepare(dir).find(job => job.dest.endsWith('index.html')).data.toString('utf8');
    assert.ok(!html.includes('ng-swipe-'), 'ngTouch directives must be replaced, not left as a broken fallback');
    for (const direction of ['Left', 'Right']) {
        const expression = html.match(new RegExp('md-swipe-' + direction.toLowerCase() + '="([^"]+)"'))[1];
        const run = new Function('main','$event','onSwipe' + direction,'return ' + expression);
        for (const [pointer, source] of [['t',{}], ['p',{pointerType:'touch'}]]) {
            let calls = 0;
            run({allowSwipe:'true'},{pointer:{type:pointer},srcEvent:source},() => calls++);
            assert.equal(calls,1,'touch should invoke the existing controller once');
        }
        for (const [pointer, source] of [['m',{}], ['p',{pointerType:'mouse'}], ['p',{pointerType:4}]]) {
            for (const mode of ['true','menu','mouse']) {
                let calls = 0;
                run({allowSwipe:mode},{pointer:{type:pointer},srcEvent:source},() => calls++);
                assert.equal(calls,mode === 'mouse' ? 1 : 0,mode + ' mouse-swipe behavior');
            }
        }
    }
});

test('standalone Dashboard repair is dry by default, backed up, idempotent and restores partial writes', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),'dashboard-repair-'));
    t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
    const root = path.join(dir,'node_modules','node-red-dashboard');
    const app = path.join(root,'dist','js','app.min.js'), index = path.join(root,'dist','index.html');
    fs.mkdirSync(path.dirname(app),{recursive:true});
    fs.writeFileSync(path.join(root,'package.json'),'{"version":"3.6.6"}');
    fs.writeFileSync(app,dashboardBundle);
    fs.writeFileSync(index,dashboardIndex);
    fs.writeFileSync(path.join(dir,'flows.json'),'untouched flow');
    const dry = repair(root);
    assert.equal(dry.backup,null);
    assert.equal(fs.readFileSync(app,'utf8'),dashboardBundle);
    assert.equal(fs.readFileSync(index,'utf8'),dashboardIndex);
    const rename = fs.renameSync;
    try {
        fs.renameSync = (from,to) => {
            if (to === index) throw new Error('simulated index replacement failure');
            return rename(from,to);
        };
        assert.throws(() => repair(root,true),/prior written assets restored.*simulated index/);
    } finally { fs.renameSync = rename; }
    assert.equal(fs.readFileSync(app,'utf8'),dashboardBundle);
    assert.equal(fs.readFileSync(index,'utf8'),dashboardIndex);
    try {
        fs.renameSync = (from,to) => {
            if (to === index) {
                fs.writeFileSync(app,'external change');
                throw new Error('simulated concurrent replacement');
            }
            return rename(from,to);
        };
        assert.throws(() => repair(root,true),/rollback incomplete\. Backup: .*Concurrent asset change/);
    } finally { fs.renameSync = rename; }
    assert.equal(fs.readFileSync(app,'utf8'),'external change','rollback must preserve a concurrent external write');
    fs.writeFileSync(app,dashboardBundle);
    const applied = repair(root,true);
    const saved = JSON.parse(fs.readFileSync(path.join(applied.backup,'files.json'),'utf8'));
    assert.equal(fs.readFileSync(saved.find(file=>file.dest===app).saved,'utf8'),dashboardBundle);
    assert.equal(fs.readFileSync(saved.find(file=>file.dest===index).saved,'utf8'),dashboardIndex);
    assert.equal(fs.readFileSync(path.join(dir,'flows.json'),'utf8'),'untouched flow');
    assert.equal(prepare(root).length,0);
    assert.deepEqual(repair(root,true),{jobs:[],backup:null});
    fs.writeFileSync(path.join(root,'package.json'),'{"version":"4.0.0"}');
    assert.throws(() => repair(root,true),/only supports version 3\.6\.6/);
});

test('Dashboard repair preserves original bytes in patches, backups and rollback', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),'dashboard-bytes-'));
    t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
    const root = path.join(dir,'node_modules','node-red-dashboard');
    const app = path.join(root,'dist','js','app.min.js'), index = path.join(root,'dist','index.html');
    fs.mkdirSync(path.dirname(app),{recursive:true});
    fs.writeFileSync(path.join(root,'package.json'),'{"version":"3.6.6"}');
    const tail = Buffer.concat([Buffer.from('\n// ' + String.fromCodePoint(0x416,0x1f600)),Buffer.from([0xff,0xfe])]);
    const beforeApp = Buffer.concat([Buffer.from(dashboardBundle),tail]);
    const beforeIndex = Buffer.concat([Buffer.from(dashboardIndex),tail]);
    fs.writeFileSync(app,beforeApp);
    fs.writeFileSync(index,beforeIndex);
    const rename = fs.renameSync;
    try {
        fs.renameSync = (from,to) => {
            if (to === index) throw new Error('simulated byte-exact rollback');
            return rename(from,to);
        };
        assert.throws(() => repair(root,true),/prior written assets restored/);
    } finally { fs.renameSync = rename; }
    assert.ok(fs.readFileSync(app).equals(beforeApp));
    assert.ok(fs.readFileSync(index).equals(beforeIndex));
    const applied = repair(root,true);
    const saved = JSON.parse(fs.readFileSync(path.join(applied.backup,'files.json'),'utf8'));
    for (const [file,original] of [[app,beforeApp],[index,beforeIndex]]) {
        assert.ok(fs.readFileSync(saved.find(entry=>entry.dest===file).saved).equals(original),'backup must be byte-exact');
        assert.ok(fs.readFileSync(file).subarray(-tail.length).equals(tail),'unmodified bytes must survive the patch');
    }
    assert.deepEqual(repair(root,true),{jobs:[],backup:null});
});

test('local code dry-run leaves missing or unfamiliar Dashboard assets alone', async (t) => {
    const http = require('node:http'), crypto = require('node:crypto');
    const { deploy } = require('../tools/gx/deploy-local');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),'gx-local-assets-'));
    t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
    const assets = path.join(dir,'.node-red','node_modules','node-red-dashboard');
    fs.mkdirSync(path.join(assets,'dist','js'),{recursive:true});
    fs.writeFileSync(path.join(assets,'package.json'),'{"version":"3.6.6"}');
    fs.writeFileSync(path.join(assets,'dist','js','app.min.js'),dashboardBundle);
    const index = path.join(assets,'dist','index.html');
    fs.writeFileSync(index,'owner-customized index');
    const original = {rev:'rev-1',flows:[
        {id:'tab',type:'tab',label:'d#187 Test',info:''},
        {id:'base',type:'ui_base',site:{name:'Dashboard'}},
        {id:'page',type:'ui_tab',name:'Page'},
        {id:'dv-fn-01',type:'function',wires:[]}
    ]};
    const originalText = JSON.stringify(original.flows);
    fs.writeFileSync(path.join(dir,'.node-red','flows.json'),originalText);
    let posts = 0;
    const server = http.createServer((req,res) => {
        if (req.method === 'POST') posts++;
        res.setHeader('Content-Type','application/json');
        res.end(JSON.stringify(original));
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    t.after(()=>server.close());
    const files = {};
    for (const [name,data] of [
        ['tools/deploy-version.js',fs.readFileSync(path.join(__dirname,'..','tools','deploy-version.js'))],
        ['tools/gx/live-snapshot.js',Buffer.from('module.exports = {};')],
        ['tools/gx/window.js',Buffer.from('module.exports = {collect: async () => ({}), judge: () => ({safe:true}), format: () => "SAFE"};')],
        ['tools/gx/admin-api.js',fs.readFileSync(path.join(__dirname,'..','tools','gx','admin-api.js'))],
        ['tools/gx/dashboard-assets.js',fs.readFileSync(path.join(__dirname,'..','tools','gx','dashboard-assets.js'))]
    ]) files[name] = {data:data.toString('base64'),hash:crypto.createHash('sha256').update(data).digest('hex')};
    const content = {files,patch:{},newNodes:[],recorder:null,label:'d#187 Test',wire:{id:'dv-fn-01',before:[],value:[]}};
    const plan = path.join(dir,'plan.json');
    fs.writeFileSync(plan,JSON.stringify({expectRev:'rev-1',source:'local:'+crypto.createHash('sha256').update(JSON.stringify(content)).digest('hex'),content}));
    const names = ['VICTRON_HOME','VICTRON_API_PORT','DRY'];
    const previous = names.map(name=>process.env[name]);
    t.after(() => names.forEach((name,i) => {
        if (previous[i] === undefined) delete process.env[name]; else process.env[name] = previous[i];
    }));
    process.env.VICTRON_HOME = dir;
    process.env.VICTRON_API_PORT = String(server.address().port);
    process.env.DRY = '1';
    await deploy(plan);
    assert.equal(fs.readFileSync(index,'utf8'),'owner-customized index');
    fs.unlinkSync(index);
    await deploy(plan);
    assert.ok(!fs.existsSync(index));
    assert.equal(fs.readFileSync(path.join(assets,'dist','js','app.min.js'),'utf8'),dashboardBundle);
    assert.equal(fs.readFileSync(path.join(dir,'.node-red','flows.json'),'utf8'),originalText);
    assert.equal(posts,0);
    assert.ok(!fs.readdirSync(dir).some(name=>name.startsWith('.gx-local-stage.')));
});

test('local source labels preserve the recorded automation commit without pretending to be Git', () => {
    const flows = [{id:'f',type:'tab',label:'d#183 Test',info:''},
        {id:'b',type:'ui_base',site:{name:'Dashboard'}},{id:'p',type:'ui_tab',name:'Temperatures'}];
    const live = stampDeployment(flows,{dashboard:'a'.repeat(40),automations:'a'.repeat(40)});
    const local = stampDeployment(live,{dashboard:'local:'+'b'.repeat(64)},live);
    assert.match(local[0].label,/\[UI local bbbbbbbbbbbb; Auto aaaaaaaaaaaa\]/);
    assert.deepEqual(stampDeployment(local,{dashboard:'local:'+'b'.repeat(64)},local),local);
});
