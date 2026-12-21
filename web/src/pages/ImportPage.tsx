import { useEffect, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { Upload, Download, FileSpreadsheet, CircleCheck, TriangleAlert, ArrowRight, Check, LoaderCircle } from 'lucide-react'
import { Button, Card, Pill, Skeleton } from '@/components/ui/primitives'
import { useApp } from '@/app-context'
import { http, type ImportMeta, type ImportResult, type ImportTable } from '@/lib/api'
import { cn } from '@/lib/utils'

export default function ImportPage() {
  const { user, refreshDash, refreshMeta } = useApp()
  const [sp] = useSearchParams()
  const preset = sp.get('table') || 'partners'
  const [meta, setMeta] = useState<ImportMeta>()
  const [table, setTable] = useState(preset)
  const [file, setFile] = useState<File>()
  const [result, setResult] = useState<ImportResult>()
  const [done, setDone] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [dragging, setDragging] = useState(false)
  const [autoCreate, setAutoCreate] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const running = useRef(false)
  const writable = (name: string) => user?.perms.all || user?.perms.write.includes(name)
  const tables = meta?.tables.filter(t => writable(t.table)) || []
  const info = tables.find(t => t.table === table) || tables[0]
  const allowPartners = writable('partners') && info?.fields.some(f => f.refTable === 'partners')

  useEffect(() => {
    http.importMeta().then(setMeta).catch(e => setError(e.message))
  }, [])

  const reset = () => {
    setFile(undefined)
    setResult(undefined)
    setDone(false)
    setError('')
    if (input.current) input.current.value = ''
  }

  useEffect(() => {
    if (!running.current) { setTable(preset); reset() }
  }, [preset])

  async function run(source: File, preview: boolean) {
    if (running.current || !info || !meta || done) return
    if (!preview && (!result?.inserted || source !== file || result.table !== info.table)) return
    if (source.size > meta.maxMB * 1024 * 1024) {
      setError(`文件超过 ${meta.maxMB} MB，请拆分后重新选择。`)
      return
    }
    running.current = true
    setBusy(true)
    setError('')
    if (preview) { setFile(source); setResult(undefined) }
    try {
      const r = await http.runImport(info.table, source, { preview, autoCreatePartners: !!allowPartners && autoCreate })
      setResult(r)
      if (!preview) {
        setDone(true)
        if (r.inserted) { void refreshDash(); void refreshMeta() }
      }
    } catch (e) {
      setError((e as Error).message + (preview ? '' : '。请先在台账核对已写入记录，再决定是否重试。'))
      // 中途网络异常时不能把重复提交按钮留在页面上。
      setResult(undefined)
      setFile(undefined)
      if (input.current) input.current.value = ''
    } finally {
      running.current = false
      setBusy(false)
    }
  }

  const step = done ? 2 : result ? 1 : 0
  return (
    <div className="mx-auto max-w-[1340px] space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <h1 className="text-page text-ink-900">数据导入</h1>
        <ol className="flex items-center gap-2 text-tiny">
          {['选择文件', '核对预览', '导入完成'].map((text, i) => (
            <li key={text} aria-current={step === i ? 'step' : undefined} className="flex items-center gap-2">
              {i > 0 && <span className="h-px w-3 bg-track sm:w-7" />}
              <span className={cn('flex h-6 w-6 items-center justify-center rounded-full font-semibold',
                step >= i ? 'bg-blue-600 text-white' : 'bg-slate-100 text-ink-500')}>
                {step > i ? <Check size={14} /> : i + 1}
              </span>
              <span className={step === i ? 'font-semibold text-ink-900' : 'text-ink-500'}>{text}</span>
            </li>
          ))}
        </ol>
      </div>
      {error && <div role="alert" className="rounded-tile bg-red-50 p-4 text-body text-red-700">{error}</div>}
      {!meta && !error && <Skeleton className="h-56" />}
      {meta && !info && <Card className="p-6 text-ink-500">当前账号没有可导入的台账，请联系管理员开通写入权限。</Card>}
      {meta && info && !result && (
        <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_320px]">
          <Card className="min-w-0 p-4 sm:p-6">
            <h2 className="text-cardtitle text-ink-900">选择目标台账</h2>
            <div className="mt-4 flex flex-wrap gap-2">
              {tables.map(t => <button key={t.table} disabled={busy} aria-pressed={info.table === t.table}
                onClick={() => { reset(); setTable(t.table) }}
                className={cn('rounded-lg border px-3.5 py-2 text-body font-medium transition-colors',
                  t.table === info.table ? 'border-blue-500 bg-blue-50 text-blue-700' : 'border-line/30 text-ink-600 hover:bg-subtle')}>
                {t.label}
              </button>)}
            </div>
            <p className="mt-3 text-tiny leading-relaxed text-ink-500">建议先导入往来单位和项目，再导入合同、计划和收付款记录。</p>
            <div className="my-5 flex flex-wrap items-center justify-between gap-3 border-t border-line/20 pt-5">
              <h2 className="text-cardtitle text-ink-900">上传{info.label}文件</h2>
              <a className="flex items-center gap-1.5 text-body font-medium text-blue-600 hover:underline" href={http.importTemplateUrl(info.table)}>
                <Download size={16} /> 下载导入模板
              </a>
            </div>
            <input type="file" className="hidden" accept={meta.accept} ref={input} disabled={busy}
              onChange={e => { const f = e.target.files?.[0]; if (f) void run(f, true) }} />
            <button type="button" disabled={busy} onClick={() => input.current?.click()}
              onDragOver={e => { e.preventDefault(); setDragging(true) }} onDragLeave={() => setDragging(false)}
              onDrop={e => { e.preventDefault(); setDragging(false); const f = e.dataTransfer.files[0]; if (f) void run(f, true) }}
              className={cn('flex min-h-56 w-full flex-col items-center justify-center gap-3 rounded-xl border-2 border-dashed p-4 transition-colors hover:border-blue-400',
                dragging ? 'border-blue-500 bg-blue-50' : 'border-line/35 bg-subtle')}>
              <span className="rounded-xl bg-blue-50 p-3 text-blue-600">{busy ? <LoaderCircle className="animate-spin" /> : <Upload size={25} />}</span>
              <span className="text-body font-semibold text-ink-900">{busy ? '正在逐行校验…' : '点击选择文件，或拖放到这里'}</span>
              <span className="text-tiny text-ink-500">CSV、XLSX、XLSM · 最大 {meta.maxMB} MB</span>
              <span className="text-tiny text-blue-600">选择后先预览，确认后才会写入台账</span>
            </button>
            {allowPartners && <label className="mt-5 flex items-center gap-2 text-body text-ink-600">
              <input className="h-4 w-4 accent-blue-600" type="checkbox" checked={autoCreate} disabled={busy}
                onChange={e => setAutoCreate(e.target.checked)} />
              确认导入时，自动新建未匹配的往来单位
            </label>}
          </Card>
          <Card className="min-w-0 p-5">
            <h2 className="flex items-center gap-2 text-cardtitle text-ink-900"><FileSpreadsheet size={18} className="text-emerald-600" /> 模板列说明</h2>
            <p className="my-3 text-tiny text-ink-500">首行填写列名，导入前请删除模板示例行。</p>
            <ul className="max-h-[440px] divide-y divide-line/15 overflow-y-auto pr-2">
              {info.fields.map(f => <li key={f.name} className="py-2.5">
                <div className="flex justify-between gap-2 text-body text-ink-700"><span>{f.label}</span>{f.required && <Pill tone="orange">必填</Pill>}</div>
                {f.options.length > 0 && <p className="mt-1 text-tiny text-ink-500">{f.options.join('、')}</p>}
                {f.refTable && <p className="mt-1 text-tiny text-ink-500">按名称或编号匹配已有记录</p>}
              </li>)}
            </ul>
          </Card>
        </div>
      )}
      {result && info && file && (
        <Card className="space-y-5 p-4 sm:p-6" aria-live="polite">
          <div className="flex flex-wrap items-center gap-3">
            {done ? <CircleCheck className="text-emerald-600" /> : <FileSpreadsheet className="text-blue-600" />}
            <div className="min-w-0 flex-1">
              <h2 className="text-cardtitle text-ink-900">{result.label} · {done ? '导入完成' : '待核对，尚未写入'}</h2>
              <p className="mt-1 truncate text-tiny text-ink-500" title={file.name}>{file.name}</p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button disabled={busy} onClick={reset}>{done ? '继续导入' : '取消预览'}</Button>
              {done ? <Link className="btn btn-primary" to={'/t/' + result.table}>查看台账 <ArrowRight size={16} /></Link>
                : <Button variant="primary" disabled={busy || !result.inserted} onClick={() => void run(file, false)}>
                  {busy ? '正在导入…' : `确认导入 ${result.inserted} 条`}
                </Button>}
            </div>
          </div>
          <ImportPreview info={info} data={result} done={done} />
        </Card>
      )}
    </div>
  )
}

function ImportPreview({ info, data, done }: { info: ImportTable; data: ImportResult; done: boolean }) {
  const field = (name: string) => info.fields.find(f => f.name === name)?.label || name
  const mapped = [...new Set(data.mapped)]
  return <>
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
      {['文件行数', done ? '已导入' : '可导入', done ? '已跳过' : '将跳过', done ? '新建单位' : '待建单位'].map((label, i) => (
        <div key={label} className="rounded-tile bg-subtle px-4 py-3">
          <div className="text-tiny text-ink-500">{label}</div>
          <div className={cn('tnum mt-1 text-[22px] font-semibold', ['text-ink-900', 'text-emerald-600', 'text-orange-600', 'text-blue-600'][i])}>
            {[data.totalRows, data.inserted, data.skipped, data.newPartnerCount][i]}
          </div>
        </div>))}
    </div>
    {!!data.newPartners.length && <p className="break-words text-body text-ink-700">{done ? '已新建' : '将新建'}往来单位 {data.newPartners.join('、')}
      {data.newPartnerCount > data.newPartners.length && ` 等 ${data.newPartnerCount} 家`}</p>}
    {!!data.unknownHeaders.length && <p className="text-body text-orange-700">忽略未识别的列 {data.unknownHeaders.join('、')}</p>}
    {!!data.errors.length && <div className="rounded-tile bg-amber-50 p-4 text-body text-amber-800">
      <h3 className="mb-2 flex items-center gap-1.5 font-semibold"><TriangleAlert size={16} /> {data.skipped} 行未通过校验，仅导入有效行</h3>
      {data.errors.map(e => <p key={e.line} className="my-1">第 {e.line} 行　{e.messages.join('；')}</p>)}
      {data.skipped > data.errors.length && <p>只列出前 {data.errors.length} 个问题行。</p>}
    </div>}
    {!!data.notes.length && <div className="rounded-tile bg-blue-50 p-4 text-body text-blue-700">{data.notes.map((n, i) => <p key={i}>{n}</p>)}</div>}
    <details className="text-body text-ink-600">
      <summary className="cursor-pointer font-medium">已匹配 {data.mapped.length} 列，查看列名对应关系</summary>
      <div className="mt-3 flex flex-wrap gap-2">{data.cols.map((c, i) => c &&
        <Pill key={i}>{data.headers[i]} → {field(c)}</Pill>)}</div>
    </details>
    <div>
      <p className="mb-2 text-tiny text-ink-500">已校验全部 {data.totalRows} 行{data.truncated ? `，下表展示前 ${data.preview.length} 行` : ''}</p>
      <div className="max-h-[420px] overflow-auto rounded-tile border border-line/20">
        <table className="tbl w-full whitespace-nowrap">
          <thead><tr><th>文件行</th><th>状态</th>{mapped.map(m => <th key={m}>{field(m)}</th>)}</tr></thead>
          <tbody>{data.preview.map(r => <tr key={r.line}>
            <td className="tnum">{r.line}</td>
            <td><Pill tone={r.ok ? 'green' : 'orange'}>{r.ok ? done ? '已导入' : '通过' : '跳过'}</Pill></td>
            {!r.ok ? <td colSpan={mapped.length} className="text-orange-600">{r.messages?.join('；')}</td> : mapped.map(m => {
              const match = r.matches?.[m]
              const value = r.row?.[m]
              const text = m === 'direction' && (value === 'in' || value === 'out')
                ? (info.table === 'invoices' ? (value === 'in' ? '进项' : '销项') : (value === 'in' ? '收入' : '支出'))
                : String(value ?? '—')
              return <td key={m}>{match ? <>{match.label} <Pill tone={match.kind === 'fuzzy' ? 'orange' : 'blue'}>
                {{ exact: '精确匹配', fuzzy: '近似匹配', create: done ? '新建' : '待新建' }[match.kind]}</Pill></> : text}</td>
            })}
          </tr>)}</tbody>
        </table>
      </div>
    </div>
  </>
}
