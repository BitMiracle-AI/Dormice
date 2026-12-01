# Dormice CI 部署手册（.gitlab-ci.yml + deploy/ci/）

> 2026-11-28 落地。替代「selfhost 线人工开窗 dist 部署」（11-19 r730a02 部署窗为其最后一次人工同构操作）；install.sh 首装路径不受影响，本手册管的是**之后的持续部署**。

## 目标拓扑（部署事实源）

| 目标机 | tailscale | 角色 | 部署动作 |
| --- | --- | --- | --- |
| r730a02 | 100.64.0.45 | gateway + node + registry + metadata-firewall | gateway 与 node 双 unit 重启（registry 静态二进制不随仓部署，不动） |

> **cw 已退役（2026-11-28，owner 指令）**：deploy-cw job 摘除，`CW_NODE_ENV` 变量与 known_hosts cw 条目随本 MR 清理；gateway 侧 `DORMICE_GATEWAY_NODE_EXCLUDE=cw` 早已在案。cw 机上残留（authorized_keys 的 dormice-ci-deploy 行、/etc/dormice 旧 env）无害留档不清理。

## 流水线结构

- **validate**（workflow 规则：MR 流水线 + 默认分支；runner 标签 `docker,linux,amd64`，镜像 `node:24-bookworm` 与双机运行时 node v24 对齐）：`pnpm install --frozen-lockfile → -r typecheck → -r build → -r test`。pnpm store 按 lockfile 哈希缓存。
- **deploy-r730a02**（仅 main，`when: manual` 手动闸，runner 标签 `r730a02`）：目标机执行 `deploy/ci/deploy-target.sh`，流程与人工窗同构——`git fetch <sha> → checkout --detach → pnpm install --frozen-lockfile → pnpm -r build → env 原子替换 → gateway 先于 node 重启 → 存活检查（active + 20s 无 crash 循环）`。
- 「合并 ≠ 上线」由手动闸保留；转全自动 = 删 `.gitlab-ci.yml` 里 `when: manual` 两行。

## 目标机 git remote 前置

- `deploy-target.sh` 在目标机的 `git fetch`/`checkout --detach` 依赖 `/opt/dormice` 的 origin 指向 GitLab 实例（gitlab.fanmikeji.cn）。历史上该 remote 曾误指 GitHub 镜像（经 ghfast.top 代理），部署 fetch 报「upload-pack: not our ref」失败（2026-11-28 实证），已改用 GitLab deploy token（read_repository scope，凭据在 GitLab CI variables file 型受控位置）重定向。
- 换机/重建目标机时先核 `git -C /opt/dormice remote -v` 再跑部署。

## GitLab CI variables（env 配置一律收这里，protected + file 型）

| 变量 | 内容 | 渲染到 |
| --- | --- | --- |
| `DORMICE_DEPLOY_SSH_KEY` | CI 专用 ed25519 私钥（仅授权到两台目标机 wuzhiguo 用户，NOPASSWD sudo 执行） | job 内临时 key |
| `DORMICE_DEPLOY_KNOWN_HOSTS` | 两台目标机的 host key 钉扎（ed25519） | job 内 known_hosts（StrictHostKeyChecking=yes） |
| `R730A02_NODE_ENV` | r730a02 `/etc/dormice/env` 全文 | r730a02 `/etc/dormice/env`（600） |
| `R730A02_GATEWAY_ENV` | r730a02 `/etc/dormice/gateway.env` 全文 | r730a02 `/etc/dormice/gateway.env`（600） |
| `FEISHU_WEBHOOK` | 飞书群机器人 webhook（部署终态卡片） | deploy job after_script → `notify-feishu.sh` |

## 部署通知（飞书卡片）

- 独立 notify job 成对（`notify-deploy-success` / `notify-deploy-failure`，on_success/on_failure），`needs` 指向 deploy、rules 与 deploy 严格锁步——needs 的 job 不创建时悬空会打死整条 pipeline 创建（keke-science 线实证头号坑）。manual 闸未点击不发卡；点击后 success/failed 各发对应卡（canceled 不发，与 keke 线一致）。
- 通知永不连累 pipeline：`allow_failure: true` + `interruptible: false`；`FEISHU_WEBHOOK` 未配置时 before_script 守卫静默跳过。
- 卡片六字段：仓库/分支/Commit（短 sha 链接）/标题/操作人（GITLAB_USER_NAME）/触发来源 + 「查看部署日志」按钮（CI_JOB_URL）。JSON 由 `jq -n --arg` 构建（keke 线同款 docker-tools 镜像，宿主 daemon 已缓存，引号/换行转义天然安全）。
- `FEISHU_WEBHOOK` 开 protected 是安全的：deploy 与 notify job 仅在默认分支（protected）创建，无「非 protected 分支变量缺失致通知无声消失」风险。

**env 纪律变化**：改 env 一律走 CI variables（GitLab Settings → CI/CD → Variables，或 `glab api projects/74/variables/<KEY> -X PUT -f value=...`），下一次 deploy 自动生效；宿主机手改会被下次部署覆盖。env 文件内 `DORMICE_API_TOKEN` 轮换须两处同批（`R730A02_NODE_ENV`/`R730A02_GATEWAY_ENV`，两文件必须一致，消费方 clawsgo/openma 侧另行同步）。

**迁移记录**：2026-11-28 从 r730a02/cw 现役 env 文件原样迁入（值不落任何文档/仓库）；同日 cw 退役，`CW_NODE_ENV` 随撤（值仍在 GitLab 变量历史可考）。

## 密钥与安全边界

- CI 部署私钥为本特性新生成，公钥仅追加到目标机 `wuzhiguo` 的 `authorized_keys`（注释 `dormice-ci-deploy`），连接路径 = wuzhiguo + `sudo bash`（r730a02 NOPASSWD sudo 在册），撤销 = 删行 + 删变量。**2026-11-28 时为两台（ln/cw + r730a02）；ln/cw 已于 2026-12-01 owner 直令退役清理（宿主面 unit/数据/Caddy 门面全清，见 selfhost-cw/README 退役记录），现役部署目标机唯 r730a02**——宿主上 authorized_keys 的 `dormice-ci-deploy` 行与 /etc/dormice 旧 env 无害留档不清理。
- 变量全部 protected：仅默认分支（main）的 job 可读；MR 流水线（validate）不可见。
- 变量值是宿主 env 原文（含 `DORMICE_API_TOKEN`），可见范围 = 仓库 Maintainer。

## 回滚

- `deploy-target.sh` 每次记录 `PREV_SHA` 于 job 日志，并把新 SHA 写 `/opt/dormice/.ci-deployed-sha`；回滚 = 在 main 上对旧 SHA 重跑 deploy job（或在目标机 `git checkout <prev> && pnpm -r build && systemctl restart`）。
- env 回滚用目标机 `env.bak-<UTC>-pre-ci` 留档（沿用既有 env.bak 惯例）。

## 与既有机制的关系

- `deploy/install.sh`：首装/换机仍走它；CI 接管的是 install 完成后的持续部署与 env 维护权（env 文件头「install.sh 生成与维护」由此改由 CI 维护，重装时 install.sh 会覆盖——重装后需重跑一次 deploy 或手动同步 CI variables 内容）。
- 人工开窗流程（池选窗/磁盘闸门/osbtest 演练）：deploy 手动闸即「窗口」的 CI 形态；更重的变更（模板镜像、行为面）仍可叠加演练步骤后再点 deploy。
- 模板镜像构建（build-base-image.sh、sci-desktop 模板）不进本流水线：模板走 registry 日期 tag 烘焙 + registerTemplate 登记路径，另册管理。
