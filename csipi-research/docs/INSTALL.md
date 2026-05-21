# Install

## Prerequisites

- Tailscale account, both nodes logged in.
- ACL on the tailnet that restricts the control port (default `8787`) to your devices only. (See `docs/SECURITY.md`.)
- Python 3.11+.
- On the **control node** (Pi): `nmap`.
- On the **worker node** (laptop): some subset of `nmap`, `nuclei`, `binwalk`,
  `radare2`, `strings`. Whichever are present are auto-advertised.
- On the worker: [Ollama](https://ollama.com/) running locally with at least one
  model pulled (e.g. `ollama pull llama3.1`).

## 1. Control node (csipi / Raspberry Pi)

```bash
git clone <your-private-repo> ~/csipi-research
cd ~/csipi-research
sudo ./scripts/install-control.sh
```

This will:
- install `nmap`, create a `csipi` system user, lay out `/opt/csipi-research`,
- create `/etc/csipi/control.env` with **freshly generated** worker + operator tokens,
- copy `config/scope.example.yml` to `/etc/csipi/scope.local.yml`,
- install `csipi-control.service` (disabled until you finish config).

**Now edit:**

```bash
sudo nano /etc/csipi/scope.local.yml          # list your authorized targets
sudo cat /etc/csipi/control.env               # note both tokens — you'll need them
sudo systemctl start csipi-control
sudo systemctl status csipi-control
```

Open `http://<pi-tailscale-host>:8787/` from another tailnet device to see the dashboard.

## 2. Worker node (laptop)

```bash
git clone <your-private-repo> ~/csipi-research
cd ~/csipi-research
./scripts/install-worker.sh
```

This is unprivileged (your `$HOME/.local/share/csipi-research`). Then:

```bash
nano ~/.config/csipi/worker.env
# set CSIPI_CONTROL_URL=ws://<pi-tailscale-host>:8787/ws/worker
# set CSIPI_WORKER_TOKEN=<value from /etc/csipi/control.env on the Pi>
```

On Linux:
```bash
systemctl --user enable --now csipi-worker
journalctl --user -fu csipi-worker
```

On macOS, run in a terminal (or create a LaunchAgent):
```bash
~/.local/share/csipi-research/.venv/bin/csipi-worker
```

Confirm it shows up at `http://<pi>:8787/` under **Workers**.

## 3. Submit a job (manual)

```bash
TOKEN=<operator-token>
curl -s -X POST http://csipi:8787/api/jobs \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "kind": "network_scan",
    "target": "192.168.1.0/24",
    "ports": "top100"
  }' | jq
```

Out-of-scope target → `403` with `{"detail":"out of scope: ..."}`.

## 4. Submit a job (Claude Code via MCP)

On any machine on the tailnet (typically your laptop), install the MCP server:

```bash
~/.local/share/csipi-research/.venv/bin/csipi-mcp  # smoke test (stdio)
```

Add to your Claude Code MCP config (`~/.config/claude/mcp.json` or via `claude mcp add`):

```jsonc
{
  "mcpServers": {
    "csipi": {
      "command": "/home/<you>/.local/share/csipi-research/.venv/bin/csipi-mcp",
      "env": {
        "CSIPI_CONTROL_HTTP_URL": "http://csipi:8787",
        "CSIPI_OPERATOR_TOKEN": "<paste operator token>"
      }
    }
  }
}
```

Restart Claude Code. You'll have `get_scope`, `list_workers`, `submit_network_scan`,
`submit_web_vuln`, `submit_firmware_analysis`, `submit_llm_analyze`, `list_jobs`,
`get_job`, `cancel_job` available.

## Adding a second worker laptop later

Repeat step 2 on the new laptop, set `CSIPI_WORKER_ID` to something distinct
(or let it auto-generate). It will register itself; the orchestrator round-robins
queued jobs across idle workers that have the matching capability.
