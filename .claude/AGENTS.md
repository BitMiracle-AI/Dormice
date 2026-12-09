# AGENTS.md

> **AI 代理的仓库说明书。** 人类读者请先看 README.md。
> 目标：AI 代理**不读完全部源码**就能准确知道「这是什么、东西在哪、怎么跑、怎么改、改完怎么验」。
> CLAUDE.md 只需一行指向本文件：`@AGENTS.md`。

## 0. 三个决定性事实

| # | 事实 | 对你的影响 |
| --- | --- | --- |
| ① | 这是 fleet 架构：gateway（控制面：路由、API key、console、模板注册）+ node daemon（跑沙箱：docker + gVisor runsc 执行器、scanner、prefill）+ registry（镜像仓），**同一 monorepo、同一 checkout 部署**（/opt/dormice，systemd 直跑 dist，不打容器） | 改 `packages/server` 代码影响所有节点的沙箱出生路径；行为面变更必须经部署窗口验证，不能合入即视作已生效 |
| ② | 部署事实源在本仓 `deploy/`（install.sh、systemd unit、selfhost-cw/ 全套、ci/），但**执行台账在 ~/projects/selfhosting-anything/ops-audit.md**；2026-11-28 起 daemon/gateway 持续部署走 GitLab CI（`.gitlab-ci.yml` deploy 手动闸），**env 配置一律在 GitLab CI variables（file 型），宿主机手改会被下次部署覆盖**——见 deploy/CI.md | 改配置先问 CI variables；部署前后在 ops-audit.md 留痕 |
| ③ | 验收门槛：`pnpm -r typecheck && pnpm -r build && pnpm -r test`（vitest，735 用例基线）全部通过——这是本仓库的完成定义 | docker 依赖型测试带 `skipIf(!linux)` 守卫，macOS 本地必跳；权威执行面是 Linux（CI runner / a02 节点） |

## 1. 60 秒上手

```sh
pnpm install --frozen-lockfile
pnpm -r build
pnpm -r typecheck && pnpm -r test   # 验收命令，失败 0 是完成定义
```

| 产物 | 是什么 |
| --- | --- |
| `packages/server/dist/main.js` | node daemon 入口（systemd `dormice.service` 跑它，env 在 `/etc/dormice/env`） |
| `packages/gateway/dist/main.js` | fleet gateway 入口（`dormice-gateway.service`，env 在 `/etc/dormice/gateway.env`） |

核心心智模型（README 同款）：`acquireSandbox(userKey)` 幂等返回同一沙箱，生命周期 `active → frozen → stopped → archived` 逐级冷却、acquire 即唤醒；daemon crash-only 设计——重启永远安全，账本以 SQLite 独占锁保证单写者。

## 2. 铁律

1. **中文提交信息 + conventional 前缀**（feat/fix/perf/obs/build/chore），MR 进 main；标题自含根因/证据（`<type>: <现象>——<根因>（<来源 日期>）`）。
2. **env/配置改动走 GitLab CI variables**（deploy/CI.md），不改宿主机手写 env；env 文件内 `DORMICE_API_TOKEN` 轮换须两处同批（r730a02 node/gateway）——ln/cw node 已随 2026-12-01 宿主退役清理退出轮换面。
3. **模板镜像**（deploy/selfhost-cw/templates/）改动不碰现役 tag：独立日期 tag 烘焙；模板登记/预发指针切换按 #477 先例=selfhost 执行+owner 知会，生产模板指针升级需 owner 亲批（#754 Scope 惯例）。（原 keke#280 暂停令已随 #477 关单 2026-11-28 解除。）
4. **新依赖由人拍板**：加依赖先问 owner，同意后在提交说明写原因。
5. **日志纪律**：进程内日志带单调 seq（!12 起），关键生命周期动作（create/destroy/freeze/stop/resume/deadline kill）必须有一行可对账日志（issue 2/3 先例）——不加日志的销毁/转换会被复盘当成丢行。
6. **行为面改动先核现有实现**（rg 端点/函数再动手，防重复造轮子）；「完成」不由实现者自宣，机械验收 + verifier 裁决。

## 3. 目录地图

| 目录 | 是什么 |
| --- | --- |
| `packages/server` | node daemon：沙箱执行器（docker + runsc）、scanner、HOME 预填、overlay COW |
| `packages/gateway` | fleet 前门：路由、API key、console 后端、模板注册、节点排除/跳过 |
| `packages/shared` | 共享库：日志 seq/heartbeat（!12）、watch() 等基础件 |
| `packages/cli` | dormice CLI（doctor 只读体检等） |
| `packages/console` | web console 前端 |
| `packages/sdk` | 客户端 SDK（E2B 兼容） |
| `deploy/` | 部署资产：install.sh、systemd units、selfhost-cw/（模板/网关/registry 配置）、ci/（deploy-target.sh）、CI.md（CI 部署手册） |
| `e2e/` | 端到端测试包（独立 package.json，ts+python） |
| `examples/` | SDK 用例（e2b-compat、native-lifecycle 等） |
| `website/` | 文档站（Next.js + Caddyfile） |
| `images/` | 镜像 Dockerfile |
| `skills/dormice` | dormice 技能包 |

## 4. 踩过的坑（持续追加）

- 本机 glab 的 `issue update --add-label/--remove-label` 静默失败（exit 0 无效果）→ 用 `glab api "projects/<enc>/issues/<iid>" -X PUT -f add_labels=... -f remove_labels=...`，改完一律 API 回读断言（2026-11-20）
- ln/cw（同一台机 100.64.0.2 的双代号）的 sshd 在 **222 端口**且 `PermitRootLogin no` → 连 `wuzhiguo@100.64.0.2 -p 222` + NOPASSWD sudo，root 路径走不通（2026-12-01 起 dormice 面已从该宿主退役清理，ssh 基线知识仍有效）
- 跨机/跨会话沉默不是同意 → issue 状态流转是唯一权威通道，消息只是便签；写权调用（glab POST/PUT）必须与后续动作分步、中间回读断言
- 生产部署 = main 分支 dist 构建 + systemd 部署（历史上人工窗，2026-11-28 起 CI 手动闸）；沙箱镜像 = `dormice-base-*:YYYYMMDD` 日期 tag 经 Zot + a02 registry :5000 分发
