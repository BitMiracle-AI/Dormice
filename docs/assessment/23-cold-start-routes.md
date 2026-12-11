# #23 沙箱冷启 ≤1s 三路线可行性评估

> 评估单产出（issue #23，2026-12-10）。owner 方向令：沙箱冷启 ≤1s；本单先行已拍板（html-plan-1211 决策页，2026-12-11）。
> 本文**只评估不落地**：不改挂载形态、不升级 runsc、不碰任何宿主/daemon.json/模板——那些是后续落地单，候 owner 亲批。
>
> 证据两级标注：
> - **【实证】**：有可回查来源（仓内代码行、生产日志、issue note、gVisor 官方 commit/release/博客）。
> - **【推断】**：基于机制的推理，未经本环境实测；落地前必须由埋点或实验证实/证伪。

## 0. 现状与证据链

### 0.1 生产分段（create 路径）

| 段 | 生产实测（12-05 三新箱） | 代码位置 |
| --- | --- | --- |
| image（`ensureImage`） | 89–125ms | `DockerExecutor.create` |
| disk（sparse 文件 + `mkfs.ext4` + `mount -o loop,discard` + chown） | 128–150ms | `provisionDisk` |
| prefill（HOME 预填 / overlay） | 96–157ms | `prefillHomeFromImage` |
| **launch** | **6299–8852ms** | `launchContainer` |

【实证】数字来源：任务书 Context（生产 `create … ready in` 日志行，2026-12-05）。

### 0.2 一个改写假设的事实：create 路径的 loop 挂载不在 launch 段里

【实证】读 `packages/server/src/executor/docker.ts`：ext4 loop 挂载发生在 `provisionDisk`（`execa('mount', ['-o', 'loop,discard', …])`），即**已测得 128–150ms 的 disk 段**；`launchContainer` 内部只有：

1. `ensureImage`（第二次；create 段刚查过，本地 socket 一次 image inspect）
2. 计算 binds：`activeHomeMount` + `persistentBinds`（宿主侧 lstat/mkdir/chown）
3. `docker.createContainer`（仅 dockerd：容器对象 + 容器层；**此时不调 runsc**）
4. `container.start()`（dockerd → containerd → `containerd-shim-runsc-v1` → `runsc create` + `runsc start`：gofer、sentry 启动、bind/rootfs overlay 挂载，以及 dockerd 侧网络沙箱建立）
5. `setOomGroup`（写一个 cgroup 文件）

且 **launch 之后没有任何就绪探活**：`container.start()` 返回即视为就绪。

因此「launch 6–9s 的大头在 ext4 loop 挂载」这一说法需要修正为：**loop 挂载动作本身不在 launch 里（已单独测到 ~140ms）**；盘挂载形态若影响 launch，只可能经由第 4 步——runsc 在启动时把 loop 挂载点作为 bind（gofer/directfs）接进沙箱的成本。【推断】

### 0.3 外部锚点：runsc 本体生命周期 ~308ms

【实证】keke 外调实测 runsc 本体生命周期约 308ms（keke #1025 note 66623）。
【实证】gVisor 官方基准（commit 947e20e7f，`OCI/CreateRestore/cap=1core`）：`runsc create` 18.2ms、端到端 total 40.3ms。

【推断】6.3–8.9s 与 0.3s 之间差了 **6–8.5s**，这些时间不在 runsc 自身的 boot 里，而在以下一个或多个位置（按嫌疑排序，全部待埋点证实）：

- **dockerd 侧 `container_create`**：容器层准备（overlay2 snapshot），在镜像大或容器数多时变慢；dockerd 的全局锁在高容器数下排队（仓内已有先例：2026-10-09 北京生产 2,600 容器 list 耗时 88s，见 `stop()` 注释）。
- **dockerd 侧网络**：`HostConfig` 未设 `NetworkMode`，走默认 bridge——每次 start 建 veth + iptables 规则，iptables 锁在大量容器下是已知慢点（容器 start 中由 libnetwork 完成，计入 `container_start`）。
- **shim/runsc 在本宿主的实际表现**：R730 无 KVM、systrap 平台；`root:self,size=10g` 自备 rootfs overlay 的 filestore 文件建立；`Init: true`（docker-init）；9p/lisafs 下的 bind 接入。keke 的 308ms 是否与生产同参数（同 bind、同 overlay 注解、同网络）未核实。

### 0.4 本单埋点（测量先行件，已随本 MR 落地）

`launchContainer` 经 `LaunchTimer` 逐步打点，走 executor 既有 log 通道（daemon 接线进 pino，mixin 携单调 `seq`）：

```
sandbox.launch.step {sandboxId, trigger, step, durationMs, outcome, seq}
sandbox.launch      {sandboxId, trigger, steps:{...}, totalMs, outcome, seq}
```

| step | 含义 | trigger |
| --- | --- | --- |
| `disk_mount` | `ensureMounted`（重建路径的 loop 挂载） | start |
| `home_overlay` | `ensureHomeOverlayForStart` | start |
| `image` | 第二次 `ensureImage` | create/start |
| `binds` | `activeHomeMount` + `persistentBinds` | create/start |
| `container_create` | `docker.createContainer`（纯 dockerd） | create/start |
| `container_start` | `container.start()`（dockerd 网络 + shim + runsc create/start） | create/start |
| `oom_group` | `setOomGroup` | create/start |

失败步记 `outcome: 'error'` 后原样抛出，汇总行照落（`outcome: 'error'`）。纯日志，零行为变更。

**部署后第一件事**：取 ≥10 次出生的 `sandbox.launch` 行，看 6–9s 落在 `container_create` 还是 `container_start`。这一个分叉决定了下文三条路线的优先级（见 §4）。

---

## 1. 路线 A：盘挂载形态优化

### 1.1 机制

现状【实证】：sandbox 盘 = sparse 文件 → `mkfs.ext4` → `mount -o loop,discard` 到 `mnt/<id>`，再以 Docker bind（`…:/home/user` 及 `~/.dormice` 下的持久目录）进容器；runsc 把 bind 作为 gofer 文件系统暴露（`logSessionMounts` 记为 `9p`）。容器根文件系统由 runsc `--overlay2` 的每容器注解 `dev.gvisor.flag.overlay2=root:self,size=10g` 决定（`OVERLAY_ANNOTATION`）。

可替代形态：

| 形态 | 说明 |
| --- | --- |
| A1 直卷 | sandbox 盘直接作为块设备/文件交给 runsc（不经宿主 loop + gofer），例如 EROFS/ext4 镜像由 sentry 直接挂载 |
| A2 rootfs overlay 介质 | `root:self` → `root:memory`（tmpfs，计入内存）或 `root:/某宿主目录`，改变容器层 filestore 的建立成本 |
| A3 directfs/gofer 参数 | directfs 默认开启；调 gofer 侧挂载/文件 IO 路径 |
| A4 宿主挂载换形态 | loop ext4 → 目录 + 项目配额（xfs/ext4 project quota），省掉 loop 设备 |

### 1.2 改动面

- A2：仅改 `launchContainer` 的注解值——一行代码，但影响容器层的语义（`root:memory` 把容器层算进内存额度，`/tmp`、`/opt` 写入吃内存）。
- A1/A3：runsc 参数，属于 `daemon.json` runtimeArgs（install.sh 注册）或每容器注解（仅 allowlist 内的 flag 可覆盖）——**宿主配置面，落地需 owner 亲批**。
- A4：`provisionDisk`/`ensureMounted`/`teardownDisk`/`growDisk`/`exportDisk`/`importDisk` 全链路换形态，加上存量盘迁移。改动最大。

### 1.3 风险

- 【实证】loop+ext4 是「超卖」的物理基础（sparse 文件只占实际写入），2026-07-08 基准称最坏税 ≈ 0（`provisionDisk` 注释）；A4 会动 export/import/grow 的语义，回归面大。
- 【推断】A1 让 sentry 直接解析不可信的盘镜像（内容由沙箱控制），扩大 sentry 攻击面；EROFS 只读，不适合可写 HOME。
- 【推断】A2 的 `root:memory` 改变内存记账，可能触发更多 OOM；容器层写满由 10g 磁盘上限变成内存上限。

### 1.4 预期收益与验证方法

- 【实证】loop 挂载本身已测得在 disk 段（~140ms），**不在 launch 内**。A4 的上限收益约 100ms 级，远不够 ≤1s 所需的 5–8s 削减。
- 【推断】只有当埋点显示 `container_start` 占大头，**并且**在 a02 上对照实验（同镜像，分别去掉 home bind、改 `root:self`→`root:memory`/`none`）出现秒级差异时，A1–A3 才有意义。
- 验证：埋点上线后，在非生产节点（或 a02 的维护窗）用 `docker run --runtime=runsc` 手工复现四组对照（有/无 bind × 两种 overlay 介质），每组 ≥10 次，比 `container_start` 的 p50/p95。**当前结论：A 不是首选，等数据。**

---

## 2. 路线 B：runsc 升级 + checkpoint/restore

### 2.1 机制

两层：

- **B1 纯升级**（20260622.0 → 20261130.0 或更新）：拿到区间内的启动路径优化与可观测性（runsc boot 计时、`PERF:` 日志前缀），并为 B2、C 准备前提。
- **B2 checkpoint/restore 冷启**：先 boot 一个「黄金」沙箱并 `runsc checkpoint`；新箱用 `runsc restore` 从快照起，跳过 boot + 应用初始化。20261102.0 起 restore 默认 `--background`：kernel 状态加载完即返回，内存页在后台按需加载。

【实证】官方博客《checkpoint/restore》（gvisor/gvisor `website/blog/2026-11-12-checkpoint-restore.md`，release-20261102.0、**systrap 平台**、2 GiB 应用内存）：

| 场景 | 2018 式压缩单文件 | 2024 非压缩并行 | 2024+ `--background` |
| --- | --- | --- | --- |
| 慢盘（~450MB/s） | 5,106ms | 5,067ms | **939ms** |
| 页缓存热 | 651ms | 322ms | **71ms** |

注意：这些数字是**恢复到应用可运行**的耗时，不含 Docker/containerd 的编排开销。博客原文也提醒：`--background` 不会让盘变快，恢复后立即读全部内存的应用仍要等盘。

### 2.2 版本差清单（release-20260622.0 → release-20261130.0）

> **本节与 #24（runsc 升级实施单）共享**：#24 直接复用此清单做升级评估与回归面圈定；更新本节时同步 #24。
>
> 来源与覆盖度【实证】：
> - 20260817.0 → 20261130.0：GitHub Releases（`https://github.com/gvisor/gvisor/releases`）逐版 release notes，共 15 个 tag：20260817.0、20260831.0、20260907.0、20260914.0、20260921.0、20260928.0、20261005.0、20261012.0、20261019.0、20261026.0、20261102.0、20261109.0、20261116.0、20261123.0/.1/.2、20261130.0。
> - 20260622.0 → 20260817.0：该区间没有 GitHub Release 条目；用 compare API（`release-20260622.0...release-20260817.0`）对照，共 386 commit，**API 只列出前 250 条，剩余 136 条未对照**——#24 落地前须用 `git log release-20260622.0..release-20260817.0` 补全。
> - 每条后面的括号是上游 commit 短 sha，可在 `https://github.com/gvisor/gvisor/commit/<sha>` 回查。

#### 2.2.1 启动路径 / 冷启相关

| 版本 | 条目 | 对本单的意义 |
| --- | --- | --- |
| ≤20260817.0 | `runsc boot`: Do not re-exec when possible (f2f760bd4)；`runsc gofer`: Do not re-exec when possible (3c97958d3) | 启动少一次 re-exec |
| ≤20260817.0 | Preallocate host kernel FD table before Sentry boot (0bb1666bb) | 启动路径优化 |
| 20260817.0 | **`runsc boot`: Add startup timer instrumentation** (5c6c63e02) | runsc 内部逐阶段计时（chroot、capabilities、mounts…），**正好补上本单埋点到 `container_start` 内部的下一级分解**；现役 20260622.0 没有 |
| 20260817.0 | Spawn subprocesses in target cgroup with `clone3(CLONE_INTO_CGROUP)` (f737bb92f) | 子进程直接进目标 cgroup |
| 20261012.0 | Avoid pinning copied mount trees during sandbox startup (04c849db9) | 启动期挂载树；prewarmer 成为 `gvisor-bin` 必需件（打包注意） |
| 20261012.0 / 20261019.0 | Precompile seccomp programs in parallel (7486f3a24)；runsc: cache OCI seccomp programs by profile hash (8e8cc9d9b)；20261026.0 Speed up seccomp precompilation by 50% (d5d791888) | seccomp 编译是启动成本的一部分 |
| 20261102.0 | **`runsc create`: Boot the sandbox asynchronously** (947e20e7f) | 路线 C 的前提，见 §3 |
| 20261102.0 | Start the gofer with GOMAXPROCS bounded by its cgroup and capped at 8 (0cf7325e4) | 大核数宿主（R730）上 gofer 启动/调度开销 |
| 20261102.0 | proc, sys, kernfs: lazily populate /proc/sys and /sys/devices/system/cpu (8a719e832) | 官方基准：checkpoint −13.8% geomean，state 文件 −31%，start 基本持平 |
| 20261102.0 | Release the startup heap to the host once the sandbox is idle (6bb4d1893) | 闲置沙箱的 sentry 匿名内存约 −20%（利于密度，不影响启动时延） |
| 20261130.0 | Prefix all performance-impacting log messages with "PERF:" (d6f0d4762) | 排障 |

#### 2.2.2 checkpoint/restore 相关

| 版本 | 条目 |
| --- | --- |
| ≤20260817.0 | hostinet: support checkpoint/restore (9d2d13b05)；Fix the checkpoint/restore of shared host backed volumes (fc507be3c)；Support multi path filesystem checkpoint (fc74ee2bb) |
| 20260817.0 | Support checkpoint and restore to have separate pages for filesystem；Support combined restore of full snapshot and filesystem snapshot |
| 20261005.0 | Support passed descriptors in create and restore (490148c39)；Bound checkpoint readiness with its context；stateio: limit concurrent page restore copies |
| 20261019.0 | runsc: join a restored container's namespaces by path；Hand checkpoint files to the sandbox through a read-only mount；Run post-resume work asynchronously on checkpoint --leave-running (232543d3b) |
| 20261026.0 | pgalloc: throttle background page loading until the kernel and filesystems are restored (30cec7d69)；Keep restore readers within the CPU budget；Record the sandbox's CPU features in checkpoint metadata |
| **20261102.0** | **Default runsc restore to `--background` and `--direct-io=auto`** (d0f7ca889)——restore 在 kernel 加载完后返回，页面后台读入，`runsc wait --restore` 可等加载完成；checkpoint `--exclude-committed-zero-pages` 默认开启 |
| 20261102.0 | pkg/state, runsc: switch default state engine to graph (6e6276344)；runsc: add `--state-engine` flag；Don't count time spent checkpointed in CLOCK_MONOTONIC；Calibrate the clocks during restore；mm: don't wait for whole large pmas for internal mappings in bg restore |
| 20261109.0 | runsc: ignore tmpfs size= in mount options annotations on restore；vfs: preserve empty mount tables across restore；Keep half-closed TCP sockets readable across restore；Checkpoint open filesystem configuration and mount descriptors |
| 20261123.0 | runsc: fail background restore on page load errors (#16423, a20b3f980) |
| 20261130.0 | `runsc checkpoint`: Wait for the sandbox to be stopped (#17781) |

#### 2.2.3 netstack 传输吞吐 / 时延相关

| 版本 | 条目 |
| --- | --- |
| ≤20260817.0 | tcp: prevent CUBIC ACKs from reducing cwnd (5f8c66e26) |
| 20261005.0 | netstack: drain all packets from GRO buckets on Flush (f5e3f6030)；tcp: Fix segment leak when TIME-WAIT reuse fails to enqueue |
| 20261012.0 | tcp: preserve CUBIC ACK growth credit (1a12268af)；tcp: consume Reno ACK credit before growing cwnd (2f1ecd8af)；Inherit TCP_NODELAY / explicit congestion control on accepted sockets |
| 20261026.0 | Send full TCP segments without waiting for ACKs |
| 20261102.0 | tcp: remember the advertised receive window；tcpip/stack: don't presize neighbor caches |
| 20261109.0 | Restart the TCP retransmission timer after SACK repairs the oldest data；tcp: add 2ms to TLP timeouts for multi-segment flights；tcp: Use SYN cookies after shrinking a listener's backlog |
| 20261116.0 | tcp: retry a contended endpoint after serving its queued peers (5d6ca5025，修复持续 TCP 负载下的挂死)；tcp: keep receive memory charges above 2 GiB representable |
| **20261123.0** | **tcp: Delay ACKs so that responses can carry them** (#17082, ecba2b322)：请求/响应流量的纯 ACK 段数减半，向 Linux 行为对齐；tcp: allocate the SACK scoreboard tree on first use |
| 20261123.1 | tcp: bound how many zero-payload segments an endpoint will queue (#17118) |
| 20261130.0 | netstack: end a lingering close when the peer acknowledges the FIN (#16787) |

【推断】这些条目改善的是沙箱内网络吞吐/尾时延（与 keke TTFT 的下载/安装段相关），**不改善冷启**。

#### 2.2.4 升级风险条目（#24 必读：本仓有直接交互）

| 版本 | 条目 | 与本仓的交互 |
| --- | --- | --- |
| 20260831.0 | runsc: allow killing a container in the Created state | 与 C 路线的 create/start 语义相关 |
| 20260831.0 | Replace the experimental --mount-cgroup-v2 flag with in-sandbox-cgroup | flag 改名；本仓未用，确认 daemon.json 无此项即可 |
| 20261019.0 | shim: report OOM-killed containers as 137 under the systemd cgroup driver | `exitOf` 的 OOM 判定（本仓依赖 `State.OOMKilled` + liveness），需回归 |
| 20261102.0 | cgroup2fs: add memory.oom.group | 沙箱**内部**的 cgroupfs；本仓写的是宿主侧 scope 的 `memory.oom.group`（`setOomGroup`），不冲突，但要回归 |
| 20261116.0 | Fix cgroup pids.max enforcement and parsing (173505fa3) | 【实证】改动只在 sentry 内部的 cgroupfs（`pkg/sentry/fsimpl/cgroupfs`、`pkg/sentry/kernel`），**不影响**本仓经 `PidsLimit`/`docker update` 设置的宿主侧 pids 上限；沙箱内程序读写自己 cgroup 的 pids.max 时行为会变 |
| 20261116.0 | Confine the sandbox to a device cgroup (c0c0c2dd6) | 宿主侧 runsc/cgroup：给沙箱 cgroup 挂设备白名单（cgroup v2 下为 BPF 程序）；本仓不向沙箱透传设备，预期无影响，需回归 OOM/冻结/`docker update` 用例确认 |
| 20261123.1 / 20261130.0 | Isolate Sentry and gofer into a cgroup namespace (#17904) | 本仓从宿主 scope 目录读 cgroup 计数（`cgroupEvents`/`cgroupSwap`）、写 oom.group；namespace 隔离理论上不改变宿主侧路径，需实测确认 |
| 20261123.1 / 20261130.0 | **Enable `--oci-seccomp` by default** (#17846) | **行为面变化**：OCI spec 里 Docker 默认 seccomp profile 开始在 sentry 内生效，可能拦截沙箱内以前放行的 syscall；启动成本上游称多数 profile <2ms（548951dd6）；需评估是否在 daemon.json 显式 `--oci-seccomp=false` 保持现状 |
| 20261012.0 | fix(runsc): clear stale state when updating overlay2 | 本仓用 `dev.gvisor.flag.overlay2` 注解，需回归 rootfs 上限 |
| 20261012.0 | prewarmer 成为 `gvisor-bin` 必需件（04c849db9） | install.sh 只装 `runsc` + `containerd-shim-runsc-v1` 两个二进制，须核对官方发行包形态是否变化 |

### 2.3 改动面

- B1：`deploy/install.sh` 的 `GVISOR_RELEASE` + 两个 sha512 pin；宿主二进制替换；回归面见 §2.2.4。**生产面，归 #24，owner 亲批**。
- B2（大）：Docker 的 checkpoint 是 experimental 特性（需 dockerd `experimental: true`），且 restore 是「从 checkpoint 启动**同一个**容器」的语义；「一份黄金快照恢复成 N 个新沙箱」需要绕过 Docker 直接调 `runsc restore`，或通过 containerd/shim 层定制。还要处理：
  - 每个沙箱自己的盘（bind 路径不同）与快照里文件系统状态一致；
  - 网络身份（IP/MAC）与快照不同；
  - 环境变量、hostname、随机数种子、时钟（上游已有 clock 校准）；
  - 快照与 runsc 版本、CPU 特性绑定（20261026.0 起记录 CPU features）。

### 2.4 风险

- 【推断】B2 等于重写 executor 的出生路径，绕开 Docker 后要自管 containerd/shim/网络的生命周期，与 crash-only 和对账（reconciler 依赖 Docker 容器列表）冲突，工作量是月级。
- 【推断】快照复用带安全风险：同一快照恢复出的沙箱共享内存初始状态（ASLR 布局、随机数池），需要在恢复后重新播种。
- 【实证】`--oci-seccomp` 默认化与沙箱设备 cgroup 是确定会改变的行为（§2.2.4）。

### 2.5 预期收益与验证方法

- B1【推断】：对 6–9s 的直接收益有限（runsc 本体只有 ~0.3s），**最大的价值是 5c6c63e02 的 boot 计时**——把 `container_start` 再分解一层，让 A/C 的判断有据可依。
- B2【实证+推断】：官方 2 GiB 应用在 systrap 平台慢盘 939ms、页缓存热 71ms——**runsc 这一侧**能进 1s；但 Docker 编排开销（若埋点证实是 6s 的主体）不会因 restore 消失。若改为绕过 Docker 直调 runsc，才可能整体 ≤1s。
- 验证：
  1. #24 升级后，在 a02 开 `--debug-log` 取 runsc boot timing，与本单 `container_start` 对照，得到「Docker 侧 vs runsc 侧」的精确拆分；
  2. B2 PoC：在非生产机用 `runsc checkpoint`/`runsc restore`（不经 Docker）恢复一个基础镜像沙箱，测 restore→首个 exec 可用的耗时，比对 939ms/71ms 的官方数字在 R730 上能否复现。

---

## 3. 路线 C：create 异步启动

### 3.1 机制

【实证】20261102.0 `runsc create: Boot the sandbox asynchronously`（947e20e7f）：`runsc create` 把尽可能多的 boot 工作放到后台，boot 期间的错误改在 `runsc start` 时报告，让调用方的工作与 gVisor 的 boot 并行。官方基准（1 core）：

| 步骤 | 之前 | 之后 |
| --- | --- | --- |
| create | 18.24ms | 7.10ms（−61%） |
| restore/start | 16.40ms | 23.18ms（+41%，时间被挪到这里） |
| **total** | **40.28ms** | **33.91ms（−15.8%）** |

### 3.2 与就绪信号的配合

- 【实证】本仓 `launchContainer` 在 `container.start()` 返回后不做探活，第一个 exec/writeFiles 就是事实上的就绪检查。
- 【推断】Docker 的 `start` 同步调用 shim 的 create + start，所以 async create 带来的并行窗口只存在于 shim 内部的 create 与 start 之间——Docker 不会在这段空隙里做我们的工作。要真正把「我们的工作」（如 prefill、writeFiles 准备）与 boot 并行，需要：
  - 把 `container_create` 与 `container_start` 拆开，中间穿插我们自己的步骤（本仓已经分两步调用，但目前两步之间没有可并行的工作）；或
  - 把 prefill 等步骤挪到 `container.start()` 之后、首个 exec 之前，并接受「boot 错误在 start 时才暴露」带来的错误分类变化（`classifyLifecycleError`）。
- boot 失败时机后移：以前 create 失败的情况变成 start 失败，`launchContainer` 的 409/404 错误分支不受影响，但 start 失败后的容器残留（Created 状态）要靠 reconciler 清理（20260831.0 起 runsc 允许 kill Created 状态的容器）。

### 3.3 改动面

- 前提是 B1 升级（≥20261102.0）。
- 本仓代码：若只是升级，零改动（Docker 透明）；若要做并行化，改 `create()` 的步骤顺序 + 错误分类。

### 3.4 风险

- 【推断】收益量级是毫秒（官方 total −6.4ms），和 6–9s 的问题差了三个数量级。
- 【推断】错误上报时机后移会改变 lifecycle 的错误归因（create vs start），需要回归 `lifecycleMetrics` 的错误分类与 e2e 出生失败用例。

### 3.5 预期收益与验证方法

- 【推断】**单独作为冷启手段收益可忽略**（≤ 十几毫秒）；升级后自动获得，不需要独立落地单。
- 验证：随 #24 升级后看 `container_start` 的 p50 是否有可见变化（预期在噪声内）。

---

## 4. 结论与落地单拆分建议

### 4.1 结论

1. 【实证】launch 6–9s 不是 loop 挂载动作本身（在 disk 段，~140ms），也不太可能是 runsc boot 本体（~308ms 外部实测，官方基准几十毫秒）。
2. 【推断】最大嫌疑是 **Docker 编排层**（`container_create` 的容器层准备 / `container_start` 里的 bridge 网络建立 / 高容器数下 dockerd 排队）。本单埋点上线后用一组数据即可判定。
3. 三路线排序（暂定，候数据定稿）：
   - **B1 升级（#24）优先**：顺带拿到 runsc boot 计时，并且是 B2、C 的前提；风险条目已在 §2.2.4 列清。
   - **A 盘形态**：仅当数据指向 `container_start` 且对照实验出现秒级差异时才立项。
   - **C 异步 create**：随 B1 免费获得，不单独立项。
   - **B2 快照恢复**：唯一有望在 runsc 侧进 1s 的路线，但需要绕开 Docker，工作量月级，建议在 Docker 侧开销查清后再决定。
4. 【推断】范围外但值得 owner 知晓：如果 Docker 侧开销被证实是主体，**预建壳池**（提前 create+start 未分配的壳，acquire 时只做绑定）或 **`NetworkMode` 优化**（如 none + 自管网络）可能比 A/B/C 更直接；需另开评估。

### 4.2 拆分建议

| # | 单子 | 内容 | 依赖 | 状态 |
| --- | --- | --- | --- | --- |
| 23-1 | 埋点部署 + 数据采集 | 本 MR 合入后随 CI 部署窗上线；每节点取 ≥10 次出生（create）+ ≥5 次重建（start）的 `sandbox.launch` 行，出 p50/p95 分段表 | 本 MR | **TBD**：数据表待部署后填入本文 §0.4 |
| 23-2 | 分叉判定 | 按 23-1 结果判定主体在 `container_create` / `container_start` / 其他 | 23-1 | **TBD** |
| #24 | runsc 升级 | 20261130.0（或评估时的最新稳定版）；回归 §2.2.4 全部条目；升级后开 boot timing 采一轮 | 23-1（建议先有基线） | 已建单；版本差清单与本文 §2.2 共享 |
| 23-3 | Docker 侧优化评估（若 23-2 指向 Docker） | 网络模式、容器层准备、dockerd 排队；含预建壳池方案 | 23-2 | **TBD**（视 23-2 结果决定是否开单） |
| 23-4 | 盘形态对照实验（若 23-2 指向 `container_start`） | 路线 A 四组对照，非生产机 | 23-2、#24 | **TBD** |
| 23-5 | 快照恢复 PoC | 路线 B2，非生产机直调 runsc，测 R730/systrap 上的 restore→首 exec 耗时 | #24 | **TBD**（owner 视 23-2/23-3 结果决定是否投入） |

所有落地单都涉及生产面（宿主配置、runsc 版本、出生路径），按铁律须 owner 亲批，并在 ops-audit.md 留痕。
