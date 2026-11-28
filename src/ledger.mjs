import { LedgerError, invariant } from './errors.mjs'
import {
  inWindow,
  iso,
  minorToFen,
  refundFenForPurchase,
  timestamp,
} from './money.mjs'

function accountKey(voyage, familyId) {
  return `${voyage}|${familyId}`
}

function normalizeGrants(value) {
  if (value == null) return []
  return Array.isArray(value) ? value : [value]
}

function sum(values) {
  return values.reduce((total, value) => total + value, 0)
}

function sameBundle(a, b) {
  return a.site === b.site && a.seq === b.seq && a.sale === b.sale &&
    a.kind === b.kind && a.minor === b.minor && a.currency === b.currency &&
    (a.category ?? null) === (b.category ?? null) &&
    a.ended === b.ended && (a.ref ?? null) === (b.ref ?? null)
}

/**
 * 家庭航次账。金额统一以人民币分入账；外币只保留原币信息和换算依据。
 *
 * 账务分三类：
 *  - 已发生：purchases - confirmed refunds
 *  - 被占用：未结离线承诺仍占住、尚未转为消费或释放的额度
 *  - 应退：已确认、当前可退的余额，以及尚待商户确认的退款项
 */
export class VoyageLedger {
  constructor() {
    this.voyages = new Map()
    this.accounts = new Map()
    this.permitsByRef = new Map()
    this.sites = new Map()
    this.corrections = []
    this.nextJournalSeq = 1
    this.nextCorrectionSeq = 1
  }

  /**
   * 登记航次与本位币汇率。`fx[currency]` 可以是一条固定汇率，
   * 也可以是带生效时间的 `rates` 数组；交易按当时生效的已公布汇率入账。
   */
  registerVoyage(voyage) {
    invariant(voyage && typeof voyage.id === 'string', 'INVALID_VOYAGE', '航次缺少编号')
    invariant(voyage.baseCurrency === 'CNY', 'UNSUPPORTED_BASE_CURRENCY', '本服务只接受人民币为本位币')
    const fx = {}
    for (const [currency, value] of Object.entries(voyage.fx ?? {})) {
      const entries = Array.isArray(value?.rates)
        ? value.rates.map(rate => ({
            from: rate.from == null ? null : iso(rate.from, `${currency} 汇率生效时间`),
            minorUnitsPerBase: rate.minorUnitsPerBase,
            rateRef: rate.rateRef ?? currency,
          }))
        : [{
            from: null,
            minorUnitsPerBase: value?.minorUnitsPerBase,
            rateRef: value?.rateRef ?? currency,
          }]
      invariant(entries.length > 0, 'INVALID_FX_RATE', `${currency} 的汇率无效`)
      let previous = null
      for (const entry of entries) {
        invariant(
          Number.isSafeInteger(entry.minorUnitsPerBase) && entry.minorUnitsPerBase > 0,
          'INVALID_FX_RATE',
          `${currency} 的汇率无效`,
        )
        invariant(
          previous === null || (entry.from !== null && timestamp(entry.from).getTime() >
            timestamp(previous.from ?? '1970-01-01T00:00:00Z').getTime()),
          'INVALID_FX_RATE',
          `${currency} 的汇率生效时间必须递增`,
        )
        if (entry.from === null && entries.length > 1) {
          invariant(entries.indexOf(entry) === 0, 'INVALID_FX_RATE', `${currency} 的默认汇率必须最早`)
        }
        previous = entry
      }
      fx[currency] = Object.freeze(entries.map(entry => Object.freeze(entry)))
    }
    const record = Object.freeze({ id: voyage.id, baseCurrency: 'CNY', fx: Object.freeze(fx) })
    const existing = this.voyages.get(voyage.id)
    if (existing) {
      const same = Object.keys(existing.fx).length === Object.keys(fx).length &&
        Object.entries(fx).every(([currency, rates]) => {
          const current = existing.fx[currency]
          return current?.length === rates.length && current.every((rate, index) =>
            rate.minorUnitsPerBase === rates[index].minorUnitsPerBase &&
            rate.from === rates[index].from)
        })
      invariant(same, 'VOYAGE_EXISTS', `航次 ${voyage.id} 已按另一组汇率登记，不能事后改价`)
      return existing
    }
    this.voyages.set(voyage.id, record)
    return record
  }

  /** 交易当时适用的已公布汇率；CNY 为本位币，按 1:1。 */
  rateAt(account, currency, at) {
    if (currency === 'CNY') return { minorUnitsPerBase: 1, rateRef: 'BASE' }
    const rates = account.fx[currency]
    invariant(rates, 'UNKNOWN_CURRENCY', `航次未公布 ${currency} 汇率`)
    const time = timestamp(at).getTime()
    let selected = null
    for (const rate of rates) {
      if (rate.from === null || timestamp(rate.from).getTime() <= time) {
        if (selected === null || rate.from !== null) selected = rate
      }
    }
    invariant(selected, 'NO_EFFECTIVE_FX_RATE', `${currency} 在交易时点没有适用汇率`, {
      currency, at: iso(at),
    })
    return selected
  }

  getVoyage(voyageId) {
    const voyage = this.voyages.get(voyageId)
    invariant(voyage, 'UNKNOWN_VOYAGE', `未登记航次 ${voyageId}`)
    return voyage
  }

  getAccount(familyId, voyageId) {
    const account = this.accounts.get(accountKey(voyageId, familyId))
    invariant(account, 'UNKNOWN_ACCOUNT', `找不到家庭 ${familyId} 在航次 ${voyageId} 的账户`)
    return account
  }

  getPermit(ref) {
    const permit = this.permitsByRef.get(ref)
    invariant(permit, 'UNKNOWN_PERMIT', `找不到离线承诺 ${ref}`)
    return permit
  }

  siteState(site) {
    let state = this.sites.get(site)
    if (!state) {
      state = {
        site,
        bundles: new Map(),
        baselineWatermark: null,
        watermark: null,
        seenRevocation: false,
        sealedGrants: new Set(),
        firstSyncedAt: null,
        firstWatermark: null,
        lastSyncedAt: null,
      }
      this.sites.set(site, state)
    }
    return state
  }

  journal(account, entry) {
    const record = {
      journalSeq: this.nextJournalSeq++,
      ...entry,
      at: iso(entry.at),
      postSettlement: account.status === 'closed',
    }
    account.journal.push(record)
    if (account.status === 'closed' && record.amountFen !== undefined &&
        ['offlinePurchase', 'refundConfirmed', 'permitSettled', 'depositRefund',
          'adjustment', 'onlinePurchase'].includes(record.kind)) {
      account.adjustments.push(record.journalSeq)
    }
    return record
  }

  correction(account, site, code, message, details = {}) {
    const record = {
      id: `C${this.nextCorrectionSeq++}`,
      code,
      message,
      site: site ?? null,
      familyId: account?.familyId ?? null,
      voyage: account?.voyage ?? null,
      at: iso(details.at ?? new Date()),
      requiresCorrection: true,
      ...details,
    }
    this.corrections.push(record)
    if (account) account.corrections.push(record.id)
    return record
  }

  openFamily({
    voyage: voyageId,
    familyId,
    guarantor,
    depositFen = 0,
    payment,
    bands = [],
    at = new Date(),
    ref = `OPEN-${voyageId}-${familyId}`,
  }) {
    invariant(typeof familyId === 'string' && familyId.length > 0, 'INVALID_FAMILY', '家庭编号无效')
    const key = accountKey(voyageId, familyId)
    invariant(!this.accounts.has(key), 'ACCOUNT_EXISTS', `家庭 ${familyId} 在航次 ${voyageId} 已有账户`)
    const voyage = this.getVoyage(voyageId)
    const openedAt = iso(at, '开户时间')
    const account = {
      voyage: voyageId,
      familyId,
      guarantor,
      fx: voyage.fx,
      status: 'open',
      openedAt,
      closedAt: null,
      closing: null,
      bands: new Map(),
      permits: new Map(),
      deposits: [],
      contributions: [],
      payouts: [],
      purchases: [],
      refunds: [],
      journal: [],
      adjustments: [],
      corrections: [],
      closingJournalSeq: null,
      sales: new Map(),
      refundsBySale: new Map(),
    }
    this.accounts.set(key, account)

    // 开户是原子的：任一条腕带或注资不合法时不能留下半开的账户。
    try {
      for (const band of bands) {
        this.delegateBand({
          familyId,
          voyage: voyageId,
          band: band.band,
          capFen: band.capFen,
          categories: band.categories,
          blockedWindows: band.blockedWindows ?? [],
          sites: band.sites ?? null,
          passenger: band.passenger,
          at: openedAt,
        })
      }
      if (depositFen > 0) {
        invariant(payment !== undefined && payment !== null && payment !== '',
          'PAYMENT_CHANNEL_REQUIRED', '开户注资必须指明出资渠道')
        this.contribute({
          familyId,
          voyage: voyageId,
          amountFen: depositFen,
          payment,
          at: openedAt,
          ref: ref ?? `DEP-${voyageId}-${familyId}`,
        })
      } else {
        this.journal(account, {
          kind: 'deposit',
          ref,
          at: openedAt,
          amountFen: 0,
          payment,
          note: '开户，尚未注资',
        })
      }
    } catch (error) {
      this.accounts.delete(key)
      throw error
    }
    return account
  }

  contribute({
    familyId,
    voyage,
    amountFen,
    payment,
    passenger,
    at = new Date(),
    ref,
    note = '共同出资',
  }) {
    const account = this.getAccount(familyId, voyage)
    invariant(account.status === 'open', 'ACCOUNT_CLOSED', '账户已关账，不能再注资')
    invariant(Number.isSafeInteger(amountFen) && amountFen > 0, 'INVALID_AMOUNT', '注资金额必须是正整数分')
    const record = {
      ref: ref ?? `DEP-${account.deposits.length + 1}`,
      amountFen,
      payment,
      passenger: passenger ?? account.guarantor,
      at: iso(at, '注资时间'),
    }
    account.deposits.push(record)
    account.contributions.push(record)
    this.journal(account, {
      kind: 'contribution',
      ref: record.ref,
      at: record.at,
      amountFen,
      payment,
      passenger: record.passenger,
      note,
    })
    return record
  }

  delegateBand({
    familyId,
    voyage,
    band,
    capFen,
    categories,
    blockedWindows = [],
    sites = null,
    passenger,
    at = new Date(),
  }) {
    const account = this.getAccount(familyId, voyage)
    invariant(account.status === 'open', 'ACCOUNT_CLOSED', '账户已关账，不能再委托腕带')
    invariant(typeof band === 'string' && band.length > 0, 'INVALID_BAND', '腕带编号无效')
    invariant(!account.bands.has(band), 'BAND_EXISTS', `腕带 ${band} 已存在`)
    invariant(Number.isSafeInteger(capFen) && capFen >= 0, 'INVALID_CAP', '腕带上限无效')
    invariant(Array.isArray(categories) && categories.length > 0, 'INVALID_CATEGORIES', '腕带销售类别无效')
    for (const window of blockedWindows) {
      invariant(!Number.isNaN(timestamp(window.from).getTime()) &&
        !Number.isNaN(timestamp(window.until).getTime()), 'INVALID_WINDOW', '禁用时段无效')
    }
    for (const category of categories) {
      invariant(typeof category === 'string' && category.length > 0, 'INVALID_CATEGORIES', '腕带销售类别无效')
    }
    if (sites != null) {
      invariant(Array.isArray(sites) && sites.length > 0, 'INVALID_SITES', '腕带可用门店无效')
      for (const site of sites) {
        invariant(typeof site === 'string' && site.length > 0, 'INVALID_SITES', '腕带可用门店无效')
      }
    }
    const state = {
      band,
      capFen,
      categories: new Set(categories),
      blockedWindows,
      sites: sites == null ? null : new Set(sites),
      passenger: passenger ?? account.guarantor,
      purchasedFen: 0,
      refundedFen: 0,
      revokedAt: null,
      revokedRef: null,
    }
    account.bands.set(band, state)
    this.journal(account, {
      kind: 'bandDelegated',
      ref: `BAND-${band}`,
      at,
      amountFen: 0,
      band,
      capFen,
      categories: [...state.categories],
    })
    return state
  }

  bandHoldFen(account, band) {
    let held = 0
    for (const permit of account.permits.values()) {
      if (permit.band === band) held += this.permitHoldFen(permit)
    }
    return held
  }

  permitHoldFen(permit) {
    if (permit.state === 'settled') return 0
    return Math.max(permit.amountFen - permit.usedFen, 0)
  }

  availableFen(account) {
    const deposits = sum(account.deposits.map(item => item.amountFen))
    const purchases = sum(account.purchases.map(item => item.amountFen))
    const refunds = sum(account.refunds.filter(item => item.applied).map(item => item.appliedFen))
    const payouts = sum(account.payouts.map(item => item.amountFen))
    const held = sum([...account.permits.values()].map(permit => this.permitHoldFen(permit)))
    return deposits + refunds - purchases - payouts - held
  }

  pendingRefundFen(account) {
    return sum(account.refunds.filter(item => !item.applied && !item.rejected).map(item => item.expectedFen))
  }

  bandSnapshot(account, band) {
    const state = account.bands.get(band)
    invariant(state, 'UNKNOWN_BAND', `找不到腕带 ${band}`)
    const held = this.bandHoldFen(account, band)
    const spent = state.purchasedFen - state.refundedFen
    return {
      band,
      passenger: state.passenger,
      capFen: state.capFen,
      categories: [...state.categories],
      sites: state.sites ? [...state.sites] : null,
      blockedWindows: state.blockedWindows,
      revokedAt: state.revokedAt,
      purchasedFen: state.purchasedFen,
      refundedFen: state.refundedFen,
      spentFen: spent,
      heldFen: held,
      remainingFen: state.capFen - spent - held,
    }
  }

  assertBandUsable(account, band, category, at, site) {
    const state = account.bands.get(band)
    invariant(state, 'UNKNOWN_BAND', `找不到腕带 ${band}`)
    if (state.revokedAt !== null) {
      throw new LedgerError('BAND_REVOKED', `子腕带 ${band} 已被停用`, { band })
    }
    invariant(state.categories.has(category), 'CATEGORY_NOT_ALLOWED', `腕带 ${band} 不允许类别 ${category}`)
    if (site != null && state.sites) {
      invariant(state.sites.has(site), 'SITE_NOT_ALLOWED', `腕带 ${band} 不能在门店 ${site} 使用`, {
        band, site, allowedSites: [...state.sites],
      })
    }
    for (const window of state.blockedWindows) {
      if (inWindow(at, window)) {
        throw new LedgerError('BLOCKED_WINDOW', `腕带 ${band} 在该时段不可使用`, {
          band,
          from: window.from,
          until: window.until,
        })
      }
    }
    return state
  }

  assertBandCapacity(account, state) {
    const used = state.purchasedFen - state.refundedFen + this.bandHoldFen(account, state.band)
    invariant(
      used <= state.capFen,
      'CAP_EXCEEDED',
      `腕带 ${state.band} 已超出个人上限`,
      { capFen: state.capFen, usedFen: used },
    )
  }

  /** 船上在线消费。停用后立即拒绝，额度与未结离线承诺合并校验。 */
  authorizeOnline({
    familyId,
    voyage,
    band,
    category,
    site,
    sale,
    amountFen,
    currency = 'CNY',
    minor,
    at = new Date(),
  }) {
    const account = this.getAccount(familyId, voyage)
    invariant(account.status === 'open', 'ACCOUNT_CLOSED', '账户已关账，不能新购')
    const state = this.assertBandUsable(account, band, category, at, site)
    const fen = this.amountFen(account, { amountFen, currency, minor, at })
    if (amountFen !== undefined && minor !== undefined) {
      invariant(
        this.amountFen(account, { currency, minor, at }) === amountFen,
        'AMOUNT_MISMATCH',
        '人民币金额与原币换算结果不一致',
      )
    }
    invariant(fen > 0, 'INVALID_AMOUNT', '消费金额必须大于零')
    const bandRemaining = state.capFen - (state.purchasedFen - state.refundedFen) -
      this.bandHoldFen(account, band)
    invariant(fen <= bandRemaining, 'CAP_EXCEEDED', `腕带 ${band} 可用额度不足`, {
      band, remainingFen: bandRemaining,
    })
    const available = this.availableFen(account)
    invariant(fen <= available, 'FAMILY_LIMIT_EXCEEDED', '家庭可用额度不足', {
      availableFen: available, requestedFen: fen,
    })
    const record = {
      sale: sale ?? `ON-${account.purchases.length + 1}`,
      site,
      band,
      category,
      amountFen: fen,
      currency,
      minor: minor ?? null,
      at: iso(at),
      source: 'online',
      kind: 'purchase',
    }
    invariant(!account.sales.has(record.sale), 'SALE_EXISTS', `销售号 ${record.sale} 已存在`)
    account.sales.set(record.sale, record)
    account.purchases.push(record)
    state.purchasedFen += fen
    this.journal(account, {
      kind: 'onlinePurchase',
      ref: record.sale,
      at: record.at,
      amountFen: fen,
      band,
      category,
      site,
    })
    return record
  }

  amountFen(account, { amountFen, currency = 'CNY', minor, at = new Date() }) {
    if (amountFen !== undefined) {
      invariant(Number.isSafeInteger(amountFen) && amountFen >= 0, 'INVALID_AMOUNT', '金额必须是整数分')
      return amountFen
    }
    invariant(Number.isSafeInteger(minor) && minor >= 0, 'INVALID_AMOUNT', '外币金额必须是最小单位整数')
    const rate = this.rateAt(account, currency, at)
    return minorToFen(minor, rate.minorUnitsPerBase)
  }

  issuePermit({
    familyId,
    voyage,
    ref,
    band,
    site,
    currency,
    category,
    maximumMinor,
    expires,
    at = new Date(),
    rateRef,
  }) {
    const account = this.getAccount(familyId, voyage)
    invariant(account.status === 'open', 'ACCOUNT_CLOSED', '账户已关账，不能签发离线承诺')
    invariant(typeof ref === 'string' && ref.length > 0, 'INVALID_PERMIT', '离线承诺编号无效')
    invariant(!this.permitsByRef.has(ref), 'PERMIT_EXISTS', `离线承诺 ${ref} 已存在`)
    const state = this.assertBandUsable(account, band, category, at, site)
    const expiresAt = iso(expires, '兑换截止时间')
    invariant(timestamp(expiresAt).getTime() > timestamp(at).getTime(), 'INVALID_PERMIT', '兑换窗必须晚于签发时间')
    invariant(Number.isSafeInteger(maximumMinor) && maximumMinor > 0, 'INVALID_AMOUNT', '离线承诺上限无效')
    const rate = this.rateAt(account, currency, at)
    const amountFen = minorToFen(maximumMinor, rate.minorUnitsPerBase)
    const bandRemaining = state.capFen - (state.purchasedFen - state.refundedFen) -
      this.bandHoldFen(account, band)
    invariant(amountFen <= bandRemaining, 'CAP_EXCEEDED', `腕带 ${band} 可用额度不足`, {
      band, remainingFen: bandRemaining, requestedFen: amountFen,
    })
    const available = this.availableFen(account)
    invariant(amountFen <= available, 'FAMILY_LIMIT_EXCEEDED', '家庭可用额度不足', {
      availableFen: available, requestedFen: amountFen,
    })
    const permit = {
      ref,
      familyId,
      voyage,
      band,
      site,
      currency,
      category,
      maximumMinor,
      amountFen,
      rateRef: rateRef ?? rate.rateRef,
      minorUnitsPerBase: rate.minorUnitsPerBase,
      issuedAt: iso(at),
      expires: expiresAt,
      state: 'issued',
      revocationRequestedAt: null,
      usedFen: 0,
      usedMinor: 0,
      usages: [],
      settledAt: null,
      sealSource: null,
      terminal: {
        seenRevocation: false,
        watermark: null,
        sealedGrants: [],
        syncedAt: null,
      },
    }
    account.permits.set(ref, permit)
    this.permitsByRef.set(ref, permit)
    this.journal(account, {
      kind: 'permitIssued',
      ref,
      at,
      amountFen,
      band,
      category,
      site,
      currency,
      maximumMinor,
      expires: expiresAt,
      rateRef: permit.rateRef,
      note: '离线承诺占用家庭额度',
    })
    return permit
  }

  /** 停用整条子腕带：在线立即拒绝新购，已签发离线承诺继续占住到终端确认。 */
  revokeBand({ familyId, voyage, band, at = new Date(), ref }) {
    const account = this.getAccount(familyId, voyage)
    const state = account.bands.get(band)
    invariant(state, 'UNKNOWN_BAND', `找不到腕带 ${band}`)
    if (state.revokedAt === null) {
      state.revokedAt = iso(at)
      state.revokedRef = ref ?? null
      const revokedAt = iso(at)
      for (const permit of account.permits.values()) {
        if (permit.band !== band || permit.state === 'settled') continue
        permit.revocationRequestedAt = permit.revocationRequestedAt ?? revokedAt
        if (permit.state === 'issued') permit.state = 'revocationRequested'
      }
      this.journal(account, {
        kind: 'revocationRequested',
        ref: ref ?? `BAND-${band}`,
        at,
        amountFen: this.bandHoldFen(account, band),
        band,
        note: '子腕带已停用；已签发离线承诺继续占住到终端确认',
      })
    }
    return this.bandSnapshot(account, band)
  }

  /**
   * 父母在船上收紧子腕带额度。已发生消费与未结离线承诺之和不能被压到上限之上，
   * 否则必须等终端确认或退款后才能继续下调。
   */
  setBandCap({ familyId, voyage, band, capFen, at = new Date(), ref }) {
    const account = this.getAccount(familyId, voyage)
    invariant(account.status === 'open', 'ACCOUNT_CLOSED', '账户已关账，不能调整腕带额度')
    const state = account.bands.get(band)
    invariant(state, 'UNKNOWN_BAND', `找不到腕带 ${band}`)
    invariant(Number.isSafeInteger(capFen) && capFen >= 0, 'INVALID_CAP', '腕带上限无效')
    const committed = state.purchasedFen - state.refundedFen + this.bandHoldFen(account, band)
    invariant(
      capFen >= committed,
      'CAP_BELOW_COMMITTED',
      `腕带 ${band} 的已发生与未结离线承诺合计 ${committed} 分，不能把上限调到 ${capFen} 分`,
      { band, capFen, committedFen: committed },
    )
    const previous = state.capFen
    state.capFen = capFen
    this.journal(account, {
      kind: 'bandCapChanged',
      ref: ref ?? `CAP-${band}`,
      at,
      amountFen: 0,
      band,
      previousCapFen: previous,
      capFen,
      committedFen: committed,
      note: '收紧子腕带额度；岸上终端未同步前，已签发承诺仍占住',
    })
    return this.bandSnapshot(account, band)
  }

  requestRevocation({ familyId, voyage, ref, at = new Date() }) {
    const account = this.getAccount(familyId, voyage)
    const permit = this.getPermit(ref)
    invariant(permit.familyId === familyId && permit.voyage === voyage, 'WRONG_ACCOUNT', '离线承诺不属于该家庭')
    if (permit.state === 'settled') {
      throw new LedgerError('INVALID_PERMIT_STATE', `离线承诺 ${ref} 已结清，不能停用`)
    }
    if (permit.revocationRequestedAt !== null) return permit
    permit.state = 'revocationRequested'
    permit.revocationRequestedAt = iso(at)
    const band = account.bands.get(permit.band)
    if (band) {
      band.revokedAt = band.revokedAt ?? iso(at)
      band.revokedRef = band.revokedRef ?? ref
    }
    this.journal(account, {
      kind: 'revocationRequested',
      ref,
      at,
      amountFen: this.permitHoldFen(permit),
      band: permit.band,
      site: permit.site,
      note: '在线立即拒绝新购；终端确认前离线承诺继续占住额度',
    })
    return permit
  }

  refreshPermits(account, at = new Date()) {
    const now = timestamp(at).getTime()
    for (const permit of account.permits.values()) {
      if (permit.state === 'settled') continue
      if (permit.state !== 'unsettled' && now >= timestamp(permit.expires).getTime()) {
        permit.state = 'unsettled'
        this.journal(account, {
          kind: 'permitUnsettled',
          ref: permit.ref,
          at: permit.expires,
          amountFen: this.permitHoldFen(permit),
          band: permit.band,
          site: permit.site,
          status: 'unsettled',
          note: '兑换窗已过但终端同步不足，继续占住，不按消费或未用处理',
        })
      }
    }
  }

  /**
   * 终端同步只更新确认水位，不替代缺失流水。
   * 可按家庭同步，也可作为站点级同步覆盖该站所有未结承诺。
   */
  applySiteSync({
    familyId,
    voyage,
    site,
    seenRevocation,
    watermark,
    sealedGrant,
    baselineWatermark,
    at = new Date(),
  }) {
    const scoped = familyId !== undefined && voyage !== undefined
    const account = scoped ? this.getAccount(familyId, voyage) : null
    const state = this.siteState(site)
    const previousWatermark = state.watermark
    if (state.firstSyncedAt === null) {
      state.firstSyncedAt = iso(at)
      state.firstWatermark = Number.isSafeInteger(watermark) ? watermark : null
    }
    state.watermark = Number.isSafeInteger(watermark) ? watermark : state.watermark
    state.seenRevocation = Boolean(seenRevocation)
    for (const grant of normalizeGrants(sealedGrant)) state.sealedGrants.add(grant)
    state.lastSyncedAt = iso(at)
    if (state.baselineWatermark === null) {
      state.baselineWatermark = Number.isSafeInteger(baselineWatermark)
        ? baselineWatermark
        : (state.watermark ?? 0)
    }

    if (account) {
      this.journal(account, {
        kind: 'terminalSync',
        ref: `SYNC-${site}-${state.lastSyncedAt}`,
        at,
        amountFen: 0,
        site,
        seenRevocation: state.seenRevocation,
        watermark: state.watermark,
        previousWatermark,
        sealedGrant: normalizeGrants(sealedGrant),
        note: '水位是已封存的独立确认，不替代缺失流水',
      })
    }

    const accounts = account ? [account] : [...this.accounts.values()]
    const missing = this.missingSequences(site)
    for (const current of accounts) {
      for (const permit of current.permits.values()) {
        if (permit.site !== site) continue
        if (permit.state === 'settled') continue
        permit.terminal = {
          seenRevocation: state.seenRevocation,
          watermark: state.watermark,
          sealedGrants: [...state.sealedGrants],
          syncedAt: state.lastSyncedAt,
        }
        const sealed = state.sealedGrants.has(permit.ref)
        const expired = timestamp(at).getTime() >= timestamp(permit.expires).getTime()
        const revocationAcknowledged = permit.revocationRequestedAt === null || state.seenRevocation
        // 释放需要同时具备：终端已确认停用、明确封存该券、水位覆盖范围内流水不缺。
        if (sealed && expired && missing.length === 0 && revocationAcknowledged) {
          this.settlePermit(current, permit, at, 'terminalSeal')
        } else if (expired && permit.state !== 'unsettled') {
          permit.state = 'unsettled'
          let note = '终端尚未封存该券，继续占住'
          if (missing.length > 0) {
            note = `水位 ${state.watermark} 仍缺流水 ${missing.join(',')}，不能确认旧券`
          } else if (!revocationAcknowledged) {
            note = '终端尚未确认停用，离线承诺继续占住'
          } else if (!sealed) {
            note = '终端已确认停用但尚未封存该券，继续占住'
          }
          this.journal(current, {
            kind: 'permitUnsettled',
            ref: permit.ref,
            at,
            amountFen: this.permitHoldFen(permit),
            band: permit.band,
            site: permit.site,
            status: 'unsettled',
            note,
          })
        }
      }
    }
    return this.siteSnapshot(site)
  }

  missingSequences(site) {
    const state = this.siteState(site)
    if (state.watermark === null) return []
    const start = (state.baselineWatermark ?? 0) + 1
    const missing = []
    for (let seq = start; seq <= state.watermark; seq += 1) {
      if (!state.bundles.has(seq)) missing.push(seq)
    }
    return missing
  }

  siteSnapshot(site) {
    const state = this.siteState(site)
    return {
      site,
      seenRevocation: state.seenRevocation,
      watermark: state.watermark,
      baselineWatermark: state.baselineWatermark,
      firstWatermark: state.firstWatermark,
      firstSyncedAt: state.firstSyncedAt,
      sealedGrants: [...state.sealedGrants],
      missingSequences: this.missingSequences(site),
      deliveredSequences: [...state.bundles.keys()].sort((a, b) => a - b),
      lastSyncedAt: state.lastSyncedAt,
    }
  }

  settlePermit(account, permit, at, source) {
    if (permit.state === 'settled') return
    const released = this.permitHoldFen(permit)
    permit.state = 'settled'
    permit.settledAt = iso(at)
    permit.sealSource = source
    this.journal(account, {
      kind: 'permitSettled',
      ref: permit.ref,
      at,
      amountFen: released,
      band: permit.band,
      site: permit.site,
      status: 'released',
      source,
      note: '终端已封存且流水无缺口，释放剩余占用',
    })
  }

  /** 岸上终端流水。按站点序号幂等；重复序号不再入账。 */
  ingestBundle({
    familyId,
    voyage,
    site,
    seq,
    sale,
    ref,
    kind,
    minor,
    currency,
    category,
    ended,
    at = new Date(),
  }) {
    const account = this.getAccount(familyId, voyage)
    invariant(Number.isSafeInteger(seq) && seq > 0, 'INVALID_SEQUENCE', '终端序号无效')
    invariant(['purchase', 'refund'].includes(kind), 'INVALID_BUNDLE', '未知流水类型')
    invariant(Number.isSafeInteger(minor) && minor > 0, 'INVALID_AMOUNT', '流水金额无效')
    const state = this.siteState(site)
    const incoming = { site, seq, sale, ref: ref ?? null, kind, minor, currency, category, ended }
    const existing = state.bundles.get(seq)
    if (existing) {
      if (sameBundle(existing.bundle, incoming)) {
        this.journal(account, {
          kind: 'terminalSync',
          ref: `${site}:${seq}`,
          at,
          amountFen: 0,
          site,
          status: 'duplicateIgnored',
          note: '重复上传的同一序号流水已忽略',
        })
        return { status: 'duplicate', record: existing }
      }
      this.correction(account, site, 'SEQUENCE_CONFLICT', `终端 ${site} 序号 ${seq} 内容与已收流水冲突`, {
        at,
        seq,
        existing: existing.bundle,
        incoming,
      })
      return { status: 'conflict', record: existing }
    }

    const record = { bundle: incoming, account, purchase: null, refund: null, status: 'received' }
    state.bundles.set(seq, record)

    if (kind === 'purchase') {
      return this.ingestOfflinePurchase(account, record, at)
    }
    return this.ingestOfflineRefund(account, record, at)
  }

  ingestOfflinePurchase(account, record, at) {
    const bundle = record.bundle
    const permit = this.findPermitForBundle(account, bundle)
    if (!permit) {
      this.correction(account, bundle.site, 'UNKNOWN_PERMIT', '流水引用的离线承诺不存在', {
        at, seq: bundle.seq, ref: bundle.ref, sale: bundle.sale,
      })
      record.status = 'rejected'
      return { status: 'rejected', record }
    }
    const validation = this.validateOfflineUse(permit, bundle)
    if (!validation.ok) {
      this.correction(account, bundle.site, validation.code, validation.message, {
        at, seq: bundle.seq, ref: permit.ref, sale: bundle.sale,
      })
      record.status = 'rejected'
      return { status: 'rejected', record }
    }
    if (account.sales.has(bundle.sale)) {
      const previous = account.sales.get(bundle.sale)
      const sameSale = previous.kind === 'purchase' &&
        previous.amountFen === minorToFen(bundle.minor, permit.minorUnitsPerBase) &&
        previous.currency === bundle.currency && previous.site === bundle.site
      if (sameSale) {
        // 同一销售号重放，不是新的消费。
        this.journal(account, {
          kind: 'terminalSync', ref: `${bundle.site}:${bundle.seq}`, at,
          amountFen: 0, site: bundle.site, status: 'duplicateIgnored',
          note: '销售号已入账，忽略重复流水',
        })
        record.status = 'duplicate'
        return { status: 'duplicate', record }
      }
      this.correction(account, bundle.site, 'SALE_CONFLICT',
        `销售号 ${bundle.sale} 已存在且金额或站点不同，需人工核对`, {
          at, seq: bundle.seq, sale: bundle.sale, existing: previous,
        })
      record.status = 'conflict'
      return { status: 'conflict', record }
    }
    const rate = this.rateAt(account, bundle.currency, bundle.ended)
    const fen = minorToFen(bundle.minor, rate.minorUnitsPerBase)
    const rateChanged = rate.minorUnitsPerBase !== permit.minorUnitsPerBase
    const usedBefore = permit.usedFen
    // 家庭关账后才到达的真实消费，必须作为独立调整保留下来。
    const lateAfterSettlement = account.status === 'closed'
    const permitAlreadySealed = permit.state === 'settled'
    const exceedsPermit = usedBefore + fen > permit.amountFen
    const purchase = {
      sale: bundle.sale,
      site: bundle.site,
      band: permit.band,
      category: bundle.category ?? permit.category,
      amountFen: fen,
      currency: bundle.currency,
      minor: bundle.minor,
      at: bundle.ended,
      receivedAt: iso(at),
      source: 'offline',
      kind: 'purchase',
      permitRef: permit.ref,
      seq: bundle.seq,
      lateAfterSettlement,
    }
    account.sales.set(bundle.sale, purchase)
    account.purchases.push(purchase)
    record.purchase = purchase
    record.status = 'posted'
    const band = account.bands.get(permit.band)
    band.purchasedFen += fen
    permit.usedFen += fen
    permit.usedMinor += bundle.minor
    permit.usages.push({ sale: bundle.sale, seq: bundle.seq, minor: bundle.minor, amountFen: fen })

    this.journal(account, {
      kind: 'offlinePurchase',
      ref: `${bundle.site}:${bundle.seq}`,
      sale: bundle.sale,
      at: bundle.ended,
      receivedAt: iso(at),
      amountFen: fen,
      band: permit.band,
      category: permit.category,
      site: bundle.site,
      permit: permit.ref,
      currency: bundle.currency,
      minor: bundle.minor,
      rateRef: rate.rateRef,
      ratedAt: bundle.ended,
      lateAfterSettlement,
      permitAlreadySealed,
      note: lateAfterSettlement
        ? '关账后补到的真实消费，作为独立调整入账'
        : '离线承诺转为已发生消费',
    })
    if (lateAfterSettlement) {
      this.correction(account, bundle.site, 'LATE_AFTER_SETTLEMENT',
        '家庭关账后才收到该笔真实消费，已作为独立调整入账', {
          at, seq: bundle.seq, sale: bundle.sale,
        })
    }
    if (permitAlreadySealed) {
      this.correction(account, bundle.site, 'LATE_AFTER_SEAL',
        '终端已封存该承诺后才收到这笔消费，需核对终端流水', {
          at, seq: bundle.seq, sale: bundle.sale,
        })
    }
    if (rateChanged) {
      this.correction(account, bundle.site, 'FX_RATE_CHANGED',
        '消费按交易当时汇率入账，与签发时预留折算不同', {
          at, seq: bundle.seq, sale: bundle.sale,
          permitRateRef: permit.rateRef,
          transactionRateRef: rate.rateRef,
        })
    }
    if (exceedsPermit) {
      this.correction(account, bundle.site, 'PERMIT_EXCEEDED', '离线消费超过承诺金额，超出部分作为待核对实收', {
        at, seq: bundle.seq, sale: bundle.sale, permit: permit.ref,
      })
    }
    const bandUsed = band.purchasedFen - band.refundedFen + this.bandHoldFen(account, band)
    if (bandUsed > band.capFen) {
      this.correction(account, bundle.site, 'CAP_EXCEEDED',
        '流水到账后子腕带累计超出个人上限，超出的真实消费保留待核对', {
          at, seq: bundle.seq, sale: bundle.sale, band: permit.band,
          capFen: band.capFen, usedFen: bandUsed,
        })
    }
    const refund = account.refundsBySale.get(bundle.sale)?.[0]
    if (refund && !refund.applied && !refund.rejected) {
      refund.purchase = purchase
      // 退货流水可能先于原销售到达；原销售到齐后再按原交易换算应退分值。
      if (purchase.site !== refund.site) {
        refund.rejected = true
        refund.note = '退货终端不是原销售商户，待财务核对'
        this.correction(account, refund.site, 'REFUND_SITE_MISMATCH',
          '退货流水的终端与原销售商户不同', {
            at, seq: refund.seq, sale: refund.sale,
            expectedSite: purchase.site, actualSite: refund.site,
          })
      } else if (refund.minor > purchase.minor) {
        refund.rejected = true
        refund.note = '退货金额超过原销售，待财务核对'
        this.correction(account, refund.site, 'REFUND_EXCEEDS_PURCHASE',
          '退货金额超过原销售，未计入实际入账', {
            at, seq: refund.seq, sale: refund.sale, minor: refund.minor,
            purchaseMinor: purchase.minor,
          })
      } else if (!refund.confirmed) {
        refund.expectedFen = refundFenForPurchase(purchase, refund.minor)
        this.journal(account, {
          kind: 'refundPending',
          ref: `PENDING-${refund.sale}`,
          sale: refund.sale,
          at,
          amountFen: refund.expectedFen,
          site: refund.site,
          status: 'awaitingMerchantConfirmation',
          note: '原销售已到，退货仍待商户按原币确认',
        })
      }
      this.tryApplyRefund(account, refund, at)
    }
    return { status: 'posted', record, purchase }
  }

  findPermitForBundle(account, bundle) {
    if (bundle.ref) {
      const permit = account.permits.get(bundle.ref)
      return permit ?? null
    }
    // 没有券号时只能按站点 + 类别 + 币种 + 时间窗推断，存在歧义则拒绝。
    const candidates = [...account.permits.values()].filter(permit =>
      permit.site === bundle.site && permit.currency === bundle.currency &&
      permit.issuedAt <= bundle.ended && permit.expires > bundle.ended)
    return candidates.length === 1 ? candidates[0] : null
  }

  validateOfflineUse(permit, bundle) {
    if (permit.site !== bundle.site) {
      return { ok: false, code: 'WRONG_TERMINAL', message: '离线券只能在其签发终端使用' }
    }
    if (permit.currency !== bundle.currency) {
      return { ok: false, code: 'WRONG_CURRENCY', message: '离线券币种与原币不符' }
    }
    // 终端流水可能不带货类；带时必须是承诺核定的货类。
    if (bundle.category !== undefined && bundle.category !== permit.category) {
      return { ok: false, code: 'WRONG_CATEGORY', message: '离线券货类不符' }
    }
    const ended = timestamp(bundle.ended).getTime()
    if (ended < timestamp(permit.issuedAt).getTime()) {
      return { ok: false, code: 'BEFORE_ISSUE', message: '消费早于离线券签发时间' }
    }
    if (ended >= timestamp(permit.expires).getTime()) {
      return { ok: false, code: 'AFTER_EXPIRY', message: '消费已过兑换窗' }
    }
    const band = this.getAccount(permit.familyId, permit.voyage).bands.get(permit.band)
    if (band) {
      if (band.sites && !band.sites.has(bundle.site)) {
        return { ok: false, code: 'SITE_NOT_ALLOWED', message: '离线券门店不在子腕带可用范围' }
      }
      for (const window of band.blockedWindows) {
        if (inWindow(bundle.ended, window)) {
          return { ok: false, code: 'BLOCKED_WINDOW', message: '消费落在子腕带禁用时段' }
        }
      }
    }
    if (permit.state === 'settled' && permit.terminal.sealedGrants?.includes(permit.ref)) {
      // 封存后补来的真实消费仍入账，但要求财务核对，不静默丢弃。
      return { ok: true }
    }
    return { ok: true }
  }

  ingestOfflineRefund(account, record, at) {
    const bundle = record.bundle
    const purchase = account.sales.get(bundle.sale)
    const refund = {
      sale: bundle.sale,
      site: bundle.site,
      currency: bundle.currency,
      minor: bundle.minor,
      expectedFen: null,
      appliedFen: 0,
      ended: bundle.ended,
      receivedAt: iso(at),
      seq: bundle.seq,
      purchase: purchase?.kind === 'purchase' ? purchase : null,
      confirmed: false,
      applied: false,
      rejected: false,
      confirmation: null,
      note: null,
    }
    if (purchase?.kind === 'purchase') {
      if (purchase.site !== bundle.site) {
        refund.rejected = true
        refund.note = '退货终端不是原销售商户，待财务核对'
        this.correction(account, bundle.site, 'REFUND_SITE_MISMATCH',
          '退货流水的终端与原销售商户不同', {
            at, seq: bundle.seq, sale: bundle.sale,
            expectedSite: purchase.site, actualSite: bundle.site,
          })
      } else if (bundle.minor > purchase.minor) {
        refund.rejected = true
        refund.note = '退货金额超过原销售，待财务核对'
        this.correction(account, bundle.site, 'REFUND_EXCEEDS_PURCHASE',
          '退货金额超过原销售，未计入实际入账', {
            at, seq: bundle.seq, sale: bundle.sale, minor: bundle.minor,
            purchaseMinor: purchase.minor,
          })
      } else {
        refund.expectedFen = refundFenForPurchase(purchase, bundle.minor)
      }
    } else {
      refund.expectedFen = 0
    }
    const refunds = account.refundsBySale.get(bundle.sale) ?? []
    refunds.push(refund)
    account.refundsBySale.set(bundle.sale, refunds)
    account.refunds.push(refund)
    record.refund = refund
    record.status = 'pendingConfirmation'
    this.journal(account, {
      kind: 'refundPending',
      ref: `${bundle.site}:${bundle.seq}`,
      sale: bundle.sale,
      at: bundle.ended,
      receivedAt: iso(at),
      amountFen: refund.expectedFen,
      site: bundle.site,
      currency: bundle.currency,
      minor: bundle.minor,
      note: '已收到终端退货流水，须由原销售商户按原币确认后才入账',
    })
    if (refund.purchase) this.tryApplyRefund(account, refund, at)
    return { status: 'pendingConfirmation', record, refund }
  }

  /**
   * 商户按原销售确认退款。未确认或币种不符时不入实际账，也不释放家庭占用。
   */
  recordRefundConfirmation({ familyId, voyage, sale, refund, currency, minor, at = new Date() }) {
    const account = this.getAccount(familyId, voyage)
    invariant(['applied', 'unconfirmed'].includes(refund),
      'INVALID_REFUND_STATUS', '商户退款状态只能是 applied 或 unconfirmed')
    const list = account.refundsBySale.get(sale) ?? []
    invariant(list.length > 0, 'UNKNOWN_REFUND', `找不到销售 ${sale} 的退货流水`)
    const target = list[list.length - 1]
    if (target.applied) return { applied: true, refund: target }
    if (target.rejected) {
      this.correction(account, target.site, 'REFUND_NEEDS_REVIEW',
        '此前被拒的退货流水收到商户确认，需财务人工核对后重开', {
          at, sale, refundStatus: refund,
        })
      return { applied: false, refund: target }
    }
    const purchase = target.purchase ?? account.sales.get(sale)
    if (refund !== 'applied') {
      target.confirmation = { status: refund, at: iso(at) }
      this.journal(account, {
        kind: 'refundPending',
        ref: `CONFIRM-${sale}`,
        sale,
        at,
        amountFen: 0,
        site: target.site,
        status: 'unconfirmed',
        note: '商户尚未确认退款，不计入实际入账',
      })
      return { applied: false, refund: target }
    }
    const confirmedMinor = minor ?? target.minor
    invariant(Number.isSafeInteger(confirmedMinor) && confirmedMinor > 0, 'INVALID_AMOUNT', '确认退款金额无效')
    if (purchase?.kind === 'purchase') {
      invariant(target.site === purchase.site, 'REFUND_SITE_MISMATCH', '退款必须由原销售商户确认', {
        expected: purchase.site, actual: target.site,
      })
      invariant(currency === purchase.currency, 'REFUND_CURRENCY_MISMATCH', '商户确认币种与原销售不符', {
        expected: purchase.currency, actual: currency,
      })
      invariant(confirmedMinor <= purchase.minor, 'REFUND_EXCEEDS_PURCHASE', '确认退款超过原销售')
      target.expectedFen = refundFenForPurchase(purchase, confirmedMinor)
    }
    if (target.rejected) return { applied: false, refund: target }
    target.confirmed = true
    target.confirmedMinor = confirmedMinor
    target.confirmation = { status: 'applied', currency, minor: confirmedMinor, at: iso(at) }
    if (!target.purchase && purchase?.kind === 'purchase') target.purchase = purchase
    if (!target.purchase) {
      target.note = '商户已确认退款，待原销售流水到达后按原交易折回'
    }
    this.tryApplyRefund(account, target, at)
    return { applied: target.applied, refund: target }
  }

  tryApplyRefund(account, refund, at) {
    if (refund.applied || refund.rejected) return
    if (!refund.confirmed) return
    const purchase = refund.purchase
    if (!purchase) {
      refund.note = '已确认退款，但原销售尚未收到，等原销售到达后入账'
      return
    }
    if (purchase.sale !== refund.sale) {
      refund.rejected = true
      this.correction(account, refund.site, 'REFUND_SALE_MISMATCH', '退款与原销售不匹配', {
        at, sale: refund.sale,
      })
      return
    }
    const alreadyMinor = sum(account.refunds
      .filter(item => item !== refund && item.applied && item.sale === refund.sale)
      .map(item => item.confirmedMinor ?? item.minor))
    if (alreadyMinor + refund.confirmedMinor > purchase.minor) {
      refund.rejected = true
      refund.note = '累计退货超过原销售，待财务核对'
      this.correction(account, refund.site, 'REFUND_EXCEEDS_PURCHASE',
        '多笔退货累计超过原销售，未计入实际入账', {
          at, sale: refund.sale, alreadyMinor, thisMinor: refund.confirmedMinor,
          purchaseMinor: purchase.minor,
        })
      return
    }
    const fen = refundFenForPurchase(purchase, refund.confirmedMinor)
    refund.expectedFen = fen
    refund.appliedFen = fen
    refund.applied = true
    refund.appliedAt = iso(at)
    const band = account.bands.get(purchase.band)
    if (band) band.refundedFen += fen
    this.journal(account, {
      kind: 'refundConfirmed',
      ref: `REFUND-${refund.sale}`,
      sale: refund.sale,
      at,
      amountFen: -fen,
      site: refund.site,
      currency: refund.currency,
      minor: refund.confirmedMinor,
      rateRef: purchase.source === 'offline'
        ? this.getPermit(purchase.permitRef).rateRef
        : null,
      note: '按原销售、原币确认退款，冲回原人民币分值',
    })
  }

  settleDeparture({
    familyId,
    voyage,
    at = new Date(),
    payment,
    ref = `CLOSE-${voyage}`,
    refundUndisputed = true,
  }) {
    const account = this.getAccount(familyId, voyage)
    invariant(account.status === 'open', 'ACCOUNT_CLOSED', '账户已关账')
    this.refreshPermits(account, at)
    const held = sum([...account.permits.values()].map(permit => this.permitHoldFen(permit)))
    const available = this.availableFen(account)
    const undisputed = Math.max(available, 0)
    const snapshot = {
      ref,
      at: iso(at),
      depositFen: sum(account.deposits.map(item => item.amountFen)),
      actualIncurredFen: this.actualIncurredFen(account),
      heldFen: held,
      availableBeforePayoutFen: available,
      undisputedRefundFen: undisputed,
      pendingRefundFen: this.pendingRefundFen(account),
      payoutsFen: 0,
      payableAfterPayoutFen: available,
      permitStates: [...account.permits.values()].map(permit => ({
        ref: permit.ref,
        state: permit.state,
        heldFen: this.permitHoldFen(permit),
      })),
    }
    if (refundUndisputed && undisputed > 0) {
      this.payoutDeposit({
        familyId,
        voyage,
        amountFen: undisputed,
        at,
        payment,
        ref: `${ref}-REFUND`,
        note: '离船前先退未涉争议的押金',
      })
      snapshot.payoutsFen = undisputed
      snapshot.payableAfterPayoutFen = Math.max(this.availableFen(account), 0)
    }
    account.status = 'closed'
    account.closedAt = iso(at)
    account.closing = snapshot
    const closingEntry = this.journal(account, {
      kind: 'departingSettlement',
      ref,
      at,
      amountFen: 0,
      payment,
      actualIncurredFen: snapshot.actualIncurredFen,
      heldFen: held,
      undisputedRefundFen: snapshot.undisputedRefundFen,
      note: '关账快照保持可查，之后到达的流水作为独立调整',
    })
    account.closingJournalSeq = closingEntry.journalSeq
    return { closing: snapshot, account: this.familyView(familyId, voyage, { at }) }
  }

  /**
   * 关账后家庭补款或其他来款：仍按原出资渠道归属，记入独立调整，
   * 不重开已经终结的账单快照。
   */
  receiveLaterFunds({
    familyId,
    voyage,
    amountFen,
    payment,
    at = new Date(),
    ref = `LATE-${familyId}-${voyage}`,
    note = '关账后补款',
  }) {
    const account = this.getAccount(familyId, voyage)
    invariant(account.status === 'closed', 'ACCOUNT_OPEN', '账户尚未关账，补款应走共同出资')
    const channels = new Set(account.deposits.map(item => item.payment).filter(Boolean))
    invariant(payment !== undefined, 'PAYMENT_CHANNEL_REQUIRED', '补款必须指明原出资渠道', {
      channels: [...channels],
    })
    invariant(channels.has(payment), 'WRONG_PAYMENT_CHANNEL', '补款必须经原出资渠道归属', {
      payment, channels: [...channels],
    })
    invariant(Number.isSafeInteger(amountFen) && amountFen > 0, 'INVALID_AMOUNT', '补款金额必须是正整数分')
    const record = { ref, amountFen, payment, at: iso(at), note }
    account.deposits.push(record)
    this.journal(account, {
      kind: 'adjustment',
      ref,
      at,
      amountFen,
      payment,
      note,
    })
    return record
  }

  payoutDeposit({
    familyId,
    voyage,
    amountFen,
    at = new Date(),
    payment,
    ref = `PAYOUT-${familyId}-${voyage}`,
    note = '押金退款',
  }) {
    const account = this.getAccount(familyId, voyage)
    const channels = new Set(account.deposits.map(item => item.payment).filter(Boolean))
    if (payment === undefined && channels.size === 1) {
      payment = [...channels][0]
    }
    invariant(
      payment !== undefined,
      'PAYMENT_CHANNEL_REQUIRED',
      '有多个出资渠道时必须指明退款归属渠道',
      { channels: [...channels] },
    )
    invariant(
      channels.has(payment),
      'WRONG_PAYMENT_CHANNEL',
      '退款必须经原出资渠道归属',
      { payment, channels: [...channels] },
    )
    const available = this.availableFen(account)
    const amount = amountFen ?? Math.max(available, 0)
    invariant(Number.isSafeInteger(amount) && amount > 0, 'INVALID_AMOUNT', '退款金额必须为正整数分')
    invariant(amount <= available, 'INSUFFICIENT_AVAILABLE', '退款超过当前可退余额', {
      availableFen: available, requestedFen: amount,
    })
    const record = { ref, amountFen: amount, at: iso(at), payment, note }
    account.payouts.push(record)
    this.journal(account, {
      kind: 'depositRefund',
      ref,
      at,
      amountFen: -amount,
      payment,
      note,
      adjustment: account.status === 'closed',
    })
    return record
  }

  actualIncurredFen(account) {
    const purchases = sum(account.purchases.map(item => item.amountFen))
    const refunds = sum(account.refunds.filter(item => item.applied).map(item => item.appliedFen))
    return purchases - refunds
  }

  permitView(account, permit, at) {
    const observedAt = this.observationTime(account, at)
    this.refreshPermits(account, observedAt)
    return {
      ref: permit.ref,
      band: permit.band,
      site: permit.site,
      category: permit.category,
      currency: permit.currency,
      maximumMinor: permit.maximumMinor,
      amountFen: permit.amountFen,
      usedFen: permit.usedFen,
      usedMinor: permit.usedMinor,
      heldFen: this.permitHoldFen(permit),
      state: permit.state,
      issuedAt: permit.issuedAt,
      expires: permit.expires,
      revocationRequestedAt: permit.revocationRequestedAt,
      settledAt: permit.settledAt,
      terminal: permit.terminal,
      unsettled: permit.state !== 'settled',
      resolution: permit.state === 'settled'
        ? 'resolved'
        : timestamp(observedAt).getTime() >= timestamp(permit.expires).getTime()
          ? 'unsettledAwaitingTerminal'
          : 'open',
    }
  }

  /** 视图默认观察时点：取调用方给的时刻，否则取账本已知最新时点与当前时刻的较晚者。 */
  observationTime(account, at) {
    if (at !== undefined && at !== null) return timestamp(at)
    let latest = Date.now()
    const consider = value => {
      const time = timestamp(value).getTime()
      if (time > latest) latest = time
    }
    for (const entry of account.journal) consider(entry.receivedAt ?? entry.at)
    for (const permit of account.permits.values()) {
      if (permit.terminal.syncedAt) consider(permit.terminal.syncedAt)
    }
    return new Date(latest)
  }

  familyView(familyId, voyage, { at } = {}) {
    const account = this.getAccount(familyId, voyage)
    const observedAt = this.observationTime(account, at)
    this.refreshPermits(account, observedAt)
    const held = sum([...account.permits.values()].map(permit => this.permitHoldFen(permit)))
    const available = this.availableFen(account)
    const deposits = sum(account.deposits.map(item => item.amountFen))
    const pending = this.pendingRefundFen(account)
    const actual = this.actualIncurredFen(account)
    const payouts = sum(account.payouts.map(item => item.amountFen))
    const channels = [...new Set(account.deposits.map(item => item.payment).filter(Boolean))]
    const refundsDue = []
    if (available > 0) {
      refundsDue.push({
        kind: 'deposit',
        amountFen: available,
        status: 'payable',
        channel: channels.length === 1 ? channels[0] : channels,
        note: '已确认、未被占用的可退押金',
      })
    }
    for (const refund of account.refunds) {
      if (refund.applied || refund.rejected) continue
      refundsDue.push({
        kind: 'merchantRefund',
        sale: refund.sale,
        site: refund.site,
        amountFen: refund.expectedFen ?? (refund.purchase
          ? refundFenForPurchase(refund.purchase, refund.minor)
          : null),
        status: refund.confirmed ? 'confirmedAwaitingPosting' : 'awaitingMerchantConfirmation',
        note: refund.confirmed
          ? '商户已确认，待原销售到齐后入账'
          : '商户未确认，不计入实际入账',
      })
    }
    return {
      voyage,
      familyId,
      guarantor: account.guarantor,
      status: account.status,
      observedAt: observedAt.toISOString(),
      openedAt: account.openedAt,
      closedAt: account.closedAt,
      depositFen: deposits,
      actualIncurredFen: actual,
      heldFen: held,
      availableFen: available,
      refundableFen: Math.max(available, 0),
      amountDueFromFamilyFen: Math.max(-available, 0),
      settlementChannel: channels.length === 1 ? channels[0] : channels,
      pendingRefundFen: pending,
      paidOutFen: payouts,
      undisputedRefundFen: Math.max(available, 0),
      bands: [...account.bands.keys()].map(band => this.bandSnapshot(account, band)),
      permits: [...account.permits.values()].map(permit => this.permitView(account, permit, observedAt)),
      unsettledPermits: [...account.permits.values()]
        .filter(permit => permit.state !== 'settled')
        .map(permit => this.permitView(account, permit, observedAt)),
      refundsDue,
      refunds: account.refunds.map(refund => ({
        sale: refund.sale,
        site: refund.site,
        seq: refund.seq,
        currency: refund.currency,
        minor: refund.minor,
        confirmedMinor: refund.confirmedMinor ?? null,
        expectedFen: refund.expectedFen,
        appliedFen: refund.appliedFen,
        confirmed: refund.confirmed,
        applied: refund.applied,
        rejected: refund.rejected,
        note: refund.note,
      })),
      purchases: account.purchases.map(purchase => ({
        sale: purchase.sale,
        site: purchase.site,
        band: purchase.band,
        category: purchase.category,
        source: purchase.source,
        currency: purchase.currency,
        minor: purchase.minor,
        amountFen: purchase.amountFen,
        at: purchase.at,
        receivedAt: purchase.receivedAt ?? null,
        permit: purchase.permitRef ?? null,
        seq: purchase.seq ?? null,
        lateAfterSettlement: Boolean(purchase.lateAfterSettlement),
      })),
      closing: account.closing,
      adjustments: this.adjustmentView(account),
      journal: account.journal,
    }
  }

  adjustmentView(account) {
    const start = account.closingJournalSeq ?? -1
    return account.journal
      .filter(entry => entry.journalSeq > start && entry.postSettlement &&
        entry.kind !== 'terminalSync')
      .map(entry => ({
        journalSeq: entry.journalSeq,
        kind: entry.kind,
        ref: entry.ref,
        sale: entry.sale ?? null,
        at: entry.at,
        amountFen: entry.amountFen,
        note: entry.note,
      }))
  }

  financeView() {
    return {
      accounts: [...this.accounts.values()].map(account =>
        this.familyView(account.familyId, account.voyage)),
      permits: [...this.permitsByRef.values()].map(permit => {
        const account = this.getAccount(permit.familyId, permit.voyage)
        return this.permitView(account, permit)
      }),
      corrections: this.corrections,
      sites: [...this.sites.keys()].map(site => this.siteSnapshot(site)),
    }
  }

  /**
   * 商户只能看到自己站点的销售与更正记录，看不到家庭其它成员的购买内容。
   */
  merchantView(site) {
    const items = []
    for (const account of this.accounts.values()) {
      for (const purchase of account.purchases) {
        if (purchase.site !== site) continue
        const refunds = (account.refundsBySale.get(purchase.sale) ?? []).map(refund => ({
          seq: refund.seq,
          currency: refund.currency,
          minor: refund.minor,
          confirmed: refund.confirmed,
          applied: refund.applied,
          status: refund.applied
            ? 'refunded'
            : refund.confirmed ? 'refundConfirmed' : 'refundUnconfirmed',
        }))
        items.push({
          sale: purchase.sale,
          kind: 'purchase',
          currency: purchase.currency,
          minor: purchase.minor ?? null,
          amountFen: purchase.amountFen,
          ended: purchase.at,
          source: purchase.source,
          status: purchase.lateAfterSettlement ? 'lateUpload' : 'posted',
          refunds,
          receivableFen: purchase.amountFen - sum(
            (account.refundsBySale.get(purchase.sale) ?? [])
              .filter(refund => refund.applied)
              .map(refund => refund.appliedFen)),
        })
      }
      for (const refund of account.refunds) {
        if (refund.site !== site) continue
        if (account.sales.get(refund.sale)?.site === site) continue
        items.push({
          sale: refund.sale,
          kind: 'refund',
          currency: refund.currency,
          minor: refund.minor,
          amountFen: refund.expectedFen,
          ended: refund.ended,
          status: refund.applied ? 'refunded' : refund.confirmed ? 'refundConfirmed' : 'refundUnconfirmed',
          receivableFen: 0,
        })
      }
    }
    const corrections = this.corrections
      .filter(item => item.site === site)
      .map(item => ({
        id: item.id,
        code: item.code,
        message: item.message,
        sale: item.sale ?? null,
        seq: item.seq ?? null,
        at: item.at,
      }))
    return {
      site,
      items,
      corrections,
      receivableFen: sum(items.map(item => item.receivableFen ?? 0)),
      sync: this.siteSnapshot(site),
    }
  }
}

export { LedgerError }
