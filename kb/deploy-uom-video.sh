#!/usr/bin/env bash
# Deploy the uom-video MCP server into the canvas-mcp LXC (pve LXC 115) next to Canvas MCP.
# Idempotent. Secrets: bearer token is generated once in /etc/uom-video/uom-video.env (LXC);
# portal creds are copied from ~/.config/uom-video/credentials.env into the data volume. Nothing is printed.
set -euo pipefail
SHA=$(git -C "$(dirname "$0")" rev-parse --short HEAD)
CT=115
PVE=(ssh -o BatchMode=yes -J raspberry5_temp,jacke@192.168.10.1 -i "$HOME/.ssh/proxmox_pve_ed25519" root@192.168.10.12)
COURSES=${UOM_VIDEO_COURSES:-COMP21111,COMP23111,COMP23311,COMP24011,COMP26020,COMP26120}
KB=$(cd "$(dirname "$0")" && pwd)

echo "== packaging $SHA"
tar -C "$KB" -czf /tmp/uom-video-$SHA.tar.gz canvas_kb.py video_mcp.py Dockerfile.video
scp -q -o BatchMode=yes -J raspberry5_temp,jacke@192.168.10.1 -i "$HOME/.ssh/proxmox_pve_ed25519" \
  /tmp/uom-video-$SHA.tar.gz ~/.config/uom-video/credentials.env root@192.168.10.12:/root/
rm -f /tmp/uom-video-$SHA.tar.gz

"${PVE[@]}" bash -s -- "$SHA" "$CT" "$COURSES" <<'REMOTE'
set -euo pipefail
SHA=$1 CT=$2 COURSES=$3
pct push $CT /root/uom-video-$SHA.tar.gz /root/builds/uom-video-$SHA.tar.gz
pct push $CT /root/credentials.env /root/uom-video-credentials.env --perms 0600
rm -f /root/uom-video-$SHA.tar.gz /root/credentials.env

# Firewall: Executor (172.31.244.2) may reach :3001, like :3000.
FW=/etc/pve/firewall/$CT.fw
if ! grep -q "dport 3001" $FW; then
  cp $FW /root/$CT.fw.bak-uom-video
  sed -i '/-dport 3000 # Executor MCP access/a IN ACCEPT -source 172.31.244.2 -dest 172.31.244.3 -p tcp -dport 3001 # Executor uom-video MCP access' $FW
  sed -i '/-sport 3000 # Executor MCP replies/a OUT ACCEPT -source 172.31.244.3 -dest 172.31.244.2 -p tcp -sport 3001 # Executor uom-video MCP replies' $FW
fi

pct exec $CT -- bash -s -- "$SHA" "$COURSES" <<'INNER'
set -euo pipefail
SHA=$1 COURSES=$2
B=/root/builds/uom-video-$SHA
mkdir -p $B && tar -xzf $B.tar.gz -C $B && rm $B.tar.gz
podman build -q -t localhost/uom-video:$SHA -f $B/Dockerfile.video $B

install -d -m 700 /etc/uom-video
[ -f /etc/uom-video/uom-video.env ] || (umask 077; echo "MCP_BEARER_TOKEN=$(head -c 32 /dev/urandom | base64 | tr -d '/+=' )" > /etc/uom-video/uom-video.env)

podman volume exists uom-video-data || podman volume create uom-video-data >/dev/null
V=$(podman volume inspect uom-video-data --format '{{.Mountpoint}}')
install -m 600 /root/uom-video-credentials.env $V/credentials.env && rm -f /root/uom-video-credentials.env

cat > /etc/containers/systemd/uom-video.container <<EOF
[Unit]
Description=UoM video portal MCP server
Wants=network-online.target
After=network-online.target

[Container]
Image=localhost/uom-video:$SHA
ContainerName=uom-video
Network=canvasmcp-egress.network
PublishPort=172.31.244.3:3001:3001
Volume=uom-video-data:/data:U
ReadOnly=true
Tmpfs=/tmp:size=128m,mode=1777
DropCapability=all
NoNewPrivileges=true
EnvironmentFile=/etc/uom-video/uom-video.env
Environment=UOM_VIDEO_COURSES=$COURSES
PodmanArgs=--memory=384m --memory-swap=512m --cpus=0.5

[Service]
Restart=always
RestartSec=5
TimeoutStartSec=180

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl restart uom-video
sleep 8
systemctl is-active uom-video
podman ps --filter name=uom-video --format '{{.Image}} {{.Status}}'
podman logs --tail 5 uom-video 2>&1
# unauthenticated probe must be 401
curl -s -o /dev/null -w 'noauth=%{http_code}\n' -X POST http://172.31.244.3:3001/mcp || true
INNER
REMOTE
echo "== done: localhost/uom-video:$SHA on LXC $CT, endpoint http://172.31.244.3:3001/mcp"
