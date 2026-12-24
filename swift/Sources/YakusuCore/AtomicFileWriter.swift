import Darwin
import Foundation

public enum AtomicFileWriterError: Error, Equatable, Sendable {
  case openFailed(Int32)
  case writeFailed(Int32)
  case syncFailed(Int32)
  case closeFailed(Int32)
  case renameFailed(Int32)
}

public enum AtomicFileWriter {
  public static func writePrivate(_ data: Data, to url: URL) throws {
    let dir = url.deletingLastPathComponent()
    try FileManager.default.createDirectory(
      at: dir,
      withIntermediateDirectories: true,
      attributes: [.posixPermissions: 0o700]
    )

    let tempURL = dir.appendingPathComponent(".\(url.lastPathComponent).tmp-\(UUID().uuidString)")
    let fd = open(tempURL.path, O_WRONLY | O_CREAT | O_EXCL, S_IRUSR | S_IWUSR)
    guard fd >= 0 else {
      throw AtomicFileWriterError.openFailed(errno)
    }

    var fdOpen = true
    var moved = false
    defer {
      if fdOpen { _ = close(fd) }
      if !moved { _ = unlink(tempURL.path) }
    }

    try data.withUnsafeBytes { rawBuffer in
      guard let base = rawBuffer.baseAddress else { return }
      var written = 0
      while written < rawBuffer.count {
        let count = Darwin.write(fd, base.advanced(by: written), rawBuffer.count - written)
        if count < 0 {
          if errno == EINTR { continue }
          throw AtomicFileWriterError.writeFailed(errno)
        }
        written += count
      }
    }

    if fsync(fd) != 0 && errno != EINVAL && errno != ENOTSUP {
      throw AtomicFileWriterError.syncFailed(errno)
    }

    fdOpen = false
    if close(fd) != 0 {
      throw AtomicFileWriterError.closeFailed(errno)
    }

    if rename(tempURL.path, url.path) != 0 {
      throw AtomicFileWriterError.renameFailed(errno)
    }
    moved = true
  }
}
