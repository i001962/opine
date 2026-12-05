import SwiftUI

/// The trade panel beside the chart: amount, Take or Rest, the stats,
/// the profit and loss at every price, the orders, and the final button.
/// Ported from `src/components/Trade.tsx`.
///
/// Held quote (jango's rule): the orders, sizes, figures and the P&L
/// line are prepared when the shape, amount or mode changes, every ten
/// seconds after that, or on demand, and stand still in between. One
/// number follows the book — what the held orders cost this second —
/// shown on the button, with the ceiling in one line under it.
///
/// Pressing the final button says trading is not connected, exactly as
/// web step 2b: nothing is signed or sent, ever, in this build.
public struct TradeView: View {
    public let prepared: PrepareResult?
    /// What the held orders cost this second, at the book's prices now.
    public let liveCost: Double?
    public let amount: String
    public let onAmount: (String) -> Void
    public let mode: TradeMode
    public let onMode: (TradeMode) -> Void
    public let tick: Double
    public let low: Double
    public let high: Double
    public let now: Double?
    public let onRequote: () -> Void

    @State private var pressed = false
    @State private var probe: Double?

    public init(prepared: PrepareResult?, liveCost: Double? = nil,
                amount: String, onAmount: @escaping (String) -> Void,
                mode: TradeMode, onMode: @escaping (TradeMode) -> Void,
                tick: Double, low: Double, high: Double, now: Double? = nil,
                onRequote: @escaping () -> Void = {}) {
        self.prepared = prepared; self.liveCost = liveCost
        self.amount = amount; self.onAmount = onAmount
        self.mode = mode; self.onMode = onMode
        self.tick = tick; self.low = low; self.high = high; self.now = now
        self.onRequote = onRequote
    }

    private var ready: Prepared? { prepared?.prepared }
    private var amountValue: Double { Double(amount) ?? 0 }

    /// The ceiling: the most a take can cost. A take is sized 2% under
    /// the amount, so the ceiling is the cost plus 2%.
    private var takeLimit: Double? {
        guard let ready else { return nil }
        return ready.cost * (1 + slippage)
    }

    private var priceDecimals: Int {
        max(2, Int(ceil(-log10(max(tick, 1e-12)))))
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            amountRow
            modePicker
            statsRow
            pnlChart
            if let refusal = prepared?.refusal {
                refusalView(refusal)
            } else if let ready {
                ordersView(ready)
                buttonArea(ready)
            } else {
                Text("Draw your shape to see where you profit.")
                    .font(.callout)
                    .foregroundStyle(.secondary)
                Button(mode == .take ? "Take now" : "Post resting orders") {}
                    .buttonStyle(.borderedProminent)
                    .disabled(true)
            }
        }
        .onChange(of: amount) { pressed = false }
        .onChange(of: mode) { pressed = false }
    }

    private var amountRow: some View {
        HStack {
            Text("Amount")
            Spacer()
            Text("$")
                .foregroundStyle(.secondary)
            TextField("100", text: Binding(
                get: { amount },
                set: { onAmount($0) }
            ))
            .keyboardType(.decimalPad)
            .multilineTextAlignment(.trailing)
            .frame(width: 110)
            .textFieldStyle(.roundedBorder)
        }
        .font(.callout)
    }

    private var modePicker: some View {
        Picker("Trade", selection: Binding(
            get: { mode },
            set: { onMode($0) }
        )) {
            Text("Take").tag(TradeMode.take)
            Text("Rest").tag(TradeMode.rest)
        }
        .pickerStyle(.segmented)
    }

    private var statsRow: some View {
        HStack(spacing: 24) {
            VStack(alignment: .leading, spacing: 2) {
                Text(mode == .take ? "Max loss" : "Max loss if all fill")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                if let ready {
                    let slip = mode == .take ? (takeLimit ?? ready.cost) - ready.cost : 0
                    Text(roundDollars(ready.maxLoss + slip))
                        .font(.headline)
                        .foregroundStyle(.red)
                } else {
                    Text(roundDollars(amountValue))
                        .font(.headline)
                        .foregroundStyle(.red)
                }
            }
            VStack(alignment: .leading, spacing: 2) {
                Text("Max profit")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                if let ready {
                    Text(ready.maxProfit.isInfinite ? "No limit" : roundDollars(ready.maxProfit))
                        .font(.headline)
                        .foregroundStyle(.green)
                } else {
                    Text("?")
                        .font(.headline)
                        .foregroundStyle(.green)
                }
            }
            Spacer()
        }
    }

    // MARK: - Profit and loss

    /// The prices the P&L line is drawn through: the chart's ends and
    /// every strike in the trade between them.
    private var marks: [Double] {
        var prices = [low, high]
        if let ready {
            for leg in ready.legs where leg.option.strike > low && leg.option.strike < high {
                prices.append(leg.option.strike)
            }
        }
        return Array(Set(prices)).sorted()
    }

    private var pnlChart: some View {
        VStack(alignment: .leading, spacing: 4) {
            GeometryReader { geometry in
                Canvas { context, size in
                    drawPnl(context: &context, size: size)
                }
                .gesture(
                    DragGesture(minimumDistance: 0)
                        .onChanged { value in
                            probe = price(at: value.location.x, width: geometry.size.width)
                        }
                )
            }
            .frame(height: 180)
            Text(pnlReadout)
                .font(.callout)
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .center)
        }
    }

    private func price(at x: CGFloat, width: CGFloat) -> Double {
        let left: CGFloat = 8
        let right: CGFloat = 8
        let fraction = min(1, max(0, (x - left) / (width - left - right)))
        return low + Double(fraction) * (high - low)
    }

    private var pnlReadout: String {
        guard let ready else { return "Profit and loss if the price ends there" }
        let at = probe ?? now.map { min(max($0, low), high) } ?? (low + high) / 2
        let value = ready.pnl(at)
        let sign = value >= 0 ? "makes" : "loses"
        return "\(tryPrice(at)) \(sign) \(dollars(abs(value)))"
    }

    private func tryPrice(_ value: Double) -> String {
        (try? formatPrice(value)) ?? ""
    }

    private func drawPnl(context: inout GraphicsContext, size: CGSize) {
        let left: CGFloat = 8
        let right: CGFloat = 8
        let top: CGFloat = 24
        let bottom: CGFloat = 28
        let axisY = size.height - bottom
        let plotWidth = size.width - left - right
        let plotHeight = axisY - top
        let span = high - low
        guard span > 0 else { return }
        func x(_ value: Double) -> CGFloat {
            left + CGFloat((value - low) / span) * plotWidth
        }
        let values = marks.map { ready?.pnl($0) ?? 0 }
        let ceiling = max(0, values.max() ?? 0)
        let floor = min(0, values.min() ?? 0)
        let range = ceiling - floor
        func y(_ value: Double) -> CGFloat {
            guard range > 0 else { return axisY - plotHeight / 2 }
            return axisY - CGFloat((value - floor) / range) * plotHeight
        }

        // Zero line.
        var zero = Path()
        zero.move(to: CGPoint(x: left, y: y(0)))
        zero.addLine(to: CGPoint(x: size.width - right, y: y(0)))
        context.stroke(zero, with: .color(.secondary), style: StrokeStyle(lineWidth: 1, dash: [4, 3]))

        // The P&L line.
        if ready != nil {
            var path = Path()
            for (index, price) in marks.enumerated() {
                let point = CGPoint(x: x(price), y: y(values[index]))
                if index == 0 { path.move(to: point) } else { path.addLine(to: point) }
            }
            context.stroke(path, with: .color(.primary), lineWidth: 1.5)
        }

        // Probe line and dot.
        if let probe, probe >= low, probe <= high, let ready {
            let at = x(probe)
            var line = Path()
            line.move(to: CGPoint(x: at, y: axisY))
            line.addLine(to: CGPoint(x: at, y: top))
            context.stroke(line, with: .color(.secondary), style: StrokeStyle(lineWidth: 1, dash: [2, 3]))
            let dot = Path(ellipseIn: CGRect(x: at - 3, y: y(ready.pnl(probe)) - 3, width: 6, height: 6))
            context.fill(dot, with: .color(.primary))
        }

        // "Now" marker.
        if let now, now >= low, now <= high {
            let at = x(now)
            var dashed = Path()
            dashed.move(to: CGPoint(x: at, y: axisY))
            dashed.addLine(to: CGPoint(x: at, y: top))
            context.stroke(dashed, with: .color(.secondary), style: StrokeStyle(lineWidth: 1, dash: [5, 4]))
        }

        // Axis and labels.
        var axis = Path()
        axis.move(to: CGPoint(x: left, y: axisY))
        axis.addLine(to: CGPoint(x: size.width - right, y: axisY))
        context.stroke(axis, with: .color(.secondary), lineWidth: 1)
        let rising = ready.map { $0.pnl(high) > $0.pnl(0) } ?? false
        let ceilingLabel = Text(rising ? "or more" : dollars(ceiling)).font(.caption2).foregroundStyle(.secondary)
        context.draw(ceilingLabel, at: CGPoint(x: size.width - right, y: top - 10), anchor: .trailing)
        let floorLabel = Text(dollars(floor)).font(.caption2).foregroundStyle(.secondary)
        context.draw(floorLabel, at: CGPoint(x: size.width - right, y: axisY + 2), anchor: .trailing)
        let zeroLabel = Text("$0").font(.caption2).foregroundStyle(.secondary)
        context.draw(zeroLabel, at: CGPoint(x: left, y: y(0) - 8), anchor: .leading)
        let lowLabel = Text(tryPrice(low)).font(.caption2).foregroundStyle(.secondary)
        context.draw(lowLabel, at: CGPoint(x: left, y: size.height - 12), anchor: .leading)
        let highLabel = Text(tryPrice(high)).font(.caption2).foregroundStyle(.secondary)
        context.draw(highLabel, at: CGPoint(x: size.width - right, y: size.height - 12), anchor: .trailing)
    }

    // MARK: - Refusal, orders, button

    private func refusalView(_ refusal: RefusalKind) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(refusalText(refusal))
                .font(.callout)
            Button("Try again") { onRequote() }
                .buttonStyle(.bordered)
        }
    }

    private func refusalText(_ refusal: RefusalKind) -> String {
        switch refusal {
        case .small:
            return "Too small to trade here. Try a larger amount."
        case .unpriced:
            return "The book has no prices to build this trade right now."
        case .agrees:
            return "Your shape matches the market, so there is nothing to trade."
        case .needsSelling:
            return "This view needs options sold, so it can only be taken now."
        }
    }

    private func ordersView(_ ready: Prepared) -> some View {
        DisclosureGroup("\(ready.legs.count) order\(ready.legs.count == 1 ? "" : "s"), \(dollars(ready.fees)) in fees") {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(ready.legs.indices, id: \.self) { index in
                    orderRow(ready.legs[index])
                }
            }
            .font(.callout)
        }
    }

    private func orderRow(_ leg: Leg) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack {
                Text(leg.side == .buy ? "Buy" : "Sell").bold()
                Text(leg.option.name ?? "\(tryPrice(leg.option.strike)) \(leg.option.type == .call ? "call" : "put")")
                Spacer()
                Text(formatAmount(leg.amount))
            }
            HStack {
                Text("at \(formatOptionPrice(leg.price))")
                Spacer()
                Text("\(dollars(leg.fee)) fee")
                    .foregroundStyle(.secondary)
            }
            if leg.thin {
                Text("More than the book shows")
                    .font(.caption)
                    .foregroundStyle(.orange)
            }
        }
    }

    private func buttonArea(_ ready: Prepared) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            if mode == .take {
                if let liveCost, let limit = takeLimit, liveCost <= limit {
                    Button("Take now for \(dollars(liveCost))") { pressed = true }
                        .buttonStyle(.borderedProminent)
                    Text("The price moves with the market. You never pay more than \(dollars(limit)).")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                } else {
                    Button("Update prices") { onRequote() }
                        .buttonStyle(.borderedProminent)
                    Text(liveCost == nil
                        ? "The book no longer shows enough size for these orders."
                        : "The book has moved past the most this trade can cost.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            } else {
                Button("Post \(ready.legs.count) resting order\(ready.legs.count == 1 ? "" : "s")") { pressed = true }
                    .buttonStyle(.borderedProminent)
                Text("These orders rest at your own fair price, a tick under the ask.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            if pressed {
                Text("Trading is not connected yet. Nothing was sent.")
                    .font(.callout)
                    .foregroundStyle(.orange)
            }
        }
    }

    // MARK: - Money

    private func grouped(_ whole: String) -> String {
        let chars = Array(whole.reversed())
        return String(chars.enumerated().map { index, char in
            index % 3 == 2 && index < chars.count - 1 ? "\(char)," : String(char)
        }.joined().reversed())
    }

    private func dollars(_ value: Double) -> String {
        let sign = value < 0 ? "-" : ""
        let formatted = String(format: "%.2f", abs(value))
        let parts = formatted.split(separator: ".")
        return "\(sign)$\(grouped(String(parts[0]))).\(parts.count > 1 ? parts[1] : "00")"
    }

    private func roundDollars(_ value: Double) -> String {
        let sign = value < 0 ? "-" : ""
        return "\(sign)$\(grouped(String(Int(abs(value).rounded()))))"
    }

    private func formatAmount(_ value: Double) -> String {
        let formatted = String(format: "%.8f", value)
            .replacingOccurrences(of: "0+$", with: "", options: .regularExpression)
            .replacingOccurrences(of: "\\.$", with: "", options: .regularExpression)
        return formatted
    }

    private func formatOptionPrice(_ value: Double) -> String {
        String(format: "%.\(priceDecimals)f", value)
    }
}
