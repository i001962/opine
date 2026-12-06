import { readdirSync, readFileSync, statSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { cached } from '@/lib/derive'
import { worstAtExpiry, change, costNow, partOf, decompose, holding, prepare, sharesFromHeld, SLIPPAGE, targetAtStrikes, volAtPrice, type BookOption, type HeldLeg, type Knot } from '@/domain/orders'
import { byOrderliness, impliedDistribution, normalCdf, sharesWithBids, type OptionQuote } from '@/domain/implied'
import { chanceWithin, CURVE_TOLERANCE, curveFromShares, curveGap, fitShares, LOOSEST_CURVE, lean, middlePrice, movedShareAtOrAbove, peak, tilt, priceCurve, rangeEdges, rangesFromBoundaries, reshape, shareAtOrAbove, smoothShareAtOrAbove } from '@/domain/ranges'
import { depth, parseChain, parseExpiries } from '@/lib/derive-wire'

const flat = (strikes: number[], iv: number): OptionQuote[] => strikes.map(strike => ({ strike, type: 'C', bidIv: iv - .01, askIv: iv + .01, markIv: iv }))

describe('impliedDistribution', () => {
  it('matches the lognormal closed form when vol is flat', () => {
    const forward = 1500, years = .25, iv = .7
    const strikes = Array.from({ length: 31 }, (_, index) => 600 + index * 100)
    const result = impliedDistribution({ forward, spot: forward, years, quotes: flat(strikes, iv) })
    expect(result.shares.reduce((sum, share) => sum + share, 0)).toBeCloseTo(1, 12)
    expect(result.repaired).toBe(0)
    expect(result.quoted).toBe(31)
    for (const edge of rangeEdges(result.ranges)) {
      const d2 = (Math.log(forward / edge) - iv * iv * years / 2) / (iv * Math.sqrt(years))
      expect(shareAtOrAbove(result.ranges, result.shares, edge)).toBeCloseTo(normalCdf(d2), 9)
    }
  })

  it('matches the slope of call prices across strikes when vol is skewed', () => {
    const forward = 1500, years = .25, vol = (strike: number) => .9 - .0002 * strike
    const strikes = Array.from({ length: 31 }, (_, index) => 600 + index * 100)
    const result = impliedDistribution({ forward, spot: forward, years, quotes: strikes.map(strike => ({ strike, type: 'C', bidIv: 0, askIv: 0, markIv: vol(strike) })) })
    const call = (strike: number) => {
      const iv = vol(strike), d1 = (Math.log(forward / strike) + iv * iv * years / 2) / (iv * Math.sqrt(years))
      return forward * normalCdf(d1) - strike * normalCdf(d1 - iv * Math.sqrt(years))
    }
    for (const edge of rangeEdges(result.ranges)) {
      expect(shareAtOrAbove(result.ranges, result.shares, edge)).toBeCloseTo(-(call(edge + .5) - call(edge - .5)), 5)
    }
  })

  it('reads the skew at the strike itself when strikes are unevenly spaced', () => {
    const vol = (strike: number) => .6 + 1e-6 * (strike - 1000) ** 2
    const quotes: OptionQuote[] = [700, 900, 1000, 1300, 1500].map(strike => ({ strike, type: 'C', bidIv: 0, askIv: 0, markIv: vol(strike) }))
    const result = impliedDistribution({ forward: 1000, spot: 1000, years: .25, quotes }, [700, 1500])
    expect(shareAtOrAbove(result.ranges, result.shares, 1000)).toBeCloseTo(.440382, 5)
  })

  it('uses the mark when a side of the book is missing, and says so', () => {
    const quotes = flat([900, 1000, 1100, 1200], .6).map((quote, index) => index === 3 ? { ...quote, bidIv: 0 } : quote)
    expect(impliedDistribution({ forward: 1000, spot: 1000, years: .1, quotes })).toMatchObject({ strikes: 4, quoted: 3 })
  })

  it('holds the mark inside the bid and ask', () => {
    const at = (quotes: OptionQuote[]) => impliedDistribution({ forward: 1000, spot: 1000, years: .1, quotes }).shares
    const base = flat([900, 1000, 1100, 1200], .6)
    // A wide quote around the mark changes nothing; a bid above the mark lifts the vol to the bid.
    expect(at(base.map(quote => ({ ...quote, bidIv: .3, askIv: .9 })))).toEqual(at(base))
    expect(at(base.map(quote => ({ ...quote, bidIv: .7, askIv: .9 })))).toEqual(at(flat([900, 1000, 1100, 1200], .7).map(quote => ({ ...quote, markIv: .7 }))))
  })

  it('contains one stray quote instead of flattening every strike after it', () => {
    const strikes = Array.from({ length: 31 }, (_, index) => 600 + index * 100)
    const quotes = flat(strikes, .7).map(quote => quote.strike === 1500 ? { ...quote, bidIv: .8, askIv: .9 } : quote)
    const result = impliedDistribution({ forward: 1500, spot: 1500, years: .5, quotes })
    expect(result.repaired).toBeGreaterThan(0)
    expect(result.repaired).toBeLessThan(6)
    expect(result.shares.every(share => share >= 0)).toBe(true)
    expect(result.shares.reduce((sum, share) => sum + share, 0)).toBeCloseTo(1, 12)
  })

  it('refuses a settled expiry and a chain with too few strikes', () => {
    expect(() => impliedDistribution({ forward: 1000, spot: 1000, years: 0, quotes: flat([900, 1000, 1100], .6) })).toThrow('settled')
    expect(() => impliedDistribution({ forward: 1000, spot: 1000, years: .1, quotes: flat([900, 1000], .6) })).toThrow('Too few')
  })
})

describe('a live Derive chain (ETH, 25 Dec 2026, read 2026-12-04)', () => {
  const tickers = JSON.parse(readFileSync(new URL('./fixtures/eth-20261225-tickers.json', import.meta.url), 'utf8')).result.tickers
  const chain = parseChain(tickers, Date.UTC(2026, 11, 25, 8) / 1000)
  const result = impliedDistribution(chain)

  it('parses forward, spot and time to expiry', () => {
    expect(chain.forward).toBeGreaterThan(1500)
    expect(chain.forward).toBeLessThan(1600)
    expect(chain.spot).toBeCloseTo(1550.6, 0)
    expect(chain.years).toBeGreaterThan(20 / 365)
    expect(chain.years).toBeLessThan(21 / 365)
    expect(chain.quotes).toHaveLength(104)
  })

  it('gives a proper distribution centered near the forward', () => {
    expect(result.shares.every(share => share >= 0)).toBe(true)
    expect(result.shares.reduce((sum, share) => sum + share, 0)).toBeCloseTo(1, 12)
    expect(result.strikes).toBe(52)
    expect(result.quoted).toBeGreaterThan(20)
    expect(result.quoted).toBeLessThan(52)
    // A little under half the chance sits above the forward: the median of a skewed price is below its mean.
    const above = shareAtOrAbove(result.ranges, result.shares, 1600)
    expect(above).toBeGreaterThan(.3)
    expect(above).toBeLessThan(.5)
  })

  it('draws a band from the book: lower vols narrow the shape, higher vols widen it, on the same ranges', () => {
    expect(result.slack.below).toBeGreaterThan(0)
    expect(result.slack.above).toBeGreaterThan(0)
    const edges = rangeEdges(result.ranges)
    const narrow = impliedDistribution(chain, edges, -result.slack.below), wide = impliedDistribution(chain, edges, result.slack.above)
    for (const side of [narrow, wide]) {
      expect(rangeEdges(side.ranges)).toEqual(edges)
      expect(side.shares.reduce((sum, share) => sum + share, 0)).toBeCloseTo(1, 12)
    }
    const tails = (shares: number[]) => shares[0] + shares[shares.length - 1]
    expect(tails(narrow.shares)).toBeLessThan(tails(result.shares))
    expect(tails(wide.shares)).toBeGreaterThan(tails(result.shares))
  })

  it('moves the shape when a resting bid is raised, on the same ranges', () => {
    const edges = rangeEdges(result.ranges)
    const call = chain.quotes.find(quote => quote.strike === 1700 && quote.type === 'C')!
    const moved = sharesWithBids(chain, edges, { [call.name!]: call.askIv + .01 })!
    expect(moved).toHaveLength(result.shares.length)
    expect(moved.reduce((sum, share) => sum + share, 0)).toBeCloseTo(1, 12)
    expect(moved.some((share, index) => Math.abs(share - result.shares[index]) > 1e-4)).toBe(true)
    expect(sharesWithBids(chain, edges, {})).toEqual(result.shares)
  })

  it('keeps a moved and stretched curve a distribution', () => {
    const fit = fitShares(result.ranges, result.shares)!
    const before = priceCurve(fit), after = priceCurve(reshape(fit, 1.1, 1.5))
    expect(after.quantile(.5)).toBeCloseTo(before.quantile(.5) * 1.1, 6)
    expect(after.quantile(.9) / after.quantile(.1)).toBeGreaterThan(before.quantile(.9) / before.quantile(.1))
    const prices = Array.from({ length: 200 }, (_, index) => 200 + index * 25)
    expect(prices.every((price, index) => index === 0 || after.cdf(price) >= after.cdf(prices[index - 1]))).toBe(true)
    expect(after.cdf(1)).toBeLessThan(.001)
    expect(after.cdf(1e6)).toBeGreaterThan(.999)
  })

  it('gives the chance of ending inside a trade\'s winning stretches', () => {
    const market = priceCurve(fitShares(result.ranges, result.shares)!)
    const above = (price: number) => smoothShareAtOrAbove(result.ranges, result.shares, market.cdf, price)
    const pct = (share: number) => `${Math.round(share * 100)}%`
    expect(chanceWithin([{ from: 1600, to: null }], result.ranges, result.shares, market).market).toBe(pct(above(1600)))
    expect(chanceWithin([{ from: null, to: 1000 }, { from: 1300, to: 1600 }], result.ranges, result.shares, market).market).toBe(pct(1 - above(1000) + above(1300) - above(1600)))
    expect(chanceWithin([{ from: 1300, to: null }], result.ranges, result.shares, market, (price, open) => price === null ? open : .25)).toMatchObject({ mine: '25%' })
  })

  it('answers for a moved shape as one distribution, equal to the market when untouched', () => {
    const fit = fitShares(result.ranges, result.shares)!, market = priceCurve(fit)
    const prices = [600, 1000, 1300, 1550, 1600, 1900, 2400]
    for (const price of prices) expect(movedShareAtOrAbove(result.ranges, result.shares, market, market, price)).toBeCloseTo(smoothShareAtOrAbove(result.ranges, result.shares, market.cdf, price), 6)
    // Codex's case: a shape narrowed hard once gave more chance above $1,300 than above $1,000.
    const narrow = priceCurve(reshape(fit, 1, Math.exp(-2)))
    const answers = prices.map(price => movedShareAtOrAbove(result.ranges, result.shares, market, narrow, price))
    expect(answers.every((answer, index) => answer >= 0 && answer <= 1 && (index === 0 || answer <= answers[index - 1]))).toBe(true)
  })

  it('pulls one tail and leaves the median and the other tail where they were', () => {
    const fit = fitShares(result.ranges, result.shares)!, before = priceCurve(fit), after = priceCurve(lean(fit, 'right', 1.2)!)
    expect(after.quantile(.9)).toBeCloseTo(before.quantile(.9) * 1.2, 6)
    expect(after.quantile(.5)).toBeCloseTo(before.quantile(.5), 6)
    expect(after.quantile(.1)).toBeCloseTo(before.quantile(.1), 6)
    const left = priceCurve(lean(fit, 'left', .8)!)
    expect(left.quantile(.1)).toBeCloseTo(before.quantile(.1) * .8, 6)
    expect(left.quantile(.9)).toBeCloseTo(before.quantile(.9), 6)
    expect(lean(fit, 'left', 50)).toBeNull()
  })

  it('stretches the curve toward one side and leaves the far side where it was', () => {
    const fit = fitShares(result.ranges, result.shares)!, before = priceCurve(fit), after = priceCurve(tilt(fit, 'left', .97)!)
    expect(after.quantile(.5)).toBeCloseTo(before.quantile(.5) * .97, 6)
    expect(after.quantile(.9)).toBeCloseTo(before.quantile(.9), 6)
    expect(after.quantile(.1)).toBeCloseTo(before.quantile(.1) * .97 * .97, 6)
    expect(priceCurve(tilt(fit, 'right', 1.03)!).quantile(.1)).toBeCloseTo(before.quantile(.1), 6)
    const pressed = priceCurve(tilt(fit, 'left', 1.05)!)
    expect(pressed.quantile(.9)).toBeCloseTo(before.quantile(.9), 6)
    expect(pressed.quantile(.5)).toBeLessThan(before.quantile(.5) * 1.05)
    expect(tilt(fit, 'left', 3)).toBeNull()
  })

  it('sharpens the middle and leaves the median and the 10% and 90% prices where they were', () => {
    const fit = fitShares(result.ranges, result.shares)!, before = priceCurve(fit), after = priceCurve(peak(fit, 1.5))
    for (const p of [.1, .5, .9]) expect(after.quantile(p)).toBeCloseTo(before.quantile(p), 6)
    const width = (curve: typeof before) => Math.log(curve.quantile(.501) / curve.quantile(.499))
    expect(width(before) / width(after)).toBeCloseTo(1.5, 3)
    const flat = priceCurve(peak(fit, 1e-6))
    expect(width(flat)).toBeGreaterThan(width(before))
    expect(flat.quantile(.9)).toBeCloseTo(before.quantile(.9), 6)
  })

  it('finds the price with an even chance either side, by the chart\'s own reading', () => {
    const { ranges, shares } = impliedDistribution(chain), curve = curveFromShares(ranges, shares)!
    const edges = rangeEdges(ranges), middle = middlePrice(ranges, shares, curve, edges[0], edges.at(-1)!)
    expect(smoothShareAtOrAbove(ranges, shares, curve.cdf, middle)).toBeCloseTo(.5, 6)
  })

  it('fits a market curve that stays close to the bars', () => {
    const curve = curveFromShares(result.ranges, result.shares)
    expect(curve).not.toBeNull()
    for (const edge of rangeEdges(result.ranges)) {
      expect(Math.abs(curve!.cdf(edge) - (1 - shareAtOrAbove(result.ranges, result.shares, edge)))).toBeLessThan(CURVE_TOLERANCE)
    }
    // Prices cannot go below zero, and the curve agrees.
    expect(curve!.cdf(0)).toBe(0)
    expect(curve!.quantile(.001)).toBeGreaterThan(0)
  })
})

describe('prepared orders', () => {
  const specs = { tick: .1, step: .01, minimum: .1, baseFee: .5, takerRate: .0003, makerRate: .0001, feeCap: .125 }
  // A flat 60% vol book around 1000 with a 2% spread, deep enough never to be thin.
  const strikes = [700, 800, 900, 1000, 1100, 1200, 1300]
  const price = (type: 'C' | 'P', strike: number) => {
    const root = .6 * Math.sqrt(.25), d1 = (Math.log(1000 / strike) + root * root / 2) / root
    const call = 1000 * normalCdf(d1) - strike * normalCdf(d1 - root)
    return type === 'C' ? call : call - 1000 + strike
  }
  const book: BookOption[] = strikes.flatMap(strike => (['C', 'P'] as const).map(type => {
    const mark = price(type, strike)
    return { name: `X-1-${strike}-${type}`, strike, type, bid: mark * .99, ask: mark * 1.01, bidSize: 1000, askSize: 1000, mark, bidIv: .59, askIv: .61, markIv: .6 }
  }))
  const up: Knot[] = strikes.map((strike, index) => ({ strike, value: index * index / 10 }))
  const bump: Knot[] = strikes.map((strike, index) => ({ strike, value: 3 - Math.abs(index - 3) }))

  it('rebuilds a payoff from calls and puts by its changes of slope', () => {
    const knots: Knot[] = [{ strike: 900, value: 2 }, { strike: 1000, value: 0 }, { strike: 1100, value: 1 }, { strike: 1200, value: 4 }]
    const legs = decompose(knots, true)
    const payoff = (at: number) => legs.reduce((sum, leg) => sum + leg.units * Math.max(0, leg.type === 'C' ? at - leg.strike : leg.strike - at), 0)
    for (const knot of knots) expect(payoff(knot.strike)).toBeCloseTo(knot.value, 9)
    expect(payoff(5000)).toBeCloseTo(4, 9)
    expect(payoff(0)).toBeCloseTo(2, 9)
  })

  it('takes a position whose worst case is its cost, within the amount', () => {
    const taken = prepare({ knots: bump, book, specs, spot: 1000, amount: 500, mode: 'take' })
    if (!('legs' in taken)) throw new Error(taken.refused)
    expect(taken.cost).toBeLessThanOrEqual(500)
    expect(taken.cost).toBeGreaterThan(470)
    for (const price of [700, 1000, 1300]) expect(taken.legs.reduce((sum, leg) => sum + partOf(leg)(price), 0)).toBeCloseTo(taken.pnl(price), 6)
    expect(taken.cost).toBeCloseTo(taken.premium + taken.fees, 9)
    expect(taken.maxLoss).toBeCloseTo(taken.cost, 6)
    expect(taken.legs.some(leg => leg.side === 'sell')).toBe(true)
    expect(taken.legs.every(leg => leg.amount >= specs.minimum && leg.price === (leg.side === 'buy' ? leg.option.ask : leg.option.bid))).toBe(true)
    // Flat past the last strikes: nothing is left short however far the price runs.
    expect(taken.pnl(1e7)).toBeCloseTo(taken.pnl(1300), 6)
    expect(Number.isFinite(taken.maxProfit)).toBe(true)
    expect(taken.regions).toHaveLength(1)
    expect(taken.pnl(taken.regions[0].from!)).toBeCloseTo(0, 6)
    expect(taken.pnl(1000)).toBeCloseTo(taken.maxProfit, 6)
  })

  it('rests only buys, at the given prices, and refuses a view that needs selling', () => {
    const limit = (option: BookOption) => Math.floor(option.mark * 1.005 * 10) / 10
    const rested = prepare({ knots: up, book, specs, spot: 1000, amount: 500, mode: 'rest', limit })
    if (!('legs' in rested)) throw new Error(rested.refused)
    expect(rested.legs.every(leg => leg.side === 'buy' && leg.price === limit(leg.option))).toBe(true)
    expect(rested.maxLoss).toBeCloseTo(rested.cost, 6)
    expect(rested.maxProfit).toBe(Infinity)
    expect(prepare({ knots: bump, book, specs, spot: 1000, amount: 500, mode: 'rest', limit })).toEqual({ refused: 'needs-selling' })
  })

  it('refuses an amount the fees would swallow, and shapes that agree', () => {
    expect(prepare({ knots: bump, book, specs, spot: 1000, amount: 1, mode: 'take' })).toEqual({ refused: 'small' })
    expect(prepare({ knots: strikes.map(strike => ({ strike, value: 0 })), book, specs, spot: 1000, amount: 500, mode: 'take' })).toEqual({ refused: 'agrees' })
  })

  it('finds the vol a price stands for', () => {
    const option = book.find(item => item.strike === 1000 && item.type === 'C')!
    expect(volAtPrice(option, option.mark, 1000, .25)).toBeCloseTo(.6, 6)
    expect(volAtPrice({ ...option, bid: 0, ask: 0 }, 140, 1000, .25)).toBeCloseTo(.7055, 3)
    expect(volAtPrice(option, 0, 1000, .25)).toBe(0)
  })

  it('reprices held orders on the book as it stands, and notices an emptied book', () => {
    const taken = prepare({ knots: bump, book, specs, spot: 1000, amount: 500, mode: 'take' })
    if (!('legs' in taken)) throw new Error(taken.refused)
    expect(costNow(taken.legs, book, specs, 1000)).toBeCloseTo(taken.cost, 9)
    const dearer = book.map(option => ({ ...option, ask: option.ask * 1.05, bid: option.bid * .95 }))
    expect(costNow(taken.legs, dearer, specs, 1000)!).toBeGreaterThan(taken.cost * (1 + SLIPPAGE))
    expect(costNow(taken.legs, book.map(option => ({ ...option, ask: 0 })), specs, 1000)).toBeNull()
    expect(costNow(taken.legs, book.map(option => ({ ...option, askSize: .01 })), specs, 1000)).toBeNull()
  })

  // Codex's cases, 2026-12-04.
  it('holds the worst case of the rounded orders to the amount', () => {
    const quotes = { 1000: [98, 100], 1100: [63, 65], 1200: [38.5, 40.5] } as Record<number, number[]>
    const tight: BookOption[] = Object.entries(quotes).map(([strike, [bid, ask]]) => ({ name: `C${strike}`, strike: Number(strike), type: 'C', bid, ask, bidSize: 1e6, askSize: 1e6, mark: (bid + ask) / 2, bidIv: 0, askIv: 0, markIv: 0 }))
    const taken = prepare({ knots: [{ strike: 1000, value: 0 }, { strike: 1100, value: 1 }, { strike: 1200, value: 0 }], book: tight, specs, spot: 1000, amount: 100, mode: 'take' })
    if (!('legs' in taken)) throw new Error(taken.refused)
    expect(taken.maxLoss).toBeLessThanOrEqual(100)
    expect(Math.min(taken.pnl(0), taken.pnl(1000), taken.pnl(1100), taken.pnl(1200), taken.pnl(9999))).toBeCloseTo(-taken.maxLoss, 9)
  })

  it('prices every order on the side it ends up on', () => {
    const quotes = { 200: [18, 22], 220: [11, 15], 240: [6, 10], 260: [3, 7] } as Record<number, number[]>
    const nvda: BookOption[] = Object.entries(quotes).map(([strike, [bid, ask]]) => ({ name: `C${strike}`, strike: Number(strike), type: 'C', bid, ask, bidSize: 1e6, askSize: 1e6, mark: (bid + ask) / 2, bidIv: 0, askIv: 0, markIv: 0 }))
    const taken = prepare({ knots: [{ strike: 200, value: 0 }, { strike: 220, value: 5 }, { strike: 240, value: .01 }, { strike: 260, value: .011 }], book: nvda, specs: { ...specs, tick: .01, step: 1, minimum: 1 }, spot: 200, amount: 40, mode: 'take' })
    if ('legs' in taken) {
      expect(taken.legs.every(leg => leg.price === (leg.side === 'buy' ? leg.option.ask : leg.option.bid))).toBe(true)
      expect(taken.maxLoss).toBeLessThanOrEqual(40)
    }
  })

  it('uses one-sided quotes on the side each order needs', () => {
    const oneSided: BookOption[] = [{ name: 'C1000', strike: 1000, type: 'C', bid: 0, ask: 100, bidSize: 0, askSize: 1e6, mark: 99, bidIv: 0, askIv: 0, markIv: 0 },
      { name: 'C1100', strike: 1100, type: 'C', bid: 60, ask: 0, bidSize: 1e6, askSize: 0, mark: 61, bidIv: 0, askIv: 0, markIv: 0 }]
    const taken = prepare({ knots: [{ strike: 1000, value: 0 }, { strike: 1100, value: 1 }], book: oneSided, specs, spot: 1000, amount: 100, mode: 'take' })
    if (!('legs' in taken)) throw new Error(taken.refused)
    expect(taken.legs.map(leg => leg.side)).toEqual(['buy', 'sell'])
  })

  it('changes a held position by trading only the difference, with the amount as the most the whole can lose', () => {
    const taken = prepare({ knots: bump, book, specs, spot: 1000, amount: 500, mode: 'take' })
    if (!('legs' in taken)) throw new Error('no trade')
    const held: HeldLeg[] = taken.legs.map(leg => ({ option: leg.option, amount: (leg.side === 'buy' ? 1 : -1) * leg.amount, paid: leg.price + (leg.side === 'buy' ? 1 : -1) * leg.fee / leg.amount }))
    // As it stands it can lose what it cost, and no more.
    const now = holding(held)!
    expect(now.maxLoss).toBeCloseTo(taken.maxLoss, 6)
    expect(now.legs).toEqual([])
    // The same view moved up a strike: some of what is held is sold, some bought, and the whole stays inside the amount.
    const moved = bump.map((knot, index) => ({ strike: knot.strike, value: bump[Math.max(0, index - 1)].value }))
    const changed = change({ knots: moved, book, specs, spot: 1000, amount: 600, held })
    if (!('legs' in changed)) throw new Error(`refused: ${changed.refused}`)
    expect(changed.legs.some(leg => leg.side === 'sell')).toBe(true)
    expect(changed.maxLoss + changed.slip!).toBeLessThanOrEqual(600 + 1e-9)
    // The loss counted is the whole position's: what was paid before, plus this change, less the least it can pay.
    const basis = held.reduce((sum, leg) => sum + leg.amount * leg.paid, 0)
    const stands = new Map(held.map(leg => [leg.option.name, { option: leg.option, amount: leg.amount }]))
    for (const leg of changed.legs) stands.set(leg.option.name, { option: leg.option, amount: (stands.get(leg.option.name)?.amount ?? 0) + (leg.side === 'buy' ? 1 : -1) * leg.amount })
    const pays = (price: number) => [...stands.values()].reduce((sum, leg) => sum + leg.amount * Math.max(0, leg.option.type === 'C' ? price - leg.option.strike : leg.option.strike - price), 0)
    for (const price of [0, 900, 1000, 1100, 1250, 5000]) expect(changed.pnl(price)).toBeCloseTo(pays(price) - basis - changed.cost, 6)
    // Too little to cover what is already lost is refused, not stretched.
    expect(change({ knots: moved, book, specs, spot: 1000, amount: 1, held })).toEqual({ refused: 'small' })
  })

  it('reads a held position back as a view that asks for about the same position', () => {
    const ranges = rangesFromBoundaries(strikes), market = ranges.map(() => 1 / ranges.length)
    const taken = prepare({ knots: bump, book, specs, spot: 1000, amount: 500, mode: 'take' })
    if (!('legs' in taken)) throw new Error('no trade')
    const held: HeldLeg[] = taken.legs.map(leg => ({ option: leg.option, amount: (leg.side === 'buy' ? 1 : -1) * leg.amount, paid: leg.price }))
    const view = sharesFromHeld(ranges, market, held)!
    expect(view.reduce((sum, share) => sum + share, 0)).toBeCloseTo(1, 9)
    expect(view.every(share => share > 0)).toBe(true)
    // The view favours the strike the position pays most at.
    const again = targetAtStrikes(ranges, curveFromShares(ranges, market)!, curveFromShares(ranges, view)!), best = (knots: readonly Knot[]) => knots.reduce((top, knot) => knot.value > top.value ? knot : top).strike
    expect(best(again)).toBe(best(bump))
  })

  it('refuses orders that lose wherever the price ends', () => {
    // Asks far above bids: buying one call and selling the next costs more than the 100 between their strikes.
    const wide = book.map(option => ({ ...option, ask: option.mark * 3, bid: option.mark * .2 }))
    expect(prepare({ knots: [{ strike: 1000, value: 0 }, { strike: 1100, value: 1 }], book: wide, specs, spot: 1000, amount: 500, mode: 'take' })).toEqual({ refused: 'unpriced' })
  })

  it('finds a break-even far past the last strike', () => {
    const deep: BookOption[] = [{ name: 'C200', strike: 200, type: 'C', bid: 799, ask: 801, bidSize: 1e6, askSize: 1e6, mark: 800, bidIv: 0, askIv: 0, markIv: 0 },
      { name: 'C300', strike: 300, type: 'C', bid: 699, ask: 701, bidSize: 1e6, askSize: 1e6, mark: 700, bidIv: 0, askIv: 0, markIv: 0 }]
    const rested = prepare({ knots: [{ strike: 200, value: 0 }, { strike: 300, value: 1 }], book: deep, specs, spot: 1000, amount: 100, mode: 'rest', limit: () => 800 })
    if (!('legs' in rested)) throw new Error(rested.refused)
    expect(rested.regions).toHaveLength(1)
    expect(rested.regions[0].from).toBeGreaterThan(1000)
    expect(rested.pnl(rested.regions[0].from!)).toBeCloseTo(0, 6)
  })
})

describe('copy', () => {
  it('has no middots in source or docs', () => {
    const files = ['src', 'docs', 'README.md', 'AGENTS.md'].flatMap(path => statSync(path).isDirectory()
      ? readdirSync(path, { recursive: true, encoding: 'utf8' }).map(name => `${path}/${name}`).filter(name => statSync(name).isFile() && !name.endsWith('.png')) : [path])
    expect(files.filter(file => readFileSync(file, 'utf8').includes('\u00b7'))).toEqual([])
  })
})

describe('parseExpiries', () => {
  it('keeps active, unsettled expiries in date order', () => {
    const item = (name: string, expiry: number, is_active = true) => ({ instrument_name: name, is_active, option_details: { expiry } })
    expect(parseExpiries([item('ETH-20261225-1000-C', 300), item('ETH-20261211-1000-C', 200), item('ETH-20261211-1100-P', 200),
      item('ETH-20261205-1000-C', 100), item('ETH-20271231-1000-C', 400, false)], 150_000))
      .toEqual([{ date: '20261211', at: 200 }, { date: '20261225', at: 300 }])
  })
})

it('orders the better quoted, less repaired book first, then the tighter one', () => {
  const book = (quoted: number, repaired: number, gap: number) => ({ ranges: [], shares: [], strikes: 10, quoted, repaired, slack: { below: gap, above: gap } })
  expect(byOrderliness(book(9, 0, .05), book(9, 3, .01))).toBeLessThan(0)
  expect(byOrderliness(book(4, 0, .01), book(8, 0, .05))).toBeGreaterThan(0)
  expect(byOrderliness(book(8, 0, .01), book(8, 0, .05))).toBeLessThan(0)
})

it('approximates a ragged book with a curve, never further than the loose limit', () => {
  const ranges = rangesFromBoundaries([80, 90, 95, 100, 105, 110, 120])
  // A spike beside a dip: no smooth curve is close, but one is near enough to draw on.
  const ragged = [.06, .1, .12, .3, .08, .18, .1, .06], fit = fitShares(ranges, ragged)
  expect(fit).not.toBeNull()
  expect(curveGap(ranges, ragged, fit!)).toBeLessThanOrEqual(LOOSEST_CURVE)
  // Whatever the bars, a curve is offered only when it is within the loose limit of them.
  for (const shares of [[.49, .005, 0, 0, 0, 0, .005, .5], [.3, 0, .2, 0, 0, .2, 0, .3], [0, .5, 0, 0, 0, 0, .5, 0], [.02, .02, .9, .02, .01, .01, .01, .01]]) {
    const offered = fitShares(ranges, shares)
    if (offered) expect(curveGap(ranges, shares, offered)).toBeLessThanOrEqual(LOOSEST_CURVE)
  }
})


describe('depth', () => {
  it('prices open interest at the asset price and adds up the day\'s trading', () => {
    expect(depth({ a: { I: '2000', stats: { oi: '10', v: '5000' } }, b: { I: '2000', stats: { oi: '5', v: '1000' } }, c: { I: '2000' } }))
      .toEqual({ open: '$30K', traded: '$6K' })
  })
})

describe('cached', () => {
  it('answers a stale read at once, refreshes behind it, and keeps the old value when the refresh fails', async () => {
    vi.useFakeTimers()
    try {
      let reads = 0, fail = false
      const read = () => cached('test', 1_000, 10_000, async () => { reads++; if (fail) throw new Error('down'); return reads })
      expect(await read()).toBe(1)
      expect(await read()).toBe(1)
      expect(reads).toBe(1)
      vi.advanceTimersByTime(2_000)
      expect(await read()).toBe(1)
      await vi.advanceTimersByTimeAsync(0)
      expect(reads).toBe(2)
      expect(await read()).toBe(2)
      fail = true
      vi.advanceTimersByTime(2_000)
      expect(await read()).toBe(2)
      await vi.advanceTimersByTimeAsync(0)
      expect(await read()).toBe(2)
      vi.advanceTimersByTime(20_000)
      await expect(read()).rejects.toThrow('down')
    } finally { vi.useRealTimers() }
  })
})

describe('worstAtExpiry', () => {
  it('is zero for bought options, the gap for a sold spread, and without limit for an uncovered sold call', () => {
    expect(worstAtExpiry([{ type: 'C', strike: 100, amount: 2 }, { type: 'P', strike: 90, amount: 1 }])).toBe(0)
    expect(worstAtExpiry([{ type: 'C', strike: 100, amount: -1 }, { type: 'C', strike: 110, amount: 1 }])).toBe(-10)
    expect(worstAtExpiry([{ type: 'P', strike: 100, amount: -1 }])).toBe(-100)
    expect(worstAtExpiry([{ type: 'C', strike: 100, amount: 1 }, { type: 'C', strike: 110, amount: -2 }])).toBe(-Infinity)
  })
})
