# Dormice#34 S3 挂载钉测取证存档

执行面：a03 宿主（非生产）一次性 KVM VM（Ubuntu 24.04 cloud image，4C/8G，内核 6.8，cgroup v2，ext4），
被测盘为独立虚拟数据盘 /dev/vdb（20G qcow2，virtio cache=none）直挂。
runsc 双版本：release-20260622.0（源自 a02 生产 /usr/local/bin/runsc 只读拷贝）、
release-20261130.0（GCS 官方 tarball，sha512 与 #24 升级评估记录一致，+gvisor-bin sidecar，`--oci-seccomp=false`）。
测试镜像 pin34-base = python:3.12-slim。

汇总判定见 `scripts/audit/31-s3-mount-binds-design.md` §3.7 结果表；逐项原始取证如下。

## 目录

- `0622/`、`1130/` —— S0 安全闸 + P1–P4 矩阵原始产物（VM 内 `/var/tmp/pin34/results/<runsc>/` 原样拉回）：
  - `s0.txt`、`s0.4-fd.out` —— S0 安全闸（写面全拒判定）
  - `p1*.txt|out|writer`、`p1.1.writer` —— P1 一致性（追加原子性、可见延迟、旧 fd、替换后 fd）
  - `p2*.txt|sizes.txt|tail.out` —— P2 持久化（大量行、tail -F 跟随、无 fsync 可见性）
  - `p3*.txt`、`p3.4.txt` —— P3 并发（多写者撕裂、跨边界、pwrite、flock）
  - `p4.txt` —— P4 边界（跨挂载 rename/link、ro 源、1GiB mv）
  - `h0-binds.json` —— 容器实际 bind 挂载清单
  - `matrix.log`、`session.log` —— 全量会话日志（含 350KB 量测段）
  - `fixes.log`、`p3fix.log`、`p3.1-fix*.txt`、`p3.2-fix*.txt`、`p4.2-fix*.txt` —— 0622 首轮受转录脚本缺陷影响项的修复重跑取证（仅 0622 目录有；1130 轮次脚本已带修复）
- `p5-0622/`、`p5-1130/` —— P5 掉电语义批量取证（a03 宿主侧 `/var/tmp/pin34/p5-<runsc>/`）：
  - `p5-<variant>-r<N>.log` / `.summary` —— 单轮 掉电→重启→verify 取证与摘要（main 20 轮、v1 20 轮、v2 20 轮、v3 3 轮）
  - `batch.log` —— 63 轮汇总（含 VERIFY 汇总行）
- `p5-test/` —— P5 试跑轮（loop 文件盘时代，**环境缺陷轮，已作废**；仅留证备查，不计入判定）
- `contract/` —— !67（#33 分支 db21c99d）契约测试实跑日志（VM 内 /opt/pin33src，pnpm install+build 后跑）：
  - `contract-0622-first-python-slim.log` —— 首轮，镜像 pin34-base(python:3.12-slim，无 user 账号) → 71/119 失败（环境不匹配，作废）
  - `contract-0622-r2.log`、`contract-1130-r2.log` —— 正确镜像 dormice-base:20261028（a02 只读 docker save 流入，user uid 1000 + python3）下双版本结果：docker.contract 117/117 + docker-prefill.contract 1/1 PASS，docker-mounts.real 1 失败（两处陈旧断言，见设计稿 §3.7 注 5）
  - `contract-supp-*.log` —— VM 侧临时副本（放宽两处断言，不入库）下 docker-mounts.real 全流程双版本 PASS 取证

注：P5 试跑轮暴露 loop 文件盘双层缓存问题（guest ext4 journal 未 commit 即掉电丢；V3 不经 gVisor 对照同丢），
改为独立 /dev/vdb 块设备重跑并做环境三重对照（干净 umount+掉电 / 挂载活跃+掉电 / qemu 层 qcow2 落盘）后
才是终版判定（见设计稿 §3.7 注 2）。
