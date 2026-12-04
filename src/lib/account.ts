import { DeriveClient, OffchainScope, ProtocolScopeCode, loginParams, resolveNetwork } from '@derivexyz/derive-ts'
import { encodeSetSessionKeyActionData, encodeWithdrawal } from '@derivexyz/derive-ts/codecs'
import { Wallet, keccak256 } from 'ethers'
import { NETWORK } from './derive-wire'

/**
 * A person's own Derive account, driven from the browser over Derive's socket. Their wallet signs twice, once a month:
 * to log in, and to allow a key that can trade options and nothing else. That key stays in this browser and signs the
 * orders. Taking money out is signed by the wallet itself, every time. Nothing here holds funds or keys on a server.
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
const DOMAIN = { name: 'Matching', version: '1.0', chainId: net.chainId, verifyingContract: MATCHING }
const ACTION = { Action: [
  { name: 'subaccountId', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'module', type: 'address' }, { name: 'data', type: 'bytes' },
  { name: 'expiry', type: 'uint256' }, { name: 'owner', type: 'address' }, { name: 'signer', type: 'address' },
] }

/** One Derive action (allowing a key, a withdrawal) signed by the owner's wallet, good for ten minutes. */
async function signAction(signer: Signer, subaccountId: number, module: string, data: string) {
  const now = Math.floor(Date.now() / 1000), nonce = BigInt(Date.now()) * 1_000_000n + BigInt(Math.floor(Math.random() * 1e6))
  const signature = await signer.signTypedData(DOMAIN, ACTION, { subaccountId: BigInt(subaccountId), nonce, module, data, expiry: BigInt(now + 600), owner: signer.address, signer: signer.address })
  return { nonce: nonce.toString(), signer: signer.address, signature, signature_expiry_sec: now + 600 }
}

export { NO_ACCOUNT, TOO_MANY_KEYS, errorCode, errorText } from './errors'
import { NO_ACCOUNT, errorCode, errorText } from './errors'

type Loose = { send: (method: string, params: object) => Promise<unknown> }
const call = <T>(client: DeriveClient, method: string, params: object) => (client as unknown as Loose).send(method, params) as Promise<T>

// A signed login is kept for a few minutes, so waiting for a first deposit to land does not ask the wallet again and again.
const logins = new Map<string, { at: number; params: object }>()
/** A connection logged in as the owner. Throws with code NO_ACCOUNT when the wallet has no Derive account yet. */
export async function ownerClient(signer: Signer): Promise<DeriveClient> {
  const client = new DeriveClient({ network: NETWORK }), who = signer.address.toLowerCase()
  await client.connect()
  try {
    const kept = logins.get(who), reuse = !!kept && Date.now() - kept.at < 4 * 60_000
    const login = reuse ? kept : { at: Date.now(), params: await loginParams({ ownerAddress: signer.address, signer: { signMessage: signer.signMessage } }) }
    logins.set(who, login)
    try {
      await call(client, 'public/login', login.params)
    } catch (error) {
      if (!reuse || errorCode(error) === NO_ACCOUNT) throw error
      // The kept login went stale: sign a new one.
      logins.delete(who)
      await client.close()
      return ownerClient(signer)
    }
    return client
  } catch (error) {
    await client.close().catch(() => {})
    throw error
  }
}

type Manager = { manager_id: number; instruments: string[]; collaterals: { name: string; address: string; min_deposit_usd?: string; erc20: { decimals: number; underlying_erc20: string } }[] }
const usdcOf = (manager: Manager) => manager.collaterals.find(collateral => collateral.name === 'USDC')
/** Derive keeps markets in groups (BTC and ETH together, HYPE apart, and so on). An account trades one group. These are the groups' USDC account types. */
async function managers(client: DeriveClient): Promise<Manager[]> {
  const universes = await call<{ managers: (Manager & { margin_type: string })[] }[]>(client, 'public/get_risk_universes', {})
  return universes.flatMap(universe => universe.managers).filter(item => item.margin_type === 'SM' && usdcOf(item))
}
const optionsOf = (manager: Manager) => manager.instruments.filter(name => name.endsWith('-OPTION')).map(name => name.split('-')[0])
async function managerFor(client: DeriveClient, asset: string): Promise<Manager> {
  const manager = (await managers(client)).find(item => optionsOf(item).includes(asset))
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

// On mainnet the only token ever sent is Ethereum's own USDC, whatever any answer says.
const MAINNET_USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
/** Where to send USDC for this asset's account: into it, or (with no account yet) to open it. Needs no login. */
export async function depositAddress(owner: string, asset: string, subaccountId?: number): Promise<{ address: string; token: string; decimals: number; least: number }> {
  const client = new DeriveClient({ network: NETWORK })
  await client.connect()
  try {
    const manager = await managerFor(client, asset), usdc = usdcOf(manager)!
    const token = usdc.erc20.underlying_erc20
    if (NETWORK === 'mainnet' && token.toLowerCase() !== MAINNET_USDC.toLowerCase()) throw new Error('Derive named an unexpected USDC token. Nothing was sent.')
    const registered = await client.deposits.depositAddress.register(subaccountId != null ? { wallet: owner, subaccountId } : { wallet: owner, managerId: manager.manager_id })
    return { address: (registered as { deposit_address: string }).deposit_address, token, decimals: usdc.erc20.decimals, least: Number(usdc.min_deposit_usd) || 0 }
  } finally {
    await client.close().catch(() => {})
  }
}

const stored = (owner: string) => `opine:key:${NETWORK}:${owner.toLowerCase()}`
type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
// Derive will not let an order outlive the key that signed it, so the key's life is also the longest a resting order can wait.
const KEY_DAYS = 30

async function open(key: string, owner: string): Promise<DeriveClient> {
  const client = new DeriveClient({ network: NETWORK, sessionKey: key, ownerAddress: owner })
  await client.connect()
  try { await client.login() } catch (error) { await client.close().catch(() => {}); throw error }
  return client
}

/** Registers a trading key for the owner until `expirySec`. Options only, on the book and by quote request: it cannot withdraw or transfer. */
async function allow(client: DeriveClient, signer: Signer, key: string, expirySec: number) {
  const data = encodeSetSessionKeyActionData({ sessionKey: key, expirySec, scopes: [ProtocolScopeCode.TradeOrderbookOption, ProtocolScopeCode.TradeRfqOption], subaccountIds: [] })
  await call(client, 'private/set_session_key', {
    wallet: signer.address, public_session_key: key, expiry_sec: expirySec, subaccount_ids: null, ...await signAction(signer, 0, net.modules.setSessionKey, data),
    protocol_scopes: ['trade:orderbook:option', 'trade:rfq:option'], offchain_scopes: [OffchainScope.AccountInfo], label: 'opine',
  })
}

/** The connection for a key this browser already holds, with no wallet prompt, or null. */
export async function resume(owner: string, store: Store): Promise<DeriveClient | null> {
  const held = store.getItem(stored(owner))
  if (!held) return null
  try { return await open(held, owner) } catch { store.removeItem(stored(owner)); return null /* expired or ended */ }
}

// Derive allows a wallet six trading keys, and expired ones keep their place. So a wallet has one key here, always the
// same: it is made from the wallet's signature of this fixed text, and allowing it again only renews it.
// ponytail: a wallet that signs the same text differently each time would get a new key per sign-in and run out of places; none of the common ones do.
// ponytail: the key cannot be rotated. If a copy of it was ever taken from a browser, allowing it again revives the copy (trading only, never withdrawal). Rotation needs a counter kept at Derive and uses up one of the six places each time.
const KEY_TEXT = `Opine trading key (${NETWORK})\n\nSign this only on opine.money. It lets this browser trade options for you on Derive. It cannot withdraw or transfer your money.`

/**
 * The person's connection to Derive: it reads their account and trades options for them. With the key this browser
 * already holds it opens silently; otherwise the wallet signs to remake the key, and if Derive no longer honours it,
 * logs in and allows it for a month. Throws with code NO_ACCOUNT when the wallet has never deposited.
 */
export async function tradingClient(signer: Signer, store: Store): Promise<DeriveClient> {
  const resumed = await resume(signer.address, store)
  if (resumed) {
    // A key with under a day left would refuse signatures mid-trade: the wallet renews it now.
    if (await keyEnds(resumed, signer.address, store) < Date.now() / 1000 + 24 * 3600) await renewKey(signer, store)
    return resumed
  }
  const key = new Wallet(keccak256(await signer.signMessage(KEY_TEXT)))
  const opened = await open(key.privateKey, signer.address).catch(async error => {
    if (errorCode(error) === NO_ACCOUNT) throw error
    await asOwner(signer, owner => allow(owner, signer, key.address, Math.floor(Date.now() / 1000) + KEY_DAYS * 24 * 3600))
    return open(key.privateKey, signer.address)
  })
  store.setItem(stored(signer.address), key.privateKey)
  return opened
}

/** When the wallet's trading key stops working, in seconds. */
export async function keyEnds(client: DeriveClient, owner: string, store: Store): Promise<number> {
  const held = store.getItem(stored(owner)), address = held ? new Wallet(held).address.toLowerCase() : ''
  const { public_session_keys: keys } = await call<{ public_session_keys: { public_session_key: string; expiry_sec: number }[] }>(client, 'private/session_keys', { wallet: owner })
  return keys.find(key => key.public_session_key.toLowerCase() === address)?.expiry_sec ?? 0
}

/** Allows the wallet's trading key for a full month from now (the wallet logs in and signs). */
export async function renewKey(signer: Signer, store: Store): Promise<void> {
  const held = store.getItem(stored(signer.address))
  if (held) await asOwner(signer, owner => allow(owner, signer, new Wallet(held).address, Math.floor(Date.now() / 1000) + KEY_DAYS * 24 * 3600))
}

/** Ends the wallet's trading key everywhere: Derive is told to stop honouring it (six minutes is the soonest it allows), and it is deleted here. */
export async function endKey(signer: Signer, store: Store): Promise<void> {
  const held = store.getItem(stored(signer.address))
  if (!held) return
  const soon = Math.floor(Date.now() / 1000) + 360
  // A key already ended, or ending sooner, is left alone: allowing it again would bring it back.
  await asOwner(signer, async owner => { if (await keyEnds(owner, signer.address, store) > soon) await allow(owner, signer, new Wallet(held).address, soon) })
  store.removeItem(stored(signer.address))
}

/** Derive takes key changes and withdrawals only from a connection the wallet itself logged in, never from the trading key's. */
async function asOwner<T>(signer: Signer, act: (owner: DeriveClient) => Promise<T>): Promise<T> {
  const owner = await ownerClient(signer)
  try { return await act(owner) } finally { await owner.close().catch(() => {}) }
}

/** What Derive charges at most to send money back to the wallet. */
export const WITHDRAW_FEE = 1
/** Sends USDC from an account back to the owner's own wallet. The wallet signs it; the trading key cannot. */
export const withdrawUsdc = (signer: Signer, subaccountId: number, amount: number) => asOwner(signer, async client => {
  const [groups, account] = await Promise.all([managers(client), call<{ manager_id?: number }>(client, 'private/get_subaccount', { subaccount_id: subaccountId })])
  const manager = groups.find(item => item.manager_id === account.manager_id)
  if (!manager) throw new Error('This account cannot be withdrawn from here.')
  const usdc = usdcOf(manager)!, sum = amount.toFixed(2)
  const data = encodeWithdrawal({ protocolAsset: usdc.address, maxFeeUsd: String(WITHDRAW_FEE), recipient: signer.address, amount: sum, decimals: usdc.erc20.decimals, forceBatch: false })
  await call(client, 'private/withdraw', {
    subaccount_id: subaccountId, asset_name: 'USDC', amount_in_underlying: sum, max_fee_usd: String(WITHDRAW_FEE), force_batch: false, recipient: signer.address,
    ...await signAction(signer, subaccountId, net.modules.withdrawal, data),
  })
})

export type OrderLeg = { instrument: string; side: 'buy' | 'sell'; amount: number; price: number }
const text = (value: number) => value.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 8 })

/** `most` is the most this can cost once filled (the least it pays, when negative): the cost plus the fee allowance that is signed. */
export type Quote = { rfqId: string; cost: number; fee: number; most: number; quote: object; maxFee: string }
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
    // The fee the signature allows is held inside the ceiling too: Derive's suggested allowance is looser than its estimate.
    // Without a ceiling (a close) it is held to half again the estimate, so the amount shown is a floor, not a guess.
    const allowed = Math.floor(Math.min(Number(best.suggested_max_fee), ceiling === undefined ? fee * 1.5 : ceiling - cost) * 1e6) / 1e6
    return { rfqId: rfq.rfq_id, cost, fee, most: cost + allowed, quote: best.best_quote, maxFee: allowed.toFixed(6) }
  }
  await withdraw(client, subaccountId, rfq.rfq_id)
  return null
}

export const withdraw = (client: DeriveClient, subaccountId: number, rfqId: string) => client.rfq.cancelRfq({ subaccountId, rfqId }).then(() => {}, () => {})

/** Fills a quote from `ask`: every leg, or nothing. Returns the fee Derive charged. */
export async function fill(client: DeriveClient, subaccountId: number, quote: Quote): Promise<number> {
  // The signature runs the SDK's hour (Derive refuses shorter ones here). A key is renewed at sign-in when it has under a day left, so it outlives the signature.
  const done = await client.rfq.executeQuote({ subaccountId, quote: quote.quote as never, maxFee: quote.maxFee, enableTakerProtection: true, label: 'opine' })
  const charged = Number((done as { fee?: string }).fee)
  return Number.isFinite(charged) ? charged : quote.fee
}

/** Take: every leg in one request, filled whole or not at all, for no more than `ceiling` in total. */
export async function take(client: DeriveClient, subaccountId: number, legs: readonly OrderLeg[], ceiling: number): Promise<{ filled: true; cost: number; fee: number } | { filled: false; why: string }> {
  const quote = await ask(client, subaccountId, legs, ceiling)
  if (!quote) return { filled: false, why: 'No market maker quoted this within your limit.' }
  if ('refused' in quote) return { filled: false, why: quote.refused }
  return { filled: true, cost: quote.cost, fee: await fill(client, subaccountId, quote) }
}

/** Rest: each leg posted on the book at its own price, to wait. If Derive refuses one, the ones already posted are cancelled (one that filled in that instant stays a position). */
export async function rest(client: DeriveClient, subaccountId: number, legs: readonly OrderLeg[], tick: number, keyEndsAt: number): Promise<{ posted: number; until?: number; refused?: string }> {
  // One label for this set, so exactly these can be taken back.
  const label = `opine-${Date.now().toString(36)}`
  try {
    for (const leg of legs) await client.orders.place({ subaccountId, instrumentName: leg.instrument, direction: leg.side, amount: text(leg.amount),
      limitPrice: leg.price.toFixed(Math.max(0, Math.ceil(-Math.log10(tick)))), orderType: 'limit', timeInForce: 'post_only', label,
      // The fee allowance is the SDK's: Derive refuses a resting order whose allowance is under its own buffer rule, and charges its normal fee whatever the allowance.
      // Derive cancels an order when its signature expires, and the SDK's default is five minutes. A resting order waits until its option settles, or until the key that signed it ends.
      signatureExpirySec: Math.min(settles(leg.instrument), keyEndsAt - 60) })
    return { posted: legs.length, until: Math.min(...legs.map(leg => settles(leg.instrument)), keyEndsAt - 60) }
  } catch (error) {
    const cancelled = await client.orders.cancelByLabel({ subaccountId, label }).then(() => true, () => false)
    return { posted: 0, refused: `${errorText(error)} ${cancelled ? 'The orders already posted were cancelled.' : 'Some orders may still be posted: check Your positions.'}` }
  }
}

/** When an option settles, in seconds: 08:00 UTC on the date in its name (ETH-20261218-1500-C). */
export function settles(instrument: string): number {
  const date = instrument.split('-')[1] ?? ''
  return Date.UTC(Number(date.slice(0, 4)), Number(date.slice(4, 6)) - 1, Number(date.slice(6, 8)), 8) / 1000
}

// ETH-20261218-1500-C, PUMP-20261218-0_003-P
const OPTION = /^\w+-\d{8}-[\d_]+-[CP]$/
export type Position = { instrument: string; amount: number; paid: number; mark: number; value: number; profit: number }
export type Resting = { id: string; instrument: string; side: 'buy' | 'sell'; amount: number; filled: number; price: number }
/** One account: the assets its money can trade, the money, and what it holds. */
export type Holding = { subaccountId: number; assets: string[]; usdc: number; positions: Position[]; orders: Resting[] }

/** Everything the owner holds on Derive: per account that has anything, its USDC, its option positions and its orders waiting on the book. */
export async function holdings(client: DeriveClient, owner: string): Promise<Holding[]> {
  type Wire = {
    manager_id?: number
    collaterals?: { asset_name: string; amount: string }[]
    positions?: { instrument_type: string; instrument_name: string; amount: string; average_price: string; mark_price: string; mark_value: string; unrealized_pnl: string }[]
    open_orders?: { order_id: string; instrument_name: string; direction: 'buy' | 'sell'; amount: string; filled_amount: string; limit_price: string }[]
  }
  const [groups, { subaccount_ids: ids }] = await Promise.all([managers(client), call<{ subaccount_ids: number[] }>(client, 'private/get_subaccounts', { wallet: owner })])
  return (await Promise.all(ids.map(async subaccountId => {
    const account = await call<Wire>(client, 'private/get_subaccount', { subaccount_id: subaccountId })
    return {
      subaccountId, assets: optionsOf(groups.find(item => item.manager_id === account.manager_id) ?? { manager_id: -1, instruments: [], collaterals: [] }),
      usdc: Number(account.collaterals?.find(item => item.asset_name === 'USDC')?.amount ?? 0),
      positions: (account.positions ?? []).filter(item => OPTION.test(item.instrument_name) && Number(item.amount) !== 0).map(item => ({
        instrument: item.instrument_name, amount: Number(item.amount), paid: Number(item.average_price), mark: Number(item.mark_price), value: Number(item.mark_value), profit: Number(item.unrealized_pnl) })),
      orders: (account.open_orders ?? []).filter(item => OPTION.test(item.instrument_name)).map(item => ({ id: item.order_id, instrument: item.instrument_name, side: item.direction, amount: Number(item.amount), filled: Number(item.filled_amount), price: Number(item.limit_price) })),
    }
  }))).filter(account => account.usdc > 0 || account.positions.length > 0 || account.orders.length > 0)
}

/** Takes an order off the book. */
export async function cancel(client: DeriveClient, subaccountId: number, order: Resting): Promise<void> {
  await client.orders.cancel({ subaccountId, orderId: order.id, instrumentName: order.instrument })
}
