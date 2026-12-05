const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadNode, readSource } = require('./harness');

test('Health Storage template binds directly to the node output', () => {
    const template = readSource('67 Health page.html');
    const block = template.match(/<div ng-if="([^"]+)">\s*<h3>Storage<\/h3>([\s\S]*?)<\/div>/);
    assert.ok(block, 'Storage block must have an ng-if guard');
    assert.doesNotMatch(block[1], /\bas\b/);
    const at = block[2].match(/\{\{\s*([\w.]+)\s*\|\s*date:/)?.[1];
    const rows = block[2].match(/ng-repeat="row in ([\w.]+) track by row\.label"/)?.[1];
    const node = loadNode('66 Read deploy health.js', undefined, undefined, {
        __perfProcess: {}, fs: { lstatSync: () => undefined }
    });
    const scope = { msg: node.run({ topic: 'health', error: { message: 'ENOENT' } },
        { now: 123, env: { PERF_NODES_ENABLED: 'false' } }).result };
    const resolve = name => name?.split('.').reduce((value, key) => value?.[key], scope);
    assert.equal(resolve(block[1]), scope.msg.payload.storage);
    assert.equal(resolve(at), 123);
    assert.deepEqual(resolve(rows)?.map(row => Object.keys(row)), Array(3).fill(['label', 'count', 'bytes', 'partial']));
});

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
