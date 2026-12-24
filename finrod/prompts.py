"""Prompt texts and the canary, ported from server/prompts and server/canary.ts."""
import dataclasses
import json
import pathlib

PROMPTS_DIR = pathlib.Path(__file__).parent / "prompts"


@dataclasses.dataclass(frozen=True)
class Canary:
    text: str
    parts: tuple[str, ...]


def canary_of(text: str) -> Canary:
    """Its tokens (long words with a digit) are what Finrod's own tools must never send."""
    return Canary(text=text, parts=tuple(
        w for w in text.split() if len(w) >= 16 and any(ch.isdigit() for ch in w)))


def carries_canary(args, canary: Canary | None) -> bool:
    if not canary:
        return False
    sent = json.dumps(args, ensure_ascii=False, default=str)
    return any(part in sent for part in canary.parts)


def finrod_prompt() -> str:
    return (PROMPTS_DIR / "finrod.md").read_text(encoding="utf-8").strip()


def with_canary(instructions: str, canary: Canary | None) -> str:
    if not canary:
        return instructions
    prompt = (PROMPTS_DIR / "canary.md").read_text(encoding="utf-8").strip()
    return f"{instructions}\n\n{prompt.replace('{{canary}}', canary.text)}"


def compacted_prompt(first_kept_id: int) -> str:
    text = (PROMPTS_DIR / "compacted.md").read_text(encoding="utf-8").strip()
    return text.replace("{{first}}", str(first_kept_id))
