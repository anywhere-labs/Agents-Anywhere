// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "AAClientCore",
    platforms: [
        .iOS(.v18),
        .macOS(.v15),
    ],
    products: [
        .library(name: "AAClientCore", targets: ["AAClientCore"]),
    ],
    dependencies: [
        .package(name: "MeshCall", path: "../../Vendor/meshcall-swift"),
    ],
    targets: [
        .target(
            name: "AAClientCore",
            dependencies: [
                .product(name: "MeshCall", package: "MeshCall"),
            ]
        ),
        .testTarget(
            name: "AAClientCoreTests",
            dependencies: ["AAClientCore"]
        ),
    ]
)
