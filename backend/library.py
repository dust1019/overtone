import base64
import hashlib
import json
import os
import re
import sqlite3
import time
import unicodedata
from collections import defaultdict
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from stat import S_ISREG
from threading import Lock
from uuid import uuid4

from mutagen import File
from mutagen.flac import Picture

from .database import Database, now_iso
from .file_cache import TransferCache

MEDIA_TYPES = {
    "mp3": "audio/mpeg", "flac": "audio/flac", "m4a": "audio/mp4", "mp4": "audio/mp4",
    "aac": "audio/aac", "ogg": "audio/ogg", "oga": "audio/ogg", "opus": "audio/ogg",
    "wav": "audio/wav", "aif": "audio/aiff", "aiff": "audio/aiff", "ape": "audio/ape",
}
TAG_VERSION = 2
EMPTY_EDITION = ("", "", None, None, None)
COVER_EXTENSIONS = (".jpg", ".jpeg", ".png", ".webp")
ALBUM_COVER_STEMS = ("cover", "folder", "front", "album")
FILENAME_PUNCTUATION = str.maketrans('<>:"/\\|?*', '＜＞：＂／＼｜？＊')
TIME_TAG = re.compile(r"\[(\d+):(\d{1,2})(?:[.:](\d{1,3}))?\]")
WORD_TIME_TAG = re.compile(r"<(\d+):(\d{1,2})(?:[.:](\d{1,3}))?>")
LRC_OFFSET = re.compile(r"\[offset:([+-]?\d+)\]", re.IGNORECASE)
LRC_METADATA = re.compile(r"^\[[a-z]+:", re.IGNORECASE)
ID3_FIELDS = {"title": "TIT2", "artist": "TPE1", "album": "TALB", "albumartist": "TPE2",
              "originaldate": "TDOR", "date": "TDRC", "discnumber": "TPOS", "tracknumber": "TRCK"}
SCREEN_MEDIA = r"(?:电视剧|电视连续剧|网络剧|网剧|短剧|日剧|韩剧|戏剧|有声剧|网络大电影|动画电影|微电影|电影|(?:TV\s*)?动画(?:片)?|动漫|综艺(?:节目)?|(?:电视)?节目)"
SCREEN_CREDIT = rf"(?:{SCREEN_MEDIA}\s*)?《[^《》\r\n]+》\s*(?:{SCREEN_MEDIA}\s*)?(?:主题曲|片头曲|片尾曲|插曲|推广曲|宣传曲|预告曲)"
SCREEN_CREDIT_SUFFIX = re.compile(
    rf"(?:\s*[-‐‑–—|｜:：]\s*|\s+|(?=[（(]))"
    rf"(?:{SCREEN_CREDIT}|（\s*{SCREEN_CREDIT}\s*）|\(\s*{SCREEN_CREDIT}\s*\))"
    rf"(?:\s*[-‐‑–—|｜/：:]?\s*{SCREEN_CREDIT})*\s*$",
    re.IGNORECASE,
)


def normalized(value: str) -> str:
    return " ".join(unicodedata.normalize("NFKC", value).casefold().split())


def identity(value: str) -> str:
    return "".join(character for character in normalized(value) if character.isalnum())


def without_screen_credits(title: str) -> str:
    return SCREEN_CREDIT_SUFFIX.sub("", title).strip() or title


def track_title_key(value: str) -> str:
    title = without_screen_credits(value)
    return identity(title) or normalized(title)


def renamed_stem(stem, title, original_title, edited_title, artist):
    name = re.sub(r"[\x00-\x1f\x7f]", " ", title.translate(FILENAME_PUNCTUATION)).strip(" .")
    if not name:
        raise ValueError("请输入可用的歌曲名称")
    parts = stem.split(" - ")
    if len(parts) == 2 and artist:
        titles = {normalized(value) for value in (original_title, edited_title) if value}
        left, right = map(normalized, parts)
        if left in titles and right == normalized(artist):
            return f"{name} - {parts[1]}"
        if right in titles and left == normalized(artist):
            return f"{parts[0]} - {name}"
    return name


def artist_names(value: str):
    return list(dict.fromkeys(part.strip() for part in re.split(
        r"[、，；;]|,\s+|\s+(?:/|feat\.?|ft\.?)\s+", value or "", flags=re.IGNORECASE
    ) if part.strip()))


def artist_identity(value: str) -> str:
    return "&".join(sorted(filter(None, map(identity, artist_names(value)))))


def lossless_codec(audio_info, suffix):
    codec = str(getattr(audio_info, "codec", "")).casefold()
    fmt = suffix.lower().lstrip(".")
    if codec == "alac" or type(audio_info).__module__ in {"mutagen.flac", "mutagen.monkeysaudio", "mutagen.oggflac"}:
        return 1
    if fmt in {"mp3", "aac", "opus"} or codec.startswith("mp4a") or codec in {"ac-3", "ec-3"}:
        return 0
    if fmt == "wav":
        code = getattr(audio_info, "audio_format", None)
        return int(code in {1, 3}) if code is not None else None
    if fmt in {"aif", "aiff"} and getattr(audio_info, "bits_per_sample", 0):
        return 1
    return None


def first(tag, keys):
    for key in keys:
        value = tag.get(key)
        if value:
            return value
        frame = tag.get(ID3_FIELDS[key]) if key in ID3_FIELDS else None
        if frame is not None and getattr(frame, "text", None):
            return frame.text
    return []


def read_tags(path):
    audio = File(path, easy=True)
    if audio is None:
        return None
    tags = audio.tags or {}
    title = str(first(tags, ("title",))[0]).strip() if first(tags, ("title",)) else ""
    artist = "、".join(str(value).strip() for value in first(tags, ("artist",)) if str(value).strip())
    album = str(first(tags, ("album",))[0]).strip() if first(tags, ("album",)) else ""
    album_artist = "、".join(str(value).strip() for value in first(tags, ("albumartist", "album artist", "album_artist")) if str(value).strip())
    stem = path.stem
    if stem.count(" - ") == 1:
        left, right = (value.strip() for value in stem.split(" - ", 1))
        if left and right:
            if not artist and title and normalized(title) == normalized(right):
                artist = left
            elif not title and artist and normalized(artist) == normalized(left):
                title = right
            else:
                if not artist and (not title or normalized(title) == normalized(left)):
                    artist = right
                if not title and (not artist or normalized(artist) == normalized(right)):
                    title = left
    def number_tag(key):
        values = first(tags, (key,))
        match = re.match(r"^([1-9][0-9]*)", str(values[0]).lstrip("0")) if values else None
        return int(match[1]) if match and len(match[1]) <= 6 else None
    dates = first(tags, ("originaldate", "date", "year"))
    release = re.match(r"^[12][0-9]{3}(?:-[0-9]{2}(?:-[0-9]{2})?)?", str(dates[0])) if dates else None
    audio_info = audio.info
    duration_ms = round(getattr(audio_info, "length", 0) * 1000)
    bitrate = getattr(audio_info, "bitrate", None)
    return (title or stem, artist, album, duration_ms, round(bitrate / 1000) if bitrate else None,
            album_artist, release[0] if release else "", number_tag("discnumber"), number_tag("tracknumber"),
            lossless_codec(audio_info, path.suffix))


def artwork_type(data: bytes) -> str | None:
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"RIFF") and data[8:12] == b"WEBP":
        return "image/webp"
    return None


def track_payload(row):
    track_id = row["id"]
    base = f"/api/v1/tracks/{track_id}"
    revision = f'{row["mtime_ns"]:x}-{row["size"]:x}'
    values = {field: row[field] for field in ("title", "artist", "album")}
    for field in values:
        if f"edited_{field}" in row.keys() and row[f"edited_{field}"] is not None:
            values[field] = row[f"edited_{field}"]
    edits = row["edited_revision"] if "edited_revision" in row.keys() else None
    artist_refs = json.loads(row["artist_refs"] or "[]") if "artist_refs" in row.keys() else []
    return {
        "id": track_id, **values, "artists": artist_refs, "nas": True,
        "albumArtist": (row["edited_album_artist"] if row["edited_album_artist"] is not None else row["album_artist"])
                       if "edited_album_artist" in row.keys() else "",
        "lossless": bool(row["lossless"]) if "lossless" in row.keys() and row["lossless"] is not None else None,
        "albumRef": {"id": row["album_ref"], "name": row["album_ref_name"]} if "album_ref" in row.keys() and row["album_ref"] else None,
        "releaseYear": row["release_date"][:4] or None if "release_date" in row.keys() else None,
        "discNumber": row["disc_number"] if "disc_number" in row.keys() else None,
        "trackNumber": row["track_number"] if "track_number" in row.keys() else None,
        "durationMs": row["duration_ms"], "artUrl": f"{base}/art?revision={revision}" + (f"&v={edits}" if edits else ""),
        "audioUrl": f"{base}/audio?revision={revision}", "lyricsUrl": f"{base}/lyrics" + (f"?v={edits}" if edits else ""),
        "favorite": bool(row["favorite"]), "mediaRevision": revision, "size": row["size"],
        "format": row["format"], "bitrate": row["bitrate"], "addedAt": row["added_at"],
        "playCount": row["play_count"] if "play_count" in row.keys() else 0,
        "playedAt": row["last_played"] if "last_played" in row.keys() else None,
    }


def _lrc_time_ms(tag):
    minutes, seconds, fraction = tag.groups()
    return (int(minutes) * 60 + int(seconds)) * 1000 + int((fraction or "0").ljust(3, "0"))


def _lrc_words(text, line_start):
    marks = list(WORD_TIME_TAG.finditer(text))
    if not marks:
        return text, []
    clean = WORD_TIME_TAG.sub("", text).strip()
    starts = [_lrc_time_ms(mark) for mark in marks]
    if starts != sorted(starts) or starts[0] < line_start:
        return clean, []
    # A tag marks the beginning of the following fragment. A trailing tag
    # has no text of its own, and so must not become a displayed fragment.
    pieces = [(line_start, text[:marks[0].start()])]
    for index, mark in enumerate(marks):
        end = marks[index + 1].start() if index + 1 < len(marks) else len(text)
        pieces.append((starts[index], text[mark.end():end]))
    words = [
        {"timeMs": start, "text": fragment}
        for start, fragment in pieces if fragment
    ]
    if not words:
        return clean, []
    words[0]["text"] = words[0]["text"].lstrip()
    words[-1]["text"] = words[-1]["text"].rstrip()
    words = [word for word in words if word["text"]]
    return clean, words if len(words) > 1 or (words and words[0]["timeMs"] > line_start) else []


def parse_lyrics(lyrics):
    offset_match = LRC_OFFSET.search(lyrics)
    offset = int(offset_match[1]) if offset_match else 0
    timed = []
    plain = []
    for line in lyrics.splitlines():
        matches = list(TIME_TAG.finditer(line))
        if matches:
            source_start = _lrc_time_ms(matches[0])
            text, words = _lrc_words(TIME_TAG.sub("", line).strip(), source_start)
            if text:
                for match in matches:
                    stamp = _lrc_time_ms(match)
                    item = {"timeMs": max(0, stamp + offset), "text": text}
                    if words:
                        item["words"] = [
                            {"timeMs": max(0, word["timeMs"] + stamp - source_start + offset),
                             "text": word["text"]}
                            for word in words
                        ]
                    timed.append(item)
        elif line.strip() and not LRC_METADATA.match(line):
            plain.append({"timeMs": 0, "text": line.strip(), "timed": False})
    return sorted(timed, key=lambda line: line["timeMs"]) if timed else plain


class Library:
    def __init__(self, root: Path, database: Database, transfers: TransferCache | None = None):
        self.root = root.resolve()
        self.database = database
        self.transfers = transfers
        self.scan_lock = Lock()

    def read_metadata(self, path: Path, reader=File, info=None):
        # Browsing covers can read many audio headers without ever streaming a song.
        info = info or path.lstat()
        if not S_ISREG(info.st_mode):
            raise OSError("Expected a regular media file")
        if self.transfers is None:
            return reader(path)
        self.transfers.started(path)
        try:
            return reader(path)
        finally:
            self.transfers.finished(path, info)

    def file_under_root(self, path):
        try:
            resolved = path.resolve(strict=True)
            if resolved.is_relative_to(self.root) and resolved == path and resolved.is_file():
                return resolved
        except OSError:
            pass
        return None

    def media_path(self, track_id: str):
        with self.database.connect() as connection:
            row = connection.execute(
                "SELECT * FROM tracks WHERE available = 1 AND id = ?", (track_id,)
            ).fetchone()
        if not row:
            return None, None
        return self.file_under_root(self.root / row["path"]), row

    @contextmanager
    def rename_track(self, connection, path, record, title):
        edit = connection.execute("SELECT title FROM track_edits WHERE id=?", (record["id"],)).fetchone()
        stem = renamed_stem(path.stem, title, record["title"], edit["title"] if edit else None, record["artist"])
        target = path.with_name(stem + path.suffix)
        if path == target:
            yield
            return

        relative = target.relative_to(self.root).as_posix()
        if connection.execute("SELECT 1 FROM tracks WHERE path=?", (relative,)).fetchone():
            raise FileExistsError(target)

        sidecar_extensions = (".lrc",) if path.stem in ALBUM_COVER_STEMS else (".lrc", *COVER_EXTENSIONS)
        sidecars = [
            (source, path.with_name(stem + extension))
            for extension in sidecar_extensions
            if (source := self.file_under_root(path.with_name(path.stem + extension)))
        ]
        # Different formats of the same song can use the same sidecars.
        shared = bool(sidecars) and any(
            sibling != path and sibling.stem == path.stem and sibling.suffix[1:].lower() in MEDIA_TYPES
            and self.file_under_root(sibling)
            for sibling in path.parent.iterdir()
        )
        files = [(path, target, True)]
        files.extend((source, destination, not shared) for source, destination in sidecars)
        linked = []
        removed = []
        try:
            for source, destination, _ in files:
                # A concurrently created destination must never be overwritten.
                os.link(source, destination, follow_symlinks=False)
                linked.append(destination)
            for source, destination, move in files:
                if move:
                    source.unlink()
                    removed.append((source, destination))
            connection.execute("UPDATE tracks SET path=? WHERE id=?", (relative, record["id"]))
            yield
        except BaseException:
            for source, destination in reversed(removed):
                os.link(destination, source, follow_symlinks=False)
            for destination in reversed(linked):
                destination.unlink()
            raise

    def scan(self):
        if not self.root.is_dir() or not self.scan_lock.acquire(blocking=False):
            return
        try:
            self.scan_files()
        finally:
            self.scan_lock.release()

    def scan_files(self):
        with self.database.connect() as connection:
            initial = not connection.execute("SELECT id FROM library_index").fetchone()
            known = {
                row["path"]: row for row in
                connection.execute("SELECT id, path, size, mtime_ns, available, tag_version FROM tracks")
            }
        track_ids = {row["id"] for row in known.values()}
        found = set()
        changed = []
        restored = []
        walk_errors = []
        scanned_at = now_iso()
        stable_before = time.time_ns() - 2_000_000_000
        for directory, child_dirs, filenames in os.walk(self.root, onerror=walk_errors.append):
            child_dirs[:] = [name for name in child_dirs if not name.startswith(".")]
            for name in filenames:
                media_format = Path(name).suffix[1:].lower()
                if name.startswith(".") or media_format not in MEDIA_TYPES:
                    continue
                path = Path(directory) / name
                relative = path.relative_to(self.root).as_posix()
                if not self.file_under_root(path):
                    continue
                found.add(relative)
                try:
                    stat = path.stat()
                    previous = known.get(relative)
                    if previous and previous["tag_version"] == TAG_VERSION and (previous["size"], previous["mtime_ns"]) == (stat.st_size, stat.st_mtime_ns):
                        if not previous["available"]:
                            restored.append((previous["id"],))
                        continue
                    if not stat.st_size or stat.st_mtime_ns > stable_before:
                        continue
                    tags = self.read_metadata(path, read_tags, stat)
                    if tags is None:
                        continue
                    title, artist, album, duration_ms, bitrate, *edition = tags
                    latest = path.stat()
                    if (latest.st_size, latest.st_mtime_ns) != (stat.st_size, stat.st_mtime_ns):
                        continue
                except (OSError, ValueError, TypeError, OverflowError):
                    continue
                except Exception:
                    # Corrupt or unsupported tags must not stop the rest of a NAS scan.
                    continue
                disk_added = getattr(stat, "st_birthtime", stat.st_mtime)
                added_at = (
                    datetime.fromtimestamp(disk_added, UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
                    if initial else scanned_at
                )
                track_id = previous["id"] if previous else hashlib.sha256(os.fsencode(relative)).hexdigest()[:32]
                # A renamed track keeps its ID, even if a new file later uses its original path.
                if not previous and track_id in track_ids:
                    track_id = uuid4().hex
                track_ids.add(track_id)
                changed.append((
                    track_id, relative,
                    title, artist, album, normalized(f"{title} {artist} {album}"), duration_ms,
                    stat.st_size, stat.st_mtime_ns, media_format, bitrate, added_at, *(edition or EMPTY_EDITION), TAG_VERSION,
                ))
        with self.database.connect() as connection:
            connection.executemany(
                """INSERT INTO tracks
                (id, path, title, artist, album, searchable, duration_ms, size, mtime_ns, format, bitrate, added_at, album_artist, release_date, disc_number, track_number, lossless, tag_version)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(path) DO UPDATE SET
                title=excluded.title, artist=excluded.artist, album=excluded.album,
                searchable=excluded.searchable, duration_ms=excluded.duration_ms, size=excluded.size,
                mtime_ns=excluded.mtime_ns, format=excluded.format, bitrate=excluded.bitrate, album_artist=excluded.album_artist,
                release_date=excluded.release_date, disc_number=excluded.disc_number, track_number=excluded.track_number, lossless=excluded.lossless, tag_version=excluded.tag_version, available=1""",
                changed,
            )
            from .organization import link_tracks
            link_tracks(connection, (row[0] for row in changed))
            connection.executemany("UPDATE tracks SET available = 1 WHERE id = ?", restored)
            if not walk_errors:
                connection.executemany(
                    "UPDATE tracks SET available = 0 WHERE id = ?",
                    [(row["id"],) for path, row in known.items() if path not in found and row["available"]],
                )
                connection.execute("INSERT OR IGNORE INTO library_index VALUES (1)")

    def rescan_track(self, track_id, path):
        with self.scan_lock:
            tags = self.read_metadata(path, read_tags)
            if not tags:
                return
            title, artist, album, duration, bitrate, *edition = tags
            with self.database.connect() as connection:
                connection.execute(
                    "UPDATE tracks SET title=?, artist=?, album=?, searchable=?, duration_ms=?, bitrate=?, album_artist=?, release_date=?, disc_number=?, track_number=?, lossless=?, tag_version=? WHERE id=?",
                    (title, artist, album, normalized(f"{title} {artist} {album}"), duration, bitrate, *(edition or EMPTY_EDITION), TAG_VERSION, track_id),
                )
                from .organization import link_tracks
                link_tracks(connection, [track_id])

    def match(self, connection: sqlite3.Connection, source: str, online_id: str, track):
        return self.match_many(connection, source, {online_id: track}).get(online_id)

    def match_many(self, connection: sqlite3.Connection, source: str, tracks):
        if not tracks:
            return {}
        matched, legacy_links = {}, {}
        for link in connection.execute(
            """SELECT st.id, t.id AS track_id,
                      st.track_mtime_ns IS NULL AND st.track_size IS NULL AS legacy
            FROM source_tracks st JOIN tracks t ON t.id = st.track_id
            WHERE st.source = ? AND st.id IN (SELECT value FROM json_each(?)) AND t.available = 1
              AND ((st.track_mtime_ns=t.mtime_ns AND st.track_size=t.size)
                   OR (st.track_mtime_ns IS NULL AND st.track_size IS NULL))""",
            (source, json.dumps(list(tracks))),
        ):
            links = legacy_links if link["legacy"] else matched
            links[link["id"]] = link["track_id"]
        unresolved = {}
        for online_id, track in tracks.items():
            if online_id in matched:
                continue
            title, artist = track_title_key(track["title"]), artist_identity(track["artist"])
            if title and artist and artist != artist_identity('未知歌手'):
                unresolved[online_id] = title, artist, identity(track["album"]), track["durationMs"], track.get('releaseYear')
        if not unresolved:
            return matched
        requested_titles = {track[0] for track in unresolved.values()}
        connection.create_function("title_identity", 1, track_title_key, deterministic=True)
        candidates = defaultdict(list)
        for row in connection.execute(
            """SELECT t.id, COALESCE(e.artist,t.artist) AS artist, t.artist AS original_artist,
               COALESCE(e.album,t.album) AS album, t.album AS original_album, t.duration_ms, t.release_date,
               title_identity(COALESCE(e.title,t.title)) AS edited_title_key, title_identity(t.title) AS title_key,
               g.name AS album_name, COALESCE(g.release_date_override,g.release_date) AS album_date,
               (SELECT group_concat(a.name, '、') FROM track_artists r JOIN artists a ON a.id=r.artist_id
                WHERE r.track_id=t.id) AS credited_artist
               FROM tracks t LEFT JOIN track_edits e ON e.id=t.id
               LEFT JOIN track_albums rel ON rel.track_id=t.id LEFT JOIN albums g ON g.id=rel.album_id WHERE t.available=1 AND (
               title_identity(COALESCE(e.title,t.title)) IN (SELECT value FROM json_each(:titles)) OR
               title_identity(t.title) IN (SELECT value FROM json_each(:titles)))""", {"titles": json.dumps(sorted(requested_titles))},
        ):
            artists = {artist_identity(row[field] or "") for field in ("artist", "original_artist", "credited_artist")}
            albums = {identity(value) for value in (row["album"], row["original_album"], row["album_name"]) if value and value != "未知专辑"}
            year = (row['album_date'] or row['release_date'] or '')[:4]
            for title in {row["title_key"], row["edited_title_key"]} & requested_titles:
                candidates[title].append((row["id"], artists, albums, row["duration_ms"], year))
        for online_id, (title, artist, album, online_duration, online_year) in unresolved.items():
            matches = []
            legacy_match = None
            for track_id, artists, albums, local_duration, local_year in candidates[title]:
                if artist not in artists:
                    continue
                if local_year and online_year and local_year != online_year:
                    continue
                if local_duration and online_duration and abs(local_duration - online_duration) > 3000:
                    continue
                if album and albums and album not in albums:
                    # Older source links predate the file revision fields. Revalidate the
                    # same indexed file by title, credits and exact duration when tags differ.
                    if track_id == legacy_links.get(online_id) and local_duration and local_duration == online_duration:
                        legacy_match = track_id
                    continue
                if (album and album in albums) or (local_duration and online_duration):
                    matches.append(track_id)
            if len(matches) == 1:
                matched[online_id] = matches[0]
            elif not matches and legacy_match is not None:
                matched[online_id] = legacy_match
        return matched

    def artwork(self, path: Path, embedded_only=False):
        try:
            audio = self.read_metadata(path)
            if audio is not None:
                tags = audio.tags or {}
                pictures = getattr(audio, "pictures", ())
                if pictures:
                    picture = next((item for item in pictures if item.type == 3), pictures[0])
                    data = picture.data
                    if artwork_type(data):
                        return data
                apic = tags.getall("APIC") if hasattr(tags, "getall") else []
                if apic:
                    picture = next((item for item in apic if item.type == 3), apic[0])
                    if artwork_type(picture.data):
                        return picture.data
                for cover in tags.get("covr", []):
                    if artwork_type(cover):
                        return bytes(cover)
                for picture in tags.get("metadata_block_picture", []):
                    data = Picture(base64.b64decode(picture)).data
                    if artwork_type(data):
                        return data
        except Exception:
            pass
        if embedded_only:
            return None
        for base in (path.stem, *ALBUM_COVER_STEMS):
            for extension in COVER_EXTENSIONS:
                candidate = self.file_under_root(path.parent / f"{base}{extension}")
                if candidate:
                    try:
                        info = candidate.lstat()
                        if info.st_size <= 10 * 1024 * 1024:
                            data = self.read_metadata(candidate, Path.read_bytes, info)
                            if artwork_type(data):
                                return data
                    except OSError:
                        continue
        return None

    def lyrics(self, path: Path):
        sidecar = self.file_under_root(path.with_suffix(".lrc"))
        if sidecar:
            try:
                info = sidecar.lstat()
                if info.st_size <= 512 * 1024:
                    data = self.read_metadata(sidecar, Path.read_bytes, info)
                    encodings = ("utf-16", "utf-8-sig", "gb18030") if data.startswith(
                        (b"\xff\xfe", b"\xfe\xff")
                    ) else ("utf-8-sig", "gb18030")
                    for encoding in encodings:
                        try:
                            return parse_lyrics(data.decode(encoding))
                        except UnicodeDecodeError:
                            continue
            except OSError:
                pass
        try:
            audio = self.read_metadata(path)
            if audio is None:
                return []
            tags = audio.tags or {}
            if hasattr(tags, "getall"):
                synced = tags.getall("SYLT")
                if synced and synced[0].format == 2:
                    return sorted(
                        [{"text": text, "timeMs": stamp} for text, stamp in synced[0].text],
                        key=lambda line: line["timeMs"],
                    )
                unsynced = tags.getall("USLT")
                if unsynced:
                    return parse_lyrics(unsynced[0].text)
            lyrics = first(tags, ("lyrics", "unsyncedlyrics", "\xa9lyr"))
            if lyrics:
                return parse_lyrics(str(lyrics[0]))
        except Exception:
            pass
        return []
