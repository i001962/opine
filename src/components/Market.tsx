'use client'

import Link from 'next/link'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { Coefficients } from '@/domain/distribution'
import { impliedDistribution } from '@/domain/implied'
import type { Specs } from '@/domain/orders'
import { formatPrice, rangeEdges } from '@/domain/ranges'
import { DERIVE_WS, parseChain, tickerChannel, type Expiry, type Tickers } from '@/lib/derive-wire'
import { DistributionChart } from './DistributionChart'

const fullDay = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' })
const clock = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', hour: '2-digit', minute: '2-digit', second: '2-digit' })

/**
 * A choice set in the headline's type: the word is a button, and its menu is a list of links in the site's own style.
 * A native select cannot be used here, because the browser draws its menu and gives no say over its size.
 */
function Pick({ label, value, options }: { label: string; value: string; options: { value: string; text: string; href: string }[] }) {
  const root = useRef<HTMLSpanElement>(null)
  const [open, setOpen] = useState(false)
  const [picked, setPicked] = useState(value)
  const links = () => [...root.current?.querySelectorAll('a') ?? []]
  useEffect(() => {
    if (!open) return
    // The menu opens under the word, pulled left as far as it needs to stay on the screen.
    const menu = root.current?.querySelector<HTMLElement>('ul')
    if (menu) menu.style.left = `${Math.min(0, Math.max(16 - menu.getBoundingClientRect().left, window.innerWidth - 16 - menu.getBoundingClientRect().right))}px`
    root.current?.querySelector<HTMLElement>('a[aria-current]')?.focus()
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false) }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [open])
  return <span className="pick" ref={root}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false) }}
    onKeyDown={event => {
      if (!open) return
      const all = links(), at = all.indexOf(document.activeElement as HTMLAnchorElement)
      const to = { ArrowDown: Math.min(all.length - 1, at + 1), ArrowUp: Math.max(0, at - 1), Home: 0, End: all.length - 1 }[event.key]
      if (event.key === 'Escape') { setOpen(false); root.current?.querySelector('button')?.focus() }
      else if (to !== undefined) all[to]?.focus()
      else return
      event.preventDefault()
    }}>
    <button type="button" aria-label={`${label}: ${options.find(option => option.value === picked)?.text ?? picked}`} aria-expanded={open}
      onClick={() => setOpen(!open)}>
      {options.find(option => option.value === picked)?.text ?? picked}
    </button>
    {open && <ul className="pick-menu" aria-label={label} data-columns={options.length > 12 ? 'many' : undefined}>
      {options.map(option => <li key={option.value}>
        <Link href={option.href} aria-current={option.value === picked ? 'true' : undefined}
          onClick={() => { setPicked(option.value); setOpen(false) }}>{option.text}</Link>
      </li>)}
    </ul>}
  </span>
}

/** The question, its two choices, and the answer: drawn from the server's first read, then kept current by Derive's socket. */
export function Market({ assets, asset, expiries, expiry, tickers: first, specs, error }: {
  assets: string[]
  asset: string
  expiries: Expiry[]
  expiry?: Expiry
  tickers?: Tickers
  specs?: Specs
  error?: string
}) {
  const [tickers, setTickers] = useState(first)
  const [live, setLive] = useState(false)
  // The user's own shape. The order engine will read it from here.
  const [mine, setMine] = useState<Coefficients | null>(null)

  useEffect(() => {
    if (!first) return
    const latest = { ...first }
    let socket: WebSocket | undefined, retry: ReturnType<typeof setTimeout> | undefined, changed = false, stopped = false, heardAt = 0
    const connect = () => {
      socket = new WebSocket(DERIVE_WS)
      socket.onopen = () => socket?.send(JSON.stringify({ method: 'subscribe', params: { channels: Object.keys(first).map(tickerChannel) }, id: 1 }))
      socket.onmessage = event => {
        try {
          const { params } = JSON.parse(String(event.data))
          const name = String(params?.channel).split('.')[1], ticker = params?.data?.instrument_ticker
          if (ticker && Object.hasOwn(latest, name)) { latest[name] = ticker; changed = true; heardAt = Date.now() }
        } catch { /* not a ticker */ }
      }
      socket.onclose = () => { heardAt = 0; setLive(false); if (!stopped) retry = setTimeout(connect, 3_000) }
    }
    connect()
    // Tickers arrive about a hundred a second; the chart redraws once a second. "Live" means a ticker in the last 5 s
    // on a socket that is still open: a closed or silent socket is not live, whatever was heard before.
    const draw = setInterval(() => {
      setLive(Date.now() - heardAt < 5_000)
      if (changed) { changed = false; setTickers({ ...latest }) }
    }, 1_000)
    return () => { stopped = true; clearInterval(draw); clearTimeout(retry); socket?.close() }
  }, [first])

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
      // The shape as it would read with these options' best bids raised: how resting orders move it.
      const reprice = (bids: Record<string, number>) => {
        try {
          const { shares } = impliedDistribution({ ...chain, quotes: chain.quotes.map(quote => ({ ...quote, bidIv: Math.max(quote.bidIv, bids[quote.name ?? ''] ?? 0) })) }, rangeEdges(implied.ranges))
          return shares.length === implied.shares.length ? shares : null
        } catch { return null }
      }
      return { chain, implied, reprice, band: narrow && wide && implied.slack.below + implied.slack.above > 0 ? [narrow, wide] as const : undefined }
    } catch (failure) {
      return { failure: failure instanceof Error ? failure.message : 'These prices could not be read.' }
    }
  }, [tickers, expiry, edges])
  const problem = error ?? read?.failure

  return <>
    <h1>
      Where will{' '}
      <Pick label="Asset" value={asset} options={assets.map(item => ({ value: item, text: item, href: `/?asset=${item}` }))} />
      {expiry && <>{' '}be on{' '}
        <Pick label="Date" value={expiry.date} options={expiries.map(item => ({ value: item.date, text: fullDay.format(item.at * 1000), href: `/?asset=${asset}&expiry=${item.date}` }))} />
      </>}{expiry ? '?' : ' be?'}
    </h1>
    {problem && <p className="error" role="alert">{problem}</p>}
    {read?.implied && expiry && <section className="market">
      <p className="facts">
        {live ? <span className="live">Live</span> : `Read at ${clock.format(read.chain.readAt)} UTC.`}
        {' '}Settles {fullDay.format(expiry.at * 1000)}, {clock.format(expiry.at * 1000).slice(0, 5)} UTC.
        {/* A shape resting mostly on Derive's model, not on orders, is said up front; the rest waits in the details. */}
        {read.implied.quoted * 2 < read.implied.strikes && <strong> Thin book: {read.implied.quoted} of {read.implied.strikes} strikes have both a bid and an ask.</strong>}
      </p>
      <DistributionChart ranges={read.implied.ranges} shares={read.implied.shares} now={read.chain.spot || undefined} band={read.band} mine={mine} onMine={setMine} book={read.chain.quotes} specs={specs} reprice={read.reprice} />
      <details className="method">
        <summary>How this is read</summary>
        <ul>
          <li>These are the chances option prices imply. They are not a forecast.</li>
          <li>Each strike uses Derive&apos;s mark price, held inside the book&apos;s bid and ask.</li>
          <li>{read.implied.quoted} of {read.implied.strikes} strikes have both a bid and an ask.</li>
          {read.band && <li>The shaded band is the room between them: about {(read.implied.slack.below * 100).toFixed(1)} vol points below and {(read.implied.slack.above * 100).toFixed(1)} above.</li>}
          {read.implied.repaired > 0 && <li>{read.implied.repaired} strike{read.implied.repaired === 1 ? ' was' : 's were'} adjusted where prices implied a negative chance.</li>}
          <li>Forward price {formatPrice(read.chain.forward)}.</li>
        </ul>
      </details>
    </section>}
  </>
}
