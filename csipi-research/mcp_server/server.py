"""MCP server that exposes the csipi-research control node to Claude Code.

Run on the same machine as the control node (or any machine on the tailnet)
and add it to your Claude Code MCP config. The server uses stdio transport.

Environment:
    CSIPI_CONTROL_HTTP_URL   e.g. http://csipi:8787
    CSIPI_OPERATOR_TOKEN     bearer token for the control node
"""
from __future__ import annotations

import json
import os
from typing import Any

import httpx
from mcp.server.fastmcp import FastMCP

CONTROL_URL = os.environ.get("CSIPI_CONTROL_HTTP_URL", "http://127.0.0.1:8787")
TOKEN = os.environ.get("CSIPI_OPERATOR_TOKEN", "change-me")

mcp = FastMCP("csipi-research")


def _headers() -> dict[str, str]:
    return {"Authorization": f"Bearer {TOKEN}"}


async def _post(path: str, payload: dict) -> dict:
    async with httpx.AsyncClient(timeout=30) as client:
        r = await client.post(f"{CONTROL_URL}{path}", json=payload, headers=_headers())
        if r.status_code >= 400:
            return {"error": True, "status": r.status_code, "detail": r.text}
        return r.json()


async def _get(path: str, **params) -> Any:
    async with httpx.AsyncClient(timeout=30) as client:
        r = await client.get(f"{CONTROL_URL}{path}", params=params, headers=_headers())
        if r.status_code >= 400:
            return {"error": True, "status": r.status_code, "detail": r.text}
        return r.json()


@mcp.tool()
async def get_scope() -> dict:
    """Return the currently-authorized scope (CIDRs, hostnames, web origins, SSIDs,
    firmware sources). Always inspect this BEFORE submitting a job — any target
    outside this scope will be refused at submission."""
    return await _get("/api/scope")


@mcp.tool()
async def list_workers() -> list[dict]:
    """List connected worker nodes, their capabilities, and current load."""
    return await _get("/api/workers")


@mcp.tool()
async def list_jobs(limit: int = 50, status: str | None = None) -> list[dict]:
    """List recent jobs. Optional status filter: queued|dispatched|running|succeeded|failed|refused_out_of_scope|cancelled."""
    return await _get("/api/jobs", limit=limit, status=status or "")


@mcp.tool()
async def get_job(job_id: str) -> dict:
    """Get full job record including progress log and result."""
    return await _get(f"/api/jobs/{job_id}")


@mcp.tool()
async def submit_network_scan(target: str, ports: str = "top1000",
                              scan_type: str = "connect",
                              service_detection: bool = True,
                              timing: str = "T3") -> dict:
    """Submit an nmap network scan. Target must be a CIDR or hostname within scope."""
    return await _post("/api/jobs", {
        "kind": "network_scan",
        "target": target,
        "ports": ports,
        "scan_type": scan_type,
        "service_detection": service_detection,
        "timing": timing,
    })


@mcp.tool()
async def submit_web_vuln(target: str, templates: list[str] | None = None,
                          severity: list[str] | None = None) -> dict:
    """Submit a nuclei web-vulnerability scan. Origin must be in scope."""
    return await _post("/api/jobs", {
        "kind": "web_vuln",
        "target": target,
        "templates": templates or [],
        "severity": severity or ["medium", "high", "critical"],
    })


@mcp.tool()
async def submit_wifi_scan(interface: str, ssid_filter: str | None = None,
                           duration_seconds: int = 30) -> dict:
    """Submit a passive Wi-Fi scan. SSID must be in scope (or scope must allow '*')."""
    return await _post("/api/jobs", {
        "kind": "wifi_scan",
        "interface": interface,
        "ssid_filter": ssid_filter,
        "duration_seconds": duration_seconds,
        "passive_only": True,
    })


@mcp.tool()
async def submit_firmware_analysis(source: str,
                                   stages: list[str] | None = None) -> dict:
    """Submit a firmware-analysis job. Source must be a path or URL matching scope.firmware_sources."""
    return await _post("/api/jobs", {
        "kind": "firmware_analysis",
        "source": source,
        "stages": stages or ["strings", "binwalk", "entropy"],
    })


@mcp.tool()
async def submit_llm_analyze(prompt: str, model: str = "llama3.1",
                             system: str = "",
                             context_job_ids: list[str] | None = None,
                             max_tokens: int = 2048) -> dict:
    """Run a local LLM analysis pass, optionally pulling outputs from prior job_ids as context."""
    return await _post("/api/jobs", {
        "kind": "llm_analyze",
        "model": model,
        "prompt": prompt,
        "system": system,
        "context_job_ids": context_job_ids or [],
        "max_tokens": max_tokens,
    })


@mcp.tool()
async def cancel_job(job_id: str) -> dict:
    """Cancel a queued or running job."""
    return await _post(f"/api/jobs/{job_id}/cancel", {})


def main() -> None:
    mcp.run()


if __name__ == "__main__":
    main()
