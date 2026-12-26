#!/usr/bin/env python3
"""Build a macOS disk image from a signed app bundle on Linux and check its contents.

The Finder window is the one electron-builder makes by default: the app and an
Applications link on electron-builder's background image.

Needs mkfs.hfsplus and fsck.hfsplus (hfsprogs), hfsplus and dmg (libdmg-hfsplus) on
PATH, and the Python packages ds_store and mac_alias.
"""

from __future__ import annotations

import argparse
import datetime
import filecmp
import os
import pathlib
import shutil
import stat
import struct
import subprocess
import sys
import tempfile

BLOCK_SIZE = 4096
# Room for the file system's own structures. Unused blocks compress to almost nothing.
SPARE_BYTES = 32 * 1024 * 1024
HFS_EPOCH = datetime.datetime(1904, 1, 1, tzinfo=datetime.timezone.utc)
ROOT_FOLDER_ID = 2
WINDOW_BOUNDS = "{{400, 530}, {540, 380}}"
APP_POSITION = (130, 220)
APPLICATIONS_POSITION = (410, 220)


def run(*command: str | pathlib.Path) -> str:
    result = subprocess.run([str(part) for part in command], capture_output=True, text=True)
    if result.returncode:
        raise RuntimeError(f"{command[0]} failed ({result.returncode}):\n{result.stdout[-2000:]}{result.stderr[-2000:]}")
    return result.stdout


def image_size(app: pathlib.Path) -> int:
    total = SPARE_BYTES
    for path in app.rglob("*"):
        total += -(-path.lstat().st_size // BLOCK_SIZE) * BLOCK_SIZE
    return total


def volume_header(image: pathlib.Path) -> tuple[datetime.datetime, int]:
    """Return the volume's creation date and the ID its next file will get."""
    with image.open("rb") as stream:
        stream.seek(1024)
        header = stream.read(512)
    if header[:2] != b"H+":
        raise RuntimeError("mkfs.hfsplus did not make an HFS+ volume")
    created, = struct.unpack_from(">I", header, 16)
    next_id, = struct.unpack_from(">I", header, 64)
    return HFS_EPOCH + datetime.timedelta(seconds=created), next_id


def write_window_layout(
    path: pathlib.Path, app_name: str, volume_name: str, created: datetime.datetime, background_id: int
) -> None:
    from ds_store import DSStore
    from mac_alias import ALIAS_FIXED_DISK, ALIAS_KIND_FILE, Alias, TargetInfo, VolumeInfo

    name = ".background.tiff"
    background = Alias(
        volume=VolumeInfo(
            volume_name, created, b"H+", ALIAS_FIXED_DISK, 0, b"\0\0", posix_path=f"/Volumes/{volume_name}"
        ),
        target=TargetInfo(
            ALIAS_KIND_FILE, name, ROOT_FOLDER_ID, background_id, created, b"\0\0\0\0", b"\0\0\0\0",
            folder_name=volume_name, carbon_path=f"{volume_name}:{name}", posix_path=f"/{name}",
        ),
    )
    with DSStore.open(str(path), "w+") as store:
        store["."]["vSrn"] = ("long", 1)
        store["."]["bwsp"] = {
            "ContainerShowSidebar": False,
            "PreviewPaneVisibility": False,
            "ShowPathbar": False,
            "ShowSidebar": False,
            "ShowStatusBar": False,
            "ShowTabView": False,
            "ShowToolbar": False,
            "SidebarWidth": 180,
            "WindowBounds": WINDOW_BOUNDS,
        }
        store["."]["icvp"] = {
            "arrangeBy": "none",
            "backgroundColorBlue": 1.0,
            "backgroundColorGreen": 1.0,
            "backgroundColorRed": 1.0,
            "backgroundImageAlias": background.to_bytes(),
            "backgroundType": 2,
            "gridOffsetX": 0.0,
            "gridOffsetY": 0.0,
            "gridSpacing": 100.0,
            "iconSize": 80.0,
            "labelOnBottom": True,
            "scrollPositionX": 0.0,
            "scrollPositionY": 0.0,
            "showIconPreview": False,
            "showItemInfo": False,
            "textSize": 12.0,
            "viewOptionsVersion": 1,
        }
        store["."]["icvl"] = ("type", b"icnv")
        store[app_name]["Iloc"] = APP_POSITION
        store["Applications"]["Iloc"] = APPLICATIONS_POSITION


def check_same_tree(expected: pathlib.Path, actual: pathlib.Path) -> int:
    """Fail unless both trees hold the same entries, contents, links and executable bits."""
    def entries(root: pathlib.Path) -> dict[str, os.stat_result]:
        return {str(path.relative_to(root)): path.lstat() for path in root.rglob("*")}

    left, right = entries(expected), entries(actual)
    if left.keys() != right.keys():
        raise RuntimeError(f"Entries differ: {sorted(left.keys() ^ right.keys())[:10]}")
    for name, info in left.items():
        same = info.st_mode == right[name].st_mode or stat.S_ISLNK(info.st_mode)
        same = same and stat.S_IFMT(info.st_mode) == stat.S_IFMT(right[name].st_mode)
        if same and stat.S_ISLNK(info.st_mode):
            same = os.readlink(expected / name) == os.readlink(actual / name)
        elif same and stat.S_ISREG(info.st_mode):
            same = filecmp.cmp(expected / name, actual / name, shallow=False)
        if not same:
            raise RuntimeError(f"{name} differs in the disk image")
    return len(left)


def build(app: pathlib.Path, output: pathlib.Path, volume_name: str, background: pathlib.Path) -> None:
    with tempfile.TemporaryDirectory(dir=output.parent) as temporary:
        work = pathlib.Path(temporary)
        image = work / "volume.hfs"
        with image.open("wb") as stream:
            stream.truncate(image_size(app))
        run("mkfs.hfsplus", "-v", volume_name, "-b", str(BLOCK_SIZE), image)

        # The background goes in first, so that its ID is known to the window layout.
        created, background_id = volume_header(image)
        run("hfsplus", image, "add", background, "/.background.tiff")
        layout = work / "DS_Store"
        write_window_layout(layout, app.name, volume_name, created, background_id)
        run("hfsplus", image, "add", layout, "/.DS_Store")
        run("hfsplus", image, "add", app / "Contents/Resources/icon.icns", "/.VolumeIcon.icns")
        for name in (".background.tiff", ".DS_Store", ".VolumeIcon.icns"):
            run("hfsplus", image, "chmod", "644", f"/{name}")
        run("hfsplus", image, "attr", "/", "C")  # The volume has a custom icon.
        run("hfsplus", image, "symlink", "/Applications", "/Applications")
        run("hfsplus", image, "mkdir", f"/{app.name}")
        run("hfsplus", "--symlinks", "clone_link", "--special-modes", "no", image, "addall", app, f"/{app.name}")

        packed = work / "packed.dmg"
        run("dmg", "--compression", "zlib", "--level", "9", "build", image, packed)
        check(packed, app, work / "check")
        packed.replace(output)


def check(packed: pathlib.Path, app: pathlib.Path, work: pathlib.Path) -> None:
    """Unpack the finished image and compare the app in it with the one that went in."""
    work.mkdir()
    image = work / "volume.hfs"
    run("dmg", "extract", packed, image)
    run("fsck.hfsplus", "-n", "-f", image)
    contents = work / "contents"
    contents.mkdir()
    run("hfsplus", image, "extractall", "/", contents)
    count = check_same_tree(app, contents / app.name)
    if os.readlink(contents / "Applications") != "/Applications":
        raise RuntimeError("The Applications link is wrong")
    print(f"{count} entries of {app.name} are identical in the disk image")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--app", type=pathlib.Path, required=True)
    parser.add_argument("--output", type=pathlib.Path, required=True)
    parser.add_argument("--volume-name", required=True)
    parser.add_argument("--background", type=pathlib.Path, required=True)
    args = parser.parse_args()
    missing = [tool for tool in ("mkfs.hfsplus", "fsck.hfsplus", "hfsplus", "dmg") if not shutil.which(tool)]
    if missing:
        parser.error(f"missing tools: {', '.join(missing)}")
    build(args.app.resolve(), args.output.resolve(), args.volume_name, args.background.resolve())


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, OSError) as error:
        print(error, file=sys.stderr)
        sys.exit(1)
