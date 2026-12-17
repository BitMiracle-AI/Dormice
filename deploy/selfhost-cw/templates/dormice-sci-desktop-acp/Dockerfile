# Dormice ACP 车道模板镜像 —— sci-desktop + claude-agent-acp / Claude Code CLI 预置。
# 复原自 2026-11-05 cw 构建实录（三版迭代定稿 ee882ec64e0e）：
#   v1 教训：以 USER user 跑 npm -g 无权限 → 全局安装段必须 USER root；
#   v2 教训：npm prefix -g 在基础镜像里是 /opt/node-<ver>-linux-x64（不在 PATH）→
#      装完的 bin 找不到（exit 127）→ 显式把 prefix bin 目录加进 PATH；
#   v3 定稿：运行时自检（user 身份）claude-agent-acp 0.94.0 ✓ / claude 2.1.318 ✓。
#   v4（Dormice#27，2026-12-11）：claude-agent-acp 升 0.114.0（= omA 引擎 pin）+ 烤
#      omA#482 image marker（构建期自证三要素），引擎 install 快路径 0×node -e。
#   v5（Dormice#28，2026-12-16）：烤 omA#484 image boot 声明（$HOME/.oma/image-boot
#      四行 + 声明目录属主/权限构建期自证），引擎 outputs exec 短路。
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

# omA#484 image boot declaration（Dormice#28；契约事实源 = omA keke/open-managed-agents
#   packages/sandbox-adapter-dormice/src/dormice.ts BOOT_DECLARATION_* 常量，
#   BOOT_OUTPUTS_ROOT="/mnt/session/outputs" @ main 2e4907cf dormice.ts:545）：
#   路径 $HOME/.oma/image-boot，四行：
#     1. 格式版本 oma-image-boot/1（引擎逐字节比对，否则 version_mismatch）
#     2. 镜像 user 的 <uid>:<gid>（引擎比 $(id -u):$(id -g)，否则 user_mismatch）
#     3. 该 user 的 $HOME（引擎比 $HOME，否则 home_mismatch）
#     4. 声明目录：/workspace <BOOT_OUTPUTS_ROOT> /mnt/session/uploads
#        （引擎 v1 读前三行、目录集取自身 BOOT_DECLARED_DIRS 常量；本行为契约自述，
#        与常量同序同值，常量变更须同批改此处）
#   声明目录须存在 + 属镜像 user + 可写可执行（引擎以 user 身份 -d/-O/-w/-x 逐项查，
#   任一不满足 dir_unusable）。任一断言失败 → 构建失败（不留坏声明）。
#   ⚠️ 与 marker 同：只经 DORMICE_HOME_PREFILL_TEMPLATES 预填到达沙箱；absent 时引擎
#   原路回落（多一次 outputs exec，行为不变）。运行时 /workspace、/mnt/session/outputs
#   由 daemon 持久化 bind 覆盖（docker.ts PERSISTED_MOUNTS，新建目录 chown 1000）。
RUN set -eux; \
    BOOT_VERSION='oma-image-boot/1'; \
    BOOT_UIDGID='1000:1000'; \
    BOOT_HOME='/home/user'; \
    BOOT_OUTPUTS_ROOT='/mnt/session/outputs'; \
    BOOT_DIRS="/workspace $BOOT_OUTPUTS_ROOT /mnt/session/uploads"; \
    test "$(id -u user):$(id -g user)" = "$BOOT_UIDGID"; \
    test "$(getent passwd user | cut -d: -f6)" = "$BOOT_HOME"; \
    for d in $BOOT_DIRS; do \
      case "$d" in /*) ;; *) exit 1 ;; esac; \
      mkdir -p "$d"; \
      test -d "$d"; \
      test ! -L "$d"; \
      chown user:user "$d"; \
      chmod u+rwx "$d"; \
      test "$(stat -c '%u:%g' "$d")" = "$BOOT_UIDGID"; \
    done; \
    mkdir -p "$BOOT_HOME/.oma"; \
    printf '%s\n' "$BOOT_VERSION" "$BOOT_UIDGID" "$BOOT_HOME" "$BOOT_DIRS" > "$BOOT_HOME/.oma/image-boot"; \
    chown user:user "$BOOT_HOME/.oma" "$BOOT_HOME/.oma/image-boot"; \
    test "$(wc -l < "$BOOT_HOME/.oma/image-boot")" -eq 4; \
    cat "$BOOT_HOME/.oma/image-boot"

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

# image-boot 运行时自检（user 身份）：逐项复刻引擎 buildBootDeclarationProbe 的判定
# （version → uid:gid → $HOME → 每声明目录 -d/-O/-w/-x），并核第 4 行逐字节。
RUN set -eux; \
    f="$HOME/.oma/image-boot"; \
    test "$f" = /home/user/.oma/image-boot; \
    test -f "$f"; \
    test -r "$f"; \
    { IFS= read -r v; IFS= read -r u; IFS= read -r h; IFS= read -r dirs; } < "$f"; \
    test "$v" = 'oma-image-boot/1'; \
    test "$u" = "$(id -u):$(id -g)"; \
    test "$u" = '1000:1000'; \
    test -n "$h"; \
    test "$h" = "$HOME"; \
    test "$dirs" = '/workspace /mnt/session/outputs /mnt/session/uploads'; \
    for d in $dirs; do \
      test -d "$d"; \
      test -O "$d"; \
      test -w "$d"; \
      test -x "$d"; \
    done
