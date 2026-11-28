import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { VoyageLedger } from '../src/ledger.mjs'
import { PartnerClient } from '../src/partner-client.mjs'
import { Scenario } from '../src/scenario.mjs'
import { createPartner, loadPartnerContract } from './partner.mjs'

const voyageFile = fileURLToPath(new URL('../fixtures/voyage.json', import.meta.url))
const bundlesFile = fileURLToPath(new URL('../fixtures/terminal_bundles.json', import.meta.url))

function print(title, value) {
  console.log('\n## ' + title)
  console.log(JSON.stringify(value, null, 2))
}

const partnerServer = createPartner(await loadPartnerContract())
partnerServer.listen(0, '127.0.0.1')
await once(partnerServer, 'listening')
const partner = new PartnerClient({ baseUrl: 'http://127.0.0.1:' + partnerServer.address().port })

try {
  const ledger = new VoyageLedger()
  const scenario = await Scenario.load({ ledger, partner, voyageFile, bundlesFile })
  await scenario.replay({ readPartner: false })

  scenario.clock.set('2026-12-19T15:12:30Z')
  const before = ledger.familyView('F18', 'Q25', { at: scenario.clock.now() })
  print('窗口已过、终端尚未确认：已发生 / 仍占住 / 可退', {
    actualIncurredFen: before.actualIncurredFen,
    heldFen: before.heldFen,
    refundableFen: before.refundableFen,
    paidOutFen: before.paidOutFen,
    unsettledPermits: before.unsettledPermits.map(permit => ({
      ref: permit.ref, state: permit.state, heldFen: permit.heldFen, resolution: permit.resolution,
    })),
    refundsDue: before.refundsDue,
  })

  const [firstSync] = await scenario.syncPartner('POS9')
  scenario.clock.set('2026-12-19T15:13:00Z')
  const [secondSync] = await scenario.syncPartner('POS9')
  print('两次终端同步', { firstSync, secondSync })

  scenario.clock.set('2026-12-19T15:14:00Z')
  const unconfirmed = await scenario.confirmMerchantSale('S8')
  print('商户先回报未确认退款', {
    applied: unconfirmed.applied,
    family: (({ actualIncurredFen, heldFen, availableFen, pendingRefundFen }) => ({
      actualIncurredFen, heldFen, availableFen, pendingRefundFen,
    }))(ledger.familyView('F18', 'Q25', { at: scenario.clock.now() })),
  })

  scenario.clock.set('2026-12-19T15:15:00Z')
  const confirmed = await scenario.confirmMerchantSale('S8')
  const after = ledger.familyView('F18', 'Q25', { at: scenario.clock.now() })
  print('商户确认退款后', {
    applied: confirmed.applied,
    actualIncurredFen: after.actualIncurredFen,
    heldFen: after.heldFen,
    refundableFen: after.refundableFen,
    adjustments: after.adjustments.map(item => ({
      kind: item.kind, amountFen: item.amountFen, note: item.note,
    })),
  })

  print('岸上商户可见范围（POS9）', {
    receivableFen: ledger.merchantView('POS9').receivableFen,
    items: ledger.merchantView('POS9').items.map(item => ({
      sale: item.sale, status: item.status, receivableFen: item.receivableFen,
      refunds: item.refunds.map(refund => refund.status),
    })),
    corrections: ledger.merchantView('POS9').corrections,
  })

  print('财务关账快照（Q25）', after.closing)
} finally {
  await new Promise(resolve => partnerServer.close(resolve))
}
