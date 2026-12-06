import type { Specs } from '@/domain/orders'
import { DERIVE_API, parseExpiries, parseSpecs, slim, type Expiry, type Instrument, type Tickers } from './derive-wire'

/** Server-side reads of Derive's public API. Derive sends no CORS allow-origin, so the browser cannot make these. */
const API = process.env.DERIVE_API_URL ?? DERIVE_API

// Derive allows 25 public requests per 5 s per IP. This process keeps to 24, and reads that refresh something already
// held take at most 10 of them: a visitor's first read of a page never queues behind the warming of another.
const sent: number[] = []
let behind = false
async function turn(quiet: boolean): Promise<void> {
  for (;;) {
    const now = Date.now()
    while (sent.length && now - sent[0] >= 5_000) sent.shift()
    if (sent.length < (quiet ? 10 : 24)) { sent.push(now); return }
    await new Promise(resolve => setTimeout(resolve, sent[0] + 5_000 - now))
  }
}

async function post(method: string, params: object): Promise<unknown> {
  await turn(behind)
  const response = await fetch(`${API}/public/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params),
    cache: 'no-store', signal: AbortSignal.timeout(10_000),
  })
  const body = await response.json().catch(() => null) as { result?: unknown; error?: { message?: string } } | null
  // Derive reports rate limits as an error body, sometimes under HTTP 500.
  if (body?.error) throw new Error(`Derive: ${body.error.message ?? 'request failed'}`)
  if (!response.ok || body?.result === undefined) throw new Error(`Derive answered ${response.status}.`)
  return body.result
}

// Keys are bounded by listed assets and expiries, and a failed first read is not kept.
// ponytail: one process's memory; a shared cache if this ever runs on more than one instance.
const held = new Map<string, { at: number; value: Promise<unknown>; next?: Promise<unknown> }>()
/**
 * A read held for `freshMs`. Past that, and until `staleMs`, the held value is still answered at once while one new
 * read runs behind it: the page never waits on Derive for something it read a moment ago. A refresh that fails leaves
 * the held value in place until it is too old to show.
 */
export function cached<T>(key: string, freshMs: number, staleMs: number, load: () => Promise<T>): Promise<T> {
  const hit = held.get(key), age = hit ? Date.now() - hit.at : Infinity
  if (hit && age < freshMs) return hit.value as Promise<T>
  if (hit && age < staleMs) {
    if (!hit.next) {
      // The flag is read as the read is sent, in the same breath: only this refresh is marked.
      behind = true
      const next = hit.next = load()
      behind = false
      next.then(() => { if (held.get(key) === hit) held.set(key, { at: Date.now(), value: next }) }, () => { if (hit.next === next) hit.next = undefined })
    }
    return hit.value as Promise<T>
  }
  const value = load(), entry = { at: Date.now(), value }
  held.set(key, entry)
  value.catch(() => { if (held.get(key) === entry) held.delete(key) })
  return value
}

type Currency = { currency: string; spot_price?: string; option?: { universes?: { oi?: { current_open_interest?: string } }[] } | null }

/** Every asset with an options market on Derive, largest open interest in dollars first. */
export function listAssets(): Promise<string[]> {
  return cached('assets', 5 * 60_000, 60 * 60_000, async () => {
    const currencies = await post('get_all_currencies', {}) as Currency[]
    const size = (item: Currency) => (Number(item.spot_price) || 0)
      * (item.option?.universes ?? []).reduce((sum, universe) => sum + (Number(universe.oi?.current_open_interest) || 0), 0)
    return currencies.filter(item => item.option && /^[A-Z0-9]{1,12}$/.test(item.currency))
      .sort((a, b) => size(b) - size(a) || a.currency.localeCompare(b.currency)).map(item => item.currency)
  })
}

/** An asset's option dates and its trading rules, from one read of its instrument list. */
export function readAsset(asset: string): Promise<{ expiries: Expiry[]; specs: Specs | null }> {
  return cached(`asset:${asset}`, 5 * 60_000, 60 * 60_000, async () => {
    const instruments: Instrument[] = []
    for (let page = 1; page <= 10; page++) {
      const result = await post('get_all_instruments', { currency: asset, expired: false, instrument_type: 'option', page, page_size: 1000 }) as
        { instruments: Instrument[]; pagination: { num_pages: number } }
      instruments.push(...result.instruments)
      if (page >= result.pagination.num_pages) break
    }
    return { expiries: parseExpiries(instruments, Date.now()), specs: parseSpecs(instruments) }
  })
}

/** One expiry's option tickers. Up to two minutes old on the first paint: the browser's socket brings the page current within a second. */
export function readTickers(asset: string, expiry: Expiry): Promise<Tickers> {
  return cached(`tickers:${asset}:${expiry.date}`, 10_000, 120_000, async () =>
    slim((await post('get_tickers', { instrument_type: 'option', currency: asset, expiry_date: expiry.date }) as { tickers: Tickers }).tickers))
}
