#!/usr/bin/env bash
# One commit per file, matching this repo's existing "Update <path>" convention.
# Run from your own terminal — NOT through the Claude device bridge, which
# cannot unlink git's .lock files and will wedge the repo.
set -euo pipefail
cd "$(dirname "$0")"

BRANCH="${BRANCH:-phase-4.1-sync}"

if [ "$BRANCH" != "main" ]; then
  git checkout -b "$BRANCH" 2>/dev/null || git checkout "$BRANCH"
fi
BASE=$(git rev-parse HEAD)

git ls-files -m -o --exclude-standard | sort | while read -r f; do
  [ -e "$f" ] || continue
  if git ls-files --error-unmatch -- "$f" >/dev/null 2>&1; then verb="Update"; else verb="Add"; fi
  git add -- "$f"
  git commit -q \
    -m "$verb $f" \
    -m "Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>" \
    -m "Claude-Session: https://claude.ai/code/session_01XZLiRwMhiE5ognmBRp5YoP"
  printf '  %-7s %s\n' "$verb" "$f"
done

echo
echo "Done — $(git rev-list --count "$BASE"..HEAD) commits on $(git rev-parse --abbrev-ref HEAD)."
