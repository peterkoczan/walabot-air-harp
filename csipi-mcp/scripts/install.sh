#!/usr/bin/env bash
# One-shot bootstrap for csipi-mcp on a Raspberry Pi (OS Bookworm 64-bit).
# Run from the repo root: ./scripts/install.sh
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_DIR"

echo "==> System packages (ffmpeg for yt-dlp post-processing, libs for headless Chromium)"
sudo apt-get update
sudo apt-get install -y \
  ffmpeg \
  python3-venv \
  python3-pip \
  libnss3 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 \
  libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 \
  libgbm1 libpango-1.0-0 libcairo2 libasound2

if ! command -v uv >/dev/null 2>&1; then
  echo "==> Installing uv"
  curl -LsSf https://astral.sh/uv/install.sh | sh
  export PATH="$HOME/.local/bin:$PATH"
fi

echo "==> Creating venv and installing Python deps"
uv venv .venv
# shellcheck disable=SC1091
source .venv/bin/activate
uv pip install -e .

echo "==> Installing Playwright Chromium (ARM64-supported on Bookworm)"
playwright install chromium

if [[ ! -f .env ]]; then
  echo "==> Creating .env from template"
  cp .env.example .env
  TOKEN=$(python -c 'import secrets; print(secrets.token_urlsafe(32))')
  sed -i "s|^CSIPI_MCP_TOKEN=.*|CSIPI_MCP_TOKEN=$TOKEN|" .env
  echo "    Generated CSIPI_MCP_TOKEN — keep it secret. Copy it for the Claude.ai connector config."
fi

echo
echo "Install complete."
echo "Next:"
echo "  1. Review .env  (especially CSIPI_MCP_TOKEN — copy it somewhere safe)"
echo "  2. Test locally:  source .venv/bin/activate && python -m csipi_mcp"
echo "  3. Install systemd units:"
echo "       sudo cp deploy/csipi-mcp.service deploy/csipi-mcp-funnel.service /etc/systemd/system/"
echo "       sudo systemctl daemon-reload"
echo "       sudo systemctl enable --now csipi-mcp.service csipi-mcp-funnel.service"
echo "  4. Confirm Funnel is up:  tailscale funnel status"
