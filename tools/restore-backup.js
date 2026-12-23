'use strict';
/**
 * 从备份还原： node tools/restore-backup.js [备份文件名]
 *
 * 不传文件名就用最新的普通备份。还原前副本须显式指定。
 *
 * ── 为什么单独做成命令行工具，不做界面按钮 ──
 * 还原要覆盖正在被服务的那个数据库文件。服务在跑的时候还原，等于
 * 让同一份数据同时被两个进程写 —— SQLite 下会锁死，PG 下会写坏。
 * 唯一安全的做法是：**先停服务，再还原，再起服务**。
 * 这个顺序没法在「服务正在运行」的过程中完成，所以只能做成命令行工具，
 * 由部署脚本（systemd / 部署说明）来串。
 *
 * ── 各种备份格式怎么还原 ──
 *   .db   SQLite VACUUM INTO 原生副本 → 直接拷回 data 目录
 *   .fc/.db (pg_dump -Fc)              → pg_restore --clean --if-exists
 *   .json 逐表 JSON（无结构兜底）      → 需要手工导入，本工具只做校验和统计
 *   .tar.gz PGlite 数据目录快照        → 解压回 PGlite 数据目录
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

process.env.PMS_NO_AUTO_BACKUP = '1';   // 还原脚本自己会先给现有数据做保险

const dbf = require('../db.js');
const bk = require('../backup.js');

const arg = process.argv.find(a => !a.startsWith('-') && a !== process.argv[0] && a !== process.argv[1]);
const force = process.argv.includes('--force');
const list = bk.listBackups();

function die (msg, code = 1) {
  console.error('\n  ✗ ' + msg + '\n');
  process.exit(code);
}

/**
 * 有没有**别的进程**正占着这个库？
 *
 * ⚠️ 这不是"多此一举的客气提醒"，是真的踩过：
 *    原来这里只打印一句「系统请先停止服务」，然后直接把文件删掉、拷过去。
 *    实测（服务刚被 kill、句柄还没释放时立刻还原）：
 *      · pms.db 删掉又拷了回去 —— 看起来成功了，还打印了 ✓
 *      · 但 pms.db-wal 删不掉（还被占着），那份 WAL 里装的是**还原前**的新数据
 *      · 服务一起来就把 WAL 回放进去 —— 用户看到"还原成功"，数据却回到还原前
 *    更糟的是：服务在跑时替换库文件，等于两个进程同时写一份数据。
 *
 * 检查应用实例和 SQLite 写锁。不能为探测占用而先改名原文件，
 * 否则探测程序意外退出时，原路径可能已经不存在。
 * 子进程独立探测 HTTP 和写锁，探测超时不能直接判为可替换。
 */
function dbBusyState (file) {
  if (!fs.existsSync(file)) return 'free';       // 还没有库，第一次还原，无需判断
  const probe = `
    const fs = require('node:fs');
    const crypto = require('node:crypto');
    const { DatabaseSync } = require('node:sqlite');
    const file = process.argv[1];
    const hash = s => crypto.createHash('sha1')
      .update(require('node:path').resolve(String(s || '')).replace(/\\\\/g, '/').toLowerCase())
      .digest('hex').slice(0, 12);
    const wantId = hash(file);
    process.stdout.write('');   // 占位，避免 stdout 为空时被当成失败
    (async () => {
      const ports = [process.env.PMS_PORT, 8787, 8899, 8790].filter(Boolean);
      for (const p of ports) {
        try {
          const ctl = AbortSignal.timeout ? AbortSignal.timeout(600) : undefined;
          const r = await fetch('http://127.0.0.1:' + p + '/api/health', { signal: ctl });
          const j = await r.json();
          if (j && j.dbId === wantId) { process.stdout.write('busy:服务正在 ' + p + ' 端口上跑着'); return; }
        } catch { /* 这个端口没有 */ }
      }

      // SQLite 排他锁
      try {
        const d = new DatabaseSync(file);
        d.exec('PRAGMA busy_timeout = 400;');
        d.exec('BEGIN EXCLUSIVE'); d.exec('ROLLBACK'); d.close();
      } catch (e) {
        if (/locked|busy/i.test(String(e.message))) { process.stdout.write('busy:数据库写锁被别人拿着'); return; }
        process.stdout.write('err:' + e.message); return;
      }
      process.stdout.write('free');
    })();
  `;
  const r = spawnSync(process.execPath, ['--no-warnings', '-e', probe, file],
    { encoding: 'utf8', timeout: 20000, windowsHide: true });
  const out = String(r.stdout || '').trim();
  return out || ('err:' + String(r.stderr || '探测失败').trim().slice(0, 160));
}

/**
 * 验一份 SQLite 备份是否可用（在**副本**上验，绝不碰原文件）。
 * @returns {{ok:boolean, error?:string, summary?:string}}
 */
function checkSqliteBackup (file) {
  // 在副本上开库：直接开原文件会让 SQLite 顺手建 -wal/-shm，
  // 万一这份备份是要长期留存的，不该被我们改动。
  const tmp = path.join(require('node:os').tmpdir(), 'pms-verify-' + process.pid + '-' + Date.now() + '.db');
  try {
    fs.copyFileSync(file, tmp);
  } catch (e) {
    return { ok: false, error: '备份文件读不出来：' + e.message };
  }
  const script = `
    const { DatabaseSync } = require('node:sqlite');
    const f = process.argv[1];
    try {
      const d = new DatabaseSync(f);
      const integrity = d.prepare('PRAGMA integrity_check').get();
      const v = Object.values(integrity || {})[0];
      const names = d.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
      d.close();
      if (v !== 'ok') { console.log(JSON.stringify({ ok: false, error: '数据库完整性检查没通过：' + v })); process.exit(0); }
      const missing = ['projects', 'users'].filter(t => !names.includes(t));
      if (missing.length) { console.log(JSON.stringify({ ok: false, error: '这不是本系统的备份（缺少表：' + missing.join('、') + '）' })); process.exit(0); }
      console.log(JSON.stringify({ ok: true, tables: names.length }));
    } catch (e) {
      console.log(JSON.stringify({ ok: false, error: '打开失败：' + String(e.message).slice(0, 160) }));
    }
  `;
  const r = spawnSync(process.execPath, ['--no-warnings', '-e', script, tmp],
    { encoding: 'utf8', timeout: 60000, windowsHide: true });
  try { fs.unlinkSync(tmp) } catch { /* 忽略 */ }
  const out = String(r.stdout || '').trim();
  let parsed;
  try { parsed = JSON.parse(out.split('\n').pop()) } catch { parsed = null }
  if (!parsed) return { ok: false, error: '备份检查程序没给出结果（' + String(r.stderr || '未知').trim().slice(0, 120) + '）' };
  if (!parsed.ok) return { ok: false, error: parsed.error };
  return { ok: true, summary: `结构完整，共 ${parsed.tables} 张表` };
}

if (!list.length) die('备份目录里一份备份都没有：' + bk.BACKUP_DIR);

const chosen = arg
  ? list.find(b => b.name === arg || b.name.endsWith(arg))
  : list.find(b => !b.safety);

if (!chosen && !arg) die('只有还原前副本，请明确指定文件名：' + list[0].name);
if (!chosen) {
  die('找不到备份：' + arg + '\n  可用：\n' + list.slice(0, 10).map(b => '    ' + b.name).join('\n'));
}

const src = path.join(bk.BACKUP_DIR, chosen.name);
const size = (chosen.size / 1024).toFixed(1);
console.log('\n  即将从备份还原');
console.log('  文件：' + src);
console.log('  大小：' + size + ' KB');
console.log('  ⚠ 这会覆盖当前数据库。系统请先停止服务。');

// 还原前副本也要能被本工具选中。避免同一秒再次操作覆盖上次的副本。
function createSafetyBackup () {
  if (dbf.dialect === 'sqlite' && !dbf.DB_EXISTED) return;
  const prefix = path.join(bk.BACKUP_DIR, `pms_${bk.stamp()}_before-restore`);
  const ext = /^pglite:/i.test(dbf.DB_URL) ? '.tar.gz' : '.db';
  let safety = prefix + ext;
  for (let i = 1; fs.existsSync(safety); i++) safety = prefix + '-' + i + ext;
  try {
    const out = dbf.backupTo(safety) || {};
    if (out.degraded) throw new Error('当前仅能导出数据，缺少完整结构备份');
    const actual = out.path || safety;
    if (!fs.statSync(actual).size) throw new Error('备份为空');
    if (dbf.dialect === 'sqlite') {
      const verify = checkSqliteBackup(actual);
      if (!verify.ok) throw new Error(verify.error);
    }
    console.log('  已先把当前数据另存为 ' + path.basename(actual) + '（还原出问题可退回）');
  } catch (e) {
    die('还原前副本创建失败，已中止：' + e.message);
  }
}


function which (bin) {
  const c = process.platform === 'win32' ? 'where' : 'which';
  const r = spawnSync(c, [bin], { encoding: 'utf8', timeout: 5000, windowsHide: true });
  if (r.status !== 0) return null;
  const first = String(r.stdout).split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0];
  return first && fs.existsSync(first) ? first : null;
}

function kindOf (file) {
  if (file.endsWith('.json')) return 'json';
  if (file.endsWith('.tar.gz')) return 'pglite';
  // pg_dump -Fc 产出的是自定义格式，文件头是 PGDMP
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(5);
    fs.readSync(fd, buf, 0, 5, 0);
    fs.closeSync(fd);
    if (buf.toString('latin1') === 'PGDMP') return 'pgdump';
    if (buf[0] === 0x1f && buf[1] === 0x8b) return 'pglite'; // 兼容旧版 .db 后缀的目录快照
  } catch { /* 忽略 */ }
  return 'sqlite';
}

const kind = kindOf(src);

if (kind === 'sqlite') {
  if (dbf.dialect !== 'sqlite') {
    die('这是 SQLite 备份，但当前系统连的是 PostgreSQL。请在 SQLite 版本上还原。');
  }
  /**
   * 先验这份备份到底能不能用 —— **验完再动现有的库**。
   *
   * 以前这里直接「删掉现有的库 → 把备份拷过去」。要是备份本身是坏的
   * （U 盘掉线导致拷了一半、网盘同步中途退出、杀毒软件把文件截断），
   * 结果就是：好好的库被换成一份打不开的文件，用户第二天开机看到"数据全没了"。
   * 虽然前面另存了一份 _before-restore，但那是要用户自己去 backup 目录里
   * 认出文件名、改成 pms.db、再放回 data 目录 —— 绝大多数人做不到。
   *
   * 所以：完整性检查 + 关键表存在 + 能读出项目数，任何一条不过就停下，
   * 而且**一个字节都不动**。
   */
  const chk = checkSqliteBackup(src);
  if (!chk.ok) {
    die('这份备份用不了，已中止（当前数据一个字节都没动）：\n    ' + chk.error + '\n\n'
      + '  文件：' + src + '\n'
      + '  常见原因：拷贝过程中断了、网盘同步没同步完、文件被截断。\n'
      + '  换一份更早的备份试试（不加参数默认用最新一份，也可以指定文件名）：\n'
      + '    node tools/restore-backup.js pms_20261007_031700.db');
  }
  console.log('  备份检查通过：' + chk.summary);
  // 动手之前先确认没人占着这个库（详见 dbBusyState 的注释）
  const busy = dbBusyState(dbf.DB_FILE);
  if (busy.startsWith('busy')) {
    die('还有进程（很可能是本系统自己）正占着这个数据库：\n'
      + '    ' + dbf.DB_FILE + '\n'
      + '  探测结果：' + busy.replace(/^busy:?/, '') + '\n\n'
      + '  请先停掉服务：双击安装目录里的「停止系统.bat」，或关掉那个黑色的服务窗口，\n'
      + '  等两三秒让文件句柄释放，再重跑本命令。\n\n'
      + '  为什么不能直接覆盖：服务在跑时替换库文件，两个进程会同时写一份数据；\n'
      + '  更常见的是 -wal 文件删不掉，服务一启动就把还原前的数据回放回来 ——\n'
      + '  你会看到"还原成功"，但数据还是还原前的。');
  }
  if (busy.startsWith('err:') && !force) {
    die('无法确认数据库是否空闲，已中止。请确认服务已停后重试：' + busy.slice(4, 160));
  }
  createSafetyBackup();
  dbf.closeDb(); // Windows 上文件替换前必须释放本进程持有的句柄。
  // 先将候选文件完整复制到同一文件系统，并验证即将替换的实际字节。
  // 移动旧库的 sidecar 时出错就按逆序回滚。主文件最后以同目录 rename 原子替换。
  const target = dbf.DB_FILE;
  const staged = target + '.restore-' + process.pid + '-' + Date.now();
  const moved = [];
  try {
    fs.copyFileSync(src, staged, fs.constants.COPYFILE_EXCL);
    const fd = fs.openSync(staged, 'r+');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    const verified = checkSqliteBackup(staged);
    if (!verified.ok) throw new Error(verified.error);
    for (const suffix of ['-shm', '-wal', '-journal']) {
      const old = target + suffix;
      if (fs.existsSync(old)) {
        fs.renameSync(old, staged + suffix);
        moved.push([old, staged + suffix]);
      }
    }
    fs.renameSync(staged, target);
  } catch (e) {
    const errors = [e.message];
    for (const [old, saved] of moved.reverse()) {
      try { fs.renameSync(saved, old); } catch (err) { errors.push(err.message); }
    }
    try { fs.unlinkSync(staged); } catch { /* 复制阶段可能尚未创建文件 */ }
    die('还原已中止，原数据库未替换：' + errors.join(' / '));
  }
  for (const [, saved] of moved) {
    try { fs.unlinkSync(saved); } catch (e) { console.warn('  旧辅助文件待清理：' + e.message); }
  }
  console.log('  ✓ 已还原到 ' + dbf.DB_FILE);
  console.log('    现在可以启动服务了。\n');
  process.exit(0);
}

if (kind === 'pgdump') {
  if (dbf.dialect !== 'postgres') {
    die('这是 PostgreSQL 备份，但当前系统连的是 SQLite。');
  }
  const pgRestore = which('pg_restore') || which('pg_restore.exe');
  if (!pgRestore) {
    die('系统里找不到 pg_restore。请先装 PostgreSQL 客户端（Ubuntu: apt install postgresql-client）。');
  }
  if (!dbf.DB_URL) {
    die('读不到数据库连接串（DB_URL 为空）。请在服务用的环境里执行本工具，别只跑裸 node。');
  }
  createSafetyBackup();
  dbf.closeDb();
  const args = ['--single-transaction', '--exit-on-error', '--clean', '--if-exists', '-d', dbf.DB_URL, src];
  const r = spawnSync(pgRestore, args, { encoding: 'utf8', timeout: 60 * 60 * 1000, windowsHide: true });
  if (r.error) die('pg_restore 执行失败：' + r.error.message);
  if (r.status !== 0) {
    console.error(String(r.stderr || '').slice(-2000));
    die('pg_restore 退出码 ' + r.status);
  }
  console.log('  ✓ 已用 pg_restore 还原（含表结构、索引、约束）');
  console.log('    现在可以启动服务了。\n');
  process.exit(0);
}

if (kind === 'pglite') {
  const dir = path.resolve(String(dbf.DB_URL).replace(/^pglite:\/\//i, '') || path.join(__dirname, '..', 'data', 'pgdata'));
  if (dbf.dialect !== 'postgres' || !/^pglite:/i.test(String(dbf.DB_URL))) {
    die('这是 PGlite 快照，当前系统不是 PGlite 模式。');
  }
  // 只操作本次创建的候选目录。解压或检查失败时不移动现有目录。
  const staged = fs.mkdtempSync(dir + '.restore-');
  const aside = staged + '.original';
  const tar = process.platform === 'win32' ? 'tar.exe' : 'tar';
  const r = spawnSync(tar, ['-xzf', src, '-C', staged], { encoding: 'utf8', timeout: 60 * 60 * 1000, windowsHide: true });
  if (r.error || r.status !== 0 || !fs.existsSync(path.join(staged, 'PG_VERSION')) ||
      !fs.existsSync(path.join(staged, 'global', 'pg_control'))) {
    die('解压或目录检查失败，原数据未替换。请检查临时目录 ' + staged);
  }
  createSafetyBackup();
  dbf.closeDb();
  let moved = false;
  try {
    if (fs.existsSync(dir)) { fs.renameSync(dir, aside); moved = true; }
    fs.renameSync(staged, dir);
  } catch (e) {
    if (moved) {
      try { fs.renameSync(aside, dir); } catch { die('原目录保存在 ' + aside + '，请先将它移回 ' + dir); }
    }
    die('还原失败，原数据未替换：' + e.message);
  }
  if (moved) console.log('  原始目录保留在 ' + aside);
  console.log('  ✓ 已还原 PGlite 数据目录：' + dir);
  console.log('    现在可以启动服务了。\n');
  process.exit(0);
}

// json 兜底：没有结构，不能自动还原。这里只做检查和事实说明，不做半吊子导入。
let j;
try { j = JSON.parse(fs.readFileSync(src, 'utf8')); } catch (e) { die('这份 JSON 读不出来：' + e.message); }
const tables = Object.keys(j.tables || {});
const rows = Object.values(j.tables || {}).reduce((a, r) => a + r.length, 0);
console.log('');
console.log('  这份是「只有数据、没有结构」的 JSON 兜底备份，不能一键还原。');
console.log('  内容：' + tables.length + ' 张表 / ' + rows + ' 行');
console.log('');
console.log('  为什么会这样：备份时系统里找不到 pg_dump 工具。');
console.log('  怎么办（二选一）：');
console.log('    1) 装上 PostgreSQL 客户端后重新备份一次，之后就能一键还原：');
console.log('       Ubuntu  sudo apt install postgresql-client');
console.log('    2) 用这份 JSON 手工导入（导出为 CSV 再用系统的「数据导入」功能）：');
for (const t of tables) console.log('         ' + t + '  ' + j.tables[t].length + ' 行');
console.log('');
