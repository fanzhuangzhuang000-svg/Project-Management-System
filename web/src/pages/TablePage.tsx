import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import {
  Plus, Search, Download, Trash2, Pencil, ArrowUp, ArrowDown, ArrowUpDown, ChevronLeft, ChevronRight,
  Inbox, Calendar, FileSpreadsheet, Link2, FolderKanban, Wallet, AlertTriangle,
  TrendingUp, Coins, ReceiptText, Package, Wrench, Building2, FilePenLine, ScrollText,
} from 'lucide-react'
import {
  Button, Card, Pill, Input, Select, Empty,
  Skeleton, Progress, Avatar, IconTile,
  BADGE_TONE,
} from '@/components/ui/primitives'
import { RecordForm } from '@/components/form/RecordForm'
import { useConfirm, useToast } from '@/components/ui/overlay'
import { useApp } from '@/app-context'
import { http, api, EMPTY_TOTALS, type Row, type DeleteResult } from '@/lib/api'
import { cn, fmtMoney, fmtWan, n0, fmtInt } from '@/lib/utils'

const TABLE_ICON: Record<string, any> = {
  projects: FolderKanban, contracts: ScrollText, contract_changes: FilePenLine,
  schedules: Calendar, payments: Wallet, invoices: ReceiptText, expenses: Coins,
  materials: Package, maintenance: Wrench, partners: Building2,
}
const PAGE_SIZE = 20

export default function TablePage() {
  const { table = 'projects' } = useParams()
  const isProjectLedger = table === 'projects'
  const { meta, user, dash, refreshDash, refreshMeta } = useApp()
  const nav = useNavigate()
  const toast = useToast()
  const { confirm, confirmNode } = useConfirm()

  const def = meta?.tables?.[table]
  const [rows, setRows] = useState<Row[] | null>(null)
  const [total, setTotal] = useState(0)
  const [sums, setSums] = useState<Record<string, number>>({})
  const [q, setQ] = useState('')
  const [filters, setFilters] = useState<Record<string, string>>({})
  const [sort, setSort] = useState('')
  const [order, setOrder] = useState<'asc' | 'desc'>('desc')
  const [page, setPage] = useState(1)
  const [selected, setSelected] = useState<number[]>([])
  const [formOpen, setFormOpen] = useState(false)
  const [editing, setEditing] = useState<Row | null>(null)
  const [busy, setBusy] = useState(false)
  const [reloadSeq, setReloadSeq] = useState(0)
  const requestSeq = useRef(0)
  const tableScrollRef = useRef<HTMLDivElement>(null)
  const hasRows = !!rows?.length

  const canWrite = !!user?.perms && (user.perms.all || user.perms.write.includes(table))

  // 消费一次快捷录入参数。关闭表单或刷新列表都不能重复打开。
  const [search, setSearch] = useSearchParams()
  const [preset, setPreset] = useState<{ direction: string }>()
  useEffect(() => {
    const quick = search.get('quick')
    if (!quick || !def || !canWrite) return
    if (table === 'payments' && (quick === 'in' || quick === 'out')) setPreset({ direction: quick })
    else if (quick === 'new') setPreset(undefined)
    else return
    setEditing(null)
    setFormOpen(true)
    const next = new URLSearchParams(search)
    next.delete('quick')
    setSearch(next, { replace: true })
  }, [table, search, setSearch, def, canWrite])

  /* ---------- 取数 ---------- */
  const load = useCallback(async () => {
    if (!def) return
    const requestId = ++requestSeq.current
    setBusy(true)
    try {
      const r = await http.list(table, {
        q, sort, order,
        ...filters,
        limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE,
      })
      if (requestId !== requestSeq.current) return
      const last = Math.max(1, Math.ceil(r.total / PAGE_SIZE))
      if (page > last) { setPage(last); return }
      setRows(r.rows); setTotal(r.total); setSums(r.sums || {})
      setSelected(ids => ids.filter(id => r.rows.some(row => row.id === id)))
    } catch (e) {
      if (requestId !== requestSeq.current) return
      toast((e as Error).message, 'err')
      setRows([]); setSums({}); setTotal(0); setSelected([])
    } finally {
      if (requestId === requestSeq.current) setBusy(false)
    }
  }, [table, def, q, sort, order, filters, page, toast, reloadSeq])

  // projects / contracts 等模块复用同一个组件。切换模块时必须清掉上一张表的
  // 页码、搜索和筛选，否则用户会落在旧的第 2 页或旧筛选里，误以为新记录没保存。
  useEffect(() => {
    setRows(null); setTotal(0); setSums({})
    setQ('')
    setFilters({})
    setSort('')
    setOrder('desc')
    setPage(1)
    setSelected([])
  }, [table])
  useEffect(() => { setSelected([]) }, [q, filters, page, sort, order])
  useEffect(() => {
    const t = setTimeout(load, 200)
    return () => { clearTimeout(t); requestSeq.current++ }
  }, [load])

  // 浏览器会按实际内容调整列宽。冻结列以相邻表头的真实宽度为准，
  // 在长项目名、不同窗口宽度和没有勾选列的只读模式下都能贴齐。
  useLayoutEffect(() => {
    const scroller = tableScrollRef.current
    const name = scroller?.querySelector('thead .project-ledger-name')
    if (!scroller || !name) return
    const check = scroller.querySelector('thead .project-ledger-check')
    const updateOffsets = () => {
      scroller.style.setProperty('--ledger-check-width', `${check?.getBoundingClientRect().width ?? 0}px`)
      scroller.style.setProperty('--ledger-name-width', `${name.getBoundingClientRect().width}px`)
    }
    updateOffsets()
    const observer = new ResizeObserver(updateOffsets)
    observer.observe(name, { box: 'border-box' })
    if (check) observer.observe(check, { box: 'border-box' })
    return () => observer.disconnect()
  }, [isProjectLedger, def, hasRows, canWrite])

  useLayoutEffect(() => {
    if (tableScrollRef.current) tableScrollRef.current.scrollTop = 0
  }, [table, page, q, filters, sort, order])

  const afterRecordSaved = useCallback((_id: number, isNew: boolean) => {
    if (isNew) {
      // 新增记录默认按 id 倒序显示在第一页；清掉旧查询条件，确保保存后立刻看得见。
      setQ('')
      setFilters({})
      setSort('')
      setOrder('desc')
      setPage(1)
    }
    setReloadSeq(n => n + 1)
    // 项目/合同既影响总览，也会成为其它表单的下拉选项。
    void Promise.all([refreshDash(), refreshMeta()])
  }, [refreshDash, refreshMeta])

  /* ---------- 排序 ---------- */
  const toggleSort = (name: string) => {
    if (sort === name) setOrder(o => (o === 'desc' ? 'asc' : 'desc'))
    else { setSort(name); setOrder('desc') }
    setPage(1)
  }

  /* ---------- 删除 ---------- */
  /**
   * 统一的删除结果提示。
   * 后端如果 snapshot 失败会带回 trashError —— 记录已经删了、但没进回收站，
   * 还原不了。这种情况必须说清楚，不能照旧回一句「30 天内可以还原」。
   */
  /**
   * 关联数据计数提示。
   * 后端返回的键是**表名**（schedules / payments / contract_changes…），
   * 原来直接拼进确认框，中文界面上就成了「将同时处理：schedules 2、payments 3」。
   * 翻译放在这里而不是服务端：接口保持机器可读，展示归展示。
   */
  const depText = (deps: Record<string, number> | undefined) =>
    Object.entries(deps || {})
      .filter(([, v]) => v > 0)
      .map(([k, v]) => `${k === 'attachments' ? '附件' : (meta?.tables?.[k]?.label || k)} ${v}`)
      .join('、')

  /**
   * 删除后的提示。
   * 附件默认跟着记录一起进回收站（解除关联，文件不删），要等「彻底删除」或满 30 天
   * 才清理 —— 所以这里说的是「N 个附件一并在回收站」，而不是「含 N 个附件」。
   * 以前那句话读起来像"已经删掉了"，用户还原回来发现扫描件没了才知道不是。
   */
  const afterDelete = (r: DeleteResult | undefined, extra = '') => {
    const kept = Number(r?.keptAttachments || r?.keptFiles || 0)
    const gone = Number(r?.removedAttachments || r?.removedFiles || 0)
    const attNote = kept ? `（${kept} 个附件一并在回收站，彻底删除时才清理文件）`
      : gone ? `（含 ${gone} 个附件，已删除）` : ''
    if (r?.trashError) {
      toast(`已删除${extra}${attNote}，但回收站没存下快照（${r.trashError}），这条记录无法还原`, 'err', 9000)
    } else {
      toast(`已删除${extra}${attNote}`, 'ok')
    }
  }

  const doDelete = async (row: Row) => {
    const label = row[def?.display || 'name'] ?? `#${row.id}`
    const ok = await confirm(
      `删除「${label}」？`,
      '删除的记录（含附件）会进回收站，30 天内可以还原。',
      '删除', true,
    )
    if (!ok) return
    try {
      const r = await http.remove(table, row.id)
      afterDelete(r)
      void load(); void refreshDash()
    } catch (e: any) {
      // 409 = 有关联数据，需要二次确认级联
      if (e.status === 409 && e.data?.needConfirm) {
        const deps = depText(e.data.dependents)
        const ok2 = await confirm('存在关联数据', `将同时处理：${deps}。确定继续？`, '确定删除', true)
        if (!ok2) return
        try {
          const r2 = await http.remove(table, row.id, { cascade: true })
          afterDelete(r2); void load(); void refreshDash()
        } catch (e2) { toast((e2 as Error).message, 'err') }
      } else toast(e.message, 'err')
    }
  }

  const doBatchDelete = async () => {
    if (!selected.length) return
    const ok = await confirm(`删除选中的 ${selected.length} 条？`, '删除的记录（含附件）会进回收站，30 天内可以还原。', '删除', true)
    if (!ok) return
    try {
      const r = await http.batchDelete(table, selected, {})
      afterDelete(r, ` ${selected.length} 条`)
      setSelected([]); void load(); void refreshDash()
    } catch (e: any) {
      if (e.status === 409 && e.data?.needConfirm) {
        const deps = depText(e.data.dependents)
        const ok2 = await confirm('存在关联数据', `将同时处理：${deps}。确定继续？`, '确定删除', true)
        if (!ok2) return
        const r2 = await http.batchDelete(table, selected, { cascade: true })
        afterDelete(r2, ` ${selected.length} 条`)
        setSelected([]); void load(); void refreshDash()
      } else toast(e.message, 'err')
    }
  }

  /* ---------- 按付款条款生成收付款计划 ---------- */
  const genPlan = async (row: Row) => {
    const name = row[def?.display || 'name'] ?? `#${row.id}`
    try {
      // 先预览：后端会解析付款条款，返回要生成的节点
      const p: any = await api(`/api/contract/${row.id}/plan`, {
        method: 'POST',
        body: JSON.stringify({ preview: true }),
      })
      const nodes: any[] = p.nodes || []
      if (!nodes.length) {
        toast('这份合同的「付款条款」里没读到付款比例，请先补充，例如：预付30%，到货40%，验收25%，质保5%', 'err', 6000)
        return
      }
      const existN = n0(p.existing)
      const body = (
        <div className="space-y-3">
          <div className="text-body text-ink-500">
            合同「{name}」最终金额 <b className="text-ink-900">¥{fmtMoney(p.contract?.amount)}</b>，
            按付款条款将生成 <b className="text-ink-900">{nodes.length}</b> 个收付款节点：
          </div>
          <div className="max-h-56 overflow-y-auto rounded-tile bg-slate-50 p-3">
            {nodes.map((n, i) => (
              <div key={i} className="flex flex-wrap items-center gap-2 py-1.5 text-tiny">
                <span className="w-16 flex-none text-ink-500">{n.phase}</span>
                <span className={cn('w-12 flex-none rounded-full px-2 text-center',
                  n.direction === 'in' ? 'bg-emerald-50 text-emerald-600' : 'bg-red-50 text-red-500')}>
                  {n.direction === 'in' ? '收' : '付'}
                </span>
                <span className="flex-1 whitespace-nowrap text-right tnum text-ink-900">¥{fmtMoney(n.amount)}</span>
                <span className="w-full text-right text-ink-500 sm:w-auto">计划日 {n.due_date || '按合同日期推算'}</span>
              </div>
            ))}
          </div>
          {p.warnings?.map((w: string) => <p className="text-sm text-amber-700" key={w}>{w}</p>)}
          {existN > 0 && (
            <div className="rounded-tile bg-amber-50 px-3.5 py-2.5 text-tiny text-amber-700">
              将覆盖现有 {existN} 个计划节点的金额和日期。同阶段保留附件和备注，未匹配的旧节点会移除。
            </div>
          )}
        </div>
      )
      const ok = await confirm(
        existN > 0 ? '覆盖已有的收付款计划？' : '生成收付款计划？',
        body,
        existN > 0 ? '覆盖生成' : '生成',
        existN > 0,
      )
      if (!ok) return
      const r: any = await http.generatePlan(row.id, existN > 0, p.revision)
      toast(`已生成 ${r.created} 个收付款计划节点`, 'ok')
      ;(r.warnings || []).forEach((w: string) => toast(w, 'warn', 6000))
      void refreshDash()
      // 生成完直接跳到计划页，方便核对
      if (r.created > 0) setTimeout(() => nav('/t/schedules'), 800)
    } catch (e) {
      toast((e as Error).message, 'err', 5000)
    }
  }

  /* ---------- 统计条（项目页用） ---------- */
  const t = dash?.totals ?? EMPTY_TOTALS
  const strip = useMemo(() => {
    switch (table) {
      case 'projects': return [
        { label: '项目总数', value: fmtInt(t.project_count), unit: '个', tone: 'brand' as const, icon: FolderKanban },
        { label: '进行中', value: fmtInt(t.project_active), unit: '个', tone: 'cyan' as const, icon: TrendingUp },
        { label: '应收未收', value: fmtWan(t.receivable), unit: '万元', tone: 'purple' as const, icon: Wallet },
        { label: '已完工', value: fmtInt(t.project_done), unit: '个', tone: 'green' as const, icon: Coins },
      ]
      case 'contracts': return [
        { label: '收入合同额', value: fmtWan(t.contract_in), unit: '万元', tone: 'brand' as const, icon: ScrollText },
        { label: '支出合同额', value: fmtWan(t.contract_out), unit: '万元', tone: 'warm' as const, icon: Coins },
        { label: '合同份数', value: fmtInt(t.contract_count), unit: '份', tone: 'cyan' as const, icon: FileSpreadsheet },
        { label: '变更金额', value: fmtWan(n0(t.change_in) + n0(t.change_out)), unit: '万元', tone: 'purple' as const, icon: FilePenLine },
      ]
      case 'payments': return [
        { label: '累计回款', value: fmtWan(t.paid_in), unit: '万元', tone: 'green' as const, icon: Wallet },
        { label: '累计付款', value: fmtWan(t.paid_out), unit: '万元', tone: 'warm' as const, icon: Coins },
        { label: '回款率', value: n0(t.collect_rate).toFixed(1), unit: '%', tone: 'brand' as const, icon: TrendingUp },
        { label: '笔数', value: fmtInt(t.payment_count), unit: '笔', tone: 'cyan' as const, icon: ReceiptText },
      ]
      case 'invoices': return [
        { label: '销项已开票', value: fmtWan(t.inv_out), unit: '万元', tone: 'brand' as const, icon: ReceiptText },
        { label: '进项已收票', value: fmtWan(t.inv_in), unit: '万元', tone: 'cyan' as const, icon: ReceiptText },
        { label: '已开票未收', value: fmtWan(t.inv_out_unpaid), unit: '万元', tone: 'warm' as const, icon: AlertTriangle },
        { label: '已收款未开票', value: fmtWan(t.paid_in_no_inv), unit: '万元', tone: 'purple' as const, icon: AlertTriangle },
      ]
      case 'expenses': return [
        { label: '实际成本', value: fmtWan(t.cost), unit: '万元', tone: 'warm' as const, icon: Coins },
        { label: '预算（支出合同）', value: fmtWan(t.contract_out), unit: '万元', tone: 'brand' as const, icon: ScrollText },
        { label: '成本执行率', value: n0(t.cost_used_rate).toFixed(1), unit: '%', tone: n0(t.cost_over) > 0 ? 'warm' as const : 'green' as const, icon: TrendingUp },
        { label: '动态毛利', value: fmtWan(t.actual_profit), unit: '万元', tone: 'green' as const, icon: Wallet },
      ]
      case 'schedules': return [
        { label: '计划节点', value: fmtInt(dash?.schedules?.totals?.node_count), unit: '个', tone: 'brand' as const, icon: Calendar },
        { label: '逾期节点', value: fmtInt(dash?.schedules?.totals?.overdue_count), unit: '个', tone: 'warm' as const, icon: AlertTriangle },
        { label: '7 天内到期', value: fmtInt(dash?.schedules?.buckets?.d7?.count), unit: '个', tone: 'purple' as const, icon: AlertTriangle },
        { label: '计划收款', value: fmtWan(dash?.schedules?.totals?.plan_in), unit: '万元', tone: 'green' as const, icon: Wallet },
      ]
      default: return []
    }
  }, [table, t, dash])

  if (!def) return <Empty title="未知数据表" />
  const Icon = TABLE_ICON[table] || Inbox
  const rawListFields = def.fields.filter(f => f.list)
  // 项目台账最常同时核对的是「项目名称」和「应收余额」。
  // 把余额提前到名称旁边，避免用户为了看剩余应收款先滚到表格底部再横向拖动。
  const priority = ['name', 'receivable', 'status', 'progress', 'manager', 'client_id', 'code']
  const listFields = isProjectLedger
    ? [...priority.flatMap(k => rawListFields.filter(f => f.name === k)),
        ...rawListFields.filter(f => !priority.includes(f.name))]
    : rawListFields
  const hasFilters = q.trim() || Object.values(filters).some(Boolean)
  const filterFields = def.fields.filter(f => (f.type === 'select' || f.type === 'ref') && f.list).slice(0, 3)
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const allChecked = rows?.length ? rows.every(r => selected.includes(r.id)) : false

  return (
    <div className={isProjectLedger ? 'project-ledger-page flex min-h-0 flex-1 flex-col gap-4' : 'space-y-4'}>
      <div className="flex shrink-0 flex-wrap items-center gap-3">
        <div className="min-w-0">
          <h1 className="text-page text-ink-900">{def.label}</h1>
          <p className="mt-1 hidden text-body text-ink-500 sm:block">{SUBTITLE[table]}</p>
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {table === 'invoices' && canWrite && (
            <Button variant="soft" onClick={async () => {
              const ok = await confirm('自动关联收款到发票？',
                '系统会把还没填「对应发票」的收付款，按项目 + 合同匹配到开票日期最早的发票上。只改「对应发票」字段，不动金额。')
              if (!ok) return
              try { const r = await http.backfillInvoices(); toast(r.linked ? `已关联 ${r.linked} 笔` : '没有可自动关联的记录', r.linked ? 'ok' : 'warn'); void load() }
              catch (e) { toast((e as Error).message, 'err') }
            }}>
              <Link2 size={16} /> 自动关联收款
            </Button>
          )}
          <a className="btn btn-soft" href={http.exportUrl(table, { q, ...filters, sort, order })}>
            <Download size={16} /> 导出
          </a>
          {canWrite && (
            <Button variant="primary" onClick={() => { setEditing(null); setFormOpen(true) }}>
              <Plus size={17} /> 新建{def.label}
            </Button>
          )}
        </div>
      </div>

      {/* ══════ 小指标卡 ══════ */}
      {!!strip.length && (
        <div className="ledger-metrics grid shrink-0 grid-cols-2 gap-2 sm:gap-3 lg:grid-cols-4">
          {strip.map((s, i) => (
            <Card key={i} className="flex items-center gap-3 p-3 sm:p-4">
              <IconTile icon={s.icon} tone={s.tone} size="sm" className="hidden sm:flex" />
              <div className="min-w-0">
                <div className="text-tiny text-ink-400">{s.label}</div>
                <div className="mt-0.5 flex items-baseline gap-1">
                  <span className="text-[19px] font-bold tnum leading-tight sm:text-[22px] text-ink-900">{s.value}</span>
                  <span className="text-tiny text-ink-400">{s.unit}</span>
                </div>
              </div>
            </Card>
          ))}
        </div>
      )}

      {/* ══════ 主体：数据表格 ══════ */}
      <div className={isProjectLedger ? 'flex min-h-0 flex-1 flex-col' : 'grid grid-cols-1 gap-4'}>
        <Card className={cn('ledger-table-wrap min-w-0', isProjectLedger && 'flex min-h-0 flex-1 flex-col')}>
          {/* 工具条 */}
          <div className={cn('ledger-tools flex shrink-0 flex-wrap items-center gap-2 p-3 sm:p-4',
            isProjectLedger && 'project-ledger-toolbar')}>
            <div className="relative w-full sm:w-[228px]">
              <Search size={15} className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-ink-400" />
              <Input value={q} onChange={e => { setQ(e.target.value); setPage(1) }}
                placeholder={`搜索${def.label}…`} className="!h-9 !pl-9 text-tiny" />
            </div>
            {filterFields.map(f => {
              const opts = f.type === 'ref'
                ? (meta?.options?.[f.refTable!] || []).map(o => ({ value: String(o.value), label: o.label }))
                : (f.options || []).map(o => (typeof o === 'string' ? { value: o, label: o } : o))
              return (
                <Select key={f.name} aria-label={f.label} value={filters[f.name] || ''}
                  onChange={e => { setFilters(s => ({ ...s, [f.name]: e.target.value })); setPage(1) }}
                  className="!h-9 w-auto min-w-[120px] text-tiny">
                  <option value="">全部{f.label}</option>
                  {opts.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                </Select>
              )
            })}
            {hasFilters && <button className="px-1 text-tiny text-blue-600" onClick={() => { setQ(''); setFilters({}); setPage(1) }}>清除筛选</button>}
            <span className="ml-auto whitespace-nowrap text-tiny text-ink-500" aria-live="polite">{busy ? '查询中…' : `共 ${total} 条`}</span>
          </div>

          {/* 选中操作条 */}
          {selected.length > 0 && (
            <div className={cn('mx-3 mb-3 flex flex-wrap items-center gap-3 rounded-tile bg-blue-50 px-4 py-2.5',
              isProjectLedger && 'shrink-0 flex-wrap')}>
              <span className="text-tiny font-medium text-blue-700">已选 {selected.length} 条</span>
              <a className="btn btn-sm btn-soft !h-8 !px-3 text-tiny" href={http.exportUrl(table, { q, ...filters, sort, order, ids: selected.join(',') })}>导出所选</a>
              {canWrite && (
                <Button size="sm" variant="danger" onClick={doBatchDelete}>
                  <Trash2 size={14} /> 批量删除
                </Button>
              )}
              <button onClick={() => setSelected([])} className="ml-auto text-tiny text-ink-400 hover:text-ink-700">取消选择</button>
            </div>
          )}

          {/* 表格 */}
          {rows === null ? (
            <div className={cn('space-y-2 px-5 pb-5', isProjectLedger && 'min-h-0 flex-1 overflow-auto')}>
              {[0, 1, 2, 3, 4].map(i => <Skeleton key={i} className="h-12" />)}
            </div>
          ) : !rows.length ? (
            <Empty icon={Icon} className={isProjectLedger ? 'min-h-0 flex-1 overflow-auto' : undefined}
              title={`还没有${def.label}数据`}
              hint={canWrite ? `点右上角「新建${def.label}」开始录入` : '当前筛选条件下没有记录'} />
          ) : (
            <div className={cn(
              'overflow-x-auto pb-2',
              isProjectLedger && 'project-ledger-scroll',
            )}
              ref={isProjectLedger ? tableScrollRef : undefined}
              role={isProjectLedger ? 'region' : undefined}
              aria-label={isProjectLedger ? '项目台账表格' : undefined}
              tabIndex={isProjectLedger ? 0 : undefined}
            >
              <table className={cn(
                'tbl ledger-table min-w-full',
                isProjectLedger && 'project-ledger-table',
              )}>
                <thead>
                  <tr>
                    {canWrite && (
                      <th className={cn('w-10', table === 'projects' && 'project-ledger-sticky project-ledger-check')}>
                        <input type="checkbox" aria-label="选择本页全部记录" checked={allChecked}
                          ref={el => { if (el) el.indeterminate = selected.length > 0 && !allChecked }}
                          onChange={e => setSelected(e.target.checked ? rows.map(r => r.id) : [])}
                          className="h-4 w-4 cursor-pointer rounded accent-blue-500" />
                      </th>
                    )}
                    {listFields.map(f => (
                      <th key={f.name} style={{ minWidth: f.width }}
                        aria-sort={sort !== f.name ? 'none' : order === 'asc' ? 'ascending' : 'descending'} className={cn(
                        f.type === 'money' && 'text-right',
                        table === 'projects' && f.name === 'name' && 'project-ledger-sticky project-ledger-name',
                        table === 'projects' && f.name === 'receivable' && 'project-ledger-sticky project-ledger-balance',
                      )}>
                        <button onClick={() => toggleSort(f.name)}
                          className="inline-flex items-center gap-1 transition-colors duration-200 hover:text-brand">
                          {f.label}
                          {sort !== f.name ? <ArrowUpDown size={12} className="opacity-50" />
                            : order === 'asc' ? <ArrowUp size={14} className="text-blue-600" /> : <ArrowDown size={14} className="text-blue-600" />}
                        </button>
                      </th>
                    ))}
                    <th className="ledger-actions text-right">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map(r => (
                    <tr key={r.id} aria-selected={selected.includes(r.id)} className={cn(selected.includes(r.id) && 'bg-blue-50/60')}>
                      {canWrite && (
                        <td className={cn(
                          table === 'projects' && 'project-ledger-sticky project-ledger-check',
                          selected.includes(r.id) && table === 'projects' && 'bg-blue-50',
                        )}>
                          <input type="checkbox" aria-label={`选择记录 ${r.id}`} checked={selected.includes(r.id)}
                            onChange={e => setSelected(s => e.target.checked ? [...s, r.id] : s.filter(x => x !== r.id))}
                            className="h-4 w-4 cursor-pointer rounded accent-blue-500" />
                        </td>
                      )}
                      {listFields.map(f => (
                        <td key={f.name} className={cn(
                          f.type === 'money' && 'text-right whitespace-nowrap',
                          (f.type === 'date' || f.name === 'code') && 'whitespace-nowrap',
                          table === 'projects' && f.name === 'name' && 'project-ledger-sticky project-ledger-name',
                          table === 'projects' && f.name === 'receivable' && 'project-ledger-sticky project-ledger-balance',
                          selected.includes(r.id) && table === 'projects' && ['name', 'receivable'].includes(f.name) && 'bg-blue-50',
                        )}>
                          {renderCell(table, f, r, meta)}
                        </td>
                      ))}
                      <td className="ledger-actions text-right">
                        <div className="flex items-center justify-end gap-1">
                          {table === 'projects' && (
                            <Link to={`/p/${r.id}`} className="rounded-[10px] px-2.5 py-1 text-tiny text-brand transition-colors duration-200 hover:bg-blue-50">
                              详情
                            </Link>
                          )}
                          {table === 'contracts' && canWrite && (
                            <button
                              onClick={() => genPlan(r)}
                              title="按合同里的付款条款自动拆出收付款计划节点"
                              className="flex h-8 items-center gap-1 rounded-[10px] px-2.5 text-tiny text-brand transition-colors duration-200 hover:bg-blue-50"
                            >
                              <Calendar size={14} /> 生成计划
                            </button>
                          )}
                          {canWrite && (
                            <>
                              <button onClick={() => { setEditing(r); setFormOpen(true) }}
                                className="flex h-8 w-8 items-center justify-center rounded-[10px] text-ink-400 transition-colors duration-200 hover:bg-slate-100 hover:text-ink-900"
                                title="编辑"><Pencil size={15} /></button>
                              <button onClick={() => doDelete(r)}
                                className="flex h-8 w-8 items-center justify-center rounded-[10px] text-ink-400 transition-colors duration-200 hover:bg-red-50 hover:text-down"
                                title="删除"><Trash2 size={15} /></button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className={cn(isProjectLedger && 'project-ledger-footer')}>
            {/* 合计行 */}
            {rows?.length && listFields.some(f => f.type === 'money') ? (
              <div className="mx-5 mb-4 flex flex-wrap items-center gap-x-5 gap-y-1.5 rounded-tile bg-slate-50 px-4 py-2.5">
                <span className="text-tiny font-medium text-ink-500">筛选合计 · {total} 条{table === 'invoices' ? '（不含作废金额）' : ''}</span>
                {listFields.filter(f => f.type === 'money').map(f => (
                  <span key={f.name} className="text-tiny text-ink-500">
                    {f.label} <b className="tnum text-ink-900">¥{fmtMoney(sums[f.name] || 0)}</b>
                  </span>
                ))}
              </div>
            ) : null}

            {/* 分页 */}
            {totalPages > 1 && (
              <div className="flex items-center justify-between px-5 pb-5">
                <span className="text-tiny text-ink-400">第 {page} / {totalPages} 页</span>
                <div className="flex items-center gap-2">
                  <Button size="sm" variant="soft" disabled={page <= 1} onClick={() => setPage(p => p - 1)}>
                    <ChevronLeft size={15} /> 上一页
                  </Button>
                  <Button size="sm" variant="soft" disabled={page >= totalPages} onClick={() => setPage(p => p + 1)}>
                    下一页 <ChevronRight size={15} />
                  </Button>
                </div>
              </div>
            )}
          </div>
        </Card>

      </div>

      {confirmNode}
      <RecordForm
        open={formOpen} table={table} record={editing} meta={meta!} preset={preset}
        onClose={() => { setFormOpen(false); setPreset(undefined) }}
        onSaved={afterRecordSaved}
      />
    </div>
  )
}

const SUBTITLE: Record<string, string> = {
  projects: '查看项目进度、合同金额和应收余额，点击项目名称查看明细。',
  contracts: '收入与支出合同集中管理，变更金额自动计入最终金额',
  contract_changes: '增补、削减、工期与范围调整都记在这里，已确认的会计入合同最终金额',
  schedules: '按付款条款拆出的收付款节点，自动冲抵实际收付款',
  payments: '每一笔回款与付款，登记后自动冲抵对应的计划节点',
  invoices: '作废发票保留原记录，金额不计入开票和对账汇总。',
  expenses: '真实发生的人工、材料、分包等支出，决定项目的真实利润',
  materials: '设备线缆采购清单，跟踪到货与安装进度',
  maintenance: '质保期内的报修与处理记录，区分质保内外',
  partners: '甲方、供应商、分包商的联系方式与开票资料',
}

/* ---------------- 单元格渲染 ---------------- */
function renderCell(table: string, f: any, r: Row, meta: any) {
  const v = r[f.name]
  const nameKey = `${f.name}_name`

  if (f.type === 'ref') {
    const label = r[nameKey]
    if (!label) return <span className="text-ink-300">—</span>
    // 项目列做成可点链接
    if (f.refTable === 'projects') {
      return <Link to={`/p/${v}`} className="font-medium text-brand transition-opacity duration-200 hover:opacity-70">{label}</Link>
    }
    return <span className="text-ink-700">{label}</span>
  }

  if (f.type === 'money') {
    const danger = f.danger && n0(v) > 0
    return <span className={cn('tnum', danger ? 'font-semibold text-down' : 'text-ink-900')}>¥{fmtMoney(v)}</span>
  }

  if (f.type === 'percent' && f.name !== 'progress') return <span className="tnum text-ink-700">{n0(v)}%</span>

  if (f.name === 'progress') {
    return (
      <div className="flex items-center gap-2">
        <Progress value={n0(v)} tone="brand" className="!w-16" />
        <span className="w-8 text-tiny tnum text-ink-400">{n0(v)}%</span>
      </div>
    )
  }

  if (f.name === 'state') {
    const tone = BADGE_TONE[String(v)] || 'gray'
    return <Pill tone={tone} dot>{v || '—'}</Pill>
  }

  if (f.badge) {
    const tone = BADGE_TONE[String(v)] || 'gray'
    // 收/付方向用颜色区分
    if (v === 'in' || v === 'out') {
      const isIn = v === 'in'
      const txt = table === 'invoices' ? (isIn ? '进项' : '销项') : (isIn ? '收款' : '付款')
      return <Pill tone={isIn ? 'green' : 'red'} dot>{txt}</Pill>
    }
    return v ? <Pill tone={tone} dot>{v}</Pill> : <span className="text-ink-300">—</span>
  }

  if (f.name === 'manager' || f.name === 'operator' || f.name === 'handler' || f.name === 'contact') {
    return v
      ? <span className="inline-flex items-center gap-2"><Avatar name={String(v)} size={24} /><span className="text-ink-700">{v}</span></span>
      : <span className="text-ink-300">—</span>
  }

  if (f.type === 'date') return <span className="tnum text-ink-500">{v ? String(v).slice(0, 10) : '—'}</span>
  if (f.type === 'multi') {
    const list = String(v || '').split(',').map(s => s.trim()).filter(Boolean)
    if (!list.length) return <span className="text-ink-300">—</span>
    return <span className="flex flex-wrap gap-1">{list.slice(0, 2).map((x, i) => <Pill key={i} tone="gray">{x}</Pill>)}
      {list.length > 2 && <Pill tone="gray">+{list.length - 2}</Pill>}</span>
  }

  const txt = v === null || v === undefined || v === '' ? null : String(v)
  if (!txt) return <span className="text-ink-300">—</span>
  if (table === 'projects' && f.name === 'name') {
    return <Link to={`/p/${r.id}`} className="block min-w-[168px] max-w-[260px] font-semibold text-ink-900 hover:text-blue-600 [overflow-wrap:anywhere]">{txt}</Link>
  }
  return <span className={cn(truncateClass(f))} title={txt.length > 24 ? txt : undefined}>{txt}</span>
}

const truncateClass = (f: any) => f.width && f.width > 200 ? 'block max-w-[260px] truncate text-ink-900' : 'text-ink-700'
