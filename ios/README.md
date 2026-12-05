# Opine for iOS

Native SwiftUI iPhone app. What is the probability distribution of an
asset's price on a given date, according to the Derive options book?
Pick an asset and an expiry, read the chart.

This is a port of the web app in the repo root (`src/`, `docs/DESIGN.md`),
not a wrapper around it: the domain math is ported to Swift, the app
calls Derive's public REST API and websocket directly (no CORS problem
in native code, no server proxy), and the chart is drawn with SwiftUI
Canvas.

## What v1 does

- **Cover** (`CoverView`): the title, a date picker, and every asset's
  implied distribution for that date as a mini chart. Tap a card to open
  its market. Assets with no options that day, or no drawable curve, are
  named below the grid. ETH and BTC lead, then the most orderly books.
- **Market** (`MarketView`): the asset and date are pickers in the
  headline, the distribution bars plus the fitted metalog curve, the
  "Now" spot marker, and the at-or-above question — drag on the chart to
  read the chance either side of any price. The facts line says whether
  the feed is live, when it settles, and how many strikes have both a bid
  and an ask. A failed or too-sparse read is an error, never an empty or
  flat chart. Live updates over Derive's websocket, about once a second,
  reconnecting every 3 s on a drop.
- **Reshape** (step 2a): a blue dot — the handle — sits on the curve,
  pulsing on the market curve's peak before any shaping, with the hint
  "Drag the dot". Grabbing the dot shapes at once, no hold: sideways
  moves every price, up is taller and narrower, down flatter and wider;
  a drag that starts on an outer fifth pulls that tail alone; lifting a
  tail draws the centre toward it. The dot follows the finger and the
  readout follows the dot. Pinch narrows or widens; Sharpen/Flatten
  buttons sharpen or flatten. A drag that starts anywhere else on the
  chart still needs the 180 ms hold, so a quick drag only reads the
  odds and a swipe still scrolls. The chart outlines itself when the
  hold registers. Reset returns the dot to the market curve's peak. The
  trade panel is prepared when the hand lets go, not during the drag,
  and the market is held as it was when the gesture began.
- **Drag performance**: while a drag is in flight the shape lives in
  the chart's own state, not the view model — a gesture event redraws
  only the chart, and the trade is prepared exactly once on release.
  The 10s requote timer is paused while shaping. The paper is rendered
  once per size into an image, so it cannot be invalidated by a drag;
  the pulse ring is its own tiny overlay view, so it never redraws the
  chart. The legend is a flow layout: each item keeps its swatch with
  its text, every label is the one muted colour, and the row wraps as
  whole units. The amount field is ink, stated outright — it carries
  no colour of its own, so in Dark Mode it took the ambient white and
  vanished on the paper.
- **Design** (`OpineTheme`): the web's Seurat palette and type —
  gaslit orange over dusk ultramarine, pointillist paper (a warm wash
  over three offset dot fields), Iowan Old Style serif with a system
  serif fallback, dotted bars, rust market curve, blue user curve, the
  "Make your move" panel with serif figures and the big rust button.
  No bundled fonts, no packages.
- **Trade preview** (step 2b, `TradeView`): the orders, sizes, figures
  and P&L line for taking the trade now or resting orders at your own
  fair price, held still and re-prepared every ten seconds or on
  demand. One number follows the book — what the held orders cost this
  second, on the button. The final button says trading is not
  connected; nothing is signed or sent.
- **Honesty**: these are the odds that option prices imply, not a
  forecast. They are risk-neutral — what option prices imply, including
  what traders pay for protection. The market screen says how much of
  the shape comes from real two-sided quotes.

## What this build does NOT do

No trading, no wallet connect, no session keys, no positions, no
orders sent. The web app's trading (`src/lib/account.ts`,
`src/lib/session.ts`, `Execute`/`Positions`/`Wallets`) is testnet-only
and not live on mainnet; iOS prepares orders for display only. That is
the next design, not a missing import.

## Port map

| Swift | TypeScript source |
|---|---|
| `Opine/Domain/Metalog.swift` | `src/domain/distribution.ts` (metalog, verbatim math) |
| `Opine/Domain/Implied.swift` | `src/domain/implied.ts` (Breeden-Litzenberger, vol held inside bid/ask, isotonic repair, band/slack) |
| `Opine/Domain/Ranges.swift` | `src/domain/ranges.ts` (plot geometry, price curve, chance either side) |
| `Opine/DeriveClient.swift` | `src/lib/derive-wire.ts` + `src/lib/derive.ts` (ticker parsing, decimal strikes like `0_038`, REST, 20 reads per 5 s, 10 s ticker / 5 min list cache) |
| `Opine/LiveSocket.swift` | `src/lib/live.ts` (websocket, `ticker_slim.<instrument>.1000`) |
| `Opine/CoverView.swift` | `src/components/Cover.tsx` + `CoverCards.tsx` |
| `Opine/Domain/Orders.swift` | `src/domain/orders.ts` (target payoff, decompose, Take/Rest pricing, fees, worst case; no held-position helpers — positions are not built) |
| `Opine/TradeView.swift` | `src/components/Trade.tsx` (amount, Take/Rest, stats, P&L, orders, final button; held quote) |
| `Opine/MarketView.swift` | `src/components/Market.tsx` |
| `Opine/OpineTheme.swift` | `src/app/globals.css` (palette, serif, paper, dot pattern, buttons, legend swatches) |
| `Opine/DistributionChartView.swift` | `src/components/DistributionChart.tsx` (bars, curve, band, Now marker, user curve, Rest shape, handle, 180 ms hold shaping) |
| `Opine/MiniChartView.swift` | `src/components/MiniChart.tsx` |
| `OpineTests/OpineTests.swift` | `test/implied.test.ts` (flat-vol lognormal, skew, the 44.0382% uneven-strike case, live ETH 25 Dec 2026 fixture, band, lean/tilt/peak, middle price, curve fit, prepared orders) |

## Run it

On a Mac with Xcode 27 or later, from this repo's `ios/` directory:

```sh
bash scripts/sim.sh
```

That pulls the current branch, builds for the simulator with signing
off, installs, and launches. The first run downloads the iOS simulator
runtime if it is missing.

Or open `Opine.xcodeproj` in Xcode, pick a simulator, and Run.

### On a real phone (Xcode GUI, not the CLI)

CLI signing is abandoned for this project (see the Final Whistle
history: `xcodebuild` never finds the team from the command line, while
Xcode itself does). In Xcode, select the Opine target, Signing &
Capabilities, re-select team **5U3S6E48S9** if Xcode rewrote the
project file, connect the phone by cable, unlock it, tap Trust, and Run.
Free-team builds stop opening after 7 days and only 3 free-team apps
fit on a phone at once. The app needs no permissions, no push, no
iCloud, no Sign in with Apple.

### Tests

```sh
xcodebuild test -scheme Opine -destination 'platform=iOS Simulator,name=NAME' -derivedDataPath DerivedData.noindex
```

## Fork / push

The fork is `i001962/opine` (user-forked from `mejango/opine`; the
GitHub App integration cannot fork or create repos). This branch is
`ios_fun`, based on upstream `main` at `c92c5c5`. Until the local
remote is re-pointed at the fork, `scripts/sim.sh` pulls from
`origin` (still upstream `mejango/opine`) on the current branch — so
after the fork exists, re-point and push from the repo root:

```sh
git remote set-url origin https://github.com/i001962/opine.git
git push -u origin ios_fun
```

Then `sim.sh` pulls from the fork. The iOS code lives only under
`ios/`; no web code under `src/`, `docs/`, or the repo root was
changed for it.
