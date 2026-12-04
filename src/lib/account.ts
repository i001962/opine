import { DeriveClient, OffchainScope, ProtocolScopeCode, loginParams, resolveNetwork } from '@derivexyz/derive-ts'
import { encodeSetSessionKeyActionData } from '@derivexyz/derive-ts/codecs'
import { Wallet } from 'ethers'
import { NETWORK } from './derive-wire'

/**
 * A person's own Derive account, driven from the browser over Derive's socket. Their wallet signs twice: once to log
 * in, once to allow a 30-day key that can trade and nothing else. That key stays in this browser and signs the orders.
 * Nothing here holds funds or keys on a server.
 */
const net = resolveNetwork(NETWORK)
/** The chain the owner's wallet signs on. */
export const CHAIN_ID = net.chainId

/** The owner's wallet, as much of it as is used: a browser wallet or, in tests, a plain key. */
export type Signer = {
  address: string
  signMessage: (message: string) => Promise<string>
  signTypedData: (domain: object, types: Record<string, { name: string; type: string }[]>, message: Record<string, unknown>) => Promise<string>
}

// The SDK signs a raw digest; a browser wallet needs the same thing as typed data. The verifying contract is the SDK's.
const MATCHING = '0xeB8d770ec18DB98Db922E9D83260A585b9F0DeAD'
const ACTION = { Action: [
  { name: 'subaccountId', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'module', type: 'address' }, { name: 'data', type: 'bytes' },
  { name: 'expiry', type: 'uint256' }, { name: 'owner', type: 'address' }, { name: 'signer', type: 'address' },
] }

/** Derive's error for a wallet that has never deposited. */
export const NO_ACCOUNT = 14000
export const errorCode = (error: unknown) => (error as { code?: number } | null)?.code
export const errorText = (error: unknown) => error instanceof Error ? error.message.replace(/^(private|public)\/\w+: /, '') : 'Derive did not answer.'

type Loose = { send: (method: string, params: object) => Promise<unknown> }
const call = <T>(client: DeriveClient, method: string, params: object) => (client as unknown as Loose).send(method, params) as Promise<T>

/** A connection logged in as the owner. Throws with code NO_ACCOUNT when the wallet has no Derive account yet. */
export async function ownerClient(signer: Signer): Promise<DeriveClient> {
  const client = new DeriveClient({ network: NETWORK })
  await client.connect()
  await call(client, 'public/login', await loginParams({ ownerAddress: signer.address, signer: { signMessage: signer.signMessage } }))
  return client
}

type Manager = { manager_id: number; instruments: string[]; collaterals: { name: string; min_deposit_usd?: string; erc20: { decimals: number; underlying_erc20: string } }[] }
/** Derive keeps markets in groups (BTC and ETH together, HYPE apart, and so on). An account trades one group. */
async function managerFor(client: DeriveClient, asset: string): Promise<Manager> {
  const universes = await call<{ managers: (Manager & { margin_type: string })[] }[]>(client, 'public/get_risk_universes', {})
  const manager = universes.flatMap(universe => universe.managers)
    .find(item => item.margin_type === 'SM' && item.instruments.includes(`${asset}-OPTION`) && item.collaterals.some(collateral => collateral.name === 'USDC'))
  if (!manager) throw new Error(`Derive has no USDC account type for ${asset} options.`)
  return manager
}

export type Account = { subaccountId: number; usdc: number }
/** The owner's account for this asset's market group, with its USDC, or null when they have none there yet. */
export async function accountFor(client: DeriveClient, owner: string, asset: string): Promise<Account | null> {
  const [manager, { subaccount_ids: ids }] = await Promise.all([managerFor(client, asset), call<{ subaccount_ids: number[] }>(client, 'private/get_subaccounts', { wallet: owner })])
  for (const subaccountId of ids) {
    const account = await call<{ manager_id?: number; collaterals?: { asset_name: string; amount: string }[] }>(client, 'private/get_subaccount', { subaccount_id: subaccountId })
    if (account.manager_id === manager.manager_id) return { subaccountId, usdc: Number(account.collaterals?.find(item => item.asset_name === 'USDC')?.amount ?? 0) }
  }
  return null
}

/** Where to send USDC for this asset's account: into it, or (with no account yet) to open it. Needs no login. */
export async function depositAddress(owner: string, asset: string, subaccountId?: number): Promise<{ address: string; token: string; decimals: number; least: number }> {
  const client = new DeriveClient({ network: NETWORK })
  await client.connect()
  const manager = await managerFor(client, asset)
  const registered = await client.deposits.depositAddress.register(subaccountId != null ? { wallet: owner, subaccountId } : { wallet: owner, managerId: manager.manager_id })
  // The exchange's own answer for which USDC it takes, not the SDK's bundled address.
  const usdc = manager.collaterals.find(item => item.name === 'USDC')!
  return { address: (registered as { deposit_address: string }).deposit_address, token: usdc.erc20.underlying_erc20, decimals: usdc.erc20.decimals, least: Number(usdc.min_deposit_usd) || 0 }
}

const stored = (owner: string) => `opine:key:${NETWORK}:${owner.toLowerCase()}`

/** A connection that can trade for the owner: with the key this browser already holds, or a new one the owner allows. */
export async function tradingClient(owner: DeriveClient, signer: Signer, store: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>): Promise<DeriveClient> {
  const open = async (key: string) => {
    const client = new DeriveClient({ network: NETWORK, sessionKey: key, ownerAddress: signer.address })
    await client.connect()
    await client.login()
    return client
  }
  const held = store.getItem(stored(signer.address))
  if (held) try { return await open(held) } catch { store.removeItem(stored(signer.address)) /* expired or revoked */ }

  const key = Wallet.createRandom(), now = Math.floor(Date.now() / 1000), expirySec = now + 30 * 24 * 3600
  // Options only, on the book and by quote request. It cannot withdraw or transfer.
  const scopes = [ProtocolScopeCode.TradeOrderbookOption, ProtocolScopeCode.TradeRfqOption]
  const fields = {
    subaccountId: 0n, nonce: BigInt(Date.now()) * 1_000_000n + BigInt(Math.floor(Math.random() * 1e6)), module: net.modules.setSessionKey,
    data: encodeSetSessionKeyActionData({ sessionKey: key.address, expirySec, scopes, subaccountIds: [] }),
    expiry: BigInt(now + 600), owner: signer.address, signer: signer.address,
  }
  const signature = await signer.signTypedData({ name: 'Matching', version: '1.0', chainId: net.chainId, verifyingContract: MATCHING }, ACTION, fields)
  await call(owner, 'private/set_session_key', {
    wallet: signer.address, public_session_key: key.address, expiry_sec: expirySec, subaccount_ids: null, nonce: fields.nonce.toString(), signer: signer.address,
    signature, signature_expiry_sec: Number(fields.expiry), protocol_scopes: ['trade:orderbook:option', 'trade:rfq:option'], offchain_scopes: [OffchainScope.AccountInfo], label: 'opine',
  })
  store.setItem(stored(signer.address), key.privateKey)
  return open(key.privateKey)
}

export type OrderLeg = { instrument: string; side: 'buy' | 'sell'; amount: number; price: number }
const text = (value: number) => value.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 8 })

export type Quote = { rfqId: string; cost: number; fee: number; quote: object; maxFee: string }
const legsAsked = (legs: readonly OrderLeg[]) => legs.map(leg => ({ instrumentName: leg.instrument, amount: text(leg.amount), direction: leg.side }))

/**
 * Asks market makers to price every leg as one package, and waits a short while for the best answer. `cost` is what
 * the package costs (negative when it pays you), before `fee`. Null when nobody quoted in time. An unanswered or
 * unwanted request should be withdrawn with `withdraw`.
 */
export async function ask(client: DeriveClient, subaccountId: number, legs: readonly OrderLeg[], ceiling?: number, waitMs = 12_000): Promise<Quote | { refused: string } | null> {
  const asked = legsAsked(legs)
  const rfq = await client.rfq.sendRfq({ subaccountId, legs: asked, label: 'opine', ...(ceiling === undefined ? {} : { maxTotalCost: ceiling.toFixed(2) }) })
  for (const until = Date.now() + waitMs; Date.now() < until; await new Promise(resolve => setTimeout(resolve, 1_000))) {
    const best = await client.rfq.getBestQuote({ subaccountId, rfqId: rfq.rfq_id, direction: 'buy', legs: asked })
    if (!best.best_quote) continue
    if (!best.is_valid) { await withdraw(client, subaccountId, rfq.rfq_id); return { refused: best.invalid_reason ?? 'Derive would not accept this trade.' } }
    const cost = Number(best.estimated_total_cost), fee = Number(best.estimated_fee)
    if (ceiling !== undefined && !(cost + fee <= ceiling)) continue
    return { rfqId: rfq.rfq_id, cost, fee, quote: best.best_quote, maxFee: best.suggested_max_fee }
  }
  await withdraw(client, subaccountId, rfq.rfq_id)
  return null
}

export const withdraw = (client: DeriveClient, subaccountId: number, rfqId: string) => client.rfq.cancelRfq({ subaccountId, rfqId }).then(() => {}, () => {})

/** Fills a quote from `ask`: every leg, or nothing. */
export async function fill(client: DeriveClient, subaccountId: number, quote: Quote): Promise<void> {
  await client.rfq.executeQuote({ subaccountId, quote: quote.quote as never, maxFee: quote.maxFee, enableTakerProtection: true, label: 'opine' })
}

/** Take: every leg in one request, filled whole or not at all, for no more than `ceiling` in total. */
export async function take(client: DeriveClient, subaccountId: number, legs: readonly OrderLeg[], ceiling: number): Promise<{ filled: true; cost: number; fee: number } | { filled: false; why: string }> {
  const quote = await ask(client, subaccountId, legs, ceiling)
  if (!quote) return { filled: false, why: 'No market maker quoted this within your limit.' }
  if ('refused' in quote) return { filled: false, why: quote.refused }
  await fill(client, subaccountId, quote)
  return { filled: true, cost: quote.cost, fee: quote.fee }
}

/** Rest: each leg posted on the book at its own price, to wait. Returns how many Derive accepted, and the first refusal. */
export async function rest(client: DeriveClient, subaccountId: number, legs: readonly OrderLeg[], tick: number): Promise<{ posted: number; refused?: string }> {
  let posted = 0
  for (const leg of legs) {
    try {
      await client.orders.place({ subaccountId, instrumentName: leg.instrument, direction: leg.side, amount: text(leg.amount),
        limitPrice: leg.price.toFixed(Math.max(0, Math.ceil(-Math.log10(tick)))), orderType: 'limit', timeInForce: 'post_only', label: 'opine',
        // Derive cancels an order when its signature expires, and the SDK's default is five minutes. A resting order waits until its option settles.
        signatureExpirySec: settles(leg.instrument) })
      posted++
    } catch (error) {
      return { posted, refused: errorText(error) }
    }
  }
  return { posted }
}

/** When an option settles, in seconds: 08:00 UTC on the date in its name (ETH-20261218-1500-C). */
export function settles(instrument: string): number {
  const date = instrument.split('-')[1] ?? ''
  return Date.UTC(Number(date.slice(0, 4)), Number(date.slice(4, 6)) - 1, Number(date.slice(6, 8)), 8) / 1000
}

export type Position = { instrument: string; amount: number; paid: number; mark: number; value: number; profit: number }
export type Resting = { id: string; instrument: string; side: 'buy' | 'sell'; amount: number; filled: number; price: number }
export type Holding = { subaccountId: number; usdc: number; positions: Position[]; orders: Resting[] }

/** Everything the owner holds on Derive: per account, its USDC, its option positions and its orders waiting on the book. */
export async function holdings(client: DeriveClient, owner: string): Promise<Holding[]> {
  type Wire = {
    collaterals?: { asset_name: string; amount: string }[]
    positions?: { instrument_type: string; instrument_name: string; amount: string; average_price: string; mark_price: string; mark_value: string; unrealized_pnl: string }[]
    open_orders?: { order_id: string; instrument_name: string; direction: 'buy' | 'sell'; amount: string; filled_amount: string; limit_price: string }[]
  }
  const { subaccount_ids: ids } = await call<{ subaccount_ids: number[] }>(client, 'private/get_subaccounts', { wallet: owner })
  return Promise.all(ids.map(async subaccountId => {
    const account = await call<Wire>(client, 'private/get_subaccount', { subaccount_id: subaccountId })
    return {
      subaccountId, usdc: Number(account.collaterals?.find(item => item.asset_name === 'USDC')?.amount ?? 0),
      positions: (account.positions ?? []).filter(item => item.instrument_type === 'option' && Number(item.amount) !== 0).map(item => ({
        instrument: item.instrument_name, amount: Number(item.amount), paid: Number(item.average_price), mark: Number(item.mark_price), value: Number(item.mark_value), profit: Number(item.unrealized_pnl) })),
      orders: (account.open_orders ?? []).map(item => ({ id: item.order_id, instrument: item.instrument_name, side: item.direction, amount: Number(item.amount), filled: Number(item.filled_amount), price: Number(item.limit_price) })),
    }
  }))
}

/** Takes an order off the book. */
export async function cancel(client: DeriveClient, subaccountId: number, order: Resting): Promise<void> {
  await client.orders.cancel({ subaccountId, orderId: order.id, instrumentName: order.instrument })
}
