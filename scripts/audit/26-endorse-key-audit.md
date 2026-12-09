# #26 ③ 背书键控审计：/mnt/session/outputs 9p 背书挂载的键控与 freeze→wake 幂等性

- 审计日期：2026-12-09
- 审计范围：**纯只读**。不改任何行为代码；生产侧仅 `ssh r730a02` 只读探查（docker inspect / ps / docker info / docker logs / runsc --version 级），不进箱 exec、不写宿主。
- 触发证据：keke#1052 P0 取证（note 69776/69800，53 文件外来写入）暴露「9p 重挂无日志」，freeze→wake 是否可能错位附着他箱背书目录无法从日志证实/排除。
- 配套探查脚本：`scripts/audit/26-endorse-probe.sh`（留档，全程只读）。

## 0. 版本面声明（先读这个：两个 lineage，勿混用证据）

审计发现生产上存在**两个同源的 dormice lineage**，证据必须分开引用：

| | A 面：本仓（wuzhiguo/Dormice） | B 面：生产 fork lineage |
|---|---|---|
| 载体 | 独立 daemon 仓，`packages/server/src/executor/docker.ts` | `openma/main-node:0cb50f175-candidate` 内嵌的 dormice fork（a02 实测） |
| HOME | **盘根本体**：bind `mnt/<id>:/home/user`（docker.ts:2431） | 宿主根盘独立目录：`/var/lib/dormice/home/<id>`（fork#211 overlay 面） |
| 背书面宿主源 | `mnt/<id>/.dormice/{workspace,session-outputs}`（docker.ts:2325,2334-2337） | `mnt/<id>/upper/.dormice/{workspace,session-outputs}`（多一层 `upper/`） |
| 可考性 | 可逐行引用 file:line | daemon 代码不在本仓，只能宿主实测 |

- B 面布局在本仓 git 全历史**从未存在**（`git log --all -S "dataDir, 'home'"` 与 `-S "home-overlay"` 零命中；`upper` 于 executor 代码零命中；首个 DockerExecutor 提交 1193e17（2026-07-08）起就是 `mountDir:/home/user` 布局）。
- 任务书 Context 锚点修正：
  1. 「docker.ts:371-405 HOME overlay marker（fork#211）」指的是 **fork 仓**的 docker.ts（同 issue #26 中「fork 仓 dormice.ts:1240」的指法），本仓不可考。本仓不存在任何 HOME overlay：HOME=盘根直 bind，无 lowerdir 重建路径。
  2. 「userbox-Z（oma-4c5a7d29…-tm130ckpzta2）」是 main-node 对外面名；Docker 容器名实为 `sbx-<uuid>`（本仓 `containerName`，docker.ts:173）。该箱 2026-12-09 已不在 a02/a03 容器列表（冻结归档或已迁移），`aname=/` 事实沿用 keke#1052 notes 的取证记录。
- 对错位定性而言，两个 lineage 共享同一套决定性机制（见 §3.2）：**bind 宿主源路径内嵌本箱 sandboxId + runsc 一箱一 gofer、attach 通道 create 时一次性建立**。A 面结论可安全外推到 B 面。

## 1. 键控机制事实描述（任务书问题 1）

### 1.1 键控对象：宿主端绝对路径，路径即键

一箱一盘，全链以 `sandboxId` 为唯一键，**没有盘 UUID、没有 attach 标识、没有挂载注册表**——9p/lisafs attach 的宿主端源就是一个路径字符串，路径中唯一变量是箱 id：

```
A 面（本仓 HEAD）:
  宿主盘:      <dataDir>/disks/<sandboxId>.img          （sparse ext4，provisionDisk 2510-2537）
  loop 挂点:   <dataDir>/mnt/<sandboxId>/                （ensureMounted 2540-2552，幂等）
  HOME:        mnt/<id>  →  /home/user                   （launchContainer 2430-2433）
  背书面:      mnt/<id>/.dormice/workspace           →  /workspace                 （2324-2353）
               mnt/<id>/.dormice/session-outputs    →  /mnt/session/outputs       （348-352, 2334-2337）

B 面（a02 实测 2026-12-09，sbx-72781089 Paused）:
  /home/user            ←  /var/lib/dormice/home/72781089-08d3-49be-819b-8554b5628489
  /workspace            ←  /var/lib/dormice/mnt/72781089-08d3-49be-819b-8554b5628489/upper/.dormice/workspace
  /mnt/session/outputs  ←  /var/lib/dormice/mnt/72781089-08d3-49be-819b-8554b5628489/upper/.dormice/session-outputs
```

### 1.2 建立链路与写入点

- binds 的**唯一写入点**是 `launchContainer`（docker.ts:2388-2473，`Binds:` 2430-2433）；调用点仅两个：`create`（549）与 `start` 的容器对象丢失重建（609-620）。
- `persistentBinds`（2324-2353）在每次 launch 重跑：`ensureOwnDir`（2356-2371）保证目录存在且属 uid 1000，非目录（含植入 symlink）不跟随、跳过该挂载并告警（2320 注释）。
- 背书目录隐藏在 HOME（盘根）内的 `.dormice` 下（344-352 注释：fork#174），设计动机是 gVisor 容器层不 Survive start（2304-2311 注释，实测 2026-09-30），盘是唯一跟着 export/import/destroy 走的东西。
- runsc 侧（B 面实测）：Docker `Binds` 经 runsc 转为 gofer 挂载。一箱**一个 gofer 进程**，其命令行一次给定全部挂载定义：
  `--gofer-mount-confs=lisafs:self:size=50g,lisafs:none,lisafs:none,…`（第 1 项=rootfs 的 overlay2 self medium，其余=普通 lisafs 挂载），
  通道全部是启动时预开 fd：`--spec-fd=4 --mounts-fd=5 --rpc-fd=6 --io-fds=…`。
  宿主版本：runsc release-20260622.0，`lisafs=true`、`directfs=true`、`vfs2=true`、`overlay2=root:self`（a02 `docker info` Runtimes 实测）。
- 「9p mount aname=/」的语义：容器内 `/proc/mounts` 显示的 `aname` 指向**本箱 gofer 为该挂载暴露的根**（即 bind 源目录），不是宿主根。gofer 进程按箱独立，箱间不存在共享 attach 通道——`aname=/` 不携带跨箱寻址能力（协议级论证见 §3.2）。

## 2. freeze→wake 重挂幂等性分析（任务书问题 2）

### 2.1 语义链（本仓 HEAD，file:line）

- `freeze` = `container.pause()`（docker.ts:552-560），ledger → frozen。
- `unfreeze` = `container.unpause()` + `convergeAtWake`（562-574，只收敛 pids cap，不碰挂载）。
- wake 全链 = `wakeSandbox`（lifecycle.ts:243-330）：
  - `active`：`exitOf` 判活（271），活→原样返回（274），死→记死亡后落到 stopped 臂（281）；
  - `frozen` 且非 stale：`executor.unfreeze`（307）→ `awaken`（309）；
  - `stopped` / stale-rebuild 后：`executor.start`（314-317）。

### 2.2 幂等性结论：unpause 路径无重挂，冷路径重键但同键

- **frozen→wake（unpause）**：容器对象、OCI bundle、gofer 进程、sentry↔gofer fd 通道全程存续。宿主实测佐证：a02 上十几只 `Up (Paused)` 箱的 `runsc-gofer`/`runsc-sandbox` 进程全部健在、命令行完整（2026-12-09 ps 实测）。pause 只冻 sentry；resume 后 sentry 继续用**既有** attach 通道——不存在「重挂」这个动作（runsc 源码级论证见 §3.2）。
- **会真正重建挂载的只有两条冷路径**，二者都在 daemon 侧从同一 `row.id` 重新推导 binds：
  1. `start()` 容器对象丢失重建（docker.ts:609-620）：`ensureMounted`（重挂盘，img↔mnt 同 id 配对）→ `launchContainer`（新 create，binds 重推导）；
  2. stale-swap（lifecycle.ts:296-305）→ `rebuildSandbox`（193-205，removeContainer 拆壳、盘不动）→ stopped 臂 → 同上。
- 因此「重挂幂等」成立：**重挂前后键控相同**——键是路径，路径只含 `row.id`。

## 3. 错位可能性定性（任务书问题 3）

**总结论：daemon 代码面与 runsc 机制面均未发现任何可使 wake 后 `/mnt/session/*` 指向他箱目录的路径——定性「不能」。存在一条宿主侧条件性例外（§3.3，条件能）与一个观测面存疑（§3.4，建议移交 omA 线）。**

### 3.1 daemon 面：不能（每条路径带证据）

1. binds 全集合由 `launchContainer` 单点写入，宿主源路径拼装仅依赖函数入参 `sandboxId`（docker.ts:2431-2432、2325）。
2. 调用链上游的 id 全部来自 ledger `row.id`（lifecycle.ts:281-317），无查表回退、无拼接别名路径。
3. 盘面动词全部同参配对：`provisionDisk`/`ensureMounted`/`teardownDisk`/`exportDisk`/`importDisk` 以同一 `sandboxId` 拼 `imagePath` 与 `mountDir`（2514-2515、2541、2555-2556、863-893、895-924）；`importDisk` 拒绝已存在盘（901-903）——不存在「把 A 盘写进 B 目录」的 API。
4. 归档/恢复链同键：`objectKey(row.id)` = `disks/<id>.tar.zst`（archiver.ts:207、archive/store.ts:34），restore 回落同一 id（archiver.ts:268-345）。
5. 结论：**代码内不存在 id 混用点**；「错位附着」需要的「容器 A 的 bind 指到箱 B 路径」在 A 面语法上不可表达。

### 3.2 runsc 面：不能（机制级）

1. attach 建立在容器 create 时刻：OCI spec（bundle）→ `runsc boot` → gofer 启动时一次性拿到全部挂载定义与预开 fd（§1.1 B 面实测命令行：`--spec-fd`/`--gofer-mount-confs`/`--io-fds`）。运行期 sentry 只通过既有 fd 通道收发文件请求，**没有按需重新解析宿主路径的通道**。
2. pause/resume 周期：pause 冻的是 sentry（容器进程树），gofer 是独立宿主进程不受影响；resume 后复用原通道。runsc 的 pause/resume 实现与 mount 状态机中不存在任何 re-attach/re-resolve 路径（源码级论证由 runsc 考证附注补充，见文末「runsc 考证附注」）。
3. aname 混淆不可能：`aname=/` 的 `/` 是**本箱 gofer 进程视图内的根**（=bind 源目录）。每箱一个 gofer 进程、一套私有 fd 通道，协议上不存在跨箱 attach 的寻址方式。
4. 容器销毁重建（prune→start、stale-swap、restart）时挂载来自 Docker create 的 HostConfig 快照，daemon 侧该快照又从 `row.id` 推导（§2.2）——闭环同 §3.1。

### 3.3 条件性例外：宿主带外操作（条件能——唯一发现的「能」）

- `ensureMounted` 只判断「mountpoint 已挂载」，**不校验「挂的是不是本箱 img」**（docker.ts:2540-2552）。若宿主侧带外把 B 箱盘 loop mount 到 A 箱 `mountDir`（运维失误、残留挂载、备份/巡检工具副作用），daemon 会照常在该盘面上立起 A 箱 binds——**错的是内容，不是键**：用户可见现象与他箱串扰完全相同。
- 该路径需要 root 级带外操作，且形态是「持续错位」而非「孤发非持续污染」，与 keke#1052 的现象（53 文件一次性外来写入、非持续）不符。
- runsc 侧同类印证（§5.3 C/D）：两次 restart 之间宿主端 bind 源被 symlink 置换，gofer 启动期按当下解析（`runsc/cmd/sandboxsetup/gofer_mount.go:431-490,655-692`）——错位同样只能在**启动期**由宿主面注入；而源路径打不开时 gofer 启动失败、容器起不来（硬失败），**不存在静默换绑**。
- 修复成本极低（见 §4 C2），但属行为改动，按任务书禁区不修。

### 3.4 观测面存疑：keke#1052 现象更可能挂在 main-node 会话/同步面

- B 面 daemon（main-node）有 `managed-session-outputs.sync` 宿主侧同步 op（a02 `docker logs oma-server` 实测，24h 窗口内持续运行，`sessionId: session_vm_*` 语义）——背书内容另有宿主/对象面副本链路，串扰若发生，更可能在该同步/会话面的键控，而非 9p attach 键控。
- 该面代码超出本仓可见范围（fork 仓 / main-node 仓，omA 线管辖），**本审计不对其定性**，建议向 omA 线移交（对应 issue #26 的 ④ 已随 fork 仓 #460 在飞）。

## 4. 行为缺陷候选清单（仅列不修，改动另立单走 owner 批）

| # | 候选 | 对应 | 建议 |
|---|---|---|---|
| C1 | daemon 操作行不带箱名/调用者身份，写入通道无法归因 | = #26 ①，插桩 omA 线在飞 | — |
| C2 | `ensureMounted` 不校验 mount source 与 `imagePath` 一致（§3.3 条件例外的根） | 本仓 A 面同样存在 | 挂载前比对 loop backing file / fstype，不一致则拒绝 launch 并告警；行为改动另立单 |
| C3 | 9p/lisafs attach 与重挂生命周期无 journal 行 | = #26 ②，插桩在飞 | — |
| C4 | fork 仓 dormice.ts:1240「no durable host mount — sandbox-local」注释失真 | = #26 ④，随 fork 仓 #460 | — |

## 5. 证据清单

### 5.1 代码引用（本仓 HEAD = 65abf87 分支 feature/26-endorse-key-audit-r2）

- `packages/server/src/executor/docker.ts`：109（SANDBOX_LABEL）、173（containerName）、348-352（PERSIST_DIR/PERSISTED_MOUNTS）、552-574（freeze/unfreeze）、609-639（start）、698-734（destroy）、863-893（exportDisk）、895-931（importDisk）、944-955（prefill 空盘判定）、2324-2353（persistentBinds）、2356-2371（ensureOwnDir）、2388-2473（launchContainer/Binds）、2510-2537（provisionDisk）、2540-2552（ensureMounted）、2554-2583（teardownDisk）
- `packages/server/src/lifecycle.ts`：72-78（freezeSandbox）、182-205（rebuildSandbox）、243-330（wakeSandbox）、337-348（awaken）
- `packages/server/src/archive/archiver.ts`：190-215（archive）、222-248（beginRestore）、268-345（restoreJoin）
- `packages/server/src/archive/store.ts`：34（objectKey = `disks/<id>.tar.zst`）

### 5.2 生产实测（2026-12-09，宿主 r730a02 / r730a03，全程只读）

- a02 `docker ps`：sbx-* 箱队全部 `Up (Paused)`；oma-server（main-node daemon）healthy。
- a02 `docker inspect sbx-72781089-08d3-49be-819b-8554b5628489`：Runtime=runsc；Binds/Mounts 如 §1.1 B 面表；label `dormice.sandbox=72781089-…`。
- a02 `docker image inspect openma/main-node:0cb50f175-candidate` + `docker logs oma-server`：`service: main-node`、`op: managed-session-outputs.sync`、`sessionId: session_vm_*`、多租户 `tenantId` 面。
- a02 `docker info` Runtimes：runsc release-20260622.0，`--allow-suid`，flag 面 `lisafs=true`/`directfs=true`/`vfs2=true`/`overlay2=root:self`。
- a02 `ps`：各 Paused 箱的 `runsc-gofer`/`runsc-sandbox` 进程健在，gofer 命令行含 `--gofer-mount-confs=lisafs:self:size=50g,lisafs:none,…`、`--spec-fd`/`--mounts-fd`/`--io-fds` 预开通道。
- a03 `docker ps`：GitLab CI runner 舰队，无生产沙箱箱。
- 本仓 git：`git log --all -S "dataDir, 'home'"` / `-S "home-overlay"` 零命中，`upper` 于 executor 代码零命中；首个 DockerExecutor 1193e17（2026-07-08）布局即与 HEAD 同构。

### 5.3 runsc 考证附注（gVisor 源码级，2026-12-09 考证基线：gvisor master 2026-12 快照 + release-20220516.0；pause/resume 语义自 2018 年起跨版本稳定）

**A. pause/resume = 纯 sentry 进程内暂停，连接零重建**

1. `docker pause` → 容器 runtime 为 runsc 时即执行 `runsc pause`（containerd/go-runc 以 shell 调 runtime 二进制 pause 子命令，go-runc `runc.go:495-502`）；不走 cgroup freezer。
2. `runsc pause` → urpc `ContMgrPause`（`runsc/cmd/pause.go` → `runsc/client/client.go:101-111` → `runsc/container/container.go:1119-1132` 状态机 → `runsc/sandbox/sandbox.go:3010-3025`）。
3. sandbox 内实现只有两行（`runsc/boot/controller.go:712-722`）：`Pause = cm.l.k.Pause()`、`Resume = cm.l.k.Unpause() + control.PostResume(...)`。
4. `Kernel.Pause/Unpause` 只是 sentry 内任务调度暂停（`pkg/sentry/kernel/kernel.go:1986-2019`：BeginExternalStop / runningGoroutines.Wait / EndExternalStop）——不杀进程、不关不换任何 fd。
5. `PostResume` 与 mount/gofer 无关（`pkg/sentry/control/state.go:250-273`，仅 CUDA/TPU checkpoint 反向操作与 save/restore-exec 钩子）。resume 全路径**没有任何 re-setup mount、重连 gofer、重新解析宿主路径的代码**。
6. gofer 不被暂停、不受影响。传输层是**每个 mount 一条独立 AF_UNIX SOCK_STREAM socketpair**，create 时一次性建立（`runsc/container/container.go:1738-1755` createLisafsSocketPair、`:2003-2040` rootfs 一条+每 bind 一条）。pause 期间 fd 原样保持，FID 与已打开宿主 fd 全部继续有效，无 re-walk/re-attach。
7. 连接断掉的失败模式是**杀容器而非重连**：`runsc/boot/loader.go` startGoferMonitor 对 gofer fd ppoll POLLHUP 即 SIGKILL 全部进程；`pkg/sentry/fsimpl/gofer` 中 `reconnect|reattach|ECONNRESET|EPIPE` grep 零匹配——gofer 客户端不存在重连逻辑。

**B. aname 语义：恒为 "/" 的协议残留字段，不承载路径绑定**

- 客户端默认 `"/"` 且 runsc 从不覆盖：VFS1 `pkg/sentry/fs/gofer/fs.go:67-68,205`；VFS2 `pkg/sentry/fsimpl/gofer/gofer.go:351,540`；runsc 构造挂载参数从不传 aname（`runsc/boot/fs.go:191-210` goferMountData）；directfs 模式非 "/" 直接 EINVAL（`gofer.go:757-759`）。
- 服务端根本不消费 aname：9p 时代 fsgofer `Attach()` 无参数，attach 根由 `NewAttachPoint(prefix)` 启动时写死（rootfs→"/"，bind→m.Destination，`runsc/cmd/gofer.go:259,278` @20220516.0），且 gofer 启动时已把每个 `spec.Mounts[i].Source` bind 进 chroot 树后 `unix.Chroot(root)`（`gofer.go:158-164`）；lisafs 时代（现默认）Tattach 被 Mount RPC 取代，客户端 `MountReq` 不含路径（`pkg/lisafs/client.go:84-108`），服务端为每条连接固定 mountPath（`runsc/cmd/gofer.go:498-556` connectionConfigs：rootfs→"/" chroot 根、bind→m.Destination，`server.CreateConnection(...)`），Mount handler 直接 `unix.Open(预配置路径)`（`runsc/gofer/fs/lisafs.go:150-201`）；mountPath「trusted / immutable」（`pkg/lisafs/connection.go:54-58`）。
- 即：**生产观察到的 `aname=/` 不指向宿主根**；真正决定 attach 目标的是每 mount 专用 socketpair + gofer 启动时一次性预打开/chroot 的宿主路径，全部 create 时固化。

**C. 错位定性（runsc 侧）：不能**

resume 路径无任何重解析（C1-C7）；attach 目标 create 时固化且 immutable；连接/FID/host fd 跨 pause 原样保持。条件性风险均与 pause/resume 无关：
1. 两次 restart 之间宿主端把 bind 源路径换成指向别箱的 symlink/gofer 启动期按当下解析（`runsc/cmd/sandboxsetup/gofer_mount.go:431-490,655-692`）——与 §3.3 宿主面条件例外同类，runc 原生 bind 同样受影响；
2. 沙箱逃逸类漏洞（2018 P0 缓存失步 issue 42450694）；
3. checkpoint/restore 是会重建 fd 的另一条路径——本系统不走（freeze=pause 非 save）。
gvisor issue 体系无「pause/resume 后 mount 错位 / 9p reattach」已知问题。

**D. 容器重建对照面**

bind 源 = 创建时快照字符串。`docker restart` = stop+start，start 时 docker 从持久化 HostConfig.Binds 逐条 ParseMountRaw 生成 spec（moby `daemon/volumes.go:102-104`、`daemon/oci_linux.go:539`）；runsc gofer 启动时把每个 m.Source bind 进 chroot/预打开 fd。**源路径打不开 → gofer 启动失败 → 容器起不来（硬失败，不会静默换绑）**。重建错位唯一条件：宿主路径解析被外部改动，或两箱被分配同一 Binds 字符串（被 sandboxId 唯一性排除）。

**E. 未定谳（保守口径）**

1. 生产 runsc 为 release-20260622.0，考证核验了 master 与 release-20220516.0 两端，pause/resume 语义跨版本稳定，未逐版本审计中间版；
2. 生产抓取 aname 的手段未知（9p Tattach 还是 lisafs Mount），但两协议结论一致：runsc 从不发非 "/" 的 aname；
3. 未排查生产是否有自定义 shim 在 pause 时叠加 cgroup freezer（不构成路径重解析，最多连 gofer 一起冻结）；
4. moby 中 HostConfig.Binds 最初解析/持久化文件未定位到（仅定位 start 消费端），对 D 结论无实质影响。

## 6. 审计结论（一句话版）

背书 9p 挂载的键是「内嵌 sandboxId 的宿主路径」，freeze→wake 不重建 attach（幂等），冷重建路径同键重推导；**域内（daemon+runsc）不存在错位附着他箱目录的路径**；唯一「条件能」在宿主带外挂载面（ensureMounted 无来源校验），keke#1052 的孤发污染现象按形态判断更可能落在 main-node 会话/同步面（建议 omA 线承接归因）。
