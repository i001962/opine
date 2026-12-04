/**
 * Walks the account layer on Derive testnet with a throwaway key: log in, find or open the account, allow the trading
 * key, then a small Take and a small Rest. Run: NEXT_PUBLIC_DERIVE_NETWORK=testnet npx tsx scripts/testnet-walk.ts <keyfile> [asset]
 * The key needs Sepolia ETH for gas and testnet USDC sent to the deposit address this prints.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { Wallet } from 'ethers'
import { NETWORK } from '../src/lib/derive-wire'
import { NO_ACCOUNT, keyEnds, ask, cancel, endKey, fill, holdings, accountFor, depositAddress, errorCode, errorText, rest, take, tradingClient, withdrawUsdc, type Signer } from '../src/lib/account'

if (NETWORK !== 'testnet') throw new Error('Set NEXT_PUBLIC_DERIVE_NETWORK=testnet: this script never runs against mainnet.')
const wallet = new Wallet(readFileSync(process.argv[2], 'utf8').trim()), asset = process.argv[3] ?? 'ETH'
const signer: Signer = { address: wallet.address, signMessage: message => wallet.signMessage(message), signTypedData: (domain, types, message) => wallet.signTypedData(domain, types, message) }
// The trading key is kept beside the keyfile between runs: Derive allows a wallet only a few keys at once.
const kept = `${process.argv[2]}.session`, memory = new Map<string, string>(existsSync(kept) ? JSON.parse(readFileSync(kept, 'utf8')) : [])
const keep = () => writeFileSync(kept, JSON.stringify([...memory])), store = { getItem: (key: string) => memory.get(key) ?? null, setItem: (key: string, value: string) => { memory.set(key, value); keep() }, removeItem: (key: string) => { memory.delete(key); keep() } }

console.log('owner', wallet.address, 'asset', asset)
// One connection does everything: it signs in and allows the key once, then reads the account and trades with that key.
const trader = await tradingClient(signer, store).catch(async error => {
  if (errorCode(error) !== NO_ACCOUNT) throw error
  console.log('no account yet; deposit testnet USDC to', await depositAddress(wallet.address, asset))
  process.exit(0)
})
console.log('trading key allowed')
const account = await accountFor(trader, wallet.address, asset)
if (!account) { console.log('no account for this market group; deposit to', await depositAddress(wallet.address, asset)); process.exit(0) }
console.log('account', account)

// The smallest call spread near the money, on the first date at least two days out.
const raw = trader as unknown as { send: <T>(method: string, params: object) => Promise<T> }
const listed = await raw.send<{ instruments: { instrument_name: string; option_details: { expiry: number } }[] }>('public/get_all_instruments', { currency: asset, expired: false, instrument_type: 'option', page: 1, page_size: 1000 })
const date = listed.instruments.filter(item => item.option_details.expiry * 1000 > Date.now() + 2 * 86_400_000).map(item => item.instrument_name.split('-')[1]).sort()[0]
const tickers = Object.entries((await raw.send<{ tickers: Record<string, { I: string; a: string; b: string }> }>('public/get_tickers', { instrument_type: 'option', currency: asset, expiry_date: date })).tickers)
const calls = tickers.filter(([name]) => name.endsWith('-C')).map(([name, t]) => ({ name, strike: Number(name.split('-')[2]), ask: Number(t.a), bid: Number(t.b), spot: Number(t.I) })).sort((a, b) => a.strike - b.strike)
const at = calls.findIndex(call => call.strike >= calls[0].spot), low = calls[at], high = calls[at + 1]
console.log('spread', low, high)
const legs = [{ instrument: low.name, side: 'buy' as const, amount: 0.1, price: low.ask }, { instrument: high.name, side: 'sell' as const, amount: 0.1, price: high.bid }]
console.log('take', await take(trader, account.subaccountId, legs, 0.1 * (high.strike - low.strike)).catch(error => `refused: ${errorText(error)}`))
console.log('rest', await rest(trader, account.subaccountId, [{ instrument: low.name, side: 'buy', amount: 0.1, price: Math.max(0.1, Math.floor(low.bid * 5) / 10) }], 0.1, await keyEnds(trader, wallet.address, store)))

// With `close` as the last argument, what the positions page does: read what is held, close each trade whole through one quote, take resting orders off.
if (!process.argv.includes('close')) process.exit(0)
const before = await holdings(trader, wallet.address)
console.log('held', JSON.stringify(before))
for (const held of before) {
  for (const order of held.orders) await cancel(trader, held.subaccountId, order)
  if (!held.positions.length) continue
  const quote = await ask(trader, held.subaccountId, held.positions.map(leg => ({ instrument: leg.instrument, side: leg.amount > 0 ? 'sell' as const : 'buy' as const, amount: Math.abs(leg.amount), price: leg.mark })))
  console.log('close quote', quote && ('refused' in quote ? quote : { cost: quote.cost, fee: quote.fee }))
  if (quote && !('refused' in quote)) await fill(trader, held.subaccountId, quote)
}
// Derive shows a fill or a cancel on the account a moment later.
await new Promise(resolve => setTimeout(resolve, 4_000))
console.log('after', JSON.stringify(await holdings(trader, wallet.address)))

// With `out` too: take $5 back to the wallet (the wallet signs it), then end the trading key.
if (process.argv.includes('out')) {
  await withdrawUsdc(signer, account.subaccountId, 5)
  console.log('withdrawal of $5 accepted')
  await endKey(signer, store)
  console.log('trading key ended; kept here:', memory.size)
}
process.exit(0)
