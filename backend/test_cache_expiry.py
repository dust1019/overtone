from types import SimpleNamespace

from . import sqmusic


def test_prune_caches(monkeypatch):
    now = 10
    monkeypatch.setattr(sqmusic, "time", SimpleNamespace(monotonic=lambda: now))
    provider = sqmusic.SQMusic(SimpleNamespace(sqmusic_url="http://example.test"), None, None)
    try:
        provider.match_cache.get("hit", lambda: 1)
        provider.match_cache.get("miss", lambda: None)
        provider.song_search_cache.get("songs", lambda: [1])
        provider.search_art_cache["cover"] = (70, "image")
        provider.preview_cache["preview"] = sqmusic.PreviewMedia("url", "audio/mpeg", "mp3", 70)
        now = 70
        provider.prune_caches()
        assert list(provider.match_cache.entries) == ["hit"]
        assert provider.match_cache.get("hit", lambda: 2) == 1
        assert not provider.song_search_cache.entries
        assert not provider.search_art_cache
        assert "preview" in provider.preview_cache
    finally:
        provider.close()


def test_pruning_during_refresh_keeps_pending_lookup():
    cache = sqmusic.LookupCache(1, 60)
    cache.entries["key"] = (0, "old")

    def refresh():
        pending = cache.pending["key"]
        cache.prune()
        assert cache.pending["key"] is pending
        return "new"

    assert cache.get("key", refresh) == "new"
    assert cache.get("key", lambda: None) == "new"


def test_compact_metadata_preserves_types_and_caller_isolation():
    cache = sqmusic.LookupCache(2, 60, compact_json=True)
    page = {"records": [{"name": "演唱会🎵", "br": [None, True, 320, 3.5]}] * 120, "total": 120}
    assert cache.get("page", lambda: page) == page
    packed = cache.entries["page"][1]
    assert isinstance(packed, bytes) and len(packed) < 2048
    hit = cache.get("page", lambda: None)
    assert hit == page
    hit["records"].clear()
    assert cache.get("page", lambda: None) == page
    cache.get("other", lambda: {})
    cache.get("third", lambda: {})
    assert list(cache.entries) == ["other", "third"]


def test_large_metadata_is_returned_but_not_retained():
    from random import Random

    cache = sqmusic.LookupCache(1, 60, compact_json=True)
    page = {"data": Random(0).randbytes(160 * 1024).hex()}
    cache.get("small", lambda: {})
    assert cache.get("big", lambda: page) == page
    assert list(cache.entries) == ["small"]
    assert not cache.pending
