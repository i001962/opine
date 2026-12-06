'use client'

import { useSearchParams } from 'next/navigation'
import { Pick } from './Pick'
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import type { Coefficients } from '@/domain/distribution'
import { impliedDistribution, sharesWithBids } from '@/domain/implied'
import { sharesFromHeld, type HeldLeg, type Specs } from '@/domain/orders'
import { fitShares, formatPrice, rangeEdges } from '@/domain/ranges'
import type { Position } from '@/lib/account'
import { client, current, restore, watch } from '@/lib/session'
import { TRADING, depth, fullDay, parseChain, until, type Expiry, type Tickers } from '@/lib/derive-wire'
import { useLiveTickers } from '@/lib/live'
import { DistributionChart } from './DistributionChart'

const clock = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', hour: '2-digit', minute: '2-digit', second: '2-digit' })

/** The question, its two choices, and the answer: drawn from the server's first read, then kept current by Derive's socket. */
export function Market({ assets, asset, expiries, expiry, tickers: first, specs, error, now, children }: {
  assets: string[]
  asset: string
  expiries: Expiry[]
  expiry?: Expiry
  tickers?: Tickers
  specs?: Specs
  error?: string
  /** The server's clock at the read, so the server and the browser print the same "in X days". */
  now: number
  /** Shown under the chart's notes: the asset's other dates. */
  children?: ReactNode
}) {
  const { tickers } = useLiveTickers(first)
  // Hide changes only the address, so nothing is read again: the chart folds away and the dates stay. A date's card brings it back.
  const hidden = useSearchParams().get('expiry') === 'all'
  // The user's own shape. The order engine will read it from here.
  const [mine, setMine] = useState<Coefficients | null>(null)

  // The first read chooses which strikes the chart spans; live reads keep them, so the axis does not jump.
  const edges = useMemo(() => {
    try { return first && expiry ? rangeEdges(impliedDistribution(parseChain(first, expiry.at)).ranges) : undefined }
    catch { return undefined }
  }, [first, expiry])
  const read = useMemo(() => {
    if (!tickers || !expiry) return null
    try {
      const chain = parseChain(tickers, expiry.at)
      const implied = impliedDistribution(chain, edges)
      // The same strikes with every vol moved to the typical bid, then the typical ask: the narrowest and widest shapes.
      const side = (shift: number) => {
        try { const { shares } = impliedDistribution(chain, rangeEdges(implied.ranges), shift); return shares.length === implied.shares.length ? shares : null }
        catch { return null }
      }
      const narrow = side(-implied.slack.below), wide = side(implied.slack.above)
      const reprice = (bids: Record<string, number>) => sharesWithBids(chain, rangeEdges(implied.ranges), bids)
      return { chain, implied, reprice, band: narrow && wide && implied.slack.below + implied.slack.above > 0 ? [narrow, wide] as const : undefined }
    } catch (failure) {
      return { failure: failure instanceof Error ? failure.message : 'These prices could not be read.' }
    }
  }, [tickers, expiry, edges])
  const problem = error ?? read?.failure

  // What this wallet already holds on this asset and date, when this browser is connected. It never prompts.
  const [positions, setPositions] = useState<Position[]>([])
  const date = expiry?.date
  const reload = useCallback(async () => {
    try {
      const session = current() ?? await restore()
      if (!session || !date) return setPositions([])
      const all = await session.lib.holdings(await client(session), session.signer.address)
      setPositions(all.flatMap(account => account.positions).filter(leg => leg.instrument.startsWith(`${asset}-${date}-`)))
    } catch { /* not connected, or Derive did not answer: the page works without it */ }
  }, [asset, date])
  useEffect(() => {
    if (!TRADING) return
    const first = setTimeout(reload, 0), again = setInterval(reload, 30_000), unwatch = watch(() => setPositions([]))
    return () => { clearTimeout(first); clearInterval(again); unwatch() }
  }, [reload])
  const quotes = read?.chain?.quotes
  const held = useMemo(() => {
    const legs = positions.map(leg => ({ option: quotes?.find(option => option.name === leg.instrument), amount: leg.amount, paid: leg.paid }))
    // An option held but not on the chart's book cannot be reasoned about, so the position is left to its own page.
    return legs.length && legs.every(leg => leg.option) ? legs as HeldLeg[] : null
  }, [positions, quotes])
  // The curve read back from the position is where the person's own curve starts, and returns to. It is read again only
  // when the position itself changes, not on every tick of the market.
  const heldKey = held?.map(leg => `${leg.option.name}:${leg.amount}`).join() ?? ''
  const [basedOn, setBasedOn] = useState('')
  const [base, setBase] = useState<Coefficients | null>(null)
  if (basedOn !== heldKey && read?.implied) {
    setBasedOn(heldKey)
    const view = held && sharesFromHeld(read.implied.ranges, read.implied.shares, held)
    const next = view ? fitShares(read.implied.ranges, view, Infinity) : null
    setBase(next)
    setMine(next)
  }

  return <>
    <h1>
      Where will{' '}
      <Pick label="Asset" value={asset} options={assets.map(item => ({ value: item, text: item, href: `/?asset=${item}` }))} />
      {expiry && !hidden && <>{' '}be in{' '}
        <Pick label="Date" value={expiry.date} options={expiries.map(item => ({ value: item.date, text: until(item.at, now), note: fullDay.format(item.at * 1000), href: `/?asset=${asset}&expiry=${item.date}` }))} />
      </>}{expiry && !hidden ? '?' : ' be?'}
      {expiry && !hidden && <button type="button" className="hide-chart" onClick={() => window.history.pushState(null, '', `/?asset=${asset}&expiry=all`)}>Hide</button>}
    </h1>
    {problem && <p className="error" role="alert">{problem}</p>}
    {read?.implied && expiry && <section className="market">
      {/* A shape resting mostly on Derive's model, not on orders, is said up front; the rest waits in the details. */}
      {!hidden && read.implied.quoted * 2 < read.implied.strikes && <p className="facts"><strong>Thin book: {read.implied.quoted} of {read.implied.strikes} strikes have both a bid and an ask.</strong></p>}
      <DistributionChart hidden={hidden} note={`Settles on ${fullDay.format(expiry.at * 1000)}, ${clock.format(expiry.at * 1000).slice(0, 5)} UTC.`} depth={first && `${depth(first).open} open interest, ${depth(first).traded} traded today`} ranges={read.implied.ranges} shares={read.implied.shares} now={read.chain.spot || undefined} band={read.band} mine={mine} onMine={next => setMine(next ?? base)} held={held} base={base} onTraded={() => setTimeout(reload, 3_000)} book={read.chain.quotes} specs={specs} reprice={read.reprice} forward={read.chain.forward} years={read.chain.years}>
      {children}
      <details className="method">
        <summary>How it works</summary>
        <ul>
          <li>These are the odds that option prices on <a href="https://derive.xyz" target="_blank" rel="noreferrer">Derive</a> imply, not a forecast.</li>
          <li>Each bar is a price range. The taller the bar, the more likely the market thinks it is.</li>
          <li>{read.implied.quoted} of {read.implied.strikes} prices have a buyer and a seller. The rest use Derive&apos;s estimate.</li>
          {read.band && <li>The grey band is the gap between what buyers offer and sellers ask.</li>}
          {read.implied.repaired > 0 && <li>{read.implied.repaired} price{read.implied.repaired === 1 ? '' : 's'} disagreed with {read.implied.repaired === 1 ? 'its' : 'their'} neighbours and {read.implied.repaired === 1 ? 'was' : 'were'} smoothed.</li>}
          <li>The market&apos;s price for {asset} on that date is {formatPrice(read.chain.forward)}.</li>
        </ul>
      </details>
      </DistributionChart>
    </section>}
  </>
}
