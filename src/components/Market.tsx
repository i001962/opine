'use client'

import { useRouter } from 'next/navigation'
import { useEffect, useMemo, useState } from 'react'
import { impliedDistribution } from '@/domain/implied'
import { formatPrice, rangeEdges } from '@/domain/ranges'
import { DERIVE_WS, parseChain, tickerChannel, type Expiry, type Tickers } from '@/lib/derive-wire'
import { DistributionChart } from './DistributionChart'

const fullDay = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' })
const clock = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', hour: '2-digit', minute: '2-digit', second: '2-digit' })

/** The question, its two choices, and the answer: drawn from the server's first read, then kept current by Derive's socket. */
export function Market({ assets, asset, expiries, expiry, tickers: first, error }: {
  assets: string[]
  asset: string
  expiries: Expiry[]
  expiry?: Expiry
  tickers?: Tickers
  error?: string
}) {
  const router = useRouter()
  const [tickers, setTickers] = useState(first)
  const [live, setLive] = useState(false)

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
      return { chain, implied: impliedDistribution(chain, edges) }
    } catch (failure) {
      return { failure: failure instanceof Error ? failure.message : 'These prices could not be read.' }
    }
  }, [tickers, expiry, edges])
  const problem = error ?? read?.failure

  return <>
    <span className="eyebrow">From the Derive options book</span>
    <h1>
      Where will{' '}
      <select aria-label="Asset" defaultValue={asset} onChange={event => router.push(`/?asset=${event.target.value}`)}>
        {assets.map(item => <option key={item}>{item}</option>)}
      </select>
      {expiry && <>{' '}be on{' '}
        <select aria-label="Date" defaultValue={expiry.date} onChange={event => router.push(`/?asset=${asset}&expiry=${event.target.value}`)}>
          {expiries.map(item => <option key={item.date} value={item.date}>{fullDay.format(item.at * 1000)}</option>)}
        </select>
      </>}{expiry ? '?' : ' be?'}
    </h1>
    {problem && <p className="error" role="alert">{problem}</p>}
    {read?.implied && expiry && <section className="market">
      <DistributionChart ranges={read.implied.ranges} shares={read.implied.shares} now={read.chain.spot || undefined} />
      <p className="facts">
        {live ? <span className="live">Live</span> : `Read at ${clock.format(read.chain.readAt)} UTC.`}
        {' '}Settles {fullDay.format(expiry.at * 1000)}, {clock.format(expiry.at * 1000).slice(0, 5)} UTC.
        {' '}Forward price {formatPrice(read.chain.forward)}.
        {' '}Each strike uses Derive&apos;s mark price, held inside the book&apos;s bid and ask; {read.implied.quoted} of {read.implied.strikes} strikes are quoted on both sides.
        {read.implied.repaired > 0 && ` ${read.implied.repaired} strike${read.implied.repaired === 1 ? ' was' : 's were'} adjusted where prices implied a negative chance.`}
      </p>
      <p className="hint">These are the chances option prices imply, which include what traders pay for protection. They are not a forecast.</p>
    </section>}
  </>
}
