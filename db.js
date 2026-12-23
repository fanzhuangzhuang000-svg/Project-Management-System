'use strict';
/**
 * 数据访问层：建表、通用增删改查、统计聚合、示例数据。
 * 单机版走 Node.js 内置 node:sqlite，不需要任何外部服务；连 PostgreSQL 时由
 * db-driver.js 换成 pg / pglite 适配器（依赖见 package.json），业务代码不用改。
 */
const path = require('node:path');
const fs = require('node:fs');
const { TABLES, TABLE_ORDER } = require('./schema.js');
// 多租户上下文。单机模式下它的 scope() 返回空串，对 SQL 没有任何影响。
const tenantCtx = require('./tenant.js');
// 脏表收集：写操作真的改了行，就让看板缓存失效（见 dirty.js 的注释）。
const dirty = require('./dirty.js');

// 连接交给驱动层：配了 DB_URL 就走 PostgreSQL，没配就是本地 SQLite。
// 业务代码只认 db 这个句柄的 prepare/exec，不关心底层是哪个数据库。
// 方言差异（占位符、自增主键、PRAGMA、布尔类型）全在 adapter 里处理。
const driver = require('./db-driver.js');

const DATA_DIR = driver.DATA_DIR;
const DB_FILE = driver.DB_FILE;
// 对外回显用：PG 下会抹掉密码。别拿它去连库，只用来显示。
const DB_FILE_SAFE = driver.DB_FILE_SAFE;
const DB_EXISTED = driver.DB_EXISTED;
const db = driver.db;

/**
 * 同一处错误只打一次警告。
 * 聚合里的 `catch {}` 曾经把"查了不存在的列"这种真 bug 静默了几个月 ——
 * 看板的待办数就这么一直显示 0。兜底可以留，但必须留下痕迹。
 */
const WARNED = new Set();
function warnOnce (key, e) {
  if (WARNED.has(key)) return;
  WARNED.add(key);
  const msg = e && e.message ? e.message : String(e || '');
  console.warn(`[看板] ${key} 取值失败（该项按 0 处理，后续不再重复提示）：${msg}`);
}

/** 上一次 init() 的迁移结果（版本 / 失败原因 / 备份文件），给接口和界面用 */
let LAST_MIGRATION = { version: 0, error: null, backup: null };
const migrationInfo = () => ({ ...LAST_MIGRATION });

/** 把 WAL 内容合并回主库（PG 模式下是空操作，服务端自己会 checkpoint） */
function checkpoint (mode = 'PASSIVE') {
  try {
    return db.checkpoint(mode);
  } catch (e) {
    return { error: e.message };
  }
}

/** 生成一份完整、一致的数据库副本 */
function backupTo (destPath) {
  return db.backupTo(destPath);
}

/**
 * 当前后端的备份格式说明（界面如实显示用）。
 * 不能靠猜：pg_dump 缺失时 PG 会降级成只有数据的 JSON，
 * 用户必须知道这份备份到底能不能还原结构。
 */
function backupFormat () {
  return db.backupFormat ? db.backupFormat() : { format: 'unknown', restore: '' };
}

/** 优雅退出：先落盘，再关连接 */
function closeDb () {
  try { checkpoint('TRUNCATE'); } catch { /* 忽略 */ }
  try { db.close(); } catch { /* 忽略 */ }
}

// ---------------- 建表 ----------------
const SQL_TYPE = {
  money: 'REAL', number: 'REAL', percent: 'REAL',
  date: 'TEXT', text: 'TEXT', textarea: 'TEXT', select: 'TEXT', multi: 'TEXT', ref: 'INTEGER',
};

function columnDefs (table) {
  const def = TABLES[table];
  const cols = [];
  for (const f of def.fields) {
    if (f.virtual) continue;                 // 虚拟列不建库
    let type = SQL_TYPE[f.type] || 'TEXT';
    let c = `${f.name} ${type}`;
    if (f.required) c += ' NOT NULL';
    if (f.default !== undefined) {
      const d = f.default;
      c += typeof d === 'number' ? ` DEFAULT ${d}` : ` DEFAULT '${String(d).replace(/'/g, "''")}'`;
    }
    cols.push(c);
  }
  cols.push('is_demo INTEGER DEFAULT 0');
  cols.push('created_at TEXT');
  cols.push('updated_at TEXT');
  return cols;
}

function createTables () {
  for (const t of TABLE_ORDER) {
    const cols = columnDefs(t);
    db.exec(`CREATE TABLE IF NOT EXISTS ${t} (id INTEGER PRIMARY KEY AUTOINCREMENT, ${cols.join(', ')});`);
    // 兼容老库：补齐缺失列（ALTER 不能带 NOT NULL，故只加裸列）
    // 列清单走适配器：SQLite 读 PRAGMA，PG 读 information_schema
    const existing = new Set(db.columns(t));
    for (const c of cols) {
      const name = c.split(' ')[0];
      if (existing.has(name)) continue;
      const type = c.split(' ')[1] || 'TEXT';
      db.exec(`ALTER TABLE ${t} ADD COLUMN ${name} ${type};`);
    }
    db.exec(`CREATE INDEX IF NOT EXISTS idx_${t}_id ON ${t}(id);`);
  }
  for (const t of ['contracts', 'payments', 'invoices', 'materials']) {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_${t}_project ON ${t}(project_id);`);
  }

  // 系统设置（键值对）：欢迎语、公司名、系统名称、授权码…
  // 刻意不复用业务表那套列结构 —— 它不是业务数据，不需要 id/is_demo/审计列。
  db.exec(`CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT,
    updated_at TEXT
  );`);
}

/**
 * 系统设置的默认值。
 *
 * 欢迎语里的 {公司名} 是占位符，渲染时替换成 company_name。
 * 默认值等于「没配置时看起来本来就是对的」，所以老用户升级后界面不变。
 */
const DEFAULT_SETTINGS = {
  company_name: '项目团队',
  system_name: '弱电智能化工程项目管理系统',
  welcome_morning: '上午好，{公司名} 👋',
  welcome_afternoon: '下午好，{公司名} ☕',
  welcome_evening: '晚上好，{公司名} 🌙',
  welcome_subtitle: '以下是您团队今日的工作概览',
  // 副标题模式：fixed=固定副标题（沿用 welcome_subtitle），daily=每日随机打工人语录
  subtitle_mode: 'fixed',
  // 授权码：由 tools/gen-license.js 生成。空 = 未授权（功能不限，只提示）
  license_key: '',
  // 操作日志保留天数。0 = 永久保留；超期在启动时和每天自动清理
  log_retention_days: '365',
  // 备份异地存放：off=只留本地，share=局域网共享目录，minio=传到 MinIO
  backup_remote: 'off',
  // 共享目录路径，形如 \\\\NAS\\backup\\elv-pms 或 Z:\\备份
  backup_share: '',
};

/** 读出全部系统设置（缺的用默认值补齐，保证前端拿到的永远是完整对象） */
function getSettings () {
  const out = { ...DEFAULT_SETTINGS };
  try {
    for (const r of db.prepare('SELECT key, value FROM settings').all()) {
      if (r.value !== null && r.value !== undefined && r.value !== '') out[r.key] = r.value;
    }
  } catch { /* 表还没建好时给默认值 */ }
  return out;
}

/** 只允许改这几个键，防止前端塞进来一堆垃圾 */
const SETTING_KEYS = Object.keys(DEFAULT_SETTINGS);

/** 批量保存系统设置（只写传进来的键，其余不动） */
function saveSettings (patch) {
  if (!patch || typeof patch !== 'object') return { error: '参数不对' };
  const ts = nowISO();
  const saved = [];
  const skipped = [];
  db.exec('BEGIN');
  try {
    for (const k of Object.keys(patch)) {
      if (!SETTING_KEYS.includes(k)) { skipped.push(k); continue; }
      const v = patch[k] === null || patch[k] === undefined ? '' : String(patch[k]);
      db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
                  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
        .run(k, v, ts);
      saved.push(k);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    return { error: '保存失败：' + e.message };
  }
  return { ok: true, saved, skipped, settings: getSettings() };
}

// ---------------- 工具 ----------------
/** 本地时间串（与库里所有时间字段同格式，可直接做字符串比较） */
const fmtLocal = d => {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};
const nowISO = () => fmtLocal(new Date());
/**
 * n 天前的本地时间串，用来跟库里的时间字段比大小。
 * ⚠️ 必须走本地时间：库里的 created_at / deleted_at 全是 nowISO() 写的**本地**时间串，
 * 而 `new Date(...).toISOString()` 给的是 UTC。北京时间下两者差 8 小时 ——
 * 回收站「保留 30 天」实际保留了 30 天零 8 小时，往西的时区则会提前删。
 */
const daysAgoISO = days => fmtLocal(new Date(Date.now() - num(days || 0) * 86400000));
const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
/**
 * 两位小数。⚠️ 超过 1e306 的数乘 100 会溢出成 Infinity ——
 * 以前这里就那样返回 Infinity，再入库变成 NULL（派生列凭空消失）。
 * 保存路径已经有上限校验，这里是最后一道兜底：溢出就按原值返回，至少还是个有限数。
 */
const round2 = v => {
  const n = num(v);
  const r = Math.round((n + Number.EPSILON) * 100) / 100;
  return Number.isFinite(r) ? r : n;
};
const today = () => new Date().toLocaleDateString('sv-SE');   // YYYY-MM-DD，本地时区

function normalizeOption (o) { return typeof o === 'string' ? { value: o, label: o } : o; }

/**
 * 日期归一化：返回 `YYYY-MM-DD`，认不出来就返回 null。
 *
 * 为什么必须做（2026-10 实测）：此前 `type: 'date'` 的字段就是个普通文本框，
 * `due_date` 填 'abc'、'2026-13-45'、'2026/10/01' 都能存进去。而逾期的判断是
 * **字符串比较**（`due_date < today`）：
 *   · 'abc' → 'a' 比 '2' 大，永远不小于今天 → 这笔款永远不算逾期
 *   · '2026/10/01' → '/' 比 '-' 大 → 同样永远不逾期
 * 于是催款清单上直接少一笔，界面上还看不出任何异常。
 * 导入那条路本来就会拦（import.js 里有 normalizeDate 并给了中文报错），
 * 只有接口/表单这条路敞开 —— 两边口径必须一致。
 *
 * 注意：这里要做**真实日期**校验，2026-02-30、2026-13-01 都算无效。
 */
function normDate (raw) {
  const s = String(raw === undefined || raw === null ? '' : raw).trim();
  if (!s) return null;
  let y; let mo; let d;
  let m = /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?$/.exec(s);
  if (m) { y = +m[1]; mo = +m[2]; d = +m[3]; }
  else if ((m = /^(\d{4})(\d{2})(\d{2})$/.exec(s))) { y = +m[1]; mo = +m[2]; d = +m[3]; }
  // 「2026-10」这种只到月份的：按当月 1 号算（对账单、月度统计都按整月归集）
  else if ((m = /^(\d{4})[-/.年](\d{1,2})$/.exec(s))) { y = +m[1]; mo = +m[2]; d = 1; }
  else return null;
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const dt = new Date(y, mo - 1, d);
  // 用回读校验，顺带把 2026-02-30 这种"格式对、日子不存在"的挡掉
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** 把前端传来的原始对象清洗成可入库的行 */
function sanitize (table, input, { partial = false } = {}) {
  const def = TABLES[table];
  const row = {};
  for (const f of def.fields) {
    if (f.virtual) continue;
    const has = Object.prototype.hasOwnProperty.call(input, f.name);
    if (!has) {
      if (partial) continue;
      if (f.default !== undefined) row[f.name] = f.default;
      else if (f.type === 'money' || f.type === 'number' || f.type === 'percent') row[f.name] = 0;
      else row[f.name] = null;
      continue;
    }
    const v = input[f.name];
    switch (f.type) {
      case 'money': case 'number': case 'percent': {
        if (v === '' || v === null || v === undefined) { row[f.name] = 0; break; }
        row[f.name] = num(v); break;
      }
      case 'ref': {
        const n = parseInt(v, 10);
        row[f.name] = Number.isFinite(n) && n > 0 ? n : null;
        break;
      }
      case 'select': {
        if (v === '' || v === null || v === undefined) { row[f.name] = f.default !== undefined ? f.default : null; break; }
        const opts = (f.options || []).map(normalizeOption);
        const hit = opts.find(o => String(o.value) === String(v));
        row[f.name] = hit ? hit.value : String(v);
        break;
      }
      case 'multi': {
        // 多选：库内统一存成逗号分隔，去重、按选项归一
        let arr;
        if (Array.isArray(v)) arr = v;
        else if (v === '' || v === null || v === undefined) arr = [];
        else arr = String(v).split(/[,，、;；/|]+/);
        const opts = (f.options || []).map(normalizeOption);
        const out = [];
        for (const raw of arr) {
          const s = String(raw).trim();
          if (!s) continue;
          const hit = opts.find(o => String(o.value) === s || String(o.label) === s);
          const val = hit ? hit.value : s;
          if (!out.includes(val)) out.push(val);
        }
        if (!out.length && f.default !== undefined) out.push(...String(f.default).split(/[,，、;；/|]+/).map(s => s.trim()).filter(Boolean));
        row[f.name] = out.length ? out.join(',') : null;
        break;
      }
      default: {
        const s = (v === undefined || v === null) ? '' : String(v).trim();
        if (s === '') { row[f.name] = null; break; }
        // 日期统一存成 YYYY-MM-DD（逾期判断、月度统计都靠字符串比较和 substr，
        // 混进 2026/10/01 这种写法就会静默算错）。认不出来的原样留着，交给 validate 拒掉。
        row[f.name] = f.type === 'date' ? (normDate(s) || s) : s;
      }
    }
  }
  return row;
}

/** 派生字段（后端权威计算）。provided = 前端本次显式提交的字段名集合 */
function applyDerived (table, row, provided = new Set()) {
  // 通用：填了合同却没填项目 → 自动从合同带出所属项目，
  // 省一次选择，也避免同一笔业务在两张表里挂到不同项目上
  const hasProject = TABLES[table].fields.some(x => x.name === 'project_id');
  const hasContract = TABLES[table].fields.some(x => x.name === 'contract_id');
  if (hasProject && hasContract && !num(row.project_id) && num(row.contract_id)) {
    const c = db.prepare('SELECT project_id FROM contracts WHERE id = ?').get(parseInt(row.contract_id, 10));
    if (c && c.project_id) row.project_id = c.project_id;
  }
  if (table === 'contracts') {
    const rate = num(row.tax_rate);
    row.amount_ex_tax = round2(num(row.amount) / (1 + rate / 100));
  }
  if (table === 'expenses') {
    const rate = num(row.tax_rate);
    row.amount_ex_tax = round2(num(row.amount) / (1 + rate / 100));
  }
  if (table === 'materials') {
    const q = num(row.quantity), up = num(row.unit_price);
    row.amount = round2(q * up);
  }
  if (table === 'invoices') {
    const rate = num(row.tax_rate);
    const amountGiven = provided.has('amount');
    const totalGiven = provided.has('total_amount');
    let amount = num(row.amount);
    const totalIn = num(row.total_amount);
    if (amountGiven && amount > 0) {
      row.tax_amount = round2(amount * rate / 100);
      row.total_amount = round2(amount + row.tax_amount);
    } else if (totalGiven && totalIn > 0) {
      amount = round2(totalIn / (1 + rate / 100));
      row.amount = amount;
      row.tax_amount = round2(totalIn - amount);
      row.total_amount = round2(totalIn);
    } else if (amount > 0) {
      row.tax_amount = round2(amount * rate / 100);
      row.total_amount = round2(amount + row.tax_amount);
    } else {
      row.tax_amount = 0; row.total_amount = 0;
    }
  }
  return row;
}

/**
 * 数值字段的上限。
 *
 * 为什么必须有：JSON 里的 1e308 是完全合法的数字，JSON.parse 出来也是**有限数**，
 * 但 round2() 里乘 100 就溢出了 —— 于是入库变成 Infinity，
 * node:sqlite 把它存成 NULL，价税合计/不含税金额这些派生列就成了空值；
 * 更糟的是看板的 SUM 会溢出，后端 JSON.stringify(Infinity) 直接输出 null，
 * 界面上显示成「—」或者 NaN，谁也看不出是哪个数搞的。
 *
 * 金额封顶 1 万亿：和录入识别（tools/extract.js 的 parseMoney）同一个口径，
 * 那边本来就拒绝超过 1.1 万亿的数 —— 两处不一致的话，同样的数字
 * 手工能存、识别却存不进来，说不清谁对。
 */
const MONEY_MAX = 1e12;
const NUMBER_MAX = 1e9;

// 作废票仍保留在原始台账中，但不参与开票金额、未收付或逐笔挂账。
const voidStates = ['已作废', '作废'];
function activeInvoice (alias = '') {
  return `COALESCE(${alias}status, '') NOT IN ('${voidStates.join("','")}')`;
}

function validate (table, row) {
  const def = TABLES[table];
  const errs = [];
  if (table === 'payments' && row.invoice_id) {
    const inv = db.prepare('SELECT status FROM invoices WHERE id = ?' + tw('', true)).get(row.invoice_id);
    if (inv && voidStates.includes(inv.status)) errs.push('这张发票已作废，请解除关联或改选有效发票');
  }
  for (const f of def.fields) {
    if (f.virtual) continue;
    const v = row[f.name];
    if (f.required && (v === null || v === undefined || v === '' || (typeof v === 'number' && !Number.isFinite(v)))) {
      errs.push(`${f.label}不能为空`);
      continue;
    }
    if (f.type !== 'money' && f.type !== 'number' && f.type !== 'percent' && f.type !== 'date') continue;
    if (v === null || v === undefined || v === '') continue;
    if (f.type === 'date') {
      // 走 sqlite 之前就拦：认不出来的日期会让"逾期"判断永远为假（详见 normDate 注释）
      if (!normDate(v)) errs.push(`${f.label}不是有效日期（写成 2026-03-05 这种格式）`);
      continue;
    }
    const n = Number(v);
    if (!Number.isFinite(n)) { errs.push(`${f.label}不是有效数字`); continue; }
    const max = f.type === 'money' ? MONEY_MAX : NUMBER_MAX;
    if (Math.abs(n) > max) {
      errs.push(f.type === 'money'
        ? `${f.label}超出范围：最大 1 万亿元，当前是 ${n.toExponential(2)}`
        : `${f.label}超出范围：绝对值最大 ${max}，当前是 ${n.toExponential(2)}`);
      continue;
    }
    // 百分比就是百分比：完工进度填 300、税率填 1000 都会让后面的统计没法看
    if (f.type === 'percent' && (n < 0 || n > 100)) errs.push(`${f.label}应在 0 到 100 之间`);
  }
  return errs;
}

// ---------------- 查询 ----------------
function selectSQL (table) {
  const def = TABLES[table];
  const cols = ['t.id'];
  const joins = [];
  for (const f of def.fields) {
    if (f.virtual) continue;                 // 虚拟列由聚合结果填充，不从表里取
    cols.push(`t.${f.name}`);
    if (f.type === 'ref') {
      const rdef = TABLES[f.refTable];
      const alias = `r_${f.name}`;
      cols.push(`${alias}.${rdef.display} AS ${f.name}_name`);
      joins.push(`LEFT JOIN ${f.refTable} ${alias} ON ${alias}.id = t.${f.name}`);
    }
  }
  cols.push('t.is_demo', 't.created_at', 't.updated_at');
  return { cols, from: `${table} t ${joins.join(' ')}` };
}

function refFieldNames (table) { return TABLES[table].fields.filter(f => f.type === 'ref').map(f => f.name); }

function listRows (table, opts = {}) {
  const def = TABLES[table];
  const { cols, from } = selectSQL(table);
  const where = [];
  const params = [];

  
// ★ 多租户隔离：只在 MULTI_TENANT=1 时生效。
  
// 单机模式下 scope() 返回空串，这条 where 根本不会被加进去，
  
// 现有 SQL 和结果完全不变。
  
const tCond = tenantCtx.scope("t.");
  
if (tCond) where.push(tCond);

  const kw = opts.q === undefined || opts.q === null ? '' : String(opts.q).trim();
  if (kw) {
    const parts = def.searchFields.map(f => `t.${f} LIKE ?`);
    for (const f of def.fields) {
      if (f.type === 'ref') parts.push(`r_${f.name}.${TABLES[f.refTable].display} LIKE ?`);
    }
    parts.push('CAST(t.id AS TEXT) LIKE ?');
    where.push(`(${parts.join(' OR ')})`);
    const like = `%${kw}%`;
    for (let i = 0; i < parts.length; i++) params.push(like);
  }

  // 只取指定的若干条（列表页"导出所选"用）
  if (opts.ids !== undefined) {
    const arr = [...new Set(String(opts.ids).split(',').filter(x => /^\d+$/.test(x)).map(Number).filter(n => Number.isSafeInteger(n) && n > 0))];
    if (!arr.length) where.push('1 = 0');
    if (arr.length) {
      where.push(`t.id IN (${arr.map(() => '?').join(',')})`);
      params.push(...arr);
    }
  }

  for (const f of def.fields) {
    if (f.virtual || (f.type !== 'select' && f.type !== 'ref' && f.type !== 'multi')) continue;
    const v = opts[f.name];
    if (v === undefined || v === null || v === '' || v === 'all') continue;
    if (f.type === 'multi') {
      // 多选列用「整词命中」而不是 LIKE 子串，避免"门禁"匹配到"门禁一卡通"之外的东西
      where.push(`(',' || IFNULL(t.${f.name}, '') || ',') LIKE ?`);
      params.push(`%,${String(v).trim()},%`);
      continue;
    }
    where.push(`t.${f.name} = ?`);
    params.push(f.type === 'ref' ? parseInt(v, 10) : String(v));
  }

  const whereSQL = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const sortable = new Set([...def.fields.filter(f => !f.virtual).map(f => f.name), 'id']);
  const sort = sortable.has(opts.sort) ? opts.sort : (sortable.has('pay_date') ? 'pay_date' : 'id');
  const dir = String(opts.order).toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  const orderSQL = `ORDER BY t.${sort} ${dir}, t.id DESC`;

  // 总数用 SQL 数，不把整表读进来
  const total = db.prepare(`SELECT COUNT(*) AS n FROM ${from} ${whereSQL}`).get(...params).n;

  // 分页下推到 SQL：只把当前这一页读出来（以前是读全表再在内存里 slice）
  const limit = opts.limit ? Math.max(1, parseInt(opts.limit, 10)) : 0;
  const offset = opts.offset ? Math.max(0, parseInt(opts.offset, 10)) : 0;
  const pageSQL = limit ? ` LIMIT ${limit} OFFSET ${offset}` : '';

  const moneyFields = def.fields.filter(f => f.type === 'money' && !f.quick);
  const sums = {};
  const selected = def.fields.find(f => f.name === opts.sort && f.list && f.virtual);
  const query = `SELECT ${cols.join(', ')} FROM ${from} ${whereSQL}`;
  const page = list => limit ? list.slice(offset, offset + limit) : list;
  const byValue = (a, b) => {
    const x = a[opts.sort], y = b[opts.sort];
    const cmp = x === y ? 0 : x < y ? -1 : 1;
    return (dir === 'ASC' ? cmp : -cmp) || b.id - a.id;
  };
  function sumRows (items) {
    for (const f of moneyFields) {
      sums[f.name] = round2(items.reduce((s, r) => s + (r.voided ? 0 : num(r[f.name])), 0));
    }
  }

  let rows;
  if (table === 'projects') {
    // 全部符合筛选的统计只做一次。按金额排序先排 ID，再取本页宽行。
    const ids = db.prepare(`SELECT t.id FROM ${from} ${whereSQL}`).all(...params).map(r => r.id);
    const stats = projectStatsMany(ids);
    sumRows(Object.values(stats));
    if (selected) {
      ids.sort((a, b) => byValue({ id: a, [opts.sort]: stats[a][opts.sort] }, { id: b, [opts.sort]: stats[b][opts.sort] }));
      const visible = page(ids);
      const positions = new Map(visible.map((id, i) => [id, i]));
      rows = visible.length ? db.prepare(`${query} ${whereSQL ? 'AND' : 'WHERE'} t.id IN (${visible.map(() => '?').join(',')})`)
        .all(...params, ...visible).sort((a, b) => positions.get(a.id) - positions.get(b.id)) : [];
    } else {
      rows = db.prepare(`${query} ${orderSQL}${pageSQL}`).all(...params);
    }
    for (const r of rows) Object.assign(r, stats[r.id]);
  } else if (selected || (limit && total > limit && moneyFields.some(f => f.virtual))) {
    // 合同、计划、发票的虚拟合计需要对全部匹配行计算，每张表只做一次。
    const all = db.prepare(`${query} ${selected ? '' : orderSQL}`).all(...params);
    decorateBatch(table, all);
    sumRows(all);
    if (selected) all.sort(byValue);
    rows = page(all);
  } else {
    rows = db.prepare(`${query} ${orderSQL}${pageSQL}`).all(...params);
    decorateBatch(table, rows);
    if (moneyFields.length && limit && total > rows.length) {
      const sql = moneyFields.map(f => `COALESCE(SUM(t.${f.name}),0) AS "${f.name}"`).join(', ');
      const totals = db.prepare(`SELECT ${sql} FROM ${from} ${whereSQL}`).get(...params);
      for (const f of moneyFields) sums[f.name] = round2(totals[f.name]);
    } else {
      sumRows(rows);
    }
  }
  return { rows, total, sums };
}

function readRow (table, id) {
  const { cols, from } = selectSQL(table);
  // 单条也要隔离：否则知道 id 就能跨租户读别人的数据
  const tCondG = tenantCtx.scope("t.");   const row = db.prepare(`SELECT ${cols.join(', ')} FROM ${from} WHERE t.id = ?` + (tCondG ? ` AND ${tCondG}` : '')).get(parseInt(id, 10)) || null;
  return row;
}

function getRow (table, id) {
  const row = readRow(table, id);
  if (!row) return null;
  // 单条也要带上虚拟列，否则详情/编辑拿到的数据和列表里对不上。
  // 同样走批量入口（传一个元素的数组），保证和列表口径一致。
  decorateBatch(table, [row]);
  return row;
}

/** 哪些表会被当成外键下拉的选项来源（由 schema 的 ref 字段反推，加字段自动跟上） */
function refTables () {
  const need = new Set();
  for (const t of TABLE_ORDER) {
    for (const f of TABLES[t].fields) {
      if (f.type === 'ref' && f.refTable) need.add(f.refTable);
    }
  }
  return need;
}

function refOptions () {
  // 只下发真正会被当下拉选项用的表。
  // 收付款、项目费用、材料设备这些表从来不作为外键目标，
  // 全量下发在数据多的时候能占到八成体积，白白拖慢每次打开系统。
  const need = refTables();
  const out = {};
  for (const t of TABLE_ORDER) {
    if (!need.has(t)) continue;
    const def = TABLES[t];
    const status = t === 'invoices' ? ', status' : '';
    const rows = db.prepare(`SELECT id, ${def.display} AS label${status} FROM ${t}${tw()} ORDER BY id DESC`).all();
    out[t] = rows.map(r => {
      const label = r.label == null || r.label === '' ? `#${r.id}` : String(r.label);
      // 保留旧关联的可读标签，但不再允许用户为新流水选择作废票。
      return t === 'invoices' && voidStates.includes(r.status)
        ? { value: r.id, label: label + '（已作废）', disabled: true }
        : { value: r.id, label };
    });
  }
  return out;
}

/** 某张表在选项里的总数（前端据此判断要不要提示"用搜索找更多"） */
function refOptionsCount (table) {
  if (!refTables().has(table)) return 0;
  return db.prepare(`SELECT COUNT(*) AS n FROM ${table}${tw()}`).get().n;
}

// ---------------- 写入 ----------------
function insertRow (table, input) {
  const provided = new Set(Object.keys(input));
  const row = applyDerived(table, sanitize(table, input), provided);
  const errs = validate(table, row);
  if (errs.length) return { error: errs.join('；') };
  const keys = Object.keys(row);
  const ts = nowISO();
  // 打上租户标（单机模式下永远是 1）。必须放在 sanitize 之后加：
  // tenant_id 不在 schema 里，放前面会被过滤掉。
  row.tenant_id = tenantCtx.stampTenant();
  keys.push('tenant_id');
  const sql = `INSERT INTO ${table} (${keys.join(',')}, is_demo, created_at, updated_at) VALUES (${keys.map(() => '?').join(',')}, 0, ?, ?)`;
  const info = db.prepare(sql).run(...keys.map(k => row[k]), ts, ts);
  dirty.mark(table);
  return { id: Number(info.lastInsertRowid) };
}

function updateRow (table, id, input) {
  const def = TABLES[table];
  // ★ 多租户隔离：先按 id + tenant_id 查，查不到就是「记录不存在」。
  // 单机模式下 scope() 是空串，SQL 与本改造前完全一致。
  const tCondU = tenantCtx.scope('');
  const cur = db.prepare(`SELECT * FROM ${table} WHERE id = ?` + (tCondU ? ` AND ${tCondU}` : '')).get(parseInt(id, 10));
  if (!cur) return { error: '记录不存在' };
  const patch = sanitize(table, input, { partial: true });
  const merged = {};
  for (const f of def.fields) merged[f.name] = Object.prototype.hasOwnProperty.call(patch, f.name) ? patch[f.name] : cur[f.name];
  applyDerived(table, merged, new Set(Object.keys(input)));
  const errs = validate(table, merged);
  if (errs.length) return { error: errs.join('；') };
  const keys = def.fields.filter(f => !f.virtual).map(f => f.name);
  // UPDATE 也带上 tenant_id 条件：上面已经查过一次，但写操作多一道保险，
  // 万一将来有人绕过 getRow 直接调这里，也不会改到别人的数据。
  const sql = `UPDATE ${table} SET ${keys.map(k => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`
    + (tCondU ? ` AND ${tCondU}` : '');
  const info = db.prepare(sql).run(...keys.map(k => merged[k]), nowISO(), parseInt(id, 10));
  if (Number(info.changes) === 0) return { error: '记录已删除，请刷新后重试' };
  dirty.mark(table);
  const result = { id: cur.id };
  if (table === 'invoices' && !voidStates.includes(cur.status) && voidStates.includes(merged.status)) {
    result.linkedPayments = db.prepare('SELECT id FROM payments WHERE invoice_id = ?' + tw('', true) + ' ORDER BY id')
      .all(cur.id).map(p => p.id);
  }
  return result;
}

/** 只校验、不写库（批量导入预览用，保证预览结果与真实导入一致） */
function dryRunRow (table, input) {
  const provided = new Set(Object.keys(input));
  const row = applyDerived(table, sanitize(table, input), provided);
  const errs = validate(table, row);
  if (errs.length) return { error: errs.join('；') };
  return { row };
}

function deleteRow (table, id) {
  // ★ 多租户隔离：删别人的数据比看别人的数据更严重，必须带上 tenant_id。
  // 单机模式下 scope() 是空串，SQL 与本改造前完全一致。
  const tCondD = tenantCtx.scope('');
  const info = db.prepare(`DELETE FROM ${table} WHERE id = ?` + (tCondD ? ` AND ${tCondD}` : '')).run(parseInt(id, 10));
  if (Number(info.changes) > 0) dirty.mark(table);
  return { deleted: Number(info.changes) };
}

/** 删除前的关联引用检查 */
function dependents (table, id) {
  const i = parseInt(id, 10);
  // 所有计数都走这里，所以租户条件也只需要加一次 —— 下面 20 多条 SQL 全都被覆盖。
  // 每条都自带 `WHERE xxx_id = ?`，用 tw('', true) 追加 ' AND tenant_id = ?'。
  // 不加的话，多租户下「删项目」的确认框会把**别人部门**的合同数算进来，
  // 显示「将同时删除 合同 3」而实际只删了自己那 1 份。
  const count = (sql) => db.prepare(sql + tw('', true)).get(i).n;
  if (table === 'projects') {
    return {
      contracts: count('SELECT COUNT(*) n FROM contracts WHERE project_id = ?'),
      schedules: count('SELECT COUNT(*) n FROM schedules WHERE project_id = ?'),
      payments: count('SELECT COUNT(*) n FROM payments WHERE project_id = ?'),
      invoices: count('SELECT COUNT(*) n FROM invoices WHERE project_id = ?'),
      expenses: count('SELECT COUNT(*) n FROM expenses WHERE project_id = ?'),
      materials: count('SELECT COUNT(*) n FROM materials WHERE project_id = ?'),
      maintenance: count('SELECT COUNT(*) n FROM maintenance WHERE project_id = ?'),
      // ⚠️ contract_changes 原来不在这张清单里：它确实会被 deleteOneInTx 一起删掉，
      //    但确认框上看不见 —— 用户看到「将同时处理：合同 1、收付款 2」就点了确定，
      //    事后才发现变更记录也没了，而确认框从头到尾没提过它。
      //    计数口径必须和 deleteOneInTx 的删除条件**逐字一致**：
      //    变更的 project_id 是选填的（选好合同会自动带出，也可以不填），
      //    只关联了合同的那部分也要算进来，否则又少报。
      contract_changes: db.prepare(`SELECT COUNT(*) n FROM contract_changes
        WHERE (project_id = @i OR contract_id IN (SELECT id FROM contracts WHERE project_id = @i))${tw('', true)}`)
        .get({ i }).n,
    };
  }
  if (table === 'contracts') {
    return {
      schedules: count('SELECT COUNT(*) n FROM schedules WHERE contract_id = ?'),
      payments: count('SELECT COUNT(*) n FROM payments WHERE contract_id = ?'),
      invoices: count('SELECT COUNT(*) n FROM invoices WHERE contract_id = ?'),
      expenses: count('SELECT COUNT(*) n FROM expenses WHERE contract_id = ?'),
      materials: count('SELECT COUNT(*) n FROM materials WHERE contract_id = ?'),
      // ⚠️ 键名必须用**真实表名** contract_changes（没有 s）。
      //    前端把这里的键直接拼进「将同时处理：xxx 2」的确认框，写成 contracts_changes
      //    就查不到表定义，标签退化成英文键，界面上出现「contracts_changes 1」。
      contract_changes: count('SELECT COUNT(*) n FROM contract_changes WHERE contract_id = ?'),
    };
  }
  if (table === 'partners') {
    return {
      projects: count('SELECT COUNT(*) n FROM projects WHERE client_id = ?'),
      contracts: count('SELECT COUNT(*) n FROM contracts WHERE partner_id = ?'),
      invoices: count('SELECT COUNT(*) n FROM invoices WHERE partner_id = ?'),
      expenses: count('SELECT COUNT(*) n FROM expenses WHERE payee_id = ?'),
      materials: count('SELECT COUNT(*) n FROM materials WHERE supplier_id = ?'),
    };
  }
  if (table === 'invoices') {
    // 删发票不删钱，只是解除"对应发票"的关联
    return { payments: count('SELECT COUNT(*) n FROM payments WHERE invoice_id = ?') };
  }
  if (table === 'contract_changes') {
    return {};
  }
  return {};
}

/** 单表内删除一条（带级联）——必须在已开启的事务里调用。返回实际删掉的行数 */
function deleteOneInTx (table, id) {
  if (table === 'projects') {
    // contract_changes 原来不在这个清单里：删项目时合同被删了，变更记录却留下来，
    // 变成指向已删除合同的孤儿行（还带着 project_id，列表里继续显示）。
    // ⚠️ 不能只按 project_id 删：变更记录的 project_id 是选填的（界面上「选好合同后
    //    自动带出」），只关联了合同、没填项目的那部分会漏掉。所以按合同也兜一遍 ——
    //    必须在下面删 contracts 之前执行。
    db.prepare(`DELETE FROM contract_changes
      WHERE project_id = ? OR contract_id IN (SELECT id FROM contracts WHERE project_id = ?)`).run(id, id);
    for (const t of ['materials', 'invoices', 'payments', 'expenses', 'maintenance', 'schedules', 'contracts']) {
      db.prepare(`DELETE FROM ${t} WHERE project_id = ?`).run(id);
    }
  }
  if (table === 'contracts') {
    for (const t of ['payments', 'invoices', 'materials', 'expenses']) {
      db.prepare(`UPDATE ${t} SET contract_id = NULL WHERE contract_id = ?`).run(id);
    }
    db.prepare('DELETE FROM schedules WHERE contract_id = ?').run(id);
    // 变更记录跟着合同一起删。原来这里写的是
    //   UPDATE contract_changes SET contract_id = NULL
    // 可 schema 里 contract_id 是 NOT NULL（界面上也是必填）——
    // 于是「删除带变更记录的合同」直接抛 constraint failed，
    // 接口返回 400，用户怎么点都删不掉这份合同。
    // 变更脱离合同本来也没有意义；删掉的行由回收站快照保存，还原时原样写回。
    db.prepare('DELETE FROM contract_changes WHERE contract_id = ?').run(id);
  }
  if (table === 'partners') {
    db.prepare('UPDATE projects SET client_id = NULL WHERE client_id = ?').run(id);
    db.prepare('UPDATE contracts SET partner_id = NULL WHERE partner_id = ?').run(id);
    db.prepare('UPDATE invoices SET partner_id = NULL WHERE partner_id = ?').run(id);
    db.prepare('UPDATE materials SET supplier_id = NULL WHERE supplier_id = ?').run(id);
    db.prepare('UPDATE expenses SET payee_id = NULL WHERE payee_id = ?').run(id);
  }
  // 删发票只是把收付款上的"对应发票"解开，绝不连钱一起删
  if (table === 'invoices') {
    db.prepare('UPDATE payments SET invoice_id = NULL WHERE invoice_id = ?').run(id);
  }
  const info = db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id);
  // 级联会顺带改别的表，但入口表一定在看板依赖里（projects/contracts/invoices/
  // partners/…），所以记入口表足够触发失效；'*' 只留给真的说不清的情况。
  if (Number(info.changes) > 0) dirty.mark(table);
  return Number(info.changes);
}

/** 级联删除：删除项目时连带其下全部业务数据 */
function deleteCascade (table, id) {
  const i = parseInt(id, 10);
  db.exec('BEGIN');
  try {
    deleteOneInTx(table, i);
    db.exec('COMMIT');
    return { ok: true };
  } catch (e) {
    db.exec('ROLLBACK');
    return { error: e.message };
  }
}

/**
 * 批量删除（列表页勾选后使用）
 * @param {string} table
 * @param {number[]} ids
 * @param {{cascade?:boolean}} opts
 * @returns {{ok?:boolean, deleted?:number, needConfirm?:boolean, dependents?:object, affected?:number, total?:number, error?:string}}
 */
function batchDelete (table, ids, opts = {}) {
  const list = (ids || []).map(x => parseInt(x, 10)).filter(n => Number.isFinite(n) && n > 0);
  if (!list.length) return { error: '没有选中任何记录' };
  if (!TABLES[table]) return { error: '未知数据表' };

  // 先统计关联数据，交给前端二次确认
  const deps = {};
  let affected = 0;
  for (const id of list) {
    let has = false;
    for (const [k, v] of Object.entries(dependents(table, id))) {
      if (v > 0) { deps[k] = (deps[k] || 0) + v; has = true; }
    }
    if (has) affected++;
  }
  // 只做检查、绝不写库（服务端"先提示后确认"的第一步必须用这个模式）
  if (opts.dryRun) {
    return { dryRun: true, needConfirm: Object.keys(deps).length > 0, dependents: deps, affected, total: list.length };
  }
  if (Object.keys(deps).length && !opts.cascade) {
    return { needConfirm: true, dependents: deps, affected, total: list.length };
  }

  db.exec('BEGIN');
  try {
    let removed = 0;
    for (const id of list) removed += deleteOneInTx(table, id);
    db.exec('COMMIT');
    return { ok: true, deleted: removed, requested: list.length, dependents: deps, affected };
  } catch (e) {
    db.exec('ROLLBACK');
    return { error: '批量删除失败：' + e.message };
  }
}

// ---------------- 多租户条件（统一收口） ----------------
/**
 * 生成租户过滤条件的 SQL 片段。
 *
 * 为什么要有这个函数：多租户审计（tools/tenant-audit.js）扫出来 120 个
 * 「函数 × 表」组合漏了 tenant_id —— 全都集中在聚合、计数、下拉选项这类
 * 「不是列表页」的查询上。逐条手写 `WHERE tenant_id = ?` 既啰嗦又容易再漏，
 * 所以统一走这两个入口：
 *
 *   tw('t.')            → ' WHERE t.tenant_id = 1'   （还没有 WHERE 时）
 *   tw('t.', true)      → ' AND t.tenant_id = 1'     （已经有 WHERE 时）
 *   tw()                → ''                         （单机模式，SQL 一个字不变）
 *
 * 单机模式下 scope() 返回空串，这里也返回空串 —— 保证不带 MULTI_TENANT 时
 * 所有现有 SQL 与改动前逐字相同，行为和性能都不变。
 */
function tw (alias = '', hasWhere = false) {
  const cond = tenantCtx.scope(alias);
  if (!cond) return '';
  return (hasWhere ? ' AND ' : ' WHERE ') + cond;
}

// ---------------- 统计 ----------------
/**
 * 收付款计划节点的自动冲抵
 * 不做手工勾稽：同一个项目、同一方向的实际收付款，按计划日期先后依次冲抵各节点。
 * 这样任何时候都不会出现"计划没销账"的糊涂账，也省去用户逐笔关联的麻烦。
 * @returns {Map<number, number>} 节点id → 已冲抵金额
 */
function scheduleAllocation () {
  const nodes = db.prepare(`SELECT id, project_id, direction, amount FROM schedules
    ${tw()}
    ORDER BY project_id, direction, due_date, id`).all();
  const pool = {};
  // ⚠️ 这里以前是「把全部收付款明细读出来，在 JS 里按 项目|方向 累加」：
  //      SELECT project_id, direction, amount FROM payments ORDER BY pay_date, id
  //    两个问题：
  //      1) 要的只是每个（项目,方向）的**合计**，却把 4 万条明细搬进 JS —— 实测 753ms，
  //         单这一条就吃掉看板总耗时的一半。项目详情也调它，每开一个项目再花 128ms。
  //      2) ORDER BY pay_date, id 的结果**下游一个字段都没用到**（只用了 project_id/
  //         direction/amount）。纯粹的浪费：4 万行排序 + 索引回表。
  //    改成让 SQL 聚合：返回行数从 4 万降到 项目数×方向数（这里是 120 行）。
  //    ⚠️ 冲抵是账目逻辑，改法必须与原来逐字等价：原来是对该分组的金额求和，
  //       SQL 的 SUM() 语义相同；金额为空按 0 计（num()）。
  for (const p of db.prepare(`SELECT project_id, direction, SUM(amount) AS total
    FROM payments${tw()} GROUP BY project_id, direction`).all()) {
    pool[`${p.project_id}|${p.direction}`] = num(p.total);
  }
  const out = new Map();
  let curKey = null, remain = 0;
  for (const n of nodes) {
    const k = `${n.project_id}|${n.direction}`;
    if (k !== curKey) { curKey = k; remain = pool[k] || 0; }
    const amt = num(n.amount);
    const got = Math.max(0, Math.min(remain, amt));
    remain -= got;
    out.set(n.id, round2(got));
  }
  return out;
}

/**
 * 与 scheduleAllocation 完全同一套冲抵，只是节点行由调用方提供。
 *
 * 为什么需要这个：看板本来要拿两份 schedules —— 一份给冲抵（只取 4 列、SQL 里排序），
 * 一份给统计（宽行 + 两个 JOIN）。同一张表扫两遍，6000 行就要多花 ~7ms。
 * 现在把统计用的那批行直接喂进来，SQL 只跑一次（payments 汇总那条照旧）。
 *
 * ⚠️ 排序必须与 `ORDER BY project_id, direction, due_date, id` 逐字等价：
 *    SQLite 升序时 NULL 排最前，字符串按二进制（ASCII 下等同 JS 的 < 比较）。
 *    排序一旦偏了，冲抵消到的节点就换了，整个计划/账龄区块全错 ——
 *    所以基线工具里对 alloc 做的是**全量逐项**比对，不是抽查。
 */
function allocationFromRows (nodes, pid) {
  const pool = {};
  for (const p of db.prepare(`SELECT project_id, direction, SUM(amount) AS total
    FROM payments${pid ? ' WHERE project_id = ?' + tw('', true) : tw()} GROUP BY project_id, direction`).all(...(pid ? [pid] : []))) {
    pool[`${p.project_id}|${p.direction}`] = num(p.total);
  }
  const cmpNullFirst = (x, y) => {
    if (x === y) return 0;
    if (x === null || x === undefined) return -1;
    if (y === null || y === undefined) return 1;
    return x < y ? -1 : 1;
  };
  const ordered = nodes.slice().sort((a, b) =>
    cmpNullFirst(a.project_id, b.project_id) ||
    cmpNullFirst(a.direction, b.direction) ||
    cmpNullFirst(a.due_date, b.due_date) ||
    cmpNullFirst(a.id, b.id));

  const out = new Map();
  let curKey = null, remain = 0;
  for (const n of ordered) {
    const k = `${n.project_id}|${n.direction}`;
    if (k !== curKey) { curKey = k; remain = pool[k] || 0; }
    const amt = num(n.amount);
    const got = Math.max(0, Math.min(remain, amt));
    remain -= got;
    out.set(n.id, round2(got));
  }
  return out;
}

function scheduleState (row, paid, todayStr) {
  const amount = num(row.amount);
  const remaining = round2(amount - paid);
  if (remaining <= 0.005) return '已完成';
  if (row.due_date && row.due_date < todayStr) return '已逾期';
  if (paid > 0) return '部分收付';
  return '待收付';
}

/** 给节点行补上已收付/未收付/状态（列表、项目详情、看板都用它） */
function decorateSchedules (rows, allocIn) {
  // 传了冲抵结果就复用：看板一次要同时出统计和冲抵，没必要为此再扫一遍 schedules。
  // 不传时行为与以前完全一致。
  const alloc = allocIn || scheduleAllocation();
  const t = today();
  for (const r of rows) {
    const paid = alloc.get(r.id) || 0;
    r.paid_amount = paid;
    r.remaining = round2(num(r.amount) - paid);
    r.state = scheduleState(r, paid, t);
    r.overdue_days = (r.due_date && r.state === '已逾期')
      ? Math.round((new Date(t) - new Date(r.due_date)) / 86400000) : 0;
  }
  return rows;
}

function scheduleStats (projectId) {
  const pid = parseInt(projectId, 10);
  const rows = db.prepare(`SELECT * FROM schedules WHERE project_id = ?${tw('', true)}`).all(pid);
  return summarizeSchedules(decorateSchedules(rows, allocationFromRows(rows, pid)));
}

function summarizeSchedules (rows) {
  const agg = (dir) => {
    const list = rows.filter(r => r.direction === dir);
    const plan = round2(list.reduce((s, r) => s + num(r.amount), 0));
    const paid = round2(list.reduce((s, r) => s + num(r.paid_amount), 0));
    const overdue = round2(list.filter(r => r.state === '已逾期').reduce((s, r) => s + num(r.remaining), 0));
    return { count: list.length, plan, paid, remaining: round2(plan - paid), overdue };
  };
  return { plan_in: agg('in'), plan_out: agg('out'), nodes: rows.length };
}

/**
 * 合同变更：已确认的增减额汇总。
 * 只有「已确认」的变更才计入最终金额；草稿和已作废都不算。
 */
function changeMap (ids) {
  const map = new Map();
  const selected = Array.isArray(ids) && ids.length > 0 && ids.length < 1000;
  const cond = selected ? ` AND contract_id IN (${ids.map(() => '?').join(',')})` : '';
  for (const r of db.prepare(`SELECT contract_id, SUM(amount_delta) AS d, COUNT(*) AS n
      FROM contract_changes cc WHERE cc.status = '已确认' AND cc.contract_id IS NOT NULL${tw('cc.', true)}${cond} GROUP BY contract_id`).all(...(selected ? ids : []))) {
    map.set(r.contract_id, { delta: round2(r.d), count: r.n });
  }
  return map;
}

/** 给合同行补上「变更增减 / 最终金额」两个虚拟列 */
function decorateContracts (rows) {
  if (!rows.length) return rows;
  const ch = changeMap(rows.map(r => r.id));
  for (const r of rows) {
    const c = ch.get(r.id) || { delta: 0, count: 0 };
    r.change_amount = c.delta;
    r.change_count = c.count;
    r.final_amount = round2(num(r.amount) + c.delta);
    r.final_amount_ex_tax = round2(r.final_amount / (1 + num(r.tax_rate) / 100));
  }
  return rows;
}

/**
 * 发票 ↔ 收款勾稽
 * 收付款记录上有个「对应发票」字段，指向哪张票就算哪张票的已收款。
 * 填了这张票，就能看出：票开了钱没收 / 钱收了票没开。
 */
function invoicePaidMap (pid) {
  const map = new Map();
  for (const r of db.prepare(`SELECT invoice_id, SUM(amount) AS amt FROM payments p
      WHERE p.invoice_id IS NOT NULL${tw('p.', true)}${pid ? ' AND p.project_id = ?' : ''} GROUP BY invoice_id`).all(...(pid ? [pid] : []))) {
    map.set(r.invoice_id, round2(r.amt));
  }
  return map;
}

function decorateInvoices (rows, pid) {
  if (!rows.length) return rows;
  const paid = invoicePaidMap(pid);
  for (const r of rows) {
    r.voided = voidStates.includes(r.status);
    if (r.voided) {
      r.paid_amount = r.unpaid_amount = 0;
      continue;
    }
    const p = round2(paid.get(r.id) || 0);
    r.paid_amount = p;
    // 未收付不取负：多收的部分在"已收付"里能看出来
    r.unpaid_amount = round2(Math.max(0, num(r.total_amount) - p));
  }
  return rows;
}

/**
 * 给一批行补虚拟列（项目汇总 / 合同变更 / 计划冲抵 / 发票收付）。
 *
 * ⚠️ 所有「补虚拟列」的地方都必须走这里，包括只有一行的时候。
 * 原因是这几个装饰函数的内部实现都是**对整表做一次聚合**：
 *   decorateInvoices  → invoicePaidMap，对 payments 全表 GROUP BY
 *   decorateSchedules → scheduleAllocation，全表扫 schedules + payments
 *   decorateContracts → changeMap，对 contract_changes 全表 GROUP BY
 * 单次调用的开销是固定的，看起来很便宜；但一旦放进循环就变成
 * 「行数 × 全表扫描」。列表汇总曾经写成 `ids.map(id => getRow(table, id))`，
 * 8000 张发票 × 3 万笔收付款 ≈ 2.4 亿行，/api/list/invoices 实测 41 秒；
 * 而 node:sqlite 是同步 API，这 41 秒里整个服务不响应任何请求。
 *
 * 所以：**永远整批传进来，不要逐行调用。**
 */
function decorateBatch (table, rows) {
  if (!rows || !rows.length) return rows;
  // 项目台账：合同额、已收款、应收余额、毛利率等实时汇总值
  if (table === 'projects') {
    // 用批量版：一次查出所有项目的汇总，避免每个项目一套 SQL
    const map = projectStatsMany(rows.map(r => r.id));
    for (const r of rows) Object.assign(r, map[r.id] || {});
    return rows;
  }
  if (table === 'contracts') return decorateContracts(rows);
  if (table === 'schedules') return decorateSchedules(rows);
  if (table === 'invoices') return decorateInvoices(rows);
  return rows;
}

/**
 * 自动关联：把还没填「对应发票」的收付款，按 项目 + 方向（+合同）匹配到发票上。
 * 优先精确到合同，其次同项目；按开票日期从早到晚填，票有余额才挂。
 * 只动 invoice_id 这一个字段，不改金额。
 */
function backfillInvoiceLinks () {
  const pays = db.prepare(`SELECT id, project_id, contract_id, direction, amount, pay_date
    FROM payments WHERE invoice_id IS NULL${tw('', true)} ORDER BY pay_date, id`).all();
  const invs = db.prepare(`SELECT id, project_id, contract_id, direction, total_amount, issue_date FROM invoices WHERE ${activeInvoice()}${tw('', true)}`).all();
  if (!pays.length || !invs.length) return { linked: 0, scanned: pays.length };

  const paid = invoicePaidMap();
  const room = new Map();
  for (const i of invs) room.set(i.id, round2(num(i.total_amount) - (paid.get(i.id) || 0)));

  const idx = (withContract) => {
    const m = new Map();
    for (const i of invs) {
      // key 里放的语义是「这张票能被哪个方向的收付款冲抵」：
      // 销项票(out) 由收款(in) 冲抵，进项票(in) 由付款(out) 冲抵。
      const want = i.direction === 'out' ? 'in' : 'out';
      const k = `${i.project_id}|${want}|${withContract ? (i.contract_id || '') : ''}`;
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(i);
    }
    for (const list of m.values()) list.sort((a, b) => String(a.issue_date).localeCompare(String(b.issue_date)) || a.id - b.id);
    return m;
  };
  const exact = idx(true), loose = idx(false);

  const t = nowISO();
  const stmt = db.prepare('UPDATE payments SET invoice_id = ?, updated_at = ? WHERE id = ? AND invoice_id IS NULL' + tw('', true));
  let linked = 0, skipped = 0, amount = 0;
  // 整批一次事务：中途抛错（磁盘满 / 库被锁）不能留半挂账 ——
  // 否则接口报「失败」，可账已经挂了一半，用户重试又是另一批结果。
  db.exec('BEGIN');
  try {
    for (const p of pays) {
      // ⚠️ 这里**不能**再取反一次。
      // 发票侧的 key 存的是「能被哪个方向的收付款冲抵」，直接拿本条的方向去查即可：
      //   收款(in) → 命中 key 里的 'in' → 销项票(out)，对
      //   付款(out) → 命中 key 里的 'out' → 进项票(in)，对
      // 曾经这里写成 `p.direction === 'in' ? 'out' : 'in'`，跟发票侧各取反一次，
      // 两次取反抵消，结果变成**同方向**配对：收款挂到进项票、付款挂到销项票上，
      // 勾稽数字全废，而且不报错。
      const want = p.direction;
      const cands = (p.contract_id ? exact.get(`${p.project_id}|${want}|${p.contract_id}`) : null)
        || loose.get(`${p.project_id}|${want}|`) || [];
      // 只有"这张票还差的钱 ≥ 这笔款"才挂，避免一张票被挂进超额收款
      const need = num(p.amount);
      const target = cands.find(i => (room.get(i.id) || 0) + 0.005 >= need && need > 0);
      if (!target) { skipped++; continue; }
      if (!stmt.run(target.id, t, p.id).changes) { skipped++; continue; }
      room.set(target.id, round2((room.get(target.id) || 0) - need));
      linked++; amount = round2(amount + need);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  if (linked > 0) dirty.mark('payments');   // 改了 payments.invoice_id → 发票勾稽会变
  return { linked, skipped, amount, scanned: pays.length, invoices: invs.length };
}

/**
 * 发票勾稽汇总。传 projectId 就只看该项目，不传就是全局。
 *
 * 主口径用「总额对总额」：开票总额 vs 收付款总额。
 *   已开票未收 = 开票额 − 已收款（不足 0 就是 0，说明票都收回来了）
 *   已收未开票 = 已收款 − 开票额
 * 这个口径不依赖逐笔关联，填不填都准。
 *
 * 次口径是「逐笔关联」的合计数，只在用户手工挂了「对应发票」时才有值，
 * 用来核对某几张票具体收了多少钱。
 */
function invoiceReconcile (projectId) {
  const pid = projectId ? parseInt(projectId, 10) : null;
  // 拼接规则：pid 存在时已有 WHERE project_id，租户条件用 AND；没有 pid 时租户条件自己带 WHERE。
  // 单机模式 tw 系列全返回空串，SQL 与改前逐字相同。
  const hasW = !!pid;
  const tPayRaw = hasW ? tw('', true) : tw();
  const wInv = 'WHERE ' + activeInvoice() + (pid ? ' AND project_id = ?' : '') + tw('', true);
  const wPay = 'WHERE ' + activeInvoice('i.') + (pid ? ' AND p.project_id = ?' : '') + tw('p.', true) + tw('i.', true);
  const args = pid ? [pid] : [];
  const inv = db.prepare(`SELECT
      COALESCE(SUM(CASE WHEN direction='out' THEN total_amount ELSE 0 END),0) AS out_total,
      COALESCE(SUM(CASE WHEN direction='in'  THEN total_amount ELSE 0 END),0) AS in_total
    FROM invoices ${wInv}`).get(...args);
  const linked = db.prepare(`SELECT
      COALESCE(SUM(CASE WHEN p.direction='in'  THEN p.amount ELSE 0 END),0) AS out_paid,
      COALESCE(SUM(CASE WHEN p.direction='out' THEN p.amount ELSE 0 END),0) AS in_paid,
      COUNT(*) AS linked_count
    FROM payments p JOIN invoices i ON i.id = p.invoice_id ${wPay}`).get(...args);
  const pay = db.prepare(`SELECT
      COALESCE(SUM(CASE WHEN direction='in'  THEN amount ELSE 0 END),0) AS paid_in,
      COALESCE(SUM(CASE WHEN direction='out' THEN amount ELSE 0 END),0) AS paid_out
    FROM payments ${pid ? 'WHERE project_id = ?' : ''}${tPayRaw}`).get(...args);

  const invOut = round2(inv.out_total), invIn = round2(inv.in_total);
  const paidIn = round2(pay.paid_in), paidOut = round2(pay.paid_out);

  return {
    inv_out: invOut, inv_in: invIn,
    // 逐笔关联到的金额（可能为 0，表示还没做逐笔挂账）
    inv_out_paid: round2(linked.out_paid), inv_in_paid: round2(linked.in_paid),
    linked_count: linked.linked_count,
    // 主口径：总额勾稽
    inv_out_unpaid: round2(Math.max(0, invOut - paidIn)),   // 票开了，钱还没收齐
    inv_in_unpaid: round2(Math.max(0, invIn - paidOut)),    // 票收了，钱还没付清
    paid_in_no_inv: round2(Math.max(0, paidIn - invOut)),   // 钱收了，票还没开够
    paid_out_no_inv: round2(Math.max(0, paidOut - invIn)),
    // 开票覆盖度：已开票额占已收款的比例
    inv_cover_rate: paidIn > 0 ? round2(Math.min(100, invOut / paidIn * 100)) : (invOut > 0 ? 100 : 0),
  };
}

/**
 * 批量版项目统计：把「每个项目跑一组查询」改成「每张表一条分组查询」。
 * 单项目版每次 10 条 SQL，400 个项目的总览就是 4000+ 条；
 * 批量版无论多少个项目都固定 8 条。
 * @param {number[]} ids 项目 id 数组
 * @returns {Record<number, object>} projectId -> 统计对象
 */
/**
 * 费用一次性分组：看板三处用量的唯一来源。
 *
 * 以前 expenses（1.5 万行）在一次看板里被扫三遍：
 *   1) 项目统计的「实际成本」（按项目分组）
 *   2) 「无合同的未付费用」（按项目分组，是 1) 的子集，等于白扫一遍）
 *   3) 首页的科目构成 by_expense（把每行 amount 搬进 JS 再累加）
 * 现在一条 GROUP BY project_id, category 全算完：
 *   · 分组行数是「项目 × 科目」（几百到几千），传输量比 1.5 万行小一个量级
 *   · 1) 2) 的 Map 形状与原来完全一致，projectStatsMany 直接复用
 *
 * ⚠️ 不要按 project_id IN (...) 过滤：原来的 by_expense 统计的是**全表**
 *    （包括没挂项目的费用），加了过滤会少算钱。
 */
function expenseRollup () {
  const rows = db.prepare(`SELECT project_id AS pid, category,
      COALESCE(SUM(amount),0) AS amt,
      COALESCE(SUM(amount_ex_tax),0) AS amt_ex,
      COALESCE(SUM(CASE WHEN status='未付' THEN amount ELSE 0 END),0) AS unpaid,
      COALESCE(SUM(CASE WHEN status='未付' AND (contract_id IS NULL OR contract_id = 0)
                        THEN amount ELSE 0 END),0) AS unpaid_nc,
      COUNT(*) AS cnt
    FROM expenses${tw()} GROUP BY project_id, category`).all();

  const E = new Map(), PE = new Map(), byCat = new Map();
  for (const r of rows) {
    const pid = r.pid === null ? null : Number(r.pid);

    const e = E.get(pid) || { pid, cost: 0, cost_ex: 0, unpaid: 0, cnt: 0 };
    e.cost += num(r.amt);
    e.cost_ex += num(r.amt_ex);
    e.unpaid += num(r.unpaid);
    e.cnt += Number(r.cnt) || 0;
    E.set(pid, e);

    const nc = num(r.unpaid_nc);
    if (nc > 0) {
      const p = PE.get(pid) || { pid, v: 0 };
      p.v += nc;
      PE.set(pid, p);
    }

    const k = r.category || '未分类';
    byCat.set(k, (byCat.get(k) || 0) + num(r.amt));
  }

  const byExpense = {};
  for (const [k, v] of byCat) byExpense[k] = round2(v);
  return { E, PE, byExpense };
}

function projectStatsMany (ids, pre) {
  const list = [...new Set((ids || []).map(x => parseInt(x, 10)).filter(Number.isFinite))];
  const out = {};
  if (!list.length) return out;
  const ph = list.map(() => '?').join(',');
  const groupOf = (sql) => {
    const m = new Map();
    for (const r of db.prepare(sql).all(...list)) m.set(Number(r.pid), r);
    return m;
  };

  // 按合同税率逐份折算确认后的最终金额，避免增减项只进入含税统计。
  const C = groupOf(`WITH selected_contracts AS (
      SELECT * FROM contracts WHERE project_id IN (${ph})${tw('', true)}
    ), changed AS (
      SELECT contract_id, SUM(amount_delta) AS delta FROM contract_changes
      WHERE status='已确认' AND contract_id IN (SELECT id FROM selected_contracts)${tw('', true)}
      GROUP BY contract_id
    ), amounts AS (
      SELECT b.*, COALESCE(ch.delta, 0) AS delta,
        CASE WHEN COALESCE(ch.delta,0) = 0 THEN b.amount_ex_tax
          ELSE ROUND(CAST((b.amount + ch.delta) / NULLIF(1.0 + COALESCE(b.tax_rate,0) / 100.0, 0) AS NUMERIC), 2)
        END AS final_ex
      FROM selected_contracts b LEFT JOIN changed ch ON ch.contract_id = b.id
    )
    SELECT c.project_id AS pid,
      COALESCE(SUM(CASE WHEN c.direction='in'  THEN c.amount + c.delta ELSE 0 END),0) AS contract_in,
      COALESCE(SUM(CASE WHEN c.direction='out' THEN c.amount + c.delta ELSE 0 END),0) AS contract_out,
      COALESCE(SUM(CASE WHEN c.direction='in'  THEN c.final_ex ELSE 0 END),0) AS contract_in_ex,
      COALESCE(SUM(CASE WHEN c.direction='out' THEN c.final_ex ELSE 0 END),0) AS contract_out_ex,
      COALESCE(SUM(CASE WHEN c.direction='in'  THEN c.amount ELSE 0 END),0) AS contract_in_base,
      COALESCE(SUM(CASE WHEN c.direction='out' THEN c.amount ELSE 0 END),0) AS contract_out_base,
      COUNT(*) AS contract_count
    FROM amounts c
    GROUP BY c.project_id`);

  const P = groupOf(`SELECT project_id AS pid,
      COALESCE(SUM(CASE WHEN direction='in'  THEN amount ELSE 0 END),0) AS paid_in,
      COALESCE(SUM(CASE WHEN direction='out' THEN amount ELSE 0 END),0) AS paid_out,
      COUNT(*) AS payment_count
    FROM payments WHERE project_id IN (${ph})${tw('', true)} GROUP BY project_id`);

  const I = groupOf(`SELECT project_id AS pid,
      COALESCE(SUM(CASE WHEN direction='out' THEN total_amount ELSE 0 END),0) AS inv_out,
      COALESCE(SUM(CASE WHEN direction='in'  THEN total_amount ELSE 0 END),0) AS inv_in,
      COUNT(*) AS invoice_count
    FROM invoices WHERE project_id IN (${ph}) AND ${activeInvoice()}${tw('', true)} GROUP BY project_id`);

  const M = groupOf(`SELECT project_id AS pid, COALESCE(SUM(amount),0) AS amt, COUNT(*) AS cnt
    FROM materials WHERE project_id IN (${ph})${tw('', true)} GROUP BY project_id`);

  // 费用：两处口径（项目成本、无合同的未付费用）来自同一张表，允许调用方
  // 预先算好一次传进来（看板还要第三处 by_expense，见 expenseRollup）。
  const E = (pre && pre.E) || groupOf(`SELECT project_id AS pid,
      COALESCE(SUM(amount),0) AS cost,
      COALESCE(SUM(amount_ex_tax),0) AS cost_ex,
      COALESCE(SUM(CASE WHEN status='未付' THEN amount ELSE 0 END),0) AS unpaid,
      COUNT(*) AS cnt
    FROM expenses WHERE project_id IN (${ph})${tw('', true)} GROUP BY project_id`);

  const MT = groupOf(`SELECT project_id AS pid, COUNT(*) AS cnt,
      COALESCE(SUM(CASE WHEN status IN ('待处理','处理中') THEN 1 ELSE 0 END),0) AS open,
      COALESCE(SUM(cost),0) AS cost
    FROM maintenance WHERE project_id IN (${ph})${tw('', true)} GROUP BY project_id`);

  // 无合同的未付费用（应付账款里单独一档）
  const PE = (pre && pre.PE) || groupOf(`SELECT project_id AS pid, COALESCE(SUM(amount),0) AS v FROM expenses
    WHERE project_id IN (${ph})${tw('', true)} AND status='未付' AND (contract_id IS NULL OR contract_id = 0)
    GROUP BY project_id`);

  // 发票逐笔挂账：需要 JOIN，单独一条
  const LK = groupOf(`SELECT p.project_id AS pid,
      COALESCE(SUM(CASE WHEN p.direction='in'  THEN p.amount ELSE 0 END),0) AS out_paid,
      COALESCE(SUM(CASE WHEN p.direction='out' THEN p.amount ELSE 0 END),0) AS in_paid,
      COUNT(*) AS linked_count
    FROM payments p JOIN invoices i ON i.id = p.invoice_id
    WHERE p.project_id IN (${ph}) AND ${activeInvoice('i.')}${tw('p.', true)}${tw('i.', true)}
    GROUP BY p.project_id`);

  const EMPTY = {
    contract_in: 0, contract_out: 0, contract_in_ex: 0, contract_out_ex: 0,
    contract_in_base: 0, contract_out_base: 0, contract_count: 0,
    paid_in: 0, paid_out: 0, payment_count: 0,
    inv_out: 0, inv_in: 0, invoice_count: 0,
    amt: 0, cnt: 0, cost: 0, cost_ex: 0, unpaid: 0, v: 0,
    open: 0, out_paid: 0, in_paid: 0, linked_count: 0,
  };

  for (const pid of list) {
    const c = C.get(pid) || EMPTY;
    const p = P.get(pid) || EMPTY;
    const i = I.get(pid) || EMPTY;
    const m = M.get(pid) || EMPTY;
    const e = E.get(pid) || EMPTY;
    const mt = MT.get(pid) || EMPTY;
    const lk = LK.get(pid) || EMPTY;

    const s = {
      contract_in: round2(c.contract_in), contract_out: round2(c.contract_out), contract_count: c.contract_count,
      contract_in_ex: round2(c.contract_in_ex), contract_out_ex: round2(c.contract_out_ex),
      // 原合同额与变更额分开留着，界面上能看出"加了多少"
      contract_in_base: round2(c.contract_in_base), contract_out_base: round2(c.contract_out_base),
      change_in: round2(c.contract_in - c.contract_in_base),
      change_out: round2(c.contract_out - c.contract_out_base),
      paid_in: round2(p.paid_in), paid_out: round2(p.paid_out), payment_count: p.payment_count,
      inv_out: round2(i.inv_out), inv_in: round2(i.inv_in), invoice_count: i.invoice_count,
      material_amount: round2(m.amt), material_count: m.cnt,
      // 实际成本（按「项目费用」录入的实际发生额）
      cost: round2(e.cost), cost_ex: round2(e.cost_ex), cost_unpaid: round2(e.unpaid), expense_count: e.cnt,
      maint_count: mt.cnt, maint_open: mt.open, maint_cost: round2(mt.cost),
    };
    s.receivable = round2(s.contract_in - s.paid_in);
    s.payable = round2(s.contract_out - s.paid_out);
    // 应付账款细分：合同未付 + 无合同的未付费用（避免与合同口径重复计算）
    s.payable_contract = s.payable;
    s.payable_expense = round2((PE.get(pid) || EMPTY).v);
    s.payable = round2(s.payable_contract + s.payable_expense);

    // 发票勾稽（口径与 invoiceReconcile 一致，这里直接用已取到的聚合值算，省两条查询）
    const invOut = s.inv_out, invIn = s.inv_in;
    const outPaid = round2(lk.out_paid), inPaid = round2(lk.in_paid);
    Object.assign(s, {
      inv_out_paid: outPaid, inv_in_paid: inPaid, linked_count: lk.linked_count,
      inv_out_unpaid: round2(Math.max(0, invOut - s.paid_in)),
      inv_in_unpaid: round2(Math.max(0, invIn - s.paid_out)),
      paid_in_no_inv: round2(Math.max(0, s.paid_in - invOut)),
      paid_out_no_inv: round2(Math.max(0, s.paid_out - invIn)),
      inv_cover_rate: s.paid_in > 0 ? round2(Math.min(100, invOut / s.paid_in * 100)) : (invOut > 0 ? 100 : 0),
    });

    // 预计毛利按变更后的不含税合同额计算
    s.gross_profit = round2(s.contract_in_ex - s.contract_out_ex);
    s.gross_rate = s.contract_in_ex > 0 ? round2(s.gross_profit / s.contract_in_ex * 100) : 0;
    // 动态毛利：真账口径（含税收入 − 实际发生成本），随时反映项目赚不赚钱
    s.actual_profit = round2(s.contract_in - s.cost);
    s.actual_rate = s.contract_in > 0 ? round2(s.actual_profit / s.contract_in * 100) : 0;
    // 成本执行：实际成本 vs 支出合同预算
    s.cost_budget = s.contract_out;
    s.cost_over = round2(s.cost - s.contract_out);
    s.cost_used_rate = s.contract_out > 0 ? round2(s.cost / s.contract_out * 100) : 0;
    s.collect_rate = s.contract_in > 0 ? round2(s.paid_in / s.contract_in * 100) : 0;
    s.uninvoiced_out = round2(s.contract_in - s.inv_out);
    out[pid] = s;
  }
  return out;
}

/** 单个项目的统计（内部走批量版，口径完全一致） */
function projectStats (projectId) {
  const pid = parseInt(projectId, 10);
  return projectStatsMany([pid])[pid] || {};
}

function dashboard () {
  const projects = db.prepare(`SELECT id, code, name, status, category, manager, progress, start_date, end_date, client_id FROM projects${tw()} ORDER BY id DESC`).all();
  const clientMap = {};
  for (const r of db.prepare(`SELECT id, name FROM partners${tw()}`).all()) clientMap[r.id] = r.name;

  // 一次算完所有项目的统计（批量版固定 8 条 SQL，不再每个项目跑一遍）
  // 费用只扫一遍：项目成本 / 无合同未付 / 科目构成 三处共用（见 expenseRollup）
  const exp = expenseRollup();
  const statMap = projectStatsMany(projects.map(p => p.id), exp);
  const perProject = projects.map(p => ({ ...p, client_name: clientMap[p.client_id] || '', ...(statMap[p.id] || {}) }));
  const sum = k => round2(perProject.reduce((s, r) => s + num(r[k]), 0));

  const totals = {
    project_count: perProject.length,
    project_active: perProject.filter(p => ['进行中', '未开工', '结算中'].includes(p.status)).length,
    project_done: perProject.filter(p => ['已完工', '已结清', '已归档'].includes(p.status)).length,
    contract_count: perProject.reduce((s, p) => s + p.contract_count, 0),
    contract_in: sum('contract_in'), contract_out: sum('contract_out'),
    contract_in_ex: sum('contract_in_ex'), contract_out_ex: sum('contract_out_ex'),
    contract_in_base: sum('contract_in_base'), contract_out_base: sum('contract_out_base'),
    change_in: sum('change_in'), change_out: sum('change_out'),
    change_count: db.prepare("SELECT COUNT(*) n FROM contract_changes WHERE status='已确认'" + tw('', true)).get().n,
    paid_in: sum('paid_in'), paid_out: sum('paid_out'),
    receivable: sum('receivable'),
    // 应付：合同未付 + 无合同的零星未付费用（两个口径分开统计，别重复加）
    payable: sum('payable'),
    payable_contract: sum('payable_contract'),
    payable_expense: sum('payable_expense'),
    gross_profit: sum('gross_profit'),
    inv_out: sum('inv_out'), inv_in: sum('inv_in'),
    material_amount: sum('material_amount'),
    material_count: perProject.reduce((s, p) => s + p.material_count, 0),
    cost: sum('cost'), cost_ex: sum('cost_ex'), cost_unpaid: sum('cost_unpaid'),
    expense_count: perProject.reduce((s, p) => s + p.expense_count, 0),
    maint_count: perProject.reduce((s, p) => s + p.maint_count, 0),
    maint_open: perProject.reduce((s, p) => s + p.maint_open, 0),
    maint_cost: sum('maint_cost'),
    payment_count: db.prepare('SELECT COUNT(*) n FROM payments' + tw()).get().n,
    invoice_count: db.prepare('SELECT COUNT(*) n FROM invoices WHERE ' + activeInvoice() + tw('', true)).get().n,
    partner_count: db.prepare('SELECT COUNT(*) n FROM partners' + tw()).get().n,
  };
  // 动态毛利：含税收入 − 实际发生成本（真账口径）
  totals.actual_profit = round2(totals.contract_in - totals.cost);
  totals.actual_rate = totals.contract_in > 0 ? round2(totals.actual_profit / totals.contract_in * 100) : 0;
  totals.cost_over = round2(totals.cost - totals.contract_out);
  totals.cost_used_rate = totals.contract_out > 0 ? round2(totals.cost / totals.contract_out * 100) : 0;
  totals.gross_rate = totals.contract_in_ex > 0 ? round2(totals.gross_profit / totals.contract_in_ex * 100) : 0;
  totals.collect_rate = totals.contract_in > 0 ? round2(totals.paid_in / totals.contract_in * 100) : 0;
  totals.uninvoiced_out = round2(totals.contract_in - totals.inv_out);
  // 发票勾稽（全局）
  Object.assign(totals, invoiceReconcile(null));

  const byStatus = {};
  for (const p of perProject) byStatus[p.status] = (byStatus[p.status] || 0) + 1;

  const byCategory = {};
  const catTokens = (v) => {
    const list = String(v || '').split(',').map(s => s.trim()).filter(Boolean);
    return list.length ? list : ['未分类'];
  };
  for (const p of perProject) {
    // 一个项目可能涉及多个子系统，逐个计入；
    // 因此这张图的合计会大于总合同额，界面上要说明清楚
    for (const k of catTokens(p.category)) {
      byCategory[k] = byCategory[k] || { count: 0, contract_in: 0, gross_profit: 0 };
      byCategory[k].count++;
      byCategory[k].contract_in = round2(byCategory[k].contract_in + p.contract_in);
      byCategory[k].gross_profit = round2(byCategory[k].gross_profit + p.gross_profit);
    }
  }

  const monthly = db.prepare(`SELECT substr(pay_date,1,7) AS ym,
      COALESCE(SUM(CASE WHEN direction='in'  THEN amount ELSE 0 END),0) AS inflow,
      COALESCE(SUM(CASE WHEN direction='out' THEN amount ELSE 0 END),0) AS outflow
    FROM payments WHERE pay_date IS NOT NULL AND pay_date <> ''${tw('', true)}
    GROUP BY ym ORDER BY ym DESC LIMIT 12`).all().reverse();

  const t = today();
  const topReceivable = perProject.filter(p => p.receivable > 0)
    .sort((a, b) => b.receivable - a.receivable).slice(0, 10);
  const overdue = perProject.filter(p => p.receivable > 0 && p.end_date && p.end_date < t)
    .sort((a, b) => String(a.end_date).localeCompare(String(b.end_date)));
  const thisMonth = t.slice(0, 7);
  // ⚠️ 以前是 `WHERE direction='in' AND substr(pay_date,1,7)=?`：
  //    对 pay_date 套函数 → idx_payments_pay_date 用不上，每次全表扫 4 万行（实测 26-28ms）。
  //    改成半开区间 [月初, 下月初)，完全等价（pay_date 已统一成 YYYY-MM-DD），
  //    但能走索引，只扫当月那几百行。
  const monthStart = thisMonth + '-01';
  const monthEnd = (() => {
    const [y, m] = thisMonth.split('-').map(Number);
    const ny = m === 12 ? y + 1 : y;
    const nm = m === 12 ? 1 : m + 1;
    return `${ny}-${String(nm).padStart(2, '0')}-01`;
  })();
  const monthIn = db.prepare(`SELECT COALESCE(SUM(amount),0) v FROM payments
    WHERE direction='in' AND pay_date >= ? AND pay_date < ?${tw('', true)}`).get(monthStart, monthEnd).v;
  const monthOut = db.prepare(`SELECT COALESCE(SUM(amount),0) v FROM payments
    WHERE direction='out' AND pay_date >= ? AND pay_date < ?${tw('', true)}`).get(monthStart, monthEnd).v;

  // ---- 收付款计划：节点冲抵、逾期预警、未来 6 个月排期 ----
  // 只取 7 个窄列：s.* 里除了这些，唯一多出来的 project_code 全文件零消费；
  // 两个 LEFT JOIN 只是为了名字，而名字只在截断后的十几行里用得到 ——
  // 改成"扫完再补名字"，6000 行不用每行回表两次。
  const schedRows = db.prepare(`SELECT s.id, s.project_id, s.contract_id, s.direction,
      s.phase, s.due_date, s.amount
    FROM schedules s${tw('s.')}`).all();
  {
    // 名字补全。LEFT JOIN 未命中时是 NULL，这里也必须是 null ——
    // undefined 会被 JSON.stringify 直接丢掉，前端与基线比对都会判定成"字段消失"。
    const pName = new Map(projects.map(p => [p.id, p.name]));
    const cName = new Map(db.prepare(`SELECT id, name FROM contracts${tw()}`).all()
      .map(c => [c.id, c.name]));
    for (const r of schedRows) {
      r.project_name = pName.has(r.project_id) ? pName.get(r.project_id) : null;
      r.contract_name = cName.has(r.contract_id) ? cName.get(r.contract_id) : null;
    }
  }
  const allSched = decorateSchedules(schedRows, allocationFromRows(schedRows));
  const sIn = allSched.filter(r => r.direction === 'in');
  const sOut = allSched.filter(r => r.direction === 'out');
  const sumBy = (arr, k) => round2(arr.reduce((s, r) => s + num(r[k]), 0));
  const schedTotals = {
    node_count: allSched.length,
    plan_in: sumBy(sIn, 'amount'), plan_out: sumBy(sOut, 'amount'),
    paid_in: sumBy(sIn, 'paid_amount'), paid_out: sumBy(sOut, 'paid_amount'),
    overdue_in: sumBy(sIn.filter(r => r.state === '已逾期'), 'remaining'),
    overdue_out: sumBy(sOut.filter(r => r.state === '已逾期'), 'remaining'),
    overdue_count: allSched.filter(r => r.state === '已逾期').length,
  };
  schedTotals.remaining_in = round2(schedTotals.plan_in - schedTotals.paid_in);
  schedTotals.remaining_out = round2(schedTotals.plan_out - schedTotals.paid_out);

  const overdueSchedules = allSched.filter(r => r.state === '已逾期')
    .sort((a, b) => String(a.due_date).localeCompare(String(b.due_date)))
    .map(r => ({
      id: r.id, project_id: r.project_id, project_name: r.project_name, contract_name: r.contract_name,
      direction: r.direction, phase: r.phase, due_date: r.due_date, amount: round2(r.amount),
      paid_amount: r.paid_amount, remaining: r.remaining, overdue_days: r.overdue_days,
    }));

  const upcoming = [];
  const baseDate = new Date(Number(t.slice(0, 4)), Number(t.slice(5, 7)) - 1, 1);
  for (let i = 0; i < 6; i++) {
    const d = new Date(baseDate.getFullYear(), baseDate.getMonth() + i, 1);
    const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    const inMonth = allSched.filter(r => String(r.due_date || '').slice(0, 7) === ym);
    upcoming.push({
      ym,
      plan_in: round2(inMonth.filter(r => r.direction === 'in').reduce((s, r) => s + num(r.amount), 0)),
      plan_out: round2(inMonth.filter(r => r.direction === 'out').reduce((s, r) => s + num(r.amount), 0)),
      unpaid_in: round2(inMonth.filter(r => r.direction === 'in').reduce((s, r) => s + num(r.remaining), 0)),
      unpaid_out: round2(inMonth.filter(r => r.direction === 'out').reduce((s, r) => s + num(r.remaining), 0)),
    });
  }

  // ---- 待办提醒 & 到期预警：把"要人去干活"的信号集中起来 ----
  const dayDiff = (d) => Math.round((new Date(d + 'T00:00:00') - new Date(t + 'T00:00:00')) / 86400000);
  const openSched = allSched.filter(r => num(r.remaining) > 0.005 && r.due_date);
  const dueSoon = openSched
    .map(r => ({ ...r, days: dayDiff(r.due_date) }))
    .filter(r => r.days >= 0 && r.days <= 30)
    .sort((a, b) => a.days - b.days)
    .map(r => ({
      id: r.id, project_id: r.project_id, project_name: r.project_name, contract_name: r.contract_name,
      direction: r.direction, phase: r.phase, due_date: r.due_date, days: r.days,
      amount: round2(r.amount), remaining: r.remaining,
    }));
  const dueBucket = (lo, hi) => {
    const list = dueSoon.filter(r => r.days >= lo && r.days <= hi);
    return { count: list.length, amount: round2(list.reduce((s, r) => s + num(r.remaining), 0)) };
  };
  // 质保金到期（未来 90 天）：一笔钱躺在那儿等着去收/去退
  const warrantyDue = openSched
    .map(r => ({ ...r, days: dayDiff(r.due_date) }))
    .filter(r => r.phase === '质保金' && r.days >= 0 && r.days <= 90)
    .sort((a, b) => a.days - b.days)
    .map(r => ({
      id: r.id, project_id: r.project_id, project_name: r.project_name,
      direction: r.direction, due_date: r.due_date, days: r.days, remaining: r.remaining,
    }));

  const reminders = [];
  const overdueIn = overdueSchedules.filter(r => r.direction === 'in');
  const overdueOut = overdueSchedules.filter(r => r.direction === 'out');
  if (overdueIn.length) {
    reminders.push({
      level: 'danger', kind: 'overdue_in', count: overdueIn.length,
      amount: round2(overdueIn.reduce((s, r) => s + num(r.remaining), 0)),
      title: `${overdueIn.length} 个收款节点已逾期`,
      detail: `最久的已逾期 ${Math.max(...overdueIn.map(r => r.overdue_days || 0))} 天`,
      href: '#/t/schedules',
    });
  }
  if (overdueOut.length) {
    reminders.push({
      level: 'danger', kind: 'overdue_out', count: overdueOut.length,
      amount: round2(overdueOut.reduce((s, r) => s + num(r.remaining), 0)),
      title: `${overdueOut.length} 个付款节点已逾期`,
      detail: `该付没付，注意供应商关系`,
      href: '#/t/schedules',
    });
  }
  const b7 = dueBucket(0, 7);
  if (b7.count) {
    reminders.push({
      level: 'warn', kind: 'due_7', count: b7.count, amount: b7.amount,
      title: `7 天内有 ${b7.count} 笔收付款到期`,
      detail: '提前准备资金 / 催款', href: '#/t/schedules',
    });
  }
  const b30 = dueBucket(8, 30);
  if (b30.count) {
    reminders.push({
      level: 'info', kind: 'due_30', count: b30.count, amount: b30.amount,
      title: `30 天内有 ${b30.count} 笔收付款到期`,
      detail: '可提前排资金计划', href: '#/t/schedules',
    });
  }
  if (warrantyDue.length) {
    reminders.push({
      level: 'info', kind: 'warranty', count: warrantyDue.length,
      amount: round2(warrantyDue.reduce((s, r) => s + num(r.remaining), 0)),
      title: `90 天内 ${warrantyDue.length} 笔质保金到期`,
      detail: '到期即可申请退回 / 需按期退还', href: '#/t/schedules',
    });
  }
  // 竣工已过、钱还没收齐的项目
  const doneUnpaid = perProject.filter(p => p.receivable > 0 && p.end_date && p.end_date < t);
  if (doneUnpaid.length) {
    reminders.push({
      level: 'danger', kind: 'done_unpaid', count: doneUnpaid.length,
      amount: round2(doneUnpaid.reduce((s, p) => s + num(p.receivable), 0)),
      title: `${doneUnpaid.length} 个项目已竣工但款未收齐`,
      detail: `合计应收 ${round2(doneUnpaid.reduce((s, p) => s + num(p.receivable), 0)).toLocaleString()} 元`,
      href: '#/t/projects',
    });
  }
  if (totals.maint_open) {
    reminders.push({
      level: 'warn', kind: 'maint', count: totals.maint_open,
      amount: round2(totals.maint_cost), title: `${totals.maint_open} 单售后待处理`,
      detail: '质保期内响应慢了影响口碑', href: '#/t/maintenance',
    });
  }
  // 发票勾稽：税务上要盯的两件事
  if (totals.inv_out_unpaid > 0.005) {
    reminders.push({
      level: 'warn', kind: 'inv_unpaid', amount: totals.inv_out_unpaid,
      title: `已开票未收款 ${round2(totals.inv_out_unpaid).toLocaleString()} 元`,
      detail: '票开出去了，钱还没到账', href: '#/t/invoices',
    });
  }
  if (totals.paid_in_no_inv > 0.005) {
    reminders.push({
      level: 'info', kind: 'no_inv', amount: totals.paid_in_no_inv,
      title: `已收款未开票 ${round2(totals.paid_in_no_inv).toLocaleString()} 元`,
      detail: '钱到了票没开，注意税务申报口径', href: '#/t/invoices',
    });
  }
  // 无合同的零星费用还没付：这也是要还的钱，别漏了
  if (totals.payable_expense > 0.005) {
    reminders.push({
      level: 'info', kind: 'exp_unpaid', amount: totals.payable_expense,
      title: `零星费用未付 ${round2(totals.payable_expense).toLocaleString()} 元`,
      detail: '没有合同的报销/人工等，已计入应付', href: '#/t/expenses',
    });
  }
  reminders.sort((a, b) => ({ danger: 0, warn: 1, info: 2 }[a.level] - { danger: 0, warn: 1, info: 2 }[b.level]));

  // ---- 账龄分析：未收清的收付款节点按计划日期分档 ----
  const AGING_KEYS = ['未到期', '1-30', '31-60', '61-90', '90+'];
  const bucketOf = (days) => {
    if (days <= 0) return '未到期';
    if (days <= 30) return '1-30';
    if (days <= 60) return '31-60';
    if (days <= 90) return '61-90';
    return '90+';
  };
  const agingFor = (dir) => {
    const out = {};
    for (const k of AGING_KEYS) out[k] = { count: 0, amount: 0 };
    for (const r of allSched) {
      if (r.direction !== dir || num(r.remaining) <= 0.005) continue;
      const days = r.due_date ? Math.round((new Date(t) - new Date(r.due_date)) / 86400000) : 0;
      const k = bucketOf(days);
      out[k].count++;
      out[k].amount = round2(out[k].amount + num(r.remaining));
    }
    return out;
  };
  const topOverdue = allSched
    .filter(r => num(r.remaining) > 0.005 && r.due_date && r.due_date < t)
    .map(r => ({
      id: r.id, project_id: r.project_id, project_name: r.project_name, contract_name: r.contract_name,
      direction: r.direction, phase: r.phase, due_date: r.due_date,
      remaining: round2(r.remaining),
      days: Math.round((new Date(t) - new Date(r.due_date)) / 86400000),
    }))
    .sort((a, b) => b.days - a.days)
    .slice(0, 12);

  // ---- 费用科目分布（成本结构） ----
  const byExpense = exp.byExpense;

  // ⚠️ 列表类字段一律截断后再返回。
  //
  // 首页只用得到「有多少条、合计多少钱」，明细要看就跳去对应列表页翻。
  // 但这里原来把 1450 条逾期项目、上千条逾期节点整包塞进响应：
  // 3000 个项目的库实测响应体 2.5 MB，其中 1.4 MB 是没人用的 overdue 数组。
  // 局域网也不便宜 —— 浏览器要解析 2.5 MB JSON，首屏明显变慢。
  // 全量数据仍然参与上面的合计与提醒计算，只是不再往外发。
  const TOP_N = 20;
  return {
    today: t, this_month: thisMonth,
    month_in: round2(monthIn), month_out: round2(monthOut),
    totals, by_status: byStatus, by_category: byCategory, by_expense: byExpense,
    monthly,
    top_receivable: topReceivable,
    overdue: overdue.slice(0, TOP_N), overdue_count: overdue.length,
    schedules: {
      totals: schedTotals,
      overdue: overdueSchedules.slice(0, TOP_N), overdue_count: overdueSchedules.length,
      upcoming, month: upcoming[0],
      due_soon: dueSoon.slice(0, TOP_N), due_soon_count: dueSoon.length,
      buckets: { d7: b7, d30: b30 },
      warranty_due: warrantyDue.slice(0, TOP_N), warranty_count: warrantyDue.length,
    },
    aging: { receivable: agingFor('in'), payable: agingFor('out'), top_overdue: topOverdue },
    reminders,
    // ---- 首页 2.0（管理系统风格）新增数据块 ----
    week: weekFlows(t),
    new_contract: contractFlows(t),
    extra: extraStats(t, thisMonth, allSched),
    collect_rank: collectRank(statMap),
  };
}

/** 本周（周一起算）收付款合计 —— 数据统计卡的「本周」tab 用 */
function weekFlows (t) {
  const d = new Date(t + 'T00:00:00');
  const dow = (d.getDay() + 6) % 7;           // 周一=0
  const mon = new Date(d.getTime() - dow * 86400000);
  const monISO = `${mon.getFullYear()}-${String(mon.getMonth() + 1).padStart(2, '0')}-${String(mon.getDate()).padStart(2, '0')}`;
  const r = db.prepare(`SELECT
      COALESCE(SUM(CASE WHEN direction='in'  THEN amount ELSE 0 END),0) AS in_w,
      COALESCE(SUM(CASE WHEN direction='out' THEN amount ELSE 0 END),0) AS out_w
    FROM payments WHERE pay_date >= ? AND pay_date <= ?${tw('', true)}`).get(monISO, t);
  return { in: round2(r.in_w), out: round2(r.out_w) };
}

/**
 * 本月 / 上月 / 本周「新签收入合同额」—— 按签订日期直接查库。
 * 数据统计卡第一个大数字（新增合同额）用它：以前「本周」没有这个口径，切过去时第一个
 * 大数字只能临时换成收款（四个数字的含义跟着 tab 漂移），而「本月」又错用了合同总额，
 * 和右边「总合同额」显示同一个数。现在两个 tab 同一套算法，口径不随 tab 变。
 * 注：不走快照环比（mom）—— 月初 ensureMonthly 会用当时的实时数补记上月末快照，
 * 刚装好的机器上它等于当前值，「本月新增」算出来是 0，反而误导。
 */
function contractFlows (t) {
  const sum = (from, to) => round2(db.prepare(`SELECT COALESCE(SUM(amount),0) v FROM contracts
    WHERE direction='in' AND sign_date >= ? AND sign_date <= ?${tw('', true)}`).get(from, to).v);
  const ym = t.slice(0, 7);
  const [y, m] = ym.split('-').map(Number);
  const prev = new Date(y, m - 2, 1);
  const prevYm = `${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, '0')}`;
  const d = new Date(t + 'T00:00:00');
  const mon = new Date(d.getTime() - ((d.getDay() + 6) % 7) * 86400000);
  const monISO = `${mon.getFullYear()}-${String(mon.getMonth() + 1).padStart(2, '0')}-${String(mon.getDate()).padStart(2, '0')}`;
  // '-31' 只是上界：sign_date 是 YYYY-MM-DD 文本，字典序比较天然覆盖 28/29/30 天的月份
  return {
    month: sum(ym + '-01', ym + '-31'),
    prev_month: sum(prevYm + '-01', prevYm + '-31'),
    week: sum(monISO, t),
  };
}

/** 六个小指标里没有现成值的几个：管理人员 / 本月新增项目 / 待办事项数 */
/**
 * @param schedRows 已计算好的计划节点（dashboard 里 allSched 就是），用来数"未收款的收入计划"
 *
 * ⚠️ 待办数以前是这么写的：
 *      SELECT COUNT(*) FROM schedules WHERE remaining > 0.005 AND direction='in'
 *    `remaining` 是**虚拟列**（schema.js 里 virtual:true，由 payments 冲抵算出来），
 *    库里根本没有这一列 → prepare 阶段就抛 "no such column"，
 *    外层 `catch {}` 把它连同维修单、未回款发票两个子查询一起吞掉。
 *    结果：首页"待办事项"长期恒为 0，而且一声不响。
 *    现在节点数由调用方传进来（同一份数据、同一套冲抵口径），SQL 里不再出现 remaining。
 */
function extraStats (t, thisMonth, schedRows) {
  let staff = 0, newProjects = 0, todoCount = 0;
  try { staff = db.prepare("SELECT COUNT(*) c FROM users WHERE status='启用'" + tw('', true)).get().c; } catch (e) { warnOnce('extra.staff', e); }
  try { newProjects = db.prepare("SELECT COUNT(*) c FROM projects WHERE substr(created_at,1,7)=?" + tw('', true)).get(thisMonth).c; } catch (e) { warnOnce('extra.new_projects', e); }
  try {
    const r = db.prepare(`SELECT
        (SELECT COUNT(*) FROM maintenance WHERE status <> '已完成' AND status <> '已关闭'${tw('', true)}) AS b,
        (SELECT COUNT(*) FROM invoices WHERE direction='out' AND status='未回款'${tw('', true)}) AS c
      `).get();
    // 与「收付款计划」页、账龄分析同一套口径：direction='in' 且还有未收金额
    const a = (schedRows || []).filter(r2 => r2.direction === 'in' && num(r2.remaining) > 0.005).length;
    todoCount = a + (r.b || 0) + (r.c || 0);
  } catch (e) { warnOnce('extra.todo_count', e); }
  return { staff, new_projects: newProjects, todo_count: todoCount };
}

/** 项目回款率排行 Top5（回款率 = 已收款 / 收入合同额，只统计有合同额的项目） */
/**
 * 回款率 Top5。
 *
 * ⚠️ 这里必须复用 projectStatsMany 的统计，不要自己再写一套 SQL。
 * 曾经这里是一条独立的聚合：
 *   `SELECT project_id, SUM(amount) AS paid_in FROM payments GROUP BY project_id`
 * 两个问题：
 *   1) 没有 `WHERE direction='in'` —— 把「付款」也加进了「已收款」。
 *      一个项目收 100 万、付 80 万，排行榜显示回款率 180%（还被封顶成 100%），
 *      而项目台账里的回款率是 100 万/合同额。同一份数据两个页面两个数。
 *   2) 合同额没算已确认的合同变更，跟台账口径又差一截。
 * 现在统一从 projectStatsMany 取，口径永远一致。
 */
function collectRank (statMapIn) {
  const rows = db.prepare(`SELECT id, name FROM projects${tw()}`).all();
  if (!rows.length) return [];
  // 看板里已经算过一遍「全项目统计」（statMap），直接复用 —— 再来一遍就是 8 条聚合白跑。
  // 只在独立调用（没有现成统计）时才自己算，保证这个函数单独用也是对的。
  // ⚠️ 不能顺手把 dashboard 的 perProject 传进来：那是 ORDER BY id DESC，
  //    这里是 rowid 升序，回款率并列时的先后会变（逐字节比对会红）。
  const statMap = statMapIn || projectStatsMany(rows.map(r => r.id));
  return rows
    .map(r => {
      const s = statMap[r.id] || {};
      return { id: r.id, name: r.name, rate: round2(num(s.collect_rate)), contract_in: num(s.contract_in), paid_in: num(s.paid_in) };
    })
    .filter(r => r.contract_in > 0)
    .sort((a, b) => b.rate - a.rate || b.paid_in - a.paid_in)
    .slice(0, 5);
}
/** 按账号权限过滤总览数据：看不到的模块，对应数字直接不给 */
function dashboardFor (perms) {
  if (!perms || perms.all) return dashboard();
  const can = t => perms.read && perms.read.includes(t);
  const d = dashboard();

  // 合同相关：没有合同读权，合同额/毛利/成本构成全都不给
  if (!can('contracts')) {
    for (const k of ['contract_count', 'contract_in', 'contract_out', 'contract_in_ex', 'contract_out_ex',
      'gross_profit', 'gross_rate', 'uninvoiced_out', 'cost_over', 'cost_used_rate']) d.totals[k] = null;
    d.by_category = {};
    d.top_receivable = [];
    d.overdue = [];
  }
  // 收付款：没有读权，资金流/回款/应收应付全不给
  if (!can('payments')) {
    for (const k of ['paid_in', 'paid_out', 'receivable', 'payable', 'payable_contract', 'collect_rate']) d.totals[k] = null;
    // ⚠️ month_in / month_out 是**顶层**字段，不在 totals 里。
    // 原来把它们写进 d.totals[k] 等于什么都没做 —— 没有收付款读权限的账号
    // 照样能在首页看到「本月已回款 X 万」，金额直接泄漏。
    d.month_in = null;
    d.month_out = null;
    d.monthly = [];
  }
  // 收付款计划：计划、账龄、逾期清单
  if (!can('schedules')) {
    d.schedules = { totals: {}, overdue: [], upcoming: [], month: null, due_soon: [], buckets: {}, warranty_due: [] };
    d.aging = { receivable: {}, payable: {}, top_overdue: [] };
  }
  // 待办提醒：按内容所依赖的模块逐条过滤。
  // 每条提醒的「标题」里就直接写了金额，所以依赖要写全 ——
  // 比如 done_unpaid 的金额是 合同额−已回款 算出来的，缺任一权限都不能给。
  if (Array.isArray(d.reminders)) {
    const need = {
      overdue_in: 'schedules', overdue_out: 'schedules', due_7: 'schedules',
      due_30: 'schedules', warranty: 'schedules',
      done_unpaid: ['contracts', 'payments'],
      maint: 'maintenance',
      inv_unpaid: ['invoices', 'payments'],
      no_inv: ['invoices', 'payments'],
      exp_unpaid: 'expenses',
    };
    d.reminders = d.reminders.filter(r => {
      const req = need[r.kind] || 'projects';
      return Array.isArray(req) ? req.every(can) : can(req);
    });
  }
  // 项目费用：实际成本/动态毛利/科目构成
  if (!can('expenses')) {
    for (const k of ['cost', 'cost_ex', 'cost_unpaid', 'expense_count', 'actual_profit', 'actual_rate', 'payable_expense']) d.totals[k] = null;
    d.by_expense = {};
  }
  // 发票。注意 inv_out_unpaid / paid_in_no_inv 是「发票 − 收付款」算出来的派生值，
  // 只要发票或收付款任一没有读权就必须一起屏蔽，否则金额会漏出去。
  if (!can('invoices')) {
    for (const k of ['inv_out', 'inv_in', 'inv_out_unpaid', 'inv_in_unpaid', 'uninvoiced_out']) d.totals[k] = null;
  }
  if (!can('invoices') || !can('payments')) {
    d.totals.paid_in_no_inv = null;
    d.totals.paid_out_no_inv = null;
    d.totals.inv_cover_rate = null;
  }
  // 材料 / 售后 / 项目 / 往来单位：只影响计数
  if (!can('materials')) d.totals.material_count = null, d.totals.material_amount = null;
  if (!can('maintenance')) { d.totals.maint_count = null; d.totals.maint_open = null; d.totals.maint_cost = null; }
  if (!can('projects')) { d.totals.project_count = null; d.totals.project_active = null; d.totals.project_done = null; d.by_status = {}; }
  // ---- 首页 2.0 新数据块：沿用同样的权限口径 ----
  if (!can('payments')) d.week = null;
  if (!can('contracts')) d.new_contract = null;
  if (!can('projects')) d.collect_rank = [];
  if (!can('payments') || !can('invoices')) d.extra = { ...d.extra, todo_count: null };
  return d;
}

function projectDetail (id) {
  const p = readRow('projects', id);
  if (!p) return null;
  const pid = parseInt(id, 10);
  // 子表查询也要隔离：项目本身是本租户的（getRow 已按租户校验），
  // 但子表行万一有历史脏数据跨了租户，这里不带条件就会把它们一并带出去。
  const tCond = tenantCtx.scope('t.');
  const tSuffix = tCond ? ` AND ${tCond}` : '';
  const q = (table, order) => {
    const { cols, from } = selectSQL(table);
    return db.prepare(`SELECT ${cols.join(', ')} FROM ${from} WHERE t.project_id = ?${tSuffix} ORDER BY ${order}`).all(pid);
  };
  const sched = (() => {
    const { cols, from } = selectSQL('schedules');
    return db.prepare(`SELECT ${cols.join(', ')} FROM ${from} WHERE t.project_id = ?${tSuffix} ORDER BY t.direction, t.due_date, t.id`).all(pid);
  })();
  decorateSchedules(sched, allocationFromRows(sched, pid));
  const inv = q('invoices', 't.issue_date DESC, t.id DESC');
  decorateInvoices(inv, pid);
  const stats = projectStats(pid);
  Object.assign(p, stats);
  return {
    project: p,
    contracts: decorateContracts(q('contracts', 't.direction ASC, t.id DESC')),
    schedules: sched,
    payments: q('payments', 't.pay_date DESC, t.id DESC'),
    invoices: inv,
    expenses: q('expenses', 't.expense_date DESC, t.id DESC'),
    materials: q('materials', 't.id DESC'),
    maintenance: q('maintenance', 't.report_date DESC, t.id DESC'),
    stats: { ...stats, schedule: summarizeSchedules(sched) },
  };
}

// ---------------- 示例数据 ----------------
const DEMO_PREFIX = 'DEMO-';

function clearDemo () {
  const res = {};
  db.exec('BEGIN');
  try {
    const r = clearDemoInner();
    db.exec('COMMIT');
    if (Object.keys(r || {}).length) dirty.mark('*');   // 跨十几张表，说不清就全算脏
    return r;
  } catch (e) { db.exec('ROLLBACK'); return { error: e.message }; }
}

/**
 * 清掉示例数据（**不带自己的事务**）。
 *
 * 抽出来是为了让「清空 + 重建」能包在**同一个事务**里：
 * 以前是先 clear（一次事务）再 seed（另一次事务），两次之间有个空窗，
 * 别的请求撞进来就会看到「示例数据全没了」—— 实测偶发把 materials 读成 0，
 * 查了很久才知道是时序问题而不是数据真的丢了。
 */
function clearDemoInner () {
  const res = {};
  try {
    // 示例的收付款计划节点必须先清掉。
    //
    // 这里不能只看 schedules.is_demo —— 示例计划节点是 generatePlan() 生成的，
    // 走的是普通插入路径、没带 is_demo 标记，于是：
    //   「清空示例数据」清不掉它们 → 反复补写示例数据就不断累积
    //   （实测累积到 4 份 / 84 个节点，把账龄从 945 万撑到 3504 万）
    // 所以改成按「归属哪个示例项目/合同」删，不管它自己标没标。
    const demoPids = db.prepare('SELECT id FROM projects WHERE is_demo = 1').all().map(r => r.id);
    const demoCids = db.prepare('SELECT id FROM contracts WHERE is_demo = 1').all().map(r => r.id);
    let sched = Number(db.prepare('DELETE FROM schedules WHERE is_demo = 1').run().changes);
    if (demoCids.length) {
      sched += Number(db.prepare(
        `DELETE FROM schedules WHERE contract_id IN (${demoCids.map(() => '?').join(',')})`).run(...demoCids).changes);
    }
    if (demoPids.length) {
      sched += Number(db.prepare(
        `DELETE FROM schedules WHERE project_id IN (${demoPids.map(() => '?').join(',')})`).run(...demoPids).changes);
    }
    res.schedules = sched;
    // 这里是「示例数据涉及的全部子表」。
    //
    // 原来这张清单只有 4 张（materials/invoices/payments/contracts），
    // 而 seed() 实际写 6 张 —— 漏了 expenses（12 条）和 maintenance（3 条）。
    // 后果不是"多留几条垃圾"这么轻：projects 那行删完之后，这些费用的
    // project_id 就指向了不存在的项目，成了永远查不到、也永远删不掉的孤儿。
    // 而且仪表盘的费用/维保合计是按 project_id 关联算的（perProject.reduce），
    // 孤儿行不进合计 —— 所以每重播一次就静默多 15 行，界面上一点异常都看不出来。
    // 实测一个反复重播的测试库：费用 852 行、维保 213 行，全是谁也看不见的残留。
    //
    // 加表时必须同步加到这里，且**必须在删 projects 之前**执行完。
    for (const t of ['materials', 'invoices', 'payments', 'expenses', 'maintenance', 'contract_changes', 'contracts']) {
      res[t] = Number(db.prepare('DELETE FROM ' + t + ' WHERE is_demo = 1').run().changes);
    }
    res.projects = Number(db.prepare('DELETE FROM projects WHERE is_demo = 1').run().changes);
    // 清理不再被引用的示例单位
    res.partners = 0;
    for (const r of db.prepare('SELECT id FROM partners WHERE is_demo = 1').all()) {
      const used =
        db.prepare('SELECT COUNT(*) n FROM projects WHERE client_id = ?').get(r.id).n +
        db.prepare('SELECT COUNT(*) n FROM contracts WHERE partner_id = ?').get(r.id).n +
        db.prepare('SELECT COUNT(*) n FROM invoices WHERE partner_id = ?').get(r.id).n +
        db.prepare('SELECT COUNT(*) n FROM materials WHERE supplier_id = ?').get(r.id).n;
      if (used === 0) { db.prepare('DELETE FROM partners WHERE id = ?').run(r.id); res.partners++; }
    }
    return res;
  } catch (e) { return { error: e.message }; }
}

/**
 * 清空并重建示例数据 —— **一个事务里做完**。
 *
 * 为什么要它：以前端点是先 clear 再 seed，两次独立事务，中间有极短空窗；
 * 并发请求撞进去就会读到「空库」。实测偶发把 materials 读成 0。
 * 包成一个事务之后，外部要么看到旧数据、要么看到完整的新数据，不存在中间态。
 */
/**
 * 清空并重建示例数据。
 *
 * ⚠️ **不能包在一个事务里**：seed() 内部会调 generatePlan()，而那个函数
 * 自己管 BEGIN/COMMIT。外层再套事务会直接报
 * "cannot start a transaction within a transaction"，导致整个补写接口失效
 * （返回 200 但其实什么都没做）—— 这个坑我踩过。
 *
 * 所以顺序仍是「先清后写」两次写。中间那个空窗由调用方兜：
 * test-auth 的 ensureDemoData 会**播完再校验、不齐重试**。
 */
function reseedDemo () {
  const removed = clearDemo();
  if (removed && removed.error) return { error: removed.error };
  const r = seed(true);
  return { ...(r || {}), removed };
}

function seed (force) {
  // force=true 时无视「已有项目」直接补写示例数据（测试套件依赖示例数据，
  // 用户清空示例之后需要能补回来）。写进去的记录都是 is_demo=1，不影响真实数据。
  if (!force && db.prepare('SELECT COUNT(*) n FROM projects').get().n > 0) return { seeded: false };
  const ts = nowISO();
  const ins = (t, obj) => {
    const row = applyDerived(t, sanitize(t, obj), new Set(Object.keys(obj)));
    const keys = Object.keys(row);
    const info = db.prepare(`INSERT INTO ${t} (${keys.join(',')}, is_demo, created_at, updated_at) VALUES (${keys.map(() => '?').join(',')}, 1, ?, ?)`)
      .run(...keys.map(k => row[k]), ts, ts);
    dirty.mark(t);
    return Number(info.lastInsertRowid);
  };

  const pa = {
    hospital: ins('partners', { name: '市第一人民医院', type: '甲方', short_name: '市一院', contact: '陈主任', phone: '0571-88001234', tax_no: '12330100MB1A2B3C4D', address: '本市高新区文一西路 1000 号', remark: '财政资金项目，付款需走审计流程。' }),
    chengjian: ins('partners', { name: '城建集团置业有限公司', type: '甲方', short_name: '城建置业', contact: '刘经理', phone: '0571-86005678', tax_no: '91330100MA2XXXXX0K', address: '本市上城区解放东路 58 号' }),
    hikvision: ins('partners', { name: '杭州海康威视数字技术股份有限公司', type: '供应商', short_name: '海康威视', contact: '王销售', phone: '13800000001', tax_no: '913301007377795721' }),
    dahua: ins('partners', { name: '浙江大华技术股份有限公司', type: '供应商', short_name: '大华', contact: '赵销售', phone: '13800000002' }),
    hengtong: ins('partners', { name: '江苏亨通线缆科技有限公司', type: '供应商', short_name: '亨通线缆', contact: '孙经理', phone: '13800000003' }),
    zhongjian: ins('partners', { name: '中建八局智能工程分公司', type: '分包商', short_name: '中建八局', contact: '周工', phone: '13800000004' }),
    jianli: ins('partners', { name: '华信工程监理有限公司', type: '监理', contact: '吴总监', phone: '13800000005' }),
  };

  const p1 = ins('projects', { code: 'DEMO-2026-001', name: '市第一人民医院新院区智能化弱电工程', client_id: pa.hospital, category: '综合布线,安防监控,门禁一卡通,机房工程', status: '进行中', manager: '张伟', progress: 65, location: '本市高新区文一西路 1000 号', start_date: '2025-09-01', end_date: '2026-06-30', remark: '含综合布线、安防监控、门禁一卡通、机房工程四个子系统，分两期验收。' });
  const p2 = ins('projects', { code: 'DEMO-2026-002', name: '城建·云鼎广场弱电智能化工程', client_id: pa.chengjian, category: '安防监控,停车管理,网络通信', status: '进行中', manager: '李强', progress: 40, location: '本市滨江区江南大道 288 号', start_date: '2026-01-15', end_date: '2026-12-31', remark: '商场+写字楼综合体，视频监控、停车管理与网络通信。' });
  const p3 = ins('projects', { code: 'DEMO-2025-018', name: '城建集团办公楼机房改造工程', client_id: pa.chengjian, category: '机房工程', status: '已完工', manager: '王芳', progress: 100, location: '本市上城区解放东路 58 号', start_date: '2025-04-01', end_date: '2025-09-30', remark: '机房装修、精密空调、UPS、动环监控。质保金 5% 待退还。' });

  const c1 = ins('contracts', { code: 'HT-2025-091', name: '市一院新院区智能化工程施工合同', project_id: p1, category: '项目合同', direction: 'in', partner_id: pa.hospital, amount: 5860000, tax_rate: 9, sign_date: '2025-08-20', start_date: '2025-09-01', end_date: '2026-06-30', status: '执行中', payment_terms: '预付款 30%，进度款按月度完成量 40%，竣工验收 25%，质保金 5% 一年后无息退还。' });
  const c2 = ins('contracts', { code: 'CG-2025-112', name: '视频监控设备采购合同（海康）', project_id: p1, category: '采购合同', direction: 'out', partner_id: pa.hikvision, amount: 1680000, tax_rate: 13, sign_date: '2025-09-10', status: '执行中', payment_terms: '签订预付 30%，货到验收 60%，质保金 10%。' });
  const c3 = ins('contracts', { code: 'CG-2025-118', name: '综合布线线缆材料采购合同（亨通）', project_id: p1, category: '采购合同', direction: 'out', partner_id: pa.hengtong, amount: 760000, tax_rate: 13, sign_date: '2025-09-15', status: '已完成', payment_terms: '货到付款 100%。' });
  const c4 = ins('contracts', { code: 'FB-2025-006', name: '机房装修及桥架安装分包合同', project_id: p1, category: '分包合同', direction: 'out', partner_id: pa.zhongjian, amount: 520000, tax_rate: 9, sign_date: '2025-10-08', status: '执行中', payment_terms: '进度款按月结算 80%，验收后 15%，质保金 5%。' });
  const c5 = ins('contracts', { code: 'HT-2026-004', name: '云鼎广场弱电智能化工程施工合同', project_id: p2, category: '项目合同', direction: 'in', partner_id: pa.chengjian, amount: 3180000, tax_rate: 9, sign_date: '2026-01-05', start_date: '2026-01-15', end_date: '2026-12-31', status: '执行中', payment_terms: '预付 20%，设备进场 30%，验收 45%，质保金 5%。' });
  const c6 = ins('contracts', { code: 'CG-2026-021', name: '云鼎广场监控及停车设备采购合同', project_id: p2, category: '采购合同', direction: 'out', partner_id: pa.dahua, amount: 1120000, tax_rate: 13, sign_date: '2026-02-10', status: '执行中', payment_terms: '下单预付 40%，到货 50%，质保 10%。' });
  const c7 = ins('contracts', { code: 'HT-2025-058', name: '城建集团办公楼机房改造合同', project_id: p3, category: '项目合同', direction: 'in', partner_id: pa.chengjian, amount: 1420000, tax_rate: 9, sign_date: '2025-03-18', start_date: '2025-04-01', end_date: '2025-09-30', status: '已完成', payment_terms: '预付 30%，验收 65%，质保金 5%。' });
  const c8 = ins('contracts', { code: 'CG-2025-072', name: '机房精密空调及 UPS 采购合同', project_id: p3, category: '采购合同', direction: 'out', partner_id: pa.hikvision, amount: 610000, tax_rate: 13, sign_date: '2025-04-02', status: '已完成' });

  const P = (project_id, contract_id, direction, kind, amount, pay_date, method, voucher_no, remark) =>
    ins('payments', { project_id, contract_id, direction, kind, amount, pay_date, method, voucher_no, remark });
  P(p1, c1, 'in', '预付款', 1758000, '2025-09-05', '银行转账', 'SK20250905-01', '合同预付款 30%');
  P(p1, c1, 'in', '进度款', 1200000, '2025-12-20', '银行转账', 'SK20251220-03', '第一期进度款');
  P(p1, c1, 'in', '进度款', 900000, '2026-04-18', '银行转账', 'SK20260418-02', '第二期进度款');
  P(p1, c2, 'out', '预付款', 504000, '2025-09-12', '银行转账', 'FK20250912-01', '监控设备预付 30%');
  P(p1, c2, 'out', '到货款', 1008000, '2026-01-08', '银行承兑', 'FK20260108-02', '设备到货验款 60%');
  P(p1, c3, 'out', '到货款', 760000, '2025-10-20', '银行转账', 'FK20251020-01', '线缆全额结清');
  P(p1, c4, 'out', '进度款', 380000, '2026-02-28', '银行转账', 'FK20260228-01', '分包进度款');
  P(p2, c5, 'in', '预付款', 636000, '2026-01-20', '银行转账', 'SK20260120-01', '合同预付款 20%');
  P(p2, c5, 'in', '进度款', 954000, '2026-05-12', '银行转账', 'SK20260512-02', '设备进场款 30%');
  P(p2, c6, 'out', '预付款', 448000, '2026-02-15', '银行转账', 'FK20260215-01', '设备下单预付 40%');
  P(p3, c7, 'in', '预付款', 426000, '2025-04-10', '银行转账', 'SK20250410-01', '预付款 30%');
  P(p3, c7, 'in', '尾款', 923000, '2025-10-25', '银行转账', 'SK20251025-01', '验收款 65%');
  P(p3, c8, 'out', '到货款', 610000, '2025-05-18', '银行转账', 'FK20250518-01', '设备款结清');

  const I = (project_id, contract_id, partner_id, direction, invoice_type, invoice_no, issue_date, amount, tax_rate, status) =>
    ins('invoices', { project_id, contract_id, partner_id, direction, invoice_type, invoice_no, issue_date, amount, tax_rate, status });
  I(p1, c1, pa.hospital, 'out', '增值税专用发票', '24001234', '2025-09-28', 1612844.04, 9, '已认证');
  I(p1, c1, pa.hospital, 'out', '增值税专用发票', '24008871', '2026-01-15', 1100917.43, 9, '已认证');
  I(p1, c2, pa.hikvision, 'in', '增值税专用发票', '33005521', '2025-09-25', 448672.57, 13, '已认证');
  I(p1, c3, pa.hengtong, 'in', '增值税专用发票', '32007788', '2025-10-16', 672566.37, 13, '已认证');
  I(p2, c5, pa.chengjian, 'out', '增值税专用发票', '24013390', '2026-02-02', 583486.24, 9, '已认证');
  I(p2, c6, pa.dahua, 'in', '增值税专用发票', '33019902', '2026-02-20', 396460.18, 13, '已开具');
  I(p3, c7, pa.chengjian, 'out', '增值税专用发票', '24002210', '2025-04-20', 390825.69, 9, '已认证');
  I(p3, c7, pa.chengjian, 'out', '增值税专用发票', '24009988', '2025-11-05', 846788.99, 9, '已认证');
  I(p3, c8, pa.hikvision, 'in', '增值税专用发票', '33001221', '2025-04-15', 539823.01, 13, '已认证');

  const M = (project_id, category, name, brand, model, spec, unit, quantity, unit_price, supplier_id, contract_id, status) =>
    ins('materials', { project_id, category, name, brand, model, spec, unit, quantity, unit_price, supplier_id, contract_id, status });
  M(p1, '设备', '网络高清枪型摄像机', '海康威视', 'DS-2CD3T46', '400万 星光级 红外50m', '台', 186, 780, pa.hikvision, c2, '已到货');
  M(p1, '设备', '网络硬盘录像机', '海康威视', 'DS-8632N-K8', '32路 8盘位', '台', 6, 4600, pa.hikvision, c2, '已到货');
  M(p1, '设备', '监控级硬盘', '希捷', 'ST8000VX004', '8TB 监控专用', '块', 48, 1180, pa.hikvision, c2, '已到货');
  M(p1, '线缆', '六类非屏蔽网线', '亨通', 'HS-UTP6', '305m/箱 无氧铜', '箱', 120, 620, pa.hengtong, c3, '已到货');
  M(p1, '线缆', '室内单模光缆', '亨通', 'GJFJV-4B1', '4芯 单模', '米', 3000, 3.2, pa.hengtong, c3, '已到货');
  M(p1, '桥架', '热镀锌槽式桥架', '国产', '200x100', '含盖板吊架', '米', 860, 68, pa.zhongjian, c4, '已安装');
  M(p1, '机柜', '网络机柜', '图腾', 'G26642', '42U 600x1000', '台', 12, 1850, pa.hikvision, c2, '已到货');
  M(p2, '设备', '周界智能球机', '大华', 'DH-SD6C82', '800万 30倍变焦', '台', 42, 3200, pa.dahua, c6, '部分到货');
  M(p2, '设备', '车牌识别一体机', '大华', 'DH-ITC237', '含道闸 3 套', '套', 3, 26000, pa.dahua, c6, '已下单');
  M(p2, '辅材', 'PVC 线管及配件', '国产', 'Φ25', '阻燃', '米', 5200, 4.5, pa.dahua, c6, '待采购');
  M(p3, '设备', '精密空调', '艾默生', 'DME12MHP1', '12.5kW 上送风', '台', 2, 96000, pa.hikvision, c8, '已安装');
  M(p3, '设备', '模块化 UPS', '华为', 'UPS5000-A', '40kVA 含电池组', '套', 1, 268000, pa.hikvision, c8, '已安装');

  // 项目实际费用（用于算实际成本和动态毛利）
  const E = (project_id, contract_id, category, name, amount, tax_rate, expense_date, payee_id, has_invoice, status, remark) =>
    ins('expenses', { project_id, contract_id, category, name, amount, tax_rate, expense_date, payee_id, has_invoice, status, remark });
  E(p1, c2, '材料设备', '视频监控设备采购（第一批）', 1512000, 13, '2025-09-12', pa.hikvision, '有票', '已付', '含税，已取得专票');
  E(p1, c3, '材料设备', '六类网线及光缆材料款', 760000, 13, '2025-10-20', pa.hengtong, '有票', '已付');
  E(p1, c4, '分包费', '机房装修及桥架安装分包进度款', 380000, 9, '2026-02-28', pa.zhongjian, '有票', '已付');
  E(p1, null, '人工费', '现场施工班组人工费（1-3 月）', 268000, 0, '2026-03-31', null, '无票', '已付', '临时班组，无发票');
  E(p1, null, '机械租赁', '高空作业车及吊装租赁', 46000, 0, '2026-01-20', null, '有票', '已付');
  E(p1, null, '差旅交通', '项目组驻场差旅费', 38500, 0, '2026-02-10', null, '无票', '已付');
  E(p1, null, '现场经费', '临时用电、围挡及安全防护', 52000, 0, '2025-11-15', null, '无票', '未付');
  E(p2, c6, '材料设备', '监控及停车设备采购款', 784000, 13, '2026-02-15', pa.dahua, '有票', '已付');
  E(p2, null, '人工费', '现场安装人工费', 156000, 0, '2026-04-30', null, '无票', '已付');
  E(p2, null, '业务招待', '甲方对接招待费', 12800, 0, '2026-03-18', null, '无票', '已付');
  E(p3, c8, '材料设备', '精密空调及 UPS 设备款', 610000, 13, '2025-05-18', pa.hikvision, '有票', '已付');
  E(p3, null, '税费', '项目相关税费', 18600, 0, '2025-10-10', null, '有票', '已付');

  // 质保期售后维修记录
  const MT = (project_id, report_date, issue, reporter, handler, in_warranty, status, finish_date, cost, remark) =>
    ins('maintenance', { project_id, report_date, issue, reporter, handler, in_warranty, status, finish_date, cost, remark });
  MT(p3, '2026-03-12', '三楼弱电间精密空调告警，温度偏高', '城建物业 张工', '王芳', '质保内', '已完成', '2026-03-13', 0, '滤网堵塞，清洗后恢复正常，未收费');
  MT(p3, '2026-07-05', '机房 UPS 电池组续航不足', '城建物业 张工', '王芳', '质保内', '处理中', null, 0, '已联系厂家上门检测电池组');
  MT(p1, '2026-09-20', '门诊楼 3 层监控画面偶尔卡顿', '市一院 陈主任', '张伟', '质保内', '待处理', null, 0, '待现场排查交换机端口');

  // 按各合同的付款条款自动生成收付款计划节点
  let planCount = 0;
  for (const cid of [c1, c2, c3, c4, c5, c6, c7, c8]) {
    const r = generatePlan(cid);
    if (r.ok) planCount += r.created;
  }

  return { seeded: true, plans: planCount };
}

// ---------------- 收付款计划：按合同付款条款自动生成 ----------------
/**
 * 加 N 个月，返回 YYYY-MM-DD。
 * ⚠️ 不能直接 setMonth：JS 的 setMonth 在目标月没有这一天时**往后溢出**。
 * 2024-02-29 加 12 个月，setMonth 得到 2025-03-01（2 月没有 29 号，溢出到 3 月 1 日），
 * 而付款计划应该是 2025-02-28。先把日改成 1、加完月再夹回当月最后一天。
 */
function addMonths (dateStr, months) {
  if (!dateStr) return null;
  const d = new Date(dateStr + 'T00:00:00');
  if (isNaN(d)) return dateStr;
  const day = d.getDate();
  d.setDate(1);
  d.setMonth(d.getMonth() + months);
  const lastDay = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  d.setDate(Math.min(day, lastDay));
  return d.toLocaleDateString('sv-SE');
}

function midDate (a, b) {
  if (!a) return b || null;
  if (!b) return a;
  const ta = new Date(a + 'T00:00:00').getTime();
  const tb = new Date(b + 'T00:00:00').getTime();
  if (!(tb > ta)) return b;
  return new Date(ta + (tb - ta) / 2).toLocaleDateString('sv-SE');
}

function planDateFor (contract, phase) {
  const start = contract.start_date || contract.sign_date;
  const end = contract.end_date || start;
  switch (phase) {
    case '预付款': return contract.sign_date || start;
    case '进度款':
    case '到货款': return midDate(start, end);
    case '验收款':
    case '尾款': return end;
    case '质保金': return addMonths(end, 12);
    default: return end;
  }
}

/** 预览和写入共享金额、日期、方向及尾差算法。 */
function planDraft (c) {
  const { parsePaymentTerms } = require('./tools/extract.js');
  const parsed = parsePaymentTerms(c.payment_terms || '');
  const total = c.final_amount;
  const t = today();
  const nodes = [];
  let allocated = 0;
  const ratioBased = parsed.nodes.every(n => n.ratio);
  parsed.nodes.forEach((n, i) => {
    let amount, ratio;
    if (n.ratio) {
      amount = round2(total * n.ratio / 100);
      ratio = n.ratio;
    } else {
      amount = round2(num(n.amountWan) * 10000);
      ratio = total > 0 ? round2(amount / total * 100) : null;
    }
    // 按比例且合计恰为 100% 时，让最后一个节点吸收四舍五入差额
    if (ratioBased && Math.abs(parsed.sum - 100) < 0.01 && i === parsed.nodes.length - 1) {
      amount = round2(total - allocated);
    }
    allocated = round2(allocated + amount);
    nodes.push({
      project_id: c.project_id,
      contract_id: c.id,
      direction: c.direction,
      phase: n.phase,
      ratio,
      amount,
      due_date: planDateFor(c, n.phase) || t,
      basis: n.basis || null,
      remark: '由合同付款条款自动生成',
    });
  });

  const warnings = [];
  if (ratioBased && Math.abs(parsed.sum - 100) > 0.01) {
    warnings.push(`付款条款里的比例合计是 ${parsed.sum}%，不是 100%，因此节点金额合计 ¥${allocated.toLocaleString('zh-CN')} 与合同额 ¥${total.toLocaleString('zh-CN')} 不一致，请核对后再用`);
  }
  if (!ratioBased && allocated !== total && nodes.length) {
    warnings.push(`计划合计 ¥${allocated}，与合同最终金额 ¥${total} 不同，请核对固定金额条款。`);
  }
  return {
    nodes, warnings, sum: parsed.sum, amountWan: parsed.amountWan, allocated,
    contract: { id: c.id, name: c.name, amount: total, direction: c.direction, terms: c.payment_terms },
  };
}

function generatePlan (contractId, opts = {}) {
  const preview = opts.preview === true;
  const pg = db.dialect === 'postgres';
  // SQLite 在读取前取得写锁，PG 锁定同一合同。并发生成不能各自看到空计划。
  if (!preview) {
    if (pg) db.exec('BEGIN');
    else db.exec('BEGIN IMMEDIATE');
  }
  try {
    const lock = pg && !preview ? ' FOR UPDATE' : '';
    const c = db.prepare('SELECT * FROM contracts WHERE id = ?' + tw('', true) + lock).get(parseInt(contractId, 10));
    if (!c) throw new Error('合同不存在');
    const delta = db.prepare("SELECT COALESCE(SUM(amount_delta),0) AS total FROM contract_changes WHERE contract_id = ? AND status = '已确认'" + tw('', true)).get(c.id);
    c.final_amount = round2(num(c.amount) + num(delta.total));
    const draft = planDraft(c);
    const existing = Number(db.prepare('SELECT COUNT(*) n FROM schedules WHERE contract_id = ?' + tw('', true)).get(c.id).n);
    const old = existing ? db.prepare('SELECT * FROM schedules WHERE contract_id = ?' + tw('', true) + ' ORDER BY id' + lock).all(c.id) : [];
    const revision = require('node:crypto').createHash('sha256').update(JSON.stringify([draft, old])).digest('hex');
    if (preview) return { ok: true, preview: true, ...draft, revision, existing };
    if (opts.revision != null && revision !== opts.revision) throw new Error('合同或计划已发生变化，请刷新后重新预览。');
    if (!draft.nodes.length) throw new Error('付款条款中缺少比例或金额，例如预付款30%，验收款70%');
    if (existing && !opts.force) {
      db.exec('ROLLBACK');
      return { error: `该合同已有 ${existing} 个计划节点，请预览后确认是否覆盖。`, existing };
    }

    // 同一阶段优先沿用节点 ID，保留附件和备注。无法对应的带附件节点禁止静默移除。
    const unmatched = [...old];
    const matched = draft.nodes.map(n => {
      const i = unmatched.findIndex(r => r.phase === n.phase && r.direction === n.direction);
      return i < 0 ? null : unmatched.splice(i, 1)[0];
    });
    if (unmatched.length && db.columns('attachments').includes('record_id')) {
      const hasFile = db.prepare("SELECT 1 FROM attachments WHERE table_name = 'schedules' AND record_id = ? LIMIT 1");
      if (unmatched.some(r => hasFile.get(r.id))) throw new Error('将被移除的计划节点有附件，请先在收付款计划中处理后再覆盖。');
    }
    for (const r of unmatched) deleteRow('schedules', r.id);
    for (const [i, n] of draft.nodes.entries()) {
      const prev = matched[i];
      if (prev) {
        const r = updateRow('schedules', prev.id, { ...n, remark: prev.remark });
        if (r.error) throw new Error(r.error);
      } else {
        const r = insertRow('schedules', n);
        if (r.error) throw new Error(r.error);
        if (c.is_demo) db.prepare('UPDATE schedules SET is_demo = 1 WHERE id = ?' + tw('', true)).run(r.id);
      }
    }
    db.exec('COMMIT');
    return { ok: true, ...draft, created: draft.nodes.length, replaced: old.length };
  } catch (e) {
    if (!preview) {
      try { db.exec('ROLLBACK'); } catch { /* 保留原始错误 */ }
    }
    return { error: '生成失败：' + e.message };
  }
}

/**
 * 启动自检：清掉"父记录已不存在"的孤儿行。
 * 这类数据在界面上不可达，却会污染统计（比如计划收款合计虚高）。
 * 只会删父记录确实缺失的行，不会碰任何正常数据。
 */
// 项目下的子记录表。这是**唯一**维护点：级联删除、附件清理、孤儿清理都用它。
// 少写一张表，该表记录的附件就会在删父记录时悬空（record_id 指向已删除的行）。
//
// ⚠️ 2026-10 补：contract_changes 一直漏在这份清单里（删项目时它明明被一起删掉）。
//    后果有两层，都不出声：
//      ① 挂在变更记录上的扫描件既不清理也不保留 —— record_id 指向已删除的行，
//         而 attachments.purgeOrphans 只扫 record_id IS NULL，永远看不见它们；
//         文件就那样躺在磁盘上，谁也不会再删。
//      ② 启动自检 sweepOrphans 也按这份清单走，留下的孤儿变更行没人清，
//         列表里继续显示「所属项目」为空的行。
//    这跟当初漏写 schedules 是同一个坑，只是换了一张表 —— 所以这份清单
//    必须和 schema 里所有带 project_id 的表一致，tools/cascade-trash-test.js
//    会用 schema 自动枚举来盯住它，以后再加子表漏写了会直接红。
const PROJECT_CHILD_TABLES = ['contracts', 'contract_changes', 'schedules', 'payments', 'invoices', 'expenses', 'materials', 'maintenance'];
function projectChildTables () { return PROJECT_CHILD_TABLES; }

function sweepOrphans () {
  // ⚠️ 这里**故意**不带 tenant_id —— 孤儿行（指向已删除的合同/项目的残留行）
  //    本来就不属于任何租户，必须跨租户全局清理，否则启动自检只清得了
  //    默认租户的孤儿，其他租户的孤儿永远留着。
  //    用 /* tenant-global */ 标记向审计工具和租户守卫声明这是有意的全局操作。
  const GLOBAL = '/* tenant-global */';
  const out = {};
  for (const t of PROJECT_CHILD_TABLES) {
    const r = db.prepare(`DELETE FROM ${t} ${GLOBAL}
      WHERE project_id IS NOT NULL AND project_id NOT IN (SELECT id FROM projects)`).run();
    if (Number(r.changes)) out[t] = Number(r.changes);
  }
  // 合同被删后残留的计划节点 / 挂在不存在合同上的收付款、发票、材料、费用
  const r2 = db.prepare(`DELETE FROM schedules ${GLOBAL}
    WHERE contract_id IS NOT NULL AND contract_id NOT IN (SELECT id FROM contracts)`).run();
  if (Number(r2.changes)) out.schedules_of_contract = Number(r2.changes);
  // 合同变更的 contract_id 是 NOT NULL —— 没法像上面那样「解除关联」，只能删掉。
  // 上面按 project_id 扫的那一遍漏掉「没填项目、只挂了合同」的记录，
  // 合同一旦没了它们就是孤儿：列表里点开什么都没有，也无法再挂回任何合同。
  const r2c = db.prepare(`DELETE FROM contract_changes ${GLOBAL}
    WHERE contract_id NOT IN (SELECT id FROM contracts)`).run();
  if (Number(r2c.changes)) out.contract_changes_of_contract = Number(r2c.changes);
  for (const t of ['payments', 'invoices', 'materials', 'expenses']) {
    const r = db.prepare(`UPDATE ${t} ${GLOBAL} SET contract_id = NULL
      WHERE contract_id IS NOT NULL AND contract_id NOT IN (SELECT id FROM contracts)`).run();
    if (Number(r.changes)) out[`${t}_unlinked`] = Number(r.changes);
  }
  // 删了孤儿行 / 解了失效关联 → 看板数字会变。这个函数在启动和维护任务里跑，
  // 大多没有请求上下文（标记会落到 pending，由维护循环统一处理）。
  if (Object.keys(out).length) dirty.mark('*');
  return out;
}

/** 备份文件名用的时间戳（本地时间，人看着方便） */
function dbfNow () {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  // ⚠️ 这个名字曾经被写死成 "-"，于是每次升级前的备份都叫 pre-upgrade--.db。
  //    而 SQLite 的 VACUUM INTO **不会覆盖同名文件**：第二次升级直接报
  //    "output file already exists" → migrate() 判定「升级前备份失败」→ 中止迁移。
  //    更糟的是服务照常启动，只是 schema 停在旧版本，控制台一行 console.error
  //    谁也不会看到 —— 用户的库就这么永久卡在旧结构上。
  //    带毫秒：同一秒内连做两次备份也不会撞名。
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_`
    + `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
    + `_${String(d.getMilliseconds()).padStart(3, '0')}`;
}

function init () {
  createTables();

  // 版本化迁移：加字段靠 createTables 就够了，但数据订正、建索引、
  // 依赖顺序的复杂变更必须有版本记录，否则没法判断客户的库是哪个版本。
  // 老库会被标成基线版本，数据不动。
  const mig = require("./migrations.js").migrate(db, {
    // 升级前自动备份，迁移写错了能退回去
    backup: () => {
      const dir = process.env.PMS_BACKUP_DIR || path.join(__dirname, "backup");
      fs.mkdirSync(dir, { recursive: true });
      const dest = path.join(dir, `pre-upgrade-${dbfNow()}.db`);
      return backupTo(dest);
    },
    log: (m) => console.log("  [迁移] " + m),
  });
  if (mig.error) console.error("  [迁移] ✗ " + mig.error);
  // 迁移结果留一份给接口用：schema 停在旧版本时，界面必须看得见。
  // 只写 console.error 等于写给空气看 —— 桌面版的用户根本不看控制台窗口。
  LAST_MIGRATION = { version: mig.to, error: mig.error || null, backup: mig.backup || null };
  // 只在「全新的数据库文件」上写示例数据。
  // 老库即使一张业务表都没有，也绝不自动重播种——否则"数据被清空"会被伪装成"正常初始化"，
  // 真正的问题就被掩盖了（这一点踩过坑）。
  const r = DB_EXISTED ? { seeded: false, existed: true } : seed();
  r.swept = sweepOrphans();
  r.counts = recordCounts();
  return r;
}

/** 各表当前记录数（启动横幅与自检用） */
function recordCounts () {
  const out = {};
  for (const t of TABLE_ORDER) {
    // 多租户下按当前租户计（启动时无请求上下文，退回默认租户；请求内自检则随请求租户）
    try { out[t] = db.prepare(`SELECT COUNT(*) n FROM ${t}${tw()}`).get().n; } catch { out[t] = 0; }
  }
  return out;
}

// ---------------- 租户守卫（多租户隔离的自动化审计） ----------------
//
// 多租户最容易出的错不是「写错条件」，是「**漏写条件**」：
// 二十多张表、几百条 SQL，只要有任意一条 SELECT 忘了带 tenant_id，
// 那条路径就会把别人的数据返回出去。而且它在单机模式下永远看不出来 ——
// 因为单机时 scope() 返回空串，加不加都一样。
//
// 所以给「多租户 + 严格模式」加一道运行时检查：查业务表却没出现 tenant_id
// 的语句直接抛错。用测试跑一遍，漏点自己会跳出来，不用靠人逐个看。
//
// 只在 PMS_TENANT_STRICT=1 时启用（生产不开，性能优先；审计和 CI 开）。
const TENANT_TABLES = ['projects', 'contracts', 'contract_changes', 'schedules', 'payments',
  'invoices', 'expenses', 'materials', 'partners', 'maintenance', 'attachments', 'logs',
  'snapshots', 'trash'];

function installTenantGuard () {
  if (String(process.env.PMS_TENANT_STRICT || '') !== '1') return 0;
  if (!tenantCtx.isMultiTenant()) return 0;
  const orig = db.prepare.bind(db);
  const violations = [];
  db.prepare = function (sql) {
    const s = String(sql || '');
    // 只管「按行访问」：SELECT / UPDATE / DELETE。
    // INSERT 靠 stampTenant 写入，不需要 tenant 条件；DDL 不涉及行。
    const touchesRows = /\b(from|update)\b/i.test(s) || /^\s*delete\s+from/i.test(s);
    // /* tenant-global */：孤儿清理等「有意的跨租户全局操作」豁免（见 sweepOrphans）
    if (touchesRows && !/tenant_id/i.test(s) && !/tenant-global/i.test(s)) {
      const hit = TENANT_TABLES.find(t => new RegExp(`\\b${t}\\b`, 'i').test(s));
      if (hit) {
        const brief = s.replace(/\s+/g, ' ').trim().slice(0, 140);
        violations.push(brief);
        throw new Error(`[租户守卫] 查询「${hit}」没有 tenant_id 条件，多租户下会跨租户读数据：${brief}`);
      }
    }
    return orig(sql);
  };
  db.__tenantViolations = violations;
  return 1;
}

installTenantGuard();

module.exports = {
  // 驱动信息透出去：server.js 判断「是不是 PG」要用。
  // 之前没透，导致 dbf.dialect 是 undefined，方言判断恒为假 ——
  // SQLite 专有的 PRAGMA 照样在 PG 上执行并报错。
  dialect: driver.dialect,
  isPg: driver.isPg,
  describeDb: driver.describe,
  db, DB_FILE, DB_FILE_SAFE, DB_EXISTED, DATA_DIR, init, DB_FILE_NAME: path.basename(DB_FILE),
  // 连接串要透出去：pg_dump / pg_restore 这类外部工具必须用它。
  // 之前没导出，restore-backup.js 里 dbf.DB_URL 是 undefined，
  // pg_restore 收到 -d undefined 就退回 Unix socket + 当前 OS 用户，
  // 结果以 root 身份去连库直接 FATAL（真实踩过，备份还原跑不起来）。
  DB_URL: driver.DB_URL,
  checkpoint, backupTo, backupFormat, closeDb,
  listRows, getRow, insertRow, updateRow, deleteRow, dependents, deleteCascade, deleteOneInTx, batchDelete, dryRunRow,
  dashboard, dashboardFor, projectStats, projectStatsMany, projectDetail, refOptions, refOptionsCount, refTables, clearDemo, seed, reseedDemo,
  decorateInvoices, decorateContracts, invoiceReconcile, invoicePaidMap, backfillInvoiceLinks, changeMap,
  scheduleAllocation, decorateSchedules, scheduleStats, generatePlan, sweepOrphans, recordCounts,
  projectChildTables,
  num, round2, nowISO, today, daysAgoISO, fmtLocal, migrationInfo,
  getSettings, saveSettings, DEFAULT_SETTINGS, SETTING_KEYS,
};

// ---------------- 直接操作真实库时的自动备份 ----------------
//
// 教训：我在一个临时脚本里对真实库 data/pms.db 跑了破坏性测试，
// 一次删掉几千条操作日志，靠几分钟前的自动备份才捞回来。
// 恢复成功是运气 —— 如果备份间隔再长一点，丢的就不只是日志了。
//
// 所以定一条纪律：**不是服务端在跑、又确实用的是真实数据目录**时，
// require 这个模块就先自动备份一次再动手。
//
// 为什么不会拖慢一切：
//   · 服务端自己跑（server.js）直接跳过 —— 它有自己的备份策略；
//   · 测试进程都用 PMS_DATA_DIR 指向临时目录，也不会命中；
//   · 同一个脚本同一天只备一次，不会反复堆文件。
(function autoBackupForScripts () {
  try {
    if (process.env.PMS_NO_AUTO_BACKUP === '1') return;
    const entry = process.argv[1] || '';
    if (/server\.js$/i.test(entry)) return;                       // 服务端，跳过
    if (path.resolve(DATA_DIR) !== path.resolve(path.join(__dirname, 'data'))) return;  // 临时目录，跳过
    if (!DB_EXISTED) return;                                      // 库还没建，没什么可备

    const dir = path.join(__dirname, 'backup');
    fs.mkdirSync(dir, { recursive: true });
    const who = path.basename(entry || 'node').replace(/\.js$/i, '') || 'script';
    const d = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    const ymd = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}`;
    const tag = `pms_AUTO-${who}-${ymd}`;
    // 同一脚本同一天只备一次
    if (fs.readdirSync(dir).some(f => f.startsWith(tag))) return;

    const dest = path.join(dir, `${tag}.db`);
    backupTo(dest);
    console.log(`  [安全] 检测到直接操作真实数据库（${who}），已自动备份：${path.basename(dest)}`);
    console.log('         要跳过这个备份：设 PMS_NO_AUTO_BACKUP=1');
  } catch { /* 备份失败不能拦住脚本本身 */ }
})();
