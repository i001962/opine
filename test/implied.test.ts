import { readdirSync, readFileSync, statSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { bet } from '@/domain/bet'
import { impliedDistribution, normalCdf, type OptionQuote } from '@/domain/implied'
import { CURVE_TOLERANCE, curveFromShares, fitShares, movedShareAtOrAbove, priceCurve, rangeEdges, reshape, shareAtOrAbove, smoothShareAtOrAbove } from '@/domain/ranges'
import { parseChain, parseExpiries } from '@/lib/derive-wire'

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

  it('answers for a moved shape as one distribution, equal to the market when untouched', () => {
    const fit = fitShares(result.ranges, result.shares)!, market = priceCurve(fit)
    const prices = [600, 1000, 1300, 1550, 1600, 1900, 2400]
    for (const price of prices) expect(movedShareAtOrAbove(result.ranges, result.shares, market, market, price)).toBeCloseTo(smoothShareAtOrAbove(result.ranges, result.shares, market.cdf, price), 6)
    // Codex's case: a shape narrowed hard once gave more chance above $1,300 than above $1,000.
    const narrow = priceCurve(reshape(fit, 1, Math.exp(-2)))
    const answers = prices.map(price => movedShareAtOrAbove(result.ranges, result.shares, market, narrow, price))
    expect(answers.every((answer, index) => answer >= 0 && answer <= 1 && (index === 0 || answer <= answers[index - 1]))).toBe(true)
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

describe('bet', () => {
  const market = [.1, .2, .4, .2, .1], mine = [.02, .08, .3, .35, .25]
  it('loses exactly the stake at worst, is fair at market prices and pays under the user\'s shape', () => {
    const pnl = bet(market, mine, 100)!
    expect(Math.min(...pnl)).toBeCloseTo(-100, 9)
    expect(pnl.reduce((sum, value, index) => sum + value * market[index], 0)).toBeCloseTo(0, 9)
    expect(pnl.reduce((sum, value, index) => sum + value * mine[index], 0)).toBeGreaterThan(0)
    expect(pnl.indexOf(Math.max(...pnl))).toBe(4)
  })
  it('has no trade when the shapes agree or nothing is staked', () => {
    expect(bet(market, market, 100)).toBeNull()
    expect(bet(market, mine, 0)).toBeNull()
  })
})

describe('copy', () => {
  it('has no middots in source or docs', () => {
    const files = ['src', 'docs', 'README.md', 'AGENTS.md'].flatMap(path => statSync(path).isDirectory()
      ? readdirSync(path, { recursive: true, encoding: 'utf8' }).map(name => `${path}/${name}`).filter(name => statSync(name).isFile()) : [path])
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
