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
  /** A change to a held position: how far its price may slip before it is not sent. A new trade slips by SLIPPAGE of its cost. */
  slip?: number
  /** A change to a held position: every strike held afterwards, which is where the profit line bends. */
  strikes?: number[]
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

/**
 * The payoff the user's shape asks for, up to scale: at each strike, how much more likely the user's curve says that
 * price is than the market's curve does — the ratio of the two fitted densities — with the least favoured strike at
 * zero. Both curves are smooth by construction, so the payoff is smooth too. The raw per-range shares are not: they
 * are lumpy (Breeden-Litzenberger on wide spreads), and averaging them put a zigzag into the payoff that decompose
 * turned into alternating buy/sell orders at adjacent strikes, whose profit line whipsawed between marks. Paying in
 * proportion to the disagreement spreads the stake along the whole shape; putting it all on the single best range
 * would maximise the expected payout and ignore the rest of what was drawn.
 */
export function targetAtStrikes(ranges: readonly RangeBin[], market: PriceCurve, mine: PriceCurve): Knot[] {
  const edges = rangeEdges(ranges)
  const values = edges.map(strike => {
    const at = market.density(strike)
    return at > 0 ? mine.density(strike) / at : 0
  })
  const least = Math.min(...values)
  return edges.map((strike, index) => ({ strike, value: values[index] - least }))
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
 * The least a set of held options can be worth at expiry, whatever the price: negative when sold options are left
 * uncovered, and -Infinity when a sold call has nothing above it, since the price has no ceiling.
 */
export function worstAtExpiry(legs: readonly { type: 'C' | 'P'; strike: number; amount: number }[]): number {
  if (legs.reduce((sum, leg) => sum + (leg.type === 'C' ? leg.amount : 0), 0) < -1e-9) return -Infinity
  // Straight between strikes, so the least is at a strike or at zero.
  return Math.min(...[0, ...legs.map(leg => leg.strike)].map(price => legs.reduce((sum, leg) => sum + leg.amount * intrinsic(leg.type, leg.strike, price), 0)))
}

/** One order's own profit at a price at expiry, its premium and fee included. The orders' parts add up to the whole trade's. */
export const partOf = (leg: Leg) => (price: number) =>
  signed(leg) * (Math.max(0, leg.option.type === 'C' ? price - leg.option.strike : leg.option.strike - price) - leg.price) - leg.fee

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
    // Orders that lose wherever the price ends (the spread between bids and asks ate the payoff) are not offered.
    if (!(end.maxProfit > 0)) return { refused: 'unpriced' }
    return { legs, premium, fees, cost, ...end }
  }
  return { refused: 'unpriced' }
}

/** An option the person already holds: how many (sold is negative) and what each cost them, fees included. */
export type HeldLeg = { option: BookOption; amount: number; paid: number }
const basisOf = (held: readonly HeldLeg[]) => held.reduce((sum, leg) => sum + leg.amount * leg.paid, 0)
const strikesOf = (held: readonly { option: BookOption }[]) => [...new Set(held.map(leg => leg.option.strike))].sort((a, b) => a - b)

/** A held position as it stands, with nothing to trade: what it can still lose and make, counting what was paid for it. */
export function holding(held: readonly HeldLeg[]): Prepared | null {
  const end = outcome(held, basisOf(held))
  return end && { legs: [], premium: 0, fees: 0, cost: 0, strikes: strikesOf(held), ...end }
}

// ponytail: a position does not say how strongly its owner disagrees with the market, only where. Half way between the
// market and the most one-sided view that would hold this position is the reading used; the shape is right, its
// strength is a guess.
const CONVICTION = .5

/**
 * The view a held position stands for, as a share per range: the market's own, leaned toward where the position pays.
 * This runs `targetAtStrikes` backwards, so drawing the result again asks for about the same position. Null when the
 * position pays nothing anywhere on the listed strikes.
 */
export function sharesFromHeld(ranges: readonly RangeBin[], market: readonly number[], held: readonly HeldLeg[]): number[] | null {
  const edges = rangeEdges(ranges)
  const pays = edges.map(price => held.reduce((sum, leg) => sum + leg.amount * intrinsic(leg.option.type, leg.option.strike, price), 0))
  const least = Math.min(...pays)
  // A range pays about the average of its two edges; an open tail, what its one edge pays.
  const inRange = market.map((_, index) => ((pays[index - 1] ?? pays[index]) + (pays[index] ?? pays[index - 1])) / 2 - least)
  const expected = market.reduce((sum, share, index) => sum + share * inRange[index], 0)
  if (!(expected > 1e-12)) return null
  return market.map((share, index) => share * (1 - CONVICTION + CONVICTION * inRange[index] / expected))
}

/**
 * The orders that turn a held position into the one the knots ask for, with `amount` as the most the whole position can
 * lose, counting what was already paid. Only the difference is traded, now: buys at the ask, sells at the bid. The
 * profit, the worst case and the cost are those of the position as it will stand, not of the difference alone.
 */
export function change({ knots, book, specs, spot, amount, held }: {
  knots: readonly Knot[]
  book: readonly BookOption[]
  specs: Specs
  spot: number
  amount: number
  held: readonly HeldLeg[]
}): Prepared | Refusal {
  if (!(amount > 0) || !Number.isFinite(amount)) return { refused: 'small' }
  const basis = basisOf(held)
  // What is already spent and not recoverable is the first guess at how much of the amount is left to build with.
  const worth = held.reduce((sum, leg) => sum + leg.amount * (leg.amount > 0 ? leg.option.bid : leg.option.ask), 0)
  let budget = amount - basis + worth
  const perContract = (price: number) => Math.min(specs.takerRate * spot, specs.feeCap * price)
  for (let guard = 0; guard < 80; guard++) {
    if (!(budget > 0)) return { refused: 'small' }
    const target = prepare({ knots, book, specs, spot, amount: budget, mode: 'take' })
    if (!('legs' in target)) return target
    const wanted = new Map(target.legs.map(leg => [leg.option.name, signed(leg)]))
    const have = new Map(held.map(leg => [leg.option.name, leg.amount]))
    const legs: Leg[] = []
    const after = new Map(have)
    for (const name of new Set([...wanted.keys(), ...have.keys()])) {
      const option = book.find(item => item.name === name) ?? held.find(leg => leg.option.name === name)!.option
      const count = Math.round(((wanted.get(name) ?? 0) - (have.get(name) ?? 0)) / specs.step)
      const size = Number((Math.abs(count) * specs.step).toFixed(8)), side = count > 0 ? 'buy' as const : 'sell' as const
      const price = side === 'buy' ? option.ask : option.bid
      // A difference too small for Derive to take, or with nobody to trade it against, is left as it is: what is shown
      // is the position that results, not the one aimed at.
      if (size < specs.minimum - 1e-9 || !(price >= specs.tick)) continue
      legs.push({ option, side, amount: size, price, fee: specs.baseFee + size * perContract(price), thin: size > (side === 'buy' ? option.askSize : option.bidSize) })
      after.set(name, Number(((have.get(name) ?? 0) + count * specs.step).toFixed(8)))
    }
    if (!legs.length) return { refused: 'agrees' }
    const premium = legs.reduce((sum, leg) => sum + signed(leg) * leg.price, 0)
    const fees = legs.reduce((sum, leg) => sum + leg.fee, 0)
    const cost = premium + fees
    const stands = [...after].filter(([, count]) => Math.abs(count) > 1e-9).map(([name, count]) => ({ option: legs.find(leg => leg.option.name === name)?.option ?? held.find(leg => leg.option.name === name)!.option, amount: count }))
    const end = outcome(stands, basis + cost)
    if (!end) return { refused: 'unpriced' }
    const slip = SLIPPAGE * legs.reduce((sum, leg) => sum + leg.amount * leg.price, 0)
    if (end.maxLoss + slip > amount + 1e-9) { budget *= .96; continue }
    return { legs, premium, fees, cost, slip, strikes: strikesOf(stands), ...end }
  }
  return { refused: 'small' }
}
