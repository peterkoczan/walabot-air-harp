from __future__ import annotations

from pathlib import Path

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class ControlSettings(BaseSettings):
    """Read from environment or /etc/csipi/control.env."""

    model_config = SettingsConfigDict(
        env_prefix="CSIPI_",
        env_file=(".env", "/etc/csipi/control.env"),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    bind_host: str = Field(default="0.0.0.0", description="Bind to tailnet interface in production")
    bind_port: int = 8787

    data_dir: Path = Field(default=Path("./data"))
    db_path: Path | None = None  # derived from data_dir if None

    scope_path: Path = Field(default=Path("./config/scope.local.yml"))

    worker_token: str = Field(
        default="change-me",
        description="Shared secret workers present when connecting. Pin to a long random value.",
    )
    operator_token: str = Field(
        default="change-me",
        description="Bearer token for human/MCP operators submitting jobs.",
    )

    # If running behind tailscale, you may want to restrict to the tailnet
    # interface only; this is enforced at the tailscale-acl level rather than here.
    require_tailscale_header: bool = False

    log_dir: Path = Field(default=Path("./logs"))

    def resolved_db_path(self) -> Path:
        return self.db_path or (self.data_dir / "csipi.sqlite3")
