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

package com.rejourney.utility

import java.io.ByteArrayOutputStream
import java.io.OutputStream
import java.nio.ByteBuffer
import java.util.zip.Deflater
import java.util.zip.GZIPOutputStream

/**
 * Data compression utilities
 * Android implementation aligned with iOS DataCompression.swift
 * Uses level 9 (BEST_COMPRESSION) for smaller S3 payloads.
 */
object DataCompression {

    /**
     * GZIPOutputStream that uses Deflater.BEST_COMPRESSION for maximum ratio.
     */
    private class GzipLevel9OutputStream(out: OutputStream) : GZIPOutputStream(out) {
        init {
            def.setLevel(Deflater.BEST_COMPRESSION)
        }
    }

    /**
     * Compress data using gzip (level 9)
     */
    fun gzipCompress(data: ByteArray): ByteArray? {
        if (data.size >= 8 * 1024) NativeGzip.tryCompress(data)?.let { return it }
        return try {
            val bos = ByteArrayOutputStream()
            GzipLevel9OutputStream(bos).use { gzip ->
                gzip.write(data)
            }
            bos.toByteArray()
        } catch (e: Exception) {
            null
        }
    }

    // Android replay bundles use a big-endian offset and length before each JPEG.
    internal fun gzipScreenshotFrames(frames: Array<ByteArray>, offsetsMillis: LongArray): ByteArray? {
        if (frames.size != offsetsMillis.size) return null
        if (frames.sumOf { it.size.toLong() + 12 } >= 8 * 1024) {
            NativeGzip.tryCompressFrames(frames, offsetsMillis)?.let { return it }
        }
        return try {
            val output = ByteArrayOutputStream()
            val header = ByteBuffer.allocate(12)
            GzipLevel9OutputStream(output).use { gzip ->
                for (index in frames.indices) {
                    val jpeg = frames[index]
                    header.clear()
                    header.putLong(offsetsMillis[index]).putInt(jpeg.size)
                    gzip.write(header.array())
                    gzip.write(jpeg)
                }
            }
            output.toByteArray()
        } catch (_: Exception) {
            null
        }
    }

    internal fun gzipSerializedTelemetry(events: Array<ByteArray>, deviceInfo: ByteArray): ByteArray? =
        NativeGzip.tryCompressTelemetry(events, deviceInfo)

    /**
     * Compress string using gzip
     */
    fun gzipCompress(text: String): ByteArray? {
        return gzipCompress(text.toByteArray(Charsets.UTF_8))
    }
}

private object NativeGzip {
    private val loaded = try {
        System.loadLibrary("rejourney_rust_gzip")
        true
    } catch (_: UnsatisfiedLinkError) {
        false
    } catch (_: SecurityException) {
        false
    }

    @JvmStatic
    private external fun compress(data: ByteArray): ByteArray?

    @JvmStatic
    private external fun compressFrames(frames: Array<ByteArray>, offsetsMillis: LongArray): ByteArray?

    @JvmStatic
    private external fun compressTelemetry(events: Array<ByteArray>, deviceInfo: ByteArray): ByteArray?

    fun tryCompress(data: ByteArray): ByteArray? = withNative { compress(data) }

    fun tryCompressFrames(frames: Array<ByteArray>, offsetsMillis: LongArray): ByteArray? =
        withNative { compressFrames(frames, offsetsMillis) }

    fun tryCompressTelemetry(events: Array<ByteArray>, deviceInfo: ByteArray): ByteArray? =
        withNative { compressTelemetry(events, deviceInfo) }

    private inline fun withNative(compress: () -> ByteArray?): ByteArray? {
        if (!loaded) return null
        return try {
            compress()
        } catch (_: UnsatisfiedLinkError) {
            null
        }
    }
}

/**
 * Extension function for ByteArray gzip compression
 */
fun ByteArray.gzipCompress(): ByteArray? {
    return DataCompression.gzipCompress(this)
}

/**
 * Extension function for String gzip compression
 */
fun String.gzipCompress(): ByteArray? {
    return DataCompression.gzipCompress(this)
}
