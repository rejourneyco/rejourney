-keep class com.rejourney.RejourneyUnity { public static *; }
-keep class com.rejourney.platform.SessionLifecycleService { *; }
-keepattributes Signature,InnerClasses,EnclosingMethod
-keep class com.rejourney.UnityCrashMarker { *; }

# Keep the Rust gzip JNI bindings.
-keep class com.rejourney.utility.NativeGzip {
    private static native byte[] compress(byte[]);
    private static native byte[] compressFrames(byte[][], long[]);
    private static native byte[] compressTelemetry(byte[][], byte[]);
}
