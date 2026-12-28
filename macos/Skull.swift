import AppKit

// The menu template and the app icon share one silhouette. Coordinates are
// in a 100 × 100 square, with the origin at the top left.
enum Skull {
    static let mask: CGPath = {
        let path = CGMutablePath()
        path.move(to: CGPoint(x: 8, y: 32))
        path.addCurve(to: CGPoint(x: 50, y: 1), control1: CGPoint(x: 10, y: 10), control2: CGPoint(x: 26, y: 1))
        path.addCurve(to: CGPoint(x: 92, y: 32), control1: CGPoint(x: 74, y: 1), control2: CGPoint(x: 90, y: 10))
        // Angular cheek cuts and four tapered mask stripes.
        let side: [CGPoint] = [
            .init(x: 90, y: 45), .init(x: 85, y: 51), .init(x: 89, y: 58),
            .init(x: 75, y: 65), .init(x: 81, y: 55), .init(x: 70, y: 60),
            .init(x: 74, y: 69), .init(x: 70, y: 86), .init(x: 65, y: 90),
            .init(x: 64, y: 68), .init(x: 61, y: 69), .init(x: 59, y: 96),
            .init(x: 53, y: 99), .init(x: 52, y: 71)
        ]
        for point in side { path.addLine(to: point) }
        for point in side.reversed() { path.addLine(to: CGPoint(x: 100 - point.x, y: point.y)) }
        path.closeSubpath()

        let socket = CGMutablePath()
        socket.move(to: CGPoint(x: 17, y: 29))
        socket.addLine(to: CGPoint(x: 28, y: 32))
        socket.addLine(to: CGPoint(x: 45, y: 40))
        socket.addLine(to: CGPoint(x: 39, y: 49))
        socket.addLine(to: CGPoint(x: 24, y: 51))
        socket.addLine(to: CGPoint(x: 17, y: 45))
        socket.closeSubpath()
        path.addPath(socket)
        path.addPath(socket, transform: CGAffineTransform(a: -1, b: 0, c: 0, d: 1, tx: 100, ty: 0))
        path.addLines(between: [.init(x: 50, y: 46), .init(x: 60, y: 63), .init(x: 55, y: 65),
                       .init(x: 50, y: 62), .init(x: 45, y: 65), .init(x: 40, y: 63)])
        path.closeSubpath()
        return path
    }()

    static func draw(in context: CGContext, rect: CGRect, bone: CGColor,
                     glint: CGColor, intensity: CGFloat) {
        context.saveGState()
        defer { context.restoreGState() }
        context.translateBy(x: rect.minX, y: rect.minY)
        context.scaleBy(x: rect.width / 100, y: rect.height / 100)
        context.setFillColor(bone)
        context.addPath(mask)
        context.fillPath(using: .evenOdd)
        guard intensity > 0 else { return }
        context.setFillColor(glint)
        context.setAlpha(intensity)
        for _ in 0..<2 {
            context.beginPath()
            context.addLines(between: [.init(x: 22, y: 37), .init(x: 38, y: 42),
                                       .init(x: 32, y: 45), .init(x: 24, y: 43)])
            context.fillPath()
            context.translateBy(x: 100, y: 0)
            context.scaleBy(x: -1, y: 1)
        }
    }

    static func template(size: NSSize, intensity: CGFloat = 0) -> NSImage {
        let image = NSImage(size: size, flipped: true) { bounds in
            guard let context = NSGraphicsContext.current?.cgContext else { return false }
            let edge = min(bounds.width, bounds.height)
            let rect = CGRect(x: bounds.midX - edge / 2, y: bounds.midY - edge / 2, width: edge, height: edge)
            draw(in: context, rect: rect, bone: .black, glint: .black, intensity: intensity)
            return true
        }
        image.isTemplate = true
        return image
    }
}
