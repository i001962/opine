import SwiftUI

/// The trade panel beside the chart: amount, Take or Rest, the stats,
/// the profit and loss at every price, the orders, and the final button.
/// Ported from `src/components/Trade.tsx`, in the web's Seurat styling
/// from `src/app/globals.css`: the "Take $100 now" setup row, the
/// tinted stats box with serif figures, the P&L drawing in the chart's
/// own language, the ledger table, and the big rust button. The probe
/// line is the one the distribution chart draws, shared through the
/// view model; the chance of ending in profit reads under the P&L
/// drawing; tapping an order in the ledger draws that order's own bend
/// on the P&L chart.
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
    /// The price line shared with the distribution chart.
    public let probe: Double?
    /// Move the shared probe line.
    public let onProbe: (Double?) -> Void
    /// The chance the prepared trade ends in profit, by the market and
    /// by the user's curve.
    public let chance: (market: String, mine: String?)?
    public let onRequote: () -> Void

    /// The order pointed at in the ledger: its own bend is drawn on the
    /// P&L chart.
    @State private var pointed: String?

    /// Whether the final button was pressed: the "Trading is not
    /// connected yet. Nothing was sent." note shows instead of the live
    /// price line, until the amount or mode changes.
    @State private var pressed = false

    public init(prepared: PrepareResult?, liveCost: Double? = nil,
                amount: String, onAmount: @escaping (String) -> Void,
                mode: TradeMode, onMode: @escaping (TradeMode) -> Void,
                tick: Double, low: Double, high: Double, now: Double? = nil,
                probe: Double? = nil, onProbe: @escaping (Double?) -> Void = { _ in },
                chance: (market: String, mine: String?)? = nil,
                onRequote: @escaping () -> Void = {}) {
        self.prepared = prepared; self.liveCost = liveCost
        self.amount = amount; self.onAmount = onAmount
        self.mode = mode; self.onMode = onMode
        self.tick = tick; self.low = low; self.high = high; self.now = now
        self.probe = probe; self.onProbe = onProbe
        self.chance = chance
        self.onRequote = onRequote
    }

    private var ready: Prepared? { prepared?.prepared }
    /// The pointed order, if the ledger points at one.
    private var pointedLeg: Leg? {
        guard let pointed else { return nil }
        return ready?.legs.first { $0.option.name == pointed }
    }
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
            setupRow
            Text(mode == .take
                 ? "Fills at the book's prices when you press, within your limit."
                 : "Posts your own prices. You pay if someone sells to you.")
                .font(.system(size: 14))
                .foregroundStyle(OpineTheme.muted)
            tradeViewBox
            if let refusal = prepared?.refusal {
                refusalView(refusal)
            } else if let ready {
                ordersView(ready)
                buttonArea(ready)
            } else {
                idleButton
            }
        }
        .onChange(of: amount) { pressed = false }
        .onChange(of: mode) { pressed = false }
        .onChange(of: ready?.legs.map { $0.option.name ?? "" } ?? []) { pointed = nil }
    }

    // MARK: - Setup

    /// "Take $100 now": the mode is a dotted-underline menu in the
    /// headline's type, the stake a plain field with one firm line
    /// under it, a word space apart.
    private var setupRow: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Menu {
                Button("Take") { onMode(.take) }
                Button("Rest") { onMode(.rest) }
            } label: {
                Text(mode == .take ? "Take" : "Rest")
                    .font(.system(size: 18, weight: .semibold))
                    .foregroundStyle(OpineTheme.ink)
                    .underline(true, pattern: .dot, color: OpineTheme.muted)
            }
            HStack(spacing: 1) {
                Text("$")
                    .font(.system(size: 18, weight: .semibold))
                    .foregroundStyle(OpineTheme.ink)
                TextField("100", text: Binding(
                    get: { amount },
                    set: { onAmount($0) }
                ))
                .keyboardType(.decimalPad)
                .font(.system(size: 18, weight: .semibold))
                // Ink, stated outright: the field carries no colour of
                // its own, so it took the ambient one — white in Dark
                // Mode — and vanished on the paper. Same row in Take
                // and in Rest.
                .foregroundStyle(OpineTheme.ink)
                .textFieldStyle(.plain)
                .frame(width: CGFloat(max(2, amount.count)) * 11 + 6)
                .multilineTextAlignment(.leading)
            }
            .overlay(alignment: .bottom) {
                Rectangle().fill(OpineTheme.ink).frame(height: 2)
            }
            Text(mode == .take ? "now" : "on the book")
                .font(.system(size: 18))
                .foregroundStyle(OpineTheme.ink)
        }
    }

    // MARK: - Stats and P&L

    /// The figures and the profit drawing, in the chart's own language:
    /// a faint tint inside a tan hairline, serif figures, printed dots,
    /// the blue of "You".
    private var tradeViewBox: some View {
        VStack(alignment: .leading, spacing: 6) {
            statsRow
            pnlChart
            whereLine
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .background(OpineTheme.sunk.opacity(0.45))
        .border(OpineTheme.line, width: 1)
    }

    private var statsRow: some View {
        HStack {
            VStack(alignment: .leading, spacing: 1) {
                Text(mode == .take ? "Max loss" : "Max loss if all fill")
                    .font(.system(size: 12))
                    .foregroundStyle(OpineTheme.muted)
                if let ready {
                    let slip = mode == .take ? (takeLimit ?? ready.cost) - ready.cost : 0
                    Text(roundDollars(ready.maxLoss + slip))
                        .font(OpineTheme.serif(size: 26, weight: .semibold))
                        .foregroundStyle(OpineTheme.lose)
                } else {
                    Text(roundDollars(amountValue))
                        .font(OpineTheme.serif(size: 26, weight: .semibold))
                        .foregroundStyle(OpineTheme.lose)
                }
            }
            Spacer()
            VStack(alignment: .trailing, spacing: 1) {
                Text("Max profit")
                    .font(.system(size: 12))
                    .foregroundStyle(OpineTheme.muted)
                if let ready {
                    if ready.maxProfit.isInfinite {
                        Text("No limit")
                            .font(OpineTheme.serif(size: 26, weight: .semibold))
                            .foregroundStyle(OpineTheme.win)
                    } else {
                        Text(roundDollars(ready.maxProfit))
                            .font(OpineTheme.serif(size: 26, weight: .semibold))
                            .foregroundStyle(ready.maxProfit < 0 ? OpineTheme.lose : OpineTheme.win)
                    }
                } else {
                    Text("?")
                        .font(OpineTheme.serif(size: 26, weight: .semibold))
                        .foregroundStyle(OpineTheme.muted)
                }
            }
        }
    }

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
        GeometryReader { geometry in
            Canvas { context, size in
                drawPnl(context: &context, size: size)
            }
            .gesture(
                DragGesture(minimumDistance: 0)
                    .onChanged { value in
                        onProbe(price(at: value.location.x, width: geometry.size.width))
                    }
            )
        }
        .frame(height: 150)
    }

    private func price(at x: CGFloat, width: CGFloat) -> Double {
        let left: CGFloat = 8
        let right: CGFloat = 8
        let fraction = min(1, max(0, (x - left) / (width - left - right)))
        return low + Double(fraction) * (high - low)
    }

    private var whereLine: some View {
        Group {
            if let ready {
                if let probe, probe >= low, probe <= high {
                    let value = ready.pnl(probe)
                    Text("At \(tryPrice(probe)) you \(value >= 0 ? "make" : "lose") ")
                        + Text(roundDollars(abs(value))).bold()
                        .foregroundStyle(value >= 0 ? OpineTheme.win : OpineTheme.lose)
                } else {
                    let regions = regionsText(ready)
                    Text("Profit if it ends ")
                        + Text(regions).bold().foregroundStyle(OpineTheme.ink)
                        + chanceText(regions: regions)
                }
            } else {
                Text("Draw your shape to see where you profit")
            }
        }
        .font(.system(size: 13))
        .foregroundStyle(OpineTheme.muted)
    }

    /// "…: 44% by the market, 61% by you" — the chance the trade ends in
    /// profit, shown only when there is somewhere it profits.
    private func chanceText(regions: String) -> Text {
        guard regions != "nowhere", let chance else { return Text("") }
        var text = ": \(chance.market) by the market"
        if let mine = chance.mine { text += ", \(mine) by you" }
        return Text(text)
    }

    /// "above $48,017" — the prices where the trade makes money, as the
    /// web's `trade-where` reads them from the prepared regions.
    private func regionsText(_ ready: Prepared) -> String {
        let text = ready.regions.map { region in
            if region.from == nil, let to = region.to {
                return "below \(tryPrice(to))"
            }
            if let from = region.from, region.to == nil {
                return "above \(tryPrice(from))"
            }
            if let from = region.from, let to = region.to {
                return "\(tryPrice(from)) to \(tryPrice(to))"
            }
            return ""
        }.filter { !$0.isEmpty }.joined(separator: ", ")
        return text.isEmpty ? "nowhere" : text
    }

    private func tryPrice(_ value: Double) -> String {
        (try? formatPrice(value)) ?? ""
    }

    private func drawPnl(context: inout GraphicsContext, size: CGSize) {
        let left: CGFloat = 8
        let right: CGFloat = 8
        let top: CGFloat = 12
        let bottom: CGFloat = size.height - 12
        let span = high - low
        guard span > 0 else { return }
        func x(_ value: Double) -> CGFloat {
            left + CGFloat((value - low) / span) * (size.width - left - right)
        }
        let values = marks.map { ready?.pnl($0) ?? 0 }
        // A long shot's profit is cut off at eight times the cost, so
        // the loss stays visible.
        let rawCeiling = values.max() ?? 0
        let ceiling: Double
        if let ready {
            ceiling = max(1, min(rawCeiling, max(ready.cost, ready.maxLoss) * 8))
        } else {
            ceiling = 1
        }
        let floor = min(0, values.min() ?? 0)
        func y(_ value: Double) -> CGFloat {
            guard ceiling - floor > 0 else { return (top + bottom) / 2 }
            return top + CGFloat((ceiling - min(ceiling, value)) / (ceiling - floor)) * (bottom - top)
        }

        // The area under the line, printed with the big chart's dots —
        // win green above the zero line, lose red below it.
        if let ready {
            // Exactly the web's area: start at (low, 0), the line
            // through every mark, end at (high, 0), close along zero.
            // The old code moved to the first line point instead, which
            // discarded the (low, 0) start — the polygon then closed
            // diagonally from (high, 0) back to it, so for a bearish
            // trade the green filled a band across the whole top and
            // the red the whole bottom. Now the fill is the region
            // between the line and zero: green where the trade profits,
            // red where it loses, left and right of each other.
            var area = Path()
            area.move(to: CGPoint(x: x(low), y: y(0)))
            for (index, price) in marks.enumerated() {
                area.addLine(to: CGPoint(x: x(price), y: y(values[index])))
            }
            area.addLine(to: CGPoint(x: x(high), y: y(0)))
            area.closeSubpath()
            context.drawLayer { layer in
                layer.clip(to: area)
                layer.clip(to: Path(CGRect(x: 0, y: 0, width: size.width, height: y(0))))
                drawPnlDots(context: &layer, in: CGRect(origin: .zero, size: size),
                            color: OpineTheme.win, alpha: 0.55)
            }
            context.drawLayer { layer in
                layer.clip(to: area)
                layer.clip(to: Path(CGRect(x: 0, y: y(0), width: size.width, height: size.height - y(0))))
                drawPnlDots(context: &layer, in: CGRect(origin: .zero, size: size),
                            color: OpineTheme.lose, alpha: 0.5)
            }
        }

        // Zero line.
        var zero = Path()
        zero.move(to: CGPoint(x: left, y: y(0)))
        zero.addLine(to: CGPoint(x: size.width - right, y: y(0)))
        context.stroke(zero, with: .color(OpineTheme.axis), lineWidth: 1)

        // The P&L line, in the blue of "You".
        if ready != nil {
            var path = Path()
            for (index, price) in marks.enumerated() {
                let point = CGPoint(x: x(price), y: y(values[index]))
                if index == 0 { path.move(to: point) } else { path.addLine(to: point) }
            }
            context.stroke(path, with: .color(OpineTheme.blue), lineWidth: 2.4)
        }

        // One order's bend: its line with what it costs or pays up front
        // left out, so it sits on zero where the option is worth nothing.
        // Drawn smaller when it would leave the drawing: the sentence
        // gives its size, the line its place and direction.
        if let ready, let part = pointedLeg {
            let whole = partOf(part)
            let bend = { (price: Double) in whole(price) - whole(part.option.strike) }
            let far = bend(part.option.type == .call ? high : low)
            let fit = min(1, (far > 0 ? ceiling : -floor) * 0.9 / (far == 0 ? 1 : abs(far)))
            let own = { (price: Double) in bend(price) * fit }
            let partPrices = [low, part.option.strike, high].filter { $0 >= low && $0 <= high }
            var partPath = Path()
            for (index, price) in partPrices.enumerated() {
                let point = CGPoint(x: x(price),
                                    y: top + CGFloat((ceiling - own(price)) / (ceiling - floor)) * (bottom - top))
                if index == 0 { partPath.move(to: point) } else { partPath.addLine(to: point) }
            }
            context.drawLayer { layer in
                layer.clip(to: Path(CGRect(x: left, y: top,
                                           width: size.width - left - right, height: bottom - top)))
                layer.stroke(partPath, with: .color(OpineTheme.cta),
                             style: StrokeStyle(lineWidth: 2, dash: [6, 5]))
            }
        }

        // "Now" marker, in accent.
        if let now, now >= low, now <= high {
            let at = x(now)
            var line = Path()
            line.move(to: CGPoint(x: at, y: top))
            line.addLine(to: CGPoint(x: at, y: bottom))
            context.stroke(line, with: .color(OpineTheme.accent), lineWidth: 1.5)
        }

        // Probe line and dot.
        if let probe, probe >= low, probe <= high, let ready {
            let at = x(probe)
            var line = Path()
            line.move(to: CGPoint(x: at, y: top))
            line.addLine(to: CGPoint(x: at, y: bottom))
            context.stroke(line, with: .color(OpineTheme.ink.opacity(0.45)), lineWidth: 1)
            let dot = Path(ellipseIn: CGRect(x: at - 7, y: y(ready.pnl(probe)) - 7, width: 14, height: 14))
            context.fill(dot, with: .color(OpineTheme.blue))
            context.stroke(dot, with: .color(OpineTheme.surface), lineWidth: 2)
        }

        // Labels: the ceiling at the top left, $0 above the zero line,
        // the floor at the bottom left where it has room.
        if let ready {
            let capped = ceiling < rawCeiling || ready.maxProfit.isInfinite
            // The ceiling label sits 20pt below the top and the zero
            // label 6pt above the zero line; when the zero line rides
            // near the top — a bearish trade — the two land on each
            // other ("$22" over "$0" in the screenshot). The ceiling
            // is already stated as Max profit, so skip its label when
            // it would collide with the zero label.
            if y(0) - top >= 40 {
                let ceilingLabel = Text("\(roundDollars(ceiling))\(capped ? " or more" : "")")
                    .font(.caption2).foregroundStyle(OpineTheme.muted)
                context.draw(ceilingLabel, at: CGPoint(x: left + 6, y: top + 20), anchor: .leading)
            }
            let zeroLabel = Text("$0").font(.caption2).foregroundStyle(OpineTheme.muted)
            context.draw(zeroLabel, at: CGPoint(x: left + 6, y: y(0) - 6), anchor: .leading)
            if bottom - y(0) > 28 {
                let floorLabel = Text(roundDollars(floor)).font(.caption2).foregroundStyle(OpineTheme.muted)
                context.draw(floorLabel, at: CGPoint(x: left + 6, y: bottom - 5), anchor: .leading)
            }
        }
    }

    // MARK: - Refusal, orders, button

    private func refusalView(_ refusal: RefusalKind) -> some View {
        HStack(spacing: 12) {
            Text(refusalText(refusal))
                .font(.callout)
                .foregroundStyle(OpineTheme.ink)
            Button("Try again") { onRequote() }
                .buttonStyle(OpineQuietStyle())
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

    /// What the pointed order does on its own: how much it makes or
    /// loses per dollar past its strike, and what it costs or pays.
    private func partHint(_ ready: Prepared) -> some View {
        Group {
            if let part = pointedLeg {
                let side = part.option.type == .call ? "above" : "below"
                if part.side == .buy {
                    Text("Makes ")
                        + Text(dollars(part.amount)).bold().foregroundStyle(OpineTheme.ink)
                        + Text(" per $1 \(side) \(tryPrice(part.option.strike)). Costs \(dollars(part.amount * part.price)).")
                } else {
                    Text("Loses ")
                        + Text(dollars(part.amount)).bold().foregroundStyle(OpineTheme.ink)
                        + Text(" per $1 \(side) \(tryPrice(part.option.strike)). Pays you \(dollars(part.amount * part.price)) now.")
                }
            } else {
                Text("Point at an order to see its part.")
            }
        }
        .font(.system(size: 13))
        .foregroundStyle(OpineTheme.muted)
    }

    /// A small ledger: quiet headings, a hairline between rows, figures
    /// set right so they line up.
    private func ordersView(_ ready: Prepared) -> some View {
        DisclosureGroup {
            partHint(ready)
            Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 0) {
                GridRow {
                    Text("Side")
                    Text("Option")
                    Text("Amount").gridColumnAlignment(.trailing)
                    Text("Price").gridColumnAlignment(.trailing)
                }
                .font(.caption)
                .foregroundStyle(OpineTheme.muted)
                GridRow {
                    Rectangle().fill(OpineTheme.ink).frame(height: 1)
                        .gridCellColumns(4)
                }
                ForEach(ready.legs.indices, id: \.self) { index in
                    let leg = ready.legs[index]
                    GridRow(alignment: .center) {
                        Text(leg.side == .buy ? "Buy" : "Sell")
                            .bold()
                            .foregroundStyle(leg.side == .buy ? OpineTheme.win : OpineTheme.lose)
                        Text("\(tryPrice(leg.option.strike)) \(leg.option.type == .call ? "call" : "put")")
                        VStack(alignment: .trailing, spacing: 0) {
                            Text(formatAmount(leg.amount))
                            if leg.thin {
                                Text("More than the book shows")
                                    .font(.caption2)
                                    .foregroundStyle(OpineTheme.lose)
                            }
                        }
                        .gridColumnAlignment(.trailing)
                        Text(formatPriceColumn(leg.price))
                            .gridColumnAlignment(.trailing)
                    }
                    .padding(.vertical, 7)
                    .background(pointed == leg.option.name ? OpineTheme.cta.opacity(0.1) : Color.clear)
                    .onTapGesture {
                        pointed = pointed == leg.option.name ? nil : leg.option.name
                    }
                    GridRow {
                        Rectangle().fill(OpineTheme.line).frame(height: 1)
                            .gridCellColumns(4)
                    }
                }
            }
            // The leg texts inherit the Grid's font with no explicit
            // colour, so in Dark Mode they rendered white on paper.
            .font(.callout)
            .foregroundStyle(OpineTheme.ink)
        } label: {
            // The string-label initializer renders the label blue.
            Text("\(ready.legs.count) order\(ready.legs.count == 1 ? "" : "s"), \(dollars(ready.fees)) in fees")
                .font(.subheadline).foregroundStyle(OpineTheme.ink)
        }
    }

    private var idleButton: some View {
        Button(mode == .take ? "Take now" : "Post resting orders") {}
            .disabled(true)
            .font(.system(size: 17, weight: .semibold))
            .foregroundStyle(OpineTheme.muted)
            .padding(.horizontal, 24)
            .padding(.vertical, 11)
            .frame(maxWidth: .infinity, alignment: .center)
            .overlay(Rectangle().stroke(OpineTheme.line, lineWidth: 1))
    }

    private func buttonArea(_ ready: Prepared) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if mode == .take {
                if let liveCost, let limit = takeLimit, liveCost <= limit {
                    Button("Take now for \(dollars(liveCost))") { pressed = true }
                        .buttonStyle(OpineCTAStyle())
                    Group {
                        if pressed {
                            Text("Trading is not connected yet. Nothing was sent.")
                        } else {
                            Text("The price moves with the market. You never pay more than ")
                                + Text(dollars(limit)).bold().foregroundStyle(OpineTheme.ink)
                        }
                    }
                    .font(.system(size: 14))
                    .foregroundStyle(OpineTheme.muted)
                } else {
                    Button("Update prices") { onRequote() }
                        .buttonStyle(OpineQuietStyle())
                    Text(liveCost == nil
                        ? "The book has thinned out under these orders."
                        : "The book moved past your \(dollars(takeLimit ?? ready.cost)) limit.")
                        .font(.system(size: 14))
                        .foregroundStyle(OpineTheme.muted)
                }
            } else {
                Button("Post \(ready.legs.count) resting order\(ready.legs.count == 1 ? "" : "s")") { pressed = true }
                    .buttonStyle(OpineCTAStyle())
                if pressed {
                    Text("Trading is not connected yet. Nothing was sent.")
                        .font(.system(size: 14))
                        .foregroundStyle(OpineTheme.muted)
                }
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

    /// The price column: grouped dollars with as many decimals as the
    /// tick needs, as the web's `toLocaleString` renders it.
    private func formatPriceColumn(_ value: Double) -> String {
        let formatted = String(format: "%.\(priceDecimals)f", value)
        let parts = formatted.split(separator: ".")
        return "$\(grouped(String(parts[0]))).\(parts.count > 1 ? parts[1] : "00")"
    }
}
