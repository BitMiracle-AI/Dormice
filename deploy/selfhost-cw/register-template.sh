#!/usr/bin/env bash
# dormice 模板查询/注册 —— gateway 机执行。
#
# 关键认知（2026-11-04/05 实录）：dormice 模板是**注册制**非命名约定——
# resolveImage 逻辑 = findTemplate(db, name)，未注册直接 400/抛错；
# 镜像名 dormice-base-<template> 只是注册时的取名惯例。
# registerTemplate 同名重复注册幂等不 bump；node 经 check-in 学到模板，
# 注册与 node check-in 之间创建的 sandbox 会静默 fallback 到 fleet baseImage。
#
# 用法:
#   register-template.sh list                  # 列出已注册模板
#   register-template.sh sandboxes             # 列出现存沙箱
#   register-template.sh register <name> <image>
set -euo pipefail

GW="${DORMICE_GATEWAY:-http://127.0.0.1:3677}"
TOKEN=$(grep '^DORMICE_API_TOKEN=' /etc/dormice/env | cut -d= -f2-)

cmd="${1:-list}"
case "$cmd" in
  list)
    curl -s -X POST "$GW/listTemplates" \
      -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{}'
    echo ;;
  sandboxes)
    curl -s -X POST "$GW/listSandboxes" \
      -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{}'
    echo ;;
  register)
    [ $# -eq 3 ] || { echo "usage: $0 register <name> <image>"; exit 1; }
    # 模板名约束 ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$，base 为保留名
    curl -s -X POST "$GW/registerTemplate" \
      -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
      -d "{\"name\":\"$2\",\"image\":\"$3\"}"
    echo ;;
  *)
    echo "usage: $0 list | sandboxes | register <name> <image>"; exit 1 ;;
esac
