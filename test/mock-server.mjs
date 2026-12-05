/**
 * 仅用于「截图 / 手工目测」的假后端：静态文件走 public/，API 返回造好的数据。
 * 运行：node test/mock-server.mjs  → http://127.0.0.1:8799
 */
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const PORT = Number(process.env.PORT || 8799);
const GIB = 1024 ** 3;
const now = Math.floor(Date.now() / 1000);

const mkStats = (o) => ({
  cpu: o.cpu,
  uptime: o.uptime,
  load: o.load,
  mem: { total: o.memTotal, used: o.memUsed, pct: (o.memUsed / o.memTotal) * 100 },
  swap: { total: o.swapTotal, used: o.swapUsed, pct: o.swapTotal ? (o.swapUsed / o.swapTotal) * 100 : 0 },
  disk: { total: o.diskTotal, used: o.diskUsed, pct: (o.diskUsed / o.diskTotal) * 100 },
  net: o.net,
  procs: o.procs,
  tcp: o.tcp,
});

const SERVERS = [
  {
    id: 'hk-01', name: '香港-01', note: '2C2G · 2026-08 到期', hostname: 'hk-01', os: 'Debian GNU/Linux 12', arch: 'x86_64',
    cpu_model: 'Intel Xeon E5-2680 v4', cpu_cores: 2, kernel: '6.1.0-18-amd64', agent: '1.0.0',
    online: true, last_seen: now, created_at: now,
    stats: mkStats({ cpu: 23.4, uptime: 3110400, load: [0.12, 0.18, 0.15], memTotal: 2 * GIB, memUsed: 0.9 * GIB, swapTotal: 2 * GIB, swapUsed: 0.1 * GIB, diskTotal: 40 * GIB, diskUsed: 14 * GIB, net: { rx_rate: 1572864, tx_rate: 307200, rx_total: 4.2e11, tx_total: 9.1e10 }, procs: 112, tcp: 34 }),
  },
  {
    id: 'jp-02', name: '东京-02', note: '4C8G · 建站', hostname: 'jp-02', os: 'Ubuntu 22.04.4 LTS', arch: 'x86_64',
    cpu_model: 'AMD EPYC 7B13', cpu_cores: 4, kernel: '5.15.0-101-generic', agent: '1.0.0',
    online: true, last_seen: now - 6, created_at: now,
    stats: mkStats({ cpu: 78.9, uptime: 864000, load: [3.21, 2.98, 2.54], memTotal: 8 * GIB, memUsed: 6.4 * GIB, swapTotal: 4 * GIB, swapUsed: 1.2 * GIB, diskTotal: 120 * GIB, diskUsed: 108 * GIB, net: { rx_rate: 12 * 1024 * 1024, tx_rate: 3.4 * 1024 * 1024, rx_total: 9.9e12, tx_total: 2.1e12 }, procs: 287, tcp: 421 }),
  },
  {
    id: 'sg-03', name: '新加坡-03', note: '1C1G · 探针', hostname: 'sg-03', os: 'Alpine Linux v3.19', arch: 'x86_64',
    cpu_model: 'QEMU Virtual CPU', cpu_cores: 1, kernel: '6.6.14-0-lts', agent: '1.0.0',
    online: true, last_seen: now - 2, created_at: now,
    stats: mkStats({ cpu: 4.2, uptime: 172800, load: [0.02, 0.03, 0.01], memTotal: 1 * GIB, memUsed: 0.18 * GIB, swapTotal: 0, swapUsed: 0, diskTotal: 20 * GIB, diskUsed: 3.2 * GIB, net: { rx_rate: 51200, tx_rate: 20480, rx_total: 2.2e10, tx_total: 8.8e9 }, procs: 42, tcp: 12 }),
  },
  {
    id: 'la-04', name: '洛杉矶-04', note: '8C16G · 数据库', hostname: 'la-04', os: 'Rocky Linux 9.3', arch: 'aarch64',
    cpu_model: 'Ampere Altra Q80-30', cpu_cores: 8, kernel: '5.14.0-362.el9', agent: '0.9.8',
    online: false, last_seen: now - 5400, created_at: now,
    stats: mkStats({ cpu: 15.1, uptime: 5184000, load: [1.02, 0.88, 0.76], memTotal: 16 * GIB, memUsed: 9.8 * GIB, swapTotal: 8 * GIB, swapUsed: 0.4 * GIB, diskTotal: 500 * GIB, diskUsed: 312 * GIB, net: { rx_rate: 2.1 * 1024 * 1024, tx_rate: 1.4 * 1024 * 1024, rx_total: 3.3e13, tx_total: 1.2e13 }, procs: 198, tcp: 87 }),
  },
];

/** 造 3 小时、每分钟一个点的历史曲线 */
const series = {};
for (const s of SERVERS) {
  const base = s.stats.cpu;
  series[s.id] = Array.from({ length: 180 }, (_, i) => {
    const t = now - (179 - i) * 60;
    const wave = Math.sin(i / 14) * 9 + Math.cos(i / 5) * 3;
    const cpu = Math.max(1, Math.min(99, base + wave * (s.online ? 1 : 0.4)));
    return [
      t,
      Math.round(cpu * 10) / 10,
      Math.round((s.stats.mem.pct + Math.sin(i / 20) * 2) * 10) / 10,
      Math.round(s.stats.swap.pct * 10) / 10,
      Math.round(s.stats.disk.pct * 10) / 10,
      Math.round(s.stats.net.rx_rate * (0.7 + Math.abs(Math.sin(i / 9)) * 0.6)),
      Math.round(s.stats.net.tx_rate * (0.7 + Math.abs(Math.cos(i / 7)) * 0.6)),
    ];
  });
}

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.py': 'text/plain; charset=utf-8',
  '.sh': 'text/plain; charset=utf-8',
};

const sendJson = (res, data, status = 200) => {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
};

http
  .createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;

    // 面板预览：直接放行登录态
    if (path === '/api/me') return sendJson(res, { ok: true });
    if (path === '/api/servers') return sendJson(res, { now: Math.floor(Date.now() / 1000), offline_after: 90, servers: SERVERS });
    if (path === '/api/history') {
      const seconds = Number(url.searchParams.get('seconds') || 3600);
      const since = Math.floor(Date.now() / 1000) - seconds;
      const cut = {};
      for (const [id, rows] of Object.entries(series)) cut[id] = rows.filter((r) => r[0] >= since);
      return sendJson(res, { now: Math.floor(Date.now() / 1000), seconds, bucket: 30, series: cut });
    }
    if (path.startsWith('/api/')) return sendJson(res, { error: 'preview only' }, 404);

    const file = path === '/' ? '/index.html' : path;
    try {
      const data = await readFile(join(ROOT, file));
      res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream' });
      res.end(data);
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    }
  })
  .listen(PORT, '127.0.0.1', () => console.log(`mock panel: http://127.0.0.1:${PORT}`));
