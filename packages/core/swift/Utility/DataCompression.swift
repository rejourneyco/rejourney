/**
 * Copyright 2026 Rejourney
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import Foundation
import zlib
import RejourneyRustGzip

private let rustGzipMinimumSize = 8 * 1024

extension Data {
    /// Compress data using gzip
    func gzipCompress() -> Data? {
        // On small payloads, the platform compressor has comparable cost.
        if count >= rustGzipMinimumSize {
            let encoded = withUnsafeBytes { bytes in
                rejourney_rust_gzip(bytes.bindMemory(to: UInt8.self).baseAddress, bytes.count)
            }
            if let gzip = rustGzipData(encoded) { return gzip }
        }
        return self.withUnsafeBytes { (sourceBytes: UnsafeRawBufferPointer) -> Data? in
            var stream = z_stream()
            stream.next_in = UnsafeMutablePointer<Bytef>(mutating: sourceBytes.bindMemory(to: Bytef.self).baseAddress)
            stream.avail_in = uint(self.count)
            stream.total_out = 0

            // MAX_WBITS + 16 = gzip format; level 9 for best ratio (smaller S3 payloads)
            if deflateInit2_(&stream, 9, Z_DEFLATED, MAX_WBITS + 16, 8, Z_DEFAULT_STRATEGY, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size)) != Z_OK {
                return nil
            }

            var output = Data(capacity: self.count / 2)
            let chunk = 16384

            repeat {
                if Int(stream.total_out) >= output.count {
                    output.count += chunk
                }

                output.withUnsafeMutableBytes { (outputBytes: UnsafeMutableRawBufferPointer) in
                    stream.next_out = outputBytes.bindMemory(to: Bytef.self).baseAddress!.advanced(by: Int(stream.total_out))
                    stream.avail_out = uint(outputBytes.count - Int(stream.total_out))

                    deflate(&stream, Z_FINISH)
                }
            } while stream.avail_out == 0

            deflateEnd(&stream)
            output.count = Int(stream.total_out)
            return output
        }
    }
}

/// Gzip a replay bundle containing big-endian offsets, JPEG lengths, and JPEGs.
func gzipReplayFrames(_ frames: [(Data, UInt64)], sessionEpoch: UInt64) -> Data? {
    let size = frames.reduce(0) { $0 + 12 + $1.0.count }
    if size >= rustGzipMinimumSize, let gzip = streamReplayFrames(frames, sessionEpoch: sessionEpoch) {
        return gzip
    }

    var archive = Data(capacity: size)
    for (jpeg, timestamp) in frames {
        var offset = frameOffset(timestamp, sessionEpoch: sessionEpoch).bigEndian
        var length = UInt32(jpeg.count).bigEndian
        withUnsafeBytes(of: &offset) { archive.append(contentsOf: $0) }
        withUnsafeBytes(of: &length) { archive.append(contentsOf: $0) }
        archive.append(jpeg)
    }
    return archive.gzipCompress()
}

private func streamReplayFrames(_ frames: [(Data, UInt64)], sessionEpoch: UInt64) -> Data? {
    guard let encoder = rejourney_rust_frame_encoder_new() else { return nil }
    for (jpeg, timestamp) in frames {
        let offset = frameOffset(timestamp, sessionEpoch: sessionEpoch)
        let accepted = jpeg.withUnsafeBytes { bytes in
            rejourney_rust_frame_encoder_push(encoder, bytes.bindMemory(to: UInt8.self).baseAddress, bytes.count, offset)
        }
        if !accepted {
            rejourney_rust_frame_encoder_free(encoder)
            return nil
        }
    }
    return rustGzipData(rejourney_rust_frame_encoder_finish(encoder))
}

/// Compress already serialized event objects and their device metadata as one batch.
func gzipSerializedTelemetry(_ events: [Data], deviceInfo: Data) -> Data? {
    guard let encoder = rejourney_rust_telemetry_encoder_new() else { return nil }
    for event in events {
        let accepted = event.withUnsafeBytes { bytes in
            rejourney_rust_telemetry_encoder_push(encoder, bytes.bindMemory(to: UInt8.self).baseAddress, bytes.count)
        }
        if !accepted {
            rejourney_rust_telemetry_encoder_free(encoder)
            return nil
        }
    }
    let encoded = deviceInfo.withUnsafeBytes { bytes in
        rejourney_rust_telemetry_encoder_finish(encoder, bytes.bindMemory(to: UInt8.self).baseAddress, bytes.count)
    }
    return rustGzipData(encoded)
}

private func frameOffset(_ timestamp: UInt64, sessionEpoch: UInt64) -> UInt64 {
    timestamp >= sessionEpoch ? timestamp - sessionEpoch : 0
}

private func rustGzipData(_ encoded: RejourneyGzipBytes) -> Data? {
    guard let address = encoded.data else { return nil }
    return Data(bytesNoCopy: address, count: encoded.len, deallocator: .custom { address, length in
        rejourney_rust_gzip_free(address.assumingMemoryBound(to: UInt8.self), length)
    })
}
