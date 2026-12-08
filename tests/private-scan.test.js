const assert = require('node:assert/strict');
const test = require('node:test');
const { scan, isAllowed } = require('../tools/private-scan');

test('classifies private fixtures without returning their values', () => {
    const fixtures = [
        [[10, 0, 0, 1].join('.'), 'private-ip'],
        [[192, 168, 0, 1].join('.'), 'private-ip'],
        [[172, 31, 0, 1].join('.'), 'private-ip'],
        [[100, 127, 0, 1].join('.'), 'private-ip'],
        [['device', 'fixture', 'ts', 'net'].join('.'), 'tailscale-host'],
        [['tester', 'example.test'].join('@'), 'email'],
        [Array(6).fill('aa').join(':'), 'mac'],
        ['HQ' + '2024TEST', 'device-serial'],
        ['bf' + '0'.repeat(20), 'tuya-id'],
        [`local_key: "${'x'.repeat(16)}"`, 'tuya-key'],
    ];
    assert.deepEqual(scan(fixtures.map(([value]) => value).join('\n')),
        fixtures.map(([, kind], index) => ({ line: index + 1, kind })));
});

test('ignores RFC 5737 examples and adjacent non-private ranges', () => {
    assert.deepEqual(scan('192.0.2.1 198.51.100.2 203.0.113.3 172.32.0.0 100.128.0.0'), []);
});

test('allows a documented fixture only at the matching path, line and kind', () => {
    const hit = { line: 2, kind: 'mac' };
    const entry = { path: 'fixtures/device.txt', ...hit, reason: 'Synthetic device' };
    assert.equal(isAllowed(entry.path, hit, [entry]), true);
    assert.equal(isAllowed('other.txt', hit, [entry]), false);
    assert.equal(isAllowed(entry.path, { ...hit, line: 3 }, [entry]), false);
    assert.equal(isAllowed(entry.path, { ...hit, kind: 'email' }, [entry]), false);
    assert.equal(isAllowed(entry.path, hit, [{ ...entry, reason: '' }]), false);
});
