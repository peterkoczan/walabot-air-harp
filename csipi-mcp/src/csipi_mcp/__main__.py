"""Entry point: `python -m csipi_mcp` or `csipi-mcp` (via the project script)."""

from __future__ import annotations

import logging

import uvicorn

from csipi_mcp.config import load_config
from csipi_mcp.server import build_app


def main() -> None:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(name)s %(levelname)s %(message)s",
    )
    cfg = load_config()
    app = build_app(cfg)
    uvicorn.run(app, host=cfg.host, port=cfg.port, log_level="info")


if __name__ == "__main__":
    main()
