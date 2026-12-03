// Called with the loopback-only PIN-authenticated sessions from browser-workflow.mjs.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'

export async function verifyStockOperations({
  page,
  rpc,
  navigate,
  fits,
  output,
}) {
  await page.setViewportSize({ width: 320, height: 740 })
  const key = randomUUID().slice(0, 8),
    buyer = '시험 주문 ' + key,
    receiver = '시험 납품처 ' + key
  const models = ['TEST-BODY-' + key, 'TEST-PART-' + key]
  const days = []
  for (let n = 0; days.length < 3; n++) {
    const d = new Date(Date.UTC(2015, 0, 1 + n)).toISOString().slice(0, 10)
    const state = await rpc('wm2_day', { p_day: d })
    if (!state.rows.length && !state.issues.length) days.push(d)
  }
  let no = 0
  const send = async (day, category, method, lines) => {
    const id = 'ops-qa/' + key + '/' + ++no
    const doc = {
      schema_version: 2,
      document_id: id,
      case_id: id,
      version: 1,
      work_date: day,
      category,
      document_type: '격리 지시',
      customer: buyer,
      order_customer: buyer,
      order_ref: 'order-' + key,
      ...(method ? { method, ship_to: receiver } : {}),
      lines,
    }
    const p = await rpc('wm3_preview', { p_doc: doc })
    assert.ok(p.can_submit, JSON.stringify(p.blockers))
    const saved = await rpc('wm2_import', {
      p_doc: { ...doc, preview_stamp: p.stamp },
    })
    assert.equal(saved.verified, true)
  }
  const close = async (day) => {
    const snap = await rpc('wm8_day', { p_day: day })
    await rpc('wm2_close', {
      p_day: day,
      p_stamp: snap.stamp,
      p_request: randomUUID(),
    })
  }
  const lines = (n) =>
    models.map((name, i) => ({
      line_id: String(i + 1),
      raw_name: name,
      standard_name: name,
      spec: '440/60',
      standard_spec: '440/60',
      variant: 'order',
      product_kind: i ? 'part' : 'finished',
      qty: n,
      order_confirmed: true,
      match_basis: '격리 시험 주문 확인',
    }))
  await send(days[0], 'production_in', null, lines(14))
  await close(days[0])
  await send(days[1], 'sale', '직납', lines(10))
  await send(days[2], 'sale', '방문', lines(4))
  // Existing rack locations are read from the local catalog, not invented by the UI.
  const inventory = await rpc('wm8_inventory', { p_all: true })
  const rackItems = inventory.rows
    .filter((r) => r.racks?.length && r.qty > 1)
    .slice(0, 3)
  assert.ok(rackItems.length >= 2)
  const basic = rackItems.map((r, i) => ({
    line_id: String(i),
    raw_name: r.name,
    item_id: r.id,
    qty: 1,
    match_basis: '격리 랙 검증',
  }))
  await send(days[1], 'sale', '대신화물', basic)
  await navigate(page, true, 'picking', '피킹리스트')
  await page.getByLabel('출고 날짜').fill(days[1])
  const picks = page.locator('.pick-date[data-day="' + days[1] + '"]')
  await picks.getByRole('heading', { name: '대신화물', exact: true }).waitFor()
  assert.deepEqual(await picks.locator('.pick-client').allTextContents(), [
    '직납',
    '대신화물',
  ])
  const compare = new Intl.Collator('ko', { numeric: true }).compare
  const rackSection = picks.locator('.pick-section').filter({
    has: page.getByRole('heading', { name: '대신화물', exact: true }),
  })
  const racks = await rackSection.locator('.rack-line').allTextContents()
  assert.deepEqual(racks, [...racks].sort(compare))
  await fits(page)
  await navigate(page, true, 'stock', '재고 조회')
  const item = page.locator('.stock-row').filter({ hasText: models[0] })
  await item.getByText('출고가능 0대', { exact: true }).waitFor()
  assert.match(await item.textContent(), /장부재고 14대.*출고 대기 14대/)
  await page.getByRole('button', { name: '주문품 현황' }).click()
  const order = page
    .locator('.order-client')
    .filter({ has: page.getByRole('heading', { name: buyer, exact: true }) })
  await order.getByText(models[0], { exact: false }).waitFor()
  assert.equal(await order.locator('.order-item').count(), 2)
  const stats = async () =>
    await order
      .locator('.order-item')
      .evaluateAll((items) =>
        items.map((e) =>
          [...e.querySelectorAll('dd')].map((c) => parseInt(c.textContent, 10)),
        ),
      )
  assert.deepEqual(await stats(), [
    [14, 14, 0, 14],
    [14, 14, 0, 14],
  ])
  await close(days[1])
  await page.getByRole('button', { name: '새로고침' }).click()
  await order.getByText('4대', { exact: true }).first().waitFor()
  assert.deepEqual(await stats(), [
    [14, 4, 10, 4],
    [14, 4, 10, 4],
  ])
  await fits(page)
  if (output) await page.screenshot({ path: join(output, 'order-status.png') })
  await close(days[2])
  await page.getByRole('button', { name: '새로고침' }).click()
  await order.waitFor({ state: 'detached' })
  await page.getByLabel('출고완료 포함').check()
  await order.waitFor()
  assert.deepEqual(await stats(), [
    [14, 0, 14, 0],
    [14, 0, 14, 0],
  ])
  await navigate(page, true, 'sales', '영업출고 조회')
  await page.getByLabel('영업출고 일자').fill(days[1])
  await page.getByRole('heading', { name: '대신화물', exact: true }).waitFor()
  assert.deepEqual(await page.locator('.sales-method > h3').allTextContents(), [
    '직납',
    '대신화물',
  ])
  for (const group of await page.locator('.sales-method').all()) {
    await group
      .getByRole('heading', { name: buyer + ' → ' + receiver, exact: true })
      .waitFor()
    assert.ok((await group.locator('.movement-row').count()) >= 2)
  }
  assert.equal(await page.getByRole('button', { name: '더 보기' }).count(), 0)
  await fits(page)
  if (output) await page.screenshot({ path: join(output, 'sales-mobile.png') })
  await navigate(page, true, 'stock', '재고 조회')
  await page.getByRole('button', { name: '현재고표 인쇄' }).click()
  await page.getByRole('columnheader', { name: '장부 현재고' }).waitFor()
  const rows = page.locator('.stock-paper tbody tr')
  await page.evaluate(() => {
    window.print = () =>
      document
        .querySelector('.print-stock')
        .setAttribute('data-print-tested', 'true')
  })
  await page.getByRole('button', { name: '인쇄', exact: true }).click()
  await page.locator('.print-stock[data-print-tested=true]').waitFor()
  const snapshot = await rows.allTextContents()
  const locations = await rows.locator('td:nth-child(2)').allTextContents()
  const located = locations.filter((s) => s !== '미지정')
  const firstRack = (s) => s.split(' · ')[0]
  assert.deepEqual(locations, [
    ...located.sort((a, b) => compare(firstRack(a), firstRack(b))),
    ...locations.filter((r) => r === '미지정'),
  ])
  assert.ok(snapshot.some((x) => x.includes(models[0])))
  assert.ok(located.length)
  await fits(page)
  await page.emulateMedia({ media: 'print' })
  assert.equal(await page.locator('.sidebar').isVisible(), false)
  assert.deepEqual(await rows.allTextContents(), snapshot)
  const temp = await mkdtemp(join(tmpdir(), 'wm-stock-pdf-'))
  try {
    const pdf = join(temp, 'stock.pdf')
    await page.pdf({ path: pdf, preferCSSPageSize: true, tagged: true })
    assert.ok((await readFile(pdf)).length > 3000)
    const text = execFileSync('pdftotext', ['-layout', pdf, '-'], {
      encoding: 'utf8',
    })
    assert.ok(text.includes(models[0]) && text.includes(models[1]))
    assert.equal(
      text.indexOf(models[0]) < text.indexOf(models[1]),
      snapshot.findIndex((s) => s.includes(models[0])) <
        snapshot.findIndex((s) => s.includes(models[1])),
    )
    if (output)
      await page.pdf({
        path: join(output, 'rack-stock.pdf'),
        preferCSSPageSize: true,
      })
  } finally {
    await rm(temp, { recursive: true, force: true })
    await page.emulateMedia({ media: 'screen' })
  }
  console.log(
    'PASS · mobile stock availability, shipping methods/racks, order components and partial/full shipment, expanded sales recipients and rack-sorted PDF',
  )
}
