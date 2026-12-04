'use client'

import { useState, type ReactNode } from 'react'
import type { OrderLeg, Signer } from '@/lib/account'
import { CHAIN_LABEL } from '@/lib/derive-wire'

type Lib = typeof import('@/lib/account')
type Client = Awaited<ReturnType<Lib['ownerClient']>>
// One wallet connection for the visit, kept across assets and dates.
// ponytail: a full reload asks the wallet to log in again; open the stored trading key directly if that grates.
let session: { signer: Signer; owner?: Client; trader?: Client } | undefined

const dollars = (value: number) => `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
type Step = { kind: 'idle' } | { kind: 'busy'; text: string } | { kind: 'done' | 'error'; text: string } | { kind: 'deposit'; address: string; token: string; have: number }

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
    let lib: Lib | undefined
    try {
      busy('Connecting your wallet')
      lib = await import('@/lib/account')
      if (!session) {
        const injected = (window as unknown as { ethereum?: import('ethers').Eip1193Provider }).ethereum
        if (!injected) return setStep({ kind: 'error', text: 'No wallet found in this browser.' })
        const { BrowserProvider } = await import('ethers')
        const provider = new BrowserProvider(injected, 'any')
        await provider.send('eth_requestAccounts', [])
        // Wallets refuse to sign typed data for a chain they are not on.
        await provider.send('wallet_switchEthereumChain', [{ chainId: `0x${lib.CHAIN_ID.toString(16)}` }])
        const wallet = await provider.getSigner()
        session = { signer: { address: await wallet.getAddress(), signMessage: message => wallet.signMessage(message), signTypedData: (domain, types, message) => wallet.signTypedData(domain, types, message) } }
      }
      const { signer } = session
      busy('Signing in to Derive')
      try {
        session.owner ??= await lib.ownerClient(signer)
      } catch (error) {
        if (lib.errorCode(error) !== lib.NO_ACCOUNT) throw error
        return setStep({ kind: 'deposit', ...await lib.depositAddress(signer.address, asset), have: 0 })
      }
      const account = await lib.accountFor(session.owner, signer.address, asset)
      if (!account || account.usdc < needs) return setStep({ kind: 'deposit', ...await lib.depositAddress(signer.address, asset, account?.subaccountId), have: account?.usdc ?? 0 })
      busy('Allowing this browser to trade for you')
      session.trader ??= await lib.tradingClient(session.owner, signer, localStorage)
      if (mode === 'take') {
        busy('Asking market makers for a price')
        const result = await lib.take(session.trader, account.subaccountId, legs, ceiling)
        setStep(result.filled ? { kind: 'done', text: `Done. You paid ${dollars(result.cost + result.fee)}.` } : { kind: 'error', text: `Nothing was traded. ${result.why}` })
      } else {
        busy('Posting your orders')
        const result = await lib.rest(session.trader, account.subaccountId, legs, tick)
        setStep(result.refused ? { kind: 'error', text: `${result.posted} of ${legs.length} posted. ${result.refused}` } : { kind: 'done', text: `${result.posted} order${result.posted === 1 ? '' : 's'} posted on the book.` })
      }
    } catch (error) {
      setStep({ kind: 'error', text: lib ? lib.errorText(error) : 'The wallet code could not be loaded.' })
    }
  }

  return <>
    <button type="button" disabled={step.kind === 'busy'} onClick={send}>{step.kind === 'busy' ? step.text : step.kind === 'deposit' ? 'I sent it, continue' : label}</button>
    {step.kind === 'deposit' ? <span className="trade-live trade-deposit" role="status">
      You have <b>{dollars(step.have)}</b> on Derive for {asset}. This needs <b>{dollars(needs)}</b>. Send USDC on {CHAIN_LABEL} to
      <code>{step.address}</code>
      Only this USDC: <code>{step.token}</code>
    </span> : step.kind === 'done' || step.kind === 'error' ? <span className="trade-live" role="status">{step.text}</span> : note}
  </>
}
