"""Build-time failure handling. Real publisher trust is verified by the Windows SDK."""
import importlib.machinery
import importlib.util
from pathlib import Path
import subprocess
import sys
import zipfile

import pytest


SCRIPT = Path(__file__).resolve().parents[1] / "scripts/build-windows"
loader = importlib.machinery.SourceFileLoader("overtone_windows_build", str(SCRIPT))
spec = importlib.util.spec_from_loader(loader.name, loader)
build = importlib.util.module_from_spec(spec)
loader.exec_module(build)


def test_signer_must_write_an_embedded_signature(tmp_path, monkeypatch):
    candidate = tmp_path / "fixture.exe"
    candidate.write_bytes(b"unsigned fixture")
    calls = []
    monkeypatch.setattr(build.subprocess, "run", lambda args, check: calls.append(args))
    with pytest.raises(SystemExit, match="did not produce an embedded"):
        build.sign_verified(candidate, "signer", "signtool")
    assert calls == [["signer", str(candidate)]]


@pytest.mark.parametrize("failed_step", ["application", "launcher", "installer"])
def test_windows_warning_or_verification_failure_preserves_existing_candidate(tmp_path, monkeypatch, failed_step):
    archive = tmp_path / "cache/toolchains" / f"overtone-electron-v{build.ELECTRON}-win32-x64.zip"
    archive.parent.mkdir(parents=True)
    with zipfile.ZipFile(archive, "w") as runtime:
        runtime.writestr("electron.exe", b"fixture runtime")
        runtime.writestr("resources/default_app.asar", b"")
    monkeypatch.setattr(build, "ARCHIVE_SHA256", build.digest(archive))
    monkeypatch.setenv("DATA_ROOT", str(tmp_path))
    monkeypatch.setattr(build.shutil, "which", lambda name: name)
    dist = tmp_path / "dist"
    dist.mkdir()
    (dist / "index.html").write_text("<html></html>")
    monkeypatch.setattr(sys, "argv", [str(SCRIPT), "19", "1.0.0", "--web-dist", str(dist),
                                      "--authenticode-signer", "signer", "--signtool", "signtool"])
    candidate = tmp_path / "releases/candidates/overtone-windows-19-setup.exe"
    candidate.parent.mkdir(parents=True)
    candidate.write_bytes(b"previous candidate")
    calls = []

    def run(args, check):
        assert check
        if args[1].endswith("windows-icon.mjs"):
            assert Path(args[2]).name == "overtone.exe"
            assert Path(args[3]).name == "overtone.ico"
            calls.append(("embed icon", "application"))
            return
        if args[0] == "makensis":
            target = next(arg[9:] for arg in args if arg.startswith("-DOUTPUT="))
            Path(target).write_bytes(bytes(1024 ** 2))
            return
        stage = {"overtone.exe": "application", "overtone-launcher.exe": "launcher",
                 "overtone-setup.exe": "installer"}[Path(args[-1]).name]
        calls.append((args[0], stage))
        if args[0] == "signtool":
            assert args[1:-1] == ["verify", "/pa", "/all", "/tw"]
            if failed_step == stage:
                raise subprocess.CalledProcessError(2 if stage == "installer" else 1, args)

    monkeypatch.setattr(build.subprocess, "run", run)
    monkeypatch.setattr(build, "embedded_signature", lambda _: True)
    with pytest.raises(subprocess.CalledProcessError):
        build.build()
    assert calls[:3] == [("embed icon", "application"), ("signer", "application"), ("signtool", "application")]
    assert calls[3:] == {
        "application": [],
        "launcher": [("signer", "launcher"), ("signtool", "launcher")],
        "installer": [("signer", "launcher"), ("signtool", "launcher"), ("signer", "installer"), ("signtool", "installer")],
    }[failed_step]
    assert candidate.read_bytes() == b"previous candidate"


def test_shell_requires_explicit_available_signing_tools(monkeypatch):
    for key in ("OVERTONE_AUTHENTICODE_SIGNER", "OVERTONE_SIGNTOOL"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setattr(sys, "argv", [str(SCRIPT), "19", "1.0.0", "--require-authenticode"])
    with pytest.raises(SystemExit) as error:
        build.build()
    assert error.value.code == 2
