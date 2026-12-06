import Foundation

/// Range helpers from Metalog's `ranges.ts`, with prices in place of
/// percentage changes. Ported from `src/domain/ranges.ts`.

public struct RangeBin: Equatable, Hashable, Sendable {
    public let tierId: Int
    /// nil means the range includes the entire lower or upper tail.
    public let lower: Double?
    public let upper: Double?
    public let label: String
    public init(tierId: Int, lower: Double?, upper: Double?, label: String) {
        self.tierId = tierId; self.lower = lower; self.upper = upper; self.label = label
    }
}

public func formatPrice(_ value: Double) throws -> String {
    guard value.isFinite else { throw DomainError.invalid("Price must be finite.") }
    // Whole dollars for large prices, cents for mid ones, four significant
    // digits below a dollar (PUMP trades near $0.003).
    let size = abs(value)
    let formatter = NumberFormatter()
    formatter.locale = Locale(identifier: "en_US")
    formatter.numberStyle = .decimal
    formatter.usesGroupingSeparator = true
    if size >= 1000 {
        formatter.maximumFractionDigits = 0
    } else if size >= 1 {
        formatter.maximumFractionDigits = 2
    } else {
        formatter.maximumSignificantDigits = 4
    }
    return "$" + (formatter.string(from: NSNumber(value: value)) ?? "\(value)")
}

/// Contiguous ranges with open ends from increasing cutoffs.
public func rangesFromBoundaries(_ boundaries: [Double]) -> [RangeBin] {
    let count = boundaries.count + 1
    return (0..<count).map { index in
        let lower = index == 0 ? nil : boundaries[index - 1]
        let upper = index == count - 1 ? nil : boundaries[index]
        let label: String
        if lower == nil {
            label = "Below \(try! formatPrice(upper!))"
        } else if upper == nil {
            label = "\(try! formatPrice(lower!)) or more"
        } else {
            label = "\(try! formatPrice(lower!)) to \(try! formatPrice(upper!))"
        }
        return RangeBin(tierId: index + 1, lower: lower, upper: upper, label: label)
    }
}

public func binForOutcome(_ ranges: [RangeBin], _ outcome: Double) throws -> RangeBin {
    guard outcome.isFinite else { throw DomainError.invalid("Outcome must be finite.") }
    guard let bin = ranges.first(where: { range in
        (range.lower == nil || outcome >= range.lower!)
            && (range.upper == nil || outcome < range.upper!)
    }) else {
        throw DomainError.invalid("No range covers this outcome.")
    }
    return bin
}

/// The edges between ranges, low to high: where "at or above" questions can be answered exactly.
public func rangeEdges(_ ranges: [RangeBin]) -> [Double] {
    Array(Set(ranges.flatMap { [$0.lower, $0.upper].compactMap { $0 } })).sorted()
}

/// The share of outcomes at or above an edge: every range that starts at or past it.
public func shareAtOrAbove(_ ranges: [RangeBin], _ shares: [Double], _ edge: Double) -> Double {
    ranges.enumerated().reduce(0) { sum, pair in
        let (index, range) = pair
        return range.lower != nil && range.lower! >= edge ? sum + (index < shares.count ? shares[index] : 0) : sum
    }
}

/// A smooth distribution over positive prices.
public struct PriceCurve {
    public let cdf: @Sendable (Double) -> Double
    public let quantile: @Sendable (Double) -> Double
    /// How likely a price is, per dollar: the metalog density on log price, divided by the price.
    public let density: @Sendable (Double) -> Double
    public init(cdf: @escaping @Sendable (Double) -> Double, quantile: @escaping @Sendable (Double) -> Double,
                density: @escaping @Sendable (Double) -> Double) {
        self.cdf = cdf; self.quantile = quantile; self.density = density
    }
}

public let curveTolerance = 0.05
public let loosestCurve = 0.12

/// A smooth curve through the cumulative share at each range edge. The
/// metalog is fitted to the logarithm of price, so the curve has no chance
/// below zero and a long right tail, as prices do. Nil when no curve comes
/// within `loosestCurve` of the bars.
public func curveFromShares(_ ranges: [RangeBin], _ shares: [Double]) -> PriceCurve? {
    guard let fit = fitShares(ranges, shares) else { return nil }
    return priceCurve(fit)
}

/// The distribution of price whose logarithm follows these metalog coefficients.
public func priceCurve(_ fit: Coefficients) -> PriceCurve {
    PriceCurve(
        cdf: { price in price > 0 ? (try? metalogCDF(fit, log(price))) ?? 0 : 0 },
        quantile: { probability in exp((try? metalogQuantile(fit, probability)) ?? 0) },
        density: { price in price > 0 ? ((try? metalogPDF(fit, log(price))) ?? 0) / price : 0 }
    )
}

/// A curve moved and stretched: every price multiplied by `times`, and the spread around the median scaled by `spread`.
public func reshape(_ fit: Coefficients, times: Double, spread: Double) -> Coefficients {
    fit.enumerated().map { index, value in
        index == 0 ? value + log(times) : value * spread
    }
}

/// The user's share at or above a price: the market's own answer at the
/// price the user's curve puts at the same point of the market curve. One
/// monotone map of the market's distribution, so the answers always form a
/// distribution, and an untouched shape agrees with the market exactly.
public func movedShareAtOrAbove(_ ranges: [RangeBin], _ shares: [Double], _ market: PriceCurve, _ mine: PriceCurve, _ price: Double) -> Double {
    let p = min(1 - 1e-9, max(1e-9, mine.cdf(price)))
    return smoothShareAtOrAbove(ranges, shares, market.cdf, market.quantile(p))
}

/// A curve with one tail pulled: the price that 90% of outcomes fall below
/// (right) or 10% (left) is multiplied by `times`, while the median and the
/// other tail's 10% or 90% price stay where they are. Nil if the result is
/// not a valid curve.
public func lean(_ fit: Coefficients, side: String, times: Double) -> Coefficients? {
    let reach = log(times) / log(9)
    let next = fit.enumerated().map { index, value in
        if index == 1 { return value + (side == "right" ? reach : -reach) / 2 }
        if index == 2 { return value + reach / 0.8 }
        return value
    }
    return try? validateCoefficients(next)
}

/// A curve stretched toward one side: its median is multiplied by `times`
/// and that side's tail moves twice as far, while the other side's 10% or
/// 90% price stays where it is. Nil if the result is not a valid curve.
public func tilt(_ fit: Coefficients, side: String, times: Double) -> Coefficients? {
    let toward = side == "left" ? -1.0 : 1.0
    let asked = toward * log(times) / log(9)
    let wider: Double
    if asked < 0 {
        wider = fit[1] == 0 ? 0 : fit[1] * expm1(asked / fit[1])
    } else {
        wider = asked
    }
    let shift = toward * wider * log(9)
    let next = fit.enumerated().map { index, value in
        if index == 0 { return value + shift }
        if index == 1 { return value + wider }
        return value
    }
    return try? validateCoefficients(next)
}

/// How tall a curve stands at its median: the reciprocal of this is its density there, on the log-price axis.
public func middleSlope(_ fit: Coefficients) -> Double {
    4 * fit[1] + fit[3]
}

/// A curve whose middle stands `times` as tall while its median and the
/// prices that 10% and 90% of outcomes fall below stay where they are.
/// A change too large to be a valid curve goes as far as it validly can.
public func peak(_ fit: Coefficients, times: Double) -> Coefficients {
    let hold = 0.4 / log(9)
    func at(_ by: Double) -> Coefficients? {
        let more = middleSlope(fit) * (1 / by - 1) / (1 - 4 * hold)
        let next = fit.enumerated().map { index, value in
            if index == 1 { return value - hold * more }
            if index == 3 { return value + more }
            return value
        }
        // A leaning curve flattened right up to the validator's edge grows
        // a cliff on one side, so flattening stops at twice that margin.
        if more > 0 && next[1] < 1.5 * abs(next[2]) { return nil }
        return try? validateCoefficients(next)
    }
    if let asked = at(times) { return asked }
    var near = 1.0
    var far = times
    for _ in 0..<30 {
        let middle = sqrt(near * far)
        if at(middle) != nil { near = middle } else { far = middle }
    }
    return at(near) ?? fit
}

/// The coefficients behind `curveFromShares`.
public func fitShares(_ ranges: [RangeBin], _ shares: [Double], loosest: Double = loosestCurve) -> Coefficients? {
    let total = shares.reduce(0, +)
    let edges = rangeEdges(ranges)
    guard total > 0, edges.allSatisfy({ $0 > 0 }) else { return nil }
    let p = edges.map { 1 - shareAtOrAbove(ranges, shares, $0) / total }
    let logs = edges.map { log($0) }
    func slope(_ index: Int) -> Double {
        if index < 0 || index >= edges.count - 1 { return 0 }
        return (p[index + 1] - p[index]) / (logs[index + 1] - logs[index])
    }
    // Weight each edge by the bars beside it, so the busy middle is
    // matched and the empty tails cannot pull it flat.
    guard let fit = fitMetalog(logs.enumerated().map { index, value in
        (p: p[index], value: value, weight: (slope(index - 1) + slope(index)) / 2)
    }) else { return nil }
    return curveGap(ranges, shares, fit) <= loosest ? fit : nil
}

/// The largest gap between a curve and the book's cumulative share at any range edge.
public func curveGap(_ ranges: [RangeBin], _ shares: [Double], _ fit: Coefficients) -> Double {
    let total = shares.reduce(0, +)
    let curve = priceCurve(fit)
    return rangeEdges(ranges).map { edge in
        abs(curve.cdf(edge) - (1 - shareAtOrAbove(ranges, shares, edge) / total))
    }.max() ?? 0
}

/// Share at or above any value: exact at range edges, spread within a range by a smooth curve's shape (a CDF).
public func smoothShareAtOrAbove(_ ranges: [RangeBin], _ shares: [Double], _ curve: (Double) -> Double, _ outcome: Double) -> Double {
    let total = shares.reduce(0, +)
    guard total > 0 else { return 0 }
    guard let bin = try? binForOutcome(ranges, outcome),
          let binIndex = ranges.firstIndex(of: bin) else { return 0 }
    let lower = bin.lower ?? -.infinity
    let upper = bin.upper ?? .infinity
    let atLower = curve(lower)
    let atUpper = curve(upper)
    let inside: Double
    if atUpper - atLower > 1e-12 {
        inside = (atUpper - curve(outcome)) / (atUpper - atLower)
    } else if lower.isFinite && upper.isFinite {
        inside = (upper - outcome) / (upper - lower)
    } else {
        inside = 0.5
    }
    return (shareAtOrAbove(ranges, shares, upper) + shares[binIndex] * inside) / total
}

/// The chance the price ends below `price` and above it, as the chart reads it.
public func chanceEitherSide(_ ranges: [RangeBin], _ shares: [Double], _ curve: PriceCurve, _ price: Double) -> (below: String, above: String) {
    let above = smoothShareAtOrAbove(ranges, shares, curve.cdf, price)
    return (below: formatChance(1 - above), above: formatChance(above))
}

/// The chance the price ends inside any of these stretches: by the market, and by a person's own curve when they have one.
/// `mine` answers the share at or above a price under the person's curve, or `open` at an open end — the chart's
/// `movedShareAtOrAbove` path, which is what reads "You say X% above".
public func chanceWithin(_ stretches: [ProfitRegion], _ ranges: [RangeBin], _ shares: [Double], _ curve: PriceCurve,
                         _ mine: ((Double?, Double) -> Double)? = nil) -> (market: String, mine: String?) {
    func market(_ price: Double?, _ open: Double) -> Double {
        guard let price else { return open }
        return smoothShareAtOrAbove(ranges, shares, curve.cdf, price)
    }
    func within(_ above: (Double?, Double) -> Double) -> String {
        formatChance(stretches.reduce(0) { $0 + above($1.from, 1) - above($1.to, 0) })
    }
    return (market: within(market), mine: mine.map { within($0) })
}

/// The price the chart reads as an even chance either way, searched between two prices.
public func middlePrice(_ ranges: [RangeBin], _ shares: [Double], _ curve: PriceCurve, _ low: Double, _ high: Double) -> Double {
    var low = low
    var high = high
    for _ in 0..<40 {
        let middle = (low + high) / 2
        if smoothShareAtOrAbove(ranges, shares, curve.cdf, middle) > 0.5 { low = middle } else { high = middle }
    }
    return (low + high) / 2
}

/// A chance as a whole percent, with the ends kept honest: never 0% or 100% for something that can happen.
public func formatChance(_ share: Double) -> String {
    if share < 0.005 { return "under 1%" }
    if share > 0.995 { return "over 99%" }
    return "\(Int((share * 100).rounded()))%"
}

private let tailChance = 0.005
private let tailReach = 0.25

/// A curve as 300 short steps of chance per dollar across the plot.
public func densityLine(_ curve: PriceCurve, low: Double, high: Double) -> [(lower: Double, upper: Double, density: Double)] {
    (0..<300).map { index in
        let lower = low + (high - low) * Double(index) / 300
        let upper = low + (high - low) * Double(index + 1) / 300
        return (lower: lower, upper: upper, density: (curve.cdf(upper) - curve.cdf(lower)) / (upper - lower))
    }
}

public struct PlotBar {
    public let range: RangeBin
    public let from: Double
    public let to: Double
    public let share: Double
    public let density: Double
    public let tail: Bool
}

public struct Plot {
    public let edges: [Double]
    public let fit: Coefficients?
    public let curve: PriceCurve?
    public let low: Double
    public let high: Double
    public let bars: [PlotBar]
    public let line: [(lower: Double, upper: Double, density: Double)]?
    public let marketPeak: Double
}

/// What a chart of these shares draws: the price span, a bar per range, the fitted curve, and the tallest of them.
/// `frame` pins the span to the first curve's: a live chart passes the frame of its first curve back in, so the axis
/// and its labels do not move at all, even on a tick no curve fits.
public func plotOf(_ ranges: [RangeBin], _ shares: [Double], frame: (low: Double, high: Double)? = nil) -> Plot {
    let edges = rangeEdges(ranges)
    let first = edges[0]
    let last = edges[edges.count - 1]
    let fit = fitShares(ranges, shares)
    let curve = fit.map { priceCurve($0) }
    // A price has no overflow bucket: its tails run on, down to zero and
    // up without limit. With a curve the axis follows them past the
    // outermost strikes; without one the tails have no shape to draw and
    // stay off the plot.
    let reach = (last - first) * tailReach
    // Snapped outward to a twentieth of the strike span, so the axis holds
    // still while a live curve breathes.
    let step = (last - first) / 20
    let low: Double
    let high: Double
    if let frame {
        low = frame.low
        high = frame.high
    } else if let curve {
        low = max(0, first - reach, floor(min(first, curve.quantile(tailChance)) / step) * step)
        high = min(last + reach, ceil(max(last, curve.quantile(1 - tailChance)) / step) * step)
    } else {
        low = first
        high = last
    }
    // A tail bar spreads the part of the tail's exact share that the curve places on the plot.
    var bars: [PlotBar] = []
    for (index, range) in ranges.enumerated() {
        let from = range.lower ?? low
        let to = range.upper ?? high
        guard to > from else { continue }
        let whole: Double
        if let curve {
            whole = curve.cdf(range.upper ?? .infinity) - curve.cdf(range.lower ?? 0)
        } else {
            whole = 0
        }
        let shown: Double
        if range.lower != nil && range.upper != nil {
            shown = 1
        } else if whole > 0, let curve {
            shown = (curve.cdf(to) - curve.cdf(from)) / whole
        } else {
            shown = 0
        }
        bars.append(PlotBar(
            range: range, from: from, to: to, share: shares[index],
            density: shares[index] * shown / (to - from),
            tail: range.lower == nil || range.upper == nil
        ))
    }
    let line = curve.map { densityLine($0, low: low, high: high) }
    let peak = max(bars.map(\.density).max() ?? 0, line?.map(\.density).max() ?? 0)
    return Plot(
        edges: edges, fit: fit, curve: curve, low: low, high: high,
        bars: bars, line: line, marketPeak: peak == 0 ? 1 : peak
    )
}
