import asyncio
import base64
import binascii
from datetime import UTC, datetime
from io import BytesIO
from contextlib import asynccontextmanager, nullcontext
import logging
import os
from pathlib import Path
import re
import stat
from time import monotonic
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Query, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, field_validator
from starlette.background import BackgroundTask

from .auth import Authentication, LoginRateLimited
from .catalog import Catalog
from .database import Database, viewer
from .file_cache import TransferCache, reclaim_file_cache_periodically
from .library import FILENAME_PUNCTUATION, Library, MEDIA_TYPES, artwork_type, identity, artist_identity, parse_lyrics
from .settings import Settings
from .organization import MusicLibrary, link_tracks
from .sqmusic import SQMusic, SQMusicError


logger = logging.getLogger(__name__)
SCAN_INTERVAL = 60
DOWNLOAD_INTERVAL = 5
IMAGE_LIMIT = 10 * 1024 * 1024
REMOTE_HEADERS = {"accept-ranges", "content-length", "content-range", "etag", "last-modified"}
PageSize = Annotated[int, Query(ge=1, le=250)]
Offset = Annotated[int, Query(ge=0)]
SearchText = Annotated[str, Query(max_length=200)]


class Login(BaseModel):
    username: str = Field(min_length=1, max_length=80)


class RouteKey(BaseModel):
    key: str = Field(pattern=r"^[0-9a-f]{64}$")


class ProfileAvatar(BaseModel):
    model_config = ConfigDict(extra="forbid")

    avatar: str | None = Field(default=None, max_length=3_000_000)


class NewPlaylist(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    trackId: str | None = Field(default=None, max_length=100)
    albumId: str | None = Field(default=None, max_length=100)


class PlaybackMode(BaseModel):
    mode: Literal["shuffle", "sequential", "repeat-one"]


class EntityEdit(BaseModel):
    name: str | None = Field(default=None, max_length=250)
    description: str | None = Field(default=None, max_length=4000)
    year: str | None = Field(default=None, pattern=r"^(?:[12][0-9]{3})?$")
    cover: str | None = Field(default=None, max_length=3_000_000)


class MergeArtist(BaseModel):
    targetId: str = Field(min_length=1, max_length=100)


EntityKind = Literal["artists", "albums"]


class PlaylistEdit(BaseModel):
    name: str | None = Field(default=None, max_length=80)
    cover: str | None = Field(default=None, max_length=3_000_000)


class OrderedIds(BaseModel):
    ids: list[str] = Field(max_length=20000)
    previous: list[str] | None = Field(default=None, max_length=20000)


class TrackEdit(BaseModel):
    title: str | None = Field(default=None, max_length=400)
    artist: str | None = Field(default=None, max_length=400)
    album: str | None = Field(default=None, max_length=400)
    album_artist: str | None = Field(default=None, max_length=400, validation_alias="albumArtist")
    lyrics: str | None = Field(default=None, max_length=100_000)
    cover: str | None = Field(default=None, max_length=3_000_000)


def decode_cover(encoded):
    try:
        image = base64.b64decode(encoded, validate=True)
    except (ValueError, binascii.Error) as error:
        raise HTTPException(422, "封面文件无效") from error
    if len(image) > 2 * 1024 * 1024 or not artwork_type(image):
        raise HTTPException(422, "请选择 2 MB 以内的 JPG、PNG 或 WebP 图片")
    return image


class HistoryEvent(BaseModel):
    id: str | None = Field(default=None, min_length=1, max_length=100)
    trackId: str = Field(min_length=1, max_length=200)
    source: str | None = Field(default=None, min_length=1, max_length=40)
    playedAt: AwareDatetime | None = None
    ownerId: str | None = Field(default=None, max_length=100)


class OnlineSong(BaseModel):
    id: str = Field(min_length=1, max_length=200)
    source: str = Field(min_length=1, max_length=40)


class OnlinePreview(OnlineSong):
    excludedQualities: list[Annotated[str, Field(max_length=200)]] = Field(default_factory=list, max_length=64)


class ReleaseManifest(BaseModel):
    versionName: str = Field(min_length=1, max_length=100)
    versionCode: int = Field(ge=1)
    publishedAt: str = Field(min_length=1, max_length=100)
    notes: str = Field(max_length=20000)
    sha256: str = Field(pattern="^[a-fA-F0-9]{64}$")


class WindowsReleaseManifest(ReleaseManifest):
    versionName: str = Field(pattern=r"^[0-9]+\.[0-9]+\.[0-9]+$")
    downloadPath: Literal["/download/windows/overtone-setup.exe"]
    size: int = Field(gt=0)
    sha256: str = Field(pattern="^[a-f0-9]{64}$")
    signature: str = Field(pattern=r"^[A-Za-z0-9+/]{86}==$")

    @field_validator("publishedAt")
    @classmethod
    def valid_timestamp(cls, value: str) -> str:
        if datetime.fromisoformat(value).tzinfo is None:
            raise ValueError("A timezone is required.")
        return value


def release_paths(data_root: Path, platform: Literal["android", "windows"] = "android"):
    windows = platform == "windows"
    name = "Windows" if windows else "Android"
    filename = "overtone-setup.exe" if windows else "mymusic.apk"
    root = data_root / "releases"
    if windows:
        root = root / "windows"
    try:
        releases = root.resolve(strict=True)
        package = (releases / filename).resolve(strict=True)
        if not package.is_relative_to(releases) or package.name != filename or not package.is_file():
            raise FileNotFoundError
    except (OSError, RuntimeError, ValueError) as error:
        raise HTTPException(404, f"{name} 安装包尚未发布") from error
    try:
        manifest = (package.parent / "version.json").resolve(strict=True)
        if manifest.parent != package.parent or manifest.stat().st_size > 64 * 1024:
            raise ValueError
        schema = WindowsReleaseManifest if windows else ReleaseManifest
        metadata = schema.model_validate_json(manifest.read_text(encoding="utf-8"))
        if windows and metadata.size != package.stat().st_size:
            raise ValueError
    except (OSError, RuntimeError, ValueError) as error:
        raise HTTPException(502, f"已发布的 {name} 更新清单无效") from error
    return package, metadata


async def refresh_indexes(library, source, catalog, stop):
    last_scan = monotonic()
    while not stop.is_set():
        try:
            await asyncio.wait_for(stop.wait(), timeout=DOWNLOAD_INTERVAL)
            break
        except TimeoutError:
            pass
        try:
            indexing = await asyncio.to_thread(source.reconcile)
            if indexing or monotonic() - last_scan >= SCAN_INTERVAL:
                await asyncio.to_thread(source.prune_caches)
                await asyncio.to_thread(source.renewal.refresh)
                await asyncio.to_thread(library.scan)
                await asyncio.to_thread(catalog.purge_deleted_playlists)
                last_scan = monotonic()
                if indexing:
                    await asyncio.to_thread(source.reconcile)
        except (OSError, SQMusicError):
            logger.warning("Music library refresh is temporarily unavailable")
        except Exception:
            logger.error("Music library refresh encountered an unexpected error")


def read_image_bytes(remote, too_large):
    with BytesIO() as image:
        for chunk in remote.iter_bytes():
            if image.tell() + len(chunk) > IMAGE_LIMIT:
                raise HTTPException(422, too_large)
            image.write(chunk)
        return image.getvalue()


def artwork_response(source, song_id, provider):
    url = provider.song(source, song_id).get("pic")
    if not isinstance(url, str) or not url:
        raise HTTPException(404, "暂无封面")
    remote = provider.remote(url)
    try:
        if remote.status_code != 200:
            raise HTTPException(404, "暂无封面")
        image = read_image_bytes(remote, "封面文件过大")
        mime = artwork_type(image)
        if not mime:
            raise HTTPException(404, "暂无封面")
        return Response(image, media_type=mime)
    finally:
        remote.close()


def preview_response(request, source, song_id, provider, quality=None):
    options = {"byte_range": request.headers.get("range"), "provider": True, "method": request.method}
    media = provider.resolve_preview(source, song_id, quality=quality)
    remote = provider.remote(media.url, **options)
    if remote.status_code in {401, 403, 404, 410}:
        remote.close()
        refreshed = provider.resolve_preview(source, song_id, quality=media.quality, refresh=True)
        if refreshed.mime != media.mime:
            raise HTTPException(502, "音乐源的音频格式已变化")
        media = refreshed
        remote = provider.remote(media.url, **options)
    if request.method == "HEAD" and remote.status_code in {405, 501}:
        remote.close()
        remote = provider.remote(media.url, **{**options, "method": "GET"})
    headers = {key: value for key, value in remote.headers.items() if key in REMOTE_HEADERS}
    if remote.status_code == 416:
        remote.close()
        return Response(status_code=416, headers={key: value for key, value in headers.items() if key != "content-length"})
    if remote.status_code not in {200, 206} or remote.headers.get("content-encoding", "identity") != "identity":
        remote.close()
        raise HTTPException(502, "音乐源暂时无法播放这首歌曲")
    declared = remote.headers.get("content-type", "application/octet-stream").split(";", 1)[0].strip().lower()
    if not declared.startswith("audio/") and declared not in {"application/octet-stream", "binary/octet-stream", "video/mp4"}:
        remote.close()
        raise HTTPException(502, "音乐源返回了无效的音频")
    if request.method == "HEAD":
        remote.close()
        return Response(status_code=remote.status_code, headers=headers, media_type=media.mime)
    return StreamingResponse(
        remote.iter_raw(), status_code=remote.status_code, headers=headers, media_type=media.mime,
        background=BackgroundTask(remote.close),
    )


class TransferResponse(FileResponse):
    """Track successful GETs, including partial reads interrupted by a disconnect."""

    def __init__(self, path, info, transfers, **kwargs):
        super().__init__(path, stat_result=info, **kwargs)
        self.transfers = transfers

    async def __call__(self, scope, receive, send):
        started = False

        async def track_start(message):
            nonlocal started
            if message["type"] == "http.response.start" and message["status"] in (200, 206):
                self.transfers.started(self.path)
                started = True
            await send(message)

        # Starlette's background task may be skipped when sending raises or is cancelled.
        try:
            await super().__call__(scope, receive, track_start)
        finally:
            if started:
                self.transfers.finished(self.path, self.stat_result)


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings.from_environment()
    database = Database(settings.data_root)
    transfers = TransferCache()
    library = Library(settings.music_root, database, transfers)
    catalog = Catalog(database)
    music_library = MusicLibrary(database)
    auth = Authentication(settings, database)

    def serve_file(request, path, media_type, filename):
        # Bind maintenance to the original file, even if a download replaces its path.
        try:
            info = path.lstat()
        except OSError as error:
            raise HTTPException(404, "文件不存在") from error
        if not stat.S_ISREG(info.st_mode):
            raise HTTPException(404, "文件不存在")
        if request.method == "GET":
            return TransferResponse(path, info, transfers, media_type=media_type, filename=filename)
        return FileResponse(path, media_type=media_type, filename=filename, stat_result=info)

    @asynccontextmanager
    async def lifespan(app):
        await asyncio.to_thread(database.initialize)
        await asyncio.to_thread(library.scan)
        await asyncio.to_thread(catalog.purge_deleted_playlists)
        source = SQMusic(settings, database, library)
        await asyncio.to_thread(source.archive_legacy_failures)
        app.state.sqmusic = source
        stop = asyncio.Event()
        refresh = asyncio.create_task(refresh_indexes(library, source, catalog, stop))
        transfer_reclaim = asyncio.create_task(transfers.run(stop))
        reclaim = asyncio.create_task(reclaim_file_cache_periodically(settings.data_root, stop))
        try:
            yield
        finally:
            stop.set()
            await asyncio.gather(refresh, reclaim, transfer_reclaim)
            source.close()

    app = FastAPI(title="MyMusic", lifespan=lifespan, openapi_url=None, docs_url=None, redoc_url=None)

    @app.middleware("http")
    async def private_responses(request, call_next):
        response = await call_next(request)
        response.headers.setdefault("Cache-Control", "private, no-store")
        response.headers["X-Content-Type-Options"] = "nosniff"
        return response

    @app.exception_handler(SQMusicError)
    async def source_error(_request, error):
        return JSONResponse({"detail": str(error)}, status_code=error.status)

    @app.exception_handler(RequestValidationError)
    async def invalid_request(_request, _error):
        return JSONResponse({"detail": "请检查输入内容"}, status_code=422)

    @app.exception_handler(LoginRateLimited)
    async def login_rate_limited(_request, error):
        return JSONResponse({"detail": error.detail, "retryAfter": error.retry_after},
                            status_code=error.status_code, headers=error.headers)

    @app.get("/healthz")
    def health(request: Request, response: Response):
        origin = request.headers.get("origin")
        if origin and origin in (settings.origin, settings.lan_origin):
            response.headers["Access-Control-Allow-Origin"] = origin
        response.headers["Vary"] = "Origin"
        return {"status": "ok", "service": "mymusic", "lan": auth.is_lan(request)}

    def sqmusic(request: Request) -> SQMusic:
        return request.app.state.sqmusic

    def nas_download_admin(session=Depends(auth.require)):
        auth.administrator(session, "仅管理员可管理 NAS 下载")

    async def account_scope(session=Depends(auth.require)):
        token = viewer.set(session.user_id)
        try:
            yield session
        finally:
            viewer.reset(token)

    api = APIRouter(prefix="/api/v1", dependencies=[Depends(account_scope)])

    @app.post("/api/v1/auth/login")
    def login(payload: Login, request: Request, response: Response):
        return auth.login(request, response, payload.username)

    @app.post("/api/v1/auth/wan-session")
    def wan_session(payload: RouteKey, request: Request, response: Response):
        return auth.issue_wan_session(request, response, payload.key)

    @api.get("/auth/session")
    def session(session=Depends(auth.require)):
        return {"authenticated": True, "user": auth.profile(session)}

    @api.get("/connection")
    def connection_routes(session=Depends(auth.require)):
        return {
            "active": "lan" if session.client.endswith("-lan") else "wan",
            "origins": {"lan": settings.lan_origin or None, "wan": settings.origin or None, "p2p": None},
        }

    @api.patch("/auth/profile")
    def update_profile(payload: ProfileAvatar, session=Depends(auth.require)):
        if "avatar" in payload.model_fields_set:
            value = payload.avatar
            encoded = value.partition(',')[2] if value and value.startswith('data:') else value
            auth.update_avatar(session, decode_cover(encoded) if encoded is not None else None)
        return {"user": auth.profile(session)}

    @api.get("/auth/profile/avatar/art")
    def profile_avatar(session=Depends(auth.require)):
        image = auth.avatar(session)
        return Response(image, media_type=artwork_type(image), headers={"Vary": "Cookie, Authorization"})

    @api.post("/auth/lan-session")
    def lan_session(request: Request, response: Response, session=Depends(auth.require)):
        return auth.issue_lan_session(request, response, session)

    @api.post("/auth/logout")
    def logout(response: Response, session=Depends(auth.require)):
        return auth.logout(response, session)

    @api.get("/users")
    def users(session=Depends(auth.require)):
        return auth.users(session)

    @api.get("/users/login-activity")
    def login_activity(response: Response, session=Depends(auth.require)):
        response.headers["Cache-Control"] = "no-store"
        return auth.login_activity(session)

    @api.post("/users", status_code=201)
    def create_user(payload: Login, session=Depends(auth.require)):
        return auth.create_user(session, payload.username)

    @api.delete("/users/{user_id}", status_code=204)
    def delete_user(user_id: str, session=Depends(auth.require)):
        auth.delete_user(session, user_id)
        return Response(status_code=204)

    @api.get("/library")
    def browse(query: SearchText = "", limit: PageSize = 60, offset: Offset = 0, sort: str | None = None, descending: bool = False, field: Literal['title'] | None = None):
        return catalog.browse(limit, offset, query=query, sort=sort, descending=descending, title_only=field == 'title')

    @api.get("/library/recent")
    def recent(limit: PageSize = 20, offset: Offset = 0, cursor: Annotated[str | None, Query(max_length=512)] = None):
        return catalog.recent_tracks(limit, offset, cursor)

    @api.get("/library/stats")
    def stats():
        return catalog.stats()

    @api.get("/library/match")
    def local_match(kind: EntityKind, name: SearchText, artist: SearchText = ""):
        return {"entity": music_library.match(kind, name, artist)}

    @api.get("/library/{kind}")
    def entities(kind: EntityKind, query: SearchText = "", sort: str = "name", descending: bool = False,
                 limit: PageSize = 36, offset: Offset = 0, artistId: str | None = None):
        return music_library.browse(kind, query, sort, descending, limit, offset, artistId)

    @api.get("/library/{kind}/{entity_id}")
    def entity(kind: EntityKind, entity_id: str):
        return music_library.detail(kind, entity_id)

    @api.get("/library/{kind}/{entity_id}/tracks")
    def entity_tracks(kind: EntityKind, entity_id: str, limit: PageSize = 60, offset: Offset = 0,
                      sort: Literal['added', 'track'] | None = None, descending: bool = True):
        return music_library.tracks(kind, entity_id, limit, offset, sort=sort, descending=descending)

    @api.patch("/library/{kind}/{entity_id}")
    def edit_entity(kind: EntityKind, entity_id: str, payload: EntityEdit):
        return music_library.edit(kind, entity_id, payload.name, payload.description,
                                  decode_cover(payload.cover) if payload.cover is not None else None, year=payload.year)

    @api.post("/library/artists/{entity_id}/merge")
    def merge_artist(entity_id: str, payload: MergeArtist):
        return music_library.merge(entity_id, payload.targetId)

    def album_image(album_id):
        custom = music_library.image("albums", album_id)
        if custom:
            return custom
        tracks = music_library.tracks("albums", album_id, 8, 0)["tracks"]
        paths = [path for track in tracks if (path := library.media_path(track["id"])[0])]
        for embedded_only in (True, False):
            image = next((item for path in paths
                          if (item := library.artwork(path, embedded_only=embedded_only)) and len(item) <= IMAGE_LIMIT), None)
            if image:
                return image
        return None

    @api.get("/library/{kind}/{entity_id}/art")
    def entity_art(kind: EntityKind, entity_id: str):
        if kind == "albums":
            image = album_image(entity_id)
        else:
            artist = music_library.detail(kind, entity_id)
            artist_id = artist["id"]
            image = music_library.image(kind, artist_id)
            if not image:
                image = music_library.artist_photo(artist_id)
                if not image:
                    image = next((cover for album in music_library.representative_albums(artist_id)
                                  if (cover := album_image(album))), None)
        if not image or len(image) > IMAGE_LIMIT:
            raise HTTPException(404, "暂无图片")
        return Response(image, media_type=artwork_type(image), headers={
            "Cache-Control": "private, max-age=300", "Vary": "Cookie, Authorization",
        })

    @api.get("/tracks/{track_id}")
    def track(track_id: str):
        return catalog.track(track_id)

    def track_file(track_id, revision=None):
        path, record = library.media_path(track_id)
        if path is None:
            raise HTTPException(404, "曲目不存在")
        if revision:
            try:
                stat = path.stat()
            except OSError as error:
                raise HTTPException(404, "曲目不存在") from error
            current = f"{stat.st_mtime_ns:x}-{stat.st_size:x}"
            if revision != current:
                raise HTTPException(409, "曲目已更新，请重新载入曲库")
        return path, record

    @api.api_route("/tracks/{track_id}/audio", methods=["GET", "HEAD"])
    def audio(request: Request, track_id: str, revision: Annotated[str | None, Query(max_length=60)] = None, download: bool = False):
        path, record = track_file(track_id, revision)
        filename = None
        if download:
            stem = re.sub(r"[\x00-\x1f\x7f]", " ", path.stem.translate(FILENAME_PUNCTUATION)).strip(" .")
            filename = f"{stem or '歌曲'}{path.suffix}"
        return serve_file(request, path, MEDIA_TYPES[record["format"]], filename)

    def track_edit(track_id, field):
        with database.connect() as connection:
            row = connection.execute(f"SELECT {field} FROM track_edits WHERE id=?", (track_id,)).fetchone()
            return row[0] if row else None

    @api.get("/tracks/{track_id}/technical")
    def technical(track_id: str):
        path, record = track_file(track_id)
        try:
            info = library.read_metadata(path).info
            return {"format": record["format"], "bitrate": record["bitrate"], "sampleRate": getattr(info, "sample_rate", None),
                    "bitDepth": getattr(info, "bits_per_sample", None)}
        except Exception:
            return {"format": record["format"], "bitrate": record["bitrate"]}

    @api.patch("/tracks/{track_id}")
    def edit_track(track_id: str, payload: TrackEdit):
        data = payload.model_dump(exclude_none=True)
        if "cover" in data:
            data["cover"] = decode_cover(data["cover"])
        lock = library.scan_lock if "title" in data else nullcontext()
        try:
            with lock, database.connect() as connection:
                connection.execute("BEGIN IMMEDIATE")
                path, record = track_file(track_id)
                rename = nullcontext()
                if "title" in data:
                    stat = path.stat()
                    if (stat.st_mtime_ns, stat.st_size) != (record["mtime_ns"], record["size"]):
                        raise HTTPException(409, "NAS 文件已更新，请刷新曲库后重试")
                    rename = library.rename_track(connection, path, record, data["title"])
                with rename:
                    connection.execute("INSERT OR IGNORE INTO track_edits(id) VALUES (?)", (track_id,))
                    for field, value in data.items():
                        connection.execute(f"UPDATE track_edits SET {field}=? WHERE id=?", (value, track_id))
                    connection.execute("UPDATE track_edits SET revision=revision+1 WHERE id=?", (track_id,))
                    if data.keys() & {"artist", "album", "album_artist"}:
                        link_tracks(connection, [track_id])
                    # A failed commit must still be inside the file rename rollback scope.
                    connection.commit()
        except FileExistsError as error:
            raise HTTPException(409, "NAS 目录中已有同名文件，请换一个名称") from error
        except OSError as error:
            raise HTTPException(422, "无法重命名 NAS 文件，请检查文件名和目录权限") from error
        except ValueError as error:
            raise HTTPException(422, str(error)) from error
        return catalog.track(track_id)

    @api.post("/tracks/{track_id}/rescan")
    def rescan_track(track_id: str):
        path, _ = track_file(track_id)
        try:
            library.rescan_track(track_id, path)
        except (OSError, ValueError) as error:
            raise HTTPException(422, "暂时无法读取文件标签") from error
        return catalog.track(track_id)

    @api.post("/tracks/{track_id}/match")
    def match_track(track_id: str, payload: OnlineSong, kind: Literal["lyrics", "cover"], provider=Depends(sqmusic)):
        track_file(track_id)
        if kind == "lyrics":
            value = provider.lyrics(payload.source, payload.id)
            if not parse_lyrics(value):
                raise HTTPException(404, "所选结果没有歌词")
        else:
            value = artwork_response(payload.source, payload.id, provider).body
        with database.connect() as connection:
            connection.execute("INSERT OR IGNORE INTO track_edits(id) VALUES (?)", (track_id,))
            connection.execute(f"UPDATE track_edits SET {kind}=?, revision=revision+1 WHERE id=?", (value, track_id))
        return catalog.track(track_id)

    @api.post("/tracks/{track_id}/auto-cover")
    def auto_cover(track_id: str, provider=Depends(sqmusic)):
        path, _ = track_file(track_id)
        if track_edit(track_id, "length(cover)") or library.artwork(path):
            raise HTTPException(409, "曲目已有封面，可手动选择替换")
        track = catalog.track(track_id)
        title, artist = identity(track["title"]), artist_identity(track["artist"])
        if not title or not artist:
            raise HTTPException(422, "请先补充歌名和歌手")
        for source in provider.sources():
            candidates = provider.search(f'{track["title"]} {track["artist"]}', source["id"], 1)["tracks"]
            matches = [song for song in candidates if song.get("artUrl") and identity(song["title"]) == title
                       and artist_identity(song["artist"]) == artist
                       and (not track["album"] or identity(song["album"]) == identity(track["album"]))]
            if len(matches) == 1:
                image = artwork_response(source["id"], matches[0]["id"], provider).body
                with database.connect() as connection:
                    connection.execute("INSERT INTO track_edits(id,cover,revision) VALUES (?,?,1) ON CONFLICT(id) DO UPDATE SET cover=excluded.cover, revision=track_edits.revision+1 WHERE track_edits.cover IS NULL", (track_id, image))
                return catalog.track(track_id)
        raise HTTPException(404, "未找到唯一匹配的封面，请手动搜索")

    def track_image(path, edited_cover):
        image = edited_cover or library.artwork(path)
        return image if image and len(image) <= IMAGE_LIMIT else None

    @api.get("/tracks/{track_id}/art")
    def art(track_id: str):
        path, _ = track_file(track_id)
        image = track_image(path, track_edit(track_id, "cover"))
        if not image:
            raise HTTPException(404, "暂无封面")
        return Response(image, media_type=artwork_type(image), headers={"Cache-Control": "private, max-age=300", "Vary": "Cookie, Authorization"})

    @api.get("/tracks/{track_id}/lyrics")
    def lyrics(track_id: str):
        path, _ = track_file(track_id)
        text = track_edit(track_id, "lyrics")
        return {"lines": parse_lyrics(text) if text is not None else library.lyrics(path)}

    @api.get("/favorites")
    def favorites(limit: PageSize = 250, offset: Offset = 0, descending: bool = True):
        return catalog.browse(limit, offset, favorite=True, favorite_descending=descending)

    @api.get("/favorites/online")
    def online_favorites():
        with database.connect() as connection:
            return {"pending": [dict(row) for row in connection.execute(
                'SELECT source, song_id AS id FROM pending_favorites WHERE user_id=viewer_id()')]}

    @api.put("/favorites/online/{source}/{song_id:path}")
    def favorite_online(source: str, song_id: str, session=Depends(auth.require), provider=Depends(sqmusic)):
        return provider.favorite_download(source, song_id, session.user_id)

    @api.put("/favorites/{track_id}")
    def add_favorite(track_id: str):
        return catalog.set_favorite(track_id, True)

    @api.delete("/favorites/{track_id}")
    def remove_favorite(track_id: str):
        return catalog.set_favorite(track_id, False)

    @api.get("/playlists")
    def playlists(order: Literal['asc', 'desc'] | None = None):
        return {"playlists": catalog.playlists(order)}

    @api.post("/playlists", status_code=201)
    def create_playlist(payload: NewPlaylist):
        return catalog.create_playlist(payload.name, payload.trackId, payload.albumId)

    @api.put("/playlists/order")
    def order_playlists(payload: OrderedIds):
        return catalog.order_playlists(payload.ids)

    @api.patch("/playlists/{playlist_id}")
    def edit_playlist(playlist_id: str, payload: PlaylistEdit):
        return catalog.edit_playlist(playlist_id, payload.name, decode_cover(payload.cover) if payload.cover is not None else None)

    @api.get("/playlists/{playlist_id}/art")
    def playlist_art(playlist_id: str):
        with database.connect() as connection:
            playlist = catalog.require_playlist(connection, playlist_id)
            if playlist["custom_cover"]:
                image = connection.execute("SELECT cover FROM playlist_options WHERE id=?", (playlist_id,)).fetchone()[0]
            else:
                # Sort only metadata, then read the first usable cover on demand.
                candidates = connection.execute("""SELECT t.id, t.path, e.cover IS NOT NULL AS has_cover
                    FROM playlist_tracks pt
                    JOIN tracks t ON t.id=pt.track_id LEFT JOIN track_edits e ON e.id=t.id
                    WHERE pt.playlist_id=? AND t.available=1 ORDER BY pt.added_at, pt.rowid""", (playlist_id,))
                for candidate in candidates:
                    path = library.file_under_root(library.root / candidate["path"])
                    if not path:
                        continue
                    cover = None
                    if candidate["has_cover"]:
                        cover = connection.execute("SELECT cover FROM track_edits WHERE id=?", (candidate["id"],)).fetchone()[0]
                    if image := track_image(path, cover):
                        break
                else:
                    raise HTTPException(404, "暂无封面")
        return Response(image, media_type=artwork_type(image), headers={"Cache-Control": "private, no-cache",
                                                                     "Vary": "Cookie, Authorization"})

    @api.put("/playlists/{playlist_id}/order")
    def order_playlist_tracks(playlist_id: str, payload: OrderedIds):
        return catalog.edit_members(playlist_id, payload.ids, payload.previous)

    @api.get("/playlists/{playlist_id}")
    def playlist(playlist_id: str):
        return catalog.playlist(playlist_id)

    @api.put("/playlists/{playlist_id}/albums/{album_id}")
    def add_playlist_album(playlist_id: str, album_id: str):
        return catalog.add_album(playlist_id, album_id)

    @api.put("/playlists/{playlist_id}/tracks/{track_id}")
    def add_playlist_track(playlist_id: str, track_id: str):
        return catalog.add_to_playlist(playlist_id, track_id)

    @api.delete("/playlists/{playlist_id}/tracks/{track_id}")
    def remove_playlist_track(playlist_id: str, track_id: str):
        return catalog.remove_from_playlist(playlist_id, track_id)

    @api.delete("/playlists/{playlist_id}", status_code=204)
    def delete_playlist(playlist_id: str):
        catalog.delete_playlist(playlist_id)
        return Response(status_code=204)

    @api.post("/playlists/{playlist_id}/restore")
    def restore_playlist(playlist_id: str):
        return catalog.restore_playlist(playlist_id)

    @api.get("/preferences")
    def get_preferences():
        return catalog.preferences()

    @api.patch("/preferences")
    def update_preferences(payload: PlaybackMode):
        return catalog.preferences(payload.mode)

    @api.get("/history/recent")
    def recent_history(limit: PageSize = 4, cursor: Annotated[str | None, Query(max_length=512)] = None, provider=Depends(sqmusic)):
        return catalog.recent_history(limit, cursor, provider.track)

    @api.get("/history")
    def history(limit: PageSize = 100, offset: Offset = 0, provider=Depends(sqmusic)):
        return catalog.play_history(limit, offset, provider.track)

    @api.post("/history", status_code=201)
    def record_history(payload: HistoryEvent, session=Depends(auth.require)):
        if payload.ownerId is not None and payload.ownerId != session.user_id:
            raise HTTPException(409, '该记录属于另一个账号')
        played_at = payload.playedAt.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z") if payload.playedAt else None
        return catalog.record_play(payload.trackId, payload.id, payload.source, played_at)

    @api.get("/online/sources")
    def sources(provider=Depends(sqmusic)):
        return {"sources": provider.sources()}

    def read_remote_image(url, provider):
        if not isinstance(url, str) or not url:
            raise HTTPException(404, "暂无图片")
        remote = provider.remote(url)
        try:
            if remote.status_code != 200:
                raise HTTPException(404, "暂无图片")
            content = read_image_bytes(remote, "图片过大")
            if not artwork_type(content):
                raise HTTPException(404, "图片不可用")
            return content
        finally:
            remote.close()

    @api.get("/online/entity")
    def online_entity(kind: EntityKind, source: str, id: str, provider=Depends(sqmusic)):
        detail = provider.online_detail(kind, source, id)
        if kind == 'albums' and detail.get('localAlbum'):
            detail['localTracks'] = music_library.tracks('albums', detail['localAlbum']['id'], -1, 0)['tracks']
        return detail

    @api.get("/library/{kind}/{entity_id}/online")
    def local_online_entity(kind: EntityKind, entity_id: str, source: str = '', provider=Depends(sqmusic)):
        entity = music_library.detail(kind, entity_id)
        owner = (entity.get('artist') or {}).get('name', '') if kind == 'albums' else ''
        options = provider.sources()
        failure = None
        for option in sorted(options, key=lambda item: item['id'] != source):
            try:
                match = provider.find_entity(kind, option['id'], entity['name'], owner)
            except SQMusicError as error:
                failure = error
                continue
            if match:
                return {'entity': {'id': match['id'], 'source': option['id']}}
        if failure:
            raise failure
        return {'entity': None}

    @api.get("/online/entity/match")
    def online_entity_match(kind: EntityKind, source: str, name: SearchText, artist: SearchText = "", provider=Depends(sqmusic)):
        match = provider.find_entity(kind, source, name, artist)
        return {"entity": {"id": match["id"], "name": match["name"]} if match else None}

    @api.get("/online/entity/art")
    def online_entity_art(kind: EntityKind, source: str, id: str, provider=Depends(sqmusic)):
        image = read_remote_image(provider.entity_picture(kind, source, id), provider)
        return Response(image, media_type=artwork_type(image), headers={"Cache-Control": "private, max-age=300", "Vary": "Cookie, Authorization"})

    @api.get("/online/entity/artist-tracks")
    def online_artist_tracks(source: str, id: str, offset: Offset = 0, provider=Depends(sqmusic)):
        return provider.online_artist_tracks(source, id, offset)

    @api.post("/library/{kind}/{entity_id}/match-art")
    def match_entity_art(kind: EntityKind, entity_id: str, source: str | None = None, provider=Depends(sqmusic)):
        entity = music_library.detail(kind, entity_id)
        owner = entity["artist"]["name"] if kind == "albums" else ""
        for option in provider.sources():
            if source and source != option["id"]:
                continue
            try:
                match = provider.find_entity(kind, option["id"], entity["name"], owner)
                if match and match["picture"]:
                    image = read_remote_image(match["picture"], provider)
                    return music_library.edit(kind, entity_id, image=image)
            except (SQMusicError, HTTPException):
                continue
        raise HTTPException(404, "没有找到唯一匹配的图片")

    @api.get("/online/search")
    def search(
        query: Annotated[str, Query(min_length=1, max_length=200)],
        source: Annotated[str, Query(max_length=40)] = "",
        page: Annotated[int, Query(ge=1, le=10000)] = 1,
        category: Literal["songs", "artists", "albums"] = "songs",
        pageSize: Annotated[int, Query(ge=1, le=30)] = 30,
        provider=Depends(sqmusic),
    ):
        return provider.search(query.strip(), source, page, category, pageSize)

    @api.post("/online/preview")
    def preview(payload: OnlinePreview, provider=Depends(sqmusic)):
        return provider.preview(payload.source, payload.id, payload.excludedQualities)

    @api.api_route("/online/audio", methods=["GET", "HEAD"])
    def preview_audio(request: Request, source: str, id: str, quality: Annotated[str | None, Query(max_length=200)] = None, provider=Depends(sqmusic)):
        return preview_response(request, source, id, provider, quality)

    @api.get("/online/technical")
    def preview_technical(source: str, id: str, provider=Depends(sqmusic)):
        return provider.preview_info(source, id)

    @api.get("/online/lyrics")
    def preview_lyrics(source: str, id: str, provider=Depends(sqmusic)):
        return {"lines": parse_lyrics(provider.lyrics(source, id))}

    @api.get("/online/art")
    def preview_art(source: str, id: str, provider=Depends(sqmusic)):
        return artwork_response(source, id, provider)

    @api.post("/online/album-download")
    def download_album(payload: OnlineSong, provider=Depends(sqmusic)):
        return provider.download_album(payload.source, payload.id)

    @api.get("/downloads")
    def downloads(details: bool = False, session=Depends(auth.require), provider=Depends(sqmusic)):
        if details:
            nas_download_admin(session)
        return provider.downloads(details=details)

    @api.get("/downloads/tasks", dependencies=[Depends(nas_download_admin)])
    def download_tasks(view: Literal["active", "complete", "history"] = "active",
                       limit: Annotated[int, Query(ge=1, le=100)] = 30, offset: Offset = 0, provider=Depends(sqmusic)):
        return provider.download_tasks(view, limit, offset)

    @api.post("/downloads/tasks/{task_id}/retry", dependencies=[Depends(nas_download_admin)])
    def retry_download_task(task_id: int, provider=Depends(sqmusic)):
        return provider.retry_download_task(task_id)

    @api.post("/downloads")
    def add_download(payload: OnlineSong, provider=Depends(sqmusic)):
        return provider.download(payload.source, payload.id)["downloads"][0]

    @api.get("/app-download")
    def app_download(session=Depends(auth.require)):
        path, release = release_paths(settings.data_root)
        default_origin = settings.lan_origin if session.client.endswith("-lan") else settings.origin
        return {**release.model_dump(), "size": path.stat().st_size, "downloadPath": "/download/mymusic.apk",
                "downloadUrl": os.getenv("MYMUSIC_APK_HANDOFF_URL", default_origin + "/#/?download=app")}

    @api.get("/app-downloads")
    def app_downloads():
        result = {}
        for platform in ("android", "windows"):
            try:
                path, release = release_paths(settings.data_root, platform)
                result[platform] = {
                    "status": "ready", "versionName": release.versionName, "size": path.stat().st_size,
                    "downloadPath": release.downloadPath if platform == "windows" else "/download/mymusic.apk",
                }
            except HTTPException as error:
                result[platform] = {"status": "unpublished" if error.status_code == 404 else "error"}
        return result

    @app.get("/download/windows/version.json", dependencies=[Depends(auth.require)])
    def windows_version():
        return release_paths(settings.data_root, "windows")[1]

    @app.api_route("/download/windows/overtone-setup.exe", methods=["GET", "HEAD"], dependencies=[Depends(auth.require)])
    def windows_installer(request: Request):
        path, _ = release_paths(settings.data_root, "windows")
        return serve_file(request, path, "application/octet-stream", "overtone-setup.exe")

    @app.get("/download/version.json", dependencies=[Depends(auth.require)])
    def version():
        return release_paths(settings.data_root)[1]

    @app.api_route("/download/mymusic.apk", methods=["GET", "HEAD"], dependencies=[Depends(auth.require)])
    def apk(request: Request):
        path, _ = release_paths(settings.data_root)
        return serve_file(request, path, "application/vnd.android.package-archive", "mymusic.apk")

    app.include_router(api)
    return app


app = create_app()
