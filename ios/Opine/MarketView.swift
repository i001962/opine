import SwiftUI

/// The market screen: `/?asset=X&expiry=D` on the web. The asset and date
/// are pickers in the headline; the chart, facts line and method note
/// follow `src/components/Market.tsx`. Read-only in v1: no trading, no
/// wallet, no positions.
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

    private let client = DeriveClient.shared
    private var socket: LiveSocket?
    private var edges: [Double]?
    private var loadID = UUID()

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
            let expiries = try await client.readAsset(asset)
            guard loadID == id else { return }
            guard !expiries.isEmpty else { throw DomainError.invalid("Derive lists no \(asset) option dates right now.") }
            self.expiries = expiries
            let week = 7 * 24 * 60 * 60.0
            let now = Date().timeIntervalSince1970
            let expiry = expiries.first(where: { $0.date == wantedDate })
                ?? expiries.first(where: { $0.at - now >= week })
                ?? expiries[expiries.count - 1]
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
        await load(asset: asset, expiry: nil)
    }

    public func changeExpiry(_ expiry: Expiry) async {
        socket?.stop()
        socket = nil
        implied = nil
        chain = nil
        band = nil
        edges = nil
        await load(asset: asset, expiry: expiry.date)
    }

    private func applyFirst(tickers: Tickers, expiry: Expiry) throws {
        let chain = try parseChain(tickers, expiryAt: expiry.at)
        // The first read chooses which strikes the chart spans; live reads
        // keep them, so the axis does not jump.
        let implied = try impliedDistribution(chain)
        edges = rangeEdges(implied.ranges)
        self.chain = chain
        self.implied = implied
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
    }

    private func applyLive(tickers: Tickers) {
        guard let expiry, let edges else { return }
        do {
            let chain = try parseChain(tickers, expiryAt: expiry.at)
            let implied = try impliedDistribution(chain, keep: edges)
            self.chain = chain
            self.implied = implied
            band = makeBand(chain: chain, implied: implied)
            error = nil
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
}

public struct MarketView: View {
    @StateObject private var viewModel = MarketViewModel()
    @State private var probe: Double?
    public let initialAsset: String?
    public let initialExpiry: String?

    public init(asset: String? = nil, expiry: String? = nil) {
        initialAsset = asset
        initialExpiry = expiry
    }

    public var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                headline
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
                        probe: $probe
                    )
                    method(chain: chain, implied: implied)
                }
            }
            .padding()
        }
        .navigationTitle("Opine")
        .navigationBarTitleDisplayMode(.inline)
        .task { await viewModel.load(asset: initialAsset, expiry: initialExpiry) }
        .onDisappear { viewModel.cancel() }
    }

    private var headline: some View {
        // "Where will ETH be on 25 Dec 2026?" — the asset and date are
        // buttons in the headline's type, as on the web.
        HStack(alignment: .firstTextBaseline, spacing: 4) {
            Text("Where will").font(.title2.bold())
            Menu {
                ForEach(viewModel.assets, id: \.self) { asset in
                    Button(asset) { Task { await viewModel.changeAsset(asset) } }
                }
            } label: {
                Text(viewModel.asset.isEmpty ? "…" : viewModel.asset)
                    .font(.title2.bold())
                    .foregroundStyle(Color.pine)
            }
            .menuStyle(.button)
            if let expiry = viewModel.expiry {
                Text("be on").font(.title2.bold())
                Menu {
                    ForEach(viewModel.expiries, id: \.date) { item in
                        Button(fullDay(item.at)) { Task { await viewModel.changeExpiry(item) } }
                    }
                } label: {
                    Text(fullDay(expiry.at))
                        .font(.title2.bold())
                        .foregroundStyle(Color.pine)
                }
                .menuStyle(.button)
                Text("?").font(.title2.bold())
            } else {
                Text("be?").font(.title2.bold())
            }
        }
        .accessibilityElement(children: .contain)
    }

    private func facts(chain: Chain, implied: Implied, expiry: Expiry) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                if viewModel.isLive {
                    Text("Live").bold().foregroundStyle(.green)
                } else {
                    Text("Read at \(clockUTC(chain.readAt)) UTC.")
                }
                Text("Settles \(fullDay(expiry.at)), \(String(clockUTC(expiry.at * 1000).prefix(5))) UTC.")
            }
            .font(.callout)
            if implied.quoted * 2 < implied.strikes {
                Text("Thin book: \(implied.quoted) of \(implied.strikes) strikes have both a bid and an ask.")
                    .bold().font(.callout)
            }
            Text("These are the odds that option prices imply, not a forecast.")
                .font(.callout)
                .foregroundStyle(.secondary)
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
            .font(.callout)
        }
    }
}
