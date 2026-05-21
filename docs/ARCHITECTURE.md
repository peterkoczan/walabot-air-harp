# Architecture

## Roles

**Control node (csipi)** is the single source of truth: job queue (SQLite),
scope config, web UI, MCP endpoint, audit log. Always-on. No heavy compute —
suitable for a Pi.

**Worker node(s)** are short-lived clients: laptops on the tailnet running
Ollama and any subset of `nmap`, `nuclei`, `binwalk`, etc. They dial the
control node, advertise their capabilities, and execute assigned jobs.

## Flow

1. Operator (human via web UI, curl, or Claude via MCP) POSTs a job spec to
   `/api/jobs`.
2. Control validates the spec, runs `shared.scope.enforce(spec, scope)`. If
   anything fails scope, the job is rejected with `403` and logged to
   `audit_log` as `refused_out_of_scope`.
3. If accepted, job is written to `jobs` table with `status=queued` and the
   orchestrator wakes up.
4. Orchestrator picks the oldest queued job whose `kind` can be served by some
   idle worker's capability set, marks it `dispatched`, and sends a
   `{"type":"assign","job":…}` frame on that worker's WS.
5. Worker executes, streaming `{"type":"progress","line":…}` as the tool runs,
   then `{"type":"complete","status":"succeeded","result":…}`.
6. Control persists the result and audits `complete`.

## Why workers dial out (not in)

- Workers can be on sleep/Wi-Fi/coffee-shop transitions; they reconnect with
  exponential backoff. Control has a stable tailnet address.
- Easy to add more workers — they just connect.
- Control only opens one port; no need to expose anything on the laptops.

## Capabilities & job routing

Each `JobKind` maps to one or more required `Capability` values:

| JobKind             | Required capability |
|---------------------|---------------------|
| `network_scan`      | `nmap`              |
| `web_vuln`          | `nuclei`            |
| `wifi_scan`         | `wifi_passive` (explicit opt-in) |
| `firmware_analysis` | `binwalk`           |
| `llm_analyze`       | `ollama`            |

The orchestrator skips a queued job if no online worker has the matching
capability. The Pi itself does **not** run a worker by default — it can if you
want it to handle lightweight nmap scans without consuming laptop battery
(install the worker on the Pi too with the same install script). Put heavier
tools (nuclei, binwalk, radare2, ollama) on the laptop.

## Storage

- `data/csipi.sqlite3` — jobs + audit log. SQLite is plenty for solo use; if
  you ever scale to multiple operators just add `WAL` journal mode (already
  the default with aiosqlite).
- `data/firmware/<hash>/<name>` — cached downloaded firmware images.
- `logs/` — control logs (when running via systemd, journald gets them too).

## Adding a new tool

1. Add a `Capability` enum value in `shared/schemas.py`.
2. Add a new spec class (`MyToolSpec`) and a member to the `JobKind` enum.
3. Add a `check_my_tool(spec, scope)` in `shared/scope.py` and wire it into
   `enforce()`.
4. Add an autodetect entry in `worker/capabilities.py`.
5. Write a handler in `worker/tools/mytool.py`.
6. Add a `JobKind → handler` branch in `worker/agent.py:_run_job`.
7. Add a `submit_my_tool` MCP tool in `mcp_server/server.py`.
8. Add scope tests.
