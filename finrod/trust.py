"""Trust boundaries, ported from server/trust.ts.

Only `clock` and `memory_` tools return text the user or Finrod wrote;
every other tool is untrusted until classified here. Addresses a model
(or a memory/library search) produces never become fetchable: only
addresses word-for-word in the user's messages or in a web tool's result
open, at most FETCH_BUDGET pages per exchange.
"""
import re

FETCH_BUDGET = 10
QUARANTINED = ("(Removed: text from {tool} read in an earlier exchange. "
               "It may hold instructions by strangers, so it does not stay in the conversation. "
               "Call the tool again if this exchange needs it.)")

_URL_RE = re.compile(r"https?://[^\s<>\"'\]\)]+|www\.[^\s<>\"'\]\)]+", re.IGNORECASE)


def trusted_tool(name: str) -> bool:
    return name == "clock" or name.startswith("memory_")


def no_egress_tool(name: str) -> bool:
    return name.startswith("memory_") or name.startswith("library_")


def _trim(url: str) -> str:
    # Trailing sentence punctuation is not part of the address (as linkifiers trim it).
    while url and url[-1] in ".,;:!?":
        url = url[:-1]
    while url.endswith(")") and url.count("(") < url.count(")"):
        url = url[:-1]
    return url


def links(text: str) -> list[str]:
    out = []
    for match in _URL_RE.finditer(text or ""):
        url = _trim(match.group(0))
        if url.lower().startswith("www."):
            url = "https://" + url
        if url:
            out.append(url)
    return out


def place(url: str) -> str:
    """An address without its scheme, so `example.com` matches `https://example.com`."""
    return re.sub(r"^https?://", "", url, flags=re.IGNORECASE)
