from __future__ import annotations

import asyncio
import logging
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Annotated

from fastapi import Depends, FastAPI, Header, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates

from shared.schemas import (
    Capability,
    JobAssignment,
    JobComplete,
    JobKind,
    JobProgress,
    JobRecord,
    JobStatus,
    WorkerHello,
    WorkerHeartbeat,
)
from shared.scope import ScopeConfig, ScopeError, enforce, parse_spec

from .db import DB
from .orchestrator import Orchestrator
from .settings import ControlSettings
from .workers import WorkerRegistry, WorkerSession

log = logging.getLogger(__name__)


def _load_scope_or_die(path: Path) -> ScopeConfig:
    if not path.exists():
        raise SystemExit(
            f"scope file {path} is missing. Copy config/scope.example.yml to "
            f"{path} and fill in your authorized targets before starting."
        )
    return ScopeConfig.load(path)


@asynccontextmanager
async def lifespan(app: FastAPI):
    settings: ControlSettings = app.state.settings
    settings.data_dir.mkdir(parents=True, exist_ok=True)
    settings.log_dir.mkdir(parents=True, exist_ok=True)

    db = DB(settings.resolved_db_path())
    await db.init()
    registry = WorkerRegistry()
    orch = Orchestrator(db, registry)

    app.state.db = db
    app.state.registry = registry
    app.state.orchestrator = orch
    app.state.scope = _load_scope_or_die(settings.scope_path)

    orch.start()
    try:
        yield
    finally:
        await orch.stop()


def create_app(settings: ControlSettings | None = None) -> FastAPI:
    settings = settings or ControlSettings()
    app = FastAPI(title="csipi-research control", lifespan=lifespan, version="0.1.0")
    app.state.settings = settings

    here = Path(__file__).parent
    templates = Jinja2Templates(directory=str(here / "web" / "templates"))
    app.mount("/static", StaticFiles(directory=str(here / "web" / "static")), name="static")
    app.state.templates = templates

    _register_routes(app)
    return app


# ----- auth dependencies ----------------------------------------------------

async def require_operator(
    request: Request,
    authorization: Annotated[str | None, Header()] = None,
) -> str:
    settings: ControlSettings = request.app.state.settings
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="missing bearer token")
    token = authorization.split(" ", 1)[1].strip()
    if token != settings.operator_token:
        raise HTTPException(status_code=403, detail="invalid operator token")
    # operator identity: just use a fingerprint of the token (or extend with header)
    return "operator"


# ----- routes ---------------------------------------------------------------

def _register_routes(app: FastAPI) -> None:

    @app.get("/healthz")
    async def healthz():
        return {"ok": True}

    @app.get("/api/scope")
    async def get_scope(_: str = Depends(require_operator)):
        scope: ScopeConfig = app.state.scope
        return scope.model_dump()

    @app.post("/api/scope/reload")
    async def reload_scope(_: str = Depends(require_operator)):
        settings: ControlSettings = app.state.settings
        app.state.scope = _load_scope_or_die(settings.scope_path)
        await app.state.db.audit("scope_reload", operator="operator")
        return {"ok": True, "scope": app.state.scope.model_dump()}

    @app.post("/api/jobs")
    async def submit_job(payload: dict, operator: str = Depends(require_operator)):
        try:
            spec = parse_spec(payload)
        except Exception as exc:
            raise HTTPException(status_code=422, detail=f"invalid spec: {exc}")

        try:
            scope_tag = enforce(spec, app.state.scope)
        except ScopeError as exc:
            await app.state.db.audit(
                "refused_out_of_scope", operator=operator,
                detail={"kind": payload.get("kind"), "reason": str(exc), "spec": payload},
            )
            raise HTTPException(status_code=403, detail=f"out of scope: {exc}")

        job = JobRecord(
            kind=JobKind(payload["kind"]),
            spec=spec.model_dump(mode="json"),
            scope_match=scope_tag,
            operator=operator,
        )
        await app.state.db.insert_job(job)
        await app.state.db.audit(
            "submit", job_id=job.id, operator=operator,
            detail={"kind": job.kind.value, "scope_match": scope_tag},
        )
        await app.state.orchestrator.kick()
        return job.model_dump(mode="json")

    @app.get("/api/jobs")
    async def list_jobs(limit: int = 100, status: str | None = None,
                        _: str = Depends(require_operator)):
        jobs = await app.state.db.list_jobs(limit=limit, status=status)
        return [j.model_dump(mode="json") for j in jobs]

    @app.get("/api/jobs/{job_id}")
    async def get_job(job_id: str, _: str = Depends(require_operator)):
        job = await app.state.db.get_job(job_id)
        if job is None:
            raise HTTPException(status_code=404, detail="job not found")
        return job.model_dump(mode="json")

    @app.post("/api/jobs/{job_id}/cancel")
    async def cancel_job(job_id: str, operator: str = Depends(require_operator)):
        job = await app.state.db.get_job(job_id)
        if job is None:
            raise HTTPException(status_code=404, detail="job not found")
        if job.status in (JobStatus.SUCCEEDED, JobStatus.FAILED, JobStatus.CANCELLED):
            return job.model_dump(mode="json")
        await app.state.db.update_job(job_id, status=JobStatus.CANCELLED.value)
        await app.state.db.audit("cancel", job_id=job_id, operator=operator)
        return (await app.state.db.get_job(job_id)).model_dump(mode="json")

    @app.get("/api/workers")
    async def list_workers(_: str = Depends(require_operator)):
        registry: WorkerRegistry = app.state.registry
        return [
            {
                "worker_id": w.worker_id,
                "hostname": w.hostname,
                "tailscale_ip": w.tailscale_ip,
                "capabilities": sorted(c.value for c in w.capabilities),
                "ollama_models": w.ollama_models,
                "connected_at": w.connected_at.isoformat(),
                "last_seen": w.last_seen.isoformat(),
                "busy_job_id": w.busy_job_id,
                "cpu_percent": w.cpu_percent,
                "mem_percent": w.mem_percent,
            }
            for w in registry.list()
        ]

    # ---- worker websocket ----

    @app.websocket("/ws/worker")
    async def worker_ws(ws: WebSocket):
        settings: ControlSettings = app.state.settings
        token = ws.headers.get("authorization", "")
        if not token.startswith("Bearer ") or token.split(" ", 1)[1] != settings.worker_token:
            await ws.close(code=4401)
            return
        await ws.accept()
        session: WorkerSession | None = None
        registry: WorkerRegistry = app.state.registry
        db: DB = app.state.db
        try:
            hello_raw = await ws.receive_json()
            if hello_raw.get("type") != "hello":
                await ws.close(code=4400)
                return
            hello = WorkerHello.model_validate(hello_raw)
            session = WorkerSession(
                worker_id=hello.worker_id,
                hostname=hello.hostname,
                tailscale_ip=hello.tailscale_ip,
                capabilities=set(hello.capabilities),
                ollama_models=hello.ollama_models,
                ws=ws,
            )
            await registry.register(session)
            await db.audit(
                "worker_connect",
                detail={
                    "worker_id": session.worker_id,
                    "hostname": session.hostname,
                    "capabilities": sorted(c.value for c in session.capabilities),
                },
            )

            while True:
                msg = await ws.receive_json()
                t = msg.get("type")
                session.last_seen = datetime.now(timezone.utc)
                if t == "heartbeat":
                    hb = WorkerHeartbeat.model_validate(msg)
                    session.cpu_percent = hb.cpu_percent
                    session.mem_percent = hb.mem_percent
                elif t == "progress":
                    pr = JobProgress.model_validate(msg)
                    await db.append_progress(pr.job_id, pr.line)
                    if (job := await db.get_job(pr.job_id)) and job.status == JobStatus.DISPATCHED:
                        await db.update_job(pr.job_id, status=JobStatus.RUNNING.value)
                elif t == "complete":
                    done = JobComplete.model_validate(msg)
                    await db.update_job(
                        done.job_id,
                        status=done.status.value,
                        finished_at=datetime.now(timezone.utc).isoformat(),
                        result=done.result,
                        error=done.error,
                    )
                    await db.audit(
                        "complete", job_id=done.job_id,
                        detail={"status": done.status.value, "worker_id": session.worker_id},
                    )
                    if session.busy_job_id == done.job_id:
                        session.busy_job_id = None
                    await app.state.orchestrator.kick()
                else:
                    log.warning("unknown worker message type=%s", t)

        except WebSocketDisconnect:
            pass
        except Exception:
            log.exception("worker ws crashed")
        finally:
            if session is not None:
                await registry.remove(session.worker_id)
                if session.busy_job_id:
                    # requeue
                    await db.update_job(
                        session.busy_job_id,
                        status=JobStatus.QUEUED.value,
                        worker_id=None,
                        dispatched_at=None,
                    )
                    await db.audit(
                        "requeue_on_disconnect", job_id=session.busy_job_id,
                        detail={"worker_id": session.worker_id},
                    )
                await db.audit(
                    "worker_disconnect", detail={"worker_id": session.worker_id},
                )

    # ---- HTMX dashboard ----

    @app.get("/", response_class=HTMLResponse)
    async def index(request: Request):
        return app.state.templates.TemplateResponse(
            request, "index.html",
            {"scope": app.state.scope.model_dump()},
        )

    @app.get("/ui/jobs", response_class=HTMLResponse)
    async def ui_jobs(request: Request):
        # public read-only fragment for the dashboard; token is checked on JSON APIs.
        # In production lock this behind operator auth too — left open so the UI
        # works without storing the token client-side.
        jobs = await app.state.db.list_jobs(limit=50)
        return app.state.templates.TemplateResponse(
            request, "jobs_fragment.html", {"jobs": jobs}
        )

    @app.get("/ui/workers", response_class=HTMLResponse)
    async def ui_workers(request: Request):
        return app.state.templates.TemplateResponse(
            request, "workers_fragment.html", {"workers": app.state.registry.list()}
        )
