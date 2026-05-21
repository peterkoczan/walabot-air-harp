# Security notes

## Transport

The control node speaks plain HTTP/WS by default. **Do not expose it to the
public internet.** Two recommended deployment options:

### Option A: Tailscale-only (simplest)

- Bind the control node to the tailnet interface only:
  - In `/etc/csipi/control.env`, set `CSIPI_BIND_HOST=100.x.x.x` (the Pi's
    tailnet IPv4) — or leave `0.0.0.0` and use a tailscale ACL to restrict
    port 8787 to your own devices.
- Workers dial `ws://<pi-tailnet-host>:8787/ws/worker`.
- No TLS needed: the tailnet provides authenticated encryption.

Example ACL fragment (Tailscale admin → Access Controls):

```jsonc
{
  "acls": [
    { "action": "accept", "src": ["autogroup:self"], "dst": ["<pi>:8787"] }
  ]
}
```

### Option B: Tailscale + TLS

If you must expose it beyond the tailnet (don't), put `caddy` or `nginx` in
front with a tailscale-issued certificate (`tailscale cert`). Switch worker
URL to `wss://…`.

## Tokens

- `CSIPI_WORKER_TOKEN`: shared secret presented by workers. Long random hex,
  rotate occasionally. Keep out of repo.
- `CSIPI_OPERATOR_TOKEN`: bearer token for submitting jobs and reading state.
  Same rules.

Both are generated fresh by `install-control.sh`. They live in
`/etc/csipi/control.env` (mode 0600).

## Scope is the safety net

Even with stolen tokens, an attacker can only submit jobs whose targets
already appear in `config/scope.local.yml`. Keep that file conservative.

## Worker privileges

The worker runs as your user (not root) by default. Some tools want more:

| Tool       | Needs root? | Notes |
|------------|-------------|-------|
| `nmap -sT` | no          | default                          |
| `nmap -sS/-sU` | yes     | SYN/UDP scans; consider sudo + nmap setuid |
| `nuclei`   | no          |                                  |
| `binwalk`  | no          | extraction may want fakeroot     |
| `radare2`  | no          |                                  |
| Wi-Fi monitor mode | yes | airodump-ng, kismet — opt in via `CSIPI_ENABLE_WIFI_PASSIVE=true` only after configuring monitor-mode interface |

For Wi-Fi specifically: the included `wifi_scan` handler is a stub on purpose.
Configure your monitor-mode interface and a capture tool (kismet, airmon-ng,
airodump-ng) before enabling that capability.

## Audit

`audit_log` records every submit / dispatch / complete / refused event with
operator and job_id. Treat the SQLite DB as evidence of what you tested.

## LLM-as-attacker risk

The local LLM is fed tool outputs (nmap XML, nuclei findings, firmware
strings). If you point it at adversarial inputs, prompt injection can steer
the model's interpretation. Mitigations baked in:

- The LLM has no direct ability to submit new jobs — it just generates text.
- MCP tools are only callable from your Claude Code session, not from
  text the model produces during analysis.
- Use the LLM analysis as a hypothesis generator, not as authoritative
  conclusions.
