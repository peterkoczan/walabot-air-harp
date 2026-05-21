from __future__ import annotations

import asyncio
import shlex
from typing import AsyncIterator


async def _drain(stream, queue, label):
    while True:
        line = await stream.readline()
        if not line:
            break
        await queue.put((label, line.decode("utf-8", errors="replace").rstrip("\n")))
    await queue.put((label, None))


async def run_stream(
    argv: list[str], *, timeout: float | None = None, cwd: str | None = None,
) -> AsyncIterator[tuple[str, str]]:
    """Yield ('stdout'|'stderr', line) tuples as the subprocess runs.

    Caller is responsible for awaiting completion. Use run_capture() for the
    common case of "collect everything, then look at it".
    """
    proc = await asyncio.create_subprocess_exec(
        *argv,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        cwd=cwd,
    )
    queue: asyncio.Queue = asyncio.Queue()
    pumps = [
        asyncio.create_task(_drain(proc.stdout, queue, "stdout")),
        asyncio.create_task(_drain(proc.stderr, queue, "stderr")),
    ]
    eofs = 0
    try:
        while eofs < 2:
            if timeout is not None:
                try:
                    label, line = await asyncio.wait_for(queue.get(), timeout=timeout)
                except asyncio.TimeoutError:
                    proc.kill()
                    raise TimeoutError(f"command timed out: {shlex.join(argv)}")
            else:
                label, line = await queue.get()
            if line is None:
                eofs += 1
                continue
            yield label, line
    finally:
        for p in pumps:
            p.cancel()
        await proc.wait()


async def run_capture(
    argv: list[str], *, timeout: float | None = None, cwd: str | None = None,
    on_line=None,
) -> tuple[int, str, str]:
    """Run a command, capture output, optionally stream to a callback.

    on_line(label, line) is awaited for each line as it appears.
    Returns (returncode, stdout, stderr).
    """
    proc = await asyncio.create_subprocess_exec(
        *argv,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        cwd=cwd,
    )

    out: list[str] = []
    err: list[str] = []

    async def pump(stream, bucket, label):
        while True:
            line = await stream.readline()
            if not line:
                return
            text = line.decode("utf-8", errors="replace").rstrip("\n")
            bucket.append(text)
            if on_line is not None:
                await on_line(label, text)

    pumps = asyncio.gather(
        pump(proc.stdout, out, "stdout"),
        pump(proc.stderr, err, "stderr"),
    )
    try:
        if timeout is not None:
            await asyncio.wait_for(pumps, timeout=timeout)
        else:
            await pumps
    except asyncio.TimeoutError:
        proc.kill()
        await proc.wait()
        raise TimeoutError(f"command timed out: {shlex.join(argv)}")

    rc = await proc.wait()
    return rc, "\n".join(out), "\n".join(err)
