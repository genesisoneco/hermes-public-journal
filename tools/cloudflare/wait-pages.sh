#!/usr/bin/env bash
# Waits until GitHub Pages has published the given commit (or a newer deploy
# that already includes it). Usage: wait-pages.sh owner/repo <sha>
#
# Each poll checks, in order:
#   1. The "pages build and deployment" Actions run whose head_sha is <sha>.
#      This is the reliable signal. The legacy Pages builds API (2 and 3) can
#      file a build under the PREVIOUS commit: on 2026-12-17 the build that
#      published fbe41e3 was listed as b1b1f5c, so a builds-API-only check
#      never matched and the purge timed out after 15 minutes.
#   2. The Pages builds API entry for <sha>.
#   3. A newer successful deploy whose commit already contains <sha> (a later
#      push superseded this one). Containment comes from the compare API, so
#      commits pushed after this job checked out still count.
set -euo pipefail
repo="$1"; sha="$2"
tries="${WAIT_PAGES_TRIES:-60}"   # x 15 s = 15 minutes

# True when commit $1 is <sha> or a descendant of it.
contains() {
  [ -n "$1" ] && [ "$1" != "null" ] || return 1
  [ "$1" = "$sha" ] && return 0
  case "$(gh api "repos/$repo/compare/$sha...$1" --jq .status 2>/dev/null || true)" in
    ahead|identical) return 0 ;;
  esac
  return 1
}

pages_runs='[.workflow_runs[] | select(.path | endswith("pages-build-deployment"))]'
for i in $(seq 1 "$tries"); do
  # 1. The Pages deploy run for this exact commit.
  run=$(gh api "repos/$repo/actions/runs?event=dynamic&head_sha=$sha&per_page=10" \
          --jq "$pages_runs | .[0] | if . then .status + (if .conclusion then \" \" + .conclusion else \"\" end) else \"\" end" \
          2>/dev/null || true)
  case "$run" in
    "completed success") echo "Pages deploy run for $sha succeeded"; exit 0 ;;
    "completed failure"|"completed timed_out")
      echo "::error::Pages deploy run for $sha did not succeed ($run)"; exit 1 ;;
  esac

  # 2. The Pages builds API, by commit.
  status=$(gh api "repos/$repo/pages/builds?per_page=20" --jq ".[] | select(.commit == \"$sha\") | .status" 2>/dev/null | head -1 || true)
  case "$status" in
    built) echo "Pages published $sha"; exit 0 ;;
    errored) echo "::error::Pages build for $sha errored"; exit 1 ;;
  esac

  # 3. A newer deploy that already contains this commit.
  newest=$(gh api "repos/$repo/actions/runs?event=dynamic&status=success&per_page=10" \
             --jq "$pages_runs | .[0].head_sha // \"\"" 2>/dev/null || true)
  if [ "$newest" != "$sha" ] && contains "$newest"; then
    echo "Pages deployed $newest, which contains $sha"; exit 0
  fi
  latest=$(gh api "repos/$repo/pages/builds/latest" --jq '.status + " " + .commit' 2>/dev/null || true)
  if [ "${latest%% *}" = "built" ] && [ "${latest#* }" != "$sha" ] && contains "${latest#* }"; then
    echo "Pages published a newer build containing $sha"; exit 0
  fi

  echo "waiting for Pages (deploy run: ${run:-not started}, build: ${status:-none})…"; sleep 15
done
echo "::error::Timed out waiting for Pages to publish $sha"; exit 1
