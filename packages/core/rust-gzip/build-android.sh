#!/usr/bin/env bash
set -euo pipefail

source_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
if [[ $# != 2 ]]; then
    echo "Usage: $0 /path/to/android-ndk /path/to/output-jniLibs" >&2
    exit 2
fi
case "$(uname -s)" in
    Darwin) ndk_host=darwin-x86_64 ;;
    Linux) ndk_host=linux-x86_64 ;;
    *) echo 'The Android gzip build requires a macOS or Linux NDK host.' >&2; exit 2 ;;
esac
ndk_bin="$1/toolchains/llvm/prebuilt/$ndk_host/bin"
output_dir=$2
build_dir=$(mktemp -d)
trap 'rm -rf "$build_dir"' EXIT

while read -r rust_target android_abi clang_target; do
    cargo build --locked --release --manifest-path "$source_dir/Cargo.toml" \
        --target "$rust_target" --target-dir "$build_dir/target"
    mkdir -p "$output_dir/$android_abi"
    library="$output_dir/$android_abi/librejourney_rust_gzip.so"
    "$ndk_bin/${clang_target}24-clang" -O3 -Wall -Wextra -Werror -fvisibility=hidden -shared \
        -I "$source_dir/include" "$source_dir/android/gzip-jni.c" \
        "$build_dir/target/$rust_target/release/librejourney_sdk_gzip.a" \
        -Wl,--exclude-libs,ALL,--gc-sections,-z,max-page-size=16384,-z,common-page-size=16384 \
        -ldl -lm -llog -o "$library"
    "$ndk_bin/llvm-strip" --strip-unneeded "$library"
    chmod 644 "$library"
done <<'TARGETS'
aarch64-linux-android arm64-v8a aarch64-linux-android
armv7-linux-androideabi armeabi-v7a armv7a-linux-androideabi
i686-linux-android x86 i686-linux-android
x86_64-linux-android x86_64 x86_64-linux-android
TARGETS
