"""File admission, ported from server/files.ts (image fit) with two changes
Decision 11 licenses: PDFs are passed to the model natively (no local
text extraction), and admission refuses what the configured model
cannot read, before anything is committed."""
import io
import re
from dataclasses import dataclass

MAX_FILE_BYTES = 10 * 1024 * 1024
MAX_FILE_CHARS = 100_000
MAX_IMAGE_SIDE = 2000
MAX_IMAGE_BASE64 = 4 * 1024 * 1024 + 512 * 1024  # TS: 4.5 MiB of base64


class FileRefused(Exception):
    """reason names the refusal; the adapter turns it into its plain reply."""

    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason


@dataclass
class PreparedFile:
    kind: str  # image | pdf | text
    name: str
    media_type: str
    data: bytes  # image bytes / pdf bytes / prepared text (utf-8)


def image_media_type(data: bytes) -> str | None:
    if data[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return None


def _base64_len(n: int) -> int:
    return 4 * ((n + 2) // 3)


def fit_image(data: bytes, media_type: str) -> tuple[bytes, str]:
    """Port of the photon fit: original if it fits, else shrink until the
    smaller of PNG/JPEG fits the base64 budget."""
    from PIL import Image, UnidentifiedImageError

    try:
        im = Image.open(io.BytesIO(data))
        im.load()
    except (UnidentifiedImageError, OSError, ValueError) as exc:
        raise FileRefused("unreadable") from exc
    w, h = im.size
    if w <= MAX_IMAGE_SIDE and h <= MAX_IMAGE_SIDE and _base64_len(len(data)) <= MAX_IMAGE_BASE64:
        return data, media_type
    scale = min(1.0, MAX_IMAGE_SIDE / max(w, h))
    tw, th = max(1, round(w * scale)), max(1, round(h * scale))
    while True:
        small = im.resize((tw, th))
        options = []
        for fmt, kwargs in (("PNG", {}), ("JPEG", {"quality": 80})):
            buf = io.BytesIO()
            rgb = small.convert("RGB") if fmt == "JPEG" and small.mode not in ("RGB", "L") else small
            try:
                rgb.save(buf, fmt, **kwargs)
            except OSError:
                continue
            options.append((buf.getvalue(), "image/png" if fmt == "PNG" else "image/jpeg"))
        if not options:
            raise FileRefused("unreadable")
        best = min(options, key=lambda o: len(o[0]))
        if _base64_len(len(best[0])) <= MAX_IMAGE_BASE64 or (tw == 1 and th == 1):
            if _base64_len(len(best[0])) > MAX_IMAGE_BASE64:
                raise FileRefused("unreadable")
            return best
        tw, th = max(1, round(tw * 0.75)), max(1, round(th * 0.75))


def _document(data: bytes) -> str:
    text = data.decode("utf-8", errors="replace").strip()
    if len(text) > MAX_FILE_CHARS:
        text = (f"{text[:MAX_FILE_CHARS]}\n[Cut here: the file has {len(text)} characters "
                f"and only the first {MAX_FILE_CHARS} are shown.]")
    return text


def prepare_file(name: str, media_type: str | None, data: bytes, capability) -> PreparedFile:
    if not data:
        raise FileRefused("unreadable")
    clean = re.sub(r'["<>]', "", name or "file")
    media_type = (media_type or "").lower()

    image_type = image_media_type(data)
    if image_type:
        if not capability.images:
            raise FileRefused("model_cannot_image")
        fitted, fitted_type = fit_image(data, image_type)
        return PreparedFile("image", clean, fitted_type, fitted)

    if media_type == "application/pdf" or data[:5] == b"%PDF-":
        if not capability.pdf:
            raise FileRefused("model_cannot_pdf")
        # Minimal structure check (not parsing): a PDF header and an EOF
        # marker near the end. A provider rejection still surfaces as a
        # failed turn, never as committed history (Decision 11).
        if data[:5] != b"%PDF-" or b"%%EOF" not in data[-2048:]:
            raise FileRefused("unreadable")
        return PreparedFile("pdf", clean, "application/pdf", data)

    if media_type.startswith("text/") or clean.lower().endswith((".txt", ".md")):
        text = _document(data)
        if not text:
            raise FileRefused("unreadable")
        return PreparedFile("text", clean, "text/plain", text.encode("utf-8"))

    raise FileRefused("unsupported")
