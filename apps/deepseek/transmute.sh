#!/usr/bin/env bash
# ==============================================================================
# Summary: DeepSeek Harness Desktop (official Windows build) -> Linux port
#          (lAInux corpus recipe).
#
# Input : the official NSIS installer the user downloaded from DeepSeek, or
#         nothing at all (the recipe fetches it from download.deepseek.com).
# Output: ~/.local/share/deepseek-harness + launcher + desktop entry + icon.
#
# Status: working (2026-11-29). The window renders, the account signs in, real
#         turns complete and the dock shows the vendor icon. Upstream says
#         "Linux is not a supported Desktop release target"; the shell is
#         Electron 44.7.0 + electron-builder with a bundled dsh runtime, so the
#         payload is portable JavaScript plus per-platform native modules.
# ==============================================================================
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CORPUS_ROOT="$(cd "$APP_DIR/../.." && pwd)"
# shellcheck source=../../lib/common.sh
source "$CORPUS_ROOT/lib/common.sh"
# shellcheck source=pins.env
source "$APP_DIR/pins.env"

ASAR="$CORPUS_ROOT/lib/asar.py"
AUDIT="$APP_DIR/audit-natives.py"
APP_CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/lainux/deepseek"
DL="$APP_CACHE/downloads"
BUILD="${DSH_BUILD_DIR:-$APP_CACHE/staging}"
DEST="${DSH_DEST:-${XDG_DATA_HOME:-$HOME/.local/share}/deepseek-harness}"
BIN_DIR="${XDG_BIN_HOME:-$HOME/.local/bin}"
DESKTOP_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
ICON_ROOT="${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor"
# WM_CLASS of the packaged window: what binds the running app to its .desktop entry.
WMCLASS="deepseek-ai-dsh-desktop"
ICON_SIZES=(16 24 32 48 64 128 256 512 1024)

# Linux native packages that replace the payload's Windows/macOS builds.
# "<npm spec>|<destination under dsh/node_modules>"
NATIVE_MAP=(
    "@img/sharp-linux-x64@0.35.5|@img/sharp-linux-x64"
    "@img/sharp-libvips-linux-x64@1.3.4|@img/sharp-libvips-linux-x64"
    "@koromix/koffi-linux-x64@3.1.1|@koromix/koffi-linux-x64"
    "@vscode/ripgrep-linux-x64@1.18.0|@vscode/ripgrep-linux-x64"
    "sherpa-onnx-linux-x64@1.13.8|sherpa-onnx-linux-x64"
    "node-addon-require-builtin-linux-x64-gnu@0.1.9|node-addon-require-builtin-linux-x64-gnu"
    "@deepseek-ai/node-addon-system-linux-x64@0.1.2|@deepseek-ai/node-addon-system-linux-x64"
)

usage() {
    cat <<EOF
DeepSeek Harness (Linux port)

  transmute.sh deepseek install [installer.exe]   build if needed, then deploy
  transmute.sh deepseek build   [installer.exe]   assemble the Linux payload only
  transmute.sh deepseek verify  [installer.exe]   hash / size provenance
  transmute.sh deepseek inspect [installer.exe]   verify + extract + payload map
  transmute.sh deepseek help

  Installer discovery: <arg> > \$DSH_EXE > ~/Descargas/$DSH_EXE_NAME > ~/Downloads/$DSH_EXE_NAME
                        with none of those, it is fetched from $DSH_URL
  Cache:    $APP_CACHE      Build: $BUILD      Install: $DEST
  Payload gate: DSH_ASAR_SHA256 (the installer itself is not pinnable — upstream
  serves different bytes for the same URL, see docs/RUN.md).
  Known gaps: Office conversion (@deepseek-ai/libreoffice-kit ships no Linux
  engine; the kit falls back to WASM). node-pty ships no Linux prebuild, so the
  build compiles its N-API source from the payload (one binary serves both the
  Electron main and the dsh node runtime).
EOF
}

# --- helpers -----------------------------------------------------------------

find_exe() {
    local p
    for p in "${1:-}" "${DSH_EXE:-}" \
             "$HOME/Descargas/$DSH_EXE_NAME" "$HOME/Downloads/$DSH_EXE_NAME"; do
        [[ -n "$p" && -f "$p" ]] && { printf '%s' "$p"; return 0; }
    done
    return 1
}

classify() { # classify <sha256> <size> -> build label
    local sha="$1" size="$2"
    [[ "$sha" == "$DSH_EXE_SHA256_A" && "$size" == "$DSH_EXE_SIZE_A" ]] && { echo "A"; return 0; }
    [[ "$sha" == "$DSH_EXE_SHA256_B" && "$size" == "$DSH_EXE_SIZE_B" ]] && { echo "B"; return 0; }
    echo "unknown"
}

# get_pinned URL SHA NAME -> path, verifying against the publisher's own checksum.
get_pinned() {
    local url="$1" sha="$2" name="$3" out
    mkdir -p "$DL"
    out="$DL/$name"
    if [[ -f "$out" ]] && verify_sha256 "$out" "$sha" >/dev/null 2>&1; then
        log_info "cached $name" >&2
        printf '%s\n' "$out"; return 0
    fi
    log_info "fetching $name" >&2
    curl -fL --retry 3 -o "$out.part" "$url" >&2
    verify_sha256 "$out.part" "$sha" >&2 || { rm -f "$out.part"; return 1; }
    mv -f "$out.part" "$out"
    printf '%s\n' "$out"
}

patch_main_js() { # patch_main_js <path to lib/main.js>
    local file="$1"
    python3 - "$file" <<'PY'
import sys
path = sys.argv[1]
src = open(path, encoding="utf-8").read()
edits = [
    # 1. The desktop policy allowlist rejects anything that is not win32/darwin.
    ('if (!["win32", "darwin"].includes(process.platform)',
     'if (!["win32", "darwin", "linux"].includes(process.platform)'),
    # 2. The platform view resolved every non-Windows host to macOS.
    ('process.platform === "win32" ? "win32" : "darwin"',
     'process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux"'),
]
for old, new in edits:
    n = src.count(old)
    if n != 1:
        raise SystemExit(f"main.js patch: expected 1 occurrence of {old[:48]!r}, found {n} (upstream changed?)")
    src = src.replace(old, new)
open(path, "w", encoding="utf-8").write(src)
print("       patched lib/main.js (platform allowlist + non-Windows default)")
PY
}

# --- verbs -------------------------------------------------------------------

cmd_verify() {
    local exe sha size build
    exe="$(find_exe "${1:-}")" || { log_err "installer not found ($DSH_EXE_NAME)"; return 1; }
    sha="$(sha256sum "$exe" | awk '{print $1}')"
    size="$(stat -c%s "$exe")"
    build="$(classify "$sha" "$size")"
    log_info "installer : $exe"
    log_info "size      : $size bytes"
    log_info "sha256    : $sha"
    case "$build" in
        A|B) log_ok "known build $build of DeepSeek Harness $DSH_VERSION" ;;
        *)   log_warn "unrecognised build: upstream shipped different bytes than builds A/B"
             log_warn "  installer bytes are not stable; the payload gate below decides" ;;
    esac
}

cmd_build() {
    local given="${1:-}" exe work payload electron_zip node_txz asar got tgz spec dst
    require_cmds curl sha256sum tar unzip python3 || return 1

    # 1. installer: yours, or fetched from the vendor.
    if exe="$(find_exe "$given")"; then
        log_info "installer : $exe"
    else
        log_info "no local installer; fetching $DSH_URL"
        exe="$DL/$DSH_EXE_NAME"; mkdir -p "$DL"
        curl -fL --retry 3 -o "$exe.part" "$DSH_URL" >&2
        mv -f "$exe.part" "$exe"
    fi
    cmd_verify "$exe"

    # 2. Linux runtime pieces, pinned to the publishers' own checksums.
    electron_zip="$(get_pinned "https://github.com/electron/electron/releases/download/v$DSH_ELECTRON_VERSION/$DSH_ELECTRON_ZIP_NAME" \
                               "$DSH_ELECTRON_SHA256" "$DSH_ELECTRON_ZIP_NAME")" || return 1
    node_txz="$(get_pinned "https://nodejs.org/dist/v$DSH_NODE_VERSION/$DSH_NODE_TARBALL" \
                           "$DSH_NODE_SHA256" "$DSH_NODE_TARBALL")" || return 1

    # 3. extract the NSIS payload (wine, isolated prefix; silent install to C:\dsh_tmp)
    work="$APP_CACHE/.build-$(date +%Y%m%d-%H%M%S)"
    rm -rf "$work"; mkdir -p "$work"
    trap 'rm -rf "$work"' EXIT
    payload="$work/payload"
    if [[ -n "${DSH_PAYLOAD_DIR:-}" && -f "${DSH_PAYLOAD_DIR:-}/resources/app.asar" ]]; then
        log_info "reusing extracted payload from $DSH_PAYLOAD_DIR"
        payload="$DSH_PAYLOAD_DIR"
    else
        require_cmds wine || return 1
        log_info "extracting NSIS payload with wine (this takes a few minutes)…"
        WINEPREFIX="$work/wineprefix" WINEDEBUG=-all WINEDLLOVERRIDES="mscoree,mshtml=" \
            wine "$exe" /S /D='C:\dsh_tmp' >/dev/null 2>&1 || true
        payload="$work/wineprefix/drive_c/dsh_tmp"
        [[ -f "$payload/resources/app.asar" ]] || { log_err "extraction failed: no resources/app.asar"; return 1; }
    fi
    log_ok "payload extracted"

    # 4. payload gate: the hash of the app we actually execute.
    asar="$payload/resources/app.asar"
    got="$(sha256sum "$asar" | awk '{print $1}')"
    if [[ "$got" != "$DSH_ASAR_SHA256" ]]; then
        log_err "payload drift: app.asar sha256 is $got"
        log_err "  expected $DSH_ASAR_SHA256 (pins.env)"
        log_err "  inspect the build, then pin the new payload explicitly."
        return 1
    fi
    log_ok "payload verified ($got)"

    # 5. assemble: Linux Electron + the payload's resources
    local stage="$work/stage"
    mkdir -p "$stage"
    unzip -q "$electron_zip" -d "$stage"
    cp -a "$payload/resources/app.asar" "$payload/resources/app.asar.unpacked" \
          "$payload/resources/runtime" "$payload/resources/app-update.yml" \
          "$payload/resources/icon.png" "$payload/resources/tray.ico" "$stage/resources/" 2>/dev/null || true
    rm -f "$stage/resources/default_app.asar"
    chmod +x "$stage/electron" "$stage/chrome-sandbox" 2>/dev/null || true
    cp -f "$stage/electron" "$stage/deepseek-harness"

    # 6. unpack app.asar into a directory (Electron prefers the asar, so it moves aside)
    if command -v bunx >/dev/null 2>&1; then
        bunx --bun @electron/asar extract "$stage/resources/app.asar" "$stage/resources/app" >/dev/null
    elif command -v npx >/dev/null 2>&1; then
        npx -y @electron/asar extract "$stage/resources/app.asar" "$stage/resources/app" >/dev/null
    else
        log_err "need bunx or npx to unpack app.asar"; return 1
    fi
    ( cd "$stage/resources/app.asar.unpacked" && tar cf - . ) | ( cd "$stage/resources/app" && tar xf - --no-same-owner )
    mv -f "$stage/resources/app.asar" "$stage/resources/app.asar.upstream"
    [[ -f "$stage/resources/app/package.json" ]] || { log_err "app.asar unpack produced no package.json"; return 1; }
    log_ok "app.asar unpacked and merged with app.asar.unpacked"

    # 7. Linux node into the bundled runtime (the shell already resolves
    #    win32 ? node.exe : node).
    local nodedir="$stage/resources/runtime/primary-runtime/dependencies/node/bin"
    mkdir -p "$nodedir"
    tar -xJf "$node_txz" -C "$work" "node-v$DSH_NODE_VERSION-linux-x64/bin/node"
    cp -f "$work/node-v$DSH_NODE_VERSION-linux-x64/bin/node" "$nodedir/node"
    chmod +x "$nodedir/node"; rm -f "$nodedir/node.exe"
    log_ok "runtime node: $("$nodedir/node" -v)"

    # 8. native packages, exact versions, from npm
    local mods="$stage/resources/app/dsh/node_modules" npmdir="$work/npm"
    command -v npm >/dev/null 2>&1 || { log_err "need npm to fetch the Linux native packages"; return 1; }
    mkdir -p "$npmdir"
    for spec in "${NATIVE_MAP[@]}"; do
        # npm pack writes into the CWD: never let it litter the checkout.
        tgz="$(cd "$npmdir" && npm pack --silent "${spec%%|*}" 2>/dev/null | tail -n1)"
        [[ -n "$tgz" && -f "$npmdir/$tgz" ]] || { log_err "npm pack failed for ${spec%%|*}"; return 1; }
        dst="$mods/${spec##*|}"
        mkdir -p "$dst"
        tar xzf "$npmdir/$tgz" -C "$dst" --strip-components=1
        rm -f "$npmdir/$tgz"
        log_ok "native: ${spec##*|}"
    done

    # 8b. node-pty: no Linux prebuild (darwin/win only), but the payload carries
    #     the full N-API source. One build serves both runtimes: the dsh node
    #     (abi 137) and Electron 44's node (abi 149 / napi 10).
    build_node_pty "$stage" || log_warn "node-pty: compile failed — terminal feature stays off"

    # 9. the two shell patches (fail closed if upstream moved)
    patch_main_js "$stage/resources/app/lib/main.js"

    # 10. audit: every required linux-x64 sibling present
    python3 "$AUDIT" "$stage/resources/app" >/dev/null || {
        python3 "$AUDIT" "$stage/resources/app" || true
        log_err "native audit failed"; return 1
    }
    log_ok "native audit clean"

    # 11. swap the finished build into the build path
    rm -rf "$BUILD"
    mkdir -p "$(dirname "$BUILD")"
    mv "$stage" "$BUILD"
    trap - EXIT
    rm -rf "$work"
    log_ok "build ready: $BUILD ($(du -sh "$BUILD" | cut -f1))"
    if [[ -f "$BUILD/resources/app/dsh/node_modules/node-pty/build/Release/pty.node" ]]; then
        log_ok "node-pty: linux binding present (N-API)"
    else
        log_warn "not swapped: node-pty (no Linux prebuild and compile skipped/failed) — terminal feature stays off"
    fi
}

build_node_pty() { # build_node_pty <stage>
    local stage="$1"
    local np="$stage/resources/app/dsh/node_modules/node-pty"
    [[ -d "$np" ]] || { log_warn "node-pty: not present in the payload"; return 1; }
    local dest="$np/build/Release/pty.node"
    if [[ -f "$dest" ]]; then log_info "node-pty: already built"; return 0; fi
    if compgen -G "$np/prebuilds/linux-*/pty.node" >/dev/null; then
        log_info "node-pty: linux prebuild present"; return 0
    fi
    require_cmds make g++ python3 node npm || return 1
    [[ -d "$stage/resources/app/dsh/node_modules/node-addon-api" ]] || {
        log_err "node-pty: node-addon-api missing from the tree (binding.gyp needs it)"; return 1; }
    log_info "node-pty: compiling the N-API binding from the payload source (first run downloads node headers)…"
    ( cd "$np" && npx --yes node-gyp@11 rebuild ) >/dev/null 2>&1 || {
        log_err "node-pty: node-gyp rebuild failed"; return 1; }
    [[ -f "$dest" ]] || { log_err "node-pty: pty.node was not produced"; return 1; }
    log_ok "node-pty: built $(stat -c%s "$dest") B (N-API)"
}

install_icons() { # install_icons <source.png>
    local src="$1" size dir out=0
    [[ -f "$src" ]] || { log_warn "no icon in the payload ($src)"; return 1; }
    for size in "${ICON_SIZES[@]}"; do
        dir="$ICON_ROOT/${size}x${size}/apps"
        mkdir -p "$dir"
        if command -v convert >/dev/null 2>&1; then
            convert "$src" -resize "${size}x${size}" "$dir/deepseek-harness.png" 2>/dev/null || continue
        elif [[ "$size" == 1024 ]]; then
            cp -f "$src" "$dir/deepseek-harness.png"
        else
            continue
        fi
        out=$((out + 1))
    done
    # GNOME also resolves an icon named after the window class.
    mkdir -p "$ICON_ROOT/1024x1024/apps"
    cp -f "$src" "$ICON_ROOT/1024x1024/apps/$WMCLASS.png"
    command -v gtk-update-icon-cache >/dev/null 2>&1 && \
        gtk-update-icon-cache -f -t "$ICON_ROOT" >/dev/null 2>&1 || true
    log_ok "icons: $out sizes + wmclass copy"
}

cmd_install() {
    local arg="${1:-}" src
    if [[ -n "$arg" && -f "$arg" ]]; then
        log_info "installer : $arg — building first"
        cmd_build "$arg" || return 1
        src="$BUILD"
    elif [[ -n "$arg" && -d "$arg" ]]; then
        src="$arg"
        [[ -x "$src/deepseek-harness" && -f "$src/resources/app/package.json" ]] || {
            log_err "not a usable build: $arg"
            log_err "  expected deepseek-harness + resources/app/package.json (run: build)"
            return 1
        }
    elif [[ -n "$arg" ]]; then
        log_err "path does not exist: $arg"; return 1
    else
        src="$BUILD"
        if [[ ! -x "$src/deepseek-harness" || ! -f "$src/resources/app/package.json" ]]; then
            log_info "no build at $src; building one"
            cmd_build || return 1
            src="$BUILD"
        fi
    fi

    log_info "build   : $src"
    log_info "dest    : $DEST"
    mkdir -p "$DEST"
    if command -v rsync >/dev/null 2>&1; then
        rsync -a --delete "$src/" "$DEST/"
    else
        cp -a "$src/." "$DEST/"
    fi
    log_ok "payload installed ($(du -sh "$DEST" | cut -f1))"

    install_icons "$DEST/resources/icon.png"
    write_launcher "$BIN_DIR/deepseek-harness" "$DEST" "deepseek-harness" "DeepSeek Harness"
    write_desktop_entry "$DESKTOP_DIR/deepseek-harness.desktop" \
        "DeepSeek Harness" \
        "DeepSeek Harness desktop client (Linux port)" \
        "$BIN_DIR/deepseek-harness" \
        "deepseek-harness" \
        "$WMCLASS" \
        "" \
        "Development;Utility;"

    # electron-updater's feed is win-x64 and bails on Linux ("APPIMAGE env is not
    # defined"). Left in place on purpose: removing it turns a harmless message
    # into a configuration error.
    [[ -f "$DEST/resources/app-update.yml" ]] && \
        log_info "updater : win-x64 feed left inert (not an AppImage)"

    log_ok "done — launch with: deepseek-harness"
    log_info "user data lives in ~/.dsh (never removed by this recipe)"
}

cmd_inspect() {
    local exe work payload asar
    exe="$(find_exe "${1:-}")" || { log_err "installer not found ($DSH_EXE_NAME)"; return 1; }
    cmd_verify "$exe"
    require_cmds wine python3 || return 1
    work="$APP_CACHE/inspect-$(date +%Y%m%d-%H%M%S)"; mkdir -p "$work"
    log_info "extracting (isolated wine prefix)…"
    WINEPREFIX="$work/wineprefix" WINEDEBUG=-all WINEDLLOVERRIDES="mscoree,mshtml=" \
        wine "$exe" /S /D='C:\dsh_tmp' >/dev/null 2>&1 || true
    payload="$work/wineprefix/drive_c/dsh_tmp"
    [[ -f "$payload/resources/app.asar" ]] || { log_err "extraction failed"; return 1; }
    asar="$payload/resources/app.asar"
    echo
    printf '  electron   : %s\n' "$(cat "$payload/version" 2>/dev/null || echo '?')"
    printf '  app.asar   : %s bytes  sha256 %s\n' "$(stat -c%s "$asar")" "$(sha256sum "$asar" | awk '{print $1}')"
    printf '  unpacked   : %s\n' "$(du -sh "$payload/resources/app.asar.unpacked" | cut -f1)"
    printf '  runtime    : %s  versions %s\n' "$(du -sh "$payload/resources/runtime" | cut -f1)" \
        "$(tr -d '\n ' < "$payload/resources/runtime/versions.json" 2>/dev/null)"
    printf '  .node      : %s total, %s for linux\n' \
        "$(find "$payload" -name '*.node' | wc -l)" "$(find "$payload" -name '*.node' -path '*linux*' | wc -l)"
    echo
    log_ok "payload map: $payload"
    log_info "next: ./transmute.sh deepseek build   (or install)"
}

case "${1:-}" in
    build)   shift; cmd_build   "${1:-}" ;;
    install) shift; cmd_install "${1:-}" ;;
    verify)  shift; cmd_verify  "${1:-}" ;;
    inspect) shift; cmd_inspect "${1:-}" ;;
    ""|-h|--help|help) usage ;;
    *) log_err "unknown command: $1"; usage; exit 1 ;;
esac
