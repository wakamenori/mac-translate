import Foundation

public enum SSEDecoderError: Error, Equatable, Sendable {
  case invalidUTF8
  case bufferLimitExceeded
}

public struct SSEByteDecoder: Sendable {
  public static let defaultMaxBufferBytes = 1024 * 1024

  private let maxBufferBytes: Int
  private var lineBuffer: [UInt8]
  private var dataLines: [String]
  private var eventBytes: Int
  private var pendingCR: Bool

  public init(maxBufferBytes: Int = defaultMaxBufferBytes) {
    self.maxBufferBytes = maxBufferBytes
    self.lineBuffer = []
    self.dataLines = []
    self.eventBytes = 0
    self.pendingCR = false
  }

  internal init(
    lineBuffer: [UInt8],
    dataLines: [String],
    pendingCR: Bool,
    maxBufferBytes: Int = defaultMaxBufferBytes
  ) {
    self.maxBufferBytes = maxBufferBytes
    self.lineBuffer = lineBuffer
    self.dataLines = dataLines
    self.eventBytes = dataLines.reduce(0) { $0 + $1.utf8.count }
    self.pendingCR = pendingCR
  }

  internal var snapshotLineString: String {
    String(decoding: lineBuffer, as: UTF8.self)
  }

  internal var snapshotDataLines: [String] { dataLines }
  internal var snapshotPendingCR: Bool { pendingCR }

  public mutating func feed(_ chunk: Data) throws -> [String] {
    try feed(bytes: chunk)
  }

  public mutating func feed<S: Sequence>(bytes: S) throws -> [String] where S.Element == UInt8 {
    var messages: [String] = []
    for byte in bytes {
      if pendingCR {
        pendingCR = false
        if byte == 0x0A {
          continue
        }
      }

      if byte == 0x0D {
        pendingCR = true
        try flushLine(into: &messages)
      } else if byte == 0x0A {
        try flushLine(into: &messages)
      } else {
        if eventBytes + lineBuffer.count + 1 > maxBufferBytes {
          throw SSEDecoderError.bufferLimitExceeded
        }
        lineBuffer.append(byte)
      }
    }
    return messages
  }

  private mutating func flushLine(into messages: inout [String]) throws {
    guard let line = String(bytes: lineBuffer, encoding: .utf8) else {
      throw SSEDecoderError.invalidUTF8
    }
    lineBuffer.removeAll(keepingCapacity: true)

    if line.isEmpty {
      if !dataLines.isEmpty {
        messages.append(dataLines.joined(separator: "\n"))
        dataLines.removeAll(keepingCapacity: true)
        eventBytes = 0
      }
      return
    }

    if line.hasPrefix("data:") {
      var value = String(line.dropFirst(5))
      if value.hasPrefix(" ") {
        value.removeFirst()
      }
      eventBytes += value.utf8.count
      if eventBytes > maxBufferBytes {
        throw SSEDecoderError.bufferLimitExceeded
      }
      dataLines.append(value)
    }
  }
}

public struct SSEState: Equatable, Sendable {
  public var buffer: String
  public var data: [String]
  public var pendingCR: Bool

  public init(buffer: String = "", data: [String] = [], pendingCR: Bool = false) {
    self.buffer = buffer
    self.data = data
    self.pendingCR = pendingCR
  }
}

public enum SSEParser {
  public static func parse(state: SSEState, chunk: String) -> (state: SSEState, messages: [String])
  {
    var decoder = SSEByteDecoder(
      lineBuffer: Array(state.buffer.utf8),
      dataLines: state.data,
      pendingCR: state.pendingCR,
      maxBufferBytes: Int.max
    )
    let messages = (try? decoder.feed(Data(chunk.utf8))) ?? []
    let nextState = SSEState(
      buffer: decoder.snapshotLineString,
      data: decoder.snapshotDataLines,
      pendingCR: decoder.snapshotPendingCR
    )
    return (nextState, messages)
  }
}
