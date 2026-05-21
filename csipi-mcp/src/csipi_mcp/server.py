"""FastMCP server with bearer-token middleware, exposing csipi tools over Streamable HTTP."""

from __future__ import annotations

import hmac
import logging

from fastmcp import FastMCP
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.types import ASGIApp

from csipi_mcp.config import Config, load_config
from csipi_mcp.tools import media, scrape, youtube

logger = logging.getLogger("csipi_mcp")


def build_mcp(cfg: Config) -> FastMCP:
    mcp = FastMCP(
        name="csipi-mcp",
        instructions=(
            "Tools running on csipi (a Raspberry Pi). Use `youtube_transcript` "
            "for YouTube subtitle extraction, `download_media` for full "
            "video/audio downloads to the Pi's disk, and `fetch_url_rendered` "
            "for JS-heavy web pages. Try `fetch_url` first for plain HTML."
        ),
    )
    youtube.register(mcp)
    media.register(mcp)
    scrape.register(mcp)
    return mcp


class BearerTokenMiddleware(BaseHTTPMiddleware):
    """Reject requests missing or carrying the wrong `Authorization: Bearer …` token.

    The `/health` path is left open so external uptime checks can probe without
    a token. Token comparison uses `hmac.compare_digest` to avoid timing leaks.
    """

    def __init__(self, app: ASGIApp, token: str) -> None:
        super().__init__(app)
        self._token = token

    async def dispatch(self, request: Request, call_next):
        if request.url.path == "/health":
            return await call_next(request)

        auth = request.headers.get("authorization", "")
        scheme, _, presented = auth.partition(" ")
        if scheme.lower() != "bearer" or not hmac.compare_digest(presented, self._token):
            return JSONResponse(
                {"error": "unauthorized"},
                status_code=401,
                headers={"WWW-Authenticate": 'Bearer realm="csipi-mcp"'},
            )
        return await call_next(request)


def build_app(cfg: Config | None = None):
    cfg = cfg or load_config()
    mcp = build_mcp(cfg)
    # FastMCP exposes a Starlette app via `.http_app()` (Streamable HTTP transport
    # is the default; SSE is deprecated as of the March 2025 MCP spec).
    app = mcp.http_app(path="/mcp")

    async def health(_: Request) -> Response:
        return JSONResponse({"status": "ok"})

    app.add_route("/health", health, methods=["GET"])
    app.add_middleware(BearerTokenMiddleware, token=cfg.bearer_token)
    return app
