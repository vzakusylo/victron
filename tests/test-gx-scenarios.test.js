'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const {
    ScenarioAssertionError,
    ScenarioFixtureError,
    assertWrites,
    scenarioWrites,
    assertLog,
    assertView,
    createAdmin,
    createApi,
    logSnapshot,
    newLogEvents,
    faketimeRate,
    junitXml,
    loadScenarios,
    main,
    parseDuration,
    parseYaml,
    runScenario: runWithAdmin,
    runScenarios: runAllWithAdmin,
    trivialScenario,
    validateScenario,
    solaxWriteHistorySince,
    solaxEventHistorySince,
    solaxRejectedWritesSince,
    assertSolaxRestartTrace,
    assertNoSolaxStartupOff,
    solaxCursor,
    assertSolaxLeaseRefresh,
    assertSolaxFc06AllowList,
    assertSolaxFc06RestartScope,
    assertSolaxFixtureIsolation,
    localHttpPort,
    solaxHistoryMetrics,
    solaxRunMode2BeforeHold,
    waitForSolaxRestart
} = require('../tools/test-gx/run-scenarios.js');
const { preserveSettings, assertNoTemporaryFlows } = require('../tools/test-gx/scenario-state');
const { loadNode } = require('./harness');
const { GATED_INJECTS, GATE_SUFFIX, TICK_COUNT_KEY } = require('../tools/test-gx/tick-gate');
const isolatedOptions = options => ({ stopNodeRed: async () => {}, testOnlyAllowMockedSolax: true, ...options,
    admin: { verifyDeployed: async () => {}, ...options?.admin } });
const runScenario = (scenario, options) => runWithAdmin(scenario, isolatedOptions(options));
const runScenarios = (scenarios, options) => runAllWithAdmin(scenarios, isolatedOptions(options));
const solaxSnapshot = (overrides = {}) => ({ count: 0, history: [], writeSequence: 0, writeEpoch: 'test', writeHistory: [],
    eventSequence: 0, eventEpoch: 'test', eventHistory: [], rejectedWriteSequence: 0, rejectedWriteEpoch: 'test',
    rejectedWriteHistory: [], systemOn: true, holdOffAfterOn: false, useMode: 0, offline: false, ...overrides });

test('Tuya write assertions isolate Voksen only outside scenarios that cover it', () => {
    const pump = { device: 'pump', operation: 'SET' };
    const voksen = { device: 'voksen', operation: 'SET' };
    const writes = [voksen, pump, { device: 'pump', operation: 'GET' }];
    assert.deepEqual(scenarioWrites(writes, { steps: [{ expect: { writes: [] } }] }), [pump]);
    for (const file of ['rooms.yml', 'voksen-rule.yml']) {
        const scenario = loadScenarios().find(item => item.file === file);
        assert.deepEqual(scenarioWrites(writes, scenario), [voksen, pump]);
    }
});

test('scenario YAML parser handles nested maps, sequences, quoted values and comments', () => {
    const parsed = parseYaml(`
name: "heat pump #1"
faketime: '@2026-11-16 12:00:00'
initial:
  inputs:
    tuya.pump.dps.108: 49
    tuya.valve.dps.1: false
steps:
  - when: 15m
    expect:
      writes:
        - device: pump
          operation: SET
          dps: "133"
          value: 38
          applied: true
`);
    assert.equal(parsed.name, 'heat pump #1');
    assert.equal(parsed.initial.inputs['tuya.pump.dps.108'], 49);
    assert.deepEqual(parsed.steps[0].expect.writes, [{
        device: 'pump', operation: 'SET', dps: '133', value: 38, applied: true
    }]);
});

test('scenario YAML parser rejects duplicate keys, tab indentation and malformed collections', () => {
    assert.throws(() => parseYaml('name: one\nname: two'), /duplicate key/);
    assert.throws(() => parseYaml('name: one\n\tfaketime: now'), /tabs are not supported/);
    assert.throws(() => parseYaml('values: [one, two]'), /inline collections must be JSON/);
    assert.throws(() => parseYaml('name: safe\n__proto__: {"polluted":true}'), /unsafe mapping key __proto__/);
    assert.throws(() => parseYaml('name: safe\nchild:\n  constructor: value'), /unsafe mapping key constructor/);
    assert.equal({}.polluted, undefined);
});

test('faketime and when durations are validated and converted', () => {
    assert.equal(faketimeRate('@2026-11-16 12:00:00 x60'), 60);
    assert.equal(faketimeRate('@2026-11-16 12:00:00'), 1);
    assert.equal(parseDuration('1.5m'), 90000);
    assert.throws(() => faketimeRate('not a clock'), /@YYYY-MM-DD HH:mm:ss/);
    assert.throws(() => parseDuration('next week'), /invalid duration/);
});

test('scenario settings reject unsupported fields and rule modes', () => {
    const scenario = { name: 'settings', faketime: '@2026-11-16 12:00:00', steps: [{ when: '0s' }] };
    assert.throws(() => validateScenario({ ...scenario, settings: { master: true, modes: {}, unsupported: {} } }), /known rule modes/);
    assert.throws(() => validateScenario({ ...scenario, settings: { master: true, modes: { hp_er03_restart: 'invalid' } } }), /known rule modes/);
    assert.throws(() => validateScenario({ ...scenario, settings: { master: true, modes: {}, heatCurve: { p23: 41, p24: 4 } } }), /valid p23 and p24/);
});

test('SolaX restart scenario actions require boolean intent and an observed SolaX result', () => {
    const scenario = { name: 'restart', faketime: '@2026-11-16 12:00:00', steps: [{ when: '1s', solaxRestart: true,
        expect: { solax: [{ path: 'status.restart.status', equals: 'done' }] } }] };
    assert.doesNotThrow(() => validateScenario(scenario));
    assert.throws(() => validateScenario({ ...scenario, steps: [{ ...scenario.steps[0], solaxRestart: 'yes' }] }), /solaxRestart/);
    assert.throws(() => validateScenario({ ...scenario, steps: [{ when: '1s', solaxRestart: true,
        expect: { writes: [] } }] }), /solaxRestart/);
    assert.throws(() => validateScenario({ ...scenario, steps: [{ when: '1s', solaxMode: 'On', expect: { writes: [] } }] }),
        /SolaX actions require a nonempty expect\.solax/);
    assert.throws(() => validateScenario({ ...scenario, steps: [{ when: '1s', solaxFixture: { offline: true },
        expect: { writes: [] } }] }), /SolaX actions require a nonempty expect\.solax/);
    assert.throws(() => validateScenario({ ...scenario, steps: [{ when: '1s', solaxMode: 'Restart',
        expect: { solax: [{ path: 'status.online', equals: true }] } }] }), /solaxMode must be Off, Test, or On/);
});

test('SolaX expectations require exactly one supported comparison', () => {
    const scenario = expect => ({ name: 'SolaX checks', faketime: '@2026-11-16 12:00:00',
        steps: [{ when: '0s', expect: { solax: [expect] } }] });
    assert.doesNotThrow(() => validateScenario(scenario({ path: 'status.targetW', greaterThan: 1 })));
    assert.doesNotThrow(() => validateScenario(scenario({ path: 'writeHistory.0.fc', equals: 6 })));
    for (const item of [
        { path: 'status.targetW', equals: 0, lessThan: 1 },
        { path: 'status.targetW', lessThan: Infinity },
        { path: 'status..targetW', equals: 0 },
        { path: 'status.targetW', greaterThan: 0, unknown: true }
    ]) assert.throws(() => validateScenario(scenario(item)), /expect\.solax/);
    const waiting = { name: 'SolaX wait', faketime: '@2026-11-16 12:00:00', steps: [
        { when: '0s', expect: { solax: [{ path: 'status.restart.status', equals: 'running' }] }, solaxRestart: true },
        { when: '0s', expect: { solax: [{ path: 'status.restart.status', equals: 'done' }] },
            waitForSolaxRestart: { status: 'done', timeout: '30s' } }
    ] };
    assert.doesNotThrow(() => validateScenario(waiting));
    assert.throws(() => validateScenario({ ...waiting, steps: [waiting.steps[0], {
        ...waiting.steps[1], waitForSolaxRestart: { status: 'running', timeout: '30s' }
    }] }), /waitForSolaxRestart/);
});

test('SolaX restart trace requires an exact FC06 sequence and Normal telemetry before control resumes', () => {
    const writes = [
        { at: 0, fc: 16, address: 0x7c, release: true },
        { at: 0.001, fc: 6, address: 0, value: 2014 },
        { at: 0.002, fc: 6, address: 0x1c, value: 0 },
        { at: 10.002, fc: 6, address: 0, value: 2014 },
        { at: 10.002, fc: 6, address: 0x1c, value: 1 },
        { at: 10.003, fc: 16, address: 0x7c, release: false }
    ];
    const events = [
        ...writes.slice(0, 5).map((write, index) => ({ eventSequence: index + 1, kind: 'write', ...write })),
        { eventSequence: 6, kind: 'telemetry', runMode: 2 },
        { eventSequence: 7, kind: 'write', ...writes[5] }
    ];
    assert.doesNotThrow(() => assertSolaxRestartTrace(events, writes));
    assert.equal(solaxRunMode2BeforeHold(events), true);
    assert.throws(() => assertSolaxRestartTrace([...events, { eventSequence: 8, kind: 'write', fc: 6, address: 0x1c, value: 0 }],
        [...writes, { fc: 6, address: 0x1c, value: 0 }]), /Unexpected SolaX FC06 restart trace/);
    const tooShort = writes.map((write, index) => index === 4 ? { ...write, at: 10.001 } : write);
    assert.throws(() => assertSolaxRestartTrace(events, tooShort), /Off for at least 10 seconds/);
    const notReleasedAtOff = [...events.slice(0, 1), { eventSequence: 2, kind: 'write', fc: 16, release: false }, ...events.slice(1)];
    assert.throws(() => assertSolaxRestartTrace(notReleasedAtOff, writes), /release control before Off/);
    const unlockBeforeRelease = [events[1], ...events.slice(2)].map((event, index) => ({
        ...event, eventSequence: index + 1
    }));
    unlockBeforeRelease.splice(1, 0, { ...events[0], eventSequence: 2 });
    assert.throws(() => assertSolaxRestartTrace(unlockBeforeRelease, writes), /release control before Off/);
    assert.equal(solaxRunMode2BeforeHold([...events.filter(event => event.kind !== 'telemetry'),
        { eventSequence: 8, kind: 'telemetry', runMode: 2 }]), false);
});

test('SolaX startup audit rejects accepted and rejected System Off writes', () => {
    const baseline = solaxCursor(solaxSnapshot());
    assert.doesNotThrow(() => assertNoSolaxStartupOff(solaxSnapshot(), baseline));
    assert.throws(() => assertNoSolaxStartupOff(solaxSnapshot({ writeSequence: 1,
        writeHistory: [{ sequence: 1, fc: 6, address: 0x1c, value: 0 }] }), baseline),
    /System Off during Node-RED startup/);
    assert.throws(() => assertNoSolaxStartupOff(solaxSnapshot({ rejectedWriteSequence: 1,
        rejectedWriteHistory: [{ sequence: 1, fc: 6, address: 0x1c, value: 0 }] }), baseline),
    /System Off during Node-RED startup/);
});

test('SolaX resumed control refreshes the bounded lease before it expires', () => {
    assert.doesNotThrow(() => assertSolaxLeaseRefresh([
        { at: 10, fc: 16, address: 0x7c, target: 0, release: false },
        { at: 20, fc: 16, address: 0x7c, target: 0, release: false },
        { at: 21, fc: 16, address: 0x7c, release: true },
        { at: 100, fc: 16, address: 0x7c, target: -500, release: false },
        { at: 110, fc: 16, address: 0x7c, target: -500, release: false }
    ]));
    assert.throws(() => assertSolaxLeaseRefresh([
        { at: 10, fc: 16, address: 0x7c, release: true },
        { at: 20, fc: 16, address: 0x7c, target: -500, release: false },
        { at: 50, fc: 16, address: 0x7c, target: -500, release: false }
    ]), /30-second expiry/);
});

test('SolaX restart page handlers require confirmation and emit the expected dashboard action', () => {
    const templatePath = path.join(__dirname, '..', '78 SolaX inverter page.html');
    const template = fs.readFileSync(templatePath, 'utf8');
    const script = template.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    assert.ok(script, 'SolaX page script is present');
    assert.match(template, /ng-click="solaxRestart\(\)"/);
    assert.match(template, /ng-click="solaxRestartAcknowledge\(\)"/);
    assert.match(template, /ng-disabled="!s\.restartCanStart"/);
    assert.match(template, /ng-disabled="!s\.restartCanAcknowledge"/);
    const sent = [];
    let confirmed = true;
    const scope = { send: message => sent.push(JSON.parse(JSON.stringify(message))), $watch() {} };
    vm.runInNewContext(script, { scope, window: { confirm: () => confirmed }, Intl, Date });

    scope.solaxRestart();
    assert.deepEqual(sent, [{ topic: 'solax-restart-ui', payload: { confirmed: true } }]);
    confirmed = false;
    scope.solaxRestart();
    scope.solaxRestartAcknowledge();
    assert.equal(sent.length, 1);
    confirmed = true;
    scope.solaxRestartAcknowledge();
    assert.deepEqual(sent.at(-1), { topic: 'solax-restart-ack-ui', payload: { confirmed: true } });
});

test('SolaX fixture isolation checks the selected internal Compose project and emulator identity', async t => {
    const previousOverride = process.env.TEST_GX_COMPOSE_OVERRIDE;
    const previousProject = process.env.TEST_GX_COMPOSE_PROJECT;
    process.env.TEST_GX_COMPOSE_OVERRIDE = 'docker-compose.fixture.yml';
    process.env.TEST_GX_COMPOSE_PROJECT = 'fixture-project';
    t.after(() => {
        if (previousOverride === undefined) delete process.env.TEST_GX_COMPOSE_OVERRIDE;
        else process.env.TEST_GX_COMPOSE_OVERRIDE = previousOverride;
        if (previousProject === undefined) delete process.env.TEST_GX_COMPOSE_PROJECT;
        else process.env.TEST_GX_COMPOSE_PROJECT = previousProject;
    });
    const config = {
        networks: { default: { internal: true }, 'fixture-ingress': {} },
        services: {
            nodered: { networks: { default: {} }, ports: [], environment: {
                VICTRON_SOLAX_HOST: 'venus', NODE_RED_DBUS_ADDRESS: 'venus:3000'
            } },
            venus: { networks: { default: {} }, ports: [] },
            'fixture-gateway': { networks: { default: {}, 'fixture-ingress': {} } }
        }
    };
    const liveContainers = project => [
        { Project: project, Service: 'nodered', State: 'running', Networks: `${project}_default`,
            Publishers: [{ TargetPort: 1880, PublishedPort: 0, URL: '', Protocol: 'tcp' }] },
        { Project: project, Service: 'venus', State: 'running', Networks: `${project}_default`,
            Publishers: [{ TargetPort: 502, PublishedPort: 0, URL: '', Protocol: 'tcp' }] },
        { Project: project, Service: 'fixture-gateway', State: 'running',
            Networks: `${project}_default,${project}_fixture-ingress`, Publishers: [
                { TargetPort: 1881, PublishedPort: 1881, URL: '127.0.0.1', Protocol: 'tcp' },
                { TargetPort: 8081, PublishedPort: 8081, URL: '127.0.0.1', Protocol: 'tcp' }
            ] }
    ];
    const makeOptions = (composeConfig = config, identity = { kind: 'test-gx-solax-emulator', version: 1 }, liveOverride) => {
        const calls = [];
        const compose = (args, { project }) => {
            calls.push([args, project]);
            if (args[0] === 'config') return JSON.stringify(composeConfig);
            if (args[0] === 'ps') return JSON.stringify(liveOverride || liveContainers(project));
            return '';
        };
        return { calls, compose, api: { getIdentity: async () => identity } };
    };
    const valid = makeOptions();
    await assertSolaxFixtureIsolation({ ...valid, baseUrl: 'http://127.0.0.1:8081', adminUrl: 'http://127.0.0.1:1881' });
    assert.equal(valid.calls[0][1], 'fixture-project');

    const exposed = makeOptions({ ...config, services: { ...config.services,
        nodered: { ...config.services.nodered, networks: { default: {}, external: {} } } } });
    await assert.rejects(assertSolaxFixtureIsolation({ ...exposed, baseUrl: 'http://127.0.0.1:8081',
        adminUrl: 'http://127.0.0.1:1881' }), /not the isolated synthetic Test GX fixture/);
    assert.equal(exposed.calls.length, 1);

    const wrongIdentity = makeOptions(config, { kind: 'other-emulator', version: 1 });
    await assert.rejects(assertSolaxFixtureIsolation({ ...wrongIdentity, baseUrl: 'http://127.0.0.1:8081',
        adminUrl: 'http://127.0.0.1:1881' }), /did not identify the synthetic SolaX emulator/);

    const publishedNodeRedPort = liveContainers('fixture-project');
    publishedNodeRedPort[0].Publishers.push({ TargetPort: 1880, PublishedPort: 1881, URL: '127.0.0.1', Protocol: 'tcp' });
    const leakedPort = makeOptions(config, undefined, publishedNodeRedPort);
    await assert.rejects(assertSolaxFixtureIsolation({ ...leakedPort, baseUrl: 'http://127.0.0.1:8081',
        adminUrl: 'http://127.0.0.1:1881' }), /Only the selected fixture gateway may publish Test GX ports/);

    const wrongProject = makeOptions(config, undefined, [
        { Project: 'other-project', Service: 'nodered', State: 'running', Networks: 'fixture-project_default' },
        { Project: 'other-project', Service: 'venus', State: 'running', Networks: 'fixture-project_default' },
        { Project: 'other-project', Service: 'fixture-gateway', State: 'running',
            Networks: 'fixture-project_default,fixture-project_fixture-ingress', Publishers: [] }
    ]);
    await assert.rejects(assertSolaxFixtureIsolation({ ...wrongProject, project: 'fixture-project',
        baseUrl: 'http://127.0.0.1:8081', adminUrl: 'http://127.0.0.1:1881' }), /must all be running/);
});

test('SolaX fixture endpoints require IPv4 loopback and reject redirects', async () => {
    assert.equal(localHttpPort('http://127.0.0.1:8081', 'Test GX API'), 8081);
    assert.throws(() => localHttpPort('http://[::1]:8081', 'Test GX API'), /HTTP loopback URL/);
    const api = createApi('http://127.0.0.1:8081', async (_url, options) => {
        assert.equal(options.redirect, 'error');
        throw Error('redirect blocked');
    });
    await assert.rejects(api.getIdentity(), /redirect blocked/);
    const admin = createAdmin('http://127.0.0.1:1881', async (_url, options) => {
        assert.equal(options.redirect, 'error');
        throw Error('redirect blocked');
    });
    await assert.rejects(admin.ready(), /redirect blocked/);
});

test('direct SolaX scenario callers cannot bypass fixture isolation with partial clients', async () => {
    const scenario = { name: 'direct partial SolaX clients', faketime: '@2026-11-16 12:00:00',
        steps: [{ when: '0s', settle: '0s', solaxRestart: true,
            expect: { solax: [{ path: 'status.restart.status', equals: 'done' }] } }] };
    let mutations = 0;
    await assert.rejects(runWithAdmin(scenario, {
        waitReady: false,
        setFaketime: async () => { mutations++; },
        api: { getIdentity: async () => ({ kind: 'test-gx-solax-emulator', version: 1 }), post: async () => { mutations++; } },
        admin: { verifyDeployed: async () => {}, solaxRestart: async () => { mutations++; } },
        compose: () => JSON.stringify({})
    }), /isolated synthetic Test GX fixture|fixture Compose override/);
    assert.equal(mutations, 0);
});

test('SolaX history metrics tolerate a single sample and report the last interval', () => {
    assert.deepEqual(solaxHistoryMetrics([{ at: 10, watts: 500 }]), { previousW: undefined, intervalS: undefined });
    assert.deepEqual(solaxHistoryMetrics([{ at: 10, watts: 500 }, { at: 13, watts: 600 }]),
        { previousW: 500, intervalS: 3 });
});

test('SolaX FC06 write auditing applies the allow-list to every scenario', () => {
    assert.doesNotThrow(() => assertSolaxFc06AllowList([
        { fc: 16, address: 0x7c },
        { fc: 6, address: 0, value: 2014 },
        { fc: 6, address: 0x1c, value: 0 },
        { fc: 6, address: 0x1c, value: 1 }
    ]));
    assert.throws(() => assertSolaxFc06AllowList([{ fc: 6, address: 0x1c, value: 2 }]),
        /Unexpected SolaX FC06 writes/);
    assert.doesNotThrow(() => assertSolaxFc06RestartScope([], undefined));
    assert.throws(() => assertSolaxFc06RestartScope([{ sequence: 1, fc: 6, address: 0, value: 2014 }], undefined),
        /outside the requested restart window/);
    assert.doesNotThrow(() => assertSolaxFc06RestartScope([
        { sequence: 11, fc: 6, address: 0, value: 2014 }
    ], 10));
    assert.throws(() => assertSolaxFc06RestartScope([
        { sequence: 10, fc: 6, address: 0, value: 2014 }
    ], 10), /outside the requested restart window/);
});

test('SolaX rejected-write cursor detects policy violations and history truncation', () => {
    const baseline = { rejectedWriteSequence: 5, rejectedWriteEpoch: 'before' };
    const snapshot = { rejectedWriteSequence: 6, rejectedWriteEpoch: 'before',
        rejectedWriteHistory: [{ sequence: 6, fc: 6, address: 0x1c, value: 2 }] };
    assert.deepEqual(solaxRejectedWritesSince(snapshot, baseline, true), snapshot.rejectedWriteHistory);
    assert.throws(() => solaxRejectedWritesSince({ ...snapshot, rejectedWriteHistory: [] }, baseline, true), /incomplete or was trimmed/);
});

test('SolaX restart completion wait polls until the terminal state', async () => {
    const statuses = ['running', 'running', 'done'];
    let waits = 0;
    await waitForSolaxRestart({ readContext: async () => ({ restart: { status: statuses.shift() } }) },
        1000, async () => { waits++; });
    assert.equal(waits, 2);
    let holds = 0;
    await waitForSolaxRestart({ readContext: async () => ({ restart: { status: 'done' } }) }, 1000,
        async () => { waits++; }, async () => ++holds > 1);
    assert.equal(holds, 2);
    await assert.rejects(waitForSolaxRestart({ readContext: async () => ({ restart: { status: 'failed' } }) },
        1000, async () => {}), /reported failure/);
    await assert.rejects(waitForSolaxRestart({ readContext: async () => ({ restart: { status: 'done' } }) },
        10, async () => {}, async () => { await new Promise(resolve => setTimeout(resolve, 20)); return true; }),
    /did not complete within 10 ms/);
});

test('temporary Rooms action flows use the shared cleanup label', async () => {
    const nodes = [{ id: 'rooms-action', type: 'tab', label: 'Temporary Test GX scenario Rooms action' }];
    await assert.rejects(assertNoTemporaryFlows(async (method, route) => {
        assert.equal(method, 'GET');
        assert.equal(route, '/flows');
        return nodes;
    }), /Temporary Test GX flows remain deployed/);
});

test('a cleanup SolaX target integrity failure leaves Node-RED stopped', async () => {
    const calls = [];
    let verifies = 0;
    let injections = 0;
    let cleanupModes = 0;
    const scenario = { name: 'bad recreated SolaX target', faketime: '@2026-11-16 12:00:00',
        steps: [{ when: '0s', settle: '0s', solaxRestart: true,
            expect: { solax: [{ path: 'status.restart.status', equals: 'done' }] } }] };
    await assert.rejects(runScenario(scenario, {
        waitReady: false,
        setFaketime: async value => calls.push(`clock:${value}`),
        stopNodeRed: async () => calls.push('stop'),
        api: { post: async (route, body) => calls.push(`post:${route}:${JSON.stringify(body)}`),
            getSolax: async () => solaxSnapshot(), getWrites: async () => [] },
        admin: {
            verifyDeployed: async () => {
                if (++verifies === 2) throw Error('deployed SolaX target mismatch');
            },
            solaxMode: async () => { cleanupModes++; },
            solaxRestart: async () => { injections++; }
        }
    }), /deployed SolaX target mismatch/);
    assert.equal(injections, 0);
    assert.equal(cleanupModes, 0);
    assert.ok(calls.indexOf('stop') < calls.findIndex(call => call.startsWith('post:/reset:')));
    assert.ok(calls.lastIndexOf('clock:') < calls.findIndex(call => call.startsWith('post:/reset:')));
    assert.equal(calls.filter(call => call.startsWith('clock:')).length, 1);
});

test('SolaX failure cleanup stops the writer before resetting an interrupted Off fixture', async () => {
    const calls = [];
    let fixture = solaxSnapshot();
    const scenario = { name: 'fail immediately after System Off', faketime: '@2026-11-16 12:00:00',
        steps: [{ when: '0s', settle: '0s', solaxRestart: true,
            expect: { solax: [{ path: 'status.restart.status', equals: 'done' }] } }] };
    await assert.rejects(runScenario(scenario, {
        waitReady: false,
        setFaketime: async value => calls.push(`clock:${value}`),
        stopNodeRed: async () => calls.push('stop'),
        api: {
            post: async (route, body) => {
                calls.push(`post:${route}:${JSON.stringify(body)}`);
                if (route === '/reset') fixture = solaxSnapshot();
            },
            getSolax: async () => fixture,
            getWrites: async () => []
        },
        admin: {
            solaxMode: async mode => calls.push(`mode:${mode}`),
            solaxRestart: async () => {
                fixture = solaxSnapshot({
                    count: 1, systemOn: false, holdOffAfterOn: true,
                    writeSequence: 3, writeHistory: [
                        { sequence: 1, fc: 16, address: 0x7c, release: true },
                        { sequence: 2, fc: 6, address: 0, value: 2014 },
                        { sequence: 3, fc: 6, address: 0x1c, value: 0 }
                    ],
                    eventSequence: 3, eventHistory: [
                        { eventSequence: 1, kind: 'write', fc: 16, address: 0x7c, release: true },
                        { eventSequence: 2, kind: 'write', fc: 6, address: 0, value: 2014 },
                        { eventSequence: 3, kind: 'write', fc: 6, address: 0x1c, value: 0 }
                    ]
                });

            },
            readContext: async () => ({ restart: { status: 'running' } })
        }
    }), /status\.restart\.status expected "done", received "running"/);
    const off = calls.findIndex(call => call === 'mode:Off');
    const stop = calls.lastIndexOf('stop');
    const reset = calls.findIndex((call, index) => index > stop && call.startsWith('post:/reset:'));
    const restart = calls.lastIndexOf('clock:');
    assert.ok(off >= 0 && off < stop && stop < reset && reset < restart, calls.join(', '));
    assert.equal(fixture.systemOn, true);
    assert.equal(fixture.holdOffAfterOn, false);
    assert.equal(fixture.rejectedWriteHistory.length, 0);
});

test('failed controller reset verification prevents outer clock cleanup from restarting Node-RED', async () => {
    const calls = [];
    const simple = name => ({ name, faketime: '@2026-11-16 12:00:00',
        steps: [{ when: '0s', settle: '0s', expect: { writes: [] } }] });
    const unsafe = { ...simple('unsafe controller reset'), controller: { protection: {} },
        observe: [{ service: 'settings', path: '/Settings/CGwacs/AcPowerSetPoint' }] };
    const results = await runScenarios([simple('first'), unsafe, simple('must not run')], {
        waitReady: false,
        setFaketime: async value => calls.push(`clock:${value || 'restore'}`),
        stopNodeRed: async () => calls.push('stop'),
        api: {
            post: async (route, body) => calls.push(`post:${route}:${JSON.stringify(body)}`),
            getState: async () => ({ outputs: [] }),
            getWrites: async () => []
        },
        admin: { verifyDeployed: async () => {} }
    });

    assert.deepEqual(results.map(result => result.name), ['first', 'unsafe controller reset']);
    assert.equal(results[1].status, 'fail');
    assert.deepEqual(calls.filter(call => call.startsWith('clock:')), ['clock:@2026-11-16 12:00:00']);
    assert.ok(calls.includes('stop'));
});

test('scenario admin sends a SolaX restart request through the injected clock', async () => {
    let sent;
    const admin = createAdmin('http://127.0.0.1:1881', async (url, options) => {
        sent = { url, options };
        return new Response('');
    });
    await admin.solaxRestart();
    assert.equal(sent.url.pathname, '/inject/solax-clock');
    assert.deepEqual(JSON.parse(sent.options.body), { __user_inject_props__: [
        { p: 'topic', v: 'solax-restart-ui', vt: 'str' },
        { p: 'payload', v: '{"confirmed":true}', vt: 'json' }
    ] });
});

test('DHW scenario controls accept only boolean dashboard actions and finite cooldown seeds', () => {
    const scenario = {
        name: 'DHW controls',
        faketime: '@2026-11-16 20:00:00 x18',
        settings: { master: true, modes: { dhw: 'live' }, dhwLastEnd: 1794853500000 }
    };
    const withAction = (action, settings = scenario.settings) => ({
        ...scenario, settings, steps: [{ when: '16m', heating: action, expect: { writes: [] } }]
    });
    for (const action of ['dhwForceRun', 'dhwShowerForce']) {
        assert.doesNotThrow(() => validateScenario(withAction({ action, on: true })));
        assert.doesNotThrow(() => validateScenario(withAction({ action, on: false })));
        assert.throws(() => validateScenario(withAction({ action, on: 'true' })), /supported heating UI action/);
        assert.throws(() => validateScenario(withAction({ action, on: true, extra: true })), /supported heating UI action/);
    }
    assert.throws(() => validateScenario(withAction({ action: 'dhwForceRun', on: true },
        { ...scenario.settings, dhwLastEnd: Infinity })), /known rule modes/);
});

test('write assertions compare write count, order and requested fields', () => {
    const actual = [{ device: 'pump', operation: 'SET', dps: '133', value: 38, applied: true, ts: 1 }];
    assert.doesNotThrow(() => assertWrites(actual, [{ device: 'pump', dps: '133', value: 38 }], 'curve', 1));
    assert.throws(() => assertWrites([], [{ dps: '133' }], 'curve', 1), ScenarioAssertionError);
    assert.throws(() => assertWrites(actual, [{ dps: '134' }], 'curve', 1), /dps expected/);
    assert.throws(() => assertWrites([...actual, ...actual], [{ dps: '133' }], 'curve', 1), /expected 1 writes, received 2/);
});

test('SolaX history cursors reject resets, backwards sequences and truncated required records', () => {
    const baseline = { writeSequence: 10, writeEpoch: 'before' };
    assert.deepEqual(solaxWriteHistorySince({ writeSequence: 12, writeEpoch: 'before', writeHistory: [
        { sequence: 11 }, { sequence: 12 }
    ] }, baseline, true), [{ sequence: 11 }, { sequence: 12 }]);
    assert.throws(() => solaxWriteHistorySince({ writeSequence: 12, writeEpoch: 'after', writeHistory: [] }, baseline, true),
        error => error instanceof ScenarioFixtureError && /history was reset/.test(error.message));
    assert.throws(() => solaxWriteHistorySince({ writeSequence: 9, writeEpoch: 'before', writeHistory: [] }, baseline, false),
        /moved backwards/);
    assert.throws(() => solaxWriteHistorySince({ writeSequence: 12, writeEpoch: 'before', writeHistory: [
        { sequence: 12 }
    ] }, baseline, true), error => error instanceof ScenarioFixtureError && /incomplete or was trimmed/.test(error.message));
});

test('an expected_fail scenario cannot hide a truncated SolaX fixture trace', async () => {
    let reads = 0;
    const scenario = { name: 'fixture trace integrity', faketime: '@2026-11-16 12:00:00',
        expected_fail: 'BUG-SolaX-example', steps: [{ when: '0s', settle: '0s',
            expect: { solax: [{ path: 'status.online', equals: true }] } }] };
    const results = await runScenarios([scenario], {
        waitReady: false,
        setFaketime: async () => {},
        restoreFaketime: false,
        api: {
            post: async () => {}, getWrites: async () => [],
            getSolax: async () => ++reads <= 3 ? solaxSnapshot() : solaxSnapshot({
                writeSequence: 2, writeHistory: [{ sequence: 2 }]
            })
        },
        admin: { verifyDeployed: async () => {}, solaxMode: async () => {} }
    });
    assert.equal(results[0].status, 'fail');
    assert.match(results[0].message, /SolaX write history is incomplete or was trimmed/);
});

test('scenario settings preservation refuses an absent context after bootstrap and removes its helper flow', async () => {
    const calls = [];
    let active = false;
    const request = async (method, route) => {
        calls.push({ method, route });
        if (method === 'GET' && route === '/flows') return active
            ? [{ type: 'tab', label: 'Temporary Test GX scenario state backup', id: 'temporary' }] : [];
        if (method === 'POST' && route === '/flow') { active = true; return { id: 'temporary' }; }
        if (method === 'GET' && route === '/flow/temporary') {
            return { nodes: [{ id: 'restore', name: 'Restore scenario heat pump settings' }] };
        }
        if (method === 'GET' && route === '/context/node/hpa-fn-01/settings') {
            return { format: 'undefined', msg: '(undefined)' };
        }
        if (method === 'DELETE' && route === '/flow/temporary') { active = false; return {}; }
        throw Error(`Unexpected request ${method} ${route}`);
    };
    await assert.rejects(preserveSettings(request, async () => {}), /absent heat-pump settings context/);
    assert.equal(calls.some(call => call.method === 'POST' && call.route === '/flow'), true);
    assert.equal(calls.some(call => call.method === 'DELETE' && call.route === '/flow/temporary'), true);
    assert.equal(active, false);
});

test('log and view assertions count new log events and read dotted view paths', () => {
    const old = { t: 1, text: 'step up blocked: current 9.5 A' };
    const seen = logSnapshot([old]);
    const log = [{ t: 3, text: 'not following the curve for 10 min' }, { t: 2, text: 'step up blocked: current 9.5 A' }, old];
    const fresh = newLogEvents(log, seen);
    assert.deepEqual(fresh.map(event => event.t), [3, 2]);
    assert.doesNotThrow(() => assertLog(fresh, [{ contains: 'not following the curve' }, { contains: 'step up blocked', count: 1 }, { contains: 'missing', count: 0 }], 'log', 1));
    assert.throws(() => assertLog(fresh, [{ contains: 'not following the curve', count: 2 }], 'log', 1), /expected 2 new log events/);
    const view = { status: { text: 'Heating — NOT following the curve since 20:30' }, heat: { offCurve: { warned: true, today: 1 } } };
    assert.doesNotThrow(() => assertView(view, [{ path: 'status.text', contains: 'NOT following' }, { path: 'heat.offCurve.today', equals: 1 }], 'view', 1));
    assert.throws(() => assertView(view, [{ path: 'heat.offCurve.today', equals: 0 }], 'view', 1), /view heat\.offCurve\.today expected 0, received 1/);
    assert.throws(() => assertView(view, [{ path: 'heat.nothing.here', equals: true }], 'view', 1), /received undefined/);
    assert.doesNotThrow(() => assertView(view, [{ path: 'heat.offCurve.today', greaterThan: 0 }], 'view', 1));
    assert.throws(() => assertView(view, [{ path: 'heat.offCurve.today', greaterThan: 1 }], 'view', 1), /a number above 1, received 1/);
});

test('log and view expectations are validated', () => {
    const base = { name: 'x', faketime: '@2026-11-16 12:00:00' };
    const step = expect => ({ ...base, steps: [{ when: '0s', expect: { writes: [], ...expect } }] });
    assert.doesNotThrow(() => validateScenario(step({ log: [{ contains: 'a', count: 0 }], view: [{ path: 'a.b', equals: 1 }] })));
    assert.throws(() => validateScenario(step({ log: [{ count: 1 }] })), /expect\.log/);
    assert.throws(() => validateScenario(step({ log: [{ contains: 'a', count: -1 }] })), /expect\.log/);
    assert.throws(() => validateScenario(step({ view: [{ path: 'a' }] })), /expect\.view/);
    assert.throws(() => validateScenario(step({ view: [{ path: 'a', equals: 1, contains: 'x' }] })), /expect\.view/);
});

test('greaterThan is a finite, standalone grid comparison', () => {
    const scenario = expect => ({
        name: 'grid range', faketime: '@2026-10-25 02:00:00',
        controller: { protection: {} },
        observe: [{ service: 'settings', path: '/Settings/CGwacs/AcPowerSetPoint' }],
        steps: [{ when: '0s', expect: { writes: [], ...expect } }]
    });
    const lower = { path: 'tariffDay.gridWh', greaterThan: 5 };
    assert.doesNotThrow(() => validateScenario(scenario({ grid: [lower] })));
    for (const key of ['view', 'bms']) {
        assert.throws(() => validateScenario(scenario({ [key]: [lower] })), new RegExp(`expect\\.${key}`));
    }
    for (const item of [{ ...lower, greaterThan: '5' }, { ...lower, greaterThan: Infinity }, { ...lower, lessThan: 10 }]) {
        assert.throws(() => validateScenario(scenario({ grid: [item] })), /expect\.grid/);
    }
});

test('a step reads only the log events that appeared since the previous step', async () => {
    const logs = [[{ t: 1, text: 'old' }], [{ t: 2, text: 'warning' }, { t: 1, text: 'old' }], [{ t: 2, text: 'warning' }, { t: 1, text: 'old' }]];
    const reads = [];
    const scenario = {
        name: 'log steps', faketime: '@2026-11-16 12:00:00',
        steps: [
            { when: '0s', settle: '0s', expect: { writes: [], log: [{ contains: 'warning', count: 1 }], view: [{ path: 'a', equals: 5 }] } },
            { when: '0s', settle: '0s', expect: { writes: [], log: [{ contains: 'warning', count: 0 }] } }
        ]
    };
    await runScenario(scenario, {
        api: { post: async () => {}, getWrites: async () => [] },
        waitReady: false, setFaketime: async () => {}, wait: async () => {},
        admin: {
            readContext: async (scope, id, key) => {
                reads.push(`${scope}/${key}`);
                return key === 'log' ? logs[Math.min(reads.filter(r => r === 'node/log').length - 1, 2)] : { a: 5 };
            }
        }
    });
    assert.deepEqual(reads, ['node/log', 'node/log', 'flow/dhwView', 'node/log']);
});

test('full Er03 scenario rejects every missing or reordered command', () => {
    const scenario = loadScenarios().find(s => s.name === 'Er03 full restart sequence');
    assert.ok(scenario);
    assert.equal(faketimeRate(scenario.faketime), 1);
    const writes = scenario.steps.flatMap(step => step.expect.writes);
    assert.deepEqual(writes.map(({ device, dps, value }) => [device, dps, value]), [
        ['valve', '1', false], ['valve', '1', false], ['pump', '1', false],
        ['pump', '1', true], ['bypass', '1', false], ['pump', '132', '1']
    ]);
    assert.doesNotThrow(() => assertWrites(writes, writes, scenario.name, 1));
    for (let i = 0; i < writes.length; i++) {
        assert.throws(() => assertWrites(writes.filter((_, n) => n !== i), writes, scenario.name, 1), ScenarioAssertionError);
    }
    const reordered = [...writes];
    [reordered[2], reordered[3]] = [reordered[3], reordered[2]];
    assert.throws(() => assertWrites(reordered, writes, scenario.name, 1), ScenarioAssertionError);
});

test('quiet-period scenarios use the same demand and settings on both sides of the guard', () => {
    const scenarios = loadScenarios();
    const quiet = scenarios.find(s => s.name === 'no heat pump commands during deploy quiet period');
    const after = scenarios.find(s => s.name === 'DHW demand starts after deploy quiet period');
    assert.ok(quiet && after);
    assert.deepEqual(quiet.settings, after.settings);
    assert.deepEqual(quiet.initial, after.initial);
    assert.equal(quiet.faketime.slice(0, 20), after.faketime.slice(0, 20));
    assert.deepEqual(quiet.settings.heatCurve, { p23: 35, p24: 4 });
    assert.equal(quiet.initial.inputs['tuya.pump.dps.132'], '0');
    assert.equal(quiet.initial.inputs['tuya.pump.dps.133'], 0);
    assert.equal(quiet.steps.length, 2);
    assert.equal(quiet.steps[0].when, '0s');
    assert.equal(quiet.steps[0].settle, '380s');
    assert.deepEqual(quiet.steps[0].expect.writes.map(({ device, dps, value }) => [device, dps, value]), [
        ['pump', '132', '1'], ['pump', '134', 4], ['pump', '133', 35]
    ]);
    assert.equal(quiet.steps[1].when, '380s');
    assert.equal(quiet.steps[1].settle, '400s');
    assert.deepEqual(quiet.steps[1].expect.writes, []);
    assert.deepEqual(quiet.steps[1].expect.ticks, GATED_INJECTS.filter(id => id !== 'dv-tick-01' && id !== 'rooms-clock'));
    assert.deepEqual(
        { ...quiet.initial.inputs, ...quiet.steps[1].inputs },
        { ...after.initial.inputs, ...after.steps.at(-1).inputs }
    );
    assert.deepEqual(after.steps.at(-1).inputs, {
        'tuya.pump.dps.103': -2,
        'tuya.pump.dps.108': 25,
        'tuya.pump.dps.115': 0,
        'tuya.pump.dps.116': 0
    });
    assert.deepEqual(after.steps[0].expect.writes, quiet.steps[0].expect.writes);
    assert.equal(after.steps[1].fromDeploy, true);
    assert.equal(after.steps[1].settle, '40s');
    assert.deepEqual(after.steps[1].expect.ticks, ['hpa-tick-01']);
    assert.equal(after.steps.at(-1).fromDeploy, true);
    assert.ok(after.steps.at(-1).expect.writes.some(w => w.device === 'pump' && w.dps === '133' && w.value === 0));
});

test('deploy-relative steps read elapsed fake time from Node-RED, not the host', async () => {
    const deployed = Date.UTC(2026, 10, 16, 19);
    const fakeNow = deployed + 240_000;
    const admin = createAdmin('http://127.0.0.1:1881', async url => {
        assert.equal(url.pathname, '/context/node/hpa-tick-01-tick-gate/testGxDeployedAt');
        return new Response(JSON.stringify({ msg: String(deployed) }), {
            headers: { date: new Date(fakeNow).toUTCString() }
        });
    });
    assert.equal(await admin.deployElapsed(), 240_000);
    const missing = createAdmin('http://127.0.0.1:1881', async () => new Response('{}'));
    await assert.rejects(missing.deployElapsed(), /Missing.*testGxDeployedAt/);
});

test('a quiet step fails when its gate forwards no new tick, even with expected_fail', async () => {
    const scenario = {
        ...trivialScenario(),
        steps: [{ when: '0s', settle: '40s', expect: { writes: [], ticks: ['hpa-tick-01'] } }]
    };
    const options = {
        waitReady: false, setFaketime: async () => {}, wait: async () => {},
        api: { post: async () => {}, getWrites: async () => [] },
        admin: {
            readContext: async (scope, id, key) => {
                assert.deepEqual([scope, id, key], ['node', 'hpa-tick-01' + GATE_SUFFIX, TICK_COUNT_KEY]);
                return 7;
            }
        }
    };
    const [result] = await runScenarios([{ ...scenario, expected_fail: 'example production failure' }], options);
    assert.equal(result.status, 'fail');
    assert.match(result.message, /hpa-tick-01 did not forward a tick/);
    let count = 7;
    await runScenario(scenario, { ...options, admin: { readContext: async () => count++ } });
});

test('a trivial scenario passes, calls the emulator API and produces JUnit XML', async () => {
    const actions = [];
    const api = {
        post: async (route, body) => { actions.push([route, body]); return { ok: true }; },
        getState: async () => ({}),
        getWrites: async () => []
    };
    const results = await runScenarios([trivialScenario()], {
        api,
        waitReady: false,
        setFaketime: async value => actions.push(['faketime', value]),
        restoreFaketime: false
    });
    assert.deepEqual(results.map(r => r.status), ['pass']);
    assert.deepEqual(actions, [
        ['faketime', '@2026-11-16 12:00:00'],
        ['/reset', {}]
    ]);
    const xml = junitXml(results);
    assert.match(xml, /tests="1" failures="0" skipped="0"/);
    assert.match(xml, /name="trivial scenario runner smoke"/);
});

test('runner CLI creates the JUnit output directory for its self-test', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-gx-junit-'));
    const report = path.join(root, 'nested', 'report.xml');
    try {
        const result = spawnSync(process.execPath, [
            path.join(__dirname, '..', 'tools', 'test-gx', 'run-scenarios.js'),
            '--self-test', '--junit', report
        ], { encoding: 'utf8' });
        assert.equal(result.status, 0, result.stderr);
        assert.match(fs.readFileSync(report, 'utf8'), /tests="1" failures="0" skipped="0"/);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('runner CLI defaults to tools/test-gx/out even from another working directory', () => {
    const report = path.join(__dirname, '..', 'tools', 'test-gx', 'out', 'test-gx-scenarios.xml');
    const previous = fs.existsSync(report) ? fs.readFileSync(report) : undefined;
    const hadDirectory = fs.existsSync(path.dirname(report));
    try {
        const result = spawnSync(process.execPath, [
            path.join(__dirname, '..', 'tools', 'test-gx', 'run-scenarios.js'), '--self-test'
        ], { cwd: os.tmpdir(), env: { ...process.env, TEST_GX_JUNIT: '' }, encoding: 'utf8' });
        assert.equal(result.status, 0, result.stderr);
        assert.ok(result.stdout.includes(`JUnit: ${report}`), result.stdout);
        assert.match(fs.readFileSync(report, 'utf8'), /tests="1" failures="0" skipped="0"/);
    } finally {
        if (previous !== undefined) fs.writeFileSync(report, previous);
        else if (fs.existsSync(report)) fs.unlinkSync(report);
        if (!hadDirectory && fs.existsSync(path.dirname(report))) fs.rmdirSync(path.dirname(report));
    }
});

test('scenario actions use the approved emulator input, stale and fail endpoints', async () => {
    const calls = [];
    const scenario = {
        name: 'API actions',
        faketime: '@2026-11-16 12:00:00',
        initial: { inputs: { 'tuya.pump.dps.108': 49 } },
        steps: [{
            when: '0s', settle: '0s',
            inputs: { 'tuya.pump.dps.15': 1 },
            fail: { 'tuya.valve': 'offline' },
            stale: { 'tuya.bypass': 60 },
            expect: { writes: [] }
        }]
    };
    const api = {
        post: async (route, body) => { calls.push([route, body]); return { ok: true }; },
        getState: async () => ({}),
        getWrites: async () => []
    };
    await runScenario(scenario, { api, waitReady: false, setFaketime: async () => {}, wait: async () => {} });
    assert.deepEqual(calls, [
        ['/reset', {}],
        ['/set', { path: 'tuya.pump.dps.108', value: 49 }],
        ['/set', { path: 'tuya.pump.dps.15', value: 1 }],
        ['/fail', { path: 'tuya.valve', mode: 'offline' }],
        ['/stale', { path: 'tuya.bypass', seconds: 60 }]
    ]);
});

test('SolaX assertions read the winning rule from the model decision', async () => {
    const scenario = {
        name: 'SolaX winning rule',
        faketime: '@2026-11-16 12:00:00',
        steps: [{ when: '0s', settle: '0s', expect: {
            solax: [{ path: 'decision.winner', equals: 'tier' }]
        } }]
    };
    const options = winner => ({
        api: { post: async () => {}, getWrites: async () => [], getSolax: async () => solaxSnapshot() },
        waitReady: false, setFaketime: async () => {}, wait: async () => {},
        admin: { solaxMode: async () => {}, readContext: async (scope, id, key) =>
            scope === 'node' && id === 'solax-model' && key === 'solaxRuntime' ? { decision: { winner } } : undefined }
    });
    await runScenario(scenario, options('tier'));
    await assert.rejects(runScenario(scenario, options('charge')), /decision\.winner expected "tier", received "charge"/);
});

test('scenario applies its settings and asserts only new SET commands', async () => {
    const calls = [];
    const scenario = {
        name: 'deterministic settings',
        faketime: '@2026-11-16 12:00:00',
        settings: { master: true, modes: { hp_er03_restart: 'live' } },
        steps: [{ when: '0s', settle: '0s', expect: { writes: [{ device: 'valve', dps: '1', value: false }] } }]
    };
    const api = {
        post: async route => { calls.push(route); },
        getWrites: async () => [
            { service: 'vebus', path: '/Ac/In/1/CurrentLimit', value: 31 },
            { device: 'pump', operation: 'GET' },
            { device: 'valve', operation: 'SET', dps: '1', value: false }
        ]
    };
    await runScenario(scenario, {
        api, waitReady: false, setFaketime: async () => {},
        admin: {
            preserveSettings: async () => ({ restore: async () => {} }),
            loadSettings: async settings => { calls.push(settings); }
        }
    });
    assert.deepEqual(calls, [scenario.settings, '/reset']);
});

test('every step must assert its selected writes, including an explicit empty list', async () => {
    const scenario = {
        name: 'unchecked writes',
        faketime: '@2026-11-16 12:00:00',
        steps: [{ when: '0s', settle: '0s' }]
    };
    assert.throws(() => validateScenario(scenario), /requires an expect\.writes sequence/);
    scenario.steps[0].expect = { writes: [] };
    await assert.rejects(runScenario(scenario, {
        api: {
            post: async () => {},
            getWrites: async () => [{ operation: 'SET', device: 'valve' }]
        },
        waitReady: false,
        setFaketime: async () => {}
    }), /expected 0 writes, received 1/);
});

test('settle duration uses the scenario faketime rate', async () => {
    const waits = [];
    await runScenario({
        name: 'accelerated settle',
        faketime: '@2026-11-16 12:00:00 x60',
        steps: [{ when: '0s', settle: '30s', expect: { writes: [] } }]
    }, {
        api: { post: async () => {}, getWrites: async () => [] },
        waitReady: false,
        setFaketime: async () => {},
        wait: async ms => waits.push(ms)
    });
    assert.deepEqual(waits, [500]);
});

test('charging scenarios assert selected D-Bus writes rather than unrelated traffic', async () => {
    const selector = { service: 'settings', path: '/Settings/SystemSetup/MaxChargeCurrent' };
    const scenario = {
        name: 'charging output',
        faketime: '@2026-11-16 12:00:00',
        observe: [selector],
        steps: [{ when: '0s', settle: '0s', expect: { writes: [{ ...selector, value: 25 }] } }]
    };
    let records = [
        { service: 'settings', path: '/Settings/CGwacs/AcPowerSetPoint', value: 4950 },
        { ...selector, value: 25 },
        { device: 'pump', operation: 'SET', dps: '133', value: 0 }
    ];
    const options = {
        api: { post: async () => {}, getWrites: async () => records },
        waitReady: false,
        setFaketime: async () => {}
    };
    await runScenario(scenario, options);
    records = [...records, { ...selector, value: 0 }];
    await assert.rejects(runScenario(scenario, options), /expected 1 writes, received 2/);
    assert.throws(() => validateScenario({ ...scenario, observe: [{}] }), /service and path selectors/);
});

test('a D-Bus response is timed from the pre-step emulator snapshot, not the fake clock', async () => {
    const selector = { service: 'settings', path: '/Settings/CGwacs/AcPowerSetPoint' };
    const scenario = {
        name: 'timed grid step',
        faketime: '@2026-11-16 13:00:00 x2',
        observe: [selector],
        steps: [
            { when: '0s', settle: '0s', expect: { outputs: [{ ...selector, value: 1000 }] } },
            { when: '0s', settle: '0s', inputs: { grid_w: 3000 }, expect: {
                if_changed: true, maxWriteDelay: '23s', writes: [{ ...selector, value: 1100 }]
            } }
        ]
    };
    async function run(delay) {
        let changed = false;
        const timings = [];
        await runScenario(scenario, {
            api: {
                post: async route => { if (route === '/set') changed = true; },
                getState: async () => ({ now: 100, outputs: [{ ...selector, value: changed ? 1100 : 1000 }] }),
                getWrites: async () => [{ ...selector, value: 1000, ts: 99 },
                    ...(changed ? [{ ...selector, value: 1100, ts: 100 + delay }] : [])]
            },
            onTiming: timing => timings.push(timing),
            waitReady: false,
            setFaketime: async () => {}
        });
        return timings;
    }
    assert.match((await run(20))[0], /after 20\.00 real s/);
    await assert.rejects(run(24), /expected a new write within 23 s/);
    await assert.rejects(run(-1), /expected a new write within 23 s/);
});

test('scenario waits for Node-RED readiness before applying test settings', async () => {
    const calls = [];
    const scenario = {
        name: 'startup settings order',
        faketime: '@2026-11-16 12:00:00',
        settings: { master: true, modes: { dhw: 'live' } },
        steps: [{ when: '0s', settle: '0s', expect: { writes: [] } }]
    };
    await runScenario(scenario, {
        api: {
            getState: async () => { calls.push('emulator-ready'); },
            post: async route => { calls.push(route); },
            getWrites: async () => []
        },
        waitReady: true,
        setFaketime: async () => {},
        wait: async ms => calls.push(`wait:${ms}`),
        admin: {
            ready: async () => { calls.push('node-red-ready'); },
            preserveSettings: async () => ({ restore: async () => {} }),
            loadSettings: async () => { calls.push('apply-settings'); }
        }
    });
    assert.ok(calls.indexOf('node-red-ready') < calls.indexOf('apply-settings'));
});

test('settings use temporary inject nodes and remove the temporary flow', async () => {
    const calls = [];
    const waits = [];
    const fetch = async (url, options) => {
        const route = url.pathname;
        const body = options.body && JSON.parse(options.body);
        calls.push({ method: options.method, route, body });
        const text = route === '/flow' ? JSON.stringify({ id: 'temporary-flow' })
            : options.method === 'GET' ? JSON.stringify({ nodes: [{ id: 'inject-id', type: 'inject', name: 'Load scenario settings' }] })
            : options.method === 'POST' ? 'OK' : '';
        return { ok: true, text: async () => text };
    };
    const admin = createAdmin('http://127.0.0.1:1881', fetch, async ms => { waits.push(ms); calls.push({ wait: ms }); });
    await admin.loadSettings({ master: true, modes: { hp_er03_restart: 'live' }, heatCurve: { p23: 35, p24: 4 } });
    assert.deepEqual(calls[0].body.nodes[0].wires, [['hpa-fn-01']]);
    const load = calls.find(call => call.route === '/inject/inject-id' && call.body.__user_inject_props__[1].v === 'load');
    assert.equal(load.body.__user_inject_props__[0].vt, 'str');
    const node = loadNode('40 Heat pump automations.js');
    node.run({ topic: 'load', payload: load.body.__user_inject_props__[0].v });
    assert.deepEqual(node.context.get('settings').heatCurve, { p23: 35, p24: 4 });
    const actions = calls.filter(call => call.route === '/inject/inject-id')
        .map(call => ({
            topic: call.body.__user_inject_props__[1].v,
            payload: JSON.parse(call.body.__user_inject_props__[0].v)
        }));
    assert.deepEqual(actions, [
        { topic: 'load', payload: { master: false, heatCurve: { p23: 35, p24: 4 } } },
        { topic: 'ui', payload: { action: 'master', on: false } },
        { topic: 'ui', payload: { action: 'modeAll', mode: 'off' } },
        { topic: 'ui', payload: { action: 'mode', id: 'dhw', mode: 'off' } },
        { topic: 'ui', payload: { action: 'mode', id: 'heat', mode: 'off' } },
        { topic: 'ui', payload: { action: 'mode', id: 'hp_er03_restart', mode: 'live' } },
        { topic: 'ui', payload: { action: 'master', on: true } }
    ]);
    assert.ok(calls.some(call => call.method === 'DELETE' && call.route === '/flow/temporary-flow'));
    assert.deepEqual(waits, [6000, 200, 200, 200, 200, 200, 200, 200, 6000]);
    assert.ok(calls.findIndex(call => call.wait === 6000) < calls.findIndex(call => call.route === '/inject/inject-id'));
});

test('settings remove the temporary flow if the inject node is absent', async () => {
    const calls = [];
    const fetch = async (url, options) => {
        calls.push([options.method, url.pathname]);
        const text = url.pathname === '/flow' ? '{"id":"temporary-flow"}'
            : options.method === 'GET' ? '{"nodes":[]}' : '';
        return { ok: true, text: async () => text };
    };
    const admin = createAdmin('http://127.0.0.1:1881', fetch, async () => {});
    await assert.rejects(admin.loadSettings({ master: true, modes: {} }), /did not deploy/);
    assert.deepEqual(calls.at(-1), ['DELETE', '/flow/temporary-flow']);
});

test('heating steps reuse the settings inject and remove it during cleanup', async () => {
    const calls = [];
    const fetch = async (url, options) => {
        calls.push([options.method, url.pathname, options.body && JSON.parse(options.body)]);
        const text = url.pathname === '/flow' ? '{"id":"temporary-flow"}'
            : options.method === 'GET' ? '{"nodes":[{"id":"inject-id","type":"inject","name":"Load scenario settings"}]}' : '';
        return { ok: true, text: async () => text };
    };
    const admin = createAdmin('http://127.0.0.1:1881', fetch, async () => {});
    const heating = await admin.loadSettings({ master: true, modes: {} }, true);
    const action = { action: 'heatWarm', on: true, deltaC: 2, hours: 1 };
    assert.ok(calls.every(([method]) => method !== 'DELETE'));
    await heating.apply(action);
    assert.deepEqual(calls.at(-1), ['POST', '/inject/inject-id', { __user_inject_props__: [
        { p: 'payload', v: JSON.stringify(action), vt: 'json' },
        { p: 'topic', v: 'ui', vt: 'str' }
    ] }]);
    await heating.restore();
    assert.deepEqual(calls.at(-1).slice(0, 2), ['DELETE', '/flow/temporary-flow']);
});

test('expected_fail scenarios are distinguished from failures and unexpected passes', async () => {
    const failing = {
        name: 'known mismatch',
        faketime: '@2026-11-16 12:00:00',
        expected_fail: 'BUG-heatpump-1',
        steps: [{ when: '0s', settle: '0s', expect: { writes: [{ dps: '133' }] } }]
    };
    const api = {
        post: async () => ({ ok: true }),
        getState: async () => ({}),
        getWrites: async () => []
    };
    const results = await runScenarios([failing, { ...failing, name: 'unexpected pass', steps: [{ when: '0s', settle: '0s', expect: { writes: [] } }] }], {
        api,
        waitReady: false,
        setFaketime: async () => {},
        restoreFaketime: false
    });
    assert.deepEqual(results.map(r => r.status), ['expected_fail', 'fail']);
    const xml = junitXml(results);
    assert.match(xml, /expected_fail: BUG-heatpump-1/);
    assert.match(xml, /name="unexpected pass" time="[\d.]+"><failure/);
});

test('an expected failure at a specified step does not mask a broken positive control', async () => {
    const pass = { when: '0s', settle: '0s', expect: { writes: [] } };
    const fail = { ...pass, expect: { writes: [{ dps: '133' }] } };
    const scenario = {
        name: 'stale sensor', faketime: '@2026-11-16 13:00:00',
        expected_fail: 'G2 safe mode', expected_fail_step: 2, steps: [pass, fail]
    };
    const results = await runScenarios([scenario, { ...scenario, name: 'broken setup', steps: [fail, fail] }], {
        api: { post: async () => {}, getWrites: async () => [] },
        waitReady: false,
        setFaketime: async () => {},
        restoreFaketime: false
    });
    assert.deepEqual(results.map(r => r.status), ['expected_fail', 'fail']);
    assert.throws(() => validateScenario({ ...scenario, expected_fail_step: 3 }), /expected_fail_step/);
});

test('a hung scenario times out on its own and the run continues', async () => {
    const hung = { name: 'hung', faketime: '@2026-11-16 12:00:00', steps: [{ when: '0s', settle: '0s', expect: { writes: [] } }] };
    const api = { post: async () => ({ ok: true }), getState: async () => ({}), getWrites: async () => [] };
    let first = true;
    const results = await runScenarios([hung, { ...hung, name: 'next' }], {
        api,
        waitReady: false,
        setFaketime: async () => { if (first) { first = false; await new Promise(resolve => setTimeout(resolve, 75)); } },
        restoreFaketime: false,
        scenarioTimeoutMs: 50,
        cleanupGraceMs: 1000
    });
    assert.deepEqual(results.map(r => r.status), ['fail', 'pass']);
    assert.match(results[0].message, /timed out after \d+ s/);
});

test('a timed-out scenario is cleaned up before the next one starts', async () => {
    const step = { when: '0s', settle: '0s', expect: { writes: [] } };
    const hung = { name: 'hung', faketime: '@2026-11-16 12:00:00', steps: [step] };
    const events = [];
    let current;
    let verifies = 0;
    const api = {
        post: async (route, body, signal, uncancellableMutation) => {
            if (current === 'hung') {
                assert.equal(signal, undefined);
                assert.equal(uncancellableMutation, true);
                events.push('mutation start');
                await new Promise(resolve => setTimeout(resolve, 250));
                events.push('mutation finish');
            }
            return { ok: true };
        },
        getState: async () => ({}),
        getWrites: async () => []
    };
    const admin = {
        verifyDeployed: async () => {
            if (++verifies % 2 === 1) return;
            await new Promise(resolve => setTimeout(resolve, 30));
            events.push(`cleanup ${current}`);
        }
    };
    const results = await runScenarios([hung, { ...hung, name: 'next' }], {
        api, admin,
        waitReady: false,
        setFaketime: async () => { current = current === undefined ? 'hung' : 'next'; },
        restoreFaketime: false,
        scenarioTimeoutMs: 150
    });
    assert.deepEqual(results.map(r => r.status), ['fail', 'pass']);
    assert.match(results[0].message, /timed out/);
    assert.deepEqual(events, ['mutation start', 'mutation finish', 'cleanup hung', 'cleanup next']);
});

test('a SolaX mutation that outlives cleanup grace settles before Node-RED restarts', async () => {
    const events = [];
    let finishMutation;
    let mutationStarted;
    const started = new Promise(resolve => { mutationStarted = resolve; });
    let finishCleanup;
    const cleanup = new Promise(resolve => { finishCleanup = resolve; });
    const scenario = { name: 'slow SolaX mutation', faketime: '@2026-11-16 12:00:00',
        steps: [{ when: '0s', settle: '0s', solaxMode: 'On',
            expect: { solax: [{ path: 'status.online', equals: true }] } }] };
    const run = runScenarios([scenario], {
        waitReady: false,
        scenarioTimeoutMs: 20,
        cleanupGraceMs: 10,
        setFaketime: async value => {
            events.push(value ? 'clock:set' : 'clock:restore');
            if (!value) finishCleanup();
        },
        stopNodeRed: async () => events.push('stop'),
        api: { post: async () => {}, getSolax: async () => solaxSnapshot(), getWrites: async () => [] },
        admin: {
            verifyDeployed: async () => {},
            solaxMode: async mode => {
                if (mode !== 'On') { events.push('mode:Off'); return; }
                events.push('mutation:start');
                mutationStarted();
                await new Promise(resolve => { finishMutation = resolve; });
                events.push('mutation:finish');
            }
        }
    });
    await started;
    await assert.rejects(run, /cleanup did not finish/);
    assert.equal(events.includes('clock:restore'), false);
    assert.equal(events.filter(event => event === 'stop').length, 1, events.join(', '));

    finishMutation();
    await cleanup;
    assert.ok(events.indexOf('mutation:finish') < events.lastIndexOf('stop'));
    assert.ok(events.lastIndexOf('stop') < events.indexOf('clock:restore'));
});

test('the run stops when the cleanup of a timed-out scenario does not finish', async () => {
    const step = { when: '0s', settle: '0s', expect: { writes: [] } };
    const hung = { name: 'hung', faketime: '@2026-11-16 12:00:00', steps: [step] };
    const started = [];
    let verifies = 0;
    const api = {
        post: async () => { started.push('post'); await new Promise(() => {}); },
        getState: async () => ({}),
        getWrites: async () => []
    };
    const admin = { verifyDeployed: async () => { if (++verifies === 4) await new Promise(() => {}); } };
    const results = [];
    await assert.rejects(runScenarios([hung, { ...hung, name: 'next' }], {
        api, admin,
        waitReady: false,
        setFaketime: async () => {},
        restoreFaketime: false,
        scenarioTimeoutMs: 20,
        cleanupGraceMs: 50,
        onResult: result => results.push(result)
    }), /cleanup did not finish/);
    assert.deepEqual(started, ['post']);
    assert.deepEqual(results.map(r => r.status), ['fail']);
});

test('a run stopped on the cleanup grace timeout still writes JUnit with the earlier results', async () => {
    const step = { when: '0s', settle: '0s', expect: { writes: [] } };
    const base = { faketime: '@2026-11-16 12:00:00', steps: [step] };
    let current;
    const api = {
        post: async () => { if (current === 'hung') await new Promise(() => {}); return { ok: true }; },
        getState: async () => ({}),
        getWrites: async () => []
    };
    let verifies = 0;
    const admin = { verifyDeployed: async () => { if (++verifies === 4) await new Promise(() => {}); } };
    const clocks = [];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-junit-'));
    const junit = path.join(dir, 'out.xml');
    const log = console.log;
    console.log = () => {};
    try {
        await assert.rejects(main(['--junit', junit], {
            scenarios: [{ ...base, name: 'first' }, { ...base, name: 'hung' }, { ...base, name: 'never' }],
            api, admin, waitReady: false,
            setFaketime: async value => {
                clocks.push(value || 'restore');
                if (value) current = current === undefined ? 'first' : 'hung';
            },
            scenarioTimeoutMs: 30, cleanupGraceMs: 50
        }), /cleanup did not finish/);
    } finally {
        console.log = log;
    }
    try {
        const xml = fs.readFileSync(junit, 'utf8');
        assert.match(xml, /tests="2"/);
        assert.match(xml, /name="first"/);
        assert.match(xml, /name="hung"[\s\S]*<failure/);
        assert.doesNotMatch(xml, /name="never"/);
        assert.equal(clocks.includes('restore'), false);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('T1: every loaded scenario knows its file (not enumerable), --file rejects an unknown file', async () => {
    const all = loadScenarios();
    const files = fs.readdirSync(path.join(__dirname, '..', 'tools', 'test-gx', 'scenarios')).filter(f => /\.ya?ml$/.test(f)).sort();
    assert.deepEqual([...new Set(all.map(s => s.file))].sort(), files);
    assert.equal(Object.keys(all[0]).includes('file'), false, 'file is not sent with the scenario');
    await assert.rejects(main(['--file', 'nope.yml']), /--file: no scenario file nope\.yml/);
});

test('duplicate scenario names are rejected when loading', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-dup-'));
    try {
        const body = 'name: same\nfaketime: "@2026-11-16 12:00:00"\nsteps:\n  - when: 0s\n    settle: 0s\n    expect:\n      writes: []\n';
        fs.writeFileSync(path.join(dir, 'a.yml'), body);
        fs.writeFileSync(path.join(dir, 'b.yml'), body);
        assert.throws(() => loadScenarios(dir), /Duplicate scenario name "same" in b\.yml and a\.yml/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('trivial scenario YAML is checked in and matches the runner smoke contract', () => {
    const file = path.join(__dirname, '..', 'tools', 'test-gx', 'scenarios', 'trivial.yml');
    const parsed = parseYaml(fs.readFileSync(file, 'utf8'));
    assert.equal(parsed.name, trivialScenario().name);
    assert.deepEqual(parsed.steps[0].expect.writes, []);
});

test('all checked-in scenarios parse and validate', () => {
    const scenarios = loadScenarios();
    assert.ok(scenarios.length >= 5);
    assert.ok(scenarios.some(s => s.name === 'Er03 first-step positive control after deploy quiet period'));
    assert.ok(scenarios.some(s => s.name === 'Er03 offline pump guard'));
});

test('the heat pump automation function exposes seven outputs with the documented device ports', () => {
    const flows = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'flows.json'), 'utf8'));
    const node = flows.find(n => n.id === 'hpa-fn-01');
    assert.ok(node);
    assert.equal(node.outputs, 7);
    assert.deepEqual(node.wires.map(wire => wire[0]), [
        'hpa-page-01', 'hp-tuya-pump-01', 'hpa-save-file-01', 'hp-tuya-bypass-01',
        'hp-tuya-valve-01', 'hpa-logfile-01', 'hpa-load-file-01'
    ]);
});

test('model, settings-save, log and settings-load outputs use their declared function ports', () => {
    const node = loadNode('40 Heat pump automations.js');
    const now = new Date(2026, 10, 16, 20, 0).getTime();
    const loaded = node.run({ topic: 'load', payload: JSON.stringify({ master: false, modes: {} }) }, { now });
    assert.equal(loaded.result[0].payload.master, false);

    const saved = node.run({ topic: 'ui', payload: { action: 'master', on: true } }, { now });
    assert.equal(saved.result[2].filename, '/data/home/nodered/grid-control-config/heat-pump-automations.json');
    assert.equal(JSON.parse(saved.result[2].payload).master, true);
    assert.ok(saved.sent.some(message => Array.isArray(message) && message[5] && message[5].event.kind === 'setting'));

    node.context.set('needLoad', true);
    const tick = node.run({ topic: 'tick' }, { now });
    assert.ok(tick.sent.some(message => Array.isArray(message) && message[6] && message[6].topic === 'load'));
});

test('heat pump alerts wait 10 minutes before digesting a disconnected device', () => {
    const node = loadNode('47 Heat pump alerts.js');
    const now = new Date(2026, 10, 16, 20, 0).getTime();
    const devices = { payload: { devices: [{ role: 'hp', state: 'DISCONNECTED', stale: false }] } };
    assert.equal(node.run({ topic: 'tick', ...devices }, { now }).result, null);
    assert.equal(node.run({ topic: 'tick', ...devices }, { now: now + 9 * 60000 }).result, null);
    assert.equal(node.run({ topic: 'tick', ...devices }, { now: now + 10 * 60000 }).result, null);
    const digest = node.run({ topic: 'tick' }, { now: now + 12 * 60000 });
    assert.match(JSON.parse(digest.result.payload).text, /heat pump DISCONNECTED/);
});

test('deploy window holds while a DHW cycle is active', () => {
    const { judge } = require('../tools/gx/window.js');
    const now = new Date(2026, 10, 16, 20, 0).getTime();
    const result = judge({
        now,
        view: { at: now - 1000 },
        dhw: { state: 'DHW', run: true },
        sequences: {},
        queue: [],
        flag: { on: false },
        hp: { fan: 591, hz: 69, fault: 0 },
        valve: false,
        bypass: false,
        defrostStarts: [now - 122 * 60000, now - 80 * 60000, now - 38 * 60000]
    });
    assert.equal(result.safe, false);
    assert.match(result.wait.join('\n'), /DHW cycle is running/);
});

test('an offline pump is safe for the automation and raises an alert digest', () => {
    const now = new Date(2026, 10, 16, 20, 0).getTime();
    const node = loadNode('40 Heat pump automations.js');
    node.flow.set('heatPump', {
        hp: { state: 'DISCONNECTED', lastData: now, dps: { '1': true, '2': 'mute', '15': 0, '101': 31, '102': 36, '103': -2, '104': 60, '108': 47, '112': 3, '115': 69, '116': 596, '125': 36, '132': '1', '133': 38, '134': 4 } },
        valve: { state: 'CONNECTED', lastData: now, dps: { '1': false } },
        bypass: { state: 'CONNECTED', lastData: now, dps: { '1': false } }
    });
    node.run({ topic: 'load', payload: JSON.stringify({
        master: true,
        modes: { dhw: 'live', heat: 'live', df_exchange_off: 'live', df_exchange_on: 'live', hp_er03_restart: 'live' },
        heatCurve: { p23: 38, p24: 4 }
    }) }, { now });
    node.context.set('lastDefrost', now - 60 * 60000);
    const calls = [
        node.run({ topic: 'tick' }, { now }),
        node.run({ topic: 'tick' }, { now: now + 2 * 60000 })
    ];
    const writes = calls.flatMap(call => call.sent).flatMap(message => Array.isArray(message) ? message : [])
        .filter(message => message && message.payload && message.payload.operation === 'SET');
    assert.deepEqual(writes, []);

    const alerts = loadNode('47 Heat pump alerts.js');
    const events = calls.flatMap(call => call.sent)
        .flatMap(message => Array.isArray(message) ? message : [])
        .map(message => message && message.event)
        .filter(event => event && event.rule === 'hp_device');
    assert.ok(events.some(event => /not connected \/ no data for 2 min/.test(event.text)));
    for (const event of events) alerts.run({ event }, { now: event.t });
    const digest = alerts.run({ topic: 'tick' }, { now: now + 4 * 60000 });
    assert.match(digest.result.payload, /heat pump not connected/);
});

const inputPaths = [
    ...['1', '2', '15', '101', '102', '103', '104', '108', '112', '115', '116', '125', '132', '133', '134']
        .map(dp => ({ role: 'hp', dp })),
    { role: 'valve', dp: '1' },
    { role: 'bypass', dp: '1' }
];
const baseDps = {
    hp: { '1': true, '2': 'mute', '15': 0, '101': 31, '102': 36, '103': -2, '104': 60, '108': 47,
        '112': 3, '115': 69, '116': 596, '125': 36, '132': '1', '133': 38, '134': 4 },
    valve: { '1': false },
    bypass: { '1': false }
};
const now = new Date(2026, 10, 16, 20, 0).getTime();

for (const input of inputPaths) for (const variant of ['missing', 'stale', 'NaN']) {
    test(`${variant} ${input.role} DPS ${input.dp} is guarded`, () => {
            const node = loadNode('40 Heat pump automations.js');
            const devices = Object.fromEntries(['hp', 'valve', 'bypass'].map(role => [role, {
                state: 'CONNECTED', lastData: now, dps: { ...baseDps[role] }
            }]));
            if (variant === 'missing') delete devices[input.role].dps[input.dp];
            if (variant === 'NaN') devices[input.role].dps[input.dp] = Number.NaN;
            if (variant === 'stale') devices[input.role].lastData = now - 5 * 60 * 1000 - 1;
            node.flow.set('heatPump', devices);
            node.run({ topic: 'load', payload: JSON.stringify({
                master: true,
                modes: { dhw: 'live', heat: 'live', df_exchange_off: 'live', df_exchange_on: 'live', hp_er03_restart: 'live' },
                heatCurve: { p23: 38, p24: 4, at: now - 3600000 },
                dhwLastEnd: now - 5 * 3600000
            }) }, { now });
            node.context.set('lastDefrost', now - 60 * 60 * 1000);
            const call = node.run({ topic: 'tick' }, { now });
            const commands = call.sent.flatMap(message => Array.isArray(message) ? message : [])
                .filter(message => message && message.payload && message.payload.operation === 'SET');
            const expected = input.role === 'hp' && input.dp === '132' && variant !== 'stale'
                ? [{ payload: { operation: 'SET', dps: 132, set: '1' } }]
                : [];
            assert.deepEqual(commands, expected, `${variant} ${input.role} DPS ${input.dp} should use the safe behavior`);
    });
}
test('x60 hour-budget scenarios restore the emulator clock when Node-RED startup fails', async () => {
    const calls = [];
    const faketime = '@2026-07-14 12:54:00 x60';
    const outputs = [
        ['settings', '/Settings/SystemSetup/MaxChargeCurrent', -1],
        ['settings', '/Settings/CGwacs/AcPowerSetPoint', 0],
        ['vebus', '/Ac/In/1/CurrentLimit', 25]
    ].map(([service, path, value]) => ({ service, path, value }));
    await assert.rejects(runScenario({
        name: 'accelerated hour budget', faketime,
        controller: { hourBudget: true, checkpointUsedWh: 1900 },
        observe: [{ service: 'settings', path: '/Settings/CGwacs/AcPowerSetPoint' }],
        steps: [{ when: '0s', settle: '0s', expect: { writes: [] } }]
    }, {
        waitReady: false,
        stopNodeRed: async () => {},
        seedHourBudgetCheckpoint: async () => {},
        admin: { verifyDeployed: async () => {} },
        api: { post: async (...args) => calls.push(args), getState: async () => ({ outputs }) },
        setFaketime: async (value, flags) => {
            if (!value) return;
            calls.push([value, flags]);
            throw new Error('startup failed');
        }
    }), /startup failed/);
    assert.deepEqual(calls, [
        ['/reset', { outputs: true }],
        ['/clock', { rate: 60 }],
        [faketime, { hourBudget: true, fakeMonotonic: true }],
        ['/clock', { rate: 1 }]
    ]);
});
test('Node-RED context reads distinguish an unset key from malformed JSON', async () => {
    const admin = createAdmin('http://127.0.0.1:1881', async url => Response.json(
        url.pathname.endsWith('/missing') ? { format: 'undefined', msg: 'undefined' }
            : { format: 'Object', msg: '{' }));
    assert.equal(await admin.readContext('node', 'stua-model', 'missing'), undefined);
    await assert.rejects(admin.readContext('node', 'stua-model', 'settings'), /not complete JSON/);
});
