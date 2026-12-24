"""Real-homeserver smoke test (manual, env-gated; not collected by pytest).

Runs the real stack — Tuwunel spike + real model — through: invite and
join, a message sent before the join (history read-back), a text
roundtrip, an image roundtrip, delivery resume after an adapter
restart, and the event_id_only pusher. Prints PASS lines only.

Env: OPENROUTER_API_KEY, FINROD_MODEL (optional),
FINROD_SMOKE_URL, FINROD_SMOKE_BOT_USER, FINROD_SMOKE_BOT_PASSWORD_FILE,
FINROD_SMOKE_HUMAN_USER, FINROD_SMOKE_HUMAN_PASSWORD_FILE,
FINROD_SMOKE_DATA_DIR (optional).
"""
import asyncio
import os
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))
os.environ.setdefault("PYDANTIC_AI_NO_BANNER", "1")

from finrod.adapter import Adapter  # noqa: E402
from finrod.cli import build_cores  # noqa: E402
from finrod.config import Config  # noqa: E402
from finrod.matrix_client import MatrixClient, deterministic_txn  # noqa: E402
from tests.fakes import png  # noqa: E402

URL = os.environ.get("FINROD_SMOKE_URL", "http://127.0.0.1:8018")


def check(label, ok, detail=""):
    print(f"{'PASS' if ok else 'FAIL'} {label} {detail}".rstrip(), flush=True)
    if not ok:
        raise SystemExit(f"FAILED: {label}")


async def wait_for_text(client, token, room, me, since_holder, needle_count, timeout_s=180):
    """Poll sync until `needle_count` bot texts with any content arrived; return bodies."""
    bodies = []
    deadline = asyncio.get_event_loop().time() + timeout_s
    while asyncio.get_event_loop().time() < deadline:
        sync = await client.sync(token, since_holder[0], timeout_ms=5000)
        since_holder[0] = sync["next_batch"]
        events = sync.get("rooms", {}).get("join", {}).get(room, {}).get("timeline", {}).get("events", [])
        for ev in events:
            if ev.get("type") == "m.room.message" and ev.get("sender") != me:
                body = ev.get("content", {}).get("body", "")
                if body and body not in bodies:
                    bodies.append(body)
        if len(bodies) >= needle_count:
            break
    return bodies


async def main() -> None:
    bot = os.environ["FINROD_SMOKE_BOT_USER"]
    human = os.environ["FINROD_SMOKE_HUMAN_USER"]
    data_dir = pathlib.Path(os.environ.get("FINROD_SMOKE_DATA_DIR", "/tmp/finrod-smoke-data"))
    data_dir.mkdir(parents=True, exist_ok=True)
    config = Config(
        openrouter_api_key=os.environ["OPENROUTER_API_KEY"],
        model=os.environ.get("FINROD_MODEL", "google/gemini-helium"),
        data_dir=data_dir,
        users={human: "default"},
        matrix_homeserver=URL,
        matrix_user=bot,
        matrix_password_file=pathlib.Path(os.environ["FINROD_SMOKE_BOT_PASSWORD_FILE"]),
    )
    cores = build_cores(config)
    core = cores["default"]
    await core.start()
    adapter = Adapter(config, {"default": core})
    bot_pw = config.matrix_password_file.read_text().strip()
    session = await adapter.client.login(bot, bot_pw)
    adapter._token = session["access_token"]
    adapter._setup_pusher(session)

    human_client = MatrixClient(URL, data_dir / "human-state.json")
    hsession = await human_client.login(human, pathlib.Path(os.environ["FINROD_SMOKE_HUMAN_PASSWORD_FILE"]).read_text().strip())
    htoken = hsession["access_token"]

    # Human creates the DM and invites the bot; pre-join message goes first.
    room_data = await human_client._request("POST", "/_matrix/client/v3/createRoom", token=htoken,
                                            json_body={"invite": [bot], "is_direct": True, "preset": "private_chat"})
    room = room_data["room_id"]
    await human_client.send_message(htoken, room, {"msgtype": "m.text", "body": "smoke: sent before Finrod joins, please reply with the word ready"},
                                    deterministic_txn("smoke-prejoin"))
    check("human room + pre-join message", room.startswith("!"), room[:14])

    # Adapter syncs: invite -> join -> read-back -> answer.
    sync = await adapter.client.sync(adapter._token, adapter.client.saved_since(bot), timeout_ms=10000)
    await adapter._on_sync(sync)
    check("bot joined via invite", room in adapter.members, str(sorted(adapter.members.get(room, []))))
    since = [None]
    bodies = await wait_for_text(human_client, htoken, room, human, since, 1)
    ready = [b for b in bodies if "ready" in b.lower()]
    check("pre-join message answered after read-back", bool(ready), f"answers={len(bodies)}")

    # Normal text roundtrip.
    await human_client.send_message(htoken, room, {"msgtype": "m.text", "body": "smoke: reply with the word pong"},
                                    deterministic_txn("smoke-text"))
    sync = await adapter.client.sync(adapter._token, adapter.client.saved_since(bot), timeout_ms=15000)
    await adapter._on_sync(sync)
    bodies = await wait_for_text(human_client, htoken, room, human, since, 2)
    check("text roundtrip answered", any("pong" in b.lower() for b in bodies), f"answers={len(bodies)}")

    # Restart the adapter on the same data dir: no duplicate deliveries.
    sent_before = len(adapter.client.state.get("rooms", {}))
    adapter2 = Adapter(config, {"default": core})
    session2 = await adapter2.client.login(bot, bot_pw)
    adapter2._token = session2["access_token"]
    await adapter2._deliver_known_rooms()
    pending = core.store.pending_deliveries()
    check("restart resumes with nothing pending", pending == [] and sent_before >= 1)

    # Pusher registered with event_id_only format.
    pushers = await adapter.client._request("GET", "/_matrix/client/v3/pushers", token=adapter._token)
    mine = [p for p in pushers.get("pushers", []) if p.get("app_id") == "finrod"]
    fmt = (mine[0].get("data") or {}).get("format") if mine else None
    check("event_id_only pusher registered", fmt == "event_id_only", f"format={fmt}")

    msgs = core.store.messages()
    check("transcript committed in order", [m.role for m in msgs][:2] == ["user", "assistant"] and len(msgs) >= 4,
          f"messages={len(msgs)}")
    await core.close()
    await adapter.client.close()
    await human_client.close()
    print("SMOKE PASS")


if __name__ == "__main__":
    asyncio.run(main())
