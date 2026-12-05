'use client'

import Link from 'next/link'
import { useMemo } from 'react'
import { impliedDistribution } from '@/domain/implied'
import { formatPrice, plotOf, rangeEdges } from '@/domain/ranges'
import { depth, parseChain, type Tickers } from '@/lib/derive-wire'
import { useLiveTickers } from '@/lib/live'
import { MiniChart } from './MiniChart'

export type Card = { id: string; title: string; href: string; /** What its options' names start with. */ prefix: string; at: number; tickers: Tickers; /** The one already open on the page. */ current?: boolean }

/** A grid of small charts, kept current by one socket for all of them. Each keeps the strikes of its first read, so its axis does not jump. */
export function CoverCards({ cards, shared }: { cards: Card[]; /** The cards are one asset: draw them all on one price axis, so their shapes compare at a glance. */ shared?: boolean }) {
  // Option names start with their asset and date, so one map holds every card's tickers.
  const first = useMemo(() => Object.assign({}, ...cards.map(card => card.tickers)) as Tickers, [cards])
  const { tickers } = useLiveTickers(first)
  const read = (card: Card, from: Tickers, edges?: number[]) => {
    const chain = parseChain(Object.fromEntries(Object.entries(from).filter(([name]) => name.startsWith(card.prefix))), card.at)
    return { implied: impliedDistribution(chain, edges), spot: chain.spot || undefined }
  }
  const { edges, frame } = useMemo(() => {
    const firsts = cards.map(card => ({ id: card.id, ...impliedDistribution(parseChain(card.tickers, card.at)) }))
    // The shared axis is the middle card's by width: near dates stand narrow in it, far ones run off its sides.
    const frames = firsts.map(first => plotOf(first.ranges, first.shares)).sort((a, b) => (a.high - a.low) - (b.high - b.low))
    const middle = frames[Math.floor(frames.length / 2)]
    return { edges: Object.fromEntries(firsts.map(first => [first.id, rangeEdges(first.ranges)])), frame: shared && middle ? { low: middle.low, high: middle.high } : undefined }
  }, [cards, shared])
  // ponytail: a tick that cannot be read shows the card's first read again; holding the last good one is the upgrade.
  const shown = cards.map(card => {
    try { return { card, ...read(card, tickers ?? first, edges[card.id]) } }
    catch { return { card, ...read(card, card.tickers) } }
  })
  return <ul className="cover-grid">
    {shown.map(({ card, implied, spot }) => <li key={card.id}>
      <Link className="cover-card" href={card.href} aria-current={card.current ? 'page' : undefined}>
        <span className="cover-card-head"><b>{card.title}</b><span>{spot !== undefined && <i className="cover-now">Now {formatPrice(spot)}</i>}<i>{depth(card.tickers).open} open</i><i>{depth(card.tickers).traded} today</i></span></span>
        <MiniChart id={`mini-${card.id}`} ranges={implied.ranges} shares={implied.shares} now={spot} frame={frame} />
      </Link>
    </li>)}
  </ul>
}
