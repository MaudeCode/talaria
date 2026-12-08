#!/usr/bin/env bash
# ci/background with synthetic commands; no runner.
set -euo pipefail
source "$(dirname "$0")/test_assertions.sh"

script="$(cd "$(dirname "$0")" && pwd)/background"
RUNNER_TEMP="$(mktemp -d)"
export RUNNER_TEMP
trap 'rm -rf "$RUNNER_TEMP"' EXIT

# The command runs detached with its own arguments; wait prints its log and passes its status on.
# The command finishes only once the test lets it, after checking that nothing was printed before it finished.
"$script" start passing bash -c 'until [[ -f "$2" ]]; do sleep 0.05; done; echo "prepared $1"' _ "a simulator" "$RUNNER_TEMP/go"
expect_eq "$(cat "$RUNNER_TEMP/passing.log" 2>/dev/null)" ""
: > "$RUNNER_TEMP/go"
expect_eq "$("$script" wait passing)" "prepared a simulator"

"$script" start failing bash -c 'echo broken; exit 3'
status=0
output=$("$script" wait failing) || status=$?
expect_eq "$status" 3
expect_eq "$output" "broken"

# A command killed before it recorded a status fails rather than waiting forever.
"$script" start killed sleep 30
kill -9 "$(cat "$RUNNER_TEMP/killed.pid")"
status=0
output=$("$script" wait killed 2>&1) || status=$?
expect_eq "$status" 1
expect_glob "$output" "*killed stopped without a result*"

status=0
"$script" bogus name 2>/dev/null || status=$?
expect_eq "$status" 64
echo "background: ok"
