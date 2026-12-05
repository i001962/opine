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
- **Honesty**: these are the odds that option prices imply, not a
  forecast. They are risk-neutral — what option prices imply, including
  what traders pay for protection. The market screen says how much of
  the shape comes from real two-sided quotes.

## What v1 does NOT do

No trading, no wallet connect, no session keys, no positions, no
orders. The web app's trading (`src/domain/orders.ts`,
`src/lib/account.ts`, `src/lib/session.ts`, `Execute`/`Trade`/
`Positions`/`Wallets`) is testnet-only and not live on mainnet; iOS v1
is read-only on purpose. That is the next design, not a missing import.

## Port map

| Swift | TypeScript source |
|---|---|
| `Opine/Domain/Metalog.swift` | `src/domain/distribution.ts` (metalog, verbatim math) |
| `Opine/Domain/Implied.swift` | `src/domain/implied.ts` (Breeden-Litzenberger, vol held inside bid/ask, isotonic repair, band/slack) |
| `Opine/Domain/Ranges.swift` | `src/domain/ranges.ts` (plot geometry, price curve, chance either side) |
| `Opine/DeriveClient.swift` | `src/lib/derive-wire.ts` + `src/lib/derive.ts` (ticker parsing, decimal strikes like `0_038`, REST, 20 reads per 5 s, 10 s ticker / 5 min list cache) |
| `Opine/LiveSocket.swift` | `src/lib/live.ts` (websocket, `ticker_slim.<instrument>.1000`) |
| `Opine/CoverView.swift` | `src/components/Cover.tsx` + `CoverCards.tsx` |
| `Opine/MarketView.swift` | `src/components/Market.tsx` |
| `Opine/DistributionChartView.swift` | `src/components/DistributionChart.tsx` (bars, curve, band, Now marker; no user curve, no trade panel) |
| `Opine/MiniChartView.swift` | `src/components/MiniChart.tsx` |
| `OpineTests/OpineTests.swift` | `test/implied.test.ts` (flat-vol lognormal, skew, the 44.0382% uneven-strike case, live ETH 25 Dec 2026 fixture, band, lean/tilt/peak, middle price, curve fit) |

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
