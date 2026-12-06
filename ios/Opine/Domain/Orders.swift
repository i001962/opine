import Foundation

/// Prepared orders: what the user would trade to move from the market's
/// distribution to their own. A port of `src/domain/orders.ts`.
///
/// Not ported: the held-position helpers (`change`, `holding`,
/// `sharesFromHeld`) — positions are not built in iOS yet, so there is
/// nothing to hold.
public typealias BookOption = OptionQuote

/// An asset's trading rules, read off one of its options: Derive sets
/// them per asset. See `parseSpecs` in `DeriveClient.swift`.
public struct Specs: Sendable {
    /// The smallest price step.
    public let tick: Double
    /// The smallest amount step.
    public let step: Double
    /// The smallest allowed order amount.
    public let minimum: Double
    /// The flat fee per contract.
    public let baseFee: Double
    /// The taker fee rate, as a fraction of the index price.
    public let takerRate: Double
    /// The maker fee rate, as a fraction of the index price.
    public let makerRate: Double
    /// The fee cap, as a fraction of the option's price.
    public let feeCap: Double

    public init(tick: Double, step: Double, minimum: Double, baseFee: Double,
                takerRate: Double, makerRate: Double, feeCap: Double) {
        self.tick = tick; self.step = step; self.minimum = minimum
        self.baseFee = baseFee; self.takerRate = takerRate; self.makerRate = makerRate
        self.feeCap = feeCap
    }
}

public enum LegSide: String, Sendable {
    case buy
    case sell
}

/// One order: an option, a side, an amount, a limit price and the fee.
public struct Leg: Sendable {
    public let option: BookOption
    public let side: LegSide
    public let amount: Double
    public let price: Double
    public let fee: Double
    /// The order is bigger than the size at its best price.
    public let thin: Bool

    public init(option: BookOption, side: LegSide, amount: Double, price: Double,
                fee: Double, thin: Bool) {
        self.option = option; self.side = side; self.amount = amount
        self.price = price; self.fee = fee; self.thin = thin
    }
}

/// A price interval where the profit and loss is above zero, if the trade
/// is taken. Nil ends are open.
public struct ProfitRegion: Sendable {
    public let from: Double?
    /// Mutable: `outcome` closes the last region by setting its end.
    public var to: Double?
    public init(from: Double? = nil, to: Double? = nil) {
        self.from = from; self.to = to
    }
}

/// The orders the user would send, and the payoff they make. A bad
/// prepared trade always loses money at the price now; the worst case is
/// what it loses at its worst price. The most it can lose is the worst
/// case, and never more than the amount.
public struct Prepared: Sendable {
    public let legs: [Leg]
    /// The premium paid (or taken) for the legs.
    public let premium: Double
    /// The fees on the legs, including the flat fee per contract.
    public let fees: Double
    /// The whole trade's cost: the premium plus the fees.
    public let cost: Double
    /// The most this trade loses.
    public let maxLoss: Double
    /// The most this trade makes, `infinity` when the payoff keeps
    /// rising, like a call spread without a cap.
    public let maxProfit: Double
    /// The profit or loss if the trade were taken and the price ended
    /// there. `pnl(0)` is what is lost when every option expires worthless.
    public let pnl: @Sendable (Double) -> Double
    /// The prices where the trade makes money.
    public let regions: [ProfitRegion]
    /// How much the worst case could rise if the price moves — a slippage
    /// on top of the worst case, only for a trade taken from the ask.
    public let slip: Double?
    /// The strikes in the trade, in order, only for a trade taken from
    /// the ask.
    public let strikes: [Double]?

    public init(legs: [Leg], premium: Double, fees: Double, cost: Double,
                maxLoss: Double, maxProfit: Double,
                pnl: @escaping @Sendable (Double) -> Double,
                regions: [ProfitRegion], slip: Double? = nil, strikes: [Double]? = nil) {
        self.legs = legs; self.premium = premium; self.fees = fees; self.cost = cost
        self.maxLoss = maxLoss; self.maxProfit = maxProfit; self.pnl = pnl
        self.regions = regions; self.slip = slip; self.strikes = strikes
    }
}

/// Why the trade could not be prepared.
public enum RefusalKind: String, Sendable {
    /// The stake is too small to place any order.
    case small
    /// The book has no prices to build the trade right now.
    case unpriced
    /// The shape matches the market, so there is nothing to trade.
    case agrees
    /// The trade needs options sold, so it can only be taken now.
    case needsSelling = "needs-selling"
}

public enum PrepareResult: Sendable {
    case prepared(Prepared)
    case refused(RefusalKind)

    public var prepared: Prepared? {
        if case .prepared(let value) = self { return value }
        return nil
    }

    public var refusal: RefusalKind? {
        if case .refused(let kind) = self { return kind }
        return nil
    }
}

public enum TradeMode: String, Sendable {
    case take
    case rest
}

/// The 2% under: a trade taken from the ask is sized 2% under the amount
/// so the quoted price can move a little without pushing it over.
public let slippage = 0.02

/// What the held orders cost this second, at the book's prices now.
/// Returns nil when a leg is unpriced, or when the book no longer shows
/// enough size for a leg — unless that leg was already bigger than the
/// size when it was prepared.
public func costNow(_ legs: [Leg], _ book: [BookOption], _ specs: Specs, _ spot: Double) -> Double? {
    var cost = 0.0
    for leg in legs {
        guard let option = book.first(where: { $0.name == leg.option.name }) else { return nil }
        let price = leg.side == .buy ? option.ask : option.bid
        let size = leg.side == .buy ? option.askSize : option.bidSize
        if !(price >= specs.tick) || (leg.amount > size && !leg.thin) { return nil }
        cost += (leg.side == .buy ? 1 : -1) * leg.amount * price + specs.baseFee
            + leg.amount * min(specs.takerRate * spot, specs.feeCap * price)
    }
    return cost
}

/// What an option pays out at expiry.
public func intrinsic(_ type: OptionType, _ strike: Double, _ price: Double) -> Double {
    max(0, type == .call ? price - strike : strike - price)
}

/// One order's own profit at a price at expiry, its premium and fee included. The orders' parts add up to the whole trade's.
public func partOf(_ leg: Leg) -> @Sendable (Double) -> Double {
    let signedAmount = (leg.side == .buy ? 1 : -1) * leg.amount
    return { price in
        signedAmount * (intrinsic(leg.option.type, leg.option.strike, price) - leg.price) - leg.fee
    }
}

/// The target payoff at each strike, from the two fitted curves: how much more likely the user's curve says that
/// price is than the market's does. The least-favoured strike is set to zero, so the stake is spread along the
/// disagreement — not all of it on one range.
public struct Knot: Sendable {
    public let strike: Double
    public let value: Double
    public init(strike: Double, value: Double) {
        self.strike = strike; self.value = value
    }
}

/// The payoff the user's shape asks for, up to scale: at each strike, how much more likely the user's curve says
/// that price is than the market's curve does — the ratio of the two fitted densities — with the least favoured
/// strike at zero. Both curves are smooth by construction, so the payoff is smooth too. The raw per-range shares are
/// not: they are lumpy (Breeden-Litzenberger on wide spreads), and averaging them put a zigzag into the payoff that
/// decompose turned into alternating buy/sell orders at adjacent strikes, whose profit line whipsawed between marks.
/// Paying in proportion to the disagreement spreads the stake along the whole shape; putting it all on the single best
/// range would maximise the expected payout and ignore the rest of what was drawn.
public func targetAtStrikes(_ ranges: [RangeBin], _ market: PriceCurve, _ mine: PriceCurve) -> [Knot] {
    let edges = rangeEdges(ranges)
    let values = edges.map { strike in
        let at = market.density(strike)
        return at > 0 ? mine.density(strike) / at : 0
    }
    let least = values.min() ?? 0
    return edges.enumerated().map { index, strike in
        Knot(strike: strike, value: values[index] - least)
    }
}

/// The biggest convex function no higher than the knots. For a resting
/// trade, the part of the target payoff that can be built by buying alone.
public func lowerHull(_ knots: [Knot]) -> [Knot] {
    var hull: [Knot] = []
    var tail = 0
    for knot in knots {
        while hull.count >= 2 {
            let before = hull[hull.count - 2]
            let last = hull[hull.count - 1]
            let crossing = before.value
                + (last.value - before.value) * (knot.strike - before.strike) / (last.strike - before.strike)
            if crossing <= knot.value { break }
            hull.removeLast()
        }
        hull.append(knot)
        tail += 1
    }
    // The hull above keeps a kink at every knot; the kinks the target
    // already had are the ones that stay, so the resting trade ends up
    // with its orders at the strikes of the two hulls, not every knot.
    let keep = Set(hull.map(\.strike))
    return knots.enumerated().filter { index, knot in
        index == 0 || index == knots.count - 1 || keep.contains(knot.strike)
    }.map(\.1)
}

/// Decompose a target payoff into its options: the payoff is a straight
/// line between strikes, so its slope changes at the strikes. A slope
/// change is the size of an option at that strike: calls above the
/// lowest point, puts below it. Positive means buy, negative means sell.
public struct DecomposedLeg: Sendable {
    public let strike: Double
    public let type: OptionType
    public let units: Double
    public init(strike: Double, type: OptionType, units: Double) {
        self.strike = strike; self.type = type; self.units = units
    }
}

public func decompose(_ knots: [Knot], closed: Bool) -> [DecomposedLeg] {
    guard !knots.isEmpty else { return [] }
    var pivot = 0
    for (index, knot) in knots.enumerated() where knot.value < knots[pivot].value {
        pivot = index
    }
    var legs: [DecomposedLeg] = []
    for (type, step) in [(OptionType.call, 1), (OptionType.put, -1)] {
        var before = 0.0
        var index = pivot
        while index >= 0 && index < knots.count {
            let next = knots.indices.contains(index + step) ? knots[index + step] : nil
            let after: Double
            if let next {
                after = (next.value - knots[index].value) / abs(next.strike - knots[index].strike)
            } else {
                after = closed ? 0 : before
            }
            if abs(after - before) > 1e-12 {
                legs.append(DecomposedLeg(strike: knots[index].strike, type: type, units: after - before))
            }
            before = after
            index += step
        }
    }
    return legs
}

/// The profit and loss of a set of options, at the price now and at every
/// price where the payoff changes shape.
private func outcome(_ held: [(option: BookOption, amount: Double)], _ cost: Double)
    -> (pnl: @Sendable (Double) -> Double, regions: [ProfitRegion], maxLoss: Double, maxProfit: Double)? {
    let pnl: @Sendable (Double) -> Double = { price in
        held.reduce(0) { $0 + $1.amount * intrinsic($1.option.type, $1.option.strike, price) } - cost
    }
    let strikes = Array(Set(held.map(\.option.strike))).sorted()
    let last = strikes.last ?? 0
    let slope = held.reduce(0) { $0 + ($1.option.type == .call ? $1.amount : 0) }
    if slope < -1e-9 { return nil }
    let rising = slope > 1e-9
    let marks = [0] + strikes
        + [rising ? max(last * 2, last + 2 * max(0, -pnl(last)) / slope) : last * 2]
    var regions: [ProfitRegion] = []
    for (index, at) in marks.enumerated() {
        let here = pnl(at)
        let before = index > 0 ? pnl(marks[index - 1]) : here
        let crossing: Double? = index > 0 && (here > 0) != (before > 0)
            ? marks[index - 1] + (0 - before) / (here - before) * (at - marks[index - 1])
            : nil
        if here > 0 && !(before > 0 && index > 0) {
            regions.append(ProfitRegion(from: index > 0 ? crossing : nil, to: nil))
        } else if !(here > 0) && before > 0 && index > 0 {
            regions[regions.count - 1].to = crossing
        }
    }
    let maxLoss = -marks.map(pnl).min()!
    let maxProfit = rising ? Double.infinity : marks.map(pnl).max()!
    return (pnl, regions, maxLoss, maxProfit)
}

/// What an option is expected to pay out, under a curve: the average of
/// the payoff over the curve's quantiles.
public func expectedPayoff(_ curve: PriceCurve, _ type: OptionType, _ strike: Double) -> Double {
    var sum = 0.0
    for index in 0..<400 {
        sum += intrinsic(type, strike, curve.quantile((Double(index) + 0.5) / 400))
    }
    return sum / 400
}

/// The Black price of an option, from a forward price, strike, time and vol.
private func black(_ type: OptionType, _ forward: Double, _ strike: Double,
                   _ years: Double, _ vol: Double) -> Double {
    let root = vol * sqrt(years)
    let d1 = (log(forward / strike) + root * root / 2) / root
    let call = forward * normalCdf(d1) - strike * normalCdf(d1 - root)
    return type == .call ? call : call - forward + strike
}

/// The vol that prices an option at this price, using the same option
/// formula the distribution is built from. It is the ask vol when the
/// price is the ask, so it can be compared with the market's own vol.
/// The vol is shifted so it agrees with the mark vol, and never above
/// the ask vol. Returns 0 when no vol prices the option at that price.
public func volAtPrice(_ option: BookOption, _ price: Double, _ forward: Double,
                       _ years: Double) -> Double {
    func solve(_ target: Double) -> Double {
        guard target > intrinsic(option.type, option.strike, forward), forward > 0, years > 0 else { return 0 }
        var low = 1e-4, high = 10.0
        if black(option.type, forward, option.strike, years, high) < target { return 0 }
        for _ in 0..<60 {
            let middle = (low + high) / 2
            if black(option.type, forward, option.strike, years, middle) < target {
                low = middle
            } else {
                high = middle
            }
        }
        return (low + high) / 2
    }
    let atPrice = solve(price)
    let atMark = solve(option.mark)
    return atPrice > 0 && atMark > 0 && option.markIv > 0
        ? max(0, atPrice + option.markIv - atMark)
        : 0
}

/// The most a resting buy can be offered at: the user's own fair price,
/// which is the mark moved by what the user's curve adds to the option's
/// expected payoff — and a tick under the ask, so the trade rests just
/// under the price it could be taken at now. A resting trade that is
/// taken now would fill at the ask, so its price is always under it.
public func restLimit(_ option: BookOption, _ mine: PriceCurve, _ market: PriceCurve,
                      _ tick: Double) -> Double {
    let fair = option.mark + expectedPayoff(mine, option.type, option.strike)
        - expectedPayoff(market, option.type, option.strike)
    let capped = min(fair, option.ask > 0 ? option.ask - tick : fair)
    return floor(capped / tick + 1e-9) * tick
}

/// Prepare the orders for a trade. The target is the knots from
/// `targetAtStrikes`; the book is the options as priced now; the amount
/// is the whole stake; the mode is take or rest; the limit prices a
/// resting buy, and is unused for a take.
///
/// The stake is sized to the worst case: the orders are sized so the
/// premium plus the fees are the amount, and the worst case of the
/// rounded orders is held to the amount, shrinking the trade a little
/// when the rounding pushes it over. At most 6 orders, and fewer when
/// the flat fees pass a twentieth of the stake. A strike drops out when
/// it is unpriced, or when its order is under the minimum size. An order
/// bigger than the size at its best price is flagged, not repriced — no
/// depth is read.
public func prepare(knots: [Knot], book: [BookOption], specs: Specs, spot: Double,
                    amount: Double, mode: TradeMode,
                    limit: ((BookOption) -> Double)? = nil) -> PrepareResult {
    guard amount > 0, amount.isFinite else { return .refused(.small) }
    let take = mode == .take
    func find(_ strike: Double, _ type: OptionType) -> BookOption? {
        book.first { $0.strike == strike && $0.type == type }
    }
    func priceOf(_ option: BookOption?, _ buying: Bool) -> Double {
        guard let option else { return 0 }
        if !buying { return option.bid }
        return take ? option.ask : max(0, limit?(option) ?? 0)
    }
    func usable(_ price: Double) -> Bool { price >= specs.tick }
    // The flat fee is at most a twentieth of the stake, so at most 6
    // orders, and at least 2 when the stake allows.
    let most = specs.baseFee > 0
        ? min(6, max(2, Int(floor(amount * 0.05 / specs.baseFee))))
        : 6
    func shaped(_ points: [Knot]) -> [Knot] { take ? points : lowerHull(points) }
    func spread(_ points: [Knot]) -> Double {
        guard let maxValue = points.map(\.value).max(),
              let minValue = points.map(\.value).min() else { return 0 }
        return maxValue - minValue
    }
    guard spread(knots) > 1e-9 else { return .refused(.agrees) }
    let rate = take ? specs.takerRate : specs.makerRate
    func perContract(_ price: Double) -> Double {
        min(rate * spot, specs.feeCap * price)
    }
    func signed(_ leg: Leg) -> Double {
        (leg.side == .buy ? 1 : -1) * leg.amount
    }

    var points = shaped(knots)
    var budget = amount
    for _ in 0..<300 {
        guard points.count >= 2, spread(points) > 1e-9 else {
            return .refused(take ? .unpriced : .needsSelling)
        }
        func without(_ strike: Double) -> [Knot] {
            shaped(points.filter { $0.strike != strike })
        }
        var pivot = 0
        for (index, knot) in points.enumerated() where knot.value < points[pivot].value {
            pivot = index
        }
        let units = decompose(points, closed: take)
        if let unpriced = units.first(where: { !usable(priceOf(find($0.strike, $0.type), $0.units > 0)) }) {
            points = without(unpriced.strike)
            continue
        }
        if units.count > most {
            let candidates = units.filter { $0.strike != points[pivot].strike }
                .sorted { abs($0.units) < abs($1.units) }
            if let weakest = candidates.first {
                points = without(weakest.strike)
                continue
            }
        }
        let fixed = specs.baseFee * Double(units.count)
        let perUnit = units.reduce(0.0) { sum, leg in
            let price = priceOf(find(leg.strike, leg.type), leg.units > 0)
            return sum + leg.units * price + abs(leg.units) * perContract(price)
        }
        guard budget > fixed else { return .refused(.small) }
        guard perUnit > 0 else { return .refused(.unpriced) }
        let scale = (budget - fixed) / perUnit
        // Rounded to whole steps, as the web rounds to whole steps. One
        // edge differs from JavaScript's Math.round: an exact -.5 rounds
        // away from zero here, toward zero there. It only bites when a
        // leg lands exactly on a half step.
        var sized = units.map { leg in
            (leg: leg, count: Int((leg.units * scale / specs.step).rounded()))
        }
        if take {
            // A take is one order per strike: the last order of each
            // type nets the earlier ones, so the whole trade is one
            // order per strike, not one per option.
            for type in [OptionType.call, OptionType.put] {
                let side = sized.filter { $0.leg.type == type }
                guard side.last != nil,
                      let index = sized.lastIndex(where: { $0.leg.type == type }) else { continue }
                sized[index].count = -side.dropLast().reduce(0) { $0 + $1.count }
            }
        }
        let orders = sized.filter { $0.count != 0 }.map { item -> (leg: DecomposedLeg, count: Int, option: BookOption, price: Double) in
            let option = find(item.leg.strike, item.leg.type)!
            return (item.leg, item.count, option, priceOf(option, item.count > 0))
        }
        let broken = orders.first(where: { !usable($0.price) })
            ?? orders.filter { abs(Double($0.count)) * specs.step < specs.minimum - 1e-9 }
                .sorted { abs($0.count) < abs($1.count) }.first
        if let broken {
            guard points.count > 2 else { return .refused(.small) }
            points = without(broken.leg.strike)
            continue
        }
        guard !orders.isEmpty else { return .refused(.small) }
        let legs: [Leg] = orders.map { item in
            let size = (abs(Double(item.count)) * specs.step * 1e8).rounded() / 1e8
            let side: LegSide = item.count > 0 ? .buy : .sell
            return Leg(
                option: item.option, side: side, amount: size, price: item.price,
                fee: specs.baseFee + size * perContract(item.price),
                thin: take && size > (side == .buy ? item.option.askSize : item.option.bidSize))
        }
        let premium = legs.reduce(0) { $0 + signed($1) * $1.price }
        let fees = legs.reduce(0) { $0 + $1.fee }
        let cost = premium + fees
        guard let end = outcome(legs.map { (option: $0.option, amount: signed($0)) }, cost) else {
            return .refused(.unpriced)
        }
        if end.maxLoss > amount + 1e-9 {
            // The rounding pushed the worst case over the amount: shrink
            // the trade a little and size it again.
            budget *= 0.99
            continue
        }
        guard end.maxProfit > 0 else { return .refused(.unpriced) }
        return .prepared(Prepared(
            legs: legs, premium: premium, fees: fees, cost: cost,
            maxLoss: end.maxLoss, maxProfit: end.maxProfit, pnl: end.pnl,
            regions: end.regions))
    }
    return .refused(.unpriced)
}
