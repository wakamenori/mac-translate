import AppKit
import Foundation
import YakusuCore

extension AppModel {
  func refreshPermissions() {
    permissionsStatus = SelectionCapture.permissions()
  }

  func openAccessibilitySettings() {
    guard
      let url = URL(
        string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")
    else { return }
    NSWorkspace.shared.open(url)
  }

  func closeSettings() {
    cancelShortcutRecording()
    settingsOpen = false
  }

  func shortcutString(for action: HotKeyAction) -> String {
    switch action {
    case .quick: return settings.shortcuts.quick
    case .read: return settings.shortcuts.read
    case .open: return settings.shortcuts.open
    }
  }

  func beginShortcutRecording(_ action: HotKeyAction) {
    recordingShortcut = action
    onSuspendHotKeys?()
  }

  func cancelShortcutRecording() {
    guard recordingShortcut != nil else { return }
    recordingShortcut = nil
    onResumeHotKeys?()
  }

  func commitShortcutRecording(_ accelerator: String) {
    guard let action = recordingShortcut else { return }
    let others = HotKeyAction.allCases.filter { $0 != action }
    if others.contains(where: { shortcutString(for: $0).lowercased() == accelerator.lowercased() })
    {
      showToast("他のショートカットと重複しています")
      return
    }

    var updated = settings
    switch action {
    case .quick: updated.shortcuts.quick = accelerator
    case .read: updated.shortcuts.read = accelerator
    case .open: updated.shortcuts.open = accelerator
    }
    recordingShortcut = nil
    persistSettings(updated)
    onResumeHotKeys?()
    onShortcutsChanged?(updated.shortcuts)
  }

  func resetShortcutsToDefaults() {
    cancelShortcutRecording()
    var updated = settings
    updated.shortcuts = ShortcutPreferences()
    persistSettings(updated)
    onShortcutsChanged?(updated.shortcuts)
    showToast("ショートカットを初期値に戻しました")
  }
}
