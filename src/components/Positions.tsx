'use client'

import Link from 'next/link'
import { Fragment, useCallback, useEffect, useState } from 'react'
import { worstAtExpiry } from '@/domain/orders'
import { formatPrice } from '@/domain/ranges'
import type { Holding, Position, Quote, Resting } from '@/lib/account'
import { CHAIN_LABEL, TRADING, fullDay } from '@/lib/derive-wire'
import { Choose, client, connect, current, disconnect, restore, watch, type Found } from '@/lib/session'
import { dollars, failure } from './Execute'
import { Wallets } from './Wallets'

// Derive shows a fill, a cancel or a withdrawal on the account a moment after accepting it.
const settled = () => new Promise(resolve => setTimeout(resolve, 3_000))
const signed = (value: number) => `${value < 0 ? '-' : '+'}${dollars(Math.abs(value))}`
const tone = (value: number) => value > 0 ? 'profit' : value < 0 ? 'loss' : undefined
/** ETH-20261218-1500-C as its parts. */
const named = (instrument: string) => {
  // Derive writes a fractional strike with an underscore (0_003).
  const [asset, date, strike, type] = instrument.split('-'), at = Number(strike.replace('_', '.'))
  return { asset, date, at, type: type as 'C' | 'P', option: `${formatPrice(at)} ${type === 'C' ? 'call' : 'put'}`, on: fullDay.format(Date.UTC(Number(date.slice(0, 4)), Number(date.slice(4, 6)) - 1, Number(date.slice(6, 8)))) }
}

/** What the person holds on Derive, in the site's words: each trade as its orders, closable whole, what still waits on the book, and their money with a way out. */
export function Positions() {
  const [held, setHeld] = useState<Holding[] | null>(null)
  const [status, setStatus] = useState<string | null>(null)
  const [choice, setChoice] = useState<Found[] | null>(null)
  // The trade being closed: its price once market makers have answered, to confirm or drop.
  // `legs` is what the quote was asked for: the trade as it stood then.
  const [closing, setClosing] = useState<{ key: string; text?: string; quote?: Quote; legs?: Position[] } | null>(null)
  // The account money is being taken out of, and how much.
  const [out, setOut] = useState<{ id: number; amount: string; text?: string } | null>(null)

  const load = useCallback(async () => {
    const session = current()
    if (!session) return
    try {
      setHeld(await session.lib.holdings(await client(session), session.signer.address))
      setStatus(null)
    } catch (error) {
      // A wallet that never deposited has no account, which here just means nothing held.
      if (session.lib.errorCode(error) === session.lib.NO_ACCOUNT) { setHeld([]); setStatus(null) } else setStatus(failure(error))
    }
  }, [])
  useEffect(() => {
    // A browser that was connected before shows at once, with no prompt. Then about every 30 s, not on every tick.
    const first = setTimeout(() => restore().then(load, () => {}), 0), again = setInterval(load, 30_000)
    const unwatch = watch(() => { setHeld(null); setClosing(null); setOut(null); setStatus(null) })
    return () => { clearTimeout(first); clearInterval(again); unwatch() }
  }, [load])

  async function link(pick?: Found) {
    setChoice(null)
    setStatus('Connecting')
    try { await connect(pick); await load() } catch (error) {
      if (error instanceof Choose) { setChoice(error.wallets); setStatus(null) } else setStatus(failure(error))
    }
  }

  if (!TRADING) return <p className="facts">Trading is not switched on here yet.</p>
  if (!held) return <div className="positions">
    {choice ? <Wallets list={choice} onPick={link} /> : <button type="button" className="cta" disabled={status === 'Connecting'} onClick={() => link()}>{status === 'Connecting' ? 'Check your wallet' : 'Connect wallet'}</button>}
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
    const session = current()
    if (!session) return
    try {
      setClosing({ key, text: 'Asking market makers for a price' })
      // Closing is the same orders the other way round, priced and filled as one.
      const reversed = legs.map(leg => ({ instrument: leg.instrument, side: leg.amount > 0 ? 'sell' as const : 'buy' as const, amount: Math.abs(leg.amount), price: leg.mark }))
      const quote = await session.lib.ask(await client(session), subaccountId, reversed)
      setClosing(!quote ? { key, text: 'No market maker quoted this just now.' } : 'refused' in quote ? { key, text: quote.refused } : { key, quote, legs })
    } catch (error) {
      setClosing({ key, text: failure(error) })
    }
  }
  async function confirm(subaccountId: number) {
    const session = current(), quote = closing?.quote, legs = closing?.legs
    if (!session || !closing || !quote || !legs) return
    try {
      setClosing({ key: closing.key, text: 'Closing' })
      // The quote sells and buys fixed amounts. If the trade changed since (another tab closed it), filling it would open a new position the other way.
      const fresh = await session.lib.holdings(await client(session), session.signer.address)
      const now = new Map(fresh.find(account => account.subaccountId === subaccountId)?.positions.map(leg => [leg.instrument, leg.amount]))
      if (legs.some(leg => now.get(leg.instrument) !== leg.amount)) {
        await session.lib.withdraw(await client(session), subaccountId, quote.rfqId)
        setHeld(fresh)
        return setClosing({ key: closing.key, text: 'This trade changed. Press Close again.' })
      }
      await session.lib.fill(await client(session), subaccountId, quote)
      await settled()
      setClosing(null)
      await load()
    } catch (error) {
      setClosing({ key: closing.key, text: failure(error) })
    }
  }
  async function keep(subaccountId: number, quote: Quote) {
    const session = current()
    setClosing(null)
    if (session) await session.lib.withdraw(await client(session), subaccountId, quote.rfqId)
  }
  async function drop(subaccountId: number, order: Resting) {
    const session = current()
    if (!session) return
    try { await session.lib.cancel(await client(session), subaccountId, order); await settled(); await load() } catch (error) { setStatus(failure(error)) }
  }
  async function takeOut(account: Holding) {
    const session = current(), amount = Number(out?.amount)
    if (!session || !out) return
    if (!(amount > 0 && amount <= account.usdc)) return setOut({ ...out, text: `Enter up to ${dollars(account.usdc)}.` })
    try {
      setOut({ ...out, text: 'Confirm in your wallet' })
      await session.lib.withdrawUsdc(session.signer, account.subaccountId, amount)
      await settled()
      setOut(null)
      setStatus(`${dollars(amount)} is on its way to your wallet on ${CHAIN_LABEL}. This can take a while.`)
      setHeld(await session.lib.holdings(await client(session), session.signer.address))
    } catch (error) {
      setOut({ ...out, text: failure(error) })
    }
  }

  return <div className="positions">
    {status && <p className="positions-note" role="status">{status}</p>}
    {trades.size === 0 && waiting.length === 0 && <p>Nothing yet. <Link href="/">Pick a market</Link> and draw what you think.</p>}
    {[...trades].map(([key, trade]) => {
      const mine = closing?.key === key ? closing : null, back = mine?.quote ? -mine.quote.most : 0
      // One option of the trade being closed alone: what it leaves behind may no longer be covered, which is said before the press.
      const one = closing?.key.startsWith(`${key}|`) ? closing : null, oneBack = one?.quote ? -one.quote.most : 0
      const left = one ? worstAtExpiry(trade.legs.filter(leg => `${key}|${leg.instrument}` !== one.key).map(leg => ({ type: named(leg.instrument).type, strike: named(leg.instrument).at, amount: leg.amount }))) : 0
      return <section key={key} aria-label={`${trade.asset} on ${trade.on}`}>
        <header>
          <h2><Link href={`/?asset=${trade.asset}&expiry=${trade.date}`}>{trade.asset}</Link> on {trade.on}</h2>
          <span>Worth <b>{dollars(total(trade.legs, leg => leg.value))}</b></span>
          <span>Profit <b className={tone(total(trade.legs, leg => leg.profit))}>{signed(total(trade.legs, leg => leg.profit))}</b></span>
          {mine?.quote ? <span className="positions-confirm">
            <button type="button" className="cta" onClick={() => confirm(trade.subaccountId)}>{back >= 0 ? `Close and get at least ${dollars(back)}` : `Close for at most ${dollars(-back)}`}</button>
            <button type="button" className="quiet" onClick={() => keep(trade.subaccountId, mine.quote!)}>Keep</button>
          </span> : <button type="button" className="quiet" disabled={!!mine?.text && !/\.$/.test(mine.text)} onClick={() => price(key, trade.subaccountId, trade.legs)}>Close</button>}
        </header>
        {mine?.text && <p className="positions-note" role="status">{mine.text}</p>}
        {one?.text && <p className="positions-note" role="status">{one.text}</p>}
        {one?.quote && left < 0 && <p className="positions-note" role="status">What is left of this trade can then lose {Number.isFinite(left) ? `up to ${dollars(-left)}` : 'without limit'} at expiry.</p>}
        <table>
          <thead><tr><th scope="col">Option</th><th scope="col">Amount</th><th scope="col">Paid</th><th scope="col">Now</th><th scope="col">Worth</th><th scope="col">Profit</th>{trade.legs.length > 1 && <th scope="col"><span className="visually-hidden">Close</span></th>}</tr></thead>
          <tbody>{trade.legs.toSorted((a, b) => named(a.instrument).at - named(b.instrument).at).map(leg => {
            const quoted = one?.key === `${key}|${leg.instrument}` && one.quote ? one.quote : null
            return <Fragment key={leg.instrument}>
              <tr>
                <td>{named(leg.instrument).option}</td>
                <td className={leg.amount > 0 ? 'profit' : 'loss'}>{leg.amount > 0 ? '+' : ''}{leg.amount}</td>
                <td>{dollars(leg.paid)}</td><td>{dollars(leg.mark)}</td><td>{dollars(leg.value)}</td>
                <td className={tone(leg.profit)}>{signed(leg.profit)}</td>
                {trade.legs.length > 1 && <td>{!quoted && <button type="button" className="quiet" disabled={!!closing?.text && !/\.$/.test(closing.text)} onClick={() => price(`${key}|${leg.instrument}`, trade.subaccountId, [leg])}>Close</button>}</td>}
              </tr>
              {/* The price to confirm gets a row of its own, so a narrow screen has room for it. */}
              {quoted && <tr className="positions-quoted"><td colSpan={7}><span className="positions-confirm">
                <button type="button" className="cta" onClick={() => confirm(trade.subaccountId)}>{oneBack >= 0 ? `Close and get at least ${dollars(oneBack)}` : `Close for at most ${dollars(-oneBack)}`}</button>
                <button type="button" className="quiet" onClick={() => keep(trade.subaccountId, quoted)}>Keep</button>
              </span></td></tr>}
            </Fragment>
          })}</tbody>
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
    {held.length > 0 && <section aria-label="Your funds on Derive">
      <header><h2>Your funds on Derive</h2></header>
      <table className="positions-funds">
        <thead><tr><th scope="col">Trades</th><th scope="col">USDC</th><th scope="col"><span className="visually-hidden">Withdraw</span></th></tr></thead>
        <tbody>{held.map(account => {
          const mine = out?.id === account.subaccountId ? out : null, waits = mine?.text === 'Confirm in your wallet'
          return <tr key={account.subaccountId}>
            <td>{account.assets.join(', ') || 'Other'}</td>
            <td>{dollars(account.usdc)}</td>
            <td>{mine ? <span className="positions-confirm">
              <label className="positions-out">$<input aria-label="Dollars to withdraw" type="number" inputMode="decimal" min="0" max={account.usdc} step="1" value={mine.amount} onChange={event => setOut({ id: mine.id, amount: event.target.value })} /></label>
              <button type="button" className="cta" disabled={waits} onClick={() => takeOut(account)}>{waits ? mine.text : 'Withdraw to your wallet'}</button>
              <button type="button" className="quiet" disabled={waits} onClick={() => setOut(null)}>Keep</button>
              {!waits && <small role="status">{mine.text ?? 'Derive charges up to $1.'}</small>}
            </span> : account.usdc > 0 && <button type="button" className="quiet" onClick={() => setOut({ id: account.subaccountId, amount: String(Math.floor(account.usdc)) })}>Withdraw</button>}</td>
          </tr>
        })}</tbody>
      </table>
    </section>}
    <p className="positions-end"><button type="button" className="quiet" onClick={() => disconnect().catch(error => setStatus(failure(error)))}>Disconnect</button> Ends Opine&apos;s permission to trade for you, within six minutes.</p>
  </div>
}
