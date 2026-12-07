# Dormice Grafana dashboards

| 文件 | 内容 |
| --- | --- |
| `dormice-lifecycle.json` | 统一生命周期 dashboard（issue #25），uid `dormice-lifecycle`，四行布局：①计数（存量/流转）②延迟 P50/P95 ③错误（率/数/stage×type）④prewarm 专项（复用池存量/领用命中率/HOME 预填/冷却窗） |

## 数据链路

```
node daemon（进程内累计，getHostMetrics.lifecycle 可选字段）
  → gateway（BY_NODE_VERBS 原样字节转发，无改动）
  → dormice-metrics-exporter（既有 30s timer，per-node getHostMetrics 已在问）
  → /var/lib/dormice-metrics/metrics.prom → vmagent → VM
```

不新增端口、不新增抓取目标、exporter unit/timer 不变。**生效前提**：node daemon 与 exporter 都部署到含本改动的 dist；旧 daemon 不带 `lifecycle` 字段时，exporter 对该节点不出生命周期族（缺席，不写零）。

## 指标（全部带 `node` 标签）

| 指标 | 类型 | 标签 |
| --- | --- | --- |
| `dormice_lifecycle_duration_seconds` | histogram（le 0.005…300 + +Inf） | `stage` = acquire / prewarm_acquire / prewarm_materialize / wake / freeze / stop / destroy / exec |
| `dormice_lifecycle_errors_total` | counter（8×4 全量预置 0） | `stage`、`type` = timeout / image_pull / disk_full / failed |
| `dormice_lifecycle_transitions_total` | counter（已知边预置 0） | `from`、`to`（账本五态 + none 出生 + destroyed 释放） |
| `dormice_lifecycle_since_timestamp_seconds` | gauge | 起计时刻（daemon 启动），跳变=counter reset |
| `dormice_prewarm_cooling_window_seconds` | gauge | `rung` = freeze / stop / archive（默认策略；never 档缺席） |

存量面复用既有 `dormice_node_sandboxes{state}` / `dormice_fleet_sandboxes_total`。

## 落地（supervisor 执行，仓内不碰宿主）

- datasource 用 dashboard 变量 `DS_VM`（type=datasource, query=prometheus），面板与查询一律 `${DS_VM}`；provisioning 时无需改 JSON，进入面板选 VM 数据源即可，或在 provisioning 中为该变量设默认值对齐 a03 的 VM datasource。
- 文件型 provisioning：把本目录 JSON 放进 obs 栈 dashboards provider 的目录；变更一律走仓内 MR 后同步，不在宿主热改（同 vmalert 规则文件纪律）。
- 一致性守卫：`packages/exporter/src/dashboard.test.ts` 断言面板查询的每个指标名都是 exporter 实际输出的序列，四行齐全、datasource 全为 `${DS_VM}`。改面板或改指标名须两边同改。
