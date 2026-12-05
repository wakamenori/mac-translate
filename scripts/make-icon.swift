// Draws the app icon and writes resources/icon.icns.
// Run: swift scripts/make-icon.swift
import AppKit

func color(_ hex: UInt32, _ alpha: CGFloat = 1) -> NSColor {
  NSColor(
    srgbRed: CGFloat((hex >> 16) & 0xff) / 255, green: CGFloat((hex >> 8) & 0xff) / 255,
    blue: CGFloat(hex & 0xff) / 255, alpha: alpha)
}

// Centers the glyph ink, not the line box, on the given point.
func drawCentered(_ text: String, font: NSFont, color: NSColor, at center: NSPoint) {
  let attributed = NSAttributedString(
    string: text, attributes: [.font: font, .foregroundColor: color])
  let line = CTLineCreateWithAttributedString(attributed)
  let ink = CTLineGetBoundsWithOptions(line, .useGlyphPathBounds)
  let context = NSGraphicsContext.current!.cgContext
  context.textMatrix = .identity
  context.textPosition = CGPoint(x: center.x - ink.midX, y: center.y - ink.midY)
  CTLineDraw(line, context)
}

// Coordinates follow a 1024 canvas, y up. The body is the 824 square of the macOS icon grid.
func drawIcon() {
  let body = NSRect(x: 100, y: 100, width: 824, height: 824)
  let shape = NSBezierPath(roundedRect: body, xRadius: 185, yRadius: 185)

  NSGraphicsContext.saveGraphicsState()
  let shadow = NSShadow()
  shadow.shadowColor = color(0x000000, 0.3)
  shadow.shadowOffset = NSSize(width: 0, height: -10)
  shadow.shadowBlurRadius = 20
  shadow.set()
  color(0xd9481f).setFill()
  shape.fill()
  NSGraphicsContext.restoreGraphicsState()

  NSGradient(starting: color(0xf58b69), ending: color(0xd9481f))!.draw(in: shape, angle: -90)

  // Body coordinates: x from the left edge, y from the top edge.
  func point(_ x: CGFloat, _ y: CGFloat) -> NSPoint { NSPoint(x: 100 + x, y: 924 - y) }

  // Each glyph sits at the center of its card.
  func card(center: NSPoint, size: CGFloat, radius: CGFloat, fill: NSColor) {
    fill.setFill()
    NSBezierPath(
      roundedRect: NSRect(
        x: center.x - size / 2, y: center.y - size / 2, width: size, height: size),
      xRadius: radius, yRadius: radius
    ).fill()
  }

  // Source card, tilted behind.
  let source = point(290, 300)
  NSGraphicsContext.saveGraphicsState()
  let tilt = NSAffineTransform()
  tilt.translateX(by: source.x, yBy: source.y)
  tilt.rotate(byDegrees: 8)
  tilt.translateX(by: -source.x, yBy: -source.y)
  tilt.concat()
  card(center: source, size: 340, radius: 64, fill: color(0xffffff, 0.35))
  let latin = NSFont.systemFont(ofSize: 210, weight: .bold)
  drawCentered("A", font: latin, color: .white, at: source)
  NSGraphicsContext.restoreGraphicsState()

  // Translation card, in front.
  let target = point(540, 540)
  card(center: target, size: 360, radius: 68, fill: color(0xffffff))
  let kana =
    NSFont(name: "HiraginoSans-W7", size: 250) ?? NSFont.systemFont(ofSize: 250, weight: .bold)
  drawCentered("あ", font: kana, color: color(0xf26d44), at: target)
}

func png(pixels: Int) -> Data {
  let rep = NSBitmapImageRep(
    bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels, bitsPerSample: 8,
    samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
    bytesPerRow: 0, bitsPerPixel: 0)!
  rep.size = NSSize(width: 1024, height: 1024)
  NSGraphicsContext.saveGraphicsState()
  NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
  NSGraphicsContext.current!.imageInterpolation = .high
  drawIcon()
  NSGraphicsContext.restoreGraphicsState()
  return rep.representation(using: .png, properties: [:])!
}

let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
let resources = root.appendingPathComponent("resources")
let iconset = FileManager.default.temporaryDirectory.appendingPathComponent("icon.iconset")
try? FileManager.default.removeItem(at: iconset)
try FileManager.default.createDirectory(at: iconset, withIntermediateDirectories: true)

for size in [16, 32, 128, 256, 512] {
  try png(pixels: size).write(to: iconset.appendingPathComponent("icon_\(size)x\(size).png"))
  try png(pixels: size * 2).write(to: iconset.appendingPathComponent("icon_\(size)x\(size)@2x.png"))
}
try png(pixels: 1024).write(to: resources.appendingPathComponent("icon.png"))

let iconutil = Process()
iconutil.executableURL = URL(fileURLWithPath: "/usr/bin/iconutil")
iconutil.arguments = [
  "-c", "icns", iconset.path, "-o", resources.appendingPathComponent("icon.icns").path,
]
try iconutil.run()
iconutil.waitUntilExit()
exit(iconutil.terminationStatus)
