#!/usr/bin/env bash
# Prints "run=true" when a change needs the full checks, "run=false" when
# every changed file is documentation. CI appends the line to $GITHUB_OUTPUT.
#
# Usage: needs-checks.sh <base> [<head>]   (head defaults to HEAD)
#
# Documentation means: any *.md file, LICENSE, or anything under docs/.
# Anything else, or anything unexpected (an empty diff, a base that cannot be
# read), means the checks run. A wrong "false" would let untested code merge;
# a wrong "true" only costs a run.
set -uo pipefail

base="${1:-}"
head="${2:-HEAD}"

if [ -z "$base" ] || ! changed=$(git diff --name-only "$base" "$head" 2>/dev/null); then
  echo "Cannot list the changed files against '$base'; running the checks." >&2
  echo "run=true"
  exit 0
fi

if [ -z "$changed" ]; then
  echo "No changed files found; running the checks." >&2
  echo "run=true"
  exit 0
fi

echo "Changed files:" >&2
printf '%s\n' "$changed" | sed 's/^/  /' >&2

not_docs=$(printf '%s\n' "$changed" | grep -viE '(\.md$|^LICENSE$|^docs/)' || true)

if [ -n "$not_docs" ]; then
  echo "run=true"
else
  echo "Only documentation changed; skipping the checks." >&2
  echo "run=false"
fi
