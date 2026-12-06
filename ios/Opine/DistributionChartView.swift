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
/// only probes and a swipe still scrolls. Three anchors sit on the
/// curve — each tail and the middle — and a tap on one shows a handle
/// through it: pull an end longer or shorter, or turn it, to lean or
/// stretch the curve that way. The dot-drag stays exactly as it is;
/// the anchors are an additional way in, not a replacement.
public struct DistributionChartView: View {
    public let ranges: [RangeBin]
    public let shares: [Double]
    /// Shares per range for the narrowest and the widest shape the book's bids and asks allow.
    public let band: ([Double], [Double])?
    /// The price now.
    public let now: Double?
    /// The probe price under the finger, shared with the P&L chart
    /// through the view model: one line, read and moved by both.
    public let probe: Double?
    /// Move the shared probe line.
    public let onProbe: (Double?) -> Void
    /// The chart's price span, fixed by the first curve over these
    /// strikes, passed back in so the axis and labels do not move on
    /// live ticks.
    public let frame: (low: Double, high: Double)?
    /// Where the prepared trade ends in profit, for the breakeven marks.
    public let regions: [ProfitRegion]?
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

    /// The three places a curve is held by: each tail and the middle.
    /// A tap picks one, and a handle appears through it.
    private enum Anchor: String, Sendable {
        case left
        case body
        case right
    }

    /// One anchor's place on the drawing: its price, its screen point,
    /// and the line's direction there, for a tail's handle to lie along.
    private struct AnchorPoint {
        let anchor: Anchor
        let price: Double
        let point: CGPoint
        let slope: CGFloat
    }

    /// The picked anchor and its handle: the vector, in the drawing's
    /// points, from the anchor to the handle's outer end.
    private struct PickedHandle {
        let anchor: Anchor
        var dx: CGFloat
        var dy: CGFloat
        /// While an end is pulled: where the hand is, so that end stays
        /// under it as the curve moves.
        var tip: CGPoint?
        var inner: Bool
    }

    /// A handle pull in progress: the shape it started from, the
    /// anchor, its screen point, and the vector the hand started from.
    private struct Handling {
        let from: Coefficients
        let anchor: Anchor
        let ax: CGFloat
        let ay: CGFloat
        let v0x: CGFloat
        let v0y: CGFloat
        let inner: Bool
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
        /// The anchor the press landed on, if any.
        let on: Anchor?
    }

    @State private var dragStart: DragStart?
    @State private var armed = false
    @State private var holdTask: Task<Void, Never>?
    @State private var pinchFrom: Coefficients?
    /// The picked anchor and its handle, if any.
    @State private var picked: PickedHandle?
    /// A handle pull in progress, if any.
    @State private var handling: Handling?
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
                probe: Double? = nil, onProbe: @escaping (Double?) -> Void = { _ in },
                frame: (low: Double, high: Double)? = nil,
                regions: [ProfitRegion]? = nil,
                onMine: @escaping (Coefficients?) -> Void = { _ in },
                onShapingChanged: @escaping (Bool) -> Void = { _ in }) {
        self.ranges = ranges; self.shares = shares; self.band = band
        self.now = now
        self.mine = mine; self.marketFit = marketFit; self.after = after
        self.probe = probe; self.onProbe = onProbe
        self.frame = frame; self.regions = regions
        self.onMine = onMine; self.onShapingChanged = onShapingChanged
    }

    private var plot: Plot { plotOf(ranges, shares, frame: frame) }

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
        marketPeakWithBand(ranges: ranges, shares: shares, band: band, frame: frame)
    }

    /// The price at the market curve's peak — where the handle rests
    /// before any shaping. Read between the density steps, from the
    /// tallest step and the two beside it, so the dot glides instead of
    /// jumping a whole step at a time.
    private var marketPeakPrice: Double {
        guard let line = plot.line, !line.isEmpty else {
            return plot.curve.map { middlePrice(ranges, shares, $0, plot.low, plot.high) }
                ?? (plot.low + plot.high) / 2
        }
        return summit(of: line)
    }

    /// The peak of a density line, read between steps: the tallest
    /// step's midpoint, moved toward the taller neighbour by the
    /// parabola through the three densities around it.
    private func summit(of line: [(lower: Double, upper: Double, density: Double)]) -> Double {
        let topAt = line.enumerated().max(by: { $0.element.density < $1.element.density })!.offset
        let a = line[max(0, topAt - 1)].density
        let b = line[topAt].density
        let c = line[min(line.count - 1, topAt + 1)].density
        let wide = line[topAt].upper - line[topAt].lower
        let bend = a - 2 * b + c
        let midpoint = (line[topAt].lower + line[topAt].upper) / 2
        guard bend < 0 else { return midpoint }
        return midpoint + max(-0.5, min(0.5, (a - c) / (2 * bend))) * wide
    }

    /// Anchors sit on the line the hand shapes: the person's own once
    /// drawn, the market's until then. The tails sit at the 10% and 90%
    /// prices, the body at the peak — read between steps, so it glides.
    private func anchors(width: CGFloat, height: CGFloat) -> [Anchor: AnchorPoint]? {
        guard let shape = activeMine ?? marketFit else { return nil }
        let curve = priceCurve(shape)
        let line = densityLine(curve, low: plot.low, high: plot.high)
        guard !line.isEmpty else { return nil }
        func on(_ anchor: Anchor, _ price: Double) -> AnchorPoint {
            let index = max(0, line.firstIndex(where: { $0.upper >= price }) ?? line.count - 1)
            let here = line[index]
            let next = line[min(line.count - 1, index + 3)]
            let before = line[max(0, index - 3)]
            // The line's direction here on screen, for a tail's handle to lie along.
            let slope = atan2(
                point(price: next.upper, density: min(next.density, chartPeak), width: width, height: height).y
                    - point(price: before.lower, density: min(before.density, chartPeak), width: width, height: height).y,
                point(price: next.upper, density: next.density, width: width, height: height).x
                    - point(price: before.lower, density: before.density, width: width, height: height).x)
            return AnchorPoint(anchor: anchor, price: price,
                               point: point(price: price, density: min(here.density, chartPeak), width: width, height: height),
                               slope: slope)
        }
        let clamped = { (price: Double) in min(max(price, plot.low), plot.high) }
        let placed = on(.body, summit(of: line))
        let body = AnchorPoint(anchor: .body, price: placed.price,
                               point: CGPoint(x: point(price: placed.price, density: 0, width: width, height: height).x,
                                              y: placed.point.y),
                               slope: 0)
        return [
            .left: on(.left, clamped(curve.quantile(0.1))),
            .body: body,
            .right: on(.right, clamped(curve.quantile(0.9))),
        ]
    }

    /// The anchor a press landed on, if it landed within 28 points of one.
    private func anchorNear(_ location: CGPoint, width: CGFloat, height: CGFloat) -> Anchor? {
        guard let anchors = anchors(width: width, height: height) else { return nil }
        let nearest = anchors.values.min(by: {
            hypot($0.point.x - location.x, $0.point.y - location.y)
                < hypot($1.point.x - location.x, $1.point.y - location.y)
        })
        guard let nearest,
              hypot(nearest.point.x - location.x, nearest.point.y - location.y) <= 28 else { return nil }
        return nearest.anchor
    }

    /// The handle's two ends, from the picked anchor and its stored
    /// vector — or from the hand, while an end is pulled.
    private func handleEnds(width: CGFloat, height: CGFloat) -> (anchor: AnchorPoint, ends: [CGPoint])? {
        guard let picked, let anchor = anchors(width: width, height: height)?[picked.anchor] else { return nil }
        let reach: (dx: CGFloat, dy: CGFloat)
        if let tip = picked.tip {
            let sign: CGFloat = picked.inner ? -1 : 1
            reach = ((tip.x - anchor.point.x) * sign, (tip.y - anchor.point.y) * sign)
        } else {
            reach = (picked.dx, picked.dy)
        }
        return (anchor, [
            CGPoint(x: anchor.point.x + reach.dx, y: anchor.point.y + reach.dy),
            CGPoint(x: anchor.point.x - reach.dx, y: anchor.point.y - reach.dy),
        ])
    }

    /// Letting go of an anchor, tapped or dragged, shows its handle
    /// where the anchor now is. Letting go anywhere else puts it away.
    private func tapAnchor(_ anchor: Anchor?, width: CGFloat, height: CGFloat) {
        guard let anchor, let anchors = anchors(width: width, height: height),
              let placed = anchors[anchor] else {
            picked = nil
            return
        }
        // A long handle is a long lever: the same move of the hand turns it less.
        let reach: CGFloat = anchor == .body ? 96 : 68
        let out: CGFloat = anchor == .left ? -1 : 1
        picked = PickedHandle(anchor: anchor,
                              dx: cos(placed.slope) * reach * out,
                              dy: sin(placed.slope) * reach * out,
                              tip: nil, inner: false)
    }

    /// Pulling a handle's end. Longer or shorter: the middle flatter or
    /// sharper, a tail reaching further or pulled in. Turned: the middle
    /// leans toward the raised end, a tail draws the centre toward itself.
    private func pullHandle(_ location: CGPoint) {
        guard let grab = handling else { return }
        let v = (dx: location.x - grab.ax, dy: location.y - grab.ay)
        let long = hypot(v.dx, v.dy)
        guard long >= 24 else { return }
        let v0Long = hypot(grab.v0x, grab.v0y)
        guard v0Long > 0 else { return }
        let ratio = min(4, max(0.25, long / v0Long))
        var turn = atan2(-v.dy, v.dx) - atan2(-grab.v0y, grab.v0x)
        turn = max(-1.2, min(1.2, atan2(sin(turn), cos(turn))))
        var next: Coefficients?
        if grab.anchor == .body {
            // The peak moves toward the raised end: the tail behind it
            // stretches out, and the median stays put. A lean that would
            // not be a valid curve is not drawn: the curve waits where it
            // was, it never drops the lean and hops back.
            next = lean(sharpened(grab.from, times: pow(ratio, -0.2)),
                        side: turn >= 0 ? "left" : "right",
                        times: exp(-0.12 * turn))
        } else {
            let out: Double = grab.anchor == .right ? 1 : -1
            let side = grab.anchor == .right ? "right" : "left"
            let pulled = lean(grab.from, side: side, times: pow(ratio, 0.03 * out))
            next = pulled.flatMap { tilt($0, side: side, times: max(0.5, 1 + out * turn * 0.03)) }
            // A tail pull never narrows the curve past a third of the
            // market's width.
            if let candidate = next, let fit = marketFit,
               candidate[1] < Self.narrowest * fit[1] && candidate[1] < grab.from[1] {
                next = nil
            }
        }
        if let next { dragMine = next }
        // The handle is drawn as long as it was pulled, within reason, so its end stays near the hand.
        let shown = min(190, max(48, long)) / long * (grab.inner ? -1 : 1)
        picked = PickedHandle(anchor: grab.anchor, dx: v.dx * shown, dy: v.dy * shown,
                              tip: location, inner: grab.inner)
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
                                    frameLow: frame?.low, frameHigh: frame?.high,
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
    /// curve from where it leaves the dead zone. A tap on one of the
    /// three anchors shows its handle; a tap anywhere else puts the
    /// handle away. Grabbing a handle's knob pulls that end.
    private func dragGesture(width: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: 0)
            .onChanged { value in
                // A handle pull owns the gesture until the hand lifts.
                if handling != nil {
                    pullHandle(value.location)
                    return
                }
                if dragStart == nil {
                    // A handle's knob, grabbed first: the handle is the
                    // affordance, so it shapes at once, with no hold.
                    if let ends = handleEnds(width: width, height: Self.chartHeight),
                       let picked, let shape = activeMine ?? marketFit {
                        for (index, end) in ends.ends.enumerated()
                            where hypot(value.location.x - end.x, value.location.y - end.y) <= 20 {
                            let inner = index == 1
                            handling = Handling(
                                from: shape, anchor: ends.anchor.anchor,
                                ax: ends.anchor.point.x, ay: ends.anchor.point.y,
                                v0x: inner ? -picked.dx : picked.dx,
                                v0y: inner ? -picked.dy : picked.dy,
                                inner: inner)
                            onShapingChanged(true)
                            return
                        }
                    }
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
                            moved: false, handle: true,
                            on: anchorNear(value.location, width: width, height: Self.chartHeight))
                        onProbe(grabbed)
                        armed = true
                        onShapingChanged(true)
                        return
                    }
                    guard let shape = activeMine ?? marketFit else {
                        onProbe(at)
                        return
                    }
                    let curve = priceCurve(shape)
                    let grab: Grab = curve.cdf(at) < 0.2 ? .left : curve.cdf(at) > 0.8 ? .right : .body
                    dragStart = DragStart(
                        x: value.location.x, y: value.location.y, from: shape,
                        median: curve.quantile(0.5), grab: grab, at: at, moved: false, handle: false,
                        on: anchorNear(value.location, width: width, height: Self.chartHeight))
                    onProbe(at)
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
                    // The handle steps aside while the line itself is dragged.
                    picked = nil
                    return
                }
                dragStart = start
                applyDrag(value, start: start, width: width)
            }
            .onEnded { _ in
                holdTask?.cancel()
                holdTask = nil
                // Letting go of a handle's end keeps the handle where the
                // anchor now is, and commits the shape in flight.
                if handling != nil {
                    handling = nil
                    if let picked {
                        self.picked = PickedHandle(anchor: picked.anchor, dx: picked.dx, dy: picked.dy,
                                                   tip: nil, inner: false)
                    }
                    if let committed = dragMine {
                        dragMine = nil
                        onMine(committed)
                    }
                    onShapingChanged(false)
                    return
                }
                let tappedAnchor = dragStart?.on
                let wasTap = dragStart?.moved == false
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
                // The finger lifts: the probe line goes away, the
                // breakeven marks come back, and the reading returns to
                // the market's middle price.
                onProbe(nil)
                // A tap on an anchor shows its handle; a tap anywhere
                // else puts the handle away.
                if wasTap {
                    tapAnchor(tappedAnchor, width: width, height: Self.chartHeight)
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
        onProbe(fingerPrice)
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
    /// A handle pull sharpens through here too.
    private func sharpened(_ from: Coefficients, times: Double) -> Coefficients {
        guard let fit = marketFit else {
            return peak(from, times: times)
        }
        let tall = middleSlope(fit) / middleSlope(from)
        guard tall.isFinite, tall != 0 else {
            return peak(from, times: times)
        }
        return peak(from, times: min(Self.tallest / tall, max(Self.shortest / tall, times)))
    }

    /// Sharpen or flatten the curve around the same three prices.
    private func sharpenShape(from: Coefficients, times: Double) {
        onMine(sharpened(from, times: times))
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

    /// What moves with the finger: the user's curve, the anchors and
    /// their handle, the breakeven marks, the probe line and the handle
    /// dot. This is the only Canvas that redraws per gesture event, and
    /// it draws only these things, on the same scale as the static
    /// layer. Everything else lives in the pre-rendered image (see
    /// renderStatic).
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

        // Anchors: the three places the curve is held by. Paper-filled
        // with a blue ring, solid blue once picked — as the web draws them.
        if let anchors = anchors(width: size.width, height: size.height) {
            for anchor in anchors.values {
                let isPicked = picked?.anchor == anchor.anchor
                let circle = Path(ellipseIn: CGRect(x: anchor.point.x - 5, y: anchor.point.y - 5, width: 10, height: 10))
                context.fill(circle, with: .color((isPicked ? OpineTheme.blue : OpineTheme.surface)
                    .opacity(isPicked ? 1 : 0.55)))
                context.stroke(circle, with: .color(OpineTheme.blue.opacity(isPicked ? 1 : 0.55)), lineWidth: 2)
            }
        }

        // The handle: a blue line through the picked anchor, with a knob
        // at each end.
        if let ends = handleEnds(width: size.width, height: size.height) {
            var line = Path()
            line.move(to: ends.ends[0])
            line.addLine(to: ends.ends[1])
            context.stroke(line, with: .color(OpineTheme.blue), lineWidth: 1.4)
            for end in ends.ends {
                let knob = Path(ellipseIn: CGRect(x: end.x - 6, y: end.y - 6, width: 12, height: 12))
                context.fill(knob, with: .color(OpineTheme.blue))
            }
        }

        // Breakeven prices: dashed green verticals at the profit
        // regions' boundaries, while no probe is active and a trade is
        // prepared.
        if probe == nil, let regions {
            for region in regions {
                for boundary in [region.from, region.to] {
                    guard let boundary, boundary > plot.low, boundary < plot.high else { continue }
                    var mark = Path()
                    mark.move(to: CGPoint(x: x(boundary), y: axisY))
                    mark.addLine(to: CGPoint(x: x(boundary), y: top))
                    context.stroke(mark, with: .color(OpineTheme.win.opacity(0.8)),
                                   style: StrokeStyle(lineWidth: 1, dash: [3, 4]))
                }
            }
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
            ranges: ranges, shares: shares, band: band, now: now, after: after,
            frame: frame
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
    var frameLow: Double?
    var frameHigh: Double?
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
    let frame: (low: Double, high: Double)?

    var body: some View {
        Canvas { context, size in
            drawStaticChart(context: &context, size: size,
                            ranges: ranges, shares: shares, band: band, now: now, after: after,
                            frame: frame)
        }
    }
}

/// The chart's y-scale from the market picture alone: the market's
/// peak, or the band's highest density where that is taller. The
/// user's curve is not part of it — its peak moves with the finger.
private func marketPeakWithBand(ranges: [RangeBin], shares: [Double], band: ([Double], [Double])?,
                                frame: (low: Double, high: Double)? = nil) -> Double {
    let plot = plotOf(ranges, shares, frame: frame)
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
                             band: ([Double], [Double])?, now: Double?, after: [Double]?,
                             frame: (low: Double, high: Double)? = nil) {
    let plot = plotOf(ranges, shares, frame: frame)
    let peak = marketPeakWithBand(ranges: ranges, shares: shares, band: band, frame: frame)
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
