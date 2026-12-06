/**
 * 本地端到端测试：用 node:sqlite 模拟 D1，直接调用 Worker 的 fetch。
 * 运行：node test/local-test.mjs
 */
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

const db = new DatabaseSync(':memory:');
db.exec(readFileSync(join(root, 'schema.sql'), 'utf8'));

/* -------- 极简 D1 适配层 -------- */
class Stmt {
  constructor(sql) {
    this.sql = sql;
    this.params = [];
  }
  bind(...params) {
    this.params = params.map((v) => (v === undefined ? null : v));
    return this;
  }
  async first() {
    return db.prepare(this.sql).get(...this.params) ?? null;
  }
  async all() {
    return { results: db.prepare(this.sql).all(...this.params), success: true, meta: {} };
  }
  async run() {
    const r = db.prepare(this.sql).run(...this.params);
    return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }
  execSync() {
    const r = db.prepare(this.sql).run(...this.params);
    return { success: true, meta: { changes: Number(r.changes) } };
  }
}

const DB = {
  prepare: (sql) => new Stmt(sql),
  batch: async (statements) => statements.map((s) => s.execSync()),
};

const env = {
  DB,
  ASSETS: undefined,
  ADMIN_PASSWORD: 'correct horse battery staple',
  OFFLINE_AFTER: '90',
  SAMPLE_INTERVAL: '60',
  RETENTION_DAYS: '1',
};

/** 把某台机器的「最后心跳」改成指定时间：直接操作 samples（心跳已并入 samples） */
const setLastSeen = (id, ts) => {
  db.prepare('DELETE FROM samples WHERE server_id = ?').run(id);
  db.prepare(
    "INSERT INTO samples (server_id, ts, cpu, mem, swap, disk, load1, rx, tx, stats) VALUES (?,?,0,0,0,0,0,0,0,'{}')",
  ).run(id, ts);
};

const pendingTasks = [];
const ctx = { waitUntil: (p) => pendingTasks.push(p) };
/** 等 waitUntil 里挂的后台任务跑完（上线通知就是走这条路径） */
const flush = async () => {
  while (pendingTasks.length) {
    const batch = pendingTasks.splice(0);
    await Promise.allSettled(batch);
  }
};

/* Telegram 打桩：收集发出的消息，不真的联网 */
const tgCalls = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  if (url.includes('api.telegram.org')) {
    const body = JSON.parse(init.body || '{}');
    tgCalls.push({ text: body.text, chat: body.chat_id });
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }) };
  }
  // Cloudflare GraphQL 打桩：返回一个空账户，让用量统计跑通但不真的联网
  if (url.includes('api.cloudflare.com')) {
    return {
      ok: true, status: 200,
      json: async () => ({ data: { viewer: { accounts: [{
        pagesFunctionsInvocationsAdaptiveGroups: [], workersInvocationsAdaptive: [],
        d1AnalyticsAdaptiveGroups: [], d1StorageAdaptiveGroups: [],
        kvOperationsAdaptiveGroups: [], kvStorageAdaptiveGroups: [],
        r2OperationsAdaptiveGroups: [], r2StorageAdaptiveGroups: [],
      }] } } }),
    };
  }
  return realFetch(input, init);
};

const worker = (await import('../src/index.js')).default;

let cookie = '';
const call = async (path, { method = 'GET', body, token, headers = {}, anon = false } = {}) => {
  const h = { ...headers };
  if (body !== undefined) h['content-type'] = 'application/json';
  if (cookie && !anon) h.cookie = cookie;
  if (token) h.authorization = `Bearer ${token}`;
  const res = await worker.fetch(
    new Request(`https://panel.example.com${path}`, {
      method,
      headers: h,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
    ctx,
  );
  const parse = async () => {
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  };
  return { status: res.status, data: await parse(), headers: res.headers };
};

const ok = (name) => console.log(`  \u2713 ${name}`);

console.log('cfmon 本地测试');

/* 1. 游客（未登录）可以看状态 */
{
  const me = await call('/api/me', { anon: true });
  assert.equal(me.status, 200);
  assert.equal(me.data.authed, false);
  assert.equal(me.data.public, true);

  const r = await call('/api/servers', { anon: true });
  assert.equal(r.status, 200);
  assert.equal(r.data.servers.length, 0);

  const hist = await call('/api/history?seconds=3600', { anon: true });
  assert.equal(hist.status, 200);

  // 但没有登录不能做写操作
  const denied = await call('/api/servers', { method: 'POST', body: { name: 'x' }, anon: true });
  assert.equal(denied.status, 401);

  ok('游客可读状态与历史，写操作被拒绝');
}

/* 2. 错误密码 */
{
  const r = await call('/api/login', { method: 'POST', body: { password: 'nope' } });
  assert.equal(r.status, 401);
  ok('错误密码返回 401');
}

/* 3. 正确密码 -> 会话 cookie */
{
  const r = await call('/api/login', { method: 'POST', body: { password: env.ADMIN_PASSWORD } });
  assert.equal(r.status, 200);
  const setCookie = r.headers.get('set-cookie');
  assert.ok(setCookie && setCookie.includes('cfmon_session='), '缺少会话 cookie');
  cookie = setCookie.split(';')[0];
  ok('登录成功并下发会话 cookie');
}

/* 4. 伪造 session 无效 */
{
  const forged = 'cfmon_session=9999999999.deadbeef';
  const meRes = await worker.fetch(
    new Request('https://panel.example.com/api/me', { headers: { cookie: forged } }),
    env,
    ctx,
  );
  const me = await meRes.json();
  assert.equal(me.authed, false, '伪造 cookie 不该被当成登录');

  const writeRes = await worker.fetch(
    new Request('https://panel.example.com/api/servers', {
      method: 'POST',
      headers: { cookie: forged, 'content-type': 'application/json' },
      body: '{"name":"x"}',
    }),
    env,
    ctx,
  );
  assert.equal(writeRes.status, 401);
  ok('伪造 cookie 拿不到管理权限');
}

/* 5. 新建服务器 */
let serverId = '';
let token = '';
{
  const r = await call('/api/servers', { method: 'POST', body: { name: '香港-01', note: '测试机' } });
  assert.equal(r.status, 201);
  assert.ok(r.data.token && r.data.token.length >= 32, 'token 长度异常');
  serverId = r.data.id;
  token = r.data.token;
  ok(`新建服务器成功（token 前缀 ${token.slice(0, 6)}…）`);
}

/* 6. 无密钥上报被拒绝 */
{
  const r = await call('/api/report', { method: 'POST', body: { cpu: 1 }, token: 'x'.repeat(32) });
  assert.equal(r.status, 401);
  ok('未知密钥上报被拒绝');
}

/* 7. 正常上报 */
const payload = {
  hostname: 'hk-01',
  os: 'Debian GNU/Linux 12 (bookworm)',
  arch: 'x86_64',
  kernel: '6.1.0-18-amd64',
  cpu_model: 'Intel Xeon Gold 6248',
  cpu_cores: 4,
  agent: '1.0.0',
  ts: Math.floor(Date.now() / 1000),
  uptime: 987654,
  cpu: 37.5,
  load: [0.52, 0.34, 0.21],
  mem: { total: 8 * 1024 ** 3, used: 3 * 1024 ** 3 },
  swap: { total: 2 * 1024 ** 3, used: 0.2 * 1024 ** 3 },
  disk: { total: 80 * 1024 ** 3, used: 30 * 1024 ** 3 },
  net: { rx_rate: 1.5 * 1024 ** 2, tx_rate: 300 * 1024, rx_total: 10 ** 10, tx_total: 4 * 10 ** 9 },
  procs: 142,
  tcp: 57,
};
{
  const r = await call('/api/report', { method: 'POST', body: payload, token });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.sampled, true);
  ok('上报成功并写入首个历史采样');
}

/* 8. 列表里有数据、在线、百分比算对 */
{
  const r = await call('/api/servers');
  assert.equal(r.status, 200);
  assert.equal(r.data.servers.length, 1);
  const s = r.data.servers[0];
  assert.equal(s.online, true);
  assert.equal(s.name, '香港-01');
  assert.equal(s.stats.cpu, 37.5);
  assert.ok(Math.abs(s.stats.mem.pct - 37.5) < 0.01, `内存百分比异常: ${s.stats.mem.pct}`);
  assert.ok(Math.abs(s.stats.disk.pct - 37.5) < 0.01);
  assert.equal(s.stats.load[0], 0.52);
  ok('列表返回在线状态与正确的百分比');
}

/* 8b. 游客看到的数据已脱敏 */
{
  const guest = await call('/api/servers', { anon: true });
  assert.equal(guest.status, 200);
  const s = guest.data.servers[0];
  assert.equal(s.name, '香港-01');
  assert.equal(s.note, '', '备注应对游客隐藏');
  assert.equal(s.hostname, '', '主机名应对游客隐藏');
  assert.equal(s.stats.cpu, 37.5, '状态数据应对游客可见');
  assert.equal(s.online, true);

  const admin = await call('/api/servers');
  assert.equal(admin.data.servers[0].note, '测试机');
  assert.equal(admin.data.servers[0].hostname, 'hk-01');
  ok('游客能看到状态，但备注/主机名已隐藏；管理员看到全量');
}

/* 8c. PUBLIC_VIEW=0 时回到「全站要登录」 */
{
  env.PUBLIC_VIEW = '0';
  const me = await call('/api/me', { anon: true });
  assert.equal(me.data.public, false);
  const guest = await call('/api/servers', { anon: true });
  assert.equal(guest.status, 401);
  const admin = await call('/api/servers');
  assert.equal(admin.status, 200);
  delete env.PUBLIC_VIEW;
  ok('PUBLIC_VIEW=0 时游客被拒，登录用户不受影响');
}

/* 9. 60 秒内不重复采样 */
{
  const r = await call('/api/report', { method: 'POST', body: payload, token });
  assert.equal(r.data.sampled, false);
  const h = await call('/api/history?seconds=3600');
  assert.equal(h.data.series[serverId].length, 1, '采样条数应为 1');
  const row = h.data.series[serverId][0];
  assert.equal(row.length, 7);
  ok('采样节流生效（历史仍为 1 条）');
}

/* 9b. 长区间服务端分桶降采样 */
{
  const now = Math.floor(Date.now() / 1000);
  const insert = db.prepare(
    'INSERT OR REPLACE INTO samples (server_id, ts, cpu, mem, swap, disk, load1, rx, tx) VALUES (?,?,?,?,?,?,?,?,?)',
  );
  for (let i = 0; i < 10; i += 1) {
    insert.run(serverId, now - i * 60, 10 + i, 20, 0, 30, 0.1, 100, 200);
  }
  const long = await call('/api/history?seconds=86400');
  const short = await call('/api/history?seconds=3600');
  assert.ok(long.data.bucket > 60, `长区间桶大小异常: ${long.data.bucket}`);
  assert.ok(long.data.series[serverId].length < 10, '长区间应被降采样');
  assert.ok(short.data.series[serverId].length >= 10, '短区间应保留原始点');
  const avg = long.data.series[serverId][0][1];
  assert.ok(avg > 10 && avg < 20, `降采样均值异常: ${avg}`);
  ok(`历史降采样生效（7 天桶 ${long.data.bucket}s，10 个点合并为 ${long.data.series[serverId].length} 个）`);
  db.prepare('DELETE FROM samples WHERE server_id = ?').run(serverId);
  insert.run(serverId, now, 37.5, 37.5, 9.375, 37.5, 0.52, 1572864, 307200);
}

/* 9c. 只保留 1 天：超过 24 小时的采样会被定时任务清理 */
{
  const now = Math.floor(Date.now() / 1000);
  const ins = db.prepare(
    'INSERT OR REPLACE INTO samples (server_id, ts, cpu, mem, swap, disk, load1, rx, tx) VALUES (?,?,?,?,?,?,?,?,?)',
  );
  ins.run(serverId, now - 90000, 11, 22, 0, 33, 0.1, 1, 2);   // 25 小时前，应被删
  ins.run(serverId, now - 82800, 12, 22, 0, 33, 0.1, 1, 2);   // 23 小时前，应保留

  let pending;
  await worker.scheduled({ cron: '17 3 * * *' }, env, { waitUntil: (p) => { pending = p; } });
  await pending;

  const left = db.prepare('SELECT ts FROM samples WHERE server_id = ?').all(serverId).map((r) => r.ts);
  assert.ok(!left.includes(now - 90000), '25 小时前的采样应被清理');
  assert.ok(left.includes(now - 82800), '23 小时前的采样应保留');
  ok('定时任务按 1 天保留期清理过期采样');
  db.prepare('DELETE FROM samples WHERE server_id = ?').run(serverId);
  ins.run(serverId, now, 37.5, 37.5, 9.375, 37.5, 0.52, 1572864, 307200);
}

/* 10. 上报篡改字段不会越界 */
{
  const c = await call('/api/servers', { method: 'POST', body: { name: 'clamp-test' } });
  const tk = c.data.token;
  const r = await call('/api/report', {
    method: 'POST',
    token: tk,
    body: { ...payload, cpu: 5000, mem: { total: 0, used: 1 } },
  });
  assert.equal(r.status, 200);
  const list = await call('/api/servers');
  const s = list.data.servers.find((x) => x.id === c.data.id);
  assert.equal(s.stats.cpu, 100);
  assert.equal(s.stats.mem.pct, 0);
  await call(`/api/servers/${c.data.id}`, { method: 'DELETE' });
  ok('异常数值被夹紧到合法区间');
}

/* 11. 超大 body 被拒绝 */
{
  const r = await call('/api/report', {
    method: 'POST',
    token,
    body: { ...payload, junk: 'x'.repeat(70000) },
  });
  assert.equal(r.status, 413);
  ok('超大上报被拒绝');
}

/* 12. 改名 */
{
  const r = await call(`/api/servers/${serverId}`, { method: 'PATCH', body: { name: '香港-01-重命名' } });
  assert.equal(r.status, 200);
  const list = await call('/api/servers');
  assert.equal(list.data.servers[0].name, '香港-01-重命名');
  ok('重命名成功');
}

/* 13. 重置密钥：旧密钥失效、新密钥可用 */
{
  const r = await call(`/api/servers/${serverId}/token`, { method: 'POST' });
  assert.equal(r.status, 200);
  const newToken = r.data.token;
  assert.notEqual(newToken, token);

  const oldRes = await call('/api/report', { method: 'POST', body: payload, token });
  assert.equal(oldRes.status, 401);

  const newRes = await call('/api/report', { method: 'POST', body: payload, token: newToken });
  assert.equal(newRes.status, 200);
  token = newToken;
  ok('重置密钥后旧密钥立即失效');
}

/* 14. 离线判定 */
{
  setLastSeen(serverId, Math.floor(Date.now() / 1000) - 3600);
  const r = await call('/api/servers');
  assert.equal(r.data.servers[0].online, false);
  ok('超过 OFFLINE_AFTER 判定为离线');
}

/* 15. 删除服务器并清掉历史 */
{
  const r = await call(`/api/servers/${serverId}`, { method: 'DELETE' });
  assert.equal(r.status, 200);
  const list = await call('/api/servers');
  assert.equal(list.data.servers.length, 0);
  const left = db.prepare('SELECT COUNT(*) AS n FROM samples').get();
  assert.equal(left.n, 0);
  ok('删除服务器同时清理历史采样');
}

/* 16. 未知接口 / 静态资源兜底 */
{
  assert.equal((await call('/api/nope')).status, 404);
  const res = await worker.fetch(new Request('https://panel.example.com/'), env, ctx);
  assert.equal(res.status, 404);
  ok('未知接口 404、无 assets 时兜底 404');
}

/* 16b. 通知设置：保存 + token 打码 */
{
  const before = await call('/api/settings');
  assert.equal(before.status, 200);
  assert.equal(before.data.tg_token_set, false);

  const put = await call('/api/settings', {
    method: 'PUT',
    body: { tg_token: '123456:ABCdefGHI', tg_chat: '42', cpu_pct: 50, cpu_minutes: 3 },
  });
  assert.equal(put.status, 200);
  assert.ok(put.data.tg_token.includes('…'), '返回的 token 应该打码');

  const after = await call('/api/settings');
  assert.equal(after.data.tg_token_set, true);
  assert.equal(after.data.tg_chat, '42');
  assert.equal(after.data.cpu_pct, 50);
  assert.equal(after.data.cpu_minutes, 3);

  // 游客不能读设置
  const anon = await call('/api/settings', { anon: true });
  assert.equal(anon.status, 401);
  ok('通知设置可保存，token 只回显掩码，游客无权访问');
}

const runCron = async () => {
  const pending = [];
  await worker.scheduled({ cron: '*/2 * * * *' }, env, { waitUntil: (p) => pending.push(p) });
  await Promise.all(pending);
};

/* 16c. CPU 持续超阈值：推一次，冷却期内不重复 */
{
  const now = Math.floor(Date.now() / 1000);
  const created = await call('/api/servers', { method: 'POST', body: { name: 'alert-test' } });
  const id = created.data.id;
  const ins = db.prepare(
    'INSERT OR REPLACE INTO samples (server_id, ts, cpu, mem, swap, disk, load1, rx, tx) VALUES (?,?,?,?,?,?,?,?,?)',
  );
  for (let i = 0; i < 6; i += 1) ins.run(id, now - i * 60, 95, 50, 0, 30, 0, 100, 100);

  const before = tgCalls.length;
  await runCron();
  assert.equal(tgCalls.length, before + 1, '应该推送一条 CPU 告警');
  assert.ok(tgCalls[before].text.includes('CPU 持续偏高'), tgCalls[before].text);
  assert.ok(tgCalls[before].text.includes('alert-test'));
  assert.equal(tgCalls[before].chat, '42');

  const afterFirst = tgCalls.length;
  await runCron();
  assert.equal(tgCalls.length, afterFirst, '冷却期内不该重复推送');

  // 冷却时间改成 5 分钟后仍应被抑制（同一次运行里刚发过）
  db.prepare('DELETE FROM samples WHERE server_id = ?').run(id);
  db.prepare('DELETE FROM servers WHERE id = ?').run(id);
  ok('CPU 持续超阈值推送一次，冷却期内不重复');
}

/* 16d. 账单：到期前提醒 + 循环计费自动顺延 */
{
  const now = Math.floor(Date.now() / 1000);
  const created = await call('/api/servers', { method: 'POST', body: { name: 'bill-test' } });
  const id = created.data.id;

  const patch = await call(`/api/servers/${id}`, {
    method: 'PATCH',
    body: { expires_at: now + 3 * 86400, renew_cycle: 30, auto_renew: 0 },
  });
  assert.equal(patch.status, 200);

  const before = tgCalls.length;
  await runCron();
  assert.equal(tgCalls.length, before + 1, '3 天后到期应提醒');
  assert.ok(tgCalls[before].text.includes('3 天后到期'), tgCalls[before].text);

  const afterFirst = tgCalls.length;
  await runCron();
  assert.equal(tgCalls.length, afterFirst, '同一天不重复提醒');

  // 改成循环计费，且日期已过 → 自动顺延到未来
  await call(`/api/servers/${id}`, {
    method: 'PATCH',
    body: { expires_at: now - 10 * 86400, renew_cycle: 30, auto_renew: 1 },
  });
  const b2 = tgCalls.length;
  await runCron();
  assert.ok(tgCalls.length > b2, '应发送自动续费通知');
  assert.ok(tgCalls[tgCalls.length - 1].text.includes('已自动续费'), tgCalls[tgCalls.length - 1].text);

  const row = db.prepare('SELECT expires_at FROM servers WHERE id = ?').get(id);
  assert.ok(row.expires_at > now, '到期日应被推进到未来');

  db.prepare('DELETE FROM servers WHERE id = ?').run(id);
  ok('账单按天数提醒，循环计费到期自动顺延');
}

/* 16e. 拖动排序：批量重排 sort_order */
{
  const a = await call('/api/servers', { method: 'POST', body: { name: 'sort-a' } });
  const b = await call('/api/servers', { method: 'POST', body: { name: 'sort-b' } });
  const ids = [b.data.id, a.data.id];

  const r = await call('/api/servers/reorder', { method: 'POST', body: { ids } });
  assert.equal(r.status, 200);

  const list = await call('/api/servers');
  assert.deepEqual(list.data.servers.map((s) => s.name).slice(0, 2), ['sort-b', 'sort-a']);

  const anon = await call('/api/servers/reorder', { method: 'POST', body: { ids }, anon: true });
  assert.equal(anon.status, 401);

  await call(`/api/servers/${a.data.id}`, { method: 'DELETE' });
  await call(`/api/servers/${b.data.id}`, { method: 'DELETE' });
  ok('拖动排序：按传入顺序写 sort_order，游客无权');
}

/* 16f. 首次部署：没有 secret 时可以在网页里初始化密码 */
{
  const saved = env.ADMIN_PASSWORD;
  delete env.ADMIN_PASSWORD;

  const me = await call('/api/me', { anon: true });
  assert.equal(me.data.needsSetup, true, '没有密码时应该要求初始化');

  const short = await call('/api/setup', { method: 'POST', body: { password: '123' }, anon: true });
  assert.equal(short.status, 400, '密码太短应被拒绝');

  const done = await call('/api/setup', { method: 'POST', body: { password: 'newpass123' }, anon: true });
  assert.equal(done.status, 200);

  const me2 = await call('/api/me', { anon: true });
  assert.equal(me2.data.needsSetup, false);

  const login = await call('/api/login', { method: 'POST', body: { password: 'newpass123' }, anon: true });
  assert.equal(login.status, 200, '初始化后应能用新密码登录');

  const again = await call('/api/setup', { method: 'POST', body: { password: 'whatever1' }, anon: true });
  assert.equal(again.status, 409, '已经设过密码就不能再初始化');

  env.ADMIN_PASSWORD = saved;
  ok('首次部署可在网页里初始化密码，且不可重复初始化');
}

/* 16g. 上线通知：新机器接入 / 离线恢复 */
{
  const created = await call('/api/servers', { method: 'POST', body: { name: 'online-test' } });
  const token2 = created.data.token;
  const body = { ...payload, hostname: 'new-host', os: 'Debian 12' };

  const before = tgCalls.length;
  assert.equal((await call('/api/report', { method: 'POST', body, token: token2 })).status, 200);
  await flush();
  assert.equal(tgCalls.length, before + 1, '首次上报应推送接入通知');
  assert.ok(tgCalls[before].text.includes('新机器接入'), tgCalls[before].text);

  // 正常上报不重复通知
  const b2 = tgCalls.length;
  await call('/api/report', { method: 'POST', body, token: token2 });
  await flush();
  assert.equal(tgCalls.length, b2, '连续上报不该重复通知');

  // 模拟离线一小时后恢复
  setLastSeen(created.data.id, Math.floor(Date.now() / 1000) - 3600);
  const b3 = tgCalls.length;
  await call('/api/report', { method: 'POST', body, token: token2 });
  await flush();
  assert.equal(tgCalls.length, b3 + 1, '恢复上线应通知');
  assert.ok(tgCalls[b3].text.includes('恢复上线'), tgCalls[b3].text);

  // 冷却期内再次掉线恢复 → 不重复
  setLastSeen(created.data.id, Math.floor(Date.now() / 1000) - 3600);
  const b4 = tgCalls.length;
  await call('/api/report', { method: 'POST', body, token: token2 });
  await flush();
  assert.equal(tgCalls.length, b4, '冷却期内不该重复通知恢复');

  await call(`/api/servers/${created.data.id}`, { method: 'DELETE' });
  ok('新机器接入 / 离线恢复会推送，冷却期内不重复');
}

/* 16h. 电源指令：入队 → 随上报下发一次 → ack 回执 */
{
  const created = await call('/api/servers', { method: 'POST', body: { name: 'power-test' } });
  const id = created.data.id;
  const tk = created.data.token;

  const anon = await call(`/api/servers/${id}/command`, {
    method: 'POST',
    body: { cmd: 'reboot' },
    anon: true,
  });
  assert.equal(anon.status, 401, '游客不能下发指令');

  const badCmd = await call(`/api/servers/${id}/command`, { method: 'POST', body: { cmd: 'rm -rf /' } });
  assert.equal(badCmd.status, 400, '白名单外的指令应被拒绝');

  const queued = await call(`/api/servers/${id}/command`, { method: 'POST', body: { cmd: 'reboot' } });
  assert.equal(queued.status, 200);
  assert.ok(queued.data.id > 0, '指令应带 id');

  const again = await call(`/api/servers/${id}/command`, { method: 'POST', body: { cmd: 'poweroff' } });
  assert.equal(again.status, 409, '上一条还在队列里时不该再入队');

  const listed = (await call('/api/servers')).data.servers.find((s) => s.id === id);
  assert.equal(listed.cmd.pending.name, 'reboot', '面板应显示指令排队中');

  const guest = (await call('/api/servers', { anon: true })).data.servers.find((s) => s.id === id);
  assert.equal(guest.cmd, null, '游客不该看到指令状态');

  const rep = await call('/api/report', { method: 'POST', body: { ...payload, hostname: 'pw-01' }, token: tk });
  assert.equal(rep.status, 200);
  assert.equal(rep.data.cmd && rep.data.cmd.name, 'reboot', '上报响应里应带回指令');
  assert.equal(rep.data.cmd.id, queued.data.id);

  const rep2 = await call('/api/report', { method: 'POST', body: { ...payload, hostname: 'pw-01' }, token: tk });
  assert.equal(rep2.data.cmd, null, '指令只下发一次');

  const ack = await call('/api/ack', { method: 'POST', body: { id: queued.data.id, result: 'ok' }, token: tk });
  assert.equal(ack.status, 200);
  const after = (await call('/api/servers')).data.servers.find((s) => s.id === id);
  assert.equal(after.cmd.last.result, 'ok', '回执应写回指令状态');
  assert.ok(after.cmd.last.ack_at > 0);

  const badAck = await call('/api/ack', { method: 'POST', body: { id: 1, result: 'ok' }, token: 'z'.repeat(32) });
  assert.equal(badAck.status, 401, '未知密钥不能写回执');

  const off = await call('/api/settings', { method: 'PUT', body: { power_enabled: false } });
  assert.equal(off.status, 200);
  const denied = await call(`/api/servers/${id}/command`, { method: 'POST', body: { cmd: 'poweroff' } });
  assert.equal(denied.status, 403, '关掉电源控制后应拒绝');
  await call('/api/settings', { method: 'PUT', body: { power_enabled: true } });

  await call(`/api/servers/${id}`, { method: 'DELETE' });
  ok('电源指令：入队 → 随上报下发一次 → ack 回执；游客无权，可整体关闭');
}

/* 16i. 指令过期作废；自己重启导致的离线不告警 */
{
  const created = await call('/api/servers', { method: 'POST', body: { name: 'power-quiet' } });
  const id = created.data.id;
  const tk = created.data.token;
  await call('/api/report', { method: 'POST', body: { ...payload, hostname: 'pw-02' }, token: tk });
  await flush();

  await call(`/api/servers/${id}/command`, { method: 'POST', body: { cmd: 'poweroff' } });
  // 把排队时间挪到 5 分钟前 → 已经过期，不该再下发
  const st = JSON.parse(db.prepare('SELECT cmd_state FROM servers WHERE id = ?').get(id).cmd_state);
  st.pending.at -= 300;
  db.prepare('UPDATE servers SET cmd_state = ? WHERE id = ?').run(JSON.stringify(st), id);

  const rep = await call('/api/report', { method: 'POST', body: { ...payload, hostname: 'pw-02' }, token: tk });
  assert.equal(rep.data.cmd, null, '过期指令不该再下发');
  const row = (await call('/api/servers')).data.servers.find((s) => s.id === id);
  assert.equal(row.cmd.last.result, 'expired', '过期应记为 expired');

  // 刚点过关机、机器随即掉线 → 不推离线告警
  setLastSeen(id, Math.floor(Date.now() / 1000) - 600);
  const before = tgCalls.length;
  await runCron();
  assert.equal(tgCalls.length, before, '刚从面板下过关机，离线告警应被静默');

  // 静默期一过，恢复正常告警
  const st2 = JSON.parse(db.prepare('SELECT cmd_state FROM servers WHERE id = ?').get(id).cmd_state);
  st2.power_at -= 3600;
  db.prepare('UPDATE servers SET cmd_state = ? WHERE id = ?').run(JSON.stringify(st2), id);
  await runCron();
  assert.equal(tgCalls.length, before + 1, '超过静默期应恢复离线告警');
  assert.ok(tgCalls[before].text.includes('离线'));

  await call(`/api/servers/${id}`, { method: 'DELETE' });
  ok('过期指令作废不再下发；面板触发的重启不会自己吵出离线告警');
}

/* 16j. 免费额度统计：配置、掩码、缓存、游客无权 */
{
  // 未配置
  const empty = await call('/api/usage');
  assert.equal(empty.status, 200);
  assert.equal(empty.data.configured, false);

  // 游客无权
  const guest = await call('/api/usage', { anon: true });
  assert.equal(guest.status, 401);

  // 保存配置（token 打码不回显、账号 id 打码）
  const put = await call('/api/usage', {
    method: 'PUT',
    body: { account_id: '5753381df2c595ef5e836603904ec3ab', api_token: 'secret-cf-token-123' },
  });
  assert.equal(put.status, 200);

  const got = await call('/api/usage');
  assert.equal(got.status, 200);
  assert.equal(got.data.configured, true);
  assert.equal(got.data.api_token_set, true);
  assert.ok(got.data.account_id.includes('…'), `账号 id 应打码：${got.data.account_id}`);
  assert.equal(got.data.account_id, '575338…c3ab');
  assert.ok(got.data.data, '应拉取到（打桩的）用量数据');
  assert.equal(got.data.data.total, 0);
  assert.equal(got.data.data.max, 100000);

  // 用掩码值再保存不该覆盖真 token
  await call('/api/usage', { method: 'PUT', body: { api_token: 'secr…123' } });
  const cfg = JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'usage_cfg'").get().value);
  assert.equal(cfg.api_token, 'secret-cf-token-123', '掩码值不应覆盖真实 token');

  ok('免费额度：配置/掩码/打桩拉取正常，游客无权');
}

/* 16k. 每日 0 点用量汇总：cron 触发发一条 Telegram */
{
  const before = tgCalls.length;
  const pending = [];
  await worker.scheduled({ cron: '0 16 * * *' }, env, { waitUntil: (p) => pending.push(p) });
  await Promise.all(pending);
  assert.equal(tgCalls.length, before + 1, '应发送每日用量汇总');
  const msg = tgCalls[tgCalls.length - 1].text;
  assert.ok(msg.includes('每日用量'), msg);
  assert.ok(msg.includes('D1'), msg);
  assert.ok(msg.includes('R2'), msg);
  assert.ok(msg.includes('0 / 100,000'), `应含请求量 0/100,000：${msg}`);

  // 关掉开关后不再发
  await call('/api/settings', { method: 'PUT', body: { usage_report_enabled: false } });
  const b2 = tgCalls.length;
  const pending2 = [];
  await worker.scheduled({ cron: '0 16 * * *' }, env, { waitUntil: (p) => pending2.push(p) });
  await Promise.all(pending2);
  assert.equal(tgCalls.length, b2, '关闭后不该再发用量汇总');
  await call('/api/settings', { method: 'PUT', body: { usage_report_enabled: true } });

  ok('每日 0 点用量汇总会推送，且可整体关闭');
}

/* 17. 登出 */
{
  const r = await call('/api/logout', { method: 'POST' });
  assert.equal(r.status, 200);
  assert.ok(r.headers.get('set-cookie').includes('Max-Age=0'));
  ok('登出清除 cookie');
}

/* 18. 登录限流 */
{
  cookie = '';
  for (let i = 0; i < 10; i += 1) {
    await call('/api/login', { method: 'POST', body: { password: 'bad' }, headers: { 'cf-connecting-ip': '1.2.3.4' } });
  }
  const r = await call('/api/login', {
    method: 'POST',
    body: { password: env.ADMIN_PASSWORD },
    headers: { 'cf-connecting-ip': '1.2.3.4' },
  });
  assert.equal(r.status, 429);
  ok('连续失败 10 次后登录被锁定');
}

console.log('\n全部通过 ✅');
