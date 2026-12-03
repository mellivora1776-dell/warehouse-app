import { useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { ArrowLeft, Printer } from 'lucide-react'
import { rpc } from '../db'
import { Empty, Refresh } from '../ui'
import { categoryLabels, timeKo, type Category } from './model'
import {
  byRack,
  groupsBy,
  natural,
  sortedRacks,
  units,
  type StockSnapshot,
} from './operations'
import { ErrorText, Loading, Sheet, useData, useTask } from './shared'

function Back({ close }: { close: () => void }) {
  return (
    <button className="textbtn inventory-back" onClick={close}>
      <ArrowLeft size={16} />
      재고 조회
    </button>
  )
}
export function StockPrint({ close }: { close: () => void }) {
  const result = useData<StockSnapshot>('wm8_inventory', { p_all: true })
  const [latest, setLatest] = useState<StockSnapshot | null>(null)
  const paper = useRef<HTMLElement>(null)
  const print = useTask()
  const snapshot = latest ?? result.data
  const rows = [...(snapshot?.rows ?? [])].sort(
    (a, b) =>
      byRack(a.racks, b.racks) ||
      natural.compare(a.display_name, b.display_name) ||
      a.ordinal - b.ordinal,
  )
  return (
    <section className="print-stock" ref={paper}>
      <div className="inventory-tools no-print">
        <Back close={close} />
        <button
          className="quiet"
          disabled={!snapshot || print.busy}
          onClick={() =>
            void print.run(async () => {
              const current = await rpc<StockSnapshot>('wm8_inventory', {
                p_all: true,
              })
              if (!paper.current?.isConnected) return
              flushSync(() => setLatest(current))
              window.print()
            })
          }
        >
          <Printer size={16} />
          인쇄
        </button>
      </div>
      <h1>랙 위치순 현재고표</h1>
      <ErrorText text={print.error} />
      {snapshot ? (
        <>
          <p className="print-date">
            출력 기준 {timeKo(snapshot.at)} (한국 시간) · {rows.length}품목
          </p>
          <table className="stock-paper">
            <thead>
              <tr>
                <th>품목명 · 사양</th>
                <th>랙 위치</th>
                <th>장부 현재고</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td>
                    <b>{r.display_name}</b>
                    {r.spec && !r.display_name.includes(r.spec) && (
                      <small>{r.spec}</small>
                    )}
                  </td>
                  <td>{sortedRacks(r.racks).join(' · ') || '미지정'}</td>
                  <td>{units(r.qty, r.unit)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : (
        <Loading error={result.error} retry={result.reload} />
      )}
    </section>
  )
}
type Choice = {
  item_id: string
  customer: string
  order_ref: string
  first_day: string
}
type OrderRow = Choice & {
  customer_key: string
  name: string
  spec: string
  unit: string
  received: number
  waiting: number
  shipped: number
  remaining: number
}
type Unlinked = {
  id: string
  item_id: string
  display_name: string
  work_day: string
  category: Category
  amount: number
  unit: string
  customer: string | null
  order_ref: string | null
  case_key: string
  stamp: string
  entry_id: number | null
}
type Orders = { rows: OrderRow[]; unassigned: Unlinked[]; choices: Choice[] }
function Assignment({
  row,
  choices,
  saved,
  close,
}: {
  row: Unlinked
  choices: Choice[]
  saved: () => void
  close: () => void
}) {
  const incoming = row.category === 'production_in'
  const [client, setClient] = useState(row.customer ?? ''),
    [ref, setRef] = useState(row.order_ref ?? row.case_key),
    [selected, setSelected] = useState('')
  const task = useTask()
  const options = choices.filter((x) => x.item_id === row.item_id)
  const option = selected !== '' ? options[Number(selected)] : undefined
  return (
    <Sheet title="주문 연결" close={close}>
      <h2>{row.display_name}</h2>
      <p>
        {row.work_day} · {categoryLabels[row.category]} ·{' '}
        {units(row.amount, row.unit)}
      </p>
      <form
        className="work-form"
        onSubmit={(e) => {
          e.preventDefault()
          void task.run(async () => {
            await rpc('wm8_bind_order', {
              p_line: row.id,
              p_stamp: row.stamp,
              p_customer: incoming ? client : option?.customer,
              p_order_ref: incoming ? ref : option?.order_ref,
            })
            saved()
            close()
          })
        }}
      >
        {incoming ? (
          <>
            <label>
              주문 거래처
              <input
                value={client}
                onChange={(e) => setClient(e.target.value)}
                required
                maxLength={250}
              />
            </label>
            <label>
              주문 식별자
              <input
                value={ref}
                onChange={(e) => setRef(e.target.value)}
                required
                maxLength={250}
              />
            </label>
          </>
        ) : (
          <label>
            연결할 생산입고 주문
            <select
              value={selected}
              onChange={(e) => setSelected(e.target.value)}
              required
            >
              <option value="">주문 선택</option>
              {options.map((x, i) => (
                <option key={x.customer + x.order_ref} value={i}>
                  {x.customer} · {x.first_day} · {x.order_ref}
                </option>
              ))}
            </select>
          </label>
        )}
        {!incoming && !options.length && (
          <p className="help">
            같은 품목의 생산입고 주문이 확인되면 연결할 수 있습니다.
          </p>
        )}
        <ErrorText text={task.error} />
        <button
          className="primary"
          disabled={
            task.busy || (incoming ? !client.trim() || !ref.trim() : !option)
          }
        >
          주문 연결 저장
        </button>
      </form>
    </Sheet>
  )
}
export function OrderStatus({
  close,
  admin,
}: {
  close: () => void
  admin: boolean
}) {
  const [completed, setCompleted] = useState(false),
    [edit, setEdit] = useState<Unlinked | null>(null)
  const result = useData<Orders>('wm8_orders', { p_completed: completed })
  return (
    <section className="orders-view">
      <Back close={close} />
      <div className="title-row">
        <h1>주문품 현황</h1>
        <Refresh onClick={result.reload} />
      </div>
      <label className="toggle-completed">
        <input
          type="checkbox"
          checked={completed}
          onChange={(e) => setCompleted(e.target.checked)}
        />
        출고완료 포함
      </label>
      {!result.data ? (
        <Loading error={result.error} retry={result.reload} />
      ) : (
        <>
          {groupsBy(result.data.rows, (r) => r.customer_key).map(
            ([client, rows]) => (
              <section className="order-client" key={client}>
                <h2>{rows[0].customer}</h2>
                {groupsBy(rows, (r) => r.order_ref).map(([ref, items]) => (
                  <div className="order-lot" key={ref}>
                    <div className="order-source">
                      <span>생산입고 {items[0].first_day}</span>
                      <details>
                        <summary>주문 식별자</summary>
                        {ref}
                      </details>
                    </div>
                    {items.map((r) => (
                      <article className="order-item" key={r.item_id}>
                        <h3>{r.name}</h3>
                        <dl>
                          {(
                            [
                              ['생산입고', r.received],
                              ['출고 대기', r.waiting],
                              ['출고완료', r.shipped],
                              ['남은 수량', r.remaining],
                            ] as const
                          ).map(([title, n]) => (
                            <div key={title}>
                              <dt>{title}</dt>
                              <dd>{units(n, r.unit)}</dd>
                            </div>
                          ))}
                        </dl>
                      </article>
                    ))}
                  </div>
                ))}
              </section>
            ),
          )}
          {!result.data.rows.length && (
            <Empty
              title={
                completed
                  ? '확정된 주문품 생산입고가 없습니다'
                  : '남은 수량이 있는 연결된 주문품이 없습니다'
              }
            />
          )}
          {!!result.data.unassigned.length && (
            <section className="order-unassigned">
              <h2>주문 연결 필요 · {result.data.unassigned.length}건</h2>
              {result.data.unassigned.map((r) => (
                <article key={r.id}>
                  <div>
                    <strong>{r.display_name}</strong>
                    <small>
                      {[
                        r.customer,
                        r.work_day,
                        categoryLabels[r.category],
                        r.entry_id ? '확정' : '출고 대기',
                        units(r.amount, r.unit),
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </small>
                  </div>
                  {admin && (
                    <button className="quiet" onClick={() => setEdit(r)}>
                      주문 연결
                    </button>
                  )}
                </article>
              ))}
            </section>
          )}
        </>
      )}
      {edit && result.data && (
        <Assignment
          row={edit}
          choices={result.data.choices}
          close={() => setEdit(null)}
          saved={result.reload}
        />
      )}
    </section>
  )
}
