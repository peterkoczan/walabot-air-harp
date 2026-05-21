"""End-to-end test: control + worker in the same process, real nmap against 127.0.0.1.

This test starts a uvicorn server in a thread, connects a real WorkerAgent to
it over a WebSocket, submits an nmap job for localhost, and asserts that the
worker executes nmap, streams progress, and reports a result back through the
DB.

Skipped if nmap is not on PATH.
"""
from __future__ import annotations

import asyncio
import shutil
import socket
from pathlib import Path

import httpx
import pytest
import uvicorn

from control.app import create_app
from control.settings import ControlSettings
from worker.agent import WorkerAgent
from worker.settings import WorkerSettings


pytestmark = pytest.mark.skipif(shutil.which("nmap") is None, reason="nmap not available")


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.mark.asyncio
async def test_end_to_end_nmap(tmp_path: Path):
    scope_path = tmp_path / "scope.yml"
    scope_path.write_text(
        """
networks:
  - 127.0.0.0/8
hostnames:
  - "localhost"
""".strip()
    )
    port = _free_port()
    control_settings = ControlSettings(
        bind_host="127.0.0.1",
        bind_port=port,
        data_dir=tmp_path,
        log_dir=tmp_path,
        scope_path=scope_path,
        worker_token="worker-secret",
        operator_token="op-secret",
    )
    app = create_app(control_settings)
    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning")
    server = uvicorn.Server(config)
    server_task = asyncio.create_task(server.serve())

    # wait until the server is responding
    base = f"http://127.0.0.1:{port}"
    async with httpx.AsyncClient(timeout=5) as client:
        for _ in range(50):
            try:
                r = await client.get(f"{base}/healthz")
                if r.status_code == 200:
                    break
            except Exception:
                pass
            await asyncio.sleep(0.1)
        else:
            server.should_exit = True
            await server_task
            pytest.fail("control node did not come up")

    # start the worker pointed at the control node
    worker_settings = WorkerSettings(
        control_url=f"ws://127.0.0.1:{port}/ws/worker",
        worker_token="worker-secret",
        worker_id_file=tmp_path / "worker_id",
    )
    agent = WorkerAgent(worker_settings)
    worker_task = asyncio.create_task(agent.run())

    headers = {"Authorization": "Bearer op-secret"}
    try:
        # wait for worker to register
        async with httpx.AsyncClient(timeout=5) as client:
            for _ in range(50):
                r = await client.get(f"{base}/api/workers", headers=headers)
                if r.status_code == 200 and r.json():
                    break
                await asyncio.sleep(0.2)
            else:
                pytest.fail("worker did not register")

            workers = r.json()
            assert len(workers) == 1
            assert "nmap" in workers[0]["capabilities"]

            # submit a small nmap job
            r = await client.post(
                f"{base}/api/jobs",
                headers=headers,
                json={
                    "kind": "network_scan",
                    "target": "127.0.0.1",
                    "ports": "22,80",
                    "scan_type": "connect",
                    "service_detection": False,
                    "timing": "T4",
                },
            )
            assert r.status_code == 200, r.text
            job = r.json()
            job_id = job["id"]
            assert job["scope_match"] == "network:127.0.0.1"

            # poll for completion
            for _ in range(150):
                r = await client.get(f"{base}/api/jobs/{job_id}", headers=headers)
                state = r.json()
                if state["status"] in ("succeeded", "failed"):
                    break
                await asyncio.sleep(0.5)
            else:
                pytest.fail(f"job did not finish: status={state['status']}")

            assert state["status"] == "succeeded", state.get("error")
            assert state["result"]["tool"] == "nmap"
            assert isinstance(state["result"]["hosts"], list)
            # progress lines should include the command we ran
            assert any("nmap" in line for line in state["progress"])
    finally:
        agent.stop()
        # the WS reconnect loop is hard to interrupt cleanly; cancel directly
        worker_task.cancel()
        try:
            await worker_task
        except (asyncio.CancelledError, Exception):
            pass
        server.should_exit = True
        try:
            await asyncio.wait_for(server_task, timeout=5)
        except (asyncio.TimeoutError, asyncio.CancelledError):
            pass
