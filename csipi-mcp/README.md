# csipi-mcp

A Model Context Protocol (MCP) server that runs on **csipi** (a Raspberry Pi reachable over Tailscale) and gives Claude — including the iOS app — the ability to do things the iOS sandbox forbids: pull YouTube transcripts, download media, scrape JS-rendered web pages.

Claude iOS supports remote MCP "Custom Connectors" added via Claude.ai web. The connection runs from Anthropic's cloud to your server (not from the phone), so the server has to live on the public internet over HTTPS. We solve that with **Tailscale Funnel** plus bearer-token auth on the MCP server itself.

## Architecture

```
+-------------+     HTTPS (443)      +-------------------+      tailnet      +----------------------+
| Claude iOS  | -------------------> | csipi-funny.ts.net| -----------------> | csipi-mcp on csipi   |
| / Claude.ai |  Bearer <token>      | (Tailscale Funnel)|  127.0.0.1:8000   | (Streamable HTTP MCP)|
+-------------+                      +-------------------+                    +----------------------+
                                                                                       |
                                                                       +---------------+---------------+
                                                                       |               |               |
                                                                  yt-dlp lib      Playwright       httpx
                                                                 (transcripts,   (rendered      (plain
                                                                  downloads)      scraping)      fetches)
```

- Anthropic's cloud reaches the public `*.ts.net` Funnel hostname
- Funnel terminates TLS and forwards to `127.0.0.1:8000` on csipi
- Bearer-token middleware in the MCP server rejects unauthenticated requests
- Tools shell out to `yt-dlp` / Playwright / `httpx`

## What it exposes

Tools the server registers (see `src/csipi_mcp/tools/`):

| Tool | Purpose |
|------|---------|
| `youtube_list_subtitles(url)` | List all subtitle tracks (manual + auto) for a YouTube video |
| `youtube_transcript(url, lang?)` | Return plain-text transcript, preferring manual subs, falling back to auto |
| `download_media(url, audio_only?, format?)` | Download a video/audio to csipi's disk via `yt-dlp`, return path + metadata |
| `list_downloads()` | List files currently in the download dir |
| `fetch_url(url, timeout?)` | Plain HTTPS GET, returns response text + headers |
| `fetch_url_rendered(url, wait_for?, timeout?)` | Playwright-rendered fetch for JS-heavy / paywalled / SPA pages |

## Why these choices

- **Python + FastMCP** — yt-dlp is a Python library (can import directly, no subprocess), Playwright has solid Python bindings, FastMCP is the most ergonomic MCP framework and has first-class Streamable HTTP support.
- **Streamable HTTP transport** — SSE was deprecated in the March 2025 MCP spec. Streamable HTTP is now required for Claude.ai's Connector Directory and is what every modern client expects.
- **Bearer token (static) for auth** — simplest thing that works for a single-user Pi. The "right" answer for multi-user is OAuth with Dynamic Client Registration (FastMCP supports it), but it's overkill here. See `docs/DESIGN.md` for the trade-off.
- **Tailscale Funnel over Cloudflare Tunnel** — you already have Tailscale, no extra accounts. Tailscale specifically warns against using Funnel for "normal MCP operation" because Funnel makes the endpoint public — that warning is about exposure, which we handle with bearer auth. If you ever want stricter, switch to Cloudflare Tunnel with Access policies (one-line change to the deploy script).

## Quick start

See `docs/SETUP.md` for the full walkthrough. TL;DR:

```bash
# On csipi (Raspberry Pi OS Bookworm, 64-bit, Pi 4/5)
git clone <this repo> ~/csipi-mcp && cd ~/csipi-mcp
cp .env.example .env
python -c 'import secrets; print(secrets.token_urlsafe(32))' >> .env  # paste into CSIPI_MCP_TOKEN=
./scripts/install.sh                                                   # installs uv, deps, playwright browser
sudo cp deploy/*.service /etc/systemd/system/
sudo systemctl enable --now csipi-mcp.service csipi-mcp-funnel.service

# Discover the public URL
tailscale funnel status
# -> e.g. https://csipi.tail-scale.ts.net/

# On Claude.ai (web) — settings → connectors → add custom connector
# Name: csipi
# URL:  https://csipi.<your-tailnet>.ts.net/mcp
# Auth: paste the CSIPI_MCP_TOKEN as the bearer token (see SETUP.md for current UI)
```

## Security notes

- The bearer token is the **only** thing between the public internet and your Pi. Generate a real one (`secrets.token_urlsafe(32)`), never commit it.
- `download_media` writes to `~/csipi-mcp-downloads/` by default — keep that on a partition you don't mind filling up.
- `fetch_url_rendered` runs Chromium; treat the URLs you pass it like you would clicking a link in an incognito browser. The MCP server doesn't share cookies between requests.
- `yt-dlp` may be asked to pull from sites that geo-block your Pi's exit IP; that's a feature not a bug.

## Layout

```
csipi-mcp/
├── pyproject.toml            # uv-managed Python project
├── .env.example              # env template (CSIPI_MCP_TOKEN, etc.)
├── src/csipi_mcp/
│   ├── server.py             # FastMCP app + bearer middleware
│   ├── config.py             # env loading
│   └── tools/                # one module per tool family
├── deploy/
│   ├── csipi-mcp.service     # systemd unit for the MCP server
│   └── csipi-mcp-funnel.service # systemd unit for `tailscale funnel`
├── scripts/install.sh        # one-shot Pi bootstrap
└── docs/
    ├── DESIGN.md             # architecture decisions, alternatives considered
    └── SETUP.md              # step-by-step Pi setup + Claude.ai config
```

## Status

Scaffold only. The server runs and the tools are implemented, but **end-to-end with Claude iOS hasn't been verified** — that requires hardware (you, on csipi). The Claude.ai connector UI's exact auth-config shape changes; `docs/SETUP.md` has the current best-guess and the fallback (OAuth via FastMCP) if static bearer doesn't fit the UI.
