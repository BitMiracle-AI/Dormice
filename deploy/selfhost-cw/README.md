# Dormice 自托管部署（本仓库私有维护面）

> **宿主退役记录（2026-12-01，owner 直令）**：ln/cw 宿主（100.64.0.2，双代号混用——文件名用 cw、
> 早期文档用 ln，同一台机）dormice 停服、下线、数据清理完成（selfhost 执行）：systemd unit 五件删
> （dormice.service/dormice-gateway/dormice-metadata-firewall/dormice-registry + caddy 门面——
> Caddyfile 全文核实纯 dormice 面「Managed by Dormice」，非通用反代）+ /opt/dormice（1.1G）+
> /var/lib/dormice（空壳）清零；宿主验证 unit 残留 0、18477/18478/3676/3677 零监听、进程零；
> 宿主侧 Caddyfile 退役留档 /etc/caddy/Caddyfile.retired-20261201。本目录退役件三份
> （docker-daemon-cw.json / cw-install-preflight.sh / caddy-Caddyfile）随本记录从 HEAD 移除
> （git 历史可考）；**目录名 selfhost-cw 为历史遗留**，其余资产（templates 烘焙配方、
> docker-daemon-r730a02.json、build-base-image.sh 等）服务 r730a02 现役部署保留。
> 宿主退役后 fleet 部署面唯 r730a02（dormice.tun → gw@r730a02:18477 链路不受影响）。

> 上游 [BitMiracle-AI/Dormice](https://github.com/BitMiracle-AI/Dormice)：「Agent 沙箱界的
> SQLite」——自托管、E2B 协议兼容的沙箱平台。本目录是我们 fleet 的**部署事实源**：
> install.sh 的使用姿势、宿主机预置、网关反代、模板镜像构建资产、运维脚本与坑位实录。
> ⚠️ 官方唯一支持部署方式是宿主机 `install.sh`（Ubuntu/Debian x86_64, root），**非 Docker**
> ——它本身就是跑沙箱的基础设施（daemon 经宿主 Docker + gVisor runsc 起沙箱容器），
> 容器里再套它是 DinD+嵌套 gVisor，不可行。

## 部署档案

| 项 | 值 |
|---|---|
| 首次部署 | 2026-10-28 @ cw（100.64.0.2，Ubuntu 22.04 / Docker 27.4.1 / 94G RAM） |
| 迁移 | ✅ 2026-11-06 控制面 cw → r730a02（100.64.0.45，Docker 29.9.1）：gateway + fleet registry + node-1；域名已切 r730a02:18477；cw 转第二 node（等消费方端点切换完成，见文末迁移记录） |
| 域名 | `dormice.tun.fanmikeji.cn` → gateway-beikong nginx → `<host>:18477`（caddy 门面）→ `127.0.0.1:3677`（gateway） |
| 部署方式 | 官方 `install.sh --mirror cn`（幂等可重跑升级） |
| systemd 服务 | `dormice`（daemon 127.0.0.1:3676）、`dormice-gateway`（127.0.0.1:3677）、`dormice-registry`（fleet 镜像仓 TLS+htpasswd）、`caddy`（:18477 内网门面） |
| 数据 | `/var/lib/dormice`（daemon ledger + 沙箱磁盘 mnt/）、`/var/lib/dormice-gateway`、`/etc/dormice/env`（600，token）、`/etc/dormice/gateway.env`、`/etc/dormice/registry/` |
| token | `/etc/dormice/env` `DORMICE_API_TOKEN`（值不入库；消费方 env 与它一致；重新生成 = 删文件重跑 install.sh，须同步轮换所有消费方） |
| 网关 | **API 面不套网关 SSO**（e2b SDK 会死在 auth_request 闸机），自带 token 鉴权 + console 账号密码 |
| 导航站 | 卡片「Dormice」devtools 类（selfhosting-anything 仓库 MR !64） |

## 目录清单（文件 ↔ 主机路径）

| 本目录文件 | 主机路径 | 说明 |
|---|---|---|
| `caddy-Caddyfile` | `/etc/caddy/Caddyfile` | 内网门面，`:18477` + `remote_ip` 限源 |
| `sysctl-99-dormice.conf` | `/etc/sysctl.d/99-dormice.conf` | install.sh 每次重写 |
| `registry.yml` | `/etc/dormice/registry/registry.yml` | fleet registry 配置（LAN IP 遗留已注明） |
| `docker-daemon-cw.json` | `/etc/docker/daemon.json` | **cw 全文存档**（旧控制面时代） |
| `docker-daemon-r730a02.json` | `/etc/docker/daemon.json` | **r730a02 终态存档**（runsc/icc/live-restore/log-opts + 临时 insecure-registries 注记） |
| `gateway-nginx-dormice.tun.fanmikeji.cn.conf` | gateway-beikong `/etc/nginx/sites-available/…` | 唯一公网入口反代 |
| `env.example` / `gateway.env.example` | `/etc/dormice/{env,gateway.env}` | 键结构快照（值不入库） |
| `cw-install-preflight.sh` | — | 存量宿主机预置三件套（caddy 符号链接 / marker Caddyfile / inotify 提值） |
| `download-gvisor.sh` | — | gVisor 预置下载（本机代理执行，sha512 对拍 install.sh 常量） |
| `build-base-image.sh` | — | fleet base 镜像手动构建（ustc 源）+ 写 `DORMICE_BASE_IMAGE` |
| `register-template.sh` | — | 模板 list / register / sandboxes（gateway 机） |
| `templates/` | — | 模板镜像构建资产（见下） |

## 安装步骤（新宿主机）

```bash
# 0) gVisor 预置（墙内机器）：能出网的机器上执行，产物放目标机 /usr/local/bin/
bash download-gvisor.sh && scp runsc containerd-shim-runsc-v1 root@<host>:/usr/local/bin/

# 1) 存量宿主机预置（干净机器可跳过；:80 冲突/旧 inotify 调优按需）
sudo bash cw-install-preflight.sh 18477

# 2) 官方安装（幂等；u2g 失败重跑即可，实录跑了 4 遍才全绿）
curl -fsSL https://raw.githubusercontent.com/BitMiracle-AI/Dormice/main/deploy/install.sh | bash -s -- --mirror cn

# 3) fleet base 镜像（cn 网络 aliyun 慢，手动 ustc 构建 + 写 env，见脚本内注释）
sudo bash build-base-image.sh

# 4) 验收：dor doctor 全绿 + API 端到端（见下）
```

## 验收清单

- `dor doctor`：全 passed（含 3 个真实 gVisor 容器探针：metadata 屏蔽、uid 1000、sudo 提升）
- API 端到端：`acquireSandbox` → `execCommand` `print(6*7)` → `{"exitCode":0,"stdout":"42\n"}` → `destroySandbox` → `listSandboxes` 空
- 公网：`GET https://dormice.tun.fanmikeji.cn/console` 200（SPA）；`/e2b/api/` 401（E2B 面鉴权正常）
- **验收一律 GET**：`curl -I`（HEAD）打 `/console` 得 404 是 gateway 只注册 GET 的正常形态，勿误判

## 模板体系（注册制，非命名约定）

- `resolveImage = findTemplate(db, name)`，未注册直接 400；镜像名 `dormice-base-<template>`
  只是取名惯例。`registerTemplate` 同名幂等不 bump；**node check-in 才学到模板**——
  注册与 check-in 之间创建的 sandbox 会**静默 fallback** 到 fleet baseImage（踩过）。
- `acquireSandbox` **必须显式传 `template`**：省略时静默回落 base 镜像（响应 `template:null`，无报错）。
- 模板名约束 `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`，`base` 为保留名。
- 鉴权：admin 面与 api 面均收 `Authorization: Bearer <DORMICE_API_TOKEN>`；
  `x-api-key` 头实测 401。

| 模板 | 镜像 | 构建资产 |
|---|---|---|
| （fleet base） | `dormice-base:<date>` ~708MB | install.sh 内建（cn 网络用 `build-base-image.sh`） |
| `sci-desktop` | `dormice-base-sci-desktop-xfce:latest` ~97GB | `templates/dormice-sci-desktop/`（VENDOR.md 有大二进制清单） |
| `sci-desktop-acp` | `dormice-base-sci-desktop-acp:latest` ~98GB | `templates/dormice-sci-desktop-acp/`（FROM sci-desktop-xfce + ACP/CC 预置） |
| `desktop`（openbox） | 镜像已缺失（被 builder prune 连坐） | `templates/dormice-desktop/` |
| `ubuntu-desktop`（GNOME） | 镜像已缺失 | `templates/dormice-ubuntu-desktop/` |

### sci-desktop 镜像语义（重要）

- **`/home/user` 是运行时 bind mount**（`/var/lib/dormice/mnt/<uuid>`）：镜像层放进
  `/home/user` 的任何文件在沙箱里不可见（空卷覆盖）。出厂配置走应用侧运行时注入
  （如 clawsgo `hostview.mjs` 幂等写入），镜像铁律「不碰 /home/user」。
- 交付铁律：build 启动即锁 context；交付前「镜像 vs repo md5 对拍」；
  大 context build 用两段式（rsync 落盘 + 目标机本地 build），`tar -cf - | ssh docker build -`
  流式在 1.2GB context 下会卡死。
- 层拆分纪律：RUN 无层内续传（断电/中断全层重跑），重件独立成层
  （QGIS ~1.5GB 一层、rq1-5 每层一批）；vendored 二进制 COPY 进上下文 build 不出网。

## 消费方接线（迁移/轮换 token 时同步改）

| 消费方 | env 变量 | 值（迁移前 → 后） |
|---|---|---|
| clawsgo 生产（clawsgo-prod-app） | `DORMICE_ENDPOINT` | `http://100.64.0.2:18477` → `http://100.64.0.45:18477` |
| openma dormice 实例（r730 `~/openma-dormice`） | `DORMICE_ENDPOINT` | 同上 |
| oma-bench（r730 `~/oma-bench/.env.dormice`） | `DORMICE_ENDPOINT` | 同上 |

接线契约要点：`.env` 三变量 `DORMICE_ENDPOINT / DORMICE_API_TOKEN / DORMICE_FREEZE_AFTER_SECONDS`；
acquire 幂等唤醒 = 引擎账本 + 休眠唤醒（freeze 600s）；destroy+acquire = 重建（**全重置**，
无保 home 端点）；休眠态不采样（exec 会唤醒）。

## 坑位精选（全文见 selfhosting-anything `ops-audit.md` 与 self-host-deploy skill 案例）

1. **gVisor 无 cn mirror**：storage.googleapis.com 直连不可达 → 本机代理预置（`download-gvisor.sh`）。
2. **inotify 前置校验诚实拒绝**：旧 `99-inotify.conf`（2048）排序在后会覆盖 8192 → 改旧文件值。
3. **base image `[skip]` 只认 env 文件**：本地有镜像但 `gateway.env` 没写 `DORMICE_BASE_IMAGE`
   照样重 build；且 `--mirror cn` 的 aliyun apt 层实测 66KB/s → 手动 ustc 构建（4 倍速）。
4. **icc:false 影响面**：只 DROP 默认桥 `docker0↔docker0`；compose 自定义网络（br-xxx）不受影响；
   开启前确认 `live-restore: true`（重启 dockerd 容器全活）。
5. **wire 协议字段**：`acquireSandbox` body 是 `name`（非 SDK 的 `userKey`）；`execCommand`
   的 `command` 是字符串（shell 行）非 argv 数组。
6. **console 首开**：粘贴 API token 证明所有权 + 设置日常账号密码；token 不落文档。
7. **caddy 三冲突预置**：`:80` 被占 → `:18477`；`/usr/local/bin/caddy` 缺 → symlink；
   marker `# Managed by Dormice` 保 Caddyfile 不被 installer 改写；**不要 `admin off`**
   （reload 走 2019 管理口）。站点地址必须写 `:18477`（Host 通配），写完整 URL 会按
   Host 匹配导致网关流量 404。

## 回滚（cw 原部署）

swapoff + fstab 删行；删 `/etc/sysctl.d/99-dormice.conf` + `99-inotify.conf` 回 2048；
daemon.json icc 改回 + restart；`systemctl disable --now dormice dormice-gateway dormice-registry caddy`
+ 删四个 unit；删 `/opt/dormice` `/var/lib/dormice*` `/etc/dormice`；网关删 conf。
gVisor（`/usr/local/bin/runsc*` + daemon.json runtimes）按需一并清。

## 迁移记录（2026-11-06 cw → r730a02）

**终态**：控制面（gateway + fleet registry + node-1）在 r730a02；cw 已降级为第二 node ✅（`--node-id cw`，
门面 :18478 → daemon 3676，2026-11-06 17:08 入网，双节点调度实测通过）；域名
dormice.tun 不变，唯一入口 r730a02:18477。

**关键步骤**（细节见 selfhosting-anything ops-audit.md 2026-11-06 段）：

1. **预置**：gVisor 二进制 cw 内网拷贝（sha512 对拍 install.sh 常量）；base 镜像平移；daemon.json
   合并（保留 .45 原 mirrors + 新增 runsc/icc/live-restore/log-opts，原文件备份）——**live-restore 先于
   installer 落位**，此后 docker 重启不再杀容器。
2. **安装**：install.sh 版本钉死 771dc1c 本地上传（不赌 ghfast）；预写 gateway.env 的
   DORMICE_BASE_IMAGE 触发 `[skip] exists`（防 aliyun 慢速重 build，实测生效）；`--registry-addr
   100.64.0.45:5000`（修掉 cw 时代 registry 绑 LAN IP 的遗留）。首跑因 env 半成品 token 不一致中止
   （设计内），token 平移后重跑即绿。
3. **token/端点**：token 从 cw env 经 ssh 管道直写 .45（零落盘零回显），消费方只改端点 IP。
4. **模板迁移**：大模板镜像经「一次性 registry 容器（cw 127.0.0.1:5001）+ socat 转发
   （192.168.3.30:5002）」分发——**绕开 docker save 对 97GB/31 层大镜像的可复现 futex 死锁**
   （cw Docker 27.4.1 实证：28 分钟读 21KB；小镜像正常）。push 底座层跨仓库自动去重
   （acp 镜像仅传 1 个 npm 层）。落地后 `registerTemplate` + E2E 探针（acquire→exec 双 bin→destroy）。
5. **网络坑（fleet 通用）**：两机同交换机（ARP 直达）但 Tailscale table 52 学到 192.168.3.0/24
   子网路由，把 LAN 流量劫进隧道形成非对称黑洞——双侧 `ip route replace <对端LAN IP> dev eno1
   src <本机LAN IP> table 52`（/32 压过 /24，重启失效需重加）后恢复 0.23ms 千兆线速。管理面走
   r730 跳板（headscale ACL 限源，非 ufw）。

**遗留**：cw 侧 /32 补丁路由重启失效；.45 daemon.json 的临时 insecure-registries 待下次 docker
restart 前移除；旧 fleet 账本归档于 cw `/var/lib/dormice.legacy-20261106`（实测仅 1.7G，回滚窗口后
删）；cw Caddyfile 的 :18477 旧门面块待择期删除（目标进程已停，无害）。

**节点化两坑**：①gateway 机转 node 的官方路径 = 先 stop+disable 旧 gateway/registry + 旧 env 挪开
（installer 会拒绝在原 gateway 机上跑 --role node）；②daemon 防孤儿安全检查——空账本撞现存沙箱
容器拒启，需按 `docker ps -a --filter label=dormice.sandbox` 精确移除旧容器；Paused gVisor 容器
rm -f 可能报 no exit event/zombie，处理后再删。
