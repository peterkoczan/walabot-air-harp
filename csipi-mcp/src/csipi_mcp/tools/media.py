"""Media download tools (yt-dlp). Files land on csipi's disk; retrieve out-of-band."""

from __future__ import annotations

from typing import Any

from fastmcp import FastMCP
from yt_dlp import YoutubeDL

from csipi_mcp.config import load_config


def register(mcp: FastMCP) -> None:
    cfg = load_config()

    @mcp.tool()
    def download_media(
        url: str,
        audio_only: bool = False,
        format: str | None = None,
    ) -> dict[str, Any]:
        """Download a video or audio track to csipi via yt-dlp.

        Args:
            url: The URL to download (anything yt-dlp supports — YouTube,
                Vimeo, SoundCloud, direct media URLs, etc.).
            audio_only: If True, extract audio as m4a/mp3 instead of full video.
            format: Override yt-dlp format selector (e.g. "bestvideo+bestaudio",
                "best[height<=720]"). Ignored if `audio_only` is True.

        Returns the resulting file path on csipi plus metadata. Files persist
        in CSIPI_MCP_DOWNLOAD_DIR — fetch them via Syncthing, scp, or similar.
        """
        outtmpl = str(cfg.download_dir / "%(title)s [%(id)s].%(ext)s")
        opts: dict[str, Any] = {
            "outtmpl": outtmpl,
            "quiet": True,
            "no_warnings": True,
            "noprogress": True,
        }
        if audio_only:
            opts["format"] = "bestaudio/best"
            opts["postprocessors"] = [
                {
                    "key": "FFmpegExtractAudio",
                    "preferredcodec": "m4a",
                }
            ]
        elif format:
            opts["format"] = format

        with YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=True)
            path = ydl.prepare_filename(info)

        return {
            "path": path,
            "title": info.get("title"),
            "id": info.get("id"),
            "ext": info.get("ext"),
            "duration_seconds": info.get("duration"),
            "filesize_bytes": info.get("filesize") or info.get("filesize_approx"),
            "uploader": info.get("uploader"),
            "audio_only": audio_only,
        }

    @mcp.tool()
    def list_downloads() -> list[dict[str, Any]]:
        """List files in csipi's download directory (name, size, mtime)."""
        results = []
        for p in sorted(cfg.download_dir.iterdir()):
            if p.is_file():
                stat = p.stat()
                results.append(
                    {
                        "name": p.name,
                        "path": str(p),
                        "size_bytes": stat.st_size,
                        "mtime": stat.st_mtime,
                    }
                )
        return results
