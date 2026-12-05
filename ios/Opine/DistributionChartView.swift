import SwiftUI

/// Metalog's PositionChart over prices: the market's share per range and
/// a curve fitted through it. Ported from
/// `src/components/DistributionChart.tsx`, with the user's shape from
/// step 2a and the web's Seurat styling from `src/app/globals.css`.
///
/// The shape is moved with a visible handle: a blue dot on the curve.
/// Before any shaping it pulses on the market curve's peak with the
/// hint "Drag the dot". Grabbing the dot shapes at once — no 180 ms
/// hold, because the dot itself is the affordance. A drag that starts
/// anywhere else on the chart still needs the hold, so a quick drag
/// only probes and a swipe still scrolls.
public struct DistributionChartView: View {
    public let ranges: [RangeBin]
    public let shares: [Double]
    /// Shares per range for the narrowest and the widest shape the book's bids and asks allow.
    public let band: ([Double], [Double])?
    /// The price now.
    public let now: Double?
    /// The probe price under the finger. Local state, not a binding:
    /// a probe change used to invalidate MarketView, re-rendering the
    /// whole screen per gesture event. Nothing outside the chart reads it.
    @State private var probe: Double?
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

    /// How long the finger must rest before a drag that starts off the
    /// handle shapes the curve.
    private static let holdMs: UInt64 = 180
    /// The tap dead zone: the drag starts 6 points after the touch.
    private static let deadZone: CGFloat = 6
    /// A move of more than 8 points before the hold registers cancels it.
    private static let cancelMove: CGFloat = 8
    /// The handle's hit target: the dot is small, the grab is not.
    private static let handleHit: CGFloat = 24
    /// The chart's height, shared by the drawing and the hit test.
    private static let chartHeight: CGFloat = 300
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
        /// True when the drag began on the handle: it shapes at once,
        /// with no hold, and the dot follows the finger.
        let handle: Bool
    }

    @State private var dragStart: DragStart?
    @State private var armed = false
    @State private var holdTask: Task<Void, Never>?
    @State private var pinchFrom: Coefficients?
    /// The curve in flight: while a drag is running, the shape lives
    /// here, in the chart's own state — not in the view model. A drag
    /// event then redraws only this chart; the paper, the facts, the
    /// trade panel and the P&L never hear about it. On release the
    /// shape is committed to the view model exactly once, and the
    /// trade is prepared then.
    @State private var dragMine: Coefficients?
    /// The curve the chart draws: the one in flight, else the committed one.
    private var activeMine: Coefficients? { dragMine ?? mine }
    /// The price the handle sits at. Nil means the market curve's peak;
    /// reset returns the dot there.
    @State private var handlePrice: Double?
    /// The static layer, pre-rendered: bars, band, market curve, axis.
    /// Set only when the market data or the size changes — never per
    /// gesture event.
    @State private var staticImage: UIImage?
    @Environment(\.displayScale) private var displayScale

    public init(ranges: [RangeBin], shares: [Double], band: ([Double], [Double])? = nil,
                now: Double? = nil,
                mine: Coefficients? = nil, marketFit: Coefficients? = nil,
                after: [Double]? = nil,
                onMine: @escaping (Coefficients?) -> Void = { _ in },
                onShapingChanged: @escaping (Bool) -> Void = { _ in }) {
        self.ranges = ranges; self.shares = shares; self.band = band
        self.now = now
        self.mine = mine; self.marketFit = marketFit; self.after = after
        self.onMine = onMine; self.onShapingChanged = onShapingChanged
    }

    private var plot: Plot { plotOf(ranges, shares) }

    /// The chart's y-scale: the market's peak, or the band's highest
    /// density where that is taller — the web's peak, minus the user's
    /// curve. The user's curve is left out on purpose: its peak moves
    /// with every gesture event, and a scale that moved with it would
    /// force the static layer to redraw per event. The curve is drawn
    /// on the same scale and may clip at the top edge when it is
    /// taller than the market, as the web's y() clamps it. Named
    /// chartPeak, not peak: a member called peak would shadow the
    /// global peak(_:times:) curve sharpener from Ranges.swift
    /// wherever this view calls it.
    private var chartPeak: Double {
        marketPeakWithBand(ranges: ranges, shares: shares, band: band)
    }

    /// The price at the market curve's peak — where the handle rests
    /// before any shaping.
    private var marketPeakPrice: Double {
        guard let line = plot.line,
              let peak = line.max(by: { $0.density < $1.density }) else {
            return plot.curve.map { middlePrice(ranges, shares, $0, plot.low, plot.high) }
                ?? (plot.low + plot.high) / 2
        }
        return (peak.lower + peak.upper) / 2
    }

    /// The density of a curve at a price, from its density line.
    private func densityOf(_ curve: PriceCurve, at price: Double) -> Double {
        let line = densityLine(curve, low: plot.low, high: plot.high)
        if let bucket = line.first(where: { price >= $0.lower && price < $0.upper }) {
            return bucket.density
        }
        return line.min(by: {
            abs(($0.lower + $0.upper) / 2 - price) < abs(($1.lower + $1.upper) / 2 - price)
        })?.density ?? 0
    }

    /// A chart point for a price and a density, in the frame's coordinates.
    private func point(price: Double, density: Double, width: CGFloat, height: CGFloat) -> CGPoint {
        let left: CGFloat = 8
        let right: CGFloat = 8
        let top: CGFloat = 24
        let bottom: CGFloat = 28
        let axisY = height - bottom
        let span = plot.high - plot.low
        guard span > 0, chartPeak > 0 else { return CGPoint(x: left, y: axisY) }
        let x = left + CGFloat((price - plot.low) / span) * (width - left - right)
        let y = axisY - CGFloat(min(density, chartPeak) / chartPeak) * (axisY - top)
        return CGPoint(x: x, y: y)
    }

    /// Where the handle dot sits: the grabbed price on the active curve.
    private func handleCenter(width: CGFloat, height: CGFloat) -> CGPoint? {
        guard let shape = activeMine ?? marketFit else { return nil }
        let price = handlePrice ?? marketPeakPrice
        let curve = priceCurve(shape)
        return point(price: price, density: densityOf(curve, at: price), width: width, height: height)
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            GeometryReader { geometry in
                let size = CGSize(width: geometry.size.width, height: Self.chartHeight)
                let key = StaticKey(ranges: ranges, shares: shares,
                                    bandLow: band?.0, bandHigh: band?.1,
                                    now: now, after: after,
                                    width: size.width, height: size.height)
                ZStack {
                    if let staticImage {
                        Image(uiImage: staticImage)
                            .resizable()
                    }
                    Canvas { context, size in
                        // Before the first image lands, the live Canvas
                        // draws the static layer too, so the first frame
                        // is never an empty chart.
                        if staticImage == nil {
                            drawStaticChart(context: &context, size: size,
                                            ranges: ranges, shares: shares, band: band, now: now, after: after)
                        }
                        drawLive(context: &context, size: size)
                    }
                    // The pre-shape pulse: its own tiny overlay view, so the
                    // ring's animation never redraws the chart Canvas.
                    if activeMine == nil,
                       let center = handleCenter(width: geometry.size.width, height: Self.chartHeight) {
                        ZStack {
                            PulseRingView()
                                .frame(width: 56, height: 56)
                                .position(x: center.x, y: center.y)
                            Text("Drag the dot")
                                .font(.caption)
                                .foregroundStyle(OpineTheme.muted)
                                .position(
                                    x: min(max(center.x, 8 + 44), geometry.size.width - 8 - 44),
                                    y: center.y + (center.y < 64 ? 26 : -24))
                        }
                        .frame(width: geometry.size.width, height: Self.chartHeight)
                    }
                }
                .overlay(
                    Rectangle()
                        .stroke(armed ? OpineTheme.blue : Color.clear, lineWidth: 2)
                )
                .simultaneousGesture(dragGesture(width: geometry.size.width))
                .simultaneousGesture(pinchGesture)
                .sensoryFeedback(.impact(weight: .light), trigger: armed)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Probability distribution of the price at expiry")
                .accessibilityValue(accessibilitySummary)
                .onAppear { renderStatic(size: size) }
                .onChange(of: key) { _, _ in renderStatic(size: size) }
            }
            .frame(height: Self.chartHeight)
            Text(readout)
                .font(.callout)
                .fontWeight(.semibold)
                .foregroundStyle(OpineTheme.ink)
                .frame(maxWidth: .infinity, alignment: .center)
            legend
        }
        .onChange(of: mine) { _, newValue in
            // Reset returns the dot to the market curve's peak.
            if newValue == nil { handlePrice = nil }
        }
    }

    /// The legend, as the web's `.distribution-legend`: the market's
    /// dots, the tail's dashed outline, the band's ink chip, the blue
    /// line for "You", and Reset as a dotted-underline word. Every
    /// label is one colour — muted — and the swatches keep theirs.
    /// The labels are short ("Tail", "Bid–ask") and the row is a flow:
    /// each item keeps its swatch with its text and wraps as a whole
    /// unit, so no label ever breaks mid-word on a narrow phone.
    private var legend: some View {
        FlowLayout(spacing: 18, lineSpacing: 6) {
            legendItem(swatch: { MarketSwatch() }, text: "Market")
            if plot.bars.contains(where: \.tail) {
                legendItem(swatch: { TailSwatch() }, text: "Tail")
            }
            if band != nil {
                legendItem(swatch: { BandSwatch() }, text: "Bid–ask")
            }
            if after != nil {
                legendItem(swatch: { CurveSwatch(dashed: true) }, text: "Market with your orders")
            }
            if mine != nil {
                legendItem(swatch: { CurveSwatch() }, text: "You")
            }
            if mine != nil {
                Button("Sharpen") { if let mine { sharpenShape(from: mine, times: 1.25) } }
                    .dottedLink
                Button("Flatten") { if let mine { sharpenShape(from: mine, times: 1 / 1.25) } }
                    .dottedLink
                Button("Reset") { onMine(nil) }
                    .dottedLink
            }
        }
        .font(.caption)
        .foregroundStyle(OpineTheme.muted)
    }

    /// One legend item: its swatch stays with its text, and the pair
    /// never breaks mid-word — the flow layout wraps whole items.
    private func legendItem<Swatch: View>(@ViewBuilder swatch: () -> Swatch, text: String) -> some View {
        HStack(spacing: 6) {
            swatch()
            Text(text)
        }
        .fixedSize(horizontal: true, vertical: false)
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
        if let mine = activeMine, let market = marketFit.map(priceCurve) {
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

    /// A drag on the chart. Grabbing the handle shapes at once. Any
    /// other drag must rest 180 ms before it shapes the curve, so a
    /// quick drag only probes and a swipe still scrolls. Once the hold
    /// registers, the chart outlines itself and the drag shapes the
    /// curve from where it leaves the dead zone.
    private func dragGesture(width: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: 0)
            .onChanged { value in
                if dragStart == nil {
                    let at = price(at: value.location.x, width: width)
                    // The handle: a visible dot on the curve. Grabbing
                    // it shapes at once — no hold, because the dot
                    // itself is the affordance.
                    if let shape = activeMine ?? marketFit,
                       let center = handleCenter(width: width, height: Self.chartHeight),
                       hypot(value.location.x - center.x, value.location.y - center.y) <= Self.handleHit {
                        let curve = priceCurve(shape)
                        let grabbed = handlePrice ?? marketPeakPrice
                        let grab: Grab = curve.cdf(grabbed) < 0.2 ? .left
                            : curve.cdf(grabbed) > 0.8 ? .right : .body
                        dragStart = DragStart(
                            x: value.location.x, y: value.location.y, from: shape,
                            median: curve.quantile(0.5), grab: grab, at: grabbed,
                            moved: false, handle: true)
                        probe = grabbed
                        armed = true
                        onShapingChanged(true)
                        return
                    }
                    guard let shape = activeMine ?? marketFit else {
                        probe = at
                        return
                    }
                    let curve = priceCurve(shape)
                    let grab: Grab = curve.cdf(at) < 0.2 ? .left : curve.cdf(at) > 0.8 ? .right : .body
                    dragStart = DragStart(
                        x: value.location.x, y: value.location.y, from: shape,
                        median: curve.quantile(0.5), grab: grab, at: at, moved: false, handle: false)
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
                // The drag is over: commit the shape in flight to the
                // view model exactly once, so the trade is prepared
                // now — not once per gesture event.
                if let committed = dragMine {
                    dragMine = nil
                    onMine(committed)
                }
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
        // The readout and the handle follow the finger while shaping.
        let fingerPrice = price(at: value.location.x, width: width)
        probe = fingerPrice
        if start.handle {
            handlePrice = fingerPrice
        }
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
            dragMine = next
        }
    }

    /// Move the curve, clamped to a third as wide as the market's to
    /// four times as wide. While dragging this only moves the shape in
    /// flight; the view model hears about it on release.
    private func moveShape(from: Coefficients, times: Double, spread: Double) {
        guard let fit = marketFit, fit.count > 1, fit[1] > 0 else {
            dragMine = reshape(from, times: times, spread: spread)
            return
        }
        let now = from[1] / fit[1]
        let clamped = min(Self.widest / now, max(Self.narrowest / now, spread))
        dragMine = reshape(from, times: times, spread: clamped)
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
                guard let shape = activeMine ?? marketFit else { return }
                if pinchFrom == nil {
                    pinchFrom = shape
                    onShapingChanged(true)
                }
                moveShape(from: pinchFrom!, times: 1, spread: scale)
            }
            .onEnded { _ in
                if let committed = dragMine {
                    dragMine = nil
                    onMine(committed)
                }
                pinchFrom = nil
                onShapingChanged(false)
            }
    }

    // MARK: - Drawing

    /// What moves with the finger: the user's curve, the probe line and
    /// the handle dot. This is the only Canvas that redraws per gesture
    /// event, and it draws only these three things, on the same scale
    /// as the static layer. Everything else lives in the pre-rendered
    /// image (see renderStatic).
    private func drawLive(context: inout GraphicsContext, size: CGSize) {
        let left: CGFloat = 8
        let right: CGFloat = 8
        let top: CGFloat = 24
        let bottom: CGFloat = 28
        let axisY = size.height - bottom
        let plotWidth = size.width - left - right
        let plotHeight = axisY - top
        let span = plot.high - plot.low
        guard span > 0, chartPeak > 0 else { return }
        func x(_ value: Double) -> CGFloat {
            left + CGFloat((value - plot.low) / span) * plotWidth
        }
        func y(_ density: Double) -> CGFloat {
            axisY - CGFloat(min(density, chartPeak) / chartPeak) * plotHeight
        }

        // The user's curve, in blue — the one in flight while dragging.
        if let mine = activeMine {
            let line = densityLine(priceCurve(mine), low: plot.low, high: plot.high)
            var path = Path()
            for (index, bucket) in line.enumerated() {
                let point = CGPoint(x: x((bucket.lower + bucket.upper) / 2), y: y(bucket.density))
                if index == 0 { path.move(to: point) } else { path.addLine(to: point) }
            }
            context.stroke(path, with: .color(OpineTheme.blue), lineWidth: 2.8)
        }

        // Probe line, ink at half strength.
        if let probe, probe >= plot.low, probe <= plot.high {
            let at = x(probe)
            var line = Path()
            line.move(to: CGPoint(x: at, y: axisY))
            line.addLine(to: CGPoint(x: at, y: top))
            context.stroke(line, with: .color(OpineTheme.ink.opacity(0.5)), lineWidth: 1)
        }

        // The handle: a blue dot on the active curve, with a paper rim.
        // Its pulse ring lives in its own overlay view, so the pulse
        // never redraws this canvas.
        if (activeMine ?? marketFit) != nil,
           let center = handleCenter(width: size.width, height: size.height) {
            let dot = Path(ellipseIn: CGRect(x: center.x - 8, y: center.y - 8, width: 16, height: 16))
            context.fill(dot, with: .color(OpineTheme.blue))
            context.stroke(dot, with: .color(OpineTheme.surface), lineWidth: 2)
        }
    }

    /// Render the static layer into an image. Called on appear and
    /// when the static key changes — a market tick, a new expiry, a
    /// resize — never per gesture event.
    private func renderStatic(size: CGSize) {
        guard size.width > 0, size.height > 0 else { return }
        let content = StaticChartCanvas(
            ranges: ranges, shares: shares, band: band, now: now, after: after
        ).frame(width: size.width, height: size.height)
        let renderer = ImageRenderer(content: content)
        renderer.scale = displayScale
        if let image = renderer.uiImage {
            staticImage = image
        }
    }
}

/// What the static layer is drawn from. The image is re-rendered only
/// when this changes — a market tick, a new expiry, a resize — never
/// per gesture event. The user's curve is deliberately absent: it
/// moves with the finger.
private struct StaticKey: Equatable, Sendable {
    var ranges: [RangeBin]
    var shares: [Double]
    var bandLow: [Double]?
    var bandHigh: [Double]?
    var now: Double?
    var after: [Double]?
    var width: CGFloat
    var height: CGFloat
}

/// The static layer as a view, so it can be rendered once into an
/// image. It holds only market data — no gesture state.
private struct StaticChartCanvas: View {
    let ranges: [RangeBin]
    let shares: [Double]
    let band: ([Double], [Double])?
    let now: Double?
    let after: [Double]?

    var body: some View {
        Canvas { context, size in
            drawStaticChart(context: &context, size: size,
                            ranges: ranges, shares: shares, band: band, now: now, after: after)
        }
    }
}

/// The chart's y-scale from the market picture alone: the market's
/// peak, or the band's highest density where that is taller. The
/// user's curve is not part of it — its peak moves with the finger.
private func marketPeakWithBand(ranges: [RangeBin], shares: [Double], band: ([Double], [Double])?) -> Double {
    let plot = plotOf(ranges, shares)
    var peak = plot.marketPeak
    if let band {
        for bar in plot.bars where !bar.tail {
            guard let index = ranges.firstIndex(of: bar.range) else { continue }
            let width = bar.to - bar.from
            guard width > 0 else { continue }
            peak = max(peak, band.0[index] / width, band.1[index] / width)
        }
    }
    return peak
}

/// The parts of the chart that move only when the market moves: the
/// band, the dotted bars, the market curve, the after-shape, the Now
/// marker, the axis and the labels. Drawn once per market-data change
/// into an image (see renderStatic); never per gesture event.
private func drawStaticChart(context: inout GraphicsContext, size: CGSize,
                             ranges: [RangeBin], shares: [Double],
                             band: ([Double], [Double])?, now: Double?, after: [Double]?) {
    let plot = plotOf(ranges, shares)
    let peak = marketPeakWithBand(ranges: ranges, shares: shares, band: band)
    let left: CGFloat = 8
    let right: CGFloat = 8
    let top: CGFloat = 24
    let bottom: CGFloat = 28
    let axisY = size.height - bottom
    let plotWidth = size.width - left - right
    let plotHeight = axisY - top
    let span = plot.high - plot.low
    guard span > 0, peak > 0 else { return }
    func x(_ value: Double) -> CGFloat {
        left + CGFloat((value - plot.low) / span) * plotWidth
    }
    func y(_ density: Double) -> CGFloat {
        axisY - CGFloat(min(density, peak) / peak) * plotHeight
    }

    // Band: the lowest and highest density the two shapes and the estimate give each bar.
    if let band {
        for bar in plot.bars where !bar.tail {
            guard let index = ranges.firstIndex(of: bar.range) else { continue }
            let densities = [bar.density, band.0[index] / (bar.to - bar.from), band.1[index] / (bar.to - bar.from)]
            let lowest = densities.min() ?? bar.density
            let highest = densities.max() ?? bar.density
            let rect = CGRect(x: x(bar.from), y: y(highest), width: x(bar.to) - x(bar.from), height: max(1, y(lowest) - y(highest)))
            context.fill(Path(rect), with: .color(OpineTheme.ink.opacity(0.2)))
        }
    }

    // Bars: the chance of each price range divided by its width,
    // printed as the web's dots, clipped to each bar. Tail bars get
    // the same dots fainter, inside a dashed rust outline.
    for bar in plot.bars {
        let rect = CGRect(x: x(bar.from) + 1, y: y(bar.density), width: max(0, x(bar.to) - x(bar.from) - 2), height: max(0, axisY - y(bar.density)))
        context.drawLayer { layer in
            layer.clip(to: Path(rect))
            drawDotPattern(context: &layer, in: rect, alpha: bar.tail ? 0.45 : 1)
        }
        if bar.tail {
            context.stroke(Path(rect), with: .color(OpineTheme.tailStroke),
                           style: StrokeStyle(lineWidth: 1, dash: [3, 2]))
        }
    }

    // The smooth curve through the bars, in rust.
    if let line = plot.line {
        var path = Path()
        for (index, bucket) in line.enumerated() {
            let point = CGPoint(x: x((bucket.lower + bucket.upper) / 2), y: y(bucket.density))
            if index == 0 { path.move(to: point) } else { path.addLine(to: point) }
        }
        context.stroke(path, with: .color(OpineTheme.cta), lineWidth: 2.2)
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
        context.stroke(path, with: .color(OpineTheme.blue), style: StrokeStyle(lineWidth: 1.6, dash: [5, 3]))
    }

    // "Now" marker, in accent.
    if let now, now >= plot.low, now <= plot.high {
        let at = x(now)
        var dashed = Path()
        dashed.move(to: CGPoint(x: at, y: axisY))
        dashed.addLine(to: CGPoint(x: at, y: top))
        context.stroke(dashed, with: .color(OpineTheme.accent), lineWidth: 2)
        let label = Text("Now \((try? formatPrice(now)) ?? "")").font(.caption).fontWeight(.semibold).foregroundStyle(OpineTheme.accent)
        context.draw(label, at: CGPoint(x: min(max(at, left + 40), size.width - right - 40), y: top - 10), anchor: .center)
    }

    // Axis and edge labels.
    var axis = Path()
    axis.move(to: CGPoint(x: left, y: axisY))
    axis.addLine(to: CGPoint(x: size.width - right, y: axisY))
    context.stroke(axis, with: .color(OpineTheme.axis), lineWidth: 1)
    let labelSpace: CGFloat = 64
    let every = max(1, Int(ceil(labelSpace / (plotWidth * CGFloat((plot.edges.last ?? 0) - (plot.edges.first ?? 0)) / CGFloat(span) / CGFloat(max(1, plot.edges.count - 1))))))
    for (index, edge) in plot.edges.enumerated() {
        guard index == plot.edges.count - 1 || index % every == 0 else { continue }
        let at = x(edge)
        let anchor: UnitPoint = at < 40 ? .leading : at > size.width - 40 ? .trailing : .center
        let label = Text((try? formatPrice(edge)) ?? "").font(.caption2).foregroundStyle(OpineTheme.muted)
        context.draw(label, at: CGPoint(x: at, y: size.height - 12), anchor: anchor)
    }
}

/// The pre-shape pulse: a ring that grows and fades on the handle. It
/// is its own tiny view and animates alone — the chart Canvas never
/// redraws for it. Skipped under Reduce Motion, as before.
private struct PulseRingView: View {
    @State private var radius: CGFloat = 11
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Circle()
            .stroke(OpineTheme.blue.opacity(0.45 * (1 - (radius - 11) / 10)), lineWidth: 2)
            .frame(width: radius * 2, height: radius * 2)
            .onAppear {
                guard !reduceMotion else { return }
                withAnimation(.easeInOut(duration: 1.4).repeatForever(autoreverses: false)) {
                    radius = 21
                }
            }
            .accessibilityHidden(true)
    }
}

/// A quiet word that acts: muted text with a dotted underline, as the
/// web's Reset. One colour with the rest of the legend — the swatches
/// keep theirs, the text does not vary.
private extension Button {
    var dottedLink: some View {
        self.font(.caption)
            .foregroundStyle(OpineTheme.muted)
            .underline(pattern: .dot)
    }
}
