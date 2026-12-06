#!/usr/bin/env bash
# Pre-publish scan: run before a release or before the repository's visibility changes. Fails on
#   1. any gitleaks finding in the working tree (rules: .gitleaks.toml), and
#   2. any line of a tracked or untracked (not ignored) file that matches an identifier pattern.
# Patterns: the generic ones below, plus one ERE per line from $PREPUBLISH_SCAN_PATTERNS (a file kept outside the
# repository for names that must not be published even as a pattern; lines starting with # are comments).
# Allow entries (scripts/prepublish-scan.allow, one Perl regex per line) name known-neutral values such as synthetic
# test paths, with a lookahead for the delimiter that ends them. They apply to the generic patterns only: an allowed
# value is replaced by a space and the line is checked again, so it still fails when anything else on it matches. A
# private pattern is always checked on the original line.
# Exit: 0 clean, 1 findings, 2 a scanner error (an error is never reported as clean).
# Needs: git, grep -E, perl, gitleaks 8.x on PATH (or $GITLEAKS).
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

GITLEAKS="${GITLEAKS:-gitleaks}"
ALLOW=scripts/prepublish-scan.allow
SELF=scripts/prepublish-scan.sh
status=0
fail() { [ "$status" -eq 2 ] || status=$1; }

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

echo "== gitleaks (working tree)"
if ! command -v "$GITLEAKS" >/dev/null 2>&1; then
  echo "gitleaks not found: install it or set GITLEAKS=/path/to/gitleaks" >&2
  exit 2
fi
# findings exit 3, so any other non-zero status is a gitleaks error
rc=0; "$GITLEAKS" dir . --redact --no-banner --exit-code 3 || rc=$?
case "$rc" in 0) ;; 3) fail 1 ;; *) echo "gitleaks failed (exit $rc)" >&2; fail 2 ;; esac

echo "== identifier patterns"
# One pattern per line; CR (a list saved on Windows) removed; blank lines and whole-line # comments skipped. Any read
# or filter error stops the scan: an unreadable list must never mean "no patterns".
read_list() { # SRC DEST
  if [ ! -f "$1" ] || [ ! -r "$1" ]; then echo "not a readable file: $1" >&2; exit 2; fi
  if ! tr -d '\r' < "$1" > "$work/raw"; then echo "cannot read $1" >&2; exit 2; fi
  local rc=0
  grep -v -e '^[[:space:]]*$' -e '^[[:space:]]*#' "$work/raw" > "$2" || rc=$?
  if [ "$rc" -gt 1 ]; then echo "cannot filter $1" >&2; exit 2; fi
}
# a home directory (Linux; macOS and Windows with either separator, doubled in source literals), a personal mailbox,
# a Telegram group id, and the stand-in names an earlier cleanup gave live material (fixtures must use invented
# material, never a renamed copy of a live excerpt, so these names must not come back)
cat > "$work/generic" <<'PATTERNS'
/home/[A-Za-z0-9._-]+
[/\\]{1,2}Users[/\\]{1,2}[A-Za-z0-9._-]+
@gmail\.com
-100[0-9]{10}
shopfront
showroom
build-box
payapp
voicebot
TKT-[0-9]
PATTERNS
: > "$work/private"
if [ -n "${PREPUBLISH_SCAN_PATTERNS:-}" ]; then
  read_list "$PREPUBLISH_SCAN_PATTERNS" "$work/private"
  echo "($(wc -l < "$work/generic" | tr -d ' ') generic patterns, $(wc -l < "$work/private" | tr -d ' ') from PREPUBLISH_SCAN_PATTERNS)"
else
  echo "(generic patterns only; set PREPUBLISH_SCAN_PATTERNS for the private list)"
fi
cat "$work/generic" "$work/private" > "$work/all"
# an invalid pattern is an error, never "no hits"
rc=0; grep -iE -f "$work/all" /dev/null >/dev/null 2>"$work/err" || rc=$?
if [ "$rc" -gt 1 ]; then echo "invalid identifier pattern: $(head -c 300 "$work/err")" >&2; exit 2; fi

# allow entries, compiled by perl (an invalid one is an error)
: > "$work/allow"
if [ -e "$ALLOW" ]; then read_list "$ALLOW" "$work/allow"; fi
blank() {
  ALLOWF="$work/allow" perl -ne '
    BEGIN { open(my $f, "<", $ENV{ALLOWF}) or die "allow list: $!\n"; @a = map { chomp; qr/$_/i } <$f>; }
    for my $r (@a) { s/$r/ /g } print;'
}
rc=0; printf 'x\n' | blank >/dev/null 2>"$work/err" || rc=$?
if [ "$rc" -ne 0 ]; then echo "invalid allow entry: $(head -c 300 "$work/err")" >&2; exit 2; fi

# the file list, its own exit status checked
if ! git ls-files -z --cached --others --exclude-standard > "$work/files"; then echo "git ls-files failed" >&2; exit 2; fi

# match PATTERNS TEXT: 0 match, 1 none, anything else an error
match() { printf '%s\n' "$2" | grep -qiE -f "$1"; }

nhits=0
while IFS= read -r -d '' f; do
  [ -f "$f" ] || continue
  # this script and its allow list hold the generic patterns themselves: checked against the private list only
  pats="$work/all"; generic=1
  case "$f" in "$SELF"|"$ALLOW") pats="$work/private"; generic=0; [ -s "$pats" ] || continue ;; esac
  rc=0; grep -nIiE -f "$pats" -- "./$f" > "$work/lines" 2>"$work/err" || rc=$?
  if [ "$rc" -eq 1 ]; then continue; fi
  if [ "$rc" -ne 0 ]; then echo "scan error in $f: $(head -c 300 "$work/err")" >&2; fail 2; continue; fi
  while IFS= read -r line; do
    n=${line%%:*}; text=${line#*:}
    hit=0
    # a private pattern: always a hit
    if [ -s "$work/private" ]; then
      rc=0; match "$work/private" "$text" || rc=$?
      if [ "$rc" -eq 0 ]; then hit=1; elif [ "$rc" -ne 1 ]; then echo "scan error at $f:$n" >&2; fail 2; continue; fi
    fi
    # a generic pattern: a hit when it still matches with the allowed values replaced
    if [ "$hit" -eq 0 ] && [ "$generic" -eq 1 ]; then
      rc=0; rest=$(printf '%s\n' "$text" | blank) || rc=$?
      if [ "$rc" -ne 0 ]; then echo "allow-list error at $f:$n" >&2; fail 2; continue; fi
      rc=0; match "$work/generic" "$rest" || rc=$?
      if [ "$rc" -eq 0 ]; then hit=1; elif [ "$rc" -ne 1 ]; then echo "scan error at $f:$n" >&2; fail 2; continue; fi
    fi
    if [ "$hit" -eq 1 ]; then
      # the file and line only: a hit may be the very value that must not be published
      echo "$f:$n"
      nhits=$((nhits + 1))
    fi
  done < "$work/lines"
done < "$work/files"

if [ "$nhits" -gt 0 ]; then
  echo "$nhits identifier hit(s)"
  fail 1
else
  echo "no identifier hits"
fi

if [ "$status" -eq 0 ]; then echo "== scan clean"; else echo "== scan FAILED"; fi
exit "$status"
