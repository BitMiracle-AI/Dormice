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

## GitLab CI variables（env 配置一律收这里，protected + file 型）

| 变量 | 内容 | 渲染到 |
| --- | --- | --- |
| `DORMICE_DEPLOY_SSH_KEY` | CI 专用 ed25519 私钥（仅授权到两台目标机 wuzhiguo 用户，NOPASSWD sudo 执行） | job 内临时 key |
| `DORMICE_DEPLOY_KNOWN_HOSTS` | 两台目标机的 host key 钉扎（ed25519） | job 内 known_hosts（StrictHostKeyChecking=yes） |
| `R730A02_NODE_ENV` | r730a02 `/etc/dormice/env` 全文 | r730a02 `/etc/dormice/env`（600） |
| `R730A02_GATEWAY_ENV` | r730a02 `/etc/dormice/gateway.env` 全文 | r730a02 `/etc/dormice/gateway.env`（600） |
| `FEISHU_WEBHOOK` | 飞书群机器人 webhook（部署终态卡片） | deploy job after_script → `notify-feishu.sh` |

## 部署通知（飞书卡片）

- deploy job 的 `after_script` 调 `deploy/ci/notify-feishu.sh`，按 `CI_JOB_STATUS` 发绿/红/黄三色终态卡（成功含回滚指针提示，失败含 env 备份位置）。形态为 **after_script 而非独立 notify job**——独立 job 需要 `needs` 与 manual 闸 deploy 锁步，manual 未点击时悬空 needs 会打死 pipeline 创建（keke-science 线实证坑）；after_script 天然三终态覆盖、manual 未点击不发卡。
- 通知永不影响部署结论：脚本恒 `exit 0`；`FEISHU_WEBHOOK` 未配置静默跳过；发送失败仅打日志。
- 卡片字段：仓库/分支/Commit（短 sha 链接）/标题/操作人（GITLAB_USER_NAME）/触发来源 + 「查看部署日志」按钮（`CI_JOB_URL`）。JSON 由 node 构建（runner 镜像 node:24-bookworm 无 jq），env 注入杜绝 shell 拼接注入。

**env 纪律变化**：改 env 一律走 CI variables（GitLab Settings → CI/CD → Variables，或 `glab api projects/74/variables/<KEY> -X PUT -f value=...`），下一次 deploy 自动生效；宿主机手改会被下次部署覆盖。env 文件内 `DORMICE_API_TOKEN` 轮换须两处同批（`R730A02_NODE_ENV`/`R730A02_GATEWAY_ENV`，两文件必须一致，消费方 clawsgo/openma 侧另行同步）。

**迁移记录**：2026-11-28 从 r730a02/cw 现役 env 文件原样迁入（值不落任何文档/仓库）；同日 cw 退役，`CW_NODE_ENV` 随撤（值仍在 GitLab 变量历史可考）。

## 密钥与安全边界

- CI 部署私钥为本特性新生成，公钥仅追加到两台目标机 `wuzhiguo` 的 `authorized_keys`（注释 `dormice-ci-deploy`），连接路径 = wuzhiguo + `sudo bash`（两台机 NOPASSWD sudo 在册；cw 的 sshd `PermitRootLogin no` 基线保持不动），撤销 = 删两行 + 删变量。
- 变量全部 protected：仅默认分支（main）的 job 可读；MR 流水线（validate）不可见。
- 变量值是宿主 env 原文（含 `DORMICE_API_TOKEN`），可见范围 = 仓库 Maintainer。

## 回滚

- `deploy-target.sh` 每次记录 `PREV_SHA` 于 job 日志，并把新 SHA 写 `/opt/dormice/.ci-deployed-sha`；回滚 = 在 main 上对旧 SHA 重跑 deploy job（或在目标机 `git checkout <prev> && pnpm -r build && systemctl restart`）。
- env 回滚用目标机 `env.bak-<UTC>-pre-ci` 留档（沿用既有 env.bak 惯例）。

## 与既有机制的关系

- `deploy/install.sh`：首装/换机仍走它；CI 接管的是 install 完成后的持续部署与 env 维护权（env 文件头「install.sh 生成与维护」由此改由 CI 维护，重装时 install.sh 会覆盖——重装后需重跑一次 deploy 或手动同步 CI variables 内容）。
- 人工开窗流程（池选窗/磁盘闸门/osbtest 演练）：deploy 手动闸即「窗口」的 CI 形态；更重的变更（模板镜像、行为面）仍可叠加演练步骤后再点 deploy。
- 模板镜像构建（build-base-image.sh、sci-desktop 模板）不进本流水线：模板走 registry 日期 tag 烘焙 + registerTemplate 登记路径，另册管理。
