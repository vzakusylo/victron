'use strict';

const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const workflow = '.github/workflows/test-gx.yml';
const week = 7 * 24 * 60 * 60 * 1000;
const sha = /^[0-9a-f]{40}$/;

function findReusableRun(runs, { tree, repo, now, currentRun, commitTree, runJobs }) {
    for (const run of runs) {
        const age = now - Date.parse(run.created_at);
        if (run.path !== workflow || run.conclusion !== 'success' ||
            run.head_repository?.full_name !== repo ||
            !(run.event === 'pull_request' || (run.event === 'push' && run.head_branch === 'master')) ||
            !Number.isSafeInteger(run.id) || run.id <= 0 || String(run.id) === currentRun ||
            !Number.isSafeInteger(run.run_attempt) || run.run_attempt <= 0 ||
            !(age >= 0 && age <= week) || !sha.test(run.head_sha)) continue;
        if (commitTree(run.head_sha) !== tree) continue;

        const jobs = runJobs(run.id, run.run_attempt);
        const passedStep = (job, name) => job.steps?.some(step =>
            step.name === name && step.conclusion === 'success');
        const shards = jobs.filter(job => /^scenarios \(.+\)$/.test(job.name));
        if (shards.length && shards.every(job =>
            job.conclusion === 'success' && passedStep(job, 'Run selected scenarios')) &&
            jobs.some(job => job.name === 'scenarios' && job.conclusion === 'success' &&
                passedStep(job, `Full Test GX pass for tree ${tree}`))) return run.id;
    }
    return null;
}

if (require.main === module) {
    const { GITHUB_REPOSITORY: repo, GITHUB_OUTPUT: output, GITHUB_RUN_ID: currentRun } = process.env;
    const tree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim();
    const deadline = Date.now() + 120000;
    const api = endpoint => {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error('lookup deadline exceeded');
        return JSON.parse(execFileSync('gh', ['api', `repos/${repo}/${endpoint}`],
            { encoding: 'utf8', timeout: Math.min(remaining, 15000) }));
    };
    let reused;
    try {
        const { workflow_runs: runs } = api('actions/workflows/test-gx.yml/runs?status=success&per_page=30');
        reused = findReusableRun(runs, {
            tree, repo, currentRun, now: Date.now(),
            commitTree: commit => api(`git/commits/${commit}`).tree.sha,
            runJobs: (id, attempt) => {
                const { jobs, total_count: count } = api(`actions/runs/${id}/attempts/${attempt}/jobs?per_page=100`);
                return jobs.length === count ? jobs : [];
            },
        });
    } catch (error) {
        console.warn(`::warning::Test GX reuse lookup failed; running full matrix (${error.code ?? error.message.split('\n')[0]}).`);
    }
    if (reused) fs.appendFileSync(output, `reused_run=${reused}\n`);
}

module.exports = { findReusableRun };
