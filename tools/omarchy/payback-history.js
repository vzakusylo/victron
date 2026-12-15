#!/usr/bin/env node
'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..', '..');

const readSource = file => fs.readFileSync(path.join(root, file), 'utf8');
const source = readSource('48 Payback model.js');
const startMarker = '// Start of the shared calculator';
const endMarker = '// End of the shared calculator';
const start = source.indexOf(startMarker);
const end = source.indexOf(endMarker);
if (start < 0 || end <= start) throw new Error('Payback calculator boundaries not found');
const calculator = new Function(`
${source.slice(start, end)}
${readSource('lib/history/payback-artifact.js')}
return { cleanSettings, parseEnergyLine, packHours, compute, HOUR_FIELDS,
    PAYBACK_ARTIFACT, PAYBACK_MAX_BYTES, validPaybackArtifact };
`)();

// Sent as source over SSH. Read only the fixed history and settings paths.
function collect() {
    const fs = require('node:fs');
    const logDir = '/data/home/nodered/grid-control-logs';
    const configFile = '/data/home/nodered/grid-control-config/payback.json';
    const capturedAt = Date.now();
    let remaining = 32 * 1024 * 1024;
    function read(filename) {
        const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        try {
            const stat = fs.fstatSync(fd);
            if (!stat.isFile() || stat.size > Math.min(remaining, 8 * 1024 * 1024)) throw new Error('Payback input size/type limit');
            const bytes = Buffer.alloc(stat.size);
            for (let offset = 0; offset < bytes.length;) {
                const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
                if (!count) throw new Error('Payback input changed during capture');
                offset += count;
            }
            remaining -= bytes.length;
            return bytes.toString('utf8');
        } finally { fs.closeSync(fd); }
    }
    const files = {};
    for (const entry of fs.readdirSync(logDir, { withFileTypes: true })) {
        if (entry.isFile() && /^energy-(?:\d{4}-\d{2}\.csv|\d{4}-\d{2}-\d{2}\.log)$/.test(entry.name)) {
            files[entry.name] = read(`${logDir}/${entry.name}`);
        }
    }
    let config = '';
    try { config = read(configFile); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    process.stdout.write(JSON.stringify({ capturedAt, files, config }));
}

function aggregate({ capturedAt, files, config }) {
    const { cleanSettings, parseEnergyLine, packHours, compute, HOUR_FIELDS } = calculator;
    const hours = {};
    const names = Object.keys(files).sort();
    for (const [mode, pattern] of [['CSV', /^energy-....-..\.csv$/], ['LOG', /^energy-....-..-..\.log$/]]) {
        for (const name of names.filter(name => pattern.test(name))) {
            for (const line of files[name].split(/\r?\n/)) parseEnergyLine(hours, line, mode);
        }
    }
    const settings = cleanSettings(config.trim() ? JSON.parse(config) : null);
    const series = packHours(hours);
    return { version: 1, capturedAt, settingsKey: JSON.stringify(settings), hoursCount: series.length / HOUR_FIELDS,
        calculated: compute(series, settings, capturedAt) };
}

const { PAYBACK_ARTIFACT } = calculator;

function publish(text, fs = require('node:fs')) {
    const temporary = `${PAYBACK_ARTIFACT}.${require('node:crypto').randomUUID()}.tmp`;
    const fd = fs.openSync(temporary, 'wx', 0o644);
    try {
        try {
            fs.writeFileSync(fd, text);
            fs.fchmodSync(fd, 0o644);
        } finally { fs.closeSync(fd); }
        fs.renameSync(temporary, PAYBACK_ARTIFACT);
    } catch (error) {
        fs.rmSync(temporary, { force: true });
        throw error;
    }
}

function ssh(target, identity, input, maxBuffer) {
    return execFileSync('ssh', ['-T', '-i', identity, '-o', 'IdentitiesOnly=yes',
        '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=5',
        '--', target, 'node -'], { input, encoding: 'utf8', timeout: 60_000, maxBuffer });
}

function main(env) {
    const { PAYBACK_READ_TARGET, PAYBACK_READ_KEY, PAYBACK_PUBLISH_TARGET, PAYBACK_PUBLISH_KEY, TZ } = env;
    if (![PAYBACK_READ_TARGET, PAYBACK_READ_KEY, PAYBACK_PUBLISH_TARGET, PAYBACK_PUBLISH_KEY, TZ].every(Boolean)) {
        throw new Error('Set PAYBACK_READ_TARGET, PAYBACK_READ_KEY, PAYBACK_PUBLISH_TARGET, PAYBACK_PUBLISH_KEY and TZ');
    }
    new Intl.DateTimeFormat('en', { timeZone: TZ });
    const snapshot = JSON.parse(ssh(PAYBACK_READ_TARGET, PAYBACK_READ_KEY, `(${collect})();`, 72 * 1024 * 1024));
    const artifact = aggregate(snapshot);
    const text = JSON.stringify(artifact);
    if (Buffer.byteLength(text) > calculator.PAYBACK_MAX_BYTES || !calculator.validPaybackArtifact(artifact, Date.now())) {
        throw new Error('Payback artifact failed freshness, size or schema validation');
    }
    ssh(PAYBACK_PUBLISH_TARGET, PAYBACK_PUBLISH_KEY,
        `const PAYBACK_ARTIFACT = ${JSON.stringify(PAYBACK_ARTIFACT)};\n(${publish})(${JSON.stringify(text)});`, 64 * 1024);
}

if (require.main === module) {
    try { main(process.env); }
    catch (error) {
        console.error('Omarchy Payback refresh failed:', error.message);
        process.exitCode = 1;
    }
}

module.exports = { aggregate, publish };
