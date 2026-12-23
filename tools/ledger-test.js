'use strict';
// 用合成数据验证业务结果。独立进程、临时数据库和文件目录，不访问运行中的服务。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { isDeepStrictEqual } = require('node:util');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pms-ledger-'));
const local = name => require(path.join(__dirname, '..', name));
const data = path.join(tmp, 'data');
fs.mkdirSync(data);
Object.assign(process.env, {
  PMS_DATA_DIR: data, PMS_BACKUP_DIR: path.join(tmp, 'backup'), STORAGE_DRIVER: 'local',
  PMS_NO_AUTO_BACKUP: '1', MULTI_TENANT: '0', DB_URL: '',
});
// 建空库，避免系统自动填充演示项目。
const file = path.join(data, 'pms.db');
fs.writeFileSync(file, '', { flag: 'wx' });
const d = local('db.js');
assert.equal(d.dialect, 'sqlite');
assert.equal(path.resolve(d.DB_FILE), path.resolve(file));
const attach = local('attachments.js'), trash = local('trash.js');
const { runImport } = local('import.js');
const day = '2026-01-01';
function add(table, values) {
  const r = d.insertRow(table, values);
  assert.ok(r.id, r.error || '未写入 ' + table);
  return r.id;
}
const project = name => add('projects', { name });
const contract = (project_id, amount = 100000, direction = 'in') => add('contracts', {
  project_id, name: '测试合同', direction, amount, tax_rate: 0, sign_date: day,
  payment_terms: '预付款30%，验收款70%',
});
const invoice = (project_id, status = '已开具') => add('invoices', {
  project_id, amount: 10000, issue_date: day, tax_rate: 0, direction: 'out', status,
});
const payment = (project_id, invoice_id = null) => add('payments', {
  project_id, amount: 10000, pay_date: day, direction: 'in', invoice_id,
});
function moveToTrash(table, id) {
  const r = trash.move(table, [id], '测试', '测试记录');
  assert.ok(r.ok && r.deleted === 1, r.error);
  return r.trashId;
}
let failed = 0, checked = 0;
function check(label, actual, expected) {
  checked++;
  const ok = isDeepStrictEqual(actual, expected);
  if (!ok) failed++;
  console.log(ok ? '  ✓' : '  ✗', label, ok ? '' : JSON.stringify({ actual, expected }));
}
try {
  d.init();
  assert.equal(d.migrationInfo().error, null);
  attach.createTable();
  trash.createTable();
  local('tenant.js').ensureColumns();
  const p = project('变更测试'), c = contract(p);
  contract(p, 60000, 'out');
  add('contract_changes', { contract_id: c, title: '增补', amount_delta: 10000,
    change_date: day, status: '已确认' });
  check('变更后台账总额（对照）', d.projectStats(p).contract_in, 110000);
  const plan = d.generatePlan(c);
  assert.ok(plan.ok, plan.error);
  check('按最终金额生成百分比计划', d.scheduleStats(p).plan_in.plan, 110000);
  check('按最终金额计算预计毛利，零税率', d.projectStats(p).gross_profit, 50000);
  const plain = project('覆盖生成测试'), base = contract(plain);
  const created = d.generatePlan(base);
  assert.ok(created.ok, created.error);
  check('首次生成的计划节点（对照）', created.nodes.map(n => n.amount), [30000, 70000]);
  const again = d.generatePlan(base, { force: true });
  assert.ok(again.ok, again.error);
  const replaced = d.scheduleStats(plain).plan_in;
  check('覆盖后保留一套计划', [replaced.count, replaced.plan], [2, 100000]);
  const preview = () => d.generatePlan(base, { preview: true });
  const planRows = () => d.db.prepare('SELECT * FROM schedules WHERE contract_id = ? ORDER BY id').all(base);
  const stale = preview();
  check('预览为实际的方向、金额、日期', stale.nodes.map(n => [n.direction, n.amount, !!n.due_date]),
    [['in', 30000, true], ['in', 70000, true]]);
  const firstNode = planRows()[0];
  d.updateRow('schedules', firstNode.id, { remark: '手工补充', amount: 45000 });
  check('拒绝已过时的覆盖预览', !!d.generatePlan(base, { force: true, revision: stale.revision }).error, true);
  check('过期提交不改动手调金额', planRows()[0].amount, 45000);
  const planFile = attach.add({ buffer: Buffer.from('PLAN'), originalName: 'plan.pdf',
    tableName: 'schedules', recordId: firstNode.id, uploadedBy: 7 });
  const snapshot = planRows();
  d.db.exec("CREATE TRIGGER fail_second BEFORE UPDATE ON schedules WHEN NEW.amount = 70000 BEGIN SELECT RAISE(ABORT,'测试第二节点写入失败'); END");
  const broken = d.generatePlan(base, { force: true, revision: preview().revision });
  d.db.exec('DROP TRIGGER fail_second');
  check('第二节点写入失败时整批回滚', [!!broken.error, isDeepStrictEqual(planRows(), snapshot)], [true, true]);
  const confirmed = preview();
  const written = d.generatePlan(base, { force: true, revision: confirmed.revision });
  check('同一预览生成的节点一致', written.nodes, confirmed.nodes);
  check('再次覆盖保留原节点的 ID、备注和附件', [planRows().length, planRows()[0].id, planRows()[0].remark,
    attach.get(planFile.id).record_id], [2, firstNode.id, '手工补充', firstNode.id]);
  d.updateRow('contracts', base, { payment_terms: '验收款100%' });
  check('未能对应的带附件节点禁止删除', [!!d.generatePlan(base, { force: true }).error, planRows().length], [true, 2]);
  const dir = project('方向测试');
  const headers = ['项目', '方向', '开票日期', '金额', '税率'];
  const rows = ['进项', '进项（收到）', '销项', 'in', 'out'].map(v => ['方向测试', v, day, '10000', '13%']);
  const r = runImport('invoices', headers, rows);
  assert.equal(r.inserted, rows.length, JSON.stringify(r.errors));
  const dirs = d.db.prepare('SELECT direction FROM invoices WHERE project_id=? ORDER BY id').all(dir);
  check('发票方向', dirs.map(x => x.direction), ['in', 'in', 'out', 'in', 'out']);
  const x = project('蓝图');
  const book = fs.readFileSync(path.join(__dirname, 'fixtures', 'import-invoice-tax.xlsx'));
  const sheet = local('tools/tabular.js').readTable(book, 'tax.xlsx');
  const result = runImport('invoices', sheet.headers, sheet.rows);
  assert.equal(result.inserted, 3, JSON.stringify(result.errors));
  const taxes = d.db.prepare('SELECT tax_amount FROM invoices WHERE project_id=? ORDER BY id').all(x);
  check('Excel 百分比、文本百分比、数值三种税率', taxes.map(v => v.tax_amount), [1300, 1300, 1300]);
  const before = d.recordCounts();
  runImport('projects', ['项目名称', '甲方单位'], [['未提交项目', '预览公司甲'], ['', '预览公司乙']],
    { preview: true, autoCreatePartners: true });
  const after = d.recordCounts();
  check('预览不写项目（对照）', after.projects - before.projects, 0);
  check('预览不写往来单位', after.partners - before.partners, 0);
  const manyRows = Array.from({ length: 31 }, (_, n) => ['预览项目' + n, '单位甲']);
  manyRows.push(['', '单位乙']);
  const sample = runImport('projects', ['项目名称', '甲方单位'], manyRows, { preview: true, autoCreatePartners: true });
  check('全表校验，展示 30 行，只预告有效记录需要的新单位',
    [sample.inserted, sample.skipped, sample.preview.length, sample.errors[0]?.line, sample.newPartners],
    [31, 1, 30, 33, ['单位甲']]);
  d.db.exec("CREATE TRIGGER fail_project BEFORE INSERT ON projects WHEN NEW.name='失败行' BEGIN SELECT RAISE(ABORT,'写入失败'); END");
  const committed = runImport('projects', ['项目名称', '甲方单位'],
    [['失败行', '应回滚的单位'], ['有效行', '应保留的单位']], { autoCreatePartners: true });
  d.db.exec('DROP TRIGGER fail_project');
  check('失败行的单位回滚，下一行照常写入', [committed.inserted, committed.skipped, d.recordCounts().partners - before.partners,
    d.db.prepare('SELECT name FROM partners WHERE name=?').get('应保留的单位')?.name], [1, 1, 1, '应保留的单位']);
  const similar = [['甲项目', '鸿鹄工程'], ['乙项目', '鸿鹄工程集团'], ['丙项目', '鸿鹄 工程']];
  const partnersFor = preview => runImport('projects', ['项目名称', '甲方单位'], similar, { preview, autoCreatePartners: true });
  const expected = partnersFor(true), actual = partnersFor(false);
  const clients = d.db.prepare('SELECT client_id FROM projects ORDER BY id DESC LIMIT 3').all().map(p => p.client_id);
  check('同批新单位不会互相近似匹配，重复名称只创建一次',
    [expected.newPartners, actual.newPartners, clients[0] === clients[2], clients[1] !== clients[0]],
    [['鸿鹄工程', '鸿鹄工程集团'], ['鸿鹄工程', '鸿鹄工程集团'], true, true]);
  const unknown = runImport('invoices', headers, [['方向测试', '未知方向', day, '100', '13']]);
  check('不猜测未知方向', [unknown.inserted, unknown.errors[0]?.line], [0, 2]);
  runImport('invoices', headers, [['方向测试', 'in', day, '10000', '0.13']]);
  check('普通小数税率保留百分数单位', d.db.prepare('SELECT tax_amount FROM invoices WHERE project_id=? ORDER BY id DESC').get(dir).tax_amount, 13);
  const voidProject = project('作废测试');
  invoice(voidProject, '已作废');
  const paid = payment(voidProject);
  d.backfillInvoiceLinks();
  check('收款不挂已作废发票', d.getRow('payments', paid).invoice_id, null);
  check('已作废票不计入项目或对账汇总',
    [d.projectStats(voidProject).inv_out, d.invoiceReconcile(voidProject).inv_out], [0, 0]);
  const originallyValid = invoice(voidProject);
  d.updateRow('payments', paid, { invoice_id: originallyValid });
  d.updateRow('invoices', originallyValid, { status: '已作废' });
  check('作废后保留原挂账线索，排除逐笔金额和笔数',
    [d.getRow('payments', paid).invoice_id, d.invoiceReconcile(voidProject).inv_out_paid,
      d.invoiceReconcile(voidProject).linked_count], [originallyValid, 0, 0]);
  const rel = project('还原测试'), i = invoice(rel), j = invoice(rel);
  const cash = payment(rel, i), tid = moveToTrash('invoices', i);
  d.updateRow('payments', cash, { invoice_id: j });
  assert.equal(d.getRow('payments', cash).invoice_id, j);
  const restored = trash.restore(tid);
  assert.ok(restored.ok, restored.error);
  check('还原旧发票时保留新的收款关联', d.getRow('payments', cash).invoice_id, j);
  check('还原返回冲突的具体记录', restored.conflicts.map(c => [c.table, c.id]), [['payments', cash]]);
  const filesProject = project('附件测试'), first = contract(filesProject), second = contract(filesProject);
  const f = attach.add({ buffer: Buffer.from('TEST'), originalName: 'sample.pdf',
    tableName: 'contracts', recordId: first, uploadedBy: 7 });
  const original = attach.absPathOf(f.stored_name);
  const item = moveToTrash('contracts', first);
  assert.equal(attach.linkIds([f.id], 'contracts', second, { userId: 7 }), 1);
  assert.equal(attach.get(f.id).record_id, second);
  assert.ok(fs.existsSync(original));
  assert.ok(trash.purge(item).ok);
  check('清理旧合同后仍保留新合同附件', [attach.get(f.id)?.record_id ?? null, fs.existsSync(original)], [second, true]);
  const third = contract(filesProject), fourth = contract(filesProject);
  const other = attach.add({ buffer: Buffer.from('OTHER'), originalName: 'other.pdf',
    tableName: 'contracts', recordId: third, uploadedBy: 7 });
  const a = moveToTrash('contracts', third);
  assert.equal(attach.linkIds([other.id], 'contracts', fourth, { userId: 7 }), 1);
  const b = moveToTrash('contracts', fourth);
  check('转挂 B 后再删除 B，A 到期不能删除 B 的文件', [trash.purge(a).removedFiles, attach.get(other.id)?.trash_id], [0, b]);
  const back = trash.restore(b);
  check('还原 B 可找回原文件', [back.reattached, attach.get(other.id)?.record_id, fs.existsSync(attach.absPathOf(other.stored_name))],
    [1, fourth, true]);
  const extra = attach.add({ buffer: Buffer.from('EXTRA'), originalName: 'extra.pdf',
    tableName: 'contracts', recordId: fourth, uploadedBy: 7 });
  const cleanup = moveToTrash('contracts', fourth);
  d.db.exec(`CREATE TRIGGER fail_purge AFTER DELETE ON attachments WHEN OLD.id=${other.id}
    BEGIN SELECT RAISE(ABORT,'模拟清理中断'); END`);
  const failure = trash.purge(cleanup);
  d.db.exec('DROP TRIGGER fail_purge');
  check('清理中断时保留快照、两条附件和原文件',
    [!!failure.error, !!trash.get(cleanup), ...[extra, other].map(f => !!attach.get(f.id) && fs.existsSync(attach.absPathOf(f.stored_name)))],
    [true, true, true, true]);
  check('仅所属条目能清理附件', trash.purge(cleanup).removedFiles, 2);
  check('清理后的快照不能被重复还原', !!trash.restore(cleanup).error, true);
  const bk = local('backup.js');
  assert.equal(path.resolve(bk.BACKUP_DIR), path.join(tmp, 'backup'));
  fs.mkdirSync(bk.BACKUP_DIR, { recursive: true });
  const safety = 'pms_' + bk.stamp() + '_before-restore.db';
  d.backupTo(path.join(bk.BACKUP_DIR, safety));
  check('还原前副本能被备份清单识别', bk.listBackups().some(b => b.name === safety), true);
  const backupTo = d.backupTo;
  let visibleDuringWrite;
  try {
    d.backupTo = target => {
      fs.writeFileSync(target, 'partial');
      visibleDuringWrite = bk.hasBackupToday();
      throw new Error('模拟备份中断');
    };
    const interrupted = bk.makeBackup('auto');
    check('未完成或失败的备份不进入清单，不影响补备份',
      [interrupted.ok, visibleDuringWrite, bk.hasBackupToday(), bk.lastBackup()], [false, false, false, null]);
  } finally { d.backupTo = backupTo; }
  const retried = bk.makeBackup('auto');
  check('备份重试成功才标记当天已备份', [retried.ok, bk.hasBackupToday(), bk.lastBackup()?.name],
    [true, true, retried.file]);
  for (const amount of [300, 100, 200]) contract(project('排序项目' + amount), amount);
  const sorted = d.listRows('projects', { q: '排序项目', sort: 'receivable', order: 'asc' });
  check('应收余额升序', sorted.rows.map(r => r.receivable), [100, 200, 300]);
  check('先排序后分页', d.listRows('projects', { q: '排序项目', sort: 'receivable', order: 'asc', limit: 1, offset: 1 }).rows[0].receivable, 200);
  check('无有效 ID 不能扩大为全表导出', d.listRows('projects', { ids: '-1,abc' }).total, 0);
  const subset = sorted.rows.slice(0, 2).map(r => r.id);
  check('只取勾选记录', d.listRows('projects', { ids: subset.join(',') }).total, 2);
  const prepare = d.db.prepare;
  let unrelated = 0;
  d.db.prepare = function (sql) {
    const stmt = prepare.call(this, sql);
    if (/FROM schedules\b/i.test(sql)) {
      const all = stmt.all.bind(stmt);
      stmt.all = (...args) => {
        const loaded = all(...args);
        unrelated += loaded.filter(row => row.project_id && row.project_id !== dir).length;
        return loaded;
      };
    }
    return stmt;
  };
  try { d.projectDetail(dir); } finally { d.db.prepare = prepare; }
  check('项目详情不加载其他项目的计划', unrelated, 0);
  console.log(`台账回归：${checked - failed} / ${checked} 项通过`);
  process.exitCode = failed ? 1 : 0;
} finally {
  d.closeDb();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
}
