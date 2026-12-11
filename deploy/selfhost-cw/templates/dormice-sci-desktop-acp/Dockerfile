# Dormice ACP 车道模板镜像 —— sci-desktop + claude-agent-acp / Claude Code CLI 预置。
# 复原自 2026-11-05 cw 构建实录（三版迭代定稿 ee882ec64e0e）：
#   v1 教训：以 USER user 跑 npm -g 无权限 → 全局安装段必须 USER root；
#   v2 教训：npm prefix -g 在基础镜像里是 /opt/node-<ver>-linux-x64（不在 PATH）→
#      装完的 bin 找不到（exit 127）→ 显式把 prefix bin 目录加进 PATH；
#   v3 定稿：运行时自检（user 身份）claude-agent-acp 0.94.0 ✓ / claude 2.1.318 ✓。
#   v4（Dormice#27，2026-12-11）：claude-agent-acp 升 0.114.0（= omA 引擎 pin）+ 烤
#      omA#482 image marker（构建期自证三要素），引擎 install 快路径 0×node -e。
#
# 版本 pin 纪律：与 opensandbox 车道镜像（22-bookworm-acp）保持一致，
# 保证 benchmark 变量隔离——只比沙箱不比镜像。
# 上游版本随之升级时同步改这里并重建（build ~分钟级，缓存命中跳过底座）。
#
# 用法（目标机，底座镜像 dormice-base-sci-desktop-xfce:latest 已加载）——按 AGENTS.md
# 铁律 3 烘焙独立日期 tag，不覆盖现役 :latest；指针切换走部署窗：
#   docker build -t dormice-base-sci-desktop-acp:YYYYMMDD templates/dormice-sci-desktop-acp/
#   ./register-template.sh register sci-desktop-acp dormice-base-sci-desktop-acp:YYYYMMDD

FROM dormice-base-sci-desktop-xfce:latest

USER root

# omA#482 image marker（omA!484 Marker contract；pin 事实源 = omA acp-registry-pins.ts）：
#   路径 $HOME/.oma/image-agent/claude-acp（沙箱 user 的 HOME=/home/user），三行：
#     1. pin 包 spec 逐字节（引擎 oma_pkg 比对，差一字节即 pin_mismatch 回落）
#     2. 全局包 node bin 脚本 realpath（同 CLAUDE_GLOBAL_PACKAGE_JS：
#        <npm root -g>/<name>/package.json 的 bin 字段 + 前 80 字符内首行 node shebang）
#     3. native claude 绝对路径（同 CLAUDE_GLOBAL_BINARY_JS 候选序：包内嵌套
#        node_modules 先于 hoisted，<plat> 先于 <plat>-musl）
#   任一行解析不出/不存在/不可执行 → 构建失败（引擎要求镜像侧自证，不留坏 marker）。
#   ⚠️ /home/user 运行时被 bind mount 覆盖：marker 只经 DORMICE_HOME_PREFILL_TEMPLATES
#   预填（镜像 /home/user 拷入新盘）到达沙箱；未列入预填或旧盘 = marker absent，
#   引擎原路回落，行为不变。
# pin 升级：只改 ACP_SPEC 一处，须与 omA 引擎 pin 同批（否则 pin_mismatch 静默回落）。
RUN set -eux; \
    ACP_NAME='@agentclientprotocol/claude-agent-acp'; \
    ACP_SPEC="${ACP_NAME}@0.114.0"; \
    npm install -g "$ACP_SPEC" @anthropic-ai/claude-code; \
    G="$(npm root -g)"; \
    D="$G/$ACP_NAME"; \
    test "$(node -p 'require(process.argv[1]).version' "$D/package.json")" = "${ACP_SPEC##*@}"; \
    BIN_REL="$(node -p 'const p=require(process.argv[1]);typeof p.bin==="string"?p.bin:(p.bin["claude-agent-acp"]??Object.values(p.bin)[0])' "$D/package.json")"; \
    test "$BIN_REL" = 'dist/index.js'; \
    ACP_BIN="$(readlink -f "$D/dist/index.js")"; \
    case "$ACP_BIN" in /*) ;; *) exit 1 ;; esac; \
    test -f "$ACP_BIN"; \
    test -x "$ACP_BIN"; \
    node -e 'const head = require("fs").readFileSync(process.argv[1], "utf8").slice(0, 80).split("\n")[0]; if (!/^#!.*\bnode\b/.test(head)) process.exitCode = 1;' "$ACP_BIN"; \
    PLAT="$(node -p 'process.platform+"-"+process.arch')"; \
    ACP_CLAUDE=''; \
    for root in "$D/node_modules" "$G"; do \
      for n in "claude-agent-sdk-$PLAT" "claude-agent-sdk-$PLAT-musl"; do \
        candidate="$root/@anthropic-ai/$n/claude"; \
        if [ -e "$candidate" ]; then \
          ACP_CLAUDE="$candidate"; \
          break 2; \
        fi; \
      done; \
    done; \
    test -n "$ACP_CLAUDE"; \
    CLAUDE_REALPATH="$(readlink -f "$ACP_CLAUDE")"; \
    test -f "$CLAUDE_REALPATH"; \
    test -x "$CLAUDE_REALPATH"; \
    mkdir -p /home/user/.oma/image-agent; \
    printf '%s\n' "$ACP_SPEC" "$ACP_BIN" "$ACP_CLAUDE" > /home/user/.oma/image-agent/claude-acp; \
    chown -R user: /home/user/.oma; \
    cat /home/user/.oma/image-agent/claude-acp

# npm prefix -g 落在基础镜像的 node 安装目录（随底座 node 版本变化，重建前核对）
ENV PATH="/opt/node-v24.18.0-linux-x64/bin:${PATH}"

USER user

# 运行时自检（user 身份）：版本 + 以引擎同款 shell builtins 读 marker 复核三要素
# （line 3 须对 user 可执行——引擎以 user 身份跑 [ -x ]）。
RUN set -eux; \
    claude-agent-acp --version | grep -Fx '0.114.0'; \
    claude --version; \
    f="$HOME/.oma/image-agent/claude-acp"; \
    test "$f" = /home/user/.oma/image-agent/claude-acp; \
    { IFS= read -r l1; IFS= read -r l2; IFS= read -r l3; } < "$f"; \
    test "$l1" = '@agentclientprotocol/claude-agent-acp@0.114.0'; \
    case "$l2" in /*) test -f "$l2" ;; *) exit 1 ;; esac; \
    case "$l3" in /*) test -f "$l3" && test -x "$l3" ;; *) exit 1 ;; esac
