# Rejourney SDK gzip

The native iOS Swift package links a static XCFramework built from this crate. The shared Swift source uses Rust for payloads of at least 8 KiB when the module is available. The platform gzip implementation handles smaller payloads and builds without the binary module.

Rebuild the checked-in XCFramework with Xcode and Rust 1.100.1. From the repository root, run the following commands.

```sh
rustup target add --toolchain 1.100.1 aarch64-apple-ios aarch64-apple-ios-sim x86_64-apple-ios
RUSTUP_TOOLCHAIN=1.100.1 packages/core/rust-gzip/build-ios.sh /tmp/RejourneyRustGzip.xcframework
```

Replace `packages/ios/Native/RejourneyRustGzip.xcframework` with the rebuilt artifact. Refresh the recorded source and archive checksums from the repository root and run the iOS package tests.

```sh
checksums=$(mktemp)
cut -c 67- packages/ios/Native/gzip-checksums.sha256 | while IFS= read -r input_file; do
    shasum -a 256 "$input_file"
done > "$checksums"
mv "$checksums" packages/ios/Native/gzip-checksums.sha256
```

Use the `Rejourney` scheme in Xcode with an available iPhone simulator. The command-line equivalent takes the simulator UUID from `xcrun simctl list devices available`.

```sh
xcodebuild -scheme Rejourney -destination 'platform=iOS Simulator,id=<simulator-id>' test CODE_SIGNING_ALLOWED=NO
```

The native headers and Rust ownership contract live in `include/`. Update the notices in `packages/ios/Native/Notices` when dependencies or the Rust toolchain change.
