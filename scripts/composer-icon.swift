import AppKit

// Offline build tool. Draw each size from the same paths as the status item.
@main
@MainActor enum ComposerIcon {
    static let space = CGColorSpace(name: CGColorSpace.sRGB)!

    static func png(_ pixels: Int) throws -> Data {
        guard let c = CGContext(data: nil, width: pixels, height: pixels, bitsPerComponent: 8,
                                bytesPerRow: 0, space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        else { throw CocoaError(.fileWriteUnknown) }
        c.translateBy(x: 0, y: CGFloat(pixels))
        let scale = CGFloat(pixels) / 100
        c.scaleBy(x: scale, y: -scale)
        func color(_ hex: Int, _ alpha: CGFloat = 1) -> CGColor {
            let rgb = [16, 8, 0].map { CGFloat((hex >> $0) & 255) / 255 }
            return CGColor(colorSpace: space, components: rgb + [alpha])!
        }
        func shade(_ stops: [CGColor]) {
            let gradient = CGGradient(colorsSpace: space, colors: stops as CFArray, locations: nil)!
            c.drawLinearGradient(gradient, start: CGPoint(x: 44, y: 7), end: CGPoint(x: 56, y: 93),
                                 options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
        }

        let compact = pixels <= 32
        let inset: CGFloat = compact ? 5 : 9
        let tile = CGPath(roundedRect: CGRect(x: inset, y: inset, width: 100 - 2*inset, height: 100 - 2*inset),
                          cornerWidth: 19, cornerHeight: 19, transform: nil)
        c.saveGState()
        c.setShadow(offset: CGSize(width: 0, height: -1.6 * scale), blur: 2.4 * scale, color: color(0x010509, 0.4))
        c.addPath(tile)
        c.fillPath()
        c.restoreGState()
        c.addPath(tile)
        c.clip()
        shade([color(0x364046), color(0x11171c), color(0x06090c)])
        c.setLineWidth(1.2)
        c.setStrokeColor(color(0xd3fff6, 0.22))
        c.addPath(tile)
        c.strokePath()

        let edge: CGFloat = compact ? 75 : 63
        c.translateBy(x: (100-edge)/2, y: (100-edge)/2)
        c.scaleBy(x: edge/100, y: edge/100)
        Skull.draw(in: c, rect: CGRect(x: 0, y: 0, width: 100, height: 100),
                   bone: color(0xf6f6ef), glint: color(0x45f6cd), intensity: compact ? 0 : 1)
        if !compact {
            c.addPath(Skull.mask)
            c.clip(using: .evenOdd)
            shade([color(0xfffff9), color(0xe7ede9), color(0xa1b3b6)])
            // Chiseled planes stay off the small monochrome menu template.
            for _ in 0..<2 {
                c.setFillColor(color(0x152d38, 0.19))
                c.addLines(between: [.init(x: 7,y: 7), .init(x: 17,y: 29), .init(x: 24,y: 51),
                                     .init(x: 8,y: 72), .init(x: 0,y: 60)])
                c.fillPath()
                c.addLines(between: [.init(x: 24,y: 51), .init(x: 39,y: 49), .init(x: 29,y: 62)])
                c.fillPath()
                c.translateBy(x: 100, y: 0)
                c.scaleBy(x: -1, y: 1)
            }
            c.setFillColor(color(0x172025))
            c.addLines(between: [.init(x: 77,y: 0), .init(x: 66,y: 16), .init(x: 70,y: 16),
                                 .init(x: 58,y: 36), .init(x: 76,y: 13), .init(x: 72,y: 13), .init(x: 86,y: 0)])
            c.fillPath()
        }
        guard let cg = c.makeImage(),
              let data = NSBitmapImageRep(cgImage: cg).representation(using: .png, properties: [:])
        else { throw CocoaError(.fileWriteUnknown) }
        return data
    }

    static func main() throws {
        let directory = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        for size in [16, 32, 128, 256, 512] {
            for scale in [1, 2] {
                let name = "icon_\(size)x\(size)" + (scale == 2 ? "@2x" : "") + ".png"
                try png(size * scale).write(to: directory.appendingPathComponent(name), options: .atomic)
            }
        }
    }
}
