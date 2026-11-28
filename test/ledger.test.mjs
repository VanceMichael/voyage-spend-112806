import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { LedgerError } from '../src/errors.mjs'
import { VoyageLedger } from '../src/ledger.mjs'
import { minorToFen, refundFenForPurchase } from '../src/money.mjs'
import { PartnerClient } from '../src/partner-client.mjs'
import { Scenario } from '../src/scenario.mjs'
import { createPartner, loadPartnerContract } from '../sim/partner.mjs'

const voyageFile = fileURLToPath(new URL('../fixtures/voyage.json', import.meta.url))
const bundlesFile = fileURLToPath(new URL('../fixtures/terminal_bundles.json', import.meta.url))

const VOYAGE = {
  id: 'T1',
  baseCurrency: 'CNY',
  fx: { VND: { minorUnitsPerBase: 3500, rateRef: 'FX1' } },
}

function freshLedger() {
  const ledger = new VoyageLedger()
  ledger.registerVoyage(VOYAGE)
  ledger.openFamily({
    voyage: 'T1',
    familyId: 'F1',
    guarantor: 'P1',
    depositFen: 100000,
    payment: 'ADV1',
    at: '2026-12-19T10:00:00Z',
    bands: [
      { band: 'B1', capFen: 30000, categories: ['meal', 'souvenir'] },
      { band: 'B2', capFen: 20000, categories: ['meal'], blockedWindows: [
        { from: '2026-12-19T12:30:00Z', until: '2026-12-19T13:00:00Z' },
      ] },
    ],
  })
  return ledger
}

function expectCode(fn, code) {
  assert.throws(fn, error => error instanceof LedgerError && error.code === code)
}

async function withPartner(callback) {
  const server = createPartner(await loadPartnerContract())
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const partner = new PartnerClient({ baseUrl: 'http://127.0.0.1:' + server.address().port })
  try {
    return await callback(partner)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

test('外币最小单位换算到分后单笔向上取整', () => {
  assert.equal(minorToFen(3500, 3500), 100)
  assert.equal(minorToFen(1, 3500), 1)
  assert.equal(minorToFen(350000, 3500), 10000)
  const purchase = { minor: 175000, amountFen: minorToFen(175000, 3500) }
  assert.equal(refundFenForPurchase(purchase, 175000), 5000)
  assert.equal(refundFenForPurchase(purchase, 87500), 2500)
  expectCode(() => minorToFen(-1, 3500), 'INVALID_AMOUNT')
})

test('在线额度与离线承诺合计不超过家庭可用金额', () => {
  const ledger = freshLedger()
  const account = { voyage: 'T1', familyId: 'F1' }
  ledger.delegateBand({
    voyage: 'T1', familyId: 'F1', band: 'HIGH', capFen: 200000,
    categories: ['meal'], at: '2026-12-19T10:00:00Z',
  })
  ledger.issuePermit({
    ...account, ref: 'P1', band: 'HIGH', site: 'POS1', currency: 'VND',
    category: 'meal', maximumMinor: 350000, at: '2026-12-19T10:01:00Z',
    expires: '2026-12-19T13:00:00Z',
  })
  // 已占 100 元，家庭剩 900 元；请求 901 元应因家庭额度被拒。
  expectCode(() => ledger.authorizeOnline({
    ...account, band: 'HIGH', category: 'meal', site: 'SHIP', sale: 'S1',
    amountFen: 90001, at: '2026-12-19T10:02:00Z',
  }), 'FAMILY_LIMIT_EXCEEDED')
  const ok = ledger.authorizeOnline({
    ...account, band: 'HIGH', category: 'meal', site: 'SHIP', sale: 'S1',
    amountFen: 40000, at: '2026-12-19T10:02:00Z',
  })
  assert.equal(ok.amountFen, 40000)
  // 在线与离线合计恰好等于可用金额时仍可签发 500 元。
  const permit = ledger.issuePermit({
    ...account, ref: 'P2', band: 'HIGH', site: 'POS1', currency: 'VND',
    category: 'meal', maximumMinor: 1750000, at: '2026-12-19T10:03:00Z',
    expires: '2026-12-19T13:00:00Z',
  })
  assert.equal(permit.amountFen, 50000)
  expectCode(() => ledger.authorizeOnline({
    ...account, band: 'HIGH', category: 'meal', site: 'SHIP', sale: 'S2',
    amountFen: 1, at: '2026-12-19T10:04:00Z',
  }), 'FAMILY_LIMIT_EXCEEDED')
  const view = ledger.familyView('F1', 'T1', { at: '2026-12-19T10:04:00Z' })
  assert.equal(view.availableFen, 0)
})

test('子腕带的类别和禁用时段在在线消费时生效', () => {
  const ledger = freshLedger()
  const account = { voyage: 'T1', familyId: 'F1' }
  expectCode(() => ledger.authorizeOnline({
    ...account, band: 'B2', category: 'souvenir', sale: 'S1',
    amountFen: 1000, at: '2026-12-19T10:05:00Z',
  }), 'CATEGORY_NOT_ALLOWED')
  expectCode(() => ledger.authorizeOnline({
    ...account, band: 'B2', category: 'meal', sale: 'S2',
    amountFen: 1000, at: '2026-12-19T12:40:00Z',
  }), 'BLOCKED_WINDOW')
  const before = ledger.authorizeOnline({
    ...account, band: 'B2', category: 'meal', sale: 'S3',
    amountFen: 1000, at: '2026-12-19T12:29:59Z',
  })
  assert.equal(before.amountFen, 1000)
  const after = ledger.authorizeOnline({
    ...account, band: 'B2', category: 'meal', sale: 'S4',
    amountFen: 1000, at: '2026-12-19T13:00:00Z',
  })
  assert.equal(after.amountFen, 1000)
})

test('停用子腕带后在线立即拒绝，终端未确认前离线承诺继续占住', () => {
  const ledger = freshLedger()
  const account = { voyage: 'T1', familyId: 'F1' }
  ledger.issuePermit({
    ...account, ref: 'P1', band: 'B2', site: 'POS1', currency: 'VND',
    category: 'meal', maximumMinor: 175000, at: '2026-12-19T10:00:00Z',
    expires: '2026-12-19T13:00:00Z',
  })
  ledger.requestRevocation({ ...account, ref: 'P1', at: '2026-12-19T10:10:00Z' })
  expectCode(() => ledger.authorizeOnline({
    ...account, band: 'B2', category: 'meal', sale: 'S1',
    amountFen: 1000, at: '2026-12-19T10:11:00Z',
  }), 'BAND_REVOKED')
  // 另一条腕带不受影响。
  const other = ledger.authorizeOnline({
    ...account, band: 'B1', category: 'meal', sale: 'S2',
    amountFen: 1000, at: '2026-12-19T10:11:00Z',
  })
  assert.equal(other.amountFen, 1000)
  const view = ledger.familyView('F1', 'T1', { at: '2026-12-19T10:12:00Z' })
  assert.equal(view.heldFen, 5000)
  assert.equal(view.permits[0].state, 'revocationRequested')
  assert.equal(view.unsettledPermits.length, 1)
})

test('离线券只能在签发终端、原币、货类与兑换窗内使用', () => {
  const ledger = freshLedger()
  const account = { voyage: 'T1', familyId: 'F1' }
  ledger.issuePermit({
    ...account, ref: 'P1', band: 'B1', site: 'POS1', currency: 'VND',
    category: 'meal', maximumMinor: 350000, at: '2026-12-19T10:00:00Z',
    expires: '2026-12-19T13:00:00Z',
  })
  const base = { ...account, site: 'POS1', sale: 'S1', ref: 'P1', kind: 'purchase', currency: 'VND', ended: '2026-12-19T11:00:00Z' }
  const wrongTerminal = ledger.ingestBundle({ ...base, seq: 1, site: 'POS2', minor: 175000 })
  assert.equal(wrongTerminal.status, 'rejected')
  const wrongCurrency = ledger.ingestBundle({ ...base, seq: 2, site: 'POS1', currency: 'HKD', minor: 175000 })
  assert.equal(wrongCurrency.status, 'rejected')
  const wrongCategory = ledger.ingestBundle({ ...base, seq: 3, site: 'POS1', category: 'souvenir', minor: 175000 })
  assert.equal(wrongCategory.status, 'rejected')
  const afterExpiry = ledger.ingestBundle({ ...base, seq: 4, site: 'POS1', minor: 175000, ended: '2026-12-19T13:00:00Z' })
  assert.equal(afterExpiry.status, 'rejected')
  const blocked = ledger.ingestBundle({ ...base, seq: 5, site: 'POS1', minor: 175000, ended: '2026-12-19T12:40:00Z' })
  // B1 没有禁用时段，因此这里应接受。
  assert.equal(blocked.status, 'posted')
  const codes = ledger.corrections.map(item => item.code).sort()
  assert.deepEqual(codes, ['AFTER_EXPIRY', 'WRONG_CATEGORY', 'WRONG_CURRENCY', 'WRONG_TERMINAL'])
})

test('兑换窗过后终端同步不足时财务标为未结，不按消费或未用处理', () => {
  const ledger = freshLedger()
  const account = { voyage: 'T1', familyId: 'F1' }
  ledger.issuePermit({
    ...account, ref: 'P1', band: 'B1', site: 'POS1', currency: 'VND',
    category: 'meal', maximumMinor: 350000, at: '2026-12-19T10:00:00Z',
    expires: '2026-12-19T11:00:00Z',
  })
  const view = ledger.familyView('F1', 'T1', { at: '2026-12-19T12:00:00Z' })
  assert.equal(view.heldFen, 10000)
  assert.equal(view.permits[0].state, 'unsettled')
  assert.equal(view.permits[0].heldFen, 10000)
  assert.equal(view.unsettledPermits.length, 1)
  assert.ok(view.journal.some(entry => entry.kind === 'permitUnsettled'))
  // 没有终端封存确认前，不能释放。
  ledger.applySiteSync({
    ...account, site: 'POS1', seenRevocation: false, watermark: 0,
    at: '2026-12-19T12:05:00Z',
  })
  assert.equal(ledger.permitHoldFen(ledger.getPermit('P1')), 10000)
})

test('水位不替代缺失流水：缺序号时继续占住', () => {
  const ledger = freshLedger()
  const account = { voyage: 'T1', familyId: 'F1' }
  ledger.issuePermit({
    ...account, ref: 'P1', band: 'B1', site: 'POS1', currency: 'VND',
    category: 'meal', maximumMinor: 350000, at: '2026-12-19T10:00:00Z',
    expires: '2026-12-19T11:00:00Z',
  })
  ledger.applySiteSync({
    ...account, site: 'POS1', seenRevocation: true, watermark: 0,
    at: '2026-12-19T12:05:00Z',
  })
  ledger.applySiteSync({
    ...account, site: 'POS1', seenRevocation: true, watermark: 5,
    sealedGrant: 'P1', at: '2026-12-19T12:10:00Z',
  })
  const snapshot = ledger.siteSnapshot('POS1')
  assert.deepEqual(snapshot.missingSequences, [1, 2, 3, 4, 5])
  assert.equal(ledger.permitHoldFen(ledger.getPermit('P1')), 10000)
  assert.equal(ledger.getPermit('P1').state, 'unsettled')
})

test('终端同步足以确认后才释放占用', () => {
  const ledger = freshLedger()
  const account = { voyage: 'T1', familyId: 'F1' }
  ledger.issuePermit({
    ...account, ref: 'P1', band: 'B1', site: 'POS1', currency: 'VND',
    category: 'meal', maximumMinor: 350000, at: '2026-12-19T10:00:00Z',
    expires: '2026-12-19T11:00:00Z',
  })
  ledger.applySiteSync({
    ...account, site: 'POS1', seenRevocation: true, watermark: 19,
    at: '2026-12-19T12:00:00Z',
  })
  assert.equal(ledger.siteSnapshot('POS1').baselineWatermark, 19)
  ledger.applySiteSync({
    ...account, site: 'POS1', seenRevocation: true, watermark: 19,
    sealedGrant: 'P1', at: '2026-12-19T12:10:00Z',
  })
  assert.equal(ledger.permitHoldFen(ledger.getPermit('P1')), 0)
  assert.equal(ledger.getPermit('P1').state, 'settled')
  assert.equal(ledger.familyView('F1', 'T1', { at: '2026-12-19T12:10:00Z' }).availableFen, 100000)
})

test('重复上传的同一终端序号只入账一次', () => {
  const ledger = freshLedger()
  const account = { voyage: 'T1', familyId: 'F1' }
  ledger.issuePermit({
    ...account, ref: 'P1', band: 'B1', site: 'POS1', currency: 'VND',
    category: 'meal', maximumMinor: 350000, at: '2026-12-19T10:00:00Z',
    expires: '2026-12-19T13:00:00Z',
  })
  const bundle = {
    ...account, site: 'POS1', seq: 20, sale: 'S8', ref: 'P1', kind: 'purchase',
    minor: 175000, currency: 'VND', ended: '2026-12-19T11:00:00Z',
  }
  assert.equal(ledger.ingestBundle({ ...bundle, at: '2026-12-19T15:00:00Z' }).status, 'posted')
  assert.equal(ledger.ingestBundle({ ...bundle, at: '2026-12-19T15:05:00Z' }).status, 'duplicate')
  const view = ledger.familyView('F1', 'T1', { at: '2026-12-19T15:06:00Z' })
  assert.equal(view.actualIncurredFen, 5000)
  assert.equal(view.purchases.length, 1)
  assert.equal(view.purchases[0].sale, 'S8')
})

test('同序号内容不同时报告更正而不覆盖', () => {
  const ledger = freshLedger()
  const account = { voyage: 'T1', familyId: 'F1' }
  ledger.issuePermit({
    ...account, ref: 'P1', band: 'B1', site: 'POS1', currency: 'VND',
    category: 'meal', maximumMinor: 350000, at: '2026-12-19T10:00:00Z',
    expires: '2026-12-19T13:00:00Z',
  })
  const bundle = {
    ...account, site: 'POS1', seq: 20, sale: 'S8', ref: 'P1', kind: 'purchase',
    minor: 175000, currency: 'VND', ended: '2026-12-19T11:00:00Z',
  }
  ledger.ingestBundle({ ...bundle, at: '2026-12-19T15:00:00Z' })
  const conflict = ledger.ingestBundle({
    ...bundle, minor: 350000, at: '2026-12-19T15:01:00Z',
  })
  assert.equal(conflict.status, 'conflict')
  assert.ok(ledger.corrections.some(item => item.code === 'SEQUENCE_CONFLICT'))
  assert.equal(ledger.getAccount('F1', 'T1').purchases[0].minor, 175000)
})

test('商户未确认退款前不计实际入账，也不释放家庭占用', () => {
  const ledger = freshLedger()
  const account = { voyage: 'T1', familyId: 'F1' }
  ledger.issuePermit({
    ...account, ref: 'P1', band: 'B1', site: 'POS1', currency: 'VND',
    category: 'meal', maximumMinor: 350000, at: '2026-12-19T10:00:00Z',
    expires: '2026-12-19T13:00:00Z',
  })
  ledger.ingestBundle({
    ...account, site: 'POS1', seq: 20, sale: 'S8', ref: 'P1', kind: 'purchase',
    minor: 175000, currency: 'VND', ended: '2026-12-19T11:00:00Z',
    at: '2026-12-19T11:10:00Z',
  })
  ledger.ingestBundle({
    ...account, site: 'POS1', seq: 21, sale: 'S8', kind: 'refund',
    minor: 175000, currency: 'VND', ended: '2026-12-19T12:22:00Z',
    at: '2026-12-19T12:30:00Z',
  })
  const unconfirmed = ledger.recordRefundConfirmation({
    ...account, sale: 'S8', refund: 'unconfirmed', at: '2026-12-19T12:31:00Z',
  })
  assert.equal(unconfirmed.applied, false)
  let view = ledger.familyView('F1', 'T1', { at: '2026-12-19T12:32:00Z' })
  assert.equal(view.actualIncurredFen, 5000)
  assert.equal(view.pendingRefundFen, 5000)
  // 未用掉的 5000 元离线承诺仍占住，直到终端同步确认。
  assert.equal(view.availableFen, 90000)

  ledger.recordRefundConfirmation({
    ...account, sale: 'S8', refund: 'applied', currency: 'VND', minor: 175000,
    at: '2026-12-19T12:35:00Z',
  })
  view = ledger.familyView('F1', 'T1', { at: '2026-12-19T12:36:00Z' })
  assert.equal(view.actualIncurredFen, 0)
  assert.equal(view.pendingRefundFen, 0)
  assert.equal(view.availableFen, 95000)
  assert.equal(view.bands.find(band => band.band === 'B1').spentFen, 0)
})

test('退款确认币种必须与原销售一致', () => {
  const ledger = freshLedger()
  const account = { voyage: 'T1', familyId: 'F1' }
  ledger.issuePermit({
    ...account, ref: 'P1', band: 'B1', site: 'POS1', currency: 'VND',
    category: 'meal', maximumMinor: 350000, at: '2026-12-19T10:00:00Z',
    expires: '2026-12-19T13:00:00Z',
  })
  ledger.ingestBundle({
    ...account, site: 'POS1', seq: 20, sale: 'S8', ref: 'P1', kind: 'purchase',
    minor: 175000, currency: 'VND', ended: '2026-12-19T11:00:00Z',
    at: '2026-12-19T11:10:00Z',
  })
  ledger.ingestBundle({
    ...account, site: 'POS1', seq: 21, sale: 'S8', kind: 'refund',
    minor: 175000, currency: 'VND', ended: '2026-12-19T12:22:00Z',
    at: '2026-12-19T12:30:00Z',
  })
  expectCode(() => ledger.recordRefundConfirmation({
    ...account, sale: 'S8', refund: 'applied', currency: 'HKD', minor: 175000,
    at: '2026-12-19T12:35:00Z',
  }), 'REFUND_CURRENCY_MISMATCH')
})

test('离船先退未涉争议押金，关账后补来的流水保留为独立调整', () => {
  const ledger = freshLedger()
  const account = { voyage: 'T1', familyId: 'F1' }
  ledger.issuePermit({
    ...account, ref: 'P1', band: 'B1', site: 'POS1', currency: 'VND',
    category: 'meal', maximumMinor: 175000, at: '2026-12-19T10:00:00Z',
    expires: '2026-12-19T13:00:00Z',
  })
  const result = ledger.settleDeparture({
    ...account, at: '2026-12-19T12:18:00Z', payment: 'ADV1', ref: 'CLOSE-T1',
  })
  assert.equal(result.closing.heldFen, 5000)
  assert.equal(result.closing.undisputedRefundFen, 95000)
  assert.equal(result.account.paidOutFen, 95000)
  assert.equal(result.account.status, 'closed')

  ledger.ingestBundle({
    ...account, site: 'POS1', seq: 20, sale: 'S8', ref: 'P1', kind: 'purchase',
    minor: 175000, currency: 'VND', ended: '2026-12-19T11:00:00Z',
    at: '2026-12-19T15:00:00Z',
  })
  const view = ledger.familyView('F1', 'T1', { at: '2026-12-19T15:01:00Z' })
  assert.equal(view.closing.ref, 'CLOSE-T1')
  assert.equal(view.actualIncurredFen, 5000)
  // 关账时已退 95000 元，留下的 5000 元正好覆盖这笔迟到消费。
  assert.equal(view.heldFen, 0)
  assert.equal(view.availableFen, 0)
  assert.equal(view.amountDueFromFamilyFen, 0)
  assert.equal(view.paidOutFen, 95000)
  assert.ok(view.adjustments.some(item => item.kind === 'offlinePurchase' && item.amountFen === 5000))
  assert.ok(ledger.corrections.some(item => item.code === 'LATE_AFTER_SETTLEMENT'))
})

test('退款必须经原出资渠道归属', () => {
  const ledger = freshLedger()
  expectCode(() => ledger.payoutDeposit({
    voyage: 'T1', familyId: 'F1', amountFen: 1000, payment: 'OTHER-CHANNEL',
  }), 'WRONG_PAYMENT_CHANNEL')
  const payout = ledger.payoutDeposit({
    voyage: 'T1', familyId: 'F1', amountFen: 1000, payment: 'ADV1',
    at: '2026-12-19T12:00:00Z',
  })
  assert.equal(payout.amountFen, 1000)
})

test('关账后到达的流水不改变旧航次价格，新航次独立开户', () => {
  const ledger = freshLedger()
  const account = { voyage: 'T1', familyId: 'F1' }
  const close = ledger.settleDeparture({
    ...account, at: '2026-12-19T12:18:00Z', payment: 'ADV1', ref: 'CLOSE-T1',
  })
  assert.equal(close.closing.at, '2026-12-19T12:18:00.000Z')
  ledger.registerVoyage({ id: 'T2', baseCurrency: 'CNY', fx: { VND: { minorUnitsPerBase: 3600, rateRef: 'FX2' } } })
  ledger.openFamily({
    voyage: 'T2', familyId: 'F1', guarantor: 'P1', depositFen: 50000,
    payment: 'ADV2', at: '2026-12-19T15:00:00Z',
  })
  const oldView = ledger.familyView('F1', 'T1', { at: '2026-12-19T16:00:00Z' })
  const newView = ledger.familyView('F1', 'T2', { at: '2026-12-19T16:00:00Z' })
  assert.equal(oldView.voyage, 'T1')
  assert.equal(oldView.closing.at, '2026-12-19T12:18:00.000Z')
  assert.equal(newView.depositFen, 50000)
  assert.equal(newView.permits.length, 0)
})

test('商户视图只含自己站点，不泄露家庭其它成员购买内容', () => {
  const ledger = freshLedger()
  const account = { voyage: 'T1', familyId: 'F1' }
  ledger.authorizeOnline({
    ...account, band: 'B1', category: 'meal', site: 'POS1', sale: 'S1',
    amountFen: 1000, at: '2026-12-19T10:10:00Z',
  })
  ledger.authorizeOnline({
    ...account, band: 'B1', category: 'souvenir', site: 'POS2', sale: 'S2',
    amountFen: 2000, at: '2026-12-19T10:11:00Z',
  })
  const view = ledger.merchantView('POS1')
  assert.deepEqual(view.items.map(item => item.sale), ['S1'])
  assert.equal(view.items[0].band, undefined)
  assert.equal(view.items[0].permit, undefined)
  assert.equal(view.receivableFen, 1000)
  assert.equal(ledger.merchantView('POS3').items.length, 0)
})

test('样例航次完整回放：重复批次只算一次，未同步前保持未结', async () => {
  const ledger = new VoyageLedger()
  const scenario = await Scenario.load({ ledger, voyageFile, bundlesFile })
  await scenario.replay({ readPartner: false })
  const at = '2026-12-19T15:12:30Z'
  const view = ledger.familyView('F18', 'Q25', { at })
  assert.equal(view.depositFen, 100000)
  assert.equal(view.actualIncurredFen, 5000)
  assert.equal(view.heldFen, 5000)
  assert.equal(view.paidOutFen, 90000)
  assert.equal(view.permits[0].state, 'unsettled')
  assert.equal(view.refunds.length, 1)
  assert.equal(view.refunds[0].expectedFen, 5000)
  assert.equal(view.refunds[0].confirmed, false)
  const duplicates = view.journal.filter(entry => entry.status === 'duplicateIgnored')
  assert.equal(duplicates.length, 1)
})

test('对接方协议：第二次同步才确认停用并封存，水位不替代缺失流水', async () => {
  await withPartner(async partner => {
    const ledger = new VoyageLedger()
    const scenario = await Scenario.load({ ledger, partner, voyageFile, bundlesFile })
    await scenario.replay({ readPartner: false })
    scenario.clock.set('2026-12-19T15:12:00Z')
    const [first] = await scenario.syncPartner('POS9')
    assert.equal(first.seenRevocation, false)
    assert.equal(first.watermark, 19)
    assert.ok(first.sealedGrants.length === 0)
    assert.equal(ledger.getPermit('OFF52').state, 'unsettled')

    const [second] = await scenario.syncPartner('POS9')
    assert.equal(second.seenRevocation, true)
    assert.equal(second.watermark, 21)
    assert.deepEqual(second.sealedGrants, ['OFF52'])
    assert.deepEqual(second.missingSequences, [])
    // 停用已确认、券已封存、流水无缺口，才释放剩余占用。
    assert.equal(ledger.getPermit('OFF52').state, 'settled')
    assert.equal(ledger.permitHoldFen(ledger.getPermit('OFF52')), 0)
  })
})

test('对接方协议：商户退款先未确认，再确认后释放占用', async () => {
  await withPartner(async partner => {
    const ledger = new VoyageLedger()
    const scenario = await Scenario.load({ ledger, partner, voyageFile, bundlesFile })
    await scenario.replay({ readPartner: false })
    scenario.clock.set('2026-12-19T15:13:00Z')
    await scenario.syncPartner('POS9')
    await scenario.syncPartner('POS9')
    scenario.clock.set('2026-12-19T15:14:00Z')

    const unconfirmed = await scenario.confirmMerchantSale('S8')
    assert.equal(unconfirmed.applied, false)
    let view = ledger.familyView('F18', 'Q25', { at: '2026-12-19T15:14:00Z' })
    assert.equal(view.actualIncurredFen, 5000)
    assert.equal(view.pendingRefundFen, 5000)

    scenario.clock.set('2026-12-19T15:15:00Z')
    const applied = await scenario.confirmMerchantSale('S8')
    assert.equal(applied.applied, true)
    view = ledger.familyView('F18', 'Q25', { at: '2026-12-19T15:15:00Z' })
    assert.equal(view.actualIncurredFen, 0)
    assert.equal(view.availableFen, 10000)
    assert.equal(view.refundableFen, 10000)
    assert.ok(view.adjustments.some(item => item.kind === 'refundConfirmed'))
  })
})

test('子腕带可限定可用门店，在线与离线都受约束', () => {
  const ledger = freshLedger()
  const account = { voyage: 'T1', familyId: 'F1' }
  ledger.delegateBand({
    voyage: 'T1', familyId: 'F1', band: 'KID', capFen: 10000,
    categories: ['souvenir'], sites: ['POS1'], at: '2026-12-19T10:00:00Z',
  })
  expectCode(() => ledger.authorizeOnline({
    ...account, band: 'KID', category: 'souvenir', site: 'POS2', sale: 'S1',
    amountFen: 1000, at: '2026-12-19T10:05:00Z',
  }), 'SITE_NOT_ALLOWED')
  const ok = ledger.authorizeOnline({
    ...account, band: 'KID', category: 'souvenir', site: 'POS1', sale: 'S2',
    amountFen: 1000, at: '2026-12-19T10:05:00Z',
  })
  assert.equal(ok.amountFen, 1000)
  ledger.issuePermit({
    ...account, ref: 'P1', band: 'KID', site: 'POS1', currency: 'VND',
    category: 'souvenir', maximumMinor: 35000, at: '2026-12-19T10:06:00Z',
    expires: '2026-12-19T13:00:00Z',
  })
  const permit = ledger.getPermit('P1')
  permit.site = 'POS2'
  const rejected = ledger.ingestBundle({
    ...account, site: 'POS2', seq: 1, sale: 'S3', ref: 'P1', kind: 'purchase',
    minor: 17500, currency: 'VND', ended: '2026-12-19T11:00:00Z',
    at: '2026-12-19T11:10:00Z',
  })
  assert.equal(rejected.status, 'rejected')
  assert.ok(ledger.corrections.some(item => item.code === 'WRONG_TERMINAL' ||
    item.code === 'SITE_NOT_ALLOWED'))
})

test('多笔共同出资时退款必须指明原渠道', () => {
  const ledger = freshLedger()
  ledger.contribute({
    voyage: 'T1', familyId: 'F1', amountFen: 50000, payment: 'ADV2',
    at: '2026-12-19T10:10:00Z', ref: 'DEP2',
  })
  const view = ledger.familyView('F1', 'T1', { at: '2026-12-19T10:11:00Z' })
  assert.equal(view.depositFen, 150000)
  assert.deepEqual(view.settlementChannel, ['ADV1', 'ADV2'])
  expectCode(() => ledger.payoutDeposit({
    voyage: 'T1', familyId: 'F1', amountFen: 1000,
    at: '2026-12-19T10:12:00Z',
  }), 'PAYMENT_CHANNEL_REQUIRED')
  expectCode(() => ledger.payoutDeposit({
    voyage: 'T1', familyId: 'F1', amountFen: 1000, payment: 'ADV3',
    at: '2026-12-19T10:12:00Z',
  }), 'WRONG_PAYMENT_CHANNEL')
  const payout = ledger.payoutDeposit({
    voyage: 'T1', familyId: 'F1', amountFen: 1000, payment: 'ADV2',
    at: '2026-12-19T10:12:00Z',
  })
  assert.equal(payout.payment, 'ADV2')
})

test('停用后另一终端不能复用该离线承诺', () => {
  const ledger = freshLedger()
  const account = { voyage: 'T1', familyId: 'F1' }
  ledger.issuePermit({
    ...account, ref: 'P1', band: 'B1', site: 'POS1', currency: 'VND',
    category: 'meal', maximumMinor: 175000, at: '2026-12-19T10:00:00Z',
    expires: '2026-12-19T13:00:00Z',
  })
  ledger.requestRevocation({ ...account, ref: 'P1', at: '2026-12-19T10:05:00Z' })
  // POS2 即使知道券号也不能用。
  const other = ledger.ingestBundle({
    ...account, site: 'POS2', seq: 1, sale: 'S9', ref: 'P1', kind: 'purchase',
    minor: 175000, currency: 'VND', ended: '2026-12-19T10:06:00Z',
    at: '2026-12-19T10:07:00Z',
  })
  assert.equal(other.status, 'rejected')
  // 停用针对整条腕带：同一腕带在别的终端也不能再签新券。
  expectCode(() => ledger.issuePermit({
    ...account, ref: 'P2', band: 'B1', site: 'POS2', currency: 'VND',
    category: 'meal', maximumMinor: 350000, at: '2026-12-19T10:08:00Z',
    expires: '2026-12-19T13:00:00Z',
  }), 'BAND_REVOKED')
  // 另一条未停用的腕带仍可正常使用。
  const otherBand = ledger.issuePermit({
    ...account, ref: 'P3', band: 'B2', site: 'POS2', currency: 'VND',
    category: 'meal', maximumMinor: 350000, at: '2026-12-19T10:08:00Z',
    expires: '2026-12-19T13:00:00Z',
  })
  assert.equal(otherBand.amountFen, 10000)
  const view = ledger.familyView('F1', 'T1', { at: '2026-12-19T10:08:00Z' })
  // 停用的 P1 仍占 5000，新腕带 P3 占 10000。
  assert.equal(view.heldFen, 15000)
})

test('未确认退款不抵扣已发生消费，也不列为实际入账', () => {
  const ledger = freshLedger()
  const account = { voyage: 'T1', familyId: 'F1' }
  ledger.issuePermit({
    ...account, ref: 'P1', band: 'B1', site: 'POS1', currency: 'VND',
    category: 'meal', maximumMinor: 175000, at: '2026-12-19T10:00:00Z',
    expires: '2026-12-19T13:00:00Z',
  })
  ledger.ingestBundle({
    ...account, site: 'POS1', seq: 20, sale: 'S8', ref: 'P1', kind: 'purchase',
    minor: 175000, currency: 'VND', ended: '2026-12-19T11:00:00Z',
    at: '2026-12-19T11:10:00Z',
  })
  ledger.ingestBundle({
    ...account, site: 'POS1', seq: 21, sale: 'S8', kind: 'refund',
    minor: 175000, currency: 'VND', ended: '2026-12-19T12:22:00Z',
    at: '2026-12-19T12:30:00Z',
  })
  const view = ledger.familyView('F1', 'T1', { at: '2026-12-19T12:31:00Z' })
  assert.equal(view.actualIncurredFen, 5000)
  const merchant = view.refundsDue.filter(item => item.kind === 'merchantRefund')
  assert.equal(merchant.length, 1)
  assert.equal(merchant[0].status, 'awaitingMerchantConfirmation')
  assert.equal(merchant[0].amountFen, 5000)
  assert.equal(view.pendingRefundFen, 5000)
  // 承诺已用满，没有额外占用；未确认退款前可退仍是押金减已发生消费。
  assert.equal(view.heldFen, 0)
  assert.equal(view.refundableFen, 95000)
})

test('退货终端与原销售商户不一致时拒绝入账并提示更正', () => {
  const ledger = freshLedger()
  const account = { voyage: 'T1', familyId: 'F1' }
  ledger.issuePermit({
    ...account, ref: 'P1', band: 'B1', site: 'POS1', currency: 'VND',
    category: 'meal', maximumMinor: 175000, at: '2026-12-19T10:00:00Z',
    expires: '2026-12-19T13:00:00Z',
  })
  ledger.ingestBundle({
    ...account, site: 'POS1', seq: 20, sale: 'S8', ref: 'P1', kind: 'purchase',
    minor: 175000, currency: 'VND', ended: '2026-12-19T11:00:00Z',
    at: '2026-12-19T11:10:00Z',
  })
  const refund = ledger.ingestBundle({
    ...account, site: 'POS2', seq: 1, sale: 'S8', kind: 'refund',
    minor: 175000, currency: 'VND', ended: '2026-12-19T12:22:00Z',
    at: '2026-12-19T12:30:00Z',
  })
  assert.equal(refund.status, 'pendingConfirmation')
  assert.equal(refund.refund.rejected, true)
  assert.ok(ledger.corrections.some(item => item.code === 'REFUND_SITE_MISMATCH'))
  const view = ledger.familyView('F1', 'T1', { at: '2026-12-19T12:31:00Z' })
  assert.equal(view.actualIncurredFen, 5000)
})

test('岸上费用按交易当时已公布汇率入账，回执跨航次不改价', () => {
  const ledger = new VoyageLedger()
  ledger.registerVoyage({
    id: 'T1', baseCurrency: 'CNY',
    fx: {
      VND: {
        rates: [
          { minorUnitsPerBase: 3500, rateRef: 'FX1' },
          { from: '2026-12-19T20:00:00Z', minorUnitsPerBase: 3800, rateRef: 'FX3' },
        ],
      },
    },
  })
  ledger.openFamily({
    voyage: 'T1', familyId: 'F1', guarantor: 'P1', depositFen: 100000,
    payment: 'ADV1', at: '2026-12-19T10:00:00Z',
    bands: [{ band: 'B1', capFen: 30000, categories: ['meal'] }],
  })
  const account = { voyage: 'T1', familyId: 'F1' }
  ledger.issuePermit({
    ...account, ref: 'P1', band: 'B1', site: 'POS1', currency: 'VND',
    category: 'meal', maximumMinor: 175000, at: '2026-12-19T10:00:00Z',
    expires: '2026-12-20T13:00:00Z',
  })
  // 交易发生在旧汇率生效期内，即使 21:00 之后才上传，仍按 FX1 计 5000 分。
  ledger.ingestBundle({
    ...account, site: 'POS1', seq: 20, sale: 'S8', ref: 'P1', kind: 'purchase',
    minor: 175000, currency: 'VND', ended: '2026-12-19T19:00:00Z',
    at: '2026-12-19T21:00:00Z',
  })
  const purchase = ledger.getAccount('F1', 'T1').purchases[0]
  assert.equal(purchase.amountFen, 5000)
  assert.equal(purchase.at, '2026-12-19T19:00:00Z')
  // 交易发生在 20:00 之后则使用 FX3。
  ledger.ingestBundle({
    ...account, site: 'POS1', seq: 21, sale: 'S9', ref: 'P1', kind: 'purchase',
    minor: 175000, currency: 'VND', ended: '2026-12-19T20:30:00Z',
    at: '2026-12-19T21:10:00Z',
  })
  assert.equal(ledger.getAccount('F1', 'T1').purchases[1].amountFen, 4606)
  assert.ok(ledger.corrections.some(item => item.code === 'FX_RATE_CHANGED'))
})

test('航次登记后不能静默改汇率', () => {
  const ledger = freshLedger()
  expectCode(() => ledger.registerVoyage({
    id: 'T1', baseCurrency: 'CNY',
    fx: { VND: { minorUnitsPerBase: 4000, rateRef: 'FX9' } },
  }), 'VOYAGE_EXISTS')
  // 相同汇率重复登记保持幂等。
  const again = ledger.registerVoyage(VOYAGE)
  assert.equal(again.id, 'T1')
})

test('开户是原子的：腕带不合法时不留下半开账户', () => {
  const ledger = new VoyageLedger()
  ledger.registerVoyage(VOYAGE)
  expectCode(() => ledger.openFamily({
    voyage: 'T1', familyId: 'F9', guarantor: 'P1', depositFen: 1000, payment: 'ADV1',
    at: '2026-12-19T10:00:00Z',
    bands: [
      { band: 'B1', capFen: 1000, categories: ['meal'] },
      { band: 'B1', capFen: 1000, categories: ['meal'] },
    ],
  }), 'BAND_EXISTS')
  expectCode(() => ledger.getAccount('F9', 'T1'), 'UNKNOWN_ACCOUNT')
})

test('父母在船上收紧腕带额度：不能压到已发生与未结承诺之下', () => {
  const ledger = freshLedger()
  const account = { voyage: 'T1', familyId: 'F1' }
  ledger.authorizeOnline({
    ...account, band: 'B1', category: 'meal', sale: 'S1',
    amountFen: 5000, at: '2026-12-19T10:05:00Z',
  })
  ledger.issuePermit({
    ...account, ref: 'P1', band: 'B1', site: 'POS1', currency: 'VND',
    category: 'meal', maximumMinor: 175000, at: '2026-12-19T10:06:00Z',
    expires: '2026-12-19T13:00:00Z',
  })
  // 已发生 5000 + 未结承诺 5000，上限不能低于 10000。
  expectCode(() => ledger.setBandCap({
    ...account, band: 'B1', capFen: 9999, at: '2026-12-19T10:07:00Z',
  }), 'CAP_BELOW_COMMITTED')
  const band = ledger.setBandCap({
    ...account, band: 'B1', capFen: 10000, at: '2026-12-19T10:07:00Z',
  })
  assert.equal(band.remainingFen, 0)
  expectCode(() => ledger.authorizeOnline({
    ...account, band: 'B1', category: 'meal', sale: 'S2',
    amountFen: 1, at: '2026-12-19T10:08:00Z',
  }), 'CAP_EXCEEDED')
  // 终端确认封存后释放占用，额度仍保持收紧。
  ledger.applySiteSync({
    ...account, site: 'POS1', seenRevocation: true, watermark: 0,
    at: '2026-12-19T13:01:00Z',
  })
  ledger.applySiteSync({
    ...account, site: 'POS1', seenRevocation: true, watermark: 0,
    sealedGrant: 'P1', at: '2026-12-19T13:02:00Z',
  })
  const view = ledger.familyView('F1', 'T1', { at: '2026-12-19T13:03:00Z' })
  assert.equal(view.bands.find(item => item.band === 'B1').capFen, 10000)
})

test('重复请求停用同一承诺保持幂等', () => {
  const ledger = freshLedger()
  const account = { voyage: 'T1', familyId: 'F1' }
  ledger.issuePermit({
    ...account, ref: 'P1', band: 'B2', site: 'POS1', currency: 'VND',
    category: 'meal', maximumMinor: 175000, at: '2026-12-19T10:00:00Z',
    expires: '2026-12-19T13:00:00Z',
  })
  ledger.requestRevocation({ ...account, ref: 'P1', at: '2026-12-19T10:05:00Z' })
  const again = ledger.requestRevocation({ ...account, ref: 'P1', at: '2026-12-19T10:06:00Z' })
  assert.equal(again.revocationRequestedAt, '2026-12-19T10:05:00.000Z')
  assert.equal(ledger.getAccount('F1', 'T1').journal
    .filter(entry => entry.kind === 'revocationRequested').length, 1)
})

test('关账后补款仍按原出资渠道归属并记独立调整', () => {
  const ledger = freshLedger()
  const account = { voyage: 'T1', familyId: 'F1' }
  ledger.issuePermit({
    ...account, ref: 'P1', band: 'B1', site: 'POS1', currency: 'VND',
    category: 'meal', maximumMinor: 175000, at: '2026-12-19T10:00:00Z',
    expires: '2026-12-19T13:00:00Z',
  })
  ledger.settleDeparture({
    ...account, at: '2026-12-19T12:18:00Z', payment: 'ADV1', ref: 'CLOSE-T1',
  })
  expectCode(() => ledger.receiveLaterFunds({
    ...account, familyId: 'F1', voyage: 'T1', amountFen: 5000, payment: 'OTHER',
    at: '2026-12-20T09:00:00Z',
  }), 'WRONG_PAYMENT_CHANNEL')
  const late = ledger.receiveLaterFunds({
    ...account, familyId: 'F1', voyage: 'T1', amountFen: 5000, payment: 'ADV1',
    at: '2026-12-20T09:00:00Z', ref: 'LATE1',
  })
  assert.equal(late.payment, 'ADV1')
  const view = ledger.familyView('F1', 'T1', { at: '2026-12-20T09:01:00Z' })
  assert.equal(view.closing.ref, 'CLOSE-T1')
  assert.equal(view.depositFen, 105000)
  assert.ok(view.adjustments.some(item => item.kind === 'adjustment' && item.amountFen === 5000))
  // 账户未关账时补款应走共同出资。
  const other = new VoyageLedger()
  other.registerVoyage(VOYAGE)
  other.openFamily({
    voyage: 'T1', familyId: 'F2', guarantor: 'P1', depositFen: 1000,
    payment: 'ADV1', at: '2026-12-19T10:00:00Z',
  })
  expectCode(() => other.receiveLaterFunds({
    voyage: 'T1', familyId: 'F2', amountFen: 1000, payment: 'ADV1',
    at: '2026-12-19T10:01:00Z',
  }), 'ACCOUNT_OPEN')
})
