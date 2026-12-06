import { cdf, fitMetalog, pdf, quantile, validateCoefficients, type Coefficients } from './distribution'

/** Range helpers from Metalog's `ranges.ts`, with prices in place of percentage changes. */
export type RangeBin = {
  tierId: number
  /** null means the range includes the entire lower or upper tail. */
  lower: number | null
  upper: number | null
  label: string
}

export function formatPrice(value: number): string {
  if (!Number.isFinite(value)) throw new Error('Price must be finite.')
  // Whole dollars for large prices, cents for mid ones, four significant digits below a dollar (PUMP trades near $0.003).
  const size = Math.abs(value)
  return `$${value.toLocaleString('en-US', size >= 1000 ? { maximumFractionDigits: 0 } : size >= 1 ? { maximumFractionDigits: 2 } : { maximumSignificantDigits: 4 })}`
}

/** Contiguous ranges with open ends from increasing cutoffs. */
export function rangesFromBoundaries(boundaries: readonly number[]): RangeBin[] {
  const count = boundaries.length + 1
  return Array.from({ length: count }, (_, index) => {
    const lower = index === 0 ? null : boundaries[index - 1]
    const upper = index === count - 1 ? null : boundaries[index]
    const label = lower === null ? `Below ${formatPrice(upper!)}`
      : upper === null ? `${formatPrice(lower)} or more`
        : `${formatPrice(lower)} to ${formatPrice(upper)}`
    return { tierId: index + 1, lower, upper, label }
  })
}

export function binForOutcome(ranges: readonly RangeBin[], outcome: number): RangeBin {
  if (!Number.isFinite(outcome)) throw new Error('Outcome must be finite.')
  const bin = ranges.find(range => (range.lower === null || outcome >= range.lower)
    && (range.upper === null || outcome < range.upper))
  if (!bin) throw new Error('No range covers this outcome.')
  return bin
}

/** The edges between ranges, low to high: where "at or above" questions can be answered exactly. */
export function rangeEdges(ranges: readonly RangeBin[]): number[] {
  return [...new Set(ranges.flatMap(range => [range.lower, range.upper]).filter((edge): edge is number => edge !== null))].sort((a, b) => a - b)
}

/** The share of outcomes at or above an edge: every range that starts at or past it. */
export function shareAtOrAbove(ranges: readonly RangeBin[], shares: readonly number[], edge: number): number {
  return ranges.reduce((sum, range, index) => range.lower !== null && range.lower >= edge ? sum + (shares[index] ?? 0) : sum, 0)
}

/** A smooth distribution over positive prices. */
export type PriceCurve = {
  cdf: (price: number) => number
  quantile: (p: number) => number
  /** How likely a price is, per dollar: the metalog density on log price, divided by the price. */
  density: (price: number) => number
}

/**
 * How far the curve may sit from the book's cumulative share at any range edge. Within CURVE_TOLERANCE it follows the
 * bars closely (strike-by-strike noise is 3 to 4 points on far-dated books). Up to LOOSEST_CURVE it is an
 * approximation: good enough to draw on, since the bars stay the record and answers at an edge come from the shares.
 * Past that the bars have no shape a curve can stand for. Measured live on 2026-12-04 over 64 markets: 58 within 0.05,
 * five between 0.05 and 0.08, one (a broken book) at 0.26.
 */
export const CURVE_TOLERANCE = 0.05
export const LOOSEST_CURVE = 0.12

/**
 * A smooth curve through the cumulative share at each range edge. The metalog is fitted to the logarithm of price, so
 * the curve has no chance below zero and a long right tail, as prices do. Null when no curve comes within
 * LOOSEST_CURVE of the bars.
 */
export function curveFromShares(ranges: readonly RangeBin[], shares: readonly number[]): PriceCurve | null {
  const fit = fitShares(ranges, shares)
  return fit && priceCurve(fit)
}

/** The distribution of price whose logarithm follows these metalog coefficients. */
export function priceCurve(fit: Coefficients): PriceCurve {
  return {
    cdf: price => price > 0 ? cdf(fit, Math.log(price)) : 0,
    quantile: probability => Math.exp(quantile(fit, probability)),
    density: price => price > 0 ? pdf(fit, Math.log(price)) / price : 0,
  }
}

/** A curve moved and stretched: every price multiplied by `times`, and the spread around the median scaled by `spread`. */
export function reshape(fit: Coefficients, times: number, spread: number): Coefficients {
  return fit.map((value, index) => index === 0 ? value + Math.log(times) : value * spread) as unknown as Coefficients
}

/**
 * The user's share at or above a price: the market's own answer at the price the user's curve puts at the same point of
 * the market curve. One monotone map of the market's distribution, so the answers always form a distribution, and an
 * untouched shape agrees with the market exactly even though the market curve only approximates the bars.
 */
export function movedShareAtOrAbove(ranges: readonly RangeBin[], shares: readonly number[], market: PriceCurve, mine: PriceCurve, price: number): number {
  const p = Math.min(1 - 1e-9, Math.max(1e-9, mine.cdf(price)))
  return smoothShareAtOrAbove(ranges, shares, market.cdf, market.quantile(p))
}

/**
 * A curve with one tail pulled: the price that 90% of outcomes fall below (right) or 10% (left) is multiplied by
 * `times`, while the median and the other tail's 10% or 90% price stay where they are. This is the metalog's third
 * term, its lean, with enough of the second to hold the far side still. Null if the result is not a valid curve.
 */
export function lean(fit: Coefficients, side: 'left' | 'right', times: number): Coefficients | null {
  const reach = Math.log(times) / Math.log(9)
  const next = fit.map((value, index) => index === 1 ? value + (side === 'right' ? reach : -reach) / 2 : index === 2 ? value + reach / .8 : value)
  try { return validateCoefficients(next) } catch { return null }
}

/**
 * A curve stretched toward one side: its median is multiplied by `times` and that side's tail moves twice as far,
 * while the other side's 10% or 90% price stays where it is. The metalog's first two terms: the centre moves and the
 * width pays for it. Away from that side the curve narrows instead, by less and less: its width eases toward zero
 * and never gets there, so the curve never snaps. Null if the result is not a valid curve.
 */
export function tilt(fit: Coefficients, side: 'left' | 'right', times: number): Coefficients | null {
  const toward = side === 'left' ? -1 : 1, asked = toward * Math.log(times) / Math.log(9)
  const wider = asked < 0 ? fit[1] * Math.expm1(asked / fit[1]) : asked, shift = toward * wider * Math.log(9)
  try { return validateCoefficients(fit.map((value, index) => index === 0 ? value + shift : index === 1 ? value + wider : value)) } catch { return null }
}

/** How tall a curve stands at its median: the reciprocal of this is its density there, on the log-price axis. */
export const middleSlope = (fit: Coefficients) => 4 * fit[1] + fit[3]

/**
 * A curve whose middle stands `times` as tall while its median and the prices that 10% and 90% of outcomes fall
 * below stay where they are: pointier with longer far tails, or flatter with fuller shoulders. This is the metalog's
 * fourth term, with enough of the second to hold those two prices. A change too large to be a valid curve goes as far
 * as it validly can, so a gesture slows to a stop instead of doing nothing.
 */
export function peak(fit: Coefficients, times: number): Coefficients {
  const hold = .4 / Math.log(9)
  const at = (by: number) => {
    const more = middleSlope(fit) * (1 / by - 1) / (1 - 4 * hold)
    const next = fit.map((value, index) => index === 1 ? value - hold * more : index === 3 ? value + more : value)
    // ponytail: a leaning curve flattened right up to the validator's edge grows a cliff on one side, so flattening
    // stops at twice that margin. A measure of the shape itself (one hump, no cliff) would be the real rule.
    if (more > 0 && next[1] < 1.5 * Math.abs(next[2])) return null
    try { return validateCoefficients(next) } catch { return null }
  }
  // ponytail: the validator is a sufficient test, so some honest shapes are out of reach; an exact one widens this.
  const asked = at(times)
  if (asked) return asked
  // Narrowed all the way to the edge, so the curve arrives there smoothly and then holds still.
  let near = 1, far = times
  for (let step = 0; step < 30; step++) { const middle = Math.sqrt(near * far); if (at(middle)) near = middle; else far = middle }
  return at(near) ?? fit
}

/** The coefficients behind `curveFromShares`. */
export function fitShares(ranges: readonly RangeBin[], shares: readonly number[], loosest = LOOSEST_CURVE): Coefficients | null {
  const total = shares.reduce((sum, share) => sum + share, 0)
  const edges = rangeEdges(ranges)
  if (!(total > 0) || edges.some(edge => !(edge > 0))) return null
  const p = edges.map(edge => 1 - shareAtOrAbove(ranges, shares, edge) / total)
  const logs = edges.map(Math.log)
  // Weight each edge by the bars beside it, so the busy middle is matched and the empty tails cannot pull it flat.
  const slope = (index: number) => index < 0 || index >= edges.length - 1 ? 0 : (p[index + 1] - p[index]) / (logs[index + 1] - logs[index])
  const fit = fitMetalog(logs.map((value, index) => ({ p: p[index], value, weight: (slope(index - 1) + slope(index)) / 2 })))
  return fit && curveGap(ranges, shares, fit) <= loosest ? fit : null
}

/** The largest gap between a curve and the book's cumulative share at any range edge. */
export function curveGap(ranges: readonly RangeBin[], shares: readonly number[], fit: Coefficients): number {
  const total = shares.reduce((sum, share) => sum + share, 0), curve = priceCurve(fit)
  return Math.max(...rangeEdges(ranges).map(edge => Math.abs(curve.cdf(edge) - (1 - shareAtOrAbove(ranges, shares, edge) / total))))
}

/** Share at or above any value: exact at range edges, spread within a range by a smooth curve's shape (a CDF). */
export function smoothShareAtOrAbove(ranges: readonly RangeBin[], shares: readonly number[], curve: (value: number) => number, outcome: number): number {
  const total = shares.reduce((sum, share) => sum + share, 0)
  if (!(total > 0)) return 0
  const bin = binForOutcome(ranges, outcome)
  const lower = bin.lower ?? -Infinity, upper = bin.upper ?? Infinity
  const atLower = curve(lower), atUpper = curve(upper)
  const inside = atUpper - atLower > 1e-12 ? (atUpper - curve(outcome)) / (atUpper - atLower)
    : Number.isFinite(lower) && Number.isFinite(upper) ? (upper - outcome) / (upper - lower) : 0.5
  return (shareAtOrAbove(ranges, shares, upper) + shares[ranges.indexOf(bin)] * inside) / total
}

/** The chance the price ends below `price` and above it, as the chart reads it: exact at each strike, the curve's shape between. */
export function chanceEitherSide(ranges: readonly RangeBin[], shares: readonly number[], curve: PriceCurve, price: number): { below: string; above: string } {
  const above = smoothShareAtOrAbove(ranges, shares, curve.cdf, price)
  return { below: formatChance(1 - above), above: formatChance(above) }
}
/** The chance the price ends inside any of these stretches: by the market, and by a person's own curve when they have one. */
export function chanceWithin(stretches: readonly { from: number | null; to: number | null }[], ranges: readonly RangeBin[], shares: readonly number[], curve: PriceCurve,
  mine?: (price: number | null, open: number) => number): { market: string; mine?: string } {
  const market = (price: number | null, open: number) => price === null ? open : smoothShareAtOrAbove(ranges, shares, curve.cdf, price)
  const within = (above: typeof market) => formatChance(stretches.reduce((sum, stretch) => sum + above(stretch.from, 1) - above(stretch.to, 0), 0))
  return { market: within(market), mine: mine && within(mine) }
}
/** The price the chart reads as an even chance either way, searched between two prices. */
export function middlePrice(ranges: readonly RangeBin[], shares: readonly number[], curve: PriceCurve, low: number, high: number): number {
  for (let step = 0; step < 40; step++) {
    const middle = (low + high) / 2
    if (smoothShareAtOrAbove(ranges, shares, curve.cdf, middle) > .5) low = middle; else high = middle
  }
  return (low + high) / 2
}
/** A chance as a whole percent, with the ends kept honest: never 0% or 100% for something that can happen. */
export const formatChance = (share: number) => share < .005 ? 'under 1%' : share > .995 ? 'over 99%' : `${Math.round(share * 100)}%`

/** The plot runs past the outermost strikes to where the curve leaves this much chance, at most this share of the strike span. */
const TAIL_CHANCE = .005, TAIL_REACH = .25

/** A curve as 300 short steps of chance per dollar across the plot. */
export function densityLine(curve: PriceCurve, low: number, high: number): { lower: number; upper: number; density: number }[] {
  return Array.from({ length: 300 }, (_, index) => {
    const lower = low + (high - low) * index / 300, upper = low + (high - low) * (index + 1) / 300
    return { lower, upper, density: (curve.cdf(upper) - curve.cdf(lower)) / (upper - lower) }
  })
}

/** What a chart of these shares draws: the price span, a bar per range, the fitted curve, and the tallest of them. */
export function plotOf(ranges: readonly RangeBin[], shares: readonly number[], frame?: { low: number; high: number }) {
  const edges = rangeEdges(ranges), first = edges[0], last = edges[edges.length - 1]
  const fit = fitShares(ranges, shares), curve = fit && priceCurve(fit)
  // A price has no overflow bucket: its tails run on, down to zero and up without limit. With a curve the axis follows
  // them past the outermost strikes; without one the tails have no shape to draw and stay off the plot.
  const reach = (last - first) * TAIL_REACH
  // Snapped outward to a twentieth of the strike span, so the axis holds still while a live curve breathes, and always
  // at least one such step past the outermost strikes, so each tail has room for its bar.
  const step = (last - first) / 20
  // A live chart passes the frame of its first curve back in, so the axis and its labels do not move at all, even on a tick no curve fits.
  const low = frame ? frame.low : curve ? Math.max(0, first - reach, Math.floor(Math.min(first - step, curve.quantile(TAIL_CHANCE)) / step) * step) : first
  const high = frame ? frame.high : curve ? Math.min(last + reach, Math.ceil(Math.max(last + step, curve.quantile(1 - TAIL_CHANCE)) / step) * step) : last
  // A tail bar spreads the part of the tail's exact share that the curve places on the plot.
  const bars = ranges.flatMap((range, index) => {
    const from = range.lower ?? low, to = range.upper ?? high
    if (!(to > from)) return []
    const whole = curve ? curve.cdf(range.upper ?? Infinity) - curve.cdf(range.lower ?? 0) : 0
    const shown = range.lower !== null && range.upper !== null ? 1 : whole > 0 ? (curve!.cdf(to) - curve!.cdf(from)) / whole : 0
    return [{ range, from, to, share: shares[index], density: shares[index] * shown / (to - from), tail: range.lower === null || range.upper === null }]
  })
  const line = curve && densityLine(curve, low, high)
  const marketPeak = Math.max(...bars.map(bar => bar.density), ...(line ?? []).map(bucket => bucket.density)) || 1
  return { edges, fit, curve, low, high, bars, line, marketPeak }
}
