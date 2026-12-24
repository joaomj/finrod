"""Hand-rolled plaintext Matrix client (from the vertical-slice spike).

Only the calls Finrod needs: login with a persisted session, sync with
a persisted token, join/leave, send with a deterministic transaction
id, typing, authenticated media download, joined members, and an
event_id_only pusher. Inbound dedupe is by Matrix event_id in the
transcript store.
"""
import asyncio
import hashlib
import http.server
import json
import os
import pathlib
import threading
import urllib.parse

import httpx


class MatrixError(RuntimeError):
    def __init__(self, status: int, errcode: str):
        super().__init__(f"Matrix {status} {errcode}")
        self.status = status
        self.errcode = errcode


class MatrixClient:
    def __init__(self, base_url: str, state_path: pathlib.Path):
        self.base_url = base_url.rstrip("/")
        self.state_path = state_path
        self.state = self._load()
        self.http = httpx.AsyncClient(timeout=60.0)

    def _load(self) -> dict:
        try:
            return json.loads(self.state_path.read_text())
        except (OSError, ValueError):
            return {}

    def save(self) -> None:
        self.state_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.state_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.state))
        os.chmod(tmp, 0o600)
        tmp.replace(self.state_path)

    async def close(self) -> None:
        await self.http.aclose()

    async def _request(self, method: str, path: str, *, token: str | None = None,
                       params: dict | None = None, json_body=None, content: bytes | None = None,
                       content_type: str | None = None, retries: int = 3):
        headers = {}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        if content_type:
            headers["Content-Type"] = content_type
        last_exc: Exception | None = None
        for attempt in range(retries):
            try:
                resp = await self.http.request(method, self.base_url + path, headers=headers,
                                               params=params, json=json_body, content=content)
            except httpx.HTTPError as exc:
                last_exc = exc
                await asyncio.sleep(0.5 * (attempt + 1))
                continue
            if resp.status_code == 429 or resp.status_code >= 500:
                if attempt + 1 < retries:
                    wait = float(resp.headers.get("Retry-After", "0") or 0) or 0.5 * (attempt + 1)
                    await asyncio.sleep(min(wait, 10.0))
                    continue
            if resp.status_code >= 400:
                try:
                    errcode = resp.json().get("errcode", "?")
                except ValueError:
                    errcode = "?"
                raise MatrixError(resp.status_code, errcode)
            try:
                return resp.json()
            except ValueError:
                return resp.content
        raise RuntimeError(f"request failed after retries: {last_exc}")

    # -- auth ---------------------------------------------------------------
    async def login(self, user: str, password: str, device_name: str = "Finrod") -> dict:
        key = f"token:{user}"
        if key in self.state:
            try:
                me = await self.whoami(self.state[key]["access_token"])
                if me.get("user_id") == user:
                    return self.state[key]
            except MatrixError:
                pass
            self.state.pop(key, None)
        data = await self._request("POST", "/_matrix/client/v3/login", json_body={
            "type": "m.login.password",
            "identifier": {"type": "m.id.user", "user": user},
            "password": password,
            "initial_device_display_name": device_name,
        })
        assert isinstance(data, dict) and "access_token" in data
        self.state[key] = {"access_token": data["access_token"], "device_id": data.get("device_id"),
                           "user_id": data["user_id"]}
        self.save()
        return self.state[key]

    def forget_login(self, user: str) -> None:
        self.state.pop(f"token:{user}", None)
        self.state.pop(f"since:{user}", None)
        self.save()

    async def whoami(self, token: str) -> dict:
        data = await self._request("GET", "/_matrix/client/v3/account/whoami", token=token)
        assert isinstance(data, dict)
        return data

    # -- sync ---------------------------------------------------------------
    async def sync(self, token: str, since: str | None, timeout_ms: int = 30_000) -> dict:
        params: dict[str, str] = {"timeout": str(timeout_ms)}
        if since:
            params["since"] = since
        data = await self._request("GET", "/_matrix/client/v3/sync", token=token, params=params, retries=4)
        assert isinstance(data, dict)
        return data

    def saved_since(self, user: str) -> str | None:
        return self.state.get(f"since:{user}")

    def save_since(self, user: str, since: str) -> None:
        if self.state.get(f"since:{user}") != since:
            self.state[f"since:{user}"] = since
            self.save()

    # -- rooms --------------------------------------------------------------
    async def join(self, token: str, room_id: str) -> None:
        await self._request("POST", f"/_matrix/client/v3/rooms/{urllib.parse.quote(room_id, safe='')}/join",
                            token=token, json_body={})

    async def leave(self, token: str, room_id: str) -> None:
        await self._request("POST", f"/_matrix/client/v3/rooms/{urllib.parse.quote(room_id, safe='')}/leave",
                            token=token, json_body={})

    async def joined_members(self, token: str, room_id: str) -> list[str]:
        data = await self._request(
            "GET", f"/_matrix/client/v3/rooms/{urllib.parse.quote(room_id, safe='')}/joined_members", token=token)
        assert isinstance(data, dict)
        return list(data.get("joined", {}).keys())

    async def send_message(self, token: str, room_id: str, content: dict, txn_id: str) -> str:
        data = await self._request(
            "PUT", f"/_matrix/client/v3/rooms/{urllib.parse.quote(room_id, safe='')}/send/m.room.message/{urllib.parse.quote(txn_id, safe='')}",
            token=token, json_body=content)
        assert isinstance(data, dict)
        return data["event_id"]

    async def messages(self, token: str, room_id: str, from_token: str, limit: int = 100) -> list[dict]:
        """Room history backwards from a token (after joining: messages sent
        before the join never arrive by sync). Newest first."""
        data = await self._request(
            "GET", f"/_matrix/client/v3/rooms/{urllib.parse.quote(room_id, safe='')}/messages",
            token=token, params={"dir": "b", "limit": str(limit), "from": from_token})
        assert isinstance(data, dict)
        return data.get("chunk", [])

    async def typing(self, token: str, room_id: str, user_id: str, is_typing: bool) -> None:
        await self._request(
            "PUT", f"/_matrix/client/v3/rooms/{urllib.parse.quote(room_id, safe='')}/typing/{urllib.parse.quote(user_id, safe='')}",
            token=token, json_body={"typing": is_typing, "timeout": 30000})

    # -- media --------------------------------------------------------------
    async def download_media(self, token: str, mxc_uri: str) -> bytes:
        server, media_id = _mxc_parts(mxc_uri)
        data = await self._request(
            "GET", f"/_matrix/client/v1/media/download/{urllib.parse.quote(server, safe='')}/{urllib.parse.quote(media_id, safe='')}",
            token=token)
        assert isinstance(data, bytes)
        return data

    # -- pusher ---------------------------------------------------------------
    async def set_pusher(self, token: str, *, app_id: str, pushkey: str, url: str, device_id: str) -> None:
        """An event_id_only pusher: Tuwunel learns only counts and event ids,
        never message bodies or senders (plaintext rooms)."""
        await self._request("POST", "/_matrix/client/v3/pushers/set", token=token, json_body={
            "kind": "http",
            "app_id": app_id,
            "app_display_name": "Finrod",
            "device_display_name": "Finrod",
            "pushkey": pushkey,
            "lang": "en",
            "data": {"format": "event_id_only", "url": url},
            "profile_tag": device_id,
            "append": False,
        })


def _mxc_parts(mxc_uri: str) -> tuple[str, str]:
    rest = mxc_uri.removeprefix("mxc://")
    server, _, media_id = rest.partition("/")
    return server, media_id


def deterministic_txn(*parts: str) -> str:
    return "finrod-" + hashlib.sha256("\x00".join(parts).encode()).hexdigest()[:40]


class PushListener:
    """A loopback-only HTTP sink for pusher calls: accepts and discards.

    The payload carries only event ids and counts; nothing is stored."""

    def __init__(self, host: str, port: int):
        self._server = http.server.ThreadingHTTPServer((host, port), self._handler())
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)

    @staticmethod
    def _handler():
        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                if length:
                    self.rfile.read(length)
                body = b'{"rejected":[]}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        return Handler

    def start(self) -> None:
        self._thread.start()

    def stop(self) -> None:
        self._server.shutdown()
        self._server.server_close()
