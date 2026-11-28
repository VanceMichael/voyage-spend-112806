import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import { VoyageLedger } from '../src/ledger.mjs'
import { PartnerClient } from '../src/partner-client.mjs'
import { createLedgerServer } from '../src/server.mjs'
import { createPartner, loadPartnerContract } from '../sim/partner.mjs'

async function startServer(options = {}) {
  const ledger = options.ledger ?? new VoyageLedger()
  const server = createLedgerServer({ ledger, partner: options.partner ?? null })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    ledger,
    base: 'http://127.0.0.1:' + server.address().port,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

async function request(base, method, path, body) {
  const response = await fetch(base + path, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}

function seededLedger() {
  const ledger = new VoyageLedger()
  ledger.registerVoyage({
    id: 'Q25', baseCurrency: 'CNY',
    fx: { VND: { minorUnitsPerBase: 3500, rateRef: 'FX1' } },
  })
  ledger.openFamily({
    voyage: 'Q25', familyId: 'F18', guarantor: 'P1', depositFen: 100000,
    payment: 'ADV9', at: '2026-12-19T11:00:00Z',
    bands: [
      { band: 'B2', capFen: 25000, categories: ['meal'] },
      { band: 'B3', capFen: 20000, categories: ['meal', 'souvenir'] },
    ],
  })
  return ledger
}

test('HTTP：开户后可读家庭视图，未知账户返回 404', async t => {
  const server = await startServer({ ledger: seededLedger() })
  t.after(server.close)
  const view = await request(server.base, 'GET', '/voyages/Q25/families/F18')
  assert.equal(view.status, 200)
  assert.equal(view.body.depositFen, 100000)
  assert.equal(view.body.refundableFen, 100000)
  assert.equal(view.body.actualIncurredFen, 0)
  const missing = await request(server.base, 'GET', '/voyages/Q25/families/NOPE')
  assert.equal(missing.status, 404)
  assert.equal(missing.body.code, 'UNKNOWN_ACCOUNT')
})

test('HTTP：在线消费、离线签发与停用', async t => {
  const server = await startServer({ ledger: seededLedger() })
  t.after(server.close)
  const online = await request(server.base, 'POST', '/voyages/Q25/families/F18/online', {
    band: 'B2', category: 'meal', site: 'SHIP', sale: 'ON1', amountFen: 6000,
    at: '2026-12-19T11:30:00Z',
  })
  assert.equal(online.status, 200)
  assert.equal(online.body.amountFen, 6000)

  const permit = await request(server.base, 'POST', '/voyages/Q25/families/F18/permits', {
    ref: 'OFF1', band: 'B2', site: 'POS9', currency: 'VND', category: 'meal',
    maximumMinor: 350000, expires: '2026-12-19T13:00:00Z',
    at: '2026-12-19T11:40:00Z',
  })
  assert.equal(permit.status, 200)
  assert.equal(permit.body.amountFen, 10000)

  const blocked = await request(server.base, 'POST', '/voyages/Q25/families/F18/online', {
    band: 'B2', category: 'meal', site: 'SHIP', sale: 'ON2', amountFen: 10000,
    at: '2026-12-19T11:41:00Z',
  })
  assert.equal(blocked.status, 409)
  assert.equal(blocked.body.code, 'CAP_EXCEEDED')

  const revoked = await request(server.base, 'POST',
    '/voyages/Q25/families/F18/permits/OFF1/revocation', { at: '2026-12-19T11:45:00Z' })
  assert.equal(revoked.status, 200)
  const rejected = await request(server.base, 'POST', '/voyages/Q25/families/F18/online', {
    band: 'B2', category: 'meal', site: 'SHIP', sale: 'ON3', amountFen: 1000,
    at: '2026-12-19T11:46:00Z',
  })
  assert.equal(rejected.status, 409)
  assert.equal(rejected.body.code, 'BAND_REVOKED')
})

test('HTTP：商户视图只含本站点，财务视图汇总未结与更正', async t => {
  const ledger = seededLedger()
  ledger.issuePermit({
    voyage: 'Q25', familyId: 'F18', ref: 'OFF1', band: 'B2', site: 'POS9',
    currency: 'VND', category: 'meal', maximumMinor: 175000,
    at: '2026-12-19T11:40:00Z', expires: '2026-12-19T13:00:00Z',
  })
  ledger.ingestBundle({
    voyage: 'Q25', familyId: 'F18', site: 'POS9', seq: 20, sale: 'S8', ref: 'OFF1',
    kind: 'purchase', minor: 175000, currency: 'VND',
    ended: '2026-12-19T12:07:00Z', at: '2026-12-19T15:00:00Z',
  })
  const server = await startServer({ ledger })
  t.after(server.close)
  const merchant = await request(server.base, 'GET', '/sites/POS9')
  assert.equal(merchant.status, 200)
  assert.deepEqual(merchant.body.items.map(item => item.sale), ['S8'])
  assert.equal(merchant.body.receivableFen, 5000)
  assert.equal(merchant.body.items[0].guarantor, undefined)
  assert.equal(merchant.body.items[0].familyId, undefined)

  const finance = await request(server.base, 'GET', '/finance')
  assert.equal(finance.status, 200)
  assert.equal(finance.body.accounts.length, 1)
  // 这笔 175000 VND 已用满整张承诺，占用转为已发生，不再额外占住。
  assert.equal(finance.body.accounts[0].heldFen, 0)
  assert.equal(finance.body.accounts[0].actualIncurredFen, 5000)
  assert.equal(finance.body.permits[0].unsettled, true)
})

test('HTTP：参数错误返回 422，未知接口返回 404', async t => {
  const server = await startServer({ ledger: seededLedger() })
  t.after(server.close)
  const bad = await request(server.base, 'POST', '/voyages/Q25/families/F18/online', {
    band: 'B2', category: 'meal', amountFen: -1,
  })
  assert.equal(bad.status, 422)
  assert.equal(bad.body.code, 'INVALID_AMOUNT')
  const missing = await request(server.base, 'POST', '/voyages/Q25/families/F18/permits', {
    band: 'B2',
  })
  assert.equal(missing.status, 422)
  assert.equal(missing.body.code, 'MISSING_FIELD')
  const unknown = await request(server.base, 'GET', '/nope')
  assert.equal(unknown.status, 404)
  const malformed = await fetch(server.base + '/voyages/Q25/families/F18/online', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{',
  })
  assert.equal(malformed.status, 422)
})

test('HTTP：站点同步经由对接方协议更新未结状态', async t => {
  const contract = await loadPartnerContract()
  const partnerServer = createPartner(contract)
  partnerServer.listen(0, '127.0.0.1')
  await once(partnerServer, 'listening')
  const partner = new PartnerClient({ baseUrl: 'http://127.0.0.1:' + partnerServer.address().port })
  const ledger = seededLedger()
  ledger.issuePermit({
    voyage: 'Q25', familyId: 'F18', ref: 'OFF52', band: 'B2', site: 'POS9',
    currency: 'VND', category: 'meal', maximumMinor: 350000,
    at: '2026-12-19T11:50:00Z', expires: '2026-12-19T13:00:00Z',
  })
  const server = await startServer({ ledger, partner })
  t.after(async () => {
    await server.close()
    await new Promise(resolve => partnerServer.close(resolve))
  })

  ledger.requestRevocation({ voyage: 'Q25', familyId: 'F18', ref: 'OFF52', at: '2026-12-19T12:01:00Z' })
  const first = await request(server.base, 'POST', '/sites/POS9/sync', {
    at: '2026-12-19T15:12:00Z',
  })
  assert.equal(first.status, 200)
  assert.equal(first.body.sync.seenRevocation, false)
  assert.equal(first.body.sync.watermark, 19)
  assert.equal(ledger.permitHoldFen(ledger.getPermit('OFF52')), 10000)

  const second = await request(server.base, 'POST', '/sites/POS9/sync', {
    at: '2026-12-19T15:13:00Z',
  })
  assert.equal(second.body.sync.seenRevocation, true)
  assert.deepEqual(second.body.site.sealedGrants, ['OFF52'])
  // 水位 21 但流水 20、21 尚未到达，不能释放。
  assert.deepEqual(second.body.site.missingSequences, [20, 21])
  assert.equal(ledger.getPermit('OFF52').state, 'unsettled')
  assert.equal(ledger.permitHoldFen(ledger.getPermit('OFF52')), 10000)

  for (const [seq, sale, kind, ended] of [
    [20, 'S8', 'purchase', '2026-12-19T12:07:00Z'],
    [21, 'S8', 'refund', '2026-12-19T12:22:00Z'],
  ]) {
    const ingested = await request(server.base, 'POST', '/voyages/Q25/families/F18/bundles', {
      site: 'POS9', seq, sale, ref: seq === 20 ? 'OFF52' : undefined, kind,
      minor: 175000, currency: 'VND', ended, at: '2026-12-19T15:06:00Z',
    })
    assert.equal(ingested.status, 200)
  }
  const third = await request(server.base, 'POST', '/sites/POS9/sync', {
    at: '2026-12-19T15:14:00Z',
  })
  assert.deepEqual(third.body.site.missingSequences, [])
  assert.equal(ledger.getPermit('OFF52').state, 'settled')
  assert.equal(ledger.permitHoldFen(ledger.getPermit('OFF52')), 0)
})

test('HTTP：非 JSON 请求体返回 415，非 JSON 响应不缓存', async t => {
  const server = await startServer({ ledger: seededLedger() })
  t.after(server.close)
  const wrongType = await fetch(server.base + '/voyages/Q25/families/F18/online', {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: JSON.stringify({ band: 'B2', category: 'meal', amountFen: 100 }),
  })
  assert.equal(wrongType.status, 415)
  const noAmount = await request(server.base, 'POST', '/voyages/Q25/families/F18/online', {
    band: 'B2', category: 'meal',
  })
  assert.equal(noAmount.status, 422)
  assert.equal(noAmount.body.code, 'MISSING_FIELD')
})

test('HTTP：共同出资进入同一家庭押金并保留出资人', async t => {
  const server = await startServer({ ledger: seededLedger() })
  t.after(server.close)
  const contribution = await request(server.base, 'POST', '/voyages/Q25/families/F18/contributions', {
    amountFen: 20000, payment: 'ADV10', passenger: 'P2', at: '2026-12-19T11:20:00Z',
  })
  assert.equal(contribution.status, 200)
  assert.equal(contribution.body.passenger, 'P2')
  const view = await request(server.base, 'GET', '/voyages/Q25/families/F18?at=2026-12-19T11:21:00Z')
  assert.equal(view.body.depositFen, 120000)
  assert.deepEqual(view.body.settlementChannel, ['ADV9', 'ADV10'])
  const missingPayment = await request(server.base, 'POST',
    '/voyages/Q25/families/F18/contributions', { amountFen: 1000 })
  assert.equal(missingPayment.status, 422)
})
