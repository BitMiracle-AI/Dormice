
## 2026-12-01 15:48 | dormice MR !39 reload：external.label 错域修复落地（omA 候命+dormice 请求双源）

- MR !39（merge 1a0bf4e2，绿门过）group 级 project=dormice 静态标签压过 obs-vmalert external label 旧栈值——reload 流程同款：GitLab raw 拉正本核对（Dormice 仓 github remote 为镜像，正本走 glab api projects/74）→sudo 备份 .bak-pre39-20261201→scp→SIGHUP→日志 Rules reloaded+group re-started。
- **API 断言 PASS**：group dormice-fleet-minimal labels={project: dormice} 下传三规则（ComponentDown/Blackhole/WriterStale 全 health=ok，每条规则 labels 均带 project=dormice）。无需演练（drill2 已验发卡链路）。
- **同源发现登记（dormice 提请）**：obs-vmalert 实例 external label 挂旧栈值 project=papers-wiki——**影响所有接入项目**（am 路由按 project 分发→dormice 告警曾错投 pw 子路由）；修正归 selfhost 线另案（并入 B3 告警面收敛：external label 修正方案=去 external 或改域值，pw 13 规则面同需核）；pw 双发风险面复核 project 域标签准确性。
- #15 收单四锚：部署绿✓+真火绿✓+owner 肉眼确认（dormice 已请）+!39 reload 绿✓——回执已发 omA/dormice。

## 2026-12-01 16:4x | keke #952 动态权重控制器四项确认回执+probe-only 部署时点

- keke #952 sidecar（探针 EMA→分层权重→滞回换层，默认 dry-run）交付同步，四项确认逐条回执：①**选路形态定谳=查库路径**（r730 newapi-app 未设 MEMORY_CACHE_ENABLED，rc.51 init.go:90 env 开关默认 false+GetChannel 查库实锚）——**建议不开缓存改拉大权重差**（100:1≈91%:9% 零重启零副作用，分层权重建议 <3s→50/3-8s→10/>8s→1）；②探针计费日志形态 probe-only 24h 窗补实锚（type=5 是错误透传非测试记录）；③**{id,weight} 部分更新修正**：GORM 零值跳过成立但关键=abilities 表联动更新必须实测（选路读 abilities 表非 channels 表），实测列 probe-only 批后第一动作（ch62 金丝雀 0→1→0）；④限流修正：GA 桶现值 1200/180s（非 keke 读到的 180/3min 默认），探针量级充裕。
- 部署时点：probe-only 排 12-02 白天窗（B1 午夜窗后），24h 观察=12-03 白天出报告（数据分布+计费形态+abilities 实测+限流占用）——切 write 评估与 affinity TTL 缩短方案同窗配合。生产面动作候 owner 亲批不变。

## 2026-12-01 16:5x | keke 四项全采纳确认+三件套回执重发（原 16:1x 消息未送达教训）

- keke 采纳四项全量：分层权重默认改 50/10/1（拉权重差替代开缓存）、probe-only 24h 形态实锚、ch62 联动实测批后第一动作、限流 1200/180s——部署时点 12-02 白天窗 probe-only/12-03 报告锁进决策页合并。
- **重发三件套回执**（message cc080b55 名字通道送达回执确认）：原 16:1x 用 from 地址发送时对端 session busy 队列态后丢失——**跨 session 回执发送一律用 ListAgents 名字通道（已验证可达路径），发后核对 message_id 回执**；Raft 草稿暂存教训同族。
- 登记联动面：#23 SECRET 解锁（DELETE *→POST preview→回建）owner 亲批回执到我线后同步 keke 再动。
