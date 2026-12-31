#!/usr/bin/env bash
# Run in the workflow checkout, after installing its release dependencies.
# Keep the immutable source tree clean for stamping and build only that commit.
set -euo pipefail
[[ "$RELEASE_SOURCE" =~ ^[a-f0-9]{40}$ ]]
tools="$RUNNER_TEMP/workflow-tools"
mkdir "$tools"
git archive "$GITHUB_WORKFLOW_SHA" releases scripts/stamp-release.py app/ci/release_notes.py contracts/whats-new.schema.json |
  tar -x -C "$tools"
git checkout --detach "$RELEASE_SOURCE"
{
  echo "RELEASE_TOOLS=$tools"
  echo "RELEASE_CHECKOUT=$PWD"
  echo "RELEASE_SOURCE=$RELEASE_SOURCE"
} >> "$GITHUB_ENV"
