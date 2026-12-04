import type { OptionQuote } from './implied'
import { rangeEdges, type PriceCurve, type RangeBin } from './ranges'

/** One listed option as the book shows it now. Prices are USD per contract; 0 means that side is empty. */
export type BookOption = OptionQuote & { name: string; bid: number; ask: number; bidSize: number; askSize: number; mark: number }

/** An asset's trading rules, from Derive's instrument list. */
export type Specs = { tick: number; step: number; minimum: number; baseFee: number; takerRate: number; makerRate: number; feeCap: number }

/** A payoff at expiry that is straight between strikes: its value at each. */
export type Knot = { strike: number; value: number }

export type Leg = {
  option: BookOption
  side: 'buy' | 'sell'
  amount: number
  /** Limit price per contract. */
  price: number
  fee: number
  /** The order is larger than the size the book shows at this price. */
  thin: boolean
}

export type Prepared = {
  legs: Leg[]
  /** Paid for bought legs less received for sold legs. */
  premium: number
  fees: number
  cost: number
  maxLoss: number
  /** Infinity when the payoff keeps rising past the last strike. */
  maxProfit: number
  /** Profit or loss at expiry, after cost, if every leg fills. */
  pnl: (price: number) => number
  /** Where it ends in profit; null is an open end (down to zero, or up without limit). */
  regions: { from: number | null; to: number | null }[]
}

export type Refusal = { refused: 'small' | 'unpriced' | 'agrees' | 'needs-selling' }

// ponytail: a range the market prices at nothing still costs something; a tenth of a point stands in for it.
const FLOOR = 0.001

/**
 * The payoff the user's shape asks for, up to scale: at each strike, how much more chance the user gives the ranges
 * beside it than the market does, with the least favoured strike at zero. Paying in proportion to the disagreement
 * spreads the stake along the whole shape; putting it all on the single best range would maximise the expected payout
 * and ignore the rest of what was drawn.
 */
export function targetAtStrikes(ranges: readonly RangeBin[], market: readonly number[], mine: readonly number[]): Knot[] {
  const ratio = market.map((share, index) => Math.max(0, mine[index] ?? 0) / Math.max(share, FLOOR))
  const values = rangeEdges(ranges).map((_, index) => (ratio[index] + ratio[index + 1]) / 2)
  const least = Math.min(...values)
  return rangeEdges(ranges).map((strike, index) => ({ strike, value: values[index] - least }))
}

/** The largest payoff below the target that never bends downward: the part of it that needs no option sold. */
export function lowerHull(knots: readonly Knot[]): Knot[] {
  const hull: Knot[] = []
  for (const knot of knots) {
    while (hull.length >= 2) {
      const a = hull[hull.length - 2], b = hull[hull.length - 1]
      if ((b.value - a.value) * (knot.strike - a.strike) < (knot.value - a.value) * (b.strike - a.strike)) break
      hull.pop()
    }
    hull.push(knot)
  }
  return hull
}

/**
 * The options whose payoff is the knots' payoff: zero at the lowest knot, calls at and above it, puts at and below it,
 * each sized by how much the slope changes at its strike (positive buys, negative sells). `closed` flattens the payoff
 * past the outermost strikes, which sells the last option on each side; open, it keeps its last slope.
 */
export function decompose(knots: readonly Knot[], closed: boolean): { strike: number; type: 'C' | 'P'; units: number }[] {
  const pivot = knots.reduce((best, knot, index) => knot.value < knots[best].value ? index : best, 0)
  const legs: { strike: number; type: 'C' | 'P'; units: number }[] = []
  for (const [type, step] of [['C', 1], ['P', -1]] as const) {
    let before = 0
    for (let index = pivot; index >= 0 && index < knots.length; index += step) {
      const next = knots[index + step]
      const after = next ? (next.value - knots[index].value) / Math.abs(next.strike - knots[index].strike) : closed ? 0 : before
      if (Math.abs(after - before) > 1e-12) legs.push({ strike: knots[index].strike, type, units: after - before })
      before = after
    }
  }
  return legs
}

const intrinsic = (type: 'C' | 'P', strike: number, price: number) => Math.max(0, type === 'C' ? price - strike : strike - price)

/** What an option is worth at expiry on average under a distribution of the price. */
export function expectedPayoff(curve: PriceCurve, type: 'C' | 'P', strike: number): number {
  let sum = 0
  for (let index = 0; index < 400; index++) sum += intrinsic(type, strike, curve.quantile((index + .5) / 400))
  return sum / 400
}

/** The vol a price on this option stands for, read off the line through its bid, mark and ask. 0 if fewer than two are known. */
export function volAtPrice(option: BookOption, price: number): number {
  const anchors = [[option.bid, option.bidIv], [option.mark, option.markIv], [option.ask, option.askIv]]
    .filter(([at, iv]) => at > 0 && iv > 0).sort((a, b) => a[0] - b[0])
  if (anchors.length < 2) return 0
  const upper = Math.max(1, anchors.findIndex(([at]) => at >= price) < 0 ? anchors.length - 1 : anchors.findIndex(([at]) => at >= price))
  const [[lowAt, lowIv], [highAt, highIv]] = [anchors[upper - 1], anchors[upper]]
  return highAt > lowAt ? lowIv + (Math.min(highAt, Math.max(lowAt, price)) - lowAt) / (highAt - lowAt) * (highIv - lowIv) : lowIv
}

/**
 * The orders that build the knots' payoff for `amount` dollars, fees included, or why there are none.
 * Take buys at the ask and sells at the bid, now. Rest only buys, at `limit` (the user's own price for the option, kept
 * below the ask so it waits on the book), which is why it is built from the part of the payoff that needs no selling.
 * Strikes drop out when they cannot be priced, when their order would be under Derive's minimum, or when the flat fee
 * per order would take more than a twentieth of the stake (six orders at most).
 */
export function prepare({ knots, book, specs, spot, amount, mode, limit }: {
  knots: readonly Knot[]
  book: readonly BookOption[]
  specs: Specs
  spot: number
  amount: number
  mode: 'take' | 'rest'
  /** Rest: the price to post a buy at; 0 if the option should not be bought. */
  limit?: (option: BookOption) => number
}): Prepared | Refusal {
  if (!(amount > 0) || !Number.isFinite(amount)) return { refused: 'small' }
  const take = mode === 'take'
  const find = (strike: number, type: 'C' | 'P') => book.find(option => option.strike === strike && option.type === type)
  const buyAt = (option: BookOption) => take ? option.ask : limit?.(option) ?? 0
  const priced = (option?: BookOption) => !!option && (take ? option.ask > 0 && option.bid > 0 : buyAt(option) >= specs.tick)
  const steps = (value: number) => Math.round(value / specs.step)
  // ponytail: at most six orders, fewer when their flat fees would pass a twentieth of the stake; the weakest bends go first.
  const most = Math.min(6, Math.max(2, Math.floor(amount * .05 / specs.baseFee)))
  const shaped = (points: readonly Knot[]) => take ? [...points] : lowerHull(points)
  const spread = (points: readonly Knot[]) => Math.max(...points.map(knot => knot.value)) - Math.min(...points.map(knot => knot.value))
  if (!(spread(knots) > 1e-9)) return { refused: 'agrees' }

  let points = shaped(knots)
  let budget = amount
  for (let guard = 0; guard < 200; guard++) {
    if (points.length < 2 || !(spread(points) > 1e-9)) return { refused: take ? 'unpriced' : 'needs-selling' }
    const without = (strike: number) => shaped(points.filter(knot => knot.strike !== strike))
    const pivot = points.reduce((best, knot, index) => knot.value < points[best].value ? index : best, 0)
    const unpriced = points.find((knot, index) => (index >= pivot && index < points.length - (take ? 0 : 1) && pivot < points.length - 1 && !priced(find(knot.strike, 'C')))
      || (index <= pivot && index >= (take ? 0 : 1) && pivot > 0 && !priced(find(knot.strike, 'P'))))
    if (unpriced) { points = without(unpriced.strike); continue }

    const units = decompose(points, take)
    if (units.length > most) {
      const weakest = units.filter(leg => leg.strike !== points[pivot].strike).sort((a, b) => Math.abs(a.units) - Math.abs(b.units))[0]
      if (weakest) { points = without(weakest.strike); continue }
    }
    const rate = take ? specs.takerRate : specs.makerRate
    const quoted = units.map(leg => {
      const option = find(leg.strike, leg.type)!
      const price = leg.units > 0 ? buyAt(option) : option.bid
      return { ...leg, option, price, perContract: Math.min(rate * spot, specs.feeCap * price) }
    })
    const fixed = specs.baseFee * quoted.length
    const perUnit = quoted.reduce((sum, leg) => sum + leg.units * leg.price + Math.abs(leg.units) * leg.perContract, 0)
    if (budget <= fixed) return { refused: 'small' }
    if (!(perUnit > 0)) return { refused: 'unpriced' }
    const scale = (budget - fixed) / perUnit

    // Whole steps of the contract size. When the payoff is closed, the outermost option on each side takes whatever
    // size makes the others net to zero, so rounding can never leave the position short past the last strike.
    const sized = quoted.map(leg => ({ ...leg, count: steps(leg.units * scale) }))
    if (take) for (const type of ['C', 'P'] as const) {
      const side = sized.filter(leg => leg.type === type)
      const last = side.at(-1)
      if (last) last.count = -side.slice(0, -1).reduce((sum, leg) => sum + leg.count, 0)
    }
    const short = sized.filter(leg => Math.abs(leg.count) * specs.step < specs.minimum - 1e-9).sort((a, b) => Math.abs(a.count) - Math.abs(b.count))[0]
    if (short) {
      if (points.length <= 2) return { refused: 'small' }
      points = without(short.strike)
      continue
    }

    const legs: Leg[] = sized.map(leg => {
      const size = Number((Math.abs(leg.count) * specs.step).toFixed(8))
      const side = leg.count > 0 ? 'buy' as const : 'sell' as const
      return { option: leg.option, side, amount: size, price: leg.price, fee: specs.baseFee + size * leg.perContract,
        thin: take && size > (side === 'buy' ? leg.option.askSize : leg.option.bidSize) }
    })
    const premium = legs.reduce((sum, leg) => sum + (leg.side === 'buy' ? 1 : -1) * leg.amount * leg.price, 0)
    const fees = legs.reduce((sum, leg) => sum + leg.fee, 0)
    const cost = premium + fees
    // Rounding to whole steps can land a little over the amount; shave the stake until it does not.
    if (cost > amount + 1e-9) { budget *= .99; continue }

    const payoff = (price: number) => legs.reduce((sum, leg) => sum + (leg.side === 'buy' ? 1 : -1) * leg.amount * intrinsic(leg.option.type, leg.option.strike, price), 0)
    const pnl = (price: number) => payoff(price) - cost
    const strikes = [...new Set(legs.map(leg => leg.option.strike))].sort((a, b) => a - b)
    const rising = legs.reduce((sum, leg) => sum + (leg.option.type === 'C' ? (leg.side === 'buy' ? 1 : -1) * leg.amount : 0), 0) > 1e-9
    // The payoff is straight between these prices, so its extremes and its break-evens lie on them or between them.
    const marks = [0, ...strikes, strikes[strikes.length - 1] * 2]
    const regions: Prepared['regions'] = []
    marks.forEach((at, index) => {
      const here = pnl(at), before = index ? pnl(marks[index - 1]) : here
      const crossing = index && (here > 0) !== (before > 0) ? marks[index - 1] + (0 - before) / (here - before) * (at - marks[index - 1]) : null
      if (here > 0 && !(before > 0 && index)) regions.push({ from: index ? crossing : null, to: null })
      else if (!(here > 0) && before > 0 && index) regions[regions.length - 1].to = crossing
    })
    return {
      legs, premium, fees, cost, pnl, regions,
      maxLoss: -Math.min(...marks.map(pnl)),
      maxProfit: rising ? Infinity : Math.max(...marks.map(pnl)),
    }
  }
  return { refused: 'unpriced' }
}
