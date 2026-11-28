#!/bin/sh
# apt-install.sh 单测：假 apt-get（从 ubuntu.sources 读当前镜像判断成败）+ 假 timeout
# （PATH shim，构建容器的 GNU timeout 由镜像自带）+ 临时 deb822 sources——验证逐源回退、
# sources 重写/恢复、DEBIAN_FRONTEND 透传、全败恢复原始文件。
set -u
cd "$(dirname "$0")/.."
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

fail() { echo "FAIL: $1" >&2; exit 1; }

# 假 timeout：跳过时长参数直接执行（真实超时语义由构建容器 GNU timeout 提供）
cat > "$TMP/timeout" <<'EOF'
#!/bin/sh
shift
exec "$@"
EOF
# 假 apt-get：update 从 sources 读当前 URIs，命中 FAKE_BAD_URIS（glob）即失败；
# install 对含 missing-pkg 的安装失败（FAKE_INSTALL_PKG_FAIL=1）。调用连环境一起记录。
cat > "$TMP/fakeapt" <<'EOF'
#!/bin/sh
echo "DEBIAN_FRONTEND=$DEBIAN_FRONTEND $*" >> "$FAKE_CALLS"
case "$1" in
  update)
    cur=$(sed -n 's/^URIs: //p' "$UBUNTU_SOURCES" | head -1)
    case "$cur" in
      $FAKE_BAD_URIS) exit 100 ;;
    esac
    exit 0 ;;
  install)
    if [ "${FAKE_INSTALL_PKG_FAIL:-0}" = 1 ]; then
      case "$*" in
        *missing-pkg*) exit 100 ;;
      esac
    fi
    exit 0 ;;
esac
exit 2
EOF
chmod +x "$TMP/timeout" "$TMP/fakeapt"

# 临时 deb822 sources（基础镜像烘焙形态：全部 URIs 指向 USTC）
cat > "$TMP/ubuntu.sources" <<'EOF'
Types: deb
URIs: http://mirrors.ustc.edu.cn/ubuntu/
Suites: noble noble-updates noble-backports
Components: main universe

Types: deb
URIs: http://mirrors.ustc.edu.cn/ubuntu/
Suites: noble-security
Components: main universe
EOF

export FAKE_CALLS="$TMP/calls" UBUNTU_SOURCES="$TMP/ubuntu.sources" PATH="$TMP:$PATH"
run_apt() { # $1=FAKE_BAD_URIS 其余为包名
  bad="$1"
  shift
  FAKE_BAD_URIS="$bad" APT_BIN="$TMP/fakeapt" \
  APT_MIRRORS="http://mirrors.aliyun.com/ubuntu/ http://mirrors.ustc.edu.cn/ubuntu/ http://archive.ubuntu.com/ubuntu/" \
  sh ./apt-install.sh "$@"
}

# 用例1：首源（aliyun）update 失败 → 第二源（ustc）成功；sources 保留成功镜像
: > "$FAKE_CALLS"
out=$(run_apt "http://mirrors.aliyun.com/ubuntu/" vim-tiny) || fail "首源失败次源成功应 rc=0"
echo "$out" | grep -q "成功（http://mirrors.ustc.edu.cn/ubuntu/）" || fail "应在第二源成功，输出: $out"
grep -q "URIs: http://mirrors.ustc.edu.cn/ubuntu/" "$TMP/ubuntu.sources" || fail "成功后 sources 应保留可用镜像"
grep -q "DEBIAN_FRONTEND=noninteractive install -y --no-install-recommends vim-tiny" "$FAKE_CALLS" || fail "DEBIAN_FRONTEND/安装参数未透传"

# 用例2：全镜像 update 失败（glob *）→ exit 1 且 sources 恢复原始文件
: > "$FAKE_CALLS"
out=$(run_apt "*" curl 2>&1) && fail "全败应 exit 1"
echo "$out" | grep -q "已恢复原始 sources" || fail "全败应提示恢复，输出: $out"
grep -c "URIs: http://mirrors.ustc.edu.cn/ubuntu/" "$TMP/ubuntu.sources" | grep -q "^2$" || fail "全败后 sources 应恢复 USTC 原文件"

# 用例3：update 全通但 install 失败（包不存在）→ 逐源重试 3 次后 exit 1（ci-apk-install 同语义）
: > "$FAKE_CALLS"
if FAKE_INSTALL_PKG_FAIL=1 run_apt "__nomatch__" missing-pkg >/dev/null 2>&1; then
  fail "包不存在应 exit 1"
fi
updates=$(grep -c " update$" "$FAKE_CALLS" || true)
[ "${updates:-0}" = "3" ] || fail "应逐源 update 3 次，实际 $updates"

echo "test-apt-install: 3/3 OK"
