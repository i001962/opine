import SwiftUI

/// The web app's design system, ported from `src/app/globals.css`.
///
/// Palette from Seurat, Parade de cirque (1888): gaslit orange over dusk
/// ultramarine. Serif is Iowan Old Style where the device has it, with a
/// system serif fallback — never a bundled font file.
public enum OpineTheme {
    // MARK: - Palette

    public static let ink = Color(red: 0x2a / 255, green: 0x23 / 255, blue: 0x42 / 255)
    public static let muted = Color(red: 0x6f / 255, green: 0x59 / 255, blue: 0x46 / 255)
    public static let line = Color(red: 0xdc / 255, green: 0xbf / 255, blue: 0x98 / 255)
    public static let paper = Color(red: 0xf4 / 255, green: 0xe2 / 255, blue: 0xc6 / 255)
    public static let surface = Color(red: 0xfb / 255, green: 0xf1 / 255, blue: 0xe2 / 255)
    public static let sunk = Color(red: 0xf1 / 255, green: 0xdc / 255, blue: 0xbc / 255)
    public static let accent = Color(red: 0xc2 / 255, green: 0x53 / 255, blue: 0x1a / 255)
    public static let cta = Color(red: 0xb2 / 255, green: 0x4a / 255, blue: 0x14 / 255)
    public static let blue = Color(red: 0x33 / 255, green: 0x40 / 255, blue: 0x7f / 255)
    public static let lamp = Color(red: 0xff / 255, green: 0xe7 / 255, blue: 0xa0 / 255)
    public static let win = Color(red: 0x4f / 255, green: 0x7a / 255, blue: 0x3a / 255)
    public static let lose = Color(red: 0xa7 / 255, green: 0x28 / 255, blue: 0x28 / 255)
    /// The chart axis and the P&L zero line.
    public static let axis = Color(red: 0xb9 / 255, green: 0x8a / 255, blue: 0x5a / 255)
    /// The dashed outline of the tail bars.
    public static let tailStroke = Color(red: 0xc9 / 255, green: 0x77 / 255, blue: 0x3c / 255)
    /// The amber dot in the bars.
    public static let dotAmber = Color(red: 0xe7 / 255, green: 0xa1 / 255, blue: 0x4a / 255)
    /// The olive dots in the paper.
    public static let dotOlive = Color(red: 0x7d / 255, green: 0x8e / 255, blue: 0x4f / 255)
    /// The rust dots in the paper.
    public static let dotRust = Color(red: 0xd2 / 255, green: 0x70 / 255, blue: 0x2a / 255)
    /// The gaslight wash over the paper, `#f2b97a66`.
    public static let wash = Color(red: 0xf2 / 255, green: 0xb9 / 255, blue: 0x7a / 255, opacity: 0.4)

    // MARK: - Type

    /// `"Iowan Old Style", "Palatino Linotype", Palatino, "Book Antiqua",
    /// Georgia, serif` — Iowan Old Style ships on iOS; anything else in
    /// the stack falls back to the system serif.
    public static func serif(size: CGFloat, weight: Font.Weight = .regular) -> Font {
        if UIFont(name: "Iowan Old Style", size: size) != nil {
            return Font.custom("Iowan Old Style", size: size).weight(weight)
        }
        return Font.system(size: size, weight: weight, design: .serif)
    }

    /// The headline: 600 weight serif, tight letter-spacing, as the web's `h1`.
    /// Tracking is applied at the Text, not the font: `Font` has no
    /// tracking of its own.
    public static func headline(size: CGFloat) -> Font {
        serif(size: size, weight: .semibold)
    }
}

// MARK: - The dot pattern

/// The web's printed dots: a 7pt tile holding an accent dot, an amber
/// dot and a half-strength blue dot, as in `DistributionChart.tsx`.
/// Drawn in a Canvas, clipped to the caller's shape — never faked with
/// a solid fill and opacity.
public func drawDotPattern(context: inout GraphicsContext, in rect: CGRect, alpha: Double = 1) {
    let tile: CGFloat = 7
    let dots: [(dx: CGFloat, dy: CGFloat, radius: CGFloat, color: Color)] = [
        (2, 2, 1.7, OpineTheme.accent),
        (5.5, 5, 1.5, OpineTheme.dotAmber),
        (5, 1.5, 0.9, OpineTheme.blue.opacity(0.5)),
    ]
    var x = rect.minX
    while x < rect.maxX {
        var y = rect.minY
        while y < rect.maxY {
            for dot in dots {
                let center = CGPoint(x: x + dot.dx, y: y + dot.dy)
                guard rect.contains(center) else { continue }
                let circle = Path(ellipseIn: CGRect(
                    x: center.x - dot.radius, y: center.y - dot.radius,
                    width: dot.radius * 2, height: dot.radius * 2))
                context.fill(circle, with: .color(dot.color.opacity(alpha)))
            }
            y += tile
        }
        x += tile
    }
}

/// The P&L area's printed dots, twice the size of the chart's because
/// the drawing is shown at about half scale: a 14pt tile, as in `Trade.tsx`.
public func drawPnlDots(context: inout GraphicsContext, in rect: CGRect, color: Color, alpha: Double) {
    let tile: CGFloat = 14
    let dots: [(dx: CGFloat, dy: CGFloat, radius: CGFloat)] = [
        (4, 4, 3.4), (11, 10, 3), (10, 3, 1.8),
    ]
    var x = rect.minX
    while x < rect.maxX {
        var y = rect.minY
        while y < rect.maxY {
            for dot in dots {
                let center = CGPoint(x: x + dot.dx, y: y + dot.dy)
                guard rect.contains(center) else { continue }
                let circle = Path(ellipseIn: CGRect(
                    x: center.x - dot.radius, y: center.y - dot.radius,
                    width: dot.radius * 2, height: dot.radius * 2))
                context.fill(circle, with: .color(color.opacity(alpha)))
            }
            y += tile
        }
        x += tile
    }
}

// MARK: - Paper

/// Pointillist paper: a warm gaslight wash over three offset dot fields,
/// as on the web's `body`. The dots are rendered once per size into an
/// image, and the image is what the screen shows. Redrawing thirteen
/// thousand dots on every gesture event is what made the drag lag, and
/// a stored image cannot be invalidated by a drag at all: a parent
/// re-render only hands the same image back.
public struct PaperBackground: View {
    @State private var image: UIImage?
    @Environment(\.displayScale) private var displayScale

    public init() {}

    public var body: some View {
        GeometryReader { geometry in
            Group {
                if let image {
                    Image(uiImage: image)
                        .resizable()
                        .ignoresSafeArea()
                } else {
                    OpineTheme.paper.ignoresSafeArea()
                }
            }
            .onAppear { render(size: geometry.size) }
            .onChange(of: geometry.size) { _, newSize in render(size: newSize) }
        }
        .ignoresSafeArea()
    }

    /// Render the paper for this size, unless the stored image already
    /// is this size. Runs on appear and on rotation — never per drag.
    private func render(size: CGSize) {
        guard size.width > 0, size.height > 0 else { return }
        if let image, image.size == size { return }
        image = paperImage(size: size, scale: displayScale)
    }
}

/// The paper as an image: the gaslight wash and the three dot fields,
/// drawn once with CoreGraphics at the web's spacing, offsets and
/// opacities.
private func paperImage(size: CGSize, scale: CGFloat) -> UIImage {
    let format = UIGraphicsImageRendererFormat()
    format.scale = max(1, scale)
    format.opaque = true
    return UIGraphicsImageRenderer(size: size, format: format).image { rendererContext in
        let context = rendererContext.cgContext
        context.setFillColor(UIColor(OpineTheme.paper).cgColor)
        context.fill(CGRect(origin: .zero, size: size))
        // The wash: a warm glow from the top centre, fading out.
        let washRadius = max(size.width, size.height) * 0.75
        let washColors = [
            UIColor(OpineTheme.wash).cgColor,
            UIColor(OpineTheme.wash).withAlphaComponent(0).cgColor,
        ] as CFArray
        if let gradient = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(),
                                     colors: washColors, locations: [0, 1]) {
            context.drawRadialGradient(
                gradient,
                startCenter: CGPoint(x: size.width / 2, y: 0), startRadius: 0,
                endCenter: CGPoint(x: size.width / 2, y: 0), endRadius: washRadius,
                options: [])
        }
        // Three dot fields, at the web's spacing, offsets and opacities.
        drawPaperField(context: context, size: size, spacing: 7, offset: .zero,
                       radius: 1.1, color: OpineTheme.dotRust, alpha: 0.15)
        drawPaperField(context: context, size: size, spacing: 9, offset: CGPoint(x: 3, y: 4),
                       radius: 1.1, color: OpineTheme.blue, alpha: 0.09)
        drawPaperField(context: context, size: size, spacing: 11, offset: CGPoint(x: 5, y: 1),
                       radius: 1.0, color: OpineTheme.dotOlive, alpha: 0.11)
    }
}

/// One dot field: a grid of dots at the given spacing and offset.
private func drawPaperField(context: CGContext, size: CGSize,
                            spacing: CGFloat, offset: CGPoint,
                            radius: CGFloat, color: Color, alpha: Double) {
    context.setFillColor(UIColor(color).withAlphaComponent(alpha).cgColor)
    var x = offset.x
    while x < size.width {
        var y = offset.y
        while y < size.height {
            context.fillEllipse(in: CGRect(x: x - radius, y: y - radius,
                                           width: radius * 2, height: radius * 2))
            y += spacing
        }
        x += spacing
    }
}

/// A row of the paper's own dots, printed darker — the rule that sets
/// the trade apart from the chart on narrow screens, and runs down
/// between the two on wide ones, as in `globals.css`.
public struct DotDivider: View {
    public enum Direction { case horizontal, vertical }
    public let direction: Direction

    public init(_ direction: Direction = .horizontal) {
        self.direction = direction
    }

    public var body: some View {
        Canvas { context, size in
            let tile: CGFloat = 7
            if direction == .horizontal {
                var x: CGFloat = 0
                while x < size.width {
                    let circle = Path(ellipseIn: CGRect(x: x, y: 0, width: 2.6, height: 2.6))
                    context.fill(circle, with: .color(OpineTheme.tailStroke.opacity(0.8)))
                    x += tile
                }
            } else {
                var y: CGFloat = 0
                while y < size.height {
                    let circle = Path(ellipseIn: CGRect(x: 0, y: y, width: 2.6, height: 2.6))
                    context.fill(circle, with: .color(OpineTheme.tailStroke.opacity(0.8)))
                    y += tile
                }
            }
        }
        .frame(width: direction == .vertical ? 7 : nil,
               height: direction == .horizontal ? 7 : nil)
        .frame(maxHeight: direction == .vertical ? .infinity : nil)
        .accessibilityHidden(true)
    }
}

// MARK: - Buttons

/// The big rust call to action: surface type on CTA, square corners,
/// ink on press. As the web's `.cta`.
public struct OpineCTAStyle: ButtonStyle {
    public init() {}

    public func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 17, weight: .semibold))
            .foregroundStyle(OpineTheme.surface)
            .padding(.horizontal, 24)
            .padding(.vertical, 11)
            .frame(maxWidth: .infinity, alignment: .center)
            .background(configuration.isPressed ? OpineTheme.ink : OpineTheme.cta)
    }
}

/// The quiet button: ink type on paper, 1px ink border, ink fill on
/// press. As the web's `.quiet`.
public struct OpineQuietStyle: ButtonStyle {
    public init() {}

    public func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 15, weight: .semibold))
            .foregroundStyle(configuration.isPressed ? OpineTheme.surface : OpineTheme.ink)
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            .background(configuration.isPressed ? OpineTheme.ink : Color.clear)
            .overlay(Rectangle().stroke(OpineTheme.ink, lineWidth: 1))
    }
}

// MARK: - Legend swatches

/// A 14×10 chip of the market's dot pattern.
public struct MarketSwatch: View {
    public init() {}

    public var body: some View {
        Canvas { context, size in
            context.clip(to: Path(CGRect(origin: .zero, size: size)))
            drawDotPattern(context: &context, in: CGRect(origin: .zero, size: size))
        }
        .frame(width: 14, height: 10)
        .accessibilityHidden(true)
    }
}

/// A 14×10 chip of the bid-to-ask band: ink at a fifth.
public struct BandSwatch: View {
    public init() {}

    public var body: some View {
        Rectangle()
            .fill(OpineTheme.ink.opacity(0.2))
            .frame(width: 14, height: 10)
            .accessibilityHidden(true)
    }
}

/// A 14×10 chip of a tail bar: dashed rust outline, fainter dots inside.
public struct TailSwatch: View {
    public init() {}

    public var body: some View {
        ZStack {
            Canvas { context, size in
                context.clip(to: Path(CGRect(origin: .zero, size: size)))
                drawDotPattern(context: &context, in: CGRect(origin: .zero, size: size), alpha: 0.45)
            }
            Rectangle()
                .stroke(OpineTheme.tailStroke, style: StrokeStyle(lineWidth: 1, dash: [3, 2]))
        }
        .frame(width: 14, height: 10)
        .accessibilityHidden(true)
    }
}

/// A 20pt line chip: the user's curve, solid blue, or the after-shape, dashed.
public struct CurveSwatch: View {
    public let dashed: Bool

    public init(dashed: Bool = false) {
        self.dashed = dashed
    }

    public var body: some View {
        Canvas { context, size in
            var path = Path()
            path.move(to: CGPoint(x: 0, y: size.height / 2))
            path.addLine(to: CGPoint(x: size.width, y: size.height / 2))
            context.stroke(path, with: .color(OpineTheme.blue),
                           style: StrokeStyle(lineWidth: dashed ? 1.6 : 3, dash: dashed ? [5, 3] : []))
        }
        .frame(width: 20, height: 3)
        .accessibilityHidden(true)
    }
}

// MARK: - Flow layout

/// Lays subviews out left to right, wrapping whole subviews to the next
/// line. An item never breaks mid-word: a legend item's swatch stays
/// with its text, and a headline's word-group stays whole — the row
/// wraps as whole units. Shared by the legend, the market headline
/// and the cover date row.
struct FlowLayout: Layout {
    var spacing: CGFloat = 18
    var lineSpacing: CGFloat = 6

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? .infinity
        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowHeight: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > 0 && x + spacing + size.width > width {
                y += rowHeight + lineSpacing
                x = 0
                rowHeight = 0
            }
            if x > 0 { x += spacing }
            x += size.width
            rowHeight = max(rowHeight, size.height)
        }
        return CGSize(width: width.isFinite ? width : x, height: y + rowHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX
        var y = bounds.minY
        var rowHeight: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > bounds.minX && x + spacing + size.width > bounds.maxX {
                x = bounds.minX
                y += rowHeight + lineSpacing
                rowHeight = 0
            }
            if x > bounds.minX { x += spacing }
            subview.place(at: CGPoint(x: x, y: y), proposal: .unspecified)
            x += size.width
            rowHeight = max(rowHeight, size.height)
        }
    }
}
