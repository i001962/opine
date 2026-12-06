import SwiftUI

/// The market screen: `/?asset=X&expiry=D` on the web. The asset and date
/// are pickers in the headline; the chart, facts line and method note
/// follow `src/components/Market.tsx`. Read-only in the sense that
/// nothing is sent: step 2 adds the user's shape and a prepared trade,
/// but the final button only says trading is not connected.
@MainActor
public final class MarketViewModel: ObservableObject {
    @Published public private(set) var assets: [String] = []
    @Published public private(set) var asset: String = ""
    @Published public private(set) var expiries: [Expiry] = []
    @Published public private(set) var expiry: Expiry?
    @Published public private(set) var implied: Implied?
    @Published public private(set) var chain: Chain?
    @Published public private(set) var band: ([Double], [Double])?
    @Published public private(set) var isLive = false
    @Published public private(set) var error: String?
    @Published public private(set) var loading = true

    /// The market curve fitted through the shares, as the chart draws it.
    @Published public private(set) var marketFit: Coefficients?
    /// The user's curve, once they have drawn one. Nil until the first drag.
    @Published public private(set) var mine: Coefficients?
    /// The asset's trading rules, read with its dates.
    @Published public private(set) var specs: Specs?
    /// The stake, as typed.
    @Published public private(set) var amount = "100"
    @Published public private(set) var mode: TradeMode = .take
    /// The held quote: the orders, sizes, figures and P&L prepared from
    /// the shape, amount and mode. Prepared when any of those changes,
    /// every ten seconds after that, or on demand — and standing still
    /// in between.
    @Published public private(set) var prepared: PrepareResult?
    /// What the held orders cost this second, at the book's prices now.
    @Published public private(set) var liveCost: Double?
    /// The market's shape if the resting orders filled.
    @Published public private(set) var afterShares: [Double]?
    /// True while the user is shaping the curve: the market is held as
    /// it was when the gesture began, and the live picture returns when
    /// the hand lets go.
    @Published public private(set) var shaping = false
    /// The price under the finger, shared by the distribution chart and
    /// the P&L chart: one line, read and moved by both.
    @Published public private(set) var probe: Double?
    /// The chance the prepared trade ends in profit, by the market and
    /// by the user's curve.
    @Published public private(set) var chance: (market: String, mine: String?)?
    /// The chart's price span, fixed by the first curve over these
    /// strikes: live ticks reshape the curve inside it.
    @Published public private(set) var frame: (low: Double, high: Double)?

    private let client = DeriveClient.shared
    private var socket: LiveSocket?
    private var edges: [Double]?
    private var loadID = UUID()
    private var requoteTask: Task<Void, Never>?

    public init() {}

    public func load(asset wantedAsset: String?, expiry wantedDate: String?) async {
        let id = UUID()
        loadID = id
        loading = true
        error = nil
        do {
            let assets = try await client.listAssets()
            guard loadID == id else { return }
            guard !assets.isEmpty else { throw DomainError.invalid("Derive lists no option markets right now.") }
            self.assets = assets
            let asset = assets.first(where: { $0 == wantedAsset }) ?? assets[0]
            self.asset = asset
            let read = try await client.readAsset(asset)
            guard loadID == id else { return }
            guard !read.expiries.isEmpty else { throw DomainError.invalid("Derive lists no \(asset) option dates right now.") }
            self.expiries = read.expiries
            self.specs = read.specs
            let week = 7 * 24 * 60 * 60.0
            let now = Date().timeIntervalSince1970
            let expiry = read.expiries.first(where: { $0.date == wantedDate })
                ?? read.expiries.first(where: { $0.at - now >= week })
                ?? read.expiries[read.expiries.count - 1]
            self.expiry = expiry
            let tickers = try await client.readTickers(asset: asset, expiry: expiry)
            guard loadID == id else { return }
            try applyFirst(tickers: tickers, expiry: expiry)
            startSocket(first: tickers)
            loading = false
        } catch {
            guard loadID == id else { return }
            self.error = (error as? DomainError)?.description ?? error.localizedDescription
            loading = false
        }
    }

    public func changeAsset(_ asset: String) async {
        socket?.stop()
        socket = nil
        implied = nil
        chain = nil
        band = nil
        edges = nil
        frame = nil
        probe = nil
        setMine(nil)
        amount = "100"
        mode = .take
        await load(asset: asset, expiry: nil)
    }

    public func changeExpiry(_ expiry: Expiry) async {
        socket?.stop()
        socket = nil
        implied = nil
        chain = nil
        band = nil
        edges = nil
        frame = nil
        probe = nil
        setMine(nil)
        amount = "100"
        mode = .take
        await load(asset: asset, expiry: expiry.date)
    }

    private func applyFirst(tickers: Tickers, expiry: Expiry) throws {
        let chain = try parseChain(tickers, expiryAt: expiry.at)
        // The first read chooses which strikes the chart spans; live reads
        // keep them, so the axis does not jump.
        let implied = try impliedDistribution(chain)
        edges = rangeEdges(implied.ranges)
        // The first curve fixes the price span; live ticks reshape the
        // curve inside it, and the trade panel reads the same span.
        let plot = plotOf(implied.ranges, implied.shares)
        frame = (low: plot.low, high: plot.high)
        self.chain = chain
        self.implied = implied
        marketFit = fitShares(implied.ranges, implied.shares)
        band = makeBand(chain: chain, implied: implied)
    }

    private func startSocket(first: Tickers) {
        let socket = LiveSocket(first: first)
        self.socket = socket
        socket.onTickers = { [weak self] tickers in
            self?.applyLive(tickers: tickers)
        }
        socket.onLiveChange = { [weak self] live in
            self?.isLive = live
        }
        socket.start()
    }

    /// Stop the socket, for example when the screen goes away.
    public func cancel() {
        socket?.stop()
        socket = nil
        requoteTask?.cancel()
        requoteTask = nil
    }

    private func applyLive(tickers: Tickers) {
        // While the user is shaping, the market is held as it was when
        // the gesture began; the live picture returns on release.
        guard !shaping else { return }
        guard let expiry, let edges else { return }
        do {
            let chain = try parseChain(tickers, expiryAt: expiry.at)
            let implied = try impliedDistribution(chain, keep: edges)
            self.chain = chain
            self.implied = implied
            marketFit = fitShares(implied.ranges, implied.shares)
            band = makeBand(chain: chain, implied: implied)
            error = nil
            updateLiveCost()
        } catch {
            // A tick that cannot be read shows the error and keeps the
            // last good chart; it never leaves an empty or flat chart.
            self.error = (error as? DomainError)?.description ?? error.localizedDescription
        }
    }

    private func makeBand(chain: Chain, implied: Implied) -> ([Double], [Double])? {
        guard implied.slack.below + implied.slack.above > 0 else { return nil }
        let edges = rangeEdges(implied.ranges)
        func side(_ shift: Double) -> [Double]? {
            guard let result = try? impliedDistribution(chain, keep: edges, shift: shift),
                  result.shares.count == implied.shares.count else { return nil }
            return result.shares
        }
        guard let narrow = side(-implied.slack.below),
              let wide = side(implied.slack.above) else { return nil }
        return (narrow, wide)
    }

    // MARK: - The user's curve

    /// Set the user's curve. Nil removes it and clears the trade.
    /// While a drag is in flight this only stores the curve: the trade
    /// is prepared once, on release, so nothing expensive runs per
    /// gesture event.
    public func setMine(_ next: Coefficients?) {
        mine = next
        if next == nil {
            requoteTask?.cancel()
            requoteTask = nil
            prepared = nil
            afterShares = nil
            liveCost = nil
            chance = nil
        } else if !shaping {
            prepareTrade()
            startRequoteTimer()
        }
    }

    /// Move the price line both charts share.
    public func setProbe(_ next: Double?) {
        probe = next
    }

    public func setAmount(_ text: String) {
        amount = text
        if mine != nil {
            prepareTrade()
            startRequoteTimer()
        }
    }

    public func setMode(_ next: TradeMode) {
        mode = next
        if mine != nil {
            prepareTrade()
            startRequoteTimer()
        }
    }

    /// Prepare the held quote again, on demand.
    public func requote() {
        if mine != nil { prepareTrade() }
    }

    /// The hold starts: freeze the market picture until the hand lets go,
    /// and stop the 10s requote — a tick landing mid-drag would run the
    /// full preparation on the main thread.
    public func beginShaping() {
        shaping = true
        requoteTask?.cancel()
        requoteTask = nil
    }

    /// The hand lets go: the trade is prepared once from the committed
    /// shape, the requote timer restarts, and the live picture returns.
    public func endShaping() {
        guard shaping else { return }
        shaping = false
        if mine != nil {
            prepareTrade()
            startRequoteTimer()
        }
        if let socket { applyLive(tickers: socket.tickers) }
    }

    private func startRequoteTimer() {
        requoteTask?.cancel()
        requoteTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 10_000_000_000)
                guard !Task.isCancelled else { return }
                self?.prepareTrade()
            }
        }
    }

    /// Prepare the held quote from the shape, amount and mode, and the
    /// resulting shape for a resting trade. A take is sized 2% under the
    /// amount, so the quoted price can move a little without pushing it
    /// over; a rest is sized to the amount.
    private func prepareTrade() {
        guard let mine, let market = marketFit.map(priceCurve),
              let implied, let chain, let specs,
              chain.spot > 0 else {
            prepared = nil
            afterShares = nil
            liveCost = nil
            chance = nil
            return
        }
        let user = priceCurve(mine)
        let knots = targetAtStrikes(implied.ranges, market, user)
        let amountValue = Double(amount) ?? 0
        let sized = mode == .take ? amountValue / (1 + slippage) : amountValue
        let result = prepare(
            knots: knots, book: chain.quotes, specs: specs, spot: chain.spot,
            amount: sized, mode: mode,
            limit: { option in restLimit(option, user, market, specs.tick) })
        prepared = result
        // The chance the trade ends in profit: by the market, and by the
        // user's curve through the same "You say X% above" path the chart
        // reads. Nil with no prepared trade.
        if let ready = result.prepared {
            let mineAbove: (Double?, Double) -> Double = { price, open in
                guard let price else { return open }
                return movedShareAtOrAbove(implied.ranges, implied.shares, market, user, price)
            }
            chance = chanceWithin(ready.regions, implied.ranges, implied.shares, market, mineAbove)
        } else {
            chance = nil
        }
        if mode == .rest, let ready = result.prepared {
            let bids = ready.legs.map { leg in
                (leg.option.name ?? "", volAtPrice(leg.option, leg.price, chain.forward, chain.years))
            }
            afterShares = !bids.isEmpty && bids.allSatisfy { $0.1 > 0 }
                ? sharesWithBids(chain, rangeEdges(implied.ranges), Dictionary(uniqueKeysWithValues: bids))
                : nil
        } else {
            afterShares = nil
        }
        updateLiveCost()
    }

    /// What the held orders cost this second, at the book's prices now.
    private func updateLiveCost() {
        guard let ready = prepared?.prepared, mode == .take,
              let chain, let specs, chain.spot > 0 else {
            liveCost = nil
            return
        }
        liveCost = costNow(ready.legs, chain.quotes, specs, chain.spot)
    }
}

public struct MarketView: View {
    @StateObject private var viewModel = MarketViewModel()
    public let initialAsset: String?
    public let initialExpiry: String?

    public init(asset: String? = nil, expiry: String? = nil) {
        initialAsset = asset
        initialExpiry = expiry
    }

    public var body: some View {
        GeometryReader { geometry in
            ScrollView {
                if geometry.size.width >= 1000 {
                    HStack(alignment: .top, spacing: 0) {
                        mainColumn(width: geometry.size.width)
                        DotDivider(.vertical)
                            .padding(.horizontal, 14)
                        sideColumn.frame(width: 360)
                    }
                    .padding()
                } else {
                    VStack(alignment: .leading, spacing: 16) {
                        mainColumn(width: geometry.size.width)
                        DotDivider(.horizontal)
                        sideColumn
                    }
                    .padding()
                }
            }
            .scrollDisabled(viewModel.shaping)
            .background(PaperBackground())
        }
        .navigationTitle("Opine")
        .navigationBarTitleDisplayMode(.inline)
        .task { await viewModel.load(asset: initialAsset, expiry: initialExpiry) }
        .onDisappear { viewModel.cancel() }
    }

    private func mainColumn(width: CGFloat) -> some View {
        VStack(alignment: .leading, spacing: 16) {
            headline(width: width)
            if let error = viewModel.error, viewModel.implied == nil {
                Text(error)
                    .foregroundStyle(.red)
                    .accessibilityLabel("Error: \(error)")
            }
            if viewModel.loading && viewModel.implied == nil {
                ProgressView("Reading Derive…")
                    .frame(maxWidth: .infinity, alignment: .center)
            }
            if let implied = viewModel.implied, let chain = viewModel.chain, let expiry = viewModel.expiry {
                if let error = viewModel.error {
                    Text(error).foregroundStyle(.red).font(.callout)
                }
                facts(chain: chain, implied: implied, expiry: expiry)
                DistributionChartView(
                    ranges: implied.ranges, shares: implied.shares,
                    band: viewModel.band, now: chain.spot == 0 ? nil : chain.spot,
                    mine: viewModel.mine, marketFit: viewModel.marketFit,
                    after: viewModel.afterShares,
                    probe: viewModel.probe, onProbe: { viewModel.setProbe($0) },
                    frame: viewModel.frame,
                    regions: viewModel.prepared?.prepared?.regions,
                    onMine: { viewModel.setMine($0) },
                    onShapingChanged: { shaping in
                        if shaping { viewModel.beginShaping() } else { viewModel.endShaping() }
                    }
                )
                method(chain: chain, implied: implied)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// The trade column is reserved before a shape is drawn — it holds
    /// the drag hint — so the chart keeps its width when the first drag
    /// begins.
    private var sideColumn: some View {
        VStack(alignment: .leading, spacing: 12) {
            if viewModel.implied != nil {
                Text("Make your move")
                    .font(OpineTheme.serif(size: 24, weight: .semibold))
                    .foregroundStyle(OpineTheme.ink)
                if viewModel.marketFit == nil {
                    Text("These prices are too uneven to draw a shape on.")
                        .font(.system(size: 13))
                        .foregroundStyle(OpineTheme.muted)
                } else {
                    Text(viewModel.mine == nil ? "Drag the dot on the chart" : "Drag on the chart")
                        .font(.system(size: 13))
                        .foregroundStyle(OpineTheme.muted)
                }
                if viewModel.marketFit != nil {
                    TradeView(
                        prepared: viewModel.prepared,
                        liveCost: viewModel.liveCost,
                        amount: viewModel.amount,
                        onAmount: { viewModel.setAmount($0) },
                        mode: viewModel.mode,
                        onMode: { viewModel.setMode($0) },
                        tick: viewModel.specs?.tick ?? 0.01,
                        low: viewModel.frame?.low ?? 0,
                        high: viewModel.frame?.high ?? 1,
                        now: viewModel.chain?.spot,
                        probe: viewModel.probe, onProbe: { viewModel.setProbe($0) },
                        chance: viewModel.chance,
                        onRequote: { viewModel.requote() }
                    )
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// The web's h1 clamp: 26px at phone width, 3.6vw above that,
    /// 52px at most. At 32pt the row did not fit a ~390pt phone and
    /// SwiftUI wrapped the words mid-word ("Wher BTC be 18 ?").
    private static func headlineSize(for width: CGFloat) -> CGFloat {
        min(52, max(26, width * 0.036))
    }

    private func headline(width: CGFloat) -> some View {
        // "Where will ETH be on 25 Dec 2026?" — the asset and date are
        // buttons in the headline's type, as on the web: ink words with
        // a dotted underline, not coloured ones. Each word-group and
        // each picker is a whole unit: the row wraps between units,
        // never mid-word, as the legend already does.
        let size = Self.headlineSize(for: width)
        let tracking = -0.015 * size
        return FlowLayout(spacing: 4, lineSpacing: 2) {
            Text("Where will")
                .font(OpineTheme.headline(size: size)).tracking(tracking)
                .fixedSize()
            Menu {
                ForEach(viewModel.assets, id: \.self) { asset in
                    Button(asset) { Task { await viewModel.changeAsset(asset) } }
                }
            } label: {
                Text(viewModel.asset.isEmpty ? "…" : viewModel.asset)
                    .font(OpineTheme.headline(size: size)).tracking(tracking)
                    .foregroundStyle(OpineTheme.ink)
                    .underline(true, pattern: .dot, color: OpineTheme.muted)
            }
            .menuStyle(.button)
            .fixedSize()
            if let expiry = viewModel.expiry {
                Text("be on")
                    .font(OpineTheme.headline(size: size)).tracking(tracking)
                    .fixedSize()
                Menu {
                    ForEach(viewModel.expiries, id: \.date) { item in
                        Button(fullDay(item.at)) { Task { await viewModel.changeExpiry(item) } }
                    }
                } label: {
                    Text(fullDay(expiry.at))
                        .font(OpineTheme.headline(size: size)).tracking(tracking)
                        .foregroundStyle(OpineTheme.ink)
                        .underline(true, pattern: .dot, color: OpineTheme.muted)
                }
                .menuStyle(.button)
                .fixedSize()
                Text("?")
                    .font(OpineTheme.headline(size: size)).tracking(tracking)
                    .fixedSize()
            } else {
                Text("be?")
                    .font(OpineTheme.headline(size: size)).tracking(tracking)
                    .fixedSize()
            }
        }
        .foregroundStyle(OpineTheme.ink)
        .accessibilityElement(children: .contain)
    }

    private func facts(chain: Chain, implied: Implied, expiry: Expiry) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                if viewModel.isLive {
                    HStack(spacing: 6) {
                        Circle()
                            .fill(OpineTheme.accent)
                            .frame(width: 8, height: 8)
                        Text("Live")
                            .fontWeight(.semibold)
                            .foregroundStyle(OpineTheme.accent)
                    }
                } else {
                    Text("Read at \(clockUTC(chain.readAt)) UTC.")
                }
                Text("Settles \(fullDay(expiry.at)), \(String(clockUTC(expiry.at * 1000).prefix(5))) UTC.")
            }
            .font(.system(size: 14))
            .foregroundStyle(OpineTheme.muted)
            if implied.quoted * 2 < implied.strikes {
                Text("Thin book: \(implied.quoted) of \(implied.strikes) strikes have both a bid and an ask.")
                    .bold().font(.callout)
                    .foregroundStyle(OpineTheme.ink)
            }
            Text("These are the odds that option prices imply, not a forecast.")
                .font(.callout)
                .foregroundStyle(OpineTheme.muted)
        }
    }

    private func method(chain: Chain, implied: Implied) -> some View {
        DisclosureGroup("How it works") {
            VStack(alignment: .leading, spacing: 6) {
                Text("These are the odds that option prices on Derive imply, not a forecast.")
                Text("Each bar is a price range. The taller the bar, the more likely the market thinks it is.")
                Text("\(implied.quoted) of \(implied.strikes) prices have a buyer and a seller. The rest use Derive's estimate.")
                if viewModel.band != nil {
                    Text("The grey band is the gap between what buyers offer and sellers ask.")
                }
                if implied.repaired > 0 {
                    Text("\(implied.repaired) price\(implied.repaired == 1 ? "" : "s") disagreed with \(implied.repaired == 1 ? "its" : "their") neighbours and \(implied.repaired == 1 ? "was" : "were") smoothed.")
                }
                Text("The market's price for \(viewModel.asset) on that date is \((try? formatPrice(chain.forward)) ?? "").")
            }
            .font(.system(size: 13))
            .foregroundStyle(OpineTheme.muted)
        }
        .font(.system(size: 13))
        .foregroundStyle(OpineTheme.muted)
    }
}
