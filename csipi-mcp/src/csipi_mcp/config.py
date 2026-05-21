import os
from dataclasses import dataclass
from pathlib import Path

from dotenv import load_dotenv

load_dotenv()


@dataclass(frozen=True)
class Config:
    bearer_token: str
    host: str
    port: int
    download_dir: Path


def load_config() -> Config:
    token = os.environ.get("CSIPI_MCP_TOKEN", "").strip()
    if not token or token == "replace-me":
        raise RuntimeError(
            "CSIPI_MCP_TOKEN must be set to a strong random value. "
            "Generate one with: python -c 'import secrets; print(secrets.token_urlsafe(32))'"
        )
    download_dir = Path(
        os.environ.get("CSIPI_MCP_DOWNLOAD_DIR", "~/csipi-mcp-downloads")
    ).expanduser()
    download_dir.mkdir(parents=True, exist_ok=True)
    return Config(
        bearer_token=token,
        host=os.environ.get("CSIPI_MCP_HOST", "127.0.0.1"),
        port=int(os.environ.get("CSIPI_MCP_PORT", "8000")),
        download_dir=download_dir,
    )
