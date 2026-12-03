// This runner only connects to loopback QA services and uses a fixture named 검증용.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, extname, resolve } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { chromium } from 'playwright-core'
import {
  verifyAnalysisMobile,
  verifyConfirmedOrder,
  verifyShippingCalendar,
} from './mobile-analysis.mjs'
import { verifyStockOperations } from './stock-operations-browser.mjs'
import pin from '../api/pin.js'
import intake from '../api/intake.js'
import preflight from '../api/preflight.js'
import evidence from '../api/evidence.js'

const config = JSON.parse(await readFile(process.env.WM_QA_CONFIG, 'utf8'))
const root = fileURLToPath(new URL('../', import.meta.url)),
  dist = await mkdtemp(join(tmpdir(), 'wm-qa-web-'))
const routes = {
  '/api/pin': pin,
  '/api/intake': intake,
  '/api/preflight': preflight,
  '/api/evidence': evidence,
}
const mime = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
}
const ports = {
  auth: config.authPort ?? 35491,
  rest: config.restPort ?? 35492,
  storage: config.storagePort ?? 35490,
}
const server = createServer(async (req, res) => {
  try {
    const parts = []
    for await (const part of req) parts.push(part)
    const body = Buffer.concat(parts),
      u = new URL(req.url, 'http://localhost')
    if (routes[u.pathname]) {
      req.query = Object.fromEntries(u.searchParams)
      req.body = body.length ? JSON.parse(body) : undefined
      res.status = (n) => {
        res.statusCode = n
        return res
      }
      res.json = (data) => {
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify(data))
      }
      return await routes[u.pathname](req, res)
    }
    const api = /^\/sb\/(auth|rest|storage)\/v1(\/.*)?$/.exec(u.pathname)
    if (api) {
      const target =
          'http://127.0.0.1:' + ports[api[1]] + (api[2] || '/') + u.search,
        headers = {}
      for (const k of [
        'content-type',
        'authorization',
        'apikey',
        'accept',
        'prefer',
        'x-client-info',
        'x-upsert',
        'cache-control',
        'accept-profile',
        'content-profile',
      ])
        if (req.headers[k]) headers[k] = req.headers[k]
      const r = await fetch(target, {
        method: req.method,
        headers,
        body: body.length ? body : undefined,
      })
      res.statusCode = r.status
      res.setHeader(
        'Content-Type',
        r.headers.get('content-type') || 'application/json',
      )
      res.end(Buffer.from(await r.arrayBuffer()))
      return
    }
    const path = resolve(
      dist,
      '.' + (u.pathname === '/' ? '/index.html' : u.pathname),
    )
    assert.ok(path.startsWith(dist + '/'))
    res.setHeader('Content-Type', mime[extname(path)] ?? 'text/plain')
    res.end(await readFile(path))
  } catch (e) {
    res.statusCode = 500
    res.end('QA server error')
    console.error(e.message)
  }
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const origin = 'http://127.0.0.1:' + server.address().port,
  sb = origin + '/sb'
process.env.VITE_SUPABASE_URL = sb
process.env.SUPABASE_URL = sb
process.env.SUPABASE_SERVICE_ROLE_KEY = config.service
process.env.VITE_SUPABASE_PUBLISHABLE_KEY = config.anon
let browser
try {
  await build({
    root,
    logLevel: 'warn',
    define: {
      'process.env.NODE_ENV': JSON.stringify('production'),
      'import.meta.env.VITE_SUPABASE_URL': JSON.stringify(sb),
      'import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY': JSON.stringify(
        config.anon,
      ),
    },
    build: { outDir: dist, emptyOutDir: true },
  })
  const headers = (t) => ({
    'content-type': 'application/json',
    authorization: 'Bearer ' + t,
    apikey: config.anon,
  })
  const getToken = async (role) => {
    const r = await fetch(origin + '/api/pin', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pin: config.pins[role] }),
    })
    assert.equal(r.status, 200)
    return (await r.json()).access_token
  }
  const [ops, employee] = await Promise.all([
    getToken('admin'),
    getToken('staff'),
  ])
  const rpc = async (name, args = {}, token = ops) => {
    const r = await fetch(sb + '/rest/v1/rpc/' + name, {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify(args),
    })
    const raw = await r.text()
    const b = raw ? JSON.parse(raw) : null
    assert.ok(r.ok, JSON.stringify({ name, error: b?.message }))
    return b
  }
  const item = (await rpc('wm_items', { p_query: '검증용' })).rows.find(
    (i) => i.name.startsWith('검증용') && i.name.length > 24,
  )
  assert.ok(item, 'A long-name test fixture starting with 검증용 is required')
  const detail = await rpc('wm_item', { p_item: item.id })
  await rpc('wm_change', {
    p_item: item.id,
    p_kind: 'count',
    p_amount: 10,
    p_memo: '격리 QA 시작',
    p_revision: detail.revision,
    p_request: randomUUID(),
  })
  let day
  for (let n = 1; n < 730; n++) {
    const d = new Date(Date.UTC(2011, 0, n)).toISOString().slice(0, 10),
      w = await rpc('wm2_day', { p_day: d })
    if (!w.rows.length && !w.issues.length) {
      day = d
      break
    }
  }
  assert.ok(day)
  const key = randomUUID(),
    doc = {
      schema_version: 2,
      document_id: 'qa-' + key + '-1',
      case_id: 'qa-' + key,
      version: 1,
      work_date: day,
      category: 'sale',
      document_type: 'QA 출고지시서',
      customer: '시험 거래처',
      method: '직납',
      source: { text: '검증 전용 원문' },
      lines: [{ line_id: 'A', raw_name: item.name, qty: 5 }],
    }
  const intakeToken = (await rpc('wm2_key', { p_action: 'rotate' })).token
  const send = async (document) => {
    const pre = await fetch(origin + '/api/preflight', {
      method: 'POST',
      headers: headers(intakeToken),
      body: JSON.stringify(document),
    })
    assert.equal(pre.status, 200)
    const plan = await pre.json()
    assert.ok(plan.can_submit, JSON.stringify(plan.blockers))
    const r = await fetch(origin + '/api/intake', {
      method: 'POST',
      headers: headers(intakeToken),
      body: JSON.stringify({ ...document, preview_stamp: plan.stamp }),
    })
    return { status: r.status, data: await r.json() }
  }
  const first = await send(doc)
  assert.equal(first.status, 201)
  assert.equal(first.data.stock_posted, false)
  assert.ok(first.data.verified)
  assert.equal(first.data.stored_lines[0].stock_qty, 5)
  assert.equal((await send(doc)).data.duplicate, true)
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
    args: ['--no-sandbox'],
    headless: true,
  })
  const phone = await browser.newContext({
      viewport: { width: 320, height: 740 },
      isMobile: true,
      hasTouch: true,
      locale: 'ko-KR',
    }),
    pc = await browser.newContext({
      viewport: { width: 1280, height: 850 },
      locale: 'ko-KR',
    })
  const a = await phone.newPage(),
    s = await pc.newPage()
  const exceptions = []
  for (const p of [a, s]) p.on('pageerror', (e) => exceptions.push(e.message))
  async function login(p, role) {
    await p.goto(origin)
    await p.getByLabel('PIN 번호').fill(config.pins[role])
    await p.getByRole('button', { name: '로그인', exact: true }).click()
    await p.getByRole('heading', { name: '재고 조회' }).waitFor()
  }
  await Promise.all([login(a, 'admin'), login(s, 'staff')])
  await a
    .getByLabel('업무 메뉴')
    .locator('option[value="daily"]')
    .filter({ hasText: '미마감' })
    .waitFor({ state: 'attached' })
  assert.equal(await a.getByRole('dialog', { name: '미마감 내역' }).count(), 0)
  const navigate = async (pg, mobile, id, title) => {
    if (mobile) await pg.getByLabel('업무 메뉴').selectOption(id)
    else
      await pg
        .getByRole('navigation')
        .getByRole('button', { name: title, exact: true })
        .click()
    await pg.getByRole('heading', { name: title, exact: true }).waitFor()
  }
  async function fits(p) {
    const size = await p.evaluate(() => ({
      window: [document.documentElement.scrollWidth, innerWidth],
      dialogs: [...document.querySelectorAll('dialog[open]')].map((d) => [
        d.scrollWidth,
        d.clientWidth,
      ]),
    }))
    assert.ok(
      size.window[0] <= size.window[1] &&
        size.dialogs.every(([a, b]) => a <= b + 1),
      JSON.stringify(size),
    )
  }
  await navigate(a, true, 'picking', '피킹리스트')
  await a.getByLabel('출고 날짜').fill(day)
  const pickDay = a.locator('.pick-date[data-day="' + day + '"]')
  await Promise.all([
    a.waitForResponse((r) => r.url().includes('/rpc/wm2_pick') && r.ok()),
    pickDay.getByLabel(detail.display_name + ' 피킹 완료').check(),
  ])
  await pickDay.locator('input:checked').waitFor()
  await fits(a)
  const newer = {
    ...doc,
    document_id: 'qa-' + key + '-2',
    version: 2,
    replaces: doc.document_id,
    lines: [{ ...doc.lines[0], qty: 3 }],
  }
  await navigate(a, true, 'intake', '분석 자료 등록')
  await a.getByLabel('분석 결과 JSON').fill(JSON.stringify(newer))
  await a.getByRole('button', { name: '확정 자료 등록' }).click()
  await a.getByText(/확정 자료를 등록했습니다/).waitFor()
  await navigate(a, true, 'picking', '피킹리스트')
  await a.getByLabel('출고 날짜').fill(day)
  await pickDay.getByText(/기존 피킹 변경/).waitFor()
  assert.equal(await pickDay.getByRole('checkbox').isChecked(), false)
  const internal = {
    ...doc,
    document_id: 'internal-' + key,
    case_id: 'internal-' + key,
    category: 'production_out',
    method: null,
    lines: [{ ...doc.lines[0], qty: 2 }],
  }
  assert.equal((await send(internal)).status, 201)
  await navigate(a, true, 'daily', '일일 마감')
  await a.getByLabel('대상 날짜').fill(day)
  const card = a.locator('.day-item').filter({ hasText: detail.display_name })
  await card.getByText('생산출고', { exact: true }).waitFor()
  // A confirmed revision resets the pick, and can still be edited without a second review.
  assert.equal(await a.locator('.attention-list').count(), 0)
  await card
    .locator('.day-trade')
    .filter({ hasText: '시험 거래처' })
    .getByRole('button')
    .click()
  let dialog = a.getByRole('dialog', { name: '거래 검토' })
  await dialog.getByLabel('검토 수량').fill('2')
  await dialog.getByText(/장부 10개 → 예상 6개/).waitFor()
  await fits(a)
  await dialog.getByRole('button', { name: '검토 저장' }).click()
  await dialog.waitFor({ state: 'hidden' })
  await card
    .locator('.day-trade')
    .filter({ hasText: '생산출고' })
    .getByRole('button')
    .click()
  dialog = a.getByRole('dialog', { name: '거래 검토' })
  await dialog.getByLabel('검토 수량').fill('1')
  await dialog.getByText(/장부 10개 → 예상 7개/).waitFor()
  await dialog.getByRole('button', { name: '검토 저장' }).click()
  await dialog.waitFor({ state: 'hidden' })
  await card
    .locator('.day-trade')
    .filter({ hasText: '시험 거래처 · 직납' })
    .getByText('−2개', { exact: true })
    .waitFor()
  await card
    .locator('.day-trade')
    .filter({ hasText: '생산출고' })
    .getByText('−1개', { exact: true })
    .waitFor()
  if (process.env.WM_QA_REVIEW_PNG)
    await a.screenshot({ path: process.env.WM_QA_REVIEW_PNG, fullPage: true })
  await fits(a)
  const stock = s.getByRole('button', {
    name: new RegExp(
      detail.display_name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    ),
  })
  await stock.waitFor()
  assert.match(await stock.textContent(), /10대/)
  await a.getByRole('button', { name: /일일 마감 승인/ }).click()
  await a.getByText(/1차 마감을 저장했습니다/).waitFor()
  await s.reload()
  await stock.waitFor()
  assert.match(await stock.textContent(), /7대/)
  await stock.click()
  await s.getByText('기간·조회 조건').click()
  await s.getByLabel('시작일').fill(day)
  await s.getByLabel('종료일').fill(day)
  await s
    .getByRole('dialog')
    .locator('.movement-row')
    .filter({ hasText: day })
    .getByText('시험 거래처 · 직납')
    .waitFor()
  assert.equal(
    await s.getByRole('button', { name: '실사 수량 수정' }).count(),
    0,
  )
  await s.getByLabel('품목 상세 닫기').click()
  await navigate(s, false, 'sales', '영업출고 조회')
  await s.getByLabel('영업출고 일자').fill(day)
  await s.getByRole('heading', { name: '직납', exact: true }).waitFor()
  await s.getByText('기간·조회 조건', { exact: true }).click()
  await s.getByLabel('출고 방식').selectOption('직납')
  const movement = s.locator('.movement-row')
  await movement.getByText(detail.display_name).waitFor()
  assert.match(await movement.textContent(), /2[대개]/)
  await movement.click()
  await s
    .getByRole('dialog')
    .getByRole('button', { name: '거래 근거·버전' })
    .click()
  assert.equal(
    await s.getByRole('button', { name: '원본 파일 보기' }).count(),
    0,
  )
  await navigate(a, true, 'stock', '재고 조회')
  const selected = a.getByRole('button', {
    name: new RegExp(
      detail.display_name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    ),
  })
  const sortBox = a.getByLabel('재고 정렬')
  for (const mode of ['name', 'few', 'many', 'rack', 'excel']) {
    await sortBox.selectOption(mode)
    if (mode === 'few' || mode === 'many') {
      const values = await a.locator('.stock-row .qty').allTextContents()
      const known = values
        .filter((v) => v !== '미확인')
        .map((v) => Number(v.replace(/[^0-9]/g, '')))
      assert.deepEqual(
        known,
        [...known].sort((x, y) => (mode === 'few' ? x - y : y - x)),
      )
    }
  }
  await selected.click()
  let itemSheet = a.getByRole('dialog')
  await itemSheet.getByRole('button', { name: '출고', exact: true }).click()
  await itemSheet
    .locator('.editor')
    .getByLabel('수불 유형')
    .selectOption('production_out')
  await itemSheet.getByLabel('대상 날짜').fill(day)
  await itemSheet.getByLabel('출고할 수량').fill('1')
  await itemSheet.getByRole('button', { name: '일일 마감 후보 등록' }).click()
  await itemSheet.getByText(/승인 대기 거래를 등록했습니다/).waitFor()
  assert.equal((await rpc('wm_item', { p_item: item.id })).qty, 7)
  const pending = itemSheet
    .locator('.pending-records .day-trade')
    .filter({ hasText: day })
  await pending.getByRole('button', { name: '수정', exact: true }).click()
  const pendingEditor = a.getByRole('dialog', { name: '거래 검토' })
  await pendingEditor.getByLabel('검토 수량').fill('3')
  await pendingEditor.getByRole('button', { name: '검토 저장' }).click()
  await pending.getByText('3개', { exact: true }).waitFor()
  await pending.getByRole('button', { name: '삭제', exact: true }).click()
  const drop = a.getByRole('dialog', { name: '마감 전 거래 삭제' })
  await drop.getByLabel('삭제 사유').fill('시험 지시 제외')
  await drop.getByRole('button', { name: '삭제 확정' }).click()
  await pending.waitFor({ state: 'hidden' })
  await itemSheet.getByText('기간·조회 조건').click()
  await itemSheet.getByLabel('시작일').fill(day)
  await itemSheet.getByLabel('종료일').fill(day)
  const settled = itemSheet
    .locator('.ledger-line')
    .filter({ hasText: day })
    .filter({ hasText: '시험 거래처 · 직납' })
  await settled.getByRole('button', { name: '수정', exact: true }).click()
  const amendment = a.getByRole('dialog', { name: '확정 기록 수정' })
  await amendment.getByLabel('기록에 표시할 수량').fill('1')
  await amendment.getByLabel('수정 사유').fill('시험 표시 수량')
  await amendment.getByRole('button', { name: '기록 수정 저장' }).click()
  await settled.getByText('-1개', { exact: true }).waitFor()
  await settled.getByRole('button', { name: '삭제', exact: true }).click()
  const deletion = a.getByRole('dialog', { name: '확정 기록 삭제' })
  await deletion.getByLabel('삭제 사유').fill('시험 확정 기록 삭제')
  await deletion.getByRole('button', { name: '기록 삭제 확정' }).click()
  await settled.getByText('기록 삭제', { exact: true }).waitFor()
  assert.equal((await rpc('wm_item', { p_item: item.id })).qty, 7)
  await itemSheet.getByRole('button', { name: '실사 수량 수정' }).click()
  await itemSheet.getByLabel(/직접 센 최종 수량/).fill('5')
  await itemSheet.getByRole('button', { name: '실사 수량 저장' }).click()
  await itemSheet.getByText(/실사 조정 기록을 저장했습니다/).waitFor()
  assert.equal((await rpc('wm_item', { p_item: item.id })).qty, 5)
  await fits(a)
  const attach = async (t, bytes) => {
    const r = await fetch(origin + '/api/evidence', {
      method: 'POST',
      headers: headers(t),
      body: JSON.stringify({ content: bytes.toString('base64') }),
    })
    return { status: r.status, data: await r.json() }
  }
  const fileBytes = Buffer.concat([
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ppSIAAAAASUVORK5CYII=',
      'base64',
    ),
    Buffer.from(key),
  ])
  assert.equal((await attach(employee, fileBytes)).status, 403)
  const upload = await attach(ops, fileBytes)
  assert.equal(upload.status, 200, JSON.stringify(upload.data))
  assert.deepEqual((await attach(ops, fileBytes)).data, upload.data)
  assert.equal(
    upload.data.sha256,
    createHash('sha256').update(fileBytes).digest('hex'),
  )
  await rpc('wm2_attach_file', {
    p_doc: first.data.document,
    p_sha: upload.data.sha256,
    p_name: 'fixture.png',
  })
  const reused = await send({
    ...doc,
    document_id: 'scan-' + key,
    source: { sha256: upload.data.sha256 },
  })
  assert.equal(reused.data.duplicate, true)
  const fileUrl = origin + '/api/evidence?document=' + first.data.document
  assert.equal(
    (await fetch(fileUrl, { headers: headers(employee) })).status,
    403,
  )
  const signed = await fetch(fileUrl, { headers: headers(ops) })
  assert.equal(signed.status, 200)
  const link = (await signed.json()).url
  assert.ok(link.startsWith(sb + '/storage/v1/'))
  assert.deepEqual(
    Buffer.from(await (await fetch(link)).arrayBuffer()),
    fileBytes,
  )
  if (process.env.WM_QA_ANALYSIS_PNG_DIR) {
    const detailClose = a.getByLabel('품목 상세 닫기')
    if (await detailClose.isVisible()) await detailClose.click()
    let analysisDay
    for (let i = 0; i < 365; i++) {
      const candidate = new Date(Date.UTC(2014, 10, 20 + i))
          .toISOString()
          .slice(0, 10),
        data = await rpc('wm2_day', { p_day: candidate })
      if (!data.rows.length && !data.issues.length) {
        analysisDay = candidate
        break
      }
    }
    assert.ok(analysisDay)
    await verifyAnalysisMobile({
      page: a,
      rpc,
      navigate,
      fits,
      day: analysisDay,
      output: process.env.WM_QA_ANALYSIS_PNG_DIR,
    })
  }
  await verifyConfirmedOrder({ page: a, rpc, navigate, fits })
  await verifyStockOperations({
    page: a,
    rpc,
    navigate,
    fits,
    output: process.env.WM_QA_ANALYSIS_PNG_DIR,
  })
  await verifyShippingCalendar({
    page: a,
    rpc,
    navigate,
    fits,
    output: process.env.WM_QA_ANALYSIS_PNG_DIR,
  })
  assert.deepEqual(exceptions, [])
  console.log(
    'PASS · PIN roles, 320px/1280px, versioned intake, picking, grouped review edits, close 10→7, confirmed logs/sales, manual pending, immediate count 7→5, private file bytes, duplicate image and administrator-only access.',
  )
} finally {
  await browser?.close()
  await new Promise((r) => server.close(r))
  await rm(dist, { recursive: true, force: true })
}
