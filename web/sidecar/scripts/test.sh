#!/usr/bin/env bash
# Run the shared fast/process/compatibility suite. Fast and synthetic process
# layers need only pytest; compatibility uses the selected Agent interpreter.
# Without an Agent checkout, the existing checker provisions the active pin.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
runner="${TALARIA_WEB_TEST_PYTHON:-python3}"
if [[ -z "${TALARIA_WEB_AGENT_DIR:-}" && "$("$runner" "$here/scripts/suite_runner.py" --requires-agent "$@")" == true ]]; then
  exec "$runner" "$here/../../scripts/check-agent-compatibility.py" --skip-docker --skip-sidecar-tests \
    --command "$here/scripts/test.sh" "$@"
fi
venv="$here/.venv"
if [[ ! -x "$venv/bin/python" ]]; then
  "$runner" -m venv "$venv"
  # pytest 9.2 renames parametrized case ids, which the reviewed inventory in tests/process_inventory.json lists.
  "$venv/bin/python" -m pip install --quiet --disable-pip-version-check "pytest>=8,<9.2"
fi
state=$(mktemp -d "${TMPDIR:-/tmp}/talaria-sidecar-tests.XXXXXXXX")
state=$(cd "$state" && pwd -P)
suite_pid=
cleanup() {
  trap '' INT TERM
  if [[ -n "$suite_pid" ]]; then
    kill -TERM "$suite_pid" 2>/dev/null || true
    wait "$suite_pid" 2>/dev/null || true
  fi
  TMPDIR="$state" "$venv/bin/python" -I "$here/scripts/suite_runner.py" --reap-state || echo "Sidecar state sweep failed" >&2
  if [[ "${GITHUB_ACTIONS:-}" != true ]]; then
    rm -rf -- "$state"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
cd "$here"
# GitHub's relocated Linux Python needs LD_LIBRARY_PATH; nothing else from the caller's environment leaks in.
env -i PATH="$PATH" HOME="$state" TMPDIR="$state" ${LD_LIBRARY_PATH:+LD_LIBRARY_PATH="$LD_LIBRARY_PATH"} \
  GITHUB_ACTIONS="${GITHUB_ACTIONS:-}" \
  TALARIA_WEB_IMPORTER_DIR="${TALARIA_WEB_IMPORTER_DIR:-}" \
  TALARIA_WEB_AGENT_DIR="${TALARIA_WEB_AGENT_DIR:-}" \
  TALARIA_WEB_PYTHON="${TALARIA_WEB_PYTHON:-}" \
  TALARIA_WEB_PM_TOOLS="${TALARIA_WEB_PM_TOOLS:-}" \
  ${TALARIA_SIDECAR_WORKERS+TALARIA_SIDECAR_WORKERS="$TALARIA_SIDECAR_WORKERS"} \
  ${TALARIA_SIDECAR_TOTAL_WORKERS:+TALARIA_SIDECAR_TOTAL_WORKERS="$TALARIA_SIDECAR_TOTAL_WORKERS"} \
  PYTHONPATH="$here" \
  "$venv/bin/python" "$here/scripts/suite_runner.py" "$@" &
suite_pid=$!
status=0
wait "$suite_pid" || status=$?
suite_pid=
exit "$status"
