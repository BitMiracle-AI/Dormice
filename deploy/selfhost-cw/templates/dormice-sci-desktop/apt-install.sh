#!/bin/sh
# issue#5（wuzhiguo/Dormice）：sci-desktop 模板 apt 多源回退——apt 源继承基础镜像烘焙的
# 单一 USTC（build-base-image.sh --build-arg UBUNTU_MIRROR），与 tuna 同类的单点风险。
# 用法：sh /usr/local/bin/apt-install.sh <pkg…>（内置 apt-get update；成功的源保留在
#       sources 里供后续层复用）
# 策略：逐源重写 deb822 ubuntu.sources 的 URIs 后 apt-get update + install；update 单次
#       墙钟 APT_UPDATE_TIMEOUT（600s，issue#5 口径），install 单次墙钟 APT_INSTALL_TIMEOUT
#       （3600s——QGIS 层 ~1.5GB 在实测 259KB/s 带宽下合法耗时百分钟级，600s 会误杀）；
#       成功即停，全败恢复原始 sources 并 exit 1。源序 aliyun→ustc→tuna→官方，
#       tuna 降第三（同 clawsgo #199/#425）。
# 可测性：APT_BIN / APT_MIRRORS / UBUNTU_SOURCES 环境可覆盖，可接假 apt-get 单测；
#       sed 用双条 http/https 替换写法，BSD/GNU sed 均可跑。
APT_BIN="${APT_BIN:-apt-get}"
UBUNTU_SOURCES="${UBUNTU_SOURCES:-/etc/apt/sources.list.d/ubuntu.sources}"
APT_MIRRORS="${APT_MIRRORS:-http://mirrors.aliyun.com/ubuntu/ http://mirrors.ustc.edu.cn/ubuntu/ http://mirrors.tuna.tsinghua.edu.cn/ubuntu/ http://archive.ubuntu.com/ubuntu/}"
APT_UPDATE_TIMEOUT="${APT_UPDATE_TIMEOUT:-600}"
APT_INSTALL_TIMEOUT="${APT_INSTALL_TIMEOUT:-3600}"
[ $# -ge 1 ] || { echo "[apt] 用法: apt-install.sh <pkg…>" >&2; exit 2; }
[ -f "$UBUNTU_SOURCES" ] || { echo "[apt] 找不到 $UBUNTU_SOURCES" >&2; exit 2; }
ORIG="$(mktemp)"
cp "$UBUNTU_SOURCES" "$ORIG"
for m in $APT_MIRRORS; do
  sed -e "s|http://[^/ ]*/ubuntu/|$m|g" -e "s|https://[^/ ]*/ubuntu/|$m|g" "$ORIG" > "$UBUNTU_SOURCES"
  echo "[apt] 源 → $m"
  if timeout "$APT_UPDATE_TIMEOUT" "$APT_BIN" update \
     && DEBIAN_FRONTEND=noninteractive timeout "$APT_INSTALL_TIMEOUT" \
        "$APT_BIN" install -y --no-install-recommends "$@"; then
    echo "[apt] 成功（$m）"
    rm -f "$ORIG"
    exit 0
  fi
  echo "[apt] 该源失败，换下一源" >&2
done
cp "$ORIG" "$UBUNTU_SOURCES"
rm -f "$ORIG"
echo "[apt] 所有源均失败，已恢复原始 sources" >&2
exit 1
