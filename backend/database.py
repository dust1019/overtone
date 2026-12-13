import sqlite3
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import UTC, datetime
from pathlib import Path

viewer = ContextVar('mymusic_viewer', default=None)
ADMIN_ID = 'admin'

SCHEMA = """
CREATE TABLE IF NOT EXISTS account (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    password_hash TEXT NOT NULL,
    mode TEXT NOT NULL DEFAULT 'sequential'
);
CREATE TABLE IF NOT EXISTS sessions (
    digest TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL,
    client TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tracks (
    id TEXT PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    artist TEXT NOT NULL,
    album TEXT NOT NULL,
    searchable TEXT NOT NULL,
    duration_ms INTEGER NOT NULL,
    size INTEGER NOT NULL,
    mtime_ns INTEGER NOT NULL,
    format TEXT NOT NULL,
    bitrate INTEGER,
    lossless INTEGER,
    added_at TEXT NOT NULL,
    available INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS recent_tracks ON tracks (available, added_at DESC, id);
CREATE TABLE IF NOT EXISTS favorites (
    track_id TEXT PRIMARY KEY REFERENCES tracks(id)
);
CREATE TABLE IF NOT EXISTS playlists (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    added_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS playlist_tracks (
    playlist_id TEXT REFERENCES playlists(id) ON DELETE CASCADE,
    track_id TEXT REFERENCES tracks(id),
    position INTEGER NOT NULL,
    PRIMARY KEY (playlist_id, track_id)
);
CREATE TABLE IF NOT EXISTS history (
    id TEXT PRIMARY KEY,
    track_id TEXT NOT NULL REFERENCES tracks(id),
    played_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS recent_history ON history (played_at DESC, id);
CREATE TABLE IF NOT EXISTS online_tracks (
    source TEXT NOT NULL,
    id TEXT NOT NULL,
    song TEXT NOT NULL,
    PRIMARY KEY (source, id)
);
CREATE TABLE IF NOT EXISTS downloads (
    source TEXT NOT NULL,
    id TEXT NOT NULL,
    state TEXT NOT NULL,
    upstream_id INTEGER,
    track_id TEXT REFERENCES tracks(id),
    error TEXT,
    submitted_at INTEGER NOT NULL,
    PRIMARY KEY (source, id),
    FOREIGN KEY (source, id) REFERENCES online_tracks(source, id)
);
CREATE TABLE IF NOT EXISTS source_tracks (
    source TEXT NOT NULL,
    id TEXT NOT NULL,
    track_id TEXT NOT NULL REFERENCES tracks(id),
    PRIMARY KEY (source, id)
);
CREATE INDEX IF NOT EXISTS history_by_track ON history (track_id, played_at);
CREATE TABLE IF NOT EXISTS playlist_options (
    id TEXT PRIMARY KEY REFERENCES playlists(id) ON DELETE CASCADE,
    position INTEGER,
    cover BLOB,
    revision INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS track_edits (
    id TEXT PRIMARY KEY REFERENCES tracks(id),
    title TEXT,
    artist TEXT,
    album TEXT,
    album_artist TEXT,
    lyrics TEXT,
    cover BLOB,
    revision INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS artists (
    id TEXT PRIMARY KEY, identity TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
    merged_into TEXT REFERENCES artists(id), image BLOB, image_version INTEGER NOT NULL DEFAULT 0,
    description TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS albums (
    id TEXT PRIMARY KEY, identity TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
    owner_id TEXT NOT NULL REFERENCES artists(id), release_date TEXT NOT NULL DEFAULT '', release_date_override TEXT,
    image BLOB, image_version INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS album_redirects (
    id TEXT PRIMARY KEY REFERENCES albums(id),
    target_id TEXT NOT NULL REFERENCES albums(id)
);
CREATE TABLE IF NOT EXISTS artist_photos (
    artist_id TEXT PRIMARY KEY REFERENCES artists(id),
    image BLOB,
    checked_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS track_artists (
    track_id TEXT NOT NULL REFERENCES tracks(id),
    artist_id TEXT NOT NULL REFERENCES artists(id),
    position INTEGER NOT NULL, PRIMARY KEY (track_id, artist_id)
);
CREATE INDEX IF NOT EXISTS artist_tracks_idx ON track_artists (artist_id, track_id);
CREATE TABLE IF NOT EXISTS track_albums (
    track_id TEXT PRIMARY KEY REFERENCES tracks(id),
    album_id TEXT NOT NULL REFERENCES albums(id)
);
CREATE INDEX IF NOT EXISTS album_tracks_idx ON track_albums (album_id, track_id);
CREATE TABLE IF NOT EXISTS library_index (
    id INTEGER PRIMARY KEY CHECK (id = 1)
);
"""


def now_iso() -> str:
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


class Database:
    def __init__(self, data_root: Path):
        self.path = data_root / "database" / "mymusic.sqlite3"

    @contextmanager
    def connect(self):
        connection = sqlite3.connect(self.path, timeout=10)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA foreign_keys = ON")
        user_id = viewer.get()
        connection.create_function('viewer_id', 0, lambda: user_id, deterministic=True)
        try:
            with connection:
                yield connection
        finally:
            connection.close()

    def initialize(self):
        self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.path.touch(mode=0o600, exist_ok=True)
        with self.connect() as connection:
            connection.execute("PRAGMA journal_mode = WAL")
            connection.executescript(SCHEMA)
            connection.execute("BEGIN IMMEDIATE")
            columns = {row["name"] for row in connection.execute("PRAGMA table_info(tracks)")}
            additions = {"album_artist": "TEXT NOT NULL DEFAULT ''", "release_date": "TEXT NOT NULL DEFAULT ''",
                         "disc_number": "INTEGER", "track_number": "INTEGER", "lossless": "INTEGER", "tag_version": "INTEGER NOT NULL DEFAULT 0"}
            for column, definition in additions.items():
                if column not in columns:
                    connection.execute(f"ALTER TABLE tracks ADD COLUMN {column} {definition}")
            track_edit_columns = {row["name"] for row in connection.execute("PRAGMA table_info(track_edits)")}
            if "album_artist" not in track_edit_columns:
                connection.execute("ALTER TABLE track_edits ADD COLUMN album_artist TEXT")
            album_columns = {row["name"] for row in connection.execute("PRAGMA table_info(albums)")}
            if "release_date_override" not in album_columns:
                connection.execute("ALTER TABLE albums ADD COLUMN release_date_override TEXT")
            connection.execute("UPDATE account SET mode='sequential' WHERE mode='repeat-all'")
            self.migrate_accounts(connection)
            self.migrate_overtone(connection)

    @staticmethod
    def migrate_overtone(connection):
        additions = {
            'playlists': {'deleted_until': 'REAL'},
            'playlist_tracks': {'added_at': 'TEXT'},
            'downloads': {'updated_at': 'INTEGER', 'requested': 'INTEGER', 'transfer_confirmed': 'INTEGER'},
            'source_tracks': {'track_mtime_ns': 'INTEGER', 'track_size': 'INTEGER'},
        }
        for table, fields in additions.items():
            columns = {row['name'] for row in connection.execute(f'PRAGMA table_info({table})')}
            for name, definition in fields.items():
                if name not in columns:
                    connection.execute(f'ALTER TABLE {table} ADD COLUMN {name} {definition}')
        columns = {row['name'] for row in connection.execute('PRAGMA table_info(sessions)')}
        for name in ('route_key', 'route_family'):
            if name not in columns:
                connection.execute(f'ALTER TABLE sessions ADD COLUMN {name} TEXT')
        connection.execute('CREATE UNIQUE INDEX IF NOT EXISTS sessions_route_key ON sessions(route_key) WHERE route_key IS NOT NULL')
        connection.execute('CREATE INDEX IF NOT EXISTS sessions_route_family ON sessions(route_family) WHERE route_family IS NOT NULL')
        connection.execute('CREATE INDEX IF NOT EXISTS playlists_pending_delete ON playlists(deleted_until) WHERE deleted_until IS NOT NULL')
        connection.execute('''CREATE TABLE IF NOT EXISTS profile_images (
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            kind TEXT NOT NULL CHECK (kind IN ('avatar', 'logo')),
            image BLOB NOT NULL,
            revision TEXT NOT NULL,
            PRIMARY KEY (user_id, kind))''')
        connection.execute('''CREATE TABLE IF NOT EXISTS download_history (
            id INTEGER PRIMARY KEY, activity_at INTEGER NOT NULL, entry TEXT NOT NULL)''')
        connection.execute('''CREATE TABLE IF NOT EXISTS login_activity (
            id INTEGER PRIMARY KEY,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            logged_in_at TEXT NOT NULL,
            ip TEXT,
            platform TEXT NOT NULL,
            entry TEXT NOT NULL)''')
        connection.execute('CREATE INDEX IF NOT EXISTS login_activity_by_user ON login_activity(user_id, id DESC)')

    @staticmethod
    def migrate_accounts(connection):
        connection.execute("""CREATE TABLE IF NOT EXISTS users (
            id TEXT PRIMARY KEY, username TEXT NOT NULL, username_key TEXT NOT NULL UNIQUE,
            mode TEXT NOT NULL DEFAULT 'sequential')""")
        connection.execute("""INSERT OR IGNORE INTO users(id, username, username_key, mode)
            VALUES (?, 'admin', 'admin', COALESCE((SELECT mode FROM account WHERE id=1), 'sequential'))""", (ADMIN_ID,))
        for table in ('sessions', 'playlists'):
            columns = {row['name'] for row in connection.execute(f'PRAGMA table_info({table})')}
            if 'user_id' not in columns:
                if table == 'sessions':
                    connection.execute('DELETE FROM sessions')
                connection.execute(f'ALTER TABLE {table} ADD COLUMN user_id TEXT REFERENCES users(id) ON DELETE CASCADE')
                if table == 'playlists':
                    connection.execute('UPDATE playlists SET user_id=?', (ADMIN_ID,))
        if 'user_id' not in {row['name'] for row in connection.execute('PRAGMA table_info(favorites)')}:
            connection.execute('ALTER TABLE favorites RENAME TO legacy_favorites')
            connection.execute('''CREATE TABLE favorites (
                user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                track_id TEXT NOT NULL REFERENCES tracks(id), PRIMARY KEY(user_id, track_id))''')
            connection.execute('INSERT INTO favorites(rowid,user_id,track_id) SELECT rowid, ?, track_id FROM legacy_favorites', (ADMIN_ID,))
            connection.execute('DROP TABLE legacy_favorites')
        if 'favorited_at' not in {row['name'] for row in connection.execute('PRAGMA table_info(favorites)')}:
            connection.execute('ALTER TABLE favorites ADD COLUMN favorited_at TEXT')
        connection.execute('CREATE INDEX IF NOT EXISTS favorite_time ON favorites(user_id, favorited_at DESC)')
        if 'user_id' not in {row['name'] for row in connection.execute('PRAGMA table_info(history)')}:
            connection.execute('ALTER TABLE history RENAME TO legacy_history')
            connection.execute('''CREATE TABLE history (
                user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                id TEXT NOT NULL, track_id TEXT NOT NULL REFERENCES tracks(id),
                played_at TEXT NOT NULL, PRIMARY KEY(user_id, id))''')
            connection.execute('INSERT INTO history SELECT ?, id, track_id, played_at FROM legacy_history', (ADMIN_ID,))
            connection.execute('DROP TABLE legacy_history')
        if 'online_id' not in {row['name'] for row in connection.execute('PRAGMA table_info(history)')}:
            connection.execute('ALTER TABLE history RENAME TO local_history')
            connection.execute("""CREATE TABLE history (
                user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                id TEXT NOT NULL, track_id TEXT REFERENCES tracks(id), source TEXT, online_id TEXT,
                played_at TEXT NOT NULL, PRIMARY KEY(user_id, id),
                CHECK ((track_id IS NOT NULL AND source IS NULL AND online_id IS NULL) OR
                       (track_id IS NULL AND source IS NOT NULL AND online_id IS NOT NULL)),
                FOREIGN KEY(source, online_id) REFERENCES online_tracks(source, id))""")
            connection.execute("""INSERT INTO history(user_id,id,track_id,played_at)
                SELECT user_id,id,track_id,played_at FROM local_history""")
            connection.execute('DROP TABLE local_history')
        connection.execute('CREATE INDEX IF NOT EXISTS account_history_time ON history(user_id, played_at DESC, id)')
        connection.execute('CREATE INDEX IF NOT EXISTS account_history_track ON history(user_id, track_id, played_at DESC)')
        connection.execute('CREATE INDEX IF NOT EXISTS account_playlists ON playlists(user_id, id)')
        connection.execute('CREATE INDEX IF NOT EXISTS account_sessions ON sessions(user_id)')
        connection.execute('''CREATE TABLE IF NOT EXISTS pending_favorites (
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            source TEXT NOT NULL, song_id TEXT NOT NULL,
            PRIMARY KEY(user_id, source, song_id),
            FOREIGN KEY(source, song_id) REFERENCES online_tracks(source, id))''')
        if 'requested_at' not in {row['name'] for row in connection.execute('PRAGMA table_info(pending_favorites)')}:
            connection.execute('ALTER TABLE pending_favorites ADD COLUMN requested_at TEXT')
