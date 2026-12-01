const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');

test('Herdr watcher requires a branch, reports merges, and nudges workers toward gated auto-merge', () => {
    const script = readFileSync(join(__dirname, '..', 'tools', 'herdr', 'watch-worker.ps1'), 'utf8');
    assert.match(script, /\[Parameter\(Mandatory\)\]\s*(?:\[[^\]]+\]\s*)*\[string\]\$Branch,/);
    assert.match(script, /"RESULT merged: PR \$\(\$merged\.number\) MERGED"/);
    assert.match(script, /enable auto-merge \(gh pr merge [^\r\n]*--auto --merge\)/);
});
