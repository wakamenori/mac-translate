import AppKit
import ApplicationServices
import NaturalLanguage

private func prepareCopy() throws(CaptureFailure) -> () -> Void {
  let deadline = ContinuousClock.now + .seconds(1)
  let blocked: CGEventFlags = [.maskAlternate, .maskShift, .maskControl]
  while !CGEventSource.flagsState(.combinedSessionState).intersection(blocked).isEmpty {
    if ContinuousClock.now >= deadline { throw .modifiersHeld }
    Thread.sleep(forTimeInterval: 0.02)
  }
  let source = CGEventSource(stateID: .privateState)
  let flagsBefore = CGEventSource.flagsState(.combinedSessionState)
  guard let down = CGEvent(keyboardEventSource: source, virtualKey: 8, keyDown: true),
    let up = CGEvent(keyboardEventSource: source, virtualKey: 8, keyDown: false)
  else {
    throw .eventFailed
  }
  for event in [down, up] {
    event.flags = .maskCommand
    event.setIntegerValueField(.eventSourceUserData, value: 0x5961_6b75_7375)
  }
  return {
    down.post(tap: .cghidEventTap)
    up.post(tap: .cghidEventTap)
    // The session keeps the last posted flags until a real key event. Restore the previous flags.
    if let restore = CGEvent(source: source) {
      restore.type = .flagsChanged
      restore.flags = flagsBefore
      restore.setIntegerValueField(.eventSourceUserData, value: 0x5961_6b75_7375)
      restore.post(tap: .cghidEventTap)
    }
  }
}

private actor LanguageDetector {
  private let recognizer = NLLanguageRecognizer()

  func detect(_ text: String) -> Language {
    recognizer.reset()
    recognizer.processString(String(text.prefix(1200)))
    let top = recognizer.languageHypotheses(withMaximum: 1).first
    return Language(language: top?.key.rawValue, confidence: top?.value ?? 0)
  }
}

private final class HelperServer: Sendable {
  private let detector = LanguageDetector()
  private let outputQueue = DispatchQueue(label: "yakusu.helper.output")
  private let captureQueue = DispatchQueue(label: "yakusu.helper.capture", qos: .userInitiated)
  private let captureSlot = DispatchSemaphore(value: 1)

  func start() {
    Thread.detachNewThread { self.serve() }
  }

  private func respond(_ id: Int, _ result: some Encodable) {
    guard var data = try? JSONEncoder().encode(Response(id: id, result: result)) else { return }
    data.append(10)
    outputQueue.sync { FileHandle.standardOutput.write(data) }
  }

  private func frontmostBundleId() -> String {
    DispatchQueue.main.sync {
      NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? ""
    }
  }

  private func capture() -> CaptureResult {
    guard AXIsProcessTrusted(), CGPreflightPostEventAccess() else {
      return .failure(.noPermission)
    }
    let bundle = frontmostBundleId().lowercased()
    let passwordMarkers = [
      "com.apple.passwords", "com.apple.keychainaccess", "1password", "onepassword", "lastpass",
      "bitwarden",
    ]
    guard !passwordMarkers.contains(where: { bundle.contains($0) }) else {
      return .failure(.passwordManager)
    }
    return captureSelection(on: NSPasteboard.general, prepareCopy: prepareCopy)
  }

  private func serve() {
    let decoder = JSONDecoder()
    while let line = readLine() {
      guard let request = try? decoder.decode(Request.self, from: Data(line.utf8)) else { continue }
      switch request.operation {
      case .permissions:
        respond(
          request.id,
          Permissions(accessibility: AXIsProcessTrusted(), postEvent: CGPreflightPostEventAccess()))
      case .frontmost:
        respond(request.id, Frontmost(bundleId: frontmostBundleId()))
      case .copySelection:
        guard captureSlot.wait(timeout: .now()) == .success else {
          respond(request.id, CaptureResult.failure(.busy))
          continue
        }
        captureQueue.async {
          let result = autoreleasepool { self.capture() }
          self.captureSlot.signal()
          self.respond(request.id, result)
        }
      case .detectLanguage(let text):
        Task { respond(request.id, await detector.detect(text)) }
      case .unknown:
        respond(request.id, UnknownOperation())
      }
    }
    exit(0)
  }
}

HelperServer().start()
// NSWorkspace refreshes frontmostApplication from the main run loop.
RunLoop.main.run()
