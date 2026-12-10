// swift-tools-version:5.3
import PackageDescription

let package = Package(
  name: "tauri-plugin-mobile-shell",
  platforms: [.iOS(.v14)],
  products: [.library(name: "tauri-plugin-mobile-shell", type: .static, targets: ["MobileShell"])],
  dependencies: [.package(name: "Tauri", path: "../.tauri/tauri-api")],
  targets: [.target(name: "MobileShell", dependencies: [.byName(name: "Tauri")], path: "Sources")]
)
