#!/usr/bin/env bash
# Release preflight: a maintainer runs this on the exact commit to tag, before pushing the tag. It needs the private
# identifier list (PREPUBLISH_SCAN_PATTERNS, kept outside the repository; CI never sees it) and checks
#   1. the working tree is clean and HEAD is the commit to tag (the optional first argument, a commit or ref),
#   2. the tree: prepublish-scan.sh with the private list (gitleaks plus identifier patterns),
#   3. every commit message, author and committer reachable from HEAD against the same list,
#   4. the tarball contents (check-pack.mjs).
# Findings are reported by file and line or by commit, never by the matched value.
# Exit: 0 ready to tag, 1 findings, 2 a usage or scanner error.
# Needs: git, grep -E, node, gitleaks 8.x on PATH (or $GITLEAKS).
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

if [ -z "${PREPUBLISH_SCAN_PATTERNS:-}" ] || [ ! -r "$PREPUBLISH_SCAN_PATTERNS" ]; then
  echo "set PREPUBLISH_SCAN_PATTERNS to the private identifier list (a readable file)" >&2
  exit 2
fi
if ! st=$(git status --porcelain --untracked-files=normal); then echo "git status failed" >&2; exit 2; fi
if [ "$(git rev-parse --is-shallow-repository)" != false ]; then echo "a shallow clone: fetch the full history (git fetch --unshallow) first" >&2; exit 2; fi
if [ -n "$st" ]; then
  echo "the working tree is not clean: commit or remove the changes, then run this on the commit to tag" >&2
  exit 2
fi
# the tree scan reads the checked-out files: every tracked file must be there as committed
if [ "$(git config --type=bool core.sparseCheckout 2>/dev/null || echo false)" = true ] || git ls-files -v | grep -v '^H ' > /dev/null; then
  echo "sparse checkout or skip-worktree/assume-unchanged entries: use a full, plain checkout of the commit to tag" >&2
  exit 2
fi
work0=$(mktemp -d)
trap 'rm -rf "$work0"' EXIT
# a tracked link's target or a checkout filter would show the scan other bytes than the commit holds
if ! idx=$(git ls-files -s); then echo "git ls-files failed" >&2; exit 2; fi
if printf '%s\n' "$idx" | grep '^120000 ' > /dev/null; then echo "the tree has tracked symbolic links; the scan cannot read their targets as committed" >&2; exit 2; fi
if ! git ls-files -z | git check-attr --stdin -z filter working-tree-encoding > "$work0/attrs"; then echo "git check-attr failed" >&2; exit 2; fi
if tr '\0' '\n' < "$work0/attrs" | paste - - - | awk -F'\t' '$3 != "unspecified"' | grep . > /dev/null; then
  echo "a checkout filter or working-tree encoding applies to tracked files; the scan would not see the committed bytes" >&2; exit 2
fi
if [ $# -gt 0 ]; then
  want=$(git rev-parse --verify "$1^{commit}") || exit 2
  if [ "$want" != "$(git rev-parse HEAD)" ]; then echo "HEAD is not $1: check out the commit to tag" >&2; exit 2; fi
fi

status=0
echo "== tree (generic and private patterns)"
rc=0; bash scripts/prepublish-scan.sh || rc=$?
case "$rc" in 0) ;; 1) status=1 ;; *) exit 2 ;; esac

echo "== history metadata (messages, authors, committers)"
work=$(mktemp -d)
trap 'rm -rf "$work0" "$work"' EXIT
tr -d '\r' < "$PREPUBLISH_SCAN_PATTERNS" | grep -v -e '^[[:space:]]*$' -e '^[[:space:]]*#' > "$work/patterns" || true
if [ ! -s "$work/patterns" ]; then echo "the private list holds no pattern" >&2; exit 2; fi
if ! git rev-list HEAD > "$work/commits"; then echo "git rev-list failed" >&2; exit 2; fi
n=0
while IFS= read -r c; do
  if ! git log -1 --format='%an%n%ae%n%cn%n%ce%n%B' "$c" > "$work/meta"; then echo "git log failed at commit $c" >&2; exit 2; fi
  rc=0; grep -iE -f "$work/patterns" "$work/meta" > /dev/null || rc=$?
  if [ "$rc" -eq 0 ]; then echo "commit $c"; n=$((n + 1)); elif [ "$rc" -ne 1 ]; then echo "scan error at commit $c" >&2; exit 2; fi
done < "$work/commits"
if [ "$n" -gt 0 ]; then echo "$n commit(s) with an identifier in their metadata"; status=1; else echo "no identifier in commit metadata"; fi

echo "== tarball"
node scripts/check-pack.mjs >/dev/null || status=1

if [ "$status" -eq 0 ]; then echo "== ready to tag $(git rev-parse --short HEAD)"; else echo "== NOT ready"; fi
exit "$status"
