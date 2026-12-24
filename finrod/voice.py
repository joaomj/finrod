"""Voice notes: ffmpeg decode + whisper.cpp subprocess (Decision 8).

Audio is written to a private temp dir only while it is transcribed,
then deleted. The transcript is returned to the caller and never
logged; failures carry only which step failed.
"""
import asyncio
import os
import re
import secrets
import shutil
import wave
from pathlib import Path

MAX_AUDIO_BYTES = 8 * 1024 * 1024


class VoiceRefused(Exception):
    def __init__(self, reason: str, step: str = ""):
        super().__init__(reason)
        self.reason = reason  # unreadable | too_large | not_configured
        self.step = step


class WhisperTranscriber:
    def __init__(self, work_dir: Path, cli: Path, model: Path, ffmpeg: str = "ffmpeg",
                 language: str = "pt", timeout_ms: int = 300_000):
        self.work_dir = work_dir
        self.cli = cli
        self.model = model
        self.ffmpeg = ffmpeg
        self.language = language
        self.timeout = timeout_ms / 1000

    async def _run(self, argv: list[str], step: str) -> None:
        try:
            proc = await asyncio.create_subprocess_exec(
                *argv, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL)
        except OSError as exc:
            raise VoiceRefused("unreadable", step) from exc
        try:
            await asyncio.wait_for(proc.wait(), self.timeout)
        except asyncio.TimeoutError as exc:
            proc.kill()
            raise VoiceRefused("unreadable", step) from exc
        if proc.returncode != 0:
            raise VoiceRefused("unreadable", step)

    async def transcribe(self, audio: bytes, extension: str) -> tuple[str, float]:
        if not audio:
            raise VoiceRefused("unreadable", "empty audio")
        if len(audio) > MAX_AUDIO_BYTES:
            raise VoiceRefused("too_large")
        if not re.fullmatch(r"[a-z0-9]{2,5}", extension or ""):
            extension = "bin"
        self.work_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        job = self.work_dir / secrets.token_hex(8)
        job.mkdir(mode=0o700)
        try:
            src = job / f"audio.{extension}"
            src.write_bytes(audio)
            wav = job / "audio.wav"
            await self._run([self.ffmpeg, "-v", "error", "-i", str(src),
                             "-ac", "1", "-ar", "16000", "-y", str(wav)], "decode")
            threads = str(min(4, os.cpu_count() or 4))
            await self._run([str(self.cli), "-m", str(self.model), "-f", str(wav),
                             "-l", self.language, "-t", threads,
                             "-otxt", "-of", str(job / "out"), "-np"], "transcribe")
            text_path = job / "out.txt"
            if not text_path.exists():
                raise VoiceRefused("unreadable", "transcribe")
            text = text_path.read_text(encoding="utf-8", errors="replace").strip()
            if not text:
                raise VoiceRefused("unreadable", "no speech")
            seconds = 0.0
            try:
                with wave.open(str(wav)) as w:
                    seconds = w.getnframes() / w.getframerate()
            except (wave.Error, EOFError):
                seconds = 0.0
            return text, seconds
        finally:
            shutil.rmtree(job, ignore_errors=True)
