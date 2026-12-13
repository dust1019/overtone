import base64
from concurrent.futures import ThreadPoolExecutor
import json
import time

import httpx
import pytest

from . import sqmusic_login
from .settings import Settings
from .sqmusic import SQMusic, SQMusicError
from .sqmusic_login import TokenRenewal, renewal_due, save_private, sign_in


@pytest.mark.parametrize("status", [403, 200])
def test_login_verifies_protected_search_before_replacing_token(tmp_path, status):
    path = tmp_path / "sqmusic-token"
    path.write_text("old")
    def respond(request):
        if request.url.path == "/api/config/login":
            assert json.loads(request.content)["username"] == "test"
            return httpx.Response(200, json={"code": 200, "data": {"tokenValue": "new"}},
                                  headers={"set-cookie": "session=test; Path=/"})
        assert request.headers["sqmusic"] == "new" and "cookie" not in request.headers
        if request.url.path == "/api/config/getOption":
            return httpx.Response(200, json={"code": 200, "data": [{"value": "kw"}]})
        assert request.url.path == "/api/music/searchSong" and request.url.params["plugName"] == "kw"
        return httpx.Response(status, json={"code": status, "data": {"records": [{}]}})
    with httpx.Client(base_url="https://example.test/api/", transport=httpx.MockTransport(respond)) as client:
        if status == 403:
            with pytest.raises(httpx.HTTPStatusError):
                sign_in(client, path, "test", "example")
            assert path.read_text() == "old"
        else:
            assert sign_in(client, path, "test", "example") == 1
            assert path.read_text().strip() == "new" and path.stat().st_mode & 0o777 == 0o600
    login = tmp_path / "sqmusic-login.json"
    assert login.exists() == (status == 200)
    if status == 200:
        assert login.stat().st_mode & 0o777 == 0o600
        assert json.loads(login.read_text())["base"] == "https://example.test/api/"


def test_renewal_window():
    def jwt(expires):
        body = json.dumps({"iat": expires - 7 * 86400, "exp": expires}).encode()
        return "header." + base64.urlsafe_b64encode(body).decode().strip("=") + ".sig"

    assert renewal_due(jwt(time.time() - 1))
    assert renewal_due(jwt(time.time() + 43000))
    assert not renewal_due(jwt(time.time() + 43300))
    assert not renewal_due("opaque")


@pytest.fixture
def configured(tmp_path, monkeypatch):
    monkeypatch.delenv("SQMUSIC_TOKEN", raising=False)
    settings = Settings(tmp_path, tmp_path, "", False, "https://example.test")
    save_private(tmp_path / "config/sqmusic-login.json", json.dumps({
        "base": "https://example.test/api/", "username": "user", "password": "test",
    }))
    return settings


@pytest.mark.parametrize("stale", ["", "expired"])
def test_concurrent_refresh(configured, monkeypatch, stale):
    calls = []
    path = configured.data_root / "config/sqmusic-token"
    save_private(path, stale)
    renewal = TokenRenewal(configured)

    def issue(*args):
        calls.append(1)
        time.sleep(0.04)
        return "new", 1

    monkeypatch.setattr(sqmusic_login, "verified_token", issue)
    with ThreadPoolExecutor(max_workers=6) as pool:
        assert list(pool.map(renewal.refresh, [stale] * 6)) == ["new"] * 6
    assert calls == [1] and path.read_text().strip() == "new"


def test_renewal_failure_backoff_and_manual_update(configured, monkeypatch):
    path = configured.data_root / "config/sqmusic-token"
    save_private(path, "old")
    calls = []
    renewal = TokenRenewal(configured)

    def unavailable(*args):
        calls.append(1)
        raise httpx.ConnectError("unavailable")

    monkeypatch.setattr(sqmusic_login, "verified_token", unavailable)
    for _ in range(3):
        assert renewal.refresh("old") is None
    assert path.read_text().strip() == "old" and calls == [1]
    save_private(path, "manual")
    assert renewal.refresh("old") == "manual"


def test_renewal_never_sends_to_other_origin_or_uses_public_file(configured, monkeypatch):
    login = configured.data_root / "config/sqmusic-login.json"
    monkeypatch.setattr(sqmusic_login, "verified_token", lambda *args: pytest.fail("unexpected login"))
    login.chmod(0o644)
    assert TokenRenewal(configured).refresh() is None
    login.chmod(0o600)
    changed = Settings(configured.data_root, configured.data_root, "", False, "https://another.test")
    assert TokenRenewal(changed).refresh() is None
    monkeypatch.setenv("SQMUSIC_TOKEN", "manual")
    assert TokenRenewal(configured).refresh("manual") is None


@pytest.mark.parametrize("failure", [403, "401", 502])
def test_retry_only_explicit_auth_failure(configured, monkeypatch, failure):
    save_private(configured.data_root / "config/sqmusic-token", "old")
    calls = []

    def respond(request):
        calls.append(request.headers["sqmusic"])
        if len(calls) == 1:
            return httpx.Response(200 if failure == "401" else failure, json={"code": failure})
        return httpx.Response(200, json={"code": 200, "data": "ok"})

    source = SQMusic(configured, None, None)
    source.client.close()
    source.client = httpx.Client(transport=httpx.MockTransport(respond))
    monkeypatch.setattr(sqmusic_login, "verified_token", lambda *args: ("new", 1))
    try:
        if failure == 502:
            with pytest.raises(SQMusicError):
                source.call("GET", "music/searchSong")
            assert calls == ["old"]
        else:
            assert source.call("GET", "music/searchSong") == "ok"
            assert calls == ["old", "new"]
    finally:
        source.close()


def test_rotation_rolls_back_credentials_after_write_failure(tmp_path, monkeypatch):
    login = tmp_path / "sqmusic-login.json"
    save_private(login, "original")
    monkeypatch.setattr(sqmusic_login, "verified_token", lambda *args: ("new", 1))
    with httpx.Client(base_url="https://example.test/api/") as client:
        with pytest.raises(OSError):
            target = tmp_path / "blocked"
            target.mkdir()
            sign_in(client, target, "user", "test")
    assert login.read_text().strip() == "original"
