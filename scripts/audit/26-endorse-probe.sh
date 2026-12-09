#!/usr/bin/env bash
# #26 ③背书键控审计 · 只读探查脚本（留档，2026-12-09）
#
# 用途：在一台 dormice/main-node 生产宿主上复核 /mnt/session/outputs 背书
# 9p 挂载的键控事实——attach 的宿主端源路径、容器 bind 快照、runsc/gofer
# 进程的挂载通道拓扑。全程只读：docker inspect / ps / docker info / docker
# logs / runsc --version，不进容器 exec，不写宿主任何文件。
#
# 用法：
#   ssh <host> 'bash -s' < scripts/audit/26-endorse-probe.sh [容器名]
#   # 容器名缺省时自动取第一只 Paused 的 sbx-* 箱
#
# 安全边界：脚本不接收写命令、不触 docker exec/rm/start/stop；容器名参数
# 仅进入 docker inspect 的只读查询。
set -euo pipefail

CONTAINER="${1:-}"
if [[ -z "$CONTAINER" ]]; then
  CONTAINER="$(docker ps --format '{{.Names}}' | grep '^sbx-' | head -1 || true)"
fi
if [[ -z "$CONTAINER" ]]; then
  echo "no sbx-* container found; pass one explicitly" >&2
  exit 1
fi

echo "== container: $CONTAINER =="
echo "-- 1. runtime + binds（键控核心：宿主端源路径是否内嵌本箱 id）--"
docker inspect "$CONTAINER" --format 'Runtime={{.HostConfig.Runtime}}
Binds:
{{range .HostConfig.Binds}}  {{.}}
{{end}}Mounts:
{{range .Mounts}}  type={{.Type}} src={{.Source}} dst={{.Destination}} rw={{.RW}}
{{end}}State={{.State.Status}} Paused={{.State.Paused}}'

echo
echo "-- 2. sandbox label（确认归属 dormice 面）--"
docker inspect "$CONTAINER" --format '{{json .Config.Labels}}'

echo
echo "-- 3. runsc 版本与关键 flag（lisafs/directfs/overlay2 决定 attach 协议）--"
docker info --format '{{json .Runtimes}}' 2>/dev/null \
  | tr ',' '\n' | grep -E 'lisafs|directfs|overlay2|vfs2' | head -8
runsc --version 2>/dev/null || true

echo
echo "-- 4. gofer/sandbox 进程通道拓扑（fd 通道 + gofer-mount-confs）--"
# 取该容器全名对应的运行任务 id，再找它的 gofer 进程命令行
CID="$(docker inspect "$CONTAINER" --format '{{.Id}}')"
ps -eo args | grep "^exe runsc-gofer" | grep "$CID" | head -1 \
  | tr ' ' '\n' | grep -E 'gofer-mount-confs|spec-fd|mounts-fd|rpc-fd' || true

echo
echo "-- 5. daemon 侧 session-outputs 同步面（main-node 系产品；dormice daemon 无此 op）--"
docker logs oma-server --since 24h 2>&1 | grep -m3 'managed-session-outputs' || \
  echo '(no oma-server or no sync lines — standalone dormice daemon host)'
