import AppKit
import ApplicationServices
import NaturalLanguage

let outputLock = NSLock()
let captureLock = NSLock()
let languageLock = NSLock()
let recognizer = NLLanguageRecognizer()
let concealed = NSPasteboard.PasteboardType("org.nspasteboard.ConcealedType")
let passwordMarkers = ["com.apple.passwords", "com.apple.keychainaccess", "1password", "onepassword", "lastpass", "bitwarden"]

func respond(_ id: Int, _ result: [String: Any]) {
    let value: [String: Any] = ["id": id, "result": result]
    guard let data = try? JSONSerialization.data(withJSONObject: value) else { return }
    outputLock.lock()
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data([10]))
    outputLock.unlock()
}

func capture() -> [String: Any] {
    guard captureLock.try() else { return ["ok": false, "reason": "busy"] }
    defer { captureLock.unlock() }
    guard AXIsProcessTrusted(), CGPreflightPostEventAccess() else {
        return ["ok": false, "reason": "no-permission"]
    }
    let bundle = NSWorkspace.shared.frontmostApplication?.bundleIdentifier?.lowercased() ?? ""
    guard !passwordMarkers.contains(where: { bundle.contains($0) }) else {
        return ["ok": false, "reason": "password-manager"]
    }
    let board = NSPasteboard.general
    var snapshot: [[NSPasteboard.PasteboardType: Data]] = []
    for item in board.pasteboardItems ?? [] {
        var saved: [NSPasteboard.PasteboardType: Data] = [:]
        for type in item.types {
            if let data = item.data(forType: type) { saved[type] = data }
        }
        if !saved.isEmpty { snapshot.append(saved) }
    }
    let initialCount = board.changeCount
    let deadline = Date().addingTimeInterval(1)
    let blocked: CGEventFlags = [.maskAlternate, .maskShift, .maskControl]
    while !CGEventSource.flagsState(.combinedSessionState).intersection(blocked).isEmpty {
        if Date() >= deadline { return ["ok": false, "reason": "modifiers-held"] }
        Thread.sleep(forTimeInterval: 0.02)
    }
    guard board.changeCount == initialCount else { return ["ok": false, "reason": "changed-before-copy"] }
    let source = CGEventSource(stateID: .privateState)
    let flagsBefore = CGEventSource.flagsState(.combinedSessionState)
    guard let down = CGEvent(keyboardEventSource: source, virtualKey: 8, keyDown: true),
          let up = CGEvent(keyboardEventSource: source, virtualKey: 8, keyDown: false) else {
        return ["ok": false, "reason": "event-failed"]
    }
    for event in [down, up] {
        event.flags = .maskCommand
        event.setIntegerValueField(.eventSourceUserData, value: 0x59616b757375)
    }
    down.post(tap: .cghidEventTap)
    up.post(tap: .cghidEventTap)
    // The session keeps the flags of the last posted event, so Command would read as held until the next real key event.
    // Put back the modifier state from before the copy.
    if let restore = CGEvent(source: source) {
        restore.type = .flagsChanged
        restore.flags = flagsBefore
        restore.setIntegerValueField(.eventSourceUserData, value: 0x59616b757375)
        restore.post(tap: .cghidEventTap)
    }
    defer {
        board.clearContents()
        let items = snapshot.map { saved -> NSPasteboardItem in
            let item = NSPasteboardItem()
            for (type, data) in saved { item.setData(data, forType: type) }
            return item
        }
        if !items.isEmpty { board.writeObjects(items) }
    }
    let copyDeadline = Date().addingTimeInterval(0.3)
    while board.changeCount == initialCount && Date() < copyDeadline {
        Thread.sleep(forTimeInterval: 0.005)
    }
    guard board.changeCount != initialCount else { return ["ok": false, "reason": "not-changed"] }
    guard !(board.types ?? []).contains(concealed),
          !(board.pasteboardItems ?? []).contains(where: { $0.types.contains(concealed) }) else {
        return ["ok": false, "reason": "concealed"]
    }
    let count = board.changeCount
    guard let text = board.string(forType: .string), !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
        return ["ok": false, "reason": "no-text"]
    }
    guard board.changeCount == count else { return ["ok": false, "reason": "changed-while-reading"] }
    return ["ok": true, "text": text]
}

func serve() {
  while let line = readLine() {
    guard let data = line.data(using: .utf8),
          let request = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let id = request["id"] as? Int, let op = request["op"] as? String else { continue }
    DispatchQueue.global(qos: .userInitiated).async {
        autoreleasepool {
            switch op {
            case "permissions":
                respond(id, ["accessibility": AXIsProcessTrusted(), "postEvent": CGPreflightPostEventAccess()])
            case "frontmost":
                respond(id, ["bundleId": NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? ""])
            case "copySelection":
                respond(id, capture())
            case "detectLanguage":
                let text = String((request["text"] as? String ?? "").prefix(1200))
                languageLock.lock()
                recognizer.reset()
                recognizer.processString(text)
                let top = recognizer.languageHypotheses(withMaximum: 1).first
                let result: [String: Any] = ["language": top?.key.rawValue ?? NSNull(), "confidence": top?.value ?? 0]
                languageLock.unlock()
                respond(id, result)
            default:
                respond(id, ["error": "unknown-operation"])
            }
        }
    }
  }
  exit(0)
}

// NSWorkspace refreshes frontmostApplication from the main run loop, so the main thread must keep spinning.
Thread.detachNewThread(serve)
RunLoop.main.run()
