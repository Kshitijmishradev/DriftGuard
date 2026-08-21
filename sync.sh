#!/usr/bin/env bash
#
# Compares this payload against a DriftGuard checkout and, on request,
# copies over only the files that actually differ.
#
#   ./sync.sh <path-to-repo>            # dry run — show what would change
#   ./sync.sh <path-to-repo> --apply    # copy only the differing files
#
# Files identical to the ones already in the repo are never touched, so
# mtimes stay put and `git status` shows only real changes.
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET=""
APPLY=0

for arg in "$@"; do
  case "$arg" in
    --apply) APPLY=1 ;;
    -h|--help) sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) TARGET="$arg" ;;
  esac
done

if [ -z "$TARGET" ]; then
  echo "usage: ./sync.sh <path-to-driftguard-repo> [--apply]" >&2
  exit 2
fi

TARGET="${TARGET/#\~/$HOME}"
if [ ! -d "$TARGET" ]; then
  echo "error: $TARGET is not a directory" >&2
  exit 2
fi
if [ ! -f "$TARGET/package.json" ]; then
  echo "error: $TARGET does not look like the DriftGuard repo (no package.json)" >&2
  exit 2
fi

# Everything in the payload except this script itself.
FILES=$(cd "$SRC" && find . -type f ! -name 'sync.sh' | sed 's|^\./||' | sort)

new=0; changed=0; whitespace=0; same=0
declare -a to_copy=()

# Compares ignoring a difference that is only a missing/extra final
# newline — editors add and strip those constantly and it is never a
# real change worth reporting as one.
same_but_for_final_newline() {
  diff -q <(sed -e '$a\' "$1") <(sed -e '$a\' "$2") >/dev/null 2>&1
}

printf '\n'
for f in $FILES; do
  if [ ! -f "$TARGET/$f" ]; then
    printf '  \033[32mnew\033[0m        %s\n' "$f"
    to_copy+=("$f"); new=$((new + 1))
  elif cmp -s "$SRC/$f" "$TARGET/$f"; then
    same=$((same + 1))
  elif same_but_for_final_newline "$SRC/$f" "$TARGET/$f"; then
    printf '  \033[90mnewline\033[0m    %s\n' "$f"
    to_copy+=("$f"); whitespace=$((whitespace + 1))
  else
    printf '  \033[33mchanged\033[0m    %s\n' "$f"
    to_copy+=("$f"); changed=$((changed + 1))
  fi
done

total=${#to_copy[@]}
printf '\n  %d changed, %d new, %d newline-only, %d already identical\n\n' \
  "$changed" "$new" "$whitespace" "$same"

if [ "$total" -eq 0 ]; then
  echo "  Nothing to do — the repo already matches this payload."
  exit 0
fi

if [ "$APPLY" -eq 0 ]; then
  echo "  Dry run. To see a specific diff:"
  echo "      diff -u \"$TARGET/<file>\" \"$SRC/<file>\""
  echo
  echo "  To review everything at once:"
  echo "      diff -ru --exclude=sync.sh \"$TARGET/src\" \"$SRC/src\" | less"
  echo
  echo "  To apply:"
  echo "      $0 \"$TARGET\" --apply"
  exit 0
fi

for f in "${to_copy[@]}"; do
  mkdir -p "$TARGET/$(dirname "$f")"
  cp "$SRC/$f" "$TARGET/$f"
done

printf '  Copied %d file(s) into %s\n\n' "$total" "$TARGET"
echo "  Next:"
echo "      cd \"$TARGET\" && git status && npm test"
