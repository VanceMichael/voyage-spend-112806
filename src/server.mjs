import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import { LedgerError } from './errors.mjs'
import { VoyageLedger } from './ledger.mjs'
import { PartnerClient } from './partner-client.mjs'

const MAX_BODY = 1024 * 1024

const NOT_FOUND = new Set([
  'UNKNOWN_ACCOUNT',
  'UNKNOWN_VOYAGE',
  'UNKNOWN_PERMIT',
  'UNKNOWN_BAND',
  'UNKNOWN_SALE',
  'UNKNOWN_REFUND',
])

const CONFLICT = new Set([
  'ACCOUNT_EXISTS',
  'ACCOUNT_CLOSED',
  'BAND_EXISTS',
  'PERMIT_EXISTS',
  'SALE_EXISTS',
  'BAND_REVOKED',
  'BLOCKED_WINDOW',
  'CAP_EXCEEDED',
  'FAMILY_LIMIT_EXCEEDED',
  'INSUFFICIENT_AVAILABLE',
  'INVALID_PERMIT_STATE',
  'WRONG_ACCOUNT',
  'WRONG_PAYMENT_CHANNEL',
  'REFUND_CURRENCY_MISMATCH',
  'REFUND_EXCEEDS_PURCHASE',
  'REFUND_SALE_MISMATCH',
  'REFUND_SITE_MISMATCH',
  'AMOUNT_MISMATCH',
  'SITE_NOT_ALLOWED',
  'VOYAGE_EXISTS',
  'CAP_BELOW_COMMITTED',
  'ACCOUNT_OPEN',
])

function statusFor(error) {
  if (NOT_FOUND.has(error.code)) return 404
  if (CONFLICT.has(error.code)) return 409
  if (error.code?.startsWith('INVALID_') || error.code?.startsWith('UNSUPPORTED_') ||
      error.code === 'MISSING_FIELD' || error.code === 'PAYMENT_CHANNEL_REQUIRED' ||
      error.code === 'UNKNOWN_CURRENCY' || error.code === 'AMOUNT_OVERFLOW') {
    return error.code === 'UNSUPPORTED_MEDIA_TYPE' ? 415 : 422
  }
  if (error.code?.startsWith('PARTNER_')) return 502
  return 500
}

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(body === undefined ? '' : JSON.stringify(body))
}

async function readJson(req) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) throw new LedgerError('INVALID_BODY', '请求体过大')
    chunks.push(chunk)
  }
  if (size === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new LedgerError('INVALID_BODY', '请求体不是有效 JSON')
  }
}

function need(body, field) {
  if (body[field] === undefined) {
    throw new LedgerError('MISSING_FIELD', `缺少字段 ${field}`, { field })
  }
  return body[field]
}

function decode(value) {
  try {
    return decodeURIComponent(value)
  } catch {
    throw new LedgerError('INVALID_PATH', '路径编码无效')
  }
}

function route(method, pattern) {
  const names = []
  const regex = new RegExp('^' + pattern.replace(/:([A-Za-z_]+)/g, (_, name) => {
    names.push(name)
    return '([^/]+)'
  }) + '$')
  return { method, regex, names }
}

const ROUTES = [
  route('GET', '/health'),
  route('GET', '/finance'),
  route('GET', '/sites/:site'),
  route('POST', '/sites/:site/sync'),
  route('GET', '/voyages/:voyage/families/:family'),
  route('POST', '/voyages/:voyage/families/:family'),
  route('POST', '/voyages/:voyage/families/:family/contributions'),
  route('POST', '/voyages/:voyage/families/:family/online'),
  route('POST', '/voyages/:voyage/families/:family/permits'),
  route('POST', '/voyages/:voyage/families/:family/permits/:ref/revocation'),
  route('POST', '/voyages/:voyage/families/:family/bands/:band/cap'),
  route('POST', '/voyages/:voyage/families/:family/bundles'),
  route('POST', '/voyages/:voyage/families/:family/refunds/:sale/confirmation'),
  route('POST', '/voyages/:voyage/families/:family/settlement'),
  route('POST', '/voyages/:voyage/families/:family/payouts'),
  route('POST', '/voyages/:voyage/families/:family/late-funds'),
]

/**
 * 航次账 HTTP 接口。旅客与财务读同一份账，但返回的字段各自受限；
 * 岸上商户只能访问自己的 /sites/:site。
 */
export function createLedgerServer({ ledger = new VoyageLedger(), partner = null } = {}) {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost')
      const matched = ROUTES.find(item => item.method === req.method && item.regex.test(url.pathname))
      if (!matched) return send(res, 404, { error: '未知接口', code: 'NOT_FOUND' })
      const values = matched.regex.exec(url.pathname).slice(1).map(decode)
      const params = Object.fromEntries(matched.names.map((name, index) => [name, values[index]]))
      const body = req.method === 'POST' ? await readJson(req) : {}
      if (req.method !== 'GET' && req.headers['content-type'] &&
          !/^application\/json\b/i.test(req.headers['content-type'])) {
        throw new LedgerError('UNSUPPORTED_MEDIA_TYPE', '请求体必须是 application/json')
      }
      const result = await handle({ ledger, partner, req, params, body, url })
      if (result === undefined) return send(res, 204)
      return send(res, 200, result)
    } catch (error) {
      if (error instanceof LedgerError) {
        return send(res, statusFor(error), {
          error: error.message,
          code: error.code,
          details: error.details,
        })
      }
      return send(res, 500, { error: '内部错误', code: 'INTERNAL' })
    }
  })
}

async function handle({ ledger, partner, req, params, body, url }) {
  const { voyage, family } = params
  const account = voyage && family ? { voyage, familyId: family } : null
  const path = url.pathname

  if (path === '/health') return { ok: true }

  if (path === '/finance') return ledger.financeView()

  if (params.site && path.startsWith('/sites/')) {
    if (req.method === 'GET') return ledger.merchantView(params.site)
    if (!partner) throw new LedgerError('PARTNER_UNAVAILABLE', '未配置对接方')
    const sync = await partner.syncSite(params.site)
    ledger.applySiteSync({
      ...account,
      site: params.site,
      seenRevocation: sync.seenRevocation,
      watermark: sync.watermark,
      sealedGrant: sync.sealedGrant,
      at: body.at ? new Date(body.at) : new Date(),
    })
    return { sync, site: ledger.siteSnapshot(params.site) }
  }

  if (req.method === 'POST' &&
      (path === `/voyages/${voyage}/families/${family}` || path.endsWith('/contributions'))) {
    return ledger.contribute({
      ...account,
      amountFen: need(body, 'amountFen'),
      payment: need(body, 'payment'),
      passenger: body.passenger,
      at: body.at ? new Date(body.at) : new Date(),
      ref: body.ref,
      note: body.note,
    })
  }

  if (path.endsWith('/online')) {
    if (body.amountFen === undefined && body.minor === undefined) {
      throw new LedgerError('MISSING_FIELD', '缺少字段 amountFen 或 minor')
    }
    if (body.payment !== undefined) {
      throw new LedgerError('INVALID_FIELD', '在线消费不接受出资渠道')
    }
    return ledger.authorizeOnline({
      ...account,
      band: need(body, 'band'),
      category: need(body, 'category'),
      site: body.site ?? null,
      sale: body.sale,
      amountFen: body.amountFen,
      currency: body.currency ?? 'CNY',
      minor: body.minor,
      at: body.at ? new Date(body.at) : new Date(),
    })
  }

  if (path.endsWith('/permits')) {
    return ledger.issuePermit({
      ...account,
      ref: need(body, 'ref'),
      band: need(body, 'band'),
      site: need(body, 'site'),
      currency: need(body, 'currency'),
      category: need(body, 'category'),
      maximumMinor: need(body, 'maximumMinor'),
      expires: need(body, 'expires'),
      at: body.at ? new Date(body.at) : new Date(),
    })
  }

  if (path.endsWith('/cap')) {
    return ledger.setBandCap({
      ...account,
      band: params.band,
      capFen: need(body, 'capFen'),
      at: body.at ? new Date(body.at) : new Date(),
      ref: body.ref,
    })
  }

  if (path.endsWith('/revocation')) {
    const permit = ledger.getPermit(params.ref)
    if (permit.familyId !== family || permit.voyage !== voyage) {
      throw new LedgerError('WRONG_ACCOUNT', '离线承诺不属于该家庭')
    }
    return ledger.requestRevocation({
      ...account,
      ref: params.ref,
      at: body.at ? new Date(body.at) : new Date(),
    })
  }

  if (path.endsWith('/bundles')) {
    return ledger.ingestBundle({
      ...account,
      site: need(body, 'site'),
      seq: need(body, 'seq'),
      sale: need(body, 'sale'),
      ref: body.ref,
      kind: need(body, 'kind'),
      minor: need(body, 'minor'),
      currency: need(body, 'currency'),
      ended: need(body, 'ended'),
      at: body.at ? new Date(body.at) : new Date(),
    })
  }

  if (path.endsWith('/confirmation')) {
    return ledger.recordRefundConfirmation({
      ...account,
      sale: params.sale,
      refund: need(body, 'refund'),
      currency: body.currency,
      minor: body.minor,
      at: body.at ? new Date(body.at) : new Date(),
    })
  }

  if (path.endsWith('/settlement')) {
    return ledger.settleDeparture({
      ...account,
      at: body.at ? new Date(body.at) : new Date(),
      payment: body.payment,
      ref: body.ref,
      refundUndisputed: body.refundUndisputed !== false,
    })
  }

  if (path.endsWith('/late-funds')) {
    return ledger.receiveLaterFunds({
      ...account,
      amountFen: need(body, 'amountFen'),
      payment: need(body, 'payment'),
      at: body.at ? new Date(body.at) : new Date(),
      ref: body.ref,
      note: body.note,
    })
  }

  if (path.endsWith('/payouts')) {
    return ledger.payoutDeposit({
      ...account,
      amountFen: body.amountFen,
      at: body.at ? new Date(body.at) : new Date(),
      payment: body.payment,
      ref: body.ref,
      note: body.note,
    })
  }

  if (req.method === 'GET' && account) {
    const at = url.searchParams.get('at')
    return ledger.familyView(family, voyage, {
      at: at ? new Date(at) : undefined,
    })
  }

  throw new LedgerError('NOT_FOUND', '未知接口')
}

/** 演示：注册航次并返回可直接使用的最小账本。 */
export function demoLedger(voyageId = 'DEMO') {
  const ledger = new VoyageLedger()
  ledger.registerVoyage({ id: voyageId, baseCurrency: 'CNY', fx: {} })
  return ledger
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 4200)
  const partnerUrl = process.env.PARTNER_URL ?? 'http://127.0.0.1:4100'
  const { seedVoyageLedger } = await import('../sim/seed.mjs')
  const { ledger, voyage } = await seedVoyageLedger()
  const partner = new PartnerClient({ baseUrl: partnerUrl })
  const server = createLedgerServer({ ledger, partner })
  server.listen(port, '127.0.0.1', () => {
    console.log('航次账服务监听 http://127.0.0.1:' + server.address().port)
    console.log(`已装入航次 ${voyage.voyage} / 家庭 ${voyage.family.id}`)
  })
}
