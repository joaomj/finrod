"""Vertical-slice spike tests (Step 1). Run on the mini PC against the
Tuwunel spike. Prints PASS/metrics only — never message text or secrets.

Phases: accounts | matrix | mcp | pdf | bot | trigger | verify
Env: OPENROUTER_API_KEY, FINROD_MODEL, FINROD_IMLADRIS_URL/TOKEN (sourced
from Finrod's runtime env files by the harness), SPIKE_* overrides below.
"""
import asyncio
import hashlib
import hmac
import json
import os
import pathlib
import sys
import time

sys.path.insert(0, str(pathlib.Path(__file__).parent))
from matrix_client import MatrixClient, deterministic_txn, invited_rooms, timeline_events  # noqa: E402

HOME = pathlib.Path.home()
MATRIX_URL = os.environ.get("SPIKE_MATRIX_URL", "http://127.0.0.1:8018")
SERVER_NAME = os.environ.get("SPIKE_SERVER_NAME", "spike.example.org")
ACCOUNTS_DIR = pathlib.Path(os.environ.get("SPIKE_ACCOUNTS_DIR", HOME / "tuwunel-spike/accounts"))
STATE_DIR = pathlib.Path(os.environ.get("SPIKE_STATE_DIR", HOME / ".local/share/finrod/data/vertical-slice-state"))
SHARED_SECRET_FILE = pathlib.Path(os.environ.get("SPIKE_SHARED_SECRET_FILE", HOME / "tuwunel-spike/shared_secret"))
MODEL_NAME = os.environ.get("FINROD_MODEL", "google/gemini-helium")
BOT_USER = "spikebot"
HUMAN_USER = "spiketest"
OTHER_USER = "spikeother"
PNG_1X1 = bytes.fromhex(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489"
    "0000000a49444154789c6360000000020001e221bc330000000049454e44ae426082")


def mxid(user: str) -> str:
    return f"@{user}:{SERVER_NAME}"


def password(user: str) -> str:
    return (ACCOUNTS_DIR / user).read_text().strip()


def client() -> MatrixClient:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    return MatrixClient(MATRIX_URL, STATE_DIR / "matrix-state.json")


def check(label: str, ok: bool, detail: str = "") -> None:
    print(f"{'PASS' if ok else 'FAIL'} {label} {detail}".rstrip(), flush=True)
    if not ok:
        raise SystemExit(f"FAILED: {label}")


# ---------------------------------------------------------------- accounts
async def phase_accounts() -> None:
    secret = SHARED_SECRET_FILE.read_text().strip()
    c = client()
    try:
        # Already registered? A login attempt via a real token tells us.
        token = None
        if (ACCOUNTS_DIR / BOT_USER).exists():
            try:
                token = (await c.login(BOT_USER, password(BOT_USER)))["access_token"]
            except Exception:
                token = None
        if not token:
            pw = os.environ.get("SPIKE_BOT_PASSWORD") or __import__("secrets").token_urlsafe(18)
            ACCOUNTS_DIR.mkdir(parents=True, exist_ok=True)
            (ACCOUNTS_DIR / BOT_USER).write_text(pw + "\n")
            os.chmod(ACCOUNTS_DIR / BOT_USER, 0o600)
            nonce_resp = await c._request("GET", "/_synapse/admin/v1/register")
            nonce = nonce_resp["nonce"]
            mac_input = f"{nonce}\x00{BOT_USER}\x00{pw}\x00notadmin".encode()
            mac = hmac.new(secret.encode(), mac_input, hashlib.sha1).hexdigest()
            data = await c._request("POST", "/_synapse/admin/v1/register", json_body={
                "nonce": nonce, "username": BOT_USER, "password": pw, "mac": mac, "admin": False})
            print("created", data.get("user_id"))
            c.state.pop(f"token:{BOT_USER}", None)
            token = (await c.login(BOT_USER, pw))["access_token"]
        who = await c.whoami(token)
        check("bot account login + whoami", who.get("user_id") == mxid(BOT_USER), who.get("user_id", ""))
    finally:
        await c.close()


# ------------------------------------------------------------------- matrix
async def phase_matrix() -> None:
    c = client()
    try:
        bot = await c.login(BOT_USER, password(BOT_USER))
        human = await c.login(HUMAN_USER, password(HUMAN_USER))
        bt, ht = bot["access_token"], human["access_token"]
        bot_id, human_id = bot["user_id"], human["user_id"]

        stamp = str(int(time.time()))
        room = await c.create_room(ht, [bot_id], f"spike-matrix-{stamp}")
        check("human creates DM room", room.startswith("!"), room[:12])

        # Bot syncs (fresh), joins the invite, persists its sync token.
        sync = await c.sync(bt, None, timeout_ms=5000)
        check("bot sees invite", room in invited_rooms(sync))
        await c.join(bt, room)
        c.save_since(bot_id, sync["next_batch"])
        check("bot joins room", True)

        # Human sends a marker message; bot receives it on the next sync.
        marker = f"spike-matrix-{stamp}"
        await c.send_text(ht, room, marker, deterministic_txn("human", stamp, "1"))
        seen_event = None
        for _ in range(20):
            sync = await c.sync(bt, c.filter_since(bot_id), timeout_ms=10000)
            for ev in timeline_events(sync, room):
                content = ev.get("content", {})
                if ev.get("type") == "m.room.message" and content.get("body") == marker:
                    seen_event = ev["event_id"]
            c.save_since(bot_id, sync["next_batch"])
            if seen_event:
                break
        check("bot receives message via persisted-token sync", seen_event is not None, seen_event or "")

        # Typing: bot shows typing, human observes it in ephemeral sync data.
        await c.typing(bt, room, bot_id, True)
        sync = await c.sync(ht, None, timeout_ms=0)
        typing_users = sync.get("rooms", {}).get("join", {}).get(room, {}).get("ephemeral", {}).get("events", [])
        has_typing = any(bot_id in (e.get("content", {}).get("user_ids") or []) for e in typing_users)
        await c.typing(bt, room, bot_id, False)
        check("typing indicator visible to human", has_typing)

        # Deterministic send txn: same txn sent twice lands once.
        reply_txn = deterministic_txn("reply", seen_event)
        await c.send_text(bt, room, "spike reply", reply_txn)
        await c.send_text(bt, room, "spike reply", reply_txn)
        sync = await c.sync(ht, None, timeout_ms=0)
        bodies = [e.get("content", {}).get("body") for e in timeline_events(sync, room)
                  if e.get("sender") == bot_id]
        check("deterministic txn dedupes resend", bodies.count("spike reply") == 1, f"count={bodies.count('spike reply')}")

        # Media: human uploads + sends an image; bot downloads authed v1.
        uri = await c.upload_media(ht, PNG_1X1, "image/png", "spike.png")
        await c.send_image(ht, room, uri, "spike.png", deterministic_txn("img", stamp))
        got = await c.download_media(bt, uri)
        thumb = await c.thumbnail_media(bt, uri)
        check("bot downloads uploaded media (v1 authed)", got == PNG_1X1)
        check("bot downloads thumbnail", len(thumb) > 0, f"{len(thumb)} bytes")
        (STATE_DIR / "matrix-room.json").write_text(json.dumps({"room": room}))
        print("MATRIX PHASE PASS")
    finally:
        await c.close()


# ---------------------------------------------------------------------- mcp
def tool_call_names(messages) -> list[str]:
    names = []
    for msg in messages:
        for part in getattr(msg, "parts", []):
            if part.__class__.__name__ == "ToolCallPart":
                names.append(getattr(part, "tool_name", "?"))
    return names


async def phase_mcp() -> None:
    from fastmcp.client import Client
    from fastmcp.client.transports import StreamableHttpTransport
    from pydantic_ai import Agent
    from pydantic_ai.mcp import MCPToolset
    from pydantic_ai.models.openrouter import OpenRouterModel

    model = OpenRouterModel(MODEL_NAME)
    settings = {"openrouter_provider": {"zdr": True, "data_collection": "deny"}}

    async def discover(label: str, url: str, auth: str | None):
        transport = StreamableHttpTransport(url)
        client = Client(transport, auth=auth) if auth else Client(transport)
        async with client:
            tools = await client.list_tools()
        print(f"{label} tools ({len(tools)}):")
        for t in tools:
            ro = getattr(getattr(t, "annotations", None), "readOnlyHint", None)
            req = list((t.inputSchema or {}).get("required", []))
            print(f"  {t.name} readOnlyHint={ro} required={req}")
        return tools

    im_url = os.environ.get("FINROD_IMLADRIS_URL", "")
    im_token = os.environ.get("FINROD_IMLADRIS_TOKEN", "")
    check("imladris env present", bool(im_url and im_token))
    await discover("imladris", im_url, im_token)

    # Agent + MCPToolset against Imladris: model must call a discovered tool.
    from fastmcp.client import Client as FClient
    im_client = FClient(StreamableHttpTransport(im_url), auth=im_token)
    toolset = MCPToolset(im_client)
    async with toolset:
        agent = Agent(model, toolsets=[toolset], instructions="You are a helpful assistant. Reply briefly.",
                      model_settings=settings)
        result = await agent.run(
            "Search past conversations for the word 'wombat'. Reply with just: OK <number of results>.")
        names = tool_call_names(result.new_messages())
        check("agent calls Imladris tools via MCPToolset", len(names) > 0, f"calls={names} outlen={len(result.output)}")

    exa_url = "https://mcp.exa.ai/mcp?tools=web_search_exa,web_fetch_exa"
    await discover("exa", exa_url, None)
    exa_client = FClient(StreamableHttpTransport(exa_url))
    toolset = MCPToolset(exa_client)
    async with toolset:
        agent = Agent(model, toolsets=[toolset], instructions="You are a helpful assistant. Reply briefly.",
                      model_settings=settings)
        result = await agent.run("Use web search to find today's date in Sao Paulo, Brazil. Reply with just the date.")
        names = tool_call_names(result.new_messages())
        check("agent calls Exa tools via MCPToolset", len(names) > 0, f"calls={names} outlen={len(result.output)}")
    print("MCP PHASE PASS")


# ---------------------------------------------------------------------- pdf
def make_pdf(marker: str) -> bytes:
    from io import BytesIO
    from reportlab.pdfgen import canvas
    buf = BytesIO()
    c = canvas.Canvas(buf)
    c.drawString(72, 750, f"The spike marker word is {marker}.")
    c.drawString(72, 730, "The piano is unlocked and the harbor is calm.")
    c.save()
    return buf.getvalue()


def usage_summary(result) -> dict:
    try:
        u = result.usage
        u = u() if callable(u) else u
    except Exception:
        return {}
    out = {}
    for k in ("input_tokens", "output_tokens", "total_tokens", "requests"):
        v = getattr(u, k, None)
        if isinstance(v, int):
            out[k] = v
    return out


async def phase_pdf() -> None:
    from pydantic_ai import Agent
    from pydantic_ai.exceptions import ModelRequestRejectedError, UserError
    from pydantic_ai.messages import BinaryContent
    from pydantic_ai.models.openrouter import OpenRouterModel

    marker = "wombat7391"
    pdf = make_pdf(marker)
    native_settings = {
        "openrouter_provider": {"zdr": True, "data_collection": "deny"},
        "extra_body": {"plugins": [{"id": "file-parser", "pdf": {"engine": "native"}}]},
    }
    prompt = [BinaryContent(pdf, media_type="application/pdf"),
              "What is the spike marker word in this document? Reply with just the marker word."]
    native_model = OpenRouterModel(MODEL_NAME, profile={"supports_document_input": True})
    agent = Agent(native_model, instructions="Reply briefly.", model_settings=native_settings)
    r1 = await agent.run(prompt)
    check("native model reads PDF (native engine pin)", marker in r1.output, f"usage={usage_summary(r1)}")
    r2 = await agent.run("Repeat the marker word.", message_history=r1.new_messages())
    check("native model second turn (PDF resent in history)", marker in r2.output, f"usage={usage_summary(r2)}")

    nonnative_name = "~deepseek/deepseek-pro-latest"  # text-only on OpenRouter catalog
    gated = OpenRouterModel(nonnative_name, profile={"supports_document_input": False})
    agent = Agent(gated, instructions="Reply briefly.", model_settings=native_settings)
    try:
        await agent.run(prompt)
        check("profile gate refuses PDF before any request", False, "run unexpectedly succeeded")
    except (UserError, ModelRequestRejectedError) as exc:
        # v2.84: the profile override alone does not stop the request
        # locally; the provider rejects it under the native pin. Either
        # way the PDF is never parsed. Production must also gate at
        # admission in Finrod's own config (Decision 11).
        check("non-native model refuses PDF (profile-gated config)", True,
              f"{type(exc).__name__}: {str(exc)[:220]}")
    except Exception as exc:
        check("non-native model refuses PDF (profile-gated config)", False, f"wrong error: {type(exc).__name__}")

    bypass = OpenRouterModel(nonnative_name)  # default profile claims PDF support
    agent = Agent(bypass, instructions="Reply briefly.", model_settings=native_settings)
    try:
        r = await agent.run(prompt)
        check("native pin stops server-side parse on non-native model", False,
              f"unexpected success outlen={len(r.output)}")
    except UserError:
        check("native pin stops server-side parse on non-native model", False, "blocked locally by default profile")
    except Exception as exc:
        check("native pin stops server-side parse on non-native model", True,
              f"{type(exc).__name__} (rejected by provider)")
    print("PDF PHASE PASS")


# --------------------------------------------------------------------- bot
def processed_path() -> pathlib.Path:
    return STATE_DIR / "processed.json"


def load_processed() -> list[str]:
    try:
        return json.loads(processed_path().read_text())
    except (OSError, ValueError):
        return []


def save_processed(ids: list[str]) -> None:
    processed_path().write_text(json.dumps(ids[-500:]))


async def run_bot_turn(agent, prompt: str) -> str:
    texts: list[str] = []
    final = None
    async with agent.run_stream_events(prompt) as stream:
        async for event in stream:
            if event.__class__.__name__ == "AgentRunResultEvent":
                final = getattr(event, "result", None)
            delta = getattr(event, "delta", None)
            content_delta = getattr(delta, "content_delta", None) or getattr(delta, "text", None)
            if isinstance(content_delta, str):
                texts.append(content_delta)
    if final is not None and getattr(final, "output", None):
        return str(final.output)
    if texts:
        return "".join(texts)
    result = await agent.run(prompt)
    return str(result.output)


async def phase_bot() -> None:
    from pydantic_ai import Agent
    from pydantic_ai.models.openrouter import OpenRouterModel

    c = client()
    bot = await c.login(BOT_USER, password(BOT_USER))
    bt, bot_id = bot["access_token"], bot["user_id"]
    known = {mxid(HUMAN_USER)}
    max_messages = int(os.environ.get("SPIKE_BOT_MAX_MESSAGES", "1"))
    model = OpenRouterModel(MODEL_NAME)
    agent = Agent(model, instructions="You are Finrod's spike bot. Reply briefly to the user message.",
                  model_settings={"openrouter_provider": {"zdr": True, "data_collection": "deny"}})
    (STATE_DIR / "bot-ready").write_text("ready")
    handled = 0
    processed = load_processed()

    async def handle(ev: dict, room: str) -> bool:
        nonlocal handled
        if ev.get("type") != "m.room.message" or ev.get("sender") not in known:
            return False
        if ev["event_id"] in processed:
            return False
        body = ev.get("content", {}).get("body") or ""
        if not body:
            return False
        await c.typing(bt, room, bot_id, True)
        try:
            reply = await run_bot_turn(agent, body)
        finally:
            await c.typing(bt, room, bot_id, False)
        txn = deterministic_txn("reply", ev["event_id"])
        await c.send_text(bt, room, reply, txn)
        processed.append(ev["event_id"])
        save_processed(processed)
        handled += 1
        print(f"replied to {ev['event_id'][:20]} len={len(reply)}", flush=True)
        return True

    deadline = time.time() + int(os.environ.get("SPIKE_BOT_TIMEOUT", "180"))
    try:
        while handled < max_messages and time.time() < deadline:
            sync = await c.sync(bt, c.filter_since(bot_id), timeout_ms=10000)
            for room in invited_rooms(sync):
                await c.join(bt, room)
                print(f"joined invited room {room[:16]}", flush=True)
                # Messages sent before the join never arrive via sync:
                # read room history back and dedupe by event_id.
                history = await c.messages(bt, room, sync["next_batch"], limit=30)
                for ev in reversed(history):
                    await handle(ev, room)
            for room in list(sync.get("rooms", {}).get("join", {}).keys()):
                for ev in timeline_events(sync, room):
                    await handle(ev, room)
            c.save_since(bot_id, sync["next_batch"])
        print(f"BOT PHASE DONE handled={handled}")
        (STATE_DIR / "bot-done").write_text(json.dumps({"handled": handled}))
    finally:
        await c.close()


async def phase_trigger() -> None:
    c = client()
    try:
        human = await c.login(HUMAN_USER, password(HUMAN_USER))
        bot_info = await c.login(BOT_USER, password(BOT_USER))
        ht = human["access_token"]
        stamp = str(int(time.time()))
        room = await c.create_room(ht, [bot_info["user_id"]], f"spike-e2e-{stamp}")
        (STATE_DIR / "e2e-room.json").write_text(json.dumps({"room": room, "stamp": stamp}))
        await c.send_text(ht, room, "Reply with exactly: spike-ok 44", deterministic_txn("trigger", stamp))
        print(f"trigger sent room={room[:16]}")
    finally:
        await c.close()


async def phase_trigger_existing() -> None:
    c = client()
    try:
        human = await c.login(HUMAN_USER, password(HUMAN_USER))
        room = json.loads((STATE_DIR / "e2e-room.json").read_text())["room"]
        stamp = str(int(time.time()))
        await c.send_text(human["access_token"], room, "Reply with exactly: spike-ok 44",
                          deterministic_txn("trigger-existing", stamp))
        print(f"trigger-existing sent room={room[:16]}")
    finally:
        await c.close()


async def phase_verify() -> None:
    c = client()
    try:
        human = await c.login(HUMAN_USER, password(HUMAN_USER))
        room = json.loads((STATE_DIR / "e2e-room.json").read_text())["room"]
        sync = await c.sync(human["access_token"], None, timeout_ms=0)
        bodies = [(e.get("sender"), e.get("content", {}).get("body") or "") for e in timeline_events(sync, room)
                  if e.get("type") == "m.room.message"]
        bot_ok = any("spike-ok" in b.lower() and "44" in b for s, b in bodies if s == mxid(BOT_USER))
        check("bot reply landed in room (verified via human sync)", bot_ok,
              f"messages_in_room={len(bodies)}")
        print("VERIFY PHASE PASS")
    finally:
        await c.close()


PHASES = {
    "accounts": phase_accounts,
    "matrix": phase_matrix,
    "mcp": phase_mcp,
    "pdf": phase_pdf,
    "bot": phase_bot,
    "trigger": phase_trigger,
    "trigger-existing": phase_trigger_existing,
    "verify": phase_verify,
}

if __name__ == "__main__":
    asyncio.run(PHASES[sys.argv[1]]())
