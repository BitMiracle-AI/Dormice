# Dormice scientific desktop image — XFCE edition (official-parity rebuild).
# 官方实机核验（docs/15 §6）：官方桌面 = XFCE4（xfwm4/xfdesktop/xfce4-panel/xfce4-session/
# xfsettingsd + Thunar）+ x11vnc + websockify，底部 Dock 是 xfce4-panel 第二实例。
# 本镜像 FROM fleet base（不带 GNOME 层——XFCE 轻核，内存省给科研计算）：
#   - apt 层1 小件：XFCE 组件清单 + x11vnc + dbus-x11 + jre + CJK/emoji 字体
#   - apt 层2 QGIS 独立层（最重件 ~1.5GB，断电只重跑这层）
#   - vendored Fiji / IGV（COPY 进上下文，build 不出网）
#   - pip venv JupyterLab（/opt/jlab，pip 多源回退）
#   - 手写 .desktop 三件（官方同款命名 clawsgo-jupyterlab.desktop）
#   - XFCE 系统级配置 → /etc/xdg/xfce4/xfconf/（双 panel + 壁纸；镜像铁律不碰 /home/user）
# 铁律同 fleet base：install into image paths only；uid1000 user 为运行时身份。

FROM dormice-base:20261028

USER root

# 多源回退脚本（issue#5：apt/pip 去单点源；sh 调用无需 exec 位，策略见脚本头注释）
COPY apt-install.sh pip-install.sh /usr/local/bin/

# 层1：XFCE 组件清单（非元包——不拖 screenshooter/power-manager 等可选件）
RUN sh /usr/local/bin/apt-install.sh \
      xfwm4 xfce4-panel xfdesktop4 xfce4-session xfce4-settings xfce4-notifyd \
      thunar xfce4-terminal xfce4-appfinder \
      x11vnc xterm dbus-x11 \
      default-jre unzip zip \
      fonts-noto-cjk fonts-noto-color-emoji \
      adwaita-icon-theme

# 层2：QGIS（最重件独立层）
RUN sh /usr/local/bin/apt-install.sh \
      qgis octave gimp inkscape openscad \
      avogadro saods9

# 层2b：官方 .desktop 清单对应的 apt 科研应用（cw apt-cache 批量验证可得性后入选；
# texmacs/gdl/qucs-s/cellprofiler/cytoscape/viewmol noble 无 apt 包或 USTC 源缺，归 Tier 3）
RUN sh /usr/local/bin/apt-install.sh \
      python3-pymol fastqc audacity xcrysden xmedcon sigviewer gabedit gdis fityk \
      chemtool cloudcompare vlc maxima wxmaxima gnuplot paraview meshlab librecad \
      rasmol garlic \
 && rm -rf /var/lib/apt/lists/*

# Fiji：imagej.net latest（顶层 Fiji/，启动器 fiji；旧版 fiji-* 兼容分支保留）
COPY fiji-latest-linux64-jdk.zip /tmp/fiji.zip
RUN unzip -q /tmp/fiji.zip -d /opt \
 && { mv /opt/Fiji /opt/fiji 2>/dev/null || mv /opt/fiji-* /opt/fiji; } \
 && rm /tmp/fiji.zip

# IGV：Broad 2.19.8
COPY IGV_2.19.8.zip /tmp/igv.zip
RUN unzip -q /tmp/igv.zip -d /opt \
 && mv /opt/IGV_* /opt/igv \
 && rm /tmp/igv.zip

# JupyterLab：isolated venv（pip 多源回退）
RUN python3 -m venv /opt/jlab \
 && PIP_BIN=/opt/jlab/bin/pip sh /usr/local/bin/pip-install.sh install jupyterlab

# R（apt noble 4.3.x；官方 4.6.1 的 CRAN 仓库接入复杂，版本差异记录 docs/15）
RUN sh /usr/local/bin/apt-install.sh r-base-core \
 && rm -rf /var/lib/apt/lists/*

# Julia 1.12.7（官方精确版本，vendored tar）
COPY julia-1.12.7-linux-x86_64.tar.gz /tmp/julia.tar.gz
RUN mkdir -p /opt/julia \
 && tar -xzf /tmp/julia.tar.gz -C /opt/julia --strip-components=1 \
 && rm /tmp/julia.tar.gz \
 && ln -sf /opt/julia/bin/julia /usr/local/bin/julia

# pip sdist 构建工具链：官方 freeze 有编译型科研包在 cp312 无预编译 wheel，需源码
# 构建；官方 build 侧有完整编译链+本地 wheel 缓存（freeze 中 @ file:///var/cache/
# clawsgo-dl/），此处补齐等价物。实测沉淀：gfortran(apexpy)/GSL(agama,Corrfunc)/
# cmake(BoltzTraP2)；fftw/suitesparse/nlopt 为同类高频依赖预置，减少试错轮次
RUN sh /usr/local/bin/apt-install.sh \
      gfortran libopenblas-dev liblapack-dev libgsl-dev cmake pkg-config patchelf \
      libfftw3-dev libsuitesparse-dev libnlopt-dev \
      libgdal-dev libgeos-dev libproj-dev \
 && git config --system --add url."https://gh-proxy.com/https://github.com/".insteadOf "https://github.com/" \
 && rm -rf /var/lib/apt/lists/*

# pip 科研栈全量重放：官方 freeze 2459 包（11 条 file:// 本地 wheel 行剔除）。
# 5 层拆分——RUN 无层内续传，断电只重跑当前层；pip 多源回退（aliyun→ustc→tuna→官方）。
COPY requirements/part1.txt /tmp/rq1.txt
RUN sh /usr/local/bin/pip-install.sh install --ignore-installed -r /tmp/rq1.txt
COPY requirements/part2.txt /tmp/rq2.txt
# rq1 传依赖(cdlib→pulp)装的是 pulp 最新版(API 断代),rq2 的 GridCalEngine 在
# egg_info 阶段 import pulp 即炸(LpStatusOptimal 缺失实证);此层先钉回官方 freeze
# 版本,再进 rq2。PuLP 本体钉版在 rq2 line 11
RUN sh /usr/local/bin/pip-install.sh install --ignore-installed PuLP==3.3.2
RUN sh /usr/local/bin/pip-install.sh install --ignore-installed -r /tmp/rq2.txt
# espei 移出 rq2 单独 no-deps 装：官方 freeze 物理矛盾（emcee==3.1.6 vs espei 需 emcee<3），
# 官方多批次安装掩盖；espei 的运行依赖 pycalphad 在 rq4 有覆盖
RUN sh /usr/local/bin/pip-install.sh install --ignore-installed --no-deps espei==0.9.1
# odc-stac 同 espei 模式：硬依赖 pystac-ext-* 22 个包为官方私有 wheel（公网 PyPI
# 不存在，剔除实证 No matching distribution），--no-deps 保核心 pystac 可用
RUN sh /usr/local/bin/pip-install.sh install --ignore-installed --no-deps odc-stac==0.5.3
# rq3 前补图形栈 dev 库：pangocairo/cairo 类 sdist 走 pkg-config 探测（缺失实证）；
# 插 rq2 之后保 rq1/rq2 缓存。libgirepository1.0-dev 为 PyGObject 类包常伴依赖
RUN sh /usr/local/bin/apt-install.sh \
      libpango1.0-dev libcairo2-dev libgirepository1.0-dev \
 && rm -rf /var/lib/apt/lists/*
COPY requirements/part3.txt /tmp/rq3.txt
RUN sh /usr/local/bin/pip-install.sh install --ignore-installed --use-deprecated=legacy-resolver -r /tmp/rq3.txt
COPY requirements/part4.txt /tmp/rq4.txt
# 本地预 build wheel（agama 模板复用）：prysm 的 setup.py 在脏 metadata 环境下
# egg_info 全站扫描即炸（见下），wheel 装法无 metadata 生成阶段，直接绕过
COPY wheels/ /tmp/agwheel/
# rq4 前清理残缺 dist 元数据：--ignore-installed 反复覆盖装会留下 METADATA 缺
# Name 的孤儿 dist-info，setuptools setup_requires 全站扫描遇到 name=None 即炸
# （TypeError: expected string or bytes-like object 实证，任何 setup.py 包触发）
RUN for d in /usr/local/lib/python3.12/dist-packages/*.dist-info; do \
      [ -f "$d/METADATA" ] && grep -q "^Name:" "$d/METADATA" || rm -rf "$d"; done; true
RUN SETUPTOOLS_SCM_PRETEND_VERSION=0.21.1 sh /usr/local/bin/pip-install.sh install --ignore-installed --use-deprecated=legacy-resolver -r /tmp/rq4.txt
# torch +cpu 三件为 aliyun pytorch-wheels 直连 URL（PyPI 无 +cpu 轮子，索引回退帮不到它），
# 同属固定 URL 单点：先逐源抓取（aliyun → download.pytorch.org 官方）并 sha256 校验落盘
# /tmp/pywheels/，rq5 内改指 file://；两源字节同源，哈希兜底防投毒
RUN mkdir -p /tmp/pywheels \
 && for spec in \
      "torch-2.13.0+cpu-cp312-cp312-manylinux_2_28_x86_64.whl 4ca4a9394b0c771238a4f73590fdbbc4debad85ed0fa63d026ae1b085da7d6e2" \
      "torchaudio-2.11.0+cpu-cp312-cp312-manylinux_2_28_x86_64.whl 2354248848d06a9ae1e7a12165f800f0dda7df60ecac9fca892322b722b922c0" \
      "torchvision-0.28.0+cpu-cp312-cp312-manylinux_2_28_x86_64.whl b545d46f4d2f9d30381281cf22874bfe1d32a8a7b0ee8396fccde89f30c6a9d9" \
    ; do \
      set -- $spec; whl="$1"; sum="$2"; ok=""; \
      for base in https://mirrors.aliyun.com/pytorch-wheels/cpu https://download.pytorch.org/whl/cpu; do \
        echo "[pywheels] $whl ← $base"; \
        if curl -fsSL --connect-timeout 10 --max-time 3600 -o "/tmp/pywheels/$whl" "$base/$whl" \
           && echo "$sum  /tmp/pywheels/$whl" | sha256sum -c - >/dev/null 2>&1; then \
          ok=1; break; \
        fi; \
        rm -f "/tmp/pywheels/$whl"; \
      done; \
      [ -n "$ok" ] || { echo "[pywheels] $whl 全源失败" >&2; exit 1; }; \
    done
COPY requirements/part5.txt /tmp/rq5.txt
# rq5 前补 GTK3 dev 栈：wxPython 的 wxWidgets configure 探测 GTK+>=3.0（缺失实证
# "checking for GTK+ - version >= 3.0.0... no"）；插 rq4 之后保 rq1-4 缓存
RUN sh /usr/local/bin/apt-install.sh libgtk-3-dev \
 && rm -rf /var/lib/apt/lists/*
RUN sh /usr/local/bin/pip-install.sh install --ignore-installed --use-deprecated=legacy-resolver -r /tmp/rq5.txt

# dock 官方九件套（对齐官方 dock：Finder/Chrome/终端/TextEdit/Pages/Numbers/
# Keynote/Acrobat/Calculator——macOS 原型命名，Exec 映射真实 Linux 应用；
# launcher 与图标见 dock-launchers/ dock-icons/）：
# Chrome 官方 deb 直装（Tier 3 转正，deb 145MB 本机代理下载不入 git）；
# LibreOffice 三件 = Pages/Numbers/Keynote 的内脏；
# mousepad/galculator/evince 为 TextEdit/Calculator/Acrobat 内脏
COPY google-chrome-stable.deb /tmp/chrome.deb
RUN sh /usr/local/bin/apt-install.sh \
      /tmp/chrome.deb \
      libreoffice-writer libreoffice-calc libreoffice-impress \
      libreoffice-style-sukapura \
      mousepad galculator evince xarchiver \
 && rm -f /tmp/chrome.deb && rm -rf /var/lib/apt/lists/*

# 手写启动器（官方同款 clawsgo- 前缀惯例）+ Big Sur 官方壁纸 + XFCE 系统级配置
COPY clawsgo-jupyterlab.desktop fiji.desktop igv.desktop /usr/share/applications/
COPY assets/clawsgo-sci-wallpaper.jpg /usr/share/backgrounds/clawsgo-sci-wallpaper.jpg
COPY etc-xdg/xfce4/xfconf/xfce-perchannel-xml/ /etc/xdg/xfce4/xfconf/xfce-perchannel-xml/
COPY etc-xdg/gtk-3.0/gtk.css /etc/xdg/gtk-3.0/gtk.css
COPY dock-icons/ /usr/share/icons/clawsgo-dock/
COPY dock-launchers/ /usr/share/applications/

# macOS 化妆主题层（对齐官方：WhiteSur GTK/xfwm4 交通灯 + MacTahoe 图标主题
# 白色圆角 squircle 统一 + LibreOffice Sukapura 彩色图标）。themes-bundle.tar
# 65MB 不入 git（*.tar 已 ignore），本机由 release tarball + MacTahoe install.sh 预打包
COPY themes-bundle.tar /tmp/themes.tar
RUN mkdir -p /tmp/thb /usr/share/themes /usr/share/icons \
 && tar -xf /tmp/themes.tar -C /tmp/thb \
 && mv /tmp/thb/WhiteSur-Light /usr/share/themes/ \
 && mv /tmp/thb/MacTahoe /usr/share/icons/ \
 && rm -rf /tmp/thb /tmp/themes.tar

# LibreOffice 出厂 profile（关首启 Tip of the Day 弹窗 + Release Notes/donate
# 横幅 + Sukapura 彩色图标）——⚠️ 不在镜像层放：/home/user 是 dormice 运行时
# bind mount（/var/lib/dormice/mnt/<uuid>），镜像内该路径的所有文件被空卷覆盖
# （2026-11-02 四轮沙箱实证：build 时 COPY/RUN 进 /home/user 的 profile 永远
# 不可见）。注入点在 server/lib/hostview.mjs 的 XFCE 锚点段（运行时幂等写入，
# 沙箱截图实证零弹窗零横幅）。镜像层只负责 libreoffice-style-sukapura 包。

# 层尾：TeX 中文出版链（clawsgo#69，2026-11-06）。置尾保前方 QGIS/Fiji/IGV/jlab/themes
# 全层缓存；--no-install-recommends 控体积（~600MB-1GB）。tectonic 不进镜像（离线
# texlive 确定性优先）；xelatex 走 ctexart 中文样张验收。
RUN sh /usr/local/bin/apt-install.sh \
      texlive-xetex texlive-lang-chinese latexmk \
 && rm -rf /var/lib/apt/lists/*

# keke-design 设计规范参考库(keke#617)。keke-design-subset/ 由预取步骤按 VENDOR.md
# 「keke-design-subset」节产出(固定提交号 + MANIFEST.sha256 核对),**不入 git**。
# 只读参考库放 /opt/keke-design 系统路径;不要放进 /home/user——运行时 bind mount 会
# 盖掉构建产物(2026-11-02 四轮沙箱实证,见本文件上方既有注释)。
COPY keke-design-subset/ /opt/keke-design/

USER user
WORKDIR /home/user
CMD ["/bin/bash"]
