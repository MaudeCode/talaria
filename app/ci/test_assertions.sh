#!/usr/bin/env bash
# Assertions for the ci/*_test.sh suites. macOS bash 3.2 does not exit on a failed [[ ]] under set -e, so a bare
# [[ ]] assertion passed whatever it checked (TAL-752). Each of these exits on its own and says what it expected.
# Source it: source "$(dirname "$0")/test_assertions.sh"

# Keep child shells from restoring host tools ahead of the fakes.
use_fake_tools() {
  unset BASH_ENV ENV
  export PATH="$1:$PATH"
}

# Usage: expect_eq ACTUAL EXPECTED
expect_eq() {
  [[ "$1" == "$2" ]] || { printf "Expected '%s', got '%s'\n" "$2" "$1" >&2; exit 1; }
}

# Usage: expect_glob ACTUAL PATTERN (a shell glob, such as '*text*')
expect_glob() {
  # shellcheck disable=SC2053 # The unquoted pattern is the glob.
  [[ "$1" == $2 ]] || { printf "Expected '%s' to match %s\n" "$1" "$2" >&2; exit 1; }
}

# Usage: expect_regex ACTUAL REGEX (extended)
expect_regex() {
  [[ "$1" =~ $2 ]] || { printf "Expected '%s' to match /%s/\n" "$1" "$2" >&2; exit 1; }
}

# Usage: wait_until DESCRIPTION COMMAND [ARGUMENT...]: polls COMMAND until it succeeds. Every wait of a suite shares one
# ceiling, TEST_DEADLINE seconds after the suite started (30 by default), so a stalled runner fails with what it awaited
# instead of reading a record before it is written.
wait_until() {
  local what=$1
  shift
  until "$@"; do
    (( SECONDS < ${TEST_DEADLINE:-30} )) || { printf 'Timed out waiting for %s\n' "$what" >&2; exit 1; }
    sleep 0.05
  done
}
