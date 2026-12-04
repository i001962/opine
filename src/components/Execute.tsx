'use client'

import Link from 'next/link'
import { useEffect, useState, type ReactNode } from 'react'
import type { OrderLeg } from '@/lib/account'
import { errorText } from '@/lib/errors'
import { CHAIN_LABEL, fullDay } from '@/lib/derive-wire'
import { Choose, client, connect, current, sendUsdc, watch, type Found } from '@/lib/session'
import { Wallets } from './Wallets'

/** A wallet's or Derive's refusal as one plain line. */
export const failure = errorText
export const dollars = (value: number) => `${value < 0 ? '-' : ''}$${Math.abs(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
type Step = { kind: 'idle' } | { kind: 'busy'; text: string } | { kind: 'done' | 'error'; text: string; held?: boolean } | { kind: 'wallets'; list: Found[] }
  | { kind: 'deposit'; address: string; token: string; decimals: number; least: number; have: number }

/** The button that sends the prepared orders from the person's own wallet and Derive account, and what happens after. */
export function Execute({ label, note, asset, mode, legs, needs, ceiling, tick, onEngaged, snapshot, onDone }: {
  label: string
  note?: ReactNode
  asset: string
  mode: 'take' | 'rest'
  legs: OrderLeg[]
  /** USDC the account must hold for this. */
  needs: number
  /** Take: the most the whole trade may cost. */
  ceiling: number
  tick: number
  /** Told while a sign-in, a deposit or an order is under way, so the panel keeps this button in place meanwhile. */
  onEngaged?: (engaged: boolean) => void
  /** A change to a held position: the amounts held that the orders were worked out from, by option. Checked again before sending. */
  snapshot?: Record<string, number>
  onDone?: () => void
}) {
  const [step, setStep] = useState<Step>({ kind: 'idle' })
  const [adding, setAdding] = useState('')
  const busy = (text: string) => setStep({ kind: 'busy', text })
  // The wallet switched account: whatever this was in the middle of belongs to the old one.
  useEffect(() => watch(() => setStep({ kind: 'idle' })), [])
  const engaged = step.kind === 'busy' || step.kind === 'deposit' || step.kind === 'wallets'
  useEffect(() => { onEngaged?.(engaged); return () => onEngaged?.(false) }, [engaged, onEngaged])

  async function send(pick?: Found) {
    try {
      busy('Connecting your wallet')
      const session = await connect(pick), { lib, signer } = session
      busy('Signing in to Derive')
      const link = await client(session).catch(error => { if (lib.errorCode(error) !== lib.NO_ACCOUNT) throw error })
      const account = link ? await lib.accountFor(link, signer.address, asset) : null
      if (!link || !account || account.usdc < needs) return setStep({ kind: 'deposit', ...await lib.depositAddress(signer.address, asset, account?.subaccountId), have: account?.usdc ?? 0 })
      if (snapshot) {
        // The orders are the difference from what was held. If that changed since (another tab, a fill), they would build something else.
        const now = new Map((await lib.holdings(link, signer.address)).find(item => item.subaccountId === account.subaccountId)?.positions.filter(leg => leg.instrument.startsWith(`${asset}-${legs[0].instrument.split('-')[1]}-`)).map(leg => [leg.instrument, leg.amount]))
        if (now.size !== Object.keys(snapshot).length || Object.entries(snapshot).some(([name, count]) => now.get(name) !== count)) { onDone?.(); return setStep({ kind: 'error', text: 'Your position changed. Try again.' }) }
      }
      if (mode === 'take') {
        busy('Asking market makers for a price')
        const result = await lib.take(link, account.subaccountId, legs, ceiling)
        if (result.filled) onDone?.()
        const paid = result.filled ? result.cost + result.fee : 0
        setStep(result.filled ? { kind: 'done', held: true, text: paid >= 0 ? `Done. You paid ${dollars(paid)}.` : `Done. You got ${dollars(-paid)} back.` } : { kind: 'error', text: `Nothing was traded. ${result.why}` })
      } else {
        // Orders cannot outlast the trading key. If it would cut them short of settlement and is not fresh, the wallet renews it first.
        const settle = Math.max(...legs.map(leg => lib.settles(leg.instrument)))
        let ends = await lib.keyEnds(link, signer.address, localStorage)
        if (ends < settle && ends < Date.now() / 1000 + 29 * 24 * 3600) {
          busy('Renewing your permission')
          await lib.renewKey(signer, localStorage)
          ends = await lib.keyEnds(link, signer.address, localStorage)
        }
        busy('Posting your orders')
        const result = await lib.rest(link, account.subaccountId, legs, tick, ends)
        setStep(result.refused ? { kind: 'error', text: result.refused } : { kind: 'done', held: true, text: `${result.posted} order${result.posted === 1 ? '' : 's'} posted, waiting until ${fullDay.format(result.until! * 1000)}.` })
      }
    } catch (error) {
      setStep(error instanceof Choose ? { kind: 'wallets', list: error.wallets } : { kind: 'error', text: failure(error) })
    }
  }

  // Topping up is one wallet prompt: a USDC transfer to the person's own Derive deposit address. Prices have moved by the
  // time it lands, so the trade is not sent on its own: the person presses again on a current price.
  const short = step.kind === 'deposit' ? Math.max(step.least, Math.ceil(needs - step.have)) : 0
  async function add() {
    const session = current()
    if (step.kind !== 'deposit' || !session) return
    const { lib, signer } = session, amount = Math.max(short, Number(adding) || 0)
    try {
      busy('Confirm in your wallet')
      if (!await sendUsdc(session, step.token, step.address, amount, step.decimals)) return setStep({ kind: 'error', text: `Your wallet has less than ${dollars(amount)} of USDC on ${CHAIN_LABEL}.` })
      busy('Waiting for Derive to credit it')
      // Derive credits a deposit in a minute or two. A first deposit also opens the account, so signing in works only after.
      for (const until = Date.now() + 5 * 60_000; Date.now() < until; await new Promise(resolve => setTimeout(resolve, 5_000))) {
        const link = await client(session).catch(error => { if (lib.errorCode(error) !== lib.NO_ACCOUNT) throw error })
        if (link && ((await lib.accountFor(link, signer.address, asset))?.usdc ?? 0) >= needs) return setStep({ kind: 'done', text: `${dollars(amount)} added. You can trade now.` })
      }
      setStep({ kind: 'error', text: 'The money was sent but Derive has not credited it yet. Try again in a minute.' })
    } catch (error) {
      setStep({ kind: 'error', text: failure(error) })
    }
  }

  if (step.kind === 'wallets') return <Wallets list={step.list} onPick={send} />
  if (step.kind === 'deposit') return <>
    <span className="trade-live" role="status">You have <b>{dollars(step.have)}</b> on Derive for {asset} trades. This needs <b>{dollars(needs)}</b>.</span>
    <label className="trade-amount trade-add">Add $<input aria-label="Dollars to add" type="number" inputMode="decimal" min={short} step="1" value={adding || String(short)} style={{ width: `${Math.max(2, (adding || String(short)).length) + .4}ch` }} onChange={event => setAdding(event.target.value)} /></label>
    <button type="button" onClick={add}>Add funds</button>
    <details className="trade-deposit">
      <summary>Or send it yourself</summary>
      USDC on {CHAIN_LABEL} to <code>{step.address}</code>Only this USDC: <code>{step.token}</code>
      <button type="button" className="quiet" onClick={() => send()}>I sent it, continue</button>
    </details>
  </>
  return <>
    <button type="button" disabled={step.kind === 'busy'} onClick={() => send()}>{step.kind === 'busy' ? step.text : label}</button>
    {step.kind === 'done' || step.kind === 'error' ? <span className="trade-live" role="status">{step.text}{step.kind === 'done' && step.held && <> <Link href="/positions">See your positions</Link></>}</span> : note}
  </>
}
