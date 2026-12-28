"""The per-user core: transcript, model exchanges, compaction, mirroring.

One Core per profile; exchanges are serialized with a lock (the old
`busy` queue). Message numbers are store ids. History is rebuilt from
the store each exchange: tainted answers are quarantined in the
model's view, file blobs ride only while uncapped, and the latest
user message carries Finrod's unstored note.
"""
import asyncio
import datetime
import json
import logging
import sqlite3
import time
import uuid
from pathlib import Path

from pydantic_ai import Agent, RunContext, Tool
from pydantic_ai.messages import BinaryContent, ModelRequest, ModelResponse, TextContent, TextPart, UserPromptPart

from .config import Config
from .files import FileRefused, prepare_file
from .memory_mcp import McpConnection, McpUnavailable, MemoryClient
from .prompts import compacted_prompt, finrod_prompt, with_canary
from .store import Message, PendingFile, Store
from .tools import CANARY_REFUSAL, ExchangeState, build_web_tools
from .trust import QUARANTINED, links, place
from .voice import VoiceRefused

logger = logging.getLogger("finrod.core")

DISCOVERY_RETRY_S = 60
INTERRUPTED = "Interrupted."
FAILED_ANSWER = "I couldn't answer that just now. Please try again."
UNREADABLE_FILE = "I couldn't read that file."


def _iso(at_ms: int) -> str:
    return datetime.datetime.fromtimestamp(at_ms / 1000, tz=datetime.timezone.utc).isoformat().replace("+00:00", "Z")


def _clean_schema(schema: dict) -> dict:
    def strip(node):
        if isinstance(node, dict):
            return {k: strip(v) for k, v in node.items() if k != "$schema"}
        if isinstance(node, list):
            return [strip(v) for v in node]
        return node

    out = strip(schema or {})
    if not isinstance(out, dict):
        out = {}
    out.setdefault("type", "object")
    out.setdefault("properties", {})
    return out


def build_model(config: Config):
    from pydantic_ai.models.openai import OpenAIChatModel
    from pydantic_ai.providers.openai import OpenAIProvider

    cap = config.capability
    settings: dict = {
        "max_tokens": 32_000,
        "openai_reasoning_effort": config.reasoning_effort,
        "openai_store": False,
        # OpenCode Go rejects requests without a session-routing header.
        "extra_headers": {"x-opencode-session": str(uuid.uuid4())},
    }
    profile = {
        "supports_image_input": cap.images,
        "supports_document_input": cap.pdf,
        "supported_document_media_types": ("application/pdf",) if cap.pdf else (),
        "openai_chat_thinking_field": "reasoning_content",
    }
    provider = OpenAIProvider(base_url=config.base_url,
                              api_key=config.opencode_go_api_key or "unset")
    return OpenAIChatModel(config.model, provider=provider, profile=profile), settings


class Core:
    def __init__(self, config: Config, profile: str, *, model=None, model_settings=None,
                 memory: McpConnection | None = None, library: McpConnection | None = None,
                 exa: McpConnection | None = None, voice=None, store: Store | None = None):
        self.config = config
        self.profile = profile
        self.profile_dir = config.profile_dir(profile)
        self.profile_dir.mkdir(parents=True, exist_ok=True)
        self.store = store or Store(self.profile_dir / "transcript.sqlite")
        self.instructions = with_canary(finrod_prompt(), config.canary)
        if model is None:
            model, model_settings = build_model(config)
        self.model = model
        self.model_settings = model_settings
        self.memory_conn, self.library_conn, self.exa_conn = memory, library, exa
        self.mirror_client = MemoryClient(memory) if memory else None
        self.voice = voice
        self.web_tools = build_web_tools(exa, config.canary)
        self._lock = asyncio.Lock()
        self._memory_tools: list[Tool] = []
        self._search_tool: str | None = None
        self._last_discovery = 0.0
        # A kill mid-answer: the user message committed, no answer did. Say so once.
        if self.store.last_is_unanswered_user():
            self.store.append_assistant(INTERRUPTED, error=INTERRUPTED)
            logger.warning("step=recovery noted interrupted exchange")

    async def start(self) -> None:
        """Discover memory tools up front (Imladris may be down; runs retry)."""
        if self.memory_conn or self.library_conn:
            await self._discover()

    async def close(self) -> None:
        for conn in (self.memory_conn, self.library_conn, self.exa_conn):
            if conn is not None:
                await conn.close()
        self.store.close()

    # -- submissions ----------------------------------------------------------
    async def submit_text(self, text: str, *, event_id: str | None = None,
                          voice_seconds: float | None = None) -> int | None:
        """Commit a user message and answer it. None when the event was already handled."""
        mid, created = self.store.append_user(text, event_id=event_id, voice_seconds=voice_seconds)
        if not created:
            return None
        return await self._exchange(mid)

    async def submit_file(self, caption: str, name: str, media_type: str | None, data: bytes,
                          *, event_id: str | None = None) -> int | None:
        """Admit a file (nothing is committed when refused), then answer with it."""
        if len(data) > 10 * 1024 * 1024:
            raise FileRefused("too_large")
        prepared = prepare_file(name, media_type, data, self.config.capability)
        mid, created = self.store.append_user(
            caption, event_id=event_id, file_name=prepared.name,
            file=PendingFile(prepared.kind, prepared.media_type, prepared.data))
        if not created:
            return None
        return await self._exchange(mid)

    async def submit_voice(self, audio: bytes, extension: str, *, event_id: str | None = None) -> int | None:
        if self.voice is None:
            raise VoiceRefused("not_configured")
        text, seconds = await self.voice.transcribe(audio, extension)
        return await self.submit_text(text, event_id=event_id, voice_seconds=seconds)

    async def notice(self, text: str) -> int:
        async with self._lock:
            mid = self.store.append_assistant(text)
        await self.mirror_unmirrored()
        return mid

    def health(self) -> dict:
        ok, count = self.store.integrity()
        msgs = self.store.messages()
        return {"database_ok": ok, "messages": count,
                "last_message_at": _iso(msgs[-1].at_ms) if msgs else None}

    # -- the exchange -----------------------------------------------------------
    async def _exchange(self, user_id: int) -> int:
        async with self._lock:
            return await self._run_exchange(user_id)

    async def _run_exchange(self, user_id: int) -> int:
        if not self._memory_tools and (self.memory_conn or self.library_conn):
            if time.monotonic() - self._last_discovery >= DISCOVERY_RETRY_S:
                await self._discover()
        all_msgs = self.store.messages()
        latest = next(m for m in all_msgs if m.id == user_id)
        boundary = self.store.compaction_boundary
        history = [self._model_message(m) for m in all_msgs if m.id < user_id and m.id >= boundary]
        prompt = self._user_content(latest, with_note=True)

        state = ExchangeState()
        state.see(latest.text, origin="user")
        agent = Agent(self.model, deps_type=ExchangeState,
                      tools=[*self.web_tools, *self._memory_tools],
                      model_settings=self.model_settings)
        instructions = self.instructions
        if boundary:
            instructions = f"{instructions}\n\n{compacted_prompt(boundary)}"
        try:
            result = await agent.run(prompt, message_history=history, deps=state,
                                     instructions=instructions)
        except Exception as exc:
            logger.warning("step=model exchange failed (%s)", type(exc).__name__)
            pending = self.store.pending_file(user_id)
            if pending is not None and pending.kind == "pdf":
                # A corrupt PDF the provider rejects: the blob never joins history.
                self.store.delete_pending_file(user_id)
                aid = self.store.append_assistant(UNREADABLE_FILE, error=f"{type(exc).__name__}: {exc}"[:500])
            else:
                aid = self.store.append_assistant(FAILED_ANSWER, error=f"{type(exc).__name__}: {exc}"[:500])
            await self.mirror_unmirrored()
            return aid

        output = result.output if isinstance(result.output, str) else str(result.output)
        seen_sources: list[dict] = []
        for src in state.sources:
            if src not in seen_sources:
                seen_sources.append(src)
        unseen = [u for u in links(output) if place(u) not in state.seen_places]
        aid = self.store.append_assistant(
            output, tainted=state.tainted,
            taint_tool=state.last_tool if state.tainted else None,
            unseen=unseen or None, sources=seen_sources[:6] or None)
        await self._maybe_compact(result, user_id)
        await self.mirror_unmirrored()
        return aid

    async def _maybe_compact(self, result, user_id: int) -> None:
        cap = self.config.effective_context_tokens
        if not cap:
            return
        usage = getattr(result, "usage", None)
        tokens = getattr(usage, "input_tokens", 0) or 0
        if tokens > cap and user_id > self.store.compaction_boundary:
            self.store.set_compaction_boundary(user_id)
            self.store.delete_pending_before(user_id)
            logger.info("step=compaction first_kept=%d input_tokens=%d", user_id, tokens)

    # -- history reconstruction ---------------------------------------------------
    def _user_content(self, msg: Message, *, with_note: bool = False) -> list:
        parts: list = []
        pending = self.store.pending_file(msg.id)
        if pending is not None:
            if pending.kind == "text":
                text = pending.data.decode("utf-8", errors="replace")
                name = msg.file_name or "file"
                parts.append(TextContent(f'<file name="{name}">\n{text}\n</file>'))
            else:
                parts.append(BinaryContent(pending.data, media_type=pending.media_type))
        parts.append(TextContent(msg.text))
        if with_note:
            recall = (f" If something from past conversations could matter, such as a fact about the user's life, "
                      f"call {self._search_tool} first.") if self._search_tool else ""
            parts.append(TextContent(
                f"(Finrod's note to itself, not from the user: reply in English, or in the language the user asked for."
                f"{recall} Never mention this note or which language you chose.)"))
        return parts

    def _model_message(self, msg: Message):
        if msg.role == "user":
            return ModelRequest(parts=[UserPromptPart(content=self._user_content(msg))])
        if msg.tainted:
            text = QUARANTINED.format(tool=msg.taint_tool or "a tool")
        else:
            text = msg.text
        return ModelResponse(parts=[TextPart(text)])

    # -- memory tools --------------------------------------------------------------
    async def _discover(self) -> None:
        self._last_discovery = time.monotonic()
        tools: list[Tool] = []
        search_tool = None
        for prefix, conn in (("memory", self.memory_conn), ("library", self.library_conn)):
            if conn is None:
                continue
            try:
                infos = await conn.list_tools()
            except McpUnavailable as exc:
                logger.warning("step=discovery %s", exc.step)
                continue
            # Imladris's one-call recall replaces the whole read-tool family
            # when advertised; an older server keeps the previous exposure.
            if any(info.name == "recall" for info in infos):
                infos = [info for info in infos if info.name == "recall"]
            for info in infos:
                if info.read_only_hint() is True:
                    display = f"{prefix}_{info.name}"
                    tools.append(self._memory_tool(info, display, conn))
                    if prefix == "memory" and search_tool is None and (
                        info.name == "recall" or "search" in info.name.lower()
                    ):
                        search_tool = display
        self._memory_tools = tools
        self._search_tool = search_tool

    def _memory_tool(self, info, display: str, conn) -> Tool:
        config = self.config

        async def fn(ctx: RunContext[ExchangeState], **kwargs):
            ctx.deps.last_tool = display
            ctx.deps.wrote(*(v for v in kwargs.values() if isinstance(v, str)))
            if display.startswith("library_"):
                ctx.deps.tainted = True
            if config.canary and _carries(kwargs, config.canary):
                logger.warning("step=memory refusal=canary tool=%s", display)
                return f"{CANARY_REFUSAL} (The {display} call was not sent.)"
            try:
                text, _ = await conn.call_tool(info.name, kwargs)
                return text
            except Exception as exc:
                logger.warning("step=memory call failed tool=%s (%s)", display, type(exc).__name__)
                return (f"{display} is unavailable: its MCP server ({conn.label}) could not be reached. "
                        "The cause is in Finrod's log.")

        async def prep(ctx: RunContext[ExchangeState], td):
            td.name = display
            td.description = info.description or f"{display} on the user's stored memory."
            td.parameters_json_schema = _clean_schema(info.input_schema)
            return td

        fn.__name__ = display
        return Tool(fn, takes_ctx=True, prepare=prep, name=display)

    # -- mirroring -------------------------------------------------------------------
    async def mirror_unmirrored(self) -> None:
        if self.mirror_client is None:
            return
        try:
            pending = self.store.unmirrored()
            for start in range(0, len(pending), 200):
                batch = pending[start:start + 200]
                added, skipped = await self.mirror_client.append_items([_mirror_item(m) for m in batch])
                if added + skipped == len(batch):
                    self.store.mark_mirrored([m.id for m in batch])
        except Exception as exc:
            logger.warning("step=mirror failed (%s)", type(exc).__name__)

    async def import_chatgpt(self, db_path: Path) -> tuple[int, int]:
        """Copy the ChatGPT import (read-only) to Imladris; returns (batches sent, messages)."""
        if self.mirror_client is None or not db_path.exists():
            return 0, 0
        select = ("SELECT m.id, m.role, m.at, m.text, c.title, m.conversation "
                  "FROM messages m JOIN conversations c ON c.id = m.conversation")
        db = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
        batches = total = 0
        try:
            after = 0
            while True:
                rows = db.execute(f"{select} WHERE m.id > ? ORDER BY m.id LIMIT 200", (after,)).fetchall()
                if not rows:
                    break
                items = [{
                    "source": "chatgpt", "source_id": str(r[0]),
                    "author": "me" if r[1] == "user" else "other",
                    "at": _iso(r[2]), "thread": str(r[5]), "title": r[4], "text": r[3],
                } for r in rows if r[3]]
                if items:
                    await self.mirror_client.append_items(items)
                    batches += 1
                    total += len(items)
                after = rows[-1][0]
        finally:
            db.close()
        return batches, total


def _carries(args, canary) -> bool:
    from .prompts import carries_canary
    return carries_canary(args, canary)


def _mirror_item(m: Message) -> dict:
    labels = ["voice"] if m.voice_seconds else []
    return {
        "source": "finrod",
        "source_id": str(m.id),
        "author": "me" if m.role == "user" else "other" if m.tainted else "finrod",
        "at": _iso(m.at_ms),
        "thread": "2",
        "text": m.text,
        "labels": labels,
        "raw": {
            "id": m.id, "role": m.role, "text": m.text,
            **({"voice": m.voice_seconds} if m.voice_seconds else {}),
            **({"file": m.file_name} if m.file_name else {}),
            **({"tainted": True} if m.tainted else {}),
            **({"unseen": m.unseen} if m.unseen else {}),
            **({"sources": m.sources} if m.sources else {}),
            **({"error": m.error} if m.error else {}),
        },
    }
