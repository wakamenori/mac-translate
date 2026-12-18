import CryptoKit
import Foundation
import Security
import Testing

@testable import YakusuCore

@Suite("Zero-dependency JWKS JWT Verifier")
struct JWKSVerifierTests {
  @Test("Verifies valid RS256 JWT with iat, azp, and subject binding")
  func verifiesRS256Strict() throws {
    let attrs: [CFString: Any] = [
      kSecAttrKeyType: kSecAttrKeyTypeRSA,
      kSecAttrKeySizeInBits: 2048,
    ]
    var error: Unmanaged<CFError>?
    let privateKey = try #require(SecKeyCreateRandomKey(attrs as CFDictionary, &error))
    let publicKey = try #require(SecKeyCopyPublicKey(privateKey))
    let pubDER = try #require(SecKeyCopyExternalRepresentation(publicKey, &error) as Data?)
    let (n, e) = try parsePKCS1RSAPublicKey(pubDER)

    let jwk = JWK(
      kty: "RSA",
      kid: "rsa-1",
      alg: "RS256",
      use: "sig",
      n: JWKSVerifier.base64URLEncode(n),
      e: JWKSVerifier.base64URLEncode(e)
    )

    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let header = #"{"alg":"RS256","kid":"rsa-1","typ":"JWT"}"#
    let payload =
      #"{"sub":"user-rsa","iss":"https://auth.openai.com","aud":["client-abc","other"],"azp":"client-abc","iat":1799999900,"exp":1800003600,"nonce":"n-1"}"#
    let signingInput =
      "\(JWKSVerifier.base64URLEncode(Data(header.utf8))).\(JWKSVerifier.base64URLEncode(Data(payload.utf8)))"
    let sig = try #require(
      SecKeyCreateSignature(
        privateKey,
        .rsaSignatureMessagePKCS1v15SHA256,
        Data(signingInput.utf8) as CFData,
        &error
      ) as Data?
    )
    let jwt = "\(signingInput).\(JWKSVerifier.base64URLEncode(sig))"

    let claims = try JWKSVerifier.verify(
      jwt: jwt,
      jwks: JWKSet(keys: [jwk]),
      policy: VerificationPolicy(
        issuer: "https://auth.openai.com",
        audience: "client-abc",
        allowedAlgorithms: ["RS256"],
        requireIssuedAt: true,
        expectedNonce: "n-1",
        expectedSubject: "user-rsa",
        now: now
      )
    )
    #expect(claims.subject == "user-rsa")
    #expect(claims.azp == "client-abc")

    // Subject mismatch on refresh must fail
    #expect(throws: JWKSVerifierError.subjectMismatch) {
      try JWKSVerifier.verify(
        jwt: jwt,
        jwks: JWKSet(keys: [jwk]),
        policy: VerificationPolicy(
          issuer: "https://auth.openai.com",
          audience: "client-abc",
          expectedSubject: "other-user",
          now: now
        )
      )
    }
  }

  @Test("Rejects missing iat, wrong azp, ES256 when RS256-only, and alg=none")
  func enforcesStrictPolicy() throws {
    let privateKey = P256.Signing.PrivateKey()
    let rawPub = privateKey.publicKey.rawRepresentation
    let jwk = JWK(
      kty: "EC",
      kid: "ec-1",
      alg: "ES256",
      crv: "P-256",
      x: JWKSVerifier.base64URLEncode(Data(rawPub.prefix(32))),
      y: JWKSVerifier.base64URLEncode(Data(rawPub.suffix(32)))
    )
    let now = Date(timeIntervalSince1970: 1_800_000_000)

    // ES256 rejected by default RS256-only policy
    let header = JWKSVerifier.base64URLEncode(Data(#"{"alg":"ES256","kid":"ec-1"}"#.utf8))
    let payloadNoIat = JWKSVerifier.base64URLEncode(
      Data(#"{"sub":"u","iss":"https://auth.openai.com","aud":"client-abc","exp":1800003600}"#.utf8)
    )
    let sig = try privateKey.signature(for: Data("\(header).\(payloadNoIat)".utf8))
      .rawRepresentation
    let jwt = "\(header).\(payloadNoIat).\(JWKSVerifier.base64URLEncode(sig))"

    #expect(throws: JWKSVerifierError.unsupportedAlgorithm("ES256")) {
      try JWKSVerifier.verify(
        jwt: jwt,
        jwks: JWKSet(keys: [jwk]),
        policy: VerificationPolicy(
          issuer: "https://auth.openai.com", audience: "client-abc", now: now)
      )
    }

    // Missing iat rejected even when ES256 is allowed
    #expect(throws: JWKSVerifierError.missingIssuedAt) {
      try JWKSVerifier.verify(
        jwt: jwt,
        jwks: JWKSet(keys: [jwk]),
        policy: VerificationPolicy(
          issuer: "https://auth.openai.com",
          audience: "client-abc",
          allowedAlgorithms: ["ES256"],
          requireIssuedAt: true,
          now: now
        )
      )
    }

    // Wrong azp on multi-audience JWT rejected
    let payloadWrongAzp = JWKSVerifier.base64URLEncode(
      Data(
        #"{"sub":"u","iss":"https://auth.openai.com","aud":["client-abc","other"],"azp":"other","iat":1799999900,"exp":1800003600}"#
          .utf8
      )
    )
    let sigWrongAzp = try privateKey.signature(for: Data("\(header).\(payloadWrongAzp)".utf8))
      .rawRepresentation
    let jwtWrongAzp = "\(header).\(payloadWrongAzp).\(JWKSVerifier.base64URLEncode(sigWrongAzp))"
    #expect(throws: JWKSVerifierError.invalidAuthorizedParty) {
      try JWKSVerifier.verify(
        jwt: jwtWrongAzp,
        jwks: JWKSet(keys: [jwk]),
        policy: VerificationPolicy(
          issuer: "https://auth.openai.com",
          audience: "client-abc",
          allowedAlgorithms: ["ES256"],
          now: now
        )
      )
    }

    // alg=none rejected even if listed in allowedAlgorithms
    let noneHeader = JWKSVerifier.base64URLEncode(Data(#"{"alg":"none","typ":"JWT"}"#.utf8))
    let payloadValid = JWKSVerifier.base64URLEncode(
      Data(
        #"{"sub":"u","iss":"https://auth.openai.com","aud":"client-abc","iat":1799999900,"exp":1800003600}"#
          .utf8
      )
    )
    let noneJWT = "\(noneHeader).\(payloadValid)."
    #expect(throws: JWKSVerifierError.unsupportedAlgorithm("none")) {
      try JWKSVerifier.verify(
        jwt: noneJWT,
        jwks: JWKSet(keys: [jwk]),
        policy: VerificationPolicy(
          issuer: "https://auth.openai.com",
          audience: "client-abc",
          allowedAlgorithms: ["none", "RS256", "ES256"],
          now: now
        )
      )
    }

    // Future iat beyond clock leeway rejected
    let payloadFutureIat = JWKSVerifier.base64URLEncode(
      Data(
        #"{"sub":"u","iss":"https://auth.openai.com","aud":"client-abc","iat":1800000120,"exp":1800003600}"#
          .utf8
      )
    )
    let sigFutureIat = try privateKey.signature(for: Data("\(header).\(payloadFutureIat)".utf8))
      .rawRepresentation
    let jwtFutureIat =
      "\(header).\(payloadFutureIat).\(JWKSVerifier.base64URLEncode(sigFutureIat))"
    #expect(throws: JWKSVerifierError.tokenNotYetValid) {
      try JWKSVerifier.verify(
        jwt: jwtFutureIat,
        jwks: JWKSet(keys: [jwk]),
        policy: VerificationPolicy(
          issuer: "https://auth.openai.com",
          audience: "client-abc",
          allowedAlgorithms: ["ES256"],
          clockLeewaySeconds: 30,
          now: now
        )
      )
    }
  }

  private func parsePKCS1RSAPublicKey(_ der: Data) throws -> (Data, Data) {
    var index = der.startIndex
    func readLength() throws -> Int {
      let first = der[index]
      index += 1
      if first < 0x80 { return Int(first) }
      let count = Int(first & 0x7f)
      var len = 0
      for _ in 0..<count {
        len = (len << 8) | Int(der[index])
        index += 1
      }
      return len
    }
    func readInteger() throws -> Data {
      #expect(der[index] == 0x02)
      index += 1
      let len = try readLength()
      let slice = der[index..<(index + len)]
      index += len
      return Data(slice.drop(while: { $0 == 0 }))
    }
    #expect(der[index] == 0x30)
    index += 1
    _ = try readLength()
    let n = try readInteger()
    let e = try readInteger()
    return (n, e)
  }
}
