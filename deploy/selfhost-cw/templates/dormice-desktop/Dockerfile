# Dormice desktop base image: the fleet's active base (dormice-base:20261028,
# Ubuntu 24.04) plus an X11 desktop stack.
#
# Same rules as the fleet base image (Dormice repo images/Dockerfile):
#   - install into image paths, never /home/user (per-sandbox disk mounts
#     over it at runtime);
#   - keep the non-root user (uid 1000 "user") from the base as the runtime
#     user — only the apt layer runs as root;
#   - image references must stay repository:tag (digest pins are refused by
#     the fleet executor).
#
# Rollback of a fleet-wide switch: point baseImage back at
# dormice-base:20261028 (gateway settings); this tag can be deleted freely.

FROM dormice-base:20261028

USER root

# ---- X desktop stack (changes least) ----
# xvfb            virtual framebuffer X server (DISPLAY=:99 style usage)
# openbox         lightweight window manager
# x11vnc          VNC server attached to the live X display
# xterm           fallback terminal client for the desktop
# fonts           DejaVu (latin) + Noto CJK so Chinese UIs do not render tofu
# apt sources are re-pointed at USTC first: the fleet runs on a CN network
# and archive.ubuntu.com is slow there (sed is a no-op if already mirrored).
RUN sed -i 's|http://archive.ubuntu.com/ubuntu/|https://mirrors.ustc.edu.cn/ubuntu/|g; s|http://security.ubuntu.com/ubuntu/|https://mirrors.ustc.edu.cn/ubuntu/|g' /etc/apt/sources.list.d/ubuntu.sources \
 && apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      xvfb openbox x11vnc xterm fonts-dejavu-core fonts-noto-cjk \
 && rm -rf /var/lib/apt/lists/*

# Back to the base image's runtime identity (uid 1000 user, /home/user).
USER user
WORKDIR /home/user
CMD ["/bin/bash"]
