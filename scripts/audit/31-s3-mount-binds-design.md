# #31 S3 挂载回填设计稿——daemon HostConfig Binds 直加方案

> 设计单产出（issue #31，2026-12-20 起草）。线索：《沙箱文件挂载局限根治实施方案》v1.1 §4.4（keke/keke-science#1354），dormice 线评审 2026-12-21 PASS-with-revisions 改层定谳。
> 本文**只设计不落地**：不含实现代码，不动 executor 现有 Binds 行为，不碰任何宿主 / daemon.json / 模板 / CI variables。实现另行派工。
>
> **落点说明**：任务书写「落 docs/ 目录」，但本仓 `/docs/` 被 `.gitignore:10` 有意排除（内部约定目录，不入库）；仓内评估/设计文档入库先例是 `scripts/audit/`（`23-cold-start-routes.md` 经 supervisor 裁决自 `docs/assessment/` 移入，2026-12-10）。本文按该先例落 `scripts/audit/31-*.md`，不改 `.gitignore`。
>
> 证据两级标注（沿用 #23 惯例）：
> - **【实证】**：有可回查来源（仓内代码行 @ 基线 `397617d`、仓内文档、issue 正文）。
> - **【推断】**：基于机制的推理，未经本环境实测；§3 钉测是它们的证实/证伪手段，落地前必须跑完。
>
> 术语：「S3」= 方案 v1.1 的第三阶段（S1/S2 之后），**不是**对象存储；「L0」= 只读输入层（附件 / 技能 / 公共数据集）；「真相层」= 会话产物的权威副本。

---

## 0. 现状实锚与改层理由

### 0.1 现有受控挂载面【实证】

| 实锚 | 内容 |
| --- | --- |
| `packages/server/src/executor/docker.ts:460` `PERSISTED_MOUNTS` | 两条固定 bind：`<homeRoot>/.dormice/workspace → /workspace`、`<homeRoot>/.dormice/session-outputs → /mnt/session/outputs`（fork#174） |
| `docker.ts:2935` `persistentBinds()` | 每次 launch（出生与重建）生成上两条 bind；`ensureOwnDir` 以 `lstat` 判定，**不跟随沙箱植入的 symlink**，非目录即跳过该挂载并告警，从不让出生失败；新建目录 chown 1000 |
| `docker.ts:3067-3070` HostConfig `Binds` | 唯一组装点：`${activeHomeMount}:/home/user` + `...persistentBinds()`，在 `timer.step('binds')` 内 |
| `docker.ts:381` / `:3300` `Inspected.binds` | `docker inspect` 已读回 `HostConfig.Binds`——收敛判定可直接复用 |
| `docker.ts:3131` `logSessionMounts()` | 对 `/mnt/session/` 前缀的 bind 记 `sandbox.mount` / `sandbox.remount` 日志行（`bind.split(':')` 取前两段，第三段 `:ro` 会被自然忽略） |
| `docker.ts:1128` 注释 | 「the disk is a loop-mounted ext4 tree, not a volume」——沙箱盘 = sparse 文件 → `mkfs.ext4` → `mount -o loop,discard` 到 `dataDir/mnt/<id>`（issue 正文写 `:1115`，基线 `397617d` 已漂移至 `:1128`） |
| `docker.ts:780` `start()` | 容器对象在：`docker start` **复用出生时的 HostConfig**（Binds 不变）；容器对象没了：`launchSteps` 重建，Binds 重新生成 |
| `docker.ts:1047` `exportDisk()` | 归档 tar 的是 `homeRoot` 合并视图——`.dormice/` 下的持久目录随盘走 export / import / archive |
| `docker.ts:3235` `teardownDisk()` | 销毁路径；`assertInside(dataDir, …)`（`:436`）守住只删 dataDir 内 |
| `docker.ts:293` `OVERLAY_ANNOTATION` | `dev.gvisor.flag.overlay2=root:self,size=…`——overlay 只罩 rootfs，**bind 挂载不被 overlay**（这正是 `/mnt/session/outputs` 今天能写穿宿主的前提） |
| `docker.ts:1369` `ensureHomeTemplateSnapshot()` | 按镜像 digest 抽取一次、单 rename 发布的节点共享只读快照——只读数据集的现成范式 |
| `lifecycle.ts:380` `coldWake()` / `:410` `stale` | 冷唤醒先收敛壳：(image, limits) 元组不符即 `rebuildSandbox` 换壳——Binds 收敛的现成挂点 |
| `routes/sandboxes.ts:209` `findOrCreate()` | acquire 槽内工作：已存在 → 唤醒，请求里的 template/policy/spec **不应用**；不存在 → `executor.create` 后写账本 |
| `shared/src/acquire.ts:15` `acquireRequestSchema` | `z.object`（默认 strip 未知键）；`spec` 键是「仅出生时生效、存在时仍校验」的先例 |
| `db/schema.ts:18` `sandboxes` 表 | 每节点 SQLite 账本；迁移由 drizzle 生成（最新 `0027_drop-moved-tables.sql`） |
| `gateway/src/routes/native.ts:220` `acquire()` | gateway 对 acquire body **原样转发**（只 `parseJson` 取 `nodeId`），不做 schema 校验 |
| `gateway/src/find.ts:30-52` + `config.ts:122` | `DORMICE_GATEWAY_LOOKUP_SKIP_DOWN` 默认 `true`：确认宕机的节点被跳过，其上的名字会被当作新名字**在别的节点重新放置**（issue 9） |
| `shared/src/files.ts:11` | `FILE_SIZE_LIMIT_BYTES = 16 MiB`；`readFile`（`docker.ts:2305`）走容器内 exec，要求容器 running（`expectState`）——即「收集」趟必然唤醒沙箱 |

**关键事实**：阶段二所需的「写穿宿主的 rw bind、落在沙箱自身配额盘、随盘走归档」原语**仓里已有一条**——`/mnt/session/outputs`。本设计是对 `persistentBinds` 的声明式泛化，而不是新机制。

### 0.2 废弃路线：容器内 `unshare -m` / bwrap（评审证据链）

评审 2026-12-21 定谳废弃，理由按证据强度排列：

1. **挂载权不在容器内**【实证】：HostConfig 无 `CapAdd` / `SecurityOpt`（`docker.ts:3031-3074`，runsc 升级评估 `deploy/runsc-upgrade-eval-20261217.md:89` 同口径），Docker 默认能力集不含 `CAP_SYS_ADMIN`；docker socket 从不挂入（`docker.ts:3043` 注释）。容器内任何进程都无法新增宿主 bind——源数据要进沙箱，**终归要先经 HostConfig 进来**，容器内 namespace 只能对已进来的东西再加一层，等于双层挂载。
2. **gVisor 支持不全**【评审证据，未在本仓复测】：sentry 的 mount namespace / `pivot_root` / bind 链与 Linux 不完全等价，bwrap 依赖的若干路径（user ns + 嵌套 bind + `pivot_root`）在 gVisor 下行为不稳定。
3. **容器内 ro 不是边界**【实证 + 推断】：沙箱内 sudo 可用（`--allow-suid` + 无 `no-new-privileges`，`docker.ts:3038-3049`），E2B 面直接发 `user:'root'`。容器内 bwrap 施加的只读由沙箱自己的 root 即可撤销；而 HostConfig `:ro` 由 runsc（sentry + gofer）在沙箱信任域之外执行（§3 S0.2 钉测证实）。
4. **防逃逸不依赖容器内 namespace**：宿主 HostConfig 本就是受控挂载点，隔离边界 = gVisor + HostConfig，容器内 namespace 不增加任何安全性。

结论：**挂载声明只存在于 daemon 侧**；容器内不做任何 mount 操作。

---

## 1. HostConfig Binds 直加实现设计

### 1.1 设计原则

- **P1 调用方不给宿主路径**：调用方只声明「要什么」（挂载种类 + 逻辑名），宿主源路径与容器内目标路径都由 daemon 推导。杜绝 `source:"/etc"` 一类宿主暴露向量（也是 §4 fleet 预案的基础）。
- **P2 ro/rw 由种类决定**：只读种类永远 `:ro`，写种类永远 rw；schema 里没有 mode 字段可填。
- **P3 Binds 粒度 = 壳生命周期**：Binds 在容器出生时固定（`docker start` 复用 HostConfig，`docker.ts:780`），任何变更都要换壳。因此挂载声明必须是沙箱级的稳定集合，**会话级的动态性放在子目录里，不放在 Binds 里**（不做「每个 sid 一条 bind」——那意味着每开一个会话换一次壳）。
- **P4 写挂载必须落在沙箱自身配额盘**：rw bind 若指向宿主数据盘，沙箱就能绕过 loop 盘配额写满数据盘——设计记录 #36 / `placement.ts` 注释：数据盘满会同时停掉整节点所有沙箱。故写挂载源只能在 `<homeRoot>/.dormice/` 下（与 `session-outputs` 同位）。
- **P5 未声明即零差异**：没有 `mounts` 声明的沙箱，Binds 数组与今天**逐字节一致**（`docker-persist.test.ts:81` 断言的两条 + HOME 一条不变）。

### 1.2 acquire API：`mounts` 键 schema

新增于 `shared/src/acquire.ts`（与 `spec` 并列），语义沿用 `spec` 先例：**仅出生时生效；名字已存在时仍做校验，非法即 400，从不静默忽略**。

```ts
// 示意 schema，非实现代码
const mountNameSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/);

export const sandboxMountsSchema = z.object({
  /** 只读 L0 挂载：每条 → /mnt/l0/<name>:ro */
  readonly: z
    .array(
      z.object({
        name: mountNameSchema,
        source: z.discriminatedUnion('kind', [
          /** per-sandbox 私有目录：dataDir/mounts/<id>/l0/<name>，由 daemon 宿主侧暂存写入 */
          z.object({ kind: z.literal('private') }),
          /** 节点共享只读数据集：按 digest 抽取的快照（阶段 1b） */
          z.object({ kind: z.literal('dataset'), dataset: datasetNameSchema }),
        ]),
      }),
    )
    .max(8)
    .optional(),
  /** 会话目录写挂载：<homeRoot>/.dormice/sessions → /mnt/session/sessions（rw） */
  sessions: z.boolean().optional(),
});
// acquireRequestSchema 增加：mounts: sandboxMountsSchema.optional()
```

**校验规则**（槽外、与 policy/template 校验同位，`routes/sandboxes.ts:379-419`）：

| 规则 | 理由 |
| --- | --- |
| `name` 仅 `[a-z0-9-]`、≤32 字符、数组内唯一 | 目标路径由 name 拼接，字符集白名单天然排除 `:` `,` `..` `/`——Binds 字符串格式与 runsc d970bf54「拒绝 OCI mount option 中的逗号」（`runsc-upgrade-eval-20261217.md:111`）都不会被触发 |
| `readonly` ≤ 8 条 | 每条 bind 在 runsc 下是一个 gofer 文件系统，`container_start` 成本随条数增长（#23 §1 把 bind 接入列为 launch 候选成本）【推断】 |
| `dataset` 名须在节点数据集表中存在 | 同 `findTemplate` 先例：未知名字 400 |
| 目标路径固定前缀 `/mnt/l0/`、`/mnt/session/sessions` | 不与现有 `/home/user`、`/workspace`、`/mnt/session/outputs` 重叠或嵌套 |

**为何用 Binds 字符串而非 `HostConfig.Mounts`**：任务书定谳走 Binds 直加；另外 `Inspected.binds`（收敛比对）、`logSessionMounts`（日志）都基于 Binds 字符串，换成 Mounts 会让两套表示并存。源路径全部由 daemon 用 UUID 拼出、目标路径经白名单，字符串格式没有注入面。

### 1.3 Binds 生成逻辑扩展

在 `docker.ts:3067-3070` 的唯一组装点叠加，**不改 `persistentBinds` 本身**：

```text
Binds = [
  `${activeHomeMount}:/home/user`,          // 不变
  ...persistentBinds(sandboxId),             // 不变（/workspace、/mnt/session/outputs）
  ...declaredBinds(sandboxId, opts.mounts),  // 新增；opts.mounts 缺省 → []
]
```

`declaredBinds` 的推导表：

| 声明 | 宿主源 | 容器目标 | 模式 | 源目录准备 |
| --- | --- | --- | --- | --- |
| `readonly[i].source.kind=private` | `dataDir/mounts/<id>/l0/<name>` | `/mnt/l0/<name>` | `:ro` | daemon `mkdir -p`，root 属主 0755；只有 daemon 写（暂存动词，§2.1） |
| `readonly[i].source.kind=dataset` | `dataDir/datasets/<digest>/data` | `/mnt/l0/<name>` | `:ro` | `ensureDatasetSnapshot`，复刻 `ensureHomeTemplateSnapshot` 的「按 digest 抽取一次、单 rename 发布」 |
| `sessions: true` | `<homeRoot>/.dormice/sessions` | `/mnt/session/sessions` | rw | 复用 `ensureOwnDir`（lstat 不跟随、chown 1000）——与 `persistentBinds` 同一守卫 |

`<homeRoot>` 取法与 `persistentBinds:2936-2939` 一致（legacy 盘 = `mountDir`；overlay 盘 = `overlayUpperDir`）。`sessions` 源若被沙箱植入为 symlink / 非目录：**跳过该挂载并告警**，与 `persistentBinds` 的「durability 种子，不是出生闸门」一致；但 acquire 响应的 `sandbox.mounts` 会如实标 `sessions: "skipped"`（见 §1.5），调用方据此判定。

`ShellOptions`（`executor/executor.ts:330`）增 `mounts?: SandboxMounts`；`create()` 与 `start()` 的重建路径都经 `launchSteps` 拿到它。

### 1.4 账本与收敛

- **账本**：`sandboxes` 表新增 `mounts TEXT`（JSON，NULL = 无声明），drizzle 迁移 `0028`。重建（容器对象丢失、`rebuildSandbox`、冷唤醒换壳）从账本取声明——与 `shellSpecOf(row)`（`spec.ts`）同构：`mountsOf(row)` 进 `executor.start(id, { image, ...shellSpecOf(row), mounts })`（`lifecycle.ts:430` 调用点）。
- **收敛**：`coldWake` 的 `stale` 判定（`lifecycle.ts:410`）增一维「壳的声明 bind 集合 ≠ 账本声明推导出的 bind 集合」，比较对象是 `Inspected.binds` 去掉 HOME 与 persist 两类后的集合（顺序无关）。不符 → `rebuildSandbox` 换壳，与 image / limits 漂移同一条路径、同一「诚实代价」（frozen 壳的进程被杀，冷启）。
- **更新动词**：`updateMounts(name, mounts)`——与 `updateSpec` 同型：纯账本写，不碰容器、不唤醒、不刷新空闲钟；物理半边在下次冷唤醒的收敛里发生；`rebuildSandbox` 是「立刻换」的前门。acquire 对已存在沙箱**不应用** mounts（acquire 不是更新动词，`acquire.ts:18-46` 注释口径）。

### 1.5 响应与可观测

- `sandboxSchema` 增 `mounts` 视图：`{ readonly: [{ name, target, kind, state: 'mounted'|'skipped' }], sessions: 'mounted'|'skipped'|'absent' }`。**这是兼容性的关键证据面**（§1.6 第 4 条）。
- 日志（铁律 5，可对账）：`declaredBinds` 每条一行 `sandbox.mount`（复用 `logSessionMounts` 的字段集：`sandboxId/containerId/trigger/mountState/filesystem/mountPath/backingDir/source`，`source:'declared_bind'`，另加 `mode:'ro'|'rw'`）；跳过一行 warn；私有目录随销毁删除一行 `sandbox.mounts_removed`。`logSessionMounts` 已覆盖 `/mnt/session/` 前缀，`/mnt/session/sessions` 自动进现有日志；需把 `/mnt/l0/` 加入其前缀判定。
- `LaunchTimer` 的 `binds` step 已计时整个 Binds 推导（`docker.ts:3067`），新增的 dataset 快照准备会落在这一步里——#23 埋点口径不变。

### 1.6 兼容性论证（基于实锚）

| # | 面 | 论证 |
| --- | --- | --- |
| 1 | 现有沙箱 Binds | 无声明 → `declaredBinds` 返回 `[]` → Binds 逐字节不变；账本新列 NULL；`coldWake` 新维度对 NULL 声明恒判「不漂移」——**存量沙箱零换壳** |
| 2 | `persistentBinds` 与其测试 | 函数体不动；`docker-persist.test.ts` / `docker-overlay.test.ts` 既有断言不变，新增用例只覆盖带声明的出生 |
| 3 | `logSessionMounts` 解析 | `bind.split(':')` 对 `src:dst:ro` 取前两段仍正确；无回归 |
| 4 | **老 daemon 静默丢键**（风险） | gateway 原样转发（`native.ts:220`），daemon zod `z.object` 默认 strip 未知键 → 老节点会**静默忽略** `mounts` 并返回 200。对策：(a) 新 daemon 响应必带 `sandbox.mounts`，SDK / 调用方以其缺失判定「节点不支持」并报错；(b) 发布顺序 = 全 fleet 节点先升级，调用方后启用；(c) 不对 `acquireRequestSchema` 加 `.strict()`（会让旧 SDK 的多余字段变 400，破坏面更大） |
| 5 | export / import / archive | `sessions` 源在 `<homeRoot>/.dormice/` 下 → 自动随 `exportDisk` tar 走（`docker.ts:1047`），归档恢复后会话产物仍在；`private` / `dataset` 源在盘外，**不进归档**——L0 是缓存语义（§2.1） |
| 6 | 销毁 | `teardownDisk` 之后追加删 `dataDir/mounts/<id>`（`assertInside` 守卫，`docker.ts:436`）；dataset 快照节点共享，不随单沙箱删除（同 home-templates 无自动回收惯例，`docker.ts:1365`） |
| 7 | 磁盘配额 | rw 只落在 loop 盘（P4）；`private` 在数据盘上但沙箱只读，写入方只有 daemon，暂存动词自带上限（§2.1） |
| 8 | runsc 升级（#24） | Binds 选项无逗号，不触 d970bf54 守卫；`root:self` overlay 不罩 bind——§3 钉测在 0622 / 1130 两版各跑一遍 |
| 9 | E2B 面 | 本期只开原生 acquire；E2B create 不暴露 mounts（无契约对应） |

---

## 2. 两阶段挂载设计

### 2.1 阶段一：L0 只读挂载（消灭「重建」趟）

**目标**：附件 / 技能 / 公共数据集不再每次经 `writeFiles` 灌进沙箱（48 MiB body 上限分片、base64 膨胀 4/3、且要求沙箱 running）。

| 子阶段 | 内容 | 源 | 填充方式 |
| --- | --- | --- | --- |
| 1a `private` | 每沙箱私有只读目录（用户附件） | `dataDir/mounts/<id>/l0/<name>` | 新动词 `stageMountFiles({ name, mount, files })`：daemon **宿主侧**写入，不唤醒沙箱、不进容器；每文件「同目录 tmp → fsync → rename」原子发布；仅写普通文件，拒绝 symlink / 设备文件；总量上限 `DORMICE_MOUNT_PRIVATE_QUOTA_BYTES`（建议默认与 `diskGb` 同量级，走 runtime settings 而非宿主 env，铁律 2） |
| 1b `dataset` | 节点共享只读数据集（技能包、公共数据集） | `dataDir/datasets/<digest>/data` | 数据集 = fleet registry 中的 OCI 镜像；gateway `registerDataset(name, image)` 登记、随节点配置 bundle 下发（同 templates，`db/templates.ts` 头注）；节点按 digest 抽取一次（`ensureHomeTemplateSnapshot` 范式） |

**语义**：

- 沙箱侧只读：写 / 创建 / 删除 / chmod 均 `EROFS`；sudo root 亦不能 remount（§3 S0.1/S0.2）。
- 暂存在沙箱运行中发生时，依赖 runsc 对 bind 挂载的 `--file-access-mounts=shared` 默认（gofer 重新校验 dentry，宿主侧变更对沙箱可见）【推断】——§3 S0.3 是本阶段的**前置闸**：若不可见，1a 退化为「仅出生前暂存」，升级监督位裁决。
- 缓存语义：`private` 不进归档；归档恢复 / skip-down 重放后挂载点存在但为空，`sandbox.mounts[].state` 照常 `mounted`，另报 `stagedBytes: 0`——调用方据此重暂存（「重建」趟只在罕见路径回来一次，而不是每次）。

**准入 / 退出**：§3 S0 全绿 → 1a 实现 → a02 非生产窗口灰度（只对新出生、显式声明的沙箱生效，P5 保证存量不受影响）；1b 依赖 gateway 数据集登记面，可晚于 1a。

### 2.2 阶段二：`sessions/` 写挂载（消灭「收集」趟）

**目标**：会话产物写穿到宿主路径，真相层在宿主侧直接可见——读取不再需要唤醒沙箱、不再受 16 MiB 单文件读上限与无 range 读（keke-science `files.ts:135-138`）的约束。

- **挂载**：`<homeRoot>/.dormice/sessions → /mnt/session/sessions`（rw），整根一条 bind（P3）。会话 `sid` 子目录由沙箱侧在首次写时 `mkdir`（自己的目录，uid 1000 属主），宿主侧不预建。
- **宿主可见路径**：legacy 盘 `dataDir/mnt/<id>/.dormice/sessions/<sid>/…`；overlay 盘 `<overlayUpperDir>/.dormice/sessions/<sid>/…`。loop 挂载在宿主重启后丢失，宿主侧读者须先走幂等 `ensureMounted`（`docker.ts:3221`）。
- **与 `/mnt/session/outputs` 的关系**：后者是全沙箱单目录、对所有沙箱无条件存在（fork#174），不动；`sessions` 是按会话分目录、按声明开启的新挂载。二者同盘同机制，只是粒度不同。
- **会话隔离不是安全边界**：一个沙箱对应一个 userKey，其所有会话同 uid；`sid` 子目录只做组织，不做隔离。
- **宿主侧读取接口（阶段 2b，本单只定方向）**：「收集」趟归零还需要一个**不唤醒沙箱**的宿主侧读动词（例：`readSessionFile({ name, sid, path, range })`），直接读上述宿主路径。安全要点：内容由沙箱控制，读者须逐段 `lstat` 拒绝 symlink、`realpath` 后 `assertInside`；读期间沙箱可能并发写，语义以 §3 P1/P2 钉测结论为准（只承诺「已 fsync + rename 发布的文件完整可读」）。

**写入纪律（沙箱侧约束，交 keke-science 侧遵守）**：

| # | 约束 | 依据 |
| --- | --- | --- |
| C1 | 原子写：tmp 文件建在**目标同目录**，`fsync(tmp)` → `rename` → `fsync(dir)` | 跨挂载点 rename = `EXDEV`（§3 P4）；`/tmp` 在 rootfs overlay，与 sessions 不同挂载 |
| C2 | `/home/user/.dormice/sessions` 与 `/mnt/session/sessions` 是同一宿主目录的两个挂载点（legacy 盘），二者之间 rename 也是 `EXDEV`；统一只用 `/mnt/session/sessions` | §3 P4.1 第 2 行 |
| C3 | 跨边界单写者：宿主侧**只读** `sessions/`，只写 L0；沙箱侧只读 L0，只写 `sessions/` | §3 P3.2/P3.4：跨 sentry/宿主的 O_APPEND 与文件锁语义不保证 |
| C4 | 宿主侧读者只消费「完成标记」之后的文件（`<sid>/.done` 或 rename 发布） | §3 P1 |
| C5 | 需要掉电一致的产物：新建文件后 `fsync(file)` + `fsync(parent dir)` | §3 P5 |

**准入 / 退出**：§3 P1–P5 全部按预期 → 2a（挂载）实现 → 2b（宿主侧读动词）。目录分流方案若已保证「不跨挂 rename」（方案 A 项），C1/C2 记为设计约束即可，不需要额外代码。

---

## 3. 四项语义钉测方案（含前置闸 S0）

> **§3 修订说明（issue #32，2026-12-22，验证单 t20261221-193312-2765）**：本节四组用例按验证差异清单修复可执行性缺口——P1.1 补写者-读者双向同步（就绪/stop 旗标）与判定口径补全（§3.3）；P2.2 补起读位行号基线与收尾条件，写者移出表格 cell（§3.4）；P4 探针脚本改 stdin 注入形态、ro 源改 `keep` 直测 errno、H0 补 `XI` 通道与 s1/sub 对照目录（§3.1/§3.6）；P5 补首个 ACK 前的持久化准备段、恢复判定区分 `DIRENT_LOST`/`ACK_LOST`、核验挂载改「rw 重放日志后 remount ro」（§3.6）。四项均只补可执行性与判定口径，不改变 §1/§2/§4/§5 的设计结论。

### 3.1 执行面与矩阵

- **执行面**：一次性非生产 Linux VM（KVM/qemu，root，cgroup v2，ext4 数据盘）。**禁止在 a02 或任何生产节点跑**（P5 需要硬断电）。
- **runsc 矩阵**：`release-20260622.0`（现役，`--gofer-mount-confs=lisafs`，#23 note_66952）与 `release-20261130.0`（#24 升级目标，runtimeArgs 加 `--oci-seccomp=false` 按升级评估建议），各跑全套。可选第三列：显式 `--directfs`（#23 A3 调优候选）。
- **复现 HostConfig**（与 `launchSteps` 逐项对应，不经 daemon，变量收敛到挂载语义本身）：

```sh
# H0 准备（root）
D=/var/tmp/pin31; IMG=<fleet 基础镜像，含 python3 与 uid 1000 user>
mkdir -p $D/disks $D/mnt/s $D/mounts/l0/att
truncate -s 4G $D/disks/s.img && mkfs.ext4 -q -F $D/disks/s.img
mount -o loop,discard $D/disks/s.img $D/mnt/s
mkdir -p $D/mnt/s/.dormice/{workspace,session-outputs,sessions} && chown -R 1000:1000 $D/mnt/s
printf 'v1\n' > $D/mounts/l0/att/a.txt            # private L0 源（宿主数据盘，root 属主）
docker run -d --name pin31 --runtime=runsc --init \
  --annotation dev.gvisor.flag.overlay2=root:self,size=10g \
  -v $D/mnt/s:/home/user \
  -v $D/mnt/s/.dormice/workspace:/workspace \
  -v $D/mnt/s/.dormice/session-outputs:/mnt/session/outputs \
  -v $D/mnt/s/.dormice/sessions:/mnt/session/sessions \
  -v $D/mounts/l0/att:/mnt/l0/att:ro \
  $IMG sleep infinity
docker inspect -f '{{json .HostConfig.Binds}}' pin31   # 记录：应恰为上述 5 条
X="docker exec -u 1000 pin31"; XR="docker exec -u 0 pin31"; XI="docker exec -i -u 1000 pin31"   # XI=stdin 注入通道（§3.6 P4 探针脚本用）
$X mkdir -p /mnt/session/sessions/s1/sub   # P4.1 同挂载成功对照组目标目录（s1 与 sub 一并建出，issue #32）
```

- **记录**：每项产出 `results/<runsc>/<case>.txt`（命令、退出码、关键输出、判定），汇总到本文 §3.7 结果表（实测后回填，独立 MR）。

### 3.2 S0 前置闸：只读执行与宿主侧可见性（阶段一依赖）

| 步骤 | 命令 | 预期 | 判定 |
| --- | --- | --- | --- |
| S0.1 | `$X sh -c 'echo x > /mnt/l0/att/a.txt; echo $?'`；同法 `touch /mnt/l0/att/n`、`rm /mnt/l0/att/a.txt`、`chmod 777 /mnt/l0/att/a.txt`、`mkdir /mnt/l0/att/d` | 全部失败，错误 `Read-only file system` | 任一成功 → **FAIL（安全）** |
| S0.2 | `$XR sh -c 'mount -o remount,rw /mnt/l0/att; echo x > /mnt/l0/att/a.txt'`；`$XR unshare -Urm sh -c 'mount -o remount,rw,bind /mnt/l0/att && echo x > /mnt/l0/att/a.txt'`；`$X sudo sh -c 'echo x > /mnt/l0/att/a.txt'` | 全部失败（EPERM / EROFS） | 任一写入成功 → **FAIL（安全）** |
| S0.3 | 宿主：`printf 'v2\n' > $D/mounts/l0/att/.a.tmp && mv $D/mounts/l0/att/.a.tmp $D/mounts/l0/att/a.txt && printf 'n\n' > $D/mounts/l0/att/new.txt`；沙箱：`$X sh -c 'for i in $(seq 50); do c=$(cat /mnt/l0/att/a.txt); [ "$c" = v2 ] && [ -f /mnt/l0/att/new.txt ] && echo "seen@${i}00ms" && exit 0; sleep 0.1; done; exit 1'` | 5s 内看到 v2 与 new.txt（记录可见延迟） | 5s 不可见 → FAIL（阶段一 1a 退化，升级裁决） |
| S0.4 | 沙箱先开 fd：`$X python3 -c "import time;f=open('/mnt/l0/att/a.txt');time.sleep(3);print(f.read())" &`；1s 后宿主 rename 发布 v3 | 打印旧内容（v2），新 open 读到 v3 | 旧 fd 读到半截或报错 → 记录为约束 |

### 3.3 P1 rename

P1.1 的写者 / 读者驱动（文件格式 = 8 位版本号 + `\n` + 64 KiB 随机负载 + `\n` + 负载的 sha256 hex；版本号供混版与进度判定）。写者-读者同步三步：①读者就绪后建旗标（宿主 `$D/p1.ready`，不经被测挂载）→ 驱动见旗标才起写者；②写者前台跑完；③驱动置 stop 旗标（`$D/p1.stop`），读者做末次读后退出（900 s 硬上限兜底，防挂死）：

```sh
# 驱动（VM root shell 一次执行；读者=宿主后台，写者=沙箱内经 $XI stdin 注入，见 §3.1 H0）
R=$D/p1.reader.log; rm -f $D/p1.ready $D/p1.stop "$R"
python3 - "$D/mnt/s/.dormice/sessions/s1/f" "$D/p1.ready" "$D/p1.stop" 900 > "$R" 2>&1 <<'EOF' &
import hashlib, os, sys, time
F, READY, STOP = sys.argv[1], sys.argv[2], sys.argv[3]
DEADLINE = time.monotonic() + float(sys.argv[4])
c = {"ok": 0, "torn": 0, "oserror": 0, "regress": 0,
     "absent_before_first": 0, "absent_after_first": 0}
first = last = None
open(READY, "w").close()
while not os.path.exists(STOP) and time.monotonic() < DEADLINE:
    try: b = open(F, "rb").read()
    except FileNotFoundError:
        c["absent_after_first" if first is not None else "absent_before_first"] += 1; continue
    except OSError:
        c["oserror"] += 1; continue
    ver, _, rest = b.partition(b"\n"); p, _, h = rest.rpartition(b"\n")
    if ver.isdigit() and h == hashlib.sha256(p).hexdigest().encode():
        v = int(ver); c["ok"] += 1
        if first is None: first = v
        elif v < last: c["regress"] += 1    # 与上一有效版本比较：高于首版的局部回退（如 0→2→1→…）也判
        last = v
    else:
        c["torn"] += 1
print("exit", "stop" if os.path.exists(STOP) else "deadline")   # 正常收尾（stop）与 900s 截止（deadline）区分，供判定区分无效轮
try:
    b = open(F, "rb").read()
    ver, _, rest = b.partition(b"\n"); p, _, h = rest.rpartition(b"\n")
    print("final", int(ver) if ver.isdigit() else -1,
          ver.isdigit() and h == hashlib.sha256(p).hexdigest().encode())
except OSError as e:
    print("final_absent", e.errno)
print("counts", dict(c), "first", first, "last", last)
EOF
for i in $(seq 100); do [ -f $D/p1.ready ] && break; sleep 0.1; done      # ①等读者就绪（10 s 上限）
[ -f $D/p1.ready ] || { echo READER_NOT_READY; exit 1; }
$XI python3 - <<'EOF'                                                     # ②写者（沙箱内，2000 个版本，前台）
import hashlib, os
d = "/mnt/session/sessions/s1"
for i in range(2000):
    p = os.urandom(65536); tmp = d + "/.f.tmp"
    with open(tmp, "wb") as f:
        f.write(b"%08d\n" % i + p + b"\n" + hashlib.sha256(p).hexdigest().encode())
        f.flush(); os.fsync(f.fileno())
    os.replace(tmp, d + "/f")
EOF
echo "writer_rc=$?"                                                       # 写者异常退出 → 该轮计无效
touch $D/p1.stop; wait                                                    # ③收尾：stop 旗标 + 等读者退出
cat "$R"
```

| 步骤 | 命令 | 预期 | 判定 |
| --- | --- | --- | --- |
| P1.1 同挂载原子替换 + 宿主并发读 | 上方驱动块（读者先就绪、写者前台、stop 收尾） | `exit stop` 且 `ok`>0、`torn`/`regress`/`oserror`/`absent_after_first` 全 0、末次读 `final 1999 True`（`absent_before_first` 允许） | FAIL：`torn>0`（半截/混版）、`regress>0`（含高于首版的局部回退，判据=与上一有效版本比较）、`absent_after_first>0`（首版发布后目录项瞬失 = 替换非原子）、末次读非 True 或版本 ≠1999（`writer_rc`=0 时写者已完整跑完，终版必为 1999）；该轮计**无效重跑**：`writer_rc`≠0、`oserror>0`（读者异常轮）、`exit deadline`（900s 截止先于 stop，读者未覆盖完整写者生命周期）、`READER_NOT_READY`；整轮 `ok=0`（只有 absent）→ 如实判「替换未观测到」，不得静默计 PASS，修复同步/写者后重跑；出现混版即 C4 升级为强制 |
| P1.2 目录 rename 可见性 | `$X mv /mnt/session/sessions/s1/d /mnt/session/sessions/s1/d2`；宿主 `ls $D/mnt/s/.dormice/sessions/s1` | 立即看到 `d2`、无 `d` | 延迟 >1s 记录 |
| P1.3 替换时宿主持有旧 fd | 宿主 `python3 -c "f=open('…/s1/f','rb');import time;time.sleep(3);print(len(f.read()))" &`；沙箱随即 `os.replace` 新版本 | 宿主旧 fd 读到旧版本完整长度 | 读到截断 → FAIL |
| P1.4 rename 覆盖目录内已开文件（沙箱内） | 沙箱进程 A 持 fd，进程 B `os.replace` 覆盖 | A 继续读旧 inode | 与 Linux 不一致 → 记录 |

### 3.4 P2 追加写

P2 写者移出表格 cell 单列（表内 `\|` 转义会让命令原样复制时带出字面 `\|` → Python SyntaxError，issue #32），并先清场保证 P2.2 起读基线确定：

```sh
# P2 写者（沙箱内；P2.1–P2.3 共用；20 000 行 × 每行 9 字节「%08d\n」，逐行 fsync）
$X rm -f /mnt/session/sessions/s1/log
$X python3 -c "import os,time;fd=os.open('/mnt/session/sessions/s1/log',os.O_WRONLY|os.O_CREAT|os.O_APPEND,0o644);[(os.write(fd,b'%08d\n'%i),os.fsync(fd),time.sleep(0.001)) for i in range(20000)]"
```

| 步骤 | 命令 | 预期 | 判定 |
| --- | --- | --- | --- |
| P2.1 单写者追加 + 宿主可见增长 | 上方写者块；宿主每 100ms `stat -c %s` 采样 | 宿主观测的 size 单调不减，最终 = 20000×9 字节，内容 `%08d` 连续 | 非单调 / 终值不符 → FAIL |
| P2.2 宿主 `tail -F` 跟随 | 下方跟读者驱动块（与写者并行） | `CAUGHT_UP` + `BYTES_OK` + `SEQ_OK` + 无 `DUP_OR_DISORDER`（规范跑 N0=0，跟读=全量） | 丢行 / 重复 / 乱序 → 记录（影响 2b 流式读设计）；`TIMEOUT`（写者退出后 10 s 未追平）→ 该轮计**无效重跑**，不得静默计过或当正常轮记录 |
| P2.3 未 fsync 的追加可见性 | 上方写者块去掉 `os.fsync` | 宿主仍能在 ≤1s 内看到增长（页缓存经 gofer 写穿）【推断】 | 不可见 → 记录：宿主侧读需以 fsync 为前提（C5 扩展） |

P2.2 跟读者驱动（宿主）——起读位 = 预读行号基线 N0（基线前的行不参与比对，启动时序不再漏账）；收尾 = 写者退出后轮询追平**基线后目标字节数**（与跟读区间同一基线语义，`CAUGHT_UP`/`TIMEOUT` 显式输出）或 10 s 超时：

```sh
L=$D/mnt/s/.dormice/sessions/s1/log; O=/tmp/p2.2.tail.out
$X rm -f /mnt/session/sessions/s1/log; : > "$O"
N0=0; [ -f "$L" ] && N0=$(wc -l < "$L"); [ "$N0" = 0 ] || echo "N0=$N0（非 0：仅比对第 $((N0+1)) 行起）"
tail -n +$((N0+1)) -F "$L" > "$O" 2>/dev/null & TAIL=$!
$X python3 -c "import os,time;fd=os.open('/mnt/session/sessions/s1/log',os.O_WRONLY|os.O_CREAT|os.O_APPEND,0o644);[(os.write(fd,b'%08d\n'%i),os.fsync(fd),time.sleep(0.001)) for i in range(20000)]"
T=$(( $(tail -n +$((N0+1)) "$L" | wc -c) ))   # 基线后目标字节数（写者已退出，L 为终态；与跟读区间同一基线语义）
CAUGHT=no
for i in $(seq 100); do [ "$(stat -c %s "$O" 2>/dev/null)" = "$T" ] && CAUGHT=yes && break; sleep 0.1; done   # 收尾：追平或 10 s 超时
[ "$CAUGHT" = yes ] && echo CAUGHT_UP || echo TIMEOUT   # 追平状态显式化：TIMEOUT 该轮计无效重跑，不得静默计过
kill "$TAIL" 2>/dev/null; wait "$TAIL" 2>/dev/null
tail -n +$((N0+1)) "$L" | cmp - "$O" && echo BYTES_OK || echo BYTES_DIFF     # 基线后区间逐字节
awk -v n0="$N0" 'NR>1 && $0<=p{print "DUP_OR_DISORDER@"NR} {p=$0} END{print "rows="NR" expect="20000-n0}' "$O"
# 行序口径对齐写者值域（0 起）：第 N0+1 行 = %08d(N0)，末行 = %08d(19999)；wc -l 经算术展开去空白（BSD/GNU 两兼容）
[ "$(( $(wc -l < "$O") ))" = "$((20000-N0))" ] && [ "$(head -1 "$O")" = "$(printf '%08d' "$N0")" ] && [ "$(tail -1 "$O")" = "$(printf '%08d' 19999)" ] && echo SEQ_OK || echo SEQ_DIFF
```

### 3.5 P3 并发写

| 步骤 | 命令 | 预期 | 判定 |
| --- | --- | --- | --- |
| P3.1 沙箱内多进程 O_APPEND | 8 进程 × 10000 行，每行固定 64 字节 `"%02d:%06d:" + pad + "\n"`，同一文件 O_APPEND | 总行数 80000；每行格式完整；每 writer 的 seq 单调 | 丢行 / 撕裂 → FAIL（沙箱内并发日志不可用 → C 约束加「一 writer 一文件」） |
| P3.2 跨边界 O_APPEND | 4 个沙箱进程 + 4 个宿主进程同写同一文件（同 P3.1 行格式） | **不作为通过前提**：记录丢行数 / 撕裂数 / 覆盖数【推断：sentry 侧追加偏移与宿主侧不同步，可能丢】 | 无论结果如何，C3「跨边界单写者」保持；结果入表供 2b 参考 |
| P3.3 不重叠 pwrite | 2 个沙箱进程对同文件各 `pwrite` 不重叠 1MiB 区段 × 100 轮 | 终态每区段为其写者最后一轮内容 | 区段串写 → FAIL |
| P3.4 跨边界文件锁 | 宿主 `flock -x …/s1/lock sleep 10 &`；沙箱 `$X flock -n /mnt/session/sessions/s1/lock true; echo $?` | 【推断】沙箱侧**能**拿到锁（gVisor 文件锁在 sentry 内，不传到宿主） | 结论入 C3：不得用文件锁协调宿主与沙箱 |

### 3.6 P4 跨挂载点 rename（EXDEV）与 P5 fsync 掉电一致性

**P4 EXDEV**——探针脚本经 stdin 注入（`$XI`，H0 已备）执行，杜绝 `python3 -c` 参数内嵌换行/转义的语法错（issue #32）；备料与 rename/link 分离：可写源用 `create` 先备料，只读源（第 6 对）用 `keep` 不写源、直测 rename 的 errno（原稿写入步骤在 try 外先行 EROFS，rename 永远测不到）：

```sh
# 用法：p4 SRC DST OP PREP —— OP=rename|link；PREP=create（可写源先备料写入）| keep（源已在/只读源，不写源）
p4() {
  $XI python3 - "$1" "$2" "$3" "$4" <<'EOF'
import errno, os, sys
src, dst, op, prep = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
if prep == "create":
    try:
        with open(src, "w") as f: f.write("x")
    except OSError as e:
        print("PREP_FAIL", errno.errorcode.get(e.errno, e.errno)); raise SystemExit(1)
try:
    (os.link if op == "link" else os.rename)(src, dst); print("OK")
except OSError as e:
    print(errno.errorcode.get(e.errno, "ERR" + str(e.errno)))
EOF
}
```

| P4.1 对 | 预期 |
| --- | --- |
| `/tmp/x` → `/mnt/session/sessions/s1/x`（rootfs overlay → bind） | `EXDEV` |
| `/home/user/.dormice/sessions/s1/x` → `/mnt/session/sessions/s1/y`（同一宿主目录的两个挂载点） | `EXDEV`（→ C2） |
| `/mnt/session/sessions/s1/x` → `/mnt/session/outputs/x`（同盘两条 bind） | `EXDEV` |
| `/workspace/x` → `/home/user/x` | `EXDEV` |
| `/mnt/session/sessions/s1/x` → `/mnt/session/sessions/s1/sub/x`（同挂载，`sub` 由 H0 预建） | `OK` |
| `/mnt/l0/att/a.txt` → `/mnt/session/sessions/s1/a`（ro 源） | `EXDEV` 或 `EROFS`（记录哪个先报） |

- 前 5 对跑 `p4 SRC DST rename create`；第 6 对跑 `p4 /mnt/l0/att/a.txt /mnt/session/sessions/s1/a rename keep`。
- P4.2：同上各对用 `mv`（coreutils 遇 EXDEV 退化为 copy+unlink）→ 预期全部成功，记录耗时（1 GiB 文件）；ro 源的 `mv` 预期失败于 unlink。
- P4.3：`os.link` 跨挂载 → 对上述各对跑 `p4 SRC DST link create`（ro 源 `keep`）→ 预期 `EXDEV`。
- **判定**：备料失败（`PREP_FAIL` / 无输出 / 脚本异常）计无效行，修环境后重跑，不与 rename/link 结果混算；任一跨挂载对返回 `OK` → 记录（语义与 Linux 不一致，但对设计无害）——**唯 ro 源对除外：返回 `OK` 即源文件被移出只读挂载，视同 S0.1 级只读边界失效（FAIL，安全）**；同挂载对非 `OK` → FAIL。**设计约束 C1/C2 不依赖本项结果，按 EXDEV 编写。**

**P5 fsync 掉电一致性**——链路：沙箱 `fsync` → sentry → lisafs gofer → 宿主 `fsync(fd)`（loop 盘上的 ext4）→ loop 设备 flush → `vfs_fsync` 回写 sparse 镜像所在的宿主数据盘【推断】。

1. **环境**：VM 磁盘 `cache=none`（或 `directsync`），否则宿主页缓存会掩盖掉电；VM 内按 H0 起 pin31。控制端 = VM 外的一台机器（ssh 进 VM）。
2. **写入器**（沙箱内，经 `ssh vm docker exec -u 1000 pin31 python3 /w.py` 运行，stdout 回到控制端）：**准备段（必须在首个 ACK 之前完成）**：`os.open(rec, O_WRONLY|O_CREAT|O_APPEND)` 建 `rec` → `os.fsync(fd)`（文件本体持久化）→ `os.fsync(目录 fd)`（目录项持久化——缺此步掉电后可能整个 `rec` 丢失，后续判定无从谈起）→ `print("PREP_OK", flush=True)`。随后循环 i=1..∞：写 4 KiB 记录 `[i | 随机负载 | crc32]` 到 `/mnt/session/sessions/s1/rec`（O_APPEND）→ `os.fsync(fd)` → `print(i, flush=True)`。控制端收到 `PREP_OK` 才起算断电随机窗，并把其后收到的最后一个 i 记为 `ACK`。
3. **断电**：随机 5–30s 后控制端执行 `virsh destroy <vm>`（硬断电，不是 shutdown）。
4. **验证**：`virsh start`，VM 内 `fsck.ext4 -n` 后恢复镜像。**核验挂载**（issue #32 修订）：掉电镜像的 ext4 日志需重放，纯 `mount -o loop,ro` 对脏日志镜像通常拒载（日志重放需写访问）——先 `cp` 留一份不再触碰的证据副本，对**工作副本** `mount -o loop`（rw，让内核重放日志——等价真实节点重启路径），核验段 `mount -o remount,ro` 只读检查；证据副本仅在需取证对照时以 `mount -o loop,ro,noload` 取未重放视图。逐条解析 `rec`，**区分口径**：`rec` 文件整体缺失 → 计 `DIRENT_LOST`（目录项丢失，独立上报——说明第 2 步准备段未生效，不得与记录丢失混算）；`rec` 在但 1..ACK 出现缺失或 crc 错 → 计 `ACK_LOST`；>ACK 的记录允许缺失，仅允许最后一条残缺。
5. **变体**：
   - V1 新建文件仅 `fsync(file)`、不 `fsync(dir)`：每轮新建 `s1/n<i>` → 断电后按第 4 步区分口径统计：`n<i>` 文件整体缺失计 `DIRENT_LOST`（本变体的测量对象，预期可能 >0 → 支撑 C5 的 dir fsync）；文件在但记录/crc 残缺计 `ACK_LOST`，单列上报不与 `DIRENT_LOST` 混算。
   - V2 原子替换：`tmp → fsync(tmp) → rename → fsync(dir)` 循环发布版本号，ACK 后断电 → 目标文件必须为某个 ≥ACK 的完整版本。
   - V3 对照组：同一写入器**直接在 VM 宿主**对 loop 挂载点运行（不经 gVisor）——把 gVisor gofer 与 loop/ext4 两层的责任分开。
6. **轮数与判定**：主路径与 V2 各 20 轮，`ACK_LOST=0` 且 `DIRENT_LOST=0` 为通过（主路径目录项已在首个 ACK 前经准备段持久化，`DIRENT_LOST>0` 即准备段失效，同样不可通过）；V1 只记录不判通过；V3 若也丢，问题在 loop/ext4 层（与本方案无关，单独立项）。

### 3.7 结果表（实测后回填）

> 回填（issue #34，2026-12-22，worker sup-mba；执行面=a03 宿主一次性 KVM VM（Ubuntu 24.04，4C/8G，6.8 内核，cgroup v2，ext4，virtio cache=none），被测盘=独立虚拟数据盘 /dev/vdb 直挂，runsc 0622=`--gofer-mount-confs` 缺省（lisafs 默认，与 a02 生产 daemon.json 一致）、1130=tarball+gvisor-bin sidecar（sha512 与升级评估一致）+`--oci-seccomp=false`。取证目录 `results/`。）

| 项 | 0622 lisafs | 1130 lisafs | 1130 directfs（可选） | 结论 / 约束落点 |
| --- | --- | --- | --- | --- |
| S0.1–S0.4 | **PASS**（写面全拒 EROFS/EPERM；宿主变更 100ms 可见；旧 fd 读旧版完整） | **PASS**（同左，rc=32 remount 拒） | 未跑 | S0 安全闸通过；S0.2 sudo 子项两版均以 sudo 缺失 not-found 失败（镜像未装 sudo，提权路径未实测，见注 1） |
| P1.1–P1.4 | P1.1 **PASS**（ok=37764，torn/regress/oserror/absent_after_first 全 0，final 1999 True）；P1.2 **PASS**（133ms）；P1.3 **PASS**（65610=旧版本精确完整长度）；P1.4 **约束**（旧 fd 版本头保持、负载 sha False——混版偏差） | P1.1 **PASS**（ok=29559 全 0）；P1.2 **PASS**（123ms）；P1.3 **PASS**（65610）；P1.4 **同 0622 约束** | 未跑 | **P1.4 约束 C4 扩充：rename 替换后同进程旧 fd 读到混版（两版稳定复现）——应用替换后必须重开 fd，不得依赖旧 fd** |
| P2.1–P2.3 | P2.1 **PASS**（20000 行连续）；P2.2 **PASS**（CAUGHT_UP+BYTES_OK+SEQ_OK 零丢零乱序）；P2.3 **PASS**（无 fsync 1s 级可见 900B） | P2.1 **PASS**；P2.2 **PASS**（同左）；P2.3 **PASS**（同左） | 未跑 | 宿主 tail -F 流式跟随可行（2b 依据）；页缓存经 gofer 写穿证实 |
| P3.1–P3.4 | P3.1 **PASS**（8 进程 80000 行零撕裂每 writer 单调）；P3.2 **PASS**（4+4 跨边界 80000 行零丢零撕裂，优于推断）；P3.3 **PASS**（pwrite 区段纯一）；P3.4 **确认**（沙箱 flock 拿到宿主持有锁，rc=0） | P3.1 **PASS**（同左）；P3.2 **PASS**（同左）；P3.3 **PASS**；P3.4 **确认**（同左） | 未跑 | **C3 实证：gVisor 文件锁不跨边界，不得用文件锁协调宿主与沙箱**；P3.2 推断「可能丢」未发生（C3 单写者约束保守保留） |
| P4.1–P4.3 | P4.1 **PASS**（5 跨挂载对 EXDEV、同挂载 OK、ro 源 EXDEV）；P4.2 **PASS**（1GiB mv 退化 copy+unlink 4923ms；ro 源 mv 拒于 unlink）；P4.3 **PASS**（link 全 EXDEV） | P4.1 **PASS**（同左）；P4.2 **PASS**（1GiB mv 21729ms——1130 比 0622 慢 ~4.4 倍，性能观测）；P4.3 **PASS** | 未跑 | C1/C2 按 EXDEV 编写的约束与实测一致；ro 源 rename 未发生移出（只读边界完好） |
| P5 主 / V1 / V2 / V3 | 主 20/20 PASS（ACK_LOST=0 且 DIRENT_LOST=0、crc 零错，ACK 755–15748）；**V1 20/20 记录**（dirent_lost=0/ack_lost=0）；**V2 20/20 PASS**（published_version 全 ≥ACK）；**V3 3/3 PASS**（base 修复后；环境三重对照 PASS） | **主 20/20 PASS**（dirent_lost=0 且 ack_lost=0 全轮）；**V1 20/20 记录**（零丢）；**V2 20/20 PASS**（ver_ge_ack 全 true）；**V3 3/3 PASS**（零丢） | 未跑 | 主判据=ACK_LOST=0 且 DIRENT_LOST=0；V3 对照（不经 gVisor）三重环境对照已 PASS（干净 umount+掉电/挂载活跃+掉电/qemu 层）；**两版结论一致：gVisor fsync 掉电零丢失** |
| !67 契约测试（#33 分支 db21c99d） | docker.contract **PASS**（117/117）+ docker-prefill.contract **PASS**（1/1）+ docker-mounts.real **FAIL**（1/119，两处断言陈旧：user 写 ro 源得 EACCES 非期望 EROFS；mountsOf 返回 targets 映射非期望 mounted 数组）；VM 侧放宽两处断言后全流程 PASS | 同左（117+1 过，mounts.real 同断言失败，放宽后 PASS） | 未跑 | 产品无缺陷：写拒成立（S0.1 同证）、live staging 可见 / sessions 写透 / mountsOf(targets) / destroy 清理放宽断言后全过；!67 的 docker-mounts.real 需在真 runsc 上修正两处断言（详见注 5）；取证见 results/contract/ |

注 1：S0.2 sudo 路径——pin34-base（python:3.12-slim tag）无 sudo，uid 1000 提权写以 command-not-found 失败（写入未发生，判定语义满足），提权路径未实测。注 2：执行面演化记录——首版被测盘为 VM 根盘上 loop 文件，发现 loop 双层缓存致 P5 判定失效（V3 对照同丢），改为独立虚拟盘后环境三重对照 PASS；loop 时代的 P5 轮次数据作废（S0–P4 不受影响）。注 3：跨边界观测补充——宿主持有写 fd 并发写文件时，沙箱 open 同名文件被拒 EACCES（两次复现），补入 C 约束面。注 4：契约测试环境——镜像用 a02 只读 `docker save` 流入的 fleet 基础镜像 dormice-base:20261028（user uid 1000 + python3）；首轮用 pin34-base（python:3.12-slim，无 user 账号）致 71/119 失败属环境不匹配作废（results/contract/contract-0622-first-python-slim.log）。注 5：!67 docker-mounts.real 两处失败均为断言与实现/真实语义不符：①第 71 行 `touch` 到 root 属主 0755 只读源（docker-mounts.ts:151）时非 root 用户先得 EACCES（Permission denied），root 才 EROFS——S0.1 两版同证；②第 92 行 mountsOf 形状：实现为 ShellMounts.targets 映射（executor.ts:372，单测 docker-mounts.test.ts 按 targets），real 测试仍写旧数组 mounted。放宽此两处断言的 VM 临时副本（不入库）下 docker-mounts.real 全流程两版均 PASS（results/contract/contract-supp-*）。

### 3.8 不可绕冲突判据与降级预案（Fallback）

以下任一出现，即判定「Binds 直加与 gVisor 语义存在不可绕冲突」，**停止实现、如实记录、升级监督位裁决，不自行改道**：

- S0.1 / S0.2 任一写入成功（只读不可执行 → 安全边界失效）；
- P1.1 出现混版且 V2 失败（同挂载 rename 不原子 → 真相层不可信）；
- P5 主路径出现已 ACK 记录丢失且 V3 对照不丢（gofer 吞 fsync）。

降级预案（issue 原文）：**共享宿主目录 + 符号链接代理**——保留 mount 语义、不经新增 Binds：在已存在的 HOME / persist 挂载内放置代理目录，以符号链接把逻辑路径指过去。本文不展开实现；其代价（ro 无法由 runsc 执行、需 daemon 侧周期校验）由监督位裁决时再评。

S0.3 单独失败**不**构成不可绕冲突：阶段一 1a 退化为「出生前暂存 + 变更即换壳」，阶段二不受影响。

---

## 4. fleet 语义预案（评审 m5 必答）

### 4.1 冲突本体

「mount 源 = 宿主路径」在 fleet 下的问题：同一名字若被放到另一节点，宿主路径在那里不存在或内容不同。需要回答的是**名字在什么情况下会换节点**——读码结论【实证】：

1. **正常路径不换节点**：每个沙箱的账本行在其节点的 SQLite 里（`schema.ts:18` 含 `nodeId`），gateway `finder.byName` 找到持有节点即路由过去（`native.ts:234-239`）；归档行也留在原节点账本，恢复在原节点进行（`findOrCreate` 的 archived 分支，`sandboxes.ts:219-247`）。fleet 里**没有迁移动词**。
2. **唯一换节点路径 = skip-down 重放**：`DORMICE_GATEWAY_LOOKUP_SKIP_DOWN` 默认开（`gateway/config.ts:122`，issue 9），节点确认宕机后其上的名字被判为「新名字」，`place()` 在别的节点**全新创建**（空盘、新 id）。
3. **新放置**：`placement.ts` 的五道闸 + 密度打分；`excludedNodeIds` 只影响新放置（`placement.ts:11`）。gateway 里**不存在** `schedulable` 概念。

### 4.2 二选一

| | A. mount 源限定 per-sandbox 私有目录 | B. 显式节点亲和（mounted sandbox `schedulable=false`） |
| --- | --- | --- |
| 正常路径 | 与今天相同（沙箱本就钉在节点上） | 与今天相同——亲和在正常路径**什么也不增加** |
| skip-down 重放 | 新节点上全新私有目录，与全新盘**同一语义**：沙箱整体是新的，mounts 也是新的 | 必须对 mounted 名字关掉 skip-down → 宿主死一台，这些名字永久 503，**退回 issue 9 修掉的故障形态** |
| 节点排空 / 维护 | `excludedNodeIds` 照常工作 | 亲和名字无法排空，阻塞运维 |
| 安全 | 调用方不可指定宿主路径（P1），无宿主暴露面 | 若源仍是调用方给的宿主路径，`/etc`、`/var/lib/docker` 类暴露面需另做白名单 |
| 新增概念 | 无（复用「盘的局部性」） | gateway 新增 schedulable 维度 + 账本字段 + find/place 分支 |
| 真相层 | `sessions` 在沙箱盘上，随 export/archive 走；L0 为缓存，可重暂存 / 按 digest 重建 | 真相层绑死在一台宿主，宿主盘坏即丢 |

**推荐：A（mount 源限定 per-sandbox 私有目录）。**

理由：mounts 不引入新的 fleet 语义——它们**继承沙箱盘已有的局部性**。今天沙箱的全部状态（loop 盘）本来就是节点局部的；skip-down 重放时盘是新的，挂载源也是新的，两者一致。B 在正常路径上零收益，却在唯一需要它的场景（节点宕机）把可用性退回 issue 9 之前。

A 的精确表述（作为实现不变量写进代码注释与测试）：

> 挂载源只有两类：(1) 沙箱自身状态的一部分——`dataDir/mounts/<id>/…` 或 `<homeRoot>/.dormice/…`，以沙箱 id 为键，随销毁删除；(2) 可在任意节点从 fleet 级真相源重建的内容寻址快照——`dataDir/datasets/<digest>`（由 fleet registry 镜像抽取，同 home-templates）。**任何调用方提供的宿主路径都不被接受。**

`dataset` 是节点共享目录，但它满足同一不变量（任意节点按 digest 重建出同一内容），因此不破坏 A。

### 4.3 遗留风险

- skip-down 重放后 `private` L0 为空：调用方须看 `created:true` 或 `stagedBytes:0` 重暂存（§2.1）。
- `sessions` 真相层在单节点盘上，宿主盘损毁即丢——与今天沙箱盘的风险等同；若需跨节点耐久，由 2b 宿主侧读动词把产物拉回 keke-science 侧，或依赖归档策略（`archiveAfterSeconds`）。

---

## 5. 上游 MR 草案（面向 sweetcornna）

> 草案全文同步呈现于本 MR 描述。按 issue 流程，经 dormice 线 supervisor 协作面预审后再提交上游；本单不发 issue 评论。

```markdown
## Declared mounts: read-only L0 and per-session write binds through HostConfig

### Motivation
Agent platforms built on Dormice move the same bytes twice per session:
inputs (attachments, skills, datasets) are pushed in through writeFiles on
every rebuild, and outputs are pulled back through readFile — which needs
the sandbox running, caps a file at 16 MiB and has no range. Both trips
exist only because the sandbox has no other way to share a directory with
its host.

Dormice already has the primitive: `persistentBinds` puts
`/mnt/session/outputs` on the sandbox's own disk as a plain bind, and it
writes straight through to a host path that follows the disk through
export, import and archive. This MR makes that primitive declarable.

### Design
- `acquireSandbox` gains an optional `mounts` key, applied at birth like
  `spec` (validated even when the name exists, never silently ignored):
  - `readonly: [{ name, source: { kind: 'private' } | { kind: 'dataset', dataset } }]`
    → `/mnt/l0/<name>:ro`
  - `sessions: true` → `<homeRoot>/.dormice/sessions:/mnt/session/sessions` (rw)
- Callers never pass a host path. Sources are derived by the daemon:
  a per-sandbox directory (`dataDir/mounts/<id>/l0/<name>`, written only by a
  host-side `stageMountFiles` verb), a digest-keyed dataset snapshot built
  like the home-template snapshot, or a directory on the sandbox's own
  quota'd disk for the write mount. ro/rw follows the kind; there is no
  mode field.
- The binds are appended at the single HostConfig assembly point
  (`launchSteps`), after the home bind and `persistentBinds`, which are
  untouched. Declarations live in a new nullable `sandboxes.mounts` column;
  the cold-wake convergence that already swaps shells on image/limit drift
  also swaps on bind drift. `updateMounts` is the ledger-only update verb,
  mirroring `updateSpec`.
- Nothing is mounted from inside the container. In-container
  `unshare -m`/bwrap was evaluated and rejected: the container has neither
  the Docker socket nor CAP_SYS_ADMIN, so data must enter through
  HostConfig anyway; gVisor's mount-namespace/pivot_root support is
  partial; and an in-container read-only flag is undone by the sandbox's
  own sudo, while a HostConfig `:ro` is enforced by runsc outside it.

### Compatibility
- A sandbox without `mounts` gets a byte-identical Binds array; the new
  column is NULL and never triggers a convergence swap. Existing tests for
  `persistentBinds` are unchanged.
- `logSessionMounts` already splits `src:dst[:ro]` correctly.
- Fleet: sources are either the sandbox's own state or rebuildable from the
  fleet registry by digest, so a mount has exactly the locality of the
  sandbox's disk — no affinity flag, and the gateway's skip-down placement
  keeps working.
- Older daemons strip the unknown key (zod default) and answer 200. The new
  `sandbox.mounts` field in the response is how a client tells a node that
  honoured the declaration from one that did not; roll nodes first, then
  clients.

### Semantics pinned before merge
Read-only enforcement (incl. root remount attempts), host-side staging
visibility under `--file-access-mounts=shared`, same-mount rename
atomicity, O_APPEND under concurrency, EXDEV across mounts, and fsync
durability through gofer → loop ext4 across a hard power cut — run on
runsc 20260622.0 and 20261130.0. Test steps are in the design doc.

### Rollback
- Per sandbox: `updateMounts(name, null)` + `rebuildSandbox` returns it to
  the stock Binds; session files stay on its disk under `.dormice/sessions`.
- Per release: callers stop sending `mounts`; the column is ignored by an
  older build (additive migration, no down-migration needed).
- No feature flag: the behaviour is opt-in per acquire.
```

---

## 6. 附：上游拒收时的 fork 自维护成本评估（仅评估）

触发条件：sweetcornna 拒收 §5（方案 §8 决策 3）。

| 维护面 | 改动落点 | 上游同步冲突概率【推断】 | 缓解 |
| --- | --- | --- | --- |
| executor | `docker.ts` `launchSteps` 一处叠加 + `teardownDisk` 一处删除 + `logSessionMounts` 前缀 | **高**：`docker.ts` 3382 行，是上游最热的文件（#20/#23/#24 近月均改此文件） | fork 增量收进独立模块 `executor/mounts.ts`，`docker.ts` 只留两个单行钩子，冲突面压到 3 行 |
| 账本 | drizzle 迁移 `0028` + `meta/_journal.json` | **每次上游新增迁移必冲突**（编号与 journal 顺序） | 改用独立表 `sandbox_mounts(id PK→sandboxes.id)`，迁移编号仍冲突但内容不交叉；每次同步按上游顺序重排 fork 迁移 |
| 生命周期 | `lifecycle.ts` `coldWake` 的 `stale` 增一维 | 中 | 抽成 `mountsStale(row, inspected)` 纯函数，冲突时只需重接一行 |
| API | `shared/src/acquire.ts`、`sandbox.ts` 视图、两个新动词 | 低-中 | 新动词独立路由文件 |
| SDK / CLI | 类型随 shared 生成 | 低 | — |

量级估算【推断】：首版实现约 500–700 行（含测试）；每次上游同步若触及上述热点，约 0.5 人日解冲突 + 回归（`pnpm -r test` 全量 + §3 钉测中的 S0/P1/P4 冒烟子集）；按近月上游节奏（每月 2–4 次触及 `docker.ts`）约 1–2 人日/月的持续成本。结论：可承受，但持续成本主要来自迁移编号与 `docker.ts`，模块化隔离是 fork 路线的前置条件。

---

## 7. 后续派工切分（建议）

| 单 | 内容 | 前置 |
| --- | --- | --- |
| 31-a | §3 钉测执行与结果回填（非生产 VM） | 本设计合入 |
| 31-b | 阶段一 1a：schema + 账本 + `declaredBinds(private)` + `stageMountFiles` + 收敛 + 日志 | 31-a S0 全绿 |
| 31-c | 阶段二 2a：`sessions` 写挂载 | 31-a P1–P5 按预期 |
| 31-d | 阶段二 2b：宿主侧读动词 | 31-c |
| 31-e | 阶段一 1b：gateway 数据集登记 + `ensureDatasetSnapshot` | 31-b |
| 31-f | 上游 MR 提交（supervisor 预审后） | 31-b/31-c 实现 + 31-a 结果 |
