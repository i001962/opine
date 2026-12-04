# Opine design

Built under the working name Probility; renamed Opine on 2026-12-04, when it replaced the earlier Opine app in this repository and at opine.money. The earlier app (Vite, Privy sign-in, live Derive orders) is at the tag `opine-v1`.

Placeholder name. Metalog's interface over the Derive options book instead of Defifa.

## Intent

Answer one question per asset and date: what is the probability distribution of the asset's price on that date? The answer comes from prices people are trading at on Derive, not from a model of ours.

Step 2 lets a user disagree: they shape their own distribution, and the engine turns it into the options orders that move the book's distribution toward theirs with the most effect per dollar. The chart shows the current shape, the user's shape and the resulting shape, as Metalog does.

## Goals, non-goals

- Step 1 (implemented, checked in a browser against live Derive data on 2026-12-04): choose an asset and an expiry in the headline, read the implied distribution, ask "what is the chance it ends at or above X", all updating live.
- Step 2 (not built, needs its own design): the user's shape, the order engine, signing and sending orders.
- Not a goal: a general options trading screen, greeks, portfolio views.
- Would be a failure: showing a smooth curve where the book has no quotes without saying so, or presenting an implied probability as a forecast.

## Approaches considered for step 1

1. **Breeden-Litzenberger from a vol per strike (chosen).** The chance of ending above a strike is minus the slope of the call price across strikes, `N(d2) − F * n(d1) * √T * dσ/dK`, with `F` the expiry's forward (`option_pricing.f`) and `dσ/dK` a centered difference between neighboring strikes. Closed form, and the book moves it, which step 2 needs. It is an estimate: discrete quotes do not fix the slope of the smile, and the result is repaired where it implies a negative chance.
2. **Finite differences of quoted call prices.** Model-free, but the bid/ask noise on neighboring strikes is larger than the differences, so the shape is jagged and often negative.
3. **Derive's mark vols only.** Smoothest and one line, but marks come from Derive's pricing feed. Orders on the book do not move them directly, so step 2 could not show its own effect.

The vol per strike is **Derive's mark held inside the book's best bid and ask**, taking calls and puts together (they share one vol at a strike). A quote moves the estimate only as far as it rules the mark out. A plain bid/ask midpoint was tried first and dropped: far-dated quotes are 20 to 30 vol points wide, the midpoint is noise there, and 24 of 34 strikes on ETH June 2027 came out negative. So the shape between quotes is Derive's pricing model, bounded by real orders; the page says this and counts the strikes quoted on both sides.

## How step 1 works

- `src/lib/derive.ts` (server only) reads `public/get_all_currencies`, `public/get_all_instruments` (paged to the end) and `public/get_tickers` from `https://api.derive.xyz/v3`. Derive sends no CORS allow-origin, so the browser cannot make these. Results are held in memory, 10 s for tickers and 5 min for the lists. Derive allows 25 public requests per 5 s per IP.
- Assets are every currency Derive lists with an options market (18 on 2026-12-04), ordered by option open interest in dollars. No list is kept here.
- `src/lib/derive-wire.ts` (pure) parses Derive's ticker format for both the server and the browser. Decimal strikes are written `0_038` in instrument names.
- The browser opens `wss://api.derive.xyz/v3/ws` directly (Derive accepts browser origins on the socket) and subscribes to `ticker_slim.<instrument>.1000` for every option of the chosen expiry. Each pushes about once a second and carries the index price, so spot needs no channel of its own. The chart recomputes once a second. If the socket drops it reconnects every 3 s and the page shows the time of the last read instead of "Live".
- `src/domain/implied.ts` (pure) turns one expiry's quotes into ranges and a probability share per range. Strikes are the range edges; the ends are open. Strikes outside the 0.5% to 99.5% span fold into the open ends. The first read fixes which strikes the chart spans, so a live axis does not jump. Where the raw cumulative chance falls, isotonic regression replaces the falling run with its average (a running maximum let one stray quote flatten every strike after it); the count of strikes moved is shown.
- `src/domain/distribution.ts` is Metalog's metalog math, unchanged. The smooth "Market curve" is a metalog fitted to the **logarithm** of price through the cumulative chance at each strike, so it has no chance below zero and a long right tail. It is shown only if it stays within 5 points of the strikes' cumulative chance; answers at a strike always come from the shares, and the curve only spreads a range's share inside it.
- Tails: a price has no overflow bucket. The axis runs past the outermost strikes to where the curve leaves 0.5% (at most a quarter of the strike span, never below zero), and each tail is drawn as a dashed bar holding the tail's exact share as the curve spreads it.
- `src/components/DistributionChart.tsx` is Metalog's `PositionChart` cut down to the market bars, market curve, "Now" marker and the at-or-above question, with price formatting. `src/components/Market.tsx` holds the headline (asset and date are buttons in its type, each opening a menu of links in the site's style; a native select was dropped because the browser sizes its menu from the 46px headline and gives no control over it), the socket and the facts line.
- Unknown stays unknown: a failed read or an expiry with fewer than three usable strikes shows an error, never an empty or flat chart.

The probabilities are risk-neutral: what option prices imply, including what traders pay for protection. The page says so in one line. Derive settles options on its own settlement price at the expiry time shown, not on the instantaneous spot.

## Copied from Metalog, not shared

`distribution.ts` is a verbatim copy and the chart is an adaptation, both from Metalog `origin/main` at `d5fcfd7`. If Probility outlives the experiment, the math moves to one shared package and both apps import it.

## Step 2 direction (to be designed, nothing built)

Known from noop-c (`~/Documents/noop-c`, `bot/derive-signing.js`, `bot/derive-config.js`, `bot/signature-expiry.js`, `docs/derive-v3-cutover.md`):

- Orders are EIP-712 actions signed by a session key for an owner wallet and an integer subaccount, sent to `private/order`. Option price tick 0.1, amount step 0.01, minimum 0.1. Taker fee is $0.50 plus min(0.03% of spot, 12.5% of price) per contract.
- Reads are retried; orders are never retried on timeout.

Observations that shape the engine:

- A range between two strikes is a call spread (or put spread); a peak at a strike is a butterfly. A drawn shape minus the current shape is a list of such spreads.
- The displayed vol at a strike is the mark held inside the best bid and ask. So an order moves the shape exactly when it puts the best bid above the current estimate or the best ask below it: a resting order does this at no cost until someone fills it, bounded by the margin it locks; a taker order does it by consuming quotes and pays the spread and fees. "Most movement per dollar" is a search over which strikes to requote and by how much.
- The resulting shape is predicted by re-running `implied.ts` on the book with our orders added. Resting orders need only the top of book already read; taker orders need depth (`orderbook.<instrument>` on the socket).

### Decided by jango, 2026-12-04

- The engine's objective is the **best bet**: maximise expected payout under the user's shape within a loss cap, never trading past the user's own belief. Shape movement is the consequence, not the target.
- The user chooses to **take** (execute now) or **rest** (post orders) per submission, and how much money to put behind the change.
- Account and execution details come later.

- **Each mode keeps one promise** (jango approved this experience on 2026-12-04):
  - Take: "You're in, now, at the best price." The engine picks the cheaper of book and RFQ and fills together where it can; the routing is never the user's choice. The preview's main picture is the position on the price axis: what is paid, the most that can be lost, where it pays. Shape movement is shown only when real.
  - Rest: "Your view is posted. The market's shape includes it. You pay only if someone takes the other side." Always book orders, so the shape moves by construction and holds while they rest. Its resulting shape is exact: the book already read plus the user's orders.
- The flow: draw the shape and enter an amount; read the disagreement back in words; compare Take and Rest side by side on real numbers; after submitting, the chart keeps the user's stake visible (a taken position as its payout, resting orders as filled or waiting with a cancel) and the live feed shows what the market did next.
- The amount is the most the user can lose; the engine builds only positions whose worst case at expiry stays within it.
- Belief is a centre plus a band: the centre is the mark held inside bid and ask, and the band shows how loosely the book's bids and asks pin it.
- To start, Rest only buys options, so the worst case is the premium however fills land. A narrower-than-market view needs selling and can only be taken. Later the engine can take the protective legs first and rest the remainder.

### Step 2a, built 2026-12-04: the band and the user's shape (no orders)

- **Where marks come from.** Derive's docs (`docs.derive.xyz/oracles.md`) say each expiry's vols come from an SVI curve whose parameters are supplied by a Block Scholes data feed. No page read says orders on Derive's book feed that curve, and none says they do not. So the centre is an outside model's view, held inside Derive's own bids and asks; the band is the part Derive's book decides.
- **The band.** `impliedDistribution` reports `slack`: the median distance from the vol used to the best bid and to the best ask, over strikes quoted on both sides. Re-running it with every vol moved down by one and up by the other gives the narrowest and widest shapes. Each bar is shaded between them. It is a summary: bids and asks strike by strike are too ragged to difference.
- **The user's shape.** Metalog coefficients of log price. There is nothing to switch on: the first drag or arrow key on the chart starts from the market curve and makes it the user's (jango, 2026-12-04: no button first). Dragging sideways multiplies every price, and the peak follows the pointer: up makes the curve taller and narrower, down flatter and wider (`reshape` in `ranges.ts`; jango, 2026-12-04, the reverse of Metalog, where up widens). The shape can be a third as wide as the market's or four times as wide and stops there, and the frame grows to hold its peak whole. Grabbing an outer fifth of the curve and dragging sideways pulls that tail alone (`lean`: the metalog's third term, with the median and the far tail held). Lifting a tail draws the centre toward that side and pressing it down sends it back (`tilt`: the median moves, that tail moves twice as far and the far side's 10% or 90% price holds; the centre travels as far on the price axis as the pointer rises on screen). Every gesture is a continuous function of the pointer (jango, 2026-12-04: no jumps): a drag is measured from where it leaves the tap dead zone, an invalid shape is not drawn and the curve waits, and the trade panel is prepared when the hand lets go, not during the drag. A search for the shape under the pointer was tried and jumped between candidates. jango, 2026-12-04: a first version sharpened or flattened the middle on this gesture and had almost no room to lift; a second slid the median between fixed 10% and 90% prices, which did not raise the tail at all. Sharpening (`peak`: the fourth term, same three prices held, flattening stopped short of the validator's edge where a leaning curve grows a cliff) is a pinch with one finger above the other, or Shift and a vertical drag. Two fingers side by side pinch it narrower or spread it wider, and a trackpad pinch does the same; Arrow keys move it and Shift with an arrow (or up and down) changes the spread, as in Metalog. On a touch screen the finger must rest on the chart for 180 ms before it shapes the curve, so a swipe still scrolls the page; the chart outlines itself when the hold registers. `Market` holds it for the engine to read.
- **The user's numbers** are the market's own answers read at the price the user's curve maps to on the market curve (`movedShareAtOrAbove`): one monotone map, so they always form a distribution and an untouched shape agrees with the market exactly. If the market curve cannot be fitted, the comparison is withheld. The page reads back the range where they differ most.
- Not yet in 2a: orders. See step 2b.

### Step 2b, built 2026-12-04: prepared orders, up to the button (nothing sent)

Once a shape is drawn the page shows the amount, Take or Rest, the profit or loss at every price, the orders, and the final button. Pressing it says trading is not connected.

- **Target** (`targetAtStrikes` in `src/domain/orders.ts`, Claude's choice): at each strike, how much more chance the user gives the ranges beside it than the market does, least favoured strike at zero. It spreads the stake along the whole disagreement. Maximising expected payout literally would put everything on one range.
- **Orders** (`decompose`): a payoff that is straight between strikes is exactly calls at and above its lowest point and puts at and below it, each sized by the change of slope at its strike. Positive is a buy, negative a sell. No optimiser.
- **Take** buys at the best ask and sells at the best bid, flat past the outermost strikes, sized so premium plus fees is the amount. The payoff never goes below zero, and the worst case of the orders as rounded, not their cost alone, is held to the amount. An order bigger than the size shown at the best price is flagged, not repriced (no depth is read).
- **Rest** only buys, as jango approved: it uses the lower convex hull of the target, the part that needs nothing sold, and posts each buy at the user's own price for the option (its mark, moved by what the user's curve adds to its expected payoff, a tick under the ask). A view with nothing left after that (a narrower one) is refused with "can only be taken now". The chart draws the market as it would read with those bids on the book: each bid's price is turned into a vol by inverting the option formula, shifted to agree with Derive's mark vol, and never above the ask's vol. If a bid's vol cannot be found, the moved shape is not drawn.
- **The trade is a held quote** (jango, 2026-12-04: a checkout that changes every tick is disorienting). Orders, sizes, figures and the profit line are prepared when the shape, amount or mode changes, every ten seconds after that, or when the user asks, and stand still in between. One number follows the book: what the held orders cost this second, shown on the button ("Take now for $X"), with the ceiling in one line under it (jango, 2026-12-04: two unexplained numbers side by side were not clear). A Take is sized 2% under the amount (`SLIPPAGE`) and its button reads "Take now, at most $X": it fills at the book's prices at the press, never above that ceiling, so the amount stays the most that can be lost. If the book moves past the ceiling, or no longer shows enough size, the button becomes "Update prices". To settle with execution: orders go as limits at the ceiling, and whatever does not fill at once rests there.
- **Limits:** at most six orders, fewer when flat fees would pass a twentieth of the stake; strikes drop out when unpriced or under Derive's minimum size. Fees use the instrument's own `base_fee`, taker or maker rate and price cap, unchecked against a real fill.
- **Not modelled:** margin for sold legs, partial fills of a Take (it needs an all-or-nothing route such as RFQ), depth beyond the best price, and the account.

### Execution paths (from Derive's published API spec, not exercised with an account)

- **Book orders** (`private/order`): one instrument each, so the legs of a position fill independently. They consume or add public quotes, so they move the displayed shape.
- **RFQ** (`private/send_rfq`, `private/rfq_get_best_quote`, `private/execute_quote`): the taker sends the whole multi-leg position, makers answer with one price, and accepting a quote settles every leg atomically. `enable_taker_protection` rejects the quote when the book would fill the same legs cheaper. An RFQ trade does not touch the public book, so it does not move the displayed shape by itself, and accepting a quote needs the taker's signature at that moment.

Still open: whose Derive account trades (the user's own wallet with a session key, or a house account).

- **No question line, no hover** (jango, 2026-12-04): the "X% chance it ends at or above $Y, you say Z%" line, the dashed price marker, the shaded side and the range callout were removed. The "Biggest difference" line went the same day. The chart is for shaping, and the two curves are the comparison.

- **Trade beside the chart on wide screens** (jango, 2026-12-04): from 1000px the trade is a 360px column to the chart's right, under it on narrower screens. The column is reserved before a shape is drawn (it holds the drag hint), so the chart keeps its width when the first drag begins.

## Cover page (2026-12-04)

`/` with no `asset` is the cover: the title, "Show me the odds", a date, and a small chart of every asset's implied distribution on that date, three to a row. A card opens `/?asset=X&expiry=D`. `/?expiry=D` is the cover on another date.

- No date is listed for every asset (the widest cover 15 of 18), so the default is the date most assets share at least a week out, and assets without options that day are named under the grid with links to their own pages.
- The cover is read once on the server and holds no sockets. A cold load is about 35 Derive reads against a limit of 25 per 5 s, so `derive.ts` keeps every read to 20 per 5 s and the later ones wait. The title and tagline show at once; the cards stream in.
- The small charts draw from `plotOf` in `ranges.ts`, the same geometry as the big chart.
- Approximate curves (jango, 2026-12-04: "are you sure we can't approximate a shape?"). The curve used to be withheld when it sat more than 0.05 from the bars at any edge, which left ragged but readable books (XRP 11 Dec, ZEC, LIT) with nothing to draw on, and flipped on and off with live ticks. It is now offered up to 0.12 (`LOOSEST_CURVE`); the bars stay the record. Measured that day over 64 markets: 58 within 0.05, five between 0.05 and 0.08, one broken book at 0.26, which is still refused.
- The cover leads with ETH then BTC, then the most orderly books (`byOrderliness`). Markets no curve fits, or with no options that day, are named under the grid.
- Loading: ghosts of the page's own layout with a sheen (`Ghosts.tsx`) stand in under each Suspense boundary, and content fades in over them. The trade form shows before a shape is drawn, with nothing to send.

## Accounts and money (2026-12-04)

The person's own wallet and their own Derive account do everything; no server of ours holds a key or a dollar.

- **Wallet:** the browser's wallet, chosen from those that announce themselves. A change of account ends the connection.
- **Trading key:** one per wallet, made from the wallet's signature of a fixed text, so every browser arrives at the same key. Derive allows a wallet six keys and expired ones keep their place, which rules out a fresh key per browser. It is allowed for 30 days (Derive will not let an order outlive the key that signed it, so this is also how long a resting order can wait before the wallet renews the key), for options only, on the book and by quote request. It cannot withdraw or transfer. It is kept in the browser's storage; "Disconnect" ends it at Derive.
- **Sign-in:** the key's connection reads the account and trades. The wallet logs in itself only to allow the key, to end it, and to withdraw; Derive refuses those from the key's connection.
- **Accounts:** Derive keeps markets in groups, each with its own account and its own USDC. The asset on screen decides the account.
- **Deposit:** one USDC transfer on Ethereum to the deposit address Derive registers for that account. Credit takes a minute or two. Nothing trades on its own afterwards.
- **Take:** one quote request for all orders with the total cost ceiling; filled whole or not at all.
- **Rest:** post-only orders signed to last until settlement or the key's end, whichever is first, under one label; if one is refused the set is cancelled.
- **Close:** one quote request for the reverse of every option held on that asset and date, shown before it is filled.
- **Withdraw:** a wallet-signed action paying out to the owner's own wallet. Derive charges up to $1.
- **Script policy:** `src/proxy.ts` sends a nonce-based policy on every page; the page may connect only to itself and Derive.
- **Testing:** `scripts/testnet-walk.ts` walks all of it on Derive's testnet with a throwaway key and refuses to run on mainnet.

