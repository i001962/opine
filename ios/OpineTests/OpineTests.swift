import XCTest
@testable import Opine

/// Unit tests for the ported domain math and Derive wire parsing.
/// Ported from `test/implied.test.ts`, minus the prepared-orders suite:
/// trading is deliberately not built in iOS v1.
///
/// These were written without Xcode on a Linux machine and have NOT been
/// run yet: run them on the Mac with
///   xcodebuild test -scheme Opine -destination 'platform=iOS Simulator,name=NAME' -derivedDataPath DerivedData.noindex
/// from ios/.
/// Each test asserts a specific number, so a wrong port fails it.
final class OpineTests: XCTestCase {

    // MARK: - Helpers

    private func flat(_ strikes: [Double], _ iv: Double) -> [OptionQuote] {
        strikes.map { OptionQuote(strike: $0, type: .call, bidIv: iv - 0.01, askIv: iv + 0.01, markIv: iv) }
    }

    private func fixtureTickers() throws -> Tickers {
        let bundle = Bundle(for: Self.self)
        guard let url = bundle.url(forResource: "eth-20261225-tickers", withExtension: "json")
                ?? bundle.url(forResource: "eth-20261225-tickers", withExtension: "json", subdirectory: "Fixtures"),
              let data = try? Data(contentsOf: url),
              let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let result = json["result"] as? [String: Any],
              let tickersJSON = result["tickers"],
              let tickersData = try? JSONSerialization.data(withJSONObject: tickersJSON) else {
            throw DomainError.invalid("Fixture not found in the test bundle.")
        }
        return try JSONDecoder().decode(Tickers.self, from: tickersData)
    }

    // MARK: - impliedDistribution

    func testFlatVolMatchesLognormalClosedForm() throws {
        let forward = 1500.0, years = 0.25, iv = 0.7
        let strikes = (0..<31).map { 600.0 + Double($0) * 100 }
        let result = try impliedDistribution(Chain(forward: forward, spot: forward, years: years, quotes: flat(strikes, iv), readAt: 1))
        XCTAssertEqual(result.shares.reduce(0, +), 1, accuracy: 1e-12)
        XCTAssertEqual(result.repaired, 0)
        XCTAssertEqual(result.quoted, 31)
        for edge in rangeEdges(result.ranges) {
            let d2 = (log(forward / edge) - iv * iv * years / 2) / (iv * sqrt(years))
            XCTAssertEqual(shareAtOrAbove(result.ranges, result.shares, edge), normalCdf(d2), accuracy: 1e-9)
        }
    }

    func testSkewedVolMatchesSlopeOfCallPrices() throws {
        let forward = 1500.0, years = 0.25
        let vol = { (strike: Double) in 0.9 - 0.0002 * strike }
        let strikes = (0..<31).map { 600.0 + Double($0) * 100 }
        let quotes = strikes.map { OptionQuote(strike: $0, type: .call, bidIv: 0, askIv: 0, markIv: vol($0)) }
        let result = try impliedDistribution(Chain(forward: forward, spot: forward, years: years, quotes: quotes, readAt: 1))
        func call(_ strike: Double) -> Double {
            let iv = vol(strike)
            let d1 = (log(forward / strike) + iv * iv * years / 2) / (iv * sqrt(years))
            return forward * normalCdf(d1) - strike * normalCdf(d1 - iv * sqrt(years))
        }
        for edge in rangeEdges(result.ranges) {
            XCTAssertEqual(shareAtOrAbove(result.ranges, result.shares, edge), -(call(edge + 0.5) - call(edge - 0.5)), accuracy: 1e-5)
        }
    }

    func testUnevenStrikesReadSkewAtTheStrikeItself() throws {
        let vol = { (strike: Double) in 0.6 + 1e-6 * pow(strike - 1000, 2) }
        let quotes = [700.0, 900, 1000, 1300, 1500].map {
            OptionQuote(strike: $0, type: .call, bidIv: 0, askIv: 0, markIv: vol($0))
        }
        let result = try impliedDistribution(
            Chain(forward: 1000, spot: 1000, years: 0.25, quotes: quotes, readAt: 1),
            keep: [700, 1500])
        // Codex's case: 44.0382% above $1,000.
        XCTAssertEqual(shareAtOrAbove(result.ranges, result.shares, 1000), 0.440382, accuracy: 0.000005)
    }

    func testMarkUsedWhenOneSideMissing() throws {
        let quotes = flat([900, 1000, 1100, 1200], 0.6).enumerated().map { index, quote in
            index == 3 ? OptionQuote(strike: quote.strike, type: .call, bidIv: 0, askIv: quote.askIv, markIv: quote.markIv) : quote
        }
        let result = try impliedDistribution(Chain(forward: 1000, spot: 1000, years: 0.1, quotes: quotes, readAt: 1))
        XCTAssertEqual(result.strikes, 4)
        XCTAssertEqual(result.quoted, 3)
    }

    func testMarkHeldInsideBidAndAsk() throws {
        func shares(_ quotes: [OptionQuote]) throws -> [Double] {
            try impliedDistribution(Chain(forward: 1000, spot: 1000, years: 0.1, quotes: quotes, readAt: 1)).shares
        }
        let base = flat([900, 1000, 1100, 1200], 0.6)
        // A wide quote around the mark changes nothing; a bid above the mark lifts the vol to the bid.
        let wide = base.map { OptionQuote(strike: $0.strike, type: .call, bidIv: 0.3, askIv: 0.9, markIv: $0.markIv) }
        XCTAssertEqual(try shares(wide), try shares(base))
        let lifted = base.map { OptionQuote(strike: $0.strike, type: .call, bidIv: 0.7, askIv: 0.9, markIv: $0.markIv) }
        let atSeven = flat([900, 1000, 1100, 1200], 0.7).map {
            OptionQuote(strike: $0.strike, type: .call, bidIv: $0.bidIv, askIv: $0.askIv, markIv: 0.7)
        }
        XCTAssertEqual(try shares(lifted), try shares(atSeven))
    }

    func testStrayQuoteIsContained() throws {
        let strikes = (0..<31).map { 600.0 + Double($0) * 100 }
        let quotes = flat(strikes, 0.7).map { quote in
            quote.strike == 1500
                ? OptionQuote(strike: quote.strike, type: .call, bidIv: 0.8, askIv: 0.9, markIv: quote.markIv)
                : quote
        }
        let result = try impliedDistribution(Chain(forward: 1500, spot: 1500, years: 0.5, quotes: quotes, readAt: 1))
        XCTAssertGreaterThan(result.repaired, 0)
        XCTAssertLessThan(result.repaired, 6)
        XCTAssertTrue(result.shares.allSatisfy { $0 >= 0 })
        XCTAssertEqual(result.shares.reduce(0, +), 1, accuracy: 1e-12)
    }

    func testRefusesSettledExpiryAndTooFewStrikes() {
        XCTAssertThrowsError(try impliedDistribution(
            Chain(forward: 1000, spot: 1000, years: 0, quotes: flat([900, 1000, 1100], 0.6), readAt: 1)))
        XCTAssertThrowsError(try impliedDistribution(
            Chain(forward: 1000, spot: 1000, years: 0.1, quotes: flat([900, 1000], 0.6), readAt: 1)))
    }

    // MARK: - Live Derive fixture (ETH, 25 Dec 2026, read 2026-12-04)

    func testFixtureParsesForwardSpotAndTime() throws {
        let tickers = try fixtureTickers()
        let chain = try parseChain(tickers, expiryAt: Date.UTC(2026, 11, 25, 8) / 1000)
        XCTAssertGreaterThan(chain.forward, 1500)
        XCTAssertLessThan(chain.forward, 1600)
        XCTAssertEqual(chain.spot, 1550.6, accuracy: 0.5)
        XCTAssertGreaterThan(chain.years, 20 / 365)
        XCTAssertLessThan(chain.years, 21 / 365)
        XCTAssertEqual(chain.quotes.count, 104)
    }

    func testFixtureGivesProperDistributionNearForward() throws {
        let tickers = try fixtureTickers()
        let chain = try parseChain(tickers, expiryAt: Date.UTC(2026, 11, 25, 8) / 1000)
        let result = try impliedDistribution(chain)
        XCTAssertTrue(result.shares.allSatisfy { $0 >= 0 })
        XCTAssertEqual(result.shares.reduce(0, +), 1, accuracy: 1e-12)
        XCTAssertEqual(result.strikes, 52)
        XCTAssertGreaterThan(result.quoted, 20)
        XCTAssertLessThan(result.quoted, 52)
        // A little under half the chance sits above the forward: the
        // median of a skewed price is below its mean.
        let above = shareAtOrAbove(result.ranges, result.shares, 1600)
        XCTAssertGreaterThan(above, 0.3)
        XCTAssertLessThan(above, 0.5)
    }

    func testFixtureBandNarrowsAndWidensOnSameRanges() throws {
        let tickers = try fixtureTickers()
        let chain = try parseChain(tickers, expiryAt: Date.UTC(2026, 11, 25, 8) / 1000)
        let result = try impliedDistribution(chain)
        XCTAssertGreaterThan(result.slack.below, 0)
        XCTAssertGreaterThan(result.slack.above, 0)
        let edges = rangeEdges(result.ranges)
        let narrow = try impliedDistribution(chain, keep: edges, shift: -result.slack.below)
        let wide = try impliedDistribution(chain, keep: edges, shift: result.slack.above)
        for side in [narrow, wide] {
            XCTAssertEqual(rangeEdges(side.ranges), edges)
            XCTAssertEqual(side.shares.reduce(0, +), 1, accuracy: 1e-12)
        }
        func tails(_ shares: [Double]) -> Double { shares[0] + shares[shares.count - 1] }
        XCTAssertLessThan(tails(narrow.shares), tails(result.shares))
        XCTAssertGreaterThan(tails(wide.shares), tails(result.shares))
    }

    func testFixtureReshapeKeepsADistribution() throws {
        let tickers = try fixtureTickers()
        let chain = try parseChain(tickers, expiryAt: Date.UTC(2026, 11, 25, 8) / 1000)
        let result = try impliedDistribution(chain)
        let fit = try XCTUnwrap(fitShares(result.ranges, result.shares))
        let before = priceCurve(fit)
        let after = priceCurve(reshape(fit, times: 1.1, spread: 1.5))
        XCTAssertEqual(after.quantile(0.5), before.quantile(0.5) * 1.1, accuracy: 1e-6 * before.quantile(0.5))
        XCTAssertGreaterThan(after.quantile(0.9) / after.quantile(0.1), before.quantile(0.9) / before.quantile(0.1))
        let prices = (0..<200).map { 200.0 + Double($0) * 25 }
        for (index, price) in prices.enumerated() where index > 0 {
            XCTAssertGreaterThanOrEqual(after.cdf(price), after.cdf(prices[index - 1]))
        }
        XCTAssertLessThan(after.cdf(1), 0.001)
        XCTAssertGreaterThan(after.cdf(1e6), 0.999)
    }

    func testFixtureMovedShapeIsOneDistribution() throws {
        let tickers = try fixtureTickers()
        let chain = try parseChain(tickers, expiryAt: Date.UTC(2026, 11, 25, 8) / 1000)
        let result = try impliedDistribution(chain)
        let fit = try XCTUnwrap(fitShares(result.ranges, result.shares))
        let market = priceCurve(fit)
        let prices = [600.0, 1000, 1300, 1550, 1600, 1900, 2400]
        for price in prices {
            XCTAssertEqual(
                movedShareAtOrAbove(result.ranges, result.shares, market, market, price),
                smoothShareAtOrAbove(result.ranges, result.shares, market.cdf, price),
                accuracy: 1e-6)
        }
        // A shape narrowed hard once gave more chance above $1,300 than above $1,000.
        let narrow = priceCurve(reshape(fit, times: 1, spread: exp(-2)))
        let answers = prices.map { movedShareAtOrAbove(result.ranges, result.shares, market, narrow, $0) }
        for (index, answer) in answers.enumerated() {
            XCTAssertGreaterThanOrEqual(answer, 0)
            XCTAssertLessThanOrEqual(answer, 1)
            if index > 0 { XCTAssertLessThanOrEqual(answer, answers[index - 1]) }
        }
    }

    func testFixtureLeanHoldsMedianAndFarTail() throws {
        let tickers = try fixtureTickers()
        let chain = try parseChain(tickers, expiryAt: Date.UTC(2026, 11, 25, 8) / 1000)
        let result = try impliedDistribution(chain)
        let fit = try XCTUnwrap(fitShares(result.ranges, result.shares))
        let before = priceCurve(fit)
        let after = priceCurve(try XCTUnwrap(lean(fit, side: "right", times: 1.2)))
        XCTAssertEqual(after.quantile(0.9), before.quantile(0.9) * 1.2, accuracy: 1e-6 * before.quantile(0.9))
        XCTAssertEqual(after.quantile(0.5), before.quantile(0.5), accuracy: 1e-6 * before.quantile(0.5))
        XCTAssertEqual(after.quantile(0.1), before.quantile(0.1), accuracy: 1e-6 * before.quantile(0.1))
        let left = priceCurve(try XCTUnwrap(lean(fit, side: "left", times: 0.8)))
        XCTAssertEqual(left.quantile(0.1), before.quantile(0.1) * 0.8, accuracy: 1e-6 * before.quantile(0.1))
        XCTAssertEqual(left.quantile(0.9), before.quantile(0.9), accuracy: 1e-6 * before.quantile(0.9))
        XCTAssertNil(lean(fit, side: "left", times: 50))
    }

    func testFixtureTiltHoldsFarSide() throws {
        let tickers = try fixtureTickers()
        let chain = try parseChain(tickers, expiryAt: Date.UTC(2026, 11, 25, 8) / 1000)
        let result = try impliedDistribution(chain)
        let fit = try XCTUnwrap(fitShares(result.ranges, result.shares))
        let before = priceCurve(fit)
        let after = priceCurve(try XCTUnwrap(tilt(fit, side: "left", times: 0.97)))
        XCTAssertEqual(after.quantile(0.5), before.quantile(0.5) * 0.97, accuracy: 1e-6 * before.quantile(0.5))
        XCTAssertEqual(after.quantile(0.9), before.quantile(0.9), accuracy: 1e-6 * before.quantile(0.9))
        XCTAssertEqual(after.quantile(0.1), before.quantile(0.1) * 0.97 * 0.97, accuracy: 1e-6 * before.quantile(0.1))
        XCTAssertEqual(priceCurve(try XCTUnwrap(tilt(fit, side: "right", times: 1.03))).quantile(0.1),
                       before.quantile(0.1), accuracy: 1e-6 * before.quantile(0.1))
        let pressed = priceCurve(try XCTUnwrap(tilt(fit, side: "left", times: 1.05)))
        XCTAssertEqual(pressed.quantile(0.9), before.quantile(0.9), accuracy: 1e-6 * before.quantile(0.9))
        XCTAssertLessThan(pressed.quantile(0.5), before.quantile(0.5) * 1.05)
        XCTAssertNil(tilt(fit, side: "left", times: 3))
    }

    func testFixturePeakHoldsMedianAndTails() throws {
        let tickers = try fixtureTickers()
        let chain = try parseChain(tickers, expiryAt: Date.UTC(2026, 11, 25, 8) / 1000)
        let result = try impliedDistribution(chain)
        let fit = try XCTUnwrap(fitShares(result.ranges, result.shares))
        let before = priceCurve(fit)
        let after = priceCurve(peak(fit, times: 1.5))
        for p in [0.1, 0.5, 0.9] {
            XCTAssertEqual(after.quantile(p), before.quantile(p), accuracy: 1e-6 * before.quantile(p))
        }
        func width(_ curve: PriceCurve) -> Double {
            log(curve.quantile(0.501) / curve.quantile(0.499))
        }
        XCTAssertEqual(width(before) / width(after), 1.5, accuracy: 0.001)
        let flattened = priceCurve(peak(fit, times: 1e-6))
        XCTAssertGreaterThan(width(flattened), width(before))
        XCTAssertEqual(flattened.quantile(0.9), before.quantile(0.9), accuracy: 1e-6 * before.quantile(0.9))
    }

    func testFixtureMiddlePriceIsEvenChance() throws {
        let tickers = try fixtureTickers()
        let chain = try parseChain(tickers, expiryAt: Date.UTC(2026, 11, 25, 8) / 1000)
        let result = try impliedDistribution(chain)
        let curve = try XCTUnwrap(curveFromShares(result.ranges, result.shares))
        let edges = rangeEdges(result.ranges)
        let middle = middlePrice(result.ranges, result.shares, curve, edges[0], edges[edges.count - 1])
        XCTAssertEqual(smoothShareAtOrAbove(result.ranges, result.shares, curve.cdf, middle), 0.5, accuracy: 1e-6)
    }

    func testFixtureCurveStaysCloseToBars() throws {
        let tickers = try fixtureTickers()
        let chain = try parseChain(tickers, expiryAt: Date.UTC(2026, 11, 25, 8) / 1000)
        let result = try impliedDistribution(chain)
        let curve = try XCTUnwrap(curveFromShares(result.ranges, result.shares))
        for edge in rangeEdges(result.ranges) {
            XCTAssertLessThan(abs(curve.cdf(edge) - (1 - shareAtOrAbove(result.ranges, result.shares, edge))), curveTolerance)
        }
        // Prices cannot go below zero, and the curve agrees.
        XCTAssertEqual(curve.cdf(0), 0)
        XCTAssertGreaterThan(curve.quantile(0.001), 0)
    }

    // MARK: - Metalog

    func testMetalogQuantileCdfRoundTrip() throws {
        let fit = try coefficientsFromMoments(mean: 0, sigma: 1)
        XCTAssertEqual(try metalogQuantile(fit, 0.5), 0, accuracy: 1e-9)
        XCTAssertEqual(try metalogCDF(fit, 0), 0.5, accuracy: 1e-9)
        for p in [0.01, 0.1, 0.25, 0.5, 0.75, 0.9, 0.99] {
            let value = try metalogQuantile(fit, p)
            XCTAssertEqual(try metalogCDF(fit, value), p, accuracy: 1e-9)
        }
        XCTAssertEqual(try metalogQuantile(fit, 0), -.infinity)
        XCTAssertEqual(try metalogQuantile(fit, 1), .infinity)
    }

    func testMetalogDensityBucketsPreserveArea() throws {
        let fit = try coefficientsFromMoments(mean: 0, sigma: 1)
        let buckets = try densityBuckets(fit)
        XCTAssertEqual(buckets.visibleMass, 0.99, accuracy: 1e-6)
        XCTAssertEqual(buckets.buckets.reduce(0) { $0 + $1.mass }, buckets.visibleMass, accuracy: 1e-9)
        XCTAssertGreaterThan(buckets.peak, 0)
    }

    func testMetalogValidatorRejectsInvalidCurve() {
        // A negative second coefficient cannot be a valid (increasing) curve.
        XCTAssertThrowsError(try validateCoefficients([0, -1]))
        XCTAssertThrowsError(try validateCoefficients([0]))
        XCTAssertThrowsError(try validateCoefficients([0, 1, 2, 3, 4, 5, 6]))
    }

    func testFitMetalogRecoversTwoTermCurve() throws {
        let fit = try coefficientsFromMoments(mean: 2, sigma: 0.5)
        let points = [0.05, 0.25, 0.5, 0.75, 0.95].map { p in
            (p: p, value: try! metalogQuantile(fit, p), weight: nil as Double?)
        }
        let recovered = try XCTUnwrap(fitMetalog(points))
        for p in [0.1, 0.5, 0.9] {
            XCTAssertEqual(try metalogQuantile(recovered, p), try metalogQuantile(fit, p), accuracy: 1e-6)
        }
    }

    // MARK: - Ranges

    func testByOrderlinessPrefersBetterQuotedLessRepairedTighter() {
        func book(quoted: Int, repaired: Int, gap: Double) -> Implied {
            Implied(ranges: [], shares: [], strikes: 10, quoted: quoted, repaired: repaired,
                    slack: (below: gap, above: gap))
        }
        XCTAssertLessThan(byOrderliness(book(quoted: 9, repaired: 0, gap: 0.05), book(quoted: 9, repaired: 3, gap: 0.01)), 0)
        XCTAssertGreaterThan(byOrderliness(book(quoted: 4, repaired: 0, gap: 0.01), book(quoted: 8, repaired: 0, gap: 0.05)), 0)
        XCTAssertLessThan(byOrderliness(book(quoted: 8, repaired: 0, gap: 0.01), book(quoted: 8, repaired: 0, gap: 0.05)), 0)
    }

    func testRaggedBookCurveWithinLooseLimit() throws {
        let ranges = rangesFromBoundaries([80, 90, 95, 100, 105, 110, 120])
        // A spike beside a dip: no smooth curve is close, but one is near enough to draw on.
        let ragged = [0.06, 0.1, 0.12, 0.3, 0.08, 0.18, 0.1, 0.06]
        let fit = try XCTUnwrap(fitShares(ranges, ragged))
        XCTAssertLessThanOrEqual(curveGap(ranges, ragged, fit), loosestCurve)
        // Whatever the bars, a curve is offered only when it is within the loose limit of them.
        for shares in [[0.49, 0.005, 0, 0, 0, 0, 0.005, 0.5], [0.3, 0, 0.2, 0, 0, 0.2, 0, 0.3],
                       [0, 0.5, 0, 0, 0, 0, 0.5, 0], [0.02, 0.02, 0.9, 0.02, 0.01, 0.01, 0.01, 0.01]] {
            if let offered = fitShares(ranges, shares) {
                XCTAssertLessThanOrEqual(curveGap(ranges, shares, offered), loosestCurve)
            }
        }
    }

    func testFormatPrice() throws {
        XCTAssertEqual(try formatPrice(1550.6), "$1,551")
        XCTAssertEqual(try formatPrice(100.5), "$100.5")
        XCTAssertEqual(try formatPrice(0.0034567), "$0.003457")
        XCTAssertEqual(try formatPrice(42), "$42")
    }

    func testFormatChanceEndsAreHonest() {
        XCTAssertEqual(formatChance(0.001), "under 1%")
        XCTAssertEqual(formatChance(0.999), "over 99%")
        XCTAssertEqual(formatChance(0.44), "44%")
    }

    // MARK: - Derive wire

    func testParseExpiriesKeepsActiveUnsettledInOrder() {
        func item(_ name: String, _ expiry: Double, _ active: Bool = true) -> Instrument {
            let json = """
            {"instrument_name": "\(name)", "is_active": \(active), "option_details": {"expiry": \(Int(expiry))}}
            """.data(using: .utf8)!
            return try! JSONDecoder().decode(Instrument.self, from: json)
        }
        XCTAssertEqual(
            parseExpiries([
                item("ETH-20261225-1000-C", 300), item("ETH-20261211-1000-C", 200),
                item("ETH-20261211-1100-P", 200), item("ETH-20261205-1000-C", 100),
                item("ETH-20271231-1000-C", 400, false),
            ], nowMs: 150_000),
            [Expiry(date: "20261211", at: 200), Expiry(date: "20261225", at: 300)])
    }

    func testParseChainReadsDecimalStrike() throws {
        let json = """
        {"PUMP-20261225-0_038-C": {"t": 1796403972748, "I": "0.0035", "b": "0.001", "a": "0.002", "M": "0.0015",
         "option_pricing": {"i": "0.9", "bi": "0.88", "ai": "0.92", "f": "0.0035"}}}
        """.data(using: .utf8)!
        let tickers = try JSONDecoder().decode(Tickers.self, from: json)
        let chain = try parseChain(tickers, expiryAt: Date.UTC(2026, 11, 25, 8) / 1000)
        XCTAssertEqual(chain.quotes.count, 1)
        XCTAssertEqual(chain.quotes[0].strike, 0.038, accuracy: 1e-12)
        XCTAssertEqual(chain.quotes[0].type, .call)
        XCTAssertEqual(chain.forward, 0.0035, accuracy: 1e-12)
    }
}

private extension Date {
    /// Like JavaScript's Date.UTC: months are 0-based.
    static func UTC(_ year: Int, _ month: Int, _ day: Int, _ hour: Int) -> Double {
        var components = DateComponents()
        components.year = year
        components.month = month + 1
        components.day = day
        components.hour = hour
        components.timeZone = TimeZone(secondsFromGMT: 0)
        return Calendar(identifier: .gregorian).date(from: components)!.timeIntervalSince1970
    }
}
