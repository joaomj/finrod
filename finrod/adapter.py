"""The Matrix adapter: one bot account, sync loop, routing, delivery.

Replaces the TS gateway (Decision 10): invites from known users are
joined (with a history read-back for messages sent before the join),
strangers' invites are left, rooms with a third person are ignored,
media is downloaded (decrypted when Element encrypted it) and handed
to the core, and answers go back as deterministic-transaction sends
resumed from the store's pending deliveries after any crash.
"""
import asyncio
import base64
import logging
import time
from pathlib import Path

from finrod.core import Core
from finrod.delivery import code_unseen, render_html, split_parts, transform_dashes
from finrod.files import FileRefused
from finrod.matrix_client import MatrixClient, MatrixError, PushListener, deterministic_txn
from finrod.store import Message
from finrod.voice import VoiceRefused

logger = logging.getLogger("finrod.adapter")

REFUSALS = {
    "too_large": "That file is too large for me.",
    "unsupported": "I can't read that kind of file.",
    "model_cannot_image": "I can't read images with the model I'm running right now.",
    "model_cannot_pdf": "I can't read PDFs with the model I'm running right now.",
    "unreadable": "I couldn't read that file.",
}
AUDIO_EXTENSIONS = {
    "audio/ogg": "ogg", "audio/opus": "ogg", "audio/mp4": "m4a", "audio/mpeg": "mp3",
    "audio/wav": "wav", "audio/x-wav": "wav", "audio/webm": "webm", "audio/aac": "aac",
}


def decrypt_file(file_field: dict, data: bytes) -> bytes:
    """Decrypt an Element-encrypted attachment (AES-CTR, v2 file field)."""
    from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

    if not isinstance(file_field, dict) or "key" not in file_field:
        return data
    key = base64.urlsafe_b64decode(file_field["key"]["k"] + "=" * (-len(file_field["key"]["k"]) % 4))
    iv_b64 = file_field["iv"]
    iv = base64.b64decode(iv_b64 + "=" * (-len(iv_b64) % 4))
    iv = iv.ljust(16, b"\x00")[:16]
    decryptor = Cipher(algorithms.AES(key), modes.CTR(iv)).decryptor()
    return decryptor.update(data) + decryptor.finalize()


class Adapter:
    def __init__(self, config, cores: dict[str, Core]):
        self.config = config
        self.cores = cores  # profile -> Core
        self.client = MatrixClient(config.matrix_homeserver, config.data_dir / "matrix-state.json")
        self.bot_id = config.matrix_user
        self._token: str | None = None
        self._push: PushListener | None = None
        self._stopped = asyncio.Event()
        self.members: dict[str, set[str]] = {}

    def stop(self) -> None:
        self._stopped.set()

    async def run(self) -> None:
        password = self.config.matrix_password_file.read_text(encoding="utf-8").strip()
        session = await self.client.login(self.bot_id, password)
        self._token = session["access_token"]
        self._setup_pusher(session)
        await self._deliver_known_rooms()
        backoff = 1.0
        while not self._stopped.is_set():
            try:
                since = self.client.saved_since(self.bot_id)
                sync = await self.client.sync(self._token, since, timeout_ms=30_000)
                backoff = 1.0
                await self._on_sync(sync)
            except MatrixError as exc:
                logger.warning("step=sync matrix error %s %s", exc.status, exc.errcode)
                if exc.status == 401:
                    self.client.forget_login(self.bot_id)
                    session = await self.client.login(self.bot_id, password)
                    self._token = session["access_token"]
                await self._sleep(backoff)
                backoff = min(backoff * 2, 30.0)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.warning("step=sync failed (%s)", type(exc).__name__)
                await self._sleep(backoff)
                backoff = min(backoff * 2, 30.0)
        if self._push:
            self._push.stop()
        await self.client.close()

    async def _sleep(self, seconds: float) -> None:
        try:
            await asyncio.wait_for(self._stopped.wait(), seconds)
        except asyncio.TimeoutError:
            pass

    def _setup_pusher(self, session: dict) -> None:
        import os
        listen = os.environ.get("FINROD_PUSH_LISTEN", "127.0.0.1:8788")
        host, _, port = listen.rpartition(":")
        try:
            self._push = PushListener(host or "127.0.0.1", int(port or 8788))
            self._push.start()
        except OSError as exc:
            logger.warning("step=pusher listener failed (%s)", type(exc).__name__)
            self._push = None
            return
        device_id = session.get("device_id") or "finrod"

        async def register() -> None:
            try:
                await self.client.set_pusher(
                    self._token, app_id="finrod", pushkey=f"finrod:{device_id}",
                    url=f"http://{host or '127.0.0.1'}:{port or 8788}/push", device_id=device_id)
            except Exception as exc:
                logger.warning("step=pusher failed (%s)", type(exc).__name__)

        asyncio.get_running_loop().create_task(register())

    # -- sync processing ------------------------------------------------------
    async def _on_sync(self, sync: dict) -> None:
        rooms = sync.get("rooms", {})
        for room_id, invite in rooms.get("invite", {}).items():
            inviter = invite.get("invite_state", {}).get("events", [])
            sender = next((e.get("sender") for e in inviter if e.get("type") == "m.room.member"), None)
            if sender in self.config.users:
                await self._join_and_catchup(room_id, sync.get("next_batch"))
            else:
                logger.info("step=invite left room from=%s", sender)
                try:
                    await self.client.leave(self._token, room_id)
                except Exception:
                    pass
        for room_id, joined in rooms.get("join", {}).items():
            self._track_members(room_id, joined)
            for ev in joined.get("timeline", {}).get("events", []):
                if ev.get("type") == "m.room.member":
                    self._track_member(room_id, ev)
            for ev in joined.get("timeline", {}).get("events", []):
                if ev.get("type") == "m.room.message":
                    await self._on_message(room_id, ev)
        if sync.get("next_batch"):
            self.client.save_since(self.bot_id, sync["next_batch"])

    def _track_members(self, room_id: str, joined: dict) -> None:
        members = self.members.setdefault(room_id, set())
        for ev in joined.get("state", {}).get("events", []):
            self._track_member(room_id, ev, into=members)

    def _track_member(self, room_id: str, ev: dict, into: set[str] | None = None) -> None:
        members = into if into is not None else self.members.setdefault(room_id, set())
        if ev.get("type") != "m.room.member":
            return
        user_id = ev.get("state_key") or ev.get("sender")
        membership = ev.get("content", {}).get("membership")
        if not user_id:
            return
        if membership == "join":
            members.add(user_id)
        elif membership in ("leave", "ban"):
            members.discard(user_id)

    async def _join_and_catchup(self, room_id: str, from_token: str | None) -> None:
        try:
            await self.client.join(self._token, room_id)
        except Exception as exc:
            logger.warning("step=join failed (%s)", type(exc).__name__)
            return
        try:
            members = await self.client.joined_members(self._token, room_id)
        except Exception:
            members = []
        self.members[room_id] = set(members)
        profile = self._profile_for(room_id, members)
        if profile:
            self._remember_room(room_id, profile)
        if from_token:
            try:
                chunk = await self.client.messages(self._token, room_id, from_token, limit=100)
            except Exception as exc:
                logger.warning("step=history readback failed (%s)", type(exc).__name__)
                chunk = []
            for ev in reversed(chunk):
                if ev.get("type") == "m.room.message":
                    await self._on_message(room_id, ev)
        if profile:
            await self._deliver_pending(profile, room_id)

    def _profile_for(self, room_id: str, members: list[str]) -> str | None:
        others = [m for m in members if m != self.bot_id]
        if len(others) == 1:
            return self.config.users.get(others[0])
        return None

    def _remember_room(self, room_id: str, profile: str) -> None:
        rooms = self.client.state.setdefault("rooms", {})
        if rooms.get(room_id) != profile:
            rooms[room_id] = profile
            self.client.save()

    async def _deliver_known_rooms(self) -> None:
        for room_id, profile in list(self.client.state.get("rooms", {}).items()):
            await self._deliver_pending(profile, room_id)

    # -- messages -------------------------------------------------------------
    async def _on_message(self, room_id: str, ev: dict) -> None:
        sender = ev.get("sender")
        event_id = ev.get("event_id")
        if not sender or sender == self.bot_id or not event_id:
            return
        profile = self.config.users.get(sender)
        if not profile:
            return
        members = self.members.get(room_id)
        if members is None:
            try:
                members = set(await self.client.joined_members(self._token, room_id))
                self.members[room_id] = members
            except Exception:
                return
        if members - {self.bot_id, sender}:
            return  # a third person is here: Finrod stays out
        content = ev.get("content") or {}
        msgtype = content.get("msgtype")
        core = self.cores[profile]
        try:
            await self.client.typing(self._token, room_id, self.bot_id, True)
        except Exception:
            pass
        try:
            if msgtype == "m.text":
                await core.submit_text(str(content.get("body") or ""), event_id=event_id)
            elif msgtype == "m.audio":
                data = await self._download(content)
                ext = AUDIO_EXTENSIONS.get((content.get("info") or {}).get("mimetype", ""), "ogg")
                await core.submit_voice(data, ext, event_id=event_id)
            elif msgtype in ("m.image", "m.file"):
                data = await self._download(content)
                name = content.get("filename") or str(content.get("body") or "file")
                caption = str(content.get("body") or "")
                if caption == name:
                    caption = ""
                media_type = (content.get("info") or {}).get("mimetype")
                await core.submit_file(caption, name, media_type, data, event_id=event_id)
            else:
                await self._send_notice(room_id, "I can't read that kind of message.", event_id)
                return
        except FileRefused as exc:
            await self._send_notice(room_id, REFUSALS.get(exc.reason, REFUSALS["unreadable"]), event_id)
            return
        except VoiceRefused as exc:
            text = ("Voice notes aren't set up yet." if exc.reason == "not_configured"
                    else "I couldn't understand that voice note.")
            await self._send_notice(room_id, text, event_id)
            return
        except Exception as exc:
            logger.warning("step=message handling failed (%s)", type(exc).__name__)
            await self._send_notice(room_id, "I couldn't pass your message on. Please try again.", event_id)
            return
        finally:
            try:
                await self.client.typing(self._token, room_id, self.bot_id, False)
            except Exception:
                pass
        await self._deliver_pending(profile, room_id)

    async def _download(self, content: dict) -> bytes:
        file_field = content.get("file")
        url_field = content.get("url")
        if isinstance(file_field, dict) and file_field.get("url"):
            data = await self.client.download_media(self._token, file_field["url"])
            return decrypt_file(file_field, data)
        if url_field:
            return await self.client.download_media(self._token, url_field)
        raise FileRefused("unreadable")

    async def _send_notice(self, room_id: str, text: str, source_event_id: str) -> None:
        content = {"msgtype": "m.text", "body": text}
        try:
            await self.client.send_message(self._token, room_id, content,
                                           deterministic_txn("notice", source_event_id))
        except Exception as exc:
            logger.warning("step=notice send failed (%s)", type(exc).__name__)

    async def _deliver_pending(self, profile: str, room_id: str) -> None:
        core = self.cores[profile]
        for msg in core.store.pending_deliveries():
            try:
                await self._send_answer(room_id, msg)
            except Exception as exc:
                logger.warning("step=delivery failed msg=%d (%s)", msg.id, type(exc).__name__)
                return
            core.store.mark_delivered(msg.id)

    async def _send_answer(self, room_id: str, msg: Message) -> None:
        text = transform_dashes(msg.text or "Interrupted.")
        if msg.sources and not msg.tainted:
            lines = "\n".join(
                f"- [{s.get('title', s.get('url', ''))}]({s.get('url', '')})" for s in msg.sources if s.get("url"))
            if lines:
                text = f"{text}\n\nSources:\n{lines}"
        text = code_unseen(text, msg.unseen)
        for index, part in enumerate(split_parts(text)):
            content = {"msgtype": "m.text", "body": part}
            part_html = render_html(part)
            if "<" in part_html:
                content["format"] = "org.matrix.custom.html"
                content["formatted_body"] = part_html
            await self.client.send_message(self._token, room_id, content,
                                           deterministic_txn("reply", str(msg.id), str(index)))
