import Foundation
import RejourneyRustGzip
import XCTest
import zlib
@testable import Rejourney

final class DataCompressionTests: XCTestCase {
    func testGzipRoundTripsSmallAndLargePayloads() throws {
        let hierarchy = Data(String(repeating: "{\"view\":\"Panel 🎨\",\"frame\":[0,0,393,852]}\n", count: 700).utf8)
        for data in [Data(), Data("small telemetry".utf8), hierarchy] {
            let compressed = try XCTUnwrap(data.gzipCompress())
            XCTAssertEqual(Array(compressed.prefix(2)), [0x1f, 0x8b])
            XCTAssertEqual(try inflateGzip(compressed, expectedCount: data.count), data)
        }
    }

    func testLargePayloadUsesTheLinkedRustEncoder() throws {
        let input = Data((0..<16_384).map { UInt8(truncatingIfNeeded: $0 * 37) })
        let native = input.withUnsafeBytes { bytes in
            rejourney_rust_gzip(bytes.bindMemory(to: UInt8.self).baseAddress, bytes.count)
        }
        let address = try XCTUnwrap(native.data)
        defer { rejourney_rust_gzip_free(address, native.len) }
        XCTAssertEqual(try XCTUnwrap(input.gzipCompress()), Data(bytes: address, count: native.len))
    }

    func testReplayBundlesPreserveFrameBytesAboveAndBelowTheRustThreshold() throws {
        let epoch: UInt64 = 1_700_000_000_000
        let firstJPEG = Data([0xff, 0xd8, 0xff])
        for (size, sizeBytes): (Int, [UInt8]) in [(6, [0, 0, 0, 6]), (10_000, [0, 0, 0x27, 0x10])] {
            let secondJPEG = Data(repeating: 0x75, count: size)
            let frames = [(firstJPEG, epoch - 1), (secondJPEG, epoch + 0x0102030405)]
            var expected = Data([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 3])
            expected.append(firstJPEG)
            expected.append(contentsOf: [0, 0, 0, 1, 2, 3, 4, 5])
            expected.append(contentsOf: sizeBytes)
            expected.append(secondJPEG)
            let compressed = try XCTUnwrap(gzipReplayFrames(frames, sessionEpoch: epoch))
            XCTAssertEqual(try inflateGzip(compressed, expectedCount: expected.count), expected)
        }
    }

    func testTelemetryPreservesOrderedEventObjectsAndDeviceInfo() throws {
        let first = #"{"sequence":1,"name":"Tap 🎨"}"#
        let second = #"{"sequence":2,"properties":{"text":"line\nbreak"}}"#
        let device = #"{"sdkVersion":"4.1.159"}"#
        let events = [Data(first.utf8), Data((second + "\n").utf8)]
        let deviceInfo = Data(device.utf8)
        let json = #"{"events":[\#(first),\#(second)],"deviceInfo":\#(device)}"#
        let expected = Data(json.utf8)

        let compressed = try XCTUnwrap(gzipSerializedTelemetry(events, deviceInfo: deviceInfo))
        XCTAssertEqual(try inflateGzip(compressed, expectedCount: expected.count), expected)
        XCTAssertNil(gzipSerializedTelemetry([Data("null".utf8)], deviceInfo: deviceInfo))
    }

    private func inflateGzip(_ compressed: Data, expectedCount: Int) throws -> Data {
        var stream = z_stream()
        let inflaterStatus = inflateInit2_(&stream, MAX_WBITS + 16, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size))
        XCTAssertEqual(inflaterStatus, Z_OK)
        guard inflaterStatus == Z_OK else { return Data() }
        defer { inflateEnd(&stream) }

        var result = Data(count: expectedCount + 1)
        let status = compressed.withUnsafeBytes { source in
            result.withUnsafeMutableBytes { output in
                stream.next_in = UnsafeMutablePointer(mutating: source.bindMemory(to: Bytef.self).baseAddress)
                stream.avail_in = uInt(source.count)
                stream.next_out = output.bindMemory(to: Bytef.self).baseAddress
                stream.avail_out = uInt(output.count)
                return inflate(&stream, Z_FINISH)
            }
        }
        XCTAssertEqual(status, Z_STREAM_END)
        result.count = Int(stream.total_out)
        return result
    }
}
