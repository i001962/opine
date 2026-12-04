'use client'

import Link from 'next/link'
import { useCallback, useEffect, useState } from 'react'
import { formatPrice } from '@/domain/ranges'
import type { Holding, Position, Quote, Resting } from '@/lib/account'
import { TRADING, fullDay } from '@/lib/derive-wire'
import { connect, current, owner, trader } from '@/lib/session'
import { dollars, failure } from './Execute'

// Derive shows a fill or a cancel on the account a moment after accepting it.
const settled = () => new Promise(resolve => setTimeout(resolve, 3_000))
const signed = (value: number) => `${value < 0 ? '-' : '+'}${dollars(Math.abs(value))}`
const tone = (value: number) => value > 0 ? 'profit' : value < 0 ? 'loss' : undefined
/** ETH-20261218-1500-C as its parts. */
const named = (instrument: string) => {
  const [asset, date, strike, type] = instrument.split('-')
  return { asset, date, option: `${formatPrice(Number(strike))} ${type === 'C' ? 'call' : 'put'}`, on: fullDay.format(Date.UTC(Number(date.slice(0, 4)), Number(date.slice(4, 6)) - 1, Number(date.slice(6, 8)))) }
}

/** What the person holds on Derive, in the site's words: each trade as its orders, closable whole, and what still waits on the book. */
export function Positions() {
  const [held, setHeld] = useState<Holding[] | null>(null)
  const [status, setStatus] = useState<string | null>(null)
  // The trade being closed: its price once market makers have answered, to confirm or drop.
  const [closing, setClosing] = useState<{ key: string; text?: string; quote?: Quote } | null>(null)

  const load = useCallback(async () => {
    const session = current()
    if (!session) return
    try {
      setHeld(await session.lib.holdings(await owner(session), session.signer.address))
      setStatus(null)
    } catch (error) {
      // A wallet that never deposited has no account, which here just means nothing held.
      if (session.lib.errorCode(error) === session.lib.NO_ACCOUNT) { setHeld([]); setStatus(null) } else setStatus(failure(error))
    }
  }, [])
  useEffect(() => {
    // Already connected on the way here: show at once. Then about every 30 s, not on every tick.
    const first = setTimeout(load, 0), again = setInterval(load, 30_000)
    return () => { clearTimeout(first); clearInterval(again) }
  }, [load])

  if (!TRADING) return <p className="facts">Trading is not switched on here yet.</p>
  if (!held) return <div className="positions">
    <button type="button" className="cta" disabled={status === 'Connecting'} onClick={async () => {
      setStatus('Connecting')
      try { await connect(); await load() } catch (error) { setStatus(failure(error)) }
    }}>{status === 'Connecting' ? 'Check your wallet' : 'Connect wallet'}</button>
    {status && status !== 'Connecting' && <p className="error" role="alert">{status}</p>}
  </div>

  // One trade is every option held on one asset for one date, in one account: they were opened together and close together.
  const trades = new Map<string, { subaccountId: number; asset: string; date: string; on: string; legs: Position[] }>()
  for (const account of held) for (const position of account.positions) {
    const { asset, date, on } = named(position.instrument), key = `${account.subaccountId}|${asset}|${date}`
    trades.set(key, { subaccountId: account.subaccountId, asset, date, on, legs: [...trades.get(key)?.legs ?? [], position] })
  }
  const waiting = held.flatMap(account => account.orders.map(order => ({ ...order, subaccountId: account.subaccountId })))
  const total = (legs: Position[], pick: (leg: Position) => number) => legs.reduce((sum, leg) => sum + pick(leg), 0)

  async function price(key: string, subaccountId: number, legs: Position[]) {
    const session = current()!
    try {
      setClosing({ key, text: 'Asking market makers for a price' })
      // Closing is the same orders the other way round, priced and filled as one.
      const reversed = legs.map(leg => ({ instrument: leg.instrument, side: leg.amount > 0 ? 'sell' as const : 'buy' as const, amount: Math.abs(leg.amount), price: leg.mark }))
      const quote = await session.lib.ask(await trader(session), subaccountId, reversed)
      setClosing(!quote ? { key, text: 'No market maker quoted this just now.' } : 'refused' in quote ? { key, text: quote.refused } : { key, quote })
    } catch (error) {
      setClosing({ key, text: failure(error) })
    }
  }
  async function confirm(subaccountId: number) {
    const session = current()!, quote = closing?.quote
    if (!closing || !quote) return
    try {
      setClosing({ key: closing.key, text: 'Closing' })
      await session.lib.fill(await trader(session), subaccountId, quote)
      await settled()
      setClosing(null)
      await load()
    } catch (error) {
      setClosing({ key: closing.key, text: failure(error) })
    }
  }
  async function drop(subaccountId: number, order: Resting) {
    const session = current()!
    try { await session.lib.cancel(await trader(session), subaccountId, order); await settled(); await load() } catch (error) { setStatus(failure(error)) }
  }

  return <div className="positions">
    <p className="facts">Funds on Opine: <strong>{dollars(held.reduce((sum, account) => sum + account.usdc, 0))}</strong></p>
    {status && <p className="error" role="alert">{status}</p>}
    {trades.size === 0 && waiting.length === 0 && <p>Nothing yet. <Link href="/">Pick a market</Link> and draw what you think.</p>}
    {[...trades].map(([key, trade]) => {
      const mine = closing?.key === key ? closing : null, back = mine?.quote ? -(mine.quote.cost + mine.quote.fee) : 0
      return <section key={key} aria-label={`${trade.asset} on ${trade.on}`}>
        <header>
          <h2><Link href={`/?asset=${trade.asset}&expiry=${trade.date}`}>{trade.asset}</Link> on {trade.on}</h2>
          <span>Worth <b>{dollars(total(trade.legs, leg => leg.value))}</b></span>
          <span>Profit <b className={tone(total(trade.legs, leg => leg.profit))}>{signed(total(trade.legs, leg => leg.profit))}</b></span>
          {mine?.quote ? <span className="positions-confirm">
            <button type="button" className="cta" onClick={() => confirm(trade.subaccountId)}>{back >= 0 ? `Close and get ${dollars(back)}` : `Close for ${dollars(-back)}`}</button>
            <button type="button" className="quiet" onClick={() => { const session = current()!; session.lib.withdraw(session.trader!, trade.subaccountId, mine.quote!.rfqId); setClosing(null) }}>Keep</button>
          </span> : <button type="button" className="quiet" disabled={!!mine?.text && !/\.$/.test(mine.text)} onClick={() => price(key, trade.subaccountId, trade.legs)}>Close</button>}
        </header>
        {mine?.text && <p className="positions-note" role="status">{mine.text}</p>}
        <table>
          <thead><tr><th scope="col">Option</th><th scope="col">Amount</th><th scope="col">Paid</th><th scope="col">Now</th><th scope="col">Worth</th><th scope="col">Profit</th></tr></thead>
          <tbody>{trade.legs.map(leg => <tr key={leg.instrument}>
            <td>{named(leg.instrument).option}</td>
            <td className={leg.amount > 0 ? 'profit' : 'loss'}>{leg.amount > 0 ? '+' : ''}{leg.amount}</td>
            <td>{dollars(leg.paid)}</td><td>{dollars(leg.mark)}</td><td>{dollars(leg.value)}</td>
            <td className={tone(leg.profit)}>{signed(leg.profit)}</td>
          </tr>)}</tbody>
        </table>
      </section>
    })}
    {waiting.length > 0 && <section aria-label="Waiting on the book">
      <header><h2>Waiting on the book</h2></header>
      <table>
        <thead><tr><th scope="col">Option</th><th scope="col">Side</th><th scope="col">Amount</th><th scope="col">Price</th><th scope="col"><span className="visually-hidden">Cancel</span></th></tr></thead>
        <tbody>{waiting.map(order => <tr key={order.id}>
          <td>{named(order.instrument).asset} {named(order.instrument).option}, {named(order.instrument).on}</td>
          <td className={order.side === 'buy' ? 'profit' : 'loss'}>{order.side === 'buy' ? 'Buy' : 'Sell'}</td>
          <td>{order.amount}{order.filled > 0 && `, ${order.filled} filled`}</td><td>{dollars(order.price)}</td>
          <td><button type="button" className="quiet" onClick={() => drop(order.subaccountId, order)}>Cancel</button></td>
        </tr>)}</tbody>
      </table>
    </section>}
  </div>
}
