import { invariant } from './errors.mjs'

/**
 * 外币最小单位换算为人民币分。
 *
 * `minorUnitsPerBase` 表示 1 元人民币对应的外币最小单位数。
 * 按业务规则，单笔换算到分后向上取整。
 */
export function minorToFen(minor, minorUnitsPerBase) {
  invariant(
    Number.isSafeInteger(minor) && minor >= 0,
    'INVALID_AMOUNT',
    '金额必须是非负整数最小单位',
  )
  invariant(
    Number.isSafeInteger(minorUnitsPerBase) && minorUnitsPerBase > 0,
    'INVALID_FX_RATE',
    '汇率必须是以最小单位表示的正整数',
  )
  const numerator = BigInt(minor) * 100n + BigInt(minorUnitsPerBase) - 1n
  const fen = numerator / BigInt(minorUnitsPerBase)
  const value = Number(fen)
  invariant(Number.isSafeInteger(value), 'AMOUNT_OVERFLOW', '换算后的金额超出安全范围')
  return value
}

/** 完整退货按原交易人民币分值冲回，不重新按退款日汇率计价。 */
export function refundFenForPurchase(purchase, minor) {
  invariant(purchase && Number.isSafeInteger(minor) && minor >= 0, 'INVALID_AMOUNT', '退款金额无效')
  if (minor === purchase.minor) return purchase.amountFen
  invariant(minor < purchase.minor, 'REFUND_EXCEEDS_PURCHASE', '退款超过原交易金额')
  // 部分退货仍采用原交易的汇率，按比例还原人民币分值并向上取整。
  const numerator = BigInt(purchase.amountFen) * BigInt(minor)
  const value = Number((numerator + BigInt(purchase.minor) - 1n) / BigInt(purchase.minor))
  return Math.min(value, purchase.amountFen)
}

export function timestamp(value, label = '时间') {
  const date = value instanceof Date ? value : new Date(value)
  invariant(!Number.isNaN(date.getTime()), 'INVALID_TIME', `${label}不是有效时间`, { value })
  return date
}

export function iso(value, label) {
  return timestamp(value, label).toISOString()
}

export function inWindow(at, window) {
  const time = timestamp(at).getTime()
  return timestamp(window.from).getTime() <= time && time < timestamp(window.until).getTime()
}
