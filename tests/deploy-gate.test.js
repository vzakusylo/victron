'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { decide, decideForce, eligibleHistory, main, newerAutomaticRunIds, recheck, reviewPassed } = require('../tools/gx/deploy-gate.js');

const SHA = 'a'.repeat(40);
const ok = {
  conclusion: 'success', headBranch: 'master', event: 'push',
  headRepository: 'o/r', repository: 'o/r', headSha: SHA, masterSha: SHA,
};

test('manual scenario gate deploys only the dispatched SHA with a successful master push run', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-scenario-gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const env = { REPO: ok.repository, GITHUB_SHA: SHA, GITHUB_REF: 'refs/heads/master',
    GITHUB_OUTPUT: path.join(dir, 'output') };
  const green = { head_sha: SHA, head_repository: { full_name: env.REPO }, head_branch: 'master',
    event: 'push', conclusion: 'success' };
  const run = records => main(env, {
    workflowRuns(...args) {
      assert.deepEqual(args, [env.REPO, 'test-gx.yml', SHA, 'branch=master&event=push&status=success']);
      return records;
    },
  }, '--scenarios');
  for (const records of [[], [{ ...green, conclusion: 'failure' }], [{ ...green, head_sha: 'b'.repeat(40) }],
    [{ ...green, head_branch: 'feature' }], [{ ...green, event: 'workflow_dispatch' }]]) {
    assert.equal(run(records), 1);
    assert.equal(fs.existsSync(env.GITHUB_OUTPUT), false);
  }
  assert.equal(run([green]), 0);
  assert.equal(fs.readFileSync(env.GITHUB_OUTPUT, 'utf8'), `run=true\nsha=${SHA}\n`);
});

const forceChecks = {
  masterJobs(repo, workflow, sha) {
    assert.equal(repo, ok.repository);
    assert.equal(sha, SHA);
    return (workflow === 'check.yml' ? ['check', 'secret-files'] : ['tests'])
      .map(name => ({ name, conclusion: 'success' }));
  },
  reviewPassed: () => true,
};

test('accepts a successful Claude issue_comment check only when attached to the merged PR head', () => {
  const head = 'b'.repeat(40);
  const pr = { number: 248, merged_at: '2026-12-05', merge_commit_sha: SHA,
    base: 'master', head, branch: 'deploy-force', head_repo: ok.repository };
  const check = { name: 'review', head_sha: head, conclusion: 'success', app: 'github-actions',
    details_url: 'https://github.com/o/r/actions/runs/12/job/34' };
  const lookup = record => ({
    readMasterJobs: () => [],
    runGit: () => `${SHA} ${'c'.repeat(40)} ${head}`,
    readApi: (...args) => {
      const endpoint = args[0] === '--paginate' ? args[1] : args[0];
      if (endpoint.endsWith('/pulls?per_page=100')) return JSON.stringify(pr);
      if (endpoint.includes(`/commits/${head}/check-runs?check_name=review&`)) {
        return record ? JSON.stringify(record) : '';
      }
      if (endpoint === 'repos/o/r/actions/runs/12') {
        return JSON.stringify({ event: 'issue_comment', path: '.github/workflows/claude-code-review.yml' });
      }
      if (endpoint.includes('/claude-code-review.yml/runs?')) return '';
      assert.fail(`Unexpected request: ${endpoint}`);
    },
  });
  assert.equal(reviewPassed(ok.repository, SHA, lookup(check)), true);
  assert.equal(reviewPassed(ok.repository, SHA, lookup(null)), false);
  assert.equal(reviewPassed(ok.repository, SHA, lookup({ ...check, head_sha: SHA })), false);
  assert.equal(reviewPassed(ok.repository, SHA, lookup({ ...check, conclusion: 'failure' })), false);
});

test('force deploy accepts the checked master tip even if Test GX fails; auto does not', () => {
  assert.deepEqual(decideForce(ok, forceChecks), { deploy: true, sha: SHA });
  const failedScenarios = { ...ok, conclusion: 'failure' };
  assert.equal(decide(failedScenarios).deploy, false);
  assert.equal(decideForce(failedScenarios, forceChecks).deploy, true);
});

test('force deploy blocks missing review, failed tests and an outdated dispatch', () => {
  assert.match(decideForce(ok, { ...forceChecks, reviewPassed: () => false }).reason, /Claude review/);
  assert.match(decideForce(ok, {
    ...forceChecks,
    masterJobs: (repo, workflow, sha) => workflow === 'pr-tests.yml'
      ? [{ name: 'tests', conclusion: 'failure' }] : forceChecks.masterJobs(repo, workflow, sha),
  }).reason, /Required check tests/);
  assert.match(decideForce({ ...ok, masterSha: 'b'.repeat(40) }, {}).reason, /not the current master tip/);
});

test('force gate pins the SHA and warns in the job summary', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-force-gate-'));
  try {
    const output = path.join(dir, 'output');
    const summary = path.join(dir, 'summary');
    const env = { GITHUB_SHA: SHA, MASTER_SHA: SHA, REPO: ok.repository, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary };
    assert.equal(main(env, { ...forceChecks, reviewPassed: () => false }, '--force'), 1);
    assert.equal(fs.existsSync(output), false);
    assert.equal(main(env, forceChecks, '--force'), 0);
    assert.equal(fs.readFileSync(output, 'utf8'), `run=true\nsha=${SHA}\n`);
    assert.match(fs.readFileSync(summary, 'utf8'), new RegExp(`Test GX not verified for ${SHA}`));
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test('deploys a green push to master that is still the tip', () => {
  assert.deepEqual(decide(ok), { deploy: true, reason: '', sha: SHA });
});

test('a waiting deploy skips if master moved, even if the pinned green flow is still eligible', () => {
  const result = recheck({ ...ok, pinnedSha: SHA, masterSha: 'b'.repeat(40) }, {
    newerDeploy: () => assert.fail('A stale retry must stop before checking the run queue'),
  }, { retry: true, runId: '10', runNumber: '3' });
  assert.equal(result.deploy, false);
  assert.match(result.reason, /Master moved past the waiting commit/);
});

test('a waiting deploy skips when a newer eligible run reached the deploy queue', () => {
  const input = { ...ok, pinnedSha: SHA };
  const phase = { retry: true, runId: '10', runNumber: '3' };
  assert.equal(recheck(input, { newerDeploy: () => undefined }, phase).deploy, true);
  const result = recheck(input, {
    newerDeploy: (repo, id, number) => {
      assert.deepEqual([repo, id, number], ['o/r', '10', '3']);
      return '20';
    },
  }, phase);
  assert.equal(result.deploy, false);
  assert.match(result.reason, /Newer deploy run 20/);
});

test('only newer, non-cancelled automatic runs can supersede a waiting deploy', () => {
  const runs = [
    { id: 25, run_number: 8, event: 'workflow_dispatch', conclusion: null },
    { id: 24, run_number: 7, event: 'workflow_run', conclusion: 'cancelled' },
    { id: 23, run_number: 6, event: 'workflow_run', conclusion: null },
    { id: 22, run_number: 5, event: 'workflow_run', conclusion: null },
    { id: 21, run_number: 4, event: 'workflow_run', conclusion: 'success' },
  ];
  assert.deepEqual(newerAutomaticRunIds(runs, '5'), ['23']);
});

test('selects the newest green master ancestor, but never crosses an untested flow change', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-gate-history-'));
  t.after(() => fs.rmSync(cwd, { force: true, recursive: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  const commit = (file, contents) => {
    fs.writeFileSync(path.join(cwd, file), contents);
    git('add', file);
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', contents);
    return git('rev-parse', 'HEAD');
  };
  const older = commit('flows.json', '[{"label":"d#1 GX"}]');
  const newestGreen = commit('docs.txt', 'first doc');
  const tip = commit('docs.txt', 'second doc');
  const lookup = {
    isAncestor: () => true,
    eligibleHistory: sha => eligibleHistory(sha, git),
    greenShas: () => [older, 'f'.repeat(40), newestGreen],
  };
  assert.equal(decide({ ...ok, headSha: older, masterSha: tip }, lookup).sha, newestGreen);
  assert.match(decide({ ...ok, headSha: older, masterSha: tip, pinnedSha: older }, lookup).reason, /selected green commit changed/);
  const pending = commit('flows.json', '[{"label":"d#2 GX"}]');
  assert.match(decide({ ...ok, headSha: older, masterSha: pending }, lookup).reason, /latest production flow change/);
  assert.match(decide({ ...ok, headSha: older, masterSha: pending }, {
    ...lookup, isAncestor: () => false
  }).reason, /no longer an ancestor/);
});

for (const [name, patch, reason] of [
  ['failure', { conclusion: 'failure' }, /conclusion is failure/],
  ['cancelled', { conclusion: 'cancelled' }, /conclusion is cancelled/],
  ['other branch', { headBranch: 'feature' }, /not a push to master/],
  ['pull_request event', { event: 'pull_request' }, /not a push to master/],
  ['fork repo', { headRepository: 'evil/r' }, /not a push to master/],
  ['missing head repo', { headRepository: '' }, /not a push to master/],
  ['malformed sha', { headSha: 'abc', masterSha: 'abc' }, /Invalid head SHA/],
  ['uppercase sha', { headSha: 'A'.repeat(40) }, /Invalid head SHA/],
  ['unreadable master', { masterSha: '' }, /current master SHA/],
]) {
  test(`skips: ${name}`, () => {
    const result = decide({ ...ok, ...patch });
    assert.equal(result.deploy, false);
    assert.match(result.reason, reason);
  });
}

test('CLI writes outputs, a warning and a job summary when skipping', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-'));
  const output = path.join(dir, 'out');
  const summary = path.join(dir, 'sum');
  const env = {
    CONCLUSION: 'success', HEAD_BRANCH: 'master', HEAD_EVENT: 'push', HEAD_REPO: 'o/r', REPO: 'o/r',
    HEAD_SHA: SHA, MASTER_SHA: 'b'.repeat(40), GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary,
  };
  const log = console.log;
  let logged = '';
  console.log = (line) => { logged += line; };
  try {
    assert.equal(main(env, { isAncestor: () => false }), 0);
    assert.match(logged, /^::warning::Automatic GX deploy skipped: .*no longer an ancestor/);
    assert.equal(fs.readFileSync(output, 'utf8'), 'run=false\n');
    assert.match(fs.readFileSync(summary, 'utf8'), /no longer an ancestor/);
    main({ ...env, MASTER_SHA: SHA });
    assert.match(fs.readFileSync(output, 'utf8'), new RegExp(`run=true\\nsha=${SHA}\\n$`));
  } finally {
    console.log = log;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const root = path.join(__dirname, '..', '.github', 'workflows');
const deploy = fs.readFileSync(path.join(root, 'deploy-gx-code.yml'), 'utf8').replace(/\r\n/g, '\n');
const testGx = fs.readFileSync(path.join(root, 'test-gx.yml'), 'utf8');
const testGxShard = fs.readFileSync(path.join(__dirname, '..', 'tools', 'test-gx', 'run-ci-shard.sh'), 'utf8');

test('Test GX Venus prepare, cache and build steps parse in order', () => {
    const { parseYaml } = require('../tools/test-gx/run-scenarios.js');
    const steps = testGx.replace(/\r\n/g, '\n').match(
        /^      - name: Prepare pinned Venus simulator source\n[\s\S]*?(?=^      - name: Load cached Venus simulator image)/m
    )[0];
    // The scenario parser does not support block scalars; remove only their indented bodies.
    const parsed = parseYaml(steps.replace(/^        run: \|\n(?: {10}[^\n]*\n|\n)*/gm, '        run: script\n')
        .replace(/^ {6}/gm, ''));
    assert.deepEqual(parsed.map(step => step.name), [
        'Prepare pinned Venus simulator source', 'Restore Venus build layers', 'Build Venus simulator image'
    ]);
});

test('Test GX only restores Venus build layers when the image cache misses', () => {
    const restore = testGx.split('- name: Restore Venus build layers')[1]?.split('\n      - name:')[0];
    assert.ok(restore);
    assert.match(restore, /if:.*relevant == 'true'.*venus-cache.outputs.cache-hit != 'true'/);
    assert.match(restore, /key:.*runner\.arch.*env\.VENUS_DOCKER_REV/);
    assert.match(testGx, /index\.json".*\]\]; then[\s\S]*?cache=\(--cache-from "type=local,src=[^\n]+\)\s+else\s+cache=\(--cache-to "type=local,dest=/);
    assert.match(testGx, /docker buildx build .*--load[\s\S]*?"\$\{cache\[@\]\}"[\s\S]*?docker save mqtt:latest/);
    const imageCache = testGx.split('- name: Restore Venus simulator cache')[1].split('\n      - name:')[0];
    assert.match(imageCache, /key:.*VENUS_DOCKER_REV.*UBUNTU_MIRROR.*hashFiles\('tools\/test-gx\/prepare-ci-venus\.py'\)/);
});

test('deploy workflow: a sparse checkout never shares the full checkout path in the same job', () => {
  const { parseYaml } = require('../tools/test-gx/run-scenarios.js');
  for (const [name, job] of [...deploy.matchAll(/^  ([\w-]+):\n([\s\S]*?)(?=^  [\w-]+:\n|(?![\s\S]))/gm)]
    .map(([, name, job]) => [name, job]).filter(([, job]) => /^    steps:$/m.test(job))) {
    const steps = job.split(/^    steps:$/m)[1].split(/(?=^      - )/m);
    const checkouts = steps.filter(step => /^      - uses: actions\/checkout@/.test(step))
      .map(step => parseYaml(step.trimEnd().replace(
        /^          sparse-checkout: \|\n(?: {12}[^\n]+\n)+/m, '          sparse-checkout: multiple paths\n'
      ).replace(/^      /gm, ''))[0].with || {});
    const full = checkouts.filter(options => !options['sparse-checkout']);
    for (const sparse of checkouts.filter(options => options['sparse-checkout'])) {
      const location = options => path.posix.resolve('/', options.path || '.');
      assert.ok(full.every(options => location(options) !== location(sparse)), `${name}: sparse and full checkouts share a path`);
    }
    if (name === 'deploy') {
      const pinned = full.find(options => options.ref === '${{ needs.gate.outputs.sha }}');
      assert.ok(pinned && !pinned.path, 'the pinned full checkout must provide the deploy scripts at the workspace root');
      const recheck = steps.find(step => /^        id: recheck$/m.test(step));
      const [gate] = checkouts.filter(options => options['sparse-checkout']);
      assert.ok(checkouts.indexOf(pinned) < checkouts.indexOf(gate),
        'the full checkout must not clean the isolated gate checkout');
      assert.ok(gate?.path && recheck?.includes(`        working-directory: ${gate.path}\n`),
        'the recheck must run its Git and Node commands in the isolated checkout');
    }
  }
});

test('deploy workflow: only a manual dispatch can override the default drift gate', () => {
  assert.match(deploy, /environment: \$\{\{ github\.event_name == 'workflow_run' && 'victron-gx-auto' \|\| 'victron-gx' \}\}/);
  assert.match(deploy, /MODE: \$\{\{ github\.event_name == 'workflow_run' && 'apply' \|\| inputs\.mode \}\}/);
  assert.match(deploy, /^      overwrite_drift:\n        description: [^\n]+\n        type: boolean\n        default: false$/m);
  assert.match(deploy, /OVERWRITE_DRIFT: \$\{\{ github\.event_name == 'workflow_dispatch' && inputs\.overwrite_drift \}\}/);
  assert.match(deploy, /if \(\$env:AUTO -ne 'true' -and \$env:OVERWRITE_DRIFT -eq 'true'\) \{ \$arguments \+= '-OverwriteDrift' \}/);
  const script = fs.readFileSync(path.join(root, '..', '..', 'scripts', 'gx-deploy.ps1'), 'utf8');
  assert.match(script, /if \(\$OverwriteDrift\) \{ \$planFlags \+= '--overwrite-drift' \}/);
  assert.match(deploy, /node tools\/gx\/deploy-gate\.js/);
});

test('deploy workflow: manual path keeps master check and confirm', () => {
  assert.match(deploy, /'victron-gx'/);
  assert.match(deploy, /\[\[ "\$GITHUB_REF" == "refs\/heads\/master" \]\]/);
  assert.match(deploy, /"\$MODE" == "apply" && "\$CONFIRM" != "deploy-gx-code"/);
});

test('deploy workflow: the mail step is apply-only, after the apply, and never fails the deploy', () => {
  const monitor = deploy.split('- name: Monitor post-deploy health')[1].split('\n      - name:')[0];
  const step = deploy.split('- name: Send deploy mail')[1].split('\n      - name:')[0];
  assert.ok(deploy.indexOf('- name: Deploy from master') < deploy.indexOf('- name: Monitor post-deploy health'));
  assert.ok(deploy.indexOf('- name: Monitor post-deploy health') < deploy.indexOf('- name: Send deploy mail'));
  for (const stage of [monitor, step]) assert.match(stage, /!cancelled\(\) && steps\.deploy\.outputs\.apply_started != ''/);
  assert.doesNotMatch(monitor, /continue-on-error/);
  assert.match(step, /HEALTH_OUTCOME: \$\{\{ steps\.health\.outcome \}\}/);
  assert.match(step, /continue-on-error: true/);
  assert.match(step, /node \/data\/home\/nodered\/tools\/send-mail\.js/);
  assert.match(step, /::warning::deploy mail: failed/);
  assert.match(step, /deploy mail: sent/);
  assert.doesNotMatch(step, /dry-run|MODE == 'dry/);
  assert.equal(deploy.split('send-mail.js').length - 1, 1, 'one mail step only');
});

test('test-gx workflow: required check always reports; only PRs cancel in-progress runs', () => {
  assert.doesNotMatch(testGx, /^\s+paths:/m);
  assert.match(testGx, /^  scenarios:/m);
  assert.match(testGx, /cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/);
});

test('test-gx workflow: shards cover every scenario file exactly once and feed the required check', () => {
  const files = fs.readdirSync(path.join(__dirname, '..', 'tools', 'test-gx', 'scenarios')).filter(f => /\.ya?ml$/.test(f)).sort();
  const m = testGx.match(/files: \[([^\]]+)\]/);
  assert.ok(m, 'matrix of scenario files');
  const shards = [...m[1].matchAll(/(?:^|,\s*)(?:'([^']+)'|([^,'\s]+))/g)]
    .map(([, grouped, single]) => (grouped || single).split(';').map(lane => lane.split(',')));
  assert.ok(shards.some(shard => shard.length > 1), 'independent lanes run on the same runner');
  assert.ok(shards.flat().some(lane => lane.length > 1), 'short files share a stack');
  assert.deepEqual(shards.flat(2).sort(), files, 'every scenario file runs in exactly one lane');
  assert.match(testGx, /fail-fast: false/);
  assert.match(testGx, /run-ci-shard\.sh "\$FILES"/);
  assert.match(testGxShard, /run-scenarios\.js --file "\$files"/);
  const final = testGx.split(/^  scenarios:/m)[1];
  assert.match(final, /if: always\(\)/);
  assert.match(final, /needs: \[reuse, build, run\]/);
  assert.match(final, /\[\[ "\$BUILD_RESULT" == success \]\]/);
  assert.match(final, /\[\[ "\$RESULT" == success \]\]/);
});

test('test-gx workflow: only PRs can skip scenarios based on changed paths', () => {
  const detect = testGx.split('name: Detect relevant changes')[1].split('\n      - ')[0];
  assert.match(detect, /if \[\[ "\$EVENT" == "pull_request" &&[\s\S]+?git diff --no-renames --name-only -z "\$BASE_SHA" HEAD[\s\S]+?else\s+node tools\/test-gx\/select-scenarios\.js\s+fi/);
  assert.doesNotMatch(detect, /github\.event\.before/);
  assert.match(testGx, /name: Run selected scenarios\s+if: steps\.selection\.outputs\.files != ''/);
});

test('test-gx workflow: matrix uses the build job artifact without rebuilding images', () => {
  const [, build, run] = testGx.split(/^  (?:build|run|scenarios):\r?$/m);
  assert.match(build, /name: Build synthetic Node-RED image\s+if: .*nodered-cache.outputs.cache-hit != 'true'/);
  assert.match(build, /key: test-gx-nodered-[^\n]+Dockerfile[^\n]+package-lock\.json[^\n]+nodered-input\.outputs\.fixture/);
  assert.match(build, /cache-from: type=gha/);
  assert.match(build, /cache-to: type=gha/);
  assert.match(build, /docker save mqtt:latest "test-gx-nodered:\$TEST_GX_TAG"/);
  assert.match(build, /image-artifact: \$\{\{ steps\.bundle\.outputs\.name \}\}/);
  assert.match(build, /uses: actions\/upload-artifact@[a-f0-9]+\s+[^\n]+\s+with:\s+name: \$\{\{ steps\.bundle\.outputs\.name \}\}/);
  assert.match(run, /name: scenarios \(\$\{\{ matrix\.files \}\}\)\s+needs: build/);
  assert.match(run, /needs: build\s+if: \$\{\{ !cancelled\(\) && needs\.build\.result == 'success' \}\}/);
  assert.match(run, /uses: actions\/download-artifact@[a-f0-9]+\s+[^\n]+\s+with:\s+name: \$\{\{ needs\.build\.outputs\.image-artifact \}\}/);
  assert.match(run, /docker load --input "\$RUNNER_TEMP\/test-gx-images\.tar\.zst"/);
  assert.match(testGxShard, /"\$\{compose\[@\]\}" up -d --no-build/);
  assert.doesNotMatch(run + testGxShard, /docker build|compose .+ build nodered|up .+ --build/);
});

test('Test GX isolates public image pulls before building and running scenarios', () => {
  const [, build, run] = testGx.split(/^  (?:build|run|scenarios):\r?$/m);
  for (const [job, marker] of [[build, 'docker buildx create'], [run, 'Run selected scenarios']]) {
    const step = job.split('name: Isolate public image pulls')[1]?.split('\n      - ')[0];
    assert.ok(step);
    assert.match(step, /DOCKER_CONFIG=.*mktemp -d.*RUNNER_TEMP.*GITHUB_ENV/);
    assert.ok(job.indexOf('name: Isolate public image pulls') < job.indexOf(marker));
    assert.doesNotMatch(step, /docker (login|logout|pull)|continue-on-error/);
  }
});
