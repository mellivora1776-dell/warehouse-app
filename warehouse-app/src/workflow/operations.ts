import type { Item } from '../db'

export const natural = new Intl.Collator('ko', { numeric: true })
export const sortedRacks = (racks: string[] | null) =>
  [...(racks ?? [])].sort(natural.compare)
export function byRack(a: string[] | null, b: string[] | null) {
  const x = sortedRacks(a)[0],
    y = sortedRacks(b)[0]
  return x && y ? natural.compare(x, y) : Number(!x) - Number(!y)
}
export const units = (n: number | null, unit: string) =>
  n == null ? '미확인' : n.toLocaleString('ko-KR') + unit
const priority = [
  '직납',
  '대신화물',
  '화물',
  '방문',
  '퀵',
  '퀵·용차',
  '용차',
  '생산출고',
]
export function byMethod(a: string, b: string) {
  const order = (s: string) =>
    priority.includes(s) ? priority.indexOf(s) : priority.length
  return order(a) - order(b) || natural.compare(a, b)
}
export function groupsBy<T>(rows: T[], key: (r: T) => string) {
  const buckets = new Map<string, T[]>()
  for (const row of rows) {
    const k = key(row)
    const current = buckets.get(k)
    if (current) current.push(row)
    else buckets.set(k, [row])
  }
  return [...buckets.entries()]
}
export const destination = (customer: string, shipTo?: string | null) =>
  shipTo && shipTo !== customer ? customer + ' → ' + shipTo : customer
export type StockRow = Item & {
  waiting: number
  available: number | null
  shortage: number | null
  unit: string
}
export type StockSnapshot = { at: string; rows: StockRow[] }
