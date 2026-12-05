/**
 * cfmon-agent.sh 的「面板下发指令」测试：
 *   起一个假面板 -> agent 上报 -> 响应里带回 {"cmd":{"id":…,"name":"reboot"}}
 *   -> agent 先 POST /api/ack 回报，再调用 shutdown
 *
 * 用假的 shutdown / sudo 记录调用，绝不会真的重启机器。
 * 运行：node test/power-test.mjs
 * Windows 上需要 busybox（CFMON_SHELL 可指定，默认找 %TEMP%\busybox.exe）。
 */
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const AGENT = join(root, 'public/agent/cfmon-agent.sh');
const IS_WIN = process.platform === 'win32';

/** 找一个能跑 POSIX sh 的解释器 */
function findShell() {
  if (process.env.CFMON_SHELL) return process.env.CFMON_SHELL;
  if (!IS_WIN) return 'sh';
  const candidates = [join(process.env.TEMP || '', 'busybox.exe'), join(process.env.TMP || '', 'busybox.exe')];
  return candidates.find((p) => p && existsSync(p)) || '';
}

const SHELL = findShell();
if (!SHELL) {
  console.log('cfmon-agent 指令测试：跳过（Windows 上需要 busybox.exe，或用 CFMON_SHELL 指定）');
  process.exit(0);
}
// busybox.exe 需要显式给 applet 名；普通 sh/bash 直接跑脚本
const isBusybox = basename(SHELL).toLowerCase().startsWith('busybox');
const shellCmd = (script, rest = []) => (isBusybox ? ['sh', script, ...rest] : [script, ...rest]);

const dir = mkdtempSync(join(tmpdir(), 'cfmon-power-'));
const bin = join(dir, 'bin');
const proc = join(dir, 'proc');
const marker = join(dir, 'shutdown-called.txt');
mkdirSync(join(proc, 'net'), { recursive: true });
mkdirSync(join(proc, 'sys', 'kernel'), { recursive: true });
mkdirSync(bin, { recursive: true });

/* ------------------------------------------------ 假 /proc（够 collect 跑完） */
writeFileSync(join(proc, 'stat'), 'cpu  300 0 200 1500 0 0 0 0 0 0\ncpu0 300 0 200 1500 0 0 0 0 0 0\n');
writeFileSync(
  join(proc, 'net', 'dev'),
  'Inter-|   Receive |  Transmit\n face |bytes packets errs drop fifo frame compressed multicast|bytes\n' +
    '  eth0: 6500 0 0 0 0 0 0 0 2500 0 0 0 0 0 0 0\n',
);
writeFileSync(
  join(proc, 'meminfo'),
  'MemTotal:        8388608 kB\nMemFree:         1048576 kB\nMemAvailable:    4194304 kB\n' +
    'SwapTotal:       2097152 kB\nSwapFree:        1572864 kB\n',
);
writeFileSync(join(proc, 'uptime'), '123456.78 987654.32\n');
writeFileSync(join(proc, 'loadavg'), '0.52 0.34 0.21 1/234 5678\n');
writeFileSync(join(proc, 'cpuinfo'), 'processor\t: 0\nmodel name\t: AMD EPYC 7B13\n');
writeFileSync(join(proc, 'sys', 'kernel', 'hostname'), 'hk-01\n');

/* ------------------------------------------------ 假 shutdown / sudo */
const posix = (p) => p.replace(/\\/g, '/');
writeFileSync(join(bin, 'shutdown'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${posix(marker)}'\nexit 0\n`);
// 假的 sudo：去掉 -n 后照常执行（非 root 环境下会走这条路）
writeFileSync(
  join(bin, 'sudo'),
  '#!/bin/sh\nif [ "$1" = "-n" ]; then shift; fi\nif [ "$1" = "true" ]; then exit 0; fi\nexec "$@"\n',
);

/* ---------------------------------------------------------- 假面板 */
const reports = [];
const acks = [];
const COMMAND_ID = 1794816804;

/** 第 1 次上报下发 reboot，第 3 次下发一个白名单外的指令名，模拟服务端被改坏 */
const cmdFor = (n) =>
  n === 1 ? { id: COMMAND_ID, name: 'reboot' } : n === 3 ? { id: 7, name: 'rm' } : null;

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    let json = {};
    try {
      json = JSON.parse(body || '{}');
    } catch {
      json = {};
    }
    if (req.url === '/api/report') {
      reports.push({ auth: req.headers.authorization, body: json });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ts: 1, sampled: true, cmd: cmdFor(reports.length) }));
      return;
    }
    if (req.url === '/api/ack') {
      acks.push({ auth: req.headers.authorization, body: json });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{}');
  });
});

const port = await new Promise((resolve) => {
  server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});
const base = `http://127.0.0.1:${port}`;

function runAgent() {
  return new Promise((resolve) => {
    const child = spawn(SHELL, shellCmd(AGENT, ['--url', base, '--token', 'k'.repeat(32), '--once']), {
      env: {
        ...process.env,
        Path: `${bin};${process.env.Path || ''}`,
        PATH: `${posix(bin)}:${process.env.PATH || ''}`,
        CFMON_PROC: posix(proc),
        CFMON_SAMPLE_WAIT: '1',
      },
      stdio: 'ignore',
    });
    child.on('exit', (code) => resolve(code));
  });
}

const ok = (name) => console.log(`  \u2713 ${name}`);

console.log('cfmon-agent 面板指令测试');

/* 1. 收到指令 -> ack -> 执行 shutdown */
{
  const code = await runAgent();
  assert.equal(code, 0, 'agent 应该正常退出');
  assert.equal(reports.length, 1, '应该上报一次');
  assert.equal(reports[0].body.hostname, 'hk-01', '上报内容应正常');
  assert.ok(String(reports[0].auth).startsWith('Bearer kkkk'), '缺少鉴权头');

  assert.equal(acks.length, 1, `应该回报一次（实际 ${acks.length} 次）`);
  assert.equal(acks[0].body.id, COMMAND_ID, '回执的指令 id 不对');
  assert.equal(acks[0].body.result, 'ok', `回执结果不对：${acks[0].body.result}`);

  assert.ok(existsSync(marker), '没有调用 shutdown');
  const called = readFileSync(marker, 'utf8');
  assert.ok(called.includes('-r now'), `shutdown 参数不对：${called.trim()}`);
  ok(`上报 → 解析指令 → 回报 ok → 执行 shutdown（${called.trim()}）`);
}

/* 2. 响应里没有指令 -> 不回报、不执行 */
{
  const code = await runAgent();
  assert.equal(code, 0);
  assert.equal(reports.length, 2);
  assert.equal(acks.length, 1, '没有指令时不该发回执');
  ok('响应里没有指令时既不回报也不执行');
}

/* 3. 白名单外的指令名一律忽略 */
{
  const before = readFileSync(marker, 'utf8');
  const code = await runAgent();
  assert.equal(code, 0);
  assert.equal(reports.length, 3);
  assert.equal(acks.length, 1, '非法指令不该被回报');
  assert.equal(readFileSync(marker, 'utf8'), before, '非法指令不该被执行');
  ok('白名单以外的指令被忽略');
}

server.close();
console.log('\n全部通过 \u2705');
