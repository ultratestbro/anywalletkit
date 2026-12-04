package tech.anywallet.pqhash;

/**
 * Host stand-in for android/src/main/java/tech/anywallet/pqhash/LeanSphincsNative.kt: the same class
 * name and the same static native methods, so the JNI layer resolves here exactly as on Android.
 * The library is loaded by JniCheck.
 */
public final class LeanSphincsNative {
  private LeanSphincsNative() {}

  public static native String version();

  public static native int keygen(byte[] secretSeed, byte[] out);

  public static native int sign(byte[] secretSeed, byte[] message, byte[] topTree, boolean checked, byte[] out);
}
