"""The transcript store (the pi-durable log's role), one SQLite file per profile.

Same guarantees as the old log: entry order is append order with ids
that only increase, numbers are the ids themselves (#123 in prompts),
a model release is written whole or not at all, and a kill mid-answer
never loses or duplicates a committed message. File bytes a message
carries live in `pending_files` only until the conversation moves past
the context cap. The Matrix event id is the dedupe key (Decision 10).
"""
import json
import sqlite3
import threading
import time
from dataclasses import dataclass
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    at_ms INTEGER NOT NULL,
    text TEXT NOT NULL,
    voice_seconds REAL,
    file_name TEXT,
    tainted INTEGER NOT NULL DEFAULT 0,
    taint_tool TEXT,
    unseen TEXT,
    sources TEXT,
    error TEXT,
    event_id TEXT UNIQUE,
    delivered INTEGER NOT NULL DEFAULT 0,
    mirrored INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS pending_files (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id),
    kind TEXT NOT NULL,
    media_type TEXT NOT NULL,
    data BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
"""


@dataclass
class Message:
    id: int
    role: str
    at_ms: int
    text: str
    voice_seconds: float | None = None
    file_name: str | None = None
    tainted: bool = False
    taint_tool: str | None = None
    unseen: list[str] | None = None
    sources: list[dict] | None = None
    error: str | None = None


@dataclass
class PendingFile:
    kind: str  # image | pdf | text
    media_type: str
    data: bytes


class Store:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self._db = sqlite3.connect(path, check_same_thread=False)
        self._db.row_factory = sqlite3.Row
        self._lock = threading.Lock()
        with self._lock, self._db:
            self._db.execute("PRAGMA journal_mode=WAL")
            self._db.execute("PRAGMA synchronous=FULL")
            self._db.executescript(SCHEMA)
        self.path = path

    def close(self) -> None:
        with self._lock:
            self._db.close()

    def integrity(self) -> tuple[bool, int]:
        with self._lock:
            row = self._db.execute("PRAGMA integrity_check").fetchone()
            count = self._db.execute("SELECT COUNT(*) FROM messages").fetchone()[0]
        return (row[0] == "ok", count)

    # -- meta ---------------------------------------------------------------
    def _meta(self, key: str, default: str | None = None) -> str | None:
        row = self._db.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
        return row[0] if row else default

    def _set_meta(self, key: str, value: str) -> None:
        self._db.execute("INSERT INTO meta(key,value) VALUES(?,?) "
                         "ON CONFLICT(key) DO UPDATE SET value=excluded.value", (key, value))

    @property
    def compaction_boundary(self) -> int:
        return int(self._meta("compaction_boundary", "0") or 0)

    def set_compaction_boundary(self, first_kept_id: int) -> None:
        with self._lock, self._db:
            self._set_meta("compaction_boundary", str(first_kept_id))

    # -- appends --------------------------------------------------------------
    def append_user(self, text: str, *, at_ms: int | None = None,
                    event_id: str | None = None, voice_seconds: float | None = None,
                    file_name: str | None = None, file: PendingFile | None = None) -> tuple[int, bool]:
        """Returns (id, created). A repeated event_id returns the existing id."""
        with self._lock, self._db:
            if event_id:
                row = self._db.execute("SELECT id FROM messages WHERE event_id=?", (event_id,)).fetchone()
                if row:
                    return row[0], False
            cur = self._db.execute(
                "INSERT INTO messages(role, at_ms, text, voice_seconds, file_name, event_id) "
                "VALUES('user', ?, ?, ?, ?, ?)",
                (at_ms if at_ms is not None else int(time.time() * 1000), text, voice_seconds, file_name, event_id))
            mid = cur.lastrowid
            if file is not None:
                self._db.execute("INSERT INTO pending_files(message_id, kind, media_type, data) VALUES(?,?,?,?)",
                                 (mid, file.kind, file.media_type, file.data))
            return mid, True

    def append_assistant(self, text: str, *, at_ms: int | None = None, tainted: bool = False,
                         taint_tool: str | None = None,
                         unseen: list[str] | None = None, sources: list[dict] | None = None,
                         error: str | None = None) -> int:
        with self._lock, self._db:
            cur = self._db.execute(
                "INSERT INTO messages(role, at_ms, text, tainted, taint_tool, unseen, sources, error) "
                "VALUES('assistant', ?, ?, ?, ?, ?, ?, ?)",
                (at_ms if at_ms is not None else int(time.time() * 1000), text, 1 if tainted else 0,
                 taint_tool,
                 json.dumps(unseen) if unseen is not None else None,
                 json.dumps(sources) if sources is not None else None, error))
            return cur.lastrowid

    # -- reads ------------------------------------------------------------------
    def _row(self, r) -> Message:
        return Message(id=r["id"], role=r["role"], at_ms=r["at_ms"], text=r["text"],
                       voice_seconds=r["voice_seconds"], file_name=r["file_name"],
                       tainted=bool(r["tainted"]), taint_tool=r["taint_tool"],
                       unseen=json.loads(r["unseen"]) if r["unseen"] else None,
                       sources=json.loads(r["sources"]) if r["sources"] else None,
                       error=r["error"])

    def messages(self) -> list[Message]:
        with self._lock:
            rows = self._db.execute("SELECT * FROM messages ORDER BY id").fetchall()
        return [self._row(r) for r in rows]

    def pending_file(self, message_id: int) -> PendingFile | None:
        with self._lock:
            row = self._db.execute(
                "SELECT kind, media_type, data FROM pending_files WHERE message_id=?", (message_id,)).fetchone()
        if not row:
            return None
        return PendingFile(kind=row["kind"], media_type=row["media_type"], data=bytes(row["data"]))

    def delete_pending_file(self, message_id: int) -> None:
        with self._lock, self._db:
            self._db.execute("DELETE FROM pending_files WHERE message_id=?", (message_id,))

    def delete_pending_before(self, first_kept_id: int) -> None:
        with self._lock, self._db:
            self._db.execute("DELETE FROM pending_files WHERE message_id < ?", (first_kept_id,))

    def unmirrored(self) -> list[Message]:
        with self._lock:
            rows = self._db.execute(
                "SELECT * FROM messages WHERE mirrored=0 AND text<>'' ORDER BY id").fetchall()
        return [self._row(r) for r in rows]

    def mark_mirrored(self, ids: list[int]) -> None:
        if not ids:
            return
        with self._lock, self._db:
            self._db.executemany("UPDATE messages SET mirrored=1 WHERE id=?", [(i,) for i in ids])

    def pending_deliveries(self) -> list[Message]:
        with self._lock:
            rows = self._db.execute(
                "SELECT * FROM messages WHERE role='assistant' AND delivered=0 ORDER BY id").fetchall()
        return [self._row(r) for r in rows]

    def mark_delivered(self, message_id: int) -> None:
        with self._lock, self._db:
            self._db.execute("UPDATE messages SET delivered=1 WHERE id=?", (message_id,))

    def last_is_unanswered_user(self) -> bool:
        with self._lock:
            row = self._db.execute("SELECT role FROM messages ORDER BY id DESC LIMIT 1").fetchone()
        return bool(row and row["role"] == "user")
