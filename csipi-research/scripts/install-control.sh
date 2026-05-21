#!/usr/bin/env bash
# Install csipi-research control node on a Raspberry Pi (or any Linux host).
# Idempotent — safe to re-run.
set -euo pipefail

REPO_DIR="${REPO_DIR:-$(cd "$(dirname "$0")/.." && pwd)}"
SERVICE_USER="${SERVICE_USER:-csipi}"
INSTALL_DIR="${INSTALL_DIR:-/opt/csipi-research}"
ETC_DIR="/etc/csipi"

if [[ $EUID -ne 0 ]]; then
  echo "run as root (sudo $0)" >&2
  exit 1
fi

echo "[1/6] apt deps"
apt-get update
apt-get install -y python3 python3-venv python3-pip nmap rsync

echo "[2/6] service user"
id -u "$SERVICE_USER" &>/dev/null || useradd --system --home "$INSTALL_DIR" --shell /usr/sbin/nologin "$SERVICE_USER"

echo "[3/6] copy code to $INSTALL_DIR"
mkdir -p "$INSTALL_DIR" "$ETC_DIR"
rsync -a --delete \
  --exclude='.venv' --exclude='__pycache__' --exclude='data' --exclude='logs' \
  --exclude='*.sqlite*' --exclude='.env' --exclude='.git' \
  "$REPO_DIR/" "$INSTALL_DIR/"

echo "[4/6] venv + deps"
python3 -m venv "$INSTALL_DIR/.venv"
"$INSTALL_DIR/.venv/bin/pip" install --upgrade pip
"$INSTALL_DIR/.venv/bin/pip" install -e "$INSTALL_DIR"

echo "[5/6] config + scope"
if [[ ! -f "$ETC_DIR/control.env" ]]; then
  WORKER_TOKEN=$(openssl rand -hex 32)
  OPERATOR_TOKEN=$(openssl rand -hex 32)
  cat >"$ETC_DIR/control.env" <<EOF
CSIPI_BIND_HOST=0.0.0.0
CSIPI_BIND_PORT=8787
CSIPI_DATA_DIR=/var/lib/csipi
CSIPI_LOG_DIR=/var/log/csipi
CSIPI_SCOPE_PATH=/etc/csipi/scope.local.yml
CSIPI_WORKER_TOKEN=$WORKER_TOKEN
CSIPI_OPERATOR_TOKEN=$OPERATOR_TOKEN
EOF
  chmod 600 "$ETC_DIR/control.env"
  chown "$SERVICE_USER:$SERVICE_USER" "$ETC_DIR/control.env"
  echo "  wrote $ETC_DIR/control.env with fresh tokens"
fi
if [[ ! -f "$ETC_DIR/scope.local.yml" ]]; then
  cp "$INSTALL_DIR/config/scope.example.yml" "$ETC_DIR/scope.local.yml"
  echo "  wrote $ETC_DIR/scope.local.yml — EDIT IT before starting the service"
fi

install -d -o "$SERVICE_USER" -g "$SERVICE_USER" /var/lib/csipi /var/log/csipi

echo "[6/6] systemd"
install -m 644 "$INSTALL_DIR/deploy/csipi-control.service" /etc/systemd/system/csipi-control.service
systemctl daemon-reload
systemctl enable csipi-control.service

cat <<'EOF'

next steps:
  1. EDIT /etc/csipi/scope.local.yml — list ONLY your authorized targets.
  2. cat /etc/csipi/control.env — note the operator + worker tokens.
  3. systemctl start csipi-control
  4. systemctl status csipi-control
  5. open http://<this-host>:8787/ (over tailscale)

EOF
