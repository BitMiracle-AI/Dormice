# Dormice ACP 车道模板镜像 —— sci-desktop + claude-agent-acp / Claude Code CLI 预置。
# 复原自 2026-11-05 cw 构建实录（三版迭代定稿 ee882ec64e0e）：
#   v1 教训：以 USER user 跑 npm -g 无权限 → 全局安装段必须 USER root；
#   v2 教训：npm prefix -g 在基础镜像里是 /opt/node-<ver>-linux-x64（不在 PATH）→
#      装完的 bin 找不到（exit 127）→ 显式把 prefix bin 目录加进 PATH；
#   v3 定稿：运行时自检（user 身份）claude-agent-acp 0.94.0 ✓ / claude 2.1.318 ✓。
#
# 版本 pin 纪律：与 opensandbox 车道镜像（22-bookworm-acp）保持一致，
# 保证 benchmark 变量隔离——只比沙箱不比镜像。
# 上游版本随之升级时同步改这里并重建（build ~分钟级，缓存命中跳过底座）。
#
# 用法（目标机，底座镜像 dormice-base-sci-desktop-xfce:latest 已加载）：
#   docker build -t dormice-base-sci-desktop-acp:latest templates/dormice-sci-desktop-acp/
#   ./register-template.sh register sci-desktop-acp dormice-base-sci-desktop-acp:latest

FROM dormice-base-sci-desktop-xfce:latest

USER root

RUN npm install -g \
      @agentclientprotocol/claude-agent-acp@0.94.0 \
      @anthropic-ai/claude-code

# npm prefix -g 落在基础镜像的 node 安装目录（随底座 node 版本变化，重建前核对）
ENV PATH="/opt/node-v24.18.0-linux-x64/bin:${PATH}"

USER user
