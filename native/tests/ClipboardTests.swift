import AppKit

private final class TestPasteboard: CapturePasteboard {
  private let board = NSPasteboard.withUniqueName()

  var hidesItems = false
  var hidesTypes = false
  var afterSnapshotRead: (() -> Void)?
  var afterTextRead: (() -> Void)?
  var afterClear: (() -> Void)?

  init() {
    replace("original")
  }

  deinit {
    board.releaseGlobally()
  }

  var changeCount: Int { board.changeCount }
  var types: [NSPasteboard.PasteboardType]? { hidesTypes ? nil : board.types }

  var pasteboardItems: [NSPasteboardItem]? {
    defer {
      let update = afterSnapshotRead
      afterSnapshotRead = nil
      update?()
    }
    return hidesItems ? nil : board.pasteboardItems
  }

  var text: String? { board.string(forType: .string) }

  func string(forType type: NSPasteboard.PasteboardType) -> String? {
    defer { afterTextRead?() }
    return board.string(forType: type)
  }

  func clearContents() -> Int {
    defer { afterClear?() }
    return board.clearContents()
  }

  func writeObjects(_ objects: [any NSPasteboardWriting]) -> Bool {
    board.writeObjects(objects)
  }

  func seedMultipleItems() {
    let first = NSPasteboardItem()
    first.setString("original", forType: .string)
    first.setData(Data([0, 127, 255]), forType: .png)
    _ = board.clearContents()
    precondition(board.writeObjects([first, "second" as NSString]))
  }

  func replace(_ text: String, type: NSPasteboard.PasteboardType = .string) {
    _ = board.clearContents()
    precondition(board.setString(text, forType: type))
  }
}

@main
struct ClipboardTests {
  static func main() throws {
    let normal = TestPasteboard()
    normal.seedMultipleItems()
    let success = captureSelection(on: normal) { { normal.replace("コピーされた文章") } }
    guard case .success("コピーされた文章") = success else { preconditionFailure("copy failed") }
    let restored = normal.pasteboardItems ?? []
    precondition(restored.map { $0.string(forType: .string) } == ["original", "second"])
    precondition(restored.first?.data(forType: .png) == Data([0, 127, 255]))

    let noCopy = TestPasteboard()
    let originalCount = noCopy.changeCount
    let start = ContinuousClock.now
    let timeout = captureSelection(on: noCopy) { {} }
    guard case .failure(.notChanged) = timeout else { preconditionFailure("copy didn't time out") }
    precondition(ContinuousClock.now - start >= .milliseconds(300))
    precondition(noCopy.text == "original" && noCopy.changeCount == originalCount)

    let unreadable = TestPasteboard()
    unreadable.hidesItems = true
    let unreadableCount = unreadable.changeCount
    let denied = captureSelection(on: unreadable) {
      preconditionFailure("prepared copy without a restorable snapshot")
    }
    guard case .failure(.unreadableClipboard) = denied else {
      preconditionFailure("accepted an unreadable clipboard")
    }
    precondition(unreadable.text == "original" && unreadable.changeCount == unreadableCount)

    unreadable.hidesTypes = true
    let hiddenMetadata = captureSelection(on: unreadable) {
      preconditionFailure("prepared copy with unreadable metadata")
    }
    guard case .failure(.unreadableClipboard) = hiddenMetadata else {
      preconditionFailure("treated missing metadata as an empty clipboard")
    }
    precondition(unreadable.text == "original" && unreadable.changeCount == unreadableCount)

    let empty = TestPasteboard()
    _ = empty.clearContents()
    let fromEmpty = captureSelection(on: empty) { { empty.replace("selection") } }
    guard case .success("selection") = fromEmpty else {
      preconditionFailure("blank clipboard prevented capture")
    }
    precondition(empty.pasteboardItems?.isEmpty == true)

    let duringSnapshot = TestPasteboard()
    duringSnapshot.afterSnapshotRead = { duringSnapshot.replace("external") }
    let invalidSnapshot = captureSelection(on: duringSnapshot) {
      preconditionFailure("prepared copy with a stale snapshot")
    }
    guard case .failure(.changedBeforeCopy) = invalidSnapshot else {
      preconditionFailure("accepted snapshot despite external update")
    }
    precondition(duringSnapshot.text == "external")

    let whilePreparing = TestPasteboard()
    let stale = captureSelection(on: whilePreparing) {
      whilePreparing.replace("external")
      return { preconditionFailure("posted copy after external update") }
    }
    guard case .failure(.changedBeforeCopy) = stale else {
      preconditionFailure("accepted version observed before external update")
    }
    precondition(whilePreparing.text == "external")

    let duringRead = TestPasteboard()
    duringRead.afterTextRead = { duringRead.replace("external") }
    let raced = captureSelection(on: duringRead) { { duringRead.replace("copied") } }
    guard case .failure(.changedWhileReading) = raced else {
      preconditionFailure("accepted text despite external update")
    }
    precondition(duringRead.text == "external")

    let afterRead = TestPasteboard()
    afterRead.afterTextRead = { afterRead.replace("external") }
    let emptyRaced = captureSelection(on: afterRead) { { afterRead.replace(" ") } }
    guard case .failure(.changedWhileReading) = emptyRaced else {
      preconditionFailure("accepted empty copy despite external update")
    }
    precondition(afterRead.text == "external")

    let betweenWrites = TestPasteboard()
    betweenWrites.afterClear = { betweenWrites.replace("external") }
    _ = captureSelection(on: betweenWrites) { { betweenWrites.replace("copied") } }
    precondition(betweenWrites.text == "external")
    precondition(betweenWrites.pasteboardItems?.count == 1)

    let concealed = TestPasteboard()
    concealed.afterTextRead = { preconditionFailure("read text from a concealed copy") }
    let hidden = captureSelection(on: concealed) {
      {
        concealed.replace("secret", type: .init("org.nspasteboard.ConcealedType"))
        _ = concealed.writeObjects(["hidden text" as NSString])
      }
    }
    guard case .failure(.concealed) = hidden else { preconditionFailure("accepted concealed copy") }
    precondition(concealed.text == "original")

    let encoder = JSONEncoder()
    for (id, result) in [success, timeout].enumerated() {
      let data = try encoder.encode(Response(id: id + 1, result: result))
      print(String(decoding: data, as: UTF8.self))
    }
  }
}
