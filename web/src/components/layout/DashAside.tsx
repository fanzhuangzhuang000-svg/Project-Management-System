import { useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import {
  Wallet, ReceiptText, FilePlus2, Bell,
  Bot, FileDown, Upload, Medal, ChevronRight,
} from 'lucide-react'
import { http, type Dashboard, type NoticeRow, type User } from '@/lib/api'
import { cn, fmtWan, n0 } from '@/lib/utils'

export function DashAside({ dash, user, onOpenTodo }: { dash?: Dashboard | null; user: User; onOpenTodo: () => void }) {
  const nav = useNavigate()
  const canWrite = (table: string) => user.perms.all || user.perms.write.includes(table)
  const canUse = (key: string) => user.perms.all || user.perms.sys.includes(key)

  /* ---- 排行（用真实回款率） ---- */
  const rate = n0(dash?.totals?.collect_rate)
  const rank = (dash?.collect_rank || []).slice(0, 5)

  /* ---- 通知公告 ---- */
  const [notices, setNotices] = useState<{ company: NoticeRow[]; holiday: NoticeRow[]; system: NoticeRow[] } | null>(null)
  const [noticeTab, setNoticeTab] = useState<'company' | 'system' | 'holiday'>('company')
  useEffect(() => {
    let alive = true
    http.notices()
      .then(r => { if (alive) setNotices(r) })
      .catch(() => { if (alive) setNotices({ company: [], holiday: [], system: [] }) })
    return () => { alive = false }
  }, [])
  const noticeRows = notices ? notices[noticeTab] : []

  /* ---- 常用功能宫格 ---- */
  const quick = [
    { icon: Wallet, label: '快速记收款', bg: 'bg-emerald-50 text-emerald-700', to: '/t/payments?quick=in', visible: canWrite('payments') },
    { icon: ReceiptText, label: '快速记付款', bg: 'bg-orange-50 text-orange-700', to: '/t/payments?quick=out', visible: canWrite('payments') },
    { icon: FilePlus2, label: '新建发票', bg: 'bg-blue-50 text-blue-700', to: '/t/invoices?quick=new', visible: canWrite('invoices') },
    { icon: Bell, label: '待办清单', bg: 'bg-violet-50 text-violet-700', to: 'todo', visible: true },
    { icon: FilePlus2, label: '新建合同', bg: 'bg-blue-50 text-blue-700', to: '/t/contracts?quick=new', visible: canWrite('contracts') },
    { icon: Bot, label: 'AI助手', bg: 'bg-violet-50 text-violet-700', to: 'ai', visible: true },
    { icon: FileDown, label: '报表统计', bg: 'bg-cyan-50 text-cyan-700', to: '/reports', visible: true },
    { icon: Upload, label: '数据导入', bg: 'bg-emerald-50 text-emerald-700', to: '/import', visible: canUse('import') },
  ].filter(item => item.visible)
  const onQuick = (q: typeof quick[number]) => {
    if (q.to === 'ai') { window.dispatchEvent(new CustomEvent('open-ai-assistant')); return }
    if (q.to === 'todo') { onOpenTodo(); return }
    nav(q.to)
  }

  return (
    <aside className="dash-aside no-scrollbar mt-4 min-w-0 xl:mt-0 xl:w-[320px] xl:flex-none xl:overflow-y-auto xl:pb-24 xl:pr-6 xl:pt-5">
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-1">
        {dash?.totals?.contract_in != null && dash.totals.paid_in != null && (
          <section className="card p-5">
            <div className="flex items-center justify-between">
              <h2 className="text-cardtitle text-ink-900">整体回款率</h2>
              <Link to="/reports" className="flex items-center gap-1 text-tiny text-blue-600">报表 <ChevronRight size={13} /></Link>
            </div>
            <div className="my-2 flex items-baseline gap-1 text-ink-900">
              <b className="tnum text-[30px] leading-tight">{rate.toFixed(1)}</b><span className="text-ink-500">%</span>
            </div>
            <div className="h-2 overflow-hidden rounded-full bg-track">
              <div className="h-full rounded-full bg-emerald-500" style={{ width: Math.min(100, Math.max(0, rate)) + '%' }} />
            </div>
            <div className="mt-3 flex flex-wrap justify-between gap-x-3 gap-y-1 text-tiny text-ink-500">
              <span>已收 <b className="tnum text-ink-800">{fmtWan(dash.totals.paid_in)}</b> 万</span>
              <span>应收 <b className="tnum text-ink-800">{fmtWan(dash.totals.receivable)}</b> 万</span>
            </div>
          </section>
        )}
        <div className="card px-4 pb-3 pt-4">
          <div className="mb-3 flex items-center justify-between px-1">
            <span className="text-cardtitle text-ink-700">常用功能</span>
          </div>
          <div className="grid grid-cols-4 gap-y-3">
            {quick.map((q, i) => (
              <button key={i} onClick={() => onQuick(q)}
                className="group flex flex-col items-center gap-1.5 rounded-tile py-1.5 transition-transform duration-200 hover:-translate-y-0.5">
                <span className={cn('flex h-10 w-10 items-center justify-center rounded-xl transition-shadow duration-200 group-hover:shadow-soft', q.bg)}>
                  <q.icon size={18} />
                </span>
                <span className="text-[11px] text-ink-500">{q.label}</span>
              </button>
            ))}
          </div>
        </div>

        {/* ════ 3. 排行统计：项目回款率 Top5 ════ */}
        <div className="card px-4 pb-3 pt-4">
          <div className="mb-2 flex items-center justify-between px-1">
            <span className="text-cardtitle text-ink-700">回款率排行</span>
            <Link to="/t/projects" className="flex items-center gap-0.5 text-[11px] text-ink-400 transition-colors duration-200 hover:text-brand">
              全部 <ChevronRight size={12} />
            </Link>
          </div>
          {rank.length ? (
            <div className="space-y-0.5">
              {rank.map((r, i) => (
                <Link key={r.id} to={`/p/${r.id}`}
                  className="flex items-center gap-2.5 rounded-tile px-2 py-2 transition-colors duration-200 hover:bg-slate-50">
                  {i < 3 ? (
                    <Medal size={18} className={cn('flex-none',
                      i === 0 ? 'text-amber-400' : i === 1 ? 'text-slate-400' : 'text-orange-400')} />
                  ) : (
                    <span className="flex h-5 w-5 flex-none items-center justify-center rounded-full bg-blue-50 text-[11px] font-bold text-brand tnum">
                      {i + 1}
                    </span>
                  )}
                  <span className="min-w-0 flex-1 truncate text-body text-ink-700">{r.name}</span>
                  <span className="tnum text-body font-bold text-ink-900">{r.rate}%</span>
                </Link>
              ))}
            </div>
          ) : (
            <p className="px-2 py-4 text-center text-tiny text-ink-400">录入合同和收款后，这里排出回款率 Top5</p>
          )}
        </div>

        {/* ════ 4. 通知公告 ════ */}
        <div className="card px-4 pb-3 pt-4">
          <div className="mb-2 flex items-center gap-1 px-1">
            {([['company', '公司公告'], ['system', '系统通知'], ['holiday', '放假通知']] as const).map(([k, label]) => (
              <button key={k} onClick={() => setNoticeTab(k)}
                className={cn('rounded-full px-2.5 py-1 text-[11px] font-medium transition-all duration-200',
                  noticeTab === k ? 'bg-blue-50 text-brand' : 'text-ink-400 hover:text-ink-700')}>
                {label}
              </button>
            ))}
          </div>
          <div className="space-y-0.5">
            {noticeRows.length ? noticeRows.map((n, i) => (
              <div key={i} className="flex items-center gap-2 rounded-tile px-2 py-2 transition-colors duration-200 hover:bg-slate-50">
                <span className="min-w-0 flex-1 truncate text-tiny text-ink-700">{n.title}</span>
                <NoticeTag tag={n.tag} />
                <span className="flex-none tnum text-[11px] text-ink-400">{n.date}</span>
              </div>
            )) : (
              <p className="px-2 py-4 text-center text-tiny text-ink-400">暂无通知</p>
            )}
          </div>
        </div>
      </div>
    </aside>
  )
}

/** 紧急程度胶囊：一级红 / 二级橙 / 三级蓝（设计稿四之三） */
function NoticeTag({ tag }: { tag: string }) {
  if (tag === '一级') return <span className="flex-none rounded-full bg-down px-2 py-[1px] text-[10px] font-medium text-white">一级</span>
  if (tag === '二级') return <span className="flex-none rounded-full bg-orange-500 px-2 py-[1px] text-[10px] font-medium text-white">二级</span>
  if (tag === '三级') return <span className="flex-none rounded-full bg-brand px-2 py-[1px] text-[10px] font-medium text-white">三级</span>
  return <span className="flex-none rounded-full bg-slate-200 px-2 py-[1px] text-[10px] font-medium text-ink-500">{tag}</span>
}
