-keep class com.rejourney.RejourneyUnity { public static *; }
-keep class com.rejourney.platform.SessionLifecycleService { *; }
-keepattributes Signature,InnerClasses,EnclosingMethod
-keep class com.rejourney.UnityCrashMarker { *; }

# Keep the class and method referenced by the Rust gzip JNI entry point.
-keep class com.rejourney.utility.NativeGzip {
    private static native byte[] compress(byte[]);
    private static native byte[] compressFrames(byte[][], long[]);
}
