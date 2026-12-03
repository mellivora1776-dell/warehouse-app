import { destination } from './operations'
import { useState } from 'react'
import { ChevronRight, AlertCircle } from 'lucide-react'
import { rpc } from '../db'
import { Empty, Refresh } from '../ui'
import {
  DayField,
  Sheet,
  Loading,
  ErrorText,
  useTask,
  useData,
  requestId,
  doneRequest,
} from './shared'
import {
  categoryLabels,
  decisions,
  attention,
  completed,
  pickCount,
  stockCount,
  standardName,
  planned,
  grouped,
  rowLabel,
  qty,
  timeKo,
  type DayData,
  type Row,
  type Shortage,
  type Issue,
  type Batch,
} from './model'
import { Evidence } from './Evidence'
import { RecordEdit, dayTarget, Disposition } from './RecordEdit'
import { Review } from './Review'

type Props = {
  day: string
  setDay: (d: string) => void
  admin: boolean
  koreaDay: string
  openDays: string[]
  changed: () => void
}
function shortageLabel(r: Row, s: Shortage) {
  const unit =
    r.product_kind === 'finished' || r.product_kind === 'motor' ? '대' : '개'
  const n = (value: number) => value.toLocaleString('ko-KR') + unit
  return [
    r.category === 'sale' ? r.customer : categoryLabels[r.category],
    '장부 ' + n(s.book),
    ...(s.incoming ? ['승인 대상 입고 ' + n(s.incoming)] : []),
    ...(s.available !== s.book + s.incoming
      ? ['남은 수량 ' + n(s.available)]
      : []),
    '출고 ' + n(s.outgoing),
    n(s.short) + ' 부족',
  ].join(' · ')
}

export function BatchDetails({ id, close }: { id: string; close: () => void }) {
  const result = useData<{
    work_day: string
    sequence: number
    actor: string
    approved_at: string
    reviewed: DayData
  }>('wm2_batch', { p_id: id })
  const d = result.data
  return (
    <Sheet title="마감 당시 검토표" close={close}>
      {d ? (
        <>
          <h2>
            {d.work_day} · {d.sequence}차
          </h2>
          <p className="small-meta">
            {d.actor} · {timeKo(d.approved_at)}
          </p>
          {grouped(d.reviewed.rows).map((g) => {
            const p = planned(
              g.filter(
                (r) =>
                  !d.reviewed.shortages?.[r.id] &&
                  (r.decision === 'ready' ||
                    (r.decision === 'pending' && r.check_reason === '')),
              ),
            )
            const before =
              g[0].book_qty ?? g[0].qty ?? g[0].opening_balance ?? null
            return (
              <div className="projection" key={g[0].id}>
                <b>{standardName(g[0])}</b>
                <span>
                  승인 당시 {qty(before)} → 승인 후{' '}
                  {qty(before == null ? null : before + p.net)}
                </span>
              </div>
            )
          })}
          {d.reviewed.rows.map((r) => (
            <div className="compare-line" key={r.id}>
              <b>{standardName(r)}</b>
              <div>
                {rowLabel(r)} · {qty(r.final_qty)} ·{' '}
                {completed(r)
                  ? '이전 차수 확정'
                  : d.reviewed.shortages?.[r.id]
                    ? '재고 부족으로 이번 마감 보류'
                    : r.related_hold
                      ? '보류'
                      : r.decision === 'pending' && r.check_reason === ''
                        ? '승인'
                        : decisions[r.decision]}
              </div>
              {r.reason && <small>{r.reason}</small>}
            </div>
          ))}
          {d.reviewed.issues.map((i) => (
            <p key={i.id}>
              {i.external_id} · {i.issue}
            </p>
          ))}
        </>
      ) : (
        <Loading error={result.error} retry={result.reload} />
      )}
    </Sheet>
  )
}
export function Daily({
  day,
  setDay,
  admin,
  koreaDay,
  openDays,
  changed,
}: Props) {
  const result = useData<DayData>('wm8_day', { p_day: day })
  const d = result.data
  const [cat, setCat] = useState(''),
    [edit, setEdit] = useState<Row | null>(null),
    [record, setRecord] = useState<Row | null>(null),
    [hold, setHold] = useState<Row | null>(null),
    [source, setSource] = useState<{ id: string; issue?: Issue } | null>(null),
    [batch, setBatch] = useState(''),
    [success, setSuccess] = useState('')
  const task = useTask(result.reload)
  const rows = d?.rows ?? [],
    issues = d?.issues ?? []
  const waiting = rows.filter(
    (r) =>
      !completed(r) &&
      !['hold', 'exclude'].includes(r.decision) &&
      !r.related_hold,
  )
  const held = rows.filter(
    (r) =>
      !completed(r) &&
      r.decision !== 'exclude' &&
      (r.decision === 'hold' || r.related_hold),
  )
  const problems = new Map<string, string>()
  waiting.forEach((r) => {
    const msg = attention(r)
    if (msg) problems.set(r.id, msg)
  })
  const shortages = d?.shortages ?? {}
  const shortRows = waiting.filter((r) => shortages[r.id])
  const unresolved = issues.filter((i) => !i.deferred)
  const groups = grouped(
    rows.filter(
      (r) =>
        r.decision !== 'exclude' &&
        !held.includes(r) &&
        !problems.has(r.id) &&
        !shortages[r.id] &&
        (!cat || r.category === cat),
    ),
  )
  const eligible = waiting.filter(
    (r) => !problems.has(r.id) && !shortages[r.id],
  )
  const count = eligible.length
  const future = day > koreaDay
  const blocked = !!unresolved.length || !!problems.size
  const scope = 'close:' + day
  function reload() {
    result.reload()
    changed()
  }
  function openRow(r: Row) {
    if (!admin) setSource({ id: r.document_id })
    else if (completed(r)) setRecord(r)
    else setEdit(r)
  }
  async function approve() {
    if (!d || future || blocked || !count) return
    await task.run(async () => {
      const b = await rpc<{ id: string; sequence: number }>('wm2_close', {
        p_day: day,
        p_stamp: d.stamp,
        p_request: requestId(scope, d.stamp),
      })
      const posted = await rpc<DayData>('wm2_day', { p_day: day })
      const batchRows = new Map(
        posted.rows.filter((r) => r.batch_id === b.id).map((r) => [r.id, r]),
      )
      if (
        !posted.batches.some(
          (batch) => batch.id === b.id && batch.approved_at,
        ) ||
        !eligible.every((r) => {
          const actual = batchRows.get(r.id)
          return (
            actual &&
            (!r.stock_managed ||
              (actual.entry_id != null &&
                actual.posted_after != null &&
                actual.posted_before != null &&
                actual.posted_after - actual.posted_before ===
                  r.direction * (r.stock_qty ?? 0)))
          )
        })
      )
        throw new Error(
          '마감 기록과 수불 행을 대조하지 못했습니다. 새로고침해 해당 차수를 확인하세요.',
        )
      doneRequest(scope)
      setSuccess(day + ' ' + b.sequence + '차 마감을 저장했습니다.')
      reload()
    })
  }
  function amount(r: Row) {
    if (r.record_deleted) return '기록 삭제'
    if (r.stock_managed === false)
      return (
        (r.pick_required
          ? completed(r) && r.record_rev
            ? '기록 ' + qty(r.record_qty)
            : '준비 ' + qty(pickCount(r))
          : '보고 ' + qty(r.record_qty ?? r.final_qty)) + ' · 재고 0개'
      )
    const n = completed(r) ? r.record_qty : stockCount(r)
    return n == null ? '수량 확인 필요' : (r.direction > 0 ? '+' : '−') + qty(n)
  }
  function label(r: Row) {
    if (r.category !== 'sale') return categoryLabels[r.category]
    const customer = completed(r)
      ? (r.record_customer ?? r.customer)
      : r.customer
    const method = completed(r)
      ? (r.record_method_raw ?? r.method_raw)
      : r.method_raw
    return (
      '영업출고 · ' +
      rowLabel({
        ...r,
        customer: destination(customer || '거래처 미확인', r.ship_to),
        method: r.ship_group || method || r.method,
        method_raw: method,
      })
    )
  }
  return (
    <>
      <div className="title-row">
        <h1>일일 마감</h1>
        <Refresh onClick={reload} />
      </div>
      {admin && openDays.length > 0 && (
        <nav className="open-dates" aria-label="미마감 날짜">
          <span>미마감 날짜</span>
          {openDays.map((d) => (
            <button
              key={d}
              aria-pressed={day === d}
              onClick={() => {
                setDay(d)
                setSuccess('')
              }}
            >
              {d}
            </button>
          ))}
        </nav>
      )}
      <div className="work-toolbar">
        <DayField
          day={day}
          setDay={(v) => {
            setDay(v)
            setSuccess('')
          }}
        />
        <label>
          수불 유형
          <select value={cat} onChange={(e) => setCat(e.target.value)}>
            <option value="">전체 유형</option>
            {(
              [
                'production_in',
                'production_out',
                'sale',
                'return',
                'as',
              ] as const
            ).map((k) => (
              <option key={k} value={k}>
                {categoryLabels[k]}
              </option>
            ))}
          </select>
        </label>
      </div>
      {future && (
        <p className="help">
          예정된 출고는 해당 작업일부터 마감할 수 있습니다.
        </p>
      )}
      <ErrorText text={task.error} />
      {success && (
        <p className="callout" role="status">
          {success}
        </p>
      )}
      {!d ? (
        <Loading error={result.error} retry={result.reload} />
      ) : (
        <>
          {blocked && (
            <section className="attention-list">
              <h3>
                <AlertCircle size={16} />
                마감 전 해결할 거래
              </h3>
              {unresolved.map((i) => (
                <button
                  key={i.id}
                  className="issue-row"
                  onClick={() => setSource({ id: i.id, issue: i })}
                >
                  <span>
                    <b>{i.customer || '문서 관계'}</b>
                    <small>
                      {i.issue ||
                        '이 지시가 어느 출고 건에 속하는지 확인하세요.'}
                    </small>
                  </span>
                  <ChevronRight size={16} />
                </button>
              ))}
              {waiting
                .filter((r) => problems.has(r.id))
                .map((r) => (
                  <div className="problem-row" key={r.id}>
                    <button className="issue-row" onClick={() => openRow(r)}>
                      <span>
                        <b>{standardName(r)}</b>
                        <small>{problems.get(r.id)}</small>
                      </span>
                      <ChevronRight size={16} />
                    </button>
                    {admin && (
                      <button
                        className="record-action"
                        onClick={() => setHold(r)}
                      >
                        보류
                      </button>
                    )}
                  </div>
                ))}
            </section>
          )}
          {shortRows.length > 0 && (
            <section className="attention-list" aria-label="재고 부족">
              <h3>재고 부족 · 이번 마감 보류 {shortRows.length}건</h3>
              {shortRows.map((r) => (
                <button
                  key={r.id}
                  className="issue-row"
                  onClick={() => openRow(r)}
                >
                  <span>
                    <b>{standardName(r)}</b>
                    <small>{shortageLabel(r, shortages[r.id])}</small>
                  </span>
                  <ChevronRight size={16} />
                </button>
              ))}
            </section>
          )}
          {(held.length > 0 || issues.some((i) => i.deferred)) && (
            <details className="expand held-list">
              <summary>
                보류 {held.length + issues.filter((i) => i.deferred).length}건
              </summary>
              {held.map((r) => (
                <button
                  className="issue-row"
                  key={r.id}
                  onClick={() => openRow(r)}
                >
                  {standardName(r)} · {r.reason || '관련 문서 보류'}
                </button>
              ))}
              {issues
                .filter((i) => i.deferred)
                .map((i) => (
                  <button
                    className="issue-row"
                    key={i.id}
                    onClick={() => setSource({ id: i.id, issue: i })}
                  >
                    {i.customer || '문서 관계'} · {i.issue}
                  </button>
                ))}
            </details>
          )}
          <div className="day-list">
            {groups.map((g) => (
              <article className="day-item" key={g[0].id}>
                <h3>{standardName(g[0])}</h3>
                {g.map((r) => (
                  <div
                    className="day-trade"
                    data-category={r.category}
                    key={r.id}
                  >
                    <span>
                      {label(r)}
                      {completed(r) && (
                        <small>
                          {' '}
                          · {r.record_rev ? '기록 변경' : '승인됨'}
                        </small>
                      )}
                    </span>
                    <b>{amount(r)}</b>
                    <button
                      className="record-action"
                      onClick={() => openRow(r)}
                      aria-label={
                        standardName(r) +
                        ' ' +
                        label(r) +
                        ' ' +
                        (admin ? '수정' : '상세')
                      }
                    >
                      {admin ? '수정' : '상세'}
                    </button>
                  </div>
                ))}
              </article>
            ))}
          </div>
          {!groups.length && !blocked && !held.length && !shortRows.length && (
            <Empty
              title={
                cat ? '선택한 유형의 거래가 없습니다' : '표시할 거래가 없습니다'
              }
            />
          )}
          {admin && waiting.length > 0 && (
            <div className="day-approve">
              {cat && (
                <p className="help">
                  승인은 선택한 날짜의 모든 수불 유형에 적용됩니다.
                </p>
              )}
              <button
                className="primary"
                disabled={task.busy || future || blocked || !count}
                onClick={() => void approve()}
              >
                {day} 일일 마감 승인 · {count}건
                {shortRows.length
                  ? ' (부족 ' + shortRows.length + '건 보류)'
                  : ''}
              </button>
            </div>
          )}
          {!!d.batches.length && (
            <details className="expand">
              <summary>확정된 마감 {d.batches.length}회</summary>
              {d.batches.map((b) => (
                <button
                  key={b.id}
                  className="issue-row"
                  onClick={() => setBatch(b.id)}
                >
                  {b.sequence}차 · {timeKo(b.approved_at)}
                </button>
              ))}
            </details>
          )}
        </>
      )}
      {edit && (
        <Review
          row={edit}
          all={rows.filter((r) => !shortages[r.id] && !problems.has(r.id))}
          close={() => setEdit(null)}
          saved={reload}
        />
      )}
      {hold && (
        <Disposition
          row={hold}
          hold
          close={() => setHold(null)}
          saved={reload}
        />
      )}
      {record && (
        <RecordEdit
          target={dayTarget(record)}
          close={() => setRecord(null)}
          saved={reload}
        />
      )}
      {source && (
        <Evidence
          id={source.id}
          issue={source.issue}
          admin={admin}
          saved={reload}
          close={() => setSource(null)}
        />
      )}
      {batch && <BatchDetails id={batch} close={() => setBatch('')} />}
    </>
  )
}
export { Picking } from './Picking'
