from __future__ import annotations

import json
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path

import aiosqlite

from shared.schemas import JobKind, JobRecord, JobStatus

SCHEMA = """
CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    spec TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    dispatched_at TEXT,
    finished_at TEXT,
    worker_id TEXT,
    operator TEXT NOT NULL,
    scope_match TEXT,
    error TEXT,
    result TEXT,
    progress TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS jobs_status_idx ON jobs(status);
CREATE INDEX IF NOT EXISTS jobs_created_at_idx ON jobs(created_at);

CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    event TEXT NOT NULL,
    job_id TEXT,
    operator TEXT,
    detail TEXT
);
CREATE INDEX IF NOT EXISTS audit_ts_idx ON audit_log(ts);
"""


class DB:
    def __init__(self, path: Path):
        self.path = path
        self.path.parent.mkdir(parents=True, exist_ok=True)

    async def init(self) -> None:
        async with aiosqlite.connect(self.path) as conn:
            await conn.executescript(SCHEMA)
            await conn.commit()

    @asynccontextmanager
    async def _connect(self):
        async with aiosqlite.connect(self.path) as conn:
            conn.row_factory = aiosqlite.Row
            yield conn

    async def insert_job(self, job: JobRecord) -> None:
        async with self._connect() as conn:
            await conn.execute(
                """
                INSERT INTO jobs (id, kind, spec, status, created_at, operator, scope_match,
                                  progress)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    job.id,
                    job.kind.value,
                    json.dumps(job.spec),
                    job.status.value,
                    job.created_at.isoformat(),
                    job.operator,
                    job.scope_match,
                    json.dumps(job.progress),
                ),
            )
            await conn.commit()

    async def update_job(self, job_id: str, **fields) -> None:
        if not fields:
            return
        cols, vals = [], []
        for k, v in fields.items():
            if k in ("spec", "result", "progress") and v is not None and not isinstance(v, str):
                v = json.dumps(v)
            if isinstance(v, datetime):
                v = v.isoformat()
            if isinstance(v, (JobStatus, JobKind)):
                v = v.value
            cols.append(f"{k} = ?")
            vals.append(v)
        vals.append(job_id)
        async with self._connect() as conn:
            await conn.execute(f"UPDATE jobs SET {', '.join(cols)} WHERE id = ?", vals)
            await conn.commit()

    async def append_progress(self, job_id: str, line: str) -> None:
        async with self._connect() as conn:
            row = await (await conn.execute(
                "SELECT progress FROM jobs WHERE id = ?", (job_id,)
            )).fetchone()
            if row is None:
                return
            prog = json.loads(row["progress"])
            prog.append(line)
            # cap progress buffer
            if len(prog) > 2000:
                prog = prog[-2000:]
            await conn.execute(
                "UPDATE jobs SET progress = ? WHERE id = ?",
                (json.dumps(prog), job_id),
            )
            await conn.commit()

    async def get_job(self, job_id: str) -> JobRecord | None:
        async with self._connect() as conn:
            row = await (await conn.execute(
                "SELECT * FROM jobs WHERE id = ?", (job_id,)
            )).fetchone()
        if row is None:
            return None
        return _row_to_job(row)

    async def list_jobs(self, limit: int = 100, status: str | None = None) -> list[JobRecord]:
        async with self._connect() as conn:
            if status:
                cur = await conn.execute(
                    "SELECT * FROM jobs WHERE status = ? ORDER BY created_at DESC LIMIT ?",
                    (status, limit),
                )
            else:
                cur = await conn.execute(
                    "SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?", (limit,)
                )
            rows = await cur.fetchall()
        return [_row_to_job(r) for r in rows]

    async def next_queued_for_capabilities(
        self, capabilities: set[str]
    ) -> JobRecord | None:
        """Return the oldest queued job whose kind is servable by these capabilities."""
        kind_map = {
            "network_scan": {"nmap"},
            "web_vuln": {"nuclei"},
            "wifi_scan": {"wifi_passive"},
            "firmware_analysis": {"binwalk"},
            "llm_analyze": {"ollama"},
        }
        servable = [k for k, needs in kind_map.items() if needs & capabilities]
        if not servable:
            return None
        placeholders = ",".join("?" * len(servable))
        async with self._connect() as conn:
            cur = await conn.execute(
                f"""
                SELECT * FROM jobs
                WHERE status = 'queued' AND kind IN ({placeholders})
                ORDER BY created_at ASC
                LIMIT 1
                """,
                servable,
            )
            row = await cur.fetchone()
        return _row_to_job(row) if row else None

    async def audit(
        self, event: str, *, job_id: str | None = None, operator: str | None = None,
        detail: dict | str | None = None,
    ) -> None:
        async with self._connect() as conn:
            await conn.execute(
                "INSERT INTO audit_log (ts, event, job_id, operator, detail) VALUES (?, ?, ?, ?, ?)",
                (
                    datetime.utcnow().isoformat(),
                    event,
                    job_id,
                    operator,
                    json.dumps(detail) if isinstance(detail, dict) else detail,
                ),
            )
            await conn.commit()


def _row_to_job(row) -> JobRecord:
    def _dt(v):
        return datetime.fromisoformat(v) if v else None
    return JobRecord(
        id=row["id"],
        kind=JobKind(row["kind"]),
        spec=json.loads(row["spec"]),
        status=JobStatus(row["status"]),
        created_at=_dt(row["created_at"]),
        dispatched_at=_dt(row["dispatched_at"]),
        finished_at=_dt(row["finished_at"]),
        worker_id=row["worker_id"],
        operator=row["operator"],
        scope_match=row["scope_match"],
        error=row["error"],
        result=json.loads(row["result"]) if row["result"] else None,
        progress=json.loads(row["progress"] or "[]"),
    )
