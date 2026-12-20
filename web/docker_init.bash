#!/bin/bash

set -e

error_exit() {
  echo -n "!! ERROR: "
  echo $*
  echo "!! Exiting script (ID: $$)"
  exit 1
}

ok_exit() {
  echo $*
  echo "++ Exiting script (ID: $$)"
  exit 0
}

# Normalize before volume discovery or defaults can shadow a legacy setting.
source /apptoo/scripts/lib/normalize-web-env.sh || error_exit "Could not normalize Talaria Web environment"
export TALARIA_WEB_HOST="${TALARIA_WEB_HOST-0.0.0.0}"
export TALARIA_WEB_PORT="${TALARIA_WEB_PORT-8787}"

## Environment variables loaded when passing environment variables from user to user
# Ignore list: variables to ignore when loading environment variables from user to user
export ENV_IGNORELIST="HOME PWD USER SHLVL TERM OLDPWD SHELL _ SUDO_COMMAND HOSTNAME LOGNAME MAIL SUDO_GID SUDO_UID SUDO_USER CHECK_NV_CUDNN_VERSION VIRTUAL_ENV VIRTUAL_ENV_PROMPT ENV_IGNORELIST ENV_OBFUSCATE_PART"
# Obfuscate part: part of the key to obfuscate when loading environment variables from user to user, ex: HF_TOKEN, ...
export ENV_OBFUSCATE_PART="TOKEN API KEY PASSWORD SECRET CREDENTIAL COOKIE SESSION"

# Check for ENV_IGNORELIST and ENV_OBFUSCATE_PART
if [ -z "${ENV_IGNORELIST+x}" ]; then error_exit "ENV_IGNORELIST not set"; fi
if [ -z "${ENV_OBFUSCATE_PART+x}" ]; then error_exit "ENV_OBFUSCATE_PART not set"; fi

# whoami fails under set -e if the UID has no /etc/passwd entry (k8s runAsUser).
whoami=$(whoami 2>/dev/null || echo "uid-$(id -u)")
script_dir=$(dirname $0)
script_name=$(basename $0)
echo ""; echo ""
echo "======================================"
echo "=================== Starting script (ID: $$)"
echo "== Running ${script_name} in ${script_dir} as ${whoami}"
script_fullname=$0
echo "  - script_fullname: ${script_fullname}"
ignore_value="VALUE_TO_IGNORE"

# Keep init scratch files private to the container user that owns them.
umask 0077

write_privtmpfile() {
  tmpfile=$1
  if [ -z "${tmpfile}" ]; then error_exit "write_privtmpfile: missing argument"; fi
  if [ -f "$tmpfile" ]; then rm -f "$tmpfile"; fi
  printf '%s' "$2" > "$tmpfile"
  chmod 600 "$tmpfile"
}

itdir=/tmp/hermeswebui_init
if [ ! -d "$itdir" ]; then mkdir -p "$itdir"; fi
chmod 700 "$itdir" || error_exit "Failed to secure $itdir"
if [ ! -d "$itdir" ]; then error_exit "Failed to create $itdir"; fi

# Set user and group id
# logic: if not set and file exists, use file value, else use default. Create file for persistence when the container is re-run
# reasoning: needed when using docker compose as the file will exist in the stopped container, and changing the value from environment variables or configuration file must be propagated from the root init phase to the hermeswebui runtime phase
it=$itdir/hermeswebui_user_uid
# Remember where the value came from. Auto-detection must never overwrite an
# identity the operator chose explicitly — including the legitimate value 1024,
# which is also the built-in default and was therefore indistinguishable from
# "unset" (#7027). The source is persisted next to the value because `su` drops
# the environment when this script re-enters as the runtime user, so an explicit
# choice would otherwise look like a detected one on the second pass.
it_source=$itdir/hermeswebui_user_uid_source
_wanted_uid_source=""
if [ -n "${WANTED_UID+x}" ]; then
  _wanted_uid_source=explicit
elif [ -f $it ]; then
  WANTED_UID=$(cat $it)
  if [ -f $it_source ]; then _wanted_uid_source=$(cat $it_source); fi
fi
# Auto-detect from mounted volumes if still unset (#569, #668, #7027).
# On macOS, host UIDs start at 501. Using the wrong UID means the container
# user cannot read the bind-mounted files, making the workspace appear empty.
# In two-container setups (hermes-agent + hermes-webui), the shared hermes-home
# volume may be owned by the agent container's UID — detect from there first.
if [ "$_wanted_uid_source" != "explicit" ] && { [ -z "${WANTED_UID+x}" ] || [ "${WANTED_UID}" = "1024" ]; }; then
  # Priority 1: the configured state dir first (#7027) — in a single-container
  # deploy it is a bind mount by definition, so its owner is the host identity
  # the container has to match — then the hermes-home shared volume, which
  # covers two-container Zeabur/Compose setups (#668)
  for _probe_dir in "${TALARIA_WEB_STATE_DIR:-/app/data}" "/home/hermeswebui/.hermes" "$HERMES_HOME" "/opt/data"; do
    if [ -d "$_probe_dir" ]; then
      _detected_uid=$(stat -c '%u' "$_probe_dir" 2>/dev/null || echo "")
      if [ -n "$_detected_uid" ] && [ "$_detected_uid" != "0" ]; then
        echo "-- Auto-detected UID: $_detected_uid (from $_probe_dir)"
        WANTED_UID=$_detected_uid
        break
      fi
    fi
  done
fi
if [ "$_wanted_uid_source" != "explicit" ] && { [ -z "${WANTED_UID+x}" ] || [ "${WANTED_UID}" = "1024" ]; }; then
  # Priority 2: /workspace bind-mount — a useful signal when it is actually
  # bind-mounted, but a stock image ships /workspace owned by the build-time
  # 1024, which says nothing about the host, so it stays below the state dir (#7027)
  if [ -d "/workspace" ]; then
    _detected_uid=$(stat -c '%u' "/workspace" 2>/dev/null || echo "")
    if [ -n "$_detected_uid" ] && [ "$_detected_uid" != "0" ]; then
      echo "-- Auto-detected workspace UID: $_detected_uid (from /workspace)"
      WANTED_UID=$_detected_uid
    fi
  fi
fi
WANTED_UID=${WANTED_UID:-1024}
write_privtmpfile $it "$WANTED_UID"
write_privtmpfile $it_source "${_wanted_uid_source:-detected}"
echo "-- WANTED_UID: \"${WANTED_UID}\""

it=$itdir/hermeswebui_user_gid
it_source=$itdir/hermeswebui_user_gid_source
_wanted_gid_source=""
if [ -n "${WANTED_GID+x}" ]; then
  _wanted_gid_source=explicit
elif [ -f $it ]; then
  WANTED_GID=$(cat $it)
  if [ -f $it_source ]; then _wanted_gid_source=$(cat $it_source); fi
fi
# Auto-detect GID from mounted volumes to match (#569, #668, #7027)
if [ "$_wanted_gid_source" != "explicit" ] && { [ -z "${WANTED_GID+x}" ] || [ "${WANTED_GID}" = "1024" ]; }; then
  # Priority 1: configured state dir first, then the hermes-home shared volume
  for _probe_dir in "${TALARIA_WEB_STATE_DIR:-/app/data}" "/home/hermeswebui/.hermes" "$HERMES_HOME" "/opt/data"; do
    if [ -d "$_probe_dir" ]; then
      _detected_gid=$(stat -c '%g' "$_probe_dir" 2>/dev/null || echo "")
      if [ -n "$_detected_gid" ] && [ "$_detected_gid" != "0" ]; then
        echo "-- Auto-detected GID: $_detected_gid (from $_probe_dir)"
        WANTED_GID=$_detected_gid
        break
      fi
    fi
  done
fi
if [ "$_wanted_gid_source" != "explicit" ] && { [ -z "${WANTED_GID+x}" ] || [ "${WANTED_GID}" = "1024" ]; }; then
  # Priority 2: /workspace bind-mount — lower priority for the same reason as UID (#7027)
  if [ -d "/workspace" ]; then
    _detected_gid=$(stat -c '%g' "/workspace" 2>/dev/null || echo "")
    if [ -n "$_detected_gid" ] && [ "$_detected_gid" != "0" ]; then
      echo "-- Auto-detected workspace GID: $_detected_gid (from /workspace)"
      WANTED_GID=$_detected_gid
    fi
  fi
fi
WANTED_GID=${WANTED_GID:-1024}
write_privtmpfile $it "$WANTED_GID"
write_privtmpfile $it_source "${_wanted_gid_source:-detected}"
echo "-- WANTED_GID: \"${WANTED_GID}\""

echo "== Most Environment variables set"

# Check user id and group id
new_gid=`id -g`
new_uid=`id -u`
echo "== user ($whoami)"
echo "  uid: $new_uid / WANTED_UID: $WANTED_UID"
echo "  gid: $new_gid / WANTED_GID: $WANTED_GID"

save_env() {
  tosave=$1
  echo "-- Saving environment variables to $tosave"
  env | sort > "$tosave"
}

load_env() {
  tocheck=$1
  overwrite_if_different=$2
  ignore_list="${ENV_IGNORELIST}"
  obfuscate_part="${ENV_OBFUSCATE_PART}"
  if [ -f "$tocheck" ]; then
    echo "-- Loading environment variables from $tocheck (overwrite existing: $overwrite_if_different) (ignorelist: $ignore_list) (obfuscate: $obfuscate_part)"
    # Read whole lines, then split at the FIRST '=' only. Splitting on every
    # '=' (IFS='=' read -r key value) makes read drop a single trailing '='
    # from values, corrupting secrets such as openssl rand -base64 32 output
    # (44 chars ending in '=').
    while IFS= read -r key; do
      # Skip empty lines and comment lines.
      case "$key" in
        ''|\#*) continue ;;
      esac
      if [[ "$key" == *=* ]]; then
        # Split at the FIRST '=' only. Derive value before shortening key,
        # since ${key%%=*} mutates key. Reusing the existing 'key' read
        # target (rather than a new 'line' var) avoids silently clobbering a
        # user env var named 'line' on the post-su reload.
        value=${key#*=}
        key=${key%%=*}
      else
        # Line without '=': whole line is the key with an empty value.
        value=
      fi
      doit=false
      # checking if the key is in the ignorelist
      for i in $ignore_list; do
        if [[ "A$key" ==  "A$i" ]]; then doit=ignore; break; fi
      done
      if [[ "A$doit" == "Aignore" ]]; then continue; fi
      rvalue=$value
      # checking if part of the key is in the obfuscate list
      doobs=false
      for i in $obfuscate_part; do
        if [[ "A$key" == *"$i"* ]]; then doobs=obfuscate; break; fi
      done
      if [[ "A$doobs" == "Aobfuscate" ]]; then rvalue="**OBFUSCATED**"; fi

      if [ -z "${!key}" ]; then
        echo "  ++ Setting environment variable $key [$rvalue]"
        doit=true
      elif [ "A$overwrite_if_different" == "Atrue" ]; then
        cvalue="${!key}"
        if [[ "A${doobs}" == "Aobfuscate" ]]; then cvalue="**OBFUSCATED**"; fi
        if [[ "A${!key}" != "A${value}" ]]; then
          echo "  @@ Overwriting environment variable $key [$cvalue] -> [$rvalue]"
          doit=true
        else
          echo "  == Environment variable $key [$rvalue] already set and value is unchanged"
        fi
      fi
      if [[ "A$doit" == "Atrue" ]]; then
        export "$key=$value"
      fi
    done < "$tocheck"
  fi
}

# Inline helper for `find ... -exec sh -c "$_chown_tolerating_vanished" NAME
# ROOT OWNER {} +`. Two-container compose shares ~/.hermes with a running Agent
# that replaces files atomically (write temp + rename), so an entry find listed
# can be gone before chown reaches it. A failed batch is retried per entry, and
# only chown's own single ENOENT diagnostic for a descendant of ROOT is
# tolerated; EACCES, EROFS, EIO, an empty or extra diagnostic, and the root
# itself still fail the walk. Absence is never inferred from `test -e`.
_chown_tolerating_vanished='
  root=$1; owner=$2; shift 2
  chown -h "$owner" "$@" 2>/dev/null && exit 0
  for f in "$@"; do
    err=$(LC_ALL=C chown -h "$owner" "$f" 2>&1) && continue
    if [ "$f" != "$root" ]; then
      case "$err" in
        *"
"*) ;;
        "chown: "*": No such file or directory") continue ;;
      esac
    fi
    printf "%s\n" "${err:-chown -h $owner $f failed without a diagnostic}" >&2
    exit 1
  done
'

# Run find from ROOT, tolerating only entries that vanish mid-walk.
# -ignore_readdir_race covers an entry that vanishes before find stats it, but
# find still reports a directory that vanished before it could be opened and
# exits non-zero. Its "No such file or directory" diagnostics for descendants of
# ROOT are accepted; any other diagnostic, including the chown helper's, one for
# ROOT itself or a failure without a diagnostic, fails the walk.
find_tolerating_vanished() {
  local root="$1" err rc=0 line
  shift
  err=$(LC_ALL=C find "$root" -ignore_readdir_race "$@" 2>&1 >/dev/null) || rc=$?
  [ "$rc" -eq 0 ] && return 0
  [ -n "$err" ] || { echo "find exited with status $rc" >&2; return 1; }
  while IFS= read -r line; do
    case "$line" in
      "find: '$root/"*"': No such file or directory") ;;
      *) printf "%s\n" "$err" >&2; return 1 ;;
    esac
  done <<< "$err"
}

chown_home_hermeswebui() {
  # macOS Docker bind mounts can expose hermes-agent git object packs as
  # read-only host files. The runtime only needs to read those existing objects;
  # requiring chown on them makes startup fail before WebUI can run (#2237).
  #
  # Multi-container compose (#2470) additionally mounts the entire
  # hermes-agent-src volume read-only on the WebUI side because the WebUI only
  # reads it for `uv pip install`. On a :ro mount, chown returns EROFS for any
  # file inside the subtree, which would propagate to `set -e` and kill startup
  # before the WebUI can run. Either way, the WebUI never writes to the agent
  # source — prune the entire hermes-agent path from the chown walk so a
  # read-only or partially-read-only mount doesn't break the rest of the home
  # ownership alignment.
  find_tolerating_vanished /home/hermeswebui \
    -path "/home/hermeswebui/.hermes/hermes-agent" -prune \
    -o -name ".git" -prune \
    -o -exec sh -c "$_chown_tolerating_vanished" chown_home_hermeswebui /home/hermeswebui "${WANTED_UID}:${WANTED_GID}" {} +
}

# `usermod -u` used to move the old UID's files to the new UID anywhere under
# the home. Its walk is skipped (see align_hermeswebui_identity), so this gives
# the subtrees chown_home_hermeswebui prunes the same old-UID-only migration:
# every .git directory (git refuses repositories owned by another user) and the
# hermes-agent checkout when it is writable. Like usermod, only the UID changes
# and symlinks are not followed. A read-only Agent source mount is left alone.
migrate_home_old_uid() {
  local old_uid="$1" agent="/home/hermeswebui/.hermes/hermes-agent" skip_agent=()
  [ -w "$agent" ] || skip_agent=(-path "$agent" -prune -o)
  find_tolerating_vanished /home/hermeswebui "${skip_agent[@]}" -uid "$old_uid" \
    -exec sh -c "$_chown_tolerating_vanished" migrate_home_old_uid /home/hermeswebui "${WANTED_UID}" {} +
}

# Align the hermeswebui account with WANTED_UID/WANTED_GID and its home with
# that identity. Argument: "true" when /etc/passwd or /etc/group is read-only.
align_hermeswebui_identity() {
  local readonly_root="$1" old_uid old_gid passwd_home nohome usermod_rc=0
  old_uid=$(id -u hermeswebui) || error_exit "Failed to read UID of hermeswebui user"
  old_gid=$(id -g hermeswebui) || error_exit "Failed to read GID of hermeswebui user"
  if [ "A${readonly_root}" == "Atrue" ]; then
    if [ "A${old_gid}" == "A${WANTED_GID}" ] && [ "A${old_uid}" == "A${WANTED_UID}" ]; then
      echo "  -- Skipping groupmod/usermod — hermeswebui already has UID ${WANTED_UID} GID ${WANTED_GID} and root fs is read-only"
    else
      error_exit "Cannot modify /etc/group or /etc/passwd (read-only root fs). Set UID=${old_uid} and GID=${old_gid} to match, or run without read_only=true. See issue #1470."
    fi
  else
    groupmod -o -g "${WANTED_GID}" hermeswebui || error_exit "Failed to set GID of hermeswebui user"
    if [ "A${old_uid}" != "A${WANTED_UID}" ]; then
      # usermod -u also chowns the old UID's files under the home and aborts on
      # the first entry that vanishes mid-walk, which a running Agent causes in
      # the shared ~/.hermes. Pointing the home at a path that does not exist for
      # that one call skips its walk; the configured home is restored whether or
      # not the UID change succeeded, and the race-tolerant walks below replace it.
      passwd_home=$(getent passwd hermeswebui | cut -d: -f6)
      [ -n "$passwd_home" ] || error_exit "Failed to read home directory of hermeswebui user"
      nohome="/nonexistent-hermeswebui-home.$$"
      [ ! -e "$nohome" ] || error_exit "Unexpected path $nohome exists"
      usermod -o -u "${WANTED_UID}" -d "$nohome" hermeswebui || usermod_rc=$?
      usermod -d "$passwd_home" hermeswebui || error_exit "Failed to restore home directory of hermeswebui user"
      [ "$usermod_rc" -eq 0 ] || error_exit "Failed to set UID of hermeswebui user"
    fi
  fi

  chown_home_hermeswebui || error_exit "Failed to set owner of /home/hermeswebui"
  if [ "A${old_uid}" != "A${WANTED_UID}" ]; then
    migrate_home_old_uid "$old_uid" || error_exit "Failed to move files of UID ${old_uid} under /home/hermeswebui to UID ${WANTED_UID}"
  fi
}

# The production image does not ship sudo. The entrypoint starts as root only
# long enough to align the hermeswebui UID/GID with mounted volumes, prepare
# root-owned paths, and then drop privileges for the server process.
if [ "A${whoami}" == "Aroot" ]; then
  echo "-- Running as root for one-time container init; will switch to hermeswebui"

  # Guard for read-only root filesystem (podman with read_only=true, issue #1470).
  _readonly_root=false
  if ! sh -c 'test -w /etc/group && test -w /etc/passwd' 2>/dev/null; then
    _readonly_root=true
    echo "  !! Detected read-only root filesystem — /etc/group or /etc/passwd is not writable"
  fi
  # usermod requires that hermeswebui is not running any process yet, which holds in this root phase.
  align_hermeswebui_identity "$_readonly_root"

  echo ""; echo "-- Preparing /app for the hermeswebui runtime user"
  mkdir -p /app || error_exit "Failed to create /app directory"
  chown hermeswebui:hermeswebui /app || error_exit "Failed to set owner of /app to hermeswebui user"
  rsync -av --chown=hermeswebui:hermeswebui /apptoo/ /app/ || error_exit "Failed to sync /apptoo to /app with correct ownership"

  if [ -z "${TALARIA_WEB_DEFAULT_WORKSPACE+x}" ]; then export TALARIA_WEB_DEFAULT_WORKSPACE="/workspace"; fi
  if [ ! -d "$TALARIA_WEB_DEFAULT_WORKSPACE" ]; then
    mkdir -p "$TALARIA_WEB_DEFAULT_WORKSPACE" || error_exit "Failed to create default workspace at $TALARIA_WEB_DEFAULT_WORKSPACE"
  fi
  if [ ! -d "$TALARIA_WEB_DEFAULT_WORKSPACE" ]; then error_exit "TALARIA_WEB_DEFAULT_WORKSPACE directory does not exist at $TALARIA_WEB_DEFAULT_WORKSPACE"; fi
  chown hermeswebui:hermeswebui "$TALARIA_WEB_DEFAULT_WORKSPACE" 2>/dev/null || echo "!! WARNING: Could not chown $TALARIA_WEB_DEFAULT_WORKSPACE (continuing)"

  export UV_CACHE_DIR=${UV_CACHE_DIR:-/uv_cache}
  mkdir -p "${UV_CACHE_DIR}" || error_exit "Failed to create ${UV_CACHE_DIR} directory"
  chown hermeswebui:hermeswebui "${UV_CACHE_DIR}" || error_exit "Failed to set owner of ${UV_CACHE_DIR} to hermeswebui user"

  chown -R "${WANTED_UID}:${WANTED_GID}" "$itdir" || error_exit "Failed to set owner of $itdir"
  # Issue #2010 — Railway / user-namespaced runtimes: in-container UID 0 may map
  # to a host UID outside the writable subuid range, so /tmp writes fail despite
  # id -u == 0. Probe writability and fall back through $itdir → /app.
  ENV_FILE="/tmp/hermeswebui_root_env.txt"
  if ! ( : > "$ENV_FILE" ) 2>/dev/null; then
    ENV_FILE="${itdir:-/tmp/hermeswebui_init}/hermeswebui_root_env.txt"
    mkdir -p "$(dirname "$ENV_FILE")" 2>/dev/null
    if ! ( : > "$ENV_FILE" ) 2>/dev/null; then
      ENV_FILE="/app/.hermeswebui_root_env"
    fi
    echo "  !! /tmp not writable by root — falling back to $ENV_FILE (user-namespaced runtime?)"
  fi
  save_env "$ENV_FILE"
  chown "${WANTED_UID}:${WANTED_GID}" "$ENV_FILE" || error_exit "Failed to set owner of $ENV_FILE"
  chmod 600 "$ENV_FILE" || error_exit "Failed to secure $ENV_FILE"
  export _HW_ROOT_ENV_PATH="$ENV_FILE"

  # Preserve Docker --group-add supplemental groups (for example render/video
  # for /dev/dri GPU access) when dropping privileges. `su` rebuilds the target
  # user's groups from /etc/group, so host-passed numeric groups must be made
  # visible to hermeswebui before re-entering as the runtime user.
  for gid in $(id -G); do
    if [ "$gid" = "0" ] || [ "$gid" = "$WANTED_GID" ]; then
      continue
    fi
    group_name="$(getent group "$gid" | cut -d: -f1 || true)"
    if [ -z "$group_name" ]; then
      group_name="hostgpu${gid}"
      groupadd -g "$gid" "$group_name" 2>/dev/null || true
      group_name="$(getent group "$gid" | cut -d: -f1 || true)"
    fi
    if [ -z "$group_name" ]; then
      echo "!! WARNING: Could not create supplemental group for GID $gid; GPU device access may be unavailable"
      continue
    fi
    if [ -n "$group_name" ]; then
      usermod -a -G "$group_name" hermeswebui 2>/dev/null || echo "!! WARNING: Could not add hermeswebui to supplemental group $group_name ($gid)"
    fi
  done

  # restart the script as hermeswebui set with the correct UID/GID this time
  echo "-- Restarting as hermeswebui user with UID ${WANTED_UID} GID ${WANTED_GID}"
  exec su -s /bin/bash -c "exec \"${script_fullname}\"" hermeswebui || error_exit "subscript failed"
fi

# If we are here, the script is started as an unprivileged runtime user.
# Because the whoami value for the hermeswebui user can be any existing user, we cannot check against it;
# instead we check if the UID/GID are the expected ones.
if [ "$WANTED_GID" != "$new_gid" ]; then error_exit "hermeswebui MUST be running as UID ${WANTED_UID} GID ${WANTED_GID}, current UID ${new_uid} GID ${new_gid}"; fi
if [ "$WANTED_UID" != "$new_uid" ]; then error_exit "hermeswebui MUST be running as UID ${WANTED_UID} GID ${WANTED_GID}, current UID ${new_uid} GID ${new_gid}"; fi

########## 'hermeswebui' specific section below

# We are therefore running as hermeswebui
echo ""; echo "== Running as hermeswebui"

# Load environment variables one by one if they do not exist from the root init phase
tmp_root_env="${_HW_ROOT_ENV_PATH:-/tmp/hermeswebui_root_env.txt}"
if [ -f $tmp_root_env ]; then
  echo "-- Loading not already set environment variables from $tmp_root_env"
  load_env $tmp_root_env true
fi

##
if [ ! -f /app/package.json ] && [ -d /apptoo ]; then
  echo ""; echo "-- Seeding /app from /apptoo (rootless startup)"
  cp -a /apptoo/. /app/ || error_exit "Failed to seed /app from /apptoo (is /app writable by the runtime user?)"
fi

echo ""; echo "-- Verifying /app is writable by the hermeswebui runtime user"
if [ ! -d /app ]; then error_exit "/app directory does not exist"; fi
it=/app/.testfile; touch $it || error_exit "Failed to verify /app directory"
rm -f $it || error_exit "Failed to delete test file in /app"

######## Environment variables (consume AFTER the load_env)

echo ""; echo "== Checking required environment variables for hermes-webui"

echo ""; echo "-- TALARIA_WEB_STATE_DIR: Where to store sessions, workspaces, and other state (default: ~/.hermes/webui)"
if [ -z "${TALARIA_WEB_STATE_DIR+x}" ]; then error_exit "TALARIA_WEB_STATE_DIR not set"; fi;
echo "-- TALARIA_WEB_STATE_DIR: $TALARIA_WEB_STATE_DIR"
if [ ! -d "$TALARIA_WEB_STATE_DIR" ]; then mkdir -p $TALARIA_WEB_STATE_DIR || error_exit "Failed to create state directory at $TALARIA_WEB_STATE_DIR"; fi
if [ ! -d "$TALARIA_WEB_STATE_DIR" ]; then error_exit "TALARIA_WEB_STATE_DIR directory does not exist at $TALARIA_WEB_STATE_DIR"; fi
it="$TALARIA_WEB_STATE_DIR/.testfile"; touch $it || error_exit "Failed to verify state directory at $TALARIA_WEB_STATE_DIR"
rm -f $it || error_exit "Failed to delete test file in $TALARIA_WEB_STATE_DIR"

echo ""; echo "-- TALARIA_WEB_DEFAULT_WORKSPACE: Default workspace directory shown on first launch"
if [ -z "${TALARIA_WEB_DEFAULT_WORKSPACE+x}" ]; then echo "TALARIA_WEB_DEFAULT_WORKSPACE not set, setting to /workspace"; export TALARIA_WEB_DEFAULT_WORKSPACE="/workspace"; fi;
echo "-- TALARIA_WEB_DEFAULT_WORKSPACE: $TALARIA_WEB_DEFAULT_WORKSPACE"
# The root init phase creates/chowns missing bind-mount directories before
# dropping privileges. After that, the runtime user only verifies access.
if [ ! -d "$TALARIA_WEB_DEFAULT_WORKSPACE" ]; then
  mkdir -p "$TALARIA_WEB_DEFAULT_WORKSPACE" || error_exit "Failed to create default workspace at $TALARIA_WEB_DEFAULT_WORKSPACE"
fi
if [ ! -d "$TALARIA_WEB_DEFAULT_WORKSPACE" ]; then error_exit "TALARIA_WEB_DEFAULT_WORKSPACE directory does not exist at $TALARIA_WEB_DEFAULT_WORKSPACE"; fi
# Only write-test if the workspace is writable. Read-only bind-mounts (:ro)
# are valid — the workspace is used for browsing, not writing by the server.
if [ -w "$TALARIA_WEB_DEFAULT_WORKSPACE" ]; then
  it="$TALARIA_WEB_DEFAULT_WORKSPACE/.testfile"; touch $it && rm -f $it || echo "!! WARNING: Could not write to $TALARIA_WEB_DEFAULT_WORKSPACE (continuing)"
else
  echo "-- TALARIA_WEB_DEFAULT_WORKSPACE is read-only — skipping write check (read-only workspace is supported)"
fi

echo ""; echo "==================="
echo ""; echo "== Preparing the Hermes Agent virtual environment for the Talaria Web sidecar"

# The TypeScript server needs no Python of its own. The sidecar (web/sidecar,
# stdlib only) runs on the Agent's venv, which this phase creates from the
# mounted Agent source exactly as the legacy image installed the Agent's
# dependencies. Without an Agent checkout the server still starts, but chat and
# Agent-backed features answer 503 sidecar_unavailable.
export PATH="/home/hermeswebui/.local/bin/:$PATH"
if command -v uv &>/dev/null; then
  echo "-- Using $(uv --version)"
else
  error_exit "uv is missing from this image, so the image is damaged. Pull the image again."
fi

export UV_CACHE_DIR=${UV_CACHE_DIR:-/uv_cache}
mkdir -p "${UV_CACHE_DIR}" || error_exit "Failed to create ${UV_CACHE_DIR} directory"
test -w "${UV_CACHE_DIR}" || error_exit "${UV_CACHE_DIR} is not writable by hermeswebui"

cd /app
_stage_src="/app/hermes-agent-src"
if [ -f "$_stage_src/venv/.deps_installed" ]; then
  echo ""; echo "== Agent virtual environment already installed — skipping (fast restart)"
  export TALARIA_WEB_AGENT_DIR="$_stage_src"
else
  echo ""; echo "== Staging the Hermes Agent source and installing its dependencies"
  _agent_paths=(
    "/home/hermeswebui/.hermes/hermes-agent"
    "/opt/hermes"
  )
  _agent_src=""
  for _p in "${_agent_paths[@]}"; do
    if [ -d "$_p" ] && [ -f "$_p/pyproject.toml" ]; then
      _agent_src="$_p"
      break
    fi
  done
  if [ -n "$_agent_src" ]; then
    if [ -w "$_agent_src" ]; then
      echo ""
      echo "!! WARNING: hermes-agent source mount is writable from the WebUI container."
      echo "!!   Path: $_agent_src"
      echo "!! The multi-container compose defaults use a read-only mount for defence-in-depth."
      echo "!! If this is not an intentional local development checkout, switch the WebUI"
      echo "!! agent source volume/bind mount to read-only. See docs/docker.md."
      echo ""
    fi
    # The agent source can be mounted read-only (see docker-compose.two-container.yml
    # / docker-compose.three-container.yml — the WebUI only reads this volume to
    # build the sidecar's Agent venv and never writes to it). setuptools'
    # `egg_info` build step touches `hermes_agent.egg-info/` inside the source
    # tree even under PEP 517 build isolation, which `EROFS`-fails on a `:ro`
    # mount. Stage the source into a writable directory so the editable install
    # can write its metadata without touching the underlying mount.
    #
    # The staged copy lives under /app/ (persistent across container restarts)
    # because the editable install records this path in a .pth file and the
    # sidecar imports the Agent from it at runtime. It has the same lifecycle as
    # the venv marker: both survive restarts, both are lost on recreation.
    #
    # `rsync -a` / `cp -a` preserve the source tree's mode bits, so a `:ro`
    # source mounted mode 555 leaves the staged copy also mode 555; re-add
    # owner-write so the build dir is genuinely writable.
    #
    # Agents since v0.21.6 keep their runtime store (browsers, toolchains and a root-only install lock) inside
    # tools/, beside the Python package; tools/facts.json names every store entry. Like `.playwright/` before it,
    # the store is not source and is never staged. Since v0.21.7 it also records the venv's extras selection, a
    # package with no store entry.
    _store=()
    if [ -f "$_agent_src/tools/facts.json" ]; then
      _entries="$(python3 -c 'import json, sys; print("\n".join(p["entry"] for p in json.load(open(sys.argv[1]))["packages"].values() if "entry" in p))' \
        "$_agent_src/tools/facts.json")" || error_exit "Failed to read the Agent runtime store index"
      while IFS= read -r _entry; do if [ -n "$_entry" ]; then _store+=("tools/$_entry"); fi; done <<< "$_entries"
      _store+=("tools/facts.json" "tools/.install.lock")
    fi
    rm -rf "$_stage_src"
    mkdir -p "$_stage_src"
    if command -v rsync >/dev/null 2>&1; then
      rsync -a \
        --exclude='*.egg-info' --exclude='build' --exclude='dist' \
        --exclude='__pycache__' --exclude='.git' \
        --exclude='.playwright' --exclude='venv' --exclude='.venv' \
        "${_store[@]/#/--exclude=/}" \
        "$_agent_src"/ "$_stage_src"/ \
        || error_exit "Failed to stage hermes-agent source to writable build dir"
    else
      # Same exclusions applied while copying: an unreadable excluded tree (`.playwright/`, `.venv/`, `.git/`)
      # must never be traversed, so a post-copy cleanup is not enough.
      ( cd "$_agent_src" && tar -cf - \
          --exclude='*.egg-info' --exclude='./build' --exclude='./dist' \
          --exclude='__pycache__' --exclude='./.git' \
          --exclude='./.playwright' --exclude='./venv' --exclude='./.venv' \
          "${_store[@]/#/--exclude=./}" \
          . ) | ( cd "$_stage_src" && tar -xpf - ) \
        || error_exit "Failed to copy hermes-agent source to writable build dir"
    fi
    chmod -R u+w "$_stage_src" \
      || error_exit "Failed to make staged hermes-agent source writable (rsync/cp preserved :ro mount perms)"
    _agent_python="$(python3 /apptoo/scripts/lib/agent_python.py "$_stage_src")" \
      || error_exit "Failed to determine the Agent's Python version"
    # The sidecar never installs an Agent extra on use (HERMES_DISABLE_LAZY_INSTALLS), so its venv carries every
    # extra it may need. Since v1.0.7 the Agent's own builder ships --all-extras minus its opt-in extras, as the
    # official image does; this is that build's uv command from the Agent's lock. PM itself cannot run here: the
    # staged install stamp names the Agent container's PM runtime. Older Agents keep [all] (TAL-3267).
    if grep -qF -- 'for --all-extras' "$_stage_src/pm/build_env.py" 2>/dev/null; then
      _opt_in="$(python3 -c 'import sys, tomllib; print("\n".join(tomllib.load(open(sys.argv[1], "rb")).get("tool", {}).get("hermes", {}).get("opt-in-extras", [])))' \
        "$_stage_src/pyproject.toml")" || error_exit "Failed to read the Agent's opt-in extras"
      _no_extra=()
      while IFS= read -r _extra; do if [ -n "$_extra" ]; then _no_extra+=(--no-extra "$_extra"); fi; done <<< "$_opt_in"
      ( cd "$_stage_src" && UV_PROJECT_ENVIRONMENT="$_stage_src/venv" uv sync --frozen --all-packages --all-extras \
          "${_no_extra[@]}" --python "$_agent_python" --no-python-downloads ) \
        || error_exit "Failed to install hermes-agent's requirements"
    else
      ( cd "$_stage_src" && uv venv venv --python "$_agent_python" --no-python-downloads ) \
        || error_exit "Failed to create the Agent virtual environment"
      uv pip install --project "$_stage_src" --python "$_stage_src/venv/bin/python" -e "$_stage_src[all]" \
        || error_exit "Failed to install hermes-agent's requirements"
    fi
    touch "$_stage_src/venv/.deps_installed"
    export TALARIA_WEB_AGENT_DIR="$_stage_src"
  else
    echo ""
    echo "!! WARNING: hermes-agent source not found."
    echo "!!   Looked in: ${_agent_paths[0]}"
    echo "!!              ${_agent_paths[1]}"
    echo "!! The WebUI will start without the Agent sidecar: chat, profiles, skills,"
    echo "!! and other Agent-backed features answer 503 sidecar_unavailable."
    echo "!! To fix: mount the agent source volume into the container:"
    echo "!!   -v /path/to/hermes-agent:/home/hermeswebui/.hermes/hermes-agent"
    echo "!! Or see the two-container compose example (docker-compose.two-container.yml)."
    echo ""
  fi
fi

echo ""; echo "== Running Talaria Web"
cd /app; node packages/server/dist/bin/talaria-web.js serve || error_exit "Talaria Web failed or exited with an error"

# we should never be here because the server should be running indefinitely, but if we are, we exit safely
ok_exit "Clean exit"
