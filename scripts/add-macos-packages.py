#!/usr/bin/env python3
"""Add the macOS arm64 builds of platform-specific runtime packages to node_modules.

`npm ci` on Linux skips optional packages restricted to macOS, such as the sharp,
esbuild and sherpa-onnx binaries. A macOS app packaged on Linux needs them, so
each one is fetched from its locked tarball, checked against the lockfile
integrity, and unpacked where npm would install it on a Mac.
"""

from __future__ import annotations

import base64
import hashlib
import io
import json
import pathlib
import sys
import tarfile
import urllib.request


def wanted(entry: dict) -> bool:
    return (
        not entry.get("dev")
        and "darwin" in (entry.get("os") or [])
        and "arm64" in (entry.get("cpu") or ["arm64"])
    )


def fetch(url: str, integrity: str) -> bytes:
    with urllib.request.urlopen(url) as response:
        data = response.read()
    algorithm, expected = integrity.split("-", 1)
    if base64.b64encode(hashlib.new(algorithm, data).digest()).decode() != expected:
        raise ValueError(f"{url} does not match its lockfile integrity")
    return data


def unpack(data: bytes, target: pathlib.Path) -> None:
    target.mkdir(parents=True)
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
        members = []
        for member in archive.getmembers():
            # npm tarballs keep everything under one top-level folder, usually "package/".
            _, _, relative = member.name.partition("/")
            if not relative:
                continue
            member.name = relative
            members.append(member)
        archive.extractall(target, members=members, filter="data")


def main() -> None:
    lockfile = pathlib.Path(sys.argv[1]).resolve()
    root = lockfile.parent
    packages = json.loads(lockfile.read_text())["packages"]
    added = 0
    for path, entry in packages.items():
        if "node_modules/" not in path or not wanted(entry):
            continue
        target = root / path
        if (target / "package.json").is_file():
            continue
        unpack(fetch(entry["resolved"], entry["integrity"]), target)
        print(f"Added {path}@{entry['version']}")
        added += 1
    # npm trusts this cache of the installed tree over the folders on disk.
    (root / "node_modules" / ".package-lock.json").unlink(missing_ok=True)
    print(f"Added {added} macOS arm64 package(s).")


if __name__ == "__main__":
    main()
