import { normalCdf, type OptionQuote } from './implied'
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

/**
 * How far the book may move against a Take between the quote the user reads and the moment they press: the stake is
 * sized this much under the amount, and the orders are not sent if the book has run past it.
 */
export const SLIPPAGE = 0.02

/**
 * What the same orders would cost on the book as it stands now: buys at the ask, sells at the bid, fees included.
 * Null when an order has nothing to trade against, which is how an emptied book shows up.
 */
export function costNow(legs: readonly Leg[], book: readonly BookOption[], specs: Specs, spot: number): number | null {
  let cost = 0
  for (const leg of legs) {
    const option = book.find(item => item.name === leg.option.name)
    const price = !option ? 0 : leg.side === 'buy' ? option.ask : option.bid
    if (!(price >= specs.tick) || leg.amount > (leg.side === 'buy' ? option!.askSize : option!.bidSize) && !leg.thin) return null
    cost += (leg.side === 'buy' ? 1 : -1) * leg.amount * price + specs.baseFee + leg.amount * Math.min(specs.takerRate * spot, specs.feeCap * price)
  }
  return cost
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
const signed = (leg: Leg) => (leg.side === 'buy' ? 1 : -1) * leg.amount

/**
 * How a set of options (amounts signed: bought positive, sold negative) ends at expiry after `cost`: the profit at any
 * price, the worst and best of it, and where it is in profit. Null if it is left short past the last strike.
 */
function outcome(held: readonly { option: BookOption; amount: number }[], cost: number): Pick<Prepared, 'pnl' | 'regions' | 'maxLoss' | 'maxProfit'> | null {
  const pnl = (price: number) => held.reduce((sum, leg) => sum + leg.amount * intrinsic(leg.option.type, leg.option.strike, price), 0) - cost
  const strikes = [...new Set(held.map(leg => leg.option.strike))].sort((a, b) => a - b)
  const last = strikes[strikes.length - 1] ?? 0
  // Past the last strike the line keeps the slope of the calls held. Rounding leaves it at zero or rising, never falling.
  const slope = held.reduce((sum, leg) => sum + (leg.option.type === 'C' ? leg.amount : 0), 0)
  if (slope < -1e-9) return null
  const rising = slope > 1e-9
  // The payoff is straight between these prices, so its extremes and break-evens lie on them or between them. The far
  // one sits past any break-even on the rising end.
  const marks = [0, ...strikes, rising ? Math.max(last * 2, last + 2 * Math.max(0, -pnl(last)) / slope) : last * 2]
  const regions: Prepared['regions'] = []
  marks.forEach((at, index) => {
    const here = pnl(at), before = index ? pnl(marks[index - 1]) : here
    const crossing = index && (here > 0) !== (before > 0) ? marks[index - 1] + (0 - before) / (here - before) * (at - marks[index - 1]) : null
    if (here > 0 && !(before > 0 && index)) regions.push({ from: index ? crossing : null, to: null })
    else if (!(here > 0) && before > 0 && index) regions[regions.length - 1].to = crossing
  })
  return { pnl, regions, maxLoss: -Math.min(...marks.map(pnl)), maxProfit: rising ? Infinity : Math.max(...marks.map(pnl)) }
}

/** What an option is worth at expiry on average under a distribution of the price. */
export function expectedPayoff(curve: PriceCurve, type: 'C' | 'P', strike: number): number {
  let sum = 0
  for (let index = 0; index < 400; index++) sum += intrinsic(type, strike, curve.quantile((index + .5) / 400))
  return sum / 400
}

/** An option's price before discounting, from its vol (Black 76). */
function black(type: 'C' | 'P', forward: number, strike: number, years: number, vol: number): number {
  const root = vol * Math.sqrt(years), d1 = (Math.log(forward / strike) + root * root / 2) / root
  const call = forward * normalCdf(d1) - strike * normalCdf(d1 - root)
  return type === 'C' ? call : call - forward + strike
}

/**
 * The vol a price on this option stands for, in Derive's own terms: the vol that prices it, shifted by whatever
 * separates Derive's mark vol from the vol that prices its mark. 0 when it cannot be found (no mark, or a price below
 * what the option is already worth).
 */
export function volAtPrice(option: BookOption, price: number, forward: number, years: number): number {
  const solve = (target: number) => {
    if (!(target > intrinsic(option.type, option.strike, forward)) || !(forward > 0) || !(years > 0)) return 0
    let low = 1e-4, high = 10
    if (black(option.type, forward, option.strike, years, high) < target) return 0
    for (let step = 0; step < 60; step++) {
      const middle = (low + high) / 2
      if (black(option.type, forward, option.strike, years, middle) < target) low = middle; else high = middle
    }
    return (low + high) / 2
  }
  const atPrice = solve(price), atMark = solve(option.mark)
  return atPrice > 0 && atMark > 0 && option.markIv > 0 ? Math.max(0, atPrice + option.markIv - atMark) : 0
}

/**
 * The user's own price for an option, to rest a buy at: its mark, moved by what their curve adds to its expected payoff
 * over the market curve's, floored to a tick and kept a tick under the ask so the order waits on the book.
 */
export function restLimit(option: BookOption, mine: PriceCurve, market: PriceCurve, tick: number): number {
  const fair = option.mark + expectedPayoff(mine, option.type, option.strike) - expectedPayoff(market, option.type, option.strike)
  return Math.floor(Math.min(fair, option.ask > 0 ? option.ask - tick : fair) / tick + 1e-9) * tick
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
  // What one contract costs to buy, or pays when sold; 0 when that cannot be done.
  const priceOf = (option: BookOption | undefined, buying: boolean) => !option ? 0 : !buying ? option.bid : take ? option.ask : Math.max(0, limit?.(option) ?? 0)
  const usable = (price: number) => price >= specs.tick
  // ponytail: at most six orders, fewer when their flat fees would pass a twentieth of the stake; the weakest bends go first.
  const most = Math.min(6, Math.max(2, Math.floor(amount * .05 / specs.baseFee)))
  const shaped = (points: readonly Knot[]) => take ? [...points] : lowerHull(points)
  const spread = (points: readonly Knot[]) => Math.max(...points.map(knot => knot.value)) - Math.min(...points.map(knot => knot.value))
  if (!(spread(knots) > 1e-9)) return { refused: 'agrees' }
  const rate = take ? specs.takerRate : specs.makerRate
  const perContract = (price: number) => Math.min(rate * spot, specs.feeCap * price)

  let points = shaped(knots)
  let budget = amount
  for (let guard = 0; guard < 300; guard++) {
    if (points.length < 2 || !(spread(points) > 1e-9)) return { refused: take ? 'unpriced' : 'needs-selling' }
    const without = (strike: number) => shaped(points.filter(knot => knot.strike !== strike))
    const pivot = points.reduce((best, knot, index) => knot.value < points[best].value ? index : best, 0)

    const units = decompose(points, take)
    // Only the orders the payoff really needs are checked: a buy needs a price to buy at, a sell needs a bid.
    const unpriced = units.find(leg => !usable(priceOf(find(leg.strike, leg.type), leg.units > 0)))
    if (unpriced) { points = without(unpriced.strike); continue }
    if (units.length > most) {
      const weakest = units.filter(leg => leg.strike !== points[pivot].strike).sort((a, b) => Math.abs(a.units) - Math.abs(b.units))[0]
      if (weakest) { points = without(weakest.strike); continue }
    }
    const fixed = specs.baseFee * units.length
    const perUnit = units.reduce((sum, leg) => {
      const price = priceOf(find(leg.strike, leg.type), leg.units > 0)
      return sum + leg.units * price + Math.abs(leg.units) * perContract(price)
    }, 0)
    if (budget <= fixed) return { refused: 'small' }
    if (!(perUnit > 0)) return { refused: 'unpriced' }
    const scale = (budget - fixed) / perUnit

    // Whole steps of the contract size. When the payoff is closed, the outermost option on each side takes whatever
    // size makes the others net to zero, so the position is never left short past the last strike.
    const sized = units.map(leg => ({ ...leg, count: Math.round(leg.units * scale / specs.step) }))
    if (take) for (const type of ['C', 'P'] as const) {
      const side = sized.filter(leg => leg.type === type)
      const last = side.at(-1)
      if (last) last.count = -side.slice(0, -1).reduce((sum, leg) => sum + leg.count, 0)
    }
    // Sides and prices are settled only now: netting can turn the outermost order from a sell into a buy.
    const orders = sized.filter(leg => leg.count !== 0).map(leg => {
      const option = find(leg.strike, leg.type)!
      return { ...leg, option, price: priceOf(option, leg.count > 0) }
    })
    const broken = orders.find(leg => !usable(leg.price))
      ?? orders.filter(leg => Math.abs(leg.count) * specs.step < specs.minimum - 1e-9).sort((a, b) => Math.abs(a.count) - Math.abs(b.count))[0]
    if (broken) {
      if (points.length <= 2) return { refused: 'small' }
      points = without(broken.strike)
      continue
    }
    if (!orders.length) return { refused: 'small' }

    const legs: Leg[] = orders.map(leg => {
      const size = Number((Math.abs(leg.count) * specs.step).toFixed(8))
      const side = leg.count > 0 ? 'buy' as const : 'sell' as const
      return { option: leg.option, side, amount: size, price: leg.price, fee: specs.baseFee + size * perContract(leg.price),
        thin: take && size > (side === 'buy' ? leg.option.askSize : leg.option.bidSize) }
    })
    const premium = legs.reduce((sum, leg) => sum + signed(leg) * leg.price, 0)
    const fees = legs.reduce((sum, leg) => sum + leg.fee, 0)
    const cost = premium + fees
    const end = outcome(legs.map(leg => ({ option: leg.option, amount: signed(leg) })), cost)
    if (!end) return { refused: 'unpriced' }
    // The worst case of the orders as rounded, not their cost alone, is held to the amount.
    if (end.maxLoss > amount + 1e-9) { budget *= .99; continue }
    return { legs, premium, fees, cost, ...end }
  }
  return { refused: 'unpriced' }
}
