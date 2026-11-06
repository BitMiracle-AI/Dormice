# Dormice full Ubuntu desktop image: the fleet's active base (dormice-base:20261028,
# Ubuntu 24.04) plus the native Ubuntu GNOME desktop session.
#
# 用户要求的「Ubuntu 原生系统桌面」= GNOME Shell + ubuntu-session（Yaru 主题），
# 非 XFCE 等 flavor。铁律同 fleet base：
#   - install into image paths, never /home/user (per-sandbox disk mounts over it);
#   - keep the non-root user (uid 1000 "user") as the runtime identity;
#   - image references must stay repository:tag (digest pins refused by the executor).
#
# 装的是 GNOME 桌面核心（shell/session/terminal/nautilus/editor/设置）而非
# ubuntu-desktop 全量元包——后者会拖进 libreoffice/thunderbird 等巨物；
# 沙箱里本就跑着 web 端办公组件，桌面应用保持克制。
# 浏览器：Ubuntu 24.04 的 firefox 是 snap（容器内 snapd 不可用），用 epiphany。
# 渲染：gVisor 无 /dev/dri，GNOME Shell 走 llvmpipe 软件渲染（启动脚本里
# LIBGL_ALWAYS_SOFTWARE=1），Xvfb + x11vnc 出画面。

FROM dormice-base:20261028

USER root

RUN sed -i 's|http://archive.ubuntu.com/ubuntu/|https://mirrors.ustc.edu.cn/ubuntu/|g; s|http://security.ubuntu.com/ubuntu/|https://mirrors.ustc.edu.cn/ubuntu/|g' /etc/apt/sources.list.d/ubuntu.sources \
 && apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      xvfb x11vnc xterm dbus-x11 \
      gnome-shell ubuntu-session gnome-terminal nautilus gnome-text-editor gnome-control-center \
      yaru-theme-gtk yaru-theme-icon ubuntu-wallpapers-noble \
      epiphany-browser \
      fonts-dejavu-core fonts-noto-cjk \
 && rm -rf /var/lib/apt/lists/*

USER user
WORKDIR /home/user
CMD ["/bin/bash"]
