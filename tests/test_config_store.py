import pytest

from finrod.config import ConfigError, load_config
from finrod.store import Store


def test_users_parsed_and_validated():
    cfg = load_config({"OPENROUTER_API_KEY": "test", "FINROD_USERS": "@marcos:example.org=default, @finrod:example.org=bot"}, need_users=True)
    assert cfg.users == {"@marcos:example.org": "default", "@finrod:example.org": "bot"}
    with pytest.raises(ConfigError, match="FINROD_USERS"):
        load_config({"OPENROUTER_API_KEY": "test"}, need_users=True)
    with pytest.raises(ConfigError, match="=profile"):
        load_config({"OPENROUTER_API_KEY": "test", "FINROD_USERS": "marcos=default"}, need_users=True)
    with pytest.raises(ConfigError, match="twice"):
        load_config({"OPENROUTER_API_KEY": "test", "FINROD_USERS": "@a:x.org=default,@a:x.org=other"}, need_users=True)


def test_model_and_context_validated():
    with pytest.raises(ConfigError, match="knows how to read"):
        load_config({"FINROD_MODEL": "someone/unknown"})
    with pytest.raises(ConfigError, match="FINROD_CONTEXT_TOKENS"):
        load_config({"FINROD_CONTEXT_TOKENS": "1000"})
    cfg = load_config({"FINROD_CONTEXT_TOKENS": "200000"})
    assert cfg.effective_context_tokens == 200_000
    assert load_config({}).effective_context_tokens == 150_000


def test_imladris_pair_validated():
    with pytest.raises(ConfigError, match="both FINROD_IMLADRIS_URL"):
        load_config({"FINROD_IMLADRIS_URL": "http://127.0.0.1:8765/mcp"})


def test_whisper_pair_validated():
    with pytest.raises(ConfigError, match="FINROD_WHISPER_CLI"):
        load_config({"FINROD_WHISPER_CLI": "/bin/whisper-cli"})


def test_store_order_dedupe_and_integrity(tmp_path):
    store = Store(tmp_path / "finrod.sqlite")
    id1, created1 = store.append_user("one", event_id="$e1")
    id2, created2 = store.append_user("one", event_id="$e1")
    id3, _ = store.append_user("two")
    assert created1 and not created2 and id1 == id2 and id3 > id1
    aid = store.append_assistant("answer", unseen=["https://x.example/1"])
    msgs = store.messages()
    assert [m.id for m in msgs] == [id1, id3, aid]
    assert msgs[-1].unseen == ["https://x.example/1"]
    ok, count = store.integrity()
    assert ok and count == 3
    assert [m.text for m in store.pending_deliveries()] == ["answer"]
    store.mark_delivered(aid)
    assert store.pending_deliveries() == []
    store.close()
