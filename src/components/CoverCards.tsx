'use client'

import Link from 'next/link'
import { useMemo } from 'react'
import { impliedDistribution } from '@/domain/implied'
import { formatPrice, rangeEdges } from '@/domain/ranges'
import { parseChain, type Tickers } from '@/lib/derive-wire'
import { useLiveTickers } from '@/lib/live'
import { MiniChart } from './MiniChart'

/** The cover's cards, kept current by one socket for all of them. Each keeps the strikes of its first read, so its axis does not jump. */
export function CoverCards({ cards, date, at }: { cards: { asset: string; tickers: Tickers }[]; date: string; at: number }) {
  // Option names start with their asset, so one map holds every card's tickers.
  const first = useMemo(() => Object.assign({}, ...cards.map(card => card.tickers)) as Tickers, [cards])
  const { tickers } = useLiveTickers(first)
  const read = (asset: string, from: Tickers, edges?: number[]) => {
    const chain = parseChain(Object.fromEntries(Object.entries(from).filter(([name]) => name.startsWith(`${asset}-`))), at)
    return { implied: impliedDistribution(chain, edges), spot: chain.spot || undefined }
  }
  const edges = useMemo(() => Object.fromEntries(cards.map(card => [card.asset, rangeEdges(impliedDistribution(parseChain(card.tickers, at)).ranges)])), [cards, at])
  // ponytail: a tick that cannot be read shows the card's first read again; holding the last good one is the upgrade.
  const shown = cards.map(card => {
    try { return { asset: card.asset, ...read(card.asset, tickers ?? first, edges[card.asset]) } }
    catch { return { asset: card.asset, ...read(card.asset, card.tickers) } }
  })
  return <ul className="cover-grid">
    {shown.map(card => <li key={card.asset}>
      <Link className="cover-card" href={`/?asset=${card.asset}&expiry=${date}`}>
        <span className="cover-card-head"><b>{card.asset}</b>{card.spot !== undefined && <span>Now {formatPrice(card.spot)}</span>}</span>
        <MiniChart id={`mini-${card.asset}`} ranges={card.implied.ranges} shares={card.implied.shares} now={card.spot} />
      </Link>
    </li>)}
  </ul>
}
