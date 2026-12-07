'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { buildDigest } = require('../tools/gx/monitor-24h');

const END = Date.parse('2026-12-08T00:00:00Z');
const H = 3600000, START = END - 24 * H;
const report = (input = {}) => buildDigest({ log: [], deploys: [], perf: [], cpu: [], ...input }, END).text;
const log = (at, line) => ({ at, line });
const node = 'Battery + Grid Controller';
const sample = (at, since, calls, totalMs, extra = {}) => ({ at, since, nodes: [{ name: node, calls, totalMs }], ...extra });

test('digest reports new groups without sending log bodies, source data or out-of-window errors', () => {
    const rows = [
        log(START - 24 * H, '[info] oldest'),
        log(START - 1, '[error] [function:Battery + Grid Controller] ETIMEDOUT'),
        log(START, '[error] [function:Battery + Grid Controller] ETIMEDOUT secret body'),
        log(START + 10, '[error] [private@example.invalid] TypeError secret body'),
        log(START + 20, '[info] quoted [error] EACCES'),
        log(START + 30, '[error] [function:Create graph output] ReferenceError'),
        log(END, '[error] ENOENT')
    ];
    const text = report({ log: rows });
    assert.match(text, /Node-RED errors: 3/);
    assert.match(text, /Unrecognized source: TYPEERROR \(new\)/);
    assert.match(text, /Battery \+ Grid Controller: ETIMEDOUT \(also seen in previous window\)/);
    assert.match(text, /Create graph output: REFERENCEERROR \(new\)/);
    assert.doesNotMatch(text, /private@|secret body|EACCES|ENOENT/);
    assert.match(report({ log: rows.slice(3, 4) }), /not seen in available prior log/);
});

test('digest uses comparable node deltas, half-day OS CPU and memory, and deduplicates stall snapshots', () => {
    const at = START + H;
    const stalls = [{ at, delayMs: 1800, node }, { at: at + 1, delayMs: 1100, node: 'untrusted' }];
    const perf = [
        sample(at, START, 100, 2000, { stalls, memoryUsage: { rss: 128 * 1048576, heapUsed: 20 * 1048576 } }),
        sample(at + 600000, START, 110, 2500, { stalls }),
        sample(at + 1200000, at, 600, 20000),
        sample(END - H, at, 700, 40000, { memoryUsage: { rss: 144 * 1048576, heapUsed: 22 * 1048576 } })
    ];
    const deploys = [{ samples: [{ at, status: 'WARN', checks: [{ id: 'outdoor', level: 'WARN', detail: 'never mailed' }] }] }];
    const text = report({ perf, deploys, cpu: [{ at, cpuPct: 4 }, { at: END - H, cpuPct: 8 }, { at: END, cpuPct: 300 }] });
    assert.match(text, /latest WARN/);
    assert.match(text, /WARN: Outdoor average recovered/);
    assert.match(text, /OS CPU: 4\.0 .* → 8\.0 /);
    assert.match(text, /RSS: 128\.0 .* → 144\.0 /);
    assert.match(text, /V8 heap used: 20\.0 .* → 22\.0 /);
    assert.match(text, /events\): 2; largest 1800 ms/);
    assert.match(text, /Battery \+ Grid Controller: 0\.50 s/);
    assert.doesNotMatch(text, /never mailed|untrusted/);
    assert.match(report(), /OS CPU: unavailable → unavailable/);
});

test('CLI reads the staged format across rotated logs and fails before producing mail on invalid input', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-digest-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const logs = path.join(dir, 'node-red');
    fs.mkdirSync(logs);
    const tai = at => '@' + ((1n << 62n) + 10n + BigInt(at / 1000)).toString(16) + '00000000';
    fs.writeFileSync(path.join(logs, `${tai(START)}.s`), `${tai(START)} [error] [function:Battery + Grid Controller] ENOENT\n`);
    fs.writeFileSync(path.join(logs, 'current'), `${tai(START + H)} [error] [function:Battery + Grid Controller] ENOENT\n`);
    fs.writeFileSync(path.join(dir, 'post-deploy-health.json'), '{"deploys":[]}');
    const perf = path.join(dir, 'perf-2026-12-07.jsonl');
    fs.writeFileSync(perf, JSON.stringify(sample(START, START, 1, 1)) + '\n');
    const args = [path.resolve(__dirname, '../tools/gx/monitor-24h.js'), dir, new Date(END).toISOString()];
    const mail = JSON.parse(execFileSync(process.execPath, args, { encoding: 'utf8' }));
    assert.match(mail.subject, /2026-12-08 UTC/);
    assert.match(mail.text, /Node-RED errors: 2/);
    const fixedClock = path.join(dir, 'fixed-clock.cjs');
    fs.writeFileSync(fixedClock, `Date.now = () => ${END + 9 * H};\n`);
    const defaultWindow = JSON.parse(execFileSync(process.execPath,
        ['--require', fixedClock, ...args.slice(0, 2)], { encoding: 'utf8' }));
    assert.deepEqual(defaultWindow, mail);
    fs.appendFileSync(perf, 'private test data\n');
    const failed = spawnSync(process.execPath, args, { encoding: 'utf8' });
    assert.equal(failed.status, 1);
    assert.equal(failed.stdout, '');
    assert.match(failed.stderr, /perf-2026-12-07\.jsonl:2: invalid JSON/);
    assert.doesNotMatch(failed.stderr, /private test data/);
});
