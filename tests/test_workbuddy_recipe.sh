#!/usr/bin/env bash
# Offline checks of the WorkBuddy recipe: fail-closed pinning, the verb
# surface, and the at-rest extraction helpers (no Wine, no network, no vendor
# bytes). Everything runs under a throwaway HOME.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
T=$(mktemp -d -t corpus-workbuddy-XXXXXX)
trap 'rm -rf "$T"' EXIT
pass=0; fail=0
ok()  { echo "[PASS] $*"; pass=$((pass+1)); }
bad() { echo "[FAIL] $*"; fail=$((fail+1)); }

export HOME="$T/home"; mkdir -p "$HOME"

# 1. A random installer fails the pinned SHA-256 gate.
head -c 4096 /dev/urandom > "$T/random.exe"
out=$("$ROOT/transmute.sh" workbuddy verify "$T/random.exe" 2>&1); rc=$?
if (( rc != 0 )) && grep -q 'does not match the pinned hash' <<<"$out"; then
    ok "unpinned installer is rejected"
else bad "unpinned installer (rc=$rc): $out"; fi

# 2. The build constants are real pins, not placeholders.
for pair in \
  "WB_EXE_SHA256 apps/workbuddy/pins.env" \
  "WB_ASAR_SHA256 apps/workbuddy/pins.env" \
  "WB_AT_REST_LOGGER_SHA256 apps/workbuddy/pins.env"; do
    set -- $pair
    pin=$(sed -n "s/^$1=\"\\(.*\\)\"\$/\\1/p" "$ROOT/$2")
    if [[ "$pin" =~ ^[0-9a-f]{64}$ ]]; then ok "$1 pinned ($pin)"; else bad "$1: '$pin'"; fi
done
pid=$(sed -n 's/^WB_PROTECTOR_KEY_ID="\(.*\)"$/\1/p' "$ROOT/apps/workbuddy/pins.env")
if [[ "$pid" =~ ^[0-9a-f]{16}$ ]]; then ok "WB_PROTECTOR_KEY_ID pinned ($pid)"; else bad "WB_PROTECTOR_KEY_ID: '$pid'"; fi
wm=$(sed -n 's/^WB_WMCLASS="\(.*\)"$/\1/p' "$ROOT/apps/workbuddy/pins.env")
[[ -n "$wm" ]] && ok "WB_WMCLASS pinned ($wm)" || bad "WB_WMCLASS empty"

# 3. Verb surface: install / keys / test documented; unknown verbs fail.
out=$("$ROOT/transmute.sh" workbuddy help 2>&1)
for verb in install keys test; do
    grep -q " $verb " <<<"$out" && ok "help lists '$verb'" || bad "help lacks '$verb'"
done
"$ROOT/transmute.sh" workbuddy bogus >/dev/null 2>&1; rc=$?
(( rc != 0 )) && ok "unknown verb fails closed" || bad "unknown verb accepted"

# 4. Without staging, keys refuses instead of guessing.
out=$("$ROOT/transmute.sh" workbuddy keys "$T/random.exe" 2>&1); rc=$?
(( rc != 0 )) && ok "keys refuses an unpinned installer" || bad "keys accepted an unpinned installer"

# 5. Unit tests of the extraction helpers (layout, patcher, validator).
if python3 -m unittest discover -s "$ROOT/tests" -p 'test_workbuddy_at_rest.py' >"$T/unit.log" 2>&1; then
    ok "at_rest_dump unit tests"
else bad "at_rest_dump unit tests:"; cat "$T/unit.log"; fi

echo
echo "workbuddy recipe: $pass passed, $fail failed"
(( fail == 0 ))
