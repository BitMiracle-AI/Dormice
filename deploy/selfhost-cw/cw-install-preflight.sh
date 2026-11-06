#!/usr/bin/env bash
# cw/r730a02 部署预置脚本 —— 解决 install.sh 在存量宿主机上的环境冲突（幂等，root 执行）。
#
# 背景（cw 2026-10-28 部署实录）：
#   1. install.sh 在 gateway 机强制要求 caddy 可见（registry htpasswd 用
#      `caddy hash-password` 生成，没有直接 die），且会写 ":80 -> 3677" 的
#      Caddyfile + caddy.service。cw 的 :80 被宿主 nginx 占用 → 预写带 marker 的
#      Caddyfile 监听 :18477，install.sh 认 '# Managed by Dormice' 即不再改写。
#   2. install.sh 期望 caddy 在 /usr/local/bin（其 caddy.service 的 ExecStart），
#      apt 安装的 caddy 在 /usr/bin → 补符号链接。
#   3. 旧 inotify 调优文件（99-inotify.conf）排序在 99-dormice.conf 之后，boot 后
#      会把 max_user_instances 覆盖回旧值 → install.sh 前置校验按运行值判定，
#      低于 8192 直接拒退。修法是改旧文件的值，不是删文件。
#
# 用法: sudo bash cw-install-preflight.sh [FACADE_PORT]   # 默认 18477
set -euo pipefail

FACADE_PORT="${1:-18477}"

# 1) caddy 二进制就位（已存在则不动）
if [ ! -x /usr/local/bin/caddy ]; then
  if [ -x /usr/bin/caddy ]; then
    ln -sf /usr/bin/caddy /usr/local/bin/caddy
    echo "[preflight] symlink /usr/bin/caddy -> /usr/local/bin/caddy"
  else
    echo "[preflight] caddy 未安装，install.sh 会经 cn mirror 安装，跳过"
  fi
fi

# 2) 预写带 marker 的 Caddyfile（仅当没有 Dormice marker 时）
if [ ! -f /etc/caddy/Caddyfile ] || ! grep -q 'Managed by Dormice' /etc/caddy/Caddyfile; then
  mkdir -p /etc/caddy
  cat > /etc/caddy/Caddyfile <<EOF
# Managed by Dormice — setIngress rewrites this file.
# 内网门面: gateway nginx -> <host-tailscale-ip>:${FACADE_PORT} -> 127.0.0.1:3677
# :80 被宿主 nginx 占用, 故监听 ${FACADE_PORT}; admin 仅 loopback;
# remote_ip 限定 Tailscale 网段与 loopback, 其余来源 403
{
	admin localhost:2019
}

:${FACADE_PORT} {
	@internal remote_ip 100.64.0.0/10 127.0.0.1
	handle @internal {
		reverse_proxy 127.0.0.1:3677 {
			flush_interval -1
		}
	}
	respond 403
}
EOF
  echo "[preflight] Caddyfile 已预写 (port ${FACADE_PORT}, marker 保留)"
else
  echo "[preflight] Caddyfile 已有 Dormice marker，跳过"
fi

# 3) 旧 inotify 调优提值（每沙箱 shim 占一个实例，OOM 判定靠它）
if [ -f /etc/sysctl.d/99-inotify.conf ]; then
  CUR=$(grep -oP 'fs\.inotify\.max_user_instances=\K\d+' /etc/sysctl.d/99-inotify.conf || echo 0)
  if [ "${CUR}" -lt 8192 ]; then
    sed -i 's/fs.inotify.max_user_instances=.*/fs.inotify.max_user_instances=8192/' /etc/sysctl.d/99-inotify.conf
    sysctl -w fs.inotify.max_user_instances=8192 >/dev/null
    echo "[preflight] 99-inotify.conf instances ${CUR} -> 8192"
  fi
fi

echo "[preflight] done — 可以跑 install.sh 了"
