import SwiftUI

/// Metalog's PositionChart over prices: the market's share per range and
/// a curve fitted through it. Ported from
/// `src/components/DistributionChart.tsx`, read-only: no user curve, no
/// trade panel in v1. Drag on the chart to read the chance of ending
/// either side of the price under your finger.
public struct DistributionChartView: View {
    public let ranges: [RangeBin]
    public let shares: [Double]
    /// Shares per range for the narrowest and the widest shape the book's bids and asks allow.
    public let band: ([Double], [Double])?
    /// The price now.
    public let now: Double?
    @Binding public var probe: Double?

    public init(ranges: [RangeBin], shares: [Double], band: ([Double], [Double])? = nil,
                now: Double? = nil, probe: Binding<Double?>) {
        self.ranges = ranges; self.shares = shares; self.band = band
        self.now = now; self._probe = probe
    }

    private var plot: Plot { plotOf(ranges, shares) }

    public var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            GeometryReader { geometry in
                Canvas { context, size in
                    draw(context: &context, size: size)
                }
                .gesture(
                    DragGesture(minimumDistance: 0)
                        .onChanged { value in
                            probe = price(at: value.location.x, width: geometry.size.width)
                        }
                )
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
        return "\(tryPrice(at)): \(sides.below) below, \(sides.above) above"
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

    private func draw(context: inout GraphicsContext, size: CGSize) {
        let left: CGFloat = 8
        let right: CGFloat = 8
        let top: CGFloat = 24
        let bottom: CGFloat = 28
        let axisY = size.height - bottom
        let plotWidth = size.width - left - right
        let plotHeight = axisY - top
        let span = plot.high - plot.low
        guard span > 0, plot.marketPeak > 0 else { return }
        func x(_ value: Double) -> CGFloat {
            left + CGFloat((value - plot.low) / span) * plotWidth
        }
        func y(_ density: Double) -> CGFloat {
            axisY - CGFloat(min(density, plot.marketPeak) / plot.marketPeak) * plotHeight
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
