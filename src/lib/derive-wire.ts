import type { Chain, OptionQuote } from '@/domain/implied'

/** Derive's wire format, shared by the server's reads and the browser's socket. No network code here. */
export const DERIVE_WS = 'wss://api.derive.xyz/v3/ws'
const YEAR_MS = 365 * 24 * 60 * 60 * 1000

/** `date` is Derive's YYYYMMDD expiry code; `at` is the settlement time in unix seconds. */
export type Expiry = { date: string; at: number }

/** The ticker fields this app reads. Derive sends numbers as strings. */
export type Ticker = { t?: number; I?: string; option_pricing?: { i?: string; bi?: string; ai?: string; f?: string } | null }
export type Tickers = Record<string, Ticker>

export type Instrument = { instrument_name: string; is_active: boolean; option_details: { expiry: number } }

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
  return Object.fromEntries(Object.entries(tickers ?? {}).map(([name, { t, I, option_pricing: p }]) =>
    [name, { t, I, option_pricing: p ? { i: p.i, bi: p.bi, ai: p.ai, f: p.f } : null }]))
}

/** The socket channel that pushes one instrument's ticker about once a second. */
export const tickerChannel = (instrument: string) => `ticker_slim.${instrument}.1000`

/** A missing or unparsable number becomes 0, which the domain treats as absent. */
export function parseChain(tickers: Tickers, expiryAt: number): Chain & { readAt: number } {
  const number = (text: string | undefined) => { const value = Number(text); return Number.isFinite(value) ? value : 0 }
  const quotes: OptionQuote[] = []
  let forward = 0, spot = 0, readAt = 0
  for (const [name, ticker] of Object.entries(tickers ?? {})) {
    // ASSET-YYYYMMDD-STRIKE-C|P, with a decimal strike written 0_038.
    const [, , strike, type] = name.split('-')
    const pricing = ticker.option_pricing
    if ((type !== 'C' && type !== 'P') || !pricing) continue
    quotes.push({ strike: number(strike?.replace('_', '.')), type, bidIv: number(pricing.bi), askIv: number(pricing.ai), markIv: number(pricing.i) })
    if ((ticker.t ?? 0) >= readAt) {
      readAt = ticker.t ?? 0
      forward = number(pricing.f) || forward
      spot = number(ticker.I) || spot
    }
  }
  if (!quotes.length || !readAt) throw new Error('Derive returned no option prices for this expiry.')
  return { forward, spot, years: (expiryAt * 1000 - readAt) / YEAR_MS, quotes, readAt }
}
