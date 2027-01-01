#!/bin/bash

# Shared exclusions for copying Hermes Agent source into the hermes-agent-src
# volume (this entrypoint) and staging it into /app/hermes-agent-src
# (docker_init.bash). Keeping them here makes the list reachable from the
# Agent container's single-file bind mount and from
# /apptoo/docker_agent_entrypoint.bash inside the Web image.
AGENT_SOURCE_EXCLUDES_ANY=(
    '*.egg-info'
    'build'
    'dist'
    '__pycache__'
    '.git'
    '.playwright'
    'venv'
    '.venv'
    'uv-cache'
)
AGENT_SOURCE_EXCLUDES_ROOT=(
    'tools/.install.lock'
)

agent_source_store_entries() {
    local facts="$1/tools/facts.json"
    [[ -f "$facts" ]] || return 0
    python3 - "$facts" <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as handle:
    data = json.load(handle)
packages = data.get("packages")
if not isinstance(packages, dict):
    raise SystemExit("tools/facts.json packages must be an object")
for pkg in packages.values():
    if not isinstance(pkg, dict) or "entry" not in pkg:
        continue
    entry = pkg["entry"]
    if not isinstance(entry, str) or not entry or "/" in entry or entry in (".", ".."):
        raise SystemExit(f"Invalid tools/facts.json entry: {entry!r}")
    print(entry)
PY
}

copy_agent_source() {
    local src="$1"
    local dst="$2"
    local mode="${3:-keep-facts}"
    local entry entries pattern rel
    local root_excludes=("${AGENT_SOURCE_EXCLUDES_ROOT[@]}")

    entries="$(agent_source_store_entries "$src")" || return 1
    while IFS= read -r entry; do
        if [[ -n "$entry" ]]; then
            root_excludes+=("tools/$entry")
        fi
    done <<< "$entries"

    case "$mode" in
        keep-facts) ;;
        --exclude-facts) root_excludes+=("tools/facts.json") ;;
        *)
            echo "Unknown copy_agent_source mode: $mode" >&2
            return 1
            ;;
    esac

    if command -v rsync >/dev/null 2>&1; then
        local rsync_excludes=()
        for pattern in "${AGENT_SOURCE_EXCLUDES_ANY[@]}"; do
            rsync_excludes+=("--exclude=$pattern")
        done
        for rel in "${root_excludes[@]}"; do
            rsync_excludes+=("--exclude=/$rel")
        done
        rsync -aH --numeric-ids "${rsync_excludes[@]}" "$src/" "$dst/"
    else
        # Apply exclusions while archiving so unreadable excluded entries
        # (such as .playwright/ or tools/.install.lock) are never traversed or opened.
        local tar_excludes=()
        for pattern in "${AGENT_SOURCE_EXCLUDES_ANY[@]}"; do
            tar_excludes+=("--exclude=$pattern")
        done
        for rel in "${root_excludes[@]}"; do
            tar_excludes+=("--exclude=./$rel")
        done
        local tar_extract=(-xpf -)
        if [[ "$(id -u)" == "0" ]]; then
            tar_extract+=(--same-owner --numeric-owner)
        fi
        (
            set -o pipefail
            ( cd "$src" && tar -cf - "${tar_excludes[@]}" . ) | ( cd "$dst" && tar "${tar_extract[@]}" )
        )
    fi
}

run_agent_entrypoint() {
    set -euo pipefail

    # Keep /opt/hermes on the image filesystem so a stale volume cannot hide its tools.
    local source_dir=/opt/hermes
    local shared_dir=/var/lib/talaria/hermes-agent-src
    local marker="$shared_dir/.talaria-source-revision"
    local ready=/tmp/talaria-agent-source-ready
    local revision

    rm -f "$ready"
    mountpoint -q "$shared_dir" || { echo "Agent source volume is not mounted" >&2; exit 1; }

    revision=$(python3 - <<'PY'
import json
from pathlib import Path
import re

source = Path('/opt/hermes')
stamp = source / 'install-stamp.json'
# Older images embed their OCI revision in .hermes_build_sha instead of a stamp.
revision = json.loads(stamp.read_text())['commit'] if stamp.exists() else (source / '.hermes_build_sha').read_text().strip()
if not isinstance(revision, str) or not re.fullmatch(r'[a-f0-9]{40}', revision):
    raise SystemExit('Agent image has no valid source revision')
print(revision)
PY
    )

    # Serialize writers if two containers are accidentally started on the same cache.
    exec 9>"$shared_dir/.talaria-source.lock"
    flock -x 9
    if [[ ! -f "$marker" || "$(cat "$marker")" != "$revision" ]]; then
        echo "Refreshing shared Agent source to $revision"
        # Remove the completion marker first. An interrupted copy is retried on restart.
        rm -f "$marker"
        find "$shared_dir" -mindepth 1 -maxdepth 1 ! -name .talaria-source.lock -exec rm -rf -- {} +
        # Keep tools/facts.json in the volume so docker_init.bash can read the store index.
        copy_agent_source "$source_dir" "$shared_dir" keep-facts
        printf '%s\n' "$revision" > "$marker.tmp"
        mv -f "$marker.tmp" "$marker"
    else
        echo "Shared Agent source already at $revision"
    fi
    flock -u 9
    exec 9>&-
    touch "$ready"

    # Preserve upstream PID 1 supervision, UID/GID remapping, and command handling.
    exec /opt/hermes/docker/entrypoint-dispatch.sh "$@"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
    run_agent_entrypoint "$@"
fi
