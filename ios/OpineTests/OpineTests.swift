import XCTest
@testable import Opine

/// Unit tests for the ported domain math and Derive wire parsing.
/// Ported from `test/implied.test.ts`, minus the held-position suite:
/// positions are not built in iOS yet, so `change`, `holding` and
/// `sharesFromHeld` are not ported either.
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

    func testImpliedDistributionPrefersOutOfTheMoneyMark() throws {
        // At 900 with the forward at 1000, the put is out of the money.
        // Its mark vol (0.30) must be the one read, not the call's (0.70)
        // — and the answer must not depend on which ticker arrived first.
        // Before the fix, `volOf` took whichever mark it saw first, so
        // the same book read differently from run to run.
        func quote(strike: Double, type: OptionType, bidIv: Double, askIv: Double, markIv: Double) -> OptionQuote {
            OptionQuote(strike: strike, type: type, bidIv: bidIv, askIv: askIv, markIv: markIv,
                        name: "X-1-\(Int(strike))-\(type.rawValue)")
        }
        let put900 = quote(strike: 900, type: .put, bidIv: 0.29, askIv: 0.31, markIv: 0.30)
        let call900 = quote(strike: 900, type: .call, bidIv: 0.20, askIv: 0.90, markIv: 0.70)
        let others = [800, 1000, 1100, 1200].flatMap { strike in
            [OptionType.call, OptionType.put].map { type in
                quote(strike: Double(strike), type: type, bidIv: 0.59, askIv: 0.61, markIv: 0.60)
            }
        }
        func shares(_ order: [OptionQuote]) throws -> [Double] {
            try impliedDistribution(Chain(forward: 1000, spot: 1000, years: 0.25, quotes: order, readAt: 1)).shares
        }
        let both = [put900, call900] + others
        let putOnly = [put900] + others
        XCTAssertEqual(try shares(both), try shares(putOnly))
        XCTAssertEqual(try shares(both), try shares(both.reversed()))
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

    func testChanceWithinReadsMarketAndMine() throws {
        // The ETH fixture's bearish reshape, as the harness reads it:
        // the trade profits below $1,454, which the market gives 24%
        // and the user's curve 96%.
        let tickers = try fixtureTickers()
        let chain = try parseChain(tickers, expiryAt: Date.UTC(2026, 11, 25, 8) / 1000)
        let implied = try impliedDistribution(chain)
        let fit = try XCTUnwrap(fitShares(implied.ranges, implied.shares))
        let market = priceCurve(fit)
        let mine = priceCurve(reshape(fit, times: 0.85, spread: 0.25))
        let knots = targetAtStrikes(implied.ranges, market, mine)
        let prepared = prepare(knots: knots, book: chain.quotes, specs: orderSpecs,
                               spot: chain.spot, amount: 100 / 1.02, mode: .take)
        guard let ready = prepared.prepared else {
            XCTFail("refused: \(prepared.refusal?.rawValue ?? "?")")
            return
        }
        let mineAbove: (Double?, Double) -> Double = { price, open in
            guard let price else { return open }
            return movedShareAtOrAbove(implied.ranges, implied.shares, market, mine, price)
        }
        let chance = chanceWithin(ready.regions, implied.ranges, implied.shares, market, mineAbove)
        XCTAssertEqual(chance.market, "24%")
        XCTAssertEqual(chance.mine, "96%")
    }

    func testPlotOfFramePinsAxis() throws {
        let tickers = try fixtureTickers()
        let chain = try parseChain(tickers, expiryAt: Date.UTC(2026, 11, 25, 8) / 1000)
        let implied = try impliedDistribution(chain)
        let first = plotOf(implied.ranges, implied.shares)
        let edges = rangeEdges(implied.ranges)
        let narrow = try impliedDistribution(chain, keep: edges, shift: -implied.slack.below)
        // The narrow book on the same strikes, read through the first
        // frame, keeps the first axis exactly.
        let framed = plotOf(narrow.ranges, narrow.shares, frame: (low: first.low, high: first.high))
        XCTAssertEqual(framed.low, first.low)
        XCTAssertEqual(framed.high, first.high)
        XCTAssertFalse(framed.bars.isEmpty)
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

    // MARK: - Prepared orders

    private var orderSpecs: Specs {
        Specs(tick: 0.1, step: 0.01, minimum: 0.1, baseFee: 0.5,
              takerRate: 0.0003, makerRate: 0.0001, feeCap: 0.125)
    }

    /// A flat 60% vol book around 1000 with a 2% spread, deep enough never to be thin.
    private func orderBook() -> [BookOption] {
        let strikes = [700.0, 800, 900, 1000, 1100, 1200, 1300]
        return strikes.flatMap { strike in
            [OptionType.call, OptionType.put].map { type in
                let mark = orderBlackPrice(type: type, strike: strike)
                return OptionQuote(
                    strike: strike, type: type, bidIv: 0.59, askIv: 0.61, markIv: 0.6,
                    name: "X-1-\(Int(strike))-\(type.rawValue)",
                    bid: mark * 0.99, ask: mark * 1.01, bidSize: 1000, askSize: 1000, mark: mark)
            }
        }
    }

    private func orderBlackPrice(type: OptionType, strike: Double) -> Double {
        let root = 0.6 * sqrt(0.25)
        let d1 = (log(1000 / strike) + root * root / 2) / root
        let call = 1000 * normalCdf(d1) - strike * normalCdf(d1 - root)
        return type == .call ? call : call - 1000 + strike
    }

    private var orderStrikes: [Double] { [700, 800, 900, 1000, 1100, 1200, 1300] }

    /// A bump in the middle: the user says more in the middle than at the ends.
    private var bumpKnots: [Knot] {
        orderStrikes.enumerated().map { index, strike in
            Knot(strike: strike, value: 3 - abs(Double(index) - 3))
        }
    }

    /// Rising to the right: the user says more the higher the price.
    private var upKnots: [Knot] {
        orderStrikes.enumerated().map { index, strike in
            Knot(strike: strike, value: Double(index * index) / 10)
        }
    }

    func testDecomposeRebuildsPayoffFromSlopeChanges() {
        let knots = [
            Knot(strike: 900, value: 2), Knot(strike: 1000, value: 0),
            Knot(strike: 1100, value: 1), Knot(strike: 1200, value: 4),
        ]
        let legs = decompose(knots, closed: true)
        func payoff(_ at: Double) -> Double {
            legs.reduce(0) { sum, leg in
                sum + leg.units * intrinsic(leg.type, leg.strike, at)
            }
        }
        for knot in knots {
            XCTAssertEqual(payoff(knot.strike), knot.value, accuracy: 1e-9)
        }
        XCTAssertEqual(payoff(5000), 4, accuracy: 1e-9)
        XCTAssertEqual(payoff(0), 2, accuracy: 1e-9)
    }

    func testTakeWorstCaseIsCostWithinAmount() throws {
        let taken = prepare(knots: bumpKnots, book: orderBook(), specs: orderSpecs,
                            spot: 1000, amount: 500, mode: .take)
        guard let taken = taken.prepared else {
            XCTFail("refused: \(taken.refusal?.rawValue ?? "?")")
            return
        }
        XCTAssertLessThanOrEqual(taken.cost, 500)
        XCTAssertGreaterThan(taken.cost, 470)
        XCTAssertEqual(taken.cost, taken.premium + taken.fees, accuracy: 1e-9)
        XCTAssertEqual(taken.maxLoss, taken.cost, accuracy: 1e-6)
        XCTAssertTrue(taken.legs.contains { $0.side == .sell })
        XCTAssertTrue(taken.legs.allSatisfy { leg in
            leg.amount >= orderSpecs.minimum
                && leg.price == (leg.side == .buy ? leg.option.ask : leg.option.bid)
        })
        // Flat past the last strikes: nothing is left short however far the price runs.
        XCTAssertEqual(taken.pnl(1e7), taken.pnl(1300), accuracy: 1e-6)
        XCTAssertTrue(taken.maxProfit.isFinite)
        XCTAssertEqual(taken.regions.count, 1)
        XCTAssertEqual(taken.pnl(taken.regions[0].from!), 0, accuracy: 1e-6)
        XCTAssertEqual(taken.pnl(1000), taken.maxProfit, accuracy: 1e-6)
    }

    func testRestOnlyBuysAndRefusesViewThatNeedsSelling() {
        let limit: (BookOption) -> Double = { option in floor(option.mark * 1.005 * 10) / 10 }
        let rested = prepare(knots: upKnots, book: orderBook(), specs: orderSpecs,
                             spot: 1000, amount: 500, mode: .rest, limit: limit)
        guard let rested = rested.prepared else {
            XCTFail("refused: \(rested.refusal?.rawValue ?? "?")")
            return
        }
        XCTAssertTrue(rested.legs.allSatisfy { leg in
            leg.side == .buy && leg.price == limit(leg.option)
        })
        XCTAssertEqual(rested.maxLoss, rested.cost, accuracy: 1e-6)
        XCTAssertTrue(rested.maxProfit.isInfinite)
        XCTAssertEqual(
            prepare(knots: bumpKnots, book: orderBook(), specs: orderSpecs,
                    spot: 1000, amount: 500, mode: .rest, limit: limit).refusal,
            .needsSelling)
    }

    func testRefusesAmountFeesWouldSwallowAndShapesThatAgree() {
        XCTAssertEqual(
            prepare(knots: bumpKnots, book: orderBook(), specs: orderSpecs,
                    spot: 1000, amount: 1, mode: .take).refusal, .small)
        XCTAssertEqual(
            prepare(knots: orderStrikes.map { Knot(strike: $0, value: 0) }, book: orderBook(),
                    specs: orderSpecs, spot: 1000, amount: 500, mode: .take).refusal, .agrees)
    }

    func testVolAtPriceFindsVol() {
        guard let option = orderBook().first(where: { $0.strike == 1000 && $0.type == .call }) else {
            XCTFail("book has no 1000 call")
            return
        }
        XCTAssertEqual(volAtPrice(option, option.mark, 1000, 0.25), 0.6, accuracy: 1e-6)
        let unpriced = OptionQuote(strike: 1000, type: .call, bidIv: 0, askIv: 0, markIv: 0.6,
                                   name: option.name, bid: 0, ask: 0, bidSize: 0, askSize: 0,
                                   mark: option.mark)
        XCTAssertEqual(volAtPrice(unpriced, 140, 1000, 0.25), 0.7055, accuracy: 1e-3)
        XCTAssertEqual(volAtPrice(option, 0, 1000, 0.25), 0)
    }

    func testCostNowRepricesAndNoticesEmptiedBook() {
        let taken = prepare(knots: bumpKnots, book: orderBook(), specs: orderSpecs,
                            spot: 1000, amount: 500, mode: .take)
        guard let taken = taken.prepared else {
            XCTFail("refused: \(taken.refusal?.rawValue ?? "?")")
            return
        }
        XCTAssertEqual(costNow(taken.legs, orderBook(), orderSpecs, 1000)!, taken.cost, accuracy: 1e-9)
        let dearer = orderBook().map { option in
            OptionQuote(strike: option.strike, type: option.type, bidIv: option.bidIv,
                        askIv: option.askIv, markIv: option.markIv, name: option.name,
                        bid: option.bid * 0.95, ask: option.ask * 1.05,
                        bidSize: option.bidSize, askSize: option.askSize, mark: option.mark)
        }
        XCTAssertGreaterThan(costNow(taken.legs, dearer, orderSpecs, 1000)!,
                            taken.cost * (1 + slippage))
        let noAsks = orderBook().map { option in
            OptionQuote(strike: option.strike, type: option.type, bidIv: option.bidIv,
                        askIv: option.askIv, markIv: option.markIv, name: option.name,
                        bid: option.bid, ask: 0,
                        bidSize: option.bidSize, askSize: option.askSize, mark: option.mark)
        }
        XCTAssertNil(costNow(taken.legs, noAsks, orderSpecs, 1000))
        let noSize = orderBook().map { option in
            OptionQuote(strike: option.strike, type: option.type, bidIv: option.bidIv,
                        askIv: option.askIv, markIv: option.markIv, name: option.name,
                        bid: option.bid, ask: option.ask,
                        bidSize: 0.01, askSize: 0.01, mark: option.mark)
        }
        XCTAssertNil(costNow(taken.legs, noSize, orderSpecs, 1000))
    }

    func testHoldsWorstCaseOfRoundedOrdersToAmount() {
        let quotes: [Double: (bid: Double, ask: Double)] = [
            1000: (98, 100), 1100: (63, 65), 1200: (38.5, 40.5),
        ]
        let tight = quotes.map { strike, prices in
            OptionQuote(strike: strike, type: .call, bidIv: 0, askIv: 0, markIv: 0,
                        name: "C\(Int(strike))", bid: prices.bid, ask: prices.ask,
                        bidSize: 1e6, askSize: 1e6, mark: (prices.bid + prices.ask) / 2)
        }
        let taken = prepare(
            knots: [Knot(strike: 1000, value: 0), Knot(strike: 1100, value: 1), Knot(strike: 1200, value: 0)],
            book: tight, specs: orderSpecs, spot: 1000, amount: 100, mode: .take)
        guard let taken = taken.prepared else {
            XCTFail("refused: \(taken.refusal?.rawValue ?? "?")")
            return
        }
        XCTAssertLessThanOrEqual(taken.maxLoss, 100)
        let worst = [0.0, 1000, 1100, 1200, 9999].map(taken.pnl).min()!
        XCTAssertEqual(worst, -taken.maxLoss, accuracy: 1e-9)
    }

    func testPricesEveryOrderOnSideItEndsUpOn() {
        let quotes: [Double: (bid: Double, ask: Double)] = [
            200: (18, 22), 220: (11, 15), 240: (6, 10), 260: (3, 7),
        ]
        let nvda = quotes.map { strike, prices in
            OptionQuote(strike: strike, type: .call, bidIv: 0, askIv: 0, markIv: 0,
                        name: "C\(Int(strike))", bid: prices.bid, ask: prices.ask,
                        bidSize: 1e6, askSize: 1e6, mark: (prices.bid + prices.ask) / 2)
        }
        let specs = Specs(tick: 0.01, step: 1, minimum: 1, baseFee: 0.5,
                          takerRate: 0.0003, makerRate: 0.0001, feeCap: 0.125)
        let taken = prepare(
            knots: [Knot(strike: 200, value: 0), Knot(strike: 220, value: 5),
                    Knot(strike: 240, value: 0.01), Knot(strike: 260, value: 0.011)],
            book: nvda, specs: specs, spot: 200, amount: 40, mode: .take)
        if let taken = taken.prepared {
            XCTAssertTrue(taken.legs.allSatisfy { leg in
                leg.price == (leg.side == .buy ? leg.option.ask : leg.option.bid)
            })
            XCTAssertLessThanOrEqual(taken.maxLoss, 40)
        }
    }

    func testUsesOneSidedQuotesOnSideEachOrderNeeds() {
        let oneSided = [
            OptionQuote(strike: 1000, type: .call, bidIv: 0, askIv: 0, markIv: 0,
                        name: "C1000", bid: 0, ask: 100, bidSize: 0, askSize: 1e6, mark: 99),
            OptionQuote(strike: 1100, type: .call, bidIv: 0, askIv: 0, markIv: 0,
                        name: "C1100", bid: 60, ask: 0, bidSize: 1e6, askSize: 0, mark: 61),
        ]
        let taken = prepare(
            knots: [Knot(strike: 1000, value: 0), Knot(strike: 1100, value: 1)],
            book: oneSided, specs: orderSpecs, spot: 1000, amount: 100, mode: .take)
        guard let taken = taken.prepared else {
            XCTFail("refused: \(taken.refusal?.rawValue ?? "?")")
            return
        }
        XCTAssertEqual(taken.legs.map(\.side), [.buy, .sell])
    }

    func testRefusesOrdersThatLoseWhereverPriceEnds() {
        let wide = orderBook().map { option in
            OptionQuote(strike: option.strike, type: option.type, bidIv: option.bidIv,
                        askIv: option.askIv, markIv: option.markIv, name: option.name,
                        bid: option.mark * 0.2, ask: option.mark * 3,
                        bidSize: option.bidSize, askSize: option.askSize, mark: option.mark)
        }
        XCTAssertEqual(
            prepare(knots: [Knot(strike: 1000, value: 0), Knot(strike: 1100, value: 1)],
                    book: wide, specs: orderSpecs, spot: 1000, amount: 500, mode: .take).refusal,
            .unpriced)
    }

    func testPartOfAddsUpToWholeTrade() {
        let taken = prepare(knots: bumpKnots, book: orderBook(), specs: orderSpecs,
                            spot: 1000, amount: 500, mode: .take)
        guard let taken = taken.prepared else {
            XCTFail("refused: \(taken.refusal?.rawValue ?? "?")")
            return
        }
        for price in [0.0, 800, 1000, 1200, 5000] {
            let parts = taken.legs.reduce(0) { $0 + partOf($1)(price) }
            XCTAssertEqual(parts, taken.pnl(price), accuracy: 1e-9)
        }
        // One order's own bend: at its strike the option is worth
        // nothing, so the order has paid its price and its fee.
        let leg = taken.legs[0]
        let signed = (leg.side == .buy ? 1 : -1) * leg.amount
        XCTAssertEqual(partOf(leg)(leg.option.strike), -signed * leg.price - leg.fee, accuracy: 1e-9)
    }

    func testFindsBreakEvenFarPastLastStrike() {
        let deep = [
            OptionQuote(strike: 200, type: .call, bidIv: 0, askIv: 0, markIv: 0,
                        name: "C200", bid: 799, ask: 801, bidSize: 1e6, askSize: 1e6, mark: 800),
            OptionQuote(strike: 300, type: .call, bidIv: 0, askIv: 0, markIv: 0,
                        name: "C300", bid: 699, ask: 701, bidSize: 1e6, askSize: 1e6, mark: 700),
        ]
        let rested = prepare(
            knots: [Knot(strike: 200, value: 0), Knot(strike: 300, value: 1)],
            book: deep, specs: orderSpecs, spot: 1000, amount: 100, mode: .rest, limit: { _ in 800 })
        guard let rested = rested.prepared else {
            XCTFail("refused: \(rested.refusal?.rawValue ?? "?")")
            return
        }
        XCTAssertEqual(rested.regions.count, 1)
        XCTAssertGreaterThan(rested.regions[0].from!, 1000)
        XCTAssertEqual(rested.pnl(rested.regions[0].from!), 0, accuracy: 1e-6)
    }

    // MARK: - A dragged curve stays a valid distribution

    func testDraggedCurveStaysValidDistribution() throws {
        let tickers = try fixtureTickers()
        let chain = try parseChain(tickers, expiryAt: Date.UTC(2026, 11, 25, 8) / 1000)
        let implied = try impliedDistribution(chain)
        guard let fit = fitShares(implied.ranges, implied.shares) else {
            XCTFail("fixture has no fitted curve")
            return
        }
        let market = priceCurve(fit)
        let moved = reshape(fit, times: 1.1, spread: 0.8)
        let leaned = lean(fit, side: "left", times: 1.2)!
        let tilted = tilt(fit, side: "right", times: 1.15)!
        let peaked = peak(fit, times: 1.3)
        for curve in [moved, leaned, tilted, peaked] {
            XCTAssertNoThrow(try validateCoefficients(curve))
            let user = priceCurve(curve)
            let own = implied.ranges.map { range in
                let aboveLower = range.lower.map { movedShareAtOrAbove(implied.ranges, implied.shares, market, user, $0) } ?? 1
                let aboveUpper = range.upper.map { movedShareAtOrAbove(implied.ranges, implied.shares, market, user, $0) } ?? 0
                return aboveLower - aboveUpper
            }
            XCTAssertEqual(own.reduce(0, +), 1, accuracy: 1e-9)
            XCTAssertTrue(own.allSatisfy { $0 >= -1e-12 })
        }
    }

    func testBandSharesSumToOne() throws {
        let tickers = try fixtureTickers()
        let chain = try parseChain(tickers, expiryAt: Date.UTC(2026, 11, 25, 8) / 1000)
        let implied = try impliedDistribution(chain)
        XCTAssertEqual(implied.shares.reduce(0, +), 1, accuracy: 1e-12)
        let edges = rangeEdges(implied.ranges)
        func side(_ shift: Double) throws -> [Double] {
            try impliedDistribution(chain, keep: edges, shift: shift).shares
        }
        if implied.slack.below + implied.slack.above > 0 {
            XCTAssertEqual(try side(-implied.slack.below).reduce(0, +), 1, accuracy: 1e-12)
            XCTAssertEqual(try side(implied.slack.above).reduce(0, +), 1, accuracy: 1e-12)
        }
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
