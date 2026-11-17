#!/usr/bin/env bash
# Run with sudo after npm ci. The system broker keeps its credentials outside the Bot account.
set -euo pipefail
umask 022
if [[ $EUID != 0 || ! ${SUDO_USER:-} =~ ^[a-z_][a-z0-9_-]*$ || ${SUDO_USER:-} == root ]]; then
  printf '%s\n' 'Run through sudo from the account that owns the GEM-Bot service.' >&2
  exit 1
fi

repo="$(cd -- "$(dirname -- "$0")/.." && pwd)"
node_binary="$(realpath -- "${1:?pass the absolute path to Node.js}")"
install_root=/opt/pi-bot-subscription
service=/etc/systemd/system/pi-bot-subscription.service
socket=/etc/systemd/system/pi-bot-subscription.socket
test -x "$node_binary"
test -d "$repo/node_modules/tsx"
for target in "$install_root" "$service" "$socket"; do
  if [[ -e "$target" || -L "$target" ]]; then
    printf 'Already installed or partially installed: %s\n' "$target" >&2
    exit 1
  fi
done

install -d -m 0755 "$install_root/src/runtime" "$install_root/src/contracts" "$install_root/scripts"
install -m 0755 "$node_binary" "$install_root/node"
install -m 0644 "$repo/package.json" "$install_root/package.json"
install -m 0644 "$repo/src/runtime/"{provider-auth,subscription-broker}.ts "$install_root/src/runtime/"
install -m 0644 "$repo/src/contracts/provider-auth.ts" "$install_root/src/contracts/"
install -m 0644 "$repo/scripts/subscription-broker.ts" "$install_root/scripts/"
cp -R --preserve=mode --no-preserve=ownership "$repo/node_modules" "$install_root/node_modules"
chmod -R go-w "$install_root"
while IFS= read -r -d '' link; do
  target="$(realpath -m -- "$link")"
  if [[ "$target" != "$install_root/"* ]]; then
    printf 'Dependency link escapes the broker installation: %s\n' "$link" >&2
    exit 1
  fi
done < <(find "$install_root/node_modules" -type l -print0)

cat > "$service" <<'UNIT'
[Unit]
Description=GEM-Bot ChatGPT subscription broker
Requires=pi-bot-subscription.socket
After=pi-bot-subscription.socket

[Service]
Type=simple
DynamicUser=yes
StateDirectory=pi-bot-subscription
StateDirectoryMode=0700
WorkingDirectory=/opt/pi-bot-subscription
ExecStart=/opt/pi-bot-subscription/node --disable-sigusr1 --import tsx scripts/subscription-broker.ts
Restart=on-failure
RestartSec=3
LimitCORE=0
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
NoNewPrivileges=yes
RestrictSUIDSGID=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
UNIT
cat > "$socket" <<UNIT
[Unit]
Description=GEM-Bot subscription broker socket

[Socket]
ListenStream=/run/pi-bot-subscription.sock
SocketUser=$SUDO_USER
SocketMode=0600

[Install]
WantedBy=sockets.target
UNIT

chmod 0644 "$service" "$socket"
systemd-analyze verify "$service" "$socket"
systemctl daemon-reload
systemctl enable --now pi-bot-subscription.socket
printf '%s\n' 'Subscription socket enabled at /run/pi-bot-subscription.sock'
