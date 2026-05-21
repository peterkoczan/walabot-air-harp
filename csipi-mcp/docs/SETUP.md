# Setup walkthrough — csipi-mcp on a Raspberry Pi

This assumes:

- csipi is a **Raspberry Pi 4 or 5** running **Raspberry Pi OS Bookworm 64-bit** (Playwright needs 64-bit ARM).
- Tailscale is already installed on csipi and the device is up on your tailnet.
- Your tailnet has **HTTPS certificates** and **Funnel** enabled (Admin → DNS → enable both, takes ~10 seconds).
- You have a Claude Pro/Max plan (custom connectors require it).

---

## 1. Get the code on csipi

If you've already created the private `peterkoczan/csipi-mcp` repo:

```bash
ssh csipi
cd ~
gh repo clone peterkoczan/csipi-mcp
cd csipi-mcp
```

If the code is currently a subdirectory of `walabot-air-harp` and you haven't split it out yet, copy it over:

```bash
scp -r ~/walabot-air-harp/csipi-mcp csipi:~/
ssh csipi
cd ~/csipi-mcp
```

## 2. Install

```bash
./scripts/install.sh
```

The script:
- apt-installs `ffmpeg` and Chromium's runtime libs
- installs [uv](https://github.com/astral-sh/uv) if missing
- creates `.venv/`, installs the project as editable
- runs `playwright install chromium`
- generates a fresh `.env` with a strong `CSIPI_MCP_TOKEN`

**Copy the token out of `.env` now** — you'll paste it into Claude.ai in step 5.

## 3. Smoke test (no Funnel yet)

```bash
source .venv/bin/activate
python -m csipi_mcp
# -> INFO uvicorn.server Uvicorn running on http://127.0.0.1:8000
```

In another terminal:

```bash
# Health endpoint is unauthenticated.
curl http://127.0.0.1:8000/health
# -> {"status":"ok"}

# MCP endpoint requires the bearer token.
TOKEN=$(grep CSIPI_MCP_TOKEN .env | cut -d= -f2)
curl -i -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8000/mcp \
     -H 'Accept: application/json, text/event-stream' \
     -H 'Content-Type: application/json' \
     -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
# -> JSON listing youtube_transcript, download_media, etc.
```

Ctrl-C the foreground server when done.

## 4. Run as systemd, expose via Funnel

```bash
sudo cp deploy/csipi-mcp.service deploy/csipi-mcp-funnel.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now csipi-mcp.service csipi-mcp-funnel.service

# Check both:
systemctl status csipi-mcp.service csipi-mcp-funnel.service
tailscale funnel status
# -> https://csipi.<your-tailnet>.ts.net/  → http://127.0.0.1:8000
```

You should now be able to hit it from anywhere:

```bash
curl https://csipi.<your-tailnet>.ts.net/health
# -> {"status":"ok"}
```

## 5. Add the connector in Claude.ai

Per Anthropic's docs, connectors are added on **Claude.ai web** and sync to iOS/desktop. Mobile apps can use connectors but cannot configure them.

1. claude.ai → **Settings** → **Connectors** → **Add custom connector**.
2. Name: `csipi`
3. URL: `https://csipi.<your-tailnet>.ts.net/mcp`
4. Auth — this is the part that may not match docs exactly, because Claude.ai's connector UI keeps moving:
   - **If there's an "API key" / "Authorization header" field**: paste the `CSIPI_MCP_TOKEN` value (just the token, no "Bearer " prefix — the UI adds it).
   - **If only OAuth is offered**: the static-bearer setup won't work as-is. You'll need to swap to OAuth — see "Migrating to OAuth" below.
5. Save. Claude.ai will probe the server, fetch `tools/list`, and show you the registered tools. If you see them, you're done.

Test from the iOS app: open a new chat, mention something like "use csipi to grab the transcript of <youtube URL>". Claude should call `youtube_transcript` and return the text.

## 6. Verify on iOS

From the iOS app:

> Get the transcript of `https://www.youtube.com/watch?v=dQw4w9WgXcQ` using csipi.

Watch `journalctl -u csipi-mcp -f` on the Pi to confirm the call hits.

---

## Troubleshooting

**`tailscale funnel status` shows nothing.**
HTTPS + Funnel aren't enabled for the tailnet. Admin Console → DNS → "Enable HTTPS certificates" and "Enable Funnel".

**`401 unauthorized` on every request.**
Token mismatch. Compare `grep CSIPI_MCP_TOKEN .env` with what you pasted into the connector. Restart `csipi-mcp.service` after editing `.env`.

**Playwright errors about missing libs.**
`playwright install-deps chromium` (rerun the system deps installer).

**`youtube_transcript` returns "No subtitle file produced".**
Run `youtube_list_subtitles` first — the video may not have subs in your language. Try `lang="en-orig"` for auto-generated original-language captions.

**Connector UI rejects the URL.**
Anthropic verifies the URL responds to MCP discovery probes (`HEAD /mcp` and an initial `initialize` POST). Check `journalctl -u csipi-mcp -f` while clicking save — middleware logs will show what's failing.

---

## Migrating to OAuth

If Claude.ai's connector UI doesn't accept bearer tokens directly (likely on some plan tiers), swap the static-bearer middleware in `src/csipi_mcp/server.py` for FastMCP's `BearerAuthProvider`:

```python
from fastmcp.server.auth.providers.bearer import BearerAuthProvider, RSAKeyPair

key = RSAKeyPair.generate()  # persist key.private_key_pem to disk!
auth = BearerAuthProvider(public_key=key.public_key_pem)
mcp = FastMCP(name="csipi-mcp", auth=auth, ...)
```

Then issue yourself a JWT (`key.create_token(subject="peter", scopes=["*"])`), and paste that JWT into Claude.ai as the bearer token. The big difference: FastMCP will publish `/.well-known/oauth-authorization-server` so Claude.ai can validate properly.

Full walkthrough: [Implementing Authentication in a Remote MCP Server with Python and FastMCP](https://gelembjuk.com/blog/post/authentication-remote-mcp-server-python/).

---

## Rotating the token

```bash
ssh csipi
cd ~/csipi-mcp
NEW=$(python -c 'import secrets; print(secrets.token_urlsafe(32))')
sed -i "s|^CSIPI_MCP_TOKEN=.*|CSIPI_MCP_TOKEN=$NEW|" .env
sudo systemctl restart csipi-mcp.service
echo "New token: $NEW"
```

Then update the connector in Claude.ai with the new value.
