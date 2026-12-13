import ipaddress
import json
import os
import socket
import time
import zlib
from collections import OrderedDict, defaultdict
from concurrent.futures import Future
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta, timezone
from threading import Lock
from urllib.parse import unquote, urlencode, urljoin, urlsplit

import httpx

from .catalog import TRACK
from .sqmusic_login import TokenRenewal
from .database import Database, now_iso
from .library import Library, identity, artist_identity, artist_names, track_payload, without_screen_credits
from .organization import MusicLibrary

ACTIVE = {"queued", "submitting", "waiting", "loading", "downloading", "supplement", "indexing"}
COMPLETE_TASK_STATES = {"success", "supplement_success"}
FAILED_TASK_STATES = {"error", "failed", "canceled", "cancelled"}
MISSING_TASK_THRESHOLD = 30
MAX_DOWNLOAD_AGE = 2 * 3600
DOWNLOAD_TIMEOUT = "下载超时，可重试"
DOWNLOAD_RETRY_PENDING = "本次下载未完成，SQMusic 正在等待自动重试"
TASK_CHECK_WINDOW = 600
SEARCH_ROUTES = {"songs": "searchSong", "artists": "searchArtist", "albums": "searchAlbum"}
PREVIEW_FORMATS = {
    "audio/mpeg": "mp3", "audio/aac": "aac", "audio/mp4": "m4a",
    "audio/flac": "flac", "audio/ogg": "ogg", "audio/wav": "wav",
    "audio/webm": "webm", "audio/aiff": "aiff",
}


@dataclass(frozen=True)
class PreviewMedia:
    url: str
    mime: str
    quality: str
    expires: float


def preview_mime(prefix, declared, quality):
    if prefix.startswith(b"fLaC"):
        return "audio/flac"
    if prefix.startswith(b"OggS"):
        return "audio/ogg"
    if prefix[:4] in {b"RIFF", b"RF64"} and prefix[8:12] == b"WAVE":
        return "audio/wav"
    if prefix[:4] == b"FORM" and prefix[8:12] in {b"AIFF", b"AIFC"}:
        return "audio/aiff"
    if prefix[4:8] == b"ftyp" and (
        declared == "audio/mp4" or b"M4A " in prefix[:64] or
        any(codec in quality.casefold() for codec in ("aac", "m4a"))
    ):
        return "audio/mp4"
    if prefix.startswith(b"\x1a\x45\xdf\xa3") and declared == "audio/webm":
        return "audio/webm"
    if len(prefix) >= 7 and prefix[0] == 0xff and prefix[1] & 0xf6 == 0xf0 and prefix[2] & 0x3c != 0x3c:
        return "audio/aac"
    if prefix.startswith(b"ID3") or (
        len(prefix) >= 4 and prefix[0] == 0xff and prefix[1] & 0xe0 == 0xe0 and
        prefix[1] & 0x06 and prefix[1] & 0x18 != 0x08 and prefix[2] >> 4 not in {0, 15} and
        prefix[2] & 0x0c != 0x0c
    ):
        return "audio/mpeg"
    raise SQMusicError("音乐源返回了无效的音频")


class SQMusicError(Exception):
    def __init__(self, message, status=502):
        super().__init__(message)
        self.status = status


def _prune_expired(entries):
    now = time.monotonic()
    # Access order does not imply expiry order, especially for negative lookups.
    for key in [key for key, (expires, _) in entries.items() if expires <= now]:
        del entries[key]


class LookupCache:
    """Cache provider metadata and share a single lookup among concurrent callers."""

    def __init__(self, capacity, lifetime, missing_lifetime=None, *, compact_json=False):
        self.compact_json = compact_json
        self.capacity = capacity
        self.lifetime = lifetime
        self.missing_lifetime = lifetime if missing_lifetime is None else missing_lifetime
        self.entries = OrderedDict()
        self.pending = {}
        self.lock = Lock()

    def prune(self):
        with self.lock:
            _prune_expired(self.entries)

    def get(self, key, fetch):
        with self.lock:
            entry = self.entries.get(key)
            if entry and entry[0] > time.monotonic():
                self.entries.move_to_end(key)
            else:
                entry = None
                pending = self.pending.get(key)
                leads_request = pending is None
                if leads_request:
                    pending = self.pending[key] = Future()
        # Only the large JSON responses use compression. Keep the codec outside
        # the lock and share the original response with simultaneous callers.
        if entry is not None:
            return json.loads(zlib.decompress(entry[1])) if self.compact_json else entry[1]
        if not leads_request:
            return pending.result()
        try:
            value = fetch()
            stored = value
            if self.compact_json:
                stored = zlib.compress(json.dumps(value, separators=(",", ":")).encode("ascii"), level=1)
        except BaseException as failure:
            pending.set_exception(failure)
            raise
        else:
            lifetime = self.lifetime if value is not None else self.missing_lifetime
            with self.lock:
                if self.compact_json and len(stored) > 128 * 1024:
                    self.entries.pop(key, None)
                else:
                    self.entries[key] = (time.monotonic() + lifetime, stored)
                    self.entries.move_to_end(key)
                    if len(self.entries) > self.capacity:
                        self.entries.popitem(last=False)
            pending.set_result(value)
            return value
        finally:
            with self.lock:
                self.pending.pop(key, None)


def number(value, default=0):
    try:
        return int(value) if value is not None else default
    except (TypeError, ValueError, OverflowError):
        return default


def sequence(value):
    return value if isinstance(value, list) else []


def artist(value):
    if isinstance(value, list):
        return "、".join(str(item) for item in value if item)
    return str(value or "")


def client_state(row):
    if not row:
        return "idle"
    if row["state"] in ACTIVE:
        return "downloading"
    if row["state"] == "retry":
        return "failed"
    return row["state"]


def download_date(value):
    return datetime.fromtimestamp(value, UTC).isoformat(timespec='seconds').replace('+00:00', 'Z')


def task_date(value):
    if not isinstance(value, str):
        return None
    try:
        stamp = datetime.fromisoformat(value)
        if stamp.tzinfo is None:
            stamp = stamp.replace(tzinfo=timezone(timedelta(hours=8)))
        return stamp.astimezone(UTC)
    except (ValueError, OverflowError):
        return None


def task_activity(task):
    return task_date(task.get("downloadUpdateTime")) or task_date(task.get("downloadTime"))


def upstream_task_error(task, now):
    state = task.get("downloadStatus")
    if not isinstance(state, str):
        return None
    if state == "retry":
        return DOWNLOAD_RETRY_PENDING
    if state in {"timeout", "timed_out"}:
        return DOWNLOAD_TIMEOUT
    if state in FAILED_TASK_STATES:
        return "SQMusic 下载失败，可重试"
    if state in ACTIVE:
        last_activity = task_activity(task)
        if last_activity and now - last_activity.timestamp() >= MAX_DOWNLOAD_AGE:
            return DOWNLOAD_TIMEOUT
    return None


def download_summary(row, details=False):
    data = {"id": row["id"], "source": row["source"], "status": client_state(row)}
    if row['state'] in {'indexing', 'retry'}:
        data['stage'] = row['state']
    if data["status"] == "downloaded" and not row["track_available"]:
        data['status'] = 'idle'
    if data['status'] != 'idle':
        data['queued'] = row['state'] in {'queued', 'waiting', 'submitting'}
    if row['track_id'] and row['track_available']:
        data["trackId"] = row["track_id"]
    if row["error"]:
        data["error"] = row["error"]
    if details:
        song = json.loads(row['song'])
        requested = row['requested'] if row['requested'] is not None else row['state'] != 'downloaded' or row['upstream_id'] is not None
        data.update(
            title=row['track_title'] or song.get('name'), artist=row['track_artist'] or artist(song.get('artistName')),
            stage=row['state'], requested=bool(requested), transferConfirmed=bool(row['transfer_confirmed']),
        )
        if row['upstream_id'] is not None:
            data['upstreamId'] = row['upstream_id']
        if requested:
            data['submittedAt'] = download_date(row['submitted_at'])
        if row['updated_at'] is not None:
            data['updatedAt'] = download_date(row['updated_at'])
        if row['track_size'] is not None:
            data['sizeBytes'] = row['track_size']
            data['format'] = row['track_format']
    return data


class SQMusic:
    def __init__(self, settings, database: Database, library: Library):
        self.settings = settings
        self.database = database
        self.library = library
        self.base_url = settings.sqmusic_url.removesuffix("/api")
        self.renewal = TokenRenewal(settings)
        # Both clients use the same CA roots, but keep separate pools and cookies.
        tls = httpx.create_ssl_context(trust_env=False)
        self.client = httpx.Client(timeout=httpx.Timeout(12, connect=4), trust_env=False, verify=tls)
        self.media_client = httpx.Client(timeout=httpx.Timeout(30, connect=5), trust_env=False, verify=tls)
        self.preview_cache = OrderedDict()
        self.sources_cache = LookupCache(1, 300)
        self.song_search_cache = LookupCache(96, 60, compact_json=True)
        self.task_queue_cache = LookupCache(1, 10)
        self.task_retry_cache = LookupCache(64, 5)
        self.task_queue_revision = 0
        self.match_cache = LookupCache(512, 600, 60)
        self.entity_cache = LookupCache(128, 180, compact_json=True)
        self.search_art_cache = OrderedDict()
        self.entity_lock = Lock()
        self.preview_lock = Lock()
        self.reconcile_lock = Lock()

    def prune_caches(self):
        for cache in (self.sources_cache, self.song_search_cache, self.task_queue_cache,
                      self.task_retry_cache, self.match_cache, self.entity_cache):
            cache.prune()
        with self.entity_lock:
            _prune_expired(self.search_art_cache)

    def close(self):
        self.client.close()
        self.media_client.close()

    def call(self, method, path, **options):
        token = self.settings.secret("SQMUSIC_TOKEN", "sqmusic-token")
        if not token:
            token = self.renewal.refresh(rejected="")
        if not token:
            raise SQMusicError("音乐源尚未配置", 503)
        payload = self._request(method, path, token, options)
        if payload is None:
            replacement = self.renewal.refresh(rejected=token)
            if replacement and replacement != token:
                payload = self._request(method, path, replacement, options)
        if payload is None:
            raise SQMusicError("音乐源认证失效，请更新服务端配置", 503)
        if number(payload.get("code")) != 200:
            raise SQMusicError("音乐源未能完成操作")
        return payload.get("data")

    def _request(self, method, path, token, options):
        # Only explicit authentication rejections may be retried, never timeouts.
        try:
            response = self.client.request(
                method, f"{self.base_url}/api/{path}", headers={"sqmusic": token}, **options
            )
        except httpx.RequestError as error:
            raise SQMusicError("音乐源暂时无法连接", 503) from error
        if response.status_code in (401, 403):
            return None
        if response.status_code >= 400:
            raise SQMusicError("音乐源暂时无法处理请求")
        try:
            payload = response.json()
        except ValueError as error:
            raise SQMusicError("音乐源返回了无效响应") from error
        if not isinstance(payload, dict):
            raise SQMusicError("音乐源返回了无效响应")
        if payload.get("code") in (401, 403, "401", "403"):
            return None
        return payload

    def sources(self):
        return self.sources_cache.get("sources", self.fetch_sources)

    def fetch_sources(self):
        data = self.call("GET", "config/getOption")
        sources = [
            {"id": str(item["value"]), "name": str(item.get("label") or item["value"])}
            for item in sequence(data) if isinstance(item, dict) and item.get("value")
        ]
        return sorted(sources, key=lambda source: source["id"] != "kw")

    def track(self, source, song, include_art=False):
        song_id = str(song["id"])
        duration = max(0, number(song.get("duration")))
        # Kuwo album rows retain the upstream seconds in the raw song cache.
        if source == "kw" and song.get("fromAlbum"):
            duration *= 1000
        track = {
            "id": song_id, "source": source, "title": str(song.get("name") or "未知曲目"),
            "artist": artist(song.get("artistName")), "album": str(song.get("albumName") or ""),
            "durationMs": duration,
        }
        credits = sequence(song.get("artistName")) or [track["artist"]]
        ids = sequence(song.get("artistids")) or sequence(song.get("artistId"))
        track["artists"] = [{"id": str(ids[position]) if position < len(ids) and ids[position] else "", "name": str(label)}
                            for position, label in enumerate(credits) if label]
        if track["album"]:
            track["albumRef"] = {"id": str(song.get("albumid") or song.get("albumId") or ""), "name": track["album"]}
        year = str(song.get('releaseYear') or '')
        if len(year) == 4 and year.isdecimal():
            track['releaseYear'] = year
        if include_art and song.get("pic"):
            track["artUrl"] = "/api/v1/online/art?" + urlencode({"source": source, "id": song_id})
        return track

    def search(self, query, source, page, category="songs", page_size=30):
        payload_key = "tracks" if category == "songs" else "items"
        empty = {payload_key: [], "total": 0, "page": page}
        if not query:
            return empty
        sources = self.sources()
        if not source:
            source = sources[0]["id"] if sources else None
        if not source:
            return empty
        if not any(item["id"] == source for item in sources):
            raise SQMusicError("该音乐源当前不可用", 422)
        if category == "songs":
            records, total = self.song_search_page(query, source, page, page_size)
            items = self.store_tracks(source, records)
        else:
            result = self.fetch_search(query, source, category, page, page_size)
            items = self.search_entities(category, source, sequence(result.get("records")))
            total = max(0, number(result.get("searchTotal"), len(items)))
        return {payload_key: items, "total": total, "page": page}

    def fetch_search(self, query, source, category, index, size):
        result = self.call("GET", f"music/{SEARCH_ROUTES[category]}", params={
            "plugName": source, "keyword": query, "pageSize": size, "pageIndex": index,
        })
        if not isinstance(result, dict):
            raise SQMusicError("音乐源返回了无效的搜索结果")
        return result

    def song_search_page(self, query, source, page, size):
        def upstream(index):
            return self.song_search_cache.get(
                (source, query, size, index),
                lambda: self.fetch_search(query, source, "songs", index, size),
            )

        # Establish the provider's actual page width even on a direct jump to a later page.
        first = upstream(1)
        first_rows = sequence(first.get("records"))
        total = max(0, number(first.get("searchTotal"), len(first_rows)))
        if not first_rows:
            return [], total
        width = len(first_rows)
        start = (page - 1) * size
        end = min(start + size, total)
        records = []
        for block in range(start // width, (end + width - 1) // width):
            offset = block * width
            # TIDAL's searchSong interprets pageIndex as a one-based result offset.
            index = offset + 1 if source == "tidal" else block + 1
            rows = first_rows if block == 0 else sequence(upstream(index).get("records"))
            records.extend(rows[max(0, start - offset):min(width, end - offset)])
        return records, total

    def search_entities(self, kind, source, records):
        items = {}
        for row in records:
            if not isinstance(row, dict):
                continue
            album = kind == "albums"
            entity_id = str(row.get("albumid" if album else "artistid") or "").strip()
            name = str(row.get("albumName" if album else "artistName") or "").strip()
            if not entity_id or not name or entity_id in items:
                continue
            item = {"id": entity_id, "name": name}
            photo = row.get("pic")
            if isinstance(photo, str) and photo:
                key = kind, source, entity_id
                with self.entity_lock:
                    self.search_art_cache[key] = time.monotonic() + 900, photo
                    self.search_art_cache.move_to_end(key)
                    if len(self.search_art_cache) > 600:
                        self.search_art_cache.popitem(last=False)
                item["artUrl"] = self.entity_art_url(kind, source, entity_id)
            data = row.get("dataInfo")
            data = data if isinstance(data, dict) else {}
            track_count = next((value for value in (number(raw, -1) for raw in (
                row.get("total"), data.get("musiccnt" if album else "SONGNUM"),
                data.get("numberOfTracks" if album else "songCount"),
            )) if value >= 0), None)
            if track_count is not None:
                item["trackCount"] = track_count
            if album:
                owner = artist(row.get("artistName"))
                if owner:
                    item["artist"] = {"id": str(row.get("artistid") or ""), "name": owner}
                date = data.get("pub") or data.get("publishDate") or data.get("releaseDate")
                year = str(date or "")[:4]
                if len(year) == 4 and year.isdecimal():
                    item["year"] = year
            else:
                album_count = number(data.get("ALBUMNUM", data.get("albumCount")), -1)
                if album_count >= 0:
                    item["albumCount"] = album_count
            items[entity_id] = item
        return self.link_entities(kind, list(items.values()))

    def link_entities(self, kind, items):
        library = MusicLibrary(self.database)
        if kind == 'albums':
            def key(item):
                return item['name'], (item.get('artist') or {}).get('name', ''), item.get('year') or ''
            matches = library.match_albums(key(item) for item in items)
            for item in items:
                lookup = key(item)
                if lookup in matches:
                    item['localEntity'] = matches[lookup]
        else:
            for item in items:
                local = library.match('artists', item['name'])
                if local:
                    item['localEntity'] = {'id': local['id'], 'name': local['name']}
        return items

    def entity_picture(self, kind, source, entity_id):
        key = kind, source, entity_id
        with self.entity_lock:
            cached = self.search_art_cache.get(key)
            if cached and cached[0] > time.monotonic():
                self.search_art_cache.move_to_end(key)
                return cached[1]
        entity = self.entity(kind, source, entity_id)
        return entity.get("albumImg" if kind == "albums" else "musicArtistsPhoto")

    def store_tracks(self, source, songs):
        tracks = []
        rows = []
        for song in songs:
            if not isinstance(song, dict) or not song.get("id"):
                continue
            prepared = {**song, "plugName": source}
            track = self.track(source, prepared, include_art=True)
            tracks.append(track)
            rows.append((source, track["id"], json.dumps(prepared, ensure_ascii=False)))
        if not tracks:
            return tracks

        with self.database.connect() as connection:
            connection.executemany(
                """INSERT INTO online_tracks VALUES (?, ?, ?)
                    ON CONFLICT(source, id) DO UPDATE SET song=excluded.song
                    WHERE online_tracks.song <> excluded.song AND (
                        COALESCE(json_extract(excluded.song,'$.fromAlbum'),0)=0
                        OR COALESCE(json_extract(online_tracks.song,'$.fromAlbum'),0)=1)""", rows,
            )
            by_id = {track["id"]: track for track in tracks}
            statuses = {row["id"]: row for row in connection.execute(
                """SELECT id, state, track_id FROM downloads WHERE source = ? AND id IN
                (SELECT value FROM json_each(?))""", (source, json.dumps(list(by_id))),
            )}
            matches = self.library.match_many(connection, source, {
                song_id: track for song_id, track in by_id.items()
                if client_state(statuses.get(song_id)) != "downloading"
            })
            local_tracks = {}
            if matches:
                local_tracks = {row["id"]: row for row in connection.execute(
                    f"SELECT {TRACK} FROM tracks t WHERE t.id IN (SELECT value FROM json_each(?))",
                    (json.dumps(list(set(matches.values()))),),
                )}
            for track in tracks:
                song_id = track["id"]
                status = statuses.get(song_id)
                state = client_state(status)
                local_id = matches.get(song_id)
                local = local_tracks.get(local_id)
                if local is None:
                    track["downloadStatus"] = "idle" if state == "downloaded" else state
                    continue
                track.update(
                    downloadStatus="downloaded", localTrackId=local_id, localTrack=track_payload(local),
                    nas=True, format=local["format"], size=local["size"],
                    lossless=bool(local["lossless"]) if local["lossless"] is not None else None,
                )
                if state == "downloaded" and status["track_id"] != local_id:
                    self.save_downloaded(connection, source, song_id, local_id)
        return tracks

    def find_entity(self, kind, source, name, owner=""):
        key = kind, source, name.strip(), owner.strip()
        return self.match_cache.get(key, lambda: self.search_entity(*key))

    def search_entity(self, kind, source, name, owner):
        route = "searchArtist" if kind == "artists" else "searchAlbum"
        label = "artistName" if kind == "artists" else "albumName"
        result = self.call("GET", f"music/{route}", params={
            "plugName": source, "keyword": " ".join(filter(None, (name, owner))), "pageIndex": 1, "pageSize": 20,
        })
        if not isinstance(result, dict):
            raise SQMusicError("音乐源返回了无效的匹配结果")
        matches = {}
        for row in sequence(result.get("records")):
            if not isinstance(row, dict) or identity(str(row.get(label) or "")) != identity(name):
                continue
            if kind == "albums" and owner and artist_identity(artist(row.get("artistName"))) != artist_identity(owner):
                continue
            raw_id = row.get("artistid" if kind == "artists" else "albumid")
            if raw_id:
                matches[str(raw_id)] = row.get("pic")
        if len(matches) == 1:
            entity_id, picture = next(iter(matches.items()))
            return {"id": entity_id, "name": name, "picture": picture}
        return None

    def entity(self, kind, source, entity_id):
        return self.entity_cache.get((kind, source, entity_id), lambda: self.fetch_entity(kind, source, entity_id))

    def fetch_entity(self, kind, source, entity_id):
        route = "artistAlbumById" if kind == "artists" else "albumInfoById"
        result = self.call("GET", f"music/{route}", params={"plugName": source, "id": entity_id})
        name = "musicArtistsName" if kind == "artists" else "albumName"
        if not isinstance(result, dict) or not result.get(name):
            raise SQMusicError("该音源未提供此详情", 404)
        return result

    @staticmethod
    def entity_art_url(kind, source, entity_id):
        return "/api/v1/online/entity/art?" + urlencode({"kind": kind, "source": source, "id": entity_id})

    def album_summary(self, source, result):
        album_id = str(result.get("albumId") or "")
        return {
            "id": album_id, "name": result.get("albumName") or "未知专辑",
            "artist": {"id": str(result.get("albumArtistId") or ""), "name": result.get("albumArtist") or ""},
            "year": str(result.get("albumTime") or "")[:4] or None,
            "artUrl": self.entity_art_url("albums", source, album_id) if result.get("albumImg") and album_id else None,
        }

    def album_songs(self, result):
        songs = []
        for row in sequence(result.get("musics")):
            if not isinstance(row, dict):
                continue
            song_id = row.get("searchMusicId") or row.get("id")
            if not song_id or not row.get("musicName"):
                continue
            credits = row.get("musicArtists") or row.get("artists")
            if not isinstance(credits, (str, list)):
                credits = ""
            if isinstance(credits, list):
                credits = [item if isinstance(item, str) else item.get("artistName") or item.get("name")
                           for item in credits if isinstance(item, (str, dict))]
            raw_bits = row.get("bits")
            bits = raw_bits if isinstance(raw_bits, list) else raw_bits.split(",") if isinstance(raw_bits, str) else []
            songs.append({
                "id": str(song_id), "name": row["musicName"], "artistName": credits,
                "artistids": sequence(row.get("artistsIds")),
                "albumName": result.get("albumName"), "albumid": result.get("albumId"),
                "pic": row.get("musicImage") or result.get("albumImg"), "duration": row.get("musicDuration"),
                'releaseYear': str(result.get('albumTime') or '')[:4],
                "brTypes": [item.strip() for item in bits if isinstance(item, str) and "_" in item],
                "dataInfo": row.get("dataInfo"), "fromAlbum": True,
            })
        return songs

    def populate_song(self, source, song):
        if not song.get("fromAlbum"):
            return song
        try:
            result = self.call("GET", "music/searchSong", params={
                "plugName": source, "keyword": f'{song["name"]} {artist(song.get("artistName"))}',
                "pageSize": 15, "pageIndex": 1,
            })
        except SQMusicError:
            if song.get("brTypes"):
                return song
            raise
        if isinstance(result, dict):
            for row in sequence(result.get("records")):
                if isinstance(row, dict) and str(row.get("id")) == song["id"]:
                    enriched = {**row, "plugName": source}
                    with self.database.connect() as connection:
                        connection.execute("UPDATE online_tracks SET song=? WHERE source=? AND id=?",
                                           (json.dumps(enriched, ensure_ascii=False), source, song["id"]))
                    return enriched
        return song

    def online_detail(self, kind, source, entity_id):
        value = self.entity(kind, source, entity_id)
        if kind == "albums":
            summary = self.album_summary(source, value)
            tracks = self.store_tracks(source, self.album_songs(value))
            album = self.link_entities('albums', [summary])[0].get('localEntity')
            return {**summary, "tracks": tracks, "localAlbum": album,
                    "missingTrackCount": sum(not track.get("localTrackId") for track in tracks)}
        albums = [self.album_summary(source, item) for item in sequence(value.get("albums"))
                  if isinstance(item, dict) and item.get("albumId")]
        return {
            "id": entity_id, "name": value.get("musicArtistsName") or "未知歌手",
            "artUrl": self.entity_art_url(kind, source, entity_id) if value.get("musicArtistsPhoto") else None,
            "albums": self.link_entities('albums', albums),
        }

    def online_artist_tracks(self, source, entity_id, offset):
        value = self.entity("artists", source, entity_id)
        artist_name = identity(value.get('musicArtistsName') or '')
        albums = [item for item in sequence(value.get("albums")) if isinstance(item, dict) and item.get("albumId")]
        page = albums[offset:offset + 3]
        items = {}
        failed = 0
        resolved = 0
        for album in page:
            try:
                detail = album if album.get("musics") else self.entity("albums", source, str(album["albumId"]))
                resolved += 1
            except SQMusicError:
                failed += 1
                continue
            for song in self.album_songs(detail):
                credit_ids = {str(item) for item in song['artistids'] if item}
                if credit_ids and entity_id not in credit_ids:
                    continue
                if not credit_ids and (not artist_name or artist_name not in map(identity, artist_names(artist(song['artistName'])))):
                    continue
                items.setdefault(song["id"], song)
        return {"tracks": self.store_tracks(source, items.values()), "nextOffset": offset + len(page),
                "albumTotal": len(albums), "failedAlbums": failed, "resolvedAlbums": resolved}

    def song(self, source, song_id):
        with self.database.connect() as connection:
            row = connection.execute(
                "SELECT song FROM online_tracks WHERE source = ? AND id = ?", (source, song_id)
            ).fetchone()
        if not row:
            raise SQMusicError("请重新搜索这首歌曲", 404)
        return json.loads(row["song"])

    @staticmethod
    def preview_qualities(song):
        qualities = dict.fromkeys(item for item in sequence(song.get("brTypes")) if isinstance(item, str) and 0 < len(item) <= 200)
        formats = (("mp3",), ("aac", "m4a"), ("flac",), ("ogg", "opus", "wav"))
        return sorted(qualities, key=lambda quality: next(
            (index for index, codecs in enumerate(formats) if any(codec in quality.casefold() for codec in codecs)),
            len(formats),
        ))

    def preview_media(self, source, song_id, song, quality, deadline, refresh=False):
        key = source, song_id, quality
        with self.preview_lock:
            entry = self.preview_cache.get(key)
            if entry and not refresh and entry.expires > time.monotonic():
                self.preview_cache.move_to_end(key)
                return entry
        def remaining_time():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise SQMusicError("试听音质加载超时")
            return remaining

        data = self.call("POST", "music/getDownloadUrl", json={**song, "brType": quality}, timeout=remaining_time())
        if not isinstance(data, dict) or not data.get("url"):
            raise SQMusicError("这首歌曲暂时无法试听", 422)
        url = self.media_url(str(data["url"]), provider=True)
        remote = self.remote(url, byte_range="bytes=0-4095", provider=True, timeout=remaining_time())
        try:
            if remote.status_code in {400, 405, 416}:
                remote.close()
                remote = self.remote(url, provider=True, timeout=remaining_time())
            if remote.status_code not in {200, 206} or remote.headers.get("content-encoding", "identity") != "identity":
                status = remote.status_code
                raise SQMusicError("音乐源暂时无法播放这首歌曲", status if status in {401, 403, 404, 410} else 502)
            if remote.status_code == 206 and not remote.headers.get("content-range", "").startswith("bytes 0-"):
                raise SQMusicError("音乐源返回了无效的音频范围")
            prefix = next(remote.iter_raw(chunk_size=4096), b"")
            declared = remote.headers.get("content-type", "").split(";", 1)[0].strip().lower()
            mime = preview_mime(prefix, declared, quality)
        except httpx.RequestError as error:
            raise SQMusicError("音乐源暂时无法播放这首歌曲") from error
        finally:
            remote.close()
        entry = PreviewMedia(url, mime, quality, time.monotonic() + 120)
        with self.preview_lock:
            self.preview_cache[key] = entry
            self.preview_cache.move_to_end(key)
            while len(self.preview_cache) > 128:
                self.preview_cache.popitem(last=False)
        return entry

    def resolve_preview(self, source, song_id, quality=None, excluded=(), refresh=False):
        if quality is not None and not refresh:
            with self.preview_lock:
                entry = self.preview_cache.get((source, song_id, quality))
                if entry and entry.expires > time.monotonic():
                    return entry
        deadline = time.monotonic() + 7.5
        song = self.populate_song(source, self.song(source, song_id))
        qualities = self.preview_qualities(song)
        if quality is not None:
            if quality not in qualities:
                raise SQMusicError("这首歌曲没有可用的试听音质", 422)
            qualities = [quality]
        candidates = [candidate for candidate in qualities if candidate not in excluded]
        for index, candidate in enumerate(candidates):
            now = time.monotonic()
            if now >= deadline:
                break
            # Leave time for another quality when the first URL resolver is slow.
            candidate_deadline = now + (deadline - now) / min(2, len(candidates) - index)
            try:
                try:
                    return self.preview_media(source, song_id, song, candidate, candidate_deadline, refresh)
                except SQMusicError as error:
                    if error.status not in {401, 403, 404, 410} or refresh:
                        raise
                    return self.preview_media(source, song_id, song, candidate, candidate_deadline, refresh=True)
            except SQMusicError:
                if quality is not None:
                    raise
        raise SQMusicError("这首歌曲没有可用的试听音质", 422)

    def preview_info(self, source, song_id, quality=None):
        with self.preview_lock:
            entry = self.preview_cache.get((source, song_id, quality)) if quality is not None else next(
                (self.preview_cache[key] for key in reversed(self.preview_cache) if key[:2] == (source, song_id)), None,
            )
            return {"format": PREVIEW_FORMATS[entry.mime]} if entry else {}

    def preview(self, source, song_id, excluded=()):
        media = self.resolve_preview(source, song_id, excluded=excluded)
        query = urlencode({"source": source, "id": song_id})
        return {
            "audioUrl": f"/api/v1/online/audio?{query}&{urlencode({'quality': media.quality})}",
            "lyricsUrl": f"/api/v1/online/lyrics?{query}",
            "quality": media.quality,
        }

    def lyrics(self, source, song_id):
        song = self.song(source, song_id)
        if song.get("lyric"):
            return str(song["lyric"])
        data = self.call("POST", "music/getLyric", json={"id": song_id, "plugName": source})
        return data if isinstance(data, str) else ""

    def media_url(self, value, provider=False):
        if value.startswith("//"):
            value = "https:" + value
        if value.startswith("/api/proxy/") and provider:
            value = urljoin(self.base_url, value)
        try:
            value = str(httpx.URL(value))
            url = urlsplit(value)
            port = url.port
        except (ValueError, httpx.InvalidURL) as error:
            raise SQMusicError("音乐源提供的媒体地址不可用", 422) from error
        if url.scheme not in {"http", "https"} or not url.hostname or url.username is not None or url.password is not None:
            raise SQMusicError("音乐源提供的媒体地址不可用", 422)
        if provider:
            upstream = urlsplit(str(httpx.URL(self.base_url)))
            path = unquote(url.path)
            if (
                (url.scheme, url.netloc) == (upstream.scheme, upstream.netloc)
                and path.startswith("/api/proxy/")
                and "\\" not in path
                and not {".", ".."}.intersection(path.split("/"))
            ):
                return value
        try:
            addresses = socket.getaddrinfo(url.hostname, port, type=socket.SOCK_STREAM)
        except (OSError, ValueError) as error:
            raise SQMusicError("音乐源媒体地址不可用", 422) from error
        if not addresses or any(not ipaddress.ip_address(item[4][0]).is_global for item in addresses):
            raise SQMusicError("音乐源媒体地址不可用", 422)
        return value

    def remote(self, url, byte_range=None, provider=False, method="GET", timeout=None):
        headers = {"Accept-Encoding": "identity"}
        if byte_range:
            headers["Range"] = byte_range
        for _ in range(4):
            url = self.media_url(url, provider=provider)
            try:
                request = self.media_client.build_request(
                    method, url, headers=headers, **({"timeout": timeout} if timeout else {}),
                )
                if provider and request.url.host == "kw-er.kuwo.cn":
                    # Kuwo's media endpoint rejects HTTPX's default User-Agent.
                    request.headers.pop("user-agent", None)
                response = self.media_client.send(request, stream=True)
            except httpx.RequestError as error:
                raise SQMusicError("媒体暂时无法播放") from error
            if response.is_redirect:
                location = response.headers.get("location")
                response.close()
                if not location:
                    break
                url = urljoin(url, location)
                continue
            return response
        raise SQMusicError("音乐源媒体地址不可用")

    def ensure_download_safe(self):
        configuration = self.call("GET", "config/getConfigList")
        values = {
            item["configKey"]: str(item.get("configValue") or "")
            for item in sequence(configuration) if isinstance(item, dict) and "configKey" in item
        }
        if values.get("system.file.exist.not.download", "").casefold() != "true":
            raise SQMusicError("请在 SQMusic 中启用「文件存在时不下载」", 503)
        expected_path = os.getenv("SQMUSIC_EXPECTED_DOWNLOAD_PATH", "/music")
        if expected_path and values.get("system.download.path", "").rstrip("/") != expected_path.rstrip("/"):
            raise SQMusicError("SQMusic 下载目录与共享曲库配置不一致", 503)

    def find_local(self, connection, source, song_id, song):
        return self.library.match(connection, source, song_id, self.track(source, song))

    def save_downloaded(self, connection, source, song_id, track_id):
        connection.execute(
            """INSERT INTO source_tracks(source,id,track_id,track_mtime_ns,track_size)
            SELECT ?, ?, id, mtime_ns, size FROM tracks WHERE id=?
            ON CONFLICT(source,id) DO UPDATE SET track_id=excluded.track_id,
            track_mtime_ns=excluded.track_mtime_ns, track_size=excluded.track_size""", (source, song_id, track_id),
        )
        now = int(time.time())
        previous = connection.execute('SELECT state FROM downloads WHERE source=? AND id=?', (source, song_id)).fetchone()
        connection.execute(
            """INSERT INTO downloads(source,id,state,track_id,submitted_at,updated_at,requested,transfer_confirmed)
            VALUES (?, ?, 'downloaded', ?, ?, ?, 0, 0)
            ON CONFLICT(source,id) DO UPDATE SET state='downloaded', track_id=excluded.track_id, error=NULL,
            updated_at=CASE WHEN downloads.state <> 'downloaded' THEN excluded.updated_at ELSE downloads.updated_at END,
            transfer_confirmed=COALESCE(downloads.transfer_confirmed, downloads.state='indexing'),
            requested=COALESCE(downloads.requested, downloads.state <> 'downloaded' OR downloads.upstream_id IS NOT NULL)""",
            (source, song_id, track_id, now, now),
        )
        if previous and previous['state'] != 'downloaded':
            job = self.downloads(result_key=(source, song_id), connection=connection, details=True)['downloads'][0]
            if job['transferConfirmed']:
                self.record_download_history(connection, job, now)
        connection.execute('''INSERT OR IGNORE INTO favorites(user_id,track_id,favorited_at)
            SELECT user_id, ?, COALESCE(requested_at, ?) FROM pending_favorites WHERE source=? AND song_id=?''',
            (track_id, now_iso(), source, song_id))
        connection.execute('DELETE FROM pending_favorites WHERE source=? AND song_id=?', (source, song_id))

    def favorite_download(self, source, song_id, user_id):
        song = self.song(source, song_id)
        key = source, song_id
        with self.database.connect() as connection:
            connection.execute('BEGIN IMMEDIATE')
            connection.execute('''INSERT OR IGNORE INTO pending_favorites(user_id,source,song_id,requested_at)
                VALUES (?, ?, ?, ?)''', (user_id, *key, now_iso()))
            local_id = self.find_local(connection, *key, song)
            if local_id:
                self.save_downloaded(connection, *key, local_id)
            else:
                now = int(time.time())
                connection.execute('''INSERT INTO downloads(source,id,state,submitted_at,updated_at,requested,transfer_confirmed)
                    VALUES (?,?,'queued',?,?,1,0)
                    ON CONFLICT(source,id) DO UPDATE SET state='queued', track_id=NULL,
                    submitted_at=excluded.submitted_at, updated_at=excluded.updated_at, requested=1,
                    transfer_confirmed=0, error=NULL WHERE downloads.state IN ('failed','retry','downloaded')''',
                    (*key, now, now))
            return self.downloads(result_key=key, connection=connection)['downloads'][0]

    def download_album(self, source, album_id):
        album = self.online_detail("albums", source, album_id)
        upstream = self.active_upstream_songs(source) if album["missingTrackCount"] else {}
        jobs = []
        queued = 0
        existing_count = 0
        active_count = 0
        now = int(time.time())
        with self.database.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            items = {item['id']: item for item in album['tracks']}
            matched = self.library.match_many(connection, source, items)
            for song_id in items:
                key = source, song_id
                local = matched.get(song_id)
                if local:
                    self.save_downloaded(connection, *key, local)
                    existing_count += 1
                elif song_id in upstream:
                    upstream_id, state = upstream[song_id]
                    connection.execute("""
                        INSERT INTO downloads(source,id,state,upstream_id,submitted_at,updated_at,requested,transfer_confirmed)
                        VALUES (?,?,?,?,?,?,1,0)
                        ON CONFLICT(source,id) DO UPDATE SET state=excluded.state, upstream_id=excluded.upstream_id,
                            track_id=NULL, updated_at=excluded.updated_at, submitted_at=excluded.submitted_at,
                            error=NULL, requested=1, transfer_confirmed=0
                        WHERE downloads.state IN ('queued','failed','retry','downloaded')
                    """, (*key, state, upstream_id, now, now))
                    active_count += 1
                else:
                    inserted = connection.execute("""
                        INSERT INTO downloads(source,id,state,submitted_at,updated_at,requested,transfer_confirmed)
                        VALUES (?,?,'queued',?,?,1,0)
                        ON CONFLICT(source,id) DO UPDATE SET state='queued', track_id=NULL,
                            submitted_at=excluded.submitted_at,updated_at=excluded.updated_at,
                            requested=1,transfer_confirmed=0,error=NULL
                        WHERE downloads.state IN ('failed','retry','downloaded')
                    """, (*key, now, now))
                    queued += inserted.rowcount
                    active_count += int(inserted.rowcount == 0)
                jobs.extend(self.downloads(result_key=key, connection=connection)["downloads"])
        return {"downloads": jobs, "queuedCount": queued, "existingCount": existing_count, "activeCount": active_count}

    def download(self, source, song_id, *, from_queue=False):
        song = self.song(source, song_id)
        key = source, song_id
        with self.database.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            existing = connection.execute(
                "SELECT * FROM downloads WHERE source = ? AND id = ?", key
            ).fetchone()
            if existing and existing["state"] in ACTIVE and not (from_queue and existing["state"] == "queued"):
                return self.downloads(result_key=key, connection=connection)
            if from_queue and (not existing or existing["state"] != "queued"):
                return self.downloads(result_key=key, connection=connection)
            local_id = self.find_local(connection, *key, song)
            if local_id:
                self.save_downloaded(connection, *key, local_id)
                return self.downloads(result_key=key, connection=connection)
            previous_id = existing["upstream_id"] if existing and existing["state"] in {"failed", "retry", "queued"} else None
            now = int(time.time())
            submitted_at = existing['submitted_at'] if from_queue else now
            connection.execute(
                """INSERT INTO downloads(source,id,state,upstream_id,submitted_at,updated_at,requested,transfer_confirmed)
                VALUES (?, ?, 'submitting', ?, ?, ?, 1, 0)
                ON CONFLICT(source, id) DO UPDATE SET state = 'submitting', upstream_id = excluded.upstream_id,
                track_id=NULL, error=NULL, submitted_at=excluded.submitted_at, updated_at=excluded.updated_at,
                requested=1, transfer_confirmed=0""",
                (*key, previous_id, submitted_at, now),
            )
        try:
            self.ensure_download_safe()
            if from_queue:
                existing_task = next((
                    task for task in self.upstream_tasks(source, song)
                    if isinstance(task, dict) and str(task.get("downloadMusicId")) == song_id
                    and task.get("downloadPlugName") == source and isinstance(task.get("downloadStatus"), str)
                    and task["downloadStatus"] in ACTIVE and not upstream_task_error(task, time.time())
                    and number(task.get("id")) > 0
                ), None)
                if existing_task:
                    self.update_job(*key, existing_task["downloadStatus"], upstream_id=number(existing_task["id"]))
                    return self.downloads(result_key=key)
            if not previous_id:
                song = self.populate_song(source, song)
        except SQMusicError as error:
            self.update_job(*key, "failed", error=str(error))
            return self.downloads(result_key=key)
        try:
            if previous_id:
                self.call("POST", "task/refreshTask", json={"id": previous_id})
                upstream_id = previous_id
            else:
                data = self.call("POST", "download/downloadSong", json={
                    **song, "name": without_screen_credits(song.get("name") or ""),
                })
                upstream_id = number(data.get("id")) if isinstance(data, dict) else 0
                if not upstream_id:
                    raise SQMusicError("无法确认下载任务，正在查询")
            self.update_job(*key, "waiting", upstream_id=upstream_id)
        except SQMusicError:
            # A transport timeout could have occurred after SQMusic accepted the job.
            # Reconciliation keeps the logical submission unique while locating the remote ID.
            pass
        return self.downloads(result_key=key)

    def update_job(self, source, song_id, state, *, upstream_id=None, error=None, observed=None):
        with self.database.connect() as connection:
            now = int(time.time())
            updated = connection.execute(
                """UPDATE downloads SET state=:state, upstream_id=COALESCE(:upstream,upstream_id), error=:error,
                updated_at=CASE WHEN state <> :state OR error IS NOT :error THEN :now ELSE updated_at END,
                transfer_confirmed=CASE WHEN :state='indexing' THEN 1 ELSE transfer_confirmed END
                WHERE source=:source AND id=:song AND state NOT IN ('downloaded','failed')
                  AND (:submitted IS NULL OR (submitted_at=:submitted AND state=:observed_state AND upstream_id IS :observed_id))
                  AND (state <> :state OR error IS NOT :error OR upstream_id IS NOT COALESCE(:upstream,upstream_id))""",
                {'state': state, 'upstream': upstream_id, 'error': error, 'now': now, 'source': source, 'song': song_id,
                 'submitted': observed['submitted_at'] if observed else None, 'observed_state': observed['state'] if observed else None,
                 'observed_id': observed['upstream_id'] if observed else None},
            )
            if updated.rowcount and state in {'failed', 'retry'}:
                job = self.downloads(result_key=(source, song_id), connection=connection, details=True)['downloads'][0]
                self.record_download_history(connection, job, now)

    @staticmethod
    def record_download_history(connection, job, now):
        connection.execute('INSERT INTO download_history(activity_at,entry) VALUES (?,?)',
                           (now, json.dumps(job, ensure_ascii=False)))

    def archive_legacy_failures(self):
        with self.database.connect() as connection:
            connection.execute('BEGIN IMMEDIATE')
            rows = connection.execute("""SELECT source, id, submitted_at FROM downloads
                WHERE state='failed' AND requested IS NULL""").fetchall()
            for row in rows:
                key = row['source'], row['id']
                job = self.downloads(result_key=key, connection=connection, details=True)['downloads'][0]
                self.record_download_history(connection, job, row['submitted_at'])
                connection.execute('UPDATE downloads SET requested=1 WHERE source=? AND id=?', key)

    def downloads(self, result_key=None, connection=None, *, details=False):
        if connection is None:
            with self.database.connect() as connection:
                return self.downloads(result_key, connection, details=details)
        query = """SELECT d.*, t.available AS track_available, t.size AS track_size, t.format AS track_format,
                   COALESCE(e.title,t.title) AS track_title, COALESCE(e.artist,t.artist) AS track_artist, o.song
            FROM downloads d JOIN online_tracks o ON o.source=d.source AND o.id=d.id
            LEFT JOIN tracks t ON t.id=d.track_id LEFT JOIN track_edits e ON e.id=t.id"""
        if result_key:
            rows = connection.execute(query + " WHERE d.source = ? AND d.id = ?", result_key)
        else:
            rows = connection.execute(query + " ORDER BY d.submitted_at DESC, d.rowid DESC")
        result = {'downloads': [download_summary(row, details=details) for row in rows]}
        if details and not result_key:
            history = connection.execute('SELECT id, entry FROM download_history ORDER BY activity_at DESC, id DESC')
            result['history'] = [{**json.loads(row['entry']), 'historyId': str(row['id'])} for row in history]
        return result

    @staticmethod
    def task_text(raw, key, length=500):
        value = raw.get(key)
        return value[:length] if isinstance(value, str) else ""

    def fetch_task_queue(self):
        tasks = {}
        page = 1
        now = time.time()
        while True:
            result = self.call("POST", "task/list", json={"pageIndex": page, "pageSize": 50})
            if not isinstance(result, dict) or not isinstance(result.get("records"), list):
                raise SQMusicError("SQMusic 返回了无效的任务列表")
            if number(result.get("current"), page) != page and result["records"]:
                raise SQMusicError("SQMusic 返回了无效的任务页码")
            for raw in result["records"]:
                if not isinstance(raw, dict):
                    continue
                task_id = number(raw.get("id"))
                source = self.task_text(raw, "downloadPlugName", 40)
                raw_id = raw.get("downloadMusicId")
                song_id = str(raw_id)[:200] if isinstance(raw_id, (str, int)) else ""
                state = raw.get("downloadStatus")
                if task_id <= 0 or not source or not song_id or not isinstance(state, str):
                    continue
                error = upstream_task_error(raw, now)
                if state in COMPLETE_TASK_STATES:
                    status = "downloaded"
                elif error:
                    status = "failed"
                else:
                    status = "downloading" if state in ACTIVE else "idle"
                task = {
                    "id": song_id, "source": source, "upstreamId": task_id, "status": status,
                    "stage": state if status == "downloading" else "indexing" if status == "downloaded" else status,
                    "title": self.task_text(raw, "downloadMusicname"),
                    "artist": self.task_text(raw, "downloadArtistname"),
                    "album": self.task_text(raw, "downloadAlbumname"),
                    "queued": status == "downloading" and state in {"queued", "submitting", "waiting"},
                }
                if status == "failed":
                    task["error"] = error
                for field, key in (("downloadTime", "submittedAt"), ("downloadUpdateTime", "updatedAt")):
                    stamp = task_date(raw.get(field))
                    if stamp:
                        task[key] = stamp.isoformat(timespec="seconds").replace("+00:00", "Z")
                tasks.setdefault(task_id, task)
            pages = number(result.get("pages"), max(1, (number(result.get("total")) + 49) // 50))
            if not result["records"] or page >= pages:
                return tasks
            page += 1

    def task_queue(self):
        return self.task_queue_cache.get(self.task_queue_revision, self.fetch_task_queue)

    def active_upstream_songs(self, source):
        return {
            task["id"]: (task["upstreamId"], task["stage"])
            for task in sorted(self.fetch_task_queue().values(), key=lambda task: task["upstreamId"])
            if task["status"] == "downloading" and task["source"] == source
        }

    def match_task_rows(self, connection, tasks):
        by_source = defaultdict(dict)
        for task in tasks:
            by_source[task["source"]][task["id"]] = task
        matches = {}
        for source, selected in by_source.items():
            known = {
                row["id"]: self.track(source, json.loads(row["song"]))
                for row in connection.execute(
                    "SELECT id,song FROM online_tracks WHERE source=? AND id IN (SELECT value FROM json_each(?))",
                    (source, json.dumps(list(selected))),
                )
            }
            for song_id, task in selected.items():
                if song_id not in known:
                    known[song_id] = {
                        "title": task["title"], "artist": task["artist"], "album": task["album"], "durationMs": 0,
                    }
            matched = self.library.match_many(connection, source, known)
            matches.update(((source, song_id), track_id) for song_id, track_id in matched.items())
        return matches

    def download_tasks(self, view, limit, offset):
        upstream = self.task_queue()
        with self.database.connect() as connection:
            local = self.downloads(connection=connection, details=True)
            by_song = defaultdict(list)
            for task in upstream.values():
                by_song[task["source"], task["id"]].append(task)

            def represented(task):
                task_id = task.get("upstreamId")
                if task_id in upstream:
                    return True
                stamp = task_date(task.get("submittedAt"))
                if task_id is not None or not stamp:
                    return False
                for remote in by_song[task["source"], task["id"]]:
                    remote_stamp = task_date(remote.get("submittedAt"))
                    if remote_stamp and abs((stamp - remote_stamp).total_seconds()) <= TASK_CHECK_WINDOW:
                        return True
                return False

            statuses = {"active": {"downloading"}, "complete": {"downloaded"}, "history": {"downloaded", "failed", "idle"}}[view]
            rows = [task for task in upstream.values() if task["status"] in statuses]
            if view == "active":
                rows.extend(task for task in local["downloads"] if task["status"] == "downloading" and not represented(task))
            else:
                candidates = local["history"] if view == "history" else local["downloads"]
                rows.extend(
                    task if task["status"] != "idle" else {**task, "status": "downloaded", "stage": "indexing"}
                    for task in candidates if not represented(task) and (
                        (task["stage"] == "downloaded" and task["transferConfirmed"])
                        or (view == "history" and task["status"] == "failed")
                    )
                )
            rows.sort(key=lambda task: (task.get("updatedAt") or task.get("submittedAt") or "", task.get("upstreamId", 0)), reverse=True)
            page = [dict(task) for task in rows[offset:offset + limit]]
            remote_page = [task for task in page if task.get("upstreamId") in upstream]
            matched = self.match_task_rows(connection, remote_page)
            for task in remote_page:
                track_id = matched.get((task["source"], task["id"]))
                if track_id:
                    task["trackId"] = track_id
            track_ids = [task["trackId"] for task in page if task.get("trackId")]
            sizes = dict(connection.execute(
                "SELECT id,size FROM tracks WHERE available=1 AND id IN (SELECT value FROM json_each(?))",
                (json.dumps(track_ids),),
            ))
            for task in page:
                track_id = task.get("trackId")
                if track_id in sizes:
                    task["sizeBytes"] = sizes[track_id]
                else:
                    task.pop("trackId", None)
                    task.pop("sizeBytes", None)
                if task["status"] == "downloaded":
                    task["stage"] = "downloaded" if track_id in sizes else "indexing"
            return {"tasks": page, "total": len(rows)}

    def retry_download_task(self, task_id):
        def submit():
            queue = self.fetch_task_queue()
            task = queue.get(task_id)
            if not task:
                raise SQMusicError("SQMusic 下载任务不存在", 404)
            if task["status"] != "failed":
                raise SQMusicError("该任务当前无法重试", 409)
            source, song_id = task["source"], task["id"]
            with self.database.connect() as connection:
                matched = self.match_task_rows(connection, [task])
                local = connection.execute("SELECT state FROM downloads WHERE source=? AND id=?", (source, song_id)).fetchone()
            if matched:
                raise SQMusicError("这首歌已在 NAS 中", 409)
            if (local and local["state"] in ACTIVE) or any(
                row["source"] == source and row["id"] == song_id and row["status"] == "downloading"
                for row in queue.values()
            ):
                raise SQMusicError("这首歌已在下载队列中", 409)
            self.ensure_download_safe()
            self.call("POST", "task/refreshTask", json={"id": task_id})
            self.task_queue_revision += 1
            with self.database.connect() as connection:
                now = int(time.time())
                connection.execute(
                    """UPDATE downloads SET state='waiting', submitted_at=?, updated_at=?, error=NULL, transfer_confirmed=0
                        WHERE source=? AND id=? AND upstream_id=? AND state IN ('failed', 'retry')""",
                    (now, now, source, song_id, task_id),
                )
            return {"upstreamId": task_id}
        return self.task_retry_cache.get(task_id, submit)

    def upstream_tasks(self, source, song):
        for page in range(1, 5):
            data = self.call("POST", "task/list", json={
                "downloadPlugName": source,
                "downloadMusicname": without_screen_credits(song.get("name") or ""),
                "pageIndex": page, "pageSize": 50,
            })
            if not isinstance(data, dict):
                return
            yield from sequence(data.get("records"))
            if page >= number(data.get("pages"), 1):
                return

    @staticmethod
    def recent_task(task, submitted_at):
        stamp = task_date(task.get("downloadTime"))
        return stamp is not None and abs(stamp.timestamp() - submitted_at) <= TASK_CHECK_WINDOW

    def reconcile(self):
        if not self.reconcile_lock.acquire(blocking=False):
            return False
        try:
            return self.check_downloads()
        finally:
            self.reconcile_lock.release()

    def check_downloads(self):
        with self.database.connect() as connection:
            queued = connection.execute("""SELECT source, id FROM downloads WHERE state='queued'
                                            ORDER BY submitted_at, rowid LIMIT 2""").fetchall()
        for row in queued:
            try:
                self.download(row["source"], row["id"], from_queue=True)
            except SQMusicError as error:
                self.update_job(row["source"], row["id"], "failed", error=str(error))
        with self.database.connect() as connection:
            rows = connection.execute(
                """SELECT d.*, t.song FROM downloads d JOIN online_tracks t
                ON d.source = t.source AND d.id = t.id WHERE d.state NOT IN ('downloaded', 'failed', 'queued')"""
            ).fetchall()
        indexing = False
        for row in rows:
            if self.check_download(row):
                indexing = True
        return indexing

    def check_download(self, row):
        source, song_id = row["source"], row["id"]
        song = json.loads(row["song"])
        now = time.time()
        elapsed = now - row["submitted_at"]
        if row["state"] == "indexing":
            with self.database.connect() as connection:
                local_id = self.find_local(connection, source, song_id, song)
                if local_id:
                    self.save_downloaded(connection, source, song_id, local_id)
                    return False
        if row["state"] == "submitting" and elapsed < 5:
            return
        try:
            matches = (
                task for task in self.upstream_tasks(source, song)
                if isinstance(task, dict) and str(task.get("downloadMusicId")) == song_id
            )
            if row["upstream_id"]:
                task = next((item for item in matches if number(item.get("id")) == row["upstream_id"]), None)
            else:
                task = next((item for item in matches if self.recent_task(item, row["submitted_at"])), None)
            if task:
                state = task.get("downloadStatus")
                upstream_id = number(task.get("id")) or None
                error = upstream_task_error(task, now)
                if error:
                    # Follow SQMusic automatic retries within the existing download window.
                    next_state = "retry" if state == "retry" and elapsed < MAX_DOWNLOAD_AGE else "failed"
                    self.update_job(source, song_id, next_state, upstream_id=upstream_id, error=error, observed=row)
                    return False
                activity = task_activity(task)
                last_progress = max(row["submitted_at"], activity.timestamp()) if activity else row["submitted_at"]
                if isinstance(state, str) and state in COMPLETE_TASK_STATES:
                    if now - last_progress < MAX_DOWNLOAD_AGE:
                        self.update_job(source, song_id, "indexing", upstream_id=upstream_id, observed=row)
                        return True
                elif isinstance(state, str) and state in ACTIVE:
                    if now - last_progress < MAX_DOWNLOAD_AGE:
                        self.update_job(source, song_id, state, upstream_id=upstream_id, observed=row)
                        return False
                if now - last_progress >= MAX_DOWNLOAD_AGE:
                    self.update_job(source, song_id, "failed", upstream_id=upstream_id,
                                    error=DOWNLOAD_TIMEOUT, observed=row)
                    return False
            if elapsed >= MAX_DOWNLOAD_AGE or (not task and elapsed > MISSING_TASK_THRESHOLD and row["state"] == "submitting"):
                self.update_job(source, song_id, "failed", error="未能确认下载入库，请重试", observed=row)
                return False
        except SQMusicError:
            if elapsed >= MAX_DOWNLOAD_AGE:
                self.update_job(source, song_id, "failed", error="音乐源暂时无法确认下载，请重试", observed=row)
                return False
        return row["state"] == "indexing"
