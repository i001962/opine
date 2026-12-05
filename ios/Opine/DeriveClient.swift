import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// Derive's wire format and public REST reads, ported from
/// `src/lib/derive-wire.ts` and `src/lib/derive.ts`.
///
/// Unlike the web app, native code has no CORS problem: Derive sends no
/// CORS allow-origin, so the browser cannot make these reads, but this app
/// calls `api.derive.xyz/v3` directly. No server proxy, no keys, no
/// environment variables.

public let deriveAPI = "https://api.derive.xyz/v3"
public let deriveWS = "wss://api.derive.xyz/v3/ws"

private let yearMs = 365.0 * 24 * 60 * 60 * 1000

/// `date` is Derive's YYYYMMDD expiry code; `at` is the settlement time in unix seconds.
public struct Expiry: Equatable, Hashable, Sendable {
    public let date: String
    public let at: Double
    public init(date: String, at: Double) { self.date = date; self.at = at }
}

/// What `readAsset` returns: an asset's option dates and its trading rules.
public struct AssetRead: Sendable {
    public let expiries: [Expiry]
    public let specs: Specs?
    public init(expiries: [Expiry], specs: Specs?) {
        self.expiries = expiries; self.specs = specs
    }
}

/// An asset's trading rules, read off one of its options: Derive sets
/// them per asset. Nil when any rule is missing, not a number, negative,
/// or when the price or amount step is not positive.
public func parseSpecs(_ instruments: [Instrument]) -> Specs? {
    guard let from = instruments.first(where: { $0.isActive }) ?? instruments.first else { return nil }
    let specs = Specs(
        tick: from.tickSize ?? .nan, step: from.amountStep ?? .nan,
        minimum: from.minimumAmount ?? .nan, baseFee: from.baseFee ?? .nan,
        takerRate: from.takerFeeRate ?? .nan, makerRate: from.makerFeeRate ?? .nan,
        feeCap: from.markPriceFeeRateCap ?? .nan)
    let values = [specs.tick, specs.step, specs.minimum, specs.baseFee,
                  specs.takerRate, specs.makerRate, specs.feeCap]
    guard values.allSatisfy({ $0.isFinite && $0 >= 0 })
        && specs.tick > 0 && specs.step > 0 else { return nil }
    return specs
}

/// A settlement date as the site writes it, in UTC.
public func fullDay(_ at: Double) -> String {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_GB")
    formatter.timeZone = TimeZone(secondsFromGMT: 0)
    formatter.dateFormat = "d MMM yyyy"
    return formatter.string(from: Date(timeIntervalSince1970: at))
}

public func clockUTC(_ ms: Double) -> String {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_GB")
    formatter.timeZone = TimeZone(secondsFromGMT: 0)
    formatter.dateFormat = "HH:mm:ss"
    return formatter.string(from: Date(timeIntervalSince1970: ms / 1000))
}

// MARK: - Wire types

/// Derive sends numbers as strings. These decoders accept either.
private struct FlexibleDouble: Decodable {
    let value: Double?
    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let number = try? container.decode(Double.self) {
            value = number
        } else if let text = try? container.decode(String.self) {
            value = Double(text)
        } else {
            value = nil
        }
    }
}

private struct FlexibleString: Decodable {
    let value: String?
    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let text = try? container.decode(String.self) {
            value = text
        } else if let number = try? container.decode(Double.self) {
            value = number.truncatingRemainder(dividingBy: 1) == 0
                ? String(Int(number)) : String(number)
        } else {
            value = nil
        }
    }
}

/// The ticker fields this app reads. `b` and `a` are the best bid and ask
/// prices, `B` and `A` their sizes, `M` the mark price.
public struct Ticker: Decodable, Sendable {
    public let t: Double?
    public let index: String?
    public let b: String?
    public let sizeB: String?
    public let a: String?
    public let sizeA: String?
    public let mark: String?
    public let optionPricing: OptionPricing?

    public struct OptionPricing: Decodable, Sendable {
        public let i: String?
        public let bi: String?
        public let ai: String?
        public let f: String?
        enum CodingKeys: String, CodingKey { case i, bi, ai, f }
        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            i = try c.decodeIfPresent(FlexibleString.self, forKey: .i)?.value
            bi = try c.decodeIfPresent(FlexibleString.self, forKey: .bi)?.value
            ai = try c.decodeIfPresent(FlexibleString.self, forKey: .ai)?.value
            f = try c.decodeIfPresent(FlexibleString.self, forKey: .f)?.value
        }
    }

    enum CodingKeys: String, CodingKey {
        case t, b, a, mark = "M", optionPricing = "option_pricing"
        case index = "I", sizeB = "B", sizeA = "A"
    }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        t = try c.decodeIfPresent(FlexibleDouble.self, forKey: .t)?.value
        index = try c.decodeIfPresent(FlexibleString.self, forKey: .index)?.value
        b = try c.decodeIfPresent(FlexibleString.self, forKey: .b)?.value
        sizeB = try c.decodeIfPresent(FlexibleString.self, forKey: .sizeB)?.value
        a = try c.decodeIfPresent(FlexibleString.self, forKey: .a)?.value
        sizeA = try c.decodeIfPresent(FlexibleString.self, forKey: .sizeA)?.value
        mark = try c.decodeIfPresent(FlexibleString.self, forKey: .mark)?.value
        optionPricing = try c.decodeIfPresent(OptionPricing.self, forKey: .optionPricing)
    }
}

public typealias Tickers = [String: Ticker]

public struct Instrument: Decodable, Sendable {
    public let instrumentName: String
    public let isActive: Bool
    public let optionExpiry: Double?
    public let tickSize: Double?
    public let amountStep: Double?
    public let minimumAmount: Double?
    public let baseFee: Double?
    public let takerFeeRate: Double?
    public let makerFeeRate: Double?
    public let markPriceFeeRateCap: Double?

    enum CodingKeys: String, CodingKey {
        case instrumentName = "instrument_name", isActive = "is_active"
        case optionDetails = "option_details"
        case tickSize = "tick_size", amountStep = "amount_step"
        case minimumAmount = "minimum_amount", baseFee = "base_fee"
        case takerFeeRate = "taker_fee_rate", makerFeeRate = "maker_fee_rate"
        case markPriceFeeRateCap = "mark_price_fee_rate_cap"
    }
    enum DetailsKeys: String, CodingKey { case expiry }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        instrumentName = try c.decode(String.self, forKey: .instrumentName)
        isActive = try c.decodeIfPresent(Bool.self, forKey: .isActive) ?? false
        if let details = try? c.nestedContainer(keyedBy: DetailsKeys.self, forKey: .optionDetails) {
            optionExpiry = try details.decodeIfPresent(FlexibleDouble.self, forKey: .expiry)?.value
        } else {
            optionExpiry = nil
        }
        tickSize = try c.decodeIfPresent(FlexibleDouble.self, forKey: .tickSize)?.value
        amountStep = try c.decodeIfPresent(FlexibleDouble.self, forKey: .amountStep)?.value
        minimumAmount = try c.decodeIfPresent(FlexibleDouble.self, forKey: .minimumAmount)?.value
        baseFee = try c.decodeIfPresent(FlexibleDouble.self, forKey: .baseFee)?.value
        takerFeeRate = try c.decodeIfPresent(FlexibleDouble.self, forKey: .takerFeeRate)?.value
        makerFeeRate = try c.decodeIfPresent(FlexibleDouble.self, forKey: .makerFeeRate)?.value
        markPriceFeeRateCap = try c.decodeIfPresent(FlexibleDouble.self, forKey: .markPriceFeeRateCap)?.value
    }
}

public func parseExpiries(_ instruments: [Instrument], nowMs: Double) -> [Expiry] {
    var found: [String: Double] = [:]
    for instrument in instruments {
        let parts = instrument.instrumentName.split(separator: "-")
        guard parts.count > 1 else { continue }
        let date = String(parts[1])
        guard let at = instrument.optionExpiry else { continue }
        let isDate = date.count == 8 && date.allSatisfy(\.isNumber)
        if instrument.isActive && isDate && at * 1000 > nowMs {
            found[date] = at
        }
    }
    return found.map { Expiry(date: $0.key, at: $0.value) }.sorted { $0.at < $1.at }
}

/// The socket channel that pushes one instrument's ticker about once a second.
public func tickerChannel(_ instrument: String) -> String {
    "ticker_slim.\(instrument).1000"
}

/// A missing or unparsable number becomes 0, which the domain treats as absent.
public func parseChain(_ tickers: Tickers, expiryAt: Double) throws -> Chain {
    func number(_ text: String?) -> Double {
        guard let text, let value = Double(text), value.isFinite else { return 0 }
        return value
    }
    var quotes: [OptionQuote] = []
    var forward = 0.0
    var spot = 0.0
    var readAt = 0.0
    for (name, ticker) in tickers {
        // ASSET-YYYYMMDD-STRIKE-C|P, with a decimal strike written 0_038.
        let parts = name.split(separator: "-", omittingEmptySubsequences: false)
        guard parts.count >= 4 else { continue }
        let strikeText = String(parts[2])
        let typeText = String(parts[3])
        guard let pricing = ticker.optionPricing,
              (typeText == "C" || typeText == "P") else { continue }
        // TypeScript's replace('_', '.') replaces only the first underscore.
        let strike: Double
        if let underscore = strikeText.firstIndex(of: "_") {
            var replaced = strikeText
            replaced.replaceSubrange(underscore...underscore, with: ".")
            strike = number(replaced)
        } else {
            strike = number(strikeText)
        }
        quotes.append(OptionQuote(
            strike: strike,
            type: typeText == "C" ? .call : .put,
            bidIv: number(pricing.bi), askIv: number(pricing.ai), markIv: number(pricing.i),
            name: name, bid: number(ticker.b), ask: number(ticker.a),
            bidSize: number(ticker.sizeB), askSize: number(ticker.sizeA), mark: number(ticker.mark)
        ))
        if (ticker.t ?? 0) >= readAt {
            readAt = ticker.t ?? 0
            forward = number(pricing.f) == 0 ? forward : number(pricing.f)
            spot = number(ticker.index) == 0 ? spot : number(ticker.index)
        }
    }
    guard !quotes.isEmpty, readAt != 0 else {
        throw DomainError.invalid("Derive returned no option prices for this expiry.")
    }
    return Chain(
        forward: forward, spot: spot,
        years: (expiryAt * 1000 - readAt) / yearMs,
        quotes: quotes, readAt: readAt
    )
}

// MARK: - REST

private struct DeriveEnvelope<Result: Decodable>: Decodable {
    let result: Result?
    let error: DeriveErrorBody?
    struct DeriveErrorBody: Decodable { let message: String? }
}

private struct Currency: Decodable {
    let currency: String
    let spotPrice: Double?
    let option: OptionInfo?
    struct OptionInfo: Decodable {
        let universes: [Universe]?
        struct Universe: Decodable {
            let oi: OpenInterest?
            struct OpenInterest: Decodable {
                let currentOpenInterest: Double?
                enum CodingKeys: String, CodingKey { case currentOpenInterest = "current_open_interest" }
                init(from decoder: Decoder) throws {
                    let c = try decoder.container(keyedBy: CodingKeys.self)
                    currentOpenInterest = try c.decodeIfPresent(FlexibleDouble.self, forKey: .currentOpenInterest)?.value
                }
            }
        }
    }
    enum CodingKeys: String, CodingKey {
        case currency, option, spotPrice = "spot_price"
    }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        currency = try c.decode(String.self, forKey: .currency)
        spotPrice = try c.decodeIfPresent(FlexibleDouble.self, forKey: .spotPrice)?.value
        option = try c.decodeIfPresent(OptionInfo.self, forKey: .option)
    }
}

private struct InstrumentsResult: Decodable {
    let instruments: [Instrument]
    let pagination: Pagination
    struct Pagination: Decodable { let numPages: Int
        enum CodingKeys: String, CodingKey { case numPages = "num_pages" } }
}

private struct TickersResult: Decodable {
    let tickers: Tickers
}

/// Public reads of Derive's API. Derive allows 25 public requests per 5 s
/// per IP; this client keeps to 20, and the later ones wait their turn.
/// Caching mirrors the web server: 10 s for tickers, 5 min for the lists.
public actor DeriveClient {
    public static let shared = DeriveClient()

    private var sent: [Date] = []
    private var assetsCache: (until: Date, value: [String])?
    private var assetCache: [String: (until: Date, value: AssetRead)] = [:]
    private var tickersCache: [String: (until: Date, value: Tickers)] = [:]

    public init() {}

    private func turn() async {
        while true {
            let now = Date()
            while let first = sent.first, now.timeIntervalSince(first) >= 5 {
                sent.removeFirst()
            }
            if sent.count < 20 {
                sent.append(now)
                return
            }
            let wait = sent[0].addingTimeInterval(5).timeIntervalSince(now)
            try? await Task.sleep(nanoseconds: UInt64(max(0, wait) * 1_000_000_000))
        }
    }

    private func post<Result: Decodable>(method: String, params: [String: Any]) async throws -> Result {
        await turn()
        guard let url = URL(string: "\(deriveAPI)/public/\(method)") else {
            throw DomainError.invalid("Derive could not be read.")
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONSerialization.data(withJSONObject: params)
        request.timeoutInterval = 10
        let (data, response) = try await URLSession.shared.data(for: request)
        let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        if let error = json?["error"] as? [String: Any] {
            throw DomainError.invalid("Derive: \(error["message"] as? String ?? "request failed")")
        }
        guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
            throw DomainError.invalid("Derive answered \((response as? HTTPURLResponse)?.statusCode ?? 0).")
        }
        guard let result = try JSONDecoder().decode(DeriveEnvelope<Result>.self, from: data).result else {
            throw DomainError.invalid("Derive answered \(http.statusCode).")
        }
        return result
    }

    /// Every asset with an options market on Derive, largest open interest in dollars first.
    public func listAssets() async throws -> [String] {
        if let hit = assetsCache, hit.until > Date() { return hit.value }
        let currencies: [Currency] = try await post(method: "get_all_currencies", params: [:])
        func size(_ item: Currency) -> Double {
            (item.spotPrice ?? 0)
                * (item.option?.universes ?? []).reduce(0) { $0 + ($1.oi?.currentOpenInterest ?? 0) }
        }
        let assets = currencies
            .filter { $0.option != nil && $0.currency.count >= 1 && $0.currency.count <= 12
                && $0.currency.allSatisfy { $0.isUppercase || $0.isNumber } }
            .sorted { size($0) > size($1) || (size($0) == size($1) && $0.currency < $1.currency) }
            .map(\.currency)
        assetsCache = (until: Date().addingTimeInterval(5 * 60), value: assets)
        return assets
    }

    /// An asset's option dates and trading rules, from one read of its
    /// instrument list (paged to the end). The rules come from an active
    /// instrument: Derive sets them per asset.
    public func readAsset(_ asset: String) async throws -> AssetRead {
        if let hit = assetCache[asset], hit.until > Date() { return hit.value }
        var instruments: [Instrument] = []
        for page in 1...10 {
            let result: InstrumentsResult = try await post(method: "get_all_instruments", params: [
                "currency": asset, "expired": false, "instrument_type": "option",
                "page": page, "page_size": 1000,
            ])
            instruments.append(contentsOf: result.instruments)
            if page >= result.pagination.numPages { break }
        }
        let read = AssetRead(
            expiries: parseExpiries(instruments, nowMs: Date().timeIntervalSince1970 * 1000),
            specs: parseSpecs(instruments))
        assetCache[asset] = (until: Date().addingTimeInterval(5 * 60), value: read)
        return read
    }

    /// One expiry's option tickers. Briefly held: the socket keeps the page current after the first read.
    public func readTickers(asset: String, expiry: Expiry) async throws -> Tickers {
        let key = "\(asset):\(expiry.date)"
        if let hit = tickersCache[key], hit.until > Date() { return hit.value }
        let result: TickersResult = try await post(method: "get_tickers", params: [
            "instrument_type": "option", "currency": asset, "expiry_date": expiry.date,
        ])
        tickersCache[key] = (until: Date().addingTimeInterval(10), value: result.tickers)
        return result.tickers
    }
}
