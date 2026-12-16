// swift-tools-version: 5.9

import PackageDescription

let package = Package(
    name: "Rejourney",
    platforms: [
        .iOS("15.1")
    ],
    products: [
        .library(
            name: "Rejourney",
            targets: ["Rejourney"]
        )
    ],
    targets: [
        .binaryTarget(
            name: "RejourneyRustGzip",
            path: "packages/ios/Native/RejourneyRustGzip.xcframework"
        ),
        .target(
            name: "Rejourney",
            dependencies: ["RejourneySignalSupport", "RejourneyRustGzip"],
            path: "packages/ios/Sources/Rejourney",
            resources: [
                .process("Resources/PrivacyInfo.xcprivacy")
            ],
            linkerSettings: [
                .linkedLibrary("z")
            ]
        ),
        .target(
            name: "RejourneySignalSupport",
            path: "packages/ios/Sources/RejourneySignalSupport",
            publicHeadersPath: "include"
        ),
        .testTarget(
            name: "RejourneyTests",
            dependencies: ["Rejourney", "RejourneyRustGzip"],
            path: "packages/ios/Tests/RejourneyTests"
        )
    ],
    swiftLanguageVersions: [.v5]
)
