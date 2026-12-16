#!/usr/bin/env bash
set -euo pipefail

source_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
if [[ $# != 1 ]]; then
    echo "Usage: $0 /path/to/RejourneyRustGzip.xcframework" >&2
    exit 2
fi
output_dir=$1
mkdir -p "$(dirname "$output_dir")"
output_dir=$(cd "$(dirname "$output_dir")" && pwd)/$(basename "$output_dir")
build_dir=$(mktemp -d)
trap 'rm -rf "$build_dir"' EXIT

for target in aarch64-apple-ios aarch64-apple-ios-sim x86_64-apple-ios; do
    IPHONEOS_DEPLOYMENT_TARGET=15.1 cargo build --locked --release --manifest-path "$source_dir/Cargo.toml" \
        --target "$target" --target-dir "$build_dir/target"
done

mkdir -p "$build_dir/device" "$build_dir/simulator"
cp "$build_dir/target/aarch64-apple-ios/release/librejourney_sdk_gzip.a" "$build_dir/device/libRejourneyRustGzip.a"
xcrun lipo -create \
    "$build_dir/target/aarch64-apple-ios-sim/release/librejourney_sdk_gzip.a" \
    "$build_dir/target/x86_64-apple-ios/release/librejourney_sdk_gzip.a" \
    -output "$build_dir/simulator/libRejourneyRustGzip.a"

xcrun strip -S -x "$build_dir/device/libRejourneyRustGzip.a"
xcrun strip -S -x "$build_dir/simulator/libRejourneyRustGzip.a"

xcodebuild -create-xcframework \
    -library "$build_dir/device/libRejourneyRustGzip.a" -headers "$source_dir/include" \
    -library "$build_dir/simulator/libRejourneyRustGzip.a" -headers "$source_dir/include" \
    -output "$output_dir"
chmod 644 "$output_dir"/*/*.a
