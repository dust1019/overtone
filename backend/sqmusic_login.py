"""Interactive SQMusic sign-in for the NAS operator. Automatic renewal is opt-in."""

import base64
import json
import logging
import os
import stat
import tempfile
import time
from pathlib import Path
from threading import Lock

import httpx

from .settings import Settings


def checked_data(response):
    response.raise_for_status()
    payload = response.json()
    if not isinstance(payload, dict) or str(payload.get("code")) != "200":
        raise ValueError
    return payload.get("data")


def verified_token(client, username, password):
    login = checked_data(client.post("config/login", json={
        "username": username, "password": password, "device": "web",
    }))
    token = login.get("tokenValue") if isinstance(login, dict) else None
    if not isinstance(token, str) or not token.strip() or not token.isascii():
        raise ValueError

    # getOption can succeed anonymously. Verify a protected search with the token alone.
    client.cookies.clear()
    headers = {"sqmusic": token}
    sources = checked_data(client.get("config/getOption", headers=headers))
    enabled = [s["value"] for s in sources if isinstance(s, dict) and s.get("value")]
    source = "kw" if "kw" in enabled else next(iter(enabled), None)
    if not source:
        raise ValueError
    client.cookies.clear()
    page = checked_data(client.get("music/searchSong", headers=headers, params={
        "keyword": "17岁", "plugName": source, "pageIndex": 1, "pageSize": 10,
    }))
    if not isinstance(page, dict) or not isinstance(page.get("records"), list):
        raise ValueError
    return token, len(page["records"])


def save_private(target: Path, value):
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(dir=target.parent)
    try:
        with os.fdopen(fd, "w") as tmp:
            tmp.write(value + "\n")
        os.replace(name, target)
    finally:
        Path(name).unlink(missing_ok=True)


def sign_in(client, target, username, password):
    token, count = verified_token(client, username, password)
    login = target.with_name("sqmusic-login.json")
    credentials = {"base": str(client.base_url), "username": username, "password": password}
    previous = login.read_text() if login.is_file() else None
    save_private(login, json.dumps(credentials))
    try:
        save_private(target, token)
    except OSError:
        if previous is None:
            login.unlink(missing_ok=True)
        else:
            save_private(login, previous.rstrip("\n"))
        raise
    return count


def renewal_due(token):
    # Unverified expiry is a scheduling hint only. SQMusic validates the token.
    if not token:
        return True
    try:
        claims = json.loads(base64.urlsafe_b64decode(token.split(".")[1] + "==="))
        expires = int(claims["exp"])
        lifetime = expires - int(claims.get("iat", 0))
        return expires <= time.time() + max(0, min(12 * 3600, lifetime // 5))
    except (ValueError, TypeError, KeyError, IndexError, OverflowError):
        return False


def api_base(settings):
    return settings.sqmusic_url.removesuffix("/api") + "/api/"


def read_login(settings):
    config = settings.data_root / "config/sqmusic-login.json"
    try:
        fd = os.open(config, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return None
    with os.fdopen(fd) as file:
        info = os.fstat(file.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077
                or info.st_uid != os.geteuid() or info.st_size > 16384):
            raise ValueError
        details = json.load(file)
    if details["base"] != api_base(settings):
        raise ValueError
    return details["username"], details["password"]


class TokenRenewal:
    def __init__(self, settings):
        self.settings = settings
        self.lock = Lock()
        self.retry_after = 0

    def refresh(self, rejected=None):
        if "SQMUSIC_TOKEN" in os.environ:
            return None
        with self.lock:
            settings = self.settings
            try:
                current = settings.secret("SQMUSIC_TOKEN", "sqmusic-token")
                if rejected is not None and current and current != rejected:
                    return current
                if time.monotonic() < self.retry_after or (rejected is None and not renewal_due(current)):
                    return None
                credentials = read_login(settings)
                if not credentials:
                    return None
                with httpx.Client(base_url=api_base(settings), trust_env=False, timeout=6) as client:
                    token, _ = verified_token(client, *credentials)
                # Do not undo a manual rotation made while the network calls ran.
                latest = settings.secret("SQMUSIC_TOKEN", "sqmusic-token")
                if current != latest:
                    return latest
                save_private(settings.data_root / "config/sqmusic-token", token)
                self.retry_after = time.monotonic() + 60
                return token
            except (httpx.HTTPError, OSError, ValueError, TypeError, KeyError):
                self.retry_after = time.monotonic() + 900
                logging.getLogger(__name__).warning("SQMusic automatic sign-in failed, keeping previous token")
                return None


def main():
    import getpass
    import sys
    if not sys.stdin.isatty() or not sys.stderr.isatty():
        sys.exit("请在交互终端运行，密码不会显示。")
    if "SQMUSIC_TOKEN" in os.environ:
        sys.exit("环境变量 SQMUSIC_TOKEN 会覆盖文件，请先核实服务配置。")
    settings = Settings.from_environment()
    base = api_base(settings)
    print(f"请核对 SQMusic 地址 {base}，仅在可信网络中继续。")
    print("验证成功后，将把 SQMusic 登录信息保存到权限 0600 的专用文件，用于自动换新。")
    username = input("SQMusic 用户名 ").strip()
    password = getpass.getpass("SQMusic 密码 ")
    if not username or not password:
        sys.exit("未输入完整登录信息，配置未更改。")
    try:
        with httpx.Client(base_url=base, trust_env=False, timeout=15) as client:
            count = sign_in(client, settings.data_root / "config/sqmusic-token", username, password)
    except (httpx.HTTPError, OSError, ValueError, TypeError):
        sys.exit("登录、搜索验证或保存失败，请检查 SQMusic 的账号、音源及网络。")
    print(f"搜索验证通过，返回 {count} 条。已启用自动换新，无需重启。")


if __name__ == "__main__":
    main()
