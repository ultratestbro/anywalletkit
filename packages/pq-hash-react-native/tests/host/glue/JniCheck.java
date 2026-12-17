import java.util.Arrays;
import tech.anywallet.pqhash.LeanSphincsNative;

/**
 * Host check of android/src/main/cpp/lean_sphincs_jni.c on a desktop JVM.
 * Built and run by ../run.mjs:  java -cp <classes> JniCheck <library> <seed hex> <message hex>
 */
public final class JniCheck {
  static byte[] bytes(String hex) {
    byte[] out = new byte[hex.length() / 2];
    for (int i = 0; i < out.length; i++) out[i] = (byte) Integer.parseInt(hex.substring(2 * i, 2 * i + 2), 16);
    return out;
  }

  static String hex(byte[] bytes, int from, int to) {
    StringBuilder text = new StringBuilder();
    for (int i = from; i < to; i++) text.append(String.format("%02x", bytes[i] & 0xff));
    return text.toString();
  }

  // The sizes of the pinned set (cpp/lean_sphincs.h), as android/.../LeanSphincsNative.kt states them.
  static final int PUBLIC_KEY_BYTES = 36;
  static final int TOP_TREE_BYTES = 36846;
  static final int SIGNATURE_BYTES = 5646;

  public static void main(String[] args) {
    if (args.length != 3) {
      System.err.println("usage: JniCheck <library> <seed hex> <message hex>");
      System.exit(2);
    }
    System.load(args[0]);
    byte[] seed = bytes(args[1]);
    byte[] message = bytes(args[2]);
    byte[] seedBefore = seed.clone();

    byte[] made = new byte[PUBLIC_KEY_BYTES + TOP_TREE_BYTES];
    int keygen = LeanSphincsNative.keygen(seed, made);
    byte[] topTree = Arrays.copyOfRange(made, PUBLIC_KEY_BYTES, made.length);
    byte[] rebuilt = new byte[SIGNATURE_BYTES];
    byte[] reused = new byte[SIGNATURE_BYTES];
    byte[] checked = new byte[SIGNATURE_BYTES];
    int a = LeanSphincsNative.sign(seed, message, null, false, rebuilt);
    int b = LeanSphincsNative.sign(seed, message, topTree, false, reused);
    int c = LeanSphincsNative.sign(seed, message, topTree, true, checked);

    byte[] untouched = new byte[SIGNATURE_BYTES];
    boolean refuses =
        LeanSphincsNative.keygen(new byte[31], made.clone()) == -1
            && LeanSphincsNative.keygen(seed, new byte[PUBLIC_KEY_BYTES]) == -1
            && LeanSphincsNative.sign(new byte[31], message, null, false, untouched) == -1
            && LeanSphincsNative.sign(seed, new byte[31], null, false, untouched) == -1
            && LeanSphincsNative.sign(seed, message, new byte[16], false, untouched) == -1
            && LeanSphincsNative.sign(seed, message, null, false, new byte[100]) == -1
            && Arrays.equals(untouched, new byte[SIGNATURE_BYTES]);

    System.out.println("{");
    System.out.println("  \"version\": \"" + LeanSphincsNative.version() + "\",");
    System.out.println("  \"status\": [" + keygen + ", " + a + ", " + b + ", " + c + "],");
    System.out.println("  \"publicKey\": \"" + hex(made, 0, PUBLIC_KEY_BYTES) + "\",");
    System.out.println("  \"rebuilt\": \"" + hex(rebuilt, 0, rebuilt.length) + "\",");
    System.out.println("  \"reused\": \"" + hex(reused, 0, reused.length) + "\",");
    System.out.println("  \"checked\": \"" + hex(checked, 0, checked.length) + "\",");
    System.out.println("  \"refusesWrongLengths\": " + refuses + ",");
    System.out.println("  \"leavesCallerArraysAlone\": " + Arrays.equals(seed, seedBefore));
    System.out.println("}");
  }
}
