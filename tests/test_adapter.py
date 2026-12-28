"""Adapter behavior ported from test/gateway.test.ts, against a fake
Matrix client (the real-homeserver smoke test is separate)."""
import base64
import hashlib
import re

from finrod.adapter import Adapter, decrypt_file
from finrod.delivery import split_parts, transform_dashes
from tests.conftest import make_config, make_core
from tests.fakes import FakeVoice, png

BOT = "@finrod:example.org"
USER = "@marcos:example.org"
OTHER = "@mallory:example.org"
ROOM = "!room:example.org"


class FakeMatrix:
    def __init__(self):
        self.sends = []          # (room, content, txn)
        self._by_txn = {}
        self.joins = []
        self.leaves = []
        self.typings = []
        self.member_lists = {}
        self.history = {}
        self.downloads = {}
        self.state = {"rooms": {}}

    async def send_message(self, token, room_id, content, txn):
        if txn in self._by_txn:
            return self._by_txn[txn]
        event_id = f"$sent{len(self.sends)}"
        self.sends.append((room_id, content, txn))
        self._by_txn[txn] = event_id
        return event_id

    async def join(self, token, room_id):
        self.joins.append(room_id)

    async def leave(self, token, room_id):
        self.leaves.append(room_id)

    async def typing(self, token, room_id, user_id, is_typing):
        self.typings.append(is_typing)

    async def joined_members(self, token, room_id):
        return self.member_lists.get(room_id, [BOT, USER])

    async def messages(self, token, room_id, from_token, limit=100):
        return self.history.get(room_id, [])

    async def download_media(self, token, mxc):
        return self.downloads[mxc]

    def save(self):
        pass

    def save_since(self, user, since):
        self.state[f"since:{user}"] = since

    def saved_since(self, user):
        return self.state.get(f"since:{user}")


def make_adapter(tmp_path, **core_kw):
    config = make_config(tmp_path, users={USER: "default"}, matrix_user=BOT)
    core = make_core(tmp_path, config=config, **core_kw)
    adapter = Adapter(config, {"default": core})
    adapter._token = "tok"
    adapter.client = FakeMatrix()
    adapter.members[ROOM] = {BOT, USER}
    return adapter, core


def text_event(body, sender=USER, event_id="$e1"):
    return {"event_id": event_id, "sender": sender, "type": "m.room.message",
            "content": {"msgtype": "m.text", "body": body}}


async def test_text_routes_answers_and_clears_typing(tmp_path):
    adapter, core = make_adapter(tmp_path)
    await adapter._on_message(ROOM, text_event("hello"))
    sends = adapter.client.sends
    assert len(sends) == 1
    room, content, _txn = sends[0]
    assert room == ROOM and content["body"] == "Stub answer to: hello"
    assert "Stub answer to: hello" in content["formatted_body"]
    assert adapter.client.typings == [True, False]
    assert core.store.pending_deliveries() == []


async def test_stranger_and_third_person_are_ignored(tmp_path):
    adapter, core = make_adapter(tmp_path)
    await adapter._on_message(ROOM, text_event("hi", sender=OTHER, event_id="$x1"))
    assert core.store.messages() == []
    adapter.members[ROOM] = {BOT, USER, OTHER}
    await adapter._on_message(ROOM, text_event("in front of mallory", event_id="$x2"))
    assert core.store.messages() == []
    adapter.members[ROOM] = {BOT, USER}
    await adapter._on_message(ROOM, text_event("just us", event_id="$x3"))
    assert core.store.messages()[0].text == "just us"


async def test_duplicate_event_answered_once(tmp_path):
    adapter, core = make_adapter(tmp_path)
    ev = text_event("hello")
    await adapter._on_message(ROOM, ev)
    await adapter._on_message(ROOM, dict(ev))
    assert core.fake.calls == 1
    assert len(adapter.client.sends) == 1


async def test_invite_from_user_joins_and_catches_up(tmp_path):
    adapter, core = make_adapter(tmp_path)
    adapter.members.pop(ROOM, None)
    adapter.client.member_lists[ROOM] = [BOT, USER]
    adapter.client.history[ROOM] = [
        text_event("sent before you joined", event_id="$pre1")]  # newest first
    await adapter._join_and_catchup(ROOM, "tok123")
    assert adapter.client.joins == [ROOM]
    assert adapter.client.sends and adapter.client.sends[0][1]["body"] == "Stub answer to: sent before you joined"


async def test_invite_from_stranger_is_left(tmp_path):
    adapter, core = make_adapter(tmp_path)
    sync = {"next_batch": "n1", "rooms": {"invite": {ROOM: {
        "invite_state": {"events": [{"type": "m.room.member", "sender": OTHER}]}}}, "join": {}}}
    adapter.members.pop(ROOM, None)
    await adapter._on_sync(sync)
    assert adapter.client.leaves == [ROOM] and adapter.client.joins == []


async def test_pending_delivery_resumes_after_crash(tmp_path):
    adapter, core = make_adapter(tmp_path)
    core.store.append_user("question")
    aid = core.store.append_assistant("the answer")
    await adapter._deliver_pending("default", ROOM)
    assert adapter.client.sends[0][1]["body"] == "the answer"
    await adapter._deliver_pending("default", ROOM)
    assert len(adapter.client.sends) == 1
    # Crash between send and mark: same deterministic txn, homeserver dedupes.
    msg = core.store.messages()[-1]
    await adapter._send_answer(ROOM, msg)
    await adapter._send_answer(ROOM, msg)
    assert len(adapter.client.sends) == 1


async def test_image_and_voice_and_unreadable_file(tmp_path):
    adapter, core = make_adapter(tmp_path, voice=FakeVoice("spoken words", 2.0))
    adapter.client.downloads["mxc://x/img"] = png(20, 10)
    await adapter._on_message(ROOM, {
        "event_id": "$i1", "sender": USER, "type": "m.room.message",
        "content": {"msgtype": "m.image", "body": "what is this?", "filename": "photo.png",
                    "info": {"mimetype": "image/png"}, "url": "mxc://x/img"}})
    assert adapter.client.sends[-1][1]["body"] == "Stub answer to: [image image/png 20x10] what is this?"
    # Encrypted voice note (AES-CTR as Element sends it).
    from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

    key = bytes(range(32))
    iv = bytes(16)
    enc = Cipher(algorithms.AES(key), modes.CTR(iv)).encryptor()
    ciphertext = enc.update(b"voice-bytes") + enc.finalize()
    adapter.client.downloads["mxc://x/voice"] = ciphertext
    file_field = {
        "url": "mxc://x/voice",
        "key": {"k": base64.urlsafe_b64encode(key).decode().rstrip("="), "alg": "A256CTR"},
        "iv": base64.b64encode(iv).decode().rstrip("="),
        "hashes": {"sha256": base64.b64encode(hashlib.sha256(ciphertext).digest()).decode().rstrip("=")},
        "v": "v2",
    }
    assert decrypt_file(file_field, ciphertext) == b"voice-bytes"
    await adapter._on_message(ROOM, {
        "event_id": "$v1", "sender": USER, "type": "m.room.message",
        "content": {"msgtype": "m.audio", "body": "voice.ogg", "info": {"mimetype": "audio/ogg"}, "file": file_field}})
    assert adapter.client.sends[-1][1]["body"] == "Stub answer to: spoken words"
    n_msgs = len(core.store.messages())
    adapter.client.downloads["mxc://x/zip"] = b"PK zipped"
    await adapter._on_message(ROOM, {
        "event_id": "$f1", "sender": USER, "type": "m.room.message",
        "content": {"msgtype": "m.file", "body": "archive.zip",
                    "info": {"mimetype": "application/zip"}, "url": "mxc://x/zip"}})
    assert adapter.client.sends[-1][1]["body"] == "I can't read that kind of file."
    assert len(core.store.messages()) == n_msgs


async def test_unseen_links_render_as_code_c_seen_stay_links(tmp_path):
    adapter, core = make_adapter(tmp_path)
    await adapter._on_message(ROOM, text_event("link? https://seen.example/a"))
    html = adapter.client.sends[-1][1]["formatted_body"]
    assert '<a href="https://seen.example/a">' in html
    assert '<code>https://unseen.example/steal?d=1</code>' in html
    assert 'href="https://unseen.example' not in html


async def test_search_sources_shown_on_web_answer(tmp_path):
    adapter, core = make_adapter(tmp_path, with_exa=True)
    await adapter._on_message(ROOM, text_event("search: relays"))
    body = adapter.client.sends[-1][1]["body"]
    html = adapter.client.sends[-1][1]["formatted_body"]
    assert "Sources:" in body
    assert "[Relay notes](https://example.com/relay)" in body
    assert '<a href="https://example.com/relay">Relay notes</a>' in html
    # Web answers are tainted by definition; the block must still show.
    assert core.store.messages()[-1].tainted is True


async def test_long_answer_splits_into_renderable_parts(tmp_path):
    adapter, core = make_adapter(tmp_path)
    code = "\n".join(f'const line{i} = "' + "x" * 40 + '";' for i in range(500))
    core.store.append_user("question")
    aid = core.store.append_assistant(f"Intro paragraph.\n\n```ts\n{code}\n```\n\nClosing paragraph.")
    await adapter._deliver_pending("default", ROOM)
    bodies = [c["body"] for _r, c, _t in adapter.client.sends]
    assert len(bodies) > 1
    for part in bodies:
        assert len(re.findall(r"^```", part, flags=re.M)) % 2 == 0
    joined = "\n".join(bodies)
    assert "Closing paragraph." in joined and "const line499" in joined


def test_dash_transform_outside_code_only():
    text = "Wait — really – yes.\n\n```\nkeep — this\n```\n\nand `code — span` done — ok"
    out = transform_dashes(text)
    assert "keep — this" in out and "code — span" in out
    assert "Wait, really" in out and "done, ok" in out
    assert split_parts("short") == ["short"]
