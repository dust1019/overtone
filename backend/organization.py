import hashlib
import json
from collections import defaultdict

from fastapi import HTTPException

from .library import artist_names, normalized, track_payload

UNKNOWN_ARTIST = "未知歌手"
UNKNOWN_ALBUM = "未知专辑"
ARTIST_MEMBERS = """
    SELECT artist_id, track_id, MAX(primary_credit) AS primary_credit FROM (
        SELECT artist_id, track_id, position=0 AS primary_credit FROM track_artists
        UNION ALL SELECT a.owner_id, r.track_id, 0 FROM track_albums r JOIN albums a ON a.id=r.album_id
    ) GROUP BY artist_id, track_id
"""
ALBUM_TRACK_ORDER = ("t.track_number IS NULL", "COALESCE(t.disc_number,1)", "t.track_number", "t.title COLLATE NOCASE", "t.id")
ALBUM_ORDER = ", ".join(ALBUM_TRACK_ORDER)


def canonical_album(connection, album_id):
    row = connection.execute("SELECT target_id FROM album_redirects WHERE id=?", (album_id,)).fetchone()
    return row[0] if row else album_id


def redirect_album(connection, original, target):
    if original == target:
        return
    connection.execute("UPDATE album_redirects SET target_id=? WHERE target_id=?", (target, original))
    connection.execute("INSERT INTO album_redirects VALUES (?,?) ON CONFLICT(id) DO UPDATE SET target_id=excluded.target_id",
                       (original, target))
    old = connection.execute("SELECT * FROM albums WHERE id=?", (original,)).fetchone()
    if old:
        connection.execute("""UPDATE albums SET
            image_version=CASE WHEN image IS NULL AND ? IS NOT NULL THEN image_version+1 ELSE image_version END,
            image=COALESCE(image,?), release_date_override=COALESCE(release_date_override, ?),
            release_date=CASE WHEN release_date='' THEN ? ELSE release_date END
            WHERE id=?""", (old["image"], old["image"], old["release_date_override"], old["release_date"], target))


def merge_duplicate_albums(connection, owner):
    groups = defaultdict(list)
    for album in connection.execute("""SELECT a.* FROM albums a WHERE owner_id=? AND
        EXISTS(SELECT 1 FROM track_albums WHERE album_id=a.id) ORDER BY id""", (owner,)):
        groups[album["identity"].split(":", 1)[1]].append(album)
    for albums in groups.values():
        years = {album["release_date"][:4] for album in albums if album["release_date"]}
        if len(albums) < 2 or len(years) > 1:
            continue
        target = max(albums, key=lambda album: (album["image"] is not None, album["release_date_override"] is not None, bool(album["release_date"])))
        for album in albums:
            if album["id"] != target["id"]:
                connection.execute("UPDATE track_albums SET album_id=? WHERE album_id=?", (target["id"], album["id"]))
                redirect_album(connection, album["id"], target["id"])


def identifier(kind, key):
    return hashlib.sha256(f"{kind}:{key}".encode()).hexdigest()[:32]


def artist_record(connection, name, create=False):
    name = name.strip() or UNKNOWN_ARTIST
    key = normalized(name)
    if create:
        connection.execute("INSERT OR IGNORE INTO artists(id, identity, name) VALUES (?,?,?)",
                           (identifier("artist", key), key, name))
    row = connection.execute("SELECT * FROM artists WHERE identity=?", (key,)).fetchone()
    if row and row["merged_into"]:
        row = connection.execute("SELECT * FROM artists WHERE id=?", (row["merged_into"],)).fetchone()
    return row


def link_track(connection, track_id):
    track = connection.execute(
        """SELECT COALESCE(e.album_artist,t.album_artist) AS album_artist, t.release_date,
           COALESCE(e.artist,t.artist) AS artist, COALESCE(e.album,t.album) AS album, r.album_id AS old_album
           FROM tracks t LEFT JOIN track_edits e ON e.id=t.id LEFT JOIN track_albums r ON r.track_id=t.id WHERE t.id=?""", (track_id,),
    ).fetchone()
    if not track:
        return
    credits = artist_names(track["artist"]) or [UNKNOWN_ARTIST]
    artists = [artist_record(connection, name, create=True) for name in credits]
    album_credits = artist_names(track["album_artist"])
    owner = artist_record(connection, album_credits[0], create=True) if album_credits else artists[0]
    album_name = track["album"].strip() or UNKNOWN_ALBUM
    identity = f'{owner["id"]}:{normalized(album_name)}'
    album = connection.execute(
        """SELECT a.* FROM track_albums r JOIN albums a ON a.id=r.album_id
           WHERE r.track_id=? AND a.owner_id=? AND substr(a.identity,instr(a.identity,':')+1)=?
           AND NOT EXISTS(SELECT 1 FROM album_redirects WHERE id=a.id)""",
        (track_id, owner["id"], normalized(album_name)),
    ).fetchone() or connection.execute(
        """SELECT * FROM albums WHERE (identity=? OR
           (owner_id=? AND substr(identity,instr(identity,':')+1)=?))
           AND NOT EXISTS(SELECT 1 FROM album_redirects WHERE id=albums.id)
           ORDER BY identity=? DESC, id LIMIT 1""",
        (identity, owner["id"], normalized(album_name), identity),
    ).fetchone()
    if not album:
        stale = connection.execute("SELECT id FROM albums WHERE identity=?", (identity,)).fetchone()
        if stale:
            album_id = stale["id"]
            connection.execute("DELETE FROM album_redirects WHERE id=?", (album_id,))
            connection.execute("UPDATE albums SET owner_id=? WHERE id=?", (owner["id"], album_id))
        else:
            album_id = identifier("album", identity)
            connection.execute("INSERT INTO albums(id,identity,name,owner_id,release_date) VALUES (?,?,?,?,?)",
                               (album_id, identity, album_name, owner["id"], track["release_date"]))
    else:
        album_id = album["id"]
        release_date = track["release_date"]
        if release_date and not album["release_date"]:
            connection.execute("UPDATE albums SET release_date=? WHERE id=?", (release_date, album_id))
    connection.execute("DELETE FROM track_artists WHERE track_id=?", (track_id,))
    connection.executemany("INSERT OR IGNORE INTO track_artists VALUES (?,?,?)",
                           [(track_id, artist["id"], position) for position, artist in enumerate(artists)])
    connection.execute(
        "INSERT INTO track_albums VALUES (?,?) ON CONFLICT(track_id) DO UPDATE SET album_id=excluded.album_id",
        (track_id, album_id),
    )
    return track["old_album"], album_id


def redirect_retired_credit(connection, album_id):
    row = connection.execute("""SELECT artist.id, artist.name FROM albums album
        JOIN artists artist ON artist.id=album.owner_id WHERE album.id=? AND artist.merged_into IS NULL
        AND NOT EXISTS(SELECT 1 FROM track_artists WHERE artist_id=artist.id)
        AND NOT EXISTS(SELECT 1 FROM albums a JOIN track_albums r ON r.album_id=a.id WHERE a.owner_id=artist.id)
    """, (album_id,)).fetchone()
    if row:
        credits = artist_names(row["name"])
        if len(credits) > 1 and (primary := artist_record(connection, credits[0])):
            connection.execute("UPDATE artists SET merged_into=? WHERE id=?", (primary["id"], row["id"]))


def link_tracks(connection, track_ids):
    moves = defaultdict(set)
    for track_id in track_ids:
        linked = link_track(connection, track_id)
        if linked:
            old, current = linked
            if old and old != current:
                moves[old].add(current)
    for old, targets in moves.items():
        if len(targets) == 1 and not connection.execute("SELECT 1 FROM track_albums WHERE album_id=?", (old,)).fetchone():
            redirect_album(connection, old, canonical_album(connection, next(iter(targets))))
            redirect_retired_credit(connection, old)


class MusicLibrary:
    def __init__(self, database):
        self.database = database

    @staticmethod
    def canonical_artist(connection, artist_id):
        row = connection.execute("SELECT id, merged_into FROM artists WHERE id=?", (artist_id,)).fetchone()
        if not row:
            raise HTTPException(404, "找不到歌手")
        return row["merged_into"] or row["id"]

    @staticmethod
    def aggregates(kind):
        if kind == "artists":
            return f"""
                SELECT g.id, g.name, g.image_version, g.description,
                       COALESCE(photo.checked_at,0) AS photo_revision,
                       COUNT(DISTINCT CASE WHEN credits.primary_credit THEN t.id END) AS track_count,
                       COUNT(DISTINCT t.id) AS visible_track_count,
                       COUNT(DISTINCT CASE WHEN credits.primary_credit OR album.owner_id=g.id THEN rel.album_id END) AS album_count,
                       MAX(t.added_at) AS added_at,
                       SUM(CASE WHEN credits.primary_credit THEN (SELECT COUNT(*) FROM history WHERE track_id=t.id AND user_id=viewer_id()) ELSE 0 END) AS plays
                FROM artists g
                JOIN ({ARTIST_MEMBERS}) credits ON credits.artist_id=g.id
                JOIN tracks t ON t.id=credits.track_id AND t.available=1
                LEFT JOIN track_albums rel ON rel.track_id=t.id
                LEFT JOIN albums album ON album.id=rel.album_id
                LEFT JOIN artist_photos photo ON photo.artist_id=g.id
                WHERE g.merged_into IS NULL
            """
        return """
            SELECT g.id, g.name, g.image_version, COALESCE(g.release_date_override,g.release_date) AS release_date, owner.id AS owner_id, owner.name AS owner_name,
                   COUNT(t.id) AS track_count, SUM(t.duration_ms) AS duration_ms, MAX(t.added_at) AS added_at,
                   SUM((SELECT COUNT(*) FROM history WHERE track_id=t.id AND user_id=viewer_id())) AS plays
            FROM albums g
            JOIN artists owner ON owner.id=g.owner_id
            JOIN track_albums rel ON rel.album_id=g.id
            JOIN tracks t ON t.id=rel.track_id AND t.available=1
            WHERE 1=1
        """

    @staticmethod
    def summary(kind, row):
        image = f'/api/v1/library/{kind}/{row["id"]}/art?v={row["image_version"]}'
        result = {"id": row["id"], "name": row["name"], "trackCount": row["track_count"], "artUrl": image,
                  "playCount": row["plays"], "addedAt": row["added_at"]}
        if kind == "artists":
            return {**result, "artUrl": f'{image}-{row["photo_revision"]}',
                    "visibleTrackCount": row["visible_track_count"], "albumCount": row["album_count"],
                    "description": row["description"]}
        return {**result, "durationMs": row["duration_ms"], "year": row["release_date"][:4] or None,
                "artist": {"id": row["owner_id"], "name": row["owner_name"]}}

    def browse(self, kind, query="", sort="name", descending=False, limit=36, offset=0, artist_id=None):
        where, parameters = [], []
        sorts = {"name": "name COLLATE NOCASE", "tracks": "track_count", "plays": "plays", "added": "added_at"}
        if kind == "artists":
            alias_match = """OR EXISTS(SELECT 1 FROM artists alias
                WHERE alias.merged_into=g.id AND instr(norm(alias.name), ?) > 0)"""
        else:
            sorts.update(artist="owner_name COLLATE NOCASE", date="release_date")
            alias_match = "OR instr(norm(owner.name), ?) > 0"
        for term in normalized(query).split():
            where.append(f"(instr(norm(g.name), ?) > 0 OR instr(norm(COALESCE((SELECT title FROM track_edits WHERE id=t.id),t.title)), ?) > 0 {alias_match})")
            parameters.extend([term] * 3)
        with self.database.connect() as connection:
            connection.create_function("norm", 1, normalized, deterministic=True)
            if artist_id and kind == "albums":
                canonical = self.canonical_artist(connection, artist_id)
                where.append("(g.owner_id=? OR EXISTS(SELECT 1 FROM track_artists x JOIN track_albums y ON y.track_id=x.track_id JOIN tracks song ON song.id=x.track_id AND song.available=1 WHERE x.artist_id=? AND x.position=0 AND y.album_id=g.id))")
                parameters.extend([canonical, canonical])
            # Filter whole entities so search results retain their full counts.
            sql = self.aggregates(kind) + " GROUP BY g.id"
            if where:
                match = self.aggregates(kind) + "".join(f" AND {item}" for item in where) + " GROUP BY g.id"
                sql = f"SELECT catalog.* FROM ({sql}) AS catalog JOIN ({match}) AS matched ON matched.id=catalog.id"
            order = sorts.get(sort, sorts["name"])
            direction = "DESC" if descending else "ASC"
            unknown_last = "(release_date=''), " if sort == "date" and kind == "albums" else ""
            rows = connection.execute(f"SELECT * FROM ({sql}) ORDER BY {unknown_last}{order} {direction}, id LIMIT ? OFFSET ?",
                                      (*parameters, limit, offset)).fetchall()
            total = connection.execute(f"SELECT COUNT(*) FROM ({sql})", parameters).fetchone()[0]
        return {"items": [self.summary(kind, row) for row in rows], "total": total}

    def detail(self, kind, entity_id):
        with self.database.connect() as connection:
            if kind == "artists":
                entity_id = self.canonical_artist(connection, entity_id)
            else:
                entity_id = canonical_album(connection, entity_id)
            row = connection.execute(f"{self.aggregates(kind)} AND g.id=? GROUP BY g.id", (entity_id,)).fetchone()
        if not row:
            raise HTTPException(404, "NAS 曲库没有该资料")
        return self.summary(kind, row)

    def tracks(self, kind, entity_id, limit, offset, *, sort=None, descending=True):
        from .catalog import TRACK
        summary = self.detail(kind, entity_id)
        if kind == "artists":
            join = f"JOIN ({ARTIST_MEMBERS}) grouping ON grouping.track_id=t.id"
            where = "grouping.artist_id=?"
            order = "t.added_at DESC, t.id"
        else:
            join = "JOIN track_albums grouping ON grouping.track_id=t.id"
            where = "grouping.album_id=?"
            order = ALBUM_ORDER
        if sort == 'track' and kind == 'albums' and descending:
            order = ", ".join(f"{column} DESC" for column in ALBUM_TRACK_ORDER)
        elif sort == 'added':
            direction = 'DESC' if descending else 'ASC'
            order = f't.added_at {direction}, {order}' if kind == 'albums' else f't.added_at {direction}, t.id'
        with self.database.connect() as connection:
            rows = connection.execute(f"SELECT {TRACK} FROM tracks t {join} WHERE t.available=1 AND {where} ORDER BY {order} LIMIT ? OFFSET ?",
                                      (summary["id"], limit, offset)).fetchall()
        return {"tracks": [track_payload(row) for row in rows], "total": summary.get("visibleTrackCount", summary["trackCount"])}

    def match(self, kind, name, artist=None):
        if not name or not normalized(name):
            return None

        with self.database.connect() as connection:
            if kind == "artists":
                row = artist_record(connection, name)
                if row:
                    candidates = [row["id"]]
                else:
                    connection.create_function("norm", 1, normalized, deterministic=True)
                    candidates = [item["id"] for item in connection.execute(
                        "SELECT id FROM artists WHERE merged_into IS NULL AND norm(name)=?", (normalized(name),)
                    )]
            else:
                owner = artist_record(connection, artist) if artist else None
                rows = connection.execute(
                    "SELECT g.id, g.owner_id, g.identity, g.name FROM albums g WHERE EXISTS(SELECT 1 FROM track_albums a JOIN tracks t ON t.id=a.track_id WHERE a.album_id=g.id AND t.available=1)"
                )
                candidates = [row["id"] for row in rows if (not artist or owner and row["owner_id"] == owner["id"])
                              and normalized(name) in {normalized(row["name"]), row["identity"].split(":", 1)[1]}]
        if len(candidates) != 1:
            return None
        try:
            return self.detail(kind, candidates[0])
        except HTTPException as failure:
            if failure.status_code != 404:
                raise
            return None

    def match_albums(self, albums):
        """Get confirmed NAS references for a batch of (name, artist, year) queries.

        A missing key means the metadata is insufficient or ambiguous. A null
        value means a catalog lookup finished without a compatible album.
        """
        queries = {key for key in albums if normalized(key[0]) and normalized(key[1])
                   and key[0] != UNKNOWN_ALBUM and key[1] != UNKNOWN_ARTIST}
        if not queries:
            return {}
        names = {normalized(name) for name, _, _ in queries}
        owners = {normalized(owner) for _, owner, _ in queries}
        with self.database.connect() as connection:
            connection.create_function("norm", 1, normalized, deterministic=True)
            owner_ids = {}
            displayed_owners = defaultdict(set)
            for row in connection.execute(
                """SELECT id, identity, name, merged_into FROM artists
                WHERE identity IN (SELECT value FROM json_each(:lookup)) OR norm(name) IN (SELECT value FROM json_each(:lookup))""",
                {"lookup": json.dumps(sorted(owners))},
            ):
                artist_id = row["merged_into"] or row["id"]
                owner_ids[row["identity"]] = artist_id
                displayed_owners[normalized(row["name"])].add(artist_id)
            local_albums = defaultdict(list)
            for row in connection.execute(
                """SELECT g.id, g.name, g.owner_id, g.image_version,
                   COALESCE(g.release_date_override,g.release_date) AS release_date,
                   substr(g.identity,instr(g.identity,':')+1) AS identity,
                   COUNT(t.id) AS track_count
                FROM albums g JOIN track_albums rel ON rel.album_id=g.id
                  JOIN tracks t ON t.id=rel.track_id AND t.available=1
                WHERE norm(g.name) IN (SELECT value FROM json_each(:lookup))
                   OR substr(g.identity,instr(g.identity,':')+1) IN (SELECT value FROM json_each(:lookup))
                GROUP BY g.id""", {"lookup": json.dumps(sorted(names))},
            ):
                for name in {normalized(row["name"]), row["identity"]}:
                    local_albums[name, row["owner_id"]].append(row)

        matches = {}
        for name, owner, year in queries:
            owner_key = normalized(owner)
            artist_id = owner_ids.get(owner_key)
            if artist_id is None:
                candidates = displayed_owners[owner_key]
                if len(candidates) > 1:
                    continue
                artist_id = next(iter(candidates), None)
            compatible = [row for row in local_albums[normalized(name), artist_id]
                          if not year or not row["release_date"] or row["release_date"][:4] == year]
            if len(compatible) > 1:
                continue
            local = compatible[0] if compatible else None
            matches[name, owner, year] = None if local is None else {
                "id": local["id"], "name": local["name"], "trackCount": local["track_count"],
                "artUrl": f'/api/v1/library/albums/{local["id"]}/art?v={local["image_version"]}',
            }
        return matches

    def edit(self, kind, entity_id, name=None, description=None, image=None, year=None):
        entity_id = self.detail(kind, entity_id)["id"]
        with self.database.connect() as connection:
            if name is not None:
                if not name.strip():
                    raise HTTPException(422, "请输入名称")
                connection.execute(f"UPDATE {kind} SET name=? WHERE id=?", (name.strip(), entity_id))
            if description is not None and kind == "artists":
                connection.execute("UPDATE artists SET description=? WHERE id=?", (description.strip(), entity_id))
            if year is not None and kind == "albums":
                connection.execute("UPDATE albums SET release_date_override=? WHERE id=?", (year, entity_id))
            if image is not None:
                connection.execute(f"UPDATE {kind} SET image=?, image_version=image_version+1 WHERE id=?", (image, entity_id))
        return self.detail(kind, entity_id)

    def image(self, kind, entity_id):
        entity_id = self.detail(kind, entity_id)["id"]
        with self.database.connect() as connection:
            row = connection.execute(f"SELECT image FROM {kind} WHERE id=?", (entity_id,)).fetchone()
        return row[0] if row else None

    def representative_albums(self, artist_id):
        with self.database.connect() as connection:
            return [row["id"] for row in connection.execute(f"""
                SELECT a.id FROM albums a JOIN track_albums r ON r.album_id=a.id
                JOIN ({ARTIST_MEMBERS}) c ON c.track_id=r.track_id
                JOIN tracks t ON t.id=r.track_id AND t.available=1 WHERE c.artist_id=? AND t.album<>''
                GROUP BY a.id ORDER BY a.image IS NULL, a.owner_id<>?,
                   COUNT(*) DESC, a.id LIMIT 3
            """, (artist_id, artist_id))]

    def artist_photo(self, artist_id):
        with self.database.connect() as connection:
            row = connection.execute("SELECT image FROM artist_photos WHERE artist_id=?", (artist_id,)).fetchone()
        return row['image'] if row else None

    def merge(self, original_id, target_id):
        with self.database.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            original = self.canonical_artist(connection, original_id)
            target = self.canonical_artist(connection, target_id)
            if original != target:
                connection.execute(
                    """INSERT INTO track_artists
                       SELECT track_id, ?, position FROM track_artists WHERE artist_id=?
                       ON CONFLICT(track_id,artist_id) DO UPDATE SET position=MIN(track_artists.position, excluded.position)""", (target, original))
                connection.execute("DELETE FROM track_artists WHERE artist_id=?", (original,))
                connection.execute("UPDATE albums SET owner_id=? WHERE owner_id=?", (target, original))
                connection.execute("UPDATE artists SET merged_into=? WHERE id=? OR merged_into=?", (target, original, original))
                merge_duplicate_albums(connection, target)
        return self.detail("artists", target)
