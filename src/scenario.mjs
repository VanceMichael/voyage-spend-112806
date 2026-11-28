import { readFile } from 'node:fs/promises'
import { LedgerError, invariant } from './errors.mjs'
import { timestamp } from './money.mjs'

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    throw new LedgerError('INVALID_FIXTURE', '无法读取业务资料', { file: String(file), cause: error.message })
  }
}

/**
 * 把 voyage.json 与 terminal_bundles.json 装载为可执行的账务场景。
 * 业务判断全部交给 VoyageLedger；装载器只负责顺序和时间。
 *
 * 关键区分：
 *  - terminal_bundles.json 是终端侧实际发生过的流水；
 *  - deliveredBundles 才是按批次真正送达服务的流水。
 * 未送达的流水既不按消费入账，也不当作未用释放。
 */
export class Scenario {
  constructor({ ledger, voyage, bundles, partner, clock = new VirtualClock() }) {
    this.ledger = ledger
    this.voyage = voyage
    this.bundles = bundles
    this.partner = partner
    this.clock = clock
    this.account = { familyId: voyage.family.id, voyage: voyage.voyage }
    this.consumed = new Set()
  }

  static async load({ ledger, partner, voyageFile, bundlesFile }) {
    const [voyage, bundles] = await Promise.all([readJson(voyageFile), readJson(bundlesFile)])
    invariant(Array.isArray(bundles), 'INVALID_FIXTURE', 'terminal_bundles.json 必须是数组')
    return new Scenario({ ledger, voyage, bundles, partner })
  }

  /** 按 (site, seq, 出现序号) 定位同序号的多份原始流水。 */
  bundleOccurrences(site, seq) {
    return this.bundles.filter(item => item.site === site && item.seq === seq)
  }

  deliveryPlan() {
    const plan = []
    const used = new Set()
    const deliveries = [...(this.voyage.deliveredBundles ?? [])]
      .sort((a, b) => timestamp(a.receivedAt).getTime() - timestamp(b.receivedAt).getTime())
    for (const delivery of deliveries) {
      for (const seq of delivery.sequences) {
        const candidates = this.bundleOccurrences(delivery.site, seq)
        const bundle = candidates.find((_, index) =>
          !used.has(`${delivery.site}:${seq}:${index}`) &&
          !plan.some(item => item.key === this.keyFor(delivery.site, seq, index)))
        if (!bundle) {
          plan.push({
            kind: 'missingDeliveryBundle', at: delivery.receivedAt, delivery, seq,
            site: delivery.site,
          })
          continue
        }
        const index = candidates.indexOf(bundle)
        const key = this.keyFor(delivery.site, seq, index)
        used.add(key)
        plan.push({ kind: 'bundle', at: delivery.receivedAt, delivery, bundle, key })
      }
    }
    // 从未随批次到达的流水只报告待传，不进入账务。
    for (const [index, bundle] of this.bundles.entries()) {
      const key = `${bundle.site}:${bundle.seq}:${index}`
      if (used.has(key)) continue
      plan.push({ kind: 'undelivered', at: bundle.ended, bundle })
    }
    return plan
  }

  keyFor(site, seq, index) {
    return `${site}:${seq}:${index}`
  }

  earliestEventAt() {
    const times = [
      ...(this.voyage.permitEvents ?? []).map(event => event.at),
      ...(this.voyage.accountEvents ?? []).map(event => event.at),
      ...this.bundles.map(bundle => bundle.ended),
    ].filter(Boolean)
    times.sort()
    invariant(times.length > 0, 'INVALID_FIXTURE', '场景没有任何时间点')
    return times[0]
  }

  openVoyage({ at } = {}) {
    const { voyage } = this
    this.ledger.registerVoyage({
      id: voyage.voyage,
      baseCurrency: voyage.baseCurrency,
      fx: voyage.fx,
    })
    this.ledger.openFamily({
      voyage: voyage.voyage,
      familyId: voyage.family.id,
      guarantor: voyage.family.guarantor,
      depositFen: voyage.family.depositFen,
      payment: voyage.family.payment,
      bands: voyage.family.sub,
      at: at ?? this.earliestEventAt(),
      ref: `DEP-${voyage.voyage}-${voyage.family.id}`,
    })
  }

  /** 完整业务回放。 */
  async replay({ readPartner = false } = {}) {
    this.openVoyage()
    const events = []
    // 有签发事件的承诺按事件时点签发；只在范围里声明而没给事件的，按开户时点签发。
    const issued = new Set((this.voyage.permitEvents ?? [])
      .filter(event => event.kind === 'issued')
      .map(event => event.permit))
    for (const permit of this.voyage.permits ?? []) {
      if (issued.has(permit.ref)) continue
      events.push({
        at: permit.issuedAt ?? this.earliestEventAt(),
        order: 0,
        kind: 'permitEvent',
        event: { ref: `ISSUE-${permit.ref}`, kind: 'issued', permit: permit.ref },
      })
    }
    for (const event of this.voyage.permitEvents ?? []) {
      events.push({ at: event.at, order: 0, kind: 'permitEvent', event })
    }
    for (const item of this.deliveryPlan()) {
      // 账务按流水真正送达服务的顺序处理；终端发生时间只用于汇率、兑换窗和禁用时段。
      events.push({ at: item.at, order: item.kind === 'bundle' ? 1 : 2, ...item })
    }
    for (const event of this.voyage.accountEvents ?? []) {
      events.push({ at: event.at, order: 3, kind: 'accountEvent', event })
    }
    events.sort((a, b) => {
      const delta = timestamp(a.at).getTime() - timestamp(b.at).getTime()
      return delta !== 0 ? delta : a.order - b.order
    })

    const applied = []
    for (const item of events) {
      this.clock.set(item.at)
      if (item.kind === 'permitEvent') {
        applied.push(this.applyPermitEvent(item.event))
      } else if (item.kind === 'bundle') {
        applied.push({ kind: 'bundle', at: item.at, receivedAt: item.at, ...this.ledger.ingestBundle({
          ...this.account,
          site: item.bundle.site,
          seq: item.bundle.seq,
          sale: item.bundle.sale,
          ref: item.bundle.ref,
          kind: item.bundle.kind,
          minor: item.bundle.minor,
          currency: item.bundle.currency,
          ended: item.bundle.ended,
          at: item.at,
        }) })
      } else if (item.kind === 'missingDeliveryBundle') {
        this.ledger.correction(null, item.site, 'MISSING_BUNDLE',
          `批次 ${item.delivery.ref} 声称送达序号 ${item.seq}，但终端资料中没有该流水`, {
            at: item.at, seq: item.seq,
          })
        applied.push({ kind: 'missingDeliveryBundle', at: item.at, seq: item.seq })
      } else if (item.kind === 'undelivered') {
        applied.push({ kind: 'undelivered', at: item.at, bundle: item.bundle })
      } else if (item.kind === 'accountEvent') {
        applied.push(this.applyAccountEvent(item.event))
      }
    }
    if (readPartner) await this.syncPartner()
    return applied
  }

  applyPermitEvent(event) {
    const { ledger, account, voyage } = this
    if (event.kind === 'issued') {
      const permit = (voyage.permits ?? []).find(item => item.ref === event.permit)
      invariant(permit, 'INVALID_FIXTURE', `签发事件引用了未知离线承诺 ${event.permit}`)
      const record = ledger.issuePermit({
        ...account,
        ref: permit.ref,
        band: permit.band,
        site: permit.site,
        currency: permit.currency,
        category: permit.category,
        maximumMinor: permit.maximumMinor,
        expires: permit.expires,
        at: event.at,
      })
      return { kind: 'issued', ref: event.ref, permit: record.ref }
    }
    if (event.kind === 'requestedRevocation') {
      ledger.requestRevocation({ ...account, ref: event.permit, at: event.at })
      return { kind: 'requestedRevocation', ref: event.ref, permit: event.permit }
    }
    throw new LedgerError('INVALID_FIXTURE', `未知离线承诺事件 ${event.kind}`, { ref: event.ref })
  }

  applyAccountEvent(event) {
    const { ledger, account, voyage } = this
    if (event.kind === 'departingSettlement') {
      const result = ledger.settleDeparture({
        ...account,
        at: event.at,
        payment: event.payment,
        ref: event.ref,
      })
      return { kind: 'departingSettlement', at: event.at, ...result }
    }
    if (event.kind === 'depositOpened') {
      ledger.registerVoyage({
        id: event.voyage,
        baseCurrency: voyage.baseCurrency,
        fx: voyage.fx,
      })
      ledger.openFamily({
        voyage: event.voyage,
        familyId: event.family,
        guarantor: voyage.family.guarantor,
        depositFen: voyage.family.depositFen,
        payment: event.payment,
        bands: voyage.family.sub,
        at: event.at,
        ref: `DEP-${event.voyage}-${event.family}`,
      })
      return { kind: 'depositOpened', at: event.at, voyage: event.voyage, payment: event.payment }
    }
    throw new LedgerError('INVALID_FIXTURE', `未知账户事件 ${event.kind}`, { ref: event.ref })
  }

  async syncPartner(site) {
    if (!this.partner) return null
    const sites = site ? [site] : [...new Set([
      ...(this.voyage.deliveredBundles ?? []).map(delivery => delivery.site),
      ...(this.voyage.permits ?? []).map(permit => permit.site),
    ])]
    const results = []
    for (const name of sites) {
      const sync = await this.partner.syncSite(name)
      results.push(this.ledger.applySiteSync({
        ...this.account,
        site: name,
        seenRevocation: sync.seenRevocation,
        watermark: sync.watermark,
        sealedGrant: sync.sealedGrant,
        at: this.clock.now(),
      }))
    }
    return results
  }

  async confirmMerchantSale(sale) {
    if (!this.partner) throw new LedgerError('NO_PARTNER', '未配置对接方')
    const result = await this.partner.merchantSale(sale)
    if (result.refund === 'applied') {
      return this.ledger.recordRefundConfirmation({
        ...this.account,
        sale,
        refund: 'applied',
        currency: result.currency,
        minor: result.minor,
        at: this.clock.now(),
      })
    }
    return this.ledger.recordRefundConfirmation({
      ...this.account,
      sale,
      refund: 'unconfirmed',
      at: this.clock.now(),
    })
  }
}

export class VirtualClock {
  constructor() {
    this.current = null
  }
  set(value) {
    this.current = new Date(timestamp(value).getTime())
  }
  now() {
    return this.current ?? new Date()
  }
}
