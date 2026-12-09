#!/bin/sh
# issue#5（wuzhiguo/Dormice）：sci-desktop 模板 pip 多源回退——原先单点 tuna，
# 2026-11-18 r730a03 访问 tuna 间歇不通 3h+（CI 容器内 Errno 101），下次构建必踩。
# 用法：sh /usr/local/bin/pip-install.sh install <pip install 其余参数…>
#       venv 专用解释器：PIP_BIN=/opt/jlab/bin/pip sh /usr/local/bin/pip-install.sh install …
# 策略：逐源重试 PIP_INDEXES（aliyun→ustc→tuna→官方，tuna 降到第三——clawsgo #199/#425 结论：
#       失败源排后最多浪费一个单次超时），每源 --timeout 600 --retries 2（大包单次下载放宽，
#       issue#5 口径）；成功即停，全败 exit 1（保持「装不上=构建红」语义）。不设总墙钟——
#       sdist 本地编译（wxPython 类）合法耗时远超任何固定墙钟。
# 可测性：PIP_BIN / PIP_INDEXES 环境可覆盖，可接假 pip 单测（参照 clawsgo !398 验证法）。
PIP_BIN="${PIP_BIN:-pip}"
PIP_INDEXES="${PIP_INDEXES:-https://mirrors.aliyun.com/pypi/simple https://pypi.mirrors.ustc.edu.cn/simple https://pypi.tuna.tsinghua.edu.cn/simple https://pypi.org/simple}"
[ $# -ge 2 ] && [ "$1" = "install" ] || { echo "[pip] 用法: pip-install.sh install <args…>" >&2; exit 2; }
shift
for idx in $PIP_INDEXES; do
  echo "[pip] 源 → $idx"
  if "$PIP_BIN" install --no-cache-dir --timeout 600 --retries 2 -i "$idx" "$@"; then
    echo "[pip] 成功（$idx）"
    exit 0
  fi
  echo "[pip] 该源失败，换下一源" >&2
done
echo "[pip] 所有源均失败：$PIP_INDEXES" >&2
exit 1
