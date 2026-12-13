import hashlib
import re
import secrets
import time
from collections import deque
from contextlib import contextmanager
from ipaddress import IPv6Address, ip_address
from math import ceil
from urllib.parse import urlsplit
from threading import Lock
from time import monotonic
from typing import NamedTuple
from unicodedata import normalize
from uuid import uuid4

from fastapi import HTTPException, Request, Response

from .database import ADMIN_ID, Database, now_iso
from .settings import Settings

COOKIE_NAME = "mymusic_session"
LAN_COOKIE_NAME = "mymusic_lan_session"
SESSION_AGE = 30 * 86400
ATTEMPT_WINDOW = 300
ATTEMPT_LIMIT = 12
LOGIN_HISTORY_LIMIT = 20


class LoginRateLimited(HTTPException):
    def __init__(self, retry_after):
        super().__init__(429, "尝试次数过多，请稍后重试", headers={"Retry-After": str(retry_after)})
        self.retry_after = retry_after


class LoginAttempts:
    def __init__(self):
        self.failures: dict[str | None, deque[float]] = {}
        self.next_cleanup = 0.0
        self.lock = Lock()

    @contextmanager
    def check(self, address):
        with self.lock:
            timestamp = monotonic()
            cutoff = timestamp - ATTEMPT_WINDOW
            if timestamp >= self.next_cleanup:
                self.failures = {ip: times for ip, times in self.failures.items() if times and times[-1] > cutoff}
                self.next_cleanup = timestamp + ATTEMPT_WINDOW
            failures = self.failures.setdefault(address, deque())
            while failures and failures[0] <= cutoff:
                failures.popleft()
            if len(failures) >= ATTEMPT_LIMIT:
                raise LoginRateLimited(ceil(failures[0] - cutoff))
            yield lambda: failures.append(timestamp)
            self.failures.pop(address)


def client_ip(request: Request) -> str | None:
    if request.client:
        try:
            address = ip_address(request.client.host.split('%', 1)[0])
            if isinstance(address, IPv6Address) and address.ipv4_mapped:
                address = address.ipv4_mapped
            return str(address)
        except ValueError:
            pass
    return None


class Session(NamedTuple):
    digest: str
    client: str
    user_id: str
    username: str

    def profile(self):
        return {"id": self.user_id, "username": self.username,
                "role": "admin" if self.user_id == ADMIN_ID else "member"}


def username_key(username):
    name = normalize('NFKC', username.strip())
    if not re.fullmatch(r'[\w-]{1,40}', name):
        raise HTTPException(422, "用户名须为 1 至 40 个文字、数字、下划线或连字符")
    return name, name.casefold()


class Authentication:
    def __init__(self, settings: Settings, database: Database):
        self.settings = settings
        self.database = database
        self.login_attempts = LoginAttempts()

    @staticmethod
    def digest(token: str) -> str:
        return hashlib.sha256(token.encode()).hexdigest()

    def add_session(self, connection, client: str, user_id: str, *, route_key=None, family=None, expires=None) -> str:
        token = secrets.token_urlsafe(32)
        expiration = expires if expires is not None else int(time.time()) + SESSION_AGE
        connection.execute("DELETE FROM sessions WHERE expires_at <= ?", (int(time.time()),))
        connection.execute(
            "INSERT INTO sessions(digest, expires_at, client, user_id, route_key, route_family) VALUES (?, ?, ?, ?, ?, ?)",
            (self.digest(token), expiration, client, user_id, route_key, family),
        )
        return token

    def is_lan(self, request: Request):
        if not self.settings.lan_origin or not request.client:
            return False
        if request.headers.get("host", "") != urlsplit(self.settings.lan_origin).netloc:
            return False
        try:
            address = ip_address(request.client.host)
            return address.is_private and not address.is_unspecified
        except ValueError:
            return False

    def android_client(self, request: Request):
        # The Android transport sends this hint only for the configured HTTPS
        # destination. A rewritten proxy Host must not select the LAN token realm.
        if request.headers.get("x-mymusic-client") == "android" and request.headers.get("x-mymusic-route") == "wan":
            return "android"
        return "android-lan" if self.is_lan(request) else "android"

    def web_client(self, request: Request):
        origin = request.headers.get("origin")
        if origin == self.settings.origin:
            return "web"
        if not self.is_lan(request):
            return "web"
        # A reverse proxy can rewrite Host to the LAN address. On reads the
        # browser may omit Origin, but public HTTPS sessions use a Secure cookie.
        if not origin and request.cookies.get(COOKIE_NAME) and not request.cookies.get(LAN_COOKIE_NAME):
            return "web"
        return "web-lan"

    def set_session_cookie(self, response: Response, token: str, client: str, *, secure=False, age=SESSION_AGE, path="/"):
        lan = client == "web-lan"
        response.set_cookie(
            LAN_COOKIE_NAME if lan else COOKIE_NAME, token, max_age=age, path=path,
            secure=secure or (self.settings.lan_origin.startswith("https:") if lan else not self.settings.insecure_dev), httponly=True, samesite="strict",
        )

    def require(self, request: Request):
        authorization = request.headers.get("authorization", "")
        if authorization.startswith("Bearer "):
            token = authorization.removeprefix("Bearer ")
            client = self.android_client(request)
        else:
            client = self.web_client(request)
            token = request.cookies.get(LAN_COOKIE_NAME if client == "web-lan" else COOKIE_NAME, "")
        if not token:
            raise HTTPException(401, "请先登录")
        if client.startswith("web") and request.method not in {"GET", "HEAD", "OPTIONS"}:
            self.require_origin(request, client)
        with self.database.connect() as connection:
            session = connection.execute(
                """SELECT s.digest, u.id, u.username FROM sessions s JOIN users u ON s.user_id=u.id
                WHERE s.digest = ? AND s.expires_at > ? AND s.client = ?""",
                (self.digest(token), int(time.time()), client),
            ).fetchone()
        if not session:
            raise HTTPException(401, "登录已过期")
        expected_user = request.headers.get("x-mymusic-user")
        if expected_user and expected_user != session["id"]:
            raise HTTPException(409, "账号已切换，请重新载入")
        return Session(session["digest"], client, session["id"], session["username"])

    def require_origin(self, request: Request, client: str):
        origin = request.headers.get("origin")
        expected = self.settings.lan_origin if client == "web-lan" else self.settings.origin
        if not origin or origin == expected:
            return
        if self.settings.insecure_dev and origin in {
            "http://localhost:5173", "http://127.0.0.1:5173",
            "http://localhost:8000", "http://127.0.0.1:8000",
        }:
            return
        raise HTTPException(403, "请求来源无效")

    def login(self, request: Request, response: Response, username: str):
        _, key = username_key(username)
        android = request.headers.get("x-mymusic-client") == "android"
        if android:
            client = self.android_client(request)
        else:
            client = self.web_client(request)
            self.require_origin(request, client)
        route_key = None
        if client == "android-lan" or (client == "web-lan" and self.desktop_origin(request, lan=True)):
            route_key = request.headers.get("x-mymusic-route-key")
            if route_key is not None and not re.fullmatch(r"[0-9a-f]{64}", route_key):
                raise HTTPException(422, "连接凭据无效")
        address = client_ip(request)
        with self.login_attempts.check(address) as record_failure:
            with self.database.connect() as connection:
                account = connection.execute("SELECT id, username FROM users WHERE username_key=?", (key,)).fetchone()
                if not account:
                    record_failure()
                    raise HTTPException(401, "用户名不存在")
                if route_key and connection.execute("SELECT 1 FROM sessions WHERE route_key=?", (route_key,)).fetchone():
                    raise HTTPException(409, "连接凭据已使用")
                token = self.add_session(connection, client, account["id"], route_key=route_key)
                platform = "android" if android else "windows" if self.desktop_origin(request, lan=client == "web-lan") else "web"
                entry = "lan" if client.endswith("-lan") else "wan"
                connection.execute("INSERT INTO login_activity(user_id, logged_in_at, ip, platform, entry) VALUES (?, ?, ?, ?, ?)",
                                   (account["id"], now_iso(), address, platform, entry))
                connection.execute("""DELETE FROM login_activity WHERE user_id=? AND id < (
                    SELECT id FROM login_activity WHERE user_id=? ORDER BY id DESC LIMIT 1 OFFSET ?)""",
                                   (account["id"], account["id"], LOGIN_HISTORY_LIMIT - 1))
        profile = self.profile(Session(self.digest(token), client, account["id"], account["username"]))
        if android:
            return {"authenticated": True, "user": profile, "token": token}
        self.set_session_cookie(response, token, client)
        return {"authenticated": True, "user": profile}

    def profile(self, session):
        user = session.profile()
        with self.database.connect() as connection:
            avatar = connection.execute("SELECT revision FROM profile_images WHERE user_id=? AND kind='avatar'",
                                        (session.user_id,)).fetchone()
        if avatar:
            user['avatarUrl'] = f'/api/v1/auth/profile/avatar/art?v={avatar["revision"]}'
        return user

    def update_avatar(self, session, image):
        with self.database.connect() as connection:
            if image is None:
                connection.execute("DELETE FROM profile_images WHERE user_id=? AND kind='avatar'", (session.user_id,))
            else:
                connection.execute("""INSERT INTO profile_images(user_id,kind,image,revision) VALUES (?,'avatar',?,?)
                    ON CONFLICT(user_id,kind) DO UPDATE SET image=excluded.image, revision=excluded.revision""",
                                   (session.user_id, image, uuid4().hex))

    def avatar(self, session):
        with self.database.connect() as connection:
            row = connection.execute("SELECT image FROM profile_images WHERE user_id=? AND kind='avatar'",
                                     (session.user_id,)).fetchone()
        if not row:
            raise HTTPException(404, '暂无图片')
        return row['image']

    def desktop_origin(self, request, *, lan=False):
        return (request.headers.get("x-mymusic-client") == "desktop"
                and request.headers.get("origin") == (self.settings.lan_origin if lan else self.settings.origin))

    def paired_token(self, connection, source, client):
        family = source["route_family"] or source["digest"]
        if not source["route_family"]:
            connection.execute("UPDATE sessions SET route_family=? WHERE digest=?", (family, source["digest"]))
        return self.add_session(connection, client, source["user_id"], family=family, expires=source["expires_at"])

    def issue_lan_session(self, request, response, session):
        desktop = session.client == "web" and self.desktop_origin(request)
        if not self.settings.lan_origin or not (session.client == "android" or desktop):
            raise HTTPException(403, "请从外网 HTTPS 入口获取内网会话")
        client = "web-lan" if desktop else "android-lan"
        with self.database.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            source = connection.execute("SELECT * FROM sessions WHERE digest=? AND expires_at > ?",
                                        (session.digest, int(time.time()))).fetchone()
            if not source:
                raise HTTPException(401, "登录已过期")
            token = self.paired_token(connection, source, client)
        if desktop:
            # The desktop transport extracts this cookie itself. A browser on the
            # public origin must not send the LAN credential with its regular API requests.
            self.set_session_cookie(response, token, client, secure=True, age=source["expires_at"] - int(time.time()),
                                    path="/api/v1/auth/lan-session")
            return {}
        return {"token": token}

    def issue_wan_session(self, request, response, key):
        android = (request.headers.get("x-mymusic-client") == "android"
                   and request.headers.get("x-mymusic-route") == "wan")
        desktop = self.desktop_origin(request)
        if not (android or desktop):
            raise HTTPException(403, "请从外网 HTTPS 入口获取会话")
        client = "android" if android else "web"
        with self.database.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            source = connection.execute(
                "SELECT * FROM sessions WHERE route_key=? AND client=? AND expires_at > ?",
                (self.digest(key), client + "-lan", int(time.time())),
            ).fetchone()
            if not source:
                raise HTTPException(401, "连接凭据已过期")
            token = self.paired_token(connection, source, client)
        if desktop:
            self.set_session_cookie(response, token, client, secure=True, age=source["expires_at"] - int(time.time()))
            return {}
        return {"token": token}

    def administrator(self, session, detail="仅管理员可管理用户"):
        if session.user_id != ADMIN_ID:
            raise HTTPException(403, detail)

    def users(self, session):
        self.administrator(session)
        with self.database.connect() as connection:
            rows = connection.execute('SELECT id, username FROM users ORDER BY username_key').fetchall()
        return {"users": [Session('', '', row['id'], row['username']).profile() for row in rows]}

    def login_activity(self, session):
        self.administrator(session)
        with self.database.connect() as connection:
            rows = connection.execute("""SELECT u.id AS user_id, u.username, a.logged_in_at, a.ip, a.platform, a.entry
                FROM users u LEFT JOIN login_activity a ON a.user_id=u.id ORDER BY u.username_key, a.id DESC""").fetchall()
        users = {}
        for row in rows:
            user = users.setdefault(row["user_id"], {"id": row["user_id"], "username": row["username"], "logins": []})
            if row["logged_in_at"] is not None:
                user["logins"].append({"at": row["logged_in_at"], "ip": row["ip"],
                                       "platform": row["platform"], "entry": row["entry"]})
        return {"users": list(users.values())}

    def create_user(self, session, username):
        self.administrator(session)
        name, key = username_key(username)
        user_id = str(uuid4())
        with self.database.connect() as connection:
            inserted = connection.execute('INSERT OR IGNORE INTO users(id, username, username_key) VALUES (?, ?, ?)',
                                          (user_id, name, key)).rowcount
        if not inserted:
            raise HTTPException(409, "用户名已存在")
        return Session('', '', user_id, name).profile()

    def delete_user(self, session, user_id):
        self.administrator(session)
        if user_id == ADMIN_ID:
            raise HTTPException(403, "不能删除管理员")
        with self.database.connect() as connection:
            if not connection.execute('DELETE FROM users WHERE id=?', (user_id,)).rowcount:
                raise HTTPException(404, "用户不存在")

    def logout(self, response: Response, session):
        digest, client = session.digest, session.client
        with self.database.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute("SELECT route_family FROM sessions WHERE digest=?", (digest,)).fetchone()
            if row and row["route_family"]:
                connection.execute("DELETE FROM sessions WHERE route_family=?", (row["route_family"],))
            else:
                connection.execute("DELETE FROM sessions WHERE digest=?", (digest,))
        if client.startswith("web"):
            lan = client == "web-lan"
            response.delete_cookie(
                LAN_COOKIE_NAME if lan else COOKIE_NAME, path="/",
                secure=self.settings.lan_origin.startswith("https:") if lan else not self.settings.insecure_dev,
                httponly=True, samesite="strict",
            )
        return {"authenticated": False}
