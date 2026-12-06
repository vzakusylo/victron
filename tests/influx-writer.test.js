const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { loadNode } = require('./harness');
const { parseYaml } = require('../tools/test-gx/run-scenarios');

test('Influx reads Venus system telemetry through independent dropping rate limiters', () => {
    const flows = require('../flows.json');
    const find = id => flows.find(node => node.id === id);
    for (const [id, path] of [
        ['influx-grid-power', '/Ac/Grid/L1/Power'],
        ['influx-battery-soc', '/Dc/Battery/Soc'],
        ['influx-battery-power', '/Dc/Battery/Power']
    ]) {
        const input = find(id);
        assert.equal(input.type, 'victron-input-system');
        assert.equal(input.service, 'com.victronenergy.system/0');
        assert.equal(input.path, path);
        assert.equal(input.pathObj.path, path);
        assert.equal(input.onlyChanges, false);
        assert.deepEqual(input.wires, [[`${id}-rate`]]);
        const limiter = find(`${id}-rate`);
        assert.equal(limiter.type, 'delay');
        assert.deepEqual([limiter.pauseType, limiter.rate, limiter.nbRateUnits, limiter.rateUnits, limiter.drop],
            ['rate', '1', '1', 'second', true]);
        assert.deepEqual(limiter.wires, [['influx-writer']]);
    }
});

const now = Date.parse('2026-12-06T12:00:00Z');
const env = {
    VICTRON_INFLUX_URL: 'http://influx.example.invalid:8086/',
    VICTRON_INFLUX_ORG: 'Fake org',
    VICTRON_INFLUX_BUCKET: 'Fake&bucket',
    VICTRON_INFLUX_TOKEN: 'fixture-token'
};

function fixture(config = env) {
    const node = loadNode('75 Influx writer.js');
    const send = (topic, payload, at = now) => node.run({ topic, payload }, { now: at, env: config });
    const tick = (at = now) => send('influx-tick', null, at);
    const complete = (request, statusCode, at = now) => node.run({
        topic: 'influx-result', influxRequest: request.influxRequest, statusCode
    }, { now: at, env: config });
    return { send, tick, complete };
}

function populate({ send }) {
    send('influx-temperatures', [
        { key: 'air', sensor: 'Room, east=1\\A', value: 21.4, at: now },
        { key: 'outdoor', sensor: 'Outdoor', value: -3, at: now },
        { key: 'boiler', sensor: 'Boiler', value: 46, at: now }
    ]);
    send('Influx grid power', -130);
    send('Influx battery SOC', 60);
    send('Influx battery power', -700);
    send('influx-grid-summary', { reportedAt: now, targets: [40, 500, 12], hourBudget: { usedWh: 215, allowanceWh: 1950 } });
}

test('batches one escaped line-protocol request for all fresh gauges', () => {
    const gx = fixture();
    populate(gx);
    const write = gx.tick().result;
    assert.equal(write.url, 'http://influx.example.invalid:8086/api/v2/write?org=Fake%20org&bucket=Fake%26bucket&precision=s');
    assert.equal(write.headers.Authorization, 'Token fixture-token');
    assert.equal(write.followRedirects, false);
    const ts = now / 1000;
    assert.equal(write.payload, [
        `gx_temperature,sensor=Room\\,\\ east\\=1\\\\A celsius=21.4 ${ts}`,
        `gx_temperature,sensor=Outdoor celsius=-3 ${ts}`,
        `gx_temperature,sensor=Boiler celsius=46 ${ts}`,
        `gx_electrical grid_w=-130,battery_soc=60,battery_w=-700,ess_setpoint_w=500 ${ts}`,
        `gx_hour_budget used_wh=215,allowance_wh=1950 ${ts}`
    ].join('\n'));
});

test('does not write when configuration is incomplete or includes credentials in the URL', () => {
    for (const key of Object.keys(env)) {
        const gx = fixture({ ...env, [key]: '' });
        populate(gx);
        const idle = gx.tick();
        assert.equal(idle.result, null, key);
        assert.equal(idle.status.text, 'not configured', key);
        assert.deepEqual(idle.warnings, []);
    }
    const gx = fixture({ ...env, VICTRON_INFLUX_URL: 'http://fixture-user@influx.example.invalid' });
    populate(gx);
    const invalid = gx.tick();
    assert.equal(invalid.result, null);
    assert.equal(invalid.status.text, 'invalid Influx configuration');
});

test('drops stale, future and non-finite values but keeps a valid zero', () => {
    const gx = fixture();
    gx.send('influx-temperatures', [
        { key: 'air', sensor: 'Room', value: 20, at: now - 900001 },
        { key: 'outdoor', sensor: 'Outdoor', value: NaN, at: now },
        { key: 'boiler', sensor: 'Boiler', value: 44, at: now + 1 }
    ]);
    gx.send('Influx battery SOC', 61, now - 30001);
    gx.send('Influx battery power', 10);
    gx.send('Influx battery power', null);
    gx.send('Influx grid power', 0);
    assert.equal(gx.tick().result.payload, `gx_electrical grid_w=0 ${now / 1000}`);
});

test('allows only one outstanding request, rate-limits success and backs off on failure', () => {
    const gx = fixture();
    populate(gx);
    const first = gx.tick().result;
    assert.equal(gx.tick(now + 10_000).result, null, 'request in progress');
    assert.equal(gx.complete(first, 204, now + 10_001).status.text, 'HTTP 204');
    const second = gx.tick(now + 10_001).result;
    assert.equal(gx.complete(second, 503, now + 10_002).status.text, 'HTTP 503');
    assert.equal(gx.tick(now + 70_001).result, null);
    const retry = gx.tick(now + 70_002).result;
    assert.doesNotMatch(retry.payload, /gx_electrical|gx_hour_budget/, 'no replay of previous batches');
    assert.equal(gx.complete(retry, undefined, now + 70_003).status.text, 'transport error');
    assert.equal(gx.tick(now + 130_002).result, null);
    const afterBackoff = gx.tick(now + 130_003).result;
    gx.complete(afterBackoff, 204, now + 130_004);
    assert.equal(gx.tick(now + 140_002).result, null);
    assert.ok(gx.tick(now + 140_003).result);
});

test('recovers from a lost reply after the watchdog and ignores a late completion', () => {
    const gx = fixture();
    populate(gx);
    const first = gx.tick().result;
    assert.equal(gx.tick(now + 15_000).status, null);
    const lost = gx.tick(now + 15_001);
    assert.equal(lost.result, null);
    assert.equal(lost.status.text, 'no response');
    assert.equal(gx.complete(first, 204, now + 15_002).status, null);
    assert.equal(gx.tick(now + 75_000).result, null);
    assert.ok(gx.tick(now + 75_001).result);
});

test('Grafana compose and provisioned dashboard use only gauges emitted by the writer', () => {
    const dir = path.join(__dirname, '..', 'tools', 'grafana');
    const text = file => fs.readFileSync(path.join(dir, file), 'utf8');
    const compose = parseYaml(text('compose.yaml'));
    const datasource = parseYaml(text('provisioning/datasources/gx.yaml')).datasources[0];
    const dashboard = JSON.parse(text('dashboards/gx.json'));
    assert.deepEqual(Object.keys(compose.services), ['grafana']);
    assert.deepEqual(compose.services.grafana.ports, ['${GRAFANA_BIND:-127.0.0.1}:3001:3000']);
    assert.equal(datasource.jsonData.version, 'Flux');
    assert.equal(datasource.secureJsonData.token, '$INFLUX_READ_TOKEN');
    const gx = fixture();
    populate(gx);
    const seen = new Map();
    for (const line of gx.tick().result.payload.split('\n')) {
        const [head, fields] = line.split(/(?<!\\) /);
        seen.set(head.split(',')[0], new Set(fields.split(',').map(pair => pair.split('=')[0])));
    }
    for (const panel of dashboard.panels) {
        assert.equal(panel.datasource.uid, datasource.uid);
        for (const { query } of panel.targets) {
            assert.match(query, /from\(bucket: v\.defaultBucket\)/);
            const measurement = query.match(/r\._measurement == "([^"]+)"/)[1];
            assert.ok(seen.has(measurement), panel.title);
            for (const [, field] of query.matchAll(/r\._field == "([^"]+)"/g)) {
                assert.ok(seen.get(measurement).has(field), `${panel.title}: ${field}`);
            }
        }
    }
});
