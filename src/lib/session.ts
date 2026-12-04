import type { Eip1193Provider, JsonRpcSigner } from 'ethers'
import type { Signer } from './account'

type Lib = typeof import('./account')
type Client = Awaited<ReturnType<Lib['tradingClient']>>
/**
 * One wallet connection for the visit, shared by the trade panel and the positions page. The wallet code loads only
 * when it is first needed. A browser that already holds the person's trading key reconnects without a prompt.
 */
export type Session = { lib: Lib; signer: Signer; wallet: JsonRpcSigner; onChain: () => Promise<unknown>; client?: Client }

const USDC = ['function transfer(address to, uint256 amount) returns (bool)', 'function balanceOf(address owner) view returns (uint256)']
/** One wallet prompt: sends the person's USDC to their own Derive deposit address. False when the wallet holds too little. */
export async function sendUsdc(from: Session, token: string, to: string, amount: number, decimals: number): Promise<boolean> {
  const { Contract, parseUnits } = await import('ethers')
  await from.onChain()
  const usdc = new Contract(token, USDC, from.wallet), units = parseUnits(amount.toFixed(2), decimals)
  if (await usdc.balanceOf(from.signer.address) < units) return false
  await (await usdc.transfer(to, units)).wait()
  return true
}
export type Found = { id: string; name: string; icon?: string; provider: Eip1193Provider }
let session: Session | undefined
const watchers = new Set<() => void>()
const REMEMBERED = 'opine:wallet'

export const current = () => session
/** Calls back whenever the connection ends (the wallet switched account, or the person disconnected). */
export function watch(onEnd: () => void): () => void {
  watchers.add(onEnd)
  return () => void watchers.delete(onEnd)
}
function end() {
  session?.client?.close().catch(() => {})
  session = undefined
  for (const watcher of watchers) watcher()
}

/** The wallets this browser offers: each one that announces itself, or failing that whatever sits at window.ethereum. */
export async function wallets(): Promise<Found[]> {
  const found = new Map<string, Found>()
  const hear = (event: Event) => {
    const { info, provider } = (event as CustomEvent<{ info: { rdns: string; name: string; icon?: string }; provider: Eip1193Provider }>).detail
    found.set(info.rdns, { id: info.rdns, name: info.name, icon: info.icon, provider })
  }
  window.addEventListener('eip6963:announceProvider', hear)
  window.dispatchEvent(new Event('eip6963:requestProvider'))
  await new Promise(resolve => setTimeout(resolve, 120))
  window.removeEventListener('eip6963:announceProvider', hear)
  const injected = (window as unknown as { ethereum?: Eip1193Provider }).ethereum
  return found.size ? [...found.values()] : injected ? [{ id: 'injected', name: 'Browser wallet', provider: injected }] : []
}

/** Thrown by `connect` when the browser has several wallets and the person has not picked one. */
export class Choose extends Error {
  constructor(readonly wallets: Found[]) { super('Choose a wallet.') }
}

async function open(found: Found, ask: boolean): Promise<Session | undefined> {
  const [lib, { BrowserProvider }] = await Promise.all([import('./account'), import('ethers')])
  const provider = new BrowserProvider(found.provider, 'any')
  const accounts: string[] = await provider.send(ask ? 'eth_requestAccounts' : 'eth_accounts', [])
  if (!accounts.length) return undefined
  const wallet = await provider.getSigner(accounts[0]), address = await wallet.getAddress()
  // Wallets refuse to sign typed data for a chain they are not on, so each signature first makes sure of the chain.
  const onChain = () => provider.send('wallet_switchEthereumChain', [{ chainId: `0x${lib.CHAIN_ID.toString(16)}` }])
  // A different account or a locked wallet ends the visit's connection: nothing keeps acting for the old one.
  ;(found.provider as unknown as { on?: (event: string, heard: () => void) => void }).on?.('accountsChanged', end)
  localStorage.setItem(REMEMBERED, found.id)
  return session = { lib, wallet, onChain, signer: {
    address,
    signMessage: message => wallet.signMessage(message),
    signTypedData: async (domain, types, message) => { await onChain(); return wallet.signTypedData(domain, types, message) },
  } }
}

/** Connects a wallet, asking it to. With several wallets and no earlier choice it throws `Choose`; call again with the pick. */
export async function connect(pick?: Found): Promise<Session> {
  if (session) return session
  const all = await wallets()
  if (!all.length) throw new Error('No wallet found in this browser.')
  const found = pick ?? all.find(item => item.id === localStorage.getItem(REMEMBERED)) ?? (all.length === 1 ? all[0] : undefined)
  if (!found) throw new Choose(all)
  const opened = await open(found, true)
  if (!opened) throw new Error('The wallet shared no account.')
  return opened
}

/** Reconnects without any prompt when the wallet used last time is still linked and this browser holds its trading key. */
export async function restore(): Promise<Session | undefined> {
  if (session) return session
  const id = localStorage.getItem(REMEMBERED), found = id ? (await wallets()).find(item => item.id === id) : undefined
  const opened = found && await open(found, false)
  if (!opened) return undefined
  const client = await opened.lib.resume(opened.signer.address, localStorage)
  if (!client) { session = undefined; return undefined }
  opened.client = client
  return opened
}

/** The person's Derive connection: reads their account and trades for them. Throws Derive's NO_ACCOUNT for a wallet that never deposited. */
export async function client(from: Session): Promise<Client> {
  const made = from.client ?? await from.lib.tradingClient(from.signer, localStorage)
  // The wallet changed account while this was opening: nothing more is done for the old one.
  if (session !== from) { made.close().catch(() => {}); throw new Error('The wallet changed account. Connect again.') }
  return from.client = made
}

/** Ends this browser's trading key at Derive and forgets the wallet. */
export async function disconnect(): Promise<void> {
  if (!session) return
  await session.lib.endKey(session.signer, localStorage)
  localStorage.removeItem(REMEMBERED)
  end()
}
