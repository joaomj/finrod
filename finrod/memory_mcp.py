"""MCP connections (Imladris memory/library, Exa research), ported from
server/mcp.ts, server/research.ts and tools.ts's passthrough — with
persistent clients instead of a fresh connection per call (Decision 9).
Tool discovery stays generic: Finrod asks `tools/list`, exposes the
read tools itself under `memory_`/`library_` names it owns, and finds
the batch-append tool by its advertised annotations.
"""
import json
import logging
from dataclasses import dataclass, field
from typing import Protocol

logger = logging.getLogger("finrod.mcp")
REQUEST_TIMEOUT_S = 30


class McpUnavailable(Exception):
    """A connection failure; the message names only the step, never arguments."""

    def __init__(self, step: str):
        super().__init__(step)
        self.step = step


@dataclass
class ToolInfo:
    name: str
    description: str = ""
    input_schema: dict = field(default_factory=dict)
    annotations: dict = field(default_factory=dict)

    def read_only_hint(self):
        return self.annotations.get("readOnlyHint", self.annotations.get("read_only_hint"))

    def idempotent_hint(self):
        return self.annotations.get("idempotentHint", self.annotations.get("idempotent_hint"))


class McpConnection(Protocol):
    label: str

    async def list_tools(self) -> list[ToolInfo]: ...
    async def call_tool(self, name: str, args: dict) -> tuple[str, dict | None]: ...
    async def close(self) -> None: ...


def _hint(tool: ToolInfo, *names: str):
    for n in names:
        if n in tool.annotations:
            return tool.annotations[n]
    return None


def append_tool(tools: list[ToolInfo]) -> ToolInfo | None:
    """The one non-read-only, idempotent, items-taking tool the server advertises."""
    for tool in tools:
        schema = tool.input_schema or {}
        props = schema.get("properties") or {}
        if (_hint(tool, "readOnlyHint", "read_only_hint") is False
                and _hint(tool, "idempotentHint", "idempotent_hint") is True
                and "items" in props):
            return tool
    return None


class FastMcpConnection:
    """One persistent FastMCP client session; reconnects lazily after a failure."""

    def __init__(self, url: str, token: str | None, label: str):
        self.url, self.token, self.label = url, token, label
        self._client = None

    async def _session(self):
        if self._client is None:
            from fastmcp import Client
            client = Client(self.url, auth=self.token) if self.token else Client(self.url)
            await client.__aenter__()
            self._client = client
        return self._client

    async def close(self) -> None:
        if self._client is not None:
            try:
                await self._client.__aexit__(None, None, None)
            except Exception:
                pass
            self._client = None

    async def list_tools(self) -> list[ToolInfo]:
        try:
            client = await self._session()
            offered = await client.list_tools()
        except Exception as exc:
            await self.close()
            raise McpUnavailable(f"{self.label}: listing tools") from None
        tools = []
        for t in offered:
            ann = getattr(t, "annotations", None)
            tools.append(ToolInfo(
                name=t.name,
                description=getattr(t, "description", "") or "",
                input_schema=getattr(t, "inputSchema", None) or getattr(t, "input_schema", None) or {},
                annotations=ann.model_dump() if ann is not None and hasattr(ann, "model_dump") else (ann or {}),
            ))
        return tools

    async def call_tool(self, name: str, args: dict) -> tuple[str, dict | None]:
        try:
            client = await self._session()
            result = await client.call_tool(name, args, timeout=REQUEST_TIMEOUT_S)
        except Exception:
            await self.close()
            raise McpUnavailable(f"{self.label}: calling {name}") from None
        text = "\n".join(getattr(b, "text", "") for b in (result.content or []) if getattr(b, "type", None) == "text")
        structured = getattr(result, "structured_content", None) or getattr(result, "structuredContent", None)
        return text, structured if isinstance(structured, dict) else None


class MemoryClient:
    """The batch-append side of Imladris (the mirror), over a connection."""

    def __init__(self, connection: McpConnection):
        self.connection = connection

    async def append_items(self, items: list[dict]) -> tuple[int, int]:
        """Append one batch; the server counts what it added and skipped."""
        if not items:
            return 0, 0
        last_error: McpUnavailable | None = None
        for _attempt in range(2):
            try:
                tools = await self.connection.list_tools()
                tool = append_tool(tools)
                if tool is None:
                    raise McpUnavailable(
                        f"the MCP store ({self.connection.label}) offers no idempotent batch-append tool; "
                        f"it offers: {', '.join(t.name for t in tools) or 'nothing'}")
                text, structured = await self.connection.call_tool(tool.name, {"items": items})
            except McpUnavailable as exc:
                last_error = exc
                continue
            added = structured.get("added") if structured else None
            skipped = structured.get("skipped") if structured else None
            if not (isinstance(added, int) and isinstance(skipped, int)):
                try:
                    parsed = json.loads(text)
                    added, skipped = parsed.get("added"), parsed.get("skipped")
                except (ValueError, AttributeError):
                    pass
            if not (isinstance(added, int) and isinstance(skipped, int)):
                raise McpUnavailable(f"the MCP store's {tool.name} answered without added/skipped counts")
            return added, skipped
        raise last_error or McpUnavailable("the MCP store is unreachable")
