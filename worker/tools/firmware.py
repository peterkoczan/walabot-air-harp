from __future__ import annotations

import hashlib
import math
from collections import Counter
from pathlib import Path
from typing import Awaitable, Callable
from urllib.parse import urlparse

import httpx

from shared.schemas import FirmwareAnalysisSpec

from .runner import run_capture


async def _fetch_to_tmp(url: str, on_progress) -> Path:
    parsed = urlparse(url)
    name = Path(parsed.path).name or "firmware.bin"
    dest = Path("./data/firmware") / hashlib.sha256(url.encode()).hexdigest()[:16] / name
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.exists():
        await on_progress(f"cached: {dest}")
        return dest
    await on_progress(f"downloading {url} -> {dest}")
    async with httpx.AsyncClient(follow_redirects=True, timeout=600) as client:
        async with client.stream("GET", url) as resp:
            resp.raise_for_status()
            with dest.open("wb") as fh:
                async for chunk in resp.aiter_bytes(chunk_size=65536):
                    fh.write(chunk)
    return dest


def _entropy(b: bytes) -> float:
    if not b:
        return 0.0
    counts = Counter(b)
    n = len(b)
    return -sum((c / n) * math.log2(c / n) for c in counts.values())


async def firmware_analysis(
    spec: FirmwareAnalysisSpec,
    *,
    on_progress: Callable[[str], Awaitable[None]],
) -> dict:
    if spec.source.startswith(("http://", "https://")):
        path = await _fetch_to_tmp(spec.source, on_progress)
    else:
        path = Path(spec.source).expanduser().resolve()
        if not path.exists():
            raise FileNotFoundError(f"firmware not found: {path}")

    result: dict = {"tool": "firmware", "path": str(path), "stages": {}}

    data = path.read_bytes()
    sha = hashlib.sha256(data).hexdigest()
    result["size"] = len(data)
    result["sha256"] = sha
    await on_progress(f"file={path} size={len(data)} sha256={sha[:16]}…")

    if "entropy" in spec.stages:
        # 4KB-window entropy histogram + global entropy
        block = 4096
        hist = []
        for i in range(0, len(data), block):
            hist.append(round(_entropy(data[i : i + block]), 3))
        result["stages"]["entropy"] = {
            "global": round(_entropy(data), 3),
            "windows_4k": hist[:512],  # cap
            "windows_total": len(hist),
        }
        await on_progress(f"global entropy = {result['stages']['entropy']['global']}")

    if "strings" in spec.stages:
        async def line_cb(label, line):
            pass
        rc, out, err = await run_capture(
            ["strings", "-n", "8", str(path)], timeout=120, on_line=line_cb,
        )
        if rc == 0:
            lines = out.splitlines()
            result["stages"]["strings"] = {
                "count": len(lines),
                "sample": lines[:200],
            }
            await on_progress(f"strings: {len(lines)} lines")
        else:
            result["stages"]["strings"] = {"error": err[-300:]}

    if "binwalk" in spec.stages:
        async def bw_cb(label, line):
            if label == "stdout" and line.strip():
                await on_progress(f"[binwalk] {line}")
        rc, out, err = await run_capture(
            ["binwalk", "--signature", "--quiet", str(path)], timeout=600, on_line=bw_cb,
        )
        if rc == 0:
            result["stages"]["binwalk"] = {"signatures": out}
        else:
            result["stages"]["binwalk"] = {"error": err[-400:]}

    if "radare2_imports" in spec.stages:
        rc, out, err = await run_capture(
            ["rabin2", "-i", str(path)], timeout=120,
        )
        if rc == 0:
            result["stages"]["radare2_imports"] = {"imports": out}
        else:
            result["stages"]["radare2_imports"] = {"error": err[-300:]}

    return result
