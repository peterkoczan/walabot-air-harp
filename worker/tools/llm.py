from __future__ import annotations

from typing import Awaitable, Callable

from shared.schemas import LlmAnalyzeSpec

from ..ollama import OllamaClient


async def llm_analyze(
    spec: LlmAnalyzeSpec,
    *,
    ollama_url: str,
    on_progress: Callable[[str], Awaitable[None]],
    fetch_context_jobs: Callable[[list[str]], Awaitable[list[dict]]] | None = None,
) -> dict:
    client = OllamaClient(ollama_url)

    context_blob = ""
    if spec.context_job_ids and fetch_context_jobs is not None:
        ctx = await fetch_context_jobs(spec.context_job_ids)
        if ctx:
            import json
            context_blob = "\n\nPrior job results (JSON):\n" + json.dumps(ctx, indent=2)[:50_000]

    system = spec.system or (
        "You are a security research assistant. The user is testing systems "
        "they own. Be concrete about findings, severity, and concrete "
        "remediation. Refuse anything outside that authorized scope."
    )
    final_prompt = (spec.prompt + context_blob)[:200_000]

    await on_progress(f"calling ollama model={spec.model}")

    chunks: list[str] = []
    bytes_sent = 0
    async for piece in client.generate_stream(
        model=spec.model,
        prompt=final_prompt,
        system=system,
        options={"num_predict": spec.max_tokens},
    ):
        chunks.append(piece)
        bytes_sent += len(piece)
        if bytes_sent > 4096:
            await on_progress(f"…{len(''.join(chunks))} chars generated")
            bytes_sent = 0

    text = "".join(chunks)
    return {
        "tool": "ollama",
        "model": spec.model,
        "output": text,
        "char_count": len(text),
    }
