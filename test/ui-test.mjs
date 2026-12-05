/**
 * 前端 DOM 测试：用 jsdom 真实加载 index.html + app.js，
 * 用假的 fetch 喂数据，验证卡片、详情、图表、增删改、登录流程。
 *
 * 运行：node test/ui-test.mjs
 */
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'public/index.html'), 'utf8');
const appJs = readFileSync(join(root, 'public/app.js'), 'utf8');

const dom = new JSDOM(html, {
  url: 'http://panel.test/',
  runScripts: 'outside-only',
  pretendToBeVisual: true,
});
const { window } = dom;
const { document } = window;

const GIB = 1024 ** 3;
const now = Math.floor(Date.now() / 1000);
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, label, timeout = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (fn()) return;
    await tick(10);
  }
  throw new Error(`超时等待：${label}`);
}

/* ------------------------------------------------------------ 假数据 + fetch */

const SERIES = {};
for (const id of ['srv-a', 'srv-b']) {
  SERIES[id] = Array.from({ length: 12 }, (_, i) => [
    now - (11 - i) * 60,
    20 + i,
    40 + i,
    0,
    55 + i,
    1000 + i * 10,
    500 + i * 5,
  ]);
}

const SERVERS = [
  {
    id: 'srv-a',
    name: '香港-01',
    region: '🇺🇸',
    note: '2C2G',
    expires_at: Math.floor(Date.now() / 1000) + 10 * 86400,
    renew_cycle: 30,
    auto_renew: 0,
    price: 1.9,
    hostname: 'hk-01',
    os: 'Debian 12',
    arch: 'x86_64',
    cpu_model: 'AMD EPYC 7B13',
    cpu_cores: 2,
    kernel: '6.1.0-18-amd64',
    agent: '1.0.0',
    online: true,
    last_seen: now,
    created_at: now,
    stats: {
      cpu: 37.5,
      uptime: 987654,
      load: [0.5, 0.4, 0.3],
      mem: { total: 8 * GIB, used: 3 * GIB, pct: 37.5 },
      swap: { total: 2 * GIB, used: 0.5 * GIB, pct: 25 },
      disk: { total: 80 * GIB, used: 30 * GIB, pct: 37.5 },
      net: { rx_rate: 1572864, tx_rate: 307200, rx_total: 1e10, tx_total: 4e9 },
      procs: 142,
      tcp: 57,
    },
  },
  {
    id: 'srv-b',
    name: '东京-02',
    note: '',
    hostname: 'jp-02',
    os: 'Ubuntu 22.04',
    arch: 'aarch64',
    cpu_model: 'Ampere Altra',
    cpu_cores: 4,
    kernel: '5.15.0-101-generic',
    agent: '1.0.0',
    online: false,
    last_seen: now - 3600,
    created_at: now,
    stats: {
      cpu: 12,
      uptime: 3600,
      load: [0, 0, 0],
      mem: { total: 4 * GIB, used: 1 * GIB, pct: 25 },
      swap: { total: 0, used: 0, pct: 0 },
      disk: { total: 40 * GIB, used: 10 * GIB, pct: 25 },
      net: { rx_rate: 0, tx_rate: 0, rx_total: 0, tx_total: 0 },
      procs: 90,
      tcp: 10,
    },
  },
];

let authed = false;
let settingsSaved = null;
const calls = [];
let pendingCmd = null; // 下发过的电源指令，模拟服务端排队状态
let usageCfgSaved = null; // 保存的用量账户配置

window.fetch = async (input, init = {}) => {
  const url = new URL(String(input), 'http://panel.test');
  const method = (init.method || 'GET').toUpperCase();
  calls.push({ method, path: url.pathname, search: url.search });

  const reply = (data, status = 200) => ({
    ok: status < 400,
    status,
    json: async () => data,
  });

  if (url.pathname === '/api/me') return reply({ ok: true, authed, public: true });

  if (url.pathname === '/api/login') {
    const password = JSON.parse(init.body || '{}').password;
    if (password !== 'pw') return reply({ error: '密码错误' }, 401);
    authed = true;
    return reply({ ok: true });
  }

  if (url.pathname === '/api/logout') {
    authed = false;
    return reply({ ok: true });
  }

  // 游客也能读这两个
  if (url.pathname === '/api/servers' && method === 'GET') {
    const servers = SERVERS.map((s) => ({
      ...s,
      cmd: pendingCmd ? { pending: pendingCmd, last: null } : null,
    }));
    return reply({ now, offline_after: 90, servers });
  }
  if (url.pathname === '/api/history') {
    const seconds = Number(new URLSearchParams(url.search).get('seconds'));
    return reply({ now, seconds, bucket: 30, series: SERIES });
  }

  // 写操作必须登录
  if (!authed) return reply({ error: '未登录' }, 401);

  if (url.pathname === '/api/settings' && method === 'GET') {
    return reply({
      tg_token: '', tg_token_set: false, tg_chat: '',
      cpu_enabled: 1, cpu_pct: 85, cpu_minutes: 10,
      mem_enabled: 1, mem_pct: 90, mem_minutes: 10,
      net_enabled: 0, net_mbps: 20, net_minutes: 10,
      offline_enabled: 1, offline_minutes: 5,
      online_enabled: 1, power_enabled: 1,
      cooldown_minutes: 60, billing_days: '7,3,1,0',
    });
  }
  if (url.pathname === '/api/settings' && method === 'PUT') {
    settingsSaved = JSON.parse(init.body || '{}');
    return reply({ ok: true, ...settingsSaved });
  }
  if (url.pathname === '/api/settings/test') return reply({ ok: true });

  if (url.pathname === '/api/usage' && method === 'GET') {
    return reply({
      configured: true, account_id: '575338…c3ab', api_token_set: true, updated_at: now, error: null,
      data: {
        workers: 10434, pages: 100, total: 10534, max: 100000,
        resources: {
          d1: { rowsRead: 108231, rowsReadLimit: 5000000, rowsWritten: 17523, rowsWrittenLimit: 100000, storageBytes: 688128, storageLimitBytes: 5368709120 },
          kv: { reads: 0, readsLimit: 100000, writes: 0, writesLimit: 1000, deletes: 0, deletesLimit: 1000, lists: 0, listsLimit: 1000, storageBytes: 0, storageLimitBytes: 1073741824 },
          r2: { classA: 0, classALimit: 1000000, classB: 0, classBLimit: 10000000, storageBytes: 0, storageLimitBytes: 10737418240 },
        },
        errors: [],
      },
    });
  }
  if (url.pathname === '/api/usage' && method === 'PUT') {
    usageCfgSaved = JSON.parse(init.body || '{}');
    return reply({ ok: true });
  }
  if (url.pathname === '/api/usage/refresh') {
    return reply({
      configured: true, account_id: '575338…c3ab', api_token_set: true, updated_at: now, error: null,
      data: { workers: 10434, pages: 100, total: 10534, max: 100000, resources: { d1: { rowsRead: 108231, rowsReadLimit: 5000000, rowsWritten: 17523, rowsWrittenLimit: 100000, storageBytes: 688128, storageLimitBytes: 5368709120 }, kv: { reads: 0, readsLimit: 100000, writes: 0, writesLimit: 1000, deletes: 0, deletesLimit: 1000, lists: 0, listsLimit: 1000, storageBytes: 0, storageLimitBytes: 1073741824 }, r2: { classA: 0, classALimit: 1000000, classB: 0, classBLimit: 10000000, storageBytes: 0, storageLimitBytes: 10737418240 } }, errors: [] },
    });
  }

  if (url.pathname === '/api/servers' && method === 'POST') {
    return reply({ ok: true, id: 'srv-new', name: '新加坡-03', token: 'tok_abcdef1234567890' }, 201);
  }
  if (url.pathname === '/api/servers/srv-a/token') return reply({ ok: true, token: 'rotated_0987654321fedcba' });
  if (/^\/api\/servers\/[^/]+\/command$/.test(url.pathname) && method === 'POST') {
    const body = JSON.parse(init.body || '{}');
    pendingCmd = { name: body.cmd, at: now };
    return reply({ ok: true, cmd: body.cmd, id: 1794816804 });
  }
  if (url.pathname.startsWith('/api/servers/') && method === 'DELETE') return reply({ ok: true });
  if (url.pathname.startsWith('/api/servers/') && method === 'PATCH') return reply({ ok: true });
  return reply({ error: 'not found' }, 404);
};

window.confirm = () => true;
window.prompt = () => '香港-01-改名';

/* ------------------------------------------------------------------- 开始执行 */

const login = document.getElementById('login');
const app = document.getElementById('app');
const grid = document.getElementById('grid');

const submitLogin = async (password) => {
  document.getElementById('login-password').value = password;
  document.getElementById('login-form').dispatchEvent(
    new window.Event('submit', { bubbles: true, cancelable: true }),
  );
};

const click = (node) => node.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

console.log('cfmon 前端测试');

window.eval(appJs);

/* 1. 未登录 → 游客模式，直接能看到状态 */
await waitFor(() => grid.querySelectorAll('.card').length === 2, '游客模式渲染卡片');
assert.ok(!app.classList.contains('hidden'), '面板应可见');
assert.ok(login.classList.contains('hidden'), '不该弹登录框');
assert.ok(document.body.classList.contains('guest'), 'body 应带 guest 类');
assert.equal(document.getElementById('stat-online').textContent, '1 / 2');
assert.equal(grid.querySelector('.card').draggable, false, '游客的卡片不该可拖');
console.log('  \u2713 游客模式直接显示 2 台服务器状态');

/* 2. 游客的写操作按钮被隐藏（靠 body.guest + CSS） */
{
  assert.ok(document.getElementById('btn-add').classList.contains('admin-only'));
  assert.ok(document.getElementById('btn-logout').classList.contains('admin-only'));
  assert.ok(document.getElementById('btn-login').classList.contains('guest-only'));
  console.log('  \u2713 添加/退出按钮归为 admin-only，登录按钮归为 guest-only');
}

/* 3. 点登录 → 弹登录框，可返回游客浏览 */
{
  click(document.getElementById('btn-login'));
  await waitFor(() => !login.classList.contains('hidden'), '登录框出现');
  assert.ok(!document.getElementById('login-back').classList.contains('hidden'), '应提供返回按钮');
  console.log('  \u2713 游客可点「登录」唤出登录框');
}

/* 4. 密码错误提示 */
await submitLogin('wrong');
await waitFor(() => document.getElementById('login-err').textContent.includes('密码错误'), '错误提示');
console.log('  \u2713 密码错误时显示提示');

/* 5. 登录成功后进入管理模式 */
await submitLogin('pw');
await waitFor(() => !document.body.classList.contains('guest'), '切到管理模式');
assert.ok(login.classList.contains('hidden'));
assert.ok(!app.classList.contains('hidden'));
console.log('  \u2713 登录成功，退出游客模式');

/* 4. 卡片内容（Komari 风格的逐行布局） */
{
  const card = grid.querySelector('.card[data-id="srv-a"]');
  assert.ok(card.textContent.includes('香港-01'));
  assert.ok(card.textContent.includes('🇺🇸'), '缺少地区标记');
  assert.ok(card.textContent.includes('2C2G'), '缺少备注');
  assert.ok(card.textContent.includes('37.5%'), `CPU 文本异常：${card.textContent}`);
  assert.ok(card.textContent.includes('1.5 MB/s'), '缺少下行速率');
  assert.ok(card.textContent.includes('300 KB/s'), '缺少上行速率');
  assert.ok(card.textContent.includes('Debian 12'), '缺少系统信息');
  assert.ok(card.textContent.includes('11 天 10 时'), `运行时长异常：${card.textContent}`);
  assert.ok(card.textContent.includes('3.0 GB / 8.0 GB'), `内存明细异常：${card.textContent}`);
  assert.equal(card.querySelector('[data-f="mem.bar"]').style.width, '37.5%');
  assert.ok(card.querySelector('[data-f="mem.bar"]').className.includes('lv-ok'));
  assert.equal(card.querySelector('[data-f="pill"]').textContent, '在线');
  assert.equal(card.draggable, true, '登录后卡片应可拖动排序');
  assert.ok(!card.classList.contains('offline'));
  console.log('  \u2713 卡片：地区/名称/在线徽章/OS/CPU/内存条/流量/运行时间');
}

/* 5. 离线卡片 */
{
  const card = grid.querySelector('.card[data-id="srv-b"]');
  assert.ok(card.classList.contains('offline'), '离线卡片应带 offline 类');
  assert.ok(card.textContent.includes('离线'), '缺少离线标记');
  assert.equal(card.querySelector('[data-f="pill"]').textContent, '离线');
  assert.ok(card.textContent.includes('1 小时前'), `相对时间异常：${card.textContent}`);
  console.log('  \u2713 离线服务器置灰并显示最后上报时间');
}

/* 6. 顶部统计条 */
{
  assert.equal(document.getElementById('stat-online').textContent, '1 / 2');
  assert.ok(document.getElementById('stat-net').textContent.includes('1.5 MB/s'));
  assert.ok(document.getElementById('stat-traffic').textContent.includes('GB'));
  assert.ok(document.getElementById('count-line').textContent.includes('共 2 个服务器'));
  console.log('  \u2713 统计条：在线数 / 网络速率 / 流量 / 计数行');
}

/* 7. 打开详情 */
{
  click(grid.querySelector('.card[data-id="srv-a"]'));
  await waitFor(() => !document.getElementById('detail').classList.contains('hidden'), '详情打开');
  const body = document.getElementById('detail-body');
  assert.equal(body.querySelectorAll('.chart').length, 4, '应有 4 张图表');
  assert.ok(body.textContent.includes('AMD EPYC'), '缺少 CPU 型号');
  assert.ok(body.textContent.includes('6.1.0-18-amd64'), '缺少内核');
  assert.ok(body.textContent.includes('142 / 57'), '缺少进程/连接数');
  assert.ok(body.querySelectorAll('.chart svg path').length >= 4, '图表没有折线');
  assert.ok(body.textContent.includes('峰值 100.0%'));

  // 计费区块（管理员可见）
  assert.ok(body.querySelector('.bill'), '缺少计费区块');
  assert.ok(body.querySelector('[data-bill="expires_at"]'), '缺少到期日输入');
  assert.ok(body.querySelector('[data-bill="auto_renew"]'), '缺少循环计费开关');
  console.log('  \u2713 详情弹层：信息、4 张图表、计费区块都正常');
}

/* 7c. 电源按钮：重启 / 关机 */
{
  const body = () => document.getElementById('detail-body');
  assert.ok(body().querySelector('[data-act="cmd-reboot"]'), '缺少重启按钮');
  assert.ok(body().querySelector('[data-act="cmd-poweroff"]'), '缺少关机按钮');
  assert.ok(body().querySelector('.detail-foot').classList.contains('admin-only'), '电源按钮应仅管理员可见');

  click(body().querySelector('[data-act="cmd-reboot"]'));
  await waitFor(() => pendingCmd && pendingCmd.name === 'reboot', '发出重启指令');
  await waitFor(() => document.getElementById('toast').textContent.includes('重启'), '提示已下发');
  await waitFor(() => body().textContent.includes('指令已排队'), '显示排队状态');

  click(body().querySelector('[data-act="cmd-poweroff"]'));
  await waitFor(() => pendingCmd && pendingCmd.name === 'poweroff', '发出关机指令');

  pendingCmd = null;
  console.log('  \u2713 详情页可下发重启 / 关机，并显示排队中');
}

/* 7d. 免费额度统计弹层 */
{
  const btn = document.getElementById('btn-usage');
  assert.ok(btn.classList.contains('admin-only'), '用量按钮应仅管理员可见');
  click(btn);
  await waitFor(() => !document.getElementById('usage-modal').classList.contains('hidden'), '用量弹层打开');
  await waitFor(() => document.getElementById('usage-body').textContent.includes('请求量'), '用量数据渲染');
  const body = document.getElementById('usage-body').textContent;
  assert.ok(body.includes('Workers'), '缺少 Workers 数字');
  assert.ok(body.includes('10,534'), `总请求数异常：${body.slice(0, 200)}`);
  assert.ok(body.includes('D1'), '缺少 D1 分组');
  assert.ok(body.includes('R2'), '缺少 R2 分组');
  assert.ok(body.includes('575338…c3ab'), '账号 id 应打码显示');

  // 刷新按钮会走 /api/usage/refresh
  click(document.getElementById('btn-usage-refresh'));
  await waitFor(() => calls.some((c) => c.path === '/api/usage/refresh'), '发出刷新请求');
  click(document.querySelector('#usage-modal [data-close]'));
  assert.ok(document.getElementById('usage-modal').classList.contains('hidden'));
  console.log('  \u2713 免费额度弹层可打开、渲染、刷新');
}

/* 7b. 通知设置弹层：回填 + 保存 */
{
  click(document.getElementById('btn-settings'));
  await waitFor(() => !document.getElementById('settings-modal').classList.contains('hidden'), '设置弹层打开');
  await waitFor(() => document.getElementById('set-cpu-pct').value === '85', '设置已回填');

  document.getElementById('set-cpu-pct').value = '70';
  document.getElementById('set-tg-chat').value = '123456';
  click(document.getElementById('btn-set-save'));
  await waitFor(() => settingsSaved && settingsSaved.cpu_pct === 70, '设置已提交');
  assert.equal(settingsSaved.tg_chat, '123456');
  assert.equal(settingsSaved.billing_days, '7,3,1,0');
  assert.equal(settingsSaved.power_enabled, true, '电源控制开关应被提交');

  click(document.querySelector('#settings-modal [data-close]'));
  assert.ok(document.getElementById('settings-modal').classList.contains('hidden'));
  console.log('  \u2713 通知设置可打开、回填、保存');
}

/* 8. 切换区间会强制刷新历史 */
{
  const before = calls.filter((c) => c.path === '/api/history').length;
  click(document.querySelector('#detail-body [data-range="86400"]'));
  await waitFor(
    () => calls.some((c) => c.path === '/api/history' && c.search.includes('seconds=86400')),
    '切换区间触发请求',
  );
  await waitFor(() => document.querySelector('#detail-body [data-range="86400"]').classList.contains('on'), '区间按钮选中');
  assert.equal(calls.filter((c) => c.path === '/api/history').length, before + 1);
  console.log('  \u2713 切换时间区间会立即拉取对应历史');
}

/* 9. 添加服务器并显示安装命令 */
{
  document.getElementById('btn-add').click();
  await waitFor(() => !document.getElementById('add-modal').classList.contains('hidden'), '添加弹窗');
  document.getElementById('add-name').value = '新加坡-03';
  document.getElementById('add-note').value = '1C1G';
  document.getElementById('add-submit').click();
  await waitFor(() => !document.getElementById('add-result').classList.contains('hidden'), '显示安装命令');
  const text = document.getElementById('add-result').textContent;
  assert.ok(text.includes('curl -fsSL http://panel.test/agent/install.sh'), text);
  assert.ok(text.includes('--token tok_abcdef1234567890'), text);
  assert.ok(text.includes('--interval 30'));
  assert.ok(document.getElementById('add-form').classList.contains('hidden'), '创建后应隐藏表单');
  console.log('  \u2713 新建服务器后给出可直接粘贴的安装命令');
}

/* 10. Esc 关闭弹层 */
{
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
  await tick(20);
  assert.ok(document.getElementById('detail').classList.contains('hidden'));
  assert.ok(document.getElementById('add-modal').classList.contains('hidden'));
  console.log('  \u2713 Esc 关闭弹层');
}

/* 11. 删除服务器 */
{
  click(grid.querySelector('.card[data-id="srv-a"]'));
  await waitFor(() => !document.getElementById('detail').classList.contains('hidden'), '重新打开详情');
  click(document.querySelector('#detail-body [data-act="delete"]'));
  await waitFor(() => calls.some((c) => c.method === 'DELETE'), '发出删除请求');
  await waitFor(() => document.getElementById('detail').classList.contains('hidden'), '删除后关闭详情');
  console.log('  \u2713 删除服务器：确认后发出 DELETE 并关闭弹层');
}

/* 12. 轮询节流：5 秒内不会重复拉历史 */
{
  const histBefore = calls.filter((c) => c.path === '/api/history').length;
  const listBefore = calls.filter((c) => c.path === '/api/servers' && c.method === 'GET').length;
  await tick(120);
  assert.equal(calls.filter((c) => c.path === '/api/history').length, histBefore, '历史不该被重复拉取');
  assert.ok(calls.filter((c) => c.path === '/api/servers' && c.method === 'GET').length >= listBefore);
  console.log('  \u2713 状态轮询与历史拉取分离（历史 60s 才拉一次）');
}

/* 13. 退出登录 → 回到游客模式 */
{
  document.getElementById('btn-logout').click();
  await waitFor(() => document.body.classList.contains('guest'), '退出后回到游客模式');
  await waitFor(() => !login.classList.contains('hidden'), '登录框出现');
  assert.ok(!app.classList.contains('hidden'), '面板应仍然可见');
  console.log('  \u2713 退出登录后回到游客模式，面板仍可浏览');
}

/* 14. PUBLIC_VIEW=0：默认仍是状态视图 + 「需要登录」，不自动弹登录框 */
{
  const dom2 = new JSDOM(html, {
    url: 'http://panel.test/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const w2 = dom2.window;
  w2.fetch = async (input) => {
    const url = new URL(String(input), 'http://panel.test');
    const reply = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });
    if (url.pathname === '/api/me') return reply({ ok: true, authed: false, public: false });
    return reply({ error: '未登录' }, 401);
  };
  w2.eval(appJs);
  const d2 = w2.document;

  await waitFor(() => !d2.getElementById('need-login').classList.contains('hidden'), '显示「需要登录」');
  assert.ok(d2.getElementById('login').classList.contains('hidden'), '不该自动弹出登录框');
  assert.ok(!d2.getElementById('app').classList.contains('hidden'), '面板本身应可见');
  assert.ok(d2.body.classList.contains('guest'), '仍然是游客身份');
  w2.close();
  console.log('  \u2713 关闭游客模式时默认显示「需要登录」，不自动弹登录框');
}

/* 15. 首次部署：显示初始化密码界面 */
{
  const dom3 = new JSDOM(html, {
    url: 'http://panel.test/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const w3 = dom3.window;
  let setupCalled = null;
  w3.fetch = async (input, init = {}) => {
    const url = new URL(String(input), 'http://panel.test');
    const reply = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });
    if (url.pathname === '/api/me') return reply({ ok: true, authed: false, public: true, needsSetup: true });
    if (url.pathname === '/api/setup') {
      setupCalled = JSON.parse(init.body || '{}');
      return reply({ ok: true });
    }
    if (url.pathname === '/api/servers') return reply({ now, offline_after: 90, servers: [] });
    if (url.pathname === '/api/history') return reply({ now, seconds: 3600, bucket: 30, series: {} });
    return reply({ ok: true });
  };
  w3.eval(appJs);
  const d3 = w3.document;

  await waitFor(() => !d3.getElementById('setup').classList.contains('hidden'), '显示初始化界面');
  assert.ok(d3.getElementById('app').classList.contains('hidden'), '初始化时不该显示面板');

  d3.getElementById('setup-password').value = 'newpass123';
  d3.getElementById('setup-password2').value = 'newpass123';
  d3.getElementById('setup-form').dispatchEvent(new w3.Event('submit', { bubbles: true, cancelable: true }));
  await waitFor(() => setupCalled && setupCalled.password === 'newpass123', '提交初始化');
  w3.close();
  console.log('  \u2713 首次部署显示初始化密码界面，提交后进入面板');
}

window.close();
console.log('\n全部通过 \u2705');
