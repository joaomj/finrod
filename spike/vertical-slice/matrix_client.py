"""Hand-rolled plaintext Matrix client for the vertical-slice spike.

Covers only the ~8 calls Finrod needs (Decision 7/8): login, sync (with a
persisted token), join, send (deterministic transaction id), typing, media
download (authenticated v1), media upload, create room. Inbound dedupe is
by Matrix event_id, persisted by the caller.
"""
import asyncio
import hashlib
import json
import os
import pathlib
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

    def _save(self) -> None:
        self.state_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.state_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.state))
        os.chmod(tmp, 0o600)
        tmp.replace(self.state_path)

    async def close(self) -> None:
        await self.http.aclose()

    async def _request(self, method: str, path: str, *, token: str | None = None,
                       params: dict | None = None, json_body=None, content: bytes | None = None,
                       content_type: str | None = None, retries: int = 3) -> dict | bytes:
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
            except httpx.HTTPError as exc:  # transient transport failure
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
    async def login(self, user: str, password: str, device_name: str = "finrod spike") -> dict:
        key = f"token:{user}"
        if key in self.state:
            return self.state[key]
        data = await self._request("POST", "/_matrix/client/v3/login", json_body={
            "type": "m.login.password",
            "identifier": {"type": "m.id.user", "user": user},
            "password": password,
            "initial_device_display_name": device_name,
        })
        assert isinstance(data, dict) and "access_token" in data, data
        self.state[key] = {"access_token": data["access_token"], "device_id": data.get("device_id"),
                           "user_id": data["user_id"]}
        self._save()
        return self.state[key]

    async def whoami(self, token: str) -> dict:
        data = await self._request("GET", "/_matrix/client/v3/account/whoami", token=token)
        assert isinstance(data, dict)
        return data

    # -- sync ---------------------------------------------------------------
    async def sync(self, token: str, since: str | None, timeout_ms: int = 0) -> dict:
        params: dict[str, str] = {"timeout": str(timeout_ms)}
        if since:
            params["since"] = since
        data = await self._request("GET", "/_matrix/client/v3/sync", token=token, params=params, retries=4)
        assert isinstance(data, dict)
        return data

    def filter_since(self, user: str, fresh: bool = False) -> str | None:
        return None if fresh else self.state.get(f"since:{user}")

    def save_since(self, user: str, since: str) -> None:
        self.state[f"since:{user}"] = since
        self._save()

    # -- rooms --------------------------------------------------------------
    async def create_room(self, token: str, invite: list[str], name: str) -> str:
        data = await self._request("POST", "/_matrix/client/v3/createRoom", token=token, json_body={
            "invite": invite, "is_direct": True, "preset": "private_chat", "name": name})
        assert isinstance(data, dict)
        return data["room_id"]

    async def join(self, token: str, room_id: str) -> None:
        await self._request("POST", f"/_matrix/client/v3/rooms/{urllib.parse.quote(room_id, safe='')}/join",
                            token=token, json_body={})

    async def send_text(self, token: str, room_id: str, body: str, txn_id: str) -> str:
        data = await self._request(
            "PUT", f"/_matrix/client/v3/rooms/{urllib.parse.quote(room_id, safe='')}/send/m.room.message/{urllib.parse.quote(txn_id, safe='')}",
            token=token, json_body={"msgtype": "m.text", "body": body})
        assert isinstance(data, dict)
        return data["event_id"]

    async def send_image(self, token: str, room_id: str, mxc_uri: str, name: str, txn_id: str) -> str:
        data = await self._request(
            "PUT", f"/_matrix/client/v3/rooms/{urllib.parse.quote(room_id, safe='')}/send/m.room.message/{urllib.parse.quote(txn_id, safe='')}",
            token=token, json_body={
                "msgtype": "m.image", "body": name,
                "info": {"mimetype": "image/png", "w": 1, "h": 1},
                "url": mxc_uri})
        assert isinstance(data, dict)
        return data["event_id"]

    async def messages(self, token: str, room_id: str, from_token: str, limit: int = 30) -> list[dict]:
        """Room history backwards from a sync token (used after joining, to
        catch messages sent before the join that sync will never replay)."""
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
    async def upload_media(self, token: str, data: bytes, content_type: str, filename: str) -> str:
        resp = await self._request("POST", "/_matrix/media/v3/upload", token=token,
                                   params={"filename": filename}, content=data,
                                   content_type=content_type)
        assert isinstance(resp, dict)
        return resp["content_uri"]

    @staticmethod
    def _mxc_parts(mxc_uri: str) -> tuple[str, str]:
        rest = mxc_uri.removeprefix("mxc://")
        server, _, media_id = rest.partition("/")
        return server, media_id

    async def download_media(self, token: str, mxc_uri: str) -> bytes:
        server, media_id = self._mxc_parts(mxc_uri)
        data = await self._request(
            "GET", f"/_matrix/client/v1/media/download/{urllib.parse.quote(server, safe='')}/{urllib.parse.quote(media_id, safe='')}",
            token=token)
        assert isinstance(data, bytes)
        return data

    async def thumbnail_media(self, token: str, mxc_uri: str) -> bytes:
        server, media_id = self._mxc_parts(mxc_uri)
        data = await self._request(
            "GET", f"/_matrix/client/v1/media/thumbnail/{urllib.parse.quote(server, safe='')}/{urllib.parse.quote(media_id, safe='')}",
            token=token, params={"width": "32", "height": "32", "method": "scale"})
        assert isinstance(data, bytes)
        return data


def deterministic_txn(*parts: str) -> str:
    return "finrod-" + hashlib.sha256("\x00".join(parts).encode()).hexdigest()[:40]


def timeline_events(sync_data: dict, room_id: str) -> list[dict]:
    joined = sync_data.get("rooms", {}).get("join", {}).get(room_id, {})
    return joined.get("timeline", {}).get("events", [])


def invited_rooms(sync_data: dict) -> list[str]:
    return list(sync_data.get("rooms", {}).get("invite", {}).keys())
