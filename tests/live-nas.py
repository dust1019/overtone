"""Read-only smoke check of the actual NAS library and configured SQMusic provider."""

import argparse
from pathlib import Path

import httpx


def run(server: str, password_file: Path, search: str | None):
    with httpx.Client(base_url=server, timeout=15, trust_env=False) as session:
        session.get("/healthz").raise_for_status()
        assert session.get("/api/v1/library/stats").status_code == 401
        assert session.get("/download/mymusic.apk").status_code == 401
        login = session.post(
            "/api/v1/auth/login",
            headers={"X-MyMusic-Client": "android"},
            json={"password": password_file.read_text(encoding="utf-8").rstrip("\r\n")},
        )
        login.raise_for_status()
        session.headers["Authorization"] = f"Bearer {login.json()['token']}"
        try:
            count = session.get("/api/v1/library/stats").raise_for_status().json()["total"]
            print(f"Local library: {count} indexed tracks")
            tracks = session.get("/api/v1/library", params={"limit": 1}).raise_for_status().json()["tracks"]
            if tracks:
                response = session.get(tracks[0]["audioUrl"], headers={"Range": "bytes=0-63"})
                assert response.status_code == 206 and len(response.content) == 64
                print("Local audio: authenticated byte range returned 206")

            sources = session.get("/api/v1/online/sources").raise_for_status().json()["sources"]
            print(f"SQMusic: {len(sources)} enabled sources")
            if search and sources:
                source = sources[0]["id"]
                results = session.get(
                    "/api/v1/online/search", params={"query": search, "source": source, "page": 1},
                ).raise_for_status().json()["tracks"]
                if not results:
                    raise AssertionError("SQMusic returned no search results")
                print(f"SQMusic: live search returned {len(results)} tracks")
                preview = session.post(
                    "/api/v1/online/preview", json={"source": source, "id": results[0]["id"]},
                ).raise_for_status().json()
                with session.stream("GET", preview["audioUrl"], headers={"Range": "bytes=0-63"}) as response:
                    response.raise_for_status()
                    sample = next(response.iter_raw(chunk_size=64), b"")
                    if not sample or not (response.headers.get("content-type", "").startswith(("audio/", "application/octet-stream"))):
                        raise AssertionError("SQMusic preview did not return audio bytes")
                    print(f"SQMusic: authenticated preview returned audio bytes (HTTP {response.status_code})")
        finally:
            session.post("/api/v1/auth/logout").raise_for_status()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--server", default="http://127.0.0.1:5173")
    parser.add_argument("--password-file", type=Path, default=Path("/data/config/initial-password"))
    parser.add_argument("--search", help="Search for content the owner can access and stream a short byte sample")
    args = parser.parse_args()
    run(args.server, args.password_file, args.search)
