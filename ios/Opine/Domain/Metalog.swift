import Foundation

/// Metalog math, ported verbatim from `src/domain/distribution.ts`
/// (Metalog's math, copied into Opine). Coefficients use percentage
/// points, so a mean of 2 is a 2% change.
///
/// The port keeps the TypeScript names and index order: `Coefficients`
/// is a 6-element array `[a1, a2, a3, a4, a5, a6]` (0-based in Swift,
/// 1-based in the Metalog literature). The a6 term multiplies
/// `d^2 * g`, not `d^3` — see AGENTS.md, 2026-10-10.

public typealias Coefficients = [Double]

public enum DomainError: Error, CustomStringConvertible {
    case invalid(String)
    public var description: String {
        switch self { case .invalid(let message): return message }
    }
}

public let maxCoefficientMagnitude = 1_000_000.0

/// Accept a conservative subset of feasible 2–6 term unbounded metalogs.
/// Equations: https://www.metalogdistributions.com/equations.html
public func validateCoefficients(_ input: [Double]) throws -> Coefficients {
    guard input.count >= 2 && input.count <= 6 else {
        throw DomainError.invalid("Enter an array of 2 to 6 coefficients.")
    }
    guard input.allSatisfy({ $0.isFinite }) else {
        throw DomainError.invalid("Every coefficient must be a finite number.")
    }
    guard !input.contains(where: { abs($0) > maxCoefficientMagnitude }) else {
        throw DomainError.invalid("Coefficients must be between −\(Int(maxCoefficientMagnitude)) and \(Int(maxCoefficientMagnitude)).")
    }
    let a: Coefficients = [
        input[0], input[1],
        input.count > 2 ? input[2] : 0,
        input.count > 3 ? input[3] : 0,
        input.count > 4 ? input[4] : 0,
        input.count > 5 ? input[5] : 0,
    ]
    // With z=p−½, v=p(1−p), h=v logit(p): |h|≤¼, |z|≤½ and zh≥0.
    // Bound vQ′ = a2+a3(z+h)+a4v+2a5zv+a6(z²+2zh) over the entire interval.
    let lowerBound = a[1] - 0.75 * abs(a[2]) + min(0, a[3]) / 4
        - abs(a[4]) / 4 + min(0, a[5]) / 2
    let margin = Double.ulpOfOne * 64 * max(1, a.map(abs).max() ?? 1)
    if lowerBound <= margin {
        // Some valid shapes fail this sufficient condition; interval
        // certification can broaden it.
        throw DomainError.invalid("This curve could not be verified. Adjust the coefficients or use mean and standard deviation.")
    }
    return a
}

public func coefficientsFromMoments(mean: Double, sigma: Double) throws -> Coefficients {
    guard mean.isFinite && sigma.isFinite && sigma > 0 else {
        throw DomainError.invalid("Mean must be finite and standard deviation must be greater than zero.")
    }
    // A two-term logistic metalog has mean a1 and standard deviation a2π/√3 exactly.
    return try validateCoefficients([mean, sigma * sqrt(3) / Double.pi])
}

public func parseCoefficients(_ text: String) throws -> Coefficients {
    guard text.count <= 1_024 else {
        throw DomainError.invalid("The coefficient array is too long.")
    }
    guard let data = text.data(using: .utf8),
          let input = try? JSONSerialization.jsonObject(with: data) as? [Double] else {
        throw DomainError.invalid("Enter coefficients as a JSON array, for example [0, 1].")
    }
    return try validateCoefficients(input)
}

private func evaluateCenteredQuantile(_ a: Coefficients, _ p: Double) -> Double {
    let z = p - 0.5
    let logit = log(p) - log1p(-p)
    return a[3] * z + a[4] * z * z + (a[1] + a[2] * z + a[5] * z * z) * logit
}

private func evaluateDerivative(_ a: Coefficients, _ p: Double) -> Double {
    let z = p - 0.5
    let logit = log(p) - log1p(-p)
    let v = p * (1 - p)
    return (a[1] + a[2] * z + a[5] * z * z) / v
        + (a[2] + 2 * a[5] * z) * logit + a[3] + 2 * a[4] * z
}

public func metalogQuantile(_ coefficients: Coefficients, _ p: Double) throws -> Double {
    let a = try validateCoefficients(coefficients)
    guard p.isFinite && p >= 0 && p <= 1 else {
        throw DomainError.invalid("Probability must be between 0 and 1.")
    }
    if p == 0 { return -.infinity }
    if p == 1 { return .infinity }
    return a[0] + evaluateCenteredQuantile(a, p)
}

public func metalogCDF(_ coefficients: Coefficients, _ outcome: Double) throws -> Double {
    let a = try validateCoefficients(coefficients)
    guard !outcome.isNaN else {
        throw DomainError.invalid("Outcome must be a number.")
    }
    if outcome == -.infinity { return 0 }
    if outcome == .infinity { return 1 }
    // Compare centered values so a large location does not swallow a narrow spread.
    let centeredOutcome = outcome - a[0]
    var lower = 0.0
    var upper = 1.0
    for _ in 0..<56 {
        let midpoint = (lower + upper) / 2
        if midpoint == lower || midpoint == upper { break }
        if evaluateCenteredQuantile(a, midpoint) < centeredOutcome { lower = midpoint }
        else { upper = midpoint }
    }
    return (lower + upper) / 2
}

public func metalogPDF(_ coefficients: Coefficients, _ outcome: Double) throws -> Double {
    let a = try validateCoefficients(coefficients)
    let p = try metalogCDF(a, outcome)
    if p == 0 || p == 1 || !outcome.isFinite { return 0 }
    return 1 / evaluateDerivative(a, p)
}

public struct DensityBucket {
    public let lower: Double
    public let upper: Double
    public let density: Double
    public let mass: Double
}

public struct DensityBucketsResult {
    public let low: Double
    public let high: Double
    public let buckets: [DensityBucket]
    public let visibleMass: Double
    public let peak: Double
}

/// Average density over each display interval preserves area even for sub-pixel spikes.
public func densityBuckets(_ coefficients: Coefficients, count: Int = 240, bounds: (low: Double, high: Double)? = nil) throws -> DensityBucketsResult {
    guard count >= 2 && count <= 1_024 else {
        throw DomainError.invalid("Choose 2 to 1024 density buckets.")
    }
    let a = try validateCoefficients(coefficients)
    if let bounds {
        guard bounds.low.isFinite && bounds.high.isFinite && bounds.high > bounds.low
                && (bounds.high - bounds.low).isFinite else {
            throw DomainError.invalid("Density bounds must be finite and increasing.")
        }
    }
    let low: Double
    let high: Double
    if let bounds {
        low = bounds.low
        high = bounds.high
    } else {
        low = try metalogQuantile(a, 0.005)
        high = try metalogQuantile(a, 0.995)
    }
    let lowerCdf = try metalogCDF(a, low)
    var previousCdf = lowerCdf
    var lower = low
    var buckets: [DensityBucket] = []
    for i in 1...count {
        let upper = i == count ? high : low + (high - low) * Double(i) / Double(count)
        guard upper > lower else {
            throw DomainError.invalid("This curve is too narrow to display at this resolution.")
        }
        let upperCdf = try metalogCDF(a, upper)
        let mass = upperCdf - previousCdf
        buckets.append(DensityBucket(lower: lower, upper: upper, density: mass / (upper - lower), mass: mass))
        lower = upper
        previousCdf = upperCdf
    }
    return DensityBucketsResult(
        low: low, high: high, buckets: buckets,
        visibleMass: previousCdf - lowerCdf,
        peak: buckets.map(\.density).max() ?? 0
    )
}

/// Least-squares metalog through (probability, value) points: 4 terms down
/// to 2, the first that stays a valid curve. A point's optional weight is
/// the density there, so value misses count as the probability they move.
public func fitMetalog(_ points: [(p: Double, value: Double, weight: Double?)]) -> Coefficients? {
    let usable = points.filter { $0.p > 0 && $0.p < 1 && $0.value.isFinite && ($0.weight ?? 1) > 0 }
    var terms = min(4, usable.count)
    while terms >= 2 {
        let rows = usable.map { point -> [Double] in
            let p = point.p
            let z = p - 0.5
            let logit = log(p) - log1p(-p)
            let weight = point.weight ?? 1
            return [1, logit, z * logit, z, z * z, z * z * logit]
                .prefix(terms).map { $0 * weight }
        }
        let targets = usable.map { $0.value * ($0.weight ?? 1) }
        if let solved = leastSquares(rows: rows, targets: targets),
           let valid = try? validateCoefficients(solved) {
            return valid
        }
        terms -= 1
    }
    return nil
}

private func leastSquares(rows: [[Double]], targets: [Double]) -> [Double]? {
    guard let first = rows.first else { return nil }
    let n = first.count
    // Normal equations, solved by Gauss-Jordan with partial pivoting; n is at most 4.
    var m: [[Double]] = (0..<n).map { i in
        (0..<n).map { j in rows.reduce(0) { $0 + $1[i] * $1[j] } }
            + [rows.enumerated().reduce(0) { $0 + $1.element[i] * targets[$1.offset] }]
    }
    for c in 0..<n {
        var pivot = c
        for r in (c + 1)..<n where abs(m[r][c]) > abs(m[pivot][c]) { pivot = r }
        guard abs(m[pivot][c]) >= 1e-12 else { return nil }
        m.swapAt(c, pivot)
        for r in 0..<n where r != c {
            let factor = m[r][c] / m[c][c]
            for k in c...n { m[r][k] -= factor * m[c][k] }
        }
    }
    return (0..<n).map { i in m[i][n] / m[i][i] }
}
