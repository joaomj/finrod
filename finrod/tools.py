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

    async def web_search(ctx: RunContext[ExchangeState], query: str, objective: str,
                         num_results: int = 5) -> str:
        """Search the web and read the matching pages.

        Args:
            query: What to search for.
            objective: What the answer will need from the pages.
            num_results: How many pages to read (default 5).
        """
        ctx.deps.last_tool = "web_search"
        ctx.deps.tainted = True
        ctx.deps.wrote(query, objective)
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
        for src in sources_from(text):
            if src not in ctx.deps.sources:
                ctx.deps.sources.append(src)
        ctx.deps.see(text)
        return text

    async def web_fetch(ctx: RunContext[ExchangeState], urls: list[str]) -> str:
        """Read one or more web pages in full. Only open addresses the user
        sent or a web search just returned; memory results never open.

        Args:
            urls: The addresses to read.
        """
        ctx.deps.last_tool = "web_fetch"
        ctx.deps.tainted = True
        ctx.deps.wrote(*urls)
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
        for src in sources_from(text):
            if src not in ctx.deps.sources:
                ctx.deps.sources.append(src)
        ctx.deps.see(text)
        return text

    tools.extend([Tool(web_search), Tool(web_fetch)])
    return tools
