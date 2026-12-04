import { rangesFromBoundaries, type RangeBin } from './ranges'

/** One option's implied vols as decimals (0.7 is 70%); 0 means that side is missing. */
export type OptionQuote = { strike: number; type: 'C' | 'P'; bidIv: number; askIv: number; markIv: number; name?: string }

export type Chain = {
  /** Forward price for the expiry. */
  forward: number
  /** Index (spot) price now. */
  spot: number
  /** Time to expiry in years, measured from the quotes' own timestamp. */
  years: number
  quotes: OptionQuote[]
}

export type Implied = {
  ranges: RangeBin[]
  /** Probability per range, summing to 1. */
  shares: number[]
  /** Strikes with a usable vol, and how many of them are quoted on both sides of the book. */
  strikes: number
  quoted: number
  /** Strikes whose raw chance was moved to keep the cumulative chance from falling. */
  repaired: number
  /** How far the book's best bid and best ask sit from the vol used, in vol (0.02 is 2 points): the median over strikes quoted on both sides. */
  slack: { below: number; above: number }
}

const TAIL = 0.005

/**
 * Orders markets from the most orderly book to the least: more strikes quoted on both sides and fewer that had to be
 * repaired first, then the tighter gap between bids and asks. Negative when `a` is the more orderly.
 */
export function byOrderliness(a: Implied, b: Implied): number {
  const sound = (item: Implied) => (item.quoted - item.repaired) / item.strikes
  return sound(b) - sound(a) || (a.slack.below + a.slack.above) - (b.slack.below + b.slack.above)
}

/**
 * The distribution option prices imply (Breeden-Litzenberger): the chance of ending above a strike is minus the slope
 * of the call price across strikes. With a vol per strike that is N(d2) − F * n(d1) * √T * dσ/dK, in forward terms.
 * `keep` pins the outermost strikes shown to an earlier result's range edges, so a live chart's axis holds still.
 * `shift` moves every strike's vol by the same amount: with `slack` it gives the narrowest and widest shapes the book's
 * bids and asks typically allow. Bids and asks are too ragged strike by strike to difference directly.
 */
export function impliedDistribution(chain: Chain, keep?: readonly number[], shift = 0): Implied {
  const { forward, years } = chain
  if (!(forward > 0) || !Number.isFinite(forward)) throw new Error('The forward price is missing.')
  if (!(years > 0) || !Number.isFinite(years)) throw new Error('This expiry has settled.')

  const byStrike = new Map<number, OptionQuote[]>()
  for (const quote of chain.quotes) {
    if (quote.strike > 0 && Number.isFinite(quote.strike)) byStrike.set(quote.strike, [...byStrike.get(quote.strike) ?? [], quote])
  }
  const points = [...byStrike.entries()].sort(([a], [b]) => a - b).flatMap(([strike, quotes]) => {
    // A call and a put at one strike share one vol (put-call parity), so both books bound it. If they contradict each
    // other, the out-of-the-money side has the tighter market and decides alone.
    const otm = quotes.filter(quote => quote.type === (strike < forward ? 'P' : 'C'))
    const point = vol(quotes) ?? vol(otm.length ? otm : quotes)
    return point ? [{ strike, ...point }] : []
  })
  if (points.length < 3) throw new Error('Too few strikes have prices to show a distribution.')
  const median = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0
  const twoSided = points.filter(point => point.quoted)
  const slack = { below: median(twoSided.map(point => point.iv - point.bid)), above: median(twoSided.map(point => point.ask - point.iv)) }
  for (const point of points) point.iv = Math.max(.01, point.iv + shift)

  const root = Math.sqrt(years)
  const raw = points.map((point, index) => {
    const skew = slopeAt(points.map(item => item.strike), points.map(item => item.iv), index)
    const d1 = (Math.log(forward / point.strike) + point.iv * point.iv * years / 2) / (point.iv * root)
    const above = normalCdf(d1 - point.iv * root) - forward * normalPdf(d1) * root * skew
    return Math.min(1, Math.max(0, 1 - above))
  })
  const cumulative = nonDecreasing(raw)
  const repaired = cumulative.filter((p, index) => Math.abs(p - raw[index]) > 1e-9).length

  // Strikes far in the tails fold into the open ends, so the chart is not mostly empty.
  const first = cumulative.findIndex(p => p >= TAIL), last = cumulative.findLastIndex(p => p <= 1 - TAIL)
  const kept = (keep ?? []).length >= 2 ? [points.findIndex(point => point.strike === keep![0]), points.findIndex(point => point.strike === keep!.at(-1))] : []
  const [from, to] = kept.length && kept[0] >= 0 && kept[1] > kept[0] ? kept
    : first >= 0 && last - first >= 1 ? [first, last] : [0, points.length - 1]
  const edges = points.slice(from, to + 1).map(point => point.strike)
  const at = cumulative.slice(from, to + 1)
  return {
    ranges: rangesFromBoundaries(edges),
    shares: [at[0], ...at.slice(1).map((p, index) => p - at[index]), 1 - at[at.length - 1]],
    strikes: points.length,
    quoted: points.filter(point => point.quoted).length,
    repaired,
    slack,
  }
}

/** The shares per range if these options' best bids stood at these vols: how orders resting on the book move the shape. Null if it cannot be read on the same ranges. */
export function sharesWithBids(chain: Chain, keep: readonly number[], bids: Readonly<Record<string, number>>): number[] | null {
  try {
    const { ranges, shares } = impliedDistribution({ ...chain, quotes: chain.quotes.map(quote => {
      // A bid resting under the ask cannot stand for more vol than the ask does, whatever the conversion's rounding says.
      const bid = bids[quote.name ?? ''] ?? 0
      return { ...quote, bidIv: Math.max(quote.bidIv, quote.askIv > 0 ? Math.min(bid, quote.askIv) : bid) }
    }) }, keep)
    return ranges.length === keep.length + 1 ? shares : null
  } catch { return null }
}

/** The slope at one point of an unevenly spaced grid: the three-point derivative inside, a one-sided difference at the ends. */
function slopeAt(xs: readonly number[], ys: readonly number[], index: number): number {
  if (index === 0 || index === xs.length - 1) {
    const other = index === 0 ? 1 : index - 1
    return (ys[other] - ys[index]) / (xs[other] - xs[index])
  }
  const left = xs[index] - xs[index - 1], right = xs[index + 1] - xs[index]
  return -right / (left * (left + right)) * ys[index - 1] + (right - left) / (left * right) * ys[index] + left / (right * (left + right)) * ys[index + 1]
}

/**
 * The closest non-decreasing sequence (pool adjacent violators): a run that falls is replaced by its average, so one
 * stray quote flattens its neighbors and nothing further.
 */
function nonDecreasing(values: readonly number[]): number[] {
  const blocks: { sum: number; count: number }[] = []
  for (const value of values) {
    blocks.push({ sum: value, count: 1 })
    while (blocks.length > 1 && blocks.at(-2)!.sum / blocks.at(-2)!.count > blocks.at(-1)!.sum / blocks.at(-1)!.count) {
      const last = blocks.pop()!
      blocks.at(-1)!.sum += last.sum
      blocks.at(-1)!.count += last.count
    }
  }
  return blocks.flatMap(block => Array<number>(block.count).fill(block.sum / block.count))
}

/**
 * Derive's mark vol held inside the book's best bid and ask: a quote moves the estimate only as far as it rules the mark out.
 * A plain bid/ask midpoint is unusable here; far-dated quotes are 20 to 30 vol points wide and the midpoint is noise.
 * Null when there is no vol at all, or the quotes cross.
 */
function vol(quotes: readonly OptionQuote[]): { iv: number; quoted: boolean; bid: number; ask: number } | null {
  const positive = (values: number[]) => values.filter(value => value > 0 && Number.isFinite(value))
  const bid = Math.max(0, ...positive(quotes.map(quote => quote.bidIv)))
  const ask = Math.min(Infinity, ...positive(quotes.map(quote => quote.askIv)))
  if (bid > ask) return null
  const quoted = bid > 0 && ask < Infinity
  const mark = positive(quotes.map(quote => quote.markIv))[0] ?? (quoted ? (bid + ask) / 2 : 0)
  const iv = Math.min(Math.max(mark, bid), ask)
  return iv > 0 && Number.isFinite(iv) ? { iv, quoted, bid, ask } : null
}

function normalPdf(x: number): number {
  return Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI)
}

/** Abramowitz and Stegun 7.1.26, absolute error under 1e-7. */
export function normalCdf(x: number): number {
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2)
  const erf = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x / 2)
  return x >= 0 ? (1 + erf) / 2 : (1 - erf) / 2
}
