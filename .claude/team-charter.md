# 团队章程：Dormice

> **团队状态**：运行中（2026-11-28 建队，agent-team-orchestrator）
> 本文件是团队的单一事实来源。所有角色开工第一件事是读它；变更须提交进 git 并在提交说明写原因。

## 1. 项目与仓库

- 仓库：gitlab.fanmikeji.cn/keke/Dormice（本机检出 ~/projects/Dormice；`origin`=GitLab，`github`=上游只读参照；12-17 接管轮勘误：group 已迁 keke，章程旧值 wuzhiguo/Dormice 与 origin 不符）
- 基准分支：**main**（worktree 一律从 origin/main 切）
- 仓库说明书：[AGENTS.md](../AGENTS.md)（开工必读）
- 机械验收门槛：`pnpm -r typecheck && pnpm -r build && pnpm -r test` 失败 0——这是本仓库的完成定义
- 看板：Development 六列（backlog→todo→doing→in-review→verifying→blocked），七态标签体系见 gitlab-issues-governance

## 2. 角色配置

| 角色 | 部署 | 命名约定 |
| --- | --- | --- |
| supervisor | 主控会话（owner 在场）/ 每小时定时巡检轮值（无人值守，2026-12-17 接管轮；巡检协议=.claude/supervisor-patrol-prompt.md） | dormice-supervisor |
| worker | 按需：一 issue 一单；执行面优先 herdr 远端池（owner 2026-12-17 令「任务尽量派远端」：实现单 ca claude/opus high，降级链 ca codex→bj→lilu→本地 start_session 兜底） | worker-<issue号>（池任务=dispatch task-<id>） |
| verifier | 按需：验证单派 ca codex（跨模型独立复核，effort high，措辞工程中性），积压才并行 | verifier-<issue号>（池任务=dispatch task-<id>） |
| reflector | 事件触发，复盘完即退 | 一次性派发 |

## 3. 通信通道（全团队统一）

- 运行环境：**Claude Desktop**（start_session 派生 worker / SendMessage 点对点 / side-sessions-event 唤醒）
- 派活：自包含简报四要素（目标范围 / 已知资产 / 纪律边界 / 完成标准与汇报条款），代码定位线索必须 supervisor 先 rg 核实（教训 36）；**正式编码/验证单走 herdr dispatcher 通道 A**（六要素任务书 → enqueue --kind/--model/--effort 显式必填 --caller dormice-supervisor → tick 装载 → watch 自动收报 ~/herdr-dispatch/reports/），实现与验证派两单（跨模型独立复核）；生产面（deploy 闸/模板指针/生产 env/CI variables）永不进任务书
- **池任务看板代持（2026-12-17 修订）**：远端 worker 不操作 GitLab issue——supervisor 按事件代持流转（enqueue→doing；收报核验过→in-review；验证报告 PASS 回帖→done 原子关单），每步流转 note 绑定事件（dispatch 任务 id / MR 号 / 报告路径），审计=dispatch audit 与看板 note 双向可对
- 汇报：worker 五触发点（状态变化 / 阻塞超 30 分钟 / 决策点 / 里程碑 / 不可行判定带证据），`<cross-session report>` 格式
- **无人值守条款（2026-11-28 起生效）**：owner 睡眠时段，supervisor 独立处置常规流转；**重大/生产类决策（合并进 main、点 deploy 部署闸、模板指针操作）须先与 keke-science / oma local supervisor 会话协商（owner 2026-12-17 令：必要时联动两线），协商一致方可执行**；协商无果或对方不可达 → 挂 blocked 留待 owner 醒后裁决，不抢跑
- 巡检：定时任务 dormice-supervisor-patrol（每小时，无人值守轮值形态，执行协议=.claude/supervisor-patrol-prompt.md）+ 事件驱动（side-sessions-event / CI 绑定回报）双路；无人值守凭据：宿主托管（Desktop 会话免 setup-token，教训 [1] 仅适用 CLI --bg 通道）
- **巡检四查（keke 2026-12-14 教训 [49]，每轮必做）**：一查状态 vs 实际 / 二查 verifying 认领与时长（无认领即滞留）/ 三查 blocked 语义合规 / 四查承诺台账（承诺必须带触发条件+单号登记台账，note 不算账）；巡检命令一律显式 -R 与 projects/ 路径，不依赖 cwd（教训 [44]）

## 4. 状态机写权（谁写哪个状态）

| 状态 | 唯一写权角色 | 触发动作 |
| --- | --- | --- |
| backlog | supervisor / verifier（修复单） | 核验建单 / 验收不通过建修复单 |
| todo | supervisor | 编排拉起 |
| doing | worker | 领取（标签+assignee 同一调用，认领回帖署会话名） |
| in-review | worker | 自我验证通过 |
| verifying | supervisor | 送验 |
| blocked | worker / supervisor（巡检纠偏） | 阻塞超 30 分钟必报 / 巡检发现单据实际受阻当轮转入（教训 [49]） |
| done | verifier（唯一） | 验收通过，原子调用同时挂 done+关单 |

- Git 合并权：supervisor（owner 授权或无人值守段与 keke-science 协商一致后执行）；拒收条件：冲突、偏离基准分支 main、issue 无验收记录关联
- **合并硬门（2026-11-28 keke 线裁定②，约束全员含 supervisor）**：head pipeline 必须 validate 绿；**红管线下任何合并需 owner 或 keke 线 supervisor 双确认**——角色限制挡不住误判，此门为主防线（首例事故=巡检会话红头合并 !19+实例故障误判归因）
- 合并执行权：仅主控会话（巡检/worker/verifier 一律不得执行 merge，条件齐备时留言挂账）
- 验收不通过不重开原单：建修复新单进 backlog，原单留档
- glab 写权形态：本机 `issue update --add-label/--remove-label` 静默失败，一律 `glab api -X PUT -f add_labels/-f remove_labels` + 回读断言（教训 [26]）

## 5. 留痕与移交

- 运维留痕：~/projects/selfhosting-anything/ops-audit.md（追加一行：时间 + 会话名 + 动作 + 结果）
- 交接文件：HANDOFF.md（关账时产出）
- 定时任务：Dormice supervisor 巡检（每小时；关账时停用）
- 下游消费方：clawsgo / openma / keke-science（需求经其 supervisor 会话或 feedback-to-issues 进 backlog）
