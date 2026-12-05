import AppKit

protocol CapturePasteboard {
  var changeCount: Int { get }
  var pasteboardItems: [NSPasteboardItem]? { get }
  var types: [NSPasteboard.PasteboardType]? { get }

  func string(forType type: NSPasteboard.PasteboardType) -> String?
  func clearContents() -> Int
  func writeObjects(_ objects: [any NSPasteboardWriting]) -> Bool
}

extension NSPasteboard: CapturePasteboard {}

func captureSelection(
  on board: any CapturePasteboard,
  prepareCopy: () throws(CaptureFailure) -> () -> Void
) -> CaptureResult {
  let initialCount = board.changeCount
  guard let types = board.types, let originals = board.pasteboardItems else {
    return .failure(.unreadableClipboard)
  }
  guard board.changeCount == initialCount else { return .failure(.changedBeforeCopy) }
  guard types.isEmpty || !originals.isEmpty else { return .failure(.unreadableClipboard) }
  var snapshot: [NSPasteboardItem] = []
  for original in originals {
    let item = NSPasteboardItem()
    for type in original.types {
      guard let data = original.data(forType: type), item.setData(data, forType: type) else {
        return .failure(.unreadableClipboard)
      }
    }
    if !item.types.isEmpty { snapshot.append(item) }
  }
  guard types.isEmpty || !snapshot.isEmpty else { return .failure(.unreadableClipboard) }
  guard board.changeCount == initialCount else { return .failure(.changedBeforeCopy) }

  let postCopy: () -> Void
  do {
    postCopy = try prepareCopy()
  } catch {
    return .failure(error)
  }
  guard board.changeCount == initialCount else { return .failure(.changedBeforeCopy) }
  postCopy()

  let deadline = ContinuousClock.now + .milliseconds(300)
  var copiedCount = initialCount
  while ContinuousClock.now < deadline {
    copiedCount = board.changeCount
    if copiedCount != initialCount { break }
    Thread.sleep(forTimeInterval: 0.005)
  }
  guard copiedCount != initialCount else { return .failure(.notChanged) }
  guard board.changeCount == copiedCount else { return .failure(.changedWhileReading) }

  let concealed = NSPasteboard.PasteboardType("org.nspasteboard.ConcealedType")
  let result: CaptureResult
  if (board.types ?? []).contains(concealed)
    || (board.pasteboardItems ?? []).contains(where: { $0.types.contains(concealed) })
  {
    result = .failure(.concealed)
  } else if let text = board.string(forType: .string),
    !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  {
    result = .success(text)
  } else {
    result = .failure(.noText)
  }

  // The first change after posting is only a candidate copy. AppKit exposes neither its source
  // nor a conditional clear, so another writer can still race the version check and clear.
  guard board.changeCount == copiedCount else { return .failure(.changedWhileReading) }
  let clearedCount = board.clearContents()
  if !snapshot.isEmpty, board.changeCount == clearedCount {
    _ = board.writeObjects(snapshot)
  }
  return result
}
