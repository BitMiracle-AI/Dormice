# #24 runsc 升级评估与预检（netstack 吞吐 B 路线）

> 评估单产出（issue #24，2026-12-17）。owner 已拍 B 路线：runsc `release-20260622.0` → `release-20261130.0`。
> 本文**只评估不落地**：未 ssh a02、未下载替换任何二进制、未改 daemon.json / 模板 tag / CI variables、未改 `deploy/` 现有脚本。生产升级候 owner 亲批窗口。
>
> **证据等级降级：release notes 缺失区间。** GitHub Releases 只覆盖 `20260817.0` 起（23 条，至 `20261214.0`）；`20260622.0 → 20260810.0`（7 个版本）与 `20260824.0` 无 release notes，且部分已有 notes 只列标题。本文版本差改以 **gVisor git log 逐 commit 映射首发 release** 为准（主线 1840 个 non-merge commit，`git merge-base --is-ancestor` 逐 tag 判定）。缺 notes 区间的条目标 `[git-log]`。
>
> 证据两级标注（沿用 `scripts/audit/23-cold-start-routes.md` 惯例）：
> - **【实证】**：有可回查来源（仓内代码行、gVisor commit / 源码 / release bucket 实拉）。
> - **【推断】**：基于机制的推理，未经本环境实测；落地前必须由 §3 验证预案证实/证伪。
>
> 与 #23 的关系：`scripts/audit/23-cold-start-routes.md` §2.2 是「与 #24 共享」的版本差清单（启动/检查点/netstack/风险四类）。本文**不复抄**，只补其缺口（0622→0817 区间 136 commit、接收侧逐条适用性、打包形态变化）并订正两处版本号（见 §1.4）。

## 0. 结论先行

1. **吞吐**：两版本 TCP 缓冲常量与自动调优开关**完全一致**（min 4KB / default 1MB / max 4MB，`TCPModerateReceiveBufferOption=true`，SACK 开）【实证】。4MB 窗口在 300ms RTT 下理论上限仍 ≈13MB/s，**缓冲上限解释不了 ~100KB/s**。升级能改变的是**接收窗口动态 / ACK 与 RTT 病理 / RX 路径**（§1.1 的 9adc33f2、89a4c497、ecba2b32 等）——这些是「可能命中」而非「必然命中」，升级后的吞吐结果是**证伪实验**，不是保证【推断】。
2. **启动面兼容性复核（订正 #23 Why 节「无破坏性启动面变更」）**：flag 面**无删除**，`--allow-suid`、overlay2 annotation、systrap 默认均原样可用【实证】；但存在**一处默认语义翻转**——`--oci-seccomp` 默认 `false → true`（548951dd，20261130.0），会让 Docker 默认 seccomp profile 在 sentry 内生效【实证】。**建议升级窗内 runtimeArgs 显式加 `--oci-seccomp=false`**，把变量收敛到 netstack 单一维度（§2.1.2）。
3. **打包形态变化（#23 未覆盖的大项）**：自 `20260831.0` 起 release bucket **不再发布独立 `runsc` / `containerd-shim-runsc-v1`**，只发 `gvisor.tar.{bz2,zstd}`；且 runsc 运行期**必须**在 `<runsc 所在目录>/gvisor-bin/` 找到 sidecar 二进制并做版本对齐校验【实证】。⇒ `download-gvisor.sh` / `install.sh` 的 `${BASE}/runsc` 对 20261130 **直接 404**，升级不是「改两个常量」，而是「换下载形态 + 版本化目录」（§2.2）。
4. **窗口与回滚**：推荐「版本化不可变目录 `/opt/gvisor/release-YYYYMMDD.N/` + daemon.json `path` 指向 + `systemctl reload docker`」。**Dormice daemon 无需重启**；dockerd 只 reload 不 restart；回滚 = path 指回 0622 目录再 reload【推断，待 staging 证实 reload 语义】（§2.3）。
5. **箱代际**：切换只影响**切换后启动的 sandbox 进程**（新建 + stopped 唤醒）；frozen/active 箱保留旧 sentry 直到下次 stop，且 `stop_after_seconds IS NULL` 的箱可能**永不换代**。吞吐探针必须在切换后**新建**的箱里跑（§2.4）。

## 1. 版本差清单（netstack 传输吞吐相关，逐条带首发 release）

**方向前提**：pypi 下载场景里沙箱 netstack 是 **TCP 接收端**。发送端拥塞控制（cwnd/CUBIC/RACK 发送逻辑）对下载基本不适用；相关的是**接收窗口与自动调优、ACK 策略、RTT 估计（驱动接收缓冲自动调优）、RX 分发路径**。

**链路前提【实证】**：两版本默认链路分发器都是 fdbased **RecvMMsg**；`--gvisor-gro` 默认 false；网络 flag 默认值全同（`gso=true` / `software-gso=true` / `rx-checksum-offload=true` / `tx=false` / `num-network-channels=1`）。⇒ PacketMMap、Readv、GRO 相关修复**不在我们的路径上**。

### 1.1 接收侧（与下载直接相关）

| commit | 首发 release | 内容 | 对我们的适用性 |
| --- | --- | --- | --- |
| 9adc33f2 | 20260727.0 `[git-log]` | tcp: anchor ACK-derived time measurements to ingress time——负载下 RTT 被处理延迟抬高；修 RACK、SRTT/RTO、**接收端 RTT（`receiver.updateRTT` 改用 `rcvdTime`，驱动接收缓冲自动调优）**、CUBIC HyStart。修 gvisor#9778，引 tailscale#9707（吞吐退化） | **高**：接收缓冲自动调优以 RTT 为节拍，RTT 被高估 ⇒ 窗口增长被拖慢。落在 notes 缺失区间，#23 未列 |
| 8f6f546a | 20261012.0 | tcp: update TS.Recent from a zero-window probe | 中：零窗口场景 PAWS/时间戳一致性 |
| 89a4c497 | 20261102.0 | tcp: remember the advertised receive window——窗口缩放低位截断导致**零窗口重开失败**（窗口卡死） | **高**：若存在「窗口关上后迟迟不开」的停顿，这是直接候选 |
| c451fa7d | 20261109.0 | report duplicate data below the cumulative ACK（DSACK） | 中：让对端（Fastly 等）正确识别伪重传、少做无谓降窗 |
| 3c02ab48 | 20261109.0 | keep cwnd when probing a closed receive window | 低（对端是发送者；对我们回传方向有效） |
| 51b6df1b | 20261109.0 | first zero-window probe on deadline | 低–中 |
| 38d67a0f | 20261116.0 | receive memory charges above 2GiB representable | 低（大内存边界） |
| 5d6ca502 | 20261116.0 | retry a contended endpoint after serving queued peers（processor 公平性；持续负载下 hang） | 中：多连接并发下载时的接收处理饥饿 |
| ecba2b32 | 20261123.0 | **tcp: Delay ACKs so that responses can carry them**（#17082）。最多延迟 40ms，但**未确认数据 >1 个满段时立即 ACK**；新增 flag `--tcp-delayed-ack=enabled\|disabled`（仅 runtimeArgs，不可 annotation 覆盖）与指标 `/netstack/tcp/delayed_acks` | 中：批量接收每 2 段仍立即 ACK，loopback 吞吐不变；但小请求-响应（Nagle write-twice）会多等 ~40ms。§3 做 A/B |
| caac5dea | 20261123.0 | lazy SACK scoreboard | 低–中（CPU） |
| 601097c2 | 20261123.0 | skip flow parsing with one worker（RX CPU −10%） | 中：我们 `num-network-channels=1`，正好命中单 worker 路径 |
| 1325ee6d | 20261130.0 | avoid temporary receive-buffer allocations（RX 路径） | 中（CPU / GC 压力） |
| 44cb4f58 | 20261130.0 | bound zero-payload segments queued | 低（防御性） |
| 84708bc9 | 20261130.0 | lingering close ends on FIN ACK | 低（连接收尾） |

**未变【实证】**：TCP 缓冲常量（`MinBufferSize=4KB`、`DefaultSendBufferSize=DefaultReceiveBufferSize=1MB`、`MaxBufferSize=4MB`）、接收缓冲自动调优开关、SACK 默认开启——两版本源码逐字一致。

### 1.2 发送侧（只影响上传 / 沙箱作为服务端回传）

| commit | 首发 release | 内容 |
| --- | --- | --- |
| 5f8c66e2 | 20260817.0 | CUBIC: ACKs don't reduce cwnd |
| c7b62dc0 | 20260921.0 | RACK clock resolution |
| 1a12268a, 2f1ecd8a, 52fc849e, 8d7493b5, 6915fb68 | 20261012.0 | 拥塞控制 / 重传修正批 |
| 7c8d7811 | 20261019.0 | 发送路径修正 |
| b143d86c, 4d0adbc3, 776b86bc | 20261026.0 | **Send full TCP segments without waiting for ACKs** 等 |
| 0ef892cc, 450dd777 | 20261102.0 | 发送路径修正 |
| 9df20cfc, f790ba3e, 33a1870d | 20261109.0 | 发送路径修正 |
| 77908db3, 74952bf9 | 20261116.0 | 发送路径修正 |
| 3a7cef10 | 20261123.0 | 发送路径修正 |

【推断】这批对 pypi 下载无直接作用，但对「沙箱内 git push / 上传产物」可能有可观提升，验证预案可顺带测一项上传。

### 1.3 链路 / MTU

| commit | 首发 release | 内容 | 适用性 |
| --- | --- | --- | --- |
| 1c131346 | 20260824.0 `[git-log]` | DinD MTU | 低 |
| 043dd69c | 20260914.0 | Readv 分发器修正 | **不适用**（我们是 RecvMMsg） |
| f5e3f603 | 20261005.0 | GRO drain | **不适用**（GRO 关） |
| 679d20c1 | 20261109.0 | veth/loopback 使用配置的 MTU | 中：需在 §3 核对箱内 `ip link` MTU 与 docker bridge 一致 |
| dec1b826 | 20261116.0 | PacketMMap 修正 | **不适用** |
| 53e36dde | 20261130.0 | bridge MTU | 中：同上 |

### 1.4 对 #23 §2.2 的订正与补充

- #23 把 #17118 记为 `20261123.1`：该版本是 release 分支 cherry-pick（`20261123.1/.2` 不是 `20261130.0` 的祖先）；主线等价 commit 是 **44cb4f58，首发 20261130.0**。我们的目标版本已包含。
- #23 把 5f8c66e2 记为「≤20260817.0」：精确首发即 **20260817.0**。
- #23 记「0622→0817 区间 136 commit 未核」：本文已按 git log 补齐，netstack 相关只有 9adc33f2（接收侧，高相关）与 5f8c66e2（发送侧）。各版本主线 commit 数：0706:52 / 0714:22 / 0721:50 / 0727:61 / 0803:30 / 0810:52 / 0817:41 / 0824:51 / 0831:88 / 0907:18 / 0914:43 / 0921:61 / 0928:83 / 1005:118 / 1012:151 / 1019:130 / 1026:153 / 1102:159 / 1109:134 / 1116:135 / 1123.0:85 / 1130.0:123。
- #23 **未提**打包形态变化（§2.2）与 9adc33f2。

## 2. 升级预检

### 2.1 启动面兼容性复核

我们的启动面【实证】（`packages/server/src/executor/docker.ts` ~L2954 HostConfig；`deploy/selfhost-cw/docker-daemon-r730a02.json`）：
- daemon.json：`runtimes.runsc.path=/usr/local/bin/runsc`，`runtimeArgs: ["--allow-suid"]`，`live-restore: true`，`icc: false`。
- 每箱：`Runtime: runsc`（`DORMICE_DOCKER_RUNTIME` 默认）、`Init: true`、`NanoCpus/Memory/PidsLimit`、annotation `dev.gvisor.flag.overlay2=root:self,size=${ROOTFS_LIMIT_GB}g`、Binds（HOME 挂载 + persist），**无 SecurityOpt、无 Sysctls**。
- 平台：a02（R730，无 KVM）→ systrap。

#### 2.1.1 未变 / 兼容项【实证：两版本 `runsc/config/config.go`、`flags.go`、`runsc/specutils` 源码对比】

| 面 | 结论 |
| --- | --- |
| flag 删除 | **无**。新增 19 个：boot-times-log, character-device-policy, dump-goroutines-signal, gofer-network-namespace, in-sandbox-cgroup, inode-numbers, landlock, netgofer, network-proxy-path, profile-heap-rate, rdmaproxy, sandbox-creation-cpu-policy, sandbox-lifecycle-cpu-policy, shared-root, sidecar-release-enforcement-policy, signal-unkillable-policy, state-engine, tar-timestamp-resolution, tcp-delayed-ack |
| `--allow-suid` | 保留，语义同 |
| overlay2 annotation | `dev.gvisor.flag.overlay2` 仍在 overrideAllowlist；`checkOverlay2` 逐字一致；`root:self,size=Ng` 解析同 |
| `--platform` | 默认仍 systrap（新增 `auto` 选项，不影响默认） |
| 网络 flag 默认 | 全同（见 §1 链路前提） |
| CPU 策略新 flag | `sandbox-creation-cpu-policy` 默认 uncapped；`sandbox-lifecycle-cpu-policy` 默认 max(4×,1000m)，**只作用于 checkpoint/restore/teardown（应用不在跑时）**——不影响稳态吞吐，也不卡创建 |
| 持久化状态 JSON | 只做加法：Container 加 `GoferPidIdentity`(omitempty)；Sandbox 加 `PidIdentity`/`NetgoferPid`/`CPULimits`/`Creating`/`FSRestore`/`NoRootContainer`，`MountHints` 换类型为 `sentryapi.PodMountHints` |
| 控制 RPC | controller 重构（类型迁至 `runsc/boot/sentryapi`、`pkg/sentry/control/controlapi`），`containerManager.Pause/Resume/ExecuteAsync/Wait/...` 方法名仍在 |

#### 2.1.2 默认语义变化（需决策 / 需观察）

| 变化 | 来源 | 影响 | 建议 |
| --- | --- | --- | --- |
| **`--oci-seccomp` 默认 false→true** | 548951dd，20261130.0（`.1` 分支 cherry-pick #17846） | 我们**不传 SecurityOpt**，Docker 会把默认 seccomp profile 写进 OCI spec；0622 下 runsc 忽略它，1130 下在 sentry 内**强制执行**。可能打断 userns/unshare 类负载（chromium 沙箱、bubblewrap、部分 `clone` flag）【推断】 | **升级窗内 runtimeArgs 加 `--oci-seccomp=false`**，保持行为等价、只变 netstack。注意 annotation 只能**开启**（`checkOciSeccomp`），关闭只能走 runtimeArgs。是否长期开启另起单（见「未决」U3） |
| Sentry/gofer 进 cgroup namespace | e8a5b7c6，20261130.0 | 宿主 cgroup2 缺 `nsdelegate` 时打 SECURITY 警告；我们 daemon 读 `/sys/fs/cgroup/system.slice/docker-<id>.scope/{memory.events,pids.*,memory.reclaim}` 是**宿主侧路径**，不受箱内 cgroupns 影响【推断】 | §3 冒烟核对 OOM 计数、pids、memory.reclaim 读写仍正常；grep 一次 SECURITY 警告 |
| Host-FS seccomp 分级 / mount 守卫 | 5993a708/985dc5ec（尚无选择器启用）；d970bf54（拒绝 OCI mount option 中的逗号、directfs 守卫） | 我们 Binds 无逗号 option；gofer 现役 lisafs【推断】 | 冒烟覆盖 HOME 挂载 + persist bind |
| shim 迁 task v3 | 2e4e7f04 | **不适用**：Docker 走 runc v2 shim + `BinaryName=runsc`，不用 `containerd-shim-runsc-v1` | — |
| #23 §2.2.4 已列 | in-sandbox-cgroup 改名、OOM 137 shim 上报、cgroup2fs `memory.oom.group`、pids.max 修正、device cgroup（c0c0c2dd6，20261116.0）、清理残留 overlay2 状态 | 同 #23 | 冒烟覆盖 OOM 退出码与 pids 上限 |

**复核结论**：#23 Why 节「无破坏性启动面变更」在 **flag 语法面成立**，在**默认语义面不成立**（oci-seccomp 翻转 + 打包形态强制 sidecar）。加 `--oci-seccomp=false` 并按 §2.2 部署 sidecar 后，启动面可视为兼容。

### 2.2 打包形态变化：tarball + `gvisor-bin/` sidecar（升级步骤的结构性前提）

【实证：release bucket 实拉 + gVisor 源码】
- `20260817.0` 是最后一个发布独立 `runsc` / `containerd-shim-runsc-v1` 的版本（cd03d017 移除单文件产物；`20260824.0` 无任何产物）。`20260831.0` 起只有 `gvisor.tar.bz2` / `gvisor.tar.zstd` 及其 `.sha512`。
- `20260831.0` 起 runsc 需要磁盘上的 sidecar；内嵌回退默认禁用（1ce5950e / 9fa0af4a / b479fb9e），`20261012.0` 彻底移除（dad1591f）；`gvisor-sentry-prewarmer` 为必需项（04c849db9，20261012.0）。
- sidecar 目录解析：`filepath.Join(filepath.Dir(EvalSymlinks("/proc/self/exe")), "gvisor-bin")`；`GVISOR_SIDECAR_BINARIES_DIR` 可覆盖（测试用）。版本对齐强制（7c71cb14；`--sidecar-release-enforcement-policy`，默认 `IF_RELEASE_BUILD`；env `GVISOR_ENFORCE_RELEASE`）。
- `release-20261130.0` tarball（85,102,136 字节，last-modified 2026-12-02）内容：

```
runsc                                   19,644,180
containerd-shim-runsc-v1                24,315,052
gvisor-bin/gvisor_sentry                56,313,500
gvisor-bin/checkpointgofer
gvisor-bin/runsc-metric-server
gvisor-bin/runsc-netgofer
gvisor-bin/runsc-fd-parking
gvisor-bin/gvisor-sentry-prewarmer
gvisor-bin/gvisor-proc-umounter
```

- tarball sha512（bucket 发布值，本文实拉核对）：
  - `gvisor.tar.bz2`：`8f8f9763dc3dc7df0962ad1cd694d06542154f9b56bfc5d385d94efb698a55e5bef9835841840f173725c3a8f029c33d786f6902225dbd05edeb5984fa2c2a55`
  - `gvisor.tar.zstd`：`8550a08e09926743e0973073ee0b15d2af3fb32e749dbf4b892c7cd76bdd9d5f57c43faffb602bd8e663c5c4004505c1e11281790fbbbe3fa00b5f34e4604aaf`
- 现役 0622 pin 复核：bucket `runsc.sha512` 与 `download-gvisor.sh:16` / `install.sh:83` 的 `6df95d09…6de4e` 一致【实证】。

**推论**：
1. `download-gvisor.sh:19,29-30` 与 `install.sh:416-417` 的 `${BASE}/runsc` 对 20261130 **404**。
2. **原地替换 `/usr/local/bin/runsc` 单文件无效**：新 runsc 会去找 `/usr/local/bin/gvisor-bin/`。
3. **已装目录不可变**：sentry 运行中若其二进制所在目录被改写/删除，`/proc/self/exe` 指向已删除 inode，sidecar 解析会坏。⇒ 用版本化目录，旧版本保留不动。

推荐布局：

```
/opt/gvisor/release-20260622.0/runsc                 # 现役二进制复制一份（sha512 = 6df95d09…）
/opt/gvisor/release-20261130.0/runsc
/opt/gvisor/release-20261130.0/containerd-shim-runsc-v1
/opt/gvisor/release-20261130.0/gvisor-bin/...
```

### 2.3 a02 升级窗口与回滚路径

#### 2.3.1 Docker 怎么调用 runsc【实证：daemon.json 归档 + Docker 行为】

Docker 对 `runtimes.runsc` 使用 **runc v2 shim，`BinaryName` = runsc 路径**（不用 `containerd-shim-runsc-v1`）。配置了 `runtimeArgs` 时 dockerd 在 `/var/lib/docker/runtimes/` 生成一个包装脚本把参数拼上。之后**每一次** create/start/exec/pause/resume/kill/state/delete 都是 shim fork 一次 runsc CLI，CLI 再通过控制 socket 与该箱的 sentry 通信。

⇒ 关键事实：**换的是「之后调用的 CLI」，不是正在跑的 sentry**。运行中的箱继续跑旧 sentry；对它们的后续生命周期操作由**新 CLI ↔ 旧 sentry** 完成（跨版本控制面，§2.1.1 静态判断低风险，未实测 → 「未决」U1）。

#### 2.3.2 两种切换方式

| 方式 | 动作 | dockerd | 风险点 |
| --- | --- | --- | --- |
| **A（推荐）daemon.json path 指向版本化目录** | `runtimes.runsc.path` → `/opt/gvisor/release-20261130.0/runsc`；`runtimeArgs` → `["--allow-suid","--oci-seccomp=false"]`；`systemctl reload docker`（SIGHUP，`runtimes` 属可热重载项） | **reload，不 restart** | reload 后包装脚本被重写；已在跑的 shim 下一次调用走旧还是新二进制**未证实**（U2）。回滚动作与升级对称 |
| B 原子 symlink | `/usr/local/bin/runsc` 换成指向版本化目录的 symlink（`ln -sfn` + `mv -T` 原子替换） | 无需 reload | 所有旧代箱的后续 CLI 调用**立即**走新 runsc；`runtimeArgs` 若要加 `--oci-seccomp=false` 仍需 reload，等于没省 |

**为何推荐 A**：变更面是一份声明式 daemon.json（可归档、可 diff、回滚就是还原文件），且 `--oci-seccomp=false` 本来就需要改 runtimeArgs 并 reload。B 唯一的优势（免 reload）因此不成立。

#### 2.3.3 是否需要重启

- **Dormice daemon：不需要。** `DORMICE_DOCKER_RUNTIME` 只是 runtime 名 `runsc`，不含路径；converge/wake 路径不比较 runtime（`docker.ts` 只在 inspect 日志里带出 `HostConfig.Runtime`）【实证】。
- **dockerd：只 reload。** `live-restore: true` 作为兜底：即使误操作成 restart，运行中的箱也不会被杀【实证：daemon.json 归档】。注意 `install.sh` 的 allow-suid 合并器在「changed」分支会 **`systemctl restart docker`**（install.sh:480 附近）——窗口内**不要跑 install.sh**。
- 「不重启 daemon 换 docker runtime 二进制」**可行**，前提是新二进制放进**新目录**而非覆盖旧文件。

#### 2.3.4 回滚路径

1. 先决条件（升级前完成）：`/opt/gvisor/release-20260622.0/runsc` 已就位且 sha512 = `6df95d09…6de4e`；原 daemon.json 已备份（`/etc/docker/daemon.json.pre-24-<date>`）。
2. 回滚动作：还原 daemon.json（path 指回 0622 目录或 `/usr/local/bin/runsc`，runtimeArgs 回 `["--allow-suid"]`）→ `systemctl reload docker`。
3. 回滚后的混合态：切换期间新建的箱在跑 **1130 sentry**，此后由 **0622 CLI** 操作——反向跨版本矩阵同样未实测（U1）。保守做法：回滚后对这批箱走 `rebuildSandbox`（removed → stopped → 下次 wake 用 0622 重建；crash-only 合同内）。
4. 1130 目录**不删**，直到所有 1130 sentry 退出（`readlink /proc/<pid>/exe` 判定，§2.4）。

### 2.4 箱代际判据（omA 68316 第三点）

**谁会换代**【实证：`packages/server/src/lifecycle.ts` wakeSandbox 注释 + Docker 语义】：

| 切换时状态 | 下一次动作 | runsc 代际 |
| --- | --- | --- |
| 不存在 | acquire → create + start | **新** |
| stopped | wake → `docker start`（或 ROOTFS cap 触发时 create） | **新**（新 sandbox 进程） |
| frozen（docker pause） | wake → unpause（`runsc resume`） | **旧 sentry**，新 CLI 操作 |
| active | 继续跑 | **旧 sentry**，直到 stop |

模板指针切换同理只影响新出生的 shell；**箱代际与模板代际是两个正交维度**，混合窗口要两者都对齐后才算「纯新代」。

**判据（任选其二互证）**：
1. `docker inspect -f '{{.Name}} {{.State.StartedAt}} {{.State.Pid}}' <id>`：`StartedAt > T_switch` ⇒ 新代。
2. `readlink /proc/<State.Pid 的 runsc-sandbox 子进程>/exe`：旧代显示 `/usr/local/bin/runsc` 或 `(deleted)`；新代显示 `/opt/gvisor/release-20261130.0/...` 或 `gvisor_sentry`。
3. 箱内无可靠版本自报（`/proc/version` 是 gVisor 伪造串），**不要**用箱内命令判代。

**混合窗口规模（只读，窗口前测一次）**：

```sh
# 账本是 WAL；单写者锁在 ${DB}.lock 上，只读查询不冲突
sqlite3 -readonly "$DORMICE_DB_PATH" \
  "SELECT state, count(*), sum(stop_after_seconds IS NULL) AS never_stop
     FROM sandboxes WHERE state IN ('active','frozen') GROUP BY state;"
```

`never_stop` 的箱在不干预时**永远**是旧代。是否对它们主动 `rebuildSandbox`（会杀其进程）属生产决策 → 「未决」U5。

### 2.5 升级步骤草案（仅草案，本单不执行）

**仓内改动（另起实现单，过 MR）**：

1. `deploy/selfhost-cw/download-gvisor.sh`
   - L14-15：`GVISOR_RELEASE=release-20261130.0`、`GVISOR_DATE=20261130`。
   - L16-17：`RUNSC_SHA512` / `SHIM_SHA512` 两个单文件 pin **作废**，改为单个 `GVISOR_TAR_SHA512=8f8f9763…2a55`（bz2；或 zstd 版 `8550a08e…4aaf`，需宿主有 zstd）。
   - L19 `BASE` 路径不变（仍是 `…/releases/release/${GVISOR_DATE}/x86_64`）。
   - L29-33：两次 `curl ${BASE}/runsc|shim` + `hash_check` 改为 `curl ${BASE}/gvisor.tar.bz2` + sha512 校验 + `tar -xjf` 到 `release-20261130.0/` 目录；产出物是**目录**而非两个文件。
   - `deploy/selfhost-cw/README.md` 的 `scp runsc containerd-shim-runsc-v1 root@<host>:/usr/local/bin/` 预置流程同步改为 `scp -r release-20261130.0 root@<host>:/opt/gvisor/`。
2. `deploy/install.sh`
   - L81-84 常量同上改。
   - L412 分支：**已注册 runsc 的宿主直接 `[skip]`，不校验 sha、不升级**——即改常量**对 a02 这类存量宿主零作用**，只影响新装宿主。存量升级必须走窗口手工步骤（下文）。
   - L415-430 新装分支：改为下载 tarball → 解压到 `/opt/gvisor/$GVISOR_RELEASE/` → `/usr/local/bin/runsc` 建为指向它的 symlink（`sha512sum` 跟随 symlink，但 pin 要换成 tarball 内 `runsc` 的 sha 或改为校验 tarball）→ `runsc install -- --allow-suid --oci-seccomp=false`。
   - L440-490 allow-suid 合并器：只追加 `--allow-suid`、保留其他参数【实证】，与 `--oci-seccomp=false` 兼容；但其 `execFileSync(runsc.path, ['--allow-suid','--version'])` 探测对 1130 需要 sidecar 齐全才可靠（`--version` 理论上不触发 sidecar 解析，未实测）。
   - 自升级：`packages/server/src/updater.ts` 会跑新 commit 的 install.sh，因 L412 skip，**不会**在存量节点上意外换 runsc【实证】。
3. `deploy/selfhost-cw/docker-daemon-r730a02.json`：窗口执行后同步归档新 path 与 runtimeArgs。
4. `dor doctor`（`packages/cli/src/doctor.ts:291-325`）只查注册与 `--allow-suid`，无版本检查；可选加一条只读 `runsc --version` 回显（非本单范围）。

**a02 窗口手工步骤（owner 亲批后执行，执行台账写 ops-audit.md）**：

```
T-1d  只读：§2.4 混合窗口规模查询；记录现役 `runsc --version`、daemon.json sha256
T-0   0. ops-audit.md 开窗留痕
      1. 预置：/opt/gvisor/release-20260622.0/runsc ← cp /usr/local/bin/runsc（核 sha512=6df95d09…）
      2. 预置：/opt/gvisor/release-20261130.0/ ← 离线机下载 tarball 核 sha512 后 scp + 解压
      3. 离线自检：/opt/gvisor/release-20261130.0/runsc --version；
         docker run --rm --runtime=<临时注册名 runsc-1130> <base-image> true   # 见 U4：是否允许临时第二 runtime
      4. cp /etc/docker/daemon.json /etc/docker/daemon.json.pre-24-<date>
      5. 改 daemon.json：path → /opt/gvisor/release-20261130.0/runsc；
         runtimeArgs → ["--allow-suid","--oci-seccomp=false"]
      6. systemctl reload docker；docker info --format '{{json .Runtimes}}' 回读断言
      7. T_switch = now()，写入 ops-audit.md
      8. §3 验证预案
回滚  还原 daemon.json.pre-24-<date> → systemctl reload docker → 回读断言 → 新代箱 rebuildSandbox
```

## 3. 窗口建议 + 验证预案

### 3.1 窗口建议

- **时段**：低负载窗（参照 #23 空闲态样本 20:21–20:54 的负载特征），避开批量迁移 / updateSpec 批次。
- **时长**：执行 ≤15 分钟（reload 秒级），验证 ≤45 分钟；观察期 24h（重点看 frozen 旧代箱 unpause / exec 是否报错）。
- **只动一个变量**：runsc 版本。oci-seccomp 显式关、tcp-delayed-ack 保持默认（enabled）、模板指针不动、不顺带改 sysctl。
- **前置闸**：U1（跨版本 CLI↔sentry 矩阵）与 U2（reload 语义）在 staging 有结论前，不进生产窗。

### 3.2 验证预案

所有吞吐探针**只在 T_switch 之后新建的箱**里跑（§2.4 判据核对），同一时刻在宿主上跑对照。

**P1 代际确认**：`docker inspect` StartedAt > T_switch，且 `readlink /proc/<pid>/exe` 指向 1130 目录。

**P2 吞吐三目标 × 宿主对照**（每目标 3 轮取中位）：

| 目标 | 命令 | 记录 |
| --- | --- | --- |
| pypi simple + 大 wheel | `curl -so /dev/null -w '%{speed_download} %{time_starttransfer}\n' https://files.pythonhosted.org/<固定 wheel>` | 速度、TTFB、`x-served-by` / `via` 头 |
| github raw | `curl … https://raw.githubusercontent.com/<固定仓>/<固定 ref>/MAINTAINERS` 级小文件 + 一个 MB 级文件 | 同上 |
| jsdelivr 大文件 | `curl … https://cdn.jsdelivr.net/<固定包大文件>` | 同上 |

【推断】files.pythonhosted.org 与 raw.githubusercontent.com 同为 Fastly，jsdelivr 为多 CDN——若升级后 Fastly 两目标仍慢而 jsdelivr 正常，问题更可能在 Fastly 对端行为 × netstack 交互，而非通用吞吐。基线：升级前 pypi 88–106KB/s vs 宿主 7.6MB/s（#24 Why 节）。

**P3 sysctl no-op 探针**（omA 68316 第二点；验证「改宿主/容器 sysctl 能否救」这条路是否真空）：

【实证：两版本 runsc loader 只消费 OCI `Spec.Linux.Sysctl` 里的 `fs.nr_open`】⇒ `docker --sysctl net.*` 预期是 no-op。

```sh
# (a) 容器级 sysctl 不进 netstack —— 预期输出仍是 netstack 默认值，而非传入值
docker run --rm --runtime=runsc --sysctl net.ipv4.tcp_rmem="4096 262144 33554432" \
  <base-image> cat /proc/sys/net/ipv4/tcp_rmem
# (b) 宿主 net.core.rmem_max 被 SO_RCVBUFFORCE 绕过：runsc 对宿主 AF_PACKET socket 强设 4MB，
#     失败才会打日志 —— 预期 grep 为空
grep -h "PERF: Failed to increase" /var/log/runsc/*.log 2>/dev/null   # 路径以 a02 实际 --debug-log 配置为准
# (c) 诊断 A/B（仅测试箱，不进生产默认）：箱内 /proc/sys/net/ipv4/tcp_rmem 为 0644 且有写处理器
#     （tcpMemData），root 可改 —— 改后重跑 P2 pypi 一轮
echo "4096 1048576 16777216" | sudo tee /proc/sys/net/ipv4/tcp_rmem && cat /proc/sys/net/ipv4/tcp_rmem
```

判读：(a) 若输出等于传入值 ⇒ 静态结论被推翻，记录并回报；(b) 有输出 ⇒ 宿主 AF_PACKET 缓冲没拿到 4MB，是独立嫌疑；(c) 若 (c) 显著提速 ⇒ 瓶颈在 netstack 接收缓冲上限，与「4MB 足够」的推断相反，需回报改方案。

**P4 被动抓包（宿主侧，不进箱）**：在测试箱 veth 上 `tcpdump -i <veth> -s 128 -w /tmp/24-pypi.pcap host files.pythonhosted.org`（只录头部），看箱侧通告窗口是否增长、有无零窗口、SACK / 重传 / dup-ACK 分布。这是区分「窗口不涨」（指向 9adc33f2/89a4c497 类）与「丢包重传」（指向链路 / 对端）的决定性证据。

**P5 `--tcp-delayed-ack` A/B**（ecba2b32）：仅测试用临时 runtime 注册（若 U4 允许）`runtimeArgs += --tcp-delayed-ack=disabled` 跑一轮 P2 pypi；生产默认不动。

**P6 冒烟**（启动面复核 §2.1.2 的观察项）：
- `dor doctor` gVisor 探针（metadata block、uid 1000、sudo——同时验证 `--allow-suid` 生效）。
- HOME 挂载可写、persist bind 可见；overlay2 rootfs 上限（写满 ROOTFS_LIMIT_GB 应报 ENOSPC）。
- OOM：箱内超内存 → daemon 记录 `lastExitCause` 与 `memory.events oom_kill` 计数正确。
- pids 上限：fork bomb 受 `PidsLimit` 约束；unpause 后 `docker update PidsLimit` 仍成功。
- 旧代箱：对一个 frozen 旧代箱做 unpause → exec → freeze → unpause（新 CLI ↔ 旧 sentry 实测，生产侧 U1 的最后一道确认）。
- grep runsc 日志 `SECURITY`（cgroupns nsdelegate 警告）。

**P7 判定**：

| 结果 | 结论 / 下一步 |
| --- | --- |
| P2 pypi ≥1MB/s 且 P6 全绿 | B 路线有效；观察 24h 后关窗，另起单改 download-gvisor.sh / install.sh（§2.5） |
| P2 无改善、P6 全绿 | 升级无害但不治本；保留 1130（获得安全与稳定修复）或回滚由 owner 定；以 P4 抓包定位下一嫌疑 |
| P6 任一红 | 立即按 §2.3.4 回滚，回报 |

## 未决（生产决策点，不臆断）

| # | 决策点 | 为何未决 | 建议 |
| --- | --- | --- | --- |
| U1 | **新 CLI ↔ 旧 sentry**（及回滚时反向）的 exec/pause/resume/kill/events/update/delete 是否全通 | 只做了静态读码（RPC 名在、状态 JSON 只加字段），无实测 | staging：0622 起箱 → 切 1130 → 跑全动作矩阵；反向同测。生产窗前置闸 |
| U2 | `systemctl reload docker` 重写 `/var/lib/docker/runtimes/` 包装脚本后，**已在跑的 shim** 下一次调用用旧还是新二进制 | Docker 行为未在本环境实测 | staging 同上一并测；结论决定「混合窗口内旧代箱被谁操作」 |
| U3 | `--oci-seccomp` 长期是否开启 | 开启有安全收益，但可能打断 chromium/bubblewrap 等模板负载 | 本次窗口显式 `=false`；另起单按模板做兼容扫描后再议 |
| U4 | 窗口内是否允许临时注册第二个 runtime（如 `runsc-1130`）做离线自检 / A/B | 动 daemon.json 的额外面，属生产变更 | 若允许，§2.5 步骤 3 与 P5 可无风险先行；否则跳过 |
| U5 | `stop_after_seconds IS NULL` 的 frozen/active 旧代箱是否主动 `rebuildSandbox` 换代 | 会杀其进程（crash-only 合同内，但影响用户） | 先测规模（§2.4 查询），由 owner 定是否通知用户后批量换代 |
| U6 | 目标版本是否改为更新的 `release-20261214.0` | owner 已拍 20261130.0；1214 已出但本文未评估其差异 | 维持 1130；如需改目标另起评估 |
| U7 | 生产窗口时间与执行人 | 需 owner 亲批 | 按 §3.1 建议排期，执行台账写 `~/projects/selfhosting-anything/ops-audit.md` |
| U8 | 存量宿主升级是否写成脚本（如 `deploy/ci/` 新增一次性 runbook 脚本）还是保持手工 | install.sh 对存量宿主 skip，CI 部署不碰 runsc | 首次手工 + ops-audit 留痕；第二台宿主出现时再脚本化 |

## 附：证据索引

- gVisor 研究工作区（本地，未入库）：bare clone（`--filter=tree:0`）、主线 tag 链、`interval.tsv`（1840 commit → 首发 release）、`net.tsv`（网络关键词过滤）、两版本 `runsc/{config,cmd,sandbox,container,boot}` 与 `pkg/sentry/fsimpl/proc` 源码对照。
- release bucket：`https://storage.googleapis.com/gvisor/releases/release/<YYYYMMDD>/x86_64/`（0622 `runsc.sha512`；1130 `gvisor.tar.{bz2,zstd}.sha512` 与 tarball 清单）。
- 仓内：`deploy/selfhost-cw/download-gvisor.sh:14-33`、`deploy/install.sh:79-84,410-490`、`deploy/selfhost-cw/docker-daemon-r730a02.json`、`packages/server/src/executor/docker.ts` ~L2954、`packages/server/src/lifecycle.ts` wakeSandbox、`packages/server/src/db/schema.ts`、`packages/server/src/db/lock.ts`、`packages/server/src/updater.ts`、`packages/cli/src/doctor.ts:291-325`。
- issue：#24 Why/What；#23 note 66952、68316（omA 四点）；`scripts/audit/23-cold-start-routes.md` §2.2。
