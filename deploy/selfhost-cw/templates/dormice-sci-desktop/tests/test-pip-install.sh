#!/bin/sh
# pip-install.sh 单测：假 PIP_BIN 记录调用——验证逐源回退、成功即停、全败 exit 1、参数透传。
set -u
cd "$(dirname "$0")/.."
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

fail() { echo "FAIL: $1" >&2; exit 1; }

# 假 pip：每次调用记一行到 $FAKE_CALLS；前 FAKE_FAIL_N 次失败，之后成功
cat > "$TMP/fakepip" <<'EOF'
#!/bin/sh
echo "$*" >> "$FAKE_CALLS"
i=$(cat "$FAKE_COUNT" 2>/dev/null || echo 0)
i=$((i + 1))
echo "$i" > "$FAKE_COUNT"
[ "$i" -ge "$FAKE_FAIL_N" ] && exit 0
exit 1
EOF
chmod +x "$TMP/fakepip"
export FAKE_CALLS="$TMP/calls" FAKE_COUNT="$TMP/count" FAKE_FAIL_N=3
: > "$FAKE_CALLS"; echo 0 > "$FAKE_COUNT"

# 用例1：源1、2 失败，源3 成功即停（共 3 次调用），参数透传完整
out=$(PIP_BIN="$TMP/fakepip" PIP_INDEXES="s1 s2 s3 s4" \
      sh ./pip-install.sh install --ignore-installed -r /tmp/rq.txt) || fail "前两源失败第三源成功应 rc=0"
echo "$out" | grep -q "成功（s3）" || fail "应在第三源成功，输出: $out"
[ "$(wc -l < "$FAKE_CALLS" | tr -d ' ')" = "3" ] || fail "应恰好调用 3 次，实际 $(wc -l < "$FAKE_CALLS")"
grep -q -- "--ignore-installed -r /tmp/rq.txt" "$FAKE_CALLS" || fail "业务参数未透传"
grep -q -- "--timeout 600 --retries 2" "$FAKE_CALLS" || fail "超时参数缺失"
grep -q -- "-i s3" "$FAKE_CALLS" || fail "成功调用应使用 s3"

# 用例2：全败 → exit 1，且逐源试完
: > "$FAKE_CALLS"; echo 0 > "$FAKE_COUNT"
if PIP_BIN="$TMP/fakepip" PIP_INDEXES="s1 s2" sh ./pip-install.sh install x >/dev/null 2>&1; then
  fail "全败应 exit 1"
fi
[ "$(wc -l < "$FAKE_CALLS" | tr -d ' ')" = "2" ] || fail "全败应逐源试完 2 次"

# 用例3：第一源即成功 → 只调 1 次不再试后续源
: > "$FAKE_CALLS"; echo 0 > "$FAKE_COUNT"
out=$(FAKE_FAIL_N=1 PIP_BIN="$TMP/fakepip" PIP_INDEXES="s1 s2" \
      sh ./pip-install.sh install jupyterlab) || fail "首源成功应 rc=0"
[ "$(wc -l < "$FAKE_CALLS" | tr -d ' ')" = "1" ] || fail "首源成功不应再试后续源"

echo "test-pip-install: 3/3 OK"
