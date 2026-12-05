const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadNode } = require('./harness');

test('Health samples only allowlisted files and caps directory work until the next refresh', () => {
    const root = '/data/home/nodered/';
    const files = new Map([
        ['.node-red/context/global/global.json', 12],
        ['grid-control-config/payback.json', 20],
        ['grid-control-backups/gx.backup.tar.gz', 30]
    ]);
    const dirs = new Map([
        ['.node-red/context', [['global', true], ['private files', true]]],
        ['.node-red/context/global', [['global.json', false], ['secret.txt', false]]],
        ['grid-control-backups', [['gx.backup.tar.gz', false], ...Array.from({ length: 300 }, () => ['incomplete.part', false])]]
    ]);
    let reads = 0;
    const fs = {
        lstatSync(path) {
            const name = path.slice(root.length);
            assert.doesNotMatch(name, /secret|private|incomplete/);
            const size = files.get(name);
            return { size, isFile: () => size !== undefined, isDirectory: () => dirs.has(name) };
        },
        opendirSync(path) {
            const entries = dirs.get(path.slice(root.length));
            let cursor = 0;
            return {
                readSync() {
                    reads++;
                    if (cursor === entries.length) return null;
                    const [name, dir] = entries[cursor++];
                    return { name, isFile: () => !dir, isDirectory: () => dir };
                },
                closeSync() {}
            };
        }
    };
    const node = loadNode('66 Read deploy health.js', undefined, undefined, { __perfProcess: {}, fs });
    const sample = now => node.run({ topic: 'health', error: { message: 'ENOENT' } }, { now }).result.payload.storage;
    assert.deepEqual(sample(1).rows.map(({ count, bytes, partial }) => [count, bytes, partial]),
        [[1, 12, false], [1, 20, false], [1, 30, true]]);
    assert.equal(reads, 262);
    assert.equal(sample(600000).at, 1);
    assert.equal(reads, 262);
    assert.equal(sample(600001).at, 600001);
    assert.equal(reads, 524);
});
