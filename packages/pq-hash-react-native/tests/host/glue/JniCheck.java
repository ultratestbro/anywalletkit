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

  public static void main(String[] args) {
    if (args.length != 3) {
      System.err.println("usage: JniCheck <library> <seed hex> <message hex>");
      System.exit(2);
    }
    System.load(args[0]);
    byte[] seed = bytes(args[1]);
    byte[] message = bytes(args[2]);
    byte[] seedBefore = seed.clone();

    byte[] made = new byte[32 + 32752];
    int keygen = LeanSphincsNative.keygen(seed, made);
    byte[] topTree = Arrays.copyOfRange(made, 32, made.length);
    byte[] rebuilt = new byte[7740];
    byte[] reused = new byte[7740];
    byte[] checked = new byte[7740];
    int a = LeanSphincsNative.sign(seed, message, null, false, rebuilt);
    int b = LeanSphincsNative.sign(seed, message, topTree, false, reused);
    int c = LeanSphincsNative.sign(seed, message, topTree, true, checked);

    byte[] untouched = new byte[7740];
    boolean refuses =
        LeanSphincsNative.keygen(new byte[31], made.clone()) == -1
            && LeanSphincsNative.keygen(seed, new byte[32]) == -1
            && LeanSphincsNative.sign(new byte[31], message, null, false, untouched) == -1
            && LeanSphincsNative.sign(seed, new byte[31], null, false, untouched) == -1
            && LeanSphincsNative.sign(seed, message, new byte[16], false, untouched) == -1
            && LeanSphincsNative.sign(seed, message, null, false, new byte[100]) == -1
            && Arrays.equals(untouched, new byte[7740]);

    System.out.println("{");
    System.out.println("  \"version\": \"" + LeanSphincsNative.version() + "\",");
    System.out.println("  \"status\": [" + keygen + ", " + a + ", " + b + ", " + c + "],");
    System.out.println("  \"publicKey\": \"" + hex(made, 0, 32) + "\",");
    System.out.println("  \"rebuilt\": \"" + hex(rebuilt, 0, rebuilt.length) + "\",");
    System.out.println("  \"reused\": \"" + hex(reused, 0, reused.length) + "\",");
    System.out.println("  \"checked\": \"" + hex(checked, 0, checked.length) + "\",");
    System.out.println("  \"refusesWrongLengths\": " + refuses + ",");
    System.out.println("  \"leavesCallerArraysAlone\": " + Arrays.equals(seed, seedBefore));
    System.out.println("}");
  }
}
