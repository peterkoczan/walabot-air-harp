from __future__ import annotations

import json
import tempfile
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from control.app import create_app
from control.settings import ControlSettings


@pytest.fixture
def client(tmp_path: Path):
    scope_path = tmp_path / "scope.yml"
    scope_path.write_text(
        """
networks:
  - 192.168.1.0/24
hostnames:
  - "*.lan"
web_origins:
  - "https://router.lan"
wifi_ssids:
  - "MyHomeWifi"
firmware_sources:
  - "/tmp/firmware/*"
""".strip()
    )
    settings = ControlSettings(
        data_dir=tmp_path,
        log_dir=tmp_path,
        scope_path=scope_path,
        worker_token="worker-secret",
        operator_token="op-secret",
    )
    app = create_app(settings)
    with TestClient(app) as c:
        yield c


def _auth():
    return {"Authorization": "Bearer op-secret"}


def test_healthz(client):
    assert client.get("/healthz").json() == {"ok": True}


def test_scope_requires_auth(client):
    assert client.get("/api/scope").status_code == 401


def test_scope_returns(client):
    r = client.get("/api/scope", headers=_auth())
    assert r.status_code == 200
    assert "192.168.1.0/24" in r.json()["networks"]


def test_submit_in_scope_succeeds(client):
    r = client.post(
        "/api/jobs", headers=_auth(),
        json={"kind": "network_scan", "target": "192.168.1.5", "ports": "top100"},
    )
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["status"] == "queued"
    assert body["scope_match"] == "network:192.168.1.5"
    assert body["kind"] == "network_scan"


def test_submit_out_of_scope_refused(client):
    r = client.post(
        "/api/jobs", headers=_auth(),
        json={"kind": "network_scan", "target": "8.8.8.8"},
    )
    assert r.status_code == 403
    assert "out of scope" in r.json()["detail"]


def test_submit_invalid_spec_refused(client):
    r = client.post(
        "/api/jobs", headers=_auth(),
        json={"kind": "network_scan"},  # missing target
    )
    assert r.status_code == 422


def test_listed_after_submit(client):
    r = client.post(
        "/api/jobs", headers=_auth(),
        json={"kind": "web_vuln", "target": "https://router.lan/login"},
    )
    assert r.status_code == 200
    job_id = r.json()["id"]
    listed = client.get("/api/jobs", headers=_auth()).json()
    assert any(j["id"] == job_id for j in listed)
    fetched = client.get(f"/api/jobs/{job_id}", headers=_auth()).json()
    assert fetched["id"] == job_id
    assert fetched["scope_match"] == "web_origin:https://router.lan"
