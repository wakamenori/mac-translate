import Darwin
import Foundation
import SQLite3
import Synchronization

public enum StudyStoreError: Error, Equatable, Sendable {
  case invalidFileVersion(Int)
  case itemNotFound(String)
  case sqliteError(String)
  case captureMissingAfterMerge
}

private struct CapturesFile: Codable {
  let version: Int
  let captures: [StudyCapture]
}

private struct LegacyReviewsFile: Codable {
  let version: Int
  let reviews: [StudyReviewEvent]
}

public final class StudyStore: Sendable {
  public let baseDir: URL
  public let capturesURL: URL
  public let reviewsURL: URL
  public let legacyReviewsURL: URL
  public let logURL: URL
  public let lockURL: URL

  private let lock = Mutex(())

  public init(baseDir: URL) {
    self.baseDir = baseDir
    self.capturesURL = baseDir.appendingPathComponent("captures.json")
    self.reviewsURL = baseDir.appendingPathComponent("reviews.sqlite")
    self.legacyReviewsURL = baseDir.appendingPathComponent("reviews.json")
    self.logURL = baseDir.appendingPathComponent("study-log.md")
    self.lockURL = baseDir.appendingPathComponent(".study.lock")
  }

  public convenience init(baseDirPath: String) {
    self.init(baseDir: URL(fileURLWithPath: baseDirPath))
  }

  public func listItems() throws -> [StudyItem] {
    try lock.withLock { _ in
      try listItemsUnlocked()
    }
  }

  public func summary() throws -> StudySummary {
    let items = try listItems()
    return StudyLogic.summarizeStudy(items: items, logPath: logURL.path)
  }

  @discardableResult
  public func ensureMarkdown() throws -> URL {
    try lock.withLock { _ in
      _ = try updateLogUnlocked(appending: nil)
      return logURL
    }
  }

  public func recordCapture(_ capture: StudyCapture) throws -> StudyItem {
    try lock.withLock { _ in
      try withInterprocessLock {
        var captures = try readCapturesUnlocked()
        captures.append(capture)
        try writeCapturesUnlocked(captures)
        if let items = try? updateLogUnlocked(appending: nil),
          let added = items.first(where: { $0.id == capture.id })
        {
          return added
        }
        return StudyItem(
          id: capture.id, createdAt: capture.createdAt, selection: capture.selection,
          sentence: capture.sentence, sentenceTranslation: capture.sentenceTranslation,
          contextBefore: capture.contextBefore, contextAfter: capture.contextAfter,
          meaning: capture.meaning, canonical: capture.canonical, category: capture.category,
          explanation: capture.explanation, status: .learning, reviewCount: 0, solvedCount: 0,
          lastReviewedAt: nil, lastOutcome: nil
        )
      }
    }
  }

  public func undoCapture(id: String) throws -> Bool {
    try lock.withLock { _ in
      try withInterprocessLock {
        let captures = try readCapturesUnlocked()
        let timestamp = StudyLogic.isoTimestamp()
        var updated = false
        let next = captures.map { capture -> StudyCapture in
          guard capture.id == id, capture.deletedAt == nil else { return capture }
          updated = true
          var copy = capture
          copy.deletedAt = timestamp
          return copy
        }
        guard updated else { return false }
        try writeCapturesUnlocked(next)
        _ = try? updateLogUnlocked(appending: nil)
        return true
      }
    }
  }

  public func recordReview(
    itemId: String,
    outcome: ReviewOutcome,
    status: StudyStatus? = nil,
    note: String? = nil,
    reviewedAt: String? = nil
  ) throws -> (item: StudyItem, review: StudyReviewEvent) {
    try lock.withLock { _ in
      let review = StudyReviewEvent(
        id: UUID().uuidString.lowercased(),
        itemId: itemId,
        reviewedAt: reviewedAt ?? StudyLogic.isoTimestamp(),
        outcome: outcome,
        status: status,
        note: note
      )
      let items = try updateLogUnlocked(appending: review)
      guard let updated = items.first(where: { $0.id == itemId }) else {
        throw StudyStoreError.itemNotFound(itemId)
      }
      return (updated, review)
    }
  }

  // MARK: - Private Unlocked Helpers

  private func withInterprocessLock<T>(_ body: () throws -> T) throws -> T {
    try FileManager.default.createDirectory(
      at: baseDir,
      withIntermediateDirectories: true,
      attributes: [.posixPermissions: 0o700]
    )
    let fd = open(lockURL.path, O_CREAT | O_RDWR, S_IRUSR | S_IWUSR)
    guard fd >= 0 else {
      throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
    }
    defer {
      _ = flock(fd, LOCK_UN)
      _ = close(fd)
    }
    while flock(fd, LOCK_EX) != 0 {
      if errno == EINTR { continue }
      throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
    }
    return try body()
  }

  private func listItemsUnlocked() throws -> [StudyItem] {
    let captures = try readCapturesUnlocked()
    var db: OpaquePointer?
    if FileManager.default.fileExists(atPath: reviewsURL.path) {
      let rc = sqlite3_open_v2(reviewsURL.path, &db, SQLITE_OPEN_READONLY, nil)
      guard rc == SQLITE_OK, let opened = db else {
        let msg = db.flatMap { String(cString: sqlite3_errmsg($0)) } ?? "open failed (\(rc))"
        if let db { sqlite3_close(db) }
        throw StudyStoreError.sqliteError(msg)
      }
      defer { sqlite3_close(opened) }
      try execSQL("PRAGMA busy_timeout=5000;", on: opened)
      let reviews = try readReviewsUnlocked(db: opened)
      return StudyLogic.mergeStudyState(captures: captures, reviews: reviews)
    }
    let reviews = try readReviewsUnlocked(db: nil)
    return StudyLogic.mergeStudyState(captures: captures, reviews: reviews)
  }

  private func readCapturesUnlocked() throws -> [StudyCapture] {
    guard let data = try readFileIfExists(capturesURL) else { return [] }
    let file = try JSONDecoder().decode(CapturesFile.self, from: data)
    guard file.version == 1 else { throw StudyStoreError.invalidFileVersion(file.version) }
    return file.captures
  }

  private func writeCapturesUnlocked(_ captures: [StudyCapture]) throws {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
    let data = try encoder.encode(CapturesFile(version: 1, captures: captures))
    try AtomicFileWriter.writePrivate(data, to: capturesURL)
  }

  private func readReviewsUnlocked(db: OpaquePointer?) throws -> [StudyReviewEvent] {
    var reviews: [StudyReviewEvent] = []
    if let legacyData = try readFileIfExists(legacyReviewsURL) {
      let legacy = try JSONDecoder().decode(LegacyReviewsFile.self, from: legacyData)
      guard legacy.version == 1 else { throw StudyStoreError.invalidFileVersion(legacy.version) }
      reviews.append(contentsOf: legacy.reviews)
    }
    guard let db, try hasReviewsTable(on: db) else { return reviews }

    var stmt: OpaquePointer?
    let sql = "SELECT event FROM reviews ORDER BY rowid;"
    guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let query = stmt else {
      throw StudyStoreError.sqliteError(String(cString: sqlite3_errmsg(db)))
    }
    defer { sqlite3_finalize(query) }

    let decoder = JSONDecoder()
    while true {
      let step = sqlite3_step(query)
      if step == SQLITE_ROW {
        guard let cText = sqlite3_column_text(query, 0) else { continue }
        let raw = String(cString: cText)
        let event = try decoder.decode(StudyReviewEvent.self, from: Data(raw.utf8))
        reviews.append(event)
      } else if step == SQLITE_DONE {
        break
      } else {
        throw StudyStoreError.sqliteError(String(cString: sqlite3_errmsg(db)))
      }
    }
    return reviews
  }

  private func updateLogUnlocked(appending event: StudyReviewEvent?) throws -> [StudyItem] {
    try FileManager.default.createDirectory(
      at: baseDir,
      withIntermediateDirectories: true,
      attributes: [.posixPermissions: 0o700]
    )
    let fd = open(reviewsURL.path, O_WRONLY | O_CREAT, S_IRUSR | S_IWUSR)
    if fd >= 0 { _ = close(fd) }

    var db: OpaquePointer?
    let flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE
    let rc = sqlite3_open_v2(reviewsURL.path, &db, flags, nil)
    guard rc == SQLITE_OK, let opened = db else {
      let msg = db.flatMap { String(cString: sqlite3_errmsg($0)) } ?? "open failed (\(rc))"
      if let db { sqlite3_close(db) }
      throw StudyStoreError.sqliteError(msg)
    }
    defer { sqlite3_close(opened) }

    try execSQL("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;", on: opened)
    try execSQL("BEGIN IMMEDIATE;", on: opened)
    var committed = false
    defer {
      if !committed { _ = sqlite3_exec(opened, "ROLLBACK;", nil, nil, nil) }
    }

    let captures = try readCapturesUnlocked()
    if let event {
      let isActive = captures.contains { $0.id == event.itemId && $0.deletedAt == nil }
      guard isActive else { throw StudyStoreError.itemNotFound(event.itemId) }
      try execSQL("CREATE TABLE IF NOT EXISTS reviews (event TEXT NOT NULL);", on: opened)
      try insertReview(event, on: opened)
    }

    let reviews = try readReviewsUnlocked(db: opened)
    let items = StudyLogic.mergeStudyState(captures: captures, reviews: reviews)
    let markdown = StudyLogic.formatStudyMarkdown(items: items)
    try AtomicFileWriter.writePrivate(Data(markdown.utf8), to: logURL)
    try execSQL("COMMIT;", on: opened)
    committed = true
    return items
  }

  private func hasReviewsTable(on db: OpaquePointer) throws -> Bool {
    var stmt: OpaquePointer?
    let sql = "SELECT 1 FROM sqlite_schema WHERE name = 'reviews';"
    guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let query = stmt else {
      throw StudyStoreError.sqliteError(String(cString: sqlite3_errmsg(db)))
    }
    defer { sqlite3_finalize(query) }
    let step = sqlite3_step(query)
    if step == SQLITE_ROW { return true }
    if step == SQLITE_DONE { return false }
    throw StudyStoreError.sqliteError(String(cString: sqlite3_errmsg(db)))
  }

  private func insertReview(_ event: StudyReviewEvent, on db: OpaquePointer) throws {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.withoutEscapingSlashes]
    let jsonData = try encoder.encode(event)
    guard let jsonText = String(data: jsonData, encoding: .utf8) else {
      throw StudyStoreError.sqliteError("Failed to UTF-8 encode review event")
    }

    var stmt: OpaquePointer?
    let sql = "INSERT INTO reviews (event) VALUES (?);"
    guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let insert = stmt else {
      throw StudyStoreError.sqliteError(String(cString: sqlite3_errmsg(db)))
    }
    defer { sqlite3_finalize(insert) }

    let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
    guard sqlite3_bind_text(insert, 1, jsonText, -1, transient) == SQLITE_OK else {
      throw StudyStoreError.sqliteError(String(cString: sqlite3_errmsg(db)))
    }
    guard sqlite3_step(insert) == SQLITE_DONE else {
      throw StudyStoreError.sqliteError(String(cString: sqlite3_errmsg(db)))
    }
  }

  private func execSQL(_ sql: String, on db: OpaquePointer) throws {
    var errPtr: UnsafeMutablePointer<CChar>?
    let rc = sqlite3_exec(db, sql, nil, nil, &errPtr)
    if rc != SQLITE_OK {
      let msg = errPtr.map { String(cString: $0) } ?? String(cString: sqlite3_errmsg(db))
      if let errPtr { sqlite3_free(errPtr) }
      throw StudyStoreError.sqliteError(msg)
    }
  }

  private func readFileIfExists(_ url: URL) throws -> Data? {
    do {
      return try Data(contentsOf: url)
    } catch let error as NSError
      where error.domain == NSCocoaErrorDomain && error.code == NSFileReadNoSuchFileError
    {
      return nil
    } catch let error as NSError
      where error.domain == NSPOSIXErrorDomain && error.code == Int(ENOENT)
    {
      return nil
    }
  }
}
