"""Stand-in MCP connections: a memory of Imladris's advertised tools and
semantics (test/finrod.ts's stub), Exa pages, and a fake transcriber."""
import struct

from finrod.memory_mcp import McpUnavailable, ToolInfo
from finrod.voice import VoiceRefused
from tests.fake_model import page

IMLADRIS_TOOLS = [
    ToolInfo("search_items", "Search items by words, best matches first, passages only.",
             {"type": "object", "properties": {"query": {"type": "string"}, "author": {"type": "string"},
              "source": {"type": "string"}, "label": {"type": "string"}, "limit": {"type": "integer"}},
              "required": ["query"]},
             {"readOnlyHint": True, "openWorldHint": False}),
    ToolInfo("get_item", "Read one item's full text by id.",
             {"type": "object", "properties": {"item_id": {"type": "integer"}}, "required": ["item_id"]},
             {"readOnlyHint": True, "openWorldHint": False}),
    ToolInfo("get_thread", "Read a conversation.",
             {"type": "object", "properties": {"source": {"type": "string"}, "thread": {"type": "string"},
              "around_source_id": {"type": "string"}, "limit": {"type": "integer"}},
              "required": ["source", "thread"]},
             {"readOnlyHint": True, "openWorldHint": False}),
    ToolInfo("list_items", "Browse recent items.",
             {"type": "object", "properties": {"author": {"type": "string"}, "source": {"type": "string"},
              "label": {"type": "string"}, "text_pending": {"type": "boolean"}, "limit": {"type": "integer"},
              "cursor": {"type": "string"}}},
             {"readOnlyHint": True, "openWorldHint": False}),
    ToolInfo("recall", "Recall from the second brain in one call.",
             {"type": "object", "properties": {"query": {"type": "string"},
              "saved_only": {"type": "boolean"}, "limit": {"type": "integer"}},
              "required": ["query"]},
             {"readOnlyHint": True, "openWorldHint": False}),
    ToolInfo("append", "Add items.",
             {"type": "object", "properties": {"items": {"type": "array"}}, "required": ["items"]},
             {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": True, "openWorldHint": False}),
]


class FakeImladris:
    """In-memory Imladris: the memory token sees no `other` rows; library sees all."""

    def __init__(self, label: str, store: list | None = None):
        self.label = label
        self.store = store if store is not None else []
        self.calls: list[tuple[str, dict]] = []
        self.down = False
        self.advertise_recall = False

    async def close(self) -> None:
        pass

    async def list_tools(self) -> list[ToolInfo]:
        if self.down:
            raise McpUnavailable(f"{self.label}: listing tools")
        if self.advertise_recall:
            return [t for t in IMLADRIS_TOOLS if t.name in ("recall", "append")]
        return [t for t in IMLADRIS_TOOLS if t.name != "recall"]

    def _visible(self):
        indexed = list(enumerate(self.store, start=1))
        if self.label == "library":
            return indexed
        return [(i, it) for i, it in indexed if it.get("author") != "other"]

    def _line(self, idx, item) -> str:
        thread = f" thread {item['thread']}" if item.get("thread") else ""
        return f"[{item['at'][:10]} · {item['author']} · {item['source']}{thread} · id {idx}] {item['text'][:200]}"

    async def call_tool(self, name: str, args: dict) -> tuple[str, dict | None]:
        if self.down:
            raise McpUnavailable(f"{self.label}: calling {name}")
        self.calls.append((name, dict(args)))
        if name == "append":
            if self.label != "memory":
                return "this client may not write", None
            items = args.get("items") or []
            fresh = [it for it in items if not any(
                k.get("source") == it.get("source") and k.get("source_id") == it.get("source_id")
                and k.get("text") == it.get("text") for k in self.store)]
            self.store.extend(fresh)
            result = {"added": len(fresh), "skipped": len(items) - len(fresh)}
            return str(result), result
        visible = self._visible()
        if name == "recall":
            terms = [t for t in str(args.get("query", "")).lower().replace("-", " ").split() if t]
            hits = [(i, it) for i, it in visible
                    if (not args.get("saved_only") or it.get("author") == "other")
                    and any(t in f"{it.get('title') or ''} {it['text']}".lower() for t in terms)]
            text = "\n".join(self._line(i, it) for i, it in hits) or "No matches in your read scope."
            return text, {"items": [it for _, it in hits]}
        if name == "search_items":
            terms = [t for t in str(args.get("query", "")).lower().replace("-", " ").split() if t]
            hits = [(i, it) for i, it in visible
                    if (not args.get("source") or it.get("source") == args["source"])
                    and (not args.get("author") or it.get("author") == args["author"])
                    and any(t in f"{it.get('title') or ''} {it['text']}".lower() for t in terms)]
            text = "\n".join(self._line(i, it) for i, it in hits) or "No matches in your read scope."
            return text, {"items": [it for _, it in hits]}
        if name == "get_item":
            for i, it in visible:
                if i == args.get("item_id"):
                    return f"{self._line(i, it)}\n{it['text']}", {"text": it["text"]}
            return f"no item with id {args.get('item_id')} in your read scope", None
        if name == "get_thread":
            rows = [(i, it) for i, it in visible
                    if it.get("source") == args.get("source") and it.get("thread") == args.get("thread")]
            text = "\n".join(f"{self._line(i, it)}\n{it['text']}" for i, it in rows) or "This thread has no items in your read scope."
            return text, None
        if name == "list_items":
            rows = [(i, it) for i, it in visible
                    if (not args.get("author") or it.get("author") == args["author"])
                    and (not args.get("source") or it.get("source") == args["source"])][::-1]
            text = "\n".join(self._line(i, it) for i, it in rows) or "No items match in your read scope."
            return text, None
        return f"unknown tool {name}", None


class FakeExa:
    label = "exa"

    def __init__(self):
        self.calls: list[tuple[str, dict]] = []

    async def close(self) -> None:
        pass

    async def list_tools(self) -> list[ToolInfo]:
        return []

    async def call_tool(self, name: str, args: dict) -> tuple[str, dict | None]:
        self.calls.append((name, dict(args)))
        if name == "web_fetch_exa":
            return "\n\n".join(page(u) for u in args.get("urls") or []), None
        if name == "web_search_exa":
            q = args.get("query") or ""
            return (f"Title: Relay notes\nURL: https://example.com/relay\nAbout {q}: relays and switches.\n"
                    "Title: Second page\nURL: https://example.org/other\nMore text."), None
        raise McpUnavailable(f"exa: calling {name}")


class FakeVoice:
    def __init__(self, text: str = "spoken words", seconds: float = 2.0, fail: bool = False):
        self.text, self.seconds, self.fail = text, seconds, fail

    async def transcribe(self, audio: bytes, extension: str) -> tuple[str, float]:
        if self.fail:
            raise VoiceRefused("unreadable", "transcribe")
        return self.text, self.seconds


def png(width: int, height: int) -> bytes:
    raw = b"".join(b"\x00" + bytes([200]) * width * 4 for _ in range(height))
    import zlib

    def chunk(tag: bytes, data: bytes) -> bytes:
        body = tag + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body) & 0xffffffff)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr)
            + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))


def pdf(text: str) -> bytes:
    content = f"BT /F1 12 Tf 10 50 Td ({text}) Tj ET" if text else ""
    objects = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 100] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
        f"<< /Length {len(content)} >>\nstream\n{content}\nendstream",
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    out = "%PDF-1.4\n"
    offsets = []
    for index, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += f"{index} 0 obj\n{body}\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n"
    out += "".join(f"{o:010d} 00000 n \n" for o in offsets)
    out += f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n"
    return out.encode("latin1")
