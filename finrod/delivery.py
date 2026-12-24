"""Rendering an answer for Element: markdown to HTML, unseen links as
code (Element does not autolink them), dash cleanup, and splitting
long answers into parts that each render (Decision 10)."""
import re

import mistune

MAX_PART_CHARS = 28_000


def _segments(text: str):
    """Yield (is_code, segment) splitting fenced blocks and inline code spans."""
    lines = text.split("\n")
    in_fence = False
    buf: list[str] = []
    for line in lines:
        if line.lstrip().startswith("```"):
            if buf:
                yield in_fence, "\n".join(buf)
                buf = []
            in_fence = not in_fence
            yield True, line
        else:
            buf.append(line)
    if buf:
        yield in_fence, "\n".join(buf)


_DASH_SPLIT = re.compile(r"(```.*?```|`[^`\n]*`)", re.DOTALL)


def transform_dashes(text: str) -> str:
    """No em/en dashes reaching the user outside code (`withoutDashes` in
    the TS server, ported exactly: odd split parts are code)."""
    parts = _DASH_SPLIT.split(text)
    # An unclosed fence runs to the end of the text (the TS regex's `$` arm).
    out = []
    for index, part in enumerate(parts):
        if index % 2:
            out.append(part)
        else:
            part = re.sub(r"^([ \t]*)[—–][ \t]+", r"\1- ", part, flags=re.M)
            part = re.sub(r"[ \t]*—[ \t]*|[ \t]+–[ \t]+", ", ", part)
            part = part.replace("–", "-")
            out.append(part)
    return "".join(out)


def code_unseen(text: str, unseen: list[str] | None) -> str:
    """Wrap addresses nobody sent in code spans, outside code already."""
    if not unseen:
        return text
    out = []
    for is_code, seg in _segments(text):
        if is_code:
            out.append(seg)
            continue
        pieces = re.split(r"(`[^`\n]*`)", seg)
        for piece in pieces:
            if piece.startswith("`"):
                out.append(piece)
                continue
            for url in unseen:
                piece = piece.replace(url, f"`{url}`")
            out.append(piece)
    return "\n".join(out)


_md = mistune.create_markdown(escape=True, plugins=["table", "strikethrough", "url"])


def render_html(text: str) -> str:
    return _md(text).strip()


def split_parts(text: str) -> list[str]:
    """Split into messages under the cap at blank lines, then lines, then
    halves; rebalance code fences so each part renders."""
    if len(text) <= MAX_PART_CHARS:
        return [text]
    blocks = re.split(r"(\n\s*\n)", text)
    merged: list[str] = []
    cur = ""
    i = 0
    while i < len(blocks):
        block = blocks[i]
        sep = blocks[i + 1] if i + 1 < len(blocks) else ""
        piece = block + sep
        if len(cur) + len(piece) <= MAX_PART_CHARS or not cur:
            cur += piece
            i += 2 if sep else 1
            continue
        merged.append(cur)
        cur = ""
    if cur:
        merged.append(cur)
    parts: list[str] = []
    for chunk in merged:
        while len(chunk) > MAX_PART_CHARS:
            cut = chunk.rfind("\n", 0, MAX_PART_CHARS)
            if cut <= 0:
                cut = MAX_PART_CHARS
            parts.append(chunk[:cut])
            chunk = chunk[cut:].lstrip("\n")
        if chunk:
            parts.append(chunk)
    balanced = []
    for part in parts:
        opens = len(re.findall(r"^```", part, flags=re.M))
        if opens % 2 == 1:
            part = part.rstrip("\n") + "\n```"
        balanced.append(part)
    return balanced
