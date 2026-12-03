#!/bin/sh
# `npm ci` for the image build, rerun when a registry download stalls. npm retries a request that times out, but not
# a package tarball whose transfer stalls after its response began (pacote retries only corrupt data), so one stalled
# socket fails the whole install after fetch-timeout (CI run 47034706799). A rerun reuses every tarball already in the
# cache and fetches the rest. Only npm's own timeout and reset codes rerun; any other failure fails at once.
set -u
log=$(mktemp)
attempt=1
while :; do
    # A minute without a byte is a stall; npm's five-minute default spent most of a smoke job's budget on one.
    { npm ci --fetch-timeout=60000 "$@" 2>&1; echo $? > "$log.status"; } | tee "$log"
    status=$(cat "$log.status")
    if [ "$status" = 0 ] || [ "$attempt" -ge 3 ] \
        || ! grep -Eq 'npm error code (EIDLETIMEOUT|ETIMEDOUT|ECONNRESET|ECONNECTIONTIMEOUT|ERESPONSETIMEOUT|ETRANSFERTIMEOUT)$' "$log"; then
        rm -f "$log" "$log.status"
        exit "$status"
    fi
    attempt=$((attempt + 1))
    echo "npm ci: a registry download stalled; installing again (attempt $attempt of 3)" >&2
done
