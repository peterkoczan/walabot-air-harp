from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timezone

from shared.schemas import JobAssignment, JobStatus

from .db import DB
from .workers import WorkerRegistry

log = logging.getLogger(__name__)


class Orchestrator:
    """Polls the DB for queued jobs and dispatches them to idle workers."""

    def __init__(self, db: DB, registry: WorkerRegistry):
        self.db = db
        self.registry = registry
        self._task: asyncio.Task | None = None
        self._stop = asyncio.Event()

    def start(self) -> None:
        if self._task is None:
            self._task = asyncio.create_task(self._run(), name="orchestrator")

    async def stop(self) -> None:
        self._stop.set()
        if self._task is not None:
            await self._task

    async def kick(self) -> None:
        self.registry.signal()

    async def _run(self) -> None:
        log.info("orchestrator started")
        while not self._stop.is_set():
            try:
                dispatched = await self._tick()
                if not dispatched:
                    await self.registry.wait_for_change(timeout=3.0)
            except Exception:
                log.exception("orchestrator tick failed")
                await asyncio.sleep(1.0)

    async def _tick(self) -> bool:
        any_dispatched = False
        for worker in self.registry.list():
            if worker.busy_job_id is not None:
                continue
            caps = {c.value for c in worker.capabilities}
            job = await self.db.next_queued_for_capabilities(caps)
            if job is None:
                continue
            await self._dispatch(worker.worker_id, job)
            any_dispatched = True
        return any_dispatched

    async def _dispatch(self, worker_id: str, job) -> None:
        worker = self.registry.get(worker_id)
        if worker is None:
            return
        worker.busy_job_id = job.id
        now = datetime.now(timezone.utc)
        await self.db.update_job(
            job.id,
            status=JobStatus.DISPATCHED.value,
            dispatched_at=now.isoformat(),
            worker_id=worker_id,
        )
        await self.db.audit("dispatch", job_id=job.id, detail={"worker_id": worker_id})
        job.status = JobStatus.DISPATCHED
        job.dispatched_at = now
        job.worker_id = worker_id
        assignment = JobAssignment(job=job)
        ok = await self.registry.send(worker_id, assignment.model_dump(mode="json"))
        if not ok:
            log.warning("dispatch failed for worker=%s job=%s, requeuing", worker_id, job.id)
            await self.db.update_job(
                job.id, status=JobStatus.QUEUED.value, worker_id=None, dispatched_at=None,
            )
            worker.busy_job_id = None
