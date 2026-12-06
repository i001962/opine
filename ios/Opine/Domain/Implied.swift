import Foundation

/// The distribution option prices imply (Breeden-Litzenberger), ported
/// from `src/domain/implied.ts`. The chance of ending above a strike is
/// minus the slope of the call price across strikes.

public enum OptionType: String, Sendable {
    case call = "C"
    case put = "P"
}

/// One option's implied vols as decimals (0.7 is 70%); 0 means that side is missing.
public struct OptionQuote: Sendable {
    public let strike: Double
    public let type: OptionType
    public let bidIv: Double
    public let askIv: Double
    public let markIv: Double
    public let name: String?
    public let bid: Double
    public let ask: Double
    public let bidSize: Double
    public let askSize: Double
    public let mark: Double
    public init(strike: Double, type: OptionType, bidIv: Double, askIv: Double, markIv: Double,
                name: String? = nil, bid: Double = 0, ask: Double = 0,
                bidSize: Double = 0, askSize: Double = 0, mark: Double = 0) {
        self.strike = strike; self.type = type
        self.bidIv = bidIv; self.askIv = askIv; self.markIv = markIv
        self.name = name; self.bid = bid; self.ask = ask
        self.bidSize = bidSize; self.askSize = askSize; self.mark = mark
    }

    /// A copy with the bid vol replaced, for repricing the book with
    /// resting bids. Used by `sharesWithBids`.
    public func withBidIv(_ iv: Double) -> OptionQuote {
        OptionQuote(strike: strike, type: type, bidIv: iv, askIv: askIv, markIv: markIv,
                    name: name, bid: bid, ask: ask, bidSize: bidSize, askSize: askSize, mark: mark)
    }
}

public struct Chain: Sendable {
    /// Forward price for the expiry.
    public let forward: Double
    /// Index (spot) price now.
    public let spot: Double
    /// Time to expiry in years, measured from the quotes' own timestamp.
    public let years: Double
    public let quotes: [OptionQuote]
    /// The newest ticker timestamp, in milliseconds.
    public let readAt: Double
    public init(forward: Double, spot: Double, years: Double, quotes: [OptionQuote], readAt: Double) {
        self.forward = forward; self.spot = spot; self.years = years
        self.quotes = quotes; self.readAt = readAt
    }
}

public struct Implied: Sendable {
    public let ranges: [RangeBin]
    /// Probability per range, summing to 1.
    public let shares: [Double]
    /// Strikes with a usable vol, and how many of them are quoted on both sides of the book.
    public let strikes: Int
    public let quoted: Int
    /// Strikes whose raw chance was moved to keep the cumulative chance from falling.
    public let repaired: Int
    /// How far the book's best bid and best ask sit from the vol used, in vol
    /// (0.02 is 2 points): the median over strikes quoted on both sides.
    public let slack: (below: Double, above: Double)
}

/// Orders markets from the most orderly book to the least: more strikes
/// quoted on both sides and fewer that had to be repaired first, then the
/// tighter gap between bids and asks. Negative when `a` is the more orderly.
public func byOrderliness(_ a: Implied, _ b: Implied) -> Double {
    func sound(_ item: Implied) -> Double {
        Double(item.quoted - item.repaired) / Double(item.strikes)
    }
    let order = sound(b) - sound(a)
    if order != 0 { return order }
    return (a.slack.below + a.slack.above) - (b.slack.below + b.slack.above)
}

/// The distribution option prices imply. `keep` pins the outermost strikes
/// shown to an earlier result's range edges, so a live chart's axis holds
/// still. `shift` moves every strike's vol by the same amount: with
/// `slack` it gives the narrowest and widest shapes the book's bids and
/// asks typically allow. Bids and asks are too ragged strike by strike to
/// difference directly.
public func impliedDistribution(_ chain: Chain, keep: [Double]? = nil, shift: Double = 0) throws -> Implied {
    let forward = chain.forward
    let years = chain.years
    guard forward > 0 && forward.isFinite else {
        throw DomainError.invalid("The forward price is missing.")
    }
    guard years > 0 && years.isFinite else {
        throw DomainError.invalid("This expiry has settled.")
    }

    var byStrike: [Double: [OptionQuote]] = [:]
    for quote in chain.quotes where quote.strike > 0 && quote.strike.isFinite {
        byStrike[quote.strike, default: []].append(quote)
    }
    struct Point {
        let strike: Double
        var iv: Double
        let quoted: Bool
        let bid: Double
        let ask: Double
    }
    var points: [Point] = []
    for strike in byStrike.keys.sorted() {
        let quotes = byStrike[strike]!
        // A call and a put at one strike share one vol (put-call parity),
        // so both books bound it. If they contradict each other, the
        // out-of-the-money side has the tighter market and decides alone.
        let otm = quotes.filter { $0.type == (strike < forward ? .put : .call) }
        // The mark is the first positive mark vol `volOf` sees: put the
        // tighter, out-of-the-money side first, so the choice does not
        // depend on the order the tickers arrived in. The web takes
        // whichever side Derive listed first, and the two marks should
        // agree; when they do not, the OTM side's is the better estimate
        // — and the choice is the same on every read of the same book.
        let ordered = otm + quotes.filter { $0.type != (strike < forward ? .put : .call) }
        guard let point = volOf(ordered) ?? volOf(otm.isEmpty ? ordered : otm) else { continue }
        points.append(Point(strike: strike, iv: point.iv, quoted: point.quoted, bid: point.bid, ask: point.ask))
    }
    guard points.count >= 3 else {
        throw DomainError.invalid("Too few strikes have prices to show a distribution.")
    }
    func median(_ values: [Double]) -> Double {
        let sorted = values.sorted()
        return sorted.isEmpty ? 0 : sorted[sorted.count / 2]
    }
    let twoSided = points.filter(\.quoted)
    let slack = (
        below: median(twoSided.map { $0.iv - $0.bid }),
        above: median(twoSided.map { $0.ask - $0.iv })
    )
    for index in points.indices {
        points[index].iv = max(0.01, points[index].iv + shift)
    }

    let root = sqrt(years)
    let raw = points.enumerated().map { index, point -> Double in
        let skew = slopeAt(points.map(\.strike), points.map(\.iv), index)
        let d1 = (log(forward / point.strike) + point.iv * point.iv * years / 2) / (point.iv * root)
        let above = normalCdf(d1 - point.iv * root) - forward * normalPdf(d1) * root * skew
        return min(1, max(0, 1 - above))
    }
    let cumulative = nonDecreasing(raw)
    let repaired = zip(cumulative, raw).filter { abs($0 - $1) > 1e-9 }.count

    // Strikes far in the tails fold into the open ends, so the chart is not mostly empty.
    let tail = 0.005
    let first = cumulative.firstIndex(where: { $0 >= tail }) ?? -1
    let last = cumulative.lastIndex(where: { $0 <= 1 - tail }) ?? -1
    let kept: [Int]
    if let keep, keep.count >= 2 {
        kept = [
            points.firstIndex(where: { $0.strike == keep[0] }) ?? -1,
            points.firstIndex(where: { $0.strike == keep[keep.count - 1] }) ?? -1,
        ]
    } else {
        kept = []
    }
    let from: Int
    let to: Int
    if kept.count == 2 && kept[0] >= 0 && kept[1] > kept[0] {
        (from, to) = (kept[0], kept[1])
    } else if first >= 0 && last - first >= 1 {
        (from, to) = (first, last)
    } else {
        (from, to) = (0, points.count - 1)
    }
    let edges = points[from...to].map(\.strike)
    let at = Array(cumulative[from...to])
    var shares: [Double] = [at[0]]
    for index in 1..<at.count { shares.append(at[index] - at[index - 1]) }
    shares.append(1 - at[at.count - 1])
    return Implied(
        ranges: rangesFromBoundaries(edges),
        shares: shares,
        strikes: points.count,
        quoted: points.filter(\.quoted).count,
        repaired: repaired,
        slack: slack
    )
}

/// The slope at one point of an unevenly spaced grid: the three-point
/// derivative inside, a one-sided difference at the ends.
private func slopeAt(_ xs: [Double], _ ys: [Double], _ index: Int) -> Double {
    if index == 0 || index == xs.count - 1 {
        let other = index == 0 ? 1 : index - 1
        return (ys[other] - ys[index]) / (xs[other] - xs[index])
    }
    let left = xs[index] - xs[index - 1]
    let right = xs[index + 1] - xs[index]
    return -right / (left * (left + right)) * ys[index - 1]
        + (right - left) / (left * right) * ys[index]
        + left / (right * (left + right)) * ys[index + 1]
}

/// The closest non-decreasing sequence (pool adjacent violators): a run
/// that falls is replaced by its average, so one stray quote flattens its
/// neighbors and nothing further.
private func nonDecreasing(_ values: [Double]) -> [Double] {
    struct Block { var sum: Double; var count: Int }
    var blocks: [Block] = []
    for value in values {
        blocks.append(Block(sum: value, count: 1))
        while blocks.count > 1
                && blocks[blocks.count - 2].sum / Double(blocks[blocks.count - 2].count)
                    > blocks[blocks.count - 1].sum / Double(blocks[blocks.count - 1].count) {
            let last = blocks.removeLast()
            blocks[blocks.count - 1].sum += last.sum
            blocks[blocks.count - 1].count += last.count
        }
    }
    return blocks.flatMap { block in Array(repeating: block.sum / Double(block.count), count: block.count) }
}

/// Derive's mark vol held inside the book's best bid and ask: a quote
/// moves the estimate only as far as it rules the mark out. A plain
/// bid/ask midpoint is unusable here; far-dated quotes are 20 to 30 vol
/// points wide and the midpoint is noise. Nil when there is no vol at
/// all, or the quotes cross.
private func volOf(_ quotes: [OptionQuote]) -> (iv: Double, quoted: Bool, bid: Double, ask: Double)? {
    func positive(_ values: [Double]) -> [Double] {
        values.filter { $0 > 0 && $0.isFinite }
    }
    let bid = max(0, positive(quotes.map(\.bidIv)).max() ?? 0)
    let ask = positive(quotes.map(\.askIv)).min() ?? .infinity
    if bid > ask { return nil }
    let quoted = bid > 0 && ask < .infinity
    let mark = positive(quotes.map(\.markIv)).first ?? (quoted ? (bid + ask) / 2 : 0)
    let iv = min(max(mark, bid), ask)
    guard iv > 0 && iv.isFinite else { return nil }
    return (iv: iv, quoted: quoted, bid: bid, ask: ask)
}

public func normalPdf(_ x: Double) -> Double {
    exp(-x * x / 2) / sqrt(2 * Double.pi)
}

/// Abramowitz and Stegun 7.1.26, absolute error under 1e-7.
public func normalCdf(_ x: Double) -> Double {
    let t = 1 / (1 + 0.3275911 * abs(x) / sqrt(2))
    let erf = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * exp(-x * x / 2)
    return x >= 0 ? (1 + erf) / 2 : (1 - erf) / 2
}

/// Shares per range if these options' best bids stood at these vols:
/// the market's shape if those bids filled. The vol of a bid is capped
/// at the ask vol when the option has one. Returns nil when the shape
/// cannot be built, or when it comes back on different ranges.
public func sharesWithBids(_ chain: Chain, _ keep: [Double], _ bids: [String: Double]) -> [Double]? {
    do {
        let quotes = chain.quotes.map { quote in
            let bid = bids[quote.name ?? ""] ?? 0
            return quote.withBidIv(max(quote.bidIv, quote.askIv > 0 ? min(bid, quote.askIv) : bid))
        }
        let result = try impliedDistribution(
            Chain(forward: chain.forward, spot: chain.spot, years: chain.years,
                  quotes: quotes, readAt: chain.readAt),
            keep: keep)
        return result.ranges.count == keep.count + 1 ? result.shares : nil
    } catch {
        return nil
    }
}
