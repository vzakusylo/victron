'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const test = require('node:test');

test('parallel CI lanes use isolated projects and endpoints and both clean up on a scenario failure',
    { skip: process.platform !== 'linux' }, t => {
        const dir = mkdtempSync(join(tmpdir(), 'test-gx-shard-'));
        t.after(() => rmSync(dir, { recursive: true, force: true }));
        mkdirSync(join(dir, 'tools', 'test-gx'), { recursive: true });
        const result = spawnSync('bash', ['-c', `
ssh-keygen() { touch "$RUNNER_TEMP/test-gx-key.pub"; }
docker() {
  [[ "$3" == "$TEST_GX_COMPOSE_PROJECT" ]] || return 4
  if [[ "$8" == down ]]; then touch "$RUNNER_TEMP/$3.down"; fi
}
curl() {
  case "\${@: -3:1}" in
    "$TEST_GX_API/"*|"$TEST_GX_ADMIN/"*) ;;
    *) return 4 ;;
  esac
  if [[ "\${@: -1}" != /dev/null ]]; then touch "\${@: -1}"; fi
}
node() {
  printf '%s %s %s\\n' "$TEST_GX_COMPOSE_PROJECT" "$TEST_GX_API" "$TEST_GX_ADMIN" > "$5"
  [[ "$3" != failure.yml ]]
}
export -f ssh-keygen docker curl node
bash "$1" 'success.yml,other.yml;failure.yml'
`, 'test', join(__dirname, '..', 'tools', 'test-gx', 'run-ci-shard.sh')], {
            cwd: dir, env: { ...process.env, GITHUB_ACTIONS: 'true', RUNNER_TEMP: dir, TEST_GX_COMPOSE_OVERRIDE: 'fixture.yml' },
            encoding: 'utf8', timeout: 10_000
        });
        assert.equal(result.status, 1, result.error?.message || result.stderr);
        for (const [index, files, api, admin] of [
            [0, 'success.yml,other.yml', 8081, 1881], [1, 'failure.yml', 8181, 1981]
        ]) {
            const lane = join(dir, 'test-gx-artifacts', `lane-${index}`);
            assert.equal(readFileSync(join(lane, 'files.txt'), 'utf8').trim(), files);
            assert.equal(readFileSync(join(lane, 'junit.xml'), 'utf8').trim(),
                `test-gx-${index} http://127.0.0.1:${api} http://127.0.0.1:${admin}`);
            assert.equal(readFileSync(join(dir, `test-gx-${index}.down`), 'utf8'), '');
        }
    });
