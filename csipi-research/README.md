# csipi-research

Distributed authorized-security-research lab.

- **Control node** (`csipi`, a Raspberry Pi): job queue, web UI, MCP server, scope enforcement.
- **Worker node(s)** (laptop, additional laptops later): heavy compute — runs Ollama, binwalk, radare2, nuclei, etc.
- **Transport**: Tailscale-only. Workers dial the control node over the tailnet; no public exposure.

```
                ┌────────────────────────┐
   you ──HTTP──▶│  csipi  (control)      │◀── Claude Code (MCP)
                │  - FastAPI + HTMX UI   │
                │  - SQLite job store    │
                │  - Scope enforcement   │
                │  - WS server (workers) │
                └──────────┬─────────────┘
                           │ Tailscale (WSS)
              ┌────────────┴────────────┐
              ▼                         ▼
        ┌──────────┐              ┌──────────┐
        │ laptop-1 │              │ laptop-N │
        │ Ollama   │     ...      │ Ollama   │
        │ tools    │              │ tools    │
        └──────────┘              └──────────┘
```

## What this is for

Running authorized vulnerability research against **networks and devices you own**.
Scope is declared up front in `config/scope.yml`; every job's target is checked
against that scope before dispatch, and refused otherwise. Audit log records every
job, target, operator, and result.

## What this is not

- Not for testing third-party systems without written permission.
- Not for production pentesting (no engagement tracking, reporting templates).
- Not a vulnerability scanner in itself — it's an orchestrator that drives
  existing tools (nmap, nuclei, binwalk, etc.) and an LLM that reasons about
  their output.

## Quick start

See `docs/INSTALL.md` for full setup. Short version:

```bash
# On csipi (Pi):
./scripts/install-control.sh

# On laptop (worker):
./scripts/install-worker.sh
# then set CSIPI_CONTROL_URL and CSIPI_WORKER_TOKEN in /etc/csipi/worker.env
```

## Authorization

Before running anything, fill in `config/scope.yml` with the targets you're
authorized to test (your own subnets, services, devices). Jobs targeting
anything outside that scope are refused at submission time. See
`docs/AUTHORIZATION.md`.
