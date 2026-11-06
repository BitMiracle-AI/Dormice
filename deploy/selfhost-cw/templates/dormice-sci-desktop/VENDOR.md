# vendored 大二进制清单 —— 不入 git，构建前按本清单取回并核对 md5

构建 `dormice-base-sci-desktop-xfce` 镜像前，把下列文件放回 `dormice-sci-desktop/`
对应位置（`wheels/` 三件是 rq4 层缓存命中的**关键构建资产**，丢失 = sdist 重编
约 2.5h，其中 pythia8mc 单包 C++ 编译 ~80 分钟）。权威副本常驻部署机 build 上下文
（如 `cw:~/sci-desktop-ctx/`），内网 `scp` 取用即可；外网获取命令附后。

## 清单（md5，2026-11-06 校验）

| 文件 | 大小 | md5 | 来源 |
|---|---|---|---|
| `fiji-latest-linux64-jdk.zip` | 673M | `a3315e764433169eeb3f0a4f70c5b8af` | imagej.net latest（顶层 `Fiji/`，启动器 `fiji`） |
| `IGV_2.19.8.zip` | 37M | `5cc1e061bb0a57705fb9960c990f1f74` | Broad data 服务器（IGV 官方发 Broad，非 GitHub releases） |
| `google-chrome-stable.deb` | 139M | `5dde941d565d874e9db1f017e7817948` | dl.google.com 官方 deb 直装 |
| `julia-1.12.7-linux-x86_64.tar.gz` | 277M | `af50ed9a5e87ce8a7d2ea91a312108ee` | julialang 官方 tar（官方精确版本） |
| `themes-bundle.tar` | 62M | `67aaa6bf52fa7c177fc415668ff82c76` | 本机预打包：WhiteSur-Light GTK 主题 + MacTahoe 图标主题（release tarball + 各自 install.sh 产物） |
| `wheels/prysm-0.21.1-py2.py3-none-any.whl` | — | `b471d0f20b2bc8e7a9148a40f5b6e301` | 干净容器预 build（prysm 的 setup.py 在脏 metadata 环境下 egg_info 全站扫描即炸，wheel 装法绕过） |
| `wheels/pymaster-3.0.1-cp312-cp312-linux_x86_64.whl` | — | `be82ae04402ebc4a7a914e56b2a908fe` | 同上，干净容器预 build |
| `wheels/pyradiomics.tar.gz` | — | `7d75513b2ed57cb34f61960a920d273d` | 同上（file:// 安装） |

## 外网获取（cn 网络实测沉淀）

- 大文件 `curl` 单线程走代理 ~0.25MB/s 且 rc=18 截断 → 用 `aria2c -x8 -s8 -k1M`
  （`.aria2` 控制文件续传），决定性。
- Fiji：tuna 镜像**无** Fiji（imagej 目录不存在）；IGV：Broad data 服务器直下。
- `themes-bundle.tar` 无公网单一来源，按上表注记本机重打包；重打包后 md5 会变，
  构建以文件存在为准、md5 仅作版本指纹。
- wheels 三件丢失时的抢救路径：从旧镜像层 `docker cp` 捞回（历史实证可行），
  或干净容器内 `pip wheel` 预 build。

## 交付铁律

镜像 build 启动即锁 context，构建数小时中改 repo 不进镜像——交付前
「镜像 vs repo md5 对拍」是固定步骤；修复 = 重跑 build（缓存命中尾层秒级）。
