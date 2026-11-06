#!/usr/bin/env bash
# gVisor runsc 预置下载 —— 在能出网的机器上执行（storage.googleapis.com 被墙，
# install.sh 的 --mirror cn 覆盖不到 gVisor），产物 scp 到目标机 /usr/local/bin/。
#
# 坑位实录（cw 2026-10-28）：脚本原生支持续传——别处下载好 runsc +
# containerd-shim-runsc-v1 放 /usr/local/bin/ 后重跑 install.sh 即跳过下载，
# sha512 与脚本头常量核对（下方两个常量逐字取自 deploy/install.sh）。
#
# 用法:
#   bash download-gvisor.sh                  # 下载到当前目录并校验
#   需要代理时: HTTPS_PROXY=http://127.0.0.1:7890 bash download-gvisor.sh
set -euo pipefail

GVISOR_RELEASE=release-20260622.0
GVISOR_DATE=20260622
RUNSC_SHA512=6df95d09363dbd9ee5d5c889c1549b457e1783b039ff60a8f9f16f8c94c774a2ca2eef5b1c370e36b863f6b0407b53ba3c69051c6ef051253843dabf89a6de4e
SHIM_SHA512=87c63197836574b7a2c057d2c0647d2badb679187f0b9175ecf78ac52207cdaa3f101629d3e5d165c95930ca35fe81bc26bb90fcf08e09b99c2ee047b6235ce2

BASE="https://storage.googleapis.com/gvisor/releases/release/${GVISOR_DATE}/x86_64"

hash_check() { # file expected
  if command -v sha512sum >/dev/null 2>&1; then
    echo "$2  $1" | sha512sum -c - >/dev/null
  else
    echo "$2  $1" | shasum -a 512 -c - >/dev/null
  fi
}

curl -fL --retry 3 -o runsc "${BASE}/runsc"
curl -fL --retry 3 -o containerd-shim-runsc-v1 "${BASE}/containerd-shim-runsc-v1"

hash_check runsc "${RUNSC_SHA512}"
hash_check containerd-shim-runsc-v1 "${SHIM_SHA512}"

echo "OK (${GVISOR_RELEASE}, x86_64)"
echo "落位: scp runsc containerd-shim-runsc-v1 root@<host>:/usr/local/bin/ && chmod a+rx"
