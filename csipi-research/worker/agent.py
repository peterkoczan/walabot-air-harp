from __future__ import annotations

import asyncio
import json
import logging
import os
import platform
import socket
import uuid
from pathlib import Path

import websockets

from shared.schemas import (
    Capability,
    FirmwareAnalysisSpec,
    JobAssignment,
    JobComplete,
    JobKind,
    JobProgress,
    JobStatus,
    LlmAnalyzeSpec,
    NetworkScanSpec,
    WebVulnSpec,
    WifiScanSpec,
    WorkerHeartbeat,
    WorkerHello,
)

from .capabilities import autodetect, detect_ollama
from .settings import WorkerSettings
from .tools.firmware import firmware_analysis
from .tools.llm import llm_analyze
from .tools.network import network_scan
from .tools.webvuln import web_vuln
from .tools.wifi import wifi_scan

log = logging.getLogger(__name__)


def _stable_worker_id(settings: WorkerSettings) -> str:
    if settings.worker_id:
        return settings.worker_id
    p = settings.worker_id_file
    if p.exists():
        return p.read_text().strip()
    p.parent.mkdir(parents=True, exist_ok=True)
    wid = uuid.uuid4().hex
    p.write_text(wid)
    return wid


def _detect_tailscale_ip() -> str | None:
    # best-effort; cheap and harmless if not on tailscale
    try:
        import subprocess
        out = subprocess.run(
            ["tailscale", "ip", "-4"], capture_output=True, text=True, timeout=2,
        )
        if out.returncode == 0:
            ip = out.stdout.strip().splitlines()[0] if out.stdout.strip() else None
            return ip
    except Exception:
        pass
    return None


def _cpu_mem():
    try:
        import psutil
        return psutil.cpu_percent(interval=None), psutil.virtual_memory().percent
    except Exception:
        return None, None


class WorkerAgent:
    def __init__(self, settings: WorkerSettings):
        self.settings = settings
        self.worker_id = _stable_worker_id(settings)
        self.capabilities: set[Capability] = set()
        self.ollama_models: list[str] = []
        self.ws: websockets.WebSocketClientProtocol | None = None
        self._current_job_id: str | None = None
        self._stop = asyncio.Event()

    async def detect(self) -> None:
        self.capabilities = autodetect(self.settings)
        ok, models = await detect_ollama(self.settings)
        if ok:
            self.capabilities.add(Capability.OLLAMA)
            self.ollama_models = models
        log.info(
            "worker_id=%s capabilities=%s models=%s",
            self.worker_id,
            sorted(c.value for c in self.capabilities),
            self.ollama_models,
        )

    async def _send(self, obj: dict) -> None:
        if self.ws is None:
            return
        await self.ws.send(json.dumps(obj))

    async def _emit_progress(self, job_id: str, line: str) -> None:
        log.info("[%s] %s", job_id[:8], line)
        await self._send(JobProgress(job_id=job_id, line=line).model_dump(mode="json"))

    async def _heartbeat_loop(self) -> None:
        while not self._stop.is_set():
            cpu, mem = _cpu_mem()
            try:
                await self._send(
                    WorkerHeartbeat(
                        worker_id=self.worker_id, cpu_percent=cpu, mem_percent=mem,
                    ).model_dump(mode="json"),
                )
            except Exception:
                return
            try:
                await asyncio.wait_for(self._stop.wait(), self.settings.heartbeat_interval_s)
            except asyncio.TimeoutError:
                pass

    async def _handle_assignment(self, msg: dict) -> None:
        assignment = JobAssignment.model_validate(msg)
        job = assignment.job
        if self._current_job_id is not None:
            log.warning("worker received second assignment while busy; refusing")
            await self._send(
                JobComplete(
                    job_id=job.id, status=JobStatus.FAILED,
                    error="worker already busy",
                ).model_dump(mode="json"),
            )
            return
        self._current_job_id = job.id
        try:
            result = await self._run_job(job)
            await self._send(
                JobComplete(
                    job_id=job.id, status=JobStatus.SUCCEEDED, result=result,
                ).model_dump(mode="json"),
            )
        except Exception as exc:
            log.exception("job %s failed", job.id)
            await self._send(
                JobComplete(
                    job_id=job.id, status=JobStatus.FAILED, error=str(exc),
                ).model_dump(mode="json"),
            )
        finally:
            self._current_job_id = None

    async def _run_job(self, job) -> dict:
        kind = job.kind
        spec_dict = job.spec
        on_progress = lambda line: self._emit_progress(job.id, line)

        if kind is JobKind.NETWORK_SCAN:
            return await network_scan(
                NetworkScanSpec.model_validate(spec_dict), on_progress=on_progress,
            )
        if kind is JobKind.WEB_VULN:
            return await web_vuln(
                WebVulnSpec.model_validate(spec_dict), on_progress=on_progress,
            )
        if kind is JobKind.WIFI_SCAN:
            return await wifi_scan(
                WifiScanSpec.model_validate(spec_dict), on_progress=on_progress,
            )
        if kind is JobKind.FIRMWARE_ANALYSIS:
            return await firmware_analysis(
                FirmwareAnalysisSpec.model_validate(spec_dict), on_progress=on_progress,
            )
        if kind is JobKind.LLM_ANALYZE:
            return await llm_analyze(
                LlmAnalyzeSpec.model_validate(spec_dict),
                ollama_url=self.settings.ollama_url,
                on_progress=on_progress,
            )
        raise RuntimeError(f"worker does not implement job kind: {kind.value}")

    async def _session(self) -> None:
        headers = [("Authorization", f"Bearer {self.settings.worker_token}")]
        log.info("connecting to %s", self.settings.control_url)
        async with websockets.connect(
            self.settings.control_url,
            additional_headers=headers,
            max_size=32 * 1024 * 1024,
            ping_interval=20,
            ping_timeout=20,
        ) as ws:
            self.ws = ws
            await self._send(
                WorkerHello(
                    worker_id=self.worker_id,
                    hostname=socket.gethostname(),
                    tailscale_ip=_detect_tailscale_ip(),
                    capabilities=sorted(self.capabilities, key=lambda c: c.value),
                    ollama_models=self.ollama_models,
                ).model_dump(mode="json"),
            )
            hb = asyncio.create_task(self._heartbeat_loop())
            try:
                async for raw in ws:
                    msg = json.loads(raw)
                    if msg.get("type") == "assign":
                        # run in background so we can receive more messages
                        asyncio.create_task(self._handle_assignment(msg))
                    else:
                        log.warning("unknown control message type=%s", msg.get("type"))
            finally:
                hb.cancel()
                self.ws = None

    async def run(self) -> None:
        await self.detect()
        delay = self.settings.reconnect_min_delay_s
        while not self._stop.is_set():
            try:
                await self._session()
                delay = self.settings.reconnect_min_delay_s
            except (OSError, websockets.ConnectionClosed) as exc:
                log.warning("connection lost: %s — reconnect in %.1fs", exc, delay)
                await asyncio.sleep(delay)
                delay = min(delay * 1.7, self.settings.reconnect_max_delay_s)
            except Exception:
                log.exception("session crashed — reconnect in %.1fs", delay)
                await asyncio.sleep(delay)
                delay = min(delay * 1.7, self.settings.reconnect_max_delay_s)

    def stop(self) -> None:
        self._stop.set()
