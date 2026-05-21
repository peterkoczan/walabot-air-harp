from __future__ import annotations

from pathlib import Path

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class WorkerSettings(BaseSettings):
    """Read from environment or /etc/csipi/worker.env."""

    model_config = SettingsConfigDict(
        env_prefix="CSIPI_",
        env_file=(".env", "/etc/csipi/worker.env"),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    control_url: str = Field(
        default="ws://csipi:8787/ws/worker",
        description="WebSocket URL for the control node (use the tailnet hostname).",
    )
    worker_token: str = Field(default="change-me")
    worker_id: str | None = Field(default=None, description="Stable worker id; auto-generated if unset.")
    worker_id_file: Path = Field(default=Path("./data/worker_id"))

    ollama_url: str = "http://127.0.0.1:11434"
    ollama_default_model: str = "llama3.1"

    # capability toggles — falls back to autodetection if these are False/None
    enable_nmap: bool | None = None
    enable_nuclei: bool | None = None
    enable_binwalk: bool | None = None
    enable_radare2: bool | None = None
    enable_wifi_passive: bool | None = None  # default false: needs explicit opt-in
    enable_ollama: bool | None = None

    heartbeat_interval_s: float = 10.0
    reconnect_min_delay_s: float = 2.0
    reconnect_max_delay_s: float = 30.0
