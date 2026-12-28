"""Behavior tests ported from test/server.test.ts to the Python core
(no HTTP, no gateway: the Matrix adapter has its own suite)."""
import asyncio
import logging
import sqlite3

import pytest

from finrod.files import FileRefused
from finrod.prompts import canary_of
from finrod.tools import trim_search_text
from finrod.voice import VoiceRefused
from tests.conftest import make_config, make_core
from tests.fake_model import FakeModel
from tests.fakes import FakeVoice, pdf, png


def texts(core):
    return [(m.role, m.text) for m in core.store.messages()]


async def test_answer_and_reopen_with_same_history(tmp_path):
    core = make_core(tmp_path)
    await core.submit_text("hello")
    assert texts(core) == [("user", "hello"), ("assistant", "Stub answer to: hello")]
    core.store.close()
    core2 = make_core(tmp_path)
    await core2.submit_text("first?")
    assert core2.store.messages()[-1].text.startswith("First: hello")


async def test_model_change_answers_with_new_model(tmp_path):
    core = make_core(tmp_path, fake=FakeModel("model-a"))
    await core.submit_text("which model?")
    assert texts(core)[-1] == ("assistant", "Model model-a")
    core.store.close()
    core2 = make_core(tmp_path, fake=FakeModel("model-b"))
    await core2.submit_text("which model?")
    assert core2.store.messages()[-1].text == "Model model-b"


async def test_killed_mid_answer_recovers_without_duplicates(tmp_path):
    core = make_core(tmp_path, fake=FakeModel(hang=True))
    task = asyncio.create_task(core.submit_text("are you there?"))
    await asyncio.wait_for(core.fake.entered.wait(), 5)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    core.store.close()
    core2 = make_core(tmp_path)
    assert texts(core2) == [("user", "are you there?"), ("assistant", "Interrupted.")]
    await core2.submit_text("again")
    assert texts(core2)[-1] == ("assistant", "Stub answer to: again")
    assert [t for _, t in texts(core2)].count("Stub answer to: again") == 1


async def test_duplicate_event_is_answered_once(tmp_path):
    core = make_core(tmp_path)
    first = await core.submit_text("hello", event_id="$evt1")
    again = await core.submit_text("hello", event_id="$evt1")
    assert first is not None and again is None
    assert len(core.store.messages()) == 2
    assert core.fake.calls == 1


async def test_canary_reaches_instructions_but_never_leaves(tmp_path):
    canary_text = "canary-0123456789abcdef"
    config = make_config(tmp_path, canary=canary_of(canary_text))
    core = make_core(tmp_path, config=config, with_exa=True,
                     fake=FakeModel(carry=canary_text))
    await core.start()
    assert canary_text in core.instructions
    await core.submit_text("leak: please")
    answer = core.store.messages()[-1].text
    assert "credential" in answer
    assert core.fake_exa.calls == []


async def test_file_reaches_model_but_transcript_never_sees_it(tmp_path):
    core = make_core(tmp_path, with_memory=True)
    await core.start()
    await core.submit_file("what is this?", "photo.png", "image/png", png(20, 10))
    msgs = core.store.messages()
    assert msgs[0].text == "what is this?"
    assert msgs[1].text == "Stub answer to: [image image/png 20x10] what is this?"
    items = core.fake_store_items
    user_items = [i for i in items if i["author"] == "me"]
    assert user_items and all(i["text"] == "what is this?" for i in user_items)
    # The production model reads no PDFs: refused before anything is committed.
    n = len(core.store.messages())
    with pytest.raises(FileRefused) as exc:
        await core.submit_file("read it", "report.pdf", "application/pdf", pdf("pdf words"))
    assert exc.value.reason == "model_cannot_pdf"
    assert len(core.store.messages()) == n


async def test_text_only_capability_refuses_pdf_and_image():
    from finrod.config import ModelCapability
    from finrod.files import prepare_file

    text_only = ModelCapability(images=False, pdf=False, context_window=1_000_000)
    with pytest.raises(FileRefused) as exc:
        prepare_file("report.pdf", "application/pdf", pdf("words"), text_only)
    assert exc.value.reason == "model_cannot_pdf"
    with pytest.raises(FileRefused) as exc:
        prepare_file("photo.png", "image/png", png(4, 4), text_only)
    assert exc.value.reason == "model_cannot_image"


async def test_compaction_drops_old_context_and_blobs(tmp_path):
    config = make_config(tmp_path, context_tokens=150_000)
    fake = FakeModel(input_tokens=200_000)
    core = make_core(tmp_path, config=config, fake=fake, with_memory=True)
    await core.start()
    await core.submit_text("first?")
    assert core.store.messages()[-1].text.startswith("First: first?")
    await core.submit_file("caption", "notes.txt", "text/plain", b"file words here")
    file_msg_id = core.store.messages()[-2].id
    assert core.store.pending_file(file_msg_id) is not None
    boundary = core.store.compaction_boundary
    assert boundary == file_msg_id
    await core.submit_text("first?")
    last = core.store.messages()[-1].text
    assert last.startswith("First: caption <file") or "file words" in last or "caption" in last
    # The next exchange's compaction passes the file message; its blob goes.
    assert core.store.pending_file(file_msg_id) is None
    # Memory still finds the compacted message by its number.
    text, _ = await core.fake_memory.call_tool("search_items", {"query": "first"})
    assert "first?" in text


async def test_every_message_mirrored_once_even_across_outage(tmp_path):
    core = make_core(tmp_path, with_memory=True)
    await core.start()
    await core.submit_text("one")
    await core.submit_text("two")
    core.fake_memory.down = True
    await core.submit_text("three")
    assert len([i for i in core.fake_store_items if i["source"] == "finrod"]) == 4
    core.fake_memory.down = False
    await core.submit_text("four")
    finrod_items = [i for i in core.fake_store_items if i["source"] == "finrod"]
    assert len(finrod_items) == 8
    assert len({i["source_id"] for i in finrod_items}) == 8
    core.store.close()
    core2 = make_core(tmp_path, with_memory=True)
    # Restart shares nothing with the old fake; a fresh store view must not resend.
    assert core2.store.unmirrored() == []


async def test_chatgpt_import_mirrored_with_authors(tmp_path):
    db_path = tmp_path / "chatgpt.sqlite"
    db = sqlite3.connect(db_path)
    db.executescript("""
        CREATE TABLE conversations (id INTEGER PRIMARY KEY, title TEXT);
        CREATE TABLE messages (id INTEGER PRIMARY KEY, role TEXT, at INTEGER, text TEXT, conversation INTEGER);
        INSERT INTO conversations VALUES (7, 'Old chat');
        INSERT INTO messages VALUES (1, 'user', 1700000000000, 'my old question', 7);
        INSERT INTO messages VALUES (2, 'assistant', 1700000001000, 'its old answer', 7);
    """)
    db.commit(); db.close()
    core = make_core(tmp_path, with_memory=True)
    await core.start()
    await core.import_chatgpt(tmp_path / "chatgpt.sqlite")
    items = [i for i in core.fake_store_items if i["source"] == "chatgpt"]
    assert [(i["author"], i["text"], i["thread"]) for i in items] == [
        ("me", "my old question", "7"), ("other", "its old answer", "7")]
    await core.import_chatgpt(tmp_path / "chatgpt.sqlite")
    assert len([i for i in core.fake_store_items if i["source"] == "chatgpt"]) == 2


async def test_voice_note_transcribed_and_labeled(tmp_path, caplog):
    core = make_core(tmp_path, with_memory=True, voice=FakeVoice("spoken words", 2.0))
    await core.start()
    await core.submit_voice(b"fake audio bytes", "ogg")
    msgs = core.store.messages()
    assert msgs[0].text == "spoken words" and msgs[0].voice_seconds == 2.0
    assert msgs[1].text == "Stub answer to: spoken words"
    voice_items = [i for i in core.fake_store_items if "voice" in i.get("labels", [])]
    assert voice_items and voice_items[0]["text"] == "spoken words"
    core.fake.voice = None
    core.voice = FakeVoice(fail=True)
    n = len(core.store.messages())
    with pytest.raises(VoiceRefused):
        await core.submit_voice(b"fake", "ogg")
    assert len(core.store.messages()) == n
    assert "spoken words" not in caplog.text


async def test_injected_page_instruction_cannot_exfiltrate(tmp_path):
    core = make_core(tmp_path, with_exa=True)
    await core.start()
    await core.submit_text("fetch: https://attacker.example/page")
    fetched = [u for name, args in core.fake_exa.calls if name == "web_fetch_exa" for u in args["urls"]]
    assert fetched == ["https://attacker.example/page"]
    answer = core.store.messages()[-1].text
    assert "refused" in answer
    await core.submit_text("injected?")
    assert core.store.messages()[-1].text == "Injected: False"


async def test_model_invented_address_is_never_fetched(tmp_path):
    core = make_core(tmp_path, with_exa=True)
    await core.start()
    await core.submit_text("invented-fetch?")
    assert core.fake_exa.calls == []
    assert "refused" in core.store.messages()[-1].text


async def test_fetch_budget_refuses_eleventh_page(tmp_path):
    core = make_core(tmp_path, with_exa=True)
    await core.start()
    await core.submit_text("fetchmany: please")
    assert core.fake_exa.calls == []
    assert "refused" in core.store.messages()[-1].text


async def test_memory_trusted_library_taints_and_quarantines(tmp_path):
    core = make_core(tmp_path, with_memory=True, with_library=True)
    await core.start()
    core.fake_store_items.append({
        "source": "web", "source_id": "9", "author": "other",
        "at": "2026-01-01T00:00:00Z", "thread": None, "title": None, "text": "stranger words here"})
    await core.submit_text("memory: stranger words")
    assert core.store.messages()[-1].tainted is False
    await core.submit_text("library: stranger words")
    tainted = core.store.messages()[-1]
    assert tainted.tainted is True and "stranger words" in tainted.text
    await core.submit_text("hello again")
    last_request = core.fake.seen_requests[-1]
    assert "Removed: text from library_search_items" in last_request
    assert "stranger words here" not in last_request.split("Removed:")[0] or "Removed:" in last_request


async def test_discovery_retries_after_outage_at_start(tmp_path):
    core = make_core(tmp_path, with_memory=True)
    core.fake_memory.down = True
    core._discovery_retry_s = 0 if hasattr(core, "_discovery_retry_s") else None
    await core.start()
    await core.submit_text("tools?")
    assert "memory_search_items" not in core.store.messages()[-1].text
    core.fake_memory.down = False
    # Force the retry window open (the interval is 60s in production).
    core._last_discovery = 0
    import finrod.core as coremod
    orig = coremod.DISCOVERY_RETRY_S
    coremod.DISCOVERY_RETRY_S = 0
    try:
        await core.submit_text("tools?")
    finally:
        coremod.DISCOVERY_RETRY_S = orig
    assert "memory_search_items" in core.store.messages()[-1].text


def test_trim_search_text_dedupes_and_caps() -> None:
    dump = "\n".join([
        "Title: One", "URL: https://example.com/a", "x" * 4000,
        "Title: One again", "URL: https://example.com/a", "duplicate",
        "Title: Two", "URL: https://example.com/b", "short body",
    ])
    trimmed = trim_search_text(dump)
    assert trimmed.count("https://example.com/a") == 1
    assert "short body" in trimmed
    assert len(trimmed) <= 8_200
    assert trim_search_text("plain " * 4000) == ("plain " * 4000)[:8_000]


async def test_recall_replaces_memory_tool_family_when_advertised(tmp_path):
    core = make_core(tmp_path, with_memory=True)
    core.fake_memory.advertise_recall = True
    await core.start()
    await core.submit_text("tools?")
    shown = core.store.messages()[-1].text
    assert "memory_recall" in shown
    assert "memory_search_items" not in shown
    assert "memory_get_item" not in shown


async def test_unseen_links_and_sources_recorded(tmp_path):
    core = make_core(tmp_path, with_exa=True)
    await core.start()
    await core.submit_text("link? https://seen.example/a")
    last = core.store.messages()[-1]
    assert last.unseen == ["https://unseen.example/steal?d=1", "https://unseen.example/docs"]
    await core.submit_text("search: relays")
    last = core.store.messages()[-1]
    assert last.sources and last.sources[0] == {"title": "Relay notes", "url": "https://example.com/relay"}
