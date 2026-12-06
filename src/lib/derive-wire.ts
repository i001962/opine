import type { Chain } from '@/domain/implied'
import type { BookOption, Specs } from '@/domain/orders'

/** Derive's wire format, shared by the server's reads and the browser's socket. No network code here. */
/** Which Derive this build talks to, for prices and for orders alike. Orders are sent only where TRADING is on. */
export const NETWORK = process.env.NEXT_PUBLIC_DERIVE_NETWORK === 'testnet' ? 'testnet' as const : 'mainnet' as const
export const TRADING = process.env.NEXT_PUBLIC_TRADING === '1'
export const CHAIN_LABEL = NETWORK === 'mainnet' ? 'Ethereum' : 'Sepolia'
const HOST = NETWORK === 'testnet' ? 'testnet.api.derive.xyz' : 'api.derive.xyz'
export const DERIVE_API = `https://${HOST}/v3`
export const DERIVE_WS = `wss://${HOST}/v3/ws`
const YEAR_MS = 365 * 24 * 60 * 60 * 1000

/** `date` is Derive's YYYYMMDD expiry code; `at` is the settlement time in unix seconds. */
export type Expiry = { date: string; at: number }
/** A settlement date as the site writes it, in UTC. */
/** How long until a moment, as the headline says it: "13 days", or hours inside the last day. */
export function until(at: number, nowMs: number): string {
  const hours = Math.max(1, Math.round((at * 1000 - nowMs) / 3_600_000)), days = Math.round(hours / 24)
  return hours < 24 ? `${hours} hour${hours === 1 ? '' : 's'}` : `${days} day${days === 1 ? '' : 's'}`
}
/** The server's clock, read once per render of a server component, which renders once. */
export const serverNow = () => Date.now()
export const fullDay = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' })

/** The ticker fields this app reads. Derive sends numbers as strings. */
/** `b` and `a` are the best bid and ask prices, `B` and `A` their sizes, `M` the mark price. */
export type Ticker = { t?: number; I?: string; b?: string; B?: string; a?: string; A?: string; M?: string; option_pricing?: { i?: string; bi?: string; ai?: string; f?: string } | null; stats?: { oi?: string; v?: string } | null }
export type Tickers = Record<string, Ticker>

export type Instrument = { instrument_name: string; is_active: boolean; option_details: { expiry: number }
  tick_size?: string; amount_step?: string; minimum_amount?: string; base_fee?: string; taker_fee_rate?: string; maker_fee_rate?: string; mark_price_fee_rate_cap?: string }

/** An asset's trading rules, read off one of its options: Derive sets them per asset. Null if any is missing. */
export function parseSpecs(instruments: readonly Instrument[]): Specs | null {
  const from = instruments.find(instrument => instrument.is_active) ?? instruments[0]
  if (!from) return null
  const specs = { tick: Number(from.tick_size), step: Number(from.amount_step), minimum: Number(from.minimum_amount), baseFee: Number(from.base_fee),
    takerRate: Number(from.taker_fee_rate), makerRate: Number(from.maker_fee_rate), feeCap: Number(from.mark_price_fee_rate_cap) }
  return Object.values(specs).every(value => Number.isFinite(value) && value >= 0) && specs.tick > 0 && specs.step > 0 ? specs : null
}

export function parseExpiries(instruments: readonly Instrument[], nowMs: number): Expiry[] {
  const found = new Map<string, number>()
  for (const instrument of instruments) {
    const date = instrument.instrument_name.split('-')[1]
    const at = instrument.option_details?.expiry
    if (instrument.is_active && /^\d{8}$/.test(date) && Number.isFinite(at) && at * 1000 > nowMs) found.set(date, at)
  }
  return [...found].map(([date, at]) => ({ date, at })).sort((a, b) => a.at - b.at)
}

/** Keeps only the fields read here, so the page carries a few kilobytes instead of the whole response. */
export function slim(tickers: Tickers): Tickers {
  return Object.fromEntries(Object.entries(tickers ?? {}).map(([name, { t, I, b, B, a, A, M, option_pricing: p, stats }]) =>
    [name, { t, I, b, B, a, A, M, option_pricing: p ? { i: p.i, bi: p.bi, ai: p.ai, f: p.f } : null, stats: stats ? { oi: stats.oi, v: stats.v } : null }]))
}

/** The socket channel that pushes one instrument's ticker about once a second. */
const compact = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', notation: 'compact', maximumSignificantDigits: 2 })
/**
 * How much money stands behind one date's odds, in dollars: `open` is the options still held (Derive counts them in
 * units of the asset, priced here at the asset's price now), `traded` is what changed hands in the last 24 hours.
 */
export function depth(tickers: Tickers): { open: string; traded: string } {
  let open = 0, traded = 0
  for (const ticker of Object.values(tickers)) {
    open += (Number(ticker.stats?.oi) || 0) * (Number(ticker.I) || 0)
    traded += Number(ticker.stats?.v) || 0
  }
  return { open: compact.format(open), traded: compact.format(traded) }
}
export const tickerChannel = (instrument: string) => `ticker_slim.${instrument}.1000`

/** A missing or unparsable number becomes 0, which the domain treats as absent. */
export function parseChain(tickers: Tickers, expiryAt: number): Chain & { readAt: number; quotes: BookOption[] } {
  const number = (text: string | undefined) => { const value = Number(text); return Number.isFinite(value) ? value : 0 }
  const quotes: BookOption[] = []
  let forward = 0, spot = 0, readAt = 0
  for (const [name, ticker] of Object.entries(tickers ?? {})) {
    // ASSET-YYYYMMDD-STRIKE-C|P, with a decimal strike written 0_038.
    const [, , strike, type] = name.split('-')
    const pricing = ticker.option_pricing
    if ((type !== 'C' && type !== 'P') || !pricing) continue
    quotes.push({ name, strike: number(strike?.replace('_', '.')), type, bidIv: number(pricing.bi), askIv: number(pricing.ai), markIv: number(pricing.i),
      bid: number(ticker.b), ask: number(ticker.a), bidSize: number(ticker.B), askSize: number(ticker.A), mark: number(ticker.M) })
    if ((ticker.t ?? 0) >= readAt) {
      readAt = ticker.t ?? 0
      forward = number(pricing.f) || forward
      spot = number(ticker.I) || spot
    }
  }
  if (!quotes.length || !readAt) throw new Error('Derive returned no option prices for this expiry.')
  return { forward, spot, years: (expiryAt * 1000 - readAt) / YEAR_MS, quotes, readAt }
}
