---
name: test-gx-local
description: Run Test GX scenarios locally in Docker (Venus simulator + Node-RED with the synthetic fixture) - start the stack, run one scenario file or one scenario, read the result, stop the stack. Use when the user asks to run GX tests / Test GX / scenarios locally, reproduce a failing Test GX scenario, or check a new scenario before pushing.
---

# Test GX locally

Fake data only: never pass a real backup unless the owner asks (`-Backup` needs a sanitized directory).

On a shared Docker host, do not use `up.ps1` or `-Down`: the script deletes the selected project's volume. Build the synthetic fixture with `node tools/test-gx/build-fixture.js`, then use `docker compose -p <unique-project> -f tools/test-gx/docker-compose.yml -f tools/test-gx/docker-compose.fixture.yml up -d --build` with a unique `TEST_GX_TAG` and `TEST_GX_SIM=emu`. Check that the fixed localhost ports are free first. Set `TEST_GX_COMPOSE_PROJECT` and `TEST_GX_COMPOSE_OVERRIDE` for the scenario runner. Stop the same named project with `docker compose … down` without `-v`.

1. **Docker up:** Start the stack from the repo root:
   `.\tools\test-gx\up.ps1 -Sim emu` (builds the image the first time, ~5 min). Ready when
   `http://127.0.0.1:8081/state` and `http://127.0.0.1:1881/flows` answer.
   Startup and scenario execution probe `docker info` with a 20-second deadline. If they report
   `Docker is not running / not responding` (exit 2), start Docker Desktop and check its WSL 2 backend.
   Retry once Docker Desktop reports the engine is ready, or rely on Test GX CI if the local engine remains unavailable.
2. **Run scenarios** (long: start in the background or a terminal tab, never block on it):
   - one file: `node tools/test-gx/run-scenarios.js --file heating-review.yml --junit out/junit.xml`
   - one scenario: `node tools/test-gx/run-scenarios.js --scenario "<exact name>"`
   - all: `node tools/test-gx/run-scenarios.js`
   Progress lines `RUNNING <name>: N real min elapsed` are normal; a scenario's real time depends on its `faketime`
   rate (`@2026-11-16 20:00:00 x60`).
3. **Read the result:** `PASS` / `FAIL <name>: step N: expected ..., received ...` / `EXPECTED_FAIL`. On a failure, read
   the step in `tools/test-gx/scenarios/<file>.yml`, the emulator writes (`curl http://127.0.0.1:8081/writes`) and the
   Node-RED log (`docker compose -p test-gx logs nodered`).
4. **Rules:** Test GX work does not change production `NN` sources. A real production bug is marked `expected_fail`
   with a reference and fixed in its own PR. A new scenario file must be added to the `files` matrix in
   `.github/workflows/test-gx.yml` (a unit test checks it).
5. **Stop:** `.\tools\test-gx\up.ps1 -Down`. Do not remove Docker data volumes without the owner.

CI: `test-gx.yml` runs shards in parallel; short scenario files can share one stack. The required check is the final `scenarios` job.
