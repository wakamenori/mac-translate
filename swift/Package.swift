// swift-tools-version: 6.2
import PackageDescription

let package = Package(
  name: "Yakusu",
  platforms: [.macOS(.v15)],
  products: [
    .library(name: "YakusuCore", targets: ["YakusuCore"]),
    .executable(name: "Yakusu", targets: ["YakusuApp"]),
  ],
  targets: [
    .target(
      name: "YakusuCore"
    ),
    .executableTarget(
      name: "YakusuApp",
      dependencies: ["YakusuCore"],
      linkerSettings: [
        .linkedFramework("AppKit"),
        .linkedFramework("Carbon"),
        .linkedFramework("SwiftUI"),
      ]
    ),
    .testTarget(
      name: "YakusuCoreTests",
      dependencies: ["YakusuCore"]
    ),
  ]
)
