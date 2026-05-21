from __future__ import annotations

from datetime import datetime, timezone
from enum import Enum
from typing import Any, Literal
from uuid import uuid4

from pydantic import BaseModel, Field


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _new_id() -> str:
    return uuid4().hex


class JobKind(str, Enum):
    NETWORK_SCAN = "network_scan"
    WEB_VULN = "web_vuln"
    WIFI_SCAN = "wifi_scan"
    FIRMWARE_ANALYSIS = "firmware_analysis"
    LLM_ANALYZE = "llm_analyze"


class JobStatus(str, Enum):
    QUEUED = "queued"
    DISPATCHED = "dispatched"
    RUNNING = "running"
    SUCCEEDED = "succeeded"
    FAILED = "failed"
    REFUSED_OUT_OF_SCOPE = "refused_out_of_scope"
    CANCELLED = "cancelled"


class Capability(str, Enum):
    NMAP = "nmap"
    MASSCAN = "masscan"
    NUCLEI = "nuclei"
    NIKTO = "nikto"
    WIFI_PASSIVE = "wifi_passive"
    BINWALK = "binwalk"
    RADARE2 = "radare2"
    OLLAMA = "ollama"


class NetworkScanSpec(BaseModel):
    kind: Literal[JobKind.NETWORK_SCAN] = JobKind.NETWORK_SCAN
    target: str = Field(description="CIDR or hostname; must be in scope")
    ports: str = Field(default="top1000", description="nmap port spec, e.g. '1-1024' or 'top1000'")
    scan_type: Literal["connect", "syn", "udp"] = "connect"
    service_detection: bool = True
    timing: Literal["T2", "T3", "T4"] = "T3"


class WebVulnSpec(BaseModel):
    kind: Literal[JobKind.WEB_VULN] = JobKind.WEB_VULN
    target: str = Field(description="URL; host must be in scope")
    templates: list[str] = Field(default_factory=list, description="nuclei template tags")
    severity: list[Literal["info", "low", "medium", "high", "critical"]] = Field(
        default_factory=lambda: ["medium", "high", "critical"]
    )


class WifiScanSpec(BaseModel):
    kind: Literal[JobKind.WIFI_SCAN] = JobKind.WIFI_SCAN
    interface: str = Field(description="Wireless interface name on the executing node")
    ssid_filter: str | None = Field(default=None, description="Restrict to this SSID; must be in scope")
    duration_seconds: int = Field(default=30, ge=1, le=600)
    passive_only: bool = Field(default=True, description="Hard-fail any active probing")


class FirmwareAnalysisSpec(BaseModel):
    kind: Literal[JobKind.FIRMWARE_ANALYSIS] = JobKind.FIRMWARE_ANALYSIS
    source: str = Field(description="Local path or https URL; must match scope")
    stages: list[Literal["strings", "binwalk", "entropy", "radare2_imports"]] = Field(
        default_factory=lambda: ["strings", "binwalk", "entropy"]
    )


class LlmAnalyzeSpec(BaseModel):
    kind: Literal[JobKind.LLM_ANALYZE] = JobKind.LLM_ANALYZE
    model: str = Field(default="llama3.1", description="Ollama model tag")
    system: str = Field(default="")
    prompt: str
    context_job_ids: list[str] = Field(
        default_factory=list, description="Pull outputs from these jobs in as context",
    )
    max_tokens: int = 2048


JobSpec = (
    NetworkScanSpec | WebVulnSpec | WifiScanSpec | FirmwareAnalysisSpec | LlmAnalyzeSpec
)


class JobRecord(BaseModel):
    id: str = Field(default_factory=_new_id)
    kind: JobKind
    spec: dict[str, Any]
    status: JobStatus = JobStatus.QUEUED
    created_at: datetime = Field(default_factory=_now)
    dispatched_at: datetime | None = None
    finished_at: datetime | None = None
    worker_id: str | None = None
    operator: str = "local"
    scope_match: str | None = None
    error: str | None = None
    result: dict[str, Any] | None = None
    progress: list[str] = Field(default_factory=list)


class WorkerHello(BaseModel):
    type: Literal["hello"] = "hello"
    worker_id: str
    hostname: str
    tailscale_ip: str | None = None
    capabilities: list[Capability]
    ollama_models: list[str] = Field(default_factory=list)


class WorkerHeartbeat(BaseModel):
    type: Literal["heartbeat"] = "heartbeat"
    worker_id: str
    cpu_percent: float | None = None
    mem_percent: float | None = None


class JobAssignment(BaseModel):
    type: Literal["assign"] = "assign"
    job: JobRecord


class JobProgress(BaseModel):
    type: Literal["progress"] = "progress"
    job_id: str
    line: str


class JobComplete(BaseModel):
    type: Literal["complete"] = "complete"
    job_id: str
    status: Literal[JobStatus.SUCCEEDED, JobStatus.FAILED]
    result: dict[str, Any] | None = None
    error: str | None = None


WorkerMessage = WorkerHello | WorkerHeartbeat | JobProgress | JobComplete
ControlMessage = JobAssignment
