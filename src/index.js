/**
 * cfmon —— Cloudflare Workers 上的服务器监控面板（不使用 Durable Objects）
 *
 * 数据流：
 *   agent --HTTP POST /api/report--> Worker --UPDATE 一行--> D1
 *   浏览器 --GET /api/servers 每 3~5 秒轮询--> Worker --> D1
 *
 * 为什么这样最省钱：
 *   1. 不用 DO，就没有 DO 的「存活时长」计费（参考项目用 DO 持有 WebSocket 广播，
 *      面板一开着 DO 就一直活着，时长按墙钟时间烧）。
 *   2. agent 每次上报只写 1 行（servers 表 UPSERT 成 UPDATE），
 *      历史曲线另外按 60s 采样写 1 行，所以写入量完全可控。
 *   3. Worker 本身无状态，请求结束就回收，CPU 时间几乎为 0。
 */

const SESSION_COOKIE = 'cfmon_session';
const SESSION_TTL = 7 * 86400; // 7 天
const MAX_BODY = 64 * 1024;
const SERVER_PATH = /^\/api\/servers\/([0-9a-zA-Z-]{8,40})(\/token|\/command)?$/;
const SCHEMA_VERSION = '6';

/* ---------------------------------------------------------------- 自动建表 */

/**
 * 首次请求时自动建表 / 补字段，这样「一键部署」之后不需要再手动跑 SQL。
 * 用一个 schema_version 标记做缓存，正常情况下每次冷启动只多一次读。
 */
const SCHEMA_DDL = [
  `CREATE TABLE IF NOT EXISTS servers (
     id TEXT PRIMARY KEY, name TEXT NOT NULL, region TEXT NOT NULL DEFAULT '',
     note TEXT NOT NULL DEFAULT '', sort_order INTEGER NOT NULL DEFAULT 0,
     token_hash TEXT NOT NULL UNIQUE, token_hint TEXT NOT NULL DEFAULT '',
     hostname TEXT NOT NULL DEFAULT '', os TEXT NOT NULL DEFAULT '', arch TEXT NOT NULL DEFAULT '',
     cpu_model TEXT NOT NULL DEFAULT '', cpu_cores INTEGER NOT NULL DEFAULT 0,
     kernel TEXT NOT NULL DEFAULT '', agent TEXT NOT NULL DEFAULT '',
     stats TEXT NOT NULL DEFAULT '{}', last_seen INTEGER NOT NULL DEFAULT 0,
     last_sample INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL DEFAULT 0,
     expires_at INTEGER NOT NULL DEFAULT 0, renew_cycle INTEGER NOT NULL DEFAULT 30,
     auto_renew INTEGER NOT NULL DEFAULT 0, price REAL NOT NULL DEFAULT 0,
     alert_state TEXT NOT NULL DEFAULT '{}', cmd_state TEXT NOT NULL DEFAULT '{}'
   )`,
  `CREATE TABLE IF NOT EXISTS samples (
     server_id TEXT NOT NULL, ts INTEGER NOT NULL,
     cpu REAL NOT NULL DEFAULT 0, mem REAL NOT NULL DEFAULT 0, swap REAL NOT NULL DEFAULT 0,
     disk REAL NOT NULL DEFAULT 0, load1 REAL NOT NULL DEFAULT 0,
     rx REAL NOT NULL DEFAULT 0, tx REAL NOT NULL DEFAULT 0,
     stats TEXT NOT NULL DEFAULT '{}',
     PRIMARY KEY (server_id, ts)
   ) WITHOUT ROWID`,
  'CREATE INDEX IF NOT EXISTS idx_samples_ts ON samples (ts)',
  `CREATE TABLE IF NOT EXISTS login_fail (ip TEXT NOT NULL, ts INTEGER NOT NULL)`,
  'CREATE INDEX IF NOT EXISTS idx_login_fail_ip_ts ON login_fail (ip, ts)',
  `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
];

// 老库升级需要补的列（新库建表时已经包含）
const SCHEMA_COLUMNS = [
  ['region', "TEXT NOT NULL DEFAULT ''"],
  ['expires_at', 'INTEGER NOT NULL DEFAULT 0'],
  ['renew_cycle', 'INTEGER NOT NULL DEFAULT 30'],
  ['auto_renew', 'INTEGER NOT NULL DEFAULT 0'],
  ['price', 'REAL NOT NULL DEFAULT 0'],
  ['alert_state', "TEXT NOT NULL DEFAULT '{}'"],
  ['cmd_state', "TEXT NOT NULL DEFAULT '{}'"],
];

let schemaReady = false;

async function ensureSchema(env) {
  if (schemaReady) return;
  try {
    const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'schema_version'").first();
    if (row && row.value === SCHEMA_VERSION) {
      schemaReady = true;
      return;
    }
  } catch {
    /* settings 表还不存在，继续建 */
  }

  await env.DB.batch(SCHEMA_DDL.map((sql) => env.DB.prepare(sql)));

  // 补列：先看现有列，缺哪个补哪个
  const info = await env.DB.prepare('PRAGMA table_info(servers)').all();
  const have = new Set((info.results || []).map((r) => r.name));
  for (const [name, type] of SCHEMA_COLUMNS) {
    if (!have.has(name)) {
      await env.DB.prepare(`ALTER TABLE servers ADD COLUMN ${name} ${type}`).run();
    }
  }

  // samples 表在 v1.7.4 加了一列 stats（承载完整快照，合并掉 servers 的每报写入）
  const sinfo = await env.DB.prepare('PRAGMA table_info(samples)').all();
  const shave = new Set((sinfo.results || []).map((r) => r.name));
  if (!shave.has('stats')) {
    await env.DB.prepare("ALTER TABLE samples ADD COLUMN stats TEXT NOT NULL DEFAULT '{}'").run();
  }

  await env.DB.prepare(
    "INSERT INTO settings (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  )
    .bind(SCHEMA_VERSION)
    .run();

  schemaReady = true;
}

/* ------------------------------------------------------------ 管理密码 */

let cachedPasswordHash; // undefined = 还没读过

/** secret 优先；没配 secret 就用初始化时存进 D1 的哈希 */
async function adminSecret(env) {
  if (env.ADMIN_PASSWORD) return env.ADMIN_PASSWORD;
  if (cachedPasswordHash === undefined) {
    try {
      const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'password_hash'").first();
      cachedPasswordHash = row ? row.value : null;
    } catch {
      cachedPasswordHash = null;
    }
  }
  return cachedPasswordHash;
}

const enc = new TextEncoder();

/* ------------------------------------------------------------------ 小工具 */

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...headers,
    },
  });
}

const bad = (message, status = 400) => json({ error: message }, status);

function num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(value, lo, hi) {
  return value < lo ? lo : value > hi ? hi : value;
}

function pctOf(used, total) {
  const t = num(total);
  return t > 0 ? clamp((num(used) / t) * 100, 0, 100) : 0;
}

const round1 = (v) => Math.round(num(v) * 10) / 10;

function toHex(buffer) {
  return Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, '0')).join('');
}

function randomToken(bytes = 24) {
  return toHex(crypto.getRandomValues(new Uint8Array(bytes)));
}

async function sha256Hex(text) {
  return toHex(await crypto.subtle.digest('SHA-256', enc.encode(text)));
}

async function hmacHex(secret, text) {
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return toHex(await crypto.subtle.sign('HMAC', key, enc.encode(text)));
}

/** 定长比较，避免按字符提前返回泄露信息 */
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function cookieValue(request, name) {
  const header = request.headers.get('cookie') || '';
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return part.slice(eq + 1).trim();
      }
    }
  }
  return null;
}

/* ------------------------------------------------------------ 会话（Cookie） */

async function issueSession(secret) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL;
  const sig = await hmacHex(secret, `sess:${exp}`);
  return { value: `${exp}.${sig}`, maxAge: SESSION_TTL };
}

async function isAuthed(request, env) {
  const secret = await adminSecret(env);
  if (!secret) return false;
  const raw = cookieValue(request, SESSION_COOKIE);
  if (!raw) return false;
  const dot = raw.indexOf('.');
  if (dot < 0) return false;
  const exp = Number(raw.slice(0, dot));
  if (!Number.isFinite(exp) || exp * 1000 < Date.now()) return false;
  return safeEqual(raw.slice(dot + 1), await hmacHex(secret, `sess:${exp}`));
}

function cookieHeader(url, value, maxAge) {
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

/* ---------------------------------------------------------------- 登录 / 登出 */

async function handleLogin(request, env, url) {
  const secret = await adminSecret(env);
  if (!secret) {
    return json({ error: '面板还没设置密码，请刷新页面完成初始化' }, 409);
  }

  const ip = request.headers.get('cf-connecting-ip') || 'local';
  const now = Math.floor(Date.now() / 1000);

  const fails = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM login_fail WHERE ip = ? AND ts > ?',
  )
    .bind(ip, now - 900)
    .first();
  if (num(fails && fails.n) >= 10) {
    return json({ error: '密码错误次数过多，请 15 分钟后再试' }, 429);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return bad('请求体不是合法 JSON');
  }

  const password = String((body && body.password) || '');
  // secret 场景两边都先哈希；D1 里存的本就是哈希，直接比
  const expected = env.ADMIN_PASSWORD ? await sha256Hex(env.ADMIN_PASSWORD) : secret;
  const ok = safeEqual(await sha256Hex(password), expected);
  if (!ok) {
    await env.DB.prepare('INSERT INTO login_fail (ip, ts) VALUES (?, ?)').bind(ip, now).run();
    return json({ error: '密码错误' }, 401);
  }

  await env.DB.prepare('DELETE FROM login_fail WHERE ip = ?').bind(ip).run();
  const session = await issueSession(secret);
  return json({ ok: true }, 200, { 'set-cookie': cookieHeader(url, session.value, session.maxAge) });
}

/** 首次部署后设置管理密码（只在还没有任何密码时可用） */
async function handleSetup(request, env, url) {
  if (env.ADMIN_PASSWORD) return bad('已经通过环境变量设置了密码', 409);
  if (await adminSecret(env)) return bad('密码已经设置过了，直接登录即可', 409);

  let body;
  try {
    body = await request.json();
  } catch {
    return bad('请求体不是合法 JSON');
  }

  const password = String((body && body.password) || '');
  if (password.length < 6) return bad('密码至少 6 位');
  if (password.length > 128) return bad('密码太长');

  const hash = await sha256Hex(password);
  await env.DB.prepare(
    "INSERT INTO settings (key, value) VALUES ('password_hash', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  )
    .bind(hash)
    .run();
  cachedPasswordHash = hash;

  const session = await issueSession(hash);
  return json({ ok: true }, 200, { 'set-cookie': cookieHeader(url, session.value, session.maxAge) });
}

function handleLogout(url) {
  return json({ ok: true }, 200, { 'set-cookie': cookieHeader(url, '', 0) });
}

/* ------------------------------------------------------------------ 数据上报 */

function normalizeStats(body) {
  const mem = body.mem || {};
  const swap = body.swap || {};
  const disk = body.disk || {};
  const net = body.net || {};
  const load = Array.isArray(body.load) ? body.load : [];

  return {
    ts: num(body.ts, Math.floor(Date.now() / 1000)),
    uptime: Math.max(0, num(body.uptime)),
    cpu: clamp(num(body.cpu), 0, 100),
    load: [num(load[0]), num(load[1]), num(load[2])],
    mem: { total: num(mem.total), used: num(mem.used), pct: pctOf(mem.used, mem.total) },
    swap: { total: num(swap.total), used: num(swap.used), pct: pctOf(swap.used, swap.total) },
    disk: { total: num(disk.total), used: num(disk.used), pct: pctOf(disk.used, disk.total) },
    net: {
      rx_rate: Math.max(0, num(net.rx_rate)),
      tx_rate: Math.max(0, num(net.tx_rate)),
      rx_total: Math.max(0, num(net.rx_total)),
      tx_total: Math.max(0, num(net.tx_total)),
    },
    procs: Math.max(0, num(body.procs)),
    tcp: Math.max(0, num(body.tcp)),
  };
}

/* ------------------------------------------------------------------ 上报 */

/**
 * 远程电源控制（重启 / 关机）。
 *
 * 面板和 agent 之间没有长连接，所以指令不发推送、也不额外轮询：
 * 管理员点按钮 -> 指令写进 servers.cmd_state.pending
 *             -> agent 下次 POST /api/report 的响应里带上 {"cmd":{"id":…,"name":"reboot"}}
 *             -> agent 执行前先 POST /api/ack 回报结果
 * 正常情况下这一步不产生任何额外请求和写入。
 */
const POWER_CMDS = { reboot: '重启', poweroff: '关机' };
const CMD_TTL = 120; // 指令最多在队列里等 120 秒（agent 默认 30 秒一轮）
const CMD_QUIET = 600; // 重启/关机后 10 分钟内不发离线告警，避免自己吵自己

/** 只把界面需要的字段吐出去，顺便剔除历史脏数据 */
function cmdInfo(state) {
  const s = state || {};
  const pending = s.pending ? { name: String(s.pending.name || ''), at: num(s.pending.at) } : null;
  const last = s.last
    ? {
        name: String(s.last.name || ''),
        at: num(s.last.at),
        result: String(s.last.result || '').slice(0, 40),
        ack_at: num(s.last.ack_at),
      }
    : null;
  if (!pending && !last) return null;
  return { pending, last };
}

async function handleReport(request, env, ctx) {
  const auth = /^Bearer\s+([A-Za-z0-9_-]{16,128})$/.exec(request.headers.get('authorization') || '');
  if (!auth) return bad('缺少或非法的 Authorization: Bearer <token>', 401);

  const raw = await request.text();
  if (raw.length > MAX_BODY) return bad('上报数据过大', 413);

  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return bad('请求体不是合法 JSON');
  }
  if (!body || typeof body !== 'object') return bad('请求体不是合法 JSON');

  const tokenHash = await sha256Hex(auth[1]);
  const row = await env.DB.prepare(
    'SELECT id, name, alert_state, cmd_state FROM servers WHERE token_hash = ?',
  )
    .bind(tokenHash)
    .first();
  if (!row) return bad('服务器密钥无效（可能已在面板里重置或删除）', 401);

  const now = Math.floor(Date.now() / 1000);
  const stats = normalizeStats(body);
  const sampleEvery = clamp(num(env.SAMPLE_INTERVAL, 60), 30, 86400);
  const offlineAfter = clamp(num(env.OFFLINE_AFTER, 90), 10, 86400);

  // 上一次心跳 = samples 表里这台机器最新的 ts。只多一次索引查找，省掉每次上报都写 servers。
  const prevRow = await env.DB.prepare('SELECT MAX(ts) AS ts FROM samples WHERE server_id = ?')
    .bind(row.id)
    .first();
  const prevSeen = num(prevRow && prevRow.ts);
  const isFirstContact = prevSeen === 0;
  const wasOffline = prevSeen > 0 && now - prevSeen > offlineAfter;
  // 采样到点才写；刚恢复上线时立刻写一次，让面板马上变回在线
  const dueSample = wasOffline || now - prevSeen >= sampleEvery;

  // 电源指令：搭这趟车下发，顺手把过期没送出去的作废
  const cmdState = parseJson(row.cmd_state, {}) || {};
  let deliver = null;
  let cmdDirty = false;
  if (cmdState.pending) {
    const p = cmdState.pending;
    const cfg = await cachedConfig(env); // 只有真要下发指令时才读配置
    const alive = Boolean(cfg.power_enabled) && now - num(p.at) <= CMD_TTL;
    if (alive) deliver = { id: num(p.id), name: String(p.name || '') };
    cmdState.last = alive
      ? { id: num(p.id), name: String(p.name || ''), at: num(p.at) }
      : {
          id: num(p.id),
          name: String(p.name || ''),
          at: num(p.at),
          result: cfg.power_enabled ? 'expired' : 'disabled',
          ack_at: now,
        };
    delete cmdState.pending;
    cmdDirty = true;
  }

  // 上线通知：首次接入 or 离线后恢复（判断用上一次心跳 prevSeen）
  const alertState = parseJson(row.alert_state, {}) || {};
  let notifyOnline = null; // 'new' | 'back'

  if (isFirstContact || wasOffline) {
    const cfg = await cachedConfig(env);
    if (cfg.online_enabled && cfg.tg_token && cfg.tg_chat) {
      if (isFirstContact) {
        // 新机器接入只发生一次，不占用恢复通知的冷却窗口
        notifyOnline = 'new';
      } else if (coolingDown(alertState.online, now, cfg.cooldown_minutes)) {
        // 恢复通知用冷却挡抖动：频繁掉线又恢复时不会刷屏
        notifyOnline = 'back';
        alertState.online = now;
      }
    }
  }

  // 完整快照：静态信息 + 动态指标都塞进这一次写，samples 一行就是唯一事实源
  const snapshot = {
    hostname: String(body.hostname || '').slice(0, 128),
    os: String(body.os || '').slice(0, 128),
    arch: String(body.arch || '').slice(0, 32),
    kernel: String(body.kernel || '').slice(0, 96),
    cpu_model: String(body.cpu_model || '').slice(0, 160),
    cpu_cores: Math.max(0, num(body.cpu_cores)),
    agent: String(body.agent || '').slice(0, 32),
    ...stats,
  };

  const statements = [];
  if (dueSample) {
    statements.push(
      env.DB.prepare(
        `INSERT OR REPLACE INTO samples (server_id, ts, cpu, mem, swap, disk, load1, rx, tx, stats)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        row.id,
        now,
        stats.cpu,
        stats.mem.pct,
        stats.swap.pct,
        stats.disk.pct,
        stats.load[0],
        stats.net.rx_rate,
        stats.net.tx_rate,
        JSON.stringify(snapshot),
      ),
    );
  }

  if (notifyOnline) {
    statements.push(
      env.DB.prepare('UPDATE servers SET alert_state = ? WHERE id = ?')
        .bind(JSON.stringify(alertState), row.id),
    );
  }

  if (cmdDirty) {
    statements.push(
      env.DB.prepare('UPDATE servers SET cmd_state = ? WHERE id = ?')
        .bind(JSON.stringify(cmdState), row.id),
    );
  }

  if (statements.length) await env.DB.batch(statements);

  // 上线通知（走 waitUntil，不拖慢 agent 的响应）
  if (notifyOnline) {
    const cfg = await cachedConfig(env);
    const name = escapeHtml(row.name || body.hostname || '未命名');
    const mins = Math.round((now - prevSeen) / 60);
    const text =
      notifyOnline === 'new'
        ? `🟢 <b>${name}</b> 新机器接入\n${escapeHtml(body.hostname || '—')} · ${escapeHtml(body.os || '—')} · agent ${escapeHtml(body.agent || '—')}`
        : `🟢 <b>${name}</b> 恢复上线\n离线了约 ${mins} 分钟，现在已恢复上报。`;
    const task = tgSend(cfg, text).catch((error) => console.error('online notify failed', error));
    if (ctx && ctx.waitUntil) ctx.waitUntil(task);
    else await task;
  }

  // 顺手做一次过期清理（约每 50 次上报触发一次），cron 没配也不会无限膨胀
  if (ctx && Math.random() < 0.02) {
    ctx.waitUntil(prune(env).catch((error) => console.error('prune failed', error)));
  }

  return json({ ok: true, ts: now, sampled: dueSample, cmd: deliver });
}

/** agent 执行完（或拒绝执行）电源指令后回报，只更新一次 JSON 字段 */
async function handleAck(request, env) {
  const auth = /^Bearer\s+([A-Za-z0-9_-]{16,128})$/.exec(request.headers.get('authorization') || '');
  if (!auth) return bad('缺少或非法的 Authorization: Bearer <token>', 401);

  let body;
  try {
    body = await request.json();
  } catch {
    return bad('请求体不是合法 JSON');
  }

  const row = await env.DB.prepare('SELECT id, cmd_state FROM servers WHERE token_hash = ?')
    .bind(await sha256Hex(auth[1]))
    .first();
  if (!row) return bad('服务器密钥无效（可能已在面板里重置或删除）', 401);

  const id = Math.floor(num(body && body.id));
  const result = String((body && body.result) || 'ok').slice(0, 40);
  const state = parseJson(row.cmd_state, {}) || {};
  if (!state.last || num(state.last.id) !== id) return json({ ok: true, ignored: true });

  state.last.result = result;
  state.last.ack_at = Math.floor(Date.now() / 1000);
  await env.DB.prepare('UPDATE servers SET cmd_state = ? WHERE id = ?')
    .bind(JSON.stringify(state), row.id)
    .run();
  return json({ ok: true });
}

/** 管理员下发重启 / 关机指令：只入队，等 agent 自己来取 */
async function handleCommand(request, env, id) {
  let body;
  try {
    body = await request.json();
  } catch {
    return bad('请求体不是合法 JSON');
  }

  const name = String((body && body.cmd) || '');
  if (!POWER_CMDS[name]) return bad('不支持的指令');

  const cfg = await loadConfig(env);
  if (!cfg.power_enabled) return bad('「重启 / 关机」已在通知设置里关闭', 403);

  const row = await env.DB.prepare('SELECT id, cmd_state FROM servers WHERE id = ?').bind(id).first();
  if (!row) return bad('服务器不存在', 404);

  const now = Math.floor(Date.now() / 1000);
  const state = parseJson(row.cmd_state, {}) || {};
  if (state.pending && now - num(state.pending.at) <= CMD_TTL) {
    return json({ error: '上一条指令还在排队，等 agent 回报后再试' }, 409);
  }

  state.pending = { id: now, name, at: now };
  state.power_at = now; // 告警引擎用它压掉「自己重启导致的离线提醒」
  await env.DB.prepare('UPDATE servers SET cmd_state = ? WHERE id = ?')
    .bind(JSON.stringify(state), row.id)
    .run();

  return json({ ok: true, id: now, cmd: name, label: POWER_CMDS[name], ttl: CMD_TTL });
}

/* -------------------------------------------------------------- 查询 / 增删改 */

async function handleList(env, authed) {
  const now = Math.floor(Date.now() / 1000);
  const offlineAfter = clamp(num(env.OFFLINE_AFTER, 90), 10, 86400);

  // 服务器静态信息 + 最新一条采样（快照/心跳都从 samples 里取）
  const { results } = await env.DB.prepare(
    `SELECT s.id, s.name, s.region, s.note, s.sort_order, s.created_at,
            s.expires_at, s.renew_cycle, s.auto_renew, s.price, s.cmd_state,
            sm.ts AS last_seen, sm.stats AS stats
       FROM servers s
       LEFT JOIN samples sm ON sm.server_id = s.id
         AND sm.ts = (SELECT MAX(ts) FROM samples WHERE server_id = s.id)
      ORDER BY s.sort_order ASC, s.name ASC`,
  ).all();

  const servers = (results || []).map((row) => {
    let stats = {};
    try {
      stats = JSON.parse(row.stats || '{}');
    } catch {
      stats = {};
    }
    const lastSeen = num(row.last_seen);
    const hostname = String(stats.hostname || '');
    // 游客看不到主机名，快照里的副本也要一并抹掉
    if (!authed) stats.hostname = '';
    return {
      id: row.id,
      name: row.name,
      region: row.region,
      // 备注常写机房、到期日、价格；主机名偏内部信息 —— 都不对游客展示
      note: authed ? row.note : '',
      sort_order: row.sort_order,
      hostname: authed ? hostname : '',
      os: String(stats.os || ''),
      arch: String(stats.arch || ''),
      cpu_model: String(stats.cpu_model || ''),
      cpu_cores: num(stats.cpu_cores),
      kernel: String(stats.kernel || ''),
      agent: String(stats.agent || ''),
      stats,
      last_seen: lastSeen,
      online: lastSeen > 0 && now - lastSeen <= offlineAfter,
      created_at: row.created_at,
      // 计费信息只给管理员看
      expires_at: authed ? num(row.expires_at) : 0,
      renew_cycle: authed ? num(row.renew_cycle, 30) : 0,
      auto_renew: authed ? num(row.auto_renew) : 0,
      price: authed ? num(row.price) : 0,
      // 电源指令状态同样只给管理员
      cmd: authed ? cmdInfo(parseJson(row.cmd_state, {})) : null,
    };
  });

  return json({ now, offline_after: offlineAfter, servers });
}

async function handleHistory(env, url) {
  const seconds = clamp(num(url.searchParams.get('seconds'), 3600), 60, 86400);
  const now = Math.floor(Date.now() / 1000);
  const since = now - seconds;
  // 服务端分桶降采样：每台最多 ~240 个点，长区间也不会吐出几 MB 的 JSON
  const bucket = Math.max(30, Math.round(seconds / 240));

  const { results } = await env.DB.prepare(
    `SELECT server_id,
            MIN(ts) AS ts,
            AVG(cpu) AS cpu,
            AVG(mem) AS mem,
            AVG(swap) AS swap,
            AVG(disk) AS disk,
            AVG(rx) AS rx,
            AVG(tx) AS tx
       FROM samples
       WHERE ts >= ?
      GROUP BY server_id, CAST((ts - ?) / ? AS INTEGER)
      ORDER BY server_id ASC, ts ASC
      LIMIT 50000`,
  )
    .bind(since, since, bucket)
    .all();

  // 用数组而不是对象，省一半体积：[ts, cpu, mem, swap, disk, rx, tx]
  const series = {};
  for (const row of results || []) {
    if (!series[row.server_id]) series[row.server_id] = [];
    series[row.server_id].push([
      row.ts,
      round1(row.cpu),
      round1(row.mem),
      round1(row.swap),
      round1(row.disk),
      Math.round(num(row.rx)),
      Math.round(num(row.tx)),
    ]);
  }

  return json({ now, seconds, bucket, series });
}

/* ------------------------------------------------------------ 通知 / 告警 */

const DEFAULT_CONFIG = {
  tg_token: '',
  tg_chat: '',
  cpu_enabled: 1,
  cpu_pct: 85,
  cpu_minutes: 10,
  mem_enabled: 1,
  mem_pct: 90,
  mem_minutes: 10,
  net_enabled: 0,
  net_mbps: 20,
  net_minutes: 10,
  offline_enabled: 1,
  offline_minutes: 5,
  online_enabled: 1,
  power_enabled: 1,
  usage_report_enabled: 1,
  cooldown_minutes: 60,
  billing_days: '7,3,1,0',
};

const BOOL_KEYS = ['cpu_enabled', 'mem_enabled', 'net_enabled', 'offline_enabled', 'online_enabled', 'power_enabled', 'usage_report_enabled'];
const NUM_KEYS = {
  cpu_pct: [1, 100],
  cpu_minutes: [3, 1440],
  mem_pct: [1, 100],
  mem_minutes: [3, 1440],
  net_mbps: [1, 100000],
  net_minutes: [3, 1440],
  offline_minutes: [1, 1440],
  cooldown_minutes: [5, 10080],
};

function parseJson(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

const escapeHtml = (s) =>
  String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

function fmtDate(ts) {
  const d = new Date(num(ts) * 1000);
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${d.getUTCFullYear()}-${mm}-${dd}`;
}

async function loadConfig(env) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'config'").first();
  const stored = row ? parseJson(row.value, {}) || {} : {};
  const cfg = { ...DEFAULT_CONFIG };
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    if (stored[key] !== undefined && stored[key] !== null) cfg[key] = stored[key];
  }
  return cfg;
}

async function saveConfig(env, cfg) {
  await env.DB.prepare(
    `INSERT INTO settings (key, value) VALUES ('config', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  )
    .bind(JSON.stringify(cfg))
    .run();
  cfgCache = { value: null, at: 0 }; // 让上报路径上的缓存立刻失效
}

/**
 * 上报路径上每次都要读配置，用 60 秒的内存缓存挡掉，
 * 否则每台每天 2880 次上报 = 2880 次多余的读。
 */
let cfgCache = { value: null, at: 0 };
async function cachedConfig(env) {
  const t = Date.now();
  if (cfgCache.value && t - cfgCache.at < 60000) return cfgCache.value;
  const cfg = await loadConfig(env);
  cfgCache = { value: cfg, at: t };
  return cfg;
}

const maskToken = (token) => (token ? `${token.slice(0, 8)}…${token.slice(-4)}` : '');

async function tgSend(cfg, text) {
  try {
    const res = await fetch(`https://api.telegram.org/bot${cfg.tg_token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat_id: cfg.tg_chat,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) {
      return { ok: false, error: data.description || `HTTP ${res.status}` };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) };
  }
}

async function handleGetSettings(env) {
  const cfg = await loadConfig(env);
  return json({ ...cfg, tg_token: maskToken(cfg.tg_token), tg_token_set: Boolean(cfg.tg_token) });
}

async function handlePutSettings(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return bad('请求体不是合法 JSON');
  }

  const next = { ...(await loadConfig(env)) };

  // token 只有传入新值时才覆盖；传空字符串表示清除；回显的掩码值不会覆盖
  if (typeof body.tg_token === 'string') {
    const t = body.tg_token.trim();
    if (t === '') next.tg_token = '';
    else if (!t.includes('…')) next.tg_token = t.slice(0, 128);
  }
  if (typeof body.tg_chat === 'string') next.tg_chat = body.tg_chat.trim().slice(0, 64);

  if (typeof body.billing_days === 'string') {
    const days = body.billing_days
      .split(',')
      .map((x) => num(x, -1))
      .filter((x) => x >= 0 && x <= 365)
      .slice(0, 8);
    next.billing_days = (days.length ? days : [7, 3, 1, 0]).join(',');
  }

  for (const key of BOOL_KEYS) {
    if (body[key] !== undefined) next[key] = body[key] ? 1 : 0;
  }
  for (const [key, [lo, hi]] of Object.entries(NUM_KEYS)) {
    if (body[key] !== undefined) next[key] = clamp(num(body[key], next[key]), lo, hi);
  }

  await saveConfig(env, next);
  return json({ ok: true, ...next, tg_token: maskToken(next.tg_token), tg_token_set: Boolean(next.tg_token) });
}

async function handleTestTelegram(env) {
  const cfg = await loadConfig(env);
  if (!cfg.tg_token || !cfg.tg_chat) return bad('还没填 Bot Token 或 Chat ID');
  const res = await tgSend(
    cfg,
    '✅ <b>cfmon</b> 测试消息\n通知已打通，之后告警会发到这个会话。',
  );
  if (!res.ok) return json({ error: res.error || '发送失败' }, 400);
  return json({ ok: true });
}

/* ------------------------------------------------------------ 免费额度统计 */

/**
 * 把 Cloudflare 免费额度统计（Workers / Pages / D1 / KV / R2）并进面板。
 * 数据来源是 Cloudflare GraphQL Analytics API，需要管理员填一个
 * 「Account → Analytics → Read」权限的 API Token + Account ID。
 *
 * 只在管理员打开「用量」弹层、且缓存超过 20 分钟时才拉取，
 * 一次拉取约 4 个外部子请求，完全不影响 agent 上报的热路径。
 */
const USAGE_LIMITS = {
  requestsDaily: 100000,
  d1RowsReadDaily: 5000000,
  d1RowsWrittenDaily: 100000,
  d1StorageBytes: 5 * 1024 ** 3,
  kvReadsDaily: 100000,
  kvWritesDaily: 1000,
  kvDeletesDaily: 1000,
  kvListsDaily: 1000,
  kvStorageBytes: 1024 ** 3,
  r2ClassAMonthly: 1000000,
  r2ClassBMonthly: 10000000,
  r2StorageBytes: 10 * 1024 ** 3,
};

const USAGE_TTL = 20 * 60; // 两次 GraphQL 拉取之间的最小间隔（秒）

const R2_CLASS_A = new Set([
  'listbuckets', 'putbucket', 'listobjects', 'listobjectsv2', 'putobject', 'copyobject',
  'completemultipartupload', 'createmultipartupload', 'lifecyclestoragetiertransition',
  'listmultipartuploads', 'uploadpart', 'uploadpartcopy', 'listparts',
  'putbucketencryption', 'putbucketcors', 'putbucketlifecycleconfiguration',
]);
const R2_CLASS_B = new Set([
  'headbucket', 'headobject', 'getobject', 'usagesummary', 'getbucketencryption',
  'getbucketlocation', 'getbucketcors', 'getbucketlifecycleconfiguration',
]);
const R2_FREE = new Set(['deleteobject', 'deleteobjects', 'deletebucket', 'abortmultipartupload']);

const emptyD1 = () => ({
  rowsRead: 0, rowsReadLimit: USAGE_LIMITS.d1RowsReadDaily,
  rowsWritten: 0, rowsWrittenLimit: USAGE_LIMITS.d1RowsWrittenDaily,
  storageBytes: 0, storageLimitBytes: USAGE_LIMITS.d1StorageBytes, databases: 0, period: 'day',
});
const emptyKV = () => ({
  reads: 0, readsLimit: USAGE_LIMITS.kvReadsDaily,
  writes: 0, writesLimit: USAGE_LIMITS.kvWritesDaily,
  deletes: 0, deletesLimit: USAGE_LIMITS.kvDeletesDaily,
  lists: 0, listsLimit: USAGE_LIMITS.kvListsDaily,
  storageBytes: 0, storageLimitBytes: USAGE_LIMITS.kvStorageBytes, period: 'day',
});
const emptyR2 = () => ({
  classA: 0, classALimit: USAGE_LIMITS.r2ClassAMonthly,
  classB: 0, classBLimit: USAGE_LIMITS.r2ClassBMonthly,
  storageBytes: 0, storageLimitBytes: USAGE_LIMITS.r2StorageBytes, period: 'month',
});

async function loadUsageConfig(env) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'usage_cfg'").first();
  const stored = row ? parseJson(row.value, {}) || {} : {};
  return {
    account_id: String(stored.account_id || '').trim().slice(0, 64),
    api_token: String(stored.api_token || ''),
  };
}

async function saveUsageConfig(env, cfg) {
  await env.DB.prepare(
    "INSERT INTO settings (key, value) VALUES ('usage_cfg', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  )
    .bind(JSON.stringify(cfg))
    .run();
}

async function loadUsageCache(env) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'usage_cache'").first();
  const stored = row ? parseJson(row.value, {}) || {} : {};
  return { at: num(stored.at), data: stored.data || null };
}

async function saveUsageCache(env, at, data) {
  await env.DB.prepare(
    "INSERT INTO settings (key, value) VALUES ('usage_cache', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  )
    .bind(JSON.stringify({ at, data }))
    .run();
}

const maskAccountId = (id) => (id ? `${id.slice(0, 6)}…${id.slice(-4)}` : '');

function usageWindow() {
  const now = new Date();
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  return {
    nowIso: now.toISOString(),
    dayStartIso: dayStart.toISOString(),
    monthStartIso: monthStart.toISOString(),
    dayStartDate: dayStart.toISOString().slice(0, 10),
    dateEnd: now.toISOString().slice(0, 10),
    monthStartDate: monthStart.toISOString().slice(0, 10),
  };
}

async function cfGraphql(apiToken, accountId, query, variables) {
  const res = await fetch('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiToken}` },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`GraphQL HTTP ${res.status}`);
  const result = await res.json();
  if (result.errors && result.errors.length) {
    throw new Error(result.errors.map((e) => e.message).join('; '));
  }
  const account = result && result.data && result.data.viewer && result.data.viewer.accounts && result.data.viewer.accounts[0];
  if (!account) throw new Error('未找到账户数据');
  return account;
}

/** 取每个 id 的最新一个分组（用于存储类指标的「最新快照」） */
function latestGroups(groups, idField, timeField) {
  const m = new Map();
  for (const g of groups || []) {
    const dim = g.dimensions || {};
    const id = dim[idField] || '__';
    const time = String(dim[timeField] || '');
    const cur = m.get(id);
    if (!cur || time >= cur.time) m.set(id, { time, g });
  }
  return Array.from(m.values()).map((x) => x.g);
}

const sumReq = (groups) => (groups || []).reduce((t, g) => t + num(g && g.sum && g.sum.requests), 0);

async function queryWorkersPages(token, accountId, w) {
  const account = await cfGraphql(
    token, accountId,
    `query getBillingMetrics($accountTag: String!, $filter: AccountWorkersInvocationsAdaptiveFilter_InputObject) {
      viewer { accounts(filter: {accountTag: $accountTag}) {
        pagesFunctionsInvocationsAdaptiveGroups(limit: 1000, filter: $filter) { sum { requests } }
        workersInvocationsAdaptive(limit: 10000, filter: $filter) { sum { requests } }
      } }
    }`,
    { accountTag: accountId, filter: { datetime_geq: w.dayStartIso, datetime_leq: w.nowIso } },
  );
  return {
    pages: sumReq(account.pagesFunctionsInvocationsAdaptiveGroups),
    workers: sumReq(account.workersInvocationsAdaptive),
  };
}

async function queryD1(token, accountId, w) {
  const d1 = emptyD1();
  const account = await cfGraphql(
    token, accountId,
    `query D1Usage($accountTag: String!, $dayStart: Date!, $dateEnd: Date!, $storageStart: Date!) {
      viewer { accounts(filter: {accountTag: $accountTag}) {
        d1AnalyticsAdaptiveGroups(limit: 10000, filter: {date_geq: $dayStart, date_leq: $dateEnd}) {
          sum { rowsRead rowsWritten }
          dimensions { date databaseId }
        }
        d1StorageAdaptiveGroups(limit: 10000, filter: {date_geq: $storageStart, date_leq: $dateEnd}, orderBy: [date_DESC]) {
          max { databaseSizeBytes }
          dimensions { date databaseId }
        }
      } }
    }`,
    { accountTag: accountId, dayStart: w.dayStartDate, dateEnd: w.dateEnd, storageStart: w.monthStartDate },
  );
  for (const g of account.d1AnalyticsAdaptiveGroups || []) {
    d1.rowsRead += num(g.sum && g.sum.rowsRead);
    d1.rowsWritten += num(g.sum && g.sum.rowsWritten);
  }
  const latest = latestGroups(account.d1StorageAdaptiveGroups, 'databaseId', 'date');
  d1.databases = latest.length;
  d1.storageBytes = latest.reduce((t, g) => t + num(g.max && g.max.databaseSizeBytes), 0);
  return d1;
}

async function queryKV(token, accountId, w) {
  const kv = emptyKV();
  const account = await cfGraphql(
    token, accountId,
    `query KvUsage($accountTag: String!, $dayStart: Date!, $dateEnd: Date!, $storageStart: Date!) {
      viewer { accounts(filter: {accountTag: $accountTag}) {
        kvOperationsAdaptiveGroups(limit: 10000, filter: {date_geq: $dayStart, date_leq: $dateEnd}) {
          sum { requests }
          dimensions { actionType }
        }
        kvStorageAdaptiveGroups(limit: 10000, filter: {date_geq: $storageStart, date_leq: $dateEnd}, orderBy: [date_DESC]) {
          max { keyCount byteCount }
          dimensions { date namespaceId }
        }
      } }
    }`,
    { accountTag: accountId, dayStart: w.dayStartDate, dateEnd: w.dateEnd, storageStart: w.monthStartDate },
  );
  for (const g of account.kvOperationsAdaptiveGroups || []) {
    const requests = num(g.sum && g.sum.requests);
    const action = String((g.dimensions && g.dimensions.actionType) || '').toLowerCase();
    if (action.includes('read')) kv.reads += requests;
    else if (action.includes('write')) kv.writes += requests;
    else if (action.includes('delete')) kv.deletes += requests;
    else if (action.includes('list')) kv.lists += requests;
  }
  const latest = latestGroups(account.kvStorageAdaptiveGroups, 'namespaceId', 'date');
  kv.storageBytes = latest.reduce((t, g) => t + num(g.max && g.max.byteCount), 0);
  return kv;
}

async function queryR2(token, accountId, w) {
  const r2 = emptyR2();
  const account = await cfGraphql(
    token, accountId,
    `query R2Usage($accountTag: String!, $monthStart: Time!, $now: Time!) {
      viewer { accounts(filter: {accountTag: $accountTag}) {
        r2OperationsAdaptiveGroups(limit: 10000, filter: {datetime_geq: $monthStart, datetime_leq: $now}) {
          sum { requests }
          dimensions { actionType actionStatus }
        }
        r2StorageAdaptiveGroups(limit: 10000, filter: {datetime_geq: $monthStart, datetime_leq: $now}, orderBy: [datetime_DESC]) {
          max { payloadSize metadataSize }
          dimensions { datetime bucketName }
        }
      } }
    }`,
    { accountTag: accountId, monthStart: w.monthStartIso, now: w.nowIso },
  );
  for (const g of account.r2OperationsAdaptiveGroups || []) {
    const status = String((g.dimensions && g.dimensions.actionStatus) || 'success').toLowerCase();
    if (status && status !== 'success') continue;
    const requests = num(g.sum && g.sum.requests);
    const action = String((g.dimensions && g.dimensions.actionType) || '').replace(/[^a-z0-9]/gi, '').toLowerCase();
    if (R2_CLASS_A.has(action)) r2.classA += requests;
    else if (R2_CLASS_B.has(action)) r2.classB += requests;
    else if (R2_FREE.has(action)) r2.free = (r2.free || 0) + requests;
    else r2.other = (r2.other || 0) + requests;
  }
  const latest = latestGroups(account.r2StorageAdaptiveGroups, 'bucketName', 'datetime');
  r2.storageBytes = latest.reduce((t, g) => t + num(g.max && g.max.payloadSize) + num(g.max && g.max.metadataSize), 0);
  return r2;
}

async function fetchCloudflareUsage(env) {
  const cfg = await loadUsageConfig(env);
  if (!cfg.account_id || !cfg.api_token) throw new Error('还没配置 Cloudflare 账户');
  const w = usageWindow();
  const core = await queryWorkersPages(cfg.api_token, cfg.account_id, w);
  const usage = {
    workers: core.workers,
    pages: core.pages,
    total: core.workers + core.pages,
    max: USAGE_LIMITS.requestsDaily,
    resources: { d1: emptyD1(), kv: emptyKV(), r2: emptyR2() },
    errors: [],
  };
  const [d1, kv, r2] = await Promise.all([
    queryD1(cfg.api_token, cfg.account_id, w).catch((e) => { usage.errors.push(`D1: ${e.message}`); return emptyD1(); }),
    queryKV(cfg.api_token, cfg.account_id, w).catch((e) => { usage.errors.push(`KV: ${e.message}`); return emptyKV(); }),
    queryR2(cfg.api_token, cfg.account_id, w).catch((e) => { usage.errors.push(`R2: ${e.message}`); return emptyR2(); }),
  ]);
  usage.resources.d1 = d1;
  usage.resources.kv = kv;
  usage.resources.r2 = r2;
  return usage;
}

async function handleGetUsage(env, force) {
  const cfg = await loadUsageConfig(env);
  if (!cfg.api_token) {
    return json({
      configured: false,
      account_id: maskAccountId(cfg.account_id),
      api_token_set: false,
      account_id_set: Boolean(cfg.account_id),
    });
  }
  const now = Math.floor(Date.now() / 1000);
  const cache = await loadUsageCache(env);
  if (!force && cache.data && now - cache.at < USAGE_TTL) {
    return json({ configured: true, account_id: maskAccountId(cfg.account_id), api_token_set: true, updated_at: cache.at, error: null, data: cache.data });
  }
  let data = cache.data || null;
  let error = null;
  let updatedAt = cache.at;
  try {
    data = await fetchCloudflareUsage(env);
    updatedAt = now;
    await saveUsageCache(env, updatedAt, data);
  } catch (e) {
    error = e.message || '拉取失败';
  }
  return json({
    configured: true,
    account_id: maskAccountId(cfg.account_id),
    api_token_set: true,
    updated_at: updatedAt,
    error,
    data,
  });
}

async function handlePutUsage(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return bad('请求体不是合法 JSON');
  }
  const next = await loadUsageConfig(env);
  if (typeof body.account_id === 'string' && body.account_id.trim()) {
    next.account_id = body.account_id.trim().slice(0, 64);
  }
  if (typeof body.api_token === 'string') {
    const t = body.api_token.trim();
    if (t === '') next.api_token = '';
    else if (!t.includes('…')) next.api_token = t.slice(0, 256);
  }
  await saveUsageConfig(env, next);
  // 清掉旧缓存，让下次 GET 重新拉取（避免继续展示上一个账户的数据）
  await saveUsageCache(env, 0, null);
  return json({ ok: true });
}

/* ------------------------------------------------------------ 每日用量汇总 */

/** 后端精简版字节/数字格式化（电报消息用） */
function humanBytes(n) {
  const v = num(n);
  if (v <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(v) / Math.log(1024)));
  return `${(v / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}
const humanNum = (n) => num(n).toLocaleString('en-US');
const usagePct = (used, limit) => (num(limit) > 0 ? `${Math.min(100, (num(used) / num(limit)) * 100).toFixed(1)}%` : '—');

/** 把 usage 数据拼成一条电报消息 */
function formatUsageReport(usage) {
  const d1 = usage.resources.d1;
  const kv = usage.resources.kv;
  const r2 = usage.resources.r2;
  const date = new Date().toISOString().slice(0, 10);
  const lines = [
    `📊 <b>cfmon 每日用量</b> · ${date}`,
    `请求量 ${humanNum(usage.total)} / ${humanNum(usage.max)}（${usagePct(usage.total, usage.max)}）`,
    `  Workers ${humanNum(usage.workers)} · Pages ${humanNum(usage.pages)}`,
    `D1 读 ${humanNum(d1.rowsRead)}/${humanNum(d1.rowsReadLimit)} · 写 ${humanNum(d1.rowsWritten)}/${humanNum(d1.rowsWrittenLimit)} · 存储 ${humanBytes(d1.storageBytes)}/${humanBytes(d1.storageLimitBytes)}`,
    `KV 读 ${humanNum(kv.reads)}/${humanNum(kv.readsLimit)} · 写 ${humanNum(kv.writes)}/${humanNum(kv.writesLimit)} · 存储 ${humanBytes(kv.storageBytes)}/${humanBytes(kv.storageLimitBytes)}`,
    `R2 A ${humanNum(r2.classA)}/${humanNum(r2.classALimit)} · B ${humanNum(r2.classB)}/${humanNum(r2.classBLimit)} · 存储 ${humanBytes(r2.storageBytes)}/${humanBytes(r2.storageLimitBytes)}`,
  ];
  if (usage.errors && usage.errors.length) {
    lines.push(`⚠️ 部分项目拉取失败：${usage.errors.join(' · ')}`);
  }
  return lines.join('\n');
}

/** 每日 0 点（北京时间 = UTC 16:00）发一条用量汇总到 Telegram */
async function runUsageReport(env) {
  const cfg = await loadConfig(env);
  if (!cfg.usage_report_enabled) return { skipped: '已关闭' };
  if (!cfg.tg_token || !cfg.tg_chat) return { skipped: 'telegram 未配置' };
  const ucfg = await loadUsageConfig(env);
  if (!ucfg.account_id || !ucfg.api_token) return { skipped: '用量账户未配置' };

  let usage;
  try {
    usage = await fetchCloudflareUsage(env);
  } catch (e) {
    console.error('usage report fetch failed:', e && e.message ? e.message : e);
    return { error: e.message || '拉取失败' };
  }
  const res = await tgSend(cfg, formatUsageReport(usage));
  return res.ok ? { ok: true } : { error: res.error };
}

const coolingDown = (last, nowTs, minutes) => !last || nowTs - num(last) >= minutes * 60;

/**
 * 判断某个指标是否「持续」超过阈值：取最近 N 个采样点，全部超阈值才算命中。
 * 不额外写库，纯读历史，所以每 2 分钟跑一次也很便宜。
 */
async function sustainedHit(env, serverId, field, threshold, minutes, nowTs, sampleEvery) {
  const need = clamp(Math.ceil((minutes * 60) / sampleEvery), 3, 240);
  const { results } = await env.DB.prepare(
    'SELECT ts, cpu, mem, rx, tx FROM samples WHERE server_id = ? ORDER BY ts DESC LIMIT ?',
  )
    .bind(serverId, need)
    .all();

  const rows = results || [];
  if (rows.length < need) return null; // 采样不够，说明刚上线或数据被清过
  if (nowTs - num(rows[0].ts) > Math.max(180, sampleEvery * 3)) return null; // 最新数据太旧

  const valueOf = (r) => (field === 'net' ? (num(r.rx) + num(r.tx)) / 1048576 : num(r[field]));
  for (const r of rows) {
    if (valueOf(r) < threshold) return null;
  }
  return { value: valueOf(rows[0]), samples: rows.length };
}

/**
 * 通知引擎：由 cron 定时调用。
 * 只读历史 + 必要时写一次 alert_state，没有常驻进程。
 */
async function runAlerts(env, nowTs = Math.floor(Date.now() / 1000)) {
  const cfg = await loadConfig(env);
  if (!cfg.tg_token || !cfg.tg_chat) return { skipped: 'telegram 未配置' };

  const sampleEvery = Math.max(30, num(env.SAMPLE_INTERVAL, 60));
  const offlineAfter = clamp(num(env.OFFLINE_AFTER, 90), 10, 86400);

  const { results } = await env.DB.prepare(
    `SELECT s.id, s.name, s.expires_at, s.renew_cycle, s.auto_renew, s.alert_state, s.cmd_state,
            (SELECT MAX(ts) FROM samples WHERE server_id = s.id) AS last_seen
       FROM servers s`,
  ).all();

  let sent = 0;
  const errors = [];

  for (const row of results || []) {
    const state = parseJson(row.alert_state, {}) || {};
    const name = escapeHtml(row.name || '未命名');
    const lastSeen = num(row.last_seen);
    const online = lastSeen > 0 && nowTs - lastSeen <= offlineAfter;
    // 刚在面板里点过重启/关机，掉线是预期的，别再推一条离线告警
    const cmdState = parseJson(row.cmd_state, {}) || {};
    const selfReboot =
      num(cmdState.power_at) > 0 && nowTs - num(cmdState.power_at) < CMD_QUIET && nowTs >= num(cmdState.power_at);
    let dirty = false;

    const send = async (text) => {
      const res = await tgSend(cfg, text);
      if (res.ok) sent += 1;
      else errors.push(res.error);
      return res.ok;
    };

    /* 离线 */
    if (
      cfg.offline_enabled &&
      !selfReboot &&
      lastSeen > 0 &&
      !online &&
      coolingDown(state.offline, nowTs, cfg.cooldown_minutes)
    ) {
      const mins = Math.round((nowTs - lastSeen) / 60);
      if (await send(`🔴 <b>${name}</b> 离线\n已经 ${mins} 分钟没有上报了。`)) {
        state.offline = nowTs;
        dirty = true;
      }
    }

    /* 持续负载（只在在线时判断，避免拿旧数据误报） */
    if (online) {
      if (cfg.cpu_enabled) {
        const hit = await sustainedHit(env, row.id, 'cpu', cfg.cpu_pct, cfg.cpu_minutes, nowTs, sampleEvery);
        if (hit && coolingDown(state.cpu, nowTs, cfg.cooldown_minutes)) {
          const text = `🔥 <b>${name}</b> CPU 持续偏高\n最近 ${hit.samples} 个采样都在 ${cfg.cpu_pct}% 以上，当前 <b>${hit.value.toFixed(0)}%</b>。`;
          if (await send(text)) {
            state.cpu = nowTs;
            dirty = true;
          }
        }
      }
      if (cfg.mem_enabled) {
        const hit = await sustainedHit(env, row.id, 'mem', cfg.mem_pct, cfg.mem_minutes, nowTs, sampleEvery);
        if (hit && coolingDown(state.mem, nowTs, cfg.cooldown_minutes)) {
          const text = `🧠 <b>${name}</b> 内存持续偏高\n最近 ${hit.samples} 个采样都在 ${cfg.mem_pct}% 以上，当前 <b>${hit.value.toFixed(0)}%</b>。`;
          if (await send(text)) {
            state.mem = nowTs;
            dirty = true;
          }
        }
      }
      if (cfg.net_enabled) {
        const hit = await sustainedHit(env, row.id, 'net', cfg.net_mbps, cfg.net_minutes, nowTs, sampleEvery);
        if (hit && coolingDown(state.net, nowTs, cfg.cooldown_minutes)) {
          const text = `🌐 <b>${name}</b> 网络持续跑满\n最近 ${hit.samples} 个采样上下行合计都超过 ${cfg.net_mbps} MB/s，当前 <b>${hit.value.toFixed(1)} MB/s</b>。`;
          if (await send(text)) {
            state.net = nowTs;
            dirty = true;
          }
        }
      }
    }

    /* 计费 */
    const expiresAt = num(row.expires_at);
    if (expiresAt > 0) {
      let exp = expiresAt;

      // 循环计费：到期自动顺延到未来
      if (num(row.auto_renew) && exp <= nowTs) {
        const cycle = Math.max(1, num(row.renew_cycle, 30));
        const steps = Math.min(240, Math.floor((nowTs - exp) / (cycle * 86400)) + 1);
        exp = exp + steps * cycle * 86400;
        await env.DB.prepare('UPDATE servers SET expires_at = ? WHERE id = ?').bind(exp, row.id).run();
        state.bill = { exp, sent: [] };
        dirty = true;
        await send(`🔄 <b>${name}</b> 已自动续费\n新到期日 ${fmtDate(exp)}（每 ${cycle} 天循环计费）。`);
      }

      const daysLeft = Math.ceil((exp - nowTs) / 86400);
      if (!state.bill || num(state.bill.exp) !== exp) state.bill = { exp, sent: [] };
      if (!Array.isArray(state.bill.sent)) state.bill.sent = [];

      const marks = String(cfg.billing_days || '7,3,1,0')
        .split(',')
        .map((x) => num(x, -1))
        .filter((x) => x >= 0);

      if (marks.includes(daysLeft) && !state.bill.sent.includes(daysLeft)) {
        const when = daysLeft === 0 ? '今天到期' : `${daysLeft} 天后到期`;
        const tail = num(row.auto_renew) ? '已开启循环计费，会自动扣费续期。' : '未开启自动续费，记得手动续费。';
        const text = `💳 <b>${name}</b> ${when}\n到期日 ${fmtDate(exp)}，${tail}`;
        if (await send(text)) {
          state.bill.sent.push(daysLeft);
          dirty = true;
        }
      }
      if (daysLeft < 0 && !state.bill.sent.includes(-1)) {
        const text = `⚠️ <b>${name}</b> 已过期\n到期日 ${fmtDate(exp)}，已经过期 ${-daysLeft} 天。`;
        if (await send(text)) {
          state.bill.sent.push(-1);
          dirty = true;
        }
      }
    }

    if (dirty) {
      await env.DB.prepare('UPDATE servers SET alert_state = ? WHERE id = ?')
        .bind(JSON.stringify(state), row.id)
        .run();
    }
  }

  return { sent, errors };
}

async function handleCreate(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return bad('请求体不是合法 JSON');
  }

  const name = String((body && body.name) || '').trim();
  if (!name) return bad('名称不能为空');
  if (name.length > 64) return bad('名称最长 64 个字符');
  const note = String((body && body.note) || '').trim().slice(0, 200);
  const region = String((body && body.region) || '').trim().slice(0, 16);

  const id = crypto.randomUUID();
  const token = randomToken(24);
  const now = Math.floor(Date.now() / 1000);

  await env.DB.prepare(
    `INSERT INTO servers (id, name, region, note, token_hash, token_hint, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, name, region, note, await sha256Hex(token), token.slice(0, 6), now)
    .run();

  return json({ ok: true, id, name, region, note, token }, 201);
}

async function handlePatch(request, env, id) {
  let body;
  try {
    body = await request.json();
  } catch {
    return bad('请求体不是合法 JSON');
  }

  const sets = [];
  const values = [];

  if (body && typeof body.name === 'string') {
    const name = body.name.trim();
    if (!name) return bad('名称不能为空');
    if (name.length > 64) return bad('名称最长 64 个字符');
    sets.push('name = ?');
    values.push(name);
  }
  if (body && typeof body.note === 'string') {
    sets.push('note = ?');
    values.push(body.note.trim().slice(0, 200));
  }
  if (body && typeof body.region === 'string') {
    sets.push('region = ?');
    values.push(body.region.trim().slice(0, 16));
  }
  if (body && body.sort_order !== undefined) {
    sets.push('sort_order = ?');
    values.push(num(body.sort_order));
  }
  // 计费字段
  if (body && body.expires_at !== undefined) {
    let ts = 0;
    if (typeof body.expires_at === 'number') {
      ts = Math.max(0, Math.floor(body.expires_at));
    } else if (typeof body.expires_at === 'string' && body.expires_at.trim()) {
      const parsed = Date.parse(`${body.expires_at.trim().slice(0, 10)}T00:00:00Z`);
      ts = Number.isFinite(parsed) ? Math.floor(parsed / 1000) : 0;
    }
    sets.push('expires_at = ?');
    values.push(ts);
  }
  if (body && body.renew_cycle !== undefined) {
    sets.push('renew_cycle = ?');
    values.push(clamp(num(body.renew_cycle, 30), 1, 3650));
  }
  if (body && body.auto_renew !== undefined) {
    sets.push('auto_renew = ?');
    values.push(body.auto_renew ? 1 : 0);
  }
  if (body && body.price !== undefined) {
    sets.push('price = ?');
    values.push(Math.max(0, num(body.price, 0)));
  }
  if (!sets.length) return bad('没有可更新的字段');

  values.push(id);
  const result = await env.DB.prepare(`UPDATE servers SET ${sets.join(', ')} WHERE id = ?`)
    .bind(...values)
    .run();

  if (result.meta && result.meta.changes === 0) return bad('服务器不存在', 404);
  return json({ ok: true });
}

async function handleRotate(env, id) {
  const token = randomToken(24);
  const result = await env.DB.prepare('UPDATE servers SET token_hash = ?, token_hint = ? WHERE id = ?')
    .bind(await sha256Hex(token), token.slice(0, 6), id)
    .run();

  if (result.meta && result.meta.changes === 0) return bad('服务器不存在', 404);
  return json({ ok: true, token });
}

/** 批量重排：按传入的 id 顺序写 sort_order（一次 batch，一次往返） */
async function handleReorder(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return bad('请求体不是合法 JSON');
  }
  const ids = Array.isArray(body && body.ids)
    ? body.ids.filter((x) => typeof x === 'string' && x.length >= 8).slice(0, 500)
    : [];
  if (!ids.length) return bad('缺少 ids');

  await env.DB.batch(
    ids.map((id, index) => env.DB.prepare('UPDATE servers SET sort_order = ? WHERE id = ?').bind(index, id)),
  );
  return json({ ok: true, count: ids.length });
}

async function handleDelete(env, id) {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM samples WHERE server_id = ?').bind(id),
    env.DB.prepare('DELETE FROM servers WHERE id = ?').bind(id),
  ]);
  return json({ ok: true });
}

/* ------------------------------------------------------------------ 清理任务 */

async function prune(env) {
  const now = Math.floor(Date.now() / 1000);
  const days = clamp(num(env.RETENTION_DAYS, 1), 1, 365);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM samples WHERE ts < ?').bind(now - days * 86400),
    env.DB.prepare('DELETE FROM login_fail WHERE ts < ?').bind(now - 86400),
  ]);
}

/* -------------------------------------------------------------------- 路由 */

/**
 * 游客模式：默认开启，未登录也能看状态。
 * 想关掉（全部内容都要登录）就在 Cloudflare 后台加一个变量 PUBLIC_VIEW=0。
 */
const publicViewEnabled = (env) => String(env.PUBLIC_VIEW ?? '1') !== '0';

async function route(request, env, url, path, ctx) {
  if (!env.DB) return json({ error: '缺少 D1 绑定 DB，请检查 wrangler.toml' }, 500);
  const method = request.method;

  if (path === '/api/login' && method === 'POST') return handleLogin(request, env, url);
  if (path === '/api/setup' && method === 'POST') return handleSetup(request, env, url);
  if (path === '/api/logout' && method === 'POST') return handleLogout(url);
  if (path === '/api/health') return json({ ok: true });
  // agent 用独立密钥鉴权，不走会话
  if (path === '/api/report' && method === 'POST') return handleReport(request, env, ctx);
  if (path === '/api/ack' && method === 'POST') return handleAck(request, env);

  const authed = await isAuthed(request, env);
  const isPublic = publicViewEnabled(env);

  // 前端靠这个判断该进游客模式还是登录页
  if (path === '/api/me') {
    const secret = await adminSecret(env);
    return json({ ok: true, authed, public: isPublic, needsSetup: !secret });
  }

  const guestAllowed = authed || isPublic;

  if (path === '/api/servers') {
    if (method === 'GET') {
      if (!guestAllowed) return json({ error: '未登录' }, 401);
      return handleList(env, authed);
    }
    if (method === 'POST') {
      if (!authed) return json({ error: '未登录' }, 401);
      return handleCreate(request, env);
    }
    return json({ error: '方法不允许' }, 405);
  }

  if (path === '/api/history' && method === 'GET') {
    if (!guestAllowed) return json({ error: '未登录' }, 401);
    return handleHistory(env, url);
  }

  if (!authed) return json({ error: '未登录' }, 401);

  if (path === '/api/settings') {
    if (method === 'GET') return handleGetSettings(env);
    if (method === 'PUT') return handlePutSettings(request, env);
    return json({ error: '方法不允许' }, 405);
  }
  if (path === '/api/settings/test' && method === 'POST') return handleTestTelegram(env);

  if (path === '/api/usage') {
    if (method === 'GET') return handleGetUsage(env, false);
    if (method === 'PUT') return handlePutUsage(request, env);
    return json({ error: '方法不允许' }, 405);
  }
  if (path === '/api/usage/refresh' && method === 'POST') return handleGetUsage(env, true);

  // 注意要放在 SERVER_PATH 之前，否则会被当成 :id
  if (path === '/api/servers/reorder' && method === 'POST') return handleReorder(request, env);

  const match = SERVER_PATH.exec(path);
  if (match) {
    const id = match[1];
    if (match[2] === '/token' && method === 'POST') return handleRotate(env, id);
    if (match[2] === '/command' && method === 'POST') return handleCommand(request, env, id);
    if (!match[2]) {
      if (method === 'PATCH') return handlePatch(request, env, id);
      if (method === 'DELETE') return handleDelete(env, id);
    }
  }

  return json({ error: '接口不存在' }, 404);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (!path.startsWith('/api/')) {
      // 静态资源（面板前端 / agent 脚本）由 assets 直接返回
      if (env.ASSETS) return env.ASSETS.fetch(request);
      return new Response('Not Found', { status: 404 });
    }

    try {
      // 首次请求自动建表，部署完不用再手动跑 SQL
      if (env.DB) {
        await ensureSchema(env).catch((error) => console.error('ensureSchema failed', error));
      }
      return await route(request, env, url, path, ctx);
    } catch (error) {
      console.error('cfmon api error:', path, error && error.stack ? error.stack : error);
      return json({ error: '服务器内部错误' }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    if (env.DB) {
      await ensureSchema(env).catch((error) => console.error('ensureSchema failed', error));
    }
    const cron = event && event.cron;
    // 每天 03:17 那次只做清理
    if (cron === '17 3 * * *') {
      ctx.waitUntil(prune(env).catch((error) => console.error('prune failed', error)));
      return;
    }
    // 每天北京时间 0 点（UTC 16:00）发用量汇总
    if (cron === '0 16 * * *') {
      ctx.waitUntil(runUsageReport(env).catch((error) => console.error('usage report failed', error)));
      return;
    }
    // 其余（每 2 分钟）跑告警评估
    ctx.waitUntil(runAlerts(env).catch((error) => console.error('alerts failed', error)));
  },
};
