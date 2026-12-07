#!/usr/bin/env bash
set -euo pipefail

if [[ "${GITHUB_ACTIONS:-}" != true || -z "${RUNNER_TEMP:-}" || "${1:-}" == "" ]]; then
  echo 'run-ci-shard.sh must run on a GitHub Actions runner with a selected shard' >&2
  exit 2
fi

run_lane() (
  set -euo pipefail
  lane="$1" files="$2" out="test-gx-artifacts/lane-$1"
  local offset=$((lane * 100))
  export TEST_GX_COMPOSE_PROJECT="test-gx-$lane"
  export TEST_GX_ADMIN_PORT=$((1881 + offset)) TEST_GX_API_PORT=$((8081 + offset))
  export TEST_GX_SSH_PORT=$((2222 + offset)) TEST_GX_DBUS_PORT=$((3000 + offset)) TEST_GX_WEB_PORT=$((8080 + offset))
  export TEST_GX_API="http://127.0.0.1:$TEST_GX_API_PORT" TEST_GX_ADMIN="http://127.0.0.1:$TEST_GX_ADMIN_PORT"
  compose=(docker compose -p "$TEST_GX_COMPOSE_PROJECT" -f tools/test-gx/docker-compose.yml -f "$TEST_GX_COMPOSE_OVERRIDE")
  mkdir -p "$out"
  printf '%s\n' "$files" > "$out/files.txt"

  collect() {
    local status=$? diag=0
    "${compose[@]}" logs --no-color > "$out/compose.log" 2>&1 || diag=1
    "${compose[@]}" logs --no-color nodered > "$out/nodered.log" 2>&1 || diag=1
    if ! curl --fail --silent --show-error --max-time 10 "$TEST_GX_API/writes" -o "$out/writes.json"; then
      rm -f "$out/writes.json"
      diag=1
    fi
    "${compose[@]}" down -v || diag=1
    if ((diag)); then
      echo "::error::Could not collect diagnostics or clean up Test GX lane $lane." >&2
      if ((status == 0)); then status=1; fi
    fi
    exit "$status"
  }
  trap collect EXIT
  local start=$SECONDS
  "${compose[@]}" up -d --no-build
  local deadline=$((SECONDS + 300))
  while ! curl --fail --silent --max-time 3 "$TEST_GX_API/state" -o /dev/null ||
        ! curl --fail --silent --max-time 3 "$TEST_GX_ADMIN/flows" -o /dev/null; do
    if ((SECONDS >= deadline)); then
      echo "::error::Test GX lane $lane was not ready within 5 minutes." >&2
      return 1
    fi
    sleep 1
  done
  printf 'Lane %s startup: %ss (%s)\n' "$lane" "$((SECONDS - start))" "$files"
  node tools/test-gx/run-scenarios.js --file "$files" --junit "$out/junit.xml"
)

ssh-keygen -q -t ed25519 -N '' -C test-gx -f "$RUNNER_TEMP/test-gx-key"
cp "$RUNNER_TEMP/test-gx-key.pub" tools/test-gx/test_key.pub
IFS=';' read -ra lanes <<< "$1"
pids=()
for i in "${!lanes[@]}"; do
  run_lane "$i" "${lanes[i]}" &
  pids+=("$!")
done
status=0
for pid in "${pids[@]}"; do
  wait "$pid" || status=1
done
exit "$status"
