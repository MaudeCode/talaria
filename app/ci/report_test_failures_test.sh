#!/usr/bin/env bash
# ci/report-test-failures against a fake gh that records each status it is asked to post; never calls GitHub.
set -euo pipefail
# macOS bash 3.2 ignores a failed [[ ]] under set -e, so every check exits itself.
source "$(dirname "$0")/test_assertions.sh"

script="$(cd "$(dirname "$0")" && pwd)/report-test-failures"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/bin"
cat > "$work/bin/gh" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$REPORT_TEST_DIR/posts"
EOF
chmod +x "$work/bin/gh"
use_fake_tools "$work/bin"
export REPORT_TEST_DIR="$work" GITHUB_REPOSITORY=MaudeCode/talaria \
  GITHUB_SERVER_URL=https://github.com GITHUB_RUN_ID=42
sha=$(printf 'a%.0s' {1..40})

posts_reach() { [[ $(wc -l < "$work/posts" | tr -d ' ') -ge $1 ]]; }

# report POSTS LOG-LINES...: follows a log that gains these lines after it starts, waits for POSTS statuses, then stops
# it the way the step does.
report() {
  local expected=$1
  shift
  : > "$work/posts"; : > "$work/log"
  "$script" "$work/log" "$sha" "App test failures (shard 2)" &
  local reporter=$!
  printf '%s\n' "$@" >> "$work/log"
  wait_until "$expected status post(s)" posts_reach "$expected"
  kill "$reporter"
  wait "$reporter" || { echo "report-test-failures did not stop cleanly" >&2; exit 1; }
}

# A passing log posts nothing: the reporter reads in order, so the one post is the failure appended after it.
report 1 "Test Case '-[TalariaTests.ChatViewModelSendTests testSend]' started." \
       "Test Case '-[TalariaTests.ChatViewModelSendTests testSend]' passed (3.2 seconds)." \
       "Test Case '-[TalariaTests.SentinelTests testAfterThePass]' failed (0.1 seconds)."
[[ $(wc -l < "$work/posts" | tr -d ' ') == 1 && "$(cat "$work/posts")" == *"description=1 failed, latest SentinelTests.testAfterThePass"* ]] ||
  { echo "Expected no status for a passing log, got: $(cat "$work/posts")" >&2; exit 1; }

# Each failing test posts one failure status on the tested commit, numbered and naming the latest.
report 2 "Test Case '-[TalariaTests.SessionListHostedTests testChangesSheetAndFileBrowserLoadThenNavigate]' failed (113.6 seconds)." \
       "Test Case '-[TalariaTests.ChatViewModelSendTests testSend]' passed (3.2 seconds)." \
       "Test Case '-[TalariaTests.ComposerChipLayoutTests testSheet]' failed (40.1 seconds)."
[[ $(wc -l < "$work/posts" | tr -d ' ') == 2 ]] || { echo "Expected two statuses, got: $(cat "$work/posts")" >&2; exit 1; }
first=$(sed -n 1p "$work/posts")
[[ "$first" == *"repos/MaudeCode/talaria/statuses/$sha"* && "$first" == *"state=failure"* ]] || { echo "Bad post: $first" >&2; exit 1; }
[[ "$first" == *"context=App test failures (shard 2)"* && "$first" == *"target_url=https://github.com/MaudeCode/talaria/actions/runs/42"* ]] || { echo "Bad post: $first" >&2; exit 1; }
[[ "$first" == *"description=1 failed, latest SessionListHostedTests.testChangesSheetAndFileBrowserLoadThenNavigate"* ]] || { echo "Bad post: $first" >&2; exit 1; }
[[ "$(sed -n 2p "$work/posts")" == *"description=2 failed, latest ComposerChipLayoutTests.testSheet"* ]] || { echo "Bad second post" >&2; exit 1; }

# Once a shard's tests passed, --passed replaces any earlier failure under the same context with success.
: > "$work/posts"
"$script" --passed "$sha" "App test failures (shard 2)"
post=$(cat "$work/posts")
[[ "$post" == *"statuses/$sha"* && "$post" == *"state=success"* && "$post" == *"context=App test failures (shard 2)"* ]] ||
  { echo "Bad passed post: $post" >&2; exit 1; }

# Stopping it leaves nothing following the log.
if pgrep -f "tail -n \+1 -F $work/log" > /dev/null; then echo "report-test-failures left its log follower running" >&2; exit 1; fi

echo "report-test-failures checks passed."
