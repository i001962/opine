import SwiftUI

/// The market's shape at a glance: the big chart's bars and curve, small.
/// Ported from `src/components/MiniChart.tsx`.
public struct MiniChartView: View {
    public let ranges: [RangeBin]
    public let shares: [Double]
    public let now: Double?

    public init(ranges: [RangeBin], shares: [Double], now: Double? = nil) {
        self.ranges = ranges; self.shares = shares; self.now = now
    }

    public var body: some View {
        let plot = plotOf(ranges, shares)
        GeometryReader { geometry in
            Canvas { context, size in
                let width = size.width
                let height = size.height
                let top: CGFloat = 6
                let axisY = height - 24
                let span = plot.high - plot.low
                guard span > 0, plot.marketPeak > 0 else { return }
                func x(_ value: Double) -> CGFloat {
                    CGFloat((value - plot.low) / span) * width
                }
                func y(_ density: Double) -> CGFloat {
                    axisY - CGFloat(min(density, plot.marketPeak) / plot.marketPeak) * (axisY - top)
                }
                for bar in plot.bars {
                    let rect = CGRect(x: x(bar.from), y: y(bar.density), width: max(0, x(bar.to) - x(bar.from)), height: max(0, axisY - y(bar.density)))
                    context.fill(Path(rect), with: .color(bar.tail ? .pine.opacity(0.35) : .pine))
                }
                if let now, now > plot.low, now < plot.high {
                    var line = Path()
                    line.move(to: CGPoint(x: x(now), y: axisY))
                    line.addLine(to: CGPoint(x: x(now), y: top))
                    context.stroke(line, with: .color(.secondary), lineWidth: 1)
                }
                if let line = plot.line {
                    var path = Path()
                    for (index, bucket) in line.enumerated() {
                        let point = CGPoint(x: x((bucket.lower + bucket.upper) / 2), y: y(bucket.density))
                        if index == 0 { path.move(to: point) } else { path.addLine(to: point) }
                    }
                    context.stroke(path, with: .color(.primary), lineWidth: 1)
                }
                var axis = Path()
                axis.move(to: CGPoint(x: 0, y: axisY))
                axis.addLine(to: CGPoint(x: width, y: axisY))
                context.stroke(axis, with: .color(.secondary), lineWidth: 1)
                let lowLabel = Text((try? formatPrice(plot.low)) ?? "").font(.caption2).foregroundStyle(.secondary)
                context.draw(lowLabel, at: CGPoint(x: 0, y: height - 6), anchor: .leading)
                let highLabel = Text((try? formatPrice(plot.high)) ?? "").font(.caption2).foregroundStyle(.secondary)
                context.draw(highLabel, at: CGPoint(x: width, y: height - 6), anchor: .trailing)
            }
        }
        .frame(height: 150)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Mini chart of the price distribution")
    }
}
