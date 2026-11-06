#!/usr/bin/env bash
# fleet base 镜像手动构建（cn 网络下 install.sh 内建构建过慢的替代路径）。
# 目标机执行（需 root + docker）。
#
# 实录（cw 2026-10-28）：--mirror cn 的 apt 层用 aliyun，实测 66KB/s
# （build-essential 12.5 分钟没下完）；ustc 259KB/s（4 倍）。
# 铁律：本地有镜像但 gateway.env 没写 DORMICE_BASE_IMAGE，install.sh 的
# [skip] 分支照样重 build——写 env 文件这一步不能省。
#
# 用法: sudo bash build-base-image.sh [TAG]     # TAG 默认当天日期
set -euo pipefail

DORMICE_DIR="${DORMICE_DIR:-/opt/dormice}"
TAG="${1:-$(date +%Y%m%d)}"
ENV_FILE="/etc/dormice/gateway.env"

echo "[1/3] docker build (ustc mirror) ..."
docker build -t "dormice-base:${TAG}" \
  --build-arg UBUNTU_MIRROR=http://mirrors.ustc.edu.cn/ubuntu/ \
  -f "${DORMICE_DIR}/images/Dockerfile" "${DORMICE_DIR}/images"

echo "[2/3] 写 DORMICE_BASE_IMAGE 到 ${ENV_FILE} ..."
mkdir -p "$(dirname "${ENV_FILE}")"
touch "${ENV_FILE}"
if grep -q "^DORMICE_BASE_IMAGE=" "${ENV_FILE}"; then
  sed -i "s|^DORMICE_BASE_IMAGE=.*|DORMICE_BASE_IMAGE=dormice-base:${TAG}|" "${ENV_FILE}"
else
  echo "DORMICE_BASE_IMAGE=dormice-base:${TAG}" >> "${ENV_FILE}"
fi

echo "[3/3] 重启 gateway 使 env 生效 ..."
systemctl restart dormice-gateway 2>/dev/null || echo "  (gateway 未安装，install.sh 后续会带上)"

echo "完成: dormice-base:${TAG}"
