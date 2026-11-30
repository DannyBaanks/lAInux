#!/usr/bin/env python3
"""Audit the platform-native packages a ported Electron payload needs.

Reads every node_modules/package.json under a staged app tree, collects the
optionalDependencies that are platform-suffixed, and reports which siblings for
the target platform are missing from the tree.

This is how the DeepSeek Harness port found two gaps the first pass missed:
`@deepseek-ai/node-addon-system-linux-x64` (the flock/landlock addon, which only
fails on the first turn) and `@img/sharp-libvips-linux-x64` (sharp's libvips,
versioned separately from sharp itself).

    audit-natives.py <app-dir> [--platform linux] [--arch x64] [--libc gnu|musl]
    audit-natives.py ~/.cache/lainux/deepseek/staging/resources/app

Exit code 0 when every required sibling for the target is present, 1 otherwise.
Only the target arch is reported: arm64/ia32/musl siblings are listed as "other".
"""
import json
import os
import sys


def platform_packages(app_dir):
    """Yield (parent_name, parent_version, {sibling_name: range}) for platform-suffixed optionals."""
    seen = set()
    for root, dirs, files in os.walk(app_dir):
        if "package.json" not in files or os.path.basename(root) == app_dir:
            continue
        if os.sep + "node_modules" + os.sep not in root + os.sep:
            continue
        path = os.path.join(root, "package.json")
        if path in seen:
            continue
        seen.add(path)
        try:
            with open(path, encoding="utf-8") as fh:
                data = json.load(fh)
        except (OSError, ValueError):
            continue
        optional = data.get("optionalDependencies") or {}
        if not isinstance(optional, dict):
            continue
        hits = {k: v for k, v in optional.items() if is_platform_suffixed(k)}
        if hits:
            yield data.get("name"), data.get("version"), hits


def libc_ok(sibling, libc):
    """A sibling that names the other libc is not required on this host."""
    if libc == "gnu":
        return "musl" not in sibling
    return "musl" in sibling or "musl" not in sibling and "gnu" not in sibling


def is_platform_suffixed(name):
    base = name.rsplit("/", 1)[-1]
    return any(t in base for t in ("win32", "darwin", "linux", "windows", "macos"))


def installed(app_dir, sibling):
    for rel in ("dsh/node_modules", "node_modules", "app/node_modules"):
        if os.path.isdir(os.path.join(app_dir, rel, sibling)):
            return True
    return os.path.isdir(os.path.join(app_dir, "node_modules", sibling))


def main(argv):
    if not argv or argv[0] in ("-h", "--help"):
        print(__doc__, file=sys.stderr)
        return 2
    app_dir = os.path.abspath(argv[0])
    platform = "linux"
    arch = "x64"
    libc = "gnu"
    for i, a in enumerate(argv[1:]):
        if a == "--platform" and i + 2 <= len(argv) - 1:
            platform = argv[i + 2]
        if a == "--arch" and i + 2 <= len(argv) - 1:
            arch = argv[i + 2]
        if a == "--libc" and i + 2 <= len(argv) - 1:
            libc = argv[i + 2]

    wanted = f"{platform}-{arch}"
    missing = []
    for name, version, hits in sorted(platform_packages(app_dir), key=lambda r: r[0] or ""):
        # Siblings carry a libc qualifier (gnu/musl); only the host's one is required.
        target = [k for k in hits if wanted in k and libc_ok(k, libc)]
        others = [k for k in hits if k not in target]
        have = [k for k in target if installed(app_dir, k)]
        lack = [k for k in target if k not in have]
        if target:
            flag = "MISSING " + ", ".join(lack) if lack else "ok"
            print(f"{name} {version}\n    {wanted}: {flag}")
        else:
            print(f"{name} {version}\n    {wanted}: - (only {len(others)} sibling(s))")
        if lack:
            missing.extend((name, k) for k in lack)

    # node-pty ships prebuilds for darwin/win only; on linux the binding must be
    # compiled from the payload's own N-API source (build/Release/pty.node).
    np = os.path.join(app_dir, "dsh", "node_modules", "node-pty")
    if os.path.isdir(np):
        binding = next((p for p in ("build/Release/pty.node", "build/Debug/pty.node",
                                    f"prebuilds/{wanted}/pty.node")
                        if os.path.isfile(os.path.join(np, p))), None)
        if binding:
            print(f"node-pty {wanted}: ok ({binding})")
        else:
            print(f"node-pty {wanted}: MISSING binding (build/Release/pty.node)")
            missing.append(("node-pty", "pty.node"))

    print()
    if missing:
        print(f"{len(missing)} package(s) missing for {wanted}:")
        for name, pkg in missing:
            print(f"  {name} needs {pkg}")
        return 1
    print(f"all required {wanted} native packages present")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
