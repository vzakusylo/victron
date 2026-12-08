#!/usr/bin/env node
'use strict';
// Decides whether an automatic or manual deploy may proceed.
// CLI: reads the triggering run and current master from env, then writes the
// workflow outputs, a job summary and a ::warning when the deploy is skipped.
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const validSha = sha => /^[0-9a-f]{40}$/.test(sha || '');
const SKIP_EXIT = 75;

function decide({ conclusion, headBranch, event, headRepository, repository, headSha, masterSha, pinnedSha },
  { isAncestor, eligibleHistory, greenShas } = {}) {
  if (conclusion !== 'success') return skip(`Test GX conclusion is ${conclusion || 'unknown'}.`);
  if (headBranch !== 'master' || event !== 'push' || !headRepository || headRepository !== repository) {
    return skip('Test GX run was not a push to master of this repository.');
  }
  if (!validSha(headSha)) return skip('Invalid head SHA.');
  if (!validSha(masterSha)) return skip('Could not read the current master SHA.');
  let sha = masterSha;
  if (masterSha !== headSha) {
    if (!isAncestor(headSha, masterSha)) return skip(`${headSha} is no longer an ancestor of master ${masterSha}.`);
    const history = eligibleHistory(masterSha);
    if (!history.length) return skip(`Could not establish the production history of master ${masterSha}.`);
    const green = new Set([headSha, ...greenShas(repository)]);
    sha = history.find(commit => green.has(commit));
    if (!sha) return skip(`No green master push at or after the latest production flow change (${history.at(-1)}); wait for its Test GX run.`);
  }
  if (pinnedSha && sha !== pinnedSha) return skip(`The selected green commit changed from ${pinnedSha} to ${sha}; its own run can deploy it.`);
  return { deploy: true, reason: '', sha };
}

function skip(reason) {
  return { deploy: false, reason };
}

function decideForce({ headSha, masterSha, repository }, lookup) {
  if (!validSha(masterSha) || headSha !== masterSha) {
    return skip('The dispatched SHA is not the current master tip. Dispatch a new run.');
  }
  for (const [workflow, names] of [['check.yml', ['check', 'secret-files']], ['pr-tests.yml', ['tests']]]) {
    const jobs = lookup.masterJobs(repository, workflow, masterSha);
    for (const name of names) {
      if (!passed(jobs, name)) return skip(`Required check ${name} has not passed on ${masterSha}.`);
    }
  }
  if (!lookup.reviewPassed(repository, masterSha)) {
    return skip(`Required Claude review has not passed for ${masterSha} or its merged PR head.`);
  }
  return { deploy: true, sha: masterSha };
}

function passed(jobs, name) {
  return jobs.some(job => job.name === name && job.conclusion === 'success');
}

const exec = (file, args) => execFileSync(file, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const git = (...args) => exec('git', args);
const lines = text => text ? text.split(/\r?\n/) : [];
const api = (...args) => exec('gh', ['api', ...args]);

function workflowRuns(repo, workflow, sha, parameters, readApi = api) {
  return lines(readApi('--paginate',
    `repos/${repo}/actions/workflows/${workflow}/runs?head_sha=${sha}&${parameters}&per_page=100`,
    '--jq', '.workflow_runs[] | {id, head_sha, head_repository, pull_requests, event, head_branch, conclusion} | @json'))
    .map(JSON.parse)
    .filter(run => run.head_sha === sha && run.head_repository?.full_name === repo);
}

function runJobs(repo, run, readApi = api) {
  return run ? lines(readApi('--paginate', `repos/${repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`,
    '--jq', '.jobs[] | {name, conclusion} | @json')).map(JSON.parse) : [];
}

function masterJobs(repo, workflow, sha) {
  const run = workflowRuns(repo, workflow, sha, 'branch=master&event=push')
    .find(run => run.event === 'push' && run.head_branch === 'master');
  return runJobs(repo, run);
}

function commentReviewPassed(repo, head, readApi) {
  const checks = lines(readApi('--paginate',
    `repos/${repo}/commits/${head}/check-runs?check_name=review&filter=latest&per_page=100`,
    '--jq', '.check_runs[] | {name, head_sha, conclusion, app: .app.slug, details_url} | @json')).map(JSON.parse);
  const prefix = `https://github.com/${repo}/actions/runs/`;
  return checks.some(check => {
    if (check.name !== 'review' || check.head_sha !== head || check.conclusion !== 'success' ||
        check.app !== 'github-actions' || !check.details_url?.startsWith(prefix)) return false;
    const match = /^(\d+)\/job\/\d+$/.exec(check.details_url.slice(prefix.length));
    if (!match) return false;
    const run = JSON.parse(readApi(`repos/${repo}/actions/runs/${match[1]}`));
    return run.event === 'issue_comment' && run.path === '.github/workflows/claude-code-review.yml';
  });
}

function reviewPassed(repo, sha, { readApi = api, runGit = git, readMasterJobs = masterJobs } = {}) {
  const workflow = 'claude-code-review.yml';
  if (passed(readMasterJobs(repo, workflow, sha), 'review')) return true;
  const [, , head, extra] = runGit('rev-list', '--parents', '-n', '1', sha).split(' ');
  if (!validSha(head) || extra) return false;
  const prsFor = commit => lines(readApi('--paginate', `repos/${repo}/commits/${commit}/pulls?per_page=100`,
    '--jq', '.[] | {number, merged_at, merge_commit_sha, base: .base.ref, head: .head.sha, branch: .head.ref, head_repo: .head.repo.full_name} | @json')).map(JSON.parse);
  const pr = prsFor(sha).find(pr => pr.merged_at && pr.merge_commit_sha === sha &&
    pr.base === 'master' && pr.head === head && pr.head_repo === repo);
  if (!pr) return false;
  const associated = prsFor(head).filter(candidate => candidate.head === head && candidate.head_repo === repo);
  const unique = associated.length === 1 && associated[0].number === pr.number;
  if (unique && commentReviewPassed(repo, head, readApi)) return true;
  const run = workflowRuns(repo, workflow, head, 'event=pull_request', readApi)
    .find(run => run.event === 'pull_request' && run.head_branch === pr.branch &&
      (run.pull_requests.length === 0 || run.pull_requests.some(link =>
        link.number === pr.number && link.head.sha === head && link.base.ref === 'master')));
  // GitHub may omit pull_requests after the merged head branch is deleted.
  if (run?.pull_requests.length === 0 && !unique) return false;
  return passed(runJobs(repo, run, readApi), 'review');
}

function eligibleHistory(tip, runGit = git) {
  // The flow blob carries d#; also stop for any unversioned change or intervening revert.
  const production = runGit('log', '--first-parent', '-1', '--format=%H', tip, '--', 'flows.json');
  if (!validSha(production)) return [];
  return [...lines(runGit('rev-list', '--first-parent', `${production}..${tip}`)), production];
}

function newerAutomaticRunIds(runs, runNumber) {
  return runs
    .filter(run => run.event === 'workflow_run' && run.run_number > Number(runNumber) && run.conclusion !== 'cancelled')
    .map(run => String(run.id));
}

const sources = {
  workflowRuns,
  masterJobs,
  reviewPassed,
  isAncestor: (sha, tip) => {
    try { git('merge-base', '--is-ancestor', sha, tip); return true; }
    catch (error) { if (error.status === 1) return false; throw error; }
  },
  eligibleHistory,
  greenShas: repo => lines(api('--paginate',
    `repos/${repo}/actions/workflows/test-gx.yml/runs?branch=master&event=push&status=success&per_page=100`,
    '--jq', `.workflow_runs[] | select(.head_repository.full_name == ${JSON.stringify(repo)} and .head_branch == "master" and .event == "push" and .conclusion == "success") | .head_sha`)),
  newerDeploy(repo, runId, runNumber) {
    const base = `repos/${repo}/actions`;
    const created = api(`${base}/runs/${runId}`, '--jq', '.created_at');
    const runs = lines(api('--paginate', '-X', 'GET', `${base}/workflows/deploy-gx-code.yml/runs`,
      '-f', 'branch=master', '-f', `created=>=${created}`, '-f', 'per_page=100',
      '--jq', '.workflow_runs[] | {id, run_number, event, conclusion} | @json')).map(line => JSON.parse(line));
    // The deploy job may still be queued on the shared lock. Only runs that passed their gate supersede us.
    return newerAutomaticRunIds(runs, runNumber).find(id => api(`${base}/runs/${id}/jobs`, '--jq',
      '[.jobs[] | select(.name == "gate") | .steps[] | select(.name == "Eligible for GX deployment" and .conclusion == "success")] | length') === '1');
  }
};

function recheck(input, lookup, { retry, runId, runNumber }) {
  if (!validSha(input.pinnedSha) || !validSha(input.masterSha) || !/^\d+$/.test(runId || '') || !/^\d+$/.test(runNumber || '')) {
    throw new Error('Missing or invalid automatic deploy recheck metadata.');
  }
  if (retry && input.masterSha !== input.pinnedSha) {
    return skip(`Master moved past the waiting commit ${input.pinnedSha} (now ${input.masterSha}).`);
  }
  const result = decide(input, lookup);
  if (!result.deploy) return result;
  const newer = lookup.newerDeploy(input.repository, runId, runNumber);
  return newer ? skip(`Newer deploy run ${newer} passed its deployment gate.`) : result;
}

function main(env = process.env, lookup = sources, phase) {
  if (phase === '--scenarios') {
    const sha = env.GITHUB_SHA;
    if (env.GITHUB_REF !== 'refs/heads/master' || !validSha(sha)) {
      console.error('::error::Scenario deploy must be dispatched from master with a valid SHA.');
      return 1;
    }
    const runs = lookup.workflowRuns(env.REPO, 'test-gx.yml', sha, 'branch=master&event=push&status=success');
    if (!runs.some(run => run.head_sha === sha && run.head_repository?.full_name === env.REPO &&
      run.head_branch === 'master' && run.event === 'push' && run.conclusion === 'success')) {
      console.error(`::error::No successful Test GX scenarios master push run for ${sha}.`);
      return 1;
    }
    append(env.GITHUB_OUTPUT, `run=true\nsha=${sha}\n`);
    return 0;
  }
  if (phase === '--force') {
    const result = decideForce({ headSha: env.GITHUB_SHA, masterSha: env.MASTER_SHA, repository: env.REPO }, lookup);
    if (!result.deploy) {
      console.error(`::error::Force deploy blocked: ${result.reason}`);
      append(env.GITHUB_STEP_SUMMARY, `## Force deploy blocked\n\n${result.reason}\n`);
      return 1;
    }
    const warning = `Test GX not verified for ${result.sha} (manual unit-and-review bypass).`;
    console.log(`::warning::${warning}`);
    append(env.GITHUB_STEP_SUMMARY, `## Force deploy: ${warning}\n\nUnit checks and Claude review passed. Owner approval is still required.\n`);
    append(env.GITHUB_OUTPUT, `run=true\nsha=${result.sha}\n`);
    return 0;
  }
  const input = {
    conclusion: env.CONCLUSION,
    headBranch: env.HEAD_BRANCH,
    event: env.HEAD_EVENT,
    headRepository: env.HEAD_REPO,
    repository: env.REPO,
    headSha: env.HEAD_SHA,
    masterSha: env.MASTER_SHA,
    pinnedSha: env.PINNED_SHA,
  };
  const result = phase ? recheck(input, lookup, {
    retry: phase === '--retry', runId: env.GITHUB_RUN_ID, runNumber: env.GITHUB_RUN_NUMBER
  }) : decide(input, lookup);
  if (result.deploy) {
    console.log(`Automatic GX deploy selected green master commit ${result.sha}.`);
    if (!phase) append(env.GITHUB_OUTPUT, `run=true\nsha=${result.sha}\n`);
    return 0;
  }
  console.log(`::warning::Automatic GX deploy skipped: ${result.reason}`);
  if (!phase) append(env.GITHUB_OUTPUT, 'run=false\n');
  append(env.GITHUB_STEP_SUMMARY, `## Automatic GX deploy skipped\n\n${result.reason}\n\n` +
    'If newer production code is pending, wait for its Test GX run. For manual recovery, see docs/gx-deploy.md.\n');
  return phase ? SKIP_EXIT : 0;
}

function append(file, text) {
  if (file) fs.appendFileSync(file, text);
}

if (require.main === module) process.exit(main(process.env, sources, process.argv[2]));

module.exports = { decide, decideForce, eligibleHistory, main, newerAutomaticRunIds, recheck, reviewPassed };
