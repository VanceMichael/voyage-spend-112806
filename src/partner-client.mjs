import { LedgerError, invariant } from './errors.mjs'

function normalizeBaseUrl(baseUrl) {
  invariant(typeof baseUrl === 'string' && baseUrl.length > 0, 'INVALID_PARTNER_URL', '对接方地址无效')
  return baseUrl.replace(/\/+$/, '')
}

async function readJsonResponse(response, path) {
  const text = await response.text()
  let body
  try {
    body = text.length === 0 ? null : JSON.parse(text)
  } catch {
    throw new LedgerError('PARTNER_BAD_RESPONSE', '对接方返回的不是有效 JSON', { path, status: response.status })
  }
  if (!response.ok) {
    throw new LedgerError('PARTNER_HTTP_ERROR', '对接方请求失败', {
      path, status: response.status, body,
    })
  }
  return body
}

/** 对接方协议客户端：只读同步水位和商户退款确认，不自行推断结果。 */
export class PartnerClient {
  constructor({ baseUrl, fetchImpl = globalThis.fetch, timeoutMs = 5000 } = {}) {
    invariant(typeof fetchImpl === 'function', 'INVALID_FETCH', '缺少 fetch 实现')
    this.baseUrl = normalizeBaseUrl(baseUrl)
    this.fetchImpl = fetchImpl
    this.timeoutMs = timeoutMs
  }

  async get(path) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      let response
      try {
        response = await this.fetchImpl(this.baseUrl + path, {
          method: 'GET',
          headers: { accept: 'application/json' },
          signal: controller.signal,
        })
      } catch (error) {
        throw new LedgerError('PARTNER_UNAVAILABLE', '无法连接对接方', { path, cause: error.message })
      }
      return await readJsonResponse(response, path)
    } finally {
      clearTimeout(timer)
    }
  }

  async syncSite(site) {
    invariant(typeof site === 'string' && /^[A-Za-z0-9_-]+$/.test(site), 'INVALID_SITE', '站点编号无效', { site })
    const body = await this.get(`/shore/pos/${encodeURIComponent(site)}/sync`)
    invariant(body && typeof body === 'object', 'PARTNER_BAD_RESPONSE', '终端同步响应格式不符', { site })
    invariant(body.site === site, 'PARTNER_BAD_RESPONSE', '终端同步响应站点不符', { expected: site, actual: body.site })
    invariant(typeof body.seenRevocation === 'boolean', 'PARTNER_BAD_RESPONSE', '终端同步缺少停用确认标志', { site })
    invariant(Number.isSafeInteger(body.watermark) && body.watermark >= 0,
      'PARTNER_BAD_RESPONSE', '终端同步缺少有效水位', { site })
    return {
      site,
      seenRevocation: body.seenRevocation,
      watermark: body.watermark,
      sealedGrant: body.sealedGrant ?? null,
    }
  }

  async merchantSale(sale) {
    invariant(typeof sale === 'string' && sale.length > 0, 'INVALID_SALE', '销售号无效')
    const body = await this.get(`/merchants/sales/${encodeURIComponent(sale)}`)
    invariant(body && typeof body === 'object', 'PARTNER_BAD_RESPONSE', '商户销售响应格式不符', { sale })
    invariant(['unconfirmed', 'applied'].includes(body.refund),
      'PARTNER_BAD_RESPONSE', '商户退款状态未知', { sale, refund: body.refund })
    if (body.refund === 'applied') {
      invariant(typeof body.currency === 'string' && body.currency.length > 0,
        'PARTNER_BAD_RESPONSE', '退款确认缺少币种', { sale })
      invariant(Number.isSafeInteger(body.minor) && body.minor > 0,
        'PARTNER_BAD_RESPONSE', '退款确认缺少有效金额', { sale })
    }
    return {
      sale,
      refund: body.refund,
      currency: body.currency ?? null,
      minor: body.minor ?? null,
      raw: body,
    }
  }
}
