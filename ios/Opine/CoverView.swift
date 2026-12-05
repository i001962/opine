import SwiftUI

/// The cover: `/` on the web. One date, and every asset's odds for it.
/// Ported from `src/components/Cover.tsx` and `CoverCards.tsx`.
/// Only books a curve fits are shown, because only those can be drawn on.
/// ETH and BTC lead, then the most orderly books.
public struct CoverCard: Identifiable, Sendable {
    public let asset: String
    public var ranges: [RangeBin]
    public var shares: [Double]
    public var spot: Double?
    public var implied: Implied
    public let tickers: Tickers
    public let edges: [Double]
    public var id: String { asset }
}

@MainActor
public final class CoverViewModel: ObservableObject {
    @Published public private(set) var choices: [Expiry] = []
    @Published public private(set) var expiry: Expiry?
    @Published public private(set) var cards: [CoverCard] = []
    @Published public private(set) var absent: [String] = []
    @Published public private(set) var error: String?
    @Published public private(set) var loading = true

    private let client = DeriveClient.shared
    private var socket: LiveSocket?
    private var loadID = UUID()

    public init() {}

    public func load(expiry wantedDate: String?) async {
        let id = UUID()
        loadID = id
        loading = true
        error = nil
        do {
            let assets = try await client.listAssets()
            guard loadID == id else { return }
            guard !assets.isEmpty else { throw DomainError.invalid("Derive lists no option markets right now.") }
            // Every asset's option dates; an asset that cannot be read
            // simply has no dates that day.
            let listed: [(asset: String, expiries: [Expiry])] = await withTaskGroup(of: (String, [Expiry]).self) { group in
                for asset in assets {
                    group.addTask { [client] in
                        (asset, (try? await client.readAsset(asset))?.expiries ?? [])
                    }
                }
                var out: [(String, [Expiry])] = []
                for await item in group { out.append(item) }
                return out
            }
            guard loadID == id else { return }
            // No date is listed for every asset, so the cover opens on
            // the one most assets share, at least a week out.
            var dates: [String: (expiry: Expiry, count: Int)] = [:]
            for item in listed {
                for expiry in item.expiries {
                    dates[expiry.date] = (expiry, (dates[expiry.date]?.count ?? 0) + 1)
                }
            }
            let choices = dates.values.map(\.expiry).sorted { $0.at < $1.at }
            guard !choices.isEmpty else { throw DomainError.invalid("Derive lists no option markets right now.") }
            self.choices = choices
            let week = 7 * 24 * 60 * 60.0
            let now = Date().timeIntervalSince1970
            let far = choices.filter { $0.at - now >= week }
            let pool = far.isEmpty ? choices : far
            let expiry = wantedDate.flatMap { dates[$0]?.expiry }
                ?? pool.reduce(nil as Expiry?) { best, item in
                    guard let best else { return item }
                    return (dates[best.date]?.count ?? 0) >= (dates[item.date]?.count ?? 0) ? best : item
                }!
            self.expiry = expiry

            let wanted = listed.filter { $0.expiries.contains(where: { $0.date == expiry.date }) }
            let loaded: [CoverCard] = await withTaskGroup(of: CoverCard?.self) { group in
                for item in wanted {
                    group.addTask { [client] in
                        do {
                            let tickers = try await client.readTickers(asset: item.asset, expiry: expiry)
                            let chain = try parseChain(tickers, expiryAt: expiry.at)
                            let implied = try impliedDistribution(chain)
                            guard fitShares(implied.ranges, implied.shares) != nil else { return nil }
                            return CoverCard(
                                asset: item.asset, ranges: implied.ranges,
                                shares: implied.shares, spot: chain.spot == 0 ? nil : chain.spot,
                                implied: implied,
                                tickers: tickers, edges: rangeEdges(implied.ranges)
                            )
                        } catch {
                            return nil
                        }
                    }
                }
                var out: [CoverCard] = []
                for await card in group { if let card { out.append(card) } }
                return out
            }
            guard loadID == id else { return }
            func lead(_ asset: String) -> Int {
                switch asset {
                case "ETH": return 1
                case "BTC": return 2
                default: return 3
                }
            }
            // ETH and BTC lead, then the most orderly books.
            cards = loaded.sorted { a, b in
                lead(a.asset) != lead(b.asset)
                    ? lead(a.asset) < lead(b.asset)
                    : byOrderliness(a.implied, b.implied) < 0
            }
            absent = listed.map(\.asset).filter { asset in !cards.contains(where: { $0.asset == asset }) }
            if cards.isEmpty {
                error = "No market can be drawn that day."
            }
            startSocket()
            loading = false
        } catch {
            guard loadID == id else { return }
            self.error = (error as? DomainError)?.description ?? error.localizedDescription
            loading = false
        }
    }

    public func changeExpiry(_ expiry: Expiry) async {
        socket?.stop()
        socket = nil
        cards = []
        absent = []
        await load(expiry: expiry.date)
    }

    private func startSocket() {
        guard let expiry, !cards.isEmpty else { return }
        // One socket for all cards: option names start with their asset,
        // so one map holds every card's tickers.
        let first = cards.reduce(into: Tickers()) { $0.merge($1.tickers) { _, new in new } }
        let socket = LiveSocket(first: first)
        self.socket = socket
        socket.onTickers = { [weak self] tickers in
            self?.applyLive(tickers: tickers, expiry: expiry)
        }
        socket.start()
    }

    private func applyLive(tickers: Tickers, expiry: Expiry) {
        // Each card keeps the strikes of its first read, so its axis does not jump.
        // A tick that cannot be read shows the card's first read again.
        for index in cards.indices {
            let card = cards[index]
            let own = tickers.filter { $0.key.hasPrefix("\(card.asset)-") }
            do {
                let chain = try parseChain(own, expiryAt: expiry.at)
                let implied = try impliedDistribution(chain, keep: card.edges)
                cards[index].ranges = implied.ranges
                cards[index].shares = implied.shares
                cards[index].implied = implied
                cards[index].spot = chain.spot == 0 ? nil : chain.spot
            } catch {
                // Keep the first read; the upgrade is holding the last good one.
            }
        }
    }

    /// Stop the socket, for example when the screen goes away.
    public func cancel() {
        socket?.stop()
        socket = nil
    }
}

public struct CoverView: View {
    @StateObject private var viewModel = CoverViewModel()

    public init() {}

    public var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                HStack(spacing: 8) {
                    Image(systemName: "tree.fill")
                        .foregroundStyle(OpineTheme.win)
                    Text("Opine")
                        .font(OpineTheme.headline(size: 40)).tracking(-0.6)
                        .foregroundStyle(OpineTheme.ink)
                    Spacer()
                }
                Text("What do we think?")
                    .font(OpineTheme.serif(size: 20).italic())
                    .foregroundStyle(OpineTheme.muted)
                if let expiry = viewModel.expiry {
                    // Same whole-unit wrap as the market headline: the
                    // row wraps between the words and the picker, never
                    // mid-word.
                    FlowLayout(spacing: 4, lineSpacing: 2) {
                        Text("Where will prices be on")
                            .font(OpineTheme.serif(size: 24, weight: .semibold))
                            .foregroundStyle(OpineTheme.ink)
                            .fixedSize()
                        Menu {
                            ForEach(viewModel.choices, id: \.date) { item in
                                Button(fullDay(item.at)) { Task { await viewModel.changeExpiry(item) } }
                            }
                        } label: {
                            Text(fullDay(expiry.at))
                                .font(OpineTheme.serif(size: 24, weight: .semibold))
                                .foregroundStyle(OpineTheme.ink)
                                .underline(true, pattern: .dot, color: OpineTheme.muted)
                        }
                        .fixedSize()
                        Text("?")
                            .font(OpineTheme.serif(size: 24, weight: .semibold))
                            .foregroundStyle(OpineTheme.ink)
                            .fixedSize()
                    }
                }
                if let error = viewModel.error, viewModel.cards.isEmpty {
                    Text(error).foregroundStyle(OpineTheme.lose)
                }
                if viewModel.loading && viewModel.cards.isEmpty {
                    ProgressView("Reading Derive…")
                        .frame(maxWidth: .infinity, alignment: .center)
                }
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 170), spacing: 12)], spacing: 12) {
                    ForEach(viewModel.cards) { card in
                        NavigationLink {
                            MarketView(asset: card.asset, expiry: viewModel.expiry?.date)
                        } label: {
                            VStack(alignment: .leading, spacing: 6) {
                                HStack {
                                    Text(card.asset)
                                        .font(OpineTheme.serif(size: 24, weight: .semibold))
                                        .foregroundStyle(OpineTheme.ink)
                                    Spacer()
                                    if let spot = card.spot {
                                        Text("Now \((try? formatPrice(spot)) ?? "")")
                                            .font(.system(size: 13))
                                            .foregroundStyle(OpineTheme.muted)
                                    }
                                }
                                MiniChartView(ranges: card.ranges, shares: card.shares, now: card.spot)
                            }
                            .padding(.horizontal, 16)
                            .padding(.top, 14)
                            .padding(.bottom, 8)
                            .background(OpineTheme.sunk.opacity(0.45))
                            .border(OpineTheme.line, width: 1)
                        }
                        .buttonStyle(.plain)
                    }
                }
                if !viewModel.absent.isEmpty {
                    Text("Not shown that day: \(viewModel.absent.joined(separator: ", ")).")
                        .font(.system(size: 13))
                        .foregroundStyle(OpineTheme.muted)
                }
                if viewModel.cards.isEmpty && !viewModel.loading {
                    Text("No market can be drawn that day.")
                        .foregroundStyle(OpineTheme.lose)
                }
            }
            .padding()
        }
        .background(PaperBackground())
        .navigationTitle("Opine")
        .navigationBarTitleDisplayMode(.inline)
        .task { await viewModel.load(expiry: nil) }
        .onDisappear { viewModel.cancel() }
    }
}
