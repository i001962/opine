import type { Signer } from './account'

type Lib = typeof import('./account')
type Client = Awaited<ReturnType<Lib['ownerClient']>>
/**
 * One wallet connection for the visit, shared by the trade panel and the positions page. The wallet code loads only
 * when someone first presses a button that needs it.
 * ponytail: a full reload asks the wallet to log in again; open the stored trading key directly if that grates.
 */
export type Session = { lib: Lib; signer: Signer; wallet: import('ethers').JsonRpcSigner; owner?: Client; trader?: Client }
let session: Session | undefined

export const current = () => session

/** Connects the browser wallet, asking it to. Throws a plain sentence when there is none. */
export async function connect(): Promise<Session> {
  if (session) return session
  const lib = await import('./account')
  const injected = (window as unknown as { ethereum?: import('ethers').Eip1193Provider }).ethereum
  if (!injected) throw new Error('No wallet found in this browser.')
  const { BrowserProvider } = await import('ethers')
  const provider = new BrowserProvider(injected, 'any')
  await provider.send('eth_requestAccounts', [])
  // Wallets refuse to sign typed data for a chain they are not on.
  await provider.send('wallet_switchEthereumChain', [{ chainId: `0x${lib.CHAIN_ID.toString(16)}` }])
  const wallet = await provider.getSigner()
  return session = { lib, wallet, signer: { address: await wallet.getAddress(), signMessage: message => wallet.signMessage(message), signTypedData: (domain, types, message) => wallet.signTypedData(domain, types, message) } }
}

/** The connection logged in as the owner (one signature a visit). Throws Derive's NO_ACCOUNT for a wallet that never deposited. */
export async function owner(from: Session): Promise<Client> {
  return from.owner ??= await from.lib.ownerClient(from.signer)
}

/** The connection that can trade (one more signature, once a month a browser). */
export async function trader(from: Session): Promise<Client> {
  return from.trader ??= await from.lib.tradingClient(await owner(from), from.signer, localStorage)
}
