import AppKit
import SwiftUI

/// Exact color tokens ported from `src/renderer/src/style.css`.
struct YakusuTheme {
  let bg: Color
  let surface: Color
  let elevated: Color
  let ink: Color
  let ink2: Color
  let muted: Color
  let line: Color
  let lineStrong: Color
  let accent: Color
  let accentSoft: Color
  let errorBg: Color
  let errorText: Color
  let backdrop: Color

  let nsInk: NSColor
  let nsInk2: NSColor
  let nsAccent: NSColor
  let nsAccentSoft: NSColor
  let nsSelectedSentence: NSColor

  static let light = YakusuTheme(
    bg: Color(hex: 0xFAFAFA),
    surface: Color(hex: 0xF1F1F1),
    elevated: Color(hex: 0xFFFFFF),
    ink: Color(hex: 0x181818),
    ink2: Color(hex: 0x525252),
    muted: Color(hex: 0x848484),
    line: Color.black.opacity(0.085),
    lineStrong: Color.black.opacity(0.14),
    accent: Color(hex: 0xD9481F),
    accentSoft: Color(hex: 0xD9481F, alpha: 0.10),
    errorBg: Color(hex: 0xD9481F, alpha: 0.08),
    errorText: Color(hex: 0xB83B18),
    backdrop: Color.black.opacity(0.24),
    nsInk: NSColor(hex: 0x181818),
    nsInk2: NSColor(hex: 0x525252),
    nsAccent: NSColor(hex: 0xD9481F),
    nsAccentSoft: NSColor(hex: 0xD9481F, alpha: 0.18),
    nsSelectedSentence: NSColor(hex: 0xD9481F, alpha: 0.085)
  )

  static let dark = YakusuTheme(
    bg: Color(hex: 0x131313),
    surface: Color(hex: 0x1B1B1B),
    elevated: Color(hex: 0x232323),
    ink: Color(hex: 0xE8E8E8),
    ink2: Color(hex: 0xA0A0A0),
    muted: Color(hex: 0x707070),
    line: Color.white.opacity(0.085),
    lineStrong: Color.white.opacity(0.14),
    accent: Color(hex: 0xF26D44),
    accentSoft: Color(hex: 0xF26D44, alpha: 0.14),
    errorBg: Color(hex: 0xF26D44, alpha: 0.12),
    errorText: Color(hex: 0xF58B69),
    backdrop: Color.black.opacity(0.56),
    nsInk: NSColor(hex: 0xE8E8E8),
    nsInk2: NSColor(hex: 0xA0A0A0),
    nsAccent: NSColor(hex: 0xF26D44),
    nsAccentSoft: NSColor(hex: 0xF26D44, alpha: 0.24),
    nsSelectedSentence: NSColor(hex: 0xF26D44, alpha: 0.12)
  )

  static func resolve(colorScheme: ColorScheme) -> YakusuTheme {
    colorScheme == .dark ? .dark : .light
  }
}

extension Color {
  init(hex: UInt32, alpha: Double = 1.0) {
    let r = Double((hex >> 16) & 0xFF) / 255.0
    let g = Double((hex >> 8) & 0xFF) / 255.0
    let b = Double(hex & 0xFF) / 255.0
    self.init(.sRGB, red: r, green: g, blue: b, opacity: alpha)
  }
}

extension NSColor {
  convenience init(hex: UInt32, alpha: CGFloat = 1.0) {
    let r = CGFloat((hex >> 16) & 0xFF) / 255.0
    let g = CGFloat((hex >> 8) & 0xFF) / 255.0
    let b = CGFloat(hex & 0xFF) / 255.0
    self.init(srgbRed: r, green: g, blue: b, alpha: alpha)
  }
}
