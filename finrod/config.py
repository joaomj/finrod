"""Configuration from the environment, validated at startup.

One env file is the config: no gateway token, no port, no
internal HTTP API. Errors name the setting and how to fix it, and never
carry secret values.
"""
import os
import re
import urllib.parse
from dataclasses import dataclass, field
from pathlib import Path

from .prompts import Canary, canary_of

MIN_CONTEXT_TOKENS = 64_000
DEFAULT_CONTEXT_TOKENS = 150_000
DEFAULT_TRANSCRIBE_TIMEOUT_MS = 300_000


class ConfigError(RuntimeError):
    pass


@dataclass(frozen=True)
class ModelCapability:
    images: bool
    pdf: bool
    context_window: int


# What the configured model can read comes from the provider's own
# model list (its `modalities.input` and context limit), fetched at
# startup by `resolve_model_capability` — never a built-in table, so a
# new model works by configuration alone. Until that resolves (paths
# that never call the model, such as `notice`), the restrictive
# fallback below refuses every file kind Finrod gates on.
RESTRICTIVE_CAPABILITY = ModelCapability(images=False, pdf=False, context_window=DEFAULT_CONTEXT_TOKENS)


def capability_of(entry: dict, model: str) -> ModelCapability:
    """One provider model-list entry -> what Finrod may send it.

    Fails closed: an entry that does not say what it accepts, or how
    much it holds, is a configuration error, not a guess.
    """
    modalities = entry.get("modalities") or {}
    inputs = modalities.get("input") or entry.get("input_modalities") or []
    inputs = [str(m).lower() for m in inputs if isinstance(m, str)]
    limit = entry.get("limit") or {}
    window = limit.get("context") or entry.get("context_length")
    if not inputs or not isinstance(window, int) or window <= 0:
        raise ConfigError(
            f'The provider did not describe what "{model}" can read (its input types and context window). '
            "Check FINROD_MODEL and FINROD_MODEL_BASE_URL.")
    return ModelCapability(
        images=any(m == "image" or m.startswith("image/") for m in inputs),
        pdf="application/pdf" in inputs,
        context_window=window)


async def resolve_model_capability(config: "Config", *, transport=None) -> ModelCapability:
    """Fetch the provider's model list and resolve `config.model` in it."""
    import httpx

    headers = {"Authorization": f"Bearer {config.opencode_go_api_key}"} if config.opencode_go_api_key else {}
    try:
        async with httpx.AsyncClient(timeout=10, transport=transport) as client:
            response = await client.get(f"{config.base_url}/models", headers=headers)
            response.raise_for_status()
            entries = response.json().get("data") or []
    except Exception as exc:
        raise ConfigError(
            f"Could not read the provider's model list at {config.base_url}/models, so Finrod "
            "does not know what its model can read. Check the endpoint and the API key.") from exc
    entry = next((e for e in entries if isinstance(e, dict) and e.get("id") == config.model), None)
    if entry is None:
        raise ConfigError(
            f'The provider has no model named "{config.model}". Check FINROD_MODEL.')
    capability = capability_of(entry, config.model)
    if config.context_tokens is not None and config.context_tokens > capability.context_window:
        raise ConfigError(
            f"FINROD_CONTEXT_TOKENS {config.context_tokens} is more than the model's window "
            f"({capability.context_window}). Set it to {capability.context_window} or less.")
    config.model_capability = capability
    return capability
DEFAULT_MODEL = "deepseek-v4.1-flash"
DEFAULT_BASE_URL = "https://opencode.ai/inference/go/openai/v1"
DEFAULT_REASONING_EFFORT = "low"
REASONING_EFFORTS = ("none", "low", "medium", "high", "xhigh", "max")

MXID_RE = re.compile(r"^@[^=\s:,]+:[^=\s,]+$")


@dataclass
class Config:
    opencode_go_api_key: str = ""
    model: str = DEFAULT_MODEL
    base_url: str = DEFAULT_BASE_URL
    reasoning_effort: str = DEFAULT_REASONING_EFFORT
    model_capability: ModelCapability | None = None
    context_tokens: int | None = None
    data_dir: Path = field(default_factory=lambda: Path(".finrod"))
    # Matrix user ID -> profile name (its directory under data/profiles).
    users: dict[str, str] = field(default_factory=dict)
    matrix_homeserver: str = "http://127.0.0.1:8018"
    matrix_user: str = ""
    matrix_password_file: Path | None = None
    canary: Canary | None = None
    imladris_url: str | None = None
    imladris_token: str | None = None
    imladris_library_token: str | None = None
    whisper_cli: Path | None = None
    whisper_model: Path | None = None
    ffmpeg: str = "ffmpeg"
    stt_language: str = "pt"
    transcribe_timeout_ms: int = DEFAULT_TRANSCRIBE_TIMEOUT_MS

    @property
    def capability(self) -> ModelCapability:
        return self.model_capability or RESTRICTIVE_CAPABILITY

    @property
    def effective_context_tokens(self) -> int | None:
        if self.context_tokens is not None:
            return self.context_tokens
        if self.model_capability is None:
            return DEFAULT_CONTEXT_TOKENS
        window = self.model_capability.context_window
        return DEFAULT_CONTEXT_TOKENS if window > DEFAULT_CONTEXT_TOKENS else None

    def profile_dir(self, profile: str) -> Path:
        return self.data_dir / "profiles" / profile


def _valid_profile(profile: str) -> bool:
    return bool(re.fullmatch(r"[a-z0-9-]+", profile))


def load_config(env: dict[str, str] | None = None, *, need_users: bool = False,
                need_matrix: bool = False) -> Config:
    env = os.environ if env is None else env
    cfg = Config()

    if not env.get("OPENCODE_GO_API_KEY"):
        # notice/health do not need the key; the chat does.
        if need_users or need_matrix:
            raise ConfigError(
                "OPENCODE_GO_API_KEY is not set. On the server, finrod-data.service reads it "
                "from the Proton Pass item finrod-llm-key; elsewhere, set it in the environment.")
    cfg.opencode_go_api_key = env.get("OPENCODE_GO_API_KEY", "")

    cfg.base_url = (env.get("FINROD_MODEL_BASE_URL") or DEFAULT_BASE_URL).rstrip("/")
    cfg.reasoning_effort = env.get("FINROD_REASONING_EFFORT") or DEFAULT_REASONING_EFFORT
    if cfg.reasoning_effort not in REASONING_EFFORTS:
        raise ConfigError(
            f'FINROD_REASONING_EFFORT "{cfg.reasoning_effort}" is not a reasoning effort. '
            f"Use one of: {', '.join(REASONING_EFFORTS)}.")
    cfg.model = env.get("FINROD_MODEL") or DEFAULT_MODEL
    if env.get("FINROD_CONTEXT_TOKENS") is not None:
        raw = env["FINROD_CONTEXT_TOKENS"]
        try:
            value = int(raw)
        except ValueError:
            value = -1
        if value < MIN_CONTEXT_TOKENS:
            raise ConfigError(
                f"FINROD_CONTEXT_TOKENS must be a whole number of tokens, at least {MIN_CONTEXT_TOKENS}; got \"{raw}\".")
        # Above the model's window is refused when the provider's model
        # list resolves the capability (see resolve_model_capability).
        cfg.context_tokens = value

    cfg.data_dir = Path(env.get("FINROD_DATA_DIR") or ".finrod").expanduser().resolve()

    users_raw = env.get("FINROD_USERS", "")
    if users_raw:
        for pair in users_raw.split(","):
            pair = pair.strip()
            if not pair:
                continue
            mxid, sep, profile = pair.partition("=")
            mxid, profile = mxid.strip(), profile.strip()
            if not sep or not MXID_RE.match(mxid) or not _valid_profile(profile):
                raise ConfigError(
                    f'FINROD_USERS entry "{pair}" must be @user:server=profile, '
                    "such as @marcos:example.org=default.")
            if mxid in cfg.users:
                raise ConfigError(f"FINROD_USERS lists {mxid} twice.")
            cfg.users[mxid] = profile
    if need_users and not cfg.users:
        raise ConfigError(
            "FINROD_USERS is not set. List the Matrix users Finrod answers, such as "
            "@marcos:example.org=default.")

    cfg.matrix_homeserver = (env.get("MATRIX_HOMESERVER") or cfg.matrix_homeserver).rstrip("/")
    cfg.matrix_user = env.get("MATRIX_USER", "")
    if env.get("MATRIX_PASSWORD_FILE"):
        cfg.matrix_password_file = Path(env["MATRIX_PASSWORD_FILE"]).expanduser()
    if need_matrix:
        if not cfg.matrix_user:
            raise ConfigError("MATRIX_USER is not set. Set it to the bot's full user ID, such as @finrod:example.org.")
        if not cfg.matrix_password_file:
            raise ConfigError("MATRIX_PASSWORD_FILE is not set. Set it to the file that holds the bot's password.")

    if env.get("FINROD_CANARY_FILE"):
        path = Path(env["FINROD_CANARY_FILE"]).expanduser()
        try:
            text = path.read_text(encoding="utf-8").strip()
        except OSError as exc:
            raise ConfigError(f'FINROD_CANARY_FILE "{path}" is unreadable.') from exc
        cfg.canary = canary_of(text)
        if not cfg.canary.parts:
            raise ConfigError(
                "FINROD_CANARY_FILE must hold a canary token of at least 16 characters with a digit, "
                "such as a Canarytokens URL or AWS key.")

    im_url = env.get("FINROD_IMLADRIS_URL") or None
    im_token = env.get("FINROD_IMLADRIS_TOKEN") or None
    im_library = env.get("FINROD_IMLADRIS_LIBRARY_TOKEN") or None
    if bool(im_url) != bool(im_token):
        raise ConfigError(
            "Set both FINROD_IMLADRIS_URL and FINROD_IMLADRIS_TOKEN, or neither: "
            "Finrod copies its messages to Imladris only with both.")
    if im_library and not im_url:
        raise ConfigError("FINROD_IMLADRIS_LIBRARY_TOKEN needs FINROD_IMLADRIS_URL and FINROD_IMLADRIS_TOKEN too.")
    if im_url:
        parsed = urllib.parse.urlparse(im_url)
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            raise ConfigError(
                f'FINROD_IMLADRIS_URL must be Imladris\'s MCP endpoint, such as http://host:8765/mcp; got "{im_url}".')
    cfg.imladris_url, cfg.imladris_token, cfg.imladris_library_token = im_url, im_token, im_library

    whisper_cli = env.get("FINROD_WHISPER_CLI") or None
    whisper_model = env.get("FINROD_WHISPER_MODEL") or None
    if bool(whisper_cli) != bool(whisper_model):
        raise ConfigError(
            "Set both FINROD_WHISPER_CLI and FINROD_WHISPER_MODEL, or neither (voice is then off): "
            "the whisper-cli binary and its model file.")
    if whisper_cli:
        cfg.whisper_cli = Path(whisper_cli).expanduser()
        cfg.whisper_model = Path(whisper_model).expanduser()
    cfg.ffmpeg = env.get("FINROD_FFMPEG") or "ffmpeg"
    cfg.stt_language = env.get("FINROD_STT_LANGUAGE") or "pt"
    if env.get("FINROD_TRANSCRIBE_TIMEOUT_MS"):
        raw = env["FINROD_TRANSCRIBE_TIMEOUT_MS"]
        try:
            cfg.transcribe_timeout_ms = int(raw)
        except ValueError:
            cfg.transcribe_timeout_ms = -1
        if cfg.transcribe_timeout_ms <= 0:
            raise ConfigError(f'FINROD_TRANSCRIBE_TIMEOUT_MS must be a positive number of milliseconds; got "{raw}".')
    return cfg
