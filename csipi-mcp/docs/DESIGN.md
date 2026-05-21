# Design notes

Research and decisions captured here. The README has the user-facing summary; this is the "why".

## The Claude iOS sandbox problem

Claude iOS (and desktop, and Claude.ai web) doesn't fetch tool URLs from the device — it does it from Anthropic's cloud, then streams the result back. That's documented behavior for every Claude client:

> "When you add a custom connector, Claude connects to your remote MCP server from Anthropic's cloud infrastructure, rather than from your local device, which is true across every Claude client, including claude.ai, Claude Desktop, Cowork, and the mobile apps."
> — [Claude Help Center, *Get started with custom connectors using remote MCP*](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)

That kills the obvious idea of pointing Claude at `http://csipi:8000` over Tailscale. The phone never makes the connection; Anthropic does, from the public internet, and they have no Tailscale node.

## Transport: Streamable HTTP, not SSE

The MCP spec deprecated HTTP+SSE in March 2025 in favor of Streamable HTTP. Claude.ai's Connector Directory now **requires** Streamable HTTP for new submissions. We use FastMCP's `.http_app()`, which serves the modern transport by default. SSE-only servers won't load in Claude.ai today.

Streamable HTTP also lets you run statelessly on serverless platforms — irrelevant for us (we have persistent state on the Pi), but useful background if you ever decide to lift this to Cloudflare Workers.

References:
- [MCP spec, Streamable HTTP transport](https://modelcontextprotocol.io/docs/develop/connect-remote-servers)
- [SSE → Streamable HTTP migration guide](https://sunpeak.ai/blogs/claude-connector-sse-to-streamable-http/)

## Exposure: Tailscale Funnel + bearer auth

Funnel exposes a localhost service on a `*.ts.net` HTTPS URL, with Tailscale-issued certs, on one of three allowed public ports (443, 8443, 10000). Two things to know:

1. **Tailscale explicitly recommends against using Funnel for MCP**:
   > "Do not use Funnel for normal MCP operation. Funnel makes the endpoint publicly reachable and should be reviewed separately."
   > — [Tailscale MCP server proxying docs](https://tailscale.com/docs/aperture/mcp-server)

   The concern is public reachability. We accept it because we enforce a strong bearer token in the MCP server itself — the network exposure is real but every request still has to present the token.

2. **Alternative considered: Tailscale's Aperture MCP proxy.** Aperture is Tailscale's MCP proxy that handles tailnet-auth for you, but the MCP client itself must speak Tailscale auth — Claude.ai doesn't, so Aperture doesn't help us.

If you ever want strictly stronger isolation, the drop-in replacement is **Cloudflare Tunnel + Cloudflare Access**. Same shape (localhost → public HTTPS), but Access can require an Anthropic-friendly identity header or service token. Swap `csipi-mcp-funnel.service` for `cloudflared.service` and you're done.

## Auth: static bearer token

Three options were on the table:

| Approach | Pro | Con |
|---|---|---|
| **OAuth with Dynamic Client Registration** (the "right" way) | What Claude.ai connectors expect; clean revoke; per-client identities. | Significant code; need an OAuth server (FastMCP can do it, but adds JWT keypairs, discovery endpoints, refresh handling). Overkill for one user. |
| **Static bearer token** (chosen) | Tiny middleware; easy to rotate (edit `.env`, restart). | Need to manually paste the token into Claude.ai connector setup — exact UI varies by plan and may need a custom-header config. |
| **Path-based shared secret** (`/mcp/<random>`) | Works with literally any HTTP client without auth headers. | Token leaks into logs, browser history, referrers. Not great. |

Static bearer is the right MVP. Migration path to OAuth is a single-file change in `server.py` swapping the middleware for FastMCP's `BearerAuthProvider` with an `RSAKeyPair`.

If the Claude.ai connector UI you see doesn't accept an `Authorization` header for unauthenticated-connector setup, fall back to OAuth — see the [FastMCP OAuth guide](https://gelembjuk.com/blog/post/authentication-remote-mcp-server-python/).

## Language: Python over Node

Both have decent MCP SDKs; Python wins on tool-library ergonomics:

- `yt-dlp` is a Python library — import it directly, no subprocess (faster, better error surface, can stream progress as MCP notifications later).
- `playwright` Python is on par with the Node client and runs fine on ARM64 Bookworm.
- The Pi already has Python; no Node install required.

The well-known `kevinwatt/yt-dlp-mcp` reference implementation is Node, and it shells out to `yt-dlp`. We avoid that hop.

## Why these specific tools

YouTube transcripts are the one the user named, but the iOS-sandbox problem is broader: any "go fetch this URL and tell me about it" task is blocked when the page needs JS, has paywalls, or is gated by something Claude's web-fetch tooling can't navigate. So we expose:

- `youtube_transcript` + `youtube_list_subtitles` — direct ask.
- `download_media` + `list_downloads` — yt-dlp does a lot more than YouTube; this is a generic "save it to my Pi" sink for podcasts, talks, recordings.
- `fetch_url` — plain `httpx` with a real UA. Often enough.
- `fetch_url_rendered` — Playwright headless Chromium for the SPAs.

Conspicuously absent: search, summarization, anything Claude already does well in the cloud. The Pi's job is to be the appendage that reaches places Claude can't.

## Things not done

- **OAuth flow.** Documented as the migration path; not built. Wait until you confirm the static-bearer flow with Claude.ai connector UI.
- **Whisper fallback for videos without subtitles.** A Pi can technically run `whisper.cpp` but it's slow on a Pi 4 (real-time-ish on a Pi 5 with the tiny model). Add only if you actually need it.
- **Rate limiting / abuse protection.** Single-user, single-token. If you ever share the connector, add `slowapi` middleware.
- **Streaming progress for long downloads.** Possible via MCP notifications but adds complexity; current tools block until done. Acceptable for sub-10-minute videos; consider streaming for large downloads.
- **End-to-end test against Claude iOS.** Requires hardware. The Python tests (not yet written) cover the tool logic; the integration test is "you, on csipi, going through `SETUP.md`".
