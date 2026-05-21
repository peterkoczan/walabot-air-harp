from __future__ import annotations

import logging

import uvicorn

from .app import create_app
from .settings import ControlSettings


def main() -> None:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    settings = ControlSettings()
    app = create_app(settings)
    uvicorn.run(
        app,
        host=settings.bind_host,
        port=settings.bind_port,
        log_level="info",
        proxy_headers=True,
    )


if __name__ == "__main__":
    main()
