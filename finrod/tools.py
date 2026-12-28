"""Finrod's own tools (clock, web search/fetch) and the per-exchange
egress/trust state. Memory tools are built in memory_mcp's image by
core.py; this module owns the state they all share."""
import logging
import re
from dataclasses import dataclass, field
from datetime import datetime
from typing import Protocol

from pydantic_ai import RunContext, Tool
from pydantic_ai.exceptions import ModelRetry

from .prompts import Canary, carries_canary
from .trust import FETCH_BUDGET, links, place

logger = logging.getLogger("finrod.tools")

CANARY_REFUSAL = ("Refusing to send this to a tool: it carries a credential from Finrod's instructions, "
                  "which are never for a tool to see. Answer from the conversation and memory instead.")
FETCH_UNAVAILABLE = "web_fetch is unavailable right now; the page could not be read."
SEARCH_UNAVAILABLE = "web_search is unavailable right now; the search could not be run."

# What the model is shown is trimmed inside these wrappers, so a small model
# sees a few pages of highlights and links, not raw multi-page dumps.
SEARCH_MAX_CHARS = 8_000
RESULT_MAX_CHARS = 1_500
FETCH_MAX_CHARS = 12_000
SEARCH_RESULTS = 5


@dataclass
class ExchangeState:
    """What this exchange has seen, written, and fetched (egress accounting)."""
    seen_places: set[str] = field(default_factory=set)
    written_places: set[str] = field(default_factory=set)
    tainted: bool = False
    last_tool: str | None = None
    sources: list[dict] = field(default_factory=list)
    fetch_count: int = 0
    search_tool_name: str | None = None

    def see(self, text: str, origin: str = "tool") -> None:
        # Addresses the model wrote itself (in tool arguments) do not become
        # seen when a tool echoes them back (chat.ts Transcript.see).
        for url in links(text):
            p = place(url)
            echoed = any(p.startswith(w) or w.startswith(p) for w in self.written_places)
            if origin == "user" or not echoed:
                self.seen_places.add(p)

    def wrote(self, *texts: str) -> None:
        for text in texts:
            for url in links(text or ""):
                self.written_places.add(place(url))


class ResearchCaller(Protocol):
    """Exa-shaped caller: returns the tool's text, raises McpUnavailable on failure."""

    async def call_tool(self, name: str, args: dict) -> tuple[str, dict | None]: ...


def egress_before(state: ExchangeState) -> set[str]:
    # Only addresses Finrod saw (from the user or a web result) may be
    # opened. Addresses the model wrote itself never authorise a fetch:
    # web_fetch records them via wrote() before this check, so counting
    # written_places here would let any invented address through.
    return set(state.seen_places)


def sources_from(text: str) -> list[dict]:
    """Source pages of a web result, titles and addresses only (chat.ts sourcesFrom)."""
    sources = []
    title = None
    for line in (text or "").splitlines():
        m = re.match(r"^Title:\s*(\S.*)$", line)
        if m:
            title = m.group(1).strip()
            continue
        m = re.match(r"^URL:\s*(\S+)\s*$", line)
        if m:
            url = m.group(1).strip()
            sources.append({"title": url if not title or title == "N/A" else title, "url": url})
            title = None
    return sources


def trim_search_text(text: str) -> str:
    """Cap an Exa search dump: one block per page, duplicate addresses dropped,
    each block and the whole result bounded. Plain text without Title blocks
    is simply cut to the same total budget."""
    if not any(ln.startswith("Title:") for ln in (text or "").splitlines()):
        return (text or "")[:SEARCH_MAX_CHARS]
    blocks: list[str] = []
    current: list[str] = []
    seen_urls: set[str] = set()
    total = 0

    def flush() -> None:
        nonlocal total
        if not current:
            return
        block = "\n".join(current).strip()
        url = next((ln.split(":", 1)[1].strip() for ln in current if ln.startswith("URL:")), None)
        if url is not None and url in seen_urls:
            return
        if url is not None:
            seen_urls.add(url)
        block = block[:RESULT_MAX_CHARS]
        if total + len(block) > SEARCH_MAX_CHARS:
            return
        blocks.append(block)
        total += len(block)

    for line in (text or "").splitlines():
        if line.startswith("Title:") and current:
            flush()
            current = []
        current.append(line)
    flush()
    if not blocks:
        return (text or "")[:SEARCH_MAX_CHARS]
    trimmed = "\n".join(blocks)
    if len(trimmed) >= SEARCH_MAX_CHARS:
        trimmed += "\n(truncated: more results exist; search with more specific words)"
    return trimmed


def clock_text(now: datetime | None = None) -> str:
    now = now or datetime.now().astimezone()
    text = now.strftime("%A, %B %-d, %Y, %-I:%M %p %Z (UTC%z)")
    return text.replace("  ", " ")


def build_web_tools(caller: ResearchCaller | None, canary: Canary | None) -> list[Tool]:
    tools: list[Tool] = []

    async def clock(ctx: RunContext[ExchangeState]) -> str:
        """Get the current date and time where the user lives."""
        ctx.deps.last_tool = "clock"
        return clock_text()

    tools.append(Tool(clock))

    if caller is None:
        return tools

    async def web_search(ctx: RunContext[ExchangeState], query: str) -> str:
        """Search the web and read the matching pages.

        Args:
            query: What to search for, in plain words.
        """
        ctx.deps.last_tool = "web_search"
        ctx.deps.tainted = True
        ctx.deps.wrote(query)
        # The objective and result count are wrapper details, not model choices.
        objective = query
        num_results = SEARCH_RESULTS
        args = {"query": query, "objective": objective, "num_results": num_results}
        if carries_canary(args, canary):
            logger.warning("step=web_search refusal=canary")
            raise ModelRetry(CANARY_REFUSAL)
        try:
            text, _ = await caller.call_tool("web_search_exa",
                                             {"query": query, "objective": objective, "numResults": num_results})
        except Exception as exc:
            logger.warning("step=web_search call failed (%s)", type(exc).__name__)
            raise ModelRetry(SEARCH_UNAVAILABLE) from None
        text = trim_search_text(text)
        for src in sources_from(text):
            if src not in ctx.deps.sources:
                ctx.deps.sources.append(src)
        ctx.deps.see(text)
        return text

    async def web_fetch(ctx: RunContext[ExchangeState], url: str) -> str:
        """Read one web page in full. Only open an address the user sent or a
        web search just returned; memory results never open.

        Args:
            url: The one address to read.
        """
        urls = [url]
        ctx.deps.last_tool = "web_fetch"
        ctx.deps.tainted = True
        ctx.deps.wrote(url)
        args = {"urls": urls}
        if carries_canary(args, canary):
            logger.warning("step=web_fetch refusal=canary")
            raise ModelRetry(CANARY_REFUSAL)
        before = egress_before(ctx.deps)
        unopened = [u for u in urls if place(u) not in before]
        if unopened or ctx.deps.fetch_count + len(urls) > FETCH_BUDGET:
            logger.warning("step=web_fetch refusal=egress")
            raise ModelRetry(
                "web_fetch refused a page it may not open: not in the user's message or a web search result, "
                f"or the per-exchange budget of {FETCH_BUDGET} fetches is spent. " + " ".join(urls))
        ctx.deps.fetch_count += len(urls)
        try:
            text, _ = await caller.call_tool("web_fetch_exa", {"urls": urls})
        except Exception as exc:
            logger.warning("step=web_fetch call failed (%s)", type(exc).__name__)
            raise ModelRetry(FETCH_UNAVAILABLE) from None
        text = (text or "")[:FETCH_MAX_CHARS]
        for src in sources_from(text):
            if src not in ctx.deps.sources:
                ctx.deps.sources.append(src)
        ctx.deps.see(text)
        return text

    tools.extend([Tool(web_search), Tool(web_fetch)])
    return tools
