import asyncio
import mmap
import os
import time

from . import file_cache


def test_reclaim_only_idle_build_files(tmp_path, monkeypatch):
    now = time.time()
    old = now - 31

    def create(name, size=65536, times=(old, old)):
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("wb") as stream:
            stream.truncate(size)
        os.utime(path, times)
        return path

    expected = {create(name) for name in (
        "releases/versions/1/mymusic.apk", "releases/windows/versions/1/overtone-setup.exe",
        "releases/candidates/staged.apk", "releases/candidates/staged.exe",
        "cache/toolchains/sdk.zip", "cache/toolchains/sdk.tar.gz",
        "cache/mymusic-gradle/caches/modules-2/files-2.1/test.jar", "cache/mymusic-gradle/wrapper/lib",
        "cache/toolchains/android-sdk/build-tools/36/aapt", "cache/toolchains/node/bin/node",
        "cache/toolchains/jdk/lib/test.so", "cache/overtone-windows-validation/wine-tools/lib/tool",
        "cache/overtone-windows-validation/ui-123-review.test/wowprefix/drive_c/new.exe",
        "cache/overtone-windows-validation/ui-123-review.test/wowprefix/drive_c/windows/system32/test.dll",
        "cache/overtone-windows-validation/installation-test/prefix/drive_c/old.exe",
        "cache/toolchains/android-sdk/platforms/android-36/android.jar",
        "cache/mymusic-test/android-stage/frontend/android/app/build/outputs/apk/app-release.apk",
        "cache/overtone-test/android-stage/frontend/dist/assets/font",
        "cache/mymusic-browsers/chrome", "cache/mymusic-browser-libs/usr/lib/chrome.so",
        "ops/mymusic-build/app/frontend/android/app/build/outputs/app.apk",
        "ops/overtone-build/android/app/frontend/node_modules/a/bin",
        "ops/overtone-build/app/frontend/dist/assets/logo", "ops/overtone-build/web-verified/bundle",
        "ops/overtone-build/wine-prefix/drive_c/windows/lib.dll",
    )}
    for name in ("mymusic.apk", "windows/overtone-setup.exe"):
        published = tmp_path / "releases" / name
        published.symlink_to(create(f"{published.parent.relative_to(tmp_path)}/versions/2/{published.name}"))

    for name in ("database/db", "cache/mymusic-venv/bin/python", "cache/toolchains/uv/uv",
                 "ops/unknown-build/web-verified/assets", "ops/mymusic-build/app/frontend/src/source",
                 "ops/mymusic-build/wine-prefix/drive_d/other", "releases/candidates/test.log",
                 "cache/overtone-windows-validation/ui-test/wowprefix/drive_d/test",
                 "cache/overtone-windows-validation/ui-test/validate.py",
                 "cache/mymusic-test/android-stage/frontend/src/index",
                 "cache/toolchains/android-sdk/platforms/android-36/data/other"):
        create(name)
    tree = tmp_path / "cache/mymusic-browsers"
    create(tree / "tiny", size=65535)
    create(tree / "read", times=(now, old))
    create(tree / "written", times=(old, now))
    (tree / "linked").hardlink_to(create("database/archive"))
    (tree / "alias").symlink_to(tmp_path / "database/db")
    (tree / "folder").symlink_to(tmp_path / "database")
    (tmp_path / "ops/overtone-alias").symlink_to(tmp_path / "ops/unknown-build")
    os.mkfifo(tree / "fifo")
    advised = []

    def record(fd, start, length, advice):
        assert (start, length, advice) == (0, 0, os.POSIX_FADV_DONTNEED)
        advised.append(os.readlink(f"/proc/self/fd/{fd}"))

    monkeypatch.setattr(os, "posix_fadvise", record)
    with create(tree / "mapped").open("rb") as stream:
        info = os.fstat(stream.fileno())
        mapping = mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ)
    with mapping, create(tree / "busy").open("rb"):
        assert (info.st_dev, info.st_ino) in file_cache._mapped_files()
        assert file_cache.reclaim_old_file_cache(tmp_path) == len(expected)
    assert set(advised) == {str(path) for path in expected}


def test_reclaim_timing(tmp_path, monkeypatch):
    delays = []
    calls = []

    async def wait(coro, timeout):
        coro.close()
        delays.append(timeout)
        if len(delays) == 1:
            raise TimeoutError

    monkeypatch.setattr(asyncio, "wait_for", wait)
    monkeypatch.setattr(file_cache, "_file_bytes", lambda: None)
    monkeypatch.setattr(file_cache, "reclaim_old_file_cache", lambda root: calls.append(root) or 0)
    asyncio.run(file_cache.reclaim_file_cache_periodically(tmp_path, asyncio.Event()))
    assert delays == [30, 3600]
    assert calls == [tmp_path]


def test_reclaim_after_cache_growth_settles(tmp_path, monkeypatch):
    from types import SimpleNamespace

    now = 0
    sweeps = []
    # The first sweep leaves 400 MiB cached. Release unrelated pages, then
    # simulate a multi-step build, a quiet interval and a stable idle cache.
    samples = iter([400, 250, 300, 400, 600, 602, 300, 300])

    async def wait(coro, timeout):
        nonlocal now
        coro.close()
        if now < 210:
            now += timeout
            raise TimeoutError

    monkeypatch.setattr(asyncio, "wait_for", wait)
    monkeypatch.setattr(file_cache, "time", SimpleNamespace(monotonic=lambda: now))
    monkeypatch.setattr(file_cache, "_file_bytes", lambda: next(samples) * 1024 ** 2)
    monkeypatch.setattr(file_cache, "reclaim_old_file_cache", lambda root: sweeps.append(now) or 0)
    asyncio.run(file_cache.reclaim_file_cache_periodically(tmp_path, asyncio.Event()))
    assert sweeps == [30, 180]


def test_reclaim_only_old_completed_transfers(tmp_path, monkeypatch):
    now = 10
    monkeypatch.setattr(file_cache.time, "monotonic", lambda: now)
    cache = file_cache.TransferCache()
    advised = []
    mb = 1024 * 1024

    def record(fd, offset, length, advice):
        assert length == 0 and advice == os.POSIX_FADV_DONTNEED
        advised.append((os.readlink(f"/proc/self/fd/{fd}"), offset))

    monkeypatch.setattr(os, "posix_fadvise", record)
    song, installer, busy, replaced, changed, repeat, ignored = [tmp_path / str(i) for i in range(7)]
    for path in (song, installer, busy, replaced, changed, repeat, ignored):
        with path.open("wb") as stream:
            stream.truncate(3 * mb)
        if path != ignored:
            cache.finished(path, path.lstat())
    original = ignored.lstat()
    ignored.rename(tmp_path / "previous")
    with ignored.open("wb") as stream:
        stream.truncate(3 * mb)
    cache.finished(ignored, original)
    replaced.rename(tmp_path / "old")
    replaced.symlink_to(ignored)
    with changed.open("ab") as stream:
        stream.write(b"!")
    now += 14
    cache.finished(repeat, repeat.lstat())
    cache.reclaim()
    assert not advised
    now += 1
    with busy.open("rb"):
        cache.reclaim()
    assert advised == [(str(song), 0), (str(installer), 0)]
    assert list(cache.pending) == [busy, repeat]
    now += 5
    cache.reclaim()
    assert advised[-1] == (str(busy), 0)
    assert list(cache.pending) == [repeat]
    now += 9
    cache.reclaim()
    assert advised[-1] == (str(repeat), 0)
    assert not cache.pending


def test_transfer_tracking_bound_and_short_files(tmp_path):
    cache = file_cache.TransferCache()
    path = tmp_path / "tiny"
    path.write_bytes(bytes(65535))
    cache.finished(path, path.lstat())
    assert not cache.pending
    path.write_bytes(bytes(65536))
    linked = tmp_path / "linked"
    linked.hardlink_to(path)
    cache.finished(path, path.lstat())
    assert not cache.pending
    linked.unlink()
    cache.finished(path, path.lstat())
    assert list(cache.pending) == [path]
    info = path.lstat()
    for i in range(cache.MAX_PENDING + 4):
        cache.finished(tmp_path / str(i), info)
    assert len(cache.pending) == cache.MAX_PENDING
    assert next(iter(cache.pending)) == tmp_path / "4"


def test_cancelled_transfer_renews_idle_deadline(tmp_path, monkeypatch):
    from types import SimpleNamespace

    import pytest
    from .app import TransferResponse

    path = tmp_path / "installer.exe"
    path.write_bytes(b"x" * 131072)
    cache = file_cache.TransferCache()
    clock = 0
    monkeypatch.setattr(file_cache, "time", SimpleNamespace(monotonic=lambda: clock))
    cache.finished(path, path.lstat())
    clock = 15

    async def send(message):
        assert not cache.pending
        if message["type"] == "http.response.body":
            raise asyncio.CancelledError

    response = TransferResponse(path, path.lstat(), cache, media_type="application/octet-stream")
    scope = {"type": "http", "method": "GET", "asgi": {"spec_version": "2.4"}, "headers": []}
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(response(scope, None, send))
    assert cache.pending[path][0] == 30


def test_transfer_reused_during_reclaim_keeps_new_deadline(tmp_path, monkeypatch):
    from types import SimpleNamespace

    path = tmp_path / "audio.mp3"
    path.write_bytes(bytes(65536))
    cache = file_cache.TransferCache()
    clock = 0
    monkeypatch.setattr(file_cache, "time", SimpleNamespace(monotonic=lambda: clock))
    cache.finished(path, path.lstat())
    clock = 15
    fstat = os.fstat

    def concurrent_get(fd):
        info = fstat(fd)
        if os.path.samestat(info, path.lstat()):
            cache.started(path)
            cache.finished(path, info)
        return info

    advised = []
    monkeypatch.setattr(os, "posix_fadvise", lambda *args: advised.append(args))
    monkeypatch.setattr(os, "fstat", concurrent_get)
    cache.reclaim()
    assert not advised
    assert cache.pending[path][0] == 30


def test_range_replay_after_transfer_reclaim(tmp_path, monkeypatch):
    import hashlib
    import wave
    from threading import Event
    from types import SimpleNamespace

    from fastapi.testclient import TestClient
    from . import app as backend
    from .settings import Settings

    music = tmp_path / "library"
    music.mkdir()
    song = music / "sample.wav"
    with wave.open(str(song), "wb") as audio:
        audio.setparams((1, 2, 8000, 0, "NONE", "not compressed"))
        audio.writeframes(bytes(range(256)) * 12288)
    os.utime(song, (time.time() - 10,) * 2)
    original = song.read_bytes()
    cache = file_cache.TransferCache()
    monkeypatch.setattr(cache, "CHECK_INTERVAL", 0.02)
    monkeypatch.setattr(backend, "TransferCache", lambda: cache)
    monkeypatch.setenv("SQMUSIC_TOKEN", "")
    clock = 0
    monkeypatch.setattr(file_cache, "time", SimpleNamespace(monotonic=lambda: clock))
    advised = []
    reclaimed = Event()

    def record(fd, offset, size, advice):
        advised.append((offset, size, advice))
        reclaimed.set()

    monkeypatch.setattr(os, "posix_fadvise", record)
    origin = "http://mymusic.test"
    settings = Settings(music, tmp_path / "data", origin, True, "http://127.0.0.1:18225")
    with TestClient(backend.create_app(settings), base_url=origin) as client:
        client.post("/api/v1/auth/login", json={"username": "admin"}, headers={"Origin": origin}).raise_for_status()
        track = client.get("/api/v1/library").json()["tracks"][0]
        url = f"/api/v1/tracks/{track['id']}/audio"
        # Only the initial tag read warmed this file. Neither HEAD nor 416 should renew it.
        assert cache.pending[song][0] == 15
        clock = 1
        assert client.head(url).status_code == 200
        assert client.get(url, headers={"Range": "bytes=8000000-"}).status_code == 416
        assert cache.pending[song][0] == 15
        reply = client.get(url, headers={"Range": "bytes=1200000-1204095"})
        assert reply.status_code == 206 and reply.content == original[1200000:1204096]
        assert list(cache.pending) == [song]
        assert cache.pending[song][0] == 16
        clock = 16
        assert reclaimed.wait(timeout=2)
        assert advised == [(0, 0, os.POSIX_FADV_DONTNEED)]
        download = client.get(url + "?download=true").raise_for_status()
        assert hashlib.sha256(download.content).digest() == hashlib.sha256(original).digest()


def test_metadata_only_reads_expire_without_rescanning_unchanged_audio(tmp_path, monkeypatch):
    import wave
    from types import SimpleNamespace

    from .database import Database
    from .library import Library

    music = tmp_path / "music"
    music.mkdir()
    song = music / "example.wav"
    with wave.open(str(song), "wb") as audio:
        audio.setparams((1, 2, 8000, 0, "NONE", "not compressed"))
        audio.writeframes(bytes(100_000))
    os.utime(song, (time.time() - 10,) * 2)
    cover = song.with_suffix(".png")
    image = b"\x89PNG\r\n\x1a\n" + bytes(65536)
    cover.write_bytes(image)
    clock = 0
    cache = file_cache.TransferCache()
    database = Database(tmp_path / "data")
    database.initialize()
    library = Library(music, database, cache)
    monkeypatch.setattr(file_cache, "time", SimpleNamespace(monotonic=lambda: clock))
    advised = []
    monkeypatch.setattr(os, "posix_fadvise", lambda fd, *_: advised.append(os.readlink(f"/proc/self/fd/{fd}")))
    library.scan()
    assert list(cache.pending) == [song]
    clock = 4
    assert library.artwork(song) == image
    clock = 15
    cache.reclaim()
    assert not advised
    clock = 19
    cache.reclaim()
    assert advised == [str(song), str(cover)]
    library.scan()
    assert not cache.pending
