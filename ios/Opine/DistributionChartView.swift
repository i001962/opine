import SwiftUI

/// Metalog's PositionChart over prices: the market's share per range and
/// a curve fitted through it. Ported from
/// `src/components/DistributionChart.tsx`, with the user's shape from
/// step 2a: hold a finger on the chart for 180 ms, then drag to shape
/// the curve; a quick drag only probes, and a swipe still scrolls.
/// Drag on the chart to read the chance of ending either side of the
/// price under your finger.
public struct DistributionChartView: View {
    public let ranges: [RangeBin]
    public let shares: [Double]
    /// Shares per range for the narrowest and the widest shape the book's bids and asks allow.
    public let band: ([Double], [Double])?
    /// The price now.
    public let now: Double?
    @Binding public var probe: Double?
    /// The user's curve, once they have drawn one.
    public let mine: Coefficients?
    /// The market curve fitted through the shares.
    public let marketFit: Coefficients?
    /// The market's shape if the resting orders filled.
    public let after: [Double]?
    /// Called with the next user curve, or nil to remove it.
    public let onMine: (Coefficients?) -> Void
    /// Called when shaping starts and when the hand lets go.
    public let onShapingChanged: (Bool) -> Void

    /// How long the finger must rest before it shapes the curve.
    private static let holdMs: UInt64 = 180
    /// The tap dead zone: the drag starts 6 points after the touch.
    private static let deadZone: CGFloat = 6
    /// A move of more than 8 points before the hold registers cancels it.
    private static let cancelMove: CGFloat = 8
    /// Width limits: a third as wide as the market's to four times as wide.
    private static let narrowest = 1.0 / 3
    private static let widest = 4.0
    /// Sharpen limits: a fifth as tall in the middle to five times as tall.
    private static let shortest = 1.0 / 5
    private static let tallest = 5.0

    private enum Grab: Sendable {
        case body
        case left
        case right
    }

    private struct DragStart {
        var x: CGFloat
        var y: CGFloat
        let from: Coefficients
        let median: Double
        let grab: Grab
        let at: Double
        var moved: Bool
    }

    @State private var dragStart: DragStart?
    @State private var armed = false
    @State private var holdTask: Task<Void, Never>?
    @State private var pinchFrom: Coefficients?

    public init(ranges: [RangeBin], shares: [Double], band: ([Double], [Double])? = nil,
                now: Double? = nil, probe: Binding<Double?>,
                mine: Coefficients? = nil, marketFit: Coefficients? = nil,
                after: [Double]? = nil,
                onMine: @escaping (Coefficients?) -> Void = { _ in },
                onShapingChanged: @escaping (Bool) -> Void = { _ in }) {
        self.ranges = ranges; self.shares = shares; self.band = band
        self.now = now; self._probe = probe
        self.mine = mine; self.marketFit = marketFit; self.after = after
        self.onMine = onMine; self.onShapingChanged = onShapingChanged
    }

    private var plot: Plot { plotOf(ranges, shares) }

    /// The tallest density the chart draws: the market curve, the user's
    /// curve and the band. Named tallestDensity, not peak: a member
    /// called peak would shadow the global peak(_:times:) curve
    /// sharpener from Ranges.swift wherever this view calls it.
    private var tallestDensity: Double {
        var tallest = plot.marketPeak
        if let mine {
            let line = densityLine(priceCurve(mine), low: plot.low, high: plot.high)
            tallest = max(tallest, line.map(\.density).max() ?? 0)
        }
        return tallest
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            GeometryReader { geometry in
                Canvas { context, size in
                    draw(context: &context, size: size)
                }
                .overlay(
                    RoundedRectangle(cornerRadius: 12)
                        .stroke(armed ? Color.pine : Color.clear, lineWidth: 2)
                )
                .simultaneousGesture(dragGesture(width: geometry.size.width))
                .simultaneousGesture(pinchGesture)
                .sensoryFeedback(.impact(weight: .light), trigger: armed)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Probability distribution of the price at expiry")
                .accessibilityValue(accessibilitySummary)
            }
            .frame(height: 300)
            Text(readout)
                .font(.callout)
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .center)
            HStack(spacing: 16) {
                Label("Market", systemImage: "chart.bar.fill")
                if plot.bars.contains(where: \.tail) {
                    Text("Past the last strike")
                }
                if band != nil {
                    Text("Bid to ask")
                }
                if mine != nil {
                    Text("You").foregroundStyle(Color.pine)
                }
                if after != nil {
                    Text("Market with your orders").foregroundStyle(Color.pine)
                }
                Spacer()
                if mine != nil {
                    Button("Sharpen") { if let mine { sharpenShape(from: mine, times: 1.25) } }
                    Button("Flatten") { if let mine { sharpenShape(from: mine, times: 1 / 1.25) } }
                    Button("Reset") { onMine(nil) }
                }
            }
            .font(.caption)
            .foregroundStyle(.secondary)
        }
    }

    private var accessibilitySummary: String {
        ranges.enumerated().map { index, range in
            "\(range.label): \(Int((shares[index] * 100).rounded()))%"
        }.joined(separator: ", ")
    }

    private var readout: String {
        guard let curve = plot.curve else { return "Price at expiry" }
        let at = probe ?? middlePrice(ranges, shares, curve, plot.low, plot.high)
        let sides = chanceEitherSide(ranges, shares, curve, at)
        var text = "\(tryPrice(at)): \(sides.below) below, \(sides.above) above"
        if let mine, let market = marketFit.map(priceCurve) {
            let mineAbove = movedShareAtOrAbove(ranges, shares, market, priceCurve(mine), at)
            text += ". You say \(formatChance(mineAbove)) above"
        }
        return text
    }

    private func tryPrice(_ value: Double) -> String {
        (try? formatPrice(value)) ?? ""
    }

    private func price(at x: CGFloat, width: CGFloat) -> Double {
        let left: CGFloat = 8
        let right: CGFloat = 8
        let fraction = min(1, max(0, (x - left) / (width - left - right)))
        return plot.low + Double(fraction) * (plot.high - plot.low)
    }

    // MARK: - Shaping gestures

    /// A drag on the chart. The finger must rest 180 ms before it
    /// shapes the curve, so a quick drag only probes and a swipe still
    /// scrolls. Once the hold registers, the chart outlines itself and
    /// the drag shapes the curve from where it leaves the dead zone.
    private func dragGesture(width: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: 0)
            .onChanged { value in
                guard let shape = mine ?? marketFit else {
                    probe = price(at: value.location.x, width: width)
                    return
                }
                if dragStart == nil {
                    let at = price(at: value.location.x, width: width)
                    let curve = priceCurve(shape)
                    let grab: Grab = curve.cdf(at) < 0.2 ? .left : curve.cdf(at) > 0.8 ? .right : .body
                    dragStart = DragStart(
                        x: value.location.x, y: value.location.y, from: shape,
                        median: curve.quantile(0.5), grab: grab, at: at, moved: false)
                    probe = at
                    holdTask = Task { @MainActor in
                        try? await Task.sleep(nanoseconds: Self.holdMs * 1_000_000)
                        guard !Task.isCancelled, dragStart != nil else { return }
                        armed = true
                        onShapingChanged(true)
                    }
                    return
                }
                guard var start = dragStart else { return }
                let moved = hypot(value.location.x - start.x, value.location.y - start.y)
                if !armed {
                    // A move of more than 8 points before the hold
                    // registers cancels it, so a swipe still scrolls.
                    if moved > Self.cancelMove {
                        holdTask?.cancel()
                        holdTask = nil
                        dragStart = nil
                    }
                    return
                }
                if !start.moved {
                    // The drag starts 6 points after the touch.
                    guard moved > Self.deadZone else { return }
                    start.x = value.location.x
                    start.y = value.location.y
                    start.moved = true
                    dragStart = start
                    return
                }
                dragStart = start
                applyDrag(value, start: start, width: width)
            }
            .onEnded { _ in
                holdTask?.cancel()
                holdTask = nil
                dragStart = nil
                if armed {
                    armed = false
                    onShapingChanged(false)
                }
            }
    }

    private func applyDrag(_ value: DragGesture.Value, start: DragStart, width: CGFloat) {
        let left: CGFloat = 8
        let right: CGFloat = 8
        let plotWidth = width - left - right
        let span = plot.high - plot.low
        guard plotWidth > 0, span > 0 else { return }
        // Points across the chart, as a price.
        let pricePerPoint = span / Double(plotWidth)
        let dx = value.location.x - start.x
        let dy = value.location.y - start.y
        switch start.grab {
        case .body:
            // Drag sideways multiplies every price and the peak follows
            // the pointer; up is taller and narrower, down flatter and
            // wider.
            let movedPrice = Double(dx) * pricePerPoint
            let times = max(0.05, 1 + movedPrice / start.median)
            let spread = exp(max(-2, min(2, Double(dy) / 140)))
            moveShape(from: start.from, times: times, spread: spread)
        case .left, .right:
            // Grabbing an outer fifth and dragging sideways pulls that
            // tail alone; lifting a tail draws the centre toward that
            // side, pressing it down sends it back.
            let movedPrice = Double(dx) * pricePerPoint
            let side = start.grab == .left ? "left" : "right"
            guard let pulled = lean(start.from, side: side,
                                    times: max(0.2, 1 + movedPrice / start.at)) else { return }
            let rise = (Double(dy) > 0 ? 1 : -1) * max(0, abs(Double(dy)) - 12)
            let toward = (start.grab == .left ? rise : -rise) * pricePerPoint / start.median
            guard let next = tilt(pulled, side: side, times: max(0.5, 1 + toward)) else { return }
            // A tail drag never narrows the curve past a third of the
            // market's width.
            if let fit = marketFit, next[1] < Self.narrowest * fit[1] && next[1] < start.from[1] { return }
            onMine(next)
        }
    }

    /// Move the curve, clamped to a third as wide as the market's to
    /// four times as wide.
    private func moveShape(from: Coefficients, times: Double, spread: Double) {
        guard let fit = marketFit, fit.count > 1, fit[1] > 0 else {
            onMine(reshape(from, times: times, spread: spread))
            return
        }
        let now = from[1] / fit[1]
        let clamped = min(Self.widest / now, max(Self.narrowest / now, spread))
        onMine(reshape(from, times: times, spread: clamped))
    }

    /// Sharpen or flatten the curve around the same three prices,
    /// clamped to a fifth as tall in the middle to five times as tall.
    /// The web does this with a pinch held upright; on touch the pinch
    /// below narrows and widens, and these buttons sharpen and flatten.
    private func sharpenShape(from: Coefficients, times: Double) {
        guard let fit = marketFit else {
            onMine(peak(from, times: times))
            return
        }
        let tall = middleSlope(fit) / middleSlope(from)
        guard tall.isFinite, tall != 0 else {
            onMine(peak(from, times: times))
            return
        }
        onMine(peak(from, times: min(Self.tallest / tall, max(Self.shortest / tall, times))))
    }

    /// A pinch narrows or widens the curve. The web reads the fingers'
    /// positions — upright sharpens, side by side widens — but SwiftUI
    /// only reports the scale, so a pinch here always widens or
    /// narrows; sharpening is on the buttons above.
    private var pinchGesture: some Gesture {
        MagnificationGesture()
            .onChanged { scale in
                guard let shape = mine ?? marketFit else { return }
                if pinchFrom == nil {
                    pinchFrom = shape
                    onShapingChanged(true)
                }
                moveShape(from: pinchFrom!, times: 1, spread: scale)
            }
            .onEnded { _ in
                pinchFrom = nil
                onShapingChanged(false)
            }
    }

    // MARK: - Drawing

    private func draw(context: inout GraphicsContext, size: CGSize) {
        let left: CGFloat = 8
        let right: CGFloat = 8
        let top: CGFloat = 24
        let bottom: CGFloat = 28
        let axisY = size.height - bottom
        let plotWidth = size.width - left - right
        let plotHeight = axisY - top
        let span = plot.high - plot.low
        let tallest = tallestDensity
        guard span > 0, tallest > 0 else { return }
        func x(_ value: Double) -> CGFloat {
            left + CGFloat((value - plot.low) / span) * plotWidth
        }
        func y(_ density: Double) -> CGFloat {
            axisY - CGFloat(min(density, tallest) / tallest) * plotHeight
        }

        // Band: the lowest and highest density the two shapes and the estimate give each bar.
        if let band {
            for bar in plot.bars where !bar.tail {
                guard let index = ranges.firstIndex(of: bar.range) else { continue }
                let densities = [bar.density, band.0[index] / (bar.to - bar.from), band.1[index] / (bar.to - bar.from)]
                let lowest = densities.min() ?? bar.density
                let highest = densities.max() ?? bar.density
                let rect = CGRect(x: x(bar.from), y: y(highest), width: x(bar.to) - x(bar.from), height: max(1, y(lowest) - y(highest)))
                context.fill(Path(rect), with: .color(.gray.opacity(0.35)))
            }
        }

        // Bars: the chance of each price range divided by its width.
        for bar in plot.bars {
            let rect = CGRect(x: x(bar.from) + 1, y: y(bar.density), width: max(0, x(bar.to) - x(bar.from) - 2), height: max(0, axisY - y(bar.density)))
            if bar.tail {
                context.fill(Path(rect), with: .color(.pine.opacity(0.35)))
                context.stroke(Path(rect), with: .color(.pine), style: StrokeStyle(lineWidth: 1, dash: [4, 3]))
            } else {
                context.fill(Path(rect), with: .color(.pine))
            }
        }

        // The smooth curve through the bars.
        if let line = plot.line {
            var path = Path()
            for (index, bucket) in line.enumerated() {
                let point = CGPoint(x: x((bucket.lower + bucket.upper) / 2), y: y(bucket.density))
                if index == 0 { path.move(to: point) } else { path.addLine(to: point) }
            }
            context.stroke(path, with: .color(.primary), lineWidth: 1.5)
        }

        // The user's curve.
        if let mine {
            let line = densityLine(priceCurve(mine), low: plot.low, high: plot.high)
            var path = Path()
            for (index, bucket) in line.enumerated() {
                let point = CGPoint(x: x((bucket.lower + bucket.upper) / 2), y: y(bucket.density))
                if index == 0 { path.move(to: point) } else { path.addLine(to: point) }
            }
            context.stroke(path, with: .color(.pine), style: StrokeStyle(lineWidth: 2, dash: [6, 3]))
        }

        // The market's shape if the resting orders filled.
        if let after {
            var path = Path()
            for (index, range) in ranges.enumerated() {
                guard let from = range.lower, let to = range.upper,
                      index < after.count else { continue }
                let level = after[index] / (to - from)
                let point = CGPoint(x: x(from), y: y(level))
                if index == 0 { path.move(to: point) } else { path.addLine(to: point) }
                path.addLine(to: CGPoint(x: x(to), y: y(level)))
            }
            context.stroke(path, with: .color(.pine), style: StrokeStyle(lineWidth: 1.5, dash: [2, 3]))
        }

        // "Now" marker.
        if let now, now >= plot.low, now <= plot.high {
            let at = x(now)
            var dashed = Path()
            dashed.move(to: CGPoint(x: at, y: axisY))
            dashed.addLine(to: CGPoint(x: at, y: top))
            context.stroke(dashed, with: .color(.secondary), style: StrokeStyle(lineWidth: 1, dash: [5, 4]))
            let label = Text("Now \(tryPrice(now))").font(.caption).foregroundStyle(.secondary)
            context.draw(label, at: CGPoint(x: min(max(at, left + 40), size.width - right - 40), y: top - 10), anchor: .center)
        }

        // Probe line.
        if let probe, probe >= plot.low, probe <= plot.high {
            let at = x(probe)
            var line = Path()
            line.move(to: CGPoint(x: at, y: axisY))
            line.addLine(to: CGPoint(x: at, y: top))
            context.stroke(line, with: .color(.secondary), style: StrokeStyle(lineWidth: 1, dash: [2, 3]))
        }

        // Axis and edge labels.
        var axis = Path()
        axis.move(to: CGPoint(x: left, y: axisY))
        axis.addLine(to: CGPoint(x: size.width - right, y: axisY))
        context.stroke(axis, with: .color(.secondary), lineWidth: 1)
        let labelSpace: CGFloat = 64
        let every = max(1, Int(ceil(labelSpace / (plotWidth * CGFloat((plot.edges.last ?? 0) - (plot.edges.first ?? 0)) / CGFloat(span) / CGFloat(max(1, plot.edges.count - 1))))))
        for (index, edge) in plot.edges.enumerated() {
            guard index == plot.edges.count - 1 || index % every == 0 else { continue }
            let at = x(edge)
            let anchor: UnitPoint = at < 40 ? .leading : at > size.width - 40 ? .trailing : .center
            let label = Text(tryPrice(edge)).font(.caption2).foregroundStyle(.secondary)
            context.draw(label, at: CGPoint(x: at, y: size.height - 12), anchor: anchor)
        }
    }
}

extension Color {
    /// Opine's pine, as on the site.
    static let pine = Color(red: 0.13, green: 0.45, blue: 0.28)
}
