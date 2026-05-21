"""YouTube subtitle and transcript extraction via yt-dlp."""

from __future__ import annotations

import re
import tempfile
from pathlib import Path
from typing import Any

from fastmcp import FastMCP
from yt_dlp import YoutubeDL


def register(mcp: FastMCP) -> None:
    @mcp.tool()
    def youtube_list_subtitles(url: str) -> dict[str, Any]:
        """List subtitle tracks available for a YouTube video.

        Returns both manually-uploaded subtitles and auto-generated captions,
        keyed by language code. Use this to discover which `lang` codes are
        valid for `youtube_transcript`.
        """
        opts = {"skip_download": True, "quiet": True, "no_warnings": True}
        with YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=False)
        return {
            "title": info.get("title"),
            "id": info.get("id"),
            "duration_seconds": info.get("duration"),
            "manual_subtitles": sorted((info.get("subtitles") or {}).keys()),
            "auto_captions": sorted((info.get("automatic_captions") or {}).keys()),
        }

    @mcp.tool()
    def youtube_transcript(url: str, lang: str = "en") -> dict[str, Any]:
        """Fetch the plain-text transcript of a YouTube video.

        Prefers manually-uploaded subtitles in `lang`; falls back to
        auto-generated captions in `lang`. Returns the transcript joined as
        plain text (consecutive duplicate lines, common in auto-captions, are
        collapsed) along with video metadata.
        """
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            opts = {
                "skip_download": True,
                "writesubtitles": True,
                "writeautomaticsub": True,
                "subtitleslangs": [lang],
                "subtitlesformat": "vtt",
                "outtmpl": str(tmp_path / "%(id)s.%(ext)s"),
                "quiet": True,
                "no_warnings": True,
            }
            with YoutubeDL(opts) as ydl:
                info = ydl.extract_info(url, download=True)

            vtt_files = list(tmp_path.glob(f"*.{lang}.vtt"))
            if not vtt_files:
                vtt_files = list(tmp_path.glob("*.vtt"))
            if not vtt_files:
                raise RuntimeError(
                    f"No subtitle file produced for lang={lang!r}. "
                    f"Use youtube_list_subtitles to see available languages."
                )

            transcript = _vtt_to_text(vtt_files[0].read_text(encoding="utf-8"))

        return {
            "title": info.get("title"),
            "id": info.get("id"),
            "duration_seconds": info.get("duration"),
            "uploader": info.get("uploader"),
            "lang": lang,
            "transcript": transcript,
            "char_count": len(transcript),
        }


_TIMESTAMP_RE = re.compile(r"^\d{2}:\d{2}:\d{2}\.\d{3} --> ")
_TAG_RE = re.compile(r"<[^>]+>")


def _vtt_to_text(vtt: str) -> str:
    """Strip VTT timestamps/cue tags and collapse consecutive duplicate lines.

    YouTube auto-captions emit overlapping cues where each new cue repeats
    the tail of the previous one; dedup keeps the transcript readable.
    """
    lines: list[str] = []
    for raw in vtt.splitlines():
        line = raw.strip()
        if not line or line.startswith(("WEBVTT", "NOTE", "Kind:", "Language:")):
            continue
        if _TIMESTAMP_RE.match(line) or line.isdigit():
            continue
        clean = _TAG_RE.sub("", line).strip()
        if clean and (not lines or lines[-1] != clean):
            lines.append(clean)
    return "\n".join(lines)
