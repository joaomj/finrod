"""Step 3: migrate the pi-durable log into the new transcript store.

Folds the old conversation's entries exactly as the TS `Transcript`
did, so message numbers (entry ids), order, error rows and the
derived flags (`tainted`, `unseen`, `sources`) carry over. Tool
results, system entries, wiki changes and compaction entries produce
no rows; they only feed the fold's trust state.
"""
import dataclasses
import json
import sqlite3
from pathlib import Path

from finrod.delivery import transform_dashes
from finrod.tools import sources_from
from finrod.trust import links, no_egress_tool, place, trusted_tool

RESEARCH_TOOLS = {"web_search", "web_fetch"}
MAX_SOURCES = 6


@dataclasses.dataclass
class Migrated:
    id: int
    role: str
    at_ms: int
    text: str
    voice_seconds: float | None = None
    file_name: str | None = None
    tainted: bool = False
    unseen: list[str] | None = None
    sources: list[dict] | None = None
    error: str | None = None


def _text_parts(content) -> str:
    if isinstance(content, str):
        return content
    parts = content or []
    return "\n".join(p.get("text", "") for p in parts if isinstance(p, dict) and p.get("type") == "text")


def _assistant_text(content) -> str:
    parts = content or []
    return transform_dashes("".join(p.get("text", "") for p in parts if isinstance(p, dict) and p.get("type") == "text"))


def fold(entries: list[dict]) -> list[Migrated]:
    """The TS Transcript fold, over parsed entry records in id order."""
    messages: list[Migrated] = []
    found: list[dict] = []
    seen: set[str] = set()
    written: set[str] = set()
    tainted = False

    def see(text: str, origin: str) -> None:
        for url in links(text):
            p = place(url)
            echoed = any(p.startswith(w) or w.startswith(p) for w in written)
            if origin == "user" or not echoed:
                seen.add(p)

    def exchange(text: str) -> None:
        nonlocal found, tainted
        found = []
        tainted = False
        see(text, "user")

    for entry in entries:
        kind = entry.get("kind")
        model = (entry.get("model") or [None])[0]
        data = entry.get("data") or {}
        if kind == "pi.tool-result" and isinstance(model, dict) and model.get("role") == "toolResult":
            text = "\n".join(p.get("text", "") for p in (model.get("content") or [])
                             if isinstance(p, dict) and p.get("type") == "text")
            if not no_egress_tool(model.get("toolName", "")):
                see(text, "tool")
            if not trusted_tool(model.get("toolName", "")):
                tainted = True
            if model.get("toolName") in RESEARCH_TOOLS and not model.get("isError"):
                found.extend(sources_from(text))
        elif kind in ("finrod.recap", "finrod.notice"):
            messages.append(Migrated(id=entry["id"], role="assistant",
                                     at_ms=int(data.get("at", 0)), text=data.get("text", "")))
        elif kind == "finrod.message":
            exchange(data.get("text", ""))
            messages.append(Migrated(
                id=entry["id"], role="user",
                at_ms=int((model or {}).get("timestamp", 0)) if isinstance(model, dict) else 0,
                text=data.get("text", ""),
                voice_seconds=data.get("voice"), file_name=data.get("file")))
        elif kind == "pi.user" and isinstance(model, dict) and model.get("role") == "user":
            text = _text_parts(model.get("content"))
            exchange(text)
            messages.append(Migrated(id=entry["id"], role="user",
                                     at_ms=int(model.get("timestamp", 0)), text=text))
        elif kind == "pi.assistant" and isinstance(model, dict) and model.get("role") == "assistant":
            content = model.get("content") or []
            for part in content:
                if not isinstance(part, dict):
                    continue
                written_text = part.get("text", "") if part.get("type") == "text" else (
                    json.dumps(part.get("arguments")) if part.get("type") == "toolCall" else "")
                for url in links(written_text):
                    written.add(place(url))
            searching = any(isinstance(p, dict) and p.get("type") == "toolCall" for p in content)
            text = "" if searching else _assistant_text(content)
            stop = model.get("stopReason")
            error = None
            if stop == "error":
                error = model.get("errorMessage") or "The model returned an error."
            elif stop == "aborted":
                error = "Interrupted."
            if not text and not error:
                continue
            sources: list[dict] = []
            seen_urls: set[str] = set()
            for src in found:
                if src["url"] in seen_urls:
                    continue
                seen_urls.add(src["url"])
                sources.append(src)
                if len(sources) == MAX_SOURCES:
                    break
            found = []
            unseen = list(dict.fromkeys(u for u in links(text) if place(u) not in seen))
            messages.append(Migrated(
                id=entry["id"], role="assistant", at_ms=int(model.get("timestamp", 0)),
                text=text, error=error, tainted=tainted,
                sources=sources or None, unseen=unseen or None))
    return messages


def read_entries(old_db: Path, conversation_id: int = 2) -> tuple[list[dict], int | None]:
    """Parsed entries of one conversation, oldest first, plus the
    compaction head entry id (the first kept entry) if the log compacted."""
    db = sqlite3.connect(f"file:{old_db}?mode=ro", uri=True)
    try:
        rows = db.execute(
            "SELECT record FROM entries WHERE conversation_id=? ORDER BY id",
            (conversation_id,)).fetchall()
    finally:
        db.close()
    entries = []
    head = None
    for (record,) in rows:
        entry = json.loads(record)
        entries.append(entry)
        if entry.get("kind") == "pi.compaction" and isinstance(entry.get("head"), int):
            head = entry["head"]
    return entries, head


def migrate(old_db: Path, store, conversation_id: int = 2) -> dict:
    """Import into `store` (which must be empty). Returns counts."""
    entries, head = read_entries(old_db, conversation_id)
    messages = fold(entries)
    if store.messages():
        raise ValueError("the target transcript is not empty; refusing to migrate over it")
    for m in messages:
        with store._lock, store._db:
            store._db.execute(
                "INSERT INTO messages(id, role, at_ms, text, voice_seconds, file_name, "
                "tainted, taint_tool, unseen, sources, error, delivered, mirrored) "
                "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,1)",
                (m.id, m.role, m.at_ms, m.text, m.voice_seconds, m.file_name,
                 1 if m.tainted else 0, None,
                 json.dumps(m.unseen) if m.unseen else None,
                 json.dumps(m.sources) if m.sources else None, m.error, 1))
    boundary = 0
    if head is not None:
        kept = [m.id for m in messages if m.id >= head]
        boundary = kept[0] if kept else 0
        if boundary:
            store.set_compaction_boundary(boundary)
            store.delete_pending_before(boundary)
    return {
        "entries": len(entries),
        "messages": len(messages),
        "user": sum(1 for m in messages if m.role == "user"),
        "assistant": sum(1 for m in messages if m.role == "assistant"),
        "tainted": sum(1 for m in messages if m.tainted),
        "with_unseen": sum(1 for m in messages if m.unseen),
        "with_sources": sum(1 for m in messages if m.sources),
        "with_errors": sum(1 for m in messages if m.error),
        "max_id": messages[-1].id if messages else 0,
        "boundary": boundary,
    }
