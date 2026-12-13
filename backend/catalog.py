import hashlib
import json
from time import time
from uuid import uuid4

from fastapi import HTTPException

from .database import Database, now_iso
from .library import normalized, track_payload
from .organization import ALBUM_ORDER, ARTIST_MEMBERS, canonical_album

PLAYLIST_UNDO_SECONDS = 8.5

# Both playlist representations use the same artwork version and membership order.
PLAYLIST_MEMBERS = """SELECT pt.playlist_id, pt.track_id, pt.added_at, pt.rowid AS insertion_id,
    t.available, t.mtime_ns, t.size, COALESCE(e.revision, 0) AS edit_revision
    FROM playlist_tracks pt JOIN tracks t ON t.id=pt.track_id LEFT JOIN track_edits e ON e.id=t.id"""


def playlist_art_url(playlist, members):
    base = f"/api/v1/playlists/{playlist['id']}/art"
    if playlist["custom_cover"]:
        return f"{base}?v={playlist['artwork_revision']}"
    # Position is user-editable. Legacy members have no timestamp, and whole
    # albums share a timestamp, so preserve the original insert order for ties.
    candidates = sorted((m["added_at"] or "", m["insertion_id"], m["track_id"], m["mtime_ns"],
                         m["size"], m["edit_revision"]) for m in members if m["available"])
    if not candidates:
        return None
    version = hashlib.blake2s(json.dumps(candidates).encode(), digest_size=10).hexdigest()
    return f"{base}?auto={version}"


def playlist_summary(row, members):
    return {
        "id": row["id"], "name": row["name"], "addedAt": row["added_at"],
        "trackIds": [member["track_id"] for member in members], "artUrl": playlist_art_url(row, members),
    }


def decode_feed_cursor(value, *, history=False):
    try:
        fields = json.loads(value)
        if not isinstance(fields, list) or len(fields) != (3 if history else 2):
            raise ValueError
        if not all(isinstance(field, str) and field for field in fields[:2]):
            raise ValueError
        if history and (type(fields[2]) is not int or not 0 <= fields[2] < 2**63):
            raise ValueError
        return fields
    except (TypeError, ValueError) as exc:
        raise HTTPException(422, "无效的翻页位置") from exc


TRACK = """t.*, EXISTS (SELECT 1 FROM favorites f WHERE f.track_id = t.id AND f.user_id=viewer_id()) AS favorite,
    (SELECT title FROM track_edits WHERE id=t.id) AS edited_title,
    (SELECT artist FROM track_edits WHERE id=t.id) AS edited_artist,
    (SELECT album FROM track_edits WHERE id=t.id) AS edited_album,
    (SELECT album_artist FROM track_edits WHERE id=t.id) AS edited_album_artist,
    (SELECT revision FROM track_edits WHERE id=t.id) AS edited_revision,
    (SELECT COUNT(*) FROM history WHERE track_id=t.id AND user_id=viewer_id()) AS play_count,
    (SELECT MAX(played_at) FROM history WHERE track_id=t.id AND user_id=viewer_id()) AS last_played,
    (SELECT json_group_array(json_object('id',id,'name',name)) FROM
      (SELECT a.id,a.name FROM track_artists r JOIN artists a ON a.id=r.artist_id
       WHERE r.track_id=t.id ORDER BY r.position,a.id)) AS artist_refs,
    (SELECT album_id FROM track_albums WHERE track_id=t.id) AS album_ref,
    (SELECT a.name FROM track_albums r JOIN albums a ON a.id=r.album_id WHERE r.track_id=t.id) AS album_ref_name"""


SORTS = {
    "added": "t.added_at", "title": "COALESCE((SELECT title FROM track_edits WHERE id=t.id), t.title) COLLATE NOCASE",
    "artist": "COALESCE((SELECT artist FROM track_edits WHERE id=t.id), t.artist) COLLATE NOCASE",
    "album": "COALESCE((SELECT album FROM track_edits WHERE id=t.id), t.album) COLLATE NOCASE", "duration": "t.duration_ms",
    "plays": "(SELECT COUNT(*) FROM history WHERE track_id = t.id AND user_id=viewer_id())",
    "played": "(SELECT MAX(played_at) FROM history WHERE track_id = t.id AND user_id=viewer_id())",
}


class Catalog:
    def __init__(self, database: Database):
        self.database = database

    def browse(self, limit, offset, *, query=None, favorite=False, favorite_descending=True,
               sort=None, descending=False, title_only=False):
        condition = "t.available = 1"
        parameters = ()
        if query:
            terms = normalized(query).split()
            searchable = "norm(COALESCE((SELECT title FROM track_edits WHERE id=t.id), t.title))" if title_only else """
                t.searchable || ' ' || norm(
                    t.album_artist || ' ' ||
                    COALESCE((SELECT COALESCE(title,'') || ' ' || COALESCE(artist,'') || ' ' ||
                        COALESCE(album,'') || ' ' || COALESCE(album_artist,'')
                        FROM track_edits WHERE id=t.id), '') || ' ' ||
                    COALESCE((SELECT group_concat(a.name, ' ') FROM track_artists r JOIN artists a ON a.id=r.artist_id
                        WHERE r.track_id=t.id), '') || ' ' ||
                    COALESCE((SELECT a.name || ' ' || owner.name FROM track_albums r
                        JOIN albums a ON a.id=r.album_id JOIN artists owner ON owner.id=a.owner_id
                        WHERE r.track_id=t.id), ''))
            """
            for term in terms:
                condition += f" AND instr({searchable}, ?) > 0"
                parameters += (term,)
        relation = "tracks t"
        order = "t.title COLLATE NOCASE, t.artist COLLATE NOCASE, t.id"
        if sort in SORTS:
            order = f"{SORTS[sort]} {'DESC' if descending else 'ASC'}, t.id"
        if favorite:
            relation += " JOIN favorites f ON f.track_id=t.id AND f.user_id=viewer_id()"
            direction = "DESC" if favorite_descending else "ASC"
            order = f"f.favorited_at {direction}, f.rowid {direction}"
        with self.database.connect() as connection:
            if query:
                connection.create_function('norm', 1, normalized, deterministic=True)
            tracks = connection.execute(
                f"SELECT {TRACK} FROM {relation} WHERE {condition} ORDER BY {order} LIMIT ? OFFSET ?",
                (*parameters, limit, offset),
            ).fetchall()
            total = connection.execute(
                f"SELECT COUNT(*) FROM {relation} WHERE {condition}", parameters
            ).fetchone()[0]
        return {"tracks": [track_payload(row) for row in tracks], "total": total}

    def recent_tracks(self, limit, offset, cursor):
        boundary = decode_feed_cursor(cursor) if cursor is not None else []
        tail = "AND (t.added_at < ? OR (t.added_at = ? AND t.id > ?))" if boundary else ""
        args = (boundary[0], *boundary) if boundary else ()
        with self.database.connect() as connection:
            rows = connection.execute(
                f"""SELECT {TRACK} FROM tracks t WHERE t.available=1 {tail}
                    ORDER BY t.added_at DESC, t.id LIMIT ? OFFSET ?""",
                (*args, limit + 1, 0 if boundary else offset),
            ).fetchall()
            total = connection.execute("SELECT COUNT(*) FROM tracks WHERE available=1").fetchone()[0]
        last = rows[limit - 1] if len(rows) > limit else None
        return {"tracks": [track_payload(row) for row in rows[:limit]], "total": total,
                "nextCursor": json.dumps([last["added_at"], last["id"]], ensure_ascii=False) if last else None}

    def stats(self):
        with self.database.connect() as connection:
            row = connection.execute(f"""SELECT COUNT(*) AS total, COALESCE(SUM(size), 0) AS sizeBytes,
                (SELECT COUNT(DISTINCT r.album_id) FROM track_albums r
                 JOIN tracks t ON t.id=r.track_id AND t.available=1) AS albumCount,
                (SELECT COUNT(DISTINCT g.id) FROM artists g JOIN ({ARTIST_MEMBERS}) credits ON credits.artist_id=g.id
                 JOIN tracks t ON t.id=credits.track_id AND t.available=1 WHERE g.merged_into IS NULL) AS artistCount
                FROM tracks WHERE available=1""").fetchone()
        return dict(row)

    def track(self, track_id):
        with self.database.connect() as connection:
            row = connection.execute(
                f"SELECT {TRACK} FROM tracks t WHERE id = ? AND available = 1", (track_id,)
            ).fetchone()
        if not row:
            raise HTTPException(404, "曲目不存在")
        return track_payload(row)

    @staticmethod
    def require_track(connection, track_id):
        if not connection.execute("SELECT id FROM tracks WHERE id = ? AND available = 1", (track_id,)).fetchone():
            raise HTTPException(404, "曲目不存在")

    def set_favorite(self, track_id, favorite):
        with self.database.connect() as connection:
            if favorite:
                self.require_track(connection, track_id)
                connection.execute("INSERT OR IGNORE INTO favorites(user_id,track_id,favorited_at) VALUES (viewer_id(), ?, ?)", (track_id, now_iso()))
            else:
                connection.execute("DELETE FROM favorites WHERE track_id = ? AND user_id=viewer_id()", (track_id,))
        return {"favorite": favorite}

    def playlists(self, order=None):
        ordering = 'o.position IS NULL, o.position, p.added_at, p.id'
        if order in ('asc', 'desc'):
            direction = order.upper()
            ordering = f'p.added_at {direction}, p.id {direction}'
        with self.database.connect() as connection:
            playlists = connection.execute(f"""SELECT p.*, o.cover IS NOT NULL AS custom_cover, o.revision AS artwork_revision
                FROM playlists p LEFT JOIN playlist_options o ON o.id=p.id
                WHERE p.user_id=viewer_id() AND p.deleted_until IS NULL ORDER BY {ordering}""").fetchall()
            contents = connection.execute(
                f"""{PLAYLIST_MEMBERS} WHERE pt.playlist_id IN
                   (SELECT id FROM playlists WHERE user_id=viewer_id() AND deleted_until IS NULL)
                   ORDER BY pt.playlist_id, pt.position, pt.track_id"""
            )
            tracks_by_playlist = {}
            for row in contents:
                tracks_by_playlist.setdefault(row["playlist_id"], []).append(row)
        return [playlist_summary(row, tracks_by_playlist.get(row["id"], [])) for row in playlists]

    def playlist(self, playlist_id):
        with self.database.connect() as connection:
            row = self.require_playlist(connection, playlist_id)
            memberships = connection.execute(
                f"{PLAYLIST_MEMBERS} WHERE pt.playlist_id = ? ORDER BY pt.position, pt.track_id", (playlist_id,)
            ).fetchall()
            tracks = connection.execute(
                f"""SELECT {TRACK} FROM playlist_tracks pt JOIN tracks t ON t.id = pt.track_id
                WHERE pt.playlist_id = ? AND t.available = 1 ORDER BY pt.position, pt.track_id""", (playlist_id,)
            ).fetchall()
        return {
            **playlist_summary(row, memberships),
            "trackAddedAt": {item["track_id"]: item["added_at"] for item in memberships if item["added_at"]},
            "tracks": [track_payload(track) for track in tracks],
        }

    @staticmethod
    def require_playlist(connection, playlist_id):
        row = connection.execute("""SELECT p.id, p.name, p.added_at, o.cover IS NOT NULL AS custom_cover,
                o.revision AS artwork_revision FROM playlists p LEFT JOIN playlist_options o ON o.id=p.id
                WHERE p.id=? AND p.user_id=viewer_id() AND p.deleted_until IS NULL""", (playlist_id,)).fetchone()
        if not row:
            raise HTTPException(404, "歌单不存在")
        return row

    def create_playlist(self, name, track_id, album_id=None):
        if not name.strip():
            raise HTTPException(422, "请输入歌单名称")
        name = name.strip()
        playlist_id = str(uuid4())
        added_at = now_iso()
        with self.database.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            if track_id:
                self.require_track(connection, track_id)
            connection.execute("INSERT INTO playlists(id,name,added_at,user_id) VALUES (?, ?, ?, viewer_id())", (playlist_id, name, added_at))
            if track_id:
                connection.execute("INSERT INTO playlist_tracks(playlist_id,track_id,position,added_at) VALUES (?, ?, 1, ?)",
                                   (playlist_id, track_id, added_at))
            if album_id:
                self.insert_album(connection, playlist_id, album_id)
        return self.playlist(playlist_id)

    @staticmethod
    def insert_album(connection, playlist_id, album_id):
        album_id = canonical_album(connection, album_id)
        rows = connection.execute(
            f"""SELECT t.id FROM tracks t JOIN track_albums a ON a.track_id=t.id
                WHERE a.album_id=? AND t.available=1 ORDER BY {ALBUM_ORDER}""", (album_id,),
        ).fetchall()
        if not rows:
            raise HTTPException(404, "NAS 曲库没有该专辑")
        index = connection.execute("SELECT COALESCE(MAX(position),0) FROM playlist_tracks WHERE playlist_id=?", (playlist_id,)).fetchone()[0]
        added_at = now_iso()
        connection.executemany("INSERT OR IGNORE INTO playlist_tracks(playlist_id,track_id,position,added_at) VALUES (?,?,?,?)",
                               [(playlist_id, row["id"], index + position, added_at) for position, row in enumerate(rows, 1)])

    def add_album(self, playlist_id, album_id):
        with self.database.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            self.require_playlist(connection, playlist_id)
            self.insert_album(connection, playlist_id, album_id)
        return self.playlist(playlist_id)

    def add_to_playlist(self, playlist_id, track_id):
        with self.database.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            self.require_playlist(connection, playlist_id)
            self.require_track(connection, track_id)
            connection.execute(
                """INSERT OR IGNORE INTO playlist_tracks(playlist_id,track_id,position,added_at)
                SELECT ?, ?, COALESCE(MAX(position), 0) + 1, ?
                FROM playlist_tracks WHERE playlist_id = ?""",
                (playlist_id, track_id, now_iso(), playlist_id),
            )
        return self.playlist(playlist_id)

    def remove_from_playlist(self, playlist_id, track_id):
        with self.database.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            self.require_playlist(connection, playlist_id)
            connection.execute(
                "DELETE FROM playlist_tracks WHERE playlist_id = ? AND track_id = ?", (playlist_id, track_id)
            )
        return self.playlist(playlist_id)

    def delete_playlist(self, playlist_id):
        with self.database.connect() as connection:
            self.require_playlist(connection, playlist_id)
            connection.execute("""UPDATE playlists SET deleted_until=? WHERE id=? AND user_id=viewer_id()
                               AND deleted_until IS NULL""", (time() + PLAYLIST_UNDO_SECONDS, playlist_id))

    def restore_playlist(self, playlist_id):
        with self.database.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            restored = connection.execute("""UPDATE playlists SET deleted_until=NULL
                WHERE id=? AND user_id=viewer_id() AND deleted_until > ?""", (playlist_id, time()))
            if not restored.rowcount:
                self.require_playlist(connection, playlist_id)
        return self.playlist(playlist_id)

    def purge_deleted_playlists(self):
        with self.database.connect() as connection:
            connection.execute("DELETE FROM playlists WHERE deleted_until <= ?", (time(),))

    def edit_playlist(self, playlist_id, name, cover):
        with self.database.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            self.require_playlist(connection, playlist_id)
            if name is not None:
                if not name.strip():
                    raise HTTPException(422, "请输入歌单名称")
                connection.execute("UPDATE playlists SET name=? WHERE id=?", (name.strip(), playlist_id))
            if cover is not None:
                connection.execute("INSERT INTO playlist_options(id,cover,revision) VALUES (?,?,1) ON CONFLICT(id) DO UPDATE SET cover=excluded.cover, revision=playlist_options.revision+1", (playlist_id, cover))
        return self.playlist(playlist_id)

    def order_playlists(self, ids):
        with self.database.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            active = connection.execute("SELECT id FROM playlists WHERE user_id=viewer_id() AND deleted_until IS NULL")
            if len(set(ids)) != len(ids) or set(ids) != {row[0] for row in active}:
                raise HTTPException(409, "歌单已变化，请刷新后重试")
            connection.executemany(
                "INSERT INTO playlist_options(id,position) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET position=excluded.position",
                [(item, position) for position, item in enumerate(ids)],
            )
        return {"playlists": self.playlists()}

    def edit_members(self, playlist_id, ids, expected):
        with self.database.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            self.require_playlist(connection, playlist_id)
            previous_order = [row[0] for row in connection.execute("SELECT track_id FROM playlist_tracks WHERE playlist_id=? ORDER BY position", (playlist_id,))]
            previous = set(previous_order)
            if len(set(ids)) != len(ids) or not set(ids) <= previous or (expected is not None and expected != previous_order):
                raise HTTPException(409, "歌单已变化，请刷新后重试")
            connection.executemany("DELETE FROM playlist_tracks WHERE playlist_id=? AND track_id=?", [(playlist_id, item) for item in previous - set(ids)])
            connection.executemany("UPDATE playlist_tracks SET position=? WHERE playlist_id=? AND track_id=?", [(position, playlist_id, item) for position, item in enumerate(ids)])
        return self.playlist(playlist_id)

    def preferences(self, new_mode=None):
        with self.database.connect() as connection:
            if new_mode:
                connection.execute("UPDATE users SET mode = ? WHERE id = viewer_id()", (new_mode,))
            row = connection.execute("SELECT mode FROM users WHERE id = viewer_id()").fetchone()
        return {"mode": row["mode"]}

    def recent_history(self, limit, cursor, online_track):
        boundary = decode_feed_cursor(cursor, history=True) if cursor is not None else []
        with self.database.connect() as connection:
            # Freeze the last event row at the start of this browse. New plays, even if
            # synced with older timestamps, cannot reorder or remove a record mid-rail.
            snapshot = boundary[2] if boundary else connection.execute(
                "SELECT coalesce(MAX(rowid), 0) FROM history WHERE user_id=viewer_id()"
            ).fetchone()[0]
            tail = "AND (h.played_at, h.id) < (?, ?)" if boundary else ""
            rows = connection.execute(
                f"""WITH ranked AS (
                    SELECT h.*, ROW_NUMBER() OVER (
                        PARTITION BY h.track_id, h.source, h.online_id
                        ORDER BY h.played_at DESC, h.id DESC
                    ) AS position FROM history h WHERE h.user_id=viewer_id() AND h.rowid <= ?
                )
                SELECT {TRACK}, h.id AS event_id, h.played_at, o.song, h.source
                FROM ranked h LEFT JOIN tracks t ON t.id=h.track_id
                LEFT JOIN online_tracks o ON o.source=h.source AND o.id=h.online_id
                WHERE h.position=1 AND (t.available=1 OR o.id IS NOT NULL) {tail}
                ORDER BY h.played_at DESC, h.id DESC LIMIT ?""",
                (snapshot, *boundary[:2], limit + 1),
            ).fetchall()
        tracks = self.history_payload(rows[:limit], online_track)
        last = rows[limit - 1] if len(rows) > limit else None
        return {"tracks": tracks, "total": len(tracks),
                "nextCursor": json.dumps([last["played_at"], last["event_id"], snapshot], ensure_ascii=False) if last else None}

    def play_history(self, limit, offset, online_track):
        relation = """FROM history h LEFT JOIN tracks t ON t.id=h.track_id
            LEFT JOIN online_tracks o ON o.source=h.source AND o.id=h.online_id
            WHERE h.user_id=viewer_id() AND (t.available=1 OR o.id IS NOT NULL)"""
        with self.database.connect() as connection:
            rows = connection.execute(
                f"""SELECT {TRACK}, h.id AS event_id, h.played_at, o.song, h.source
                    {relation} ORDER BY played_at DESC, h.id DESC LIMIT ? OFFSET ?""",
                (limit, offset),
            ).fetchall()
            total = connection.execute(f"SELECT COUNT(*) {relation}").fetchone()[0]
        return {"tracks": self.history_payload(rows, online_track), "total": total}

    @staticmethod
    def history_payload(rows, online_track):
        tracks = []
        for row in rows:
            track = online_track(row["source"], json.loads(row["song"]), include_art=True) if row["source"] else track_payload(row)
            tracks.append(dict(track, playedAt=row["played_at"], historyId=row["event_id"]))
        return tracks

    def record_play(self, track_id, event_id, source=None, played_at=None):
        event_id = event_id or str(uuid4())
        local_id, online_id = (None, track_id) if source else (track_id, None)
        with self.database.connect() as connection:
            if source:
                if not connection.execute("SELECT 1 FROM online_tracks WHERE source=? AND id=?", (source, online_id)).fetchone():
                    raise HTTPException(404, "找不到网络歌曲")
            else:
                self.require_track(connection, track_id)
            connection.execute("""INSERT OR IGNORE INTO history(user_id,id,track_id,source,online_id,played_at)
                VALUES (viewer_id(), ?, ?, ?, ?, ?)""", (event_id, local_id, source, online_id, played_at or now_iso()))
            row = connection.execute("SELECT track_id, source, online_id FROM history WHERE id=? AND user_id=viewer_id()", (event_id,)).fetchone()
            if tuple(row) != (local_id, source, online_id):
                raise HTTPException(409, "该播放记录已存在")
        return {"id": event_id, "trackId": track_id}
