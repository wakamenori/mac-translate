import AppKit
import Carbon.HIToolbox
import Foundation

struct ParsedHotKey: Equatable, Sendable {
  let keyCode: UInt32
  let modifiers: UInt32
}

enum HotKeyParser {
  private static let keyMappings: [(name: String, code: UInt32)] = [
    ("A", UInt32(kVK_ANSI_A)), ("B", UInt32(kVK_ANSI_B)), ("C", UInt32(kVK_ANSI_C)),
    ("D", UInt32(kVK_ANSI_D)), ("E", UInt32(kVK_ANSI_E)), ("F", UInt32(kVK_ANSI_F)),
    ("G", UInt32(kVK_ANSI_G)), ("H", UInt32(kVK_ANSI_H)), ("I", UInt32(kVK_ANSI_I)),
    ("J", UInt32(kVK_ANSI_J)), ("K", UInt32(kVK_ANSI_K)), ("L", UInt32(kVK_ANSI_L)),
    ("M", UInt32(kVK_ANSI_M)), ("N", UInt32(kVK_ANSI_N)), ("O", UInt32(kVK_ANSI_O)),
    ("P", UInt32(kVK_ANSI_P)), ("Q", UInt32(kVK_ANSI_Q)), ("R", UInt32(kVK_ANSI_R)),
    ("S", UInt32(kVK_ANSI_S)), ("T", UInt32(kVK_ANSI_T)), ("U", UInt32(kVK_ANSI_U)),
    ("V", UInt32(kVK_ANSI_V)), ("W", UInt32(kVK_ANSI_W)), ("X", UInt32(kVK_ANSI_X)),
    ("Y", UInt32(kVK_ANSI_Y)), ("Z", UInt32(kVK_ANSI_Z)),
    ("0", UInt32(kVK_ANSI_0)), ("1", UInt32(kVK_ANSI_1)), ("2", UInt32(kVK_ANSI_2)),
    ("3", UInt32(kVK_ANSI_3)), ("4", UInt32(kVK_ANSI_4)), ("5", UInt32(kVK_ANSI_5)),
    ("6", UInt32(kVK_ANSI_6)), ("7", UInt32(kVK_ANSI_7)), ("8", UInt32(kVK_ANSI_8)),
    ("9", UInt32(kVK_ANSI_9)),
    ("Space", UInt32(kVK_Space)), ("Return", UInt32(kVK_Return)), ("Tab", UInt32(kVK_Tab)),
  ]

  private static let keyCodeByName: [String: UInt32] = {
    var map = Dictionary(uniqueKeysWithValues: keyMappings.map { ($0.name.uppercased(), $0.code) })
    map["ENTER"] = UInt32(kVK_Return)
    return map
  }()

  private static let nameByKeyCode: [UInt32: String] = Dictionary(
    uniqueKeysWithValues: keyMappings.map { ($0.code, $0.name) }
  )

  static func parse(_ accelerator: String) -> ParsedHotKey? {
    let parts = accelerator.split(separator: "+").map {
      $0.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    guard parts.count >= 2 else { return nil }

    var modifiers: UInt32 = 0
    var keyCode: UInt32?
    for part in parts {
      switch part.lowercased() {
      case "command", "cmd", "commandorcontrol", "cmdorctrl", "super", "meta":
        modifiers |= UInt32(cmdKey)
      case "shift":
        modifiers |= UInt32(shiftKey)
      case "option", "opt", "alt":
        modifiers |= UInt32(optionKey)
      case "control", "ctrl":
        modifiers |= UInt32(controlKey)
      default:
        guard keyCode == nil, let code = keyCodeByName[part.uppercased()] else { return nil }
        keyCode = code
      }
    }
    guard modifiers != 0, let keyCode else { return nil }
    return ParsedHotKey(keyCode: keyCode, modifiers: modifiers)
  }

  static func displayBadge(for accelerator: String) -> String {
    guard let parsed = parse(accelerator) else { return accelerator }
    var symbols = ""
    if parsed.modifiers & UInt32(controlKey) != 0 { symbols += "⌃" }
    if parsed.modifiers & UInt32(optionKey) != 0 { symbols += "⌥" }
    if parsed.modifiers & UInt32(shiftKey) != 0 { symbols += "⇧" }
    if parsed.modifiers & UInt32(cmdKey) != 0 { symbols += "⌘" }
    let keyName = nameByKeyCode[parsed.keyCode] ?? "?"
    switch keyName {
    case "Space": return symbols + "Space"
    case "Return": return symbols + "↵"
    case "Tab": return symbols + "⇥"
    default: return symbols + keyName
    }
  }

  static func accelerator(from event: NSEvent) -> String? {
    guard let keyName = nameByKeyCode[UInt32(event.keyCode)] else { return nil }
    let flags = event.modifierFlags.intersection([.command, .control, .option, .shift])
    let hasPrimary =
      flags.contains(.command) || flags.contains(.control) || flags.contains(.option)
    guard hasPrimary else { return nil }

    var parts: [String] = []
    if flags.contains(.command) { parts.append("Command") }
    if flags.contains(.control) { parts.append("Control") }
    if flags.contains(.option) { parts.append("Option") }
    if flags.contains(.shift) { parts.append("Shift") }
    parts.append(keyName)
    return parts.joined(separator: "+")
  }
}
