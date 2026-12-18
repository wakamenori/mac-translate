import Carbon.HIToolbox
import Foundation
import YakusuCore

enum HotKeyAction: UInt32, CaseIterable, Hashable, Sendable {
  case quick = 1
  case read = 2
  case open = 3

  var title: String {
    switch self {
    case .quick: return "選択テキストを翻訳"
    case .read: return "リーディングモードで開く"
    case .open: return "ウィンドウを表示 / 非表示"
    }
  }
}

@MainActor
final class HotKeyManager {
  private var hotKeyRefs: [HotKeyAction: EventHotKeyRef] = [:]
  private var handlerRef: EventHandlerRef?
  private var onTrigger: (@MainActor (HotKeyAction) -> Void)?
  private var currentShortcuts: ShortcutPreferences?
  private var isSuspended = false

  private static let signature: OSType = 0x594B_5355  // 'YKSU'

  @discardableResult
  func apply(
    _ shortcuts: ShortcutPreferences,
    handler: @escaping @MainActor (HotKeyAction) -> Void
  ) -> [HotKeyAction: Bool] {
    currentShortcuts = shortcuts
    onTrigger = handler
    guard !isSuspended else {
      unregisterHotKeys()
      return Dictionary(uniqueKeysWithValues: HotKeyAction.allCases.map { ($0, false) })
    }
    return registerCurrentShortcuts()
  }

  func suspend() {
    guard !isSuspended else { return }
    isSuspended = true
    unregisterHotKeys()
  }

  @discardableResult
  func resume() -> [HotKeyAction: Bool] {
    isSuspended = false
    guard currentShortcuts != nil, onTrigger != nil else {
      return Dictionary(uniqueKeysWithValues: HotKeyAction.allCases.map { ($0, false) })
    }
    return registerCurrentShortcuts()
  }

  func unregisterAll() {
    unregisterHotKeys()
    if let handlerRef {
      RemoveEventHandler(handlerRef)
      self.handlerRef = nil
    }
    onTrigger = nil
    currentShortcuts = nil
    isSuspended = false
  }

  private func registerCurrentShortcuts() -> [HotKeyAction: Bool] {
    unregisterHotKeys()
    guard let shortcuts = currentShortcuts, ensureEventHandler() else {
      return Dictionary(uniqueKeysWithValues: HotKeyAction.allCases.map { ($0, false) })
    }

    var results: [HotKeyAction: Bool] = [:]
    let pairs: [(HotKeyAction, String)] = [
      (.quick, shortcuts.quick),
      (.read, shortcuts.read),
      (.open, shortcuts.open),
    ]
    for (action, accelerator) in pairs {
      guard let parsed = HotKeyParser.parse(accelerator) else {
        results[action] = false
        continue
      }
      let hotKeyID = EventHotKeyID(signature: Self.signature, id: action.rawValue)
      var ref: EventHotKeyRef?
      let status = RegisterEventHotKey(
        parsed.keyCode,
        parsed.modifiers,
        hotKeyID,
        GetApplicationEventTarget(),
        0,
        &ref
      )
      if status == noErr, let ref {
        hotKeyRefs[action] = ref
        results[action] = true
      } else {
        results[action] = false
      }
    }
    return results
  }

  private func ensureEventHandler() -> Bool {
    if handlerRef != nil { return true }
    var eventSpec = EventTypeSpec(
      eventClass: OSType(kEventClassKeyboard),
      eventKind: UInt32(kEventHotKeyPressed)
    )
    let selfPtr = Unmanaged.passUnretained(self).toOpaque()
    let status = InstallEventHandler(
      GetApplicationEventTarget(),
      { _, eventRef, userData in
        guard let eventRef, let userData else { return noErr }
        var hotKeyID = EventHotKeyID()
        let paramStatus = GetEventParameter(
          eventRef,
          EventParamName(kEventParamDirectObject),
          EventParamType(typeEventHotKeyID),
          nil,
          MemoryLayout<EventHotKeyID>.size,
          nil,
          &hotKeyID
        )
        guard
          paramStatus == noErr,
          hotKeyID.signature == HotKeyManager.signature,
          let action = HotKeyAction(rawValue: hotKeyID.id)
        else { return noErr }
        let manager = Unmanaged<HotKeyManager>.fromOpaque(userData).takeUnretainedValue()
        MainActor.assumeIsolated {
          manager.onTrigger?(action)
        }
        return noErr
      },
      1,
      &eventSpec,
      selfPtr,
      &handlerRef
    )
    return status == noErr
  }

  private func unregisterHotKeys() {
    for ref in hotKeyRefs.values {
      UnregisterEventHotKey(ref)
    }
    hotKeyRefs.removeAll()
  }
}
