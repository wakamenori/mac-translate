import AppKit
import SwiftUI
import YakusuCore

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
  let model = AppModel()
  private let hotKeyManager = HotKeyManager()
  private var window: NSWindow?
  private var keyMonitor: Any?
  private var workspaceObservers: [NSObjectProtocol] = []

  func applicationDidFinishLaunching(_ notification: Notification) {
    NSApp.setActivationPolicy(.regular)
    setupMenu()

    let hosting = NSHostingController(rootView: RootView(model: model))
    let window = NSWindow(contentViewController: hosting)
    window.setContentSize(NSSize(width: 960, height: 640))
    window.minSize = NSSize(width: 720, height: 480)
    window.styleMask = [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView]
    window.titleVisibility = .hidden
    window.titlebarAppearsTransparent = true
    window.isMovableByWindowBackground = false
    window.toolbarStyle = .unifiedCompact
    window.delegate = self
    window.center()
    window.makeKeyAndOrderFront(nil)
    self.window = window

    NSApp.activate(ignoringOtherApps: true)

    keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
      guard let self else { return event }
      if self.model.recordingShortcut != nil {
        let flags = event.modifierFlags.intersection([.command, .option, .control, .shift])
        if event.keyCode == 53 && flags.isEmpty {
          self.model.cancelShortcutRecording()
          return nil
        }
        if let accelerator = HotKeyParser.accelerator(from: event) {
          self.model.commitShortcutRecording(accelerator)
          return nil
        }
        self.model.showToast("修飾キー（⌘ / ⌃ / ⌥）とキーを組み合わせてください")
        return nil
      }
      let flags = event.modifierFlags.intersection([.command, .option, .control])
      if event.keyCode == 53 && flags.isEmpty {
        if self.model.handleEscapeKey() {
          return nil
        }
      }
      return event
    }

    model.onShortcutsChanged = { [weak self] shortcuts in
      self?.applyHotKeys(shortcuts)
    }
    model.onSuspendHotKeys = { [weak self] in
      self?.hotKeyManager.suspend()
    }
    model.onResumeHotKeys = { [weak self] in
      guard let self else { return }
      self.model.hotKeyStatus = self.hotKeyManager.resume()
    }

    model.refreshPermissions()
    model.refreshChatGPTAccounts()
    model.warmChatGPTSocketIfNeeded()
    applyHotKeys(model.settings.shortcuts)
    registerWorkspaceNotifications()
  }

  private func registerWorkspaceNotifications() {
    let center = NSWorkspace.shared.notificationCenter
    let sleepObserver = center.addObserver(
      forName: NSWorkspace.willSleepNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      Task { @MainActor [weak self] in
        self?.model.retireChatGPTSockets()
      }
    }
    let wakeObserver = center.addObserver(
      forName: NSWorkspace.didWakeNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      Task { @MainActor [weak self] in
        self?.model.warmChatGPTSocketIfNeeded()
      }
    }
    workspaceObservers = [sleepObserver, wakeObserver]
  }

  func applicationDidBecomeActive(_ notification: Notification) {
    model.refreshPermissions()
  }

  func windowShouldClose(_ sender: NSWindow) -> Bool {
    sender.orderOut(nil)
    return false
  }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool
  {
    if !flag {
      window?.makeKeyAndOrderFront(nil)
    }
    return true
  }

  func applicationWillTerminate(_ notification: Notification) {
    if let keyMonitor {
      NSEvent.removeMonitor(keyMonitor)
      self.keyMonitor = nil
    }
    for observer in workspaceObservers {
      NSWorkspace.shared.notificationCenter.removeObserver(observer)
    }
    workspaceObservers.removeAll()
    model.retireChatGPTSockets()
    hotKeyManager.unregisterAll()
  }

  private func applyHotKeys(_ shortcuts: ShortcutPreferences) {
    model.hotKeyStatus = hotKeyManager.apply(shortcuts) { [weak self] action in
      self?.handleHotKey(action)
    }
  }

  private func showAndActivateWindow() {
    window?.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
  }

  private func handleHotKey(_ action: HotKeyAction) {
    switch action {
    case .open:
      if NSApp.isActive, let window, window.isVisible {
        window.orderOut(nil)
      } else {
        showAndActivateWindow()
      }
    case .quick, .read:
      let mode: SessionMode = action == .read ? .read : .translate
      let frontmost = NSWorkspace.shared.frontmostApplication
      let selfPID = ProcessInfo.processInfo.processIdentifier
      if frontmost?.processIdentifier == selfPID {
        if let selected = currentWindowSelectedText(), !selected.isEmpty {
          model.translateText(selected, mode: mode)
        } else if model.isIdle,
          !model.draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        {
          model.submitDraft(mode: mode)
        } else {
          model.showToast("選択されたテキストがありません")
        }
        showAndActivateWindow()
        return
      }
      guard let frontmost else {
        showAndActivateWindow()
        return
      }
      model.triggerExternalCapture(
        mode: mode,
        expectedPID: frontmost.processIdentifier,
        expectedBundleID: frontmost.bundleIdentifier ?? ""
      ) { [weak self] in
        self?.showAndActivateWindow()
      }
    }
  }

  private func currentWindowSelectedText() -> String? {
    guard let textView = window?.firstResponder as? NSTextView else { return nil }
    let range = textView.selectedRange()
    guard range.length > 0 else { return nil }
    let nsString = textView.string as NSString
    guard NSMaxRange(range) <= nsString.length else { return nil }
    let selected = nsString.substring(with: range).trimmingCharacters(in: .whitespacesAndNewlines)
    return selected.isEmpty ? nil : selected
  }

  private func setupMenu() {
    let mainMenu = NSMenu()

    let appMenuItem = NSMenuItem()
    mainMenu.addItem(appMenuItem)
    let appMenu = NSMenu()
    appMenu.addItem(
      withTitle: "設定...",
      action: #selector(openSettings),
      keyEquivalent: ","
    )
    appMenu.addItem(.separator())
    appMenu.addItem(
      withTitle: "Yakusuを終了",
      action: #selector(NSApplication.terminate(_:)),
      keyEquivalent: "q"
    )
    appMenuItem.submenu = appMenu

    let fileMenuItem = NSMenuItem()
    mainMenu.addItem(fileMenuItem)
    let fileMenu = NSMenu(title: "ファイル")
    fileMenu.addItem(
      withTitle: "新規翻訳",
      action: #selector(newDraft),
      keyEquivalent: "n"
    )
    fileMenu.addItem(.separator())
    fileMenu.addItem(
      withTitle: "ウィンドウを閉じる",
      action: #selector(NSWindow.performClose(_:)),
      keyEquivalent: "w"
    )
    fileMenuItem.submenu = fileMenu

    let editMenuItem = NSMenuItem()
    mainMenu.addItem(editMenuItem)
    let editMenu = NSMenu(title: "編集")
    editMenu.addItem(withTitle: "取り消す", action: Selector(("undo:")), keyEquivalent: "z")
    let redoItem = NSMenuItem(
      title: "やり直す",
      action: Selector(("redo:")),
      keyEquivalent: "Z"
    )
    redoItem.keyEquivalentModifierMask = [.command, .shift]
    editMenu.addItem(redoItem)
    editMenu.addItem(.separator())
    editMenu.addItem(withTitle: "カット", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
    editMenu.addItem(withTitle: "コピー", action: #selector(smartCopy), keyEquivalent: "c")
    editMenu.addItem(withTitle: "ペースト", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
    editMenu.addItem(
      withTitle: "すべて選択",
      action: #selector(NSText.selectAll(_:)),
      keyEquivalent: "a"
    )
    editMenu.addItem(.separator())
    editMenu.addItem(
      withTitle: "全文対訳 / リーディング切替",
      action: #selector(toggleMode),
      keyEquivalent: "l"
    )
    editMenuItem.submenu = editMenu

    NSApp.mainMenu = mainMenu
  }

  @objc private func openSettings() {
    if model.settingsOpen {
      model.closeSettings()
    } else {
      model.openSettings()
    }
  }

  @objc private func newDraft() {
    model.closeSettings()
    model.startNewDraft()
  }

  @objc private func toggleMode() {
    model.toggleMode()
  }

  @objc private func smartCopy() {
    if let textView = window?.firstResponder as? NSTextView, textView.selectedRange().length > 0 {
      textView.copy(nil)
      return
    }
    if !model.isIdle {
      model.copyAllTranslations()
      return
    }
    NSApp.sendAction(#selector(NSText.copy(_:)), to: nil, from: nil)
  }
}

@main
struct YakusuMain {
  @MainActor
  static func main() {
    CLIDispatch.handleIfNeeded()

    let app = NSApplication.shared
    let delegate = AppDelegate()
    app.delegate = delegate
    withExtendedLifetime(delegate) {
      app.run()
    }
  }
}
