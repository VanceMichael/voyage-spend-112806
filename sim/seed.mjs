import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { VoyageLedger } from '../src/ledger.mjs'
import { timestamp } from '../src/money.mjs'

const voyageFile = fileURLToPath(new URL('../fixtures/voyage.json', import.meta.url))

/**
 * 把 voyage.json 的开户、限额与签发范围装进一个新账本，不做业务回放。
 * HTTP 服务与演示都用这一份装载结果，避免两份口径。
 */
export async function seedVoyageLedger(file = voyageFile) {
  const voyage = JSON.parse(await readFile(file, 'utf8'))
  const ledger = new VoyageLedger()
  ledger.registerVoyage({
    id: voyage.voyage,
    baseCurrency: voyage.baseCurrency,
    fx: voyage.fx,
  })
  const openedAt = (voyage.permitEvents ?? [])
    .map(event => timestamp(event.at).getTime())
    .concat((voyage.accountEvents ?? []).map(event => timestamp(event.at).getTime()))
    .sort((a, b) => a - b)[0] ?? Date.now()
  ledger.openFamily({
    voyage: voyage.voyage,
    familyId: voyage.family.id,
    guarantor: voyage.family.guarantor,
    depositFen: voyage.family.depositFen,
    payment: voyage.family.payment,
    bands: voyage.family.sub,
    at: openedAt,
    ref: `DEP-${voyage.voyage}-${voyage.family.id}`,
  })
  for (const permit of voyage.permits ?? []) {
    ledger.issuePermit({
      voyage: voyage.voyage,
      familyId: voyage.family.id,
      ref: permit.ref,
      band: permit.band,
      site: permit.site,
      currency: permit.currency,
      category: permit.category,
      maximumMinor: permit.maximumMinor,
      expires: permit.expires,
      at: permit.issuedAt ?? openedAt,
    })
  }
  return { ledger, voyage, openedAt }
}
