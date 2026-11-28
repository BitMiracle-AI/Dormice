#!/usr/bin/env bash
# 飞书部署终态卡片通知（keke-science 线 .feishu_notify 同构，owner 2026-11-28 指令）。
# 形态：deploy job 的 after_script 调用——而非独立 notify job。规避 keke 线实证的
# 「notify job needs 一个被 manual skip 的 deploy 会悬空打死整条 pipeline 创建」坑；
# after_script 天然覆盖 success/failed/canceled 三终态，未点击 manual 闸则不发。
# 纪律：本脚本恒 exit 0——通知永不影响部署 job 结论；FEISHU_WEBHOOK 未配置则静默跳过。
# webhook 存 GitLab CI variables（protected+masked），不入仓不入日志。
set -uo pipefail

[ -n "${FEISHU_WEBHOOK:-}" ] || { echo "feishu: FEISHU_WEBHOOK 未配置，跳过通知"; exit 0; }

case "${CI_JOB_STATUS:-failed}" in
  success)
    export NOTIFY_TITLE="🚀 r730a02 部署成功"
    export NOTIFY_TEMPLATE="green"
    export NOTIFY_MSG="deploy-target.sh 存活检查通过（gateway 先于 node 重启，20s 无 crash 循环）。**回滚** = 对 job 日志中 PREV_SHA 重跑 deploy job。"
    ;;
  canceled)
    export NOTIFY_TITLE="⏹️ r730a02 部署取消"
    export NOTIFY_TEMPLATE="yellow"
    export NOTIFY_MSG="部署被取消；目标机状态以已执行到的步骤为准，env 备份见目标机 env.bak-*。"
    ;;
  *)
    export NOTIFY_TITLE="❌ r730a02 部署失败"
    export NOTIFY_TEMPLATE="red"
    export NOTIFY_MSG="部署脚本失败或存活检查未过。env 已原子替换（备份 env.bak-* 在目标机），回滚步骤见 deploy/CI.md。"
    ;;
esac

export SHORT_SHA="$(echo "${CI_COMMIT_SHA:-unknown}" | cut -c1-8)"
export COMMIT_TITLE="$(echo "${CI_COMMIT_MESSAGE:-}" | head -1)"

# JSON 由 node 构建（node:24-bookworm 无 jq；--arg 转义等价物走 env 注入，杜绝 shell 拼接注入）
PAYLOAD="$(node -e '
const e = process.env;
const card = {
  msg_type: "interactive",
  card: {
    config: { wide_screen_mode: true },
    header: { title: { tag: "plain_text", content: e.NOTIFY_TITLE }, template: e.NOTIFY_TEMPLATE },
    elements: [
      { tag: "div", fields: [
        { is_short: true, text: { tag: "lark_md", content: "**仓库：**\n" + (e.CI_PROJECT_PATH || "-") } },
        { is_short: true, text: { tag: "lark_md", content: "**分支：**\n" + (e.CI_COMMIT_BRANCH || "-") } },
      ] },
      { tag: "div", fields: [
        { is_short: true, text: { tag: "lark_md", content: "**Commit：**\n[" + e.SHORT_SHA + "](" + (e.CI_PROJECT_URL || "") + "/-/commit/" + (e.CI_COMMIT_SHA || "") + ")" } },
        { is_short: true, text: { tag: "lark_md", content: "**标题：**\n" + (e.COMMIT_TITLE || "-") } },
      ] },
      { tag: "div", fields: [
        { is_short: true, text: { tag: "lark_md", content: "**操作人：**\n" + (e.GITLAB_USER_NAME || "自动") } },
        { is_short: true, text: { tag: "lark_md", content: "**触发：**\n" + (e.CI_PIPELINE_SOURCE || "-") + "（manual 闸）" } },
      ] },
      { tag: "div", text: { tag: "lark_md", content: e.NOTIFY_MSG } },
      { tag: "action", actions: [
        { tag: "button", text: { tag: "plain_text", content: "查看部署日志" }, url: e.CI_JOB_URL || e.CI_PIPELINE_URL || "", type: "primary" },
      ] },
    ],
  },
};
process.stdout.write(JSON.stringify(card));
')"

curl -sS --connect-timeout 5 --max-time 10 --fail-with-body \
  -X POST "$FEISHU_WEBHOOK" -H "Content-Type: application/json" -d "$PAYLOAD" \
  || echo "feishu: 卡片发送失败（不影响部署结论）"

exit 0
