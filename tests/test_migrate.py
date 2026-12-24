"""Migration fold tests: synthetic pi-durable entries in, transcript rows out."""
import json
import sqlite3

import pytest

from finrod.migrate import fold, migrate
from finrod.store import Store


def user(mid, text, at=1000):
    return {"id": mid, "kind": "pi.user", "model": [
        {"role": "user", "timestamp": at, "content": [{"type": "text", "text": text}]}]}


def assistant(mid, text, at=2000, stop="stop", extra_parts=None):
    parts = [{"type": "text", "text": text}] + (extra_parts or [])
    return {"id": mid, "kind": "pi.assistant", "model": [
        {"role": "assistant", "timestamp": at, "stopReason": stop, "content": parts}]}


def tool_result(mid, name, text, is_error=False):
    return {"id": mid, "kind": "pi.tool-result", "model": [
        {"role": "toolResult", "timestamp": 1500, "toolName": name, "isError": is_error,
         "content": [{"type": "text", "text": text}]}], "data": {"diagnostics": []}}


def test_fold_preserves_ids_order_and_flags():
    entries = [
        user(10, "see https://seen.example/a please"),
        tool_result(11, "web_search", "Title: Relay page\nURL: https://example.com/relay\nrelays text"),
        assistant(12, "It is at https://example.com/relay and https://unseen.example/x — done"),
        {"id": 13, "kind": "finrod.notice", "data": {"at": 3000, "text": "backup ok"}},
        {"id": 14, "kind": "finrod.message", "data": {"text": "spoken", "voice": 4.5},
         "model": [{"role": "user", "timestamp": 4000, "content": [{"type": "text", "text": "spoken"}]}]},
        {"id": 15, "kind": "pi.system", "model": [{"role": "system", "content": "sys"}]},
        {"id": 16, "kind": "finrod.wiki-change", "data": {"at": 1, "change": {}, "pages": []}},
        assistant(17, "", stop="error"),
        assistant(18, "searching", extra_parts=[{"type": "toolCall", "name": "clock", "arguments": {}}]),
        {"id": 19, "kind": "pi.compaction", "head": 14, "data": {"reason": "overflow"}},
    ]
    msgs = fold(entries)
    assert [m.id for m in msgs] == [10, 12, 13, 14, 17]
    by_id = {m.id: m for m in msgs}
    assert by_id[12].tainted is True  # web_search is untrusted
    assert by_id[12].sources == [{"title": "Relay page", "url": "https://example.com/relay"}]
    assert by_id[12].unseen == ["https://unseen.example/x"]
    assert ", done" in by_id[12].text  # dash transform applied as TS did
    assert by_id[13].role == "assistant" and by_id[13].at_ms == 3000
    assert by_id[14].voice_seconds == 4.5 and by_id[14].tainted is False
    assert by_id[17].error == "The model returned an error." and by_id[17].text == ""


def test_migrate_into_store_and_boundary(tmp_path):
    old = tmp_path / "old.sqlite"
    db = sqlite3.connect(old)
    db.execute("CREATE TABLE entries (id INTEGER PRIMARY KEY, conversation_id INTEGER, record TEXT)")
    rows = [
        (10, 2, user(10, "first")),
        (12, 2, assistant(12, "answer one")),
        (14, 2, {"id": 14, "kind": "pi.compaction", "head": 14, "data": {"reason": "x"}}),
        (16, 2, user(16, "after compaction")),
        (18, 2, assistant(18, "answer two")),
        (20, 99, user(20, "other conversation")),
    ]
    db.executemany("INSERT INTO entries VALUES(?,?,?)",
                   [(i, c, json.dumps(r)) for i, c, r in rows])
    db.commit(); db.close()
    store = Store(tmp_path / "new.sqlite")
    counts = migrate(old, store)
    assert counts["messages"] == 4 and counts["max_id"] == 18 and counts["boundary"] == 16
    msgs = store.messages()
    assert [m.id for m in msgs] == [10, 12, 16, 18]
    assert store.compaction_boundary == 16
    assert store.pending_deliveries() == [] and store.unmirrored() == []
    with pytest.raises(ValueError, match="not empty"):
        migrate(old, store)
    store.close()
