#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = ["pefile==2024.8.26"]
# ///
"""Check a Windows candidate, or sign and atomically publish its update."""

import argparse
import base64
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

import pefile


FILENAME = "overtone-setup.exe"
DOWNLOAD = "/download/windows/" + FILENAME
PUBLIC_KEY = Path(__file__).resolve().parents[1] / "desktop/update-public.pem"


def validate(path: Path, code: int, name: str) -> str:
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", name) or not 1 <= code <= 65535:
        raise ValueError("Use a three-part version and a positive 16-bit build number.")
    numbers = [int(part) for part in name.split(".")] + [code]
    if any(part > 65535 for part in numbers):
        raise ValueError("Version components exceed the Windows version resource range.")
    with pefile.PE(str(path), fast_load=True) as pe:
        pe.parse_data_directories(directories=[pefile.DIRECTORY_ENTRY["IMAGE_DIRECTORY_ENTRY_RESOURCE"]])
        versions = getattr(pe, "VS_FIXEDFILEINFO", [])
        if len(versions) != 1:
            raise ValueError("The installer has no unique Windows version resource.")
        info = versions[0]
        expected = (numbers[0] << 16 | numbers[1], numbers[2] << 16 | numbers[3])
        if ((info.ProductVersionMS, info.ProductVersionLS) != expected
                or (info.FileVersionMS, info.FileVersionLS) != expected):
            raise ValueError("The numeric version in the installer differs from the requested release.")
        fields = [table.entries for group in pe.FileInfo for entry in group
                  for table in getattr(entry, "StringTable", [])]
        if not fields or not all(item.get(b"ProductName") == b"overtone"
                                 and item.get(b"ProductVersion") == name.encode()
                                 and item.get(b"WindowsVersionCode") == str(code).encode() for item in fields):
            raise ValueError("The installer product or version strings do not match the requested release.")
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def signed_manifest(package: Path, data: Path, code: int, name: str, notes: str, published_at: str) -> dict:
    digest = validate(package, code, name)
    size = package.stat().st_size
    private_key = data / "signing/windows-update-private.pem"
    if private_key.is_symlink() or private_key.stat().st_mode & 0o077:
        raise ValueError("The update signing key must be private to its owner.")
    exported = subprocess.check_output(["openssl", "pkey", "-in", private_key, "-pubout"])
    if exported != PUBLIC_KEY.read_bytes():
        raise ValueError("The signing key differs from the public key pinned by the desktop client.")
    notes_digest = hashlib.sha256(notes.encode("utf-8")).hexdigest()
    payload = f"Overtone Windows x64\n{code}\n{name}\n{size}\n{digest}\n{DOWNLOAD}\n{published_at}\n{notes_digest}\n".encode()
    with tempfile.NamedTemporaryFile() as file:
        file.write(payload)
        file.flush()
        signature = subprocess.check_output(["openssl", "pkeyutl", "-sign", "-rawin", "-inkey", private_key,
                                             "-in", file.name])
    return {
        "versionName": name, "versionCode": code, "size": size, "sha256": digest, "downloadPath": DOWNLOAD,
        "publishedAt": published_at, "notes": notes,
        "signature": base64.b64encode(signature).decode("ascii"),
    }


def publish(source: Path, data: Path, code: int, name: str, notes: str):
    releases = data / "releases/windows"
    versions = releases / "versions"
    versions.mkdir(parents=True, exist_ok=True)
    fixed = releases / FILENAME
    destination = versions / str(code)
    with (releases / ".publish.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if fixed.is_symlink() or fixed.exists():
            current = json.loads((fixed.resolve(strict=True).parent / "version.json").read_text(encoding="utf-8"))
            if code < current["versionCode"]:
                raise ValueError("A newer Windows version is already published.")
        with tempfile.TemporaryDirectory(prefix=".stage-", dir=versions) as temporary:
            stage = Path(temporary)
            shutil.copyfile(source, stage / FILENAME)
            previous = None
            published_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
            if destination.exists():
                previous = json.loads((destination / "version.json").read_text(encoding="utf-8"))
                published_at = previous["publishedAt"]
            manifest = signed_manifest(stage / FILENAME, data, code, name, notes, published_at)
            if previous is not None:
                if previous != manifest or validate(destination / FILENAME, code, name) != manifest["sha256"]:
                    raise ValueError("Another release already uses this Windows build number.")
            else:
                (stage / "version.json").write_text(json.dumps(manifest, ensure_ascii=False) + "\n", encoding="utf-8")
                stage.rename(destination)
        with tempfile.TemporaryDirectory(prefix=".link-", dir=releases) as temporary:
            link = Path(temporary) / "installer"
            link.symlink_to(destination.relative_to(releases) / FILENAME)
            link.replace(fixed)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("check", "publish"))
    parser.add_argument("installer", type=Path)
    parser.add_argument("--version-code", type=int, required=True)
    parser.add_argument("--version-name", required=True)
    parser.add_argument("--notes-file", type=Path)
    args = parser.parse_args()
    try:
        if args.action == "check":
            print(validate(args.installer, args.version_code, args.version_name))
            return
        if not args.notes_file:
            parser.error("Publishing requires a release notes file.")
        notes = args.notes_file.read_text(encoding="utf-8").strip()
        if not notes or len(notes) > 12000:
            parser.error("Release notes must contain between 1 and 12000 characters.")
        publish(args.installer, Path(os.environ.get("DATA_ROOT", "/data")), args.version_code, args.version_name, notes)
    except (OSError, ValueError, pefile.PEFormatError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
