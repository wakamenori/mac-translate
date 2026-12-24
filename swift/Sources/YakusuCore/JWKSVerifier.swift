import Foundation
import Security

public enum JWKSVerifierError: Error, Equatable, Sendable {
  case malformedJWT, keyNotFound, invalidJWK, invalidSignature
  case unsupportedAlgorithm(String)
  case invalidIssuer, invalidAudience, invalidAuthorizedParty
  case missingIssuedAt, tokenExpired, tokenNotYetValid, invalidNonce, subjectMismatch
}

public struct JWK: Decodable, Sendable {
  public let kty: String
  public let kid, alg, use, n, e, crv, x, y: String?

  public init(
    kty: String,
    kid: String? = nil,
    alg: String? = nil,
    use: String? = nil,
    n: String? = nil,
    e: String? = nil,
    crv: String? = nil,
    x: String? = nil,
    y: String? = nil
  ) {
    self.kty = kty
    self.kid = kid
    self.alg = alg
    self.use = use
    self.n = n
    self.e = e
    self.crv = crv
    self.x = x
    self.y = y
  }
}

public struct JWKSet: Decodable, Sendable {
  public let keys: [JWK]
  public init(keys: [JWK]) { self.keys = keys }
}

public struct VerifiedClaims: Sendable, Equatable {
  public let subject: String
  public let issuer, email, nonce, azp: String?
  public let iat: Double?
  public let exp: Double
}

public struct VerificationPolicy: Sendable {
  public let issuer: String
  public let audience: String
  public let allowedAlgorithms: Set<String>
  public let requireIssuedAt: Bool
  public let expectedNonce: String?
  public let expectedSubject: String?
  public let clockLeewaySeconds: TimeInterval
  public let now: Date

  public init(
    issuer: String,
    audience: String,
    allowedAlgorithms: Set<String> = ["RS256"],
    requireIssuedAt: Bool = true,
    expectedNonce: String? = nil,
    expectedSubject: String? = nil,
    clockLeewaySeconds: TimeInterval = 30,
    now: Date = Date()
  ) {
    self.issuer = issuer
    self.audience = audience
    self.allowedAlgorithms = allowedAlgorithms
    self.requireIssuedAt = requireIssuedAt
    self.expectedNonce = expectedNonce
    self.expectedSubject = expectedSubject
    self.clockLeewaySeconds = clockLeewaySeconds
    self.now = now
  }
}

private struct JWTHeader: Decodable {
  let alg: String
  let kid: String?
}

private struct RawClaims: Decodable {
  let sub: String
  let iss, azp, nonce, email: String?
  let aud: AudienceValue?
  let iat, nbf: Double?
  let exp: Double

  enum AudienceValue: Decodable {
    case single(String)
    case multiple([String])

    init(from decoder: Decoder) throws {
      let c = try decoder.singleValueContainer()
      if let s = try? c.decode(String.self) {
        self = .single(s)
      } else {
        self = .multiple(try c.decode([String].self))
      }
    }

    var values: [String] {
      switch self {
      case .single(let s): [s]
      case .multiple(let list): list
      }
    }
  }
}

public enum JWKSVerifier {
  public static func base64URLDecode(_ input: String) -> Data? {
    var base64 =
      input
      .replacingOccurrences(of: "-", with: "+")
      .replacingOccurrences(of: "_", with: "/")
    let rem = base64.count % 4
    if rem == 1 { return nil }
    if rem > 0 { base64.append(String(repeating: "=", count: 4 - rem)) }
    return Data(base64Encoded: base64)
  }

  public static func base64URLEncode(_ data: Data) -> String {
    data.base64EncodedString()
      .replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }

  public static func verify(
    jwt: String,
    jwks: JWKSet,
    policy: VerificationPolicy
  ) throws(JWKSVerifierError) -> VerifiedClaims {
    let parts = jwt.split(separator: ".", omittingEmptySubsequences: false)
    guard parts.count == 3,
      let headerData = base64URLDecode(String(parts[0])),
      let payloadData = base64URLDecode(String(parts[1])),
      let signatureData = base64URLDecode(String(parts[2])),
      let header = try? JSONDecoder().decode(JWTHeader.self, from: headerData),
      let claims = try? JSONDecoder().decode(RawClaims.self, from: payloadData),
      !claims.sub.isEmpty
    else { throw .malformedJWT }

    guard header.alg == "RS256" || header.alg == "ES256",
      policy.allowedAlgorithms.contains(header.alg)
    else { throw .unsupportedAlgorithm(header.alg) }

    let candidates = jwks.keys.filter { key in
      if let kid = header.kid, key.kid != kid { return false }
      if let use = key.use, use != "sig" { return false }
      if let alg = key.alg, alg != header.alg { return false }
      if header.alg == "RS256" && key.kty != "RSA" { return false }
      if header.alg == "ES256" && key.kty != "EC" { return false }
      return true
    }
    guard !candidates.isEmpty else { throw .keyNotFound }

    let signingInput = Data("\(parts[0]).\(parts[1])".utf8)
    let verified = candidates.contains { jwk in
      guard let secKey = try? makeSecKey(from: jwk) else { return false }
      return verifySignature(
        alg: header.alg,
        key: secKey,
        signingInput: signingInput,
        rawSignature: signatureData
      )
    }
    guard verified else { throw .invalidSignature }

    guard claims.iss == policy.issuer else { throw .invalidIssuer }
    guard let aud = claims.aud, aud.values.contains(policy.audience) else { throw .invalidAudience }
    if aud.values.count > 1 || claims.azp != nil {
      guard claims.azp == policy.audience else { throw .invalidAuthorizedParty }
    }
    if policy.requireIssuedAt && claims.iat == nil { throw .missingIssuedAt }

    let nowSec = policy.now.timeIntervalSince1970
    guard claims.exp > nowSec - policy.clockLeewaySeconds else { throw .tokenExpired }
    if let iat = claims.iat, iat > nowSec + policy.clockLeewaySeconds { throw .tokenNotYetValid }
    if let nbf = claims.nbf, nbf > nowSec + policy.clockLeewaySeconds { throw .tokenNotYetValid }
    if let expectedNonce = policy.expectedNonce, claims.nonce != expectedNonce {
      throw .invalidNonce
    }
    if let expectedSubject = policy.expectedSubject, claims.sub != expectedSubject {
      throw .subjectMismatch
    }

    return VerifiedClaims(
      subject: claims.sub,
      issuer: claims.iss,
      email: claims.email,
      nonce: claims.nonce,
      azp: claims.azp,
      iat: claims.iat,
      exp: claims.exp
    )
  }

  private static func makeSecKey(from jwk: JWK) throws(JWKSVerifierError) -> SecKey {
    switch jwk.kty {
    case "RSA":
      guard let nStr = jwk.n, let eStr = jwk.e,
        let nData = base64URLDecode(nStr), let eData = base64URLDecode(eStr),
        !nData.isEmpty, !eData.isEmpty
      else { throw .invalidJWK }
      let pkcs1 = encodeASN1Sequence([encodeASN1Integer(nData), encodeASN1Integer(eData)])
      return try createPublicSecKey(data: pkcs1, keyType: kSecAttrKeyTypeRSA)

    case "EC":
      guard jwk.crv == "P-256",
        let xStr = jwk.x, let yStr = jwk.y,
        let xData = base64URLDecode(xStr), let yData = base64URLDecode(yStr),
        xData.count == 32, yData.count == 32
      else { throw .invalidJWK }
      return try createPublicSecKey(
        data: Data([0x04]) + xData + yData, keyType: kSecAttrKeyTypeECSECPrimeRandom
      )

    default:
      throw .invalidJWK
    }
  }

  private static func createPublicSecKey(
    data: Data,
    keyType: CFString
  ) throws(JWKSVerifierError) -> SecKey {
    let attrs: [CFString: Any] = [
      kSecAttrKeyType: keyType,
      kSecAttrKeyClass: kSecAttrKeyClassPublic,
    ]
    var error: Unmanaged<CFError>?
    guard let key = SecKeyCreateWithData(data as CFData, attrs as CFDictionary, &error) else {
      throw .invalidJWK
    }
    return key
  }

  private static func verifySignature(
    alg: String,
    key: SecKey,
    signingInput: Data,
    rawSignature: Data
  ) -> Bool {
    let secAlg: SecKeyAlgorithm
    let signature: Data
    switch alg {
    case "RS256":
      secAlg = .rsaSignatureMessagePKCS1v15SHA256
      signature = rawSignature
    case "ES256":
      guard rawSignature.count == 64 else { return false }
      secAlg = .ecdsaSignatureMessageX962SHA256
      signature = encodeASN1Sequence([
        encodeASN1Integer(Data(rawSignature.prefix(32))),
        encodeASN1Integer(Data(rawSignature.suffix(32))),
      ])
    default:
      return false
    }
    var error: Unmanaged<CFError>?
    return SecKeyVerifySignature(key, secAlg, signingInput as CFData, signature as CFData, &error)
  }

  private static func encodeASN1Tag(_ tag: UInt8, body: Data) -> Data {
    var out = Data([tag])
    if body.count < 0x80 {
      out.append(UInt8(body.count))
    } else {
      var bytes: [UInt8] = []
      var value = body.count
      while value > 0 {
        bytes.insert(UInt8(value & 0xff), at: 0)
        value >>= 8
      }
      out.append(UInt8(0x80 | bytes.count))
      out.append(contentsOf: bytes)
    }
    out.append(body)
    return out
  }

  private static func encodeASN1Integer(_ unsignedBigEndian: Data) -> Data {
    var trimmed = unsignedBigEndian.drop(while: { $0 == 0 })
    if trimmed.isEmpty { trimmed = Data([0]) }
    var body = Data()
    if let first = trimmed.first, (first & 0x80) != 0 { body.append(0x00) }
    body.append(trimmed)
    return encodeASN1Tag(0x02, body: body)
  }

  private static func encodeASN1Sequence(_ elements: [Data]) -> Data {
    encodeASN1Tag(0x30, body: elements.reduce(into: Data(), +=))
  }
}
