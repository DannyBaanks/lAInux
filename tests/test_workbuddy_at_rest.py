#!/usr/bin/env python3
"""Offline unit tests for apps/workbuddy/tools/at_rest_dump.py.

Covers the pieces of the at-rest extraction that are testable without Wine:
the mini-asar layout (header hash, offsets, per-file integrity), the PE
patcher (exactly two occurrences, fail closed otherwise), and the dump
validator (pinned logger hash / protector id / canonical key material).
No network, no Wine, no vendor bytes.
"""

import base64
import hashlib
import importlib.util
import json
import os
import struct
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
TOOL = os.path.join(HERE, "..", "apps", "workbuddy", "tools", "at_rest_dump.py")

spec = importlib.util.spec_from_file_location("at_rest_dump", os.path.abspath(TOOL))
arp = importlib.util.module_from_spec(spec)
spec.loader.exec_module(arp)


def make_fixture_asar(path, header=None, body=b""):
    header = header or {"files": {"a.js": {"size": 1, "offset": "0"}}}
    header_json = json.dumps(header, separators=(",", ":")).encode()
    with open(path, "wb") as f:
        f.write(struct.pack("<I", 4))
        f.write(arp._pickle(header_json))
        f.write(body)
    return header_json


def make_dump(secret=None, **overrides):
    secret = secret or base64.b64encode(bytes(range(1, 33))).decode()
    der = b"\x30\x82\x01\x0a" + bytes(range(4, 40))
    dev = {"alg": "RSA-OAEP-256",
           "id": hashlib.sha256(der).hexdigest(),
           "key": base64.b64encode(der).decode()}
    kj = {"version": 1, "atRestSecretKey": secret,
          "atRestDeveloperPublicKey": dev}
    kj.update(overrides)
    logger = json.dumps(kj, separators=(",", ":"))
    dump = {"hasApi": "object", "keys": ["createCipher", "createDecipher", "loggerGet"],
            "loggerType": "string", "logger": logger, "err": None}
    logger_sha = hashlib.sha256(logger.encode()).hexdigest()
    protector = hashlib.sha256(secret.encode()).digest()
    protector_id = hashlib.sha256(protector).hexdigest()[:16]
    return dump, logger_sha, protector_id


class MiniAsarTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = self.tmp.name
        self.real = os.path.join(self.dir, "real.asar")
        make_fixture_asar(self.real)
        self.pkg = os.path.join(self.dir, "package.json")
        with open(self.pkg, "w") as f:
            json.dump({"name": "fixture", "version": "1.0.0",
                       "main": "main/index.js"}, f)
        self.stub = os.path.join(self.dir, "dump.js")
        with open(self.stub, "w") as f:
            f.write("require('electron').workbuddyStorage.loggerGet();\n")

    def test_layout_and_integrity(self):
        out = os.path.join(self.dir, "mini.asar")
        real_hash, mini_hash = arp.build_mini(self.real, self.pkg, self.stub, out)
        # REAL_HASH covers the fixture header JSON, not the whole file.
        self.assertEqual(real_hash, hashlib.sha256(
            arp._header_json(self.real)).hexdigest())
        with open(out, "rb") as f:
            blob = f.read()
        self.assertEqual(struct.unpack_from("<I", blob, 0)[0], 4)
        pickle_len = struct.unpack_from("<I", blob, 4)[0]
        json_len = struct.unpack_from("<I", blob, 12)[0]
        header = json.loads(blob[16:16 + json_len])
        self.assertEqual(hashlib.sha256(blob[16:16 + json_len]).hexdigest(),
                         mini_hash)
        base = 8 + pickle_len
        pkg_entry = header["files"]["package.json"]
        stub_entry = header["files"]["dump.js"]
        self.assertEqual(int(pkg_entry["offset"]), 0)
        self.assertEqual(int(stub_entry["offset"]), pkg_entry["size"])
        pkg_bytes = blob[base:base + pkg_entry["size"]]
        stub_bytes = blob[base + int(stub_entry["offset"]):
                           base + int(stub_entry["offset"]) + stub_entry["size"]]
        for entry, content in ((pkg_entry, pkg_bytes), (stub_entry, stub_bytes)):
            self.assertEqual(entry["integrity"]["hash"],
                             hashlib.sha256(content).hexdigest())
            self.assertEqual(entry["integrity"]["blocks"],
                             [hashlib.sha256(content).hexdigest()])
            self.assertEqual(entry["size"], len(content))
        # main was redirected to the stub.
        self.assertEqual(json.loads(pkg_bytes)["main"], "dump.js")

    def test_deterministic(self):
        a = os.path.join(self.dir, "a.asar")
        b = os.path.join(self.dir, "b.asar")
        ha = arp.build_mini(self.real, self.pkg, self.stub, a)
        hb = arp.build_mini(self.real, self.pkg, self.stub, b)
        self.assertEqual(ha, hb)
        self.assertEqual(open(a, "rb").read(), open(b, "rb").read())


class PatchExeTests(unittest.TestCase):
    def test_replaces_both_occurrences(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        old = "0" * 64
        new = "f" * 64
        src = os.path.join(tmp.name, "src.bin")
        out = os.path.join(tmp.name, "out.bin")
        blob = b"PE" + old.encode() + b"middle" + old.encode() + b"tail"
        with open(src, "wb") as f:
            f.write(blob)
        locs = arp.patch_exe(src, out, old, new)
        self.assertEqual(len(locs), 2)
        patched = open(out, "rb").read()
        self.assertEqual(patched.count(new.encode()), 2)
        self.assertEqual(patched.count(old.encode()), 0)
        self.assertEqual(len(patched), len(blob))
        self.assertIn(b"middle", patched)

    def test_fails_closed_on_single_occurrence(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        src = os.path.join(tmp.name, "src.bin")
        with open(src, "wb") as f:
            f.write(b"PE" + b"0" * 64 + b"tail")
        with self.assertRaises(arp.DriftError):
            arp.patch_exe(src, os.path.join(tmp.name, "out.bin"),
                          "0" * 64, "f" * 64)


class ValidateTests(unittest.TestCase):
    def _write_dump(self, dump):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        path = os.path.join(tmp.name, "wb_keydump.json")
        with open(path, "w") as f:
            json.dump(dump, f)
        return path

    def test_good_dump_passes(self):
        dump, logger_sha, protector_id = make_dump()
        path = self._write_dump(dump)
        arp.validate_dump(path, logger_sha, protector_id)

    def test_logger_hash_drift(self):
        dump, _, protector_id = make_dump()
        path = self._write_dump(dump)
        with self.assertRaises(arp.DriftError):
            arp.validate_dump(path, "0" * 64, protector_id)

    def test_protector_drift(self):
        dump, logger_sha, _ = make_dump()
        path = self._write_dump(dump)
        with self.assertRaises(arp.DriftError):
            arp.validate_dump(path, logger_sha, "0" * 16)

    def test_extra_field_rejected(self):
        dump, logger_sha, protector_id = make_dump(extra="nope")
        path = self._write_dump(dump)
        with self.assertRaises(arp.DriftError):
            arp.validate_dump(path, logger_sha, protector_id)

    def test_non_canonical_secret_rejected(self):
        bad = base64.b64encode(bytes(range(1, 33))).decode().rstrip("=")
        dump, logger_sha, protector_id = make_dump(secret=bad)
        path = self._write_dump(dump)
        with self.assertRaises(arp.DriftError):
            arp.validate_dump(path, logger_sha, protector_id)

    def test_zero_secret_rejected(self):
        dump, logger_sha, protector_id = make_dump(
            secret=base64.b64encode(bytes(32)).decode())
        path = self._write_dump(dump)
        with self.assertRaises(arp.DriftError):
            arp.validate_dump(path, logger_sha, protector_id)

    def test_dump_error_rejected(self):
        dump, logger_sha, protector_id = make_dump()
        dump["err"] = "boom"
        path = self._write_dump(dump)
        with self.assertRaises(arp.DriftError):
            arp.validate_dump(path, logger_sha, protector_id)

    def test_emit_mode_600(self):
        dump, logger_sha, protector_id = make_dump()
        path = self._write_dump(dump)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        out = os.path.join(tmp.name, "at-rest-keys.json")
        arp.emit_keys(path, logger_sha, protector_id, out)
        self.assertEqual(os.stat(out).st_mode & 0o777, 0o600)
        self.assertEqual(open(out).read().strip(), dump["logger"])


if __name__ == "__main__":
    unittest.main()
