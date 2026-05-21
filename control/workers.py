from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

from fastapi import WebSocket

from shared.schemas import Capability, JobRecord

log = logging.getLogger(__name__)


@dataclass
class WorkerSession:
    worker_id: str
    hostname: str
    tailscale_ip: str | None
    capabilities: set[Capability]
    ollama_models: list[str]
    ws: WebSocket
    connected_at: datetime = field(default_factory=lambda: datetime.now(timezone.utc))
    last_seen: datetime = field(default_factory=lambda: datetime.now(timezone.utc))
    busy_job_id: str | None = None
    cpu_percent: float | None = None
    mem_percent: float | None = None


class WorkerRegistry:
    def __init__(self) -> None:
        self._workers: dict[str, WorkerSession] = {}
        self._lock = asyncio.Lock()
        self._wakeup = asyncio.Event()

    async def register(self, session: WorkerSession) -> None:
        async with self._lock:
            existing = self._workers.get(session.worker_id)
            if existing is not None:
                # stale duplicate; close older
                try:
                    await existing.ws.close()
                except Exception:
                    pass
            self._workers[session.worker_id] = session
        log.info(
            "worker connected id=%s host=%s caps=%s",
            session.worker_id, session.hostname,
            sorted(c.value for c in session.capabilities),
        )
        self._wakeup.set()

    async def remove(self, worker_id: str) -> None:
        async with self._lock:
            self._workers.pop(worker_id, None)
        log.info("worker disconnected id=%s", worker_id)

    def list(self) -> list[WorkerSession]:
        return list(self._workers.values())

    def get(self, worker_id: str) -> WorkerSession | None:
        return self._workers.get(worker_id)

    async def pick_idle_for(self, kind: str) -> WorkerSession | None:
        needs = {
            "network_scan": Capability.NMAP,
            "web_vuln": Capability.NUCLEI,
            "wifi_scan": Capability.WIFI_PASSIVE,
            "firmware_analysis": Capability.BINWALK,
            "llm_analyze": Capability.OLLAMA,
        }.get(kind)
        if needs is None:
            return None
        candidates = [
            w for w in self._workers.values()
            if needs in w.capabilities and w.busy_job_id is None
        ]
        return candidates[0] if candidates else None

    async def wait_for_change(self, timeout: float = 5.0) -> None:
        self._wakeup.clear()
        try:
            await asyncio.wait_for(self._wakeup.wait(), timeout=timeout)
        except asyncio.TimeoutError:
            pass

    def signal(self) -> None:
        self._wakeup.set()

    async def send(self, worker_id: str, msg: dict[str, Any]) -> bool:
        w = self._workers.get(worker_id)
        if w is None:
            return False
        try:
            await w.ws.send_json(msg)
            return True
        except Exception as exc:
            log.warning("failed to send to worker %s: %s", worker_id, exc)
            return False
