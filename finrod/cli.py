"""Entry points: `finrod serve|notice|health`.

serve runs the one process (all profiles' cores + the Matrix adapter).
notice appends a Finrod notice to a transcript; health checks the
transcript databases (`finrod health`, or `finrod notice <text>`).
"""
import os

os.environ.setdefault("PYDANTIC_AI_NO_BANNER", "1")
os.environ.setdefault("PYDANTIC_AI_NO_VERSION_CHECK", "1")

import asyncio  # noqa: E402
import logging  # noqa: E402
import signal  # noqa: E402
import sys  # noqa: E402
from pathlib import Path  # noqa: E402

from finrod.config import Config, ConfigError, load_config, resolve_model_capability  # noqa: E402


def _configure_logging() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")


def build_cores(config: Config) -> dict:
    """One Core per distinct profile in FINROD_USERS, fully wired."""
    from finrod.adapter import Adapter  # noqa: F401  (kept import-light here)
    from finrod.core import Core
    from finrod.memory_mcp import FastMcpConnection
    from finrod.voice import WhisperTranscriber

    profiles = sorted(set(config.users.values()))
    cores = {}
    for profile in profiles:
        memory = library = exa = voice = None
        if config.imladris_url:
            memory = FastMcpConnection(config.imladris_url, config.imladris_token, "Finrod's own token")
            if config.imladris_library_token:
                library = FastMcpConnection(config.imladris_url, config.imladris_library_token,
                                            "the library token")
        exa = FastMcpConnection("https://mcp.exa.ai/mcp?tools=web_search_exa,web_fetch_exa", None, "exa")
        if config.whisper_cli and config.whisper_model:
            voice = WhisperTranscriber(config.profile_dir(profile) / "voice", config.whisper_cli,
                                       config.whisper_model, config.ffmpeg, config.stt_language,
                                       config.transcribe_timeout_ms)
        cores[profile] = Core(config, profile, memory=memory, library=library, exa=exa, voice=voice)
    return cores


async def _serve(config: Config) -> int:
    from finrod.adapter import Adapter

    # What the model can read (images, PDFs, window) is the provider's
    # to say: resolve it before any core can admit a file.
    await resolve_model_capability(config)
    cores = build_cores(config)
    for core in cores.values():
        await core.start()
        await core.import_chatgpt(core.profile_dir / "chatgpt" / "chatgpt.sqlite")
    adapter = Adapter(config, cores)
    loop = asyncio.get_running_loop()
    stop_event = asyncio.Event()

    def _signal() -> None:
        stop_event.set()
        adapter.stop()

    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, _signal)
    run_task = asyncio.create_task(adapter.run())
    stop_task = asyncio.create_task(stop_event.wait())
    done, pending = await asyncio.wait({run_task, stop_task}, return_when=asyncio.FIRST_COMPLETED)
    for task in pending:
        task.cancel()
    for core in cores.values():
        await core.close()
    return 0


def _health(config: Config) -> int:
    from finrod.store import Store

    profiles = sorted(set(config.users.values())) or [os.environ.get("FINROD_PROFILE", "default")]
    healthy = True
    for profile in profiles:
        path = config.profile_dir(profile) / "transcript.sqlite"
        if not path.exists():
            print(f"{profile}: no transcript yet")
            continue
        store = Store(path)
        try:
            ok, count = store.integrity()
            msgs = store.messages()
            last = msgs[-1].id if msgs else "-"
            print(f"{profile}: database {'ok' if ok else 'FAILED'}, {count} messages, last id {last}")
            healthy = healthy and ok
        finally:
            store.close()
    return 0 if healthy else 1


async def _notice(config: Config, profile: str, text: str) -> int:
    from finrod.core import Core
    from finrod.memory_mcp import FastMcpConnection

    memory = None
    if config.imladris_url:
        memory = FastMcpConnection(config.imladris_url, config.imladris_token, "Finrod's own token")
    core = Core(config, profile, memory=memory)
    try:
        mid = await core.notice(text)
        print(f"notice recorded as message {mid} for profile {profile}")
        return 0
    finally:
        await core.close()


def _migrate(config: Config, old_db: Path, profile: str) -> int:
    from finrod.migrate import migrate
    from finrod.store import Store

    store = Store(config.profile_dir(profile) / "transcript.sqlite")
    try:
        counts = migrate(old_db, store)
        print("migrated " + ", ".join(f"{k}={v}" for k, v in counts.items()))
        return 0
    finally:
        store.close()


def main(argv: list[str] | None = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    _configure_logging()
    if not argv or argv[0] not in ("serve", "notice", "health", "migrate"):
        print("usage: finrod serve | finrod notice <text> | finrod health | finrod migrate --old-db PATH [--profile NAME]", file=sys.stderr)
        return 2
    command, rest = argv[0], argv[1:]
    try:
        if command == "serve":
            config = load_config(need_users=True, need_matrix=True)
            return asyncio.run(_serve(config))
        config = load_config()
        if command == "migrate":
            old_db = None
            profile = os.environ.get("FINROD_PROFILE", "default")
            args = list(rest)
            while args:
                flag = args.pop(0)
                if flag == "--old-db" and args:
                    old_db = Path(args.pop(0))
                elif flag == "--profile" and args:
                    profile = args.pop(0)
                else:
                    print("usage: finrod migrate --old-db PATH [--profile NAME]", file=sys.stderr)
                    return 2
            if old_db is None:
                print("usage: finrod migrate --old-db PATH [--profile NAME]", file=sys.stderr)
                return 2
            return _migrate(config, old_db, profile)
        if command == "health":
            return _health(config)
        # notice
        profile = os.environ.get("FINROD_PROFILE", "default")
        args = list(rest)
        if args and args[0] == "--profile" and len(args) > 1:
            profile, args = args[1], args[2:]
        text = " ".join(args).strip()
        if not text:
            print("usage: finrod notice [--profile NAME] <text>", file=sys.stderr)
            return 2
        return asyncio.run(_notice(config, profile, text))
    except ConfigError as exc:
        print(f"configuration error: {exc}", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    raise SystemExit(main())
