const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

test('all artifact uploads set short retention, with Test GX images kept for one day', () => {
    const workflows = path.join(__dirname, '..', '.github', 'workflows');
    for (const file of fs.readdirSync(workflows).filter(name => /\.ya?ml$/.test(name))) {
        const lines = fs.readFileSync(path.join(workflows, file), 'utf8').split(/\r?\n/);
        for (const [index, line] of lines.entries()) {
            const upload = /^(\s*)(?:-\s+)?['"]?uses['"]?:\s*['"]?actions\/upload-artifact@/i.exec(line);
            if (!upload) continue;
            const fields = [];
            for (const next of lines.slice(index + 1)) {
                if (/^\s*(?:#.*)?$/.test(next)) continue;
                if (next.search(/\S/) < upload[1].length || /^\s*-\s/.test(next) && next.search(/\S/) === upload[1].length) break;
                fields.push(next);
            }
            const retention = fields.map(field => /^\s+retention-days:\s*(\d+)\s*(?:#.*)?$/.exec(field)).filter(Boolean);
            const max = fields.some(field => field.includes('test-gx-images.tar.zst')) ? 1 : 7;
            assert.equal(retention.length, 1, `${file}:${index + 1}: add explicit artifact retention`);
            assert.ok(Number(retention[0][1]) >= 1 && Number(retention[0][1]) <= max, `${file}:${index + 1}: retention must be 1–${max} days`);
        }
    }
});

test('the Claude review job applies the same verdict gate on both triggers', () => {
    const workflow = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'claude-code-review.yml'), 'utf8');
    assert.match(workflow, /github\.event_name == 'issue_comment'/);
    assert.match(workflow, /- name: Review verdict gate\r?\n        run: \|/);
});

test('external workflow uses references are pinned to full commit SHAs', () => {
    const workflows = path.join(__dirname, '..', '.github', 'workflows');
    const unpinned = [];
    for (const file of fs.readdirSync(workflows).filter(file => /\.ya?ml$/.test(file))) {
        const lines = fs.readFileSync(path.join(workflows, file), 'utf8').split(/\r?\n/);
        for (const [index, line] of lines.entries()) {
            const match = /^\s*(?:-\s+)?(?:uses|'uses'|"uses"):\s*(.*)$/.exec(line);
            if (!match) continue;
            const ref = match[1].replace(/\s+#.*$/, '').trim().replace(/^(['"])(.*)\1$/, '$2');
            // PIN-REVIEW-ACTION: Claude requires the entire workflow to match the default branch,
            // so its own ref and the two other existing refs must stay unchanged for now.
            if (file === 'claude-code-review.yml' && [
                'anthropics/claude-code-action@v1',
                'actions/checkout@v7',
                'actions/setup-node@v7',
            ].includes(ref)) continue;
            if (!ref.startsWith('./') && !/^[^\s@]+@[a-f0-9]{40}$/i.test(ref)) {
                unpinned.push(`${file}:${index + 1}: ${ref}`);
            }
        }
    }
    assert.deepEqual(unpinned, [], 'Pin external workflow references to full commit SHAs');
});
