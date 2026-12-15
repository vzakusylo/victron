'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { isDockerUnavailable, runDocker } = require('./docker-command');
const { randomBytes } = require('node:crypto');
const { preserveSettings, ScenarioCleanupError, assertFunctionHashes, assertNoTemporaryFlows, decodeContext } = require('./scenario-state');
const { preserveController } = require('./scenario-controller');
const { GATED_INJECTS, GATE_SUFFIX, DEPLOY_GATE, DEPLOY_KEY, TICK_COUNT_KEY } = require('./tick-gate');

const ROOT = path.resolve(__dirname, '..', '..');
const SCENARIOS = path.join(__dirname, 'scenarios');
const DEFAULT_JUNIT = path.join(__dirname, 'out', 'test-gx-scenarios.xml');
const DEFAULT_API = process.env.TEST_GX_API || 'http://127.0.0.1:8081';
const DEFAULT_SCENARIO_TIMEOUT_MS = Number(process.env.TEST_GX_SCENARIO_TIMEOUT_MS) || 20 * 60 * 1000;
const DEFAULT_CLEANUP_GRACE_MS = 3 * 60 * 1000;
const DEFAULT_ADMIN = process.env.TEST_GX_ADMIN || 'http://127.0.0.1:1881';
const AUTOMATIONS_NODE = 'hpa-fn-01';
const AUTOMATIONS_FLOW = '995ac4ed6222a706';
const BMS_VIEW = 'bmsWatchdogState';
const GRID_BOOKKEEPING = 'grid-bookkeeping-01';
const GRID_VIEWS = ['hourBudget', 'tariffDay', 'tariffMonth', 'gridFeedbackAlarm', 'gridTrackingView', 'gridLoopHealth',
    'gridLiveView', 'gridBudgetPlan', 'gridBudgetLastHour'];
const realApiClients = new WeakSet();
const realAdminClients = new WeakSet();

class ScenarioTimeoutError extends Error {}

class ScenarioAssertionError extends Error {
    constructor(message) {
        super(message);
        this.name = 'ScenarioAssertionError';
    }
}
class ScenarioFixtureError extends Error {
    constructor(message) {
        super(message);
        this.name = 'ScenarioFixtureError';
    }
}

function stripComment(text) {
    let quote = null;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (quote === '"' && c === '\\') { i++; continue; }
        if ((c === '"' || c === "'") && (!quote || quote === c)) {
            if (quote === c) quote = null;
            else quote = c;
        } else if (c === '#' && !quote && (i === 0 || /\s/.test(text[i - 1]))) {
            return text.slice(0, i).trimEnd();
        }
    }
    return text.trimEnd();
}

function colonIndex(text) {
    let quote = null;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (quote === '"' && c === '\\') { i++; continue; }
        if ((c === '"' || c === "'") && (!quote || quote === c)) {
            if (quote === c) quote = null;
            else quote = c;
        } else if (c === ':' && !quote) return i;
    }
    return -1;
}

function parseScalar(text, line) {
    const value = text.trim();
    if (!value) return '';
    if (value.startsWith('"')) {
        try { return JSON.parse(value); } catch (error) { throw new Error(`YAML line ${line}: ${error.message}`); }
    }
    if (value.startsWith("'")) {
        if (!value.endsWith("'")) throw new Error(`YAML line ${line}: unterminated quoted scalar`);
        return value.slice(1, -1).replace(/''/g, "'");
    }
    if (/^(?:null|~)$/i.test(value)) return null;
    if (/^(?:true|false)$/i.test(value)) return value.toLowerCase() === 'true';
    if (/^(?:\.nan|nan)$/i.test(value)) return Number.NaN;
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) return Number(value);
    if (value.startsWith('[') || value.startsWith('{')) {
        try { return JSON.parse(value); } catch (error) { throw new Error(`YAML line ${line}: inline collections must be JSON: ${error.message}`); }
    }
    return value;
}

function parseYaml(text) {
    if (typeof text !== 'string') throw new TypeError('YAML input must be a string');
    const lines = [];
    for (const [index, raw] of text.replace(/^\uFEFF/, '').split(/\r?\n/).entries()) {
        if (/^\s*\t/.test(raw)) throw new Error(`YAML line ${index + 1}: tabs are not supported`);
        const content = stripComment(raw);
        if (!content.trim() || content.trim() === '---' || content.trim() === '...') continue;
        const indent = content.length - content.trimStart().length;
        lines.push({ indent, text: content.trimStart(), line: index + 1 });
    }
    if (!lines.length) return null;

    function parseEntry(i, indent, target, entryText = lines[i].text) {
        const line = lines[i];
        const colon = colonIndex(entryText);
        if (colon < 1) throw new Error(`YAML line ${line.line}: expected key: value`);
        const key = String(parseScalar(entryText.slice(0, colon), line.line));
        if (['__proto__', 'constructor', 'prototype'].includes(key)) {
            throw new Error(`YAML line ${line.line}: unsafe mapping key ${key}`);
        }
        if (Object.hasOwn(target, key)) throw new Error(`YAML line ${line.line}: duplicate key ${key}`);
        const rest = entryText.slice(colon + 1).trim();
        i++;
        if (rest) {
            target[key] = parseScalar(rest, line.line);
        } else if (i < lines.length && lines[i].indent > indent) {
            const child = parseBlock(i, lines[i].indent);
            target[key] = child.value;
            i = child.next;
        } else {
            target[key] = null;
        }
        return i;
    }

    function parseBlock(start, indent) {
        if (lines[start].indent !== indent) throw new Error(`YAML line ${lines[start].line}: inconsistent indentation`);
        if (lines[start].text === '-' || lines[start].text.startsWith('- ')) {
            const out = [];
            let i = start;
            while (i < lines.length && lines[i].indent === indent && (lines[i].text === '-' || lines[i].text.startsWith('- '))) {
                const line = lines[i];
                const item = line.text === '-' ? '' : line.text.slice(2).trim();
                if (!item) {
                    i++;
                    if (i < lines.length && lines[i].indent > indent) {
                        const child = parseBlock(i, lines[i].indent);
                        out.push(child.value);
                        i = child.next;
                    } else out.push(null);
                    continue;
                }
                if (colonIndex(item) < 1) {
                    out.push(parseScalar(item, line.line));
                    i++;
                    if (i < lines.length && lines[i].indent > indent) {
                        throw new Error(`YAML line ${lines[i].line}: scalar sequence items cannot have children`);
                    }
                    continue;
                }
                const object = {};
                i = parseEntry(i, indent + 2, object, item);
                while (i < lines.length && lines[i].indent > indent) {
                    if (lines[i].indent !== indent + 2) throw new Error(`YAML line ${lines[i].line}: inconsistent sequence mapping indentation`);
                    i = parseEntry(i, indent + 2, object);
                }
                out.push(object);
            }
            return { value: out, next: i };
        }

        const out = {};
        let i = start;
        while (i < lines.length && lines[i].indent === indent && !lines[i].text.startsWith('- ')) {
            i = parseEntry(i, indent, out);
        }
        return { value: out, next: i };
    }

    const parsed = parseBlock(0, lines[0].indent);
    if (parsed.next !== lines.length) throw new Error(`YAML line ${lines[parsed.next].line}: unexpected indentation`);
    return parsed.value;
}

function parseDuration(value, field = 'duration') {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
    if (typeof value !== 'string') throw new Error(`${field} must be a nonnegative number or duration (for example 30s or 5m)`);
    const match = value.match(/^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h)?\s*$/i);
    if (!match) throw new Error(`${field} has an invalid duration: ${value}`);
    const scale = { ms: 1, s: 1000, m: 60000, h: 3600000 }[(match[2] || 'ms').toLowerCase()];
    return Number(match[1]) * scale;
}

function faketimeRate(value) {
    if (typeof value !== 'string' || !value.trim()) throw new Error('scenario faketime must be a non-empty libfaketime value');
    if (!/^@\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\s+x\d+(?:\.\d+)?)?$/i.test(value.trim())) {
        throw new Error(`scenario faketime must use @YYYY-MM-DD HH:mm:ss with an optional xN rate: ${value}`);
    }
    const match = value.match(/(?:^|\s)x(\d+(?:\.\d+)?)\s*$/i);
    const rate = match ? Number(match[1]) : 1;
    if (!Number.isFinite(rate) || rate <= 0 || rate > 3600) throw new Error(`unsupported faketime rate in ${value}`);
    return rate;
}

function validateProtection(value, source) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${source} protection must be a mapping`);
    const booleans = ['enabled', 'gridSupportDisableNoSun', 'exportGuardEnabled', 'forceChargeEnabled', 'forceChargeLimiterEnabled'];
    const numbers = ['start', 'release', 'full', 'gridSupportW', 'gridSupportBatteryCapacityAh', 'gridSupportReserveAh',
        'gridSupportStartHour', 'gridSupportEndHour', 'gridSupportMaxDischargeA', 'gridSupportForecastConfidencePct',
        'gridSupportSolarAssistGainPct', 'gridSupportWeakForecastBlockAh', 'gridSupportMinGridImportW',
        'gridSupportDisableNoSunBelowW', 'forceChargeGridW', 'forceChargeLimiterStart', 'forceChargeLimiterRelease', 'forceChargeLimiterFull'];
    for (const [key, setting] of Object.entries(value)) {
        if (booleans.includes(key) ? typeof setting !== 'boolean'
            : numbers.includes(key) ? !Number.isFinite(setting)
                : key === 'gridSupportMode' ? !['hv-only', 'adaptive-day', 'hybrid'].includes(setting) : true) {
            throw new Error(`${source} has an unsupported protection setting or type: ${key}`);
        }
    }
}

function validateScenario(scenario, source = 'scenario') {
    if (!scenario || typeof scenario !== 'object' || Array.isArray(scenario)) throw new Error(`${source} must be a YAML mapping`);
    if (typeof scenario.name !== 'string' || !scenario.name.trim()) throw new Error(`${source} needs a name`);
    faketimeRate(scenario.faketime);
    if (!Array.isArray(scenario.steps) || !scenario.steps.length) throw new Error(`${source} needs one or more steps`);
    if (scenario.expected_fail !== undefined && (typeof scenario.expected_fail !== 'string' || !scenario.expected_fail.trim())) {
        throw new Error(`${source} expected_fail must be a bug reference`);
    }
    if (scenario.expected_fail_step !== undefined && (!scenario.expected_fail ||
        !Number.isInteger(scenario.expected_fail_step) || scenario.expected_fail_step < 1 ||
        scenario.expected_fail_step > scenario.steps.length)) {
        throw new Error(`${source} expected_fail_step must identify a step of an expected_fail scenario`);
    }
    if (scenario.settings !== undefined && (!scenario.settings || typeof scenario.settings !== 'object' || Array.isArray(scenario.settings))) {
        throw new Error(`${source} settings must be a mapping`);
    }
    if (scenario.controller !== undefined && (!scenario.controller || typeof scenario.controller !== 'object' ||
        Array.isArray(scenario.controller) || !scenario.observe ||
        Object.keys(scenario.controller).some(key => !['protection', 'forecastWatts', 'hourBudget', 'checkpointUsedWh'].includes(key)) ||
        scenario.controller.checkpointUsedWh !== undefined && (scenario.controller.hourBudget !== true ||
            !Number.isFinite(scenario.controller.checkpointUsedWh) || scenario.controller.checkpointUsedWh < 0 ||
            !/^@\d{4}-\d\d-\d\d \d\d:[0-5]\d:[0-5]\d(?: x60)?$/.test(scenario.faketime)) ||
        scenario.controller.hourBudget !== undefined && typeof scenario.controller.hourBudget !== 'boolean' ||
        scenario.controller.forecastWatts !== undefined && (!Number.isFinite(scenario.controller.forecastWatts) ||
            scenario.controller.forecastWatts < 0 || scenario.controller.forecastWatts > 20000))) {
        throw new Error(`${source} controller requires D-Bus observe selectors and supported protection/forecastWatts/hourBudget settings`);
    }
    if (scenario.controller?.protection !== undefined) validateProtection(scenario.controller.protection, source);
    if (scenario.observe !== undefined && (!Array.isArray(scenario.observe) || !scenario.observe.length ||
        scenario.observe.some(item => !item || typeof item !== 'object' || Array.isArray(item) ||
            Object.keys(item).some(key => !['service', 'path'].includes(key)) ||
            typeof item.service !== 'string' || !item.service || typeof item.path !== 'string' || !item.path))) {
        throw new Error(`${source} observe must contain service and path selectors`);
    }
    if (scenario.settings) {
        const allowed = ['dhw', 'heat', 'df_exchange_off', 'df_exchange_on', 'hp_er03_restart'];
        if (Object.keys(scenario.settings).some(key => !['master', 'modes', 'heatCurve', 'heat', 'dhw', 'dhwLastDone', 'dhwLastEnd'].includes(key)) ||
            scenario.settings.dhwLastDone !== undefined && !Number.isFinite(scenario.settings.dhwLastDone) ||
            scenario.settings.dhwLastEnd !== undefined && !Number.isFinite(scenario.settings.dhwLastEnd) ||
            ['heat', 'dhw'].some(key => scenario.settings[key] !== undefined && (!scenario.settings[key] ||
                typeof scenario.settings[key] !== 'object' || Array.isArray(scenario.settings[key]))) ||
            typeof scenario.settings.master !== 'boolean' || !scenario.settings.modes ||
            typeof scenario.settings.modes !== 'object' || Array.isArray(scenario.settings.modes) ||
            Object.entries(scenario.settings.modes).some(([id, mode]) => !allowed.includes(id) || !['off', 'dry', 'live'].includes(mode))) {
            throw new Error(`${source} settings must contain a boolean master and known rule modes`);
        }
        const curve = scenario.settings.heatCurve;
        if (curve !== undefined && (!curve || typeof curve !== 'object' || Array.isArray(curve) ||
            Object.keys(curve).some(key => !['p23', 'p24'].includes(key)) ||
            !Number.isFinite(curve.p23) || curve.p23 < 0 || curve.p23 > 40 ||
            !Number.isFinite(curve.p24) || curve.p24 < 1 || curve.p24 > 30)) {
            throw new Error(`${source} settings.heatCurve must contain valid p23 and p24 values`);
        }
    }
    for (const [index, step] of scenario.steps.entries()) {
        if (!step || typeof step !== 'object' || Array.isArray(step)) throw new Error(`${source} step ${index + 1} must be a mapping`);
        parseDuration(step.when, `${source} step ${index + 1} when`);
        if (step.fromDeploy !== undefined && (step.fromDeploy !== true || !scenario.settings)) {
            throw new Error(`${source} step ${index + 1} fromDeploy requires heat-pump settings and the value true`);
        }
        if (step.heating !== undefined) {
            const action = step.heating;
            const valid = action && typeof action === 'object' && !Array.isArray(action) && (
                action.action === 'heatWarm' && typeof action.on === 'boolean' &&
                    Object.keys(action).every(key => ['action', 'on', 'deltaC', 'hours'].includes(key)) &&
                    ['deltaC', 'hours'].every(key => action[key] === undefined || Number.isFinite(action[key])) ||
                action.action === 'mode' && action.id === 'heat' && ['off', 'dry', 'live'].includes(action.mode) &&
                    Object.keys(action).length === 3 ||
                action.action === 'heatSet' && typeof action.cfg?.band === 'boolean' &&
                    Object.keys(action.cfg).length === 1 && Object.keys(action).length === 2 ||
                action.action === 'hpPause' && Number.isInteger(action.minutes) && action.minutes >= 1 && action.minutes <= 1440 &&
                    Object.keys(action).length === 2 ||
                action.action === 'hpResume' && Object.keys(action).length === 1 ||
                ['dhwForceRun', 'dhwShowerForce'].includes(action.action) && typeof action.on === 'boolean' &&
                    Object.keys(action).length === 2);
            if (!scenario.settings || !valid) {
                throw new Error(`${source} step ${index + 1} heating requires settings and a supported heating UI action`);
            }
        }
        parseDuration(step.settle === undefined ? '12s' : step.settle, `${source} step ${index + 1} settle`);
        if (!step.expect || typeof step.expect !== 'object' || Array.isArray(step.expect) ||
            (step.expect.writes === undefined ? !step.expect.outputs?.length && !step.expect.grid?.length &&
                !step.expect.anenji?.length && !step.expect.rooms?.length && !step.expect.stua?.length &&
                !step.expect.solax?.length : !Array.isArray(step.expect.writes))) {
            throw new Error(`${source} step ${index + 1} requires an expect.writes sequence or nonempty expect.outputs or expect.grid`);
        }
        if (step.solaxRestart !== undefined && (typeof step.solaxRestart !== 'boolean' ||
            step.solaxRestart && !step.expect.solax?.length)) {
            throw new Error(`${source} step ${index + 1} solaxRestart must be boolean and requires expect.solax`);
        }
        if (step.solaxMode !== undefined && !['Off', 'Test', 'On'].includes(step.solaxMode)) {
            throw new Error(`${source} step ${index + 1} solaxMode must be Off, Test, or On`);
        }
        if (step.solaxFixture !== undefined && (!step.solaxFixture || typeof step.solaxFixture !== 'object' ||
            Array.isArray(step.solaxFixture))) {
            throw new Error(`${source} step ${index + 1} solaxFixture must be a mapping`);
        }
        if ((step.solaxMode !== undefined || step.solaxFixture !== undefined) && !step.expect.solax?.length) {
            throw new Error(`${source} step ${index + 1} SolaX actions require a nonempty expect.solax result`);
        }
        if (step.waitForSolaxRestart !== undefined && (!scenario.steps.some(candidate => candidate.solaxRestart === true) ||
            !step.waitForSolaxRestart || typeof step.waitForSolaxRestart !== 'object' ||
            Array.isArray(step.waitForSolaxRestart) ||
            Object.keys(step.waitForSolaxRestart).some(key => !['status', 'timeout'].includes(key)) ||
            step.waitForSolaxRestart.status !== 'done' || typeof step.waitForSolaxRestart.timeout !== 'string' ||
            !parseDuration(step.waitForSolaxRestart.timeout, `${source} step ${index + 1} restart timeout`) ||
            parseDuration(step.waitForSolaxRestart.timeout, `${source} step ${index + 1} restart timeout`) > 180000)) {
            throw new Error(`${source} step ${index + 1} waitForSolaxRestart must request done with a timeout of at most 3m`);
        }
        if (step.expect.solax !== undefined && (!Array.isArray(step.expect.solax) ||
            step.expect.solax.some(item => !item || typeof item !== 'object' || Array.isArray(item) ||
                Object.keys(item).some(key => !['path', 'equals', 'contains', 'lessThan', 'greaterThan'].includes(key)) ||
                typeof item.path !== 'string' || !item.path ||
                !item.path.split('.').every(part => /^(?:[A-Za-z_$][\w$]*|\d+)$/.test(part)) ||
                ['equals', 'contains', 'lessThan', 'greaterThan'].filter(key => Object.hasOwn(item, key)).length !== 1 ||
                Object.hasOwn(item, 'contains') && typeof item.contains !== 'string' ||
                ['lessThan', 'greaterThan'].some(key => Object.hasOwn(item, key) && !Number.isFinite(item[key]))))) {
            throw new Error(`${source} step ${index + 1} expect.solax must contain a valid path and exactly one supported comparison`);
        }
        if (step.expect.outputs !== undefined && (!Array.isArray(step.expect.outputs) ||
            step.expect.outputs.some(item => !item || typeof item !== 'object' || Array.isArray(item) ||
                Object.keys(item).some(key => !['service', 'path', 'value', 'lessThan', 'greaterThan'].includes(key)) ||
                typeof item.service !== 'string' || !item.service || typeof item.path !== 'string' || !item.path ||
                ['value', 'lessThan', 'greaterThan'].filter(key => Object.hasOwn(item, key)).length !== 1 ||
                ['lessThan', 'greaterThan'].some(key => Object.hasOwn(item, key) && !Number.isFinite(item[key]))))) {
            throw new Error(`${source} step ${index + 1} expect.outputs requires service, path, and one value comparison`);
        }
        const ticks = step.expect.ticks;
        if (ticks !== undefined && (!Array.isArray(ticks) || !ticks.length ||
            ticks.some(id => !GATED_INJECTS.includes(id)) || new Set(ticks).size !== ticks.length ||
            !parseDuration(step.settle ?? '12s', 'settle'))) {
            throw new Error(`${source} step ${index + 1} expect.ticks requires distinct gated inject IDs and a positive settle`);
        }
        if (step.expect.log !== undefined && (!Array.isArray(step.expect.log) ||
            step.expect.log.some(item => !item || typeof item !== 'object' || Array.isArray(item) ||
                Object.keys(item).some(key => !['contains', 'count'].includes(key)) ||
                typeof item.contains !== 'string' || !item.contains ||
                item.count !== undefined && !(Number.isInteger(item.count) && item.count >= 0)))) {
            throw new Error(`${source} step ${index + 1} expect.log must contain contains and an optional count`);
        }
        if (step.anenji !== undefined && (!Array.isArray(step.anenji) || step.anenji.some(item =>
            !item || typeof item.topic !== 'string' ||
            !/^solar_assistant\/(?:status|(?:inverter_1|battery_1|total)\/[a-z0-9_]+\/state)$/.test(item.topic) ||
            typeof item.payload !== 'string'))) throw new Error(`${source} step ${index + 1}: invalid Anenji sample`);
        if (step.anenjiRepeat !== undefined && (!step.anenji?.length ||
            !Number.isInteger(step.anenjiRepeat) || step.anenjiRepeat < 1 || step.anenjiRepeat > 48)) {
            throw new Error(`${source} step ${index + 1}: anenjiRepeat requires 1–48 batches of Anenji samples`);
        }
        if (step.anenjiUi !== undefined && (!step.anenjiUi || !['save', 'mode'].includes(step.anenjiUi.action))) {
            throw new Error(`${source} step ${index + 1}: invalid Anenji dashboard action`);
        }
        if (step.expect.anenjiWrites !== undefined && (!Array.isArray(step.expect.anenjiWrites) ||
            step.expect.anenjiWrites.some(write => !write ||
                !/^solar_assistant\/inverter_1\/[a-z_]+\/set$/.test(write.path) ||
                typeof write.value !== 'string' || write.retain !== false))) {
            throw new Error(`${source} step ${index + 1}: invalid expected Anenji write`);
        }
        if (step.rooms !== undefined && (!step.rooms || !Number.isInteger(step.rooms.switch) ||
            step.rooms.switch < 1 || step.rooms.switch > 4 || typeof step.rooms.on !== 'boolean' ||
            Object.keys(step.rooms).length !== 2)) throw new Error(`${source} step ${index + 1}: invalid Rooms action`);
        if (step.stua !== undefined && !['on', 'off', 'enable', 'cold-enable'].includes(step.stua) && !Number.isFinite(step.stua)) {
            throw new Error(`${source} step ${index + 1}: invalid Stua action or temperature`);
        }
        for (const key of ['view', 'bms', 'grid', 'anenji', 'rooms', 'stua']) if (step.expect[key] !== undefined && (!Array.isArray(step.expect[key]) ||
            step.expect[key].some(item => !item || typeof item !== 'object' || Array.isArray(item) ||
                Object.keys(item).some(field => !['path', 'equals', 'contains'].includes(field) &&
                    !(key === 'grid' && ['lessThan', 'greaterThan'].includes(field))) ||
                typeof item.path !== 'string' || !item.path ||
                key === 'grid' && (!scenario.controller || !GRID_VIEWS.includes(item.path.split('.')[0])) ||
                ['equals', 'contains', 'lessThan', 'greaterThan'].filter(field => Object.hasOwn(item, field)).length !== 1 ||
                Object.hasOwn(item, 'lessThan') && !Number.isFinite(item.lessThan) ||
                Object.hasOwn(item, 'greaterThan') && !Number.isFinite(item.greaterThan) ||
                Object.hasOwn(item, 'contains') && typeof item.contains !== 'string'))) {
            throw new Error(`${source} step ${index + 1} expect.${key} must contain path and exactly one comparison`);
        }
        if (step.gridExercise !== undefined && (!scenario.controller ||
            !['pause', 'resume', 'load'].includes(step.gridExercise) || faketimeRate(scenario.faketime) !== 1)) {
            throw new Error(`${source} step ${index + 1} gridExercise requires a controller and real-time clock rate`);
        }
        if (step.expect.if_changed !== undefined &&
            (typeof step.expect.if_changed !== 'boolean' || !scenario.observe || !step.expect.writes)) {
            throw new Error(`${source} step ${index + 1} if_changed requires D-Bus observe selectors and writes`);
        }
        if (step.expect.maxWriteDelay !== undefined) {
            if (!step.expect.if_changed || step.expect.writes.length !== 1 || Object.keys(step.inputs || {}).length !== 1 ||
                step.controller || step.fail || step.stale || index === 0) {
                throw new Error(`${source} step ${index + 1} maxWriteDelay requires a single input change and expected D-Bus write after setup`);
            }
            parseDuration(step.expect.maxWriteDelay, `${source} step ${index + 1} maxWriteDelay`);
        }
        if (step.controller !== undefined && (!scenario.controller || !step.controller ||
            typeof step.controller !== 'object' || Array.isArray(step.controller) ||
            Object.keys(step.controller).some(key => !['protection', 'refreshForecast', 'forecastFault', 'command'].includes(key)) ||
            step.controller.forecastFault !== undefined && !['stale', 'future', 'previous-day', 'nan'].includes(step.controller.forecastFault))) {
            throw new Error(`${source} step ${index + 1} controller actions require scenario controller settings`);
        }
        if (step.controller?.protection !== undefined) validateProtection(step.controller.protection, `${source} step ${index + 1}`);
        if (step.controller?.refreshForecast !== undefined && typeof step.controller.refreshForecast !== 'boolean') {
            throw new Error(`${source} step ${index + 1} refreshForecast must be boolean`);
        }
        const command = step.controller?.command;
        if (command !== undefined && (!command || typeof command !== 'object' || Array.isArray(command) ||
            Object.keys(command).some(key => !['topic', 'payload'].includes(key)) ||
            !['manual-discharge', 'manual-discharge-stop-voltage'].includes(command.topic) || !Object.hasOwn(command, 'payload'))) {
            throw new Error(`${source} step ${index + 1} command must be a supported manual-discharge topic and payload`);
        }
        for (const key of ['inputs', 'fail', 'stale']) {
            if (step[key] !== undefined && (!step[key] || typeof step[key] !== 'object' || Array.isArray(step[key]))) {
                throw new Error(`${source} step ${index + 1} ${key} must be a mapping`);
            }
        }
    }
    return scenario;
}

function scenarioWrites(writes, scenario) {
    if (scenario.observe) {
        return writes.filter(write => scenario.observe.some(selector =>
            write.service === selector.service && write.path === selector.path));
    }
    const coversVoksen = scenario.steps.some(step => step.rooms || step.expect.rooms ||
        step.expect.writes?.some(write => write?.device === 'voksen'));
    return writes.filter(write => write.operation === 'SET' && (coversVoksen || write.device !== 'voksen'));
}

function assertWrites(actual, expected, scenarioName, stepIndex) {
    if (!Array.isArray(actual)) throw new ScenarioAssertionError(`${scenarioName} step ${stepIndex}: /writes did not return an array`);
    if (actual.length !== expected.length) {
        throw new ScenarioAssertionError(`${scenarioName} step ${stepIndex}: expected ${expected.length} writes, received ${actual.length}: ${JSON.stringify(actual)}`);
    }
    for (let i = 0; i < expected.length; i++) {
        const wanted = expected[i];
        const got = actual[i];
        if (!wanted || typeof wanted !== 'object' || Array.isArray(wanted)) {
            throw new ScenarioAssertionError(`${scenarioName} step ${stepIndex}: expected write ${i + 1} must be a mapping`);
        }
        for (const [key, value] of Object.entries(wanted)) {
            if (!Object.hasOwn(got, key) || !isEqual(got[key], value)) {
                throw new ScenarioAssertionError(`${scenarioName} step ${stepIndex}: write ${i + 1} ${key} expected ${formatValue(value)}, received ${formatValue(got[key])}`);
            }
        }
    }
}

function assertChangedWrites(actual, expected, before, after, scenarioName, stepIndex) {
    if (!Array.isArray(before?.outputs) || !Array.isArray(after?.outputs)) {
        throw new Error('D-Bus if_changed assertions require emulator /state outputs');
    }
    const unavailable = [...before.outputs, ...after.outputs].find(output => output.error);
    if (unavailable) throw new Error(`Cannot read emulator output ${unavailable.service} ${unavailable.path}: ${unavailable.error}`);
    const key = write => JSON.stringify([write.service, write.path]);
    const baseline = new Map(before.outputs.map(write => [key(write), write.value]));
    const final = new Map(after.outputs.map(write => [key(write), write.value]));
    const changes = [];
    for (const wanted of expected) {
        if (!wanted || typeof wanted.service !== 'string' || typeof wanted.path !== 'string' || !Object.hasOwn(wanted, 'value')) {
            throw new Error('D-Bus if_changed expectations require service, path, and value');
        }
        const id = key(wanted);
        if (!baseline.has(id)) throw new Error(`Missing emulator output snapshot for ${id}`);
        if (isEqual(baseline.get(id), wanted.value)) {
            throw new ScenarioAssertionError(
                `${scenarioName} step ${stepIndex}: if_changed requires a new write, but ${id} is already ${formatValue(wanted.value)}`);
        }
        changes.push(wanted);
        baseline.set(id, wanted.value);
    }
    // Writes to different D-Bus paths come from separate flow outputs, so their order is not deterministic.
    const byPath = (a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
    const sortable = Array.isArray(actual) && actual.every(write => write && typeof write.service === 'string' && typeof write.path === 'string');
    assertWrites(sortable ? [...actual].sort(byPath) : actual, sortable ? [...changes].sort(byPath) : changes, scenarioName, stepIndex);
    for (const wanted of expected) {
        const id = key(wanted);
        const last = baseline.get(id);
        if (!final.has(id) || !isEqual(final.get(id), last)) {
            throw new ScenarioAssertionError(`${scenarioName} step ${stepIndex}: final ${id} expected ${formatValue(last)}, received ${formatValue(final.get(id))}`);
        }
    }
}

function assertOutputs(state, expected, scenarioName, stepIndex) {
    if (!Array.isArray(state?.outputs)) throw new ScenarioAssertionError(`${scenarioName} step ${stepIndex}: /state did not return outputs`);
    for (const wanted of expected) {
        const got = state.outputs.find(output => output.service === wanted.service && output.path === wanted.path);
        const limit = Object.hasOwn(wanted, 'lessThan') ? ['below', wanted.lessThan]
            : Object.hasOwn(wanted, 'greaterThan') ? ['above', wanted.greaterThan] : null;
        const match = limit ? Number.isFinite(got?.value) &&
            (limit[0] === 'below' ? got.value < limit[1] : got.value > limit[1]) : isEqual(got?.value, wanted.value);
        if (!got || got.error || !match) {
            const actual = got?.error ? `unavailable: ${got.error}` : formatValue(got?.value);
            throw new ScenarioAssertionError(
                `${scenarioName} step ${stepIndex}: final ${JSON.stringify([wanted.service, wanted.path])} expected ${limit ? limit.join(' ') : formatValue(wanted.value)}, received ${actual}`);
        }
    }
}

// Log events that are not in the earlier snapshot (compared as JSON, so repeated identical events still count).
function newLogEvents(log, seen) {
    const left = new Map(seen);
    const fresh = [];
    for (const event of log) {
        const id = JSON.stringify(event);
        if (left.get(id) > 0) left.set(id, left.get(id) - 1);
        else fresh.push(event);
    }
    return fresh;
}

function logSnapshot(log) {
    const seen = new Map();
    for (const event of log) {
        const id = JSON.stringify(event);
        seen.set(id, (seen.get(id) || 0) + 1);
    }
    return seen;
}

function assertLog(fresh, expected, scenarioName, stepIndex) {
    for (const wanted of expected) {
        const count = wanted.count === undefined ? 1 : wanted.count;
        const hits = fresh.filter(event => typeof event?.text === 'string' && event.text.includes(wanted.contains));
        if (hits.length !== count) {
            throw new ScenarioAssertionError(`${scenarioName} step ${stepIndex}: expected ${count} new log events containing ${formatValue(wanted.contains)}, received ${hits.length}; new events: ${JSON.stringify(fresh.map(event => event?.text))}`);
        }
    }
}

function assertView(view, expected, scenarioName, stepIndex) {
    for (const wanted of expected) {
        const got = wanted.path.split('.').reduce((value, key) => value === null || value === undefined ? undefined : value[key], view);
        const ok = Object.hasOwn(wanted, 'equals') ? isEqual(got, wanted.equals)
            : Object.hasOwn(wanted, 'lessThan') ? Number.isFinite(got) && got < wanted.lessThan
            : Object.hasOwn(wanted, 'greaterThan') ? Number.isFinite(got) && got > wanted.greaterThan
            : typeof got === 'string' && got.includes(wanted.contains);
        if (!ok) {
            const expectation = Object.hasOwn(wanted, 'equals') ? formatValue(wanted.equals)
                : Object.hasOwn(wanted, 'lessThan') ? `a number below ${wanted.lessThan}`
                : Object.hasOwn(wanted, 'greaterThan') ? `a number above ${wanted.greaterThan}`
                : `text containing ${formatValue(wanted.contains)}`;
            throw new ScenarioAssertionError(`${scenarioName} step ${stepIndex}: view ${wanted.path} expected ${expectation}, received ${formatValue(got)}`);
        }

    }
}

function solaxWriteHistorySince(snapshot, baseline, requireComplete) {
    if (snapshot.writeEpoch !== baseline.writeEpoch) {
        throw new ScenarioFixtureError('SolaX write history was reset during the scenario');
    }
    if (!Number.isSafeInteger(snapshot.writeSequence) || snapshot.writeSequence < baseline.writeSequence) {
        throw new ScenarioFixtureError('SolaX write sequence moved backwards during the scenario');
    }
    const writes = (snapshot.writeHistory || []).filter(write => write.sequence > baseline.writeSequence);
    if (requireComplete) {
        const expectedCount = snapshot.writeSequence - baseline.writeSequence;
        if (writes.length !== expectedCount || writes.some((write, index) =>
            write.sequence !== baseline.writeSequence + index + 1)) {
            throw new ScenarioFixtureError('SolaX write history is incomplete or was trimmed before assertion');
        }
    }
    return writes;
}

function solaxEventHistorySince(snapshot, baseline, requireComplete) {
    if (snapshot.eventEpoch !== baseline.eventEpoch) {
        throw new ScenarioFixtureError('SolaX event history was reset during the scenario');
    }
    if (!Number.isSafeInteger(snapshot.eventSequence) || snapshot.eventSequence < baseline.eventSequence) {
        throw new ScenarioFixtureError('SolaX event sequence moved backwards during the scenario');
    }
    const events = (snapshot.eventHistory || []).filter(event => event.eventSequence > baseline.eventSequence);
    if (requireComplete) {
        const expectedCount = snapshot.eventSequence - baseline.eventSequence;
        if (events.length !== expectedCount || events.some((event, index) =>
            event.eventSequence !== baseline.eventSequence + index + 1)) {
            throw new ScenarioFixtureError('SolaX event history is incomplete or was trimmed before assertion');
        }
    }
    return events;
}

function solaxRejectedWritesSince(snapshot, baseline, requireComplete) {
    if (snapshot.rejectedWriteEpoch !== baseline.rejectedWriteEpoch) {
        throw new ScenarioFixtureError('SolaX rejected-write history was reset during the scenario');
    }
    if (!Number.isSafeInteger(snapshot.rejectedWriteSequence) ||
        snapshot.rejectedWriteSequence < baseline.rejectedWriteSequence) {
        throw new ScenarioFixtureError('SolaX rejected-write sequence moved backwards during the scenario');
    }
    const writes = (snapshot.rejectedWriteHistory || []).filter(write => write.sequence > baseline.rejectedWriteSequence);
    if (requireComplete) {
        const expectedCount = snapshot.rejectedWriteSequence - baseline.rejectedWriteSequence;
        if (writes.length !== expectedCount || writes.some((write, index) =>
            write.sequence !== baseline.rejectedWriteSequence + index + 1)) {
            throw new ScenarioFixtureError('SolaX rejected-write history is incomplete or was trimmed before assertion');
        }
    }
    return writes;
}

function assertSolaxRestartTrace(events, writes) {
    const fc06 = writes.filter(write => write.fc === 6).map(({ address, value }) => [address, value]);
    if (!isEqual(fc06, [[0, 2014], [0x1c, 0], [0, 2014], [0x1c, 1]])) {
        throw new ScenarioAssertionError(`Unexpected SolaX FC06 restart trace: ${JSON.stringify(fc06)}`);
    }

    const off = events.findIndex(event => event.kind === 'write' && event.fc === 6 && event.address === 0x1c && event.value === 0);
    const on = events.findIndex((event, index) => index > off && event.kind === 'write' &&
        event.fc === 6 && event.address === 0x1c && event.value === 1);
    const release = events.findLastIndex(event => event.kind === 'write' && event.fc === 16 &&
        event.address === 0x7c && event.release === true);
    const firstUnlock = events.findIndex(event => event.kind === 'write' && event.fc === 6 &&
        event.address === 0 && event.value === 2014);
    const controlBeforeOff = events.slice(0, off).filter(event => event.kind === 'write' && event.fc === 16);
    const offWriteIndex = writes.findIndex(write => write.fc === 6 && write.address === 0x1c && write.value === 0);
    const offWrite = writes[offWriteIndex];
    const onWrite = writes.find((write, index) => index > offWriteIndex &&
        write.fc === 6 && write.address === 0x1c && write.value === 1);
    if (off < 0 || on < 0 || release < 0 || firstUnlock < release || !controlBeforeOff.at(-1)?.release ||
        events.slice(off + 1, on).some(event => event.kind === 'write' && event.fc === 16)) {
        throw new ScenarioAssertionError('SolaX restart did not release control before Off and keep it paused until On');
    }
    if (!Number.isFinite(offWrite?.at) || !Number.isFinite(onWrite?.at) || onWrite.at - offWrite.at < 10) {
        throw new ScenarioAssertionError('SolaX restart did not keep the inverter Off for at least 10 seconds');
    }
}

function solaxCursor(snapshot) {
    return { eventSequence: snapshot.eventSequence, eventEpoch: snapshot.eventEpoch,
        writeSequence: snapshot.writeSequence, writeEpoch: snapshot.writeEpoch,
        rejectedWriteSequence: snapshot.rejectedWriteSequence,
        rejectedWriteEpoch: snapshot.rejectedWriteEpoch };
}

function assertNoSolaxStartupOff(snapshot, baseline) {
    if (!Array.isArray(snapshot?.writeHistory) || !Array.isArray(snapshot?.rejectedWriteHistory)) {
        throw new ScenarioFixtureError('SolaX startup write history is unavailable');
    }
    const writes = solaxWriteHistorySince(snapshot, baseline, true);
    const rejected = solaxRejectedWritesSince(snapshot, baseline, true);
    const offWrites = [...writes, ...rejected].filter(write =>
        write.fc === 6 && write.address === 0x1c && write.value === 0);
    if (offWrites.length) {
        throw new ScenarioAssertionError(`SolaX sent System Off during Node-RED startup: ${JSON.stringify(offWrites)}`);
    }
}

function assertSolaxLeaseRefresh(writes) {
    const release = writes.findLastIndex(write => write.fc === 16 && write.address === 0x7c && write.release === true);
    const holds = writes.slice(release + 1).filter(write => write.fc === 16 && write.address === 0x7c && !write.release);
    const lastTwo = holds.slice(-2);
    if (lastTwo.length !== 2 || lastTwo.some(write => write.target !== -500 || !Number.isFinite(write.at)) ||
        lastTwo[1].at - lastTwo[0].at >= 30) {
        throw new ScenarioAssertionError('SolaX restart did not refresh the resumed -500 W lease before its 30-second expiry');
    }
}

function assertSolaxFc06AllowList(writes) {
    const allowed = new Set(['0:2014', '28:0', '28:1']);
    const rejected = writes.filter(write => write.fc === 6 && !allowed.has(`${write.address}:${write.value}`));
    if (rejected.length) {
        throw new ScenarioAssertionError(`Unexpected SolaX FC06 writes: ${JSON.stringify(rejected)}`);
    }
}

function assertSolaxFc06RestartScope(writes, restartStart) {
    const unexpected = writes.filter(write => write.fc === 6 &&
        (restartStart === null || restartStart === undefined || write.sequence <= restartStart));
    if (unexpected.length) {
        throw new ScenarioAssertionError(`SolaX FC06 writes occurred outside the requested restart window: ${JSON.stringify(unexpected)}`);
    }
}

function solaxHistoryMetrics(history) {
    const previous = history.at(-2);
    const latest = history.at(-1);
    return { previousW: previous?.watts, intervalS: previous && latest ? latest.at - previous.at : undefined };
}

function solaxHoldAfterNormalRead(events) {
    const on = events.findIndex(event => event.kind === 'write' && event.fc === 6 &&
        event.address === 0x1c && event.value === 1);
    const hold = events.findIndex((event, index) => index > on && event.kind === 'write' &&
        event.fc === 16 && !event.release);
    return Boolean(on >= 0 && hold > on && events.some((event, index) => index > on && index < hold &&
        event.kind === 'telemetry' && [2, 20, 9].includes(event.runMode)));
}

function solaxRunMode2BeforeHold(events) {
    const on = events.findIndex(event => event.kind === 'write' && event.fc === 6 &&
        event.address === 0x1c && event.value === 1);
    const hold = events.findIndex((event, index) => index > on && event.kind === 'write' &&
        event.fc === 16 && !event.release);
    return Boolean(on >= 0 && hold > on && events.some((event, index) => index > on && index < hold &&
        event.kind === 'telemetry' && event.runMode === 2));
}

async function waitForSolaxRestart(admin, timeoutMs, wait, isReady = async () => true) {
    const deadline = Date.now() + timeoutMs;
    while (true) {
        const status = (await admin.readContext('flow', AUTOMATIONS_FLOW, 'solaxStatus'))?.restart?.status;
        if (Date.now() >= deadline) throw new ScenarioAssertionError(`SolaX restart did not complete within ${timeoutMs} ms`);
        if (status === 'done') {
            const ready = await isReady();
            if (Date.now() >= deadline) throw new ScenarioAssertionError(`SolaX restart did not complete within ${timeoutMs} ms`);
            if (ready) return;
        }
        if (status === 'failed') throw new ScenarioAssertionError('SolaX restart reported failure before recovery completed');
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new ScenarioAssertionError(`SolaX restart did not complete within ${timeoutMs} ms`);
        await wait(Math.min(250, remaining));
    }
}

function isEqual(a, b) {
    return Number.isNaN(a) && Number.isNaN(b) || JSON.stringify(a) === JSON.stringify(b);
}

function formatValue(value) {
    return Number.isNaN(value) ? 'NaN' : JSON.stringify(value);
}

function createApi(baseUrl = DEFAULT_API, fetchImpl = globalThis.fetch) {
    async function request(method, route, body, signal, uncancellableMutation = false) {
        let response;
        try {
            const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)])
                : uncancellableMutation ? undefined : AbortSignal.timeout(10000);
            response = await fetchImpl(new URL(route, baseUrl), {
                method,
                headers: body === undefined ? {} : { 'content-type': 'application/json' },
                body: body === undefined ? undefined : JSON.stringify(body),
                signal: requestSignal,
                redirect: 'error'
            });
        } catch (error) {
            throw new Error(`Test GX API ${method} ${route} failed: ${error.message}`);
        }
        const text = await response.text();
        let data;
        try { data = text ? JSON.parse(text) : null; } catch { data = text; }
        if (!response.ok) throw new Error(`Test GX API ${method} ${route} returned ${response.status}: ${JSON.stringify(data)}`);
        return data;
    }
    const api = {
        getIdentity: () => request('GET', '/identity'),
        getState: signal => request('GET', '/state', undefined, signal),
        getWrites: signal => request('GET', '/writes', undefined, signal),
        getSolax: signal => request('GET', '/solax', undefined, signal),
        post: (route, body = {}, signal, uncancellableMutation = false) =>
            request('POST', route, body, signal, uncancellableMutation)
    };
    realApiClients.add(api);
    return api;
}

function runCompose(command, options = {}) {
    const composeDir = options.composeDir || __dirname;
    const project = options.project || process.env.TEST_GX_COMPOSE_PROJECT || 'test-gx';
    const args = ['compose', '-p', project, '-f', 'docker-compose.yml'];
    if (process.env.TEST_GX_COMPOSE_OVERRIDE) args.push('-f', process.env.TEST_GX_COMPOSE_OVERRIDE);
    args.push(...command);
    return runDocker(args, {
        cwd: composeDir,
        timeout: 60_000,
        env: { ...process.env,
            ...(options.faketime === undefined ? {} : { TEST_GX_FAKETIME: options.faketime }),
            TEST_GX_HOUR_BUDGET: options.hourBudget === undefined ? '' : String(Number(options.hourBudget)),
            TEST_GX_FAKE_MONOTONIC: options.fakeMonotonic ? '1' : '0' },
    });
}

function localHttpPort(value, label) {
    let url;
    try { url = new URL(value); }
    catch { throw new ScenarioFixtureError(`${label} must be an HTTP loopback URL`); }
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' ||
        url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
        throw new ScenarioFixtureError(`${label} must be an HTTP loopback URL without credentials or a path`);
    }
    const port = Number(url.port || 80);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new ScenarioFixtureError(`${label} must specify a valid local port`);
    }
    return port;
}

async function assertSolaxFixtureIsolation({ baseUrl = DEFAULT_API, adminUrl = DEFAULT_ADMIN,
    api = createApi(baseUrl), compose = runCompose, project = process.env.TEST_GX_COMPOSE_PROJECT || 'test-gx' } = {}) {
    const apiPort = localHttpPort(baseUrl, 'Test GX API');
    const adminPort = localHttpPort(adminUrl, 'Test GX admin endpoint');
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(project) || !process.env.TEST_GX_COMPOSE_OVERRIDE) {
        throw new ScenarioFixtureError('SolaX scenarios require a named Test GX project and fixture Compose override');
    }
    const config = JSON.parse(compose(['config', '--format', 'json'], { project }));
    const services = config.services || {};
    const networks = config.networks || {};
    const nodeRedNetworks = Object.keys(services.nodered?.networks || {});
    const venusNetworks = Object.keys(services.venus?.networks || {});
    const gatewayNetworks = Object.keys(services['fixture-gateway']?.networks || {});
    if (!services.nodered || !services.venus || !services['fixture-gateway'] || networks.default?.internal !== true ||
        nodeRedNetworks.length !== 1 || nodeRedNetworks[0] !== 'default' ||
        venusNetworks.length !== 1 || venusNetworks[0] !== 'default' ||
        gatewayNetworks.length !== 2 || !gatewayNetworks.includes('default') || !gatewayNetworks.includes('fixture-ingress') ||
        services.nodered.ports?.length || services.venus.ports?.length ||
        services.nodered.environment?.VICTRON_SOLAX_HOST !== 'venus' ||
        services.nodered.environment?.NODE_RED_DBUS_ADDRESS !== 'venus:3000') {
        throw new ScenarioFixtureError('Selected Compose project is not the isolated synthetic Test GX fixture');
    }
    let containers;
    const listing = compose(['ps', '--format', 'json'], { project }).trim();
    try {
        const parsed = listing.startsWith('[') ? JSON.parse(listing)
            : listing.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
        containers = Array.isArray(parsed) ? parsed : [parsed];
    } catch (error) {
        throw new ScenarioFixtureError(`Could not verify live Test GX containers: ${error.message}`);
    }
    const networkName = name => networks[name]?.name || `${project}_${name}`;
    const byService = new Map(containers.map(container => [container.Service, container]));
    const expectedNetworks = {
        nodered: [networkName('default')],
        venus: [networkName('default')],
        'fixture-gateway': [networkName('default'), networkName('fixture-ingress')]
    };
    if (!Object.entries(expectedNetworks).every(([service, expected]) => {
        const container = byService.get(service);
        const attached = String(container?.Networks || '').split(',').map(name => name.trim()).filter(Boolean).sort();
        return container?.Project === project && container.State === 'running' &&
            JSON.stringify(attached) === JSON.stringify([...expected].sort());
    })) {
        throw new ScenarioFixtureError('Synthetic Test GX Node-RED, Venus emulator, and fixture gateway must all be running');
    }
    const gatewayPublishers = byService.get('fixture-gateway').Publishers || [];
    if (!Array.isArray(gatewayPublishers) || containers.some(container => container.Service !== 'fixture-gateway' &&
        container.Publishers?.some(publisher => Number.isInteger(publisher.PublishedPort) && publisher.PublishedPort > 0))) {
        throw new ScenarioFixtureError('Only the selected fixture gateway may publish Test GX ports');
    }
    for (const [targetPort, expectedPort, label] of [[1881, adminPort, 'admin'], [8081, apiPort, 'API']]) {
        const published = gatewayPublishers.some(publisher => publisher.TargetPort === targetPort &&
            publisher.PublishedPort === expectedPort && publisher.URL === '127.0.0.1' && publisher.Protocol === 'tcp');
        if (!published) {
            throw new ScenarioFixtureError(`Test GX ${label} endpoint does not match the selected fixture project's loopback port`);
        }
    }
    const identity = await api.getIdentity();
    if (identity?.kind !== 'test-gx-solax-emulator' || identity.version !== 1) {
        throw new ScenarioFixtureError('Test GX API endpoint did not identify the synthetic SolaX emulator');
    }
}

function hourBudgetFixtureProgress(start, usedWh) {
    const hour = new Date(start);
    hour.setMinutes(0, 0, 0);
    const second = Math.floor((start - hour) / 1000) - 1;
    if (!Number.isFinite(second) || second < 0) throw new Error('Hour budget checkpoint must precede the scenario start within the same hour');
    return { hour: hour.getTime(), second, allowanceWh: 1950, factor: 1, usedWh, samples: second + 1,
        maxW: 5601, missSeconds: 0, satSeconds: 0, staleSeconds: 0, topLoads: [], lastMeasuredW: 5600 };
}

async function seedHourBudgetCheckpoint(scenario) {
    if (process.env.TEST_GX_BACKUP ||
        path.resolve(process.env.TEST_GX_COMPOSE_OVERRIDE || '.') !== path.join(__dirname, 'docker-compose.fixture.yml')) {
        throw new Error('Hour budget checkpoint seeding requires the synthetic fixture override');
    }
    const runNode = (script, ...args) => runCompose(['run', '--rm', '--no-deps', '-T', '--entrypoint', 'node', 'nodered', '-e', script, ...args]);
    const dir = '/data/home/nodered/grid-control-logs/grid-hour-budget';
    const file = `${dir}/progress.json`;
    const snapshot = JSON.parse(runNode(`
const fs = require('node:fs');
const file = ${JSON.stringify(file)};
let saved = { exists: false };
if (fs.existsSync(file)) saved = { exists: true, content: fs.readFileSync(file).toString('base64'), mode: fs.statSync(file).mode & 511 };
process.stdout.write(JSON.stringify(saved));
`));
    const restore = async () => runNode(`
const fs = require('node:fs');
const file = ${JSON.stringify(file)};
const dir = ${JSON.stringify(dir)};
const saved = JSON.parse(process.argv[1]);
if (saved.exists) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, Buffer.from(saved.content, 'base64'), { mode: saved.mode });
    fs.chmodSync(file, saved.mode);
} else if (fs.existsSync(file)) fs.unlinkSync(file);
`, JSON.stringify(snapshot));
    try {
        // Resolve the hour in the Node-RED container's timezone, not the runner's.
        runCompose(['run', '--rm', '--no-deps', '-T', '--entrypoint', 'node', 'nodered', '-e', `
const fs = require('node:fs');
const dir = ${JSON.stringify(dir)};
const makeProgress = ${hourBudgetFixtureProgress.toString()};
const progress = makeProgress(new Date(process.argv[1]), Number(process.argv[2]));
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(${JSON.stringify(file)}, JSON.stringify({ progress }));
`, scenario.faketime.slice(1, 20).replace(' ', 'T'), String(scenario.controller.checkpointUsedWh)]);
    } catch (error) {
        try { await restore(); } catch (restoreError) { throw new AggregateError([error, restoreError], 'Could not seed or restore the hour-budget checkpoint'); }
        throw error;
    }
    return { restore };
}

function setFaketime(value, options = {}) {
    runCompose(['up', '-d', '--no-build', '--no-deps', '--force-recreate', 'nodered'], { ...options, faketime: value || '' });
}

function stopNodeRed(options = {}) {
    runCompose(['stop', 'nodered'], options);
}

function createAdmin(baseUrl = DEFAULT_ADMIN, fetchImpl = globalThis.fetch,
    wait = ms => new Promise(resolve => setTimeout(resolve, ms))) {
    async function request(method, route, body, headers = {}, signal, uncancellableMutation = false) {
        const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)])
            : uncancellableMutation ? undefined : AbortSignal.timeout(10000);
        const response = await fetchImpl(new URL(route, baseUrl), {
            method,
            headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: requestSignal,
            redirect: 'error'
        });
        if (!response.ok) throw new Error(`Node-RED ${method} ${route} returned ${response.status}: ${await response.text()}`);
        const text = await response.text();
        if (!text) return null;
        try { return JSON.parse(text); } catch { return text; }
    }
    const admin = {
        async ready(signal) { await request('GET', '/flows', undefined, {}, signal); },
        async solaxMode(mode, signal, uncancellableMutation = false) {
            return request('POST', '/inject/solax-clock', {
                __user_inject_props__: [
                    { p: 'topic', v: 'solax-ui', vt: 'str' },
                    { p: 'payload', v: JSON.stringify({ mode, confirmed: true }), vt: 'json' }
                ]
            }, {}, signal, uncancellableMutation);
        },
        async solaxRestart(signal, uncancellableMutation = false) {
            return request('POST', '/inject/solax-clock', {
                __user_inject_props__: [
                    { p: 'topic', v: 'solax-restart-ui', vt: 'str' },
                    { p: 'payload', v: JSON.stringify({ confirmed: true }), vt: 'json' }
                ]
            }, {}, signal, uncancellableMutation);
        },
        async anenjiUi(payload, signal, uncancellableMutation = false) {
            return request('POST', '/inject/anenji-clock', {
                __user_inject_props__: [
                    { p: 'topic', v: 'anenji-ui', vt: 'str' },
                    { p: 'payload', v: JSON.stringify(payload), vt: 'json' }
                ]
            }, {}, signal, uncancellableMutation);
        },
        async deployElapsed() {
            const route = `/context/node/${DEPLOY_GATE}/${DEPLOY_KEY}`;
            const response = await fetchImpl(new URL(route, baseUrl), { signal: AbortSignal.timeout(10000), redirect: 'error' });
            if (!response.ok) throw new Error(`Node-RED GET ${route} returned ${response.status}`);
            const now = Date.parse(response.headers.get('date'));
            const encoded = (await response.json())?.msg;
            const deployed = typeof encoded === 'string' && /^\d+$/.test(encoded) ? Number(encoded) : NaN;
            if (!Number.isSafeInteger(deployed) || deployed <= 0) throw new Error(`Missing or invalid fixture deploy timestamp: ${DEPLOY_KEY}`);
            if (!Number.isFinite(now) || now < deployed) throw new Error(`Invalid fake wall time for ${DEPLOY_KEY}`);
            return now - deployed;
        },
        async verifyDeployed(signal) {
            try {
                await assertNoTemporaryFlows(request);
                const response = await request('GET', '/flows', undefined, {}, signal);
                return assertFunctionHashes(Array.isArray(response) ? response : response.flows);
            } catch (error) {
                throw new ScenarioCleanupError([error], error.message);
            }
        },
        async verifyControllerInputs(inputs) {
            const cached = [
                ['batt_v', 'batteryVoltage', Number],
                ['consumed_ah', 'batteryConsumedAh', value => Math.abs(value)],
                ['pv_w', 'pvChargerPowerW', value => Math.max(0, value)]
            ].filter(([input]) => Object.hasOwn(inputs, input));
            const cache = cached.length ? decodeContext(
                await request('GET', '/context/flow/995ac4ed6222a706/gridSensorCache'), 'gridSensorCache') : undefined;
            for (const [input, key, normalize] of [
                ...cached,
                ['grid_w', 'gridPowerW', Number],
                ['load_w', 'acLoadPowerW', value => Math.max(0, value)]
            ]) {
                if (!Object.hasOwn(inputs, input)) continue;
                let actual;
                if (input === 'grid_w' || input === 'load_w') {
                    const encoded = await request('GET', `/context/node/e4766632305fb432/${key}`);
                    if (encoded?.format === 'number') actual = Number(encoded.msg);
                } else actual = cache?.[key]?.value;
                assert.ok(Number.isFinite(actual), `Controller has not received ${input}`);
                const expected = normalize(inputs[input]);
                const dither = input === 'grid_w' ? inputs.grid_sample_dither_w
                    : input === 'load_w' ? inputs.load_sample_dither_w : undefined;
                const tolerance = Math.abs(dither ?? 0);
                assert.ok(Math.abs(actual - expected) <= tolerance,
                    `Controller received stale ${input}: expected ${expected} ± ${tolerance}, received ${actual}`);
            }
        },
        // Node-RED returns a context value as a JSON string; a large value comes back cut off, which is an error here.
        async readContext(scope, id, key, signal) {
            const encoded = await request('GET', `/context/${scope}/${id}/${key}`, undefined, {}, signal);
            if (!encoded || encoded.format === 'undefined' || typeof encoded.msg !== 'string') return undefined;
            try { return JSON.parse(encoded.msg); } catch {
                throw new Error(`Cannot read ${scope} context ${key}: value is not complete JSON (${encoded.format})`);
            }
        },
        preserveSettings: () => preserveSettings(request, wait),
        preserveController: scenario => preserveController(request, wait, scenario),
        async injectRoomAction(topic, payload, target) {
            const id = randomBytes(8).toString('hex');
            const sensor = topic === 'model' ? {
                id: randomBytes(8).toString('hex'), type: 'function', name: 'Synthetic Stue sensor',
                func: "msg.payload = {temperatureSensors:[{key:'test-only-stue:Temperature',name:'stue / Temperature',value:msg.payload,t:Date.now(),online:true}]}; return msg;",
                outputs: 1, x: 340, y: 80, wires: [[target]]
            } : null;
            const flow = await request('POST', '/flow', { label: 'Temporary Test GX scenario Rooms action', nodes: [{
                id, type: 'inject', name: 'Rooms action', props: [{ p: 'payload' }, { p: 'topic', vt: 'str' }],
                payload: JSON.stringify(payload), payloadType: 'json', topic,
                once: true, onceDelay: 0.1, repeat: '', crontab: '',
                x: 120, y: 80, wires: [[sensor?.id || target]]
            }, ...(sensor ? [sensor] : [])] });
            if (!flow || typeof flow.id !== 'string') throw new Error('Node-RED did not return the temporary room action flow id');
            try {
                const deployed = await request('GET', `/flow/${flow.id}`);
                const inject = deployed.nodes?.find(node => node.name === 'Rooms action' && node.type === 'inject');
                if (!inject) throw new Error('Node-RED did not deploy the room action inject node');
                // Let the deploy-time inject fire without relying on the editor's /inject route.
                await wait(1000);
            } finally {
                await request('DELETE', `/flow/${flow.id}`);
            }
        },
        async loadSettings(settings, keepInject = false) {
            const inject = randomBytes(8).toString('hex');
            const flow = {
                label: 'Temporary Test GX scenario settings',
                nodes: [{
                    id: inject, type: 'inject', name: 'Load scenario settings',
                    props: [{ p: 'payload' }, { p: 'topic', vt: 'str' }],
                    payload: '{}', payloadType: 'json', topic: 'ui',
                    repeat: '', crontab: '', once: false, onceDelay: 0.1,
                    x: 120, y: 80, wires: [['hpa-fn-01']]
                }]
            };
            const created = await request('POST', '/flow', flow);
            if (!created || typeof created.id !== 'string') throw new Error('Node-RED did not return the temporary flow id');
            const restore = async () => {
                await request('DELETE', `/flow/${created.id}`);
                await wait(6000);
            };
            let retained = false;
            try {
                const deployed = await request('GET', `/flow/${created.id}`);
                const node = deployed.nodes && deployed.nodes.find(item => item.name === 'Load scenario settings' && item.type === 'inject');
                if (!node) throw new Error('Node-RED did not deploy the scenario settings inject node');
                await wait(6000);
                const actions = [
                    ...(settings.heatCurve || settings.heat || settings.dhw || settings.dhwLastDone || settings.dhwLastEnd ? [{ topic: 'load', payload: {
                        master: false,
                        ...(settings.heatCurve ? { heatCurve: settings.heatCurve } : {}),
                        ...(settings.heat ? { heat: settings.heat } : {}),
                        ...(settings.dhw ? { dhw: settings.dhw } : {}),
                        ...(settings.dhwLastDone ? { dhwLastDone: settings.dhwLastDone } : {}),
                        ...(settings.dhwLastEnd ? { dhwLastEnd: settings.dhwLastEnd } : {})
                    } }] : []),
                    { topic: 'ui', payload: { action: 'master', on: false } },
                    { topic: 'ui', payload: { action: 'modeAll', mode: 'off' } },
                    { topic: 'ui', payload: { action: 'mode', id: 'dhw', mode: 'off' } },
                    { topic: 'ui', payload: { action: 'mode', id: 'heat', mode: 'off' } },
                    ...Object.entries(settings.modes || {}).map(([id, mode]) => ({ topic: 'ui', payload: { action: 'mode', id, mode } })),
                    { topic: 'ui', payload: { action: 'master', on: settings.master === true } }
                ];
                const injectAction = ({ topic, payload }) =>
                    request('POST', `/inject/${node.id}`, {
                        __user_inject_props__: [
                            { p: 'payload', v: JSON.stringify(payload), vt: topic === 'load' ? 'str' : 'json' },
                            { p: 'topic', v: topic, vt: 'str' }
                        ]
                    });
                for (const action of actions) {
                    await injectAction(action);
                    await wait(200);
                }
                if (keepInject) {
                    retained = true;
                    return { apply: payload => injectAction({ topic: 'ui', payload }), restore };
                }
            } finally {
                if (!retained) await restore();
            }
        }
    };
    realAdminClients.add(admin);
    return admin;
}

function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
        const finish = () => {
            signal?.removeEventListener('abort', abort);
            resolve();
        };
        const timer = setTimeout(finish, ms);
        const abort = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', abort);
            reject(signal.reason);
        };
        if (signal?.aborted) abort();
        else signal?.addEventListener('abort', abort, { once: true });
    });
}

async function waitForPending(pending) {
    while (pending.size) await Promise.allSettled([...pending]);
}

// Propagate cancellation to transports and track underlying work until it has settled.
function abortable(target, signal, pending = new Set()) {
    if (!signal) return target;
    const awaitMutation = new Set(['post', 'solaxMode', 'solaxRestart', 'anenjiUi']);
    return Object.fromEntries(Object.entries(target).map(([key, value]) => [key, typeof value !== 'function' ? value
        : (...args) => {
            signal.throwIfAborted();
            const mutation = awaitMutation.has(key);
            const operation = Promise.resolve().then(() => {
                signal.throwIfAborted();
                return value.apply(target, mutation ? [...args, undefined, true] : [...args, signal]);
            });
            pending.add(operation);
            operation.then(() => pending.delete(operation), () => pending.delete(operation));
            if (mutation) return operation;
            return new Promise((resolve, reject) => {
                const onAbort = () => reject(signal.reason);
                signal.addEventListener('abort', onAbort, { once: true });
                operation.then(resolve, reject)
                    .finally(() => signal.removeEventListener('abort', onAbort));
            });
        }]));
}

async function waitReady(api, timeoutMs = 120000, signal) {
    const end = Date.now() + timeoutMs;
    let lastError;
    while (Date.now() < end) {
        signal?.throwIfAborted();
        try { await api.getState(); return; } catch (error) {
            signal?.throwIfAborted();
            lastError = error;
            await sleep(1000, signal);
        }
    }
    throw new Error(`Test GX emulator did not become ready: ${lastError ? lastError.message : 'timeout'}`);
}

async function applyActions(api, actions) {
    for (const [pathName, value] of Object.entries(actions.inputs || {})) {
        await api.post('/set', { path: pathName, value });
    }
    for (const [pathName, mode] of Object.entries(actions.fail || {})) {
        await api.post('/fail', { path: pathName, mode });
    }
    for (const [pathName, seconds] of Object.entries(actions.stale || {})) {
        await api.post('/stale', { path: pathName, seconds });
    }
}

async function runScenario(scenario, options = {}) {
    validateScenario(scenario);
    const signal = options.signal;
    const rawAdmin = options.admin || createAdmin(options.adminUrl);
    const rawClock = options.setFaketime || setFaketime;
    // Cleanup uses raw handles after all scenario operations have settled.
    const rawApi = options.api || createApi(options.baseUrl);
    const solax = scenario.steps.some(step => step.expect.solax);
    const mockedSolaxClients = options.testOnlyAllowMockedSolax === true && options.api && options.admin &&
        !realApiClients.has(options.api) && !realAdminClients.has(options.admin);
    if (solax && !mockedSolaxClients) {
        await assertSolaxFixtureIsolation({ baseUrl: options.baseUrl, adminUrl: options.adminUrl,
            api: rawApi, compose: options.compose, project: options.project });
    }
    const pendingOperations = new Set();
    const api = abortable(rawApi, signal, pendingOperations);
    // preserveSettings, preserveController and loadSettings must finish so restore() always runs; only ready is open-ended.
    const abortableAdmin = abortable(rawAdmin, signal, pendingOperations);
    const admin = { ...rawAdmin, ready: abortableAdmin.ready, verifyDeployed: abortableAdmin.verifyDeployed,
        readContext: abortableAdmin.readContext, solaxMode: abortableAdmin.solaxMode,
        solaxRestart: abortableAdmin.solaxRestart, anenjiUi: abortableAdmin.anenjiUi };
    const clock = abortable({ clock: rawClock }, signal, pendingOperations).clock;
    const rawWait = options.wait || ((ms, waitSignal) => sleep(ms, waitSignal));
    const wait = abortable({ wait: rawWait }, signal, pendingOperations).wait;
    if (options.waitReady !== false) await waitReady({ getState: admin.ready }, options.readyTimeoutMs, signal);
    await admin.verifyDeployed();
    let saved;
    let heating;
    let controller;
    let checkpointRestore;
    let controllerSettingsApplied = false;
    let failure;
    let stopped = false;
    let activeStep;
    const anenjiUi = scenario.steps.some(step => step.anenjiUi);
    const rate = faketimeRate(scenario.faketime);
    const hourBudget = scenario.controller?.hourBudget === true;
    const fakeMonotonic = hourBudget && rate === 60;
    let restoreEmulatorClock = false;
    let solaxTargetVerified = false;
    let safeToRestartNodeRed = false;
    let solaxStartupCursor;
    let solaxRestoreStartupCursor;
    let solaxCleanupAuditError;
    let solaxTraceCursorForCleanup;
    try {
        if (scenario.controller) {
            if (options.waitReady !== false) await waitReady(api, options.readyTimeoutMs, signal);
            await (options.stopNodeRed || stopNodeRed)();
            stopped = true;
            await api.post('/reset', { outputs: true });
            const resetState = await api.getState();
            if (solax) solaxStartupCursor = solaxCursor(await api.getSolax());
            const baseline = resetState.outputs;
            for (const [service, outputPath, value] of [
                ['settings', '/Settings/SystemSetup/MaxChargeCurrent', -1],
                ['settings', '/Settings/CGwacs/AcPowerSetPoint', 0],
                ['vebus', '/Ac/In/1/CurrentLimit', 25]
            ]) {
                assert.equal(baseline?.find(output => output.service === service && output.path === outputPath)?.value,
                    value, `Emulator /reset did not restore ${service} ${outputPath} before Node-RED startup`);
            }
            safeToRestartNodeRed = true;
            await applyActions(api, scenario.initial || {});
            if (scenario.controller.checkpointUsedWh !== undefined) {
                const checkpoint = await (options.seedHourBudgetCheckpoint || seedHourBudgetCheckpoint)(scenario);
                checkpointRestore = typeof checkpoint === 'function' ? checkpoint : checkpoint?.restore;
            }
        } else if (solax) {
            await (options.stopNodeRed || stopNodeRed)();
            stopped = true;
            await api.post('/reset', {});
            solaxStartupCursor = solaxCursor(await api.getSolax());
            safeToRestartNodeRed = true;
        }
        if (fakeMonotonic) {
            restoreEmulatorClock = true;
            await api.post('/clock', { rate });
        }
        await clock(scenario.faketime, {
            hourBudget: scenario.controller && hourBudget,
            ...(fakeMonotonic ? { fakeMonotonic } : {})
        });
        stopped = false;
        if (options.waitReady !== false) {
            await waitReady(api, options.readyTimeoutMs, signal);
            await waitReady({ getState: admin.ready }, options.readyTimeoutMs, signal);
        }
        if (solax) assertNoSolaxStartupOff(await api.getSolax(), solaxStartupCursor);
        if (solax) {
            await admin.verifyDeployed();
            solaxTargetVerified = true;
        }
        if (scenario.settings || scenario.controller || anenjiUi) {
            saved = await admin.preserveSettings();
            if (scenario.settings) heating = await admin.loadSettings(scenario.settings, scenario.steps.some(step => step.heating));
            if (scenario.controller) {
                controller = await admin.preserveController(scenario);
            }
        }
        if (!scenario.controller) {
            if (!solax) await api.post('/reset', {});
            await applyActions(api, scenario.initial || {});
        }

        const solaxStart = solax ? await api.getSolax() : null;
        const solaxBaseline = solaxStart?.count ?? 0;
        const solaxRestart = scenario.steps.some(step => step.solaxRestart === true);
        const solaxTraceEvents = [];
        const solaxTraceWrites = [];
        let solaxRestartTraceStart = null;
        let solaxTraceCursor = solaxStart && solaxCursor(solaxStart);
        solaxTraceCursorForCleanup = solaxTraceCursor;
        const captureSolaxTrace = snapshot => {
            const events = solaxEventHistorySince(snapshot, solaxTraceCursor, true);
            const writes = solaxWriteHistorySince(snapshot, solaxTraceCursor, true);
            const rejected = solaxRejectedWritesSince(snapshot, solaxTraceCursor, true);
            if (rejected.length) {
                throw new ScenarioFixtureError(`SolaX emulator rejected write attempts: ${JSON.stringify(rejected)}`);
            }
            solaxTraceEvents.push(...events);
            solaxTraceWrites.push(...writes);
            solaxTraceCursor = solaxCursor(snapshot);
            solaxTraceCursorForCleanup = solaxTraceCursor;
        };
        const start = Date.now();
        let inputs = { ...scenario.initial?.inputs };
        let cursor = scenario.controller ? (await api.getWrites()).length : 0;
        const readLog = async () => (await admin.readContext('node', AUTOMATIONS_NODE, 'log')) || [];
        const readTick = async id => {
            const count = await admin.readContext('node', id + GATE_SUFFIX, TICK_COUNT_KEY);
            if (count === undefined) return 0;
            if (!Number.isSafeInteger(count) || count < 0) throw new Error(`Invalid tick counter for ${id}`);
            return count;
        };
        let logSeen = scenario.steps.some(step => step.expect.log) ? logSnapshot(await readLog()) : undefined;
        for (const [index, step] of scenario.steps.entries()) {
            activeStep = index + 1;
            const offset = parseDuration(step.when, 'when');
            const elapsed = step.fromDeploy ? await admin.deployElapsed() : 0;
            if (step.fromDeploy && elapsed > offset) {
                throw new Error(`${scenario.name} step ${index + 1}: missed deploy-relative observation window`);
            }
            const due = (step.fromDeploy ? Date.now() : start) + (offset - elapsed) / rate;
            if (due > Date.now()) await wait(due - Date.now());
            const ticks = step.expect.ticks || [];
            const tickCounts = await Promise.all(ticks.map(readTick));
            const before = step.expect.if_changed ? await api.getState() : undefined;
            if (scenario.controller && !controllerSettingsApplied) {
                await controller.apply({ protection: scenario.controller.protection || {} });
                controllerSettingsApplied = true;
            }
            const solaxBefore = solax ? await api.getSolax() : null;
            if (solaxBefore) captureSolaxTrace(solaxBefore);
            if (step.gridExercise) await controller.gridExercise(step.gridExercise);
            await applyActions(api, step);
            inputs = { ...inputs, ...step.inputs };
            for (let i = 0; i < (step.anenjiRepeat ?? 1); i++) {
                if (i) {
                    const delay = due + i * 30000 / rate - Date.now();
                    if (delay > 0) await wait(delay);
                }
                for (const sample of step.anenji || []) await api.post('/mqtt', sample);
            }
            if (step.anenjiUi) await admin.anenjiUi(step.anenjiUi);
            const solaxFixtureResult = step.solaxFixture ? await api.post('/solax', step.solaxFixture) : null;
            const offlineBaseline = solaxFixtureResult?.offlineBaseline;
            if (step.solaxFixture?.offline === true && !offlineBaseline) {
                throw new ScenarioFixtureError('SolaX fixture did not return an atomic offline write baseline');
            }
            const solaxBeforeMode = step.solaxMode ? await api.getSolax() : null;
            if (solaxBeforeMode) {
                captureSolaxTrace(solaxBeforeMode);
                await admin.solaxMode(step.solaxMode);
            }
            if (step.solaxRestart) {
                const restartBaseline = await api.getSolax();
                captureSolaxTrace(restartBaseline);
                solaxRestartTraceStart ??= { eventSequence: restartBaseline.eventSequence,
                    writeSequence: restartBaseline.writeSequence, count: restartBaseline.count };
                await admin.solaxRestart();
            }
            if (step.controller) await controller.apply(step.controller);
            if (step.heating) await heating.apply(step.heating);
            if (step.rooms) await admin.injectRoomAction('rooms-set', step.rooms, 'rooms-ui-input');
            const readStuaSettings = step.expect.stua && typeof step.stua === 'string'
                ? () => admin.readContext('node', 'stua-model', 'settings') : null;
            const stuaSettingsBefore = readStuaSettings ? await readStuaSettings() : undefined;
            if (typeof step.stua === 'string') await admin.injectRoomAction('stua-action', step.stua, 'stua-ui');
            else if (step.stua !== undefined) await admin.injectRoomAction('model', step.stua, 'stua-model');
            const settle = parseDuration(step.settle === undefined ? '12s' : step.settle, 'settle');
            if (settle) await wait(settle / rate);
            if (step.waitForSolaxRestart) {
                await waitForSolaxRestart(admin, parseDuration(step.waitForSolaxRestart.timeout, 'SolaX restart timeout'), wait,
                    async () => {
                        const snapshot = await api.getSolax();
                        captureSolaxTrace(snapshot);
                        return solaxHoldAfterNormalRead(solaxTraceEvents);
                    });
            }
            if (scenario.controller && options.waitReady !== false) await admin.verifyControllerInputs(inputs);
            const solaxSnapshot = solax ? await api.getSolax() : null;
            if (solaxSnapshot) captureSolaxTrace(solaxSnapshot);
            const writes = await api.getWrites();
            if (step.expect.anenjiWrites) {
                assertWrites(writes.slice(cursor).filter(write => write.service === 'solar_assistant'),
                    step.expect.anenjiWrites, scenario.name, index + 1);
            }
            const current = scenarioWrites(writes.slice(cursor), scenario);
            cursor = writes.length;
            // Fixture failures must not be masked by a scenario's expected production failure.
            await Promise.all(ticks.map(async (id, i) => {
                if (await readTick(id) <= tickCounts[i]) {
                    throw new Error(`${scenario.name} step ${index + 1}: gated inject ${id} did not forward a tick during the observation window`);
                }
            }));
            const finalState = step.expect.if_changed || step.expect.outputs ? await api.getState() : undefined;
            if (step.expect.if_changed) {
                assertChangedWrites(current, step.expect.writes, before, finalState, scenario.name, index + 1);
            } else if (step.expect.writes) assertWrites(current, step.expect.writes, scenario.name, index + 1);
            if (step.expect.maxWriteDelay !== undefined) {
                // /state and /writes use the same unfaked emulator clock.
                const delayMs = (current[0].ts - before.now) * 1000;
                if (!Number.isFinite(delayMs)) throw new Error('State or write timestamp is missing from emulator API');
                const limitMs = parseDuration(step.expect.maxWriteDelay, 'maxWriteDelay');
                const timing = `${scenario.name} step ${index + 1}: D-Bus write after ${(delayMs / 1000).toFixed(2)} real s`;
                if (delayMs < 0 || delayMs > limitMs) {
                    throw new ScenarioAssertionError(`${timing}; expected a new write within ${limitMs / 1000} s`);
                }
                options.onTiming?.(timing);
            }
            if (step.expect.outputs) assertOutputs(finalState, step.expect.outputs, scenario.name, index + 1);
            if (step.expect.log) {
                const log = await readLog();
                assertLog(newLogEvents(log, logSeen), step.expect.log, scenario.name, index + 1);
                logSeen = logSnapshot(log);
            } else if (logSeen) logSeen = logSnapshot(await readLog());
            if (step.expect.view) {
                assertView(await admin.readContext('flow', AUTOMATIONS_FLOW, 'dhwView'), step.expect.view, scenario.name, index + 1);
            }
            if (step.expect.anenji) {
                assertView(await admin.readContext('node', 'anenji-model', 'lastView'),
                    step.expect.anenji, scenario.name, index + 1);
            }
            if (step.expect.solax) {
                const fixture = solaxSnapshot;
                const modeTransition = step.solaxMode === 'Off' || step.solaxMode === 'Test';
                const writeBaseline = offlineBaseline ?? (modeTransition ? solaxBeforeMode : solaxBefore);
                const writeHistory = solaxWriteHistorySince(fixture, writeBaseline,
                    step.expect.solax.some(item => item.path === 'releaseQuietS' ||
                        item.path === 'writeHistory' || item.path.startsWith('writeHistory.')));
                const transitionEvents = modeTransition ? solaxEventHistorySince(fixture, solaxBeforeMode, true) : [];
                const releases = transitionEvents.filter(event => event.kind === 'write' && event.release === true);
                const release = releases.at(-1);
                const writesAfterRelease = release && transitionEvents.filter(event =>
                    event.eventSequence > release.eventSequence &&
                    (event.kind === 'write' || event.kind === 'rejected-write')).length;
                const restartStepWrites = solaxRestartTraceStart
                    ? solaxTraceWrites.filter(write => write.sequence > solaxRestartTraceStart.writeSequence) : [];
                const runtime = await admin.readContext('node', 'solax-model', 'solaxRuntime');
                assertView({
                    status: await admin.readContext('flow', AUTOMATIONS_FLOW, 'solaxStatus'),
                    writes: fixture.count - solaxBaseline, stepWrites: fixture.count - writeBaseline.count,
                    rejectedStepWrites: solaxRejectedWritesSince(fixture, writeBaseline, true).length,
                    restartStepWritesCount: solaxRestartTraceStart ? fixture.count - solaxRestartTraceStart.count : 0,
                    writeHistory,
                    releaseWrites: releases.length, writesAfterRelease,
                    releaseQuietS: release ? fixture.leaseClockS - release.at : undefined,
                    ioHistory: solaxTraceEvents,
                    holdAfterNormalObserved: solaxHoldAfterNormalRead(solaxTraceEvents),
                    runMode2BeforeHold: solaxRunMode2BeforeHold(solaxTraceEvents),
                    restartStepWriteHistory: restartStepWrites,
                    fc06Writes: solaxTraceWrites.filter(write => write.fc === 6),
                    last: fixture.last, target: fixture.target, deliveredW: fixture.deliveredW, peakGridW: fixture.peakGridW,
                    leaseRemainingBeforeModeS: solaxBeforeMode?.leaseRemainingS,
                    leaseRemainingAtOfflineS: offlineBaseline?.leaseRemainingS,
                    leaseRemainingS: fixture.leaseRemainingS, leaseEndElapsedS: fixture.leaseEndElapsedS,
                    ...solaxHistoryMetrics(fixture.history),
                    decision: runtime?.decision
                }, step.expect.solax, scenario.name, index + 1);
            }
            if (step.expect.rooms) {
                const rooms = await admin.readContext('node', 'rooms-model', 'rooms');
                const heater = await admin.readContext('node', 'rooms-model', 'heater');
                assertView({ rooms, heater }, step.expect.rooms, scenario.name, index + 1);
            }
            if (step.expect.stua) {
                assertView(await admin.readContext('node', 'stua-model', 'disabledView'), step.expect.stua, scenario.name, index + 1);
                if (readStuaSettings && !isEqual(await readStuaSettings(), stuaSettingsBefore)) {
                    throw new ScenarioAssertionError(`${scenario.name} step ${index + 1}: disabled Stua action changed saved settings`);
                }
            }
            if (step.expect.bms) {
                assertView(await admin.readContext('flow', AUTOMATIONS_FLOW, BMS_VIEW), step.expect.bms, scenario.name, index + 1);
            }
            if (step.expect.grid) {
                const keys = [...new Set(step.expect.grid.map(item => item.path.split('.')[0]))];
                const values = await Promise.all(keys.map(key => admin.readContext('node',
                    ['gridFeedbackAlarm', 'gridTrackingView', 'gridLiveView', 'gridBudgetPlan', 'gridBudgetLastHour'].includes(key)
                        ? 'e4766632305fb432' :
                        key === 'gridLoopHealth' ? 'grid-loop-health-01' : GRID_BOOKKEEPING, key)));
                assertView(Object.fromEntries(keys.map((key, i) => [key, values[i]])), step.expect.grid, scenario.name, index + 1);
            }
        }
        if (solax) {
            captureSolaxTrace(await api.getSolax());
            assertSolaxFc06AllowList(solaxTraceWrites);
            assertSolaxFc06RestartScope(solaxTraceWrites, solaxRestartTraceStart?.writeSequence);
            if (solaxRestart) {
                const restartEvents = solaxTraceEvents.filter(event => event.eventSequence > solaxRestartTraceStart.eventSequence);
                const restartWrites = solaxTraceWrites.filter(write => write.sequence > solaxRestartTraceStart.writeSequence);
                assertSolaxRestartTrace(restartEvents, restartWrites);
                assertSolaxLeaseRefresh(solaxTraceWrites);
            }
        }
    } catch (error) {
        if (error instanceof ScenarioAssertionError) error.step = activeStep;
        failure = error;
        throw error;
    } finally {
        await waitForPending(pendingOperations);
        const errors = [];
        let unsafeToRestoreClock = false;
        if (restoreEmulatorClock) {
            try { await rawApi.post('/clock', { rate: 1 }); } catch (error) { errors.push(error); }
        }
        if (anenjiUi && saved) {
            try { await rawAdmin.anenjiUi({ action: 'mode', mode: 'Test' }); } catch (error) { errors.push(error); }
        }
        for (const state of [heating, controller, saved]) {
            if (state) {
                try { await state.restore(); } catch (error) { errors.push(error); }
            }
        }
        if (!stopped) {
            try { await rawAdmin.verifyDeployed(); } catch (error) { errors.push(error); }
        }
        if (solax && solaxTargetVerified && errors.length === 0) {
            try { await rawAdmin.solaxMode('Off'); } catch (error) { errors.push(error); }
        }
        if (solax || checkpointRestore) {
            try {
                if (!stopped) {
                    await (options.stopNodeRed || stopNodeRed)();
                    stopped = true;
                }
                safeToRestartNodeRed = false;
            } catch (error) { errors.push(error); }
            if (stopped && solax) {
                if (solaxTraceCursorForCleanup) {
                    try {
                        const finalFixture = await rawApi.getSolax();
                        const cleanupWrites = solaxWriteHistorySince(finalFixture, solaxTraceCursorForCleanup, true);
                        const rejected = solaxRejectedWritesSince(finalFixture, solaxTraceCursorForCleanup, true);
                        if (rejected.length) {
                            throw new ScenarioFixtureError(`SolaX emulator rejected writes during cleanup: ${JSON.stringify(rejected)}`);
                        }
                        if (cleanupWrites.some(write => write.fc === 6)) {
                            throw new ScenarioAssertionError(`Unexpected SolaX FC06 writes during cleanup: ${JSON.stringify(cleanupWrites)}`);
                        }
                    } catch (error) {
                        solaxCleanupAuditError = error;
                        errors.push(error);
                    }
                }
                try {
                    await rawApi.post('/reset', {});
                    const fixture = await rawApi.getSolax();
                    if (!fixture.systemOn || fixture.holdOffAfterOn || fixture.useMode !== 0 || fixture.offline ||
                        fixture.rejectedWriteHistory?.length) {
                        throw new Error('SolaX emulator did not reset to a clean, powered-on state');
                    }
                    solaxRestoreStartupCursor = solaxCursor(fixture);
                    const onlyCleanupAuditFailed = solaxCleanupAuditError &&
                        errors.every(error => error === solaxCleanupAuditError);
                    safeToRestartNodeRed = solaxTargetVerified && (errors.length === 0 || onlyCleanupAuditFailed);
                } catch (error) { errors.push(error); }
            }
            if (stopped && checkpointRestore) {
                try { await checkpointRestore(); }
                catch (error) { errors.push(error); }
            }
            if (stopped && !solax && checkpointRestore) safeToRestartNodeRed = errors.length === 0;
        }
        const onlyCleanupAuditFailed = solaxCleanupAuditError && errors.every(error => error === solaxCleanupAuditError);
        if (stopped && safeToRestartNodeRed && (errors.length === 0 || onlyCleanupAuditFailed)) {
            try {
                await rawClock('');
                stopped = false;
                if (options.waitReady !== false) await waitReady({ getState: rawAdmin.ready }, options.readyTimeoutMs);
                await rawAdmin.verifyDeployed();
                if (solaxRestoreStartupCursor) {
                    assertNoSolaxStartupOff(await rawApi.getSolax(), solaxRestoreStartupCursor);
                }
                options.onClockRestored?.();
            } catch (error) {
                errors.push(error);
                unsafeToRestoreClock = true;
                safeToRestartNodeRed = false;
                try {
                    await (options.stopNodeRed || stopNodeRed)();
                    stopped = true;
                } catch (stopError) { errors.push(stopError); }
            }
        }
        if (errors.length) {
            if (failure) errors.unshift(failure);
            const cleanupError = new ScenarioCleanupError(errors, errors.map(error => error.message).join('; '));
            if (unsafeToRestoreClock || errors.length || stopped && !safeToRestartNodeRed) {
                cleanupError.unsafeToRestoreClock = true;
            }
            throw cleanupError;
        }
        if ((unsafeToRestoreClock || stopped && !safeToRestartNodeRed) && failure) failure.unsafeToRestoreClock = true;
    }
}

function xmlEscape(value) {
    return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function junitXml(results) {
    const counts = {
        tests: results.length,
        failures: results.filter(r => r.status === 'fail').length,
        skipped: results.filter(r => r.status === 'expected_fail').length
    };
    const cases = results.map(result => {
        const base = `  <testcase classname="test-gx" name="${xmlEscape(result.name)}" time="${(result.durationMs / 1000).toFixed(3)}">`;
        if (result.status === 'fail') return `${base}<failure message="${xmlEscape(result.message)}">${xmlEscape(result.message)}</failure></testcase>`;
        if (result.status === 'expected_fail') return `${base}<skipped message="expected_fail: ${xmlEscape(result.reference)}">${xmlEscape(result.message)}</skipped></testcase>`;
        return `${base}</testcase>`;
    });
    return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="test-gx-scenarios" tests="${counts.tests}" failures="${counts.failures}" skipped="${counts.skipped}" expected_failures="${counts.skipped}">\n${cases.join('\n')}\n</testsuite>\n`;
}

async function runScenarios(scenarios, options = {}) {
    const results = [];
    let shifted = false;
    let unsafeToRestoreClock = false;
    const setClock = options.setFaketime || setFaketime;
    try {
        for (const scenario of scenarios) {
            const started = Date.now();
            const progress = options.onProgress && setInterval(() => options.onProgress({
                name: scenario.name, durationMs: Date.now() - started
            }), 60000);
            let cleanupFailed = false;
            const timeoutMs = options.scenarioTimeoutMs ?? DEFAULT_SCENARIO_TIMEOUT_MS;
            const graceMs = options.cleanupGraceMs ?? DEFAULT_CLEANUP_GRACE_MS;
            const abort = new AbortController();
            let timer;
            let graceTimer;
            let running;
            try {
                running = runScenario(scenario, {
                    ...options, signal: abort.signal,
                    setFaketime: async (value, clockOptions) => { shifted = true; await setClock(value, clockOptions); },
                    onClockRestored: () => { shifted = false; options.onClockRestored?.(); }
                });
                running.catch(() => {});
                await Promise.race([running, new Promise((resolve, reject) => {
                    timer = setTimeout(() => reject(new ScenarioTimeoutError(
                        `scenario timed out after ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
                })]);
                if (scenario.expected_fail) {
                    results.push({
                        name: scenario.name,
                        status: 'fail',
                        message: `unexpected pass for expected_fail scenario (${scenario.expected_fail})`,
                        durationMs: Date.now() - started
                    });
                } else {
                    results.push({ name: scenario.name, status: 'pass', durationMs: Date.now() - started });
                }
            } catch (error) {
                cleanupFailed = error instanceof ScenarioCleanupError;
                if (cleanupFailed || error.unsafeToRestoreClock) unsafeToRestoreClock = true;
                let stopError;
                if (isDockerUnavailable(error)) stopError = error;
                if (error instanceof ScenarioTimeoutError) {
                    abort.abort(error);
                    const outcome = await Promise.race([
                        running.then(() => 'done', cause => cause),
                        new Promise(resolve => { graceTimer = setTimeout(() => resolve('grace'), graceMs); })
                    ]);
                    if (outcome === 'grace') {
                        unsafeToRestoreClock = true;
                        stopError = new Error(`Scenario "${scenario.name}" timed out and its cleanup did not finish within ${Math.round(graceMs / 1000)} s; stopping the run because the stack was not restored`);
                    } else if (outcome instanceof ScenarioCleanupError) {
                        cleanupFailed = true;
                        if (outcome.unsafeToRestoreClock) unsafeToRestoreClock = true;
                    } else if (outcome?.unsafeToRestoreClock) {
                        unsafeToRestoreClock = true;
                    }
                }
                const expected = scenario.expected_fail && error instanceof ScenarioAssertionError &&
                    (scenario.expected_fail_step === undefined || error.step === scenario.expected_fail_step);
                results.push({
                    name: scenario.name,
                    status: expected ? 'expected_fail' : 'fail',
                    reference: expected ? scenario.expected_fail : undefined,
                    message: error.message,
                    durationMs: Date.now() - started
                });
                if (stopError) {
                    if (options.onResult) options.onResult(results.at(-1));
                    stopError.results = results;
                    throw stopError;
                }
            } finally {
                clearTimeout(timer);
                clearTimeout(graceTimer);
                if (progress) clearInterval(progress);
            }
            if (options.onResult) options.onResult(results.at(-1));
            if (cleanupFailed || unsafeToRestoreClock) break;
        }
    } finally {
        if (shifted && !unsafeToRestoreClock && options.restoreFaketime !== false) await setClock('');
    }
    return results;
}

function loadScenarios(directory = SCENARIOS) {
    const origins = new Map();
    return fs.readdirSync(directory).filter(name => /\.ya?ml$/i.test(name)).sort().flatMap(name => {
        const fullPath = path.join(directory, name);
        const value = parseYaml(fs.readFileSync(fullPath, 'utf8'));
        const items = Array.isArray(value) ? value : [value];
        return items.map((scenario, index) => {
            const source = `${name}${items.length > 1 ? ` item ${index + 1}` : ''}`;
            validateScenario(scenario, source);
            if (origins.has(scenario.name)) {
                throw new Error(`Duplicate scenario name "${scenario.name}" in ${source} and ${origins.get(scenario.name)}`);
            }
            origins.set(scenario.name, source);
            // Source file for --file; non-enumerable so it is never sent to the emulator.
            Object.defineProperty(scenario, 'file', { value: name, enumerable: false });
            return scenario;
        });
    });
}

function trivialScenario() {
    return {
        name: 'trivial scenario runner smoke',
        faketime: '@2026-11-16 12:00:00',
        steps: [{ when: '0s', settle: '0s', expect: { writes: [] } }]
    };
}

async function main(args = process.argv.slice(2), overrides = {}) {
    const options = { baseUrl: DEFAULT_API };
    let selfTest = false;
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--junit') options.junitPath = args[++i];
        else if (args[i] === '--scenario') options.scenarioName = args[++i];
        else if (args[i] === '--suite') {
            options.suite = args[++i];
            if (!['charging', 'heatpump'].includes(options.suite)) throw new Error('--suite must be charging or heatpump');
        }
        else if (args[i] === '--file') options.files = String(args[++i] || '').split(',').map(s => s.trim()).filter(Boolean);
        else if (args[i] === '--api') options.baseUrl = args[++i];
        else if (args[i] === '--self-test') selfTest = true;
        else throw new Error(`Unknown argument: ${args[i]}`);
    }
    let scenarios = selfTest ? [trivialScenario()] : loadScenarios();
    if (options.suite) scenarios = scenarios.filter(scenario => Boolean(scenario.controller) === (options.suite === 'charging'));
    if (options.files) {
        const known = new Set(scenarios.map(s => s.file));
        const missing = options.files.filter(f => !known.has(f));
        if (missing.length) throw new Error(`--file: no scenario file ${missing.join(', ')}`);
        scenarios = scenarios.filter(s => options.files.includes(s.file));
    }
    if (options.scenarioName) scenarios = scenarios.filter(s => s.name === options.scenarioName);
    if (!scenarios.length) throw new Error(`No scenarios selected${options.scenarioName ? ` for ${options.scenarioName}` : ''}`);

    if (!selfTest && !overrides.setFaketime) runDocker(['info', '--format', '{{.ServerVersion}}']);
    if (selfTest) {
        const api = {
            post: async () => ({ ok: true }),
            getState: async () => ({}),
            getWrites: async () => []
        };
        options.api = api;
        options.admin = { verifyDeployed: async () => {} };
        options.waitReady = false;
        options.setFaketime = async () => {};
        options.restoreFaketime = false;
    }
    const { scenarios: injectedScenarios, ...injectedOptions } = overrides;
    if (injectedScenarios) scenarios = injectedScenarios;
    Object.assign(options, injectedOptions);
    options.onResult = result => console.log(
        `${result.status === 'pass' ? 'PASS' : result.status === 'expected_fail' ? 'EXPECTED_FAIL' : 'FAIL'} ${result.name}${result.message ? `: ${result.message}` : ''}`);
    options.onProgress = result => console.log(`RUNNING ${result.name}: ${Math.floor(result.durationMs / 60000)} real min elapsed`);
    options.onTiming = timing => console.log(`TIMING ${timing}`);
    let results;
    let stopError;
    try { results = await runScenarios(scenarios, options); } catch (error) {
        if (!error.results) throw error;
        stopError = error;
        results = error.results;
    }
    const junitPath = options.junitPath || process.env.TEST_GX_JUNIT || DEFAULT_JUNIT;
    fs.mkdirSync(path.dirname(path.resolve(junitPath)), { recursive: true });
    fs.writeFileSync(junitPath, junitXml(results), 'utf8');
    let counts = { pass: 0, fail: 0, expected_fail: 0 };
    for (const result of results) {
        counts[result.status]++;
    }
    console.log(`Scenarios: ${counts.pass} passed, ${counts.fail} failed, ${counts.expected_fail} expected_fail; JUnit: ${junitPath}`);
    if (stopError) throw stopError;
    if (counts.fail) process.exitCode = 1;
}

if (require.main === module) {
    main().catch(error => {
        console.error(error.message);
        process.exitCode = isDockerUnavailable(error) ? 2 : 1;
    });
}

module.exports = {
    hourBudgetFixtureProgress,
    ScenarioAssertionError,
    ScenarioFixtureError,
    assertWrites,
    scenarioWrites,
    assertChangedWrites,
    assertOutputs,
    assertLog,
    assertView,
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
    waitForSolaxRestart,
    newLogEvents,
    logSnapshot,
    createAdmin,
    createApi,
    faketimeRate,
    junitXml,
    loadScenarios,
    main,
    parseDuration,
    parseYaml,
    runScenario,
    runScenarios,
    setFaketime,
    stopNodeRed,
    trivialScenario,
    validateScenario
};
