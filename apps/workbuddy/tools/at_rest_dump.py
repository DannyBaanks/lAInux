#!/usr/bin/env python3
"""Build the disposable key-dump asar, patch the PE asar-integrity resource,
and validate the at-rest logger material this recipe extracts at install time.

Why this exists
---------------
WorkBuddy's at-rest credential backend lives behind ``electron.workbuddyStorage``,
a custom V8 API compiled into Tencent's patched Windows Electron. Stock Linux
Electron has no such API, so the app's main process dies inside
``loadMainCredentialProtectionBootstrap`` and the agent sidecar is killed with
``invalid-key`` (see apps/workbuddy/README.md for the full trace).

The material itself is a build constant of the pinned payload. The recipe
extracts it by running the vendor's own WorkBuddyAI.exe — a *disposable patched
copy*, never the payload in place — under Wine with a minimal asar whose
``dump.js`` calls ``loggerGet()`` and writes the result to ``C:\\wb_keydump.json``.
Two integrity layers have to be neutralised for that swap to load:

1. Archive level: Electron hashes the asar *header JSON* and compares it with
   the PE resource ``Integrity`` / ``ElectronAsar`` (a JSON list of
   ``{file, alg, value}``). ``patch-exe`` rewrites that value (ASCII hex,
   stored twice) to the mini archive's header hash.
2. Per-file level: files read from the archive must carry ``integrity``
   metadata in the header (SHA-256 + 4 MiB block list). ``build-mini`` writes it.

The real ``app.asar`` is swapped back and re-verified against its pinned
SHA-256 right after the Wine run. Nothing patched ever leaves the cache and no
vendor payload is modified in place beyond that guarded swap.

Subcommands
-----------
  build-mini REAL_ASAR PACKAGE_JSON DUMP_JS OUT
      writes the mini archive and prints REAL_HASH= / MINI_HASH= (header JSON
      SHA-256 of each archive)
  patch-exe SRC OUT OLD_HASH NEW_HASH
      replaces the two embedded ASCII occurrences; fails closed unless both
      were present exactly twice
  validate DUMP LOGGER_SHA256 PROTECTOR_KEY_ID
      checks the dumped material against the pinned build constants
  emit DUMP LOGGER_SHA256 PROTECTOR_KEY_ID OUT
      validate + write the logger string (mode 0600)

Exit codes: 0 ok, 2 fail-closed drift.
"""

import argparse
import base64
import hashlib
import json
import os
import struct
import sys

BLOCK_SIZE = 4 * 1024 * 1024
MAGIC = 4


class DriftError(ValueError):
    """The payload (or the dump) does not match what the recipe pinned."""


def _header_json(path):
    """Return the asar header JSON bytes (what the integrity hash covers)."""
    with open(path, "rb") as f:
        head = f.read(16)
        if len(head) < 16:
            raise DriftError(f"truncated asar: {path}")
        four, pickle_size, _payload, json_len = struct.unpack("<4I", head)
        if four != MAGIC or json_len > pickle_size or pickle_size > 64 << 20:
            raise DriftError(f"not an asar archive: {path}")
        return f.read(json_len)


def _pickle(json_bytes):
    """Chromium Pickle nesting exactly as the asar loader reads it:
    [u32 payload+4][u32 payload][u32 str_len][json][pad].

    Verified against the real 5.11.7 header (3060216/3060212/3060205) and the
    mini archive that loaded under Wine on 2026-11-30.
    """
    inner = struct.pack("<I", len(json_bytes)) + json_bytes
    inner += b"\0" * ((-len(inner)) % 4)
    return (struct.pack("<I", len(inner) + 4) +
            struct.pack("<I", len(inner)) +
            inner)


def _integrity(data):
    blocks = [hashlib.sha256(data[i:i + BLOCK_SIZE]).hexdigest()
              for i in range(0, len(data), BLOCK_SIZE)]
    return {"algorithm": "SHA256",
            "hash": hashlib.sha256(data).hexdigest(),
            "blockSize": BLOCK_SIZE,
            "blocks": blocks}


def build_mini(real_asar, package_json, dump_js, out_path):
    """Assemble the mini archive; return (real_header_hash, mini_header_hash)."""
    real_hash = hashlib.sha256(_header_json(real_asar)).hexdigest()
    with open(package_json, "r", encoding="utf-8") as f:
        pkg = json.load(f)
    pkg["main"] = "dump.js"
    pkgb = json.dumps(pkg, indent=2).encode("utf-8")
    with open(dump_js, "rb") as f:
        stub = f.read()
    header = {"files": {
        "package.json": {"size": len(pkgb), "offset": "0",
                         "integrity": _integrity(pkgb)},
        "dump.js": {"size": len(stub), "offset": str(len(pkgb)),
                    "integrity": _integrity(stub)},
    }}
    header_json = json.dumps(header, separators=(",", ":")).encode("utf-8")
    with open(out_path, "wb") as f:
        f.write(struct.pack("<I", MAGIC))
        f.write(_pickle(header_json))
        f.write(pkgb)
        f.write(stub)
    return real_hash, hashlib.sha256(header_json).hexdigest()


def patch_exe(src, out, old_hex, new_hex):
    """Rewrite the embedded asar hash in a *copy* of the vendor executable."""
    old = old_hex.encode("ascii")
    new = new_hex.encode("ascii")
    if len(old) != 64 or len(new) != 64:
        raise DriftError("expected two 64-char sha256 hex strings")
    with open(src, "rb") as f:
        data = bytearray(f.read())
    locs = []
    start = 0
    while True:
        i = bytes(data).find(old, start)
        if i < 0:
            break
        locs.append(i)
        start = i + 1
        if len(locs) > 8:
            break
    if len(locs) != 2:
        raise DriftError(
            "expected the embedded asar hash exactly twice in the PE "
            f"Integrity/ElectronAsar resource, found {len(locs)}")
    for i in locs:
        data[i:i + 64] = new
    with open(out, "wb") as f:
        f.write(data)
    with open(out, "rb") as f:
        check = f.read()
    if check.count(new) != 2 or check.count(old) != 0:
        raise DriftError("patch verification failed")
    return locs


def _canonical_secret(secret):
    try:
        raw = base64.b64decode(secret.strip(), validate=True)
    except Exception:
        raise DriftError("atRestSecretKey is not valid base64") from None
    if len(raw) != 32:
        raise DriftError(f"atRestSecretKey decodes to {len(raw)} bytes, want 32")
    if not any(raw):
        raise DriftError("atRestSecretKey is all zero bytes")
    if base64.b64encode(raw).decode("ascii") != secret.strip():
        raise DriftError("atRestSecretKey is not canonical base64")
    return raw


def validate_dump(dump_path, expected_logger_sha, expected_protector_key_id):
    """Check the dumped material against the pinned build constants."""
    with open(dump_path, "r", encoding="utf-8") as f:
        dump = json.load(f)
    if dump.get("err"):
        raise DriftError(f"dump recorded an error: {str(dump['err'])[:120]}")
    logger = dump.get("logger")
    if not isinstance(logger, str):
        raise DriftError("dump carries no logger string")
    got = hashlib.sha256(logger.encode("utf-8")).hexdigest()
    if got != expected_logger_sha.lower():
        raise DriftError(f"logger hash drift: {got} != {expected_logger_sha}")
    payload = json.loads(logger)
    if set(payload) != {"version", "atRestSecretKey", "atRestDeveloperPublicKey"}:
        raise DriftError(f"unexpected key payload fields: {sorted(payload)}")
    if payload.get("version") != 1:
        raise DriftError("unsupported key payload version")
    _canonical_secret(payload["atRestSecretKey"])
    secret = payload["atRestSecretKey"].strip()
    protector = hashlib.sha256(secret.encode("utf-8")).digest()
    protector_id = hashlib.sha256(protector).hexdigest()[:16]
    if protector_id != expected_protector_key_id:
        raise DriftError(
            f"protectorKeyId drift: {protector_id} != {expected_protector_key_id}")
    dev = payload["atRestDeveloperPublicKey"]
    if not isinstance(dev, dict) or dev.get("alg") != "RSA-OAEP-256":
        raise DriftError("developer public key is not RSA-OAEP-256")
    try:
        der = base64.b64decode(dev["key"], validate=True)
    except Exception:
        raise DriftError("developer public key is not canonical base64") from None
    if hashlib.sha256(der).hexdigest() != dev.get("id"):
        raise DriftError("developer public key id does not match its DER")
    return logger


def emit_keys(dump_path, expected_logger_sha, expected_protector_key_id, out_path):
    logger = validate_dump(dump_path, expected_logger_sha, expected_protector_key_id)
    fd = os.open(out_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(logger + "\n")
    return logger


def main(argv=None):
    ap = argparse.ArgumentParser(
        prog="at_rest_dump.py",
        description="WorkBuddy at-rest key extraction helpers (lAInux).")
    sub = ap.add_subparsers(dest="cmd", required=True)
    b = sub.add_parser("build-mini", help="assemble the mini key-dump asar")
    b.add_argument("real_asar")
    b.add_argument("package_json")
    b.add_argument("dump_js")
    b.add_argument("out")
    p = sub.add_parser("patch-exe", help="rewrite the PE asar-integrity value")
    p.add_argument("src")
    p.add_argument("out")
    p.add_argument("old_hash")
    p.add_argument("new_hash")
    v = sub.add_parser("validate", help="check a dump against pinned constants")
    v.add_argument("dump")
    v.add_argument("expected_logger_sha")
    v.add_argument("expected_protector_key_id")
    e = sub.add_parser("emit", help="validate + write the shim keys file (0600)")
    e.add_argument("dump")
    e.add_argument("expected_logger_sha")
    e.add_argument("expected_protector_key_id")
    e.add_argument("out")
    args = ap.parse_args(argv)
    try:
        if args.cmd == "build-mini":
            real, mini = build_mini(args.real_asar, args.package_json,
                                    args.dump_js, args.out)
            print(f"REAL_HASH={real}")
            print(f"MINI_HASH={mini}")
        elif args.cmd == "patch-exe":
            locs = patch_exe(args.src, args.out, args.old_hash, args.new_hash)
            print(f"patched {len(locs)} integrity entries at {locs}")
        elif args.cmd == "validate":
            logger = validate_dump(args.dump, args.expected_logger_sha,
                                   args.expected_protector_key_id)
            print(f"valid at-rest logger material ({len(logger)} B)")
        elif args.cmd == "emit":
            emit_keys(args.dump, args.expected_logger_sha,
                      args.expected_protector_key_id, args.out)
            print(f"wrote {args.out} (0600)")
    except DriftError as exc:
        print(f"FAIL CLOSED: {exc}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
