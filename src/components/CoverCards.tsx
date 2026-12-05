'use client'

import Link, { useLinkStatus } from 'next/link'
import { useEffect, useMemo, useRef, useState } from 'react'
import { impliedDistribution } from '@/domain/implied'
import { plotOf, rangeEdges } from '@/domain/ranges'
import { depth, parseChain, type Tickers } from '@/lib/derive-wire'
import { useLiveTickers } from '@/lib/live'
import { MiniChart } from './MiniChart'

export type Card = { id: string; title: string; href: string; /** What its options' names start with. */ prefix: string; at: number; tickers: Tickers; /** The one already open on the page. */ current?: boolean }

/** A grid of small charts, kept current by one socket for all of them. Each keeps the strikes of its first read, so its axis does not jump. */
export function CoverCards({ cards, shared }: { cards: Card[]; /** The cards are one asset: draw them all on one price axis, so their shapes compare at a glance. */ shared?: boolean }) {
  // Option names start with their asset and date, so one map holds every card's tickers.
  const first = useMemo(() => Object.assign({}, ...cards.map(card => card.tickers)) as Tickers, [cards])
  const { tickers } = useLiveTickers(first)
  const { edges, frame } = useMemo(() => {
    const firsts = cards.map(card => ({ id: card.id, ...impliedDistribution(parseChain(card.tickers, card.at)) }))
    // The shared axis is the middle card's by width: near dates stand narrow in it, far ones run off its sides.
    const frames = firsts.map(first => plotOf(first.ranges, first.shares)).sort((a, b) => (a.high - a.low) - (b.high - b.low))
    const middle = frames[Math.floor(frames.length / 2)]
    return { edges: Object.fromEntries(firsts.map(first => [first.id, rangeEdges(first.ranges)])), frame: shared && middle ? { low: middle.low, high: middle.high } : undefined }
  }, [cards, shared])
  return <ul className="cover-grid">
    {cards.map(card => <li key={card.id}><LiveCard card={card} tickers={tickers ?? first} edges={edges[card.id]} frame={frame} priced={!shared} /></li>)}
  </ul>
}

const read = (card: Card, from: Tickers, edges?: number[]) => {
  const chain = parseChain(Object.fromEntries(Object.entries(from).filter(([name]) => name.startsWith(card.prefix))), card.at)
  return { implied: impliedDistribution(chain, edges), spot: chain.spot || undefined }
}

/** One card. It follows the live prices only while it is on screen; scrolled away, it keeps its last drawing. */
function LiveCard({ card, tickers, edges, frame, priced }: { card: Card; tickers: Tickers; edges?: number[]; frame?: { low: number; high: number }; priced: boolean }) {
  const link = useRef<HTMLAnchorElement>(null)
  const [onScreen, setOnScreen] = useState(true)
  useEffect(() => {
    if (!link.current) return
    const observer = new IntersectionObserver(([entry]) => setOnScreen(entry.isIntersecting), { rootMargin: '100px' })
    observer.observe(link.current)
    return () => observer.disconnect()
  }, [])
  const [seen, setSeen] = useState(tickers)
  if (onScreen && seen !== tickers) setSeen(tickers)
  // ponytail: a tick that cannot be read shows the card's first read again; holding the last good one is the upgrade.
  const { implied, spot } = useMemo(() => {
    try { return read(card, seen, edges) } catch { return read(card, card.tickers) }
  }, [card, seen, edges])
  const size = useMemo(() => depth(card.tickers), [card])
  return <Link ref={link} className="cover-card" href={card.href} aria-current={card.current ? 'page' : undefined}>
    <Opening />
    <span className="cover-card-head"><b>{card.title}</b><span><i>{size.open} open</i><i>{size.traded} today</i></span></span>
    <MiniChart id={`mini-${card.id}`} ranges={implied.ranges} shares={implied.shares} now={spot} priced={priced} frame={frame} />
  </Link>
}

/** Marks its link while the page it leads to is being read, since the page in view stays put until then. */
function Opening() {
  return useLinkStatus().pending ? <span className="cover-opening" role="status" aria-label="Opening" /> : null
}
