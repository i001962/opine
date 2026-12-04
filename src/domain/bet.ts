import { formatPrice, type RangeBin } from './ranges'

// ponytail: a range the market prices at nothing still costs something to buy; a tenth of a point stands in until
// the engine prices legs off the real book.
const FLOOR = 0.001

/**
 * Profit or loss per range for a stake behind the user's shape: the payout in each range grows with how much more
 * chance the user gives it than the market does, and the stake is sized so the worst range loses exactly `amount`.
 * Only buys, at the market's own prices, before fees and spread. Null when the shapes agree or the amount is not positive.
 */
export function bet(market: readonly number[], mine: readonly number[], amount: number): number[] | null {
  if (!(amount > 0) || !Number.isFinite(amount)) return null
  const ratio = market.map((share, index) => Math.max(0, mine[index] ?? 0) / Math.max(share, FLOOR))
  const least = Math.min(...ratio)
  const cost = market.reduce((sum, share, index) => sum + share * (ratio[index] - least), 0)
  if (!(cost > 1e-6)) return null
  return ratio.map(value => amount / cost * (value - least) - amount)
}

/** Where a position ends in profit, in words: "$1,300 to $1,550", "below $1,200", "above $2,000". */
export function profitRegions(ranges: readonly RangeBin[], pnl: readonly number[]): string {
  const runs: { lower: number | null; upper: number | null }[] = []
  ranges.forEach((range, index) => {
    if (!(pnl[index] > 0)) return
    const last = runs.at(-1)
    if (last && last.upper === range.lower) last.upper = range.upper
    else runs.push({ lower: range.lower, upper: range.upper })
  })
  return runs.map(run => run.lower === null ? `below ${formatPrice(run.upper!)}` : run.upper === null ? `above ${formatPrice(run.lower)}`
    : `${formatPrice(run.lower)} to ${formatPrice(run.upper)}`).join(', ')
}
