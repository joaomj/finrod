import pytest

from finrod.config import ConfigError, load_config
from finrod.store import Store


def test_users_parsed_and_validated():
    cfg = load_config({"OPENCODE_GO_API_KEY": "test", "FINROD_USERS": "@marcos:example.org=default, @finrod:example.org=bot"}, need_users=True)
    assert cfg.users == {"@marcos:example.org": "default", "@finrod:example.org": "bot"}
    with pytest.raises(ConfigError, match="FINROD_USERS"):
        load_config({"OPENCODE_GO_API_KEY": "test"}, need_users=True)
    with pytest.raises(ConfigError, match="=profile"):
        load_config({"OPENCODE_GO_API_KEY": "test", "FINROD_USERS": "marcos=default"}, need_users=True)
    with pytest.raises(ConfigError, match="twice"):
        load_config({"OPENCODE_GO_API_KEY": "test", "FINROD_USERS": "@a:x.org=default,@a:x.org=other"}, need_users=True)


def test_model_and_context_validated():
    assert load_config({}).model == "deepseek-v4.1-flash"
    # Any model name loads; whether the provider has it, and what it can
    # read, is settled when its model list resolves (below).
    assert load_config({"FINROD_MODEL": "someone/unknown"}).model == "someone/unknown"
    with pytest.raises(ConfigError, match="FINROD_CONTEXT_TOKENS"):
        load_config({"FINROD_CONTEXT_TOKENS": "1000"})
    cfg = load_config({"FINROD_CONTEXT_TOKENS": "200000"})
    assert cfg.effective_context_tokens == 200_000
    assert load_config({}).effective_context_tokens == 150_000


def _provider(entries, status=200):
    import httpx

    def handler(request):
        assert request.url.path.endswith("/models")
        return httpx.Response(status, json={"object": "list", "data": entries})

    return httpx.MockTransport(handler)


async def test_capability_comes_from_provider_model_list():
    from finrod.config import resolve_model_capability

    entries = [
        {"id": "reader", "modalities": {"input": ["text", "image/png", "application/pdf"]},
         "limit": {"context": 500_000}},
        {"id": "writer", "modalities": {"input": ["text"]}, "limit": {"context": 128_000}},
    ]
    cfg = load_config({"OPENCODE_GO_API_KEY": "test", "FINROD_MODEL": "reader",
                       "FINROD_MODEL_BASE_URL": "https://provider.invalid/v1"})
    cap = await resolve_model_capability(cfg, transport=_provider(entries))
    assert cap.images and cap.pdf and cap.context_window == 500_000
    assert cfg.capability is cap
    assert cfg.effective_context_tokens == 150_000  # Finrod's own spending cap, not the window

    cfg = load_config({"OPENCODE_GO_API_KEY": "test", "FINROD_MODEL": "writer",
                       "FINROD_MODEL_BASE_URL": "https://provider.invalid/v1"})
    cap = await resolve_model_capability(cfg, transport=_provider(entries))
    assert not cap.images and not cap.pdf and cap.context_window == 128_000
    assert cfg.effective_context_tokens is None  # window under Finrod's cap: no compaction bound


async def test_capability_resolution_fails_closed():
    from finrod.config import resolve_model_capability

    def cfg(**env):
        env.setdefault("OPENCODE_GO_API_KEY", "test")
        env.setdefault("FINROD_MODEL_BASE_URL", "https://provider.invalid/v1")
        return load_config(env)

    with pytest.raises(ConfigError, match="no model named"):
        await resolve_model_capability(cfg(FINROD_MODEL="ghost"), transport=_provider([]))
    with pytest.raises(ConfigError, match="did not describe"):
        await resolve_model_capability(
            cfg(FINROD_MODEL="bare"), transport=_provider([{"id": "bare"}]))
    with pytest.raises(ConfigError, match="FINROD_CONTEXT_TOKENS"):
        await resolve_model_capability(
            cfg(FINROD_MODEL="reader", FINROD_CONTEXT_TOKENS="600000"),
            transport=_provider([{"id": "reader", "modalities": {"input": ["text"]},
                                  "limit": {"context": 500_000}}]))
    with pytest.raises(ConfigError, match="Could not read"):
        await resolve_model_capability(cfg(), transport=_provider([], status=503))


def test_imladris_pair_validated():
    with pytest.raises(ConfigError, match="both FINROD_IMLADRIS_URL"):
        load_config({"FINROD_IMLADRIS_URL": "http://127.0.0.1:8765/mcp"})


def test_whisper_pair_validated():
    with pytest.raises(ConfigError, match="FINROD_WHISPER_CLI"):
        load_config({"FINROD_WHISPER_CLI": "/bin/whisper-cli"})


def test_model_endpoint_and_effort_come_from_config():
    from finrod.core import build_model

    model, settings = build_model(load_config({"OPENCODE_GO_API_KEY": "test"}))
    assert model.model_name == "deepseek-v4.1-flash"
    assert str(model.base_url).rstrip("/") == "https://opencode.ai/inference/go/openai/v1"
    assert settings["openai_reasoning_effort"] == "low"
    assert settings["extra_headers"]["x-opencode-session"]
    assert "openrouter_provider" not in settings

    cfg = load_config({"OPENCODE_GO_API_KEY": "test", "FINROD_MODEL": "deepseek-v4-pro",
                       "FINROD_MODEL_BASE_URL": "https://example.invalid/v1/",
                       "FINROD_REASONING_EFFORT": "high"})
    model, settings = build_model(cfg)
    assert model.model_name == "deepseek-v4-pro"
    assert str(model.base_url).rstrip("/") == "https://example.invalid/v1"
    assert settings["openai_reasoning_effort"] == "high"
    with pytest.raises(ConfigError, match="FINROD_REASONING_EFFORT"):
        load_config({"FINROD_REASONING_EFFORT": "turbo"})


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
