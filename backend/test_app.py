import hashlib
import json
import os
from datetime import UTC, datetime
from pathlib import Path
import time
from urllib.parse import quote
import wave

from fastapi.testclient import TestClient
import httpx
import pytest

from .app import create_app
from . import auth
from .settings import Settings


ADMIN = "admin"
ORIGIN = "http://mymusic.test"
API = "/api/v1"


def wave_file(path):
    with wave.open(str(path), "wb") as stream:
        stream.setparams((1, 2, 8_000, 0, "NONE", "not compressed"))
        stream.writeframes(bytes(16_000))
    timestamp = time.time() - 5
    os.utime(path, (timestamp, timestamp))


@pytest.fixture
def music_app(tmp_path, monkeypatch):
    monkeypatch.setenv("SQMUSIC_TOKEN", "fixture-token")
    settings = Settings(tmp_path / "library", tmp_path / "data", ORIGIN, True, "http://127.0.0.1:18225")
    settings.music_root.mkdir()
    wave_file(settings.music_root / "海岸线.wav")
    (settings.music_root / "海岸线.lrc").write_text("[offset:50]\n[00:01.15]潮汐慢慢退去", encoding="utf-8")
    return create_app(settings), settings


def login(client):
    response = client.post(f"{API}/auth/login", json={"username": ADMIN}, headers={"Origin": ORIGIN})
    assert response.json() == {"authenticated": True, "user": {"id": ADMIN, "username": ADMIN, "role": "admin"}}


def test_login_limit_is_per_ip_and_reports_the_remaining_window(music_app, monkeypatch):
    app, _ = music_app
    clock = 1000.0
    monkeypatch.setattr(auth, "monotonic", lambda: clock)
    endpoint = f"{API}/auth/login"
    unknown = {"username": "不存在"}
    correct = {"username": ADMIN}
    with TestClient(app, base_url=ORIGIN, client=("192.0.2.23", 1000)) as first:
        same_ip = TestClient(app, base_url=ORIGIN, client=("::ffff:192.0.2.23", 1001))
        other = TestClient(app, base_url=ORIGIN, client=("2001:db8::9", 1000))
        assert first.post(endpoint, json={"username": "*"}).status_code == 422
        assert first.post(endpoint, json=unknown).status_code == 401
        clock += 90
        for _ in range(11):
            assert first.post(endpoint, json=unknown).status_code == 401

        blocked = same_ip.post(endpoint, json=correct)
        assert blocked.status_code == 429
        assert blocked.headers["Retry-After"] == "210"
        assert blocked.json()["retryAfter"] == 210
        login(other)

        clock += 209.5
        assert first.post(endpoint, json=correct).json()["retryAfter"] == 1
        clock += 0.5
        login(first)
        for _ in range(12):
            assert first.post(endpoint, json=unknown).status_code == 401


def test_login_activity_requires_admin_and_retains_each_accounts_recent_logins(music_app):
    app, _ = music_app
    endpoint = f"{API}/users/login-activity"
    with TestClient(app, base_url=ORIGIN, client=("192.0.2.10", 1000)) as admin:
        assert admin.get(endpoint).status_code == 401
        login(admin)
        member = admin.post(f"{API}/users", json={"username": "听众"}).raise_for_status().json()
        unused = admin.post(f"{API}/users", json={"username": "新用户"}).raise_for_status().json()

        android = TestClient(app, base_url=ORIGIN, client=("2001:0db8::f", 1000))
        signed_in = android.post(f"{API}/auth/login", json={"username": member["username"]},
                                 headers={"X-MyMusic-Client": "android"}).raise_for_status().json()
        assert android.get(endpoint, headers={"Authorization": f'Bearer {signed_in["token"]}'}).status_code == 403
        for _ in range(20):
            login(admin)

        activity = admin.get(endpoint).raise_for_status()
        assert activity.headers["Cache-Control"] == "no-store"
        entries = {user["id"]: user["logins"] for user in activity.json()["users"]}
        assert len(entries[ADMIN]) == 20
        assert all(event["ip"] == "192.0.2.10" and event["platform"] == "web" for event in entries[ADMIN])
        assert [event["at"] for event in entries[ADMIN]] == sorted((event["at"] for event in entries[ADMIN]), reverse=True)
        assert entries[member["id"]] == [{"at": entries[member["id"]][0]["at"], "ip": "2001:db8::f",
                                         "platform": "android", "entry": "wan"}]
        assert entries[unused["id"]] == []
        assert admin.delete(f"{API}/users/{member['id']}").status_code == 204
        assert member["id"] not in {user["id"] for user in admin.get(endpoint).raise_for_status().json()["users"]}


def test_renaming_a_track_moves_audio_and_lyrics_without_changing_its_id(music_app):
    app, settings = music_app
    before = settings.music_root / "海岸线.wav"
    renamed = settings.music_root / "潮汐之后.wav"
    audio = before.read_bytes()
    lyrics = before.with_suffix(".lrc").read_bytes()

    with TestClient(app, base_url=ORIGIN) as client:
        login(client)
        track = client.get(f"{API}/library").raise_for_status().json()["tracks"][0]
        track_id = track["id"]
        endpoint = f"{API}/tracks/{track_id}"
        client.put(f"{API}/favorites/{track_id}").raise_for_status()

        destination_lyrics = renamed.with_suffix(".lrc")
        destination_lyrics.write_bytes(b"another song's lyrics")
        result = client.patch(endpoint, json={"title": renamed.stem})
        assert result.status_code == 409
        assert before.read_bytes() == audio and not renamed.exists()
        assert before.with_suffix(".lrc").read_bytes() == lyrics
        assert destination_lyrics.read_bytes() == b"another song's lyrics"
        assert client.get(endpoint).raise_for_status().json()["title"] == before.stem
        destination_lyrics.unlink()

        edited = client.patch(endpoint, json={"title": renamed.stem}).raise_for_status().json()
        assert edited["id"] == track_id and edited["favorite"]
        assert edited["title"] == renamed.stem and edited["audioUrl"] == track["audioUrl"]
        assert not before.exists() and not before.with_suffix(".lrc").exists()
        assert renamed.read_bytes() == audio and destination_lyrics.read_bytes() == lyrics
        assert client.get(edited["audioUrl"]).raise_for_status().content == audio
        assert client.get(edited["lyricsUrl"]).raise_for_status().json()["lines"][0]["text"] == "潮汐慢慢退去"

        wave_file(before)
        app.state.sqmusic.library.scan()
        tracks = {row["title"]: row for row in client.get(f"{API}/library").raise_for_status().json()["tracks"]}
        assert tracks[renamed.stem]["id"] == track_id
        assert tracks[renamed.stem]["favorite"]
        assert tracks[before.stem]["id"] != track_id


def test_favorites_default_to_newest_and_preserve_legacy_order(music_app):
    app, settings = music_app
    for title in ("晨雾", "夜航"):
        wave_file(settings.music_root / f"{title}.wav")

    with TestClient(app, base_url=ORIGIN) as client:
        login(client)
        tracks = {track["title"]: track["id"] for track in client.get(f"{API}/library").json()["tracks"]}
        for name in ("海岸线", "晨雾"):
            client.put(f"{API}/favorites/{tracks[name]}").raise_for_status()
        with app.state.sqmusic.database.connect() as connection:
            connection.execute("DROP INDEX favorite_time")
            connection.execute("ALTER TABLE favorites DROP COLUMN favorited_at")

    with TestClient(app, base_url=ORIGIN) as client:
        login(client)

        def favorites(**params):
            return [track["title"] for track in client.get(f"{API}/favorites", params=params).json()["tracks"]]

        assert favorites() == ["晨雾", "海岸线"]
        night, shore = (f"{API}/favorites/{tracks[name]}" for name in ("夜航", "海岸线"))
        client.put(night).raise_for_status()
        client.put(shore).raise_for_status()
        assert favorites() == ["夜航", "晨雾", "海岸线"]
        client.delete(shore).raise_for_status()
        client.put(shore).raise_for_status()
        assert favorites() == ["海岸线", "夜航", "晨雾"]
        assert favorites(limit=1, offset=1) == ["夜航"]
        assert favorites(descending=False) == ['晨雾', '夜航', '海岸线']


def test_playlist_art_follows_original_members_with_readable_covers(music_app):
    import base64

    app, settings = music_app
    image = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==')
    wave_file(settings.music_root / "晨雾.wav")
    wave_file(settings.music_root / "夜航.wav")
    (settings.music_root / "晨雾.png").write_bytes(image)

    with TestClient(app, base_url=ORIGIN) as client:
        login(client)
        tracks = {t["title"]: t["id"] for t in client.get(f"{API}/library").json()["tracks"]}
        first, second, third = (tracks[name] for name in ("海岸线", "晨雾", "夜航"))
        edited = image + b"track edit"
        client.patch(f"{API}/tracks/{third}", json={"cover": base64.b64encode(edited).decode()}).raise_for_status()
        playlist = client.post(f"{API}/playlists", json={"name": "晨间歌单"}).raise_for_status().json()
        endpoint = f"{API}/playlists/{playlist['id']}"
        assert playlist["artUrl"] is None
        for track_id in (first, second, third):
            client.put(f"{endpoint}/tracks/{track_id}").raise_for_status()
        with app.state.sqmusic.database.connect() as connection:
            connection.execute("UPDATE playlist_tracks SET added_at=NULL WHERE playlist_id=?", (playlist["id"],))
        def artwork():
            url = client.get(endpoint).raise_for_status().json()["artUrl"]
            assert client.get(f"{API}/playlists").json()["playlists"][0]["artUrl"] == url
            return url, client.get(url).raise_for_status().content

        url, content = artwork()
        assert content == image
        client.put(f"{endpoint}/order", json={"ids": [third, second, first]}).raise_for_status()
        assert artwork() == (url, image)
        client.delete(f"{endpoint}/tracks/{second}").raise_for_status()
        next_url, content = artwork()
        assert next_url != url and content == edited
        client.put(f"{endpoint}/tracks/{second}").raise_for_status()
        assert artwork()[1] == edited
        client.patch(endpoint, json={"cover": base64.b64encode(image).decode()}).raise_for_status()
        assert artwork()[1] == image


def test_avatar_and_playlist_undo_stay_with_the_account(music_app, monkeypatch):
    import base64

    from . import catalog

    app, _ = music_app
    current_time = 1000
    monkeypatch.setattr(catalog, 'time', lambda: current_time)
    sample_png = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==')
    image = base64.b64encode(sample_png).decode()

    with TestClient(app, base_url=ORIGIN) as client:
        login(client)
        member = client.post(f'{API}/users', json={'username': 'member'}).raise_for_status().json()
        mobile_session = client.post(f'{API}/auth/login', json={'username': member['username']},
                                     headers={'X-MyMusic-Client': 'android'}).raise_for_status().json()
        mobile = {'Authorization': f'Bearer {mobile_session["token"]}'}

        profile = f'{API}/auth/profile'
        with app.state.sqmusic.database.connect() as connection:
            connection.execute("INSERT INTO profile_images VALUES (?,'logo',?,'legacy')", (ADMIN, sample_png))
        admin_profile = client.patch(profile, json={'avatar': image}).raise_for_status().json()['user']
        assert client.get(f'{API}/auth/session').json()['user'] == admin_profile
        assert 'logoUrl' not in admin_profile
        assert client.get(f'{profile}/logo/art').status_code == 404
        assert client.get(admin_profile['avatarUrl']).content == sample_png
        assert client.get(admin_profile['avatarUrl'], headers=mobile).status_code == 404
        member_profile = client.patch(profile, json={'avatar': image}, headers=mobile).raise_for_status().json()['user']
        assert member_profile['avatarUrl'] != admin_profile['avatarUrl']
        assert client.patch(profile, json={'logo': image}).status_code == 422
        assert client.patch(profile, json={'avatar': 'data:image/svg+xml;base64,PHN2Zy8+'}).status_code == 422
        assert client.patch(profile, json={'avatar': None}).raise_for_status().json()['user'].get('avatarUrl') is None
        assert client.get(admin_profile['avatarUrl']).status_code == 404
        assert client.get(member_profile['avatarUrl'], headers=mobile).content == sample_png
        with app.state.sqmusic.database.connect() as connection:
            assert connection.execute("SELECT revision FROM profile_images WHERE kind='logo'").fetchone()[0] == 'legacy'

        track = client.get(f'{API}/library').json()['tracks'][0]
        created = client.post(f'{API}/playlists', json={'name': '待撤销', 'trackId': track['id']}).raise_for_status().json()
        endpoint = f'{API}/playlists/{created["id"]}'
        saved = client.patch(endpoint, json={'cover': image}).raise_for_status().json()
        assert saved['trackAddedAt'] == {track['id']: created['addedAt']}
        assert client.delete(endpoint).status_code == 204
        assert client.get(endpoint).status_code == 404
        assert client.get(saved['artUrl']).status_code == 404
        assert client.get(f'{API}/playlists').json() == {'playlists': []}
        assert client.post(f'{endpoint}/restore', headers=mobile).status_code == 404
        current_time += 8.4
        assert client.post(f'{endpoint}/restore').raise_for_status().json() == saved
        assert client.get(saved['artUrl']).content == sample_png
        assert client.delete(endpoint).status_code == 204
        current_time += 8.5
        assert client.post(f'{endpoint}/restore').status_code == 404
        assert client.get(track['audioUrl']).status_code == 200


def test_nas_entity_reader_has_no_provider_dependency(music_app, monkeypatch):
    from .sqmusic import SQMusic

    app, settings = music_app
    calls = []
    monkeypatch.setattr(SQMusic, 'call', lambda _self, method, path, **kwargs: calls.append(path))

    with TestClient(app, base_url=ORIGIN) as client:
        login(client)
        song = client.get(f'{API}/library').json()['tracks'][0]
        edited = client.patch(f'{API}/tracks/{song["id"]}', json={'artist': 'NAS 歌手', 'album': 'NAS 专辑'}).raise_for_status().json()
        artist_ref = edited['artists'][0]
        album_ref = edited['albumRef']
        for kind, entity_id in [('artists', artist_ref['id']), ('albums', album_ref['id'])]:
            path = f'{API}/library/{kind}/{entity_id}'
            detail = client.get(path).raise_for_status().json()
            assert client.get(f'{path}/tracks', params={'sort': 'added', 'descending': False}).json()['tracks'][0]['id'] == song['id']
            assert client.get(detail['artUrl']).status_code == 404
        assert client.get(f'{API}/library/stats').json() == {
            'total': 1, 'sizeBytes': (settings.music_root / '海岸线.wav').stat().st_size, 'albumCount': 1, 'artistCount': 1,
        }
        assert calls == []


def test_online_entity_matches_nas_in_catalog_order_and_respects_credits(music_app, monkeypatch):
    from .sqmusic import SQMusic

    app, settings = music_app
    tracks = [
        ('online', '缺失的歌曲', '甲', [], 1000),
        ('confirmed', '海岸线', '甲', [], 1000),
        ('different-person', '海岸线', '甲子', [], 1000),
        ('different-time', '海岸线', '甲', ['artist'], 9000),
        ('confirmed', '海岸线', '甲', [], 1000),
        ('same-name-remote-id', '另一首', '甲', ['other'], 1000),
    ]
    songs = [
        {'searchMusicId': source_id, 'musicName': title, 'musicArtists': [name], 'artistsIds': ids, 'musicDuration': duration}
        for source_id, title, name, ids, duration in tracks
    ]
    album = {'albumId': 'album', 'albumName': '合集', 'albumArtist': '甲', 'musics': songs}

    def upstream(_provider, _method, path, **kwargs):
        if path == 'music/artistAlbumById':
            return {'musicArtistsName': '甲', 'albums': [album]}
        if path == 'music/albumInfoById':
            if kwargs['params']['plugName'] == 'kw':
                return {**album, 'musics': [{**song, 'musicDuration': song['musicDuration'] // 1000} for song in songs]}
            return album
        raise AssertionError(path)

    monkeypatch.setattr(SQMusic, 'call', upstream)
    with TestClient(app, base_url=ORIGIN) as client:
        login(client)
        local = client.get(f'{API}/library').json()['tracks'][0]
        endpoint = f'{API}/tracks/{local["id"]}'
        client.patch(endpoint, json={'artist': '甲', 'album': '合集'}).raise_for_status()
        params = {'source': 'fixture', 'id': 'album', 'kind': 'albums'}
        detail = client.get(f'{API}/online/entity', params=params).raise_for_status().json()
        assert [track['id'] for track in detail['tracks']] == [track[0] for track in tracks]
        assert [track['localTrack']['id'] for track in detail['tracks'] if track.get('localTrack')] == [local['id'], local['id']]
        artist_page = client.get(f'{API}/online/entity/artist-tracks', params={'source': 'fixture', 'id': 'artist'}).raise_for_status().json()
        assert [track['id'] for track in artist_page['tracks']] == ['online', 'confirmed', 'different-time']

        provider = app.state.sqmusic
        kuwo = client.get(f'{API}/online/entity', params={**params, 'source': 'kw'}).raise_for_status().json()
        assert [song['durationMs'] for song in kuwo['tracks']] == [row[-1] for row in tracks]
        assert kuwo['tracks'][1]['localTrackId'] == local['id'] and 'localTrackId' not in kuwo['tracks'][3]
        assert provider.track('kw', {'id': 'cached', 'duration': 123, 'fromAlbum': True})['durationMs'] == 123_000
        assert provider.track('kw', {'id': 'search', 'duration': 123_000})['durationMs'] == 123_000
        with provider.database.connect() as connection:
            provider.save_downloaded(connection, 'fixture', 'confirmed', local['id'])
        path = settings.music_root / '海岸线.wav'
        with wave.open(str(path), 'wb') as stream:
            stream.setparams((1, 2, 8_000, 0, 'NONE', 'not compressed'))
            stream.writeframes(bytes(160_000))
        stamp = time.time() - 2
        os.utime(path, (stamp, stamp))
        provider.library.scan()
        updated = client.get(f'{API}/online/entity', params=params).raise_for_status().json()
        assert 'localTrack' not in updated['tracks'][1]


def test_home_feeds_page_past_120_tracks_and_keep_playback_snapshot(music_app):
    app, _ = music_app
    with TestClient(app, base_url=ORIGIN) as client:
        login(client)
        with app.state.sqmusic.database.connect() as connection:
            connection.executemany(
                """INSERT INTO tracks(id,path,title,artist,album,searchable,duration_ms,size,mtime_ns,format,added_at)
                   VALUES(?,?,?,'样本歌手','样本专辑','sample',1000,1,0,'wav','2030-01-01T00:00:00.000Z')""",
                [(f"sample-{i:03}", f"sample-{i}.wav", f"样本 {i}") for i in range(125)],
            )
            connection.executemany(
                "INSERT INTO history(user_id,id,track_id,played_at) VALUES ('admin',? ,? ,'2026-01-01T00:00:00.000Z')",
                [(f"evt-{i:03}", f"sample-{i:03}") for i in range(125)],
            )
        def advance(endpoint, initial):
            ids = [track["id"] for track in initial["tracks"]]
            following = initial["nextCursor"]
            while following:
                page = client.get(f"{API}/{endpoint}", params={"limit": 10, "cursor": following}).raise_for_status().json()
                assert len(page["tracks"]) <= 10
                ids += [track["id"] for track in page["tracks"]]
                assert following != page["nextCursor"]
                following = page["nextCursor"]
            return ids

        first_recent = client.get(f"{API}/library/recent", params={"limit": 10}).raise_for_status().json()
        first_history = client.get(f"{API}/history/recent", params={"limit": 10}).raise_for_status().json()
        assert len(first_history["tracks"]) == len(first_recent["tracks"]) == 10
        client.post(f"{API}/history", json={"id": "played-later", "trackId": "sample-000"}).raise_for_status()
        client.post(f"{API}/history", json={"id": "delayed-offline", "trackId": "sample-000", "playedAt": "2025-12-31T00:00:00Z"}).raise_for_status()
        assert advance("library/recent", first_recent)[:125] == [f"sample-{i:03}" for i in range(125)]
        assert advance("history/recent", first_history) == [f"sample-{i:03}" for i in reversed(range(125))]
        assert client.get(f"{API}/history/recent").json()["tracks"][0]["id"] == "sample-000"
        assert client.get(f"{API}/library/recent", params={"cursor": "bad cursor"}).status_code == 422
        assert client.get(f"{API}/history/recent", params={"cursor": "[[],1,3]"}).status_code == 422


def test_track_download_is_an_authenticated_attachment_with_range_support(music_app):
    app, settings = music_app
    album = settings.music_root / "示例专辑"
    album.mkdir()
    source = (settings.music_root / "海岸线.wav").rename(album / "海岸线.wav")
    expected = source.read_bytes()
    with TestClient(app, base_url=ORIGIN) as client:
        login(client)
        track = client.get(f"{API}/library").raise_for_status().json()["tracks"][0]
        endpoint = f"{API}/tracks/{track['id']}/audio"
        query = {"download": "true", "revision": track["mediaRevision"]}

        attachment = f"attachment; filename*=utf-8''{quote(source.name)}"
        saved = client.get(endpoint, params=query).raise_for_status()
        assert saved.content == expected
        assert saved.headers["Content-Disposition"] == attachment
        assert saved.headers["Cache-Control"] == "private, no-store"

        ranged = client.get(endpoint, params=query, headers={"Range": "bytes=4-19"})
        assert ranged.status_code == 206 and ranged.content == expected[4:20]
        assert ranged.headers["Content-Range"] == f"bytes 4-19/{len(expected)}"
        assert ranged.headers["Content-Disposition"] == attachment

        head = client.head(endpoint, params=query).raise_for_status()
        assert head.content == b"" and head.headers["Content-Length"] == str(len(expected))
        assert head.headers["Content-Disposition"] == attachment
        assert client.get(endpoint, params={**query, "revision": "old"}).status_code == 409

        streamed = client.get(endpoint, params={**query, "download": "false"}).raise_for_status()
        assert streamed.content == expected and "Content-Disposition" not in streamed.headers

        client.cookies.clear()
        assert client.get(endpoint, params=query).status_code == 401
        assert client.head(endpoint, params=query).status_code == 401


def test_library_collections_and_ranges(music_app):
    app, settings = music_app
    with TestClient(app, base_url=ORIGIN) as client:
        assert client.get(f"{API}/library/stats").status_code == 401
        assert client.get("/download/mymusic.apk").status_code == 401
        login(client)
        assert client.get("/download/version.json").status_code == 404
        result = client.get(f"{API}/library", params={"query": "海岸"}).json()
        assert result["total"] == 1
        track = result["tracks"][0]
        track_id = track["id"]
        assert client.get(f"{API}/tracks/{track_id}").json() == track
        audio = client.get(track["audioUrl"], headers={"Range": "bytes=0-15"})
        assert audio.status_code == 206 and audio.content.startswith(b"RIFF") and len(audio.content) == 16
        assert client.get(f"{API}/tracks/{track_id}/audio", params={"revision": "old"}).status_code == 409
        assert client.get(track["lyricsUrl"]).json() == {"lines": [{"timeMs": 1200, "text": "潮汐慢慢退去"}]}
        assert client.put(f"{API}/favorites/{track_id}", headers={"Origin": "http://different.test"}).status_code == 403
        assert client.put(f"{API}/favorites/{track_id}").json() == {"favorite": True}
        playlist = client.post(f"{API}/playlists", json={"name": "海边散步", "trackId": track_id}).json()
        membership = client.put(f"{API}/playlists/{playlist['id']}/tracks/{track_id}")
        assert membership.json()["trackIds"] == [track_id]
        assert client.delete(f"{API}/playlists/{playlist['id']}").status_code == 204
        assert client.get(f"{API}/favorites").json()["total"] == 1
        assert client.patch(f"{API}/preferences", json={"mode": "shuffle"}).json() == {"mode": "shuffle"}
        event = {"id": "test-play", "trackId": track_id}
        client.post(f"{API}/history", json=event)
        client.post(f"{API}/history", json=event)
        assert client.get(f"{API}/history").json()["total"] == 1
        second_play = {"id": "next-play", "trackId": track_id}
        assert client.post(f"{API}/history", json=second_play).status_code == 201
        assert client.get(f"{API}/history/recent").json()["total"] == 1
        assert client.patch(f"{API}/preferences", json={"mode": "repeat-all"}).status_code == 422
        assert client.patch(f"{API}/preferences", json={"mode": "repeat-one"}).json() == {"mode": "repeat-one"}
        technical = client.get(f"{API}/tracks/{track_id}/technical").json()
        assert technical["format"] == "wav" and technical["sampleRate"] == 8000
        original = (settings.music_root / "海岸线.lrc").read_bytes()
        assert client.patch(f"{API}/tracks/{track_id}", json={"artist": "示例艺人", "lyrics": "无时间轴的歌词"}).status_code == 200
        assert client.get(track["lyricsUrl"]).json()["lines"] == [{"timeMs": 0, "text": "无时间轴的歌词", "timed": False}]
        assert client.get(f"{API}/library", params={"query": "示例艺人"}).json()["tracks"][0]["artist"] == "示例艺人"
        assert (settings.music_root / "海岸线.lrc").read_bytes() == original

        first = client.post(f"{API}/playlists", json={"name": "甲", "trackId": track_id}).json()
        other = client.post(f"{API}/playlists", json={"name": "乙"}).json()
        assert client.patch(f"{API}/playlists/{first['id']}", json={"name": "新歌单"}).json()["name"] == "新歌单"
        sorted_lists = client.put(f"{API}/playlists/order", json={"ids": [other["id"], first["id"]]}).json()
        assert [entry["id"] for entry in sorted_lists["playlists"]] == [other["id"], first["id"]]
        assert client.put(f"{API}/playlists/{first['id']}/order", json={"ids": [], "previous": []}).status_code == 409
        updated = client.put(f"{API}/playlists/{first['id']}/order", json={"ids": [], "previous": [track_id]}).json()
        assert updated["trackIds"] == [] and (settings.music_root / "海岸线.wav").exists()


        target = settings.data_root / "releases" / "versions" / "1"
        target.mkdir(parents=True)
        (target / "mymusic.apk").write_bytes(b"test-artifact")
        expected = {
            "versionCode": 1, "versionName": "1.0.0", "publishedAt": "2026-12-05T00:00:00+00:00",
            "notes": "MyMusic test fixture", "sha256": hashlib.sha256(b"test-artifact").hexdigest(),
        }
        (target / "version.json").write_text(json.dumps(expected), encoding="utf-8")
        (target.parent.parent / "mymusic.apk").symlink_to(Path("versions/1/mymusic.apk"))
        assert client.get("/download/version.json").json() == expected
        assert client.get(f"{API}/app-download").json()["size"] == len(b"test-artifact")
        apk = client.get("/download/mymusic.apk")
        assert apk.content == b"test-artifact" and apk.headers["cache-control"] == "private, no-store"
        (target / "version.json").write_text("{}", encoding="utf-8")
        assert client.get("/download/version.json").status_code == 502


def test_windows_downloads_are_authenticated_and_platforms_are_independent(music_app):
    app, settings = music_app
    with TestClient(app, base_url=ORIGIN) as client:
        listing = f"{API}/app-downloads"
        installer = "/download/windows/overtone-setup.exe"
        version = "/download/windows/version.json"
        for url in [listing, installer, version]:
            assert client.get(url).status_code == 401
        assert client.head(installer).status_code == 401
        login(client)
        assert client.get(listing).json() == {
            "android": {"status": "unpublished"}, "windows": {"status": "unpublished"},
        }
        assert client.get(version).status_code == 404
        assert client.head(installer).status_code == 404
        releases = settings.data_root / "releases/windows"
        directory = releases / "versions/1"
        directory.mkdir(parents=True)
        content = b"fixture installer"
        (directory / "overtone-setup.exe").write_bytes(content)
        (releases / "overtone-setup.exe").symlink_to("versions/1/overtone-setup.exe")
        manifest = {
            "versionCode": 1, "versionName": "1.8.0", "publishedAt": "2026-12-10T00:00:00Z",
            "notes": "Windows", "size": len(content), "sha256": hashlib.sha256(content).hexdigest(),
            "signature": "A" * 86 + "==", "downloadPath": installer,
        }
        metadata = directory / "version.json"
        metadata.write_text(json.dumps(manifest), encoding="utf-8")
        assert client.get(version).json() == manifest
        assert client.get(listing).json() == {
            "android": {"status": "unpublished"},
            "windows": {"status": "ready", "versionName": "1.8.0", "size": len(content), "downloadPath": installer},
        }
        exe = client.get(installer)
        assert exe.content == content and exe.headers["cache-control"] == "private, no-store"
        assert client.head(installer).headers["content-length"] == str(len(content))
        for corrupt in [{"size": 100}, {"downloadPath": "/download/mymusic.apk"}, {"signature": ""},
                        {"publishedAt": "2026-12-40T00:00:00Z"}]:
            metadata.write_text(json.dumps({**manifest, **corrupt}), encoding="utf-8")
            assert client.get(version).status_code == 502
            assert client.get(listing).json()["windows"]["status"] == "error"


def test_username_profiles_isolate_data_and_revoke_mobile_sessions(music_app):
    app, _ = music_app
    with TestClient(app, base_url=ORIGIN) as client:
        login(client)
        track = client.get(f"{API}/library").json()["tracks"][0]
        track_id = track["id"]
        client.put(f"{API}/favorites/{track_id}").raise_for_status()
        client.post(f"{API}/history", json={"trackId": track_id, "id": "play-1"}).raise_for_status()
        playlist = client.post(f"{API}/playlists", json={"name": "私有歌单", "trackId": track_id}).json()
        member = client.post(f"{API}/users", json={"username": "听众"}).raise_for_status().json()
        native = client.post(f"{API}/auth/login", json={"username": "听众"},
                             headers={"X-MyMusic-Client": "android"}).raise_for_status().json()
        headers = {"Authorization": f"Bearer {native['token']}"}
        assert client.get(f"{API}/auth/session", headers=headers).json()["user"] == member
        assert client.get(f"{API}/favorites", headers=headers).json()["total"] == 0
        assert client.get(f"{API}/history", headers=headers).json()["total"] == 0
        assert client.get(f"{API}/playlists", headers=headers).json()["playlists"] == []
        assert not client.get(f"{API}/tracks/{track_id}", headers=headers).json()["favorite"]
        assert client.get(f"{API}/playlists/{playlist['id']}", headers=headers).status_code == 404
        assert client.delete(f"{API}/playlists/{playlist['id']}", headers=headers).status_code == 404
        assert client.get(f"{API}/users", headers=headers).status_code == 403
        assert client.delete(f"{API}/users/{member['id']}").status_code == 204
        assert client.get(f"{API}/auth/session", headers=headers).status_code == 401
        assert client.get(track["audioUrl"]).status_code == 200
        assert client.get(f"{API}/favorites").json()["total"] == 1


def test_kuwo_preview_streams_without_the_default_media_user_agent(music_app, monkeypatch):
    import socket

    app, settings = music_app
    sample = (settings.music_root / "海岸线.wav").read_bytes()
    song = {"id": "song", "name": "试听曲目", "artistName": ["示例艺人"], "brTypes": ["KW_FLAC_2000"]}
    media_requests = []
    original_lookup = socket.getaddrinfo

    def lookup(host, *args, **kwargs):
        if host == "kw-er.kuwo.cn":
            return original_lookup("93.184.215.14", *args, **kwargs)
        return original_lookup(host, *args, **kwargs)

    def fixture_provider(request):
        data = {
            "/api/config/getOption": [{"value": "kw", "label": "酷我音乐"}],
            "/api/music/searchSong": {"records": [song], "searchTotal": 1},
            "/api/music/getDownloadUrl": {"url": "http://kw-er.kuwo.cn/fixture"},
        }
        return httpx.Response(200, json={"code": 200, "data": data[request.url.path]})

    def fixture_media(request):
        media_requests.append(request.headers["range"])
        if "user-agent" in request.headers:
            return httpx.Response(403)
        assert "sqmusic" not in request.headers and "authorization" not in request.headers
        first, last = map(int, request.headers["range"].removeprefix("bytes=").split("-"))
        data = sample[first:last + 1]
        return httpx.Response(206, headers={
            "Content-Type": "application/octet-stream",
            "Content-Range": f"bytes {first}-{last}/{len(sample)}",
            "Content-Length": str(len(data)),
        }, stream=httpx.ByteStream(data))

    monkeypatch.setattr(socket, "getaddrinfo", lookup)
    with TestClient(app, base_url=ORIGIN) as client:
        provider = app.state.sqmusic
        provider.client.close()
        provider.client = httpx.Client(transport=httpx.MockTransport(fixture_provider))
        provider.media_client.close()
        provider.media_client = httpx.Client(transport=httpx.MockTransport(fixture_media))
        login(client)
        client.get(f"{API}/online/search", params={"source": "kw", "query": "试听"}).raise_for_status()
        preview = client.post(f"{API}/online/preview", json={"source": "kw", "id": "song"}).raise_for_status().json()
        response = client.get(preview["audioUrl"], headers={"Range": "bytes=16-63"}).raise_for_status()
        assert (response.status_code, response.headers["content-type"], response.content) == (206, "audio/wav", sample[16:64])
        assert media_requests == ["bytes=0-4095", "bytes=16-63"]


def test_sqmusic_download_recovers_and_requires_indexing(music_app, monkeypatch):
    app, settings = music_app
    import backend.library as library_module

    original_tags = library_module.read_tags
    download_title = "试听曲目 (Live)"
    download_path = settings.music_root / f"{download_title}.wav"

    def tags(path):
        return (download_title, "示例艺人", "示例专辑", 1000, 128) if path == download_path else original_tags(path)

    monkeypatch.setattr(library_module, "read_tags", tags)
    song = {"id": "song", "name": f"{download_title}-《示例剧集》电视剧片尾曲|《示例节目》综艺节目插曲",
            "artistName": ["示例艺人"], "albumName": "示例专辑", "duration": 1000, "brTypes": ["mp3", "wav"]}
    state = {"status": "waiting", "submissions": 0, "retries": 0}
    qualities = []
    sample = (settings.music_root / "海岸线.wav").read_bytes()

    def fixture_provider(request):
        path = request.url.path.removeprefix("/api/")
        responses = {
            "config/getOption": [{"value": "fixture", "label": "测试音乐源"}],
            "config/getConfigList": [
                {"configKey": "system.file.exist.not.download", "configValue": "true"},
                {"configKey": "system.download.path", "configValue": "/music"},
            ],
            "music/searchSong": {"records": [song], "searchTotal": 1},
            "music/getLyric": "[00:01.00]试听歌词",
            "download/downloadSong": {"id": 42},
            "task/refreshTask": True,
            "task/list": {"records": [{"id": 42, "downloadMusicId": "song", "downloadStatus": state["status"]}], "pages": 1},
        }
        if path == "music/getDownloadUrl":
            quality = json.loads(request.content)["brType"]
            qualities.append(quality)
            return httpx.Response(200, json={"code": 200, "data": {"url": f"/api/proxy/{quality}"}})
        if path == "download/downloadSong":
            assert json.loads(request.content) == {**song, "plugName": "fixture", "name": download_title}
            state["submissions"] += 1
        if path == "task/list":
            assert json.loads(request.content)["downloadMusicname"] == download_title
        if path == "task/refreshTask":
            state["retries"] += 1
        return httpx.Response(200, json={"code": 200, "data": responses[path]})

    def fixture_media(request):
        if request.url.path.endswith("/mp3"):
            return httpx.Response(200, stream=httpx.ByteStream(b"<html>expired</html>"))
        if qualities.count("wav") == 1:
            return httpx.Response(403)
        if byte_range := request.headers.get("range"):
            first, last = map(int, byte_range.removeprefix("bytes=").split("-"))
            if first >= len(sample):
                return httpx.Response(416, headers={"Content-Range": f"bytes */{len(sample)}"})
            last = min(last, len(sample) - 1)
            headers = {"Content-Type": "application/octet-stream", "Content-Range": f"bytes {first}-{last}/{len(sample)}",
                       "Content-Length": str(last - first + 1), "Accept-Ranges": "bytes"}
            return httpx.Response(206, headers=headers, stream=httpx.ByteStream(b"" if request.method == "HEAD" else sample[first:last + 1]))
        return httpx.Response(200, stream=httpx.ByteStream(sample))

    with TestClient(app, base_url=ORIGIN) as client:
        provider = app.state.sqmusic
        provider.client.close()
        provider.client = httpx.Client(transport=httpx.MockTransport(fixture_provider))
        provider.media_client.close()
        provider.media_client = httpx.Client(transport=httpx.MockTransport(fixture_media))
        login(client)
        search = client.get(f"{API}/online/search", params={"source": "fixture", "query": "试听"})
        assert search.json()["tracks"][0]["downloadStatus"] == "idle"
        history_event = {"id": "remote-play-1", "trackId": "song", "source": "fixture", "playedAt": "2026-09-01T00:00:00Z"}
        for _ in range(2):
            client.post(f"{API}/history", json=history_event).raise_for_status()
        local_id = client.get(f"{API}/library").json()["tracks"][0]["id"]
        client.post(f"{API}/history", json={"trackId": local_id, "playedAt": "2026-09-02T00:00:00Z"}).raise_for_status()
        mixed = client.get(f"{API}/history/recent").raise_for_status().json()["tracks"]
        assert [track["id"] for track in mixed] == [local_id, "song"]
        assert mixed[1]["source"] == "fixture" and mixed[1]["title"] == search.json()["tracks"][0]["title"]
        assert client.get(f"{API}/history").json()["total"] == 2
        replay = {**history_event, "id": "remote-play-2", "playedAt": "2026-09-03T00:00:00Z"}
        client.post(f"{API}/history", json=replay).raise_for_status()
        mixed = client.get(f"{API}/history/recent").json()["tracks"]
        assert [track["id"] for track in mixed] == ["song", local_id]
        assert client.get(f"{API}/history").json()["total"] == 3
        assert client.post(f"{API}/history", json={**replay, "ownerId": "other"}).status_code == 409
        body = {"source": "fixture", "id": "song"}
        preview = client.post(f"{API}/online/preview", json=body).raise_for_status().json()
        assert preview["audioUrl"].startswith(f"{API}/online/audio?")
        assert preview["quality"] == "wav" and qualities == ["mp3", "wav", "wav"]
        response = client.get(preview["audioUrl"], headers={"Range": "bytes=32-63"})
        assert (response.status_code, response.headers["content-type"], response.content) == (206, "audio/wav", sample[32:64])
        head = client.head(preview["audioUrl"], headers={"Range": "bytes=32-63"})
        assert head.status_code == 206 and head.headers["content-range"] == response.headers["content-range"]
        unsatisfied = client.get(preview["audioUrl"], headers={"Range": "bytes=50000-50100"})
        assert unsatisfied.status_code == 416 and unsatisfied.headers["content-range"] == f"bytes */{len(sample)}"
        assert client.post(f"{API}/online/preview", json={**body, "excludedQualities": ["wav"]}).status_code == 422
        assert client.get(preview["lyricsUrl"]).json()["lines"][0]["text"] == "试听歌词"
        assert client.post(f"{API}/downloads", json=body).json()["status"] == "downloading"
        assert client.post(f"{API}/downloads", json=body).json()["status"] == "downloading"
        assert state["submissions"] == 1
        state["status"] = "error"
        provider.reconcile()
        assert client.get(f"{API}/downloads").json()["downloads"][0]["status"] == "failed"
        state["status"] = "waiting"
        client.post(f"{API}/downloads", json=body)
        assert state["retries"] == 1
        state["status"] = "success"
        assert provider.reconcile()
        indexing = client.get(f"{API}/downloads").json()["downloads"][0]
        assert indexing["status"] == "downloading" and indexing["stage"] == "indexing"
        assert "trackId" not in indexing
        wave_file(download_path)
        provider.library.scan()
        provider.reconcile()
        downloaded = client.get(f"{API}/downloads").json()["downloads"][0]
        assert downloaded["status"] == "downloaded"
        download_details = client.get(f'{API}/downloads?details=true').json()
        detail = download_details['downloads'][0]
        assert detail['requested'] and detail['transferConfirmed'] and detail['stage'] == 'downloaded'
        assert detail['title'] == download_title and detail['sizeBytes'] > 0 and detail['format'] == 'wav'
        assert detail['submittedAt'].endswith('Z') and detail['updatedAt'].endswith('Z')
        assert [item['status'] for item in download_details['history']] == ['downloaded', 'failed']
        assert len({item['historyId'] for item in download_details['history']}) == 2
        assert client.get(f"{API}/tracks/{downloaded['trackId']}").json()["title"] == download_title
        download_path.unlink()
        provider.library.scan()
        assert client.get(f"{API}/downloads").json()["downloads"] == [{**body, "status": "idle"}]
        after_removal = client.get(f'{API}/downloads?details=true').json()['downloads'][0]
        assert after_removal['status'] == 'idle' and after_removal['stage'] == 'downloaded' and after_removal['transferConfirmed']
        state["status"] = "waiting"
        assert client.post(f"{API}/downloads", json=body).json()["status"] == "downloading"
        assert state["submissions"] == 2
        assert client.get(f'{API}/downloads?details=true').json()['history'] == download_details['history']


@pytest.mark.parametrize(("title", "expected"), [
    ("歌曲（《剧集》电视剧主题曲）", "歌曲"),
    ("歌曲-电影《电影名》插曲", "歌曲"),
    ("歌曲 (伴奏)", "歌曲 (伴奏)"),
    ("歌曲 - 《另一首歌》国语版", "歌曲 - 《另一首歌》国语版"),
    ("《剧集》片尾曲", "《剧集》片尾曲"),
])
def test_download_title_preserves_song_names_and_versions(title, expected):
    from .library import without_screen_credits

    assert without_screen_credits(title) == expected


def test_structured_library_reindexes_preserves_ids_and_links(music_app):
    from mutagen.id3 import TALB, TDRC, TIT2, TPE1, TPE2, TPOS, TRCK
    from mutagen.wave import WAVE

    app, settings = music_app
    entries = [
        ("说谎者（为何我要说谎） - 池袋西口", None, [], "池袋西口", "1/2", "2/2"),
        ("错误的文件名", "潮汐", ["静海", "池袋西口"], "池袋西口", "1", "01/2"),
        ("现场版", "潮汐（现场版）", ["静海"], "静海", "1", "1"),
        ("英文别名", "异乡", ["Ikebukuro West"], "Ikebukuro West", "2", "1"),
    ]
    for path, title, artists, owner, disc, number in entries:
        audio = settings.music_root / f"{path}.wav"
        wave_file(audio)
        tagged = WAVE(audio)
        tagged.add_tags()
        for item in (TALB(encoding=3, text=["同名专辑"]), TDRC(encoding=3, text=["2021"]),
                     TPE2(encoding=3, text=[owner]), TPOS(encoding=3, text=[disc]), TRCK(encoding=3, text=[number])):
            tagged.tags.add(item)
        if title:
            tagged.tags.add(TIT2(encoding=3, text=[title]))
        if artists:
            tagged.tags.add(TPE1(encoding=3, text=artists))
        tagged.save()
        timestamp = time.time() - 5
        os.utime(audio, (timestamp, timestamp))

    def details(client):
        return client.get(f"{API}/library/artists", params={"query": "池袋西口"}).raise_for_status().json()["items"][0]

    with TestClient(app, base_url=ORIGIN) as client:
        login(client)
        artist = details(client)
        assert artist["trackCount"] == 1 and artist["visibleTrackCount"] == 2
        albums = client.get(f"{API}/library/albums", params={"artistId": artist["id"]}).raise_for_status().json()
        album = albums["items"][0]
        assert album["artist"]["id"] == artist["id"] and album["year"] == "2021"
        album_path = f"{API}/library/albums/{album['id']}"
        tracks = client.get(f"{album_path}/tracks").raise_for_status().json()["tracks"]
        assert [(track["title"], track["trackNumber"]) for track in tracks] == [("潮汐", 1), ("说谎者（为何我要说谎）", 2)]
        keyword = {"query": "袋西", "limit": 1}
        first = client.get(f"{API}/library", params=keyword).raise_for_status().json()
        second = client.get(f"{API}/library", params={**keyword, "offset": 1}).raise_for_status().json()
        assert first["total"] == second["total"] == 2
        assert {first["tracks"][0]["id"], second["tracks"][0]["id"]} == {track["id"] for track in tracks}
        assert client.get(f"{API}/library", params={**keyword, "field": "title"}).raise_for_status().json()["total"] == 0
        for descending in (False, True):
            pages = [client.get(f"{album_path}/tracks", params={
                "sort": "track", "descending": descending, "offset": offset, "limit": 1,
            }).raise_for_status().json() for offset in range(2)]
            assert [page["tracks"][0]["id"] for page in pages] == [track["id"] for track in (tracks[::-1] if descending else tracks)]
        assert [item["name"] for item in tracks[0]["artists"]] == ["静海", "池袋西口"]
        assert tracks[1]["artists"] == [{"id": artist["id"], "name": "池袋西口"}]
        assert client.get(f"{API}/library/albums", params={"query": "同名专辑"}).raise_for_status().json()["total"] == 3
        playlist = client.post(f"{API}/playlists", json={"name": "整张专辑", "albumId": album["id"]}).raise_for_status().json()
        patched = client.patch(album_path, json={"year": "2001", "name": "夜色 ｎｉｇｈｔ"}).raise_for_status().json()
        assert patched["year"] == "2001"
        assert client.get(f"{API}/library", params={"query": "night"}).raise_for_status().json()["total"] == 2
        assert client.get(f"{API}/library", params={"query": "静海 night"}).raise_for_status().json()["total"] == 1
        expected = [track["id"] for track in tracks]
        assert playlist["trackIds"] == expected
        retry = client.put(f"{API}/playlists/{playlist['id']}/albums/{album['id']}").raise_for_status().json()
        assert retry["trackIds"] == expected
        client.put(f"{API}/favorites/{tracks[1]['id']}").raise_for_status()
        client.patch(f"{API}/tracks/{tracks[1]['id']}", json={"title": "手动修正的歌名"}).raise_for_status()
        assert client.get(f"{API}/library", params={"query": "修正的歌"}).raise_for_status().json()["tracks"][0]["id"] == tracks[1]["id"]
        alias = client.get(f"{API}/library/match", params={"kind": "artists", "name": "Ikebukuro West"}).raise_for_status().json()["entity"]
        alias_album = client.get(f"{API}/library/albums", params={"artistId": alias["id"]}).json()["items"][0]
        merged = client.post(f"{API}/library/artists/{alias['id']}/merge", json={"targetId": artist["id"]}).raise_for_status().json()
        assert merged["trackCount"] == 2 and merged["visibleTrackCount"] == 3
        assert client.get(f"{API}/library/artists/{alias['id']}").json()["id"] == artist["id"]
        assert client.get(f"{API}/library/albums/{alias_album['id']}").json()["id"] == album["id"]

    import sqlite3
    with sqlite3.connect(settings.data_root / "database" / "mymusic.sqlite3") as connection:
        connection.execute("UPDATE tracks SET tag_version=0, title='错误索引', artist='错误索引' WHERE id=?", (tracks[1]["id"],))
        connection.execute("UPDATE account SET mode='repeat-all'")
    with TestClient(create_app(settings), base_url=ORIGIN) as client:
        login(client)
        corrected = client.get(f"{API}/tracks/{tracks[1]['id']}").raise_for_status().json()
        assert corrected["title"] == "手动修正的歌名" and corrected["artist"] == "池袋西口"
        assert corrected["favorite"] and corrected["albumRef"]["id"] == album["id"]
        assert client.get(album_path).json()["year"] == "2001"
        assert client.get(f"{API}/preferences").json() == {"mode": "sequential"}



def test_lan_web_login_and_native_separate_scope(music_app):
    from dataclasses import replace

    _, settings = music_app
    lan = "http://192.168.50.20:38222"
    wan = "https://mymusic.test"
    app = create_app(replace(settings, origin=wan, lan_origin=lan, insecure_dev=False))
    with TestClient(app, base_url=wan, client=("10.0.0.84", 46000)) as client:
        connection_endpoint = API + "/connection"
        origins = {"lan": lan, "wan": wan, "p2p": None}
        assert client.get(wan + connection_endpoint).status_code == 401
        for browser_origin, target, expected_lan in ((wan, lan, True), (lan, wan, False)):
            probe = client.get(target + "/healthz", headers={"Origin": browser_origin})
            assert probe.json() == {"status": "ok", "service": "mymusic", "lan": expected_lan}
            assert probe.headers["access-control-allow-origin"] == browser_origin
            assert probe.headers["vary"] == "Origin"
            assert "access-control-allow-credentials" not in probe.headers
            assert "access-control-allow-origin" not in client.get(target + "/healthz", headers={"Origin": "https://other.test"}).headers
        credentials = {"username": ADMIN}
        valid = client.post(lan + API + "/auth/login", json=credentials, headers={"Origin": lan})
        assert valid.status_code == 200 and "mymusic_lan_session=" in valid.headers["set-cookie"]
        assert "Secure" not in valid.headers["set-cookie"] and "HttpOnly" in valid.headers["set-cookie"]
        assert client.get(lan + API + "/auth/session").status_code == 200
        config = client.get(lan + connection_endpoint).raise_for_status()
        assert config.json() == {"active": "lan", "origins": origins}
        assert "access-control-allow-origin" not in config.headers
        cross_origin_config = client.get(lan + connection_endpoint, headers={"Origin": wan})
        assert "access-control-allow-origin" not in cross_origin_config.headers
        assert client.get(wan + API + "/auth/session").status_code == 401
        assert client.post(lan + API + "/auth/login", json=credentials, headers={"Origin": "http://different.test"}).status_code == 403
        assert client.get(lan + "/healthz").json()["lan"]
        assert not client.get(wan + "/healthz").json()["lan"]
        secure = client.post(wan + API + "/auth/login", json=credentials, headers={"Origin": wan})
        assert "Secure" in secure.headers["set-cookie"]

        # Lucky can accept the public HTTPS request and forward to Caddy with
        # the LAN Host. Origin is present on login and absent on same-origin GET.
        forwarded = {"Host": "192.168.50.20:38222", "Origin": wan}
        proxied_login = client.post(wan + API + "/auth/login", json=credentials, headers=forwarded)
        assert proxied_login.status_code == 200
        public_cookie = proxied_login.headers["set-cookie"]
        assert public_cookie.startswith("mymusic_session=") and "Secure" in public_cookie
        headers = {"Host": forwarded["Host"], "Cookie": public_cookie.split(";", 1)[0]}
        assert client.get(wan + API + "/auth/session", headers=headers).status_code == 200
        assert client.get(wan + connection_endpoint, headers=headers).json() == {"active": "wan", "origins": origins}
        assert client.post(wan + API + "/auth/logout", headers={**headers, "Origin": "https://different.test"}).status_code == 401
        assert client.post(wan + API + "/auth/logout", headers={**headers, "Origin": wan}).status_code == 200
        assert client.get(lan + API + "/auth/session").status_code == 200
        android = client.post(wan + API + "/auth/login", json=credentials, headers={"X-MyMusic-Client": "android"}).json()
        remote = {"Authorization": "Bearer " + android["token"]}
        local = client.post(wan + API + "/auth/lan-session", headers=remote).raise_for_status().json()
        local_header = {"Authorization": "Bearer " + local["token"]}
        assert client.get(wan + API + "/auth/session", headers=local_header).status_code == 401
        via_proxy = {"Host": forwarded["Host"], "X-MyMusic-Client": "android", "X-MyMusic-Route": "wan"}
        assert client.get(wan + API + "/auth/session", headers={**via_proxy, **remote}).status_code == 200
        assert client.get(wan + API + "/auth/session", headers={**via_proxy, **local_header}).status_code == 401
        assert client.get(lan + API + "/auth/session", headers=remote).status_code == 401
        assert client.get(lan + API + "/auth/session", headers=local_header).status_code == 200
        assert client.post(lan + API + "/auth/lan-session", headers=local_header).status_code == 403
        assert client.post(lan + API + "/auth/logout", headers={"Origin": lan}).status_code == 200
        assert client.get(lan + API + "/auth/session").status_code == 401


def test_native_routes_exchange_separate_credentials_and_revoke_the_pair(music_app):
    from dataclasses import replace
    from hashlib import sha256

    _, settings = music_app
    lan = "http://192.168.50.20:38222"
    wan = "https://mymusic.test"
    app = create_app(replace(settings, origin=wan, lan_origin=lan, insecure_dev=False))
    with TestClient(app, base_url=wan, client=("10.0.0.84", 46000)) as client:
        login = API + "/auth/login"
        session = API + "/auth/session"
        exchange = API + "/auth/wan-session"
        android = {"X-MyMusic-Client": "android"}
        android_wan = {**android, "X-MyMusic-Route": "wan"}
        key = "a7" * 32
        commitment = sha256(key.encode()).hexdigest()
        account = {"username": ADMIN}
        local_login = client.post(lan + login, json=account, headers={**android, "X-MyMusic-Route-Key": commitment})
        local = {"Authorization": "Bearer " + local_login.raise_for_status().json()["token"]}
        assert client.get(lan + session, headers=local).status_code == 200
        assert client.get(wan + session, headers={**android_wan, **local}).status_code == 401
        assert client.post(wan + exchange, json={"key": commitment}, headers=android_wan).status_code == 401
        assert client.post(wan + exchange, json={"key": key}, headers=android).status_code == 403
        # This proxy forwards the public request with the LAN Host.
        remote_headers = {**android_wan, "Host": "192.168.50.20:38222"}
        token = client.post(wan + exchange, json={"key": key}, headers=remote_headers).raise_for_status().json()["token"]
        remote = {"Authorization": "Bearer " + token}
        assert client.get(wan + session, headers={**remote_headers, **remote}).json()["user"]["id"] == "admin"
        assert client.get(lan + session, headers=remote).status_code == 401
        assert client.post(wan + API + "/auth/logout", headers={**remote_headers, **remote}).status_code == 200
        assert client.get(lan + session, headers=local).status_code == 401
        assert client.post(wan + exchange, json={"key": key}, headers=remote_headers).status_code == 401

        desktop = {"X-MyMusic-Client": "desktop", "Origin": wan}
        local_desktop = {**desktop, "Origin": lan}
        desktop_key = "c8" * 32
        direct = client.post(lan + login, json=account, headers={
            **local_desktop, "X-MyMusic-Route-Key": sha256(desktop_key.encode()).hexdigest(),
        }).raise_for_status()
        assert direct.headers["set-cookie"].startswith("mymusic_lan_session=")
        assert client.post(wan + exchange, json={"key": desktop_key}, headers=android_wan).status_code == 401
        paired = client.post(wan + exchange, json={"key": desktop_key}, headers=desktop).raise_for_status()
        assert paired.headers["set-cookie"].startswith("mymusic_session=")
        assert "Secure" in paired.headers["set-cookie"] and "HttpOnly" in paired.headers["set-cookie"]
        assert client.get(wan + session).json()["user"]["id"] == "admin"
        assert client.post(lan + API + "/auth/logout", headers=local_desktop).status_code == 200
        assert client.get(wan + session).status_code == 401

        client.post(wan + login, json=account, headers=desktop).raise_for_status()
        assert client.post(wan + API + "/auth/lan-session", headers={"Origin": wan}).status_code == 403
        issued = client.post(wan + API + "/auth/lan-session", headers=desktop).raise_for_status()
        assert issued.headers["set-cookie"].startswith("mymusic_lan_session=")
        assert "Secure" in issued.headers["set-cookie"] and "Path=/api/v1/auth/lan-session" in issued.headers["set-cookie"]
        cookie = issued.headers["set-cookie"].split(";", 1)[0]
        assert client.get(lan + session, headers={"Cookie": cookie}).json()["user"]["id"] == "admin"
        assert client.post(wan + API + "/auth/logout", headers=desktop).status_code == 200
        assert client.get(lan + session, headers={"Cookie": cookie}).status_code == 401


def test_album_queue_skips_local_and_deduplicates_single_requests(music_app, monkeypatch):
    app, _ = music_app
    from backend.sqmusic import SQMusic

    songs = [
        {"id": "present", "name": "海岸线", "artistName": ["示例艺人"], "albumName": "示例专辑", "duration": 1000},
        {"id": "missing", "name": "另一首", "artistName": ["示例艺人"], "albumName": "示例专辑", "duration": 1000},
        {"id": "external", "name": "外部下载", "artistName": ["示例艺人"], "albumName": "示例专辑", "duration": 1000},
        {"id": "external-late", "name": "稍后开始", "artistName": ["示例艺人"], "albumName": "示例专辑", "duration": 1000},
    ]
    submitted = []
    upstream_tasks = []
    active_external = {
        "id": 42, "downloadMusicId": "external", "downloadPlugName": "fixture",
        "downloadMusicname": "外部下载", "downloadStatus": "waiting",
    }
    active_late = {**active_external, "id": 43, "downloadMusicId": "external-late", "downloadMusicname": "稍后开始"}
    def provider_response(_provider, method, route, **options):
        if route == "music/albumInfoById":
            return {"albumId": "album", "albumName": "示例专辑", "albumArtist": "示例艺人", "musics": [
                {"searchMusicId": song["id"], "musicName": song["name"],
                 "musicArtists": song["artistName"], "musicDuration": song["duration"]} for song in songs
            ]}
        if route == "music/searchSong":
            return {"records": [{**song, "brTypes": ["320_mp3"]} for song in songs]}
        if route == "download/downloadSong":
            submitted.append(options["json"]["id"])
            return {"id": 12}
        if route == "task/list":
            return {"pages": 1, "total": len(upstream_tasks), "records": list(upstream_tasks)}
        raise AssertionError(route)

    monkeypatch.setattr(SQMusic, "call", provider_response)
    monkeypatch.setattr(SQMusic, "ensure_download_safe", lambda self: None)
    with TestClient(app, base_url=ORIGIN) as client:
        login(client)
        song = client.get(f"{API}/library").json()["tracks"][0]
        client.patch(f"{API}/tracks/{song['id']}", json={"artist": "示例艺人", "album": "示例专辑"}).raise_for_status()
        # Freeze an empty downloads-page snapshot before a task is submitted directly.
        assert app.state.sqmusic.task_queue() == {}
        upstream_tasks.append(active_external)
        params = {"source": "fixture", "id": "album"}
        detail = client.get(f"{API}/online/entity", params={**params, "kind": "albums"}).raise_for_status().json()
        assert detail["missingTrackCount"] == 3
        assert detail["localAlbum"]["name"] == "示例专辑" and detail["tracks"][0]["nas"]
        batch = client.post(f"{API}/online/album-download", json=params).raise_for_status().json()
        assert (batch["queuedCount"], batch["existingCount"], batch["activeCount"]) == (2, 1, 1)
        jobs = {job['id']: job for job in client.get(f'{API}/downloads?details=true').json()['downloads']}
        assert jobs['present']['status'] == 'downloaded' and not jobs['present']['transferConfirmed']
        assert not jobs['present']['requested'] and jobs['missing']['requested']
        assert jobs["external"]["queued"] and jobs["external"]["stage"] == "waiting"
        repeat = client.post(f"{API}/online/album-download", json=params).json()
        assert (repeat["queuedCount"], repeat["activeCount"]) == (0, 3)
        assert client.post(f"{API}/downloads", json={"source": "fixture", "id": "missing"}).json()["queued"]
        assert submitted == []
        upstream_tasks.append(active_late)
        app.state.sqmusic.reconcile()
        with app.state.sqmusic.database.connect() as connection:
            assert connection.execute("SELECT upstream_id FROM downloads WHERE id='external-late'").fetchone()[0] == 43
        assert submitted == ["missing"]
        assert client.post(f"{API}/online/album-download", json=params).json()["queuedCount"] == 0
        client.post(f"{API}/users", json={"username": "试用成员"}).raise_for_status()
        member = client.post(f"{API}/auth/login", json={"username": "试用成员"},
                             headers={"X-MyMusic-Client": "android"}).raise_for_status().json()
        mobile = {"Authorization": f"Bearer {member['token']}"}
        endpoint = f"{API}/favorites/online/fixture/missing"
        client.put(endpoint, headers=mobile).raise_for_status()
        assert client.get(f"{API}/favorites/online").json()["pending"] == []
        client.put(endpoint).raise_for_status()
        assert client.get(f"{API}/favorites").json()["total"] == 0
        assert client.get(f"{API}/favorites/online", headers=mobile).json()["pending"] == [{"id": "missing", "source": "fixture"}]
        provider = app.state.sqmusic
        with provider.database.connect() as connection:
            requested = dict(connection.execute("SELECT user_id, requested_at FROM pending_favorites").fetchall())
            provider.save_downloaded(connection, "fixture", "missing", song["id"])
            assert dict(connection.execute("SELECT user_id, favorited_at FROM favorites").fetchall()) == requested
        assert client.get(f"{API}/favorites").json()["total"] == 1
        assert client.get(f"{API}/favorites", headers=mobile).json()["total"] == 1
        assert client.get(f"{API}/favorites/online", headers=mobile).json()["pending"] == []
        assert submitted == ["missing"]



def test_online_search_categories_and_search_art(music_app, monkeypatch):
    from .sqmusic import SQMusic, SQMusicError

    app, _ = music_app
    calls = []

    def upstream(_provider, method, path, **options):
        if path == "config/getOption":
            return [{"value": "netease", "label": "网易云音乐"}, {"value": "fixture", "label": "测试音源"},
                    {"value": "kw", "label": "酷我音乐"}]
        calls.append((path, options["params"]["pageIndex"], options["params"]["pageSize"]))
        query = options["params"]["keyword"]
        if query == "超时":
            raise SQMusicError("音乐源暂时无法连接", 503)
        if query == "空":
            return {"searchTotal": 0, "records": []}
        records = {
            "music/searchSong": [{"id": "s", "name": "歌曲", "artistName": ["歌手"]}],
            "music/searchArtist": [
                {"artistid": "a", "artistName": "歌手", "pic": "https://covers.example/artist.png",
                 "dataInfo": {"albumCount": "4", "SONGNUM": "12"}},
                {"artistid": "missing-fields", "artistName": "无附加字段"},
                {"artistName": "无 ID"},
            ],
            "music/searchAlbum": [{"albumid": "b", "albumName": "专辑", "artistName": "歌手", "artistid": "a",
                                   "dataInfo": {"releaseDate": "2023-11-01", "numberOfTracks": 8}}],
        }
        if path == "music/searchSong" and options["params"]["pageIndex"] == 1:
            records[path] += [{"id": str(i), "name": "歌曲"} for i in range(1, options["params"]["pageSize"])]
        return {"searchTotal": 63, "records": records[path]}

    monkeypatch.setattr(SQMusic, "call", upstream)
    with TestClient(app, base_url=ORIGIN) as client:
        login(client)
        path = f"{API}/online/search"
        params = {"source": "fixture", "query": "测试", "page": 2}
        songs = client.get(path, params={**params, "pageSize": 10}).raise_for_status().json()
        artists = client.get(path, params={**params, "category": "artists"}).raise_for_status().json()
        albums = client.get(path, params={**params, "category": "albums"}).raise_for_status().json()
        assert set(songs) == {"tracks", "total", "page"} and songs["tracks"][0]["id"] == "s"
        assert artists["items"][0]["trackCount"] == 12
        assert artists["items"][0]["albumCount"] == 4
        assert artists["items"][1] == {"id": "missing-fields", "name": "无附加字段"}
        assert albums["items"][0]["year"] == "2023" and albums["items"][0]["trackCount"] == 8
        assert albums["items"][0]["artist"]["id"] == "a"
        assert app.state.sqmusic.entity_picture("artists", "fixture", "a") == "https://covers.example/artist.png"
        assert calls == [("music/searchSong", 1, 10), ("music/searchSong", 2, 10), ("music/searchArtist", 2, 30), ("music/searchAlbum", 2, 30)]
        assert [item["id"] for item in client.get(f"{API}/online/sources").json()["sources"]] == ["kw", "netease", "fixture"]
        assert client.get(path, params={"query": "测试"}).json()["tracks"][0]["source"] == "kw"
        assert client.get(path, params={"query": "测试", "source": "netease"}).json()["tracks"][0]["source"] == "netease"
        assert client.get(path, params={**params, "category": "unknown"}).status_code == 422
        assert client.get(path, params={**params, "query": "超时", "category": "artists"}).status_code == 503
        assert client.get(path, params={**params, "query": "空", "category": "albums"}).json() == {"items": [], "total": 0, "page": 2}


def test_song_search_maps_fixed_pages_and_offset_provider(music_app, monkeypatch):
    from .sqmusic import SQMusic

    app, _ = music_app

    def upstream(_provider, method, path, params=None):
        if path == "config/getOption":
            return [{"value": source} for source in ("tidal", "fixed", "short")]
        size = {"fixed": 12, "short": 7}.get(params["plugName"], params["pageSize"])
        index = params["pageIndex"] - 1
        start = index if params["plugName"] == "tidal" else index * size
        records = [{"id": str(i), "name": f"结果 {i}"} for i in range(start, min(start + size, 43))]
        return {"records": records, "searchSize": params["pageSize"], "searchTotal": 43}

    monkeypatch.setattr(SQMusic, "call", upstream)
    with TestClient(app, base_url=ORIGIN) as client:
        login(client)
        for source in ("tidal", "fixed", "short"):
            for page in (5, 2, 1, 3, 4, 6):
                response = client.get(f"{API}/online/search", params={
                    "query": "歌曲", "source": source, "pageSize": 10, "page": page,
                }).raise_for_status().json()
                assert response["total"] == 43
                assert [track["id"] for track in response["tracks"]] == [
                    str(i) for i in range(10 * (page - 1), min(10 * page, 43))
                ]


def test_download_queue_combines_sqmusic_tasks_and_local_waiting_entries(music_app, monkeypatch):
    from .sqmusic import SQMusic, SQMusicError

    first_page = [
        {"id": 41, "downloadMusicId": "existing", "downloadPlugName": "fixture",
         "downloadMusicname": "已入库任务", "downloadStatus": "success", "downloadTime": "2026-12-10 12:00:00",
         "downloadFile": "/music/private", "downloadMusicInfo": '{"token":"secret"}'},
        {"id": 42, "downloadMusicId": "external", "downloadPlugName": "fixture",
         "downloadMusicname": "直接在 SQMusic 提交", "downloadStatus": "supplement_success", "downloadTime": "2026-12-10 12:01:00"},
        {"id": 43, "downloadMusicId": "running", "downloadPlugName": "fixture",
         "downloadMusicname": "下载中的曲目", "downloadStatus": "loading", "downloadTime": "2026-12-10 12:02:00",
         "downloadUpdateTime": datetime.now(UTC).isoformat()},
    ]
    second_page = [
        {"id": 44, "downloadMusicId": "retry-me", "downloadPlugName": "fixture",
         "downloadMusicname": "失败的曲目", "downloadStatus": "error", "downloadMsg": "private upstream path"},
        {"id": 45, "downloadMusicId": "existing", "downloadPlugName": "fixture",
         "downloadMusicname": "已收录且旧任务失败", "downloadStatus": "error"},
    ]
    upstream_pages = []
    retry_ids = []
    responsive = True

    def call(self, method, route, **options):
        if route == "task/list":
            if not responsive:
                raise SQMusicError("SQMusic 暂时无法连接", 503)
            query = options["json"]
            if "downloadPlugName" in query:
                return {"records": [], "pages": 0}
            page = query["pageIndex"]
            upstream_pages.append(page)
            return {"pages": 2, "current": page, "records": (first_page, second_page)[page - 1]}
        if route == "config/getConfigList":
            return [{"configKey": "system.file.exist.not.download", "configValue": "true"},
                    {"configKey": "system.download.path", "configValue": "/music"}]
        if route == "task/refreshTask":
            task_id = options["json"]["id"]
            retry_ids.append(task_id)
            second_page[0]["downloadStatus"] = "waiting"
            return True
        raise AssertionError(route)

    monkeypatch.setattr(SQMusic, "call", call)
    app, _ = music_app
    with TestClient(app) as client:
        provider = app.state.sqmusic
        url = f"{API}/downloads/tasks"
        assert client.get(url).status_code == 401
        assert client.post(f"{url}/44/retry").status_code == 401
        login(client)
        member = client.post(f"{API}/users", json={"username": "下载测试听众"}).raise_for_status().json()
        listener = TestClient(app, base_url=ORIGIN)
        listener.post(f"{API}/auth/login", json={"username": member["username"]}, headers={"Origin": ORIGIN}).raise_for_status()
        assert listener.get(url).status_code == 403
        assert listener.post(f"{url}/44/retry").status_code == 403
        assert listener.get(f"{API}/downloads?details=true").status_code == 403
        assert listener.get(f"{API}/downloads").status_code == 200
        assert not upstream_pages and not retry_ids
        local_id = client.get(f"{API}/library").json()["tracks"][0]["id"]
        provider.store_tracks("fixture", [{"id": key, "name": key} for key in ("existing", "running", "queued")])
        with provider.database.connect() as connection:
            provider.save_downloaded(connection, "fixture", "existing", local_id)
            for song, status, upstream_id in [("queued", "queued", None), ("running", "waiting", 43)]:
                connection.execute("""INSERT INTO downloads(source,id,state,upstream_id,submitted_at,requested)
                    VALUES ('fixture',?,?,?,?,1)""", (song, status, upstream_id, int(time.time())))
        active = client.get(url).raise_for_status().json()
        assert active["total"] == 2
        assert {task["id"] for task in active["tasks"]} == {"running", "queued"}
        assert upstream_pages == [1, 2]
        assert provider.active_upstream_songs("fixture") == {"running": (43, "loading")}
        first = client.get(url, params={"view": "complete", "limit": 1}).raise_for_status().json()
        assert first["total"] == 2
        assert first["tasks"][0]["title"] == "直接在 SQMusic 提交"
        assert first["tasks"][0]["stage"] == "indexing" and "trackId" not in first["tasks"][0]
        assert first["tasks"][0]["submittedAt"] == "2026-12-10T04:01:00Z"
        indexed = client.get(url, params={"view": "complete", "limit": 1, "offset": 1}).raise_for_status().json()
        assert indexed["tasks"][0]["stage"] == "downloaded" and indexed["tasks"][0]["trackId"] == local_id
        assert "downloadFile" not in json.dumps(indexed) and "secret" not in json.dumps(indexed)
        history = client.get(url, params={"view": "history"}).raise_for_status().json()
        assert history["total"] == 4 and {task["upstreamId"] for task in history["tasks"]} == {41, 42, 44, 45}
        assert "private upstream path" not in json.dumps(history)
        assert upstream_pages == [1, 2, 1, 2]
        assert client.post(f"{url}/43/retry").status_code == 409
        assert client.post(f"{url}/45/retry").status_code == 409
        assert client.post(f"{url}/99999/retry").status_code == 404
        assert client.post(f"{url}/44/retry").raise_for_status().json() == {"upstreamId": 44}
        assert client.post(f"{url}/44/retry").raise_for_status().json() == {"upstreamId": 44}
        assert retry_ids == [44]
        assert 44 in {task.get("upstreamId") for task in client.get(url).json()["tasks"]}
        responsive = False
        provider.task_queue_revision += 1
        assert client.get(url).status_code == 503


def test_failed_and_stale_downloads_leave_the_active_queue(music_app, monkeypatch):
    from .sqmusic import MAX_DOWNLOAD_AGE, SQMusic

    now = int(time.time())
    old = now - MAX_DOWNLOAD_AGE - 60
    stale = datetime.fromtimestamp(old, UTC).isoformat()
    current = datetime.fromtimestamp(now, UTC).isoformat()
    remote = [
        {"id": 61, "downloadMusicId": "delayed-retry", "downloadStatus": "retry", "downloadUpdateTime": current},
        {"id": 62, "downloadMusicId": "stalled", "downloadStatus": "loading", "downloadUpdateTime": stale},
        {"id": 63, "downloadMusicId": "active", "downloadStatus": "loading", "downloadUpdateTime": current},
        {"id": 64, "downloadMusicId": "failed", "downloadStatus": "failed", "downloadUpdateTime": current},
        {"id": 65, "downloadMusicId": "external-stalled", "downloadStatus": "waiting"},
        {"id": 66, "downloadMusicId": "external-retry", "downloadStatus": "retry", "downloadUpdateTime": current},
    ]
    for task in remote:
        task.update(downloadPlugName="fixture", downloadMusicname=task["downloadMusicId"], downloadTime=stale)

    def call(_provider, _method, route, **options):
        if route == "task/list":
            song = options["json"].get("downloadMusicname")
            return {"records": [task for task in remote if not song or task["downloadMusicname"] == song], "pages": 1}
        if route == "task/refreshTask":
            assert options["json"] == {"id": 61}
            remote[0]["downloadStatus"] = "waiting"
            return True
        raise AssertionError(route)

    monkeypatch.setattr(SQMusic, "call", call)
    monkeypatch.setattr(SQMusic, "ensure_download_safe", lambda _provider: None)
    app, _ = music_app
    with TestClient(app, base_url=ORIGIN) as client:
        login(client)
        provider = app.state.sqmusic
        local_tasks = remote[:4]
        provider.store_tracks("fixture", [{"id": task["downloadMusicId"], "name": task["downloadMusicname"]}
                                          for task in local_tasks])
        with provider.database.connect() as connection:
            connection.executemany("""INSERT INTO downloads(source,id,state,upstream_id,submitted_at,requested)
                VALUES ('fixture',?,'loading',?,?,1)""",
                [(task["downloadMusicId"], task["id"], now if task["id"] == 61 else old) for task in local_tasks])
        assert provider.active_upstream_songs("fixture") == {"active": (63, "loading")}
        url = f"{API}/downloads/tasks"
        assert [task["upstreamId"] for task in client.get(url).raise_for_status().json()["tasks"]] == [63]
        provider.reconcile()
        provider.reconcile()
        details = client.get(f"{API}/downloads?details=true").raise_for_status().json()
        assert {job["id"]: job["status"] for job in details["downloads"]} == {
            "delayed-retry": "failed", "stalled": "failed", "active": "downloading", "failed": "failed",
        }
        assert len(details["history"]) == 3
        lightweight = client.get(f"{API}/downloads").raise_for_status().json()["downloads"]
        assert next(job for job in lightweight if job["id"] == "delayed-retry")["stage"] == "retry"
        history = client.get(url, params={"view": "history"}).raise_for_status().json()
        failures = {task["upstreamId"]: task for task in history["tasks"]}
        assert history["total"] == len(failures) == 5
        assert {task["status"] for task in failures.values()} == {"failed"}
        assert "超时" in failures[62]["error"] and "超时" in failures[65]["error"]
        assert "自动重试" in failures[61]["error"]
        assert client.post(f"{url}/61/retry").raise_for_status().json() == {"upstreamId": 61}
        assert {task["upstreamId"] for task in client.get(url).raise_for_status().json()["tasks"]} == {61, 63}
        states = client.get(f"{API}/downloads").raise_for_status().json()["downloads"]
        assert next(job for job in states if job["id"] == "delayed-retry")["status"] == "downloading"


def test_download_status_revalidates_legacy_links_and_keeps_distinct_recordings(music_app, monkeypatch):
    from .sqmusic import SQMusic

    app, _ = music_app
    songs = [
        ("legacy", "裹着心的光", "林俊杰", "裹着心的光", 273030),
        ("unlinked", "裹着心的光", "林俊杰", "裹着心的光", 273030),
        ("outdated", "裹着心的光", "林俊杰", "裹着心的光", 273030),
        ("other-performer", "裹着心的光", "其他歌手", "裹着心的光", 273030),
        ("other-recording", "裹着心的光", "林俊杰", "裹着心的光", 274000),
        ("punctuation", "《……》", "朴树", "猎户星座", 163000),
    ]

    def upstream(_provider, _method, route, **_options):
        assert route == "task/list"
        return {"records": [
            {"id": i, "downloadMusicId": song_id, "downloadPlugName": "fixture", "downloadStatus": "success"}
            for i, (song_id, *_) in enumerate(songs, 1)
        ], "pages": 1}

    monkeypatch.setattr(SQMusic, "call", upstream)
    with TestClient(app, base_url=ORIGIN) as client:
        login(client)
        provider = app.state.sqmusic
        local_id = client.get(f"{API}/library").json()["tracks"][0]["id"]
        with provider.database.connect() as connection:
            connection.execute("""UPDATE tracks SET title='裹着心的光', artist='林俊杰',
                album='裹着心的光Light of Sanctuary', duration_ms=273030 WHERE id=?""", (local_id,))
            connection.execute("""INSERT INTO tracks(id,path,title,artist,album,searchable,duration_ms,size,mtime_ns,format,added_at)
                VALUES('punctuation-local','fixture.wav','《……》','朴树','猎户星座','',163827,1,0,'wav','2026-12-10T00:00:00Z')""")
            connection.executemany("INSERT INTO source_tracks(source,id,track_id,track_mtime_ns,track_size) VALUES('fixture',?,?,?,?)", [
                ("legacy", local_id, None, None),
                ("outdated", local_id, 1, 1),
                ("other-performer", local_id, None, None),
                ("other-recording", local_id, None, None),
            ])
        provider.store_tracks("fixture", [
            {"id": song_id, "name": title, "artistName": artist, "albumName": album, "duration": duration}
            for song_id, title, artist, album, duration in songs
        ])

        tasks = client.get(f"{API}/downloads/tasks", params={"view": "complete"}).raise_for_status().json()["tasks"]
        indexed = {task["id"]: task["trackId"] for task in tasks if task["stage"] == "downloaded"}
        assert indexed == {"legacy": local_id, "punctuation": "punctuation-local"}
        assert {task["id"] for task in tasks if task["stage"] == "indexing"} == {
            "unlinked", "outdated", "other-performer", "other-recording",
        }
