#!/usr/bin/env bash
# Install csipi-research worker on a laptop (Linux or macOS).
# For macOS, run without sudo and skip systemd — use launchd or `csipi-worker` in a terminal.
set -euo pipefail

REPO_DIR="${REPO_DIR:-$(cd "$(dirname "$0")/.." && pwd)}"
INSTALL_DIR="${INSTALL_DIR:-$HOME/.local/share/csipi-research}"
ETC_DIR="${ETC_DIR:-$HOME/.config/csipi}"

echo "[1/4] python deps"
python3 -m venv "$INSTALL_DIR/.venv" 2>/dev/null || true
"$INSTALL_DIR/.venv/bin/pip" install --upgrade pip
"$INSTALL_DIR/.venv/bin/pip" install -e "$REPO_DIR[worker]"

echo "[2/4] tool availability"
for bin in nmap nuclei binwalk r2 strings ollama; do
  if command -v "$bin" >/dev/null 2>&1; then
    echo "  found: $bin"
  else
    echo "  MISSING: $bin (worker will not advertise the matching capability)"
  fi
done

echo "[3/4] config"
mkdir -p "$ETC_DIR"
if [[ ! -f "$ETC_DIR/worker.env" ]]; then
  cat >"$ETC_DIR/worker.env" <<'EOF'
# Edit these before starting the worker.
# CSIPI_CONTROL_URL points at the control node over tailscale (use ws:// for the
# tailnet hostname, wss:// if you've terminated TLS in front of it).
CSIPI_CONTROL_URL=ws://csipi:8787/ws/worker
CSIPI_WORKER_TOKEN=change-me-paste-from-control-control.env
CSIPI_OLLAMA_URL=http://127.0.0.1:11434
CSIPI_OLLAMA_DEFAULT_MODEL=llama3.1
# Set to true to advertise wifi capability (requires monitor-mode setup separately).
# CSIPI_ENABLE_WIFI_PASSIVE=false
EOF
  echo "  wrote $ETC_DIR/worker.env — EDIT IT (set CSIPI_WORKER_TOKEN and CSIPI_CONTROL_URL)"
fi

case "$(uname)" in
  Linux)
    echo "[4/4] systemd user unit"
    mkdir -p "$HOME/.config/systemd/user"
    sed "s|@INSTALL_DIR@|$INSTALL_DIR|g; s|@ETC_DIR@|$ETC_DIR|g; s|@REPO_DIR@|$REPO_DIR|g" \
      "$REPO_DIR/deploy/csipi-worker.user.service.in" \
      > "$HOME/.config/systemd/user/csipi-worker.service"
    systemctl --user daemon-reload || true
    echo "  → systemctl --user enable --now csipi-worker"
    ;;
  Darwin)
    echo "[4/4] (macOS) skipping systemd — run manually:"
    echo "  $INSTALL_DIR/.venv/bin/csipi-worker"
    ;;
  *)
    echo "[4/4] unknown OS — run manually: $INSTALL_DIR/.venv/bin/csipi-worker"
    ;;
esac

cat <<EOF

next steps:
  1. EDIT $ETC_DIR/worker.env (CSIPI_WORKER_TOKEN + CSIPI_CONTROL_URL).
  2. make sure tailscale is up and you can reach the control host.
  3. (Linux) systemctl --user enable --now csipi-worker
     (macOS) $INSTALL_DIR/.venv/bin/csipi-worker
  4. on the control node UI ( /ui/workers ), confirm this worker shows up.

EOF
