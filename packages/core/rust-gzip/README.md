# Rejourney SDK gzip

The Apple SDKs link a static XCFramework. The React Native, Flutter, and Unity Android packages ship the JNI library. Rust compresses payloads of at least 8 KiB. The platform compressor handles smaller payloads and serves as the fallback.

## iOS

Rebuild the checked-in XCFramework with Xcode and Rust 1.100.1. From the repository root, run the following commands.

```sh
rustup target add --toolchain 1.100.1 aarch64-apple-ios aarch64-apple-ios-sim x86_64-apple-ios
RUSTUP_TOOLCHAIN=1.100.1 packages/core/rust-gzip/build-ios.sh /tmp/RejourneyRustGzip.xcframework
```

Replace the XCFramework in `packages/ios/Native`, `packages/react-native/native`, `packages/rejourney/ios/rejourney/Native`, and `packages/unity/Native~/iOS/Native`. Rebuild the Unity wrapper with `packages/unity/Tools~/build-native.sh ios` after copying the artifact. Refresh the recorded source and archive checksums from the repository root and run the iOS package tests.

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

The native headers and Rust ownership contract live in `include/`. Update the `Notices` next to each XCFramework when dependencies or the Rust toolchain change.

## Android

Screenshot batches feed each JPEG and its big-endian offset and length into the gzip stream. Android uses the same streaming layout with the platform compressor when the JNI library is unavailable.

Rebuild with Android NDK r27c and the same Rust toolchain.

```sh
rustup target add --toolchain 1.100.1 aarch64-linux-android armv7-linux-androideabi i686-linux-android x86_64-linux-android
RUSTUP_TOOLCHAIN=1.100.1 packages/core/rust-gzip/build-android.sh /path/to/android-ndk /tmp/rejourney-jniLibs
```

Copy the four ABI directories from the output to `packages/react-native/android/src/main/jniLibs` and `packages/rejourney/android/src/main/jniLibs`. Copy the arm64-v8a, armeabi-v7a, and x86_64 outputs to `packages/unity/Native~/Android/src/main/jniLibs` and rebuild the Unity AAR with `packages/unity/Tools~/build-native.sh android`. After updating the artifacts, refresh `packages/core/rust-gzip/android-checksums.sha256` with the same checksum command used for iOS. The package checks verify the vendored JNI files and Unity verifies the rebuilt AAR.

Update each Android package’s `src/main/assets/rejourney-rust-gzip-notices` directory when dependencies or the Rust toolchain change.
