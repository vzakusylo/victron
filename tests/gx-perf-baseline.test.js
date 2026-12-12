'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { PassThrough } = require('node:stream');
const { collect, descendants, markdown, memoryStatus, parseArgs, parseStat, sampleDelayMs, samplerTimeoutMs } =
    require('../tools/gx/perf-baseline');
const { correlate } = require('../tools/perf/correlate');

const env = { GX_SSH_HOST: 'root@gx.example', GX_SSH_KEY_PATH: 'private-test-key-path' };

test('parses Linux stat including punctuation in comm and finds only Node-RED descendants', () => {
    const p = parseStat('123 (node ) red) S 5 0 0 0 0 0 0 0 0 0 13 7 0 0 0 0 0 0 456');
    assert.deepEqual(p, { pid: 123, name: 'node ) red', parent: 5, cpuTicks: 20, id: '123:456' });
    assert.throws(() => parseStat('123 (broken) S'), /Invalid \/proc stat/);
    assert.deepEqual(descendants([p, { pid: 124, parent: 123, id: '124:457' },
        { pid: 125, parent: 42, id: '125:458' }], 5), ['123:456', '124:457']);
});

function fakeSsh(handler) {
    return (command, args) => {
        assert.equal(command, 'ssh');
        assert.ok(args.includes('StrictHostKeyChecking=yes'));
        const child = Object.assign(new EventEmitter(), {
            stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough()
        });
        child.kill = () => {
            child.stdout.end();
            child.emit('close', null, 'SIGTERM');
        };
        let input = '';
        child.stdin.on('data', chunk => { input += chunk; });
        child.stdin.on('end', () => handler(child, args, input));
        return child;
    };
}

function outputPath(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-perf-test-'));
    const output = path.join(dir, 'samples.jsonl');
    t.after(() => {
        if (fs.existsSync(output)) fs.unlinkSync(output);
        fs.rmdirSync(dir);
    });
    return output;
}

test('streams a verified SSH run and reports CPU, RSS slope, spawns and percentiles', async t => {
    const samples = Array.from({ length: 7 }, (_, i) => ({
        atS: i * 10, cpuTicks: 100 + 50 * i, rssKiB: (100 + i) * 1024,
        children: i === 0 ? ['11:100'] : i < 4 ? ['11:100', '12:200'] : ['12:300'],
        adminTtfbMs: [100, 8, 3, 5, 6, 4, 7][i], memoryKiB: { RssAnon: (90 + i) * 1024 }
    }));
    const { summary } = await collect({ minutes: 1, output: outputPath(t) }, env, fakeSsh((child, args, input) => {
        assert.deepEqual(args.slice(-2), ['root@gx.example', 'node -']);
        assert.match(input, /sampleRemote\(60, 10\)/);
        assert.doesNotThrow(() => new Function(input));
        child.stdout.end([{ hz: 100, durationS: 60 }, ...samples].map(p => JSON.stringify(p)).join('\n') + '\n');
        child.emit('close', 0);
    }));
    assert.deepEqual(summary, {
        partial: false, durationS: 60, intervalS: 10, sampleCount: 7, cpuPct: 5,
        rssSlopeMiBPerHour: 360, rssAnonStartMiB: 90, rssAnonEndMiB: 96,
        rssMeanMiB: 103, rssMaxMiB: 106, observedSpawns: 2, observedSpawnsPerHour: 120,
        adminTtfbMsP50: 6, adminTtfbMsP95: 100
    });
    assert.match(markdown(summary), /\| complete \| 5\.00 \| 103\.00 \| 106\.00 \| 360\.00 \| 90\.00 \| 96\.00 \|/);
});

test('real sampler output passes streamed validation and joins numeric-PID perf snapshots', async t => {
    let ms = 0;
    const at = Date.UTC(2026, 11, 12);
    const modules = {
        'node:fs': {
            readdirSync: file => file === '/proc' ? ['123'] : [],
            readFileSync: file => {
                if (file === '/proc/123/stat') {
                    const fields = Array(20).fill(0);
                    fields[0] = 'S';
                    fields[1] = 5;
                    fields[11] = 13 + ms / 1000;
                    fields[12] = 7;
                    fields[19] = 456;
                    return `123 (node-red) ${fields.join(' ')}`;
                }
                assert.equal(file, '/proc/123/status');
                return 'VmRSS:\t100 kB\n';
            }
        },
        'node:child_process': { execFileSync: () => '100\n' },
        'node:perf_hooks': { performance: { now: () => ms } },
        perf_hooks: { performance: { now: () => ms } },
        http: { request: (_, callback) => ({
            on() {},
            end() {
                const response = Object.assign(new EventEmitter(), { statusCode: 200, resume() {} });
                callback(response);
                response.emit('end');
            }
        }) }
    };
    const output = outputPath(t);
    const result = await collect({ minutes: 1, output }, env, fakeSsh((child, _, input) => {
        const remote = { env: {}, exitCode: 0 };
        const records = [];
        vm.runInNewContext(input, {
            process: remote, console: { log: line => records.push(line), error: line => child.stderr.write(line) },
            require: name => modules[name], Date: { now: () => at + ms },
            setTimeout: (callback, delay) => {
                if (delay === 5000) return 1; // Admin API request timeout, not the sample interval.
                ms += delay;
                queueMicrotask(callback);
            }, clearTimeout() {}
        }).then(() => {
            child.stdout.end(records.join('\n') + '\n');
            child.emit('close', remote.exitCode);
        });
    }));
    assert.equal(result.samples[0].pid, 123);
    assert.equal(result.samples.length, 7);
    const wire = fs.readFileSync(output, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const snapshots = [0, 60].map(sec => ({ at: at + sec * 1000, pid: 123, since: at,
        nodes: [{ name: 'SolaX inverter', syncMs: sec }] }));
    const [window] = correlate(wire, snapshots);
    assert.equal(window.process.samples, 7);
    assert.equal(window.process.cpuPct, 1);
    assert.deepEqual(window.nodes, [{ name: 'SolaX inverter', syncMs: 60 }]);
});

test('writes samples before SSH disconnects and returns a partial summary even for one sample', async t => {
    const output = outputPath(t);
    const sample = { atS: 0, cpuTicks: 3, rssKiB: 1024, children: [], adminTtfbMs: 1 };
    const wire = [JSON.stringify({ hz: 100, durationS: 60 }), JSON.stringify(sample), ''].join('\n');
    const data = await collect({ minutes: 1, output }, env, fakeSsh(child => {
        child.stdout.write(wire);
        setImmediate(() => {
            assert.equal(fs.readFileSync(output, 'utf8'), wire);
            child.stdout.end();
            child.emit('close', 255);
        });
    }));
    assert.equal(data.summary.partial, true);
    assert.equal(data.summary.rssSlopeMiBPerHour, null);
    assert.deepEqual(data.samples, [sample]);
    assert.match(data.error, /255/);
});

test('schedules relative to the original start and scales the long-run timeout', () => {
    assert.equal(sampleDelayMs(1000, 10, 3500), 7500);
    assert.equal(sampleDelayMs(1000, 20, 14500), 6500);
    assert.equal(sampleDelayMs(1000, 20, 22000), 0);
    assert.equal(samplerTimeoutMs(7200), 7920000);
    assert.equal(samplerTimeoutMs(60), 120000);
    assert.deepEqual(memoryStatus('VmRSS:\t100 kB\nRssAnon:\t80 kB\nRssFile:\t20 kB\nVmSwap:\t8 kB\n'),
        { VmRSS: 100, RssAnon: 80, RssFile: 20, VmSwap: 8 });
});

test('validates duration, mode combinations and remote IDs', () => {
    const id = 'a'.repeat(32);
    assert.deepEqual(parseArgs(['--detach', '--minutes', '1440']), { detach: true, minutes: 1440 });
    assert.equal(parseArgs(['--fetch', id]).fetch, id);
    for (const args of [['--minutes', '0'], ['--minutes', '1441'], ['--fetch', '../bad'],
        ['--fetch', id, '--detach'], ['--fetch', id, '--minutes', '20'], ['--detach', '--output', 'out']]) {
        assert.throws(() => parseArgs(args));
    }
});

test('fetch persists a completed detached partial run before requesting cleanup', async t => {
    const output = outputPath(t);
    const id = 'a'.repeat(32);
    const sample = { atS: 0, cpuTicks: 3, rssKiB: 1024, children: [], adminTtfbMs: 1 };
    const wire = [JSON.stringify({ hz: 100, durationS: 43200 }), JSON.stringify(sample), ''].join('\n');
    let calls = 0;
    const data = await collect(parseArgs(['--fetch', id, '--output', output]), env, fakeSsh((child, args) => {
        const command = args.at(-1);
        assert.ok(command.includes(`/tmp/gx-perf-${id}`));
        if (++calls === 1) {
            assert.match(command, /test -s done/);
            child.stdout.end(`${wire}{"remoteExit":1}\n`);
        } else {
            assert.match(command, /^rm -- /);
            assert.equal(fs.readFileSync(output, 'utf8'), wire);
            child.stdout.end();
        }
        child.emit('close', 0);
    }));
    assert.equal(calls, 2);
    assert.equal(data.summary.partial, true);
});

test('fetching an unfinished run does not reserve the output path', async t => {
    const output = outputPath(t);
    await assert.rejects(collect(parseArgs(['--fetch', 'a'.repeat(32), '--output', output]), env, fakeSsh(child => {
        child.stdout.end();
        child.emit('close', 1);
    })), /SSH ended/);
    assert.equal(fs.existsSync(output), false);
});
