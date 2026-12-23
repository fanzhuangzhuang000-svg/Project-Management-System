import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  FolderKanban, ScrollText, Wallet, ReceiptText, ArrowUpRight, CircleCheck, CalendarDays,
} from 'lucide-react'
import { Card, Empty, Skeleton } from '@/components/ui/primitives'
import { BriefingCard } from '@/components/dashboard/BriefingCard'
import { useApp, DEFAULT_SETTINGS } from '@/app-context'
import { EMPTY_TOTALS } from '@/lib/api'
import { cn, fmtWan, n0, renderWelcome, pickWelcomeSlot, resolveSubtitle } from '@/lib/utils'

/**
 * 工作台首页 · 管理系统 2.0 风格
 *   1. 顶部大 Banner（浅蓝渐变 + 3D 弱电插画）
 *   2. 四张彩色渐变入口大卡（项目总览/合同管理/收付款/发票管理）
 *   3. 数据统计卡（本周/本月切换：四大数字 + 六小指标）
 *   4. 底部左右：待办总览环形图 + 项目执行概览进度条
 * 右侧辅助栏在 AppShell 里（DashAside）。
 */
export default function DashboardPage() {
  const { dash, loading, refreshDash, settings } = useApp()
  const [range, setRange] = useState<'week' | 'month'>('month')

  useEffect(() => { void refreshDash() }, [refreshDash])

  const d = dash
  const t = d?.totals ?? EMPTY_TOTALS
  const mom = d?.mom

  /* ---------- Banner 欢迎语（沿用系统设置模板） ---------- */
  const S = settings || DEFAULT_SETTINGS
  const welcomeText = renderWelcome(String(S[pickWelcomeSlot()] ?? ''), S.company_name)
  // 副标题：fixed=固定文案，daily=每日随机打工人语录（仅替换文本，排版样式不变）
  const subtitleText = resolveSubtitle(S.subtitle_mode, S.welcome_subtitle)

  // 数据统计卡的「更新时间」= 当前时刻（HH:MM）。以前这里写死 08:30，几点打开都显示 08:30。
  const now = new Date()
  const updatedAt = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`

  /* ---------- 四张渐变入口卡 ---------- */
  const activeCount = n0(t.project_active)
  const entryCards = [
    {
      key: 'projects', to: '/t/projects', bg: 'grad-entry-1',
      icon: FolderKanban, title: '项目总览', sub: `${activeCount} 个在建项目`,
    },
    {
      key: 'contracts', to: '/t/contracts', bg: 'grad-entry-2',
      icon: ScrollText, title: '合同管理', sub: `共 ${n0(t.contract_count)} 份合同`,
    },
    {
      key: 'payments', to: '/t/payments', bg: 'grad-entry-3',
      icon: Wallet, title: '收付款', sub: `应收 ${fmtWan(t.receivable)} 万`,
    },
    {
      key: 'invoices', to: '/t/invoices', bg: 'grad-entry-4',
      icon: ReceiptText, title: '发票管理', sub: `待开 ${fmtWan(t.uninvoiced_out)} 万`,
    },
  ]

  /* ---------- 数据统计：本周/本月切换 ---------- */
  // 四个大数字在两个 tab 下含义一致（新增合同额 / 总合同额 / 新增回款 / 总回款），只是周期不同。
  // 以前「本周」把第一、三张卡临时换成了收款/付款 —— 一点 tab 就发现「新增合同额」没了；
  // 而「本月」的第一张卡又错用了合同总额，和右边「总合同额」是同一个数（看着像重复）。
  const isWeek = range === 'week'
  const nc = d?.new_contract
  const newContract = isWeek ? nc?.week : nc?.month
  const prevNewContract = nc?.prev_month
  const fmtDelta = (v: number | null | undefined) => {
    if (v == null || !Number.isFinite(v) || v === 0) return null
    return v > 0 ? { up: true, text: `▲${Math.abs(Math.round(v))}%` } : { up: false, text: `▼${Math.abs(Math.round(v))}%` }
  }
  // 新增合同额的环比：本月 vs 上月，两边都是「新签收入合同额」（后端按签订日期算）
  const newContractMom = Number(prevNewContract) > 0
    ? ((n0(newContract) - n0(prevNewContract)) / Number(prevNewContract)) * 100
    : null
  const bigStats = [
    { label: isWeek ? '本周新增合同' : '本月新增合同', value: fmtWan(newContract), unit: '万',
      delta: isWeek ? null : fmtDelta(newContractMom), tone: 'blue' },
    { label: '收入合同总额', value: fmtWan(t.contract_in), unit: '万',
      delta: null, tone: 'blue' },
    { label: isWeek ? '本周回款' : '本月回款', value: isWeek ? fmtWan(d?.week?.in) : fmtWan(d?.month_in), unit: '万',
      delta: null, tone: 'green' },
    { label: '总回款', value: fmtWan(t.paid_in), unit: '万',
      delta: fmtDelta(pct(mom?.paid_in, t.paid_in)), tone: 'green' },
  ]
  const smallStats = [
    { label: '在建项目', value: `${activeCount}个` },
    { label: '管理人员', value: `${n0(d?.extra?.staff)}人` },
    { label: '设备总数', value: `${n0(t.material_count)}台` },
    { label: '本月新增', value: `${n0(d?.extra?.new_projects)}个项目` },
    { label: '故障售后', value: `${n0(t.maint_open)}单` },
    { label: '待处理记录', value: d?.extra?.todo_count != null ? `${n0(d.extra.todo_count)}项` : '—' },
  ]

  /* ---------- 待办总览（环形图四段：逾期未收/7天内到期/竣工未收/售后待处理） ---------- */
  const todoSlices = useMemo(() => {
    const overdueIn = n0((d?.reminders || []).find(r => r.kind === 'overdue_in')?.count)
    const due7 = n0((d?.reminders || []).find(r => r.kind === 'due_7')?.count)
    const maint = n0((d?.reminders || []).find(r => r.kind === 'maint')?.count)
    const doneUnpaid = n0((d?.reminders || []).find(r => r.kind === 'done_unpaid')?.count)
    // done_unpaid 在 db.js 里是「已过竣工日期、款还没收齐的项目数」，
    // 既不是「待审合同」也不是「已收未开票」—— 标签必须跟数据口径一致（这里以前写错了）。
    return [
      { label: '逾期未收', value: overdueIn, color: '#EF4444', unit: '笔', to: '/t/schedules' },
      { label: '7天内到期', value: due7, color: '#F59E0B', unit: '笔', to: '/t/schedules' },
      { label: '竣工未收', value: doneUnpaid, color: '#3B82F6', unit: '个', to: '/t/projects' },
      { label: '售后待处理', value: maint, color: '#8B5CF6', unit: '单', to: '/t/maintenance' },
    ].filter(s => s.value > 0)
  }, [d])
  const todoTotal = todoSlices.reduce((s, x) => s + x.value, 0)

  /* ---------- 项目执行概览（横向进度条，取进行中项目） ---------- */
  const execProjects = useMemo(() => {
    const list = (d?.top_receivable || []).filter((p: any) => p.status === '进行中')
    const src = list.length ? list : (d?.top_receivable || [])
    return src.slice(0, 4)
  }, [d])

  if (loading && !d) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-[140px] w-full" />
        <div className="grid grid-cols-4 gap-4">
          {[0, 1, 2, 3].map(i => <Skeleton key={i} className="h-[100px]" />)}
        </div>
        <Skeleton className="h-[220px] w-full" />
      </div>
    )
  }

  return (
    <div className="dashboard space-y-4">
      <div className="project-banner relative isolate overflow-hidden rounded-2xl px-5 py-5 text-white sm:px-7">
        <ProjectSkyline />
        <div className="relative sm:max-w-[64%]">
          <div className="mb-2 flex items-center gap-1.5 text-[12px] text-white/80">
            <CalendarDays size={14} />
            {now.toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' })}
          </div>
          <h1 className="text-[22px] font-bold leading-tight sm:text-[28px]">{welcomeText}</h1>
          <p className="mt-1.5 text-body text-white/85">{subtitleText}</p>
        </div>
      </div>

      {/* ══════════ 2. 四张彩色渐变入口卡 ══════════ */}
      <div className="grid grid-cols-2 gap-2 sm:gap-3 md:grid-cols-4">
        {entryCards.map(c => (
          <Link key={c.key} to={c.to} data-grad={c.bg}
            className="entry-card group relative flex h-[100px] min-w-0 flex-col justify-center gap-2 rounded-2xl px-3 sm:px-4">
            <div className={cn('absolute inset-0 rounded-2xl', c.bg)} />
            <span className="relative flex items-center gap-2 text-[15px] font-bold text-ink-900">
              <c.icon size={19} className="entry-icon" />{c.title}
              <ArrowUpRight size={15} className="ml-auto text-ink-400 transition-transform group-hover:-translate-y-0.5" />
            </span>
            <span className="relative text-tiny font-medium leading-tight text-ink-600">{c.sub}</span>
          </Link>
        ))}
      </div>

      {/* ══════════ 今日经营简报（配置了 AI 才有内容，内部自己兜底） ══════════ */}
      <BriefingCard />

      {/* ══════════ 3. 数据统计卡 ══════════ */}
      <Card className="p-4 sm:p-5">
        <div className="flex items-center justify-between">
          <div className="flex flex-col sm:flex-row sm:items-baseline sm:gap-3">
            <span className="text-[15px] font-bold text-ink-900">数据统计</span>
            <span className="text-[11px] sm:text-[12px] text-ink-400">更新时间 {String(d?.today || '').slice(0, 10)} {updatedAt}</span>
          </div>
          <div className="flex items-center gap-1 rounded-full p-1" style={{ background: 'var(--tile-bg)' }}>
            {(['week', 'month'] as const).map(v => (
              <button key={v} onClick={() => setRange(v)}
                className={cn('rounded-full px-3.5 py-1 text-tiny font-medium transition-all duration-200',
                  range === v ? 'bg-surface text-ink-900 shadow-soft' : 'text-ink-400 hover:text-ink-700')}
                style={range === v ? { background: 'var(--card-bg)' } : undefined}>
                {v === 'week' ? '本周' : '本月'}
              </button>
            ))}
          </div>
        </div>

        {/* 第一行：四个大数字 */}
        <div className="mt-4 grid grid-cols-2 gap-2 sm:gap-3 md:grid-cols-4">
          {bigStats.map((b, i) => (
            <div key={i} className="min-w-0 rounded-tile bg-subtle px-2.5 py-3 sm:px-3">
              <div className="text-[12px] text-ink-500">{b.label}</div>
              <div className="mt-1 flex flex-wrap items-baseline gap-1">
                <span className="num-in break-all text-[19px] font-bold leading-tight sm:text-[23px] 2xl:text-[26px] tnum text-ink-900">
                  ¥{b.value ?? '0'}
                </span>
                <span className="text-[12px] text-ink-500">{b.unit}</span>
              </div>
              {b.delta && (
                <div className={cn('mt-1 text-[11px] font-medium tnum', b.delta.up ? 'text-down' : 'text-up')}>
                  较上月 {b.delta.text}
                </div>
              )}
            </div>
          ))}
        </div>

        {/* 第二行：六个小指标（细分隔线隔开） */}
        <div className="mt-4 grid grid-cols-3 gap-y-3 md:grid-cols-6" style={{ borderTop: '1px dashed var(--topbar-line)' }}>
          {smallStats.map((s, i) => (
            <div key={i} className="pt-3 text-center">
              <div className="text-[12px] text-ink-400">{s.label}</div>
              <div className="mt-0.5 text-[17px] font-bold tnum text-ink-900">{s.value}</div>
            </div>
          ))}
        </div>
      </Card>

      {/* ══════════ 4. 底部左右两卡 ══════════ */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        {/* 待办总览：环形图 + 图例 */}
        <Card className="min-w-0 p-4 sm:p-5">
          <div className="text-[15px] font-bold text-ink-900">待办总览</div>
          {todoTotal > 0 ? (
            <div className="mt-4 flex items-center gap-3 2xl:gap-8">
              {/* 环形图：纯 SVG conic 环（无依赖、按段着色） */}
              <div className="relative h-[126px] w-[126px] 2xl:h-[150px] 2xl:w-[150px] flex-none">
                <TodoDonut slices={todoSlices} />
                <div className="absolute inset-0 flex flex-col items-center justify-center">
                  <span className="num-in text-[34px] font-extrabold leading-none tnum text-ink-900">{todoTotal}</span>
                  <span className="mt-1 text-[12px] text-ink-400">重点事项</span>
                </div>
              </div>
              {/* 图例 */}
              <div className="min-w-0 flex-1 space-y-2">
                {todoSlices.map(s => (
                  <Link key={s.label} to={s.to}
                    className="flex items-center gap-2.5 rounded-tile px-2 py-1.5 transition-colors duration-200 hover:bg-slate-50">
                    <span className="h-2.5 w-2.5 flex-none rounded-full" style={{ background: s.color }} />
                    <span className="min-w-0 flex-1 truncate text-body text-ink-700">{s.label}</span>
                    <span className="tnum text-body font-bold text-ink-900">{s.value}{s.unit}</span>
                  </Link>
                ))}
              </div>
            </div>
          ) : (
            <Empty icon={CircleCheck} title="暂无待办" hint="没有逾期、没有临期款项，干得漂亮" />
          )}
        </Card>

        {/* 项目执行概览：横向进度条 */}
        <Card className="min-w-0 p-4 sm:p-5">
          <div className="flex items-center justify-between">
            <div className="text-[15px] font-bold text-ink-900">项目执行概览</div>
            <Link to="/t/projects" className="text-tiny text-brand transition-opacity duration-200 hover:opacity-70">全部</Link>
          </div>
          {execProjects.length ? (
            <div className="mt-5 space-y-4">
              {execProjects.map((p: any) => (
                <div key={p.id}>
                  <div className="mb-1.5 flex items-center justify-between">
                    <Link to={`/p/${p.id}`} className="min-w-0 flex-1 truncate text-[14px] text-ink-700 transition-colors duration-200 hover:text-brand">
                      {p.name}
                    </Link>
                    <span className="ml-3 tnum text-[13px] font-bold text-brand">{n0(p.progress)}%</span>
                  </div>
                  <div className="h-2 overflow-hidden rounded-full" style={{ background: 'var(--tile-bg)' }}>
                    <div className="h-full rounded-full transition-all duration-500"
                      style={{ width: `${Math.min(100, n0(p.progress))}%`, background: 'linear-gradient(90deg, #3B82F6, #60A5FA)' }} />
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <Empty icon={FolderKanban} title="暂无进行中的项目" />
          )}
        </Card>
      </div>
    </div>
  )
}

/* ============================ 子组件 ============================ */

/** 环比百分比（mom 差值 / 现值），算不出返回 null */
function pct (diff: number | null | undefined, cur: number | null | undefined): number | null {
  if (diff == null || cur == null) return null
  const prev = n0(cur) - n0(diff)
  if (prev <= 0) return null
  return (n0(diff) / prev) * 100
}

/** 待办环形图：四段 conic 环，纯 SVG */
function TodoDonut ({ slices }: { slices: { label: string; value: number; color: string }[] }) {
  const total = slices.reduce((s, x) => s + x.value, 0) || 1
  const R = 62, C = 2 * Math.PI * R
  let acc = 0
  return (
    <svg viewBox="0 0 160 160" className="h-full w-full -rotate-90">
      {/* 底色环不能用 stroke="var(...)" —— SVG 属性里 var() 不解析，环会整圈消失 */}
      <circle cx="80" cy="80" r={R} fill="none" style={{ stroke: 'var(--tile-bg)' }} strokeWidth="16" />
      {slices.map(s => {
        const len = (s.value / total) * C
        const el = (
          <circle key={s.label} cx="80" cy="80" r={R} fill="none" stroke={s.color} strokeWidth="16"
            strokeLinecap="butt"
            strokeDasharray={`${Math.max(0, len - 2)} ${C - len + 2}`}
            strokeDashoffset={-acc} />
        )
        acc += len
        return el
      })}
    </svg>
  )
}

/** 工程线稿仅作装饰，不代表业务数据。 */
function ProjectSkyline() {
  return (
    <svg aria-hidden viewBox="0 0 440 144" fill="none" className="pointer-events-none absolute bottom-0 right-0 hidden h-full w-[48%] sm:block" preserveAspectRatio="xMaxYMax slice">
      <defs>
        <pattern id="grid" width="22" height="22" patternUnits="userSpaceOnUse">
          <path d="M22 0H0V22" stroke="currentColor" strokeOpacity=".14" />
        </pattern>
        <pattern id="windows" width="10" height="10" patternUnits="userSpaceOnUse">
          <path d="M2 0V6" stroke="currentColor" strokeWidth="2" opacity=".4" />
        </pattern>
      </defs>
      <g color="#93d8ff">
        <path fill="url(#grid)" d="M0 0h440v144H0z" />
        <g stroke="currentColor" strokeLinejoin="round" strokeWidth="1.15" opacity=".62">
          <path d="M25 131h111v-25h30V66l26-8 23 8v43h36V38l48-14 30 12v57h18V77h33v16h18V64h48M191 59v49m108-84v72m30-54-30-11-48 13m-4 87h193" />
          <path d="M274 31v-9l23-8 16 8v8m-16-16V5m1 34-34 10v51m48-46 9 4v32m-20 1 26 10v31M193 68l14 4v31m-40-28 21-7v34" />
          <path d="M251 48l47-13v54l-47 14zM168 78l21-6v30l-21 5zM399 70h45v58h-45z" fill="url(#windows)" />
          <path d="M89 144v-22l60-12 18 5v29m-18-34v34m36 0v-31l20-5 18 3v33m10 0v-31l65-21v52m1-52 28 10v42m17 0v-36h55v36m-40-36V96h25v12" />
          <path d="M238 119l54-17m-54 24 54-17m-54 24 54-17m-54 24 54-17m-54 24 54-17M100 126l40-8m-40 14 40-8m-40 14 40-8m210-13h44m-44 7h44m-44 7h44" />
        </g>
        <g stroke="#69ede9" opacity=".9">
          <path d="M48 110h44l24-24h26m51-52h33l20-20h26m58 51 27-27h68" />
          {[ [48,110], [142,86], [193,34], [272,14], [330,65], [425,38] ].map(([cx,cy]) => <circle key={cx} cx={cx} cy={cy} r="3" fill="#124478" />)}
        </g>
      </g>
    </svg>
  )
}
