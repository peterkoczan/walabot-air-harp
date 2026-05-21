from __future__ import annotations

import json
from typing import Awaitable, Callable

from shared.schemas import WebVulnSpec

from .runner import run_capture


async def web_vuln(
    spec: WebVulnSpec,
    *,
    on_progress: Callable[[str], Awaitable[None]],
) -> dict:
    argv = ["nuclei", "-u", spec.target, "-jsonl", "-silent", "-no-color"]
    if spec.templates:
        for tag in spec.templates:
            argv.extend(["-t", tag])
    if spec.severity:
        argv.extend(["-s", ",".join(spec.severity)])

    await on_progress(f"$ {' '.join(argv)}")

    findings: list[dict] = []

    async def line_cb(label: str, line: str) -> None:
        if label == "stdout" and line.strip():
            try:
                obj = json.loads(line)
                findings.append(obj)
                info = obj.get("info", {})
                await on_progress(
                    f"[{info.get('severity','?')}] "
                    f"{info.get('name','?')} @ {obj.get('matched-at','?')}"
                )
            except json.JSONDecodeError:
                pass
        elif label == "stderr" and line.strip():
            await on_progress(f"[err] {line}")

    rc, _, stderr = await run_capture(argv, timeout=1800, on_line=line_cb)
    if rc != 0 and not findings:
        raise RuntimeError(f"nuclei exited {rc}: {stderr[-400:]}")
    return {
        "tool": "nuclei",
        "argv": argv,
        "findings": findings,
        "finding_count": len(findings),
    }
