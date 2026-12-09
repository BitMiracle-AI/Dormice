#!/usr/bin/env bash
# Dormice CI 目标机部署脚本 —— 由 .gitlab-ci.yml 的 deploy job 经 ssh 以 root 调用。
# 用法: bash /tmp/deploy-target.sh <commit-sha> <roles>   # roles: "gateway,node" 或 "node"
#
# 与人工窗（2026-11-19 r730a02 部署窗）同构：fetch→checkout→install→build→
# env 原子替换（旧文件按 env.bak-<UTC> 惯例留档）→gateway 先于 node 重启→存活检查。
# env 文件由 CI 上传到 /tmp/ci-env/（node.env / gateway.env），一律以 CI variables 为源
# （deploy/CI.md）；宿主机手改 /etc/dormice/* 会在下次部署被覆盖。
set -euo pipefail

SHA=${1:?用法: deploy-target.sh <commit-sha> <roles>}
ROLES=${2:?缺少 roles 参数，如 gateway,node 或 node}
TS=$(date -u +%Y%m%dT%H%M%SZ)

has_role() { case ",$ROLES," in *",$1,"*) return 0;; *) return 1;; esac; }

cd /opt/dormice
PREV_SHA=$(git rev-parse HEAD 2>/dev/null || echo none)
echo "[ci-deploy] prev=$PREV_SHA target=$SHA roles=$ROLES"

# 1) 源码就位（仓库在目标机上是完整 clone，按 sha 精确落位）
git fetch --quiet origin "$SHA"
git checkout --quiet --detach --force "$SHA"

# 2) 依赖 + 全树构建（与 11-19 人工窗「全树重建」同款）
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
pnpm install --frozen-lockfile
pnpm -r build

# 3) env 原子替换（file 型 CI variables 渲染；600 root）
for f in node gateway; do
  has_role "$f" || continue
  case "$f" in
    node)    dst=/etc/dormice/env;;
    gateway) dst=/etc/dormice/gateway.env;;
  esac
  src="/tmp/ci-env/$f.env"
  if [ -f "$src" ]; then
    [ -f "$dst" ] && cp -a "$dst" "$dst.bak-$TS-pre-ci"
    install -m 600 "$src" "$dst"
    echo "[ci-deploy] env 就位: $dst（旧档 $dst.bak-$TS-pre-ci）"
  else
    # 硬失败：CI 承诺上传两个 env（角色在列而文件缺失 = 管道 bug），静默保留旧
    # env 会把变量改动（如 overlay 开关）无声吞掉——!29 前车之鉴
    echo "[ci-deploy] ❌ 缺 $src（角色 $f 在列）：env 注入链断，拒绝部署"
    exit 1
  fi
done

# 4) unit 文件随仓更新（仓库是唯一事实源），gateway 先于 node 重启
if has_role gateway; then
  install -m 644 deploy/dormice-gateway.service /etc/systemd/system/dormice-gateway.service
  systemctl daemon-reload
  systemctl restart dormice-gateway.service
  echo "[ci-deploy] dormice-gateway 已重启"
fi
install -m 644 deploy/dormice.service /etc/systemd/system/dormice.service
systemctl daemon-reload
systemctl restart dormice.service
echo "[ci-deploy] dormice 已重启"

# 5) 存活检查：重启后 active 且 20s 内未进 crash 循环（失败时倒 30 行 journal 供定位）
sleep 3
UNITS="dormice.service"
has_role gateway && UNITS="dormice-gateway.service $UNITS"
for u in $UNITS; do
  systemctl is-active --quiet "$u" || { echo "[ci-deploy] ❌ $u 未 active"; journalctl -u "$u" -n 30 --no-pager; exit 1; }
done
sleep 15
for u in $UNITS; do
  systemctl is-active --quiet "$u" || { echo "[ci-deploy] ❌ $u 20s 内退出（疑似 crash 循环）"; journalctl -u "$u" -n 30 --no-pager; exit 1; }
done
echo "[ci-deploy] ✅ 存活确认: $UNITS"

# 6) 记账 + 清理（回滚 = deploy job 换 prev SHA 重跑）
echo "$SHA" > /opt/dormice/.ci-deployed-sha
echo "[ci-deploy] done: $SHA（prev $PREV_SHA）"
rm -rf /tmp/ci-env /tmp/deploy-target.sh
