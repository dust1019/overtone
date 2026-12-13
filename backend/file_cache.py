import asyncio
import logging
import os
import stat
import time
from collections import OrderedDict
from fnmatch import fnmatchcase
from itertools import chain
from pathlib import Path
from threading import Lock

logger = logging.getLogger(__name__)
INITIAL_DELAY = 30
RECLAIM_INTERVAL = 60 * 60
MINIMUM_AGE = 30
SAMPLE_INTERVAL = 30
GROWTH_THRESHOLD = 96 * 1024 * 1024
MINIMUM_FILE_SIZE = 64 * 1024

# Each pattern component matches one name. Only a terminal ** permits a subtree.
_BUILD_PATHS = (
    "wine-prefix/drive_c",
    "web-verified",
    *(f"{base}/frontend/{artifact}" for base in ("android/app", "app")
      for artifact in ("android/app/build", "node_modules", "dist")),
)
_RULES = tuple(pattern.split("/") for pattern in (
    "releases/versions/*/mymusic.apk",
    "releases/windows/versions/*/overtone-setup.exe",
    "releases/candidates/*.apk",
    "releases/candidates/*.exe",
    "cache/toolchains/*.zip",
    "cache/toolchains/*.tar.*",
    "cache/overtone-windows-validation/wine-tools/**",
    # Each Wine validation prefix contains its own installed runtime and installers.
    "cache/overtone-windows-validation/*/*/drive_c/**",
    "cache/mymusic-browsers/**",
    "cache/mymusic-browser-libs/**",
    "cache/mymusic-gradle/caches/**",
    "cache/mymusic-gradle/wrapper/**",
    "cache/toolchains/jdk/lib/**",
    "cache/toolchains/node/bin/**",
    "cache/toolchains/android-sdk/build-tools/**",
    "cache/toolchains/android-sdk/platforms/*/android.jar",
    *(f"cache/{prefix}-*/android-stage/frontend/{artifact}/**"
      for prefix in ("mymusic", "overtone") for artifact in ("android/app/build", "dist")),
    *(f"ops/{prefix}-*/{path}/**" for prefix in ("overtone", "mymusic") for path in _BUILD_PATHS),
))


def _mapped_files():
    # Executables and libraries often stay mapped after the loader closes the fd.
    for maps in Path("/proc").glob("[0-9]*/maps"):
        try:
            with maps.open("rb") as lines:
                for line in lines:
                    _, _, _, device, inode, *_ = line.split(maxsplit=5)
                    if inode != b"0":
                        major, minor = device.split(b":")
                        yield os.makedev(int(major, 16), int(minor, 16)), int(inode)
        except (OSError, ValueError):
            continue


def _protected_files(data_root=None):
    # /data can use noatime. Snapshot open descriptors as well as published targets.
    published = () if data_root is None else (data_root / "releases/mymusic.apk", data_root / "releases/windows/overtone-setup.exe")
    protected = set()
    for path in chain(published, Path("/proc").glob("[0-9]*/fd/*")):
        try:
            info = path.stat()
        except OSError:
            continue
        if stat.S_ISREG(info.st_mode):
            protected.add((info.st_dev, info.st_ino))
    if data_root is not None:
        protected.update(_mapped_files())
    return protected


class TransferCache:
    """Remember only files read by this instance, never walk the music library."""

    IDLE_SECONDS = 15
    CHECK_INTERVAL = 5
    # A tag scan or cover grid can finish many reads within a single idle period.
    MAX_PENDING = 4096

    def __init__(self):
        self.pending = OrderedDict()
        self.lock = Lock()

    def started(self, path: Path):
        with self.lock:
            self.pending.pop(path, None)

    def finished(self, path: Path, info: os.stat_result):
        if not hasattr(os, "posix_fadvise"):
            return
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size < MINIMUM_FILE_SIZE:
            return
        with self.lock:
            self.pending[path] = (time.monotonic() + self.IDLE_SECONDS, info)
            self.pending.move_to_end(path)
            if len(self.pending) > self.MAX_PENDING:
                self.pending.popitem(last=False)

    async def run(self, stop: asyncio.Event):
        # Downloads and index scans can block independently of completed transfers.
        while not stop.is_set():
            try:
                await asyncio.wait_for(stop.wait(), timeout=self.CHECK_INTERVAL)
                return
            except TimeoutError:
                pass
            with self.lock:
                if not self.pending:
                    continue
            try:
                await asyncio.to_thread(self.reclaim)
            except OSError:
                logger.warning("Transfer cache maintenance temporarily unavailable")

    def reclaim(self):
        now = time.monotonic()
        with self.lock:
            due = [(path, entry) for path, entry in self.pending.items() if entry[0] <= now]
        if not due:
            return
        busy = _protected_files()
        for path, entry in due:
            _, saved = entry
            if (saved.st_dev, saved.st_ino) in busy:
                # Retry an overlapping transfer or another reader on the next tick.
                continue
            try:
                if path.resolve(strict=True) != path:
                    continue
                fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
                try:
                    current = os.fstat(fd)
                    # Opening a NAS file can take long enough for another GET to start.
                    with self.lock:
                        if self.pending.get(path) is not entry:
                            continue
                    if (os.path.samestat(saved, current) and current.st_nlink == 1
                            and current.st_size == saved.st_size and current.st_mtime_ns == saved.st_mtime_ns
                            and current.st_ctime_ns == saved.st_ctime_ns):
                        os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED)
                finally:
                    os.close(fd)
            except (OSError, RuntimeError):
                continue
            finally:
                with self.lock:
                    if self.pending.get(path) is entry:
                        del self.pending[path]


def _candidates(directory, rules, device, depth=0):
    if depth > 64:
        return
    subtree = rules[0][0] == "**"
    with os.scandir(directory) as entries:
        for entry in entries:
            try:
                if entry.is_dir(follow_symlinks=False):
                    children = rules if subtree else [
                        tail for head, *tail in rules if tail and fnmatchcase(entry.name, head)
                    ]
                    if not children:
                        continue
                    child = os.open(entry.name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)
                    try:
                        if os.fstat(child).st_dev == device:
                            yield from _candidates(child, children, device, depth + 1)
                    finally:
                        os.close(child)
                elif subtree or any(len(rule) == 1 and fnmatchcase(entry.name, rule[0]) for rule in rules):
                    yield directory, entry
            except OSError:
                continue


def _idle(info, cutoff):
    return (stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size >= MINIMUM_FILE_SIZE
            and max(info.st_atime, info.st_mtime) <= cutoff)


def reclaim_old_file_cache(data_root: Path) -> int:
    """Ask Linux to reclaim clean pages from idle installers and build artifacts."""
    if not hasattr(os, "posix_fadvise"):
        return 0

    protected = _protected_files(data_root)
    cutoff = time.time() - MINIMUM_AGE
    advised = 0
    try:
        root = os.open(data_root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError:
        return 0
    try:
        device = os.fstat(root).st_dev
        for directory, entry in _candidates(root, _RULES, device):
            try:
                info = entry.stat(follow_symlinks=False)
                identity = (info.st_dev, info.st_ino)
                if info.st_dev != device or identity in protected or not _idle(info, cutoff):
                    continue
                fd = os.open(entry.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
                try:
                    opened = os.fstat(fd)
                    if (opened.st_dev, opened.st_ino) != identity or not _idle(opened, cutoff):
                        continue
                    os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED)
                    advised += 1
                finally:
                    os.close(fd)
            except OSError:
                continue
    finally:
        os.close(root)
    return advised


def _file_bytes():
    """Use the container's file cache as a scheduling hint, never a reclaim target."""
    try:
        with open("/sys/fs/cgroup/memory.stat", "rb") as stats:
            for line in stats:
                if line.startswith(b"file "):
                    return int(line.split()[1])
    except (OSError, ValueError):
        pass
    return None


async def reclaim_file_cache_periodically(data_root: Path, stop: asyncio.Event):
    delay = INITIAL_DELAY
    next_sweep = 0
    baseline = previous = None
    while not stop.is_set():
        try:
            await asyncio.wait_for(stop.wait(), timeout=delay)
            return
        except TimeoutError:
            pass
        # Avoid walking build trees on every tick. After a large cache increase,
        # let the build settle for one sample before checking the allowlist.
        if time.monotonic() < next_sweep and baseline is not None:
            current = _file_bytes()
            if current is None:
                delay = max(0, next_sweep - time.monotonic())
                continue
            baseline = min(baseline, current)
            settled = current <= previous + 8 * 1024 * 1024
            previous = current
            if current - baseline < GROWTH_THRESHOLD or not settled:
                continue
        try:
            advised = await asyncio.to_thread(reclaim_old_file_cache, data_root)
        except OSError:
            logger.warning("Archived file cache maintenance could not read the cache directories")
        else:
            logger.info("Requested file cache reclaim for %d archived files", advised)
        baseline = previous = _file_bytes()
        next_sweep = time.monotonic() + RECLAIM_INTERVAL
        delay = SAMPLE_INTERVAL if baseline is not None else RECLAIM_INTERVAL
