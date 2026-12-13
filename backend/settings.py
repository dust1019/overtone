import os
from ipaddress import IPv4Address, IPv4Network
from urllib.parse import urlsplit
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class Settings:
    music_root: Path
    data_root: Path
    origin: str
    insecure_dev: bool
    sqmusic_url: str
    lan_origin: str = ""

    def __post_init__(self):
        if not self.lan_origin:
            return
        url = urlsplit(self.lan_origin)
        try:
            host = IPv4Address(url.hostname)
            local = any(host in IPv4Network(block) for block in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"))
            expected = f"{url.scheme}://{host}" + (f":{url.port}" if url.port is not None else "")
        except ValueError:
            local = False
            expected = ""
        if not local or url.scheme not in {"http", "https"} or self.lan_origin != expected:
            raise ValueError("MYMUSIC_LAN_ORIGIN must be an exact private IPv4 HTTP or HTTPS origin")

    @classmethod
    def from_environment(cls):
        return cls(
            music_root=Path(os.getenv("MUSIC_ROOT", "/music")).resolve(),
            data_root=Path(os.getenv("DATA_ROOT", "/data")).resolve(),
            origin=os.getenv("MYMUSIC_ORIGIN", "https://music.example.com:8443").rstrip("/"),
            insecure_dev=os.getenv("MYMUSIC_INSECURE_DEV") == "1",
            lan_origin=os.getenv("MYMUSIC_LAN_ORIGIN", "").rstrip("/"),
            sqmusic_url=os.getenv("SQMUSIC_URL", "http://192.168.50.20:38225").rstrip("/"),
        )

    def secret(self, environment: str, filename: str) -> str:
        value = os.getenv(environment)
        if value is not None:
            return value
        try:
            return (self.data_root / "config" / filename).read_text(encoding="utf-8").rstrip("\r\n")
        except FileNotFoundError:
            return ""
