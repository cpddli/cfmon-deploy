#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""agent 单元测试：用假的 /proc 验证采集计算，用本地 HTTP 服务验证上报。"""
import importlib.util
import io
import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest import mock

# 别在 public/agent 里生成 __pycache__ —— 那个目录会被当成静态资源上传
sys.dont_write_bytecode = True

HERE = os.path.dirname(os.path.abspath(__file__))
AGENT_PATH = os.path.join(HERE, "..", "public", "agent", "cfmon-agent.py")

spec = importlib.util.spec_from_file_location("cfmon_agent", AGENT_PATH)
agent = importlib.util.module_from_spec(spec)
spec.loader.exec_module(agent)

GIB = 1024 ** 3

# /proc/stat 两次读数：1000 -> 2000 jiffies，空闲 800 -> 1500
# 使用率 = 1 - 700/1000 = 30%
STAT_1 = "cpu  100 0 100 800 0 0 0 0 0 0\ncpu0 100 0 100 800 0 0 0 0 0 0\n"
STAT_2 = "cpu  300 0 200 1500 0 0 0 0 0 0\ncpu0 300 0 200 1500 0 0 0 0 0 0\n"

NET_HEADER = (
    "Inter-|   Receive                                                |  Transmit\n"
    " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n"
)
NET_1 = NET_HEADER + (
    "    lo: 1000 0 0 0 0 0 0 0 1000 0 0 0 0 0 0 0\n"
    "  eth0: 5000 0 0 0 0 0 0 0 2000 0 0 0 0 0 0 0\n"
)
# eth0: rx +1500, tx +500
NET_2 = NET_HEADER + (
    "    lo: 9000 0 0 0 0 0 0 0 9000 0 0 0 0 0 0 0\n"
    "  eth0: 6500 0 0 0 0 0 0 0 2500 0 0 0 0 0 0 0\n"
)

MEMINFO = (
    "MemTotal:        8388608 kB\n"
    "MemFree:         1048576 kB\n"
    "MemAvailable:    4194304 kB\n"
    "SwapTotal:       2097152 kB\n"
    "SwapFree:        1572864 kB\n"
)

CPUINFO = "processor\t: 0\nmodel name\t: AMD EPYC 7B13 64-Core Processor\n"
OS_RELEASE = 'NAME="Debian GNU/Linux"\nPRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\nVERSION_ID="12"\n'
TCP = (
    "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"
    "   0: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 1\n"
    "   1: 0100007F:CE1A 0100007F:1F90 01 00000000:00000000 00:00000000 00000000     0        0 2\n"
    "   2: 0100007F:CE1B 0100007F:1F90 06 00000000:00000000 00:00000000 00000000     0        0 3\n"
)


class FakeFS:
    """按路径返回假文件内容；同一个路径的多次读取依次取序列里的下一项。"""

    def __init__(self, files):
        self.files = {k: (v if isinstance(v, list) else [v]) for k, v in files.items()}
        self.uses = {}

    def __call__(self, path, *args, **kwargs):
        if path not in self.files:
            raise FileNotFoundError(path)
        index = self.uses.get(path, 0)
        self.uses[path] = index + 1
        seq = self.files[path]
        return io.StringIO(seq[min(index, len(seq) - 1)])


class FakeStatVFS:
    f_frsize = 4096
    f_blocks = 100 * GIB // 4096
    f_bfree = 60 * GIB // 4096
    f_bavail = 55 * GIB // 4096


def test_collect():
    fs = FakeFS(
        {
            "/proc/stat": [STAT_1, STAT_2],
            "/proc/net/dev": [NET_1, NET_2],
            "/proc/meminfo": MEMINFO,
            "/proc/uptime": "123456.78 987654.32\n",
            "/proc/cpuinfo": CPUINFO,
            "/etc/os-release": OS_RELEASE,
            "/proc/net/tcp": TCP,
        }
    )

    args = mock.Mock()
    args.disk = ["/"]
    args.sample_wait = 0.05

    with mock.patch("builtins.open", fs), \
         mock.patch("os.statvfs", create=True, return_value=FakeStatVFS()), \
         mock.patch("os.listdir", return_value=["1", "42", "4242", "self", "net"]), \
         mock.patch("os.getloadavg", create=True, return_value=(0.5, 0.4, 0.3)):
        payload = agent.collect(args)

    assert abs(payload["cpu"] - 30.0) < 0.001, payload["cpu"]
    assert payload["mem"]["total"] == 8 * GIB, payload["mem"]
    assert payload["mem"]["used"] == 4 * GIB, payload["mem"]
    assert payload["swap"]["total"] == 2 * GIB, payload["swap"]
    assert payload["swap"]["used"] == 512 * 1024 ** 2, payload["swap"]
    assert payload["disk"]["total"] == 100 * GIB, payload["disk"]
    assert payload["disk"]["used"] == 40 * GIB, payload["disk"]
    assert payload["uptime"] == 123456
    assert payload["procs"] == 3, payload["procs"]
    assert payload["tcp"] == 3, payload["tcp"]
    assert payload["load"] == [0.5, 0.4, 0.3], payload["load"]
    assert payload["os"] == "Debian GNU/Linux 12 (bookworm)", payload["os"]
    assert payload["cpu_model"].startswith("AMD EPYC"), payload["cpu_model"]
    assert payload["agent"] == agent.VERSION
    assert payload["cpu_cores"] > 0
    # 1500 字节 / 约 0.05s，允许调度抖动
    assert 20000 < payload["net"]["rx_rate"] < 40000, payload["net"]["rx_rate"]
    assert 6000 < payload["net"]["tx_rate"] < 14000, payload["net"]["tx_rate"]
    assert payload["net"]["rx_total"] == 6500
    print("  \u2713 collect()：CPU/内存/磁盘/网络/负载 计算正确")
    return payload


def test_post(payload):
    received = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802
            length = int(self.headers.get("content-length", 0))
            received.append(
                {
                    "path": self.path,
                    "auth": self.headers.get("authorization"),
                    "ua": self.headers.get("user-agent"),
                    "body": json.loads(self.rfile.read(length) or b"{}"),
                }
            )
            code = 401 if "/wrong/" in self.path else 200
            body = b'{"ok":true}' if code == 200 else b'{"error":"bad token"}'
            self.send_response(code)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    server = HTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()

    try:
        status, text = agent.post_report("http://127.0.0.1:%d" % port, "secret-token", payload)
        assert status == 200, (status, text)
        assert len(received) == 1
        assert received[0]["path"] == "/api/report"
        assert received[0]["auth"] == "Bearer secret-token"
        assert received[0]["ua"].startswith("cfmon-agent/")
        assert received[0]["body"]["mem"]["total"] == payload["mem"]["total"]
        print("  \u2713 post_report()：路径/鉴权头/JSON 正确")

        # 4xx 不重试
        received.clear()
        status, text = agent.post_report("http://127.0.0.1:%d/wrong" % port, "bad", payload)
        assert status == 401, status
        assert len(received) == 1, received
        print("  \u2713 post_report()：4xx 直接返回，不重试")
    finally:
        server.shutdown()


def test_command():
    """面板下发的重启/关机：只认白名单，先回执再执行。"""
    acks = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802
            length = int(self.headers.get("content-length", 0))
            acks.append({"path": self.path, "body": json.loads(self.rfile.read(length) or b"{}")})
            body = b'{"ok":true}'
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    server = HTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = "http://127.0.0.1:%d" % port

    spawned = []

    class FakePopen(object):
        def __init__(self, argv, **kwargs):
            spawned.append(list(argv))

    try:
        with mock.patch.object(agent, "ack_command", side_effect=lambda u, t, i, r: acks.append({"path": "/api/ack", "body": {"id": i, "result": r}})):
            with mock.patch("subprocess.Popen", FakePopen):
                with mock.patch("time.sleep", lambda *_: None):
                    with mock.patch.object(agent, "has_which", lambda _b: True):
                        agent.handle_command(url, "tok", json.dumps({"cmd": {"id": 7, "name": "reboot"}}))
                    assert len(spawned) == 1, spawned
                    assert spawned[0][:3] == ["shutdown", "-r", "now"], spawned
                    assert acks[-1]["body"] == {"id": 7, "result": "ok"}, acks

                    # 没有 shutdown 命令时退回 reboot
                    spawned.clear()
                    with mock.patch.object(agent, "has_which", lambda _b: False):
                        agent.handle_command(url, "tok", json.dumps({"cmd": {"id": 9, "name": "poweroff"}}))
                    assert spawned[0] == ["poweroff"], spawned

                    # 白名单外：既不到 ack 也不执行
                    acks.clear()
                    spawned.clear()
                    agent.handle_command(url, "tok", json.dumps({"cmd": {"id": 8, "name": "rm"}}))
                    assert not spawned and not acks, (spawned, acks)

                    # 没有指令字段：静默返回
                    agent.handle_command(url, "tok", '{"ok":true,"cmd":null}')
                    agent.handle_command(url, "tok", "not json")
                    assert not spawned and not acks
        print("  \u2713 handle_command()：只认白名单，先回执再执行")
    finally:
        server.shutdown()


def test_conf():
    fs = FakeFS({"/etc/cfmon/agent.conf": "CFMON_URL=https://p.example.com\nCFMON_TOKEN=abc\n# 注释\n\nCFMON_INTERVAL=30\n"})
    with mock.patch("builtins.open", fs):
        conf = agent.read_conf("/etc/cfmon/agent.conf")
    assert conf["CFMON_URL"] == "https://p.example.com"
    assert conf["CFMON_TOKEN"] == "abc"
    assert conf["CFMON_INTERVAL"] == "30"
    print("  \u2713 read_conf()：解析 KEY=VALUE 并跳过注释")


if __name__ == "__main__":
    print("cfmon agent 测试")
    test_conf()
    payload = test_collect()
    test_post(payload)
    test_command()
    print("\n全部通过 \u2705")
