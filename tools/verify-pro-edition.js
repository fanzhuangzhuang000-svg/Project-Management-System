'use strict';
/**
 * 专业版（网络版）集成验证
 *
 * 在本机临时数据库验证断线回滚、计划、附件和备份。
 * 默认使用本地 S3 模拟服务。CI 通过 PMS_TEST_MINIO_PORT 指向一次性 MinIO 容器。
 * 测试只连接回环地址，不加载生产对象存储的认证配置。
 *
 * 用法：设置指向本机测试实例的 PG_TEST_URL 后执行 node tools/verify-pro-edition.js。
 * 需要 CREATEDB 权限。只会清理本进程创建的随机库，绝不删除连接串中的原库。
 */
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawn, spawnSync } = require('node:child_process');
const { Client } = require('pg');
const { randomBytes } = require('node:crypto');
const net = require('node:net');
const ROOT = path.join(__dirname, '..');

function freePort () {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const results = [];
const check = (n, ok, x = '') => {
  results.push({ n, ok });
  console.log(`${ok ? '  ✓' : '  ✗'} ${n}${x ? '  — ' + x : ''}`);
};

async function verifyDisconnect (url) {
  // 只终止本用例创建的那个连接。事务写入不能落到重连后的自动提交连接上。
  const observer = new Client({ connectionString: url });
  await observer.connect();
  const db = require('../adapter-pg').open({ url });
  try {
    db.exec('CREATE TABLE transaction_probe (value INTEGER)');
    db.exec('BEGIN');
    db.prepare('INSERT INTO transaction_probe (value) VALUES (?)').run(1);
    const { pid } = db.prepare('SELECT pg_backend_pid() AS pid').get();
    const killed = await observer.query(
      'SELECT pg_terminate_backend(pid, 5000) AS ok FROM pg_stat_activity WHERE pid = $1 AND datname = current_database()', [pid]);
    check('只断开当前测试库的事务连接', killed.rows[0]?.ok === true);
    let error = '';
    try { db.prepare('INSERT INTO transaction_probe (value) VALUES (?)').run(2); } catch (e) { error = e.message; }
    check('断线后拒绝继续写入', !!error, error);
    let prevented = false;
    try { db.exec('COMMIT'); } catch { prevented = true; }
    check('断线后不能在新连接上假提交', prevented);
    db.exec('ROLLBACK');
    check('两次写入均未提交，后续独立操作可以重连', db.prepare('SELECT COUNT(*) AS n FROM transaction_probe').get().n === 0);
    db.exec('BEGIN');
    db.prepare('INSERT INTO transaction_probe (value) VALUES (?)').run(3);
    db.exec('COMMIT');
    check('新事务正常提交且只写入一次', db.prepare('SELECT SUM(value) AS total FROM transaction_probe').get().total === 3);
    db.exec('DROP TABLE transaction_probe');
  } finally {
    db.close();
    await observer.end();
  }
}

let app, s3, admin, remoteCache, createdDb;
async function stopChild (child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const stopped = new Promise(resolve => child.once('exit', resolve));
  if (child.kill()) await stopped;
}

async function cleanup () {
  for (const child of [app, s3]) await stopChild(child);
  try {
    if (createdDb) await admin.query(`DROP DATABASE "${createdDb}" WITH (FORCE)`);
  } finally {
    if (admin) await admin.end();
    if (remoteCache) fs.rmSync(remoteCache, { recursive: true, force: true, maxRetries: 3 });
  }
}

(async () => {
  if (!process.env.PG_TEST_URL) {
    console.log('SKIP: 需要 PG_TEST_URL 指向独立的本机 PostgreSQL 测试实例');
    return;
  }
  const url = new URL(process.env.PG_TEST_URL);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.search) {
    throw new Error('PG_TEST_URL 仅允许本机测试实例，不接受连接参数');
  }
  const testDb = 'pms_test_' + randomBytes(10).toString('hex');
  admin = new Client({ connectionString: url.href });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${testDb}"`);
  createdDb = testDb;
  url.pathname = '/' + testDb;
  const PG_URL = url.href;
  await verifyDisconnect(PG_URL);

  const realStore = !!process.env.PMS_TEST_MINIO_PORT;
  const S3_PORT = realStore ? Number(process.env.PMS_TEST_MINIO_PORT) : await freePort();
  if (!Number.isInteger(S3_PORT) || S3_PORT < 1 || S3_PORT > 65535) throw new Error('MinIO 测试端口无效');
  const bucket = 'pms-test-' + randomBytes(8).toString('hex');
  if (!realStore) {
    s3 = spawn(process.execPath, [path.join(__dirname, 'minio-mock-server.js'), String(S3_PORT)],
      { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
    await new Promise((resolve, reject) => {
      s3.once('error', reject);
      s3.once('exit', () => reject(new Error('模拟 S3 服务启动失败')));
      s3.stdout.once('data', resolve);
    });
  }
  console.log('对象存储：' + (realStore ? '临时 MinIO 服务' : '本地 S3 模拟服务'));
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;

  // ── 3. 用 compose 里那套环境变量启动应用 ──
  //    这些变量名必须和 docker-compose.yml 里 app 服务的一一对应
  remoteCache = fs.mkdtempSync(path.join(os.tmpdir(), 'elv-pro-cache-'));
  app = spawn(process.execPath,
    ['--no-warnings', path.join(ROOT, 'server.js'), '--port', String(PORT)],
    {
      cwd: ROOT,
      stdio: ['ignore', 'ignore', 'inherit'],
      windowsHide: true,
      env: {
        ...process.env,
        PMS_HOST: '127.0.0.1',
        PMS_PORT: String(PORT),
        DB_URL: PG_URL,                       // ← compose: DB_URL
        STORAGE_DRIVER: 'minio',              // ← compose: STORAGE_DRIVER
        MINIO_ENDPOINT: '127.0.0.1',          // ← 容器里是服务名 minio
        MINIO_PORT: String(S3_PORT),          // ← 容器里是 9000
        MINIO_USE_SSL: 'false',
        MINIO_ACCESS_KEY: 'elvpms',
        MINIO_SECRET_KEY: 'pro-test-secret',
        MINIO_BUCKET: bucket,
        PMS_COMPANY_NAME: '专业版验证公司',    // ← compose: COMPANY_NAME
        PMS_ADMIN_PASSWORD: '',               // ← compose: ADMIN_PASSWORD
        PMS_DATA_DIR: path.join(remoteCache, 'data'),
      },
    });

  let up = false;
  for (let i = 0; i < 80; i++) {
    await sleep(500);
    try { if ((await fetch(BASE + '/api/health')).ok) { up = true; break } } catch { /* 等 */ }
  }
  check('应用启动（PG + MinIO 模式）', up);
  if (!up) throw new Error('应用未就绪');

  // ── 4. 确认它真的走的是 PG + MinIO，而不是悄悄退回单机 ──
  const h = await fetch(BASE + '/api/health').then(r => r.json());
  check('★ 公司名从 .env 生效了', h.settings && h.settings.company_name === '专业版验证公司',
    h.settings && h.settings.company_name);

  // ── 5. 登录（首次启动应已建好管理员）──
  let tk = '';
  for (const pw of ['admin123', '']) {
    const r = await fetch(BASE + '/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: pw }),
    });
    if (r.ok) { tk = ((r.headers.get('set-cookie') || '').match(/pms_session=([a-f0-9]+)/) || [])[1] || ''; break }
  }
  check('★ 首次启动自动建好管理员并能登录', !!tk);
  if (!tk) throw new Error('登录失败');
  const H = { Cookie: 'pms_session=' + tk, 'Content-Type': 'application/json' };

  // dbstatus 需要系统权限，必须带 cookie（不带的会返回 needLogin）
  const dbStatus = await fetch(BASE + '/api/dbstatus', { headers: H }).then(r => r.json()).catch(() => ({}));
  check('★ 数据库是 PG（不是 SQLite）', !!dbStatus && !!dbStatus.counts,
    dbStatus && dbStatus.error ? dbStatus.error : Object.keys(dbStatus).slice(0, 3).join(', '));
  check('★ 数据库版本已推进到最新（迁移在 PG 上跑过）',
    !!dbStatus && dbStatus.dbVersion === dbStatus.dbVersionLatest && dbStatus.dbVersion > 0,
    dbStatus && dbStatus.dbVersion !== undefined
      ? `v${dbStatus.dbVersion}/v${dbStatus.dbVersionLatest}`
      : '（无版本字段）');

  // ── 6. 附件走 MinIO（这是专业版和单机版最大的差别）──
  const pdf = fs.readFileSync(path.join(__dirname, 'fixtures', 'invoice.pdf'));
  const fd = new FormData();
  fd.append('file', new Blob([pdf], { type: 'application/pdf' }), 'PRO-专业版附件.pdf');
  const upRes = await fetch(BASE + '/api/upload', { method: 'POST', headers: { Cookie: H.Cookie }, body: fd }).then(r => r.json());
  check('★ 附件上传成功', !!upRes.attachment && !!upRes.attachment.id, 'id=' + (upRes.attachment && upRes.attachment.id));

  if (upRes.attachment) {
    const dl = await fetch(BASE + '/api/file/' + upRes.attachment.id, { headers: { Cookie: H.Cookie } });
    check('★ 附件从 MinIO 取回成功', dl.status === 200, 'HTTP ' + dl.status);
    check('★ 内容一字不差', Buffer.from(await dl.arrayBuffer()).equals(pdf));
    if (realStore) {
      const store = new (require('minio').Client)({
        endPoint: '127.0.0.1', port: S3_PORT, useSSL: false,
        accessKey: 'elvpms', secretKey: 'pro-test-secret',
      });
      const objects = [];
      for await (const object of store.listObjectsV2(bucket, '', true)) objects.push(object);
      check('独立 MinIO 客户端确认附件已持久化', objects.some(o => o.size === pdf.length));
    }
  }

  // ── 7. 业务功能可用（PG 上跑真实业务）──
  const proj = await fetch(BASE + '/api/save/projects', {
    method: 'POST', headers: H,
    body: JSON.stringify({ name: 'PRO-专业版验证项目', code: 'PRO-001', status: '进行中' }),
  }).then(r => r.json());
  check('建项目（PG 写入）', !!proj.id, 'id=' + proj.id);

  const cont = await fetch(BASE + '/api/save/contracts', {
    method: 'POST', headers: H,
    body: JSON.stringify({ name: 'PRO-专业版验证合同', direction: 'in', amount: 1234567.89, tax_rate: 13, payment_terms: '预付款30%，验收款70%', project_id: proj.id, status: '执行中' }),
  }).then(r => r.json());
  check('建合同（PG 写入）', !!cont.id, 'id=' + cont.id);

  const dash = await fetch(BASE + '/api/dashboard', { headers: H }).then(r => r.json());
  check('★ 统计聚合在 PG 上正常', dash.totals && Number(dash.totals.contract_count) >= 1,
    '合同数 ' + (dash.totals && dash.totals.contract_count));
  check('★ 金额没被 PG 的 NUMERIC 变成字符串',
    typeof dash.totals.contract_in !== 'string',
    'contract_in=' + dash.totals.contract_in + ' (' + typeof dash.totals.contract_in + ')');

  const post = (route, body) => fetch(BASE + '/api/' + route, {
    method: 'POST', headers: H, body: JSON.stringify(body),
  }).then(r => r.json());
  const change = await post('save/contract_changes', {
    contract_id: cont.id, title: '确认增补', amount_delta: 11300, status: '已确认', change_date: '2026-11-16',
  });
  check('新增合同变更', !!change.id, change.error);
  const gen = options => post('contract/' + cont.id + '/plan', options);
  const draft = await gen({ preview: true });
  check('含税变更计入计划基数', draft.contract?.amount === 1245867.89, draft.error);
  const simultaneous = await Promise.all([gen({ revision: draft.revision }), gen({ revision: draft.revision })]);
  check('两个同版本请求只能创建一套计划', simultaneous.filter(r => r.ok).length === 1);
  const force = await gen({ force: true, revision: (await gen({ preview: true })).revision });
  const items = await fetch(BASE + '/api/list/schedules?contract_id=' + cont.id, { headers: H }).then(r => r.json());
  check('PG 覆盖后金额和节点数准确', force.ok && items.total === 2 &&
    Math.round(items.rows.reduce((sum, r) => sum + r.amount, 0) * 100) === 124586789, force.error);
  const detail = await fetch(BASE + '/api/project/' + proj.id, { headers: H }).then(r => r.json());
  check('PG 详情和计划使用相同变更金额', detail.stats?.contract_in === 1245867.89 &&
    detail.stats?.gross_profit === Math.round(1245867.89 / 1.13 * 100) / 100, detail.error);

  // ── 8. 备份 ──
  const bk = await fetch(BASE + '/api/backup', { method: 'POST', headers: H, body: '{}' }).then(r => r.json()).catch(() => ({}));
  check('PG 模式下能备份', !!bk.file && !!bk.path && fs.existsSync(bk.path) && path.basename(bk.path) === bk.file, bk.file || bk.error || '未返回文件名');

  if (bk.path && fs.existsSync(bk.path)) {
    const bytes = fs.readFileSync(bk.path);
    const usable = bk.degraded
      ? bk.format === 'pg-json' && JSON.parse(bytes).tables.projects.some(p => p.id === proj.id)
      : bk.format === 'pg_dump-Fc' && bytes.subarray(0, 5).toString() === 'PGDMP';
    check('备份包含实际数据且格式标识正确', usable, bk.format);
    if (process.env.PMS_REQUIRE_PG_DUMP === '1') check('集成环境必须运行完整备份和还原', bk.format === 'pg_dump-Fc');
  }

  // 从另一连接核实写入。只在本次创建的临时库中验证完整还原。
  const probe = new Client({ connectionString: PG_URL });
  await probe.connect();
  try {
    const readName = async () => (await probe.query('SELECT name FROM projects WHERE id=$1', [proj.id])).rows[0]?.name;
    const name = await readName();
    check('独立 PostgreSQL 连接读到了新增项目', name === 'PRO-专业版验证项目');
    if (bk.format === 'pg_dump-Fc' && bk.file && name) {
      await stopChild(app);
      const saved = await probe.query('UPDATE projects SET name=$1 WHERE id=$2', ['备份之后的修改', proj.id]);
      check('还原前的测试数据已改变', saved.rowCount === 1 && await readName() !== name);
      const restored = spawnSync(process.execPath, ['tools/restore-backup.js', bk.file], {
        cwd: ROOT, timeout: 120000, windowsHide: true, encoding: 'utf8',
        env: { ...process.env, DB_URL: PG_URL, PMS_DATA_DIR: path.join(remoteCache, 'data') },
      });
      check('pg_restore 还原原始项目', restored.status === 0 && await readName() === name,
        restored.status === 0 ? '' : String(restored.stderr || restored.error).replaceAll(PG_URL, '[测试库]').slice(-500));
      check('还原工具保留了还原前的完整副本', fs.readdirSync(path.join(remoteCache, 'backup')).some(f => f.includes('_before-restore')));
    }
  } finally {
    await probe.end();
  }

  const pass = results.filter(r => r.ok).length;
  console.log('\n' + '='.repeat(58));
  console.log(`  专业版集成验证：${pass} / ${results.length} 项通过`);
  if (pass !== results.length) console.log('  失败：\n' + results.filter(r => !r.ok).map(r => '   - ' + r.n).join('\n'));
  console.log('  ' + '-'.repeat(56));
  console.log('  已验证 PostgreSQL + ' + (realStore ? 'MinIO 服务' : '本地 S3 模拟服务') + '，不含应用镜像部署。');
  console.log('='.repeat(58));
  process.exitCode = pass === results.length ? 0 : 1;
})().finally(cleanup).catch(e => {
  console.error('\n  ✗ 验证失败：' + e.message);
  process.exitCode = 1;
});
