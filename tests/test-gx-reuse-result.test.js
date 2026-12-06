'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { findReusableRun } = require('../tools/test-gx/reuse-result');

const tree = 'a'.repeat(40);
const repo = 'owner/repo';
const now = Date.parse('2026-12-06T00:00:00Z');
const candidate = {
    path: '.github/workflows/test-gx.yml',
    event: 'pull_request',
    conclusion: 'success',
    head_repository: { full_name: repo },
    head_sha: 'b'.repeat(40),
    created_at: '2026-12-05T00:00:00Z',
    id: 42,
    run_attempt: 2,
};
const job = (name, step, conclusion = 'success') => ({
    name, conclusion: 'success', steps: [{ name: step, conclusion }],
});
const marker = `Full Test GX pass for tree ${tree}`;
const shard = job('scenarios (grid.yml)', 'Run selected scenarios');
const full = [job('scenarios', marker), shard];
const lookup = (run = {}, options = {}) => findReusableRun([{ ...candidate, ...run }], {
    tree, repo, now, currentRun: '43', commitTree: () => tree, runJobs: (id, attempt) => {
        assert.equal(id, 42);
        assert.equal(attempt, 2);
        return full;
    }, ...options,
});

test('reuses a full successful attempt for the identical tree', () => {
    assert.equal(lookup(), 42);
});

test('rejects a different tree, failed run, stale run, other workflow or untrusted source', () => {
    const unexpected = () => assert.fail('ineligible run reached job lookup');
    assert.equal(lookup({}, { commitTree: () => 'c'.repeat(40), runJobs: unexpected }), null);
    for (const run of [
        { conclusion: 'failure' },
        { created_at: '2026-11-28T00:00:00Z' },
        { path: '.github/workflows/other.yml' },
        { head_repository: { full_name: 'fork/repo' } },
        { event: 'workflow_dispatch' },
    ]) assert.equal(lookup(run, { commitTree: unexpected }), null);
});

test('rejects partial, reused, or mismatched checkout evidence', () => {
    for (const jobs of [
        [job('scenarios', marker)],
        [job('scenarios', marker), job(shard.name, 'Run selected scenarios', 'skipped')],
        [job('scenarios', 'All scenario files passed'), shard],
        [job('scenarios', `Full Test GX pass for tree ${'c'.repeat(40)}`), shard],
    ]) assert.equal(lookup({}, { runJobs: () => jobs }), null);
});
