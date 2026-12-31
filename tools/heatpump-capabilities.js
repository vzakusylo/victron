#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const zlib = require('node:zlib');
const { decode } = require('./heatpump-decode');

// Takes exactly one local file: hp1 hourly data or a headerless CSV with these columns.
// The first three state letters are HP, valve, and bypass. Exclusion counts are overlapping;
// every rejected row stays out of the operating ranges. Nothing here joins files or gaps.
const GAP_S = 90;
const QUIET_S = 15 * 60;
const DP125_RANGE = [15, 55];
const DECIMAL = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const FLAT_COLUMNS = ['time', 'st', '1', '2', '5', '15', '101', '102', '103', '104', '108', '112', '115', '116', '125', '132', '133', '134', 'v1', 'b1'];
const REQUIRED = ['15', '112', '115', '116', '125', '132'];
const EXCLUSIONS = ['missing_status', 'stale_hp', 'stale_valve', 'stale_bypass', 'missing_values', 'invalid_values',
    'fault', 'defrost', 'defrost_recovery', 'unknown_context', 'bypass_on', 'power_off', 'non_heat_mode', 'compressor_stopped'];

function localEpoch(text, file, line) {
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text)) throw new Error(`${file}: invalid timestamp on line ${line}`);
    const [date, clock] = text.split(' '), [year, month, day] = date.split('-').map(Number), [hour, minute, second] = clock.split(':').map(Number);
    const at = Date.UTC(year, month - 1, day, hour, minute, second);
    const check = new Date(at);
    if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day ||
        check.getUTCHours() !== hour || check.getUTCMinutes() !== minute || check.getUTCSeconds() !== second) {
        throw new Error(`${file}: invalid timestamp on line ${line}`);
    }
    return at / 1000;
}

function* flatRows(text, file) {
    const lines = String(text).split(/\r?\n/);
    yield { boundary: true };
    for (let i = 0; i < lines.length; i++) {
        if (!lines[i]) continue;
        const cells = lines[i].split(',');
        if (cells.length !== FLAT_COLUMNS.length) throw new Error(`${file}: malformed CSV row on line ${i + 1}`);
        const values = Object.fromEntries(FLAT_COLUMNS.slice(1).map((column, index) => [column, cells[index + 1]]));
        yield { at: localEpoch(cells[0], file, i + 1), values };
    }
}

function* hp1Rows(text, file) {
    validateHp1Structure(text, file);
    let malformed = false, sections = 0, line = 0;
    for (const row of decode(text, file, () => { malformed = true; })) {
        if (!row.time) {
            sections++;
            yield { boundary: true };
            continue;
        }
        line++;
        let at;
        try { at = localEpoch(row.time, file, line); }
        catch { throw new Error(`${file}: malformed or empty hp1 data`); }
        yield { at, values: row.values };
    }
    if (!sections || malformed) throw new Error(`${file}: malformed or empty hp1 data`);
}

function validateHp1Structure(text, file) {
    let columns = null;
    for (const line of String(text).split(/\r?\n/)) {
        if (!line) continue;
        if (line.startsWith('#hp1 ')) {
            const header = line.match(/^#hp1 (\d{4}-\d{2}-\d{2}) (\d{2}) cols=(.*)$/);
            if (!header || Number(header[2]) > 23) throw new Error(`${file}: malformed or empty hp1 data`);
            columns = header[3].split(',');
            if (columns[0] !== 't' || columns.some(column => !column) || new Set(columns).size !== columns.length) {
                throw new Error(`${file}: malformed or empty hp1 data`);
            }
            continue;
        }
        if (!columns || line.split(',').length > columns.length) throw new Error(`${file}: malformed or empty hp1 data`);
    }
}

function numeric(values, key) {
    const value = values[key];
    if (value === undefined || value === null || String(value).trim() === '') return null;
    const text = String(value).trim();
    if (!DECIMAL.test(text)) return NaN;
    // Reject precision that could round an invalid readback onto a valid boundary.
    if (text.includes('.')) {
        const fraction = text.split('.')[1].replace(/0+$/, '');
        if (fraction.length > (['15', '132'].includes(key) ? 0 : 10)) return NaN;
    }
    const parsed = Number(text);
    const normalized = text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text;
    return Number.isFinite(parsed) && String(parsed) === normalized ? parsed : NaN;
}

function binary(values, key) {
    const value = values[key];
    if (value === true || value === 1 || value === '1' || value === 'true') return true;
    if (value === false || value === 0 || value === '0' || value === 'false') return false;
    return value === undefined || value === null || String(value).trim() === '' ? null : NaN;
}

function range() { return { min: null, max: null }; }
function updateRange(target, value) {
    target.min = target.min === null ? value : Math.min(target.min, value);
    target.max = target.max === null ? value : Math.max(target.max, value);
}

function runningStats() {
    return { samples: 0, p22OffSamples: 0, currentA: range(), frequencyHz: range() };
}

function analyzeSamples(samples) {
    const result = {
        samples: 0,
        sections: 0,
        gapsOver90s: 0,
        flatCsvColumns: FLAT_COLUMNS.slice(),
        exclusionCountsMayOverlap: true,
        settings: { samples: 0, dp125C: { ...range(), changes: 0 }, p22: { on: 0, off: 0, changes: 0 } },
        running: { heating: runningStats(), dhw: runningStats() },
        exclusions: Object.fromEntries(EXCLUSIONS.map(reason => [reason, 0])),
        interpretation: 'Observed readbacks only; not proof of command response, a rated capability limit, or causation.'
    };
    let prevAt = null, guardAt = null, lastDefrost = null, previousSettings = null;
    const exclude = (at, resetTrust, ...reasons) => {
        for (const reason of reasons) result.exclusions[reason]++;
        previousSettings = null;
        if (resetTrust) {
            guardAt = null;
            lastDefrost = null;
        }
    };

    for (const row of samples) {
        if (row.boundary) {
            result.sections++;
            guardAt = null; lastDefrost = null; previousSettings = null;
            continue;
        }
        result.samples++;
        if (!Number.isFinite(row.at)) throw new Error('Invalid sample timestamp');
        if (prevAt !== null) {
            const delta = row.at - prevAt;
            if (delta <= 0) throw new Error('Samples must be chronological across all sections');
            if (delta > GAP_S) {
                result.gapsOver90s++;
                guardAt = row.at;
                lastDefrost = null;
                previousSettings = null;
            }
        } else {
            guardAt = row.at;
        }
        prevAt = row.at;

        const state = typeof row.values.st === 'string' ? row.values.st : '';
        if (state.length < 3) {
            exclude(row.at, true, 'missing_status');
            continue;
        }
        const stale = ['hp', 'valve', 'bypass'].filter((_, i) => state[i] !== 'C').map(role => `stale_${role}`);
        if (stale.length) {
            exclude(row.at, true, ...stale);
            continue;
        }

        const values = Object.fromEntries(REQUIRED.map(key => [key, numeric(row.values, key)]));
        const power = binary(row.values, '1'), valve = binary(row.values, 'v1'), bypass = binary(row.values, 'b1');
        const workMode = typeof row.values['5'] === 'string' ? row.values['5'].trim().toLowerCase() : '';
        if (Object.values(values).some(value => value === null) || power === null || valve === null || bypass === null || !workMode) {
            exclude(row.at, true, 'missing_values');
            continue;
        }
        if (Object.values(values).some(value => !Number.isFinite(value) || value < 0) ||
            values['125'] < DP125_RANGE[0] || values['125'] > DP125_RANGE[1] || !Number.isSafeInteger(values['15']) ||
            typeof power !== 'boolean' || typeof valve !== 'boolean' || typeof bypass !== 'boolean' || !['heat', 'cool', 'wth'].includes(workMode)) {
            exclude(row.at, true, 'invalid_values');
            continue;
        }

        const p22 = values['132'];
        if (p22 !== 0 && p22 !== 1) {
            exclude(row.at, true, 'invalid_values');
            continue;
        }
        const fault = values['15'], current = values['112'], hz = values['115'], fan = values['116'];
        if (fault > 0) {
            exclude(row.at, true, 'fault');
            continue;
        }
        guardAt ??= row.at; // Start on the first trustworthy sample after a rejection.
        if (fan === 0 && hz > 30) {
            lastDefrost = row.at;
            exclude(row.at, false, 'defrost');
            continue;
        }
        const recovering = lastDefrost !== null && row.at - lastDefrost < QUIET_S;
        const contextUnknown = guardAt !== null && row.at - guardAt < QUIET_S;
        if (recovering || contextUnknown) {
            exclude(row.at, false, ...(recovering ? ['defrost_recovery'] : []), ...(contextUnknown ? ['unknown_context'] : []));
            continue;
        }
        if (bypass) {
            exclude(row.at, false, 'bypass_on');
            continue;
        }

        const dp125 = values['125'];
        result.settings.samples++;
        updateRange(result.settings.dp125C, dp125);
        result.settings.p22[p22 === 1 ? 'on' : 'off']++;
        if (previousSettings) {
            if (previousSettings.dp125 !== dp125) result.settings.dp125C.changes++;
            if (previousSettings.p22 !== p22) result.settings.p22.changes++;
        }
        previousSettings = { dp125, p22 };

        if (!power) {
            result.exclusions.power_off++;
            continue;
        }
        if (hz === 0) {
            result.exclusions.compressor_stopped++;
            continue;
        }
        if ((valve && workMode !== 'heat' && workMode !== 'wth') || (!valve && workMode !== 'heat')) {
            result.exclusions.non_heat_mode++;
            continue;
        }
        const stats = valve ? result.running.dhw : result.running.heating;
        stats.samples++;
        if (p22 === 0) stats.p22OffSamples++;
        updateRange(stats.currentA, current);
        updateRange(stats.frequencyHz, hz);
    }
    if (!result.samples) throw new Error('No samples found');
    return result;
}

function analyzeText(text, file = 'input.csv') {
    const rows = String(text).startsWith('#hp1 ') || String(text).includes('\n#hp1 ')
        ? hp1Rows(text, file)
        : flatRows(text, file);
    return analyzeSamples(rows);
}

function main(args) {
    if (args.length !== 1 || !/\.csv(?:\.gz)?$/i.test(args[0])) {
        throw new Error('Usage: node tools/heatpump-capabilities.js <one-file.csv[.gz]>');
    }
    let input = fs.readFileSync(args[0]);
    if (args[0].toLowerCase().endsWith('.gz')) input = zlib.gunzipSync(input);
    process.stdout.write(JSON.stringify(analyzeText(input.toString('utf8'), args[0]), null, 2) + '\n');
}

module.exports = { analyzeText, analyzeSamples };

if (require.main === module) {
    try { main(process.argv.slice(2)); }
    catch (error) {
        console.error('FAIL  ' + error.message);
        process.exitCode = 1;
    }
}
