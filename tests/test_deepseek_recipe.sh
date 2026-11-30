#!/usr/bin/env bash
# Offline checks of the DeepSeek Harness recipe: the installer is not pinnable
# (upstream ships different bytes per download), so the gate is the payload hash
# and the native audit. Everything runs under a throwaway HOME.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
T=$(mktemp -d -t corpus-deepseek-XXXXXX)
trap 'rm -rf "$T"' EXIT
pass=0; fail=0
ok()  { echo "[PASS] $*"; pass=$((pass+1)); }
bad() { echo "[FAIL] $*"; fail=$((fail+1)); }

export HOME="$T/home"; mkdir -p "$HOME"

# 1. An installer nobody pinned is classified, not trusted (this app cannot pin
#    the installer: the same URL served two different builds on 2026-11-29).
head -c 4096 /dev/urandom > "$T/random.exe"
out=$("$ROOT/transmute.sh" deepseek verify "$T/random.exe" 2>&1); rc=$?
if (( rc == 0 )) && grep -q 'unrecognised build' <<<"$out"; then
    ok "unknown installer is reported as unrecognised"
else bad "unrecognised installer (rc=$rc): $out"; fi

# 2. The payload gate is a real 64-hex pin, not an empty string.
pin=$(sed -n 's/^DSH_ASAR_SHA256="\(.*\)"$/\1/p' "$ROOT/apps/deepseek/pins.env")
if [[ "$pin" =~ ^[0-9a-f]{64}$ ]]; then ok "payload pin is a SHA-256 ($pin)"; else bad "payload pin: '$pin'"; fi

# 3. install refuses to deploy anything without a staging tree.
out=$("$ROOT/transmute.sh" deepseek install "$T/nowhere" 2>&1); rc=$?
if (( rc != 0 )) && grep -q 'path does not exist' <<<"$out" && [[ ! -e "$HOME/.local/share/deepseek-harness" ]]; then
    ok "a path that does not exist fails closed"
else bad "missing path (rc=$rc): $out"; fi

# 4. install refuses a staging tree that is not a runnable app.
mkdir -p "$T/fake-staging/resources"
: > "$T/fake-staging/deepseek-harness"; chmod +x "$T/fake-staging/deepseek-harness"
out=$("$ROOT/transmute.sh" deepseek install "$T/fake-staging" 2>&1); rc=$?
if (( rc != 0 )) && grep -q 'not a usable build' <<<"$out"; then
    ok "a directory without a usable build fails closed"
else bad "incomplete staging (rc=$rc): $out"; fi

# 5. A real-enough staging deploys launcher + desktop entry bound to the window class.
S="$T/staging"
mkdir -p "$S/resources/app"
: > "$S/deepseek-harness"; chmod +x "$S/deepseek-harness"
printf '{"name":"@deepseek-ai/dsh-desktop"}\n' > "$S/resources/app/package.json"
python3 - "$S/resources/icon.png" <<'PY'
import sys, zlib, struct
w = h = 64
raw = b''.join(b'\x00' + b'\x11\x22\x33' * w for _ in range(h))
def chunk(t, d):
    c = t + d
    return struct.pack('>I', len(d)) + c + struct.pack('>I', zlib.crc32(c) & 0xffffffff)
png = (b'\x89PNG\r\n\x1a\n'
       + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0))
       + chunk(b'IDAT', zlib.compress(raw)) + chunk(b'IEND', b''))
open(sys.argv[1], 'wb').write(png)
PY
out=$("$ROOT/transmute.sh" deepseek install "$S" 2>&1); rc=$?
desktop="$HOME/.local/share/applications/deepseek-harness.desktop"
if (( rc == 0 )) \
   && [[ -x "$HOME/.local/bin/deepseek-harness" ]] \
   && [[ -f "$desktop" ]] \
   && grep -q '^StartupWMClass=deepseek-ai-dsh-desktop$' "$desktop" \
   && [[ -f "$HOME/.local/share/icons/hicolor/64x64/apps/deepseek-harness.png" ]]; then
    ok "install deploys launcher, desktop entry and icon"
else bad "install (rc=$rc): $out"; fi

# 6. The native audit fails when a required linux sibling is absent, passes when present.
A="$T/audit"; mkdir -p "$A/dsh/node_modules/@img" "$A/dsh/node_modules/sharp"
cat > "$A/dsh/node_modules/sharp/package.json" <<'JSON'
{"name":"sharp","version":"0.35.5","optionalDependencies":{"@img/sharp-linux-x64":"0.35.5","@img/sharp-win32-x64":"0.35.5"}}
JSON
python3 "$ROOT/apps/deepseek/audit-natives.py" "$A" >/dev/null 2>&1; rc=$?
if (( rc == 1 )); then ok "audit flags a missing linux sibling"; else bad "audit missed it (rc=$rc)"; fi
mkdir -p "$A/dsh/node_modules/@img/sharp-linux-x64"
python3 "$ROOT/apps/deepseek/audit-natives.py" "$A" >/dev/null 2>&1; rc=$?
if (( rc == 0 )); then ok "audit passes once the sibling exists"; else bad "audit false negative (rc=$rc)"; fi

# 7. The corpus tracks no upstream binary and every SHA pin is well formed.
bins=$(cd "$ROOT" && git ls-files | grep -iE '\.(exe|dll|asar|msix|msixbundle|appx|node|zip|tgz|7z|appimage|deb|rpm)$' || true)
if [[ -z "$bins" ]]; then ok "no upstream binaries tracked"; else bad "tracked binaries: $bins"; fi
badpins=$(grep -hE '_SHA256[A-Z]?=' "$ROOT"/apps/*/pins.env | grep -vE '="[0-9a-f]{64}"' || true)
if [[ -z "$badpins" ]]; then ok "pins are SHA-256"; else bad "malformed pins: $badpins"; fi

echo "passed=$pass failed=$fail"
(( fail == 0 ))
