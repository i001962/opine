'use client'

import Link from 'next/link'
import { useState, type ReactNode } from 'react'
import type { OrderLeg } from '@/lib/account'
import { connect, current, owner, trader } from '@/lib/session'
import { CHAIN_LABEL } from '@/lib/derive-wire'

/** A wallet's or Derive's refusal as one plain line. */
export const failure = (error: unknown) => error instanceof Error ? error.message.replace(/^(private|public)\/\w+: /, '').split(' (')[0] : 'That did not go through.'
export const dollars = (value: number) => `${value < 0 ? '-' : ''}$${Math.abs(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
type Step = { kind: 'idle' } | { kind: 'busy'; text: string } | { kind: 'done' | 'error'; text: string } | { kind: 'deposit'; address: string; token: string; decimals: number; least: number; have: number }
const USDC = ['function transfer(address to, uint256 amount) returns (bool)', 'function balanceOf(address owner) view returns (uint256)']

/** The button that sends the prepared orders from the person's own wallet and Derive account, and what happens after. */
export function Execute({ label, note, asset, mode, legs, needs, ceiling, tick }: {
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
}) {
  const [step, setStep] = useState<Step>({ kind: 'idle' })
  const busy = (text: string) => setStep({ kind: 'busy', text })

  async function send() {
    try {
      busy('Connecting your wallet')
      const session = await connect(), { lib, signer } = session
      busy('Signing in to Derive')
      try {
        await owner(session)
      } catch (error) {
        if (lib.errorCode(error) !== lib.NO_ACCOUNT) throw error
        return setStep({ kind: 'deposit', ...await lib.depositAddress(signer.address, asset), have: 0 })
      }
      const account = await lib.accountFor(await owner(session), signer.address, asset)
      if (!account || account.usdc < needs) return setStep({ kind: 'deposit', ...await lib.depositAddress(signer.address, asset, account?.subaccountId), have: account?.usdc ?? 0 })
      busy('Allowing this browser to trade for you')
      const client = await trader(session)
      if (mode === 'take') {
        busy('Asking market makers for a price')
        const result = await lib.take(client, account.subaccountId, legs, ceiling)
        setStep(result.filled ? { kind: 'done', text: `Done. You paid ${dollars(result.cost + result.fee)}.` } : { kind: 'error', text: `Nothing was traded. ${result.why}` })
      } else {
        busy('Posting your orders')
        const result = await lib.rest(client, account.subaccountId, legs, tick)
        setStep(result.refused ? { kind: 'error', text: `${result.posted} of ${legs.length} posted. ${result.refused}` } : { kind: 'done', text: `${result.posted} order${result.posted === 1 ? '' : 's'} posted on the book.` })
      }
    } catch (error) {
      setStep({ kind: 'error', text: failure(error) })
    }
  }

  // Topping up is one wallet prompt: a USDC transfer to the person's own Derive deposit address. Then the order goes on.
  const short = step.kind === 'deposit' ? Math.max(step.least, Math.ceil(needs - step.have)) : 0
  const [adding, setAdding] = useState('')
  async function add() {
    const session = current()
    if (step.kind !== 'deposit' || !session) return
    const { address, token, decimals } = step, amount = Math.max(short, Number(adding) || 0)
    try {
      busy('Confirm in your wallet')
      const { lib } = session, { Contract, parseUnits } = await import('ethers')
      const usdc = new Contract(token, USDC, session.wallet), units = parseUnits(String(amount), decimals)
      if (await usdc.balanceOf(session.signer.address) < units) return setStep({ kind: 'error', text: `Your wallet has less than ${dollars(amount)} of USDC on ${CHAIN_LABEL}.` })
      await (await usdc.transfer(address, units)).wait()
      busy('Waiting for Derive to credit it')
      // Derive credits a deposit in a minute or two. A first deposit also opens the account, so logging in works only after.
      for (const until = Date.now() + 5 * 60_000; Date.now() < until; await new Promise(resolve => setTimeout(resolve, 5_000))) {
        try {
          if (((await lib.accountFor(await owner(session), session.signer.address, asset))?.usdc ?? 0) >= needs) return send()
        } catch (error) {
          if (lib.errorCode(error) !== lib.NO_ACCOUNT) throw error
        }
      }
      setStep({ kind: 'error', text: 'The money was sent but Derive has not credited it yet. Try again in a minute.' })
    } catch (error) {
      setStep({ kind: 'error', text: failure(error) })
    }
  }

  if (step.kind === 'deposit') return <>
    <span className="trade-live" role="status">You have <b>{dollars(step.have)}</b> on Opine for {asset}. This needs <b>{dollars(needs)}</b>.</span>
    <label className="trade-add"><span className="trade-amount">$<input aria-label="Dollars to add" type="number" inputMode="decimal" min={short} step="1" value={adding || String(short)} style={{ width: `${Math.max(2, (adding || String(short)).length) + .4}ch` }} onChange={event => setAdding(event.target.value)} /></span></label>
    <button type="button" onClick={add}>Add funds</button>
    <details className="trade-deposit">
      <summary>Or send it yourself</summary>
      USDC on {CHAIN_LABEL} to <code>{step.address}</code>Only this USDC: <code>{step.token}</code>
      <button type="button" className="quiet" onClick={send}>I sent it, continue</button>
    </details>
  </>
  return <>
    <button type="button" disabled={step.kind === 'busy'} onClick={send}>{step.kind === 'busy' ? step.text : label}</button>
    {step.kind === 'done' || step.kind === 'error' ? <span className="trade-live" role="status">{step.text}{step.kind === 'done' && <> <Link href="/positions">See your positions</Link></>}</span> : note}
  </>
}
