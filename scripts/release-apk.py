#!/usr/bin/env python3
import argparse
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


APP_ID = "us.acekor.mymusic"


def validate(apk: Path, data: Path, code: int, name: str) -> str:
    sdk = Path(os.environ.get("ANDROID_HOME", data / "cache/toolchains/android-sdk"))
    build_tools = sdk / "build-tools" / "36.0.0"
    java_home = Path(os.environ.get("JAVA_HOME", data / "cache/toolchains/jdk"))
    environment = {
        **os.environ,
        "JAVA_HOME": str(java_home),
        "PATH": os.pathsep.join((str(java_home / "bin"), os.environ.get("PATH", ""))),
    }
    info = subprocess.check_output([build_tools / "aapt2", "dump", "badging", apk], text=True)
    package = re.search(r"^package: name='([^']+)' versionCode='([^']+)' versionName='([^']+)'", info, re.MULTILINE)
    if code < 1 or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", name) or not package or package.groups() != (APP_ID, str(code), name):
        raise ValueError("The APK package, versionCode, or versionName does not match the requested release.")
    expected = (data / "signing/certificate-sha256.txt").read_text().split()[-1].lower()
    result = subprocess.check_output([build_tools / "apksigner", "verify", "--print-certs", apk], text=True, env=environment)
    digests = re.findall(r"^Signer #\d+ certificate SHA-256 digest: ([0-9a-fA-F]{64})$", result, re.MULTILINE)
    if [value.lower() for value in digests] != [expected]:
        raise ValueError("The APK signer differs from the persistent MyMusic signing key.")
    with apk.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def publish(source: Path, data: Path, code: int, name: str, notes: str) -> None:
    releases = data / "releases"
    versions = releases / "versions"
    versions.mkdir(parents=True, exist_ok=True)
    destination = versions / str(code)
    fixed = releases / "mymusic.apk"
    with (releases / ".publish.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if fixed.exists():
            current_manifest = fixed.resolve().parent / "version.json"
            current = json.loads(current_manifest.read_text(encoding="utf-8"))
            if code <= current["versionCode"]:
                raise ValueError("The versionCode must be higher than the installed download version.")
        with tempfile.TemporaryDirectory(prefix=".stage-", dir=versions) as temporary:
            stage = Path(temporary)
            apk = stage / "mymusic.apk"
            shutil.copyfile(source, apk)
            digest = validate(apk, data, code, name)
            manifest = {
                "versionName": name,
                "versionCode": code,
                "publishedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                "notes": notes,
                "sha256": digest,
            }
            if destination.exists():
                previous = json.loads((destination / "version.json").read_text(encoding="utf-8"))
                if previous.get("sha256") != digest or previous.get("versionCode") != code or previous.get("versionName") != name:
                    raise ValueError("This versionCode already identifies a different artifact.")
            else:
                (stage / "version.json").write_text(json.dumps(manifest, ensure_ascii=False) + "\n", encoding="utf-8")
                stage.rename(destination)
        with tempfile.TemporaryDirectory(prefix=".link-", dir=releases) as temporary:
            apk_link = Path(temporary) / "apk"
            apk_link.symlink_to(destination.relative_to(releases) / "mymusic.apk")
            apk_link.replace(fixed)


def main() -> None:
    parser = argparse.ArgumentParser(description="Validate a signed candidate or update the private MyMusic APK.")
    parser.add_argument("action", choices=("check", "publish"))
    parser.add_argument("apk", type=Path)
    parser.add_argument("--version-code", type=int, required=True)
    parser.add_argument("--version-name", required=True)
    parser.add_argument("--notes-file", type=Path)
    args = parser.parse_args()
    data = Path(os.environ.get("DATA_ROOT", "/data"))
    try:
        if args.action == "check":
            print(validate(args.apk, data, args.version_code, args.version_name))
        else:
            if args.notes_file is None:
                parser.error("Publishing requires release notes.")
            notes = args.notes_file.read_text(encoding="utf-8").strip()
            if not notes:
                parser.error("Release notes must contain text.")
            publish(args.apk, data, args.version_code, args.version_name, notes)
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
