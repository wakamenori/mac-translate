import AppKit
import ApplicationServices
import Foundation

struct PermissionsStatus: Equatable, Sendable {
  let accessibility: Bool
  let postEvent: Bool

  var allGranted: Bool {
    accessibility && postEvent
  }
}

enum CaptureFailure: String, Error, Sendable {
  case busy
  case noPermission
  case passwordManager
  case focusChanged
  case modifiersHeld
  case unreadableClipboard
  case changedBeforeCopy
  case eventFailed
  case notChanged
  case concealed
  case noText
  case changedWhileReading

  var userMessage: String? {
    switch self {
    case .busy:
      return nil
    case .noPermission:
      return "アクセシビリティ権限が必要です。システム設定から許可してください。"
    case .passwordManager:
      return "パスワード管理アプリからの取得は保護のためスキップしました"
    case .focusChanged:
      return "フォーカスが切り替わったため取得を中止しました"
    case .modifiersHeld:
      return "修飾キーを離してからもう一度お試しください"
    case .concealed:
      return "保護されたテキストのため取得をスキップしました"
    case .noText, .notChanged:
      return "選択されたテキストを取得できませんでした"
    case .unreadableClipboard, .changedBeforeCopy, .eventFailed, .changedWhileReading:
      return "クリップボードの取得に失敗しました"
    }
  }
}

enum CaptureResult: Equatable, Sendable {
  case success(String)
  case failure(CaptureFailure)
}

final class SelectionCapture: Sendable {
  private let captureQueue = DispatchQueue(label: "local.yakusu.capture", qos: .userInitiated)
  private let captureSlot = DispatchSemaphore(value: 1)

  private static let eventSignature: Int64 = 0x5961_6B75_7375
  private static let concealedType = NSPasteboard.PasteboardType("org.nspasteboard.ConcealedType")
  private static let passwordMarkers = [
    "com.apple.passwords",
    "com.apple.keychainaccess",
    "1password",
    "onepassword",
    "lastpass",
    "bitwarden",
  ]

  static func permissions() -> PermissionsStatus {
    PermissionsStatus(
      accessibility: AXIsProcessTrusted(),
      postEvent: CGPreflightPostEventAccess()
    )
  }

  private func tryAcquireSlot() -> Bool {
    captureSlot.wait(timeout: .now()) == .success
  }

  func capture(expectedPID: pid_t, expectedBundleID: String) async -> CaptureResult {
    guard tryAcquireSlot() else {
      return .failure(.busy)
    }
    return await withCheckedContinuation { continuation in
      captureQueue.async {
        let result = autoreleasepool {
          Self.performCapture(expectedPID: expectedPID, expectedBundleID: expectedBundleID)
        }
        self.captureSlot.signal()
        continuation.resume(returning: result)
      }
    }
  }

  private static func performCapture(
    expectedPID: pid_t,
    expectedBundleID: String
  ) -> CaptureResult {
    let perms = permissions()
    guard perms.allGranted else {
      return .failure(.noPermission)
    }

    let lowerBundle = expectedBundleID.lowercased()
    if passwordMarkers.contains(where: { lowerBundle.contains($0) }) {
      return .failure(.passwordManager)
    }

    let board = NSPasteboard.general
    let initialCount = board.changeCount
    guard let types = board.types, let originals = board.pasteboardItems else {
      return .failure(.unreadableClipboard)
    }
    guard board.changeCount == initialCount else {
      return .failure(.changedBeforeCopy)
    }
    guard types.isEmpty || !originals.isEmpty else {
      return .failure(.unreadableClipboard)
    }

    var snapshot: [NSPasteboardItem] = []
    for original in originals {
      let item = NSPasteboardItem()
      for type in original.types {
        guard let data = original.data(forType: type), item.setData(data, forType: type) else {
          return .failure(.unreadableClipboard)
        }
      }
      if !item.types.isEmpty {
        snapshot.append(item)
      }
    }
    guard types.isEmpty || !snapshot.isEmpty else {
      return .failure(.unreadableClipboard)
    }
    guard board.changeCount == initialCount else {
      return .failure(.changedBeforeCopy)
    }

    let postCopy: () -> Void
    do {
      postCopy = try prepareCopyEvents()
    } catch {
      return .failure(error)
    }

    let stillFrontmost = DispatchQueue.main.sync {
      NSWorkspace.shared.frontmostApplication?.processIdentifier == expectedPID
    }
    guard stillFrontmost else {
      return .failure(.focusChanged)
    }
    guard board.changeCount == initialCount else {
      return .failure(.changedBeforeCopy)
    }

    postCopy()

    let deadline = ContinuousClock.now + .milliseconds(300)
    var copiedCount = initialCount
    while ContinuousClock.now < deadline {
      copiedCount = board.changeCount
      if copiedCount != initialCount { break }
      Thread.sleep(forTimeInterval: 0.005)
    }
    guard copiedCount != initialCount else {
      return .failure(.notChanged)
    }
    guard board.changeCount == copiedCount else {
      return .failure(.changedWhileReading)
    }

    let result: CaptureResult
    if (board.types ?? []).contains(concealedType)
      || (board.pasteboardItems ?? []).contains(where: { $0.types.contains(concealedType) })
    {
      result = .failure(.concealed)
    } else if let text = board.string(forType: .string),
      !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    {
      result = .success(text)
    } else {
      result = .failure(.noText)
    }

    guard board.changeCount == copiedCount else {
      return .failure(.changedWhileReading)
    }
    let clearedCount = board.clearContents()
    if !snapshot.isEmpty, board.changeCount == clearedCount {
      _ = board.writeObjects(snapshot)
    }
    return result
  }

  private static func prepareCopyEvents() throws(CaptureFailure) -> () -> Void {
    let deadline = ContinuousClock.now + .seconds(1)
    let blocked: CGEventFlags = [.maskAlternate, .maskShift, .maskControl]
    while !CGEventSource.flagsState(.combinedSessionState).intersection(blocked).isEmpty {
      if ContinuousClock.now >= deadline {
        throw .modifiersHeld
      }
      Thread.sleep(forTimeInterval: 0.02)
    }

    let source = CGEventSource(stateID: .privateState)
    let flagsBefore = CGEventSource.flagsState(.combinedSessionState)
    guard
      let down = CGEvent(keyboardEventSource: source, virtualKey: 8, keyDown: true),
      let up = CGEvent(keyboardEventSource: source, virtualKey: 8, keyDown: false)
    else {
      throw .eventFailed
    }

    for event in [down, up] {
      event.flags = .maskCommand
      event.setIntegerValueField(.eventSourceUserData, value: eventSignature)
    }

    return {
      down.post(tap: .cghidEventTap)
      up.post(tap: .cghidEventTap)
      if let restore = CGEvent(source: source) {
        restore.type = .flagsChanged
        restore.flags = flagsBefore
        restore.setIntegerValueField(.eventSourceUserData, value: eventSignature)
        restore.post(tap: .cghidEventTap)
      }
    }
  }
}
