'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

function readAppliedArtifact(gh, repo, id, updatedAt) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-apply-'));
    const read = name => JSON.parse(fs.readFileSync(path.join(tmp, name), 'utf8'));
    try {
        gh('run', 'download', String(id), '--repo', repo, '--name', `gx-deploy-reports-${id}`, '--dir', tmp);
        const summary = read('gx-deploy-public-summary.json');
        const health = read('gx-post-deploy-health.json');
        const { d, i } = summary.repositoryVersion || {};
        if (summary.mode !== 'apply' || summary.outcome !== 'success' ||
            !/^[0-9a-f]{40}$/.test(summary.commit || '') || health.commit !== summary.commit ||
            !/^d#\d+$/.test(d || '') || health.version !== d || !/^i#\d+$/.test(i || '') ||
            !Number.isSafeInteger(health.startedAt) || health.startedAt <= 0 ||
            !new RegExp(`^${id}-\\d+$`).test(health.id || '') ||
            (health.status !== 'FAIL' && (!['OK', 'WARN'].includes(health.status) ||
                !Number.isSafeInteger(health.finishedAt) || health.finishedAt < health.startedAt))) {
            throw new Error('Successful apply artifact is inconsistent');
        }
        return { id, updatedAt, sha: summary.commit, d, i, at: health.startedAt, healthStatus: health.status,
            url: `https://github.com/${repo}/actions/runs/${id}` };
    } finally {
        for (const name of ['gx-deploy-public-summary.json', 'gx-post-deploy-health.json']) {
            fs.rmSync(path.join(tmp, name), { force: true });
        }
        fs.rmdirSync(tmp);
    }
}

function latestApply(repo, previous, run = execFileSync) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo || '')) throw new Error('Invalid GitHub repository');
    const gh = (...args) => run('gh', args, { encoding: 'utf8', timeout: 45000,
        stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GH_PROMPT_DISABLED: '1' } });
    // GitHub caps filtered workflow-run searches at 1,000 results.
    for (let page = 1; page <= 10; page++) {
        const rows = JSON.parse(gh('api',
            `repos/${repo}/actions/workflows/deploy-gx-code.yml/runs?status=success&per_page=100&page=${page}`,
            '--jq', '.workflow_runs | map({id, updated_at})'));
        if (!Array.isArray(rows)) throw new Error('Invalid GitHub workflow run page');
        for (const { id, updated_at: updatedAt } of rows) {
            if (!Number.isSafeInteger(id) || id <= 0 || !Number.isFinite(Date.parse(updatedAt))) {
                throw new Error('Invalid GitHub run metadata');
            }
            if (previous?.id === id && previous.updatedAt === updatedAt &&
                ['OK', 'WARN', 'FAIL'].includes(previous.healthStatus)) return previous;
            const { jobs } = JSON.parse(gh('run', 'view', String(id), '--repo', repo, '--json', 'jobs'));
            if (jobs.some(job => job.name === 'deploy' && job.conclusion === 'success' &&
                job.steps.some(step => step.name === 'Monitor post-deploy health' && step.conclusion === 'success'))) {
                return readAppliedArtifact(gh, repo, id, updatedAt);
            }
        }
        if (rows.length < 100) break;
    }
    return null;
}

module.exports = { latestApply };
