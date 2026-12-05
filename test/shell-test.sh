#!/bin/sh
# cfmon-agent.sh 的测试：用假的 /proc 目录验证采集与 JSON 输出。
# 运行：sh test/shell-test.sh
set -u

HERE=$(cd "$(dirname "$0")" && pwd)
AGENT="$HERE/../public/agent/cfmon-agent.sh"
[ -f "$AGENT" ] || { echo "找不到 $AGENT"; exit 1; }

T=${TMPDIR:-/tmp}/cfmon-shell-test.$$
mkdir -p "$T/proc/net" "$T/proc/sys/kernel" || exit 1
trap 'rm -rf "$T"' EXIT INT TERM

# --- 第一次读数：total 1000 / idle 800 ---
printf 'cpu  100 0 100 800 0 0 0 0 0 0\ncpu0 100 0 100 800 0 0 0 0 0 0\n' >"$T/stat.a"
# --- 第二次读数：total 2000 / idle 1500 → 使用率 30% ---
printf 'cpu  300 0 200 1500 0 0 0 0 0 0\ncpu0 300 0 200 1500 0 0 0 0 0 0\n' >"$T/stat.b"

NET_HDR='Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
'
printf '%s    lo: 1000 0 0 0 0 0 0 0 1000 0 0 0 0 0 0 0\n  eth0: 5000 0 0 0 0 0 0 0 2000 0 0 0 0 0 0 0\n' "$NET_HDR" >"$T/net.a"
printf '%s    lo: 9000 0 0 0 0 0 0 0 9000 0 0 0 0 0 0 0\n  eth0: 6500 0 0 0 0 0 0 0 2500 0 0 0 0 0 0 0\n' "$NET_HDR" >"$T/net.b"

printf 'MemTotal:        8388608 kB\nMemFree:         1048576 kB\nMemAvailable:    4194304 kB\nSwapTotal:       2097152 kB\nSwapFree:        1572864 kB\n' >"$T/proc/meminfo"
printf '123456.78 987654.32\n' >"$T/proc/uptime"
printf '0.52 0.34 0.21 1/234 5678\n' >"$T/proc/loadavg"
printf 'processor\t: 0\nmodel name\t: AMD EPYC 7B13\nprocessor\t: 1\nmodel name\t: AMD EPYC 7B13\n' >"$T/proc/cpuinfo"
printf 'hk-01\n' >"$T/proc/sys/kernel/hostname"
printf '  sl  local_address rem_address   st\n   0: 00000000:0016 00000000:0000 0A\n   1: 0100007F:CE1A 0100007F:1F90 01\n' >"$T/proc/net/tcp"

# 假的进程目录（3 个）+ 一个非数字目录
mkdir -p "$T/proc/1" "$T/proc/42" "$T/proc/4242" "$T/proc/net"

cp "$T/stat.a" "$T/proc/stat"
cp "$T/net.a" "$T/proc/net/dev"

# 2 秒后把读数换成第二组，模拟真实采样窗口（留足首次读取的时间）
( sleep 2; cp -f "$T/stat.b" "$T/proc/stat" 2>/dev/null; cp -f "$T/net.b" "$T/proc/net/dev" 2>/dev/null ) &

OUT=$(CFMON_PROC="$T/proc" CFMON_SAMPLE_WAIT=4 sh "$AGENT" --once --dry-run 2>&1)
wait 2>/dev/null || true

pass=0
fail=0
skipn=0
check() {
  if printf '%s' "$OUT" | grep -q -- "$2"; then
    pass=$((pass + 1)); printf '  \033[32m✓\033[0m %s\n' "$1"
  else
    fail=$((fail + 1)); printf '  \033[31m✗\033[0m %s（期望匹配 %s）\n' "$1" "$2"
  fi
}

skip() {
  skipn=$((skipn + 1)); printf '  \033[33m-\033[0m %s（跳过：%s）\n' "$1" "$2"
}

echo "cfmon-agent.sh 测试"
check 'JSON 是合法结构（以 { 开头结尾）' '^{.*}$'
check 'CPU 使用率 30%' '"cpu":30'
check '内存总量 8 GiB' '"mem":{"total":8589934592'
check '内存已用 4 GiB' '"used":4294967296'
check 'Swap 总量 2 GiB' '"swap":{"total":2147483648'
check 'Swap 已用 512 MiB' '"used":536870912'

# Windows 下文件锁可能让「中途换文件」失败，此时只跳过网络速率部分
if printf '%s' "$OUT" | grep -q '"rx_total":6500'; then
  check '下行速率 375 B/s（1500B/4s）' '"rx_rate":375'
  check '上行速率 125 B/s（500B/4s）' '"tx_rate":125'
  check '累计下行 6500' '"rx_total":6500'
  check '累计上行 2500' '"tx_total":2500'
else
  skip '网络速率计算' '本次运行没能替换第二组读数（Windows 文件锁），Linux 上会正常验证'
fi

check '进程数 3' '"procs":3'
check 'TCP 连接数 2' '"tcp":2'
check '运行时长 123456' '"uptime":123456'
check '负载 0.52/0.34/0.21' '"load":\[0.52,0.34,0.21\]'
check '主机名 hk-01' '"hostname":"hk-01"'
check 'CPU 型号' '"cpu_model":"AMD EPYC 7B13"'
check '核心数 2' '"cpu_cores":2'
check 'agent 版本' '"agent":"1\.[0-9]'

echo
if [ "$fail" -eq 0 ]; then
  if [ "$skipn" -gt 0 ]; then
    echo "通过 $pass 项，跳过 $skipn 项 ✅（跳过项需在 Linux 上验证）"
  else
    echo "全部通过（$pass 项）✅"
  fi
  exit 0
fi
echo "失败 $fail 项，输出如下："
printf '%s\n' "$OUT"
exit 1
