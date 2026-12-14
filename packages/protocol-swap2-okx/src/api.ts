/**
 * OKX's API credentials and request signing. Every request carries `OK-ACCESS-KEY`, `OK-ACCESS-PASSPHRASE`,
 * `OK-ACCESS-TIMESTAMP` (ISO 8601) and `OK-ACCESS-SIGN`: base64 of HMAC-SHA256 over timestamp + method + path with its
 * query + body, keyed with the secret. Web Crypto only, so it runs on Node ≥ 20 and edge runtimes alike.
 */

export const OKX_DEFAULT_BASE_URL = "https://web3.okx.com";

/** A credential, or a getter read on every request. */
export type OkxSecret = string | (() => string | undefined);

export interface OkxCredentials {
  /** The project's API key (Developer Portal). */
  apiKey: OkxSecret;
  /** Its secret key. */
  secretKey: OkxSecret;
  /** The passphrase set when the key was created. */
  passphrase: OkxSecret;
}

/** A credential for one request: printable ASCII without spaces, or nothing. A throwing getter is "none". */
export function readSecret(source: OkxSecret | undefined): string | undefined {
  let v: unknown = source;
  if (typeof source === "function") {
    try {
      v = source();
    } catch {
      return undefined;
    }
  }
  return typeof v === "string" && /^[\x21-\x7e]{1,200}$/.test(v) ? v : undefined;
}

/** All three credentials, or null when any is missing. */
export function readCredentials(c: Partial<OkxCredentials> | undefined): {key: string; secret: string; passphrase: string} | null {
  const key = readSecret(c?.apiKey), secret = readSecret(c?.secretKey), passphrase = readSecret(c?.passphrase);
  return key && secret && passphrase ? {key, secret, passphrase} : null;
}

/** React Native (Hermes or JSC): an app bundle keeps no secret. */
export function onReactNative(): boolean {
  const g = globalThis as {HermesInternal?: unknown; navigator?: {product?: unknown}};
  return g.HermesInternal !== undefined || g.navigator?.product === "ReactNative";
}

/** The API origin, refused unless https (or http on this machine): the signed headers ride on every request to it. */
export function apiOrigin(baseUrl: string | undefined): string {
  const url = (baseUrl ?? OKX_DEFAULT_BASE_URL).trim().replace(/\/+$/, "");
  if (/^https:\/\/[^\s/?#@]+(?:\/[^\s?#]*)?$/i.test(url)) return url;
  if (/^http:\/\/(?:localhost|127\.0\.0\.1)(?::[0-9]{1,5})?(?:\/[^\s?#]*)?$/i.test(url)) return url;
  throw new Error("okx: baseUrl must be an https:// origin (http only for localhost) — the signed credentials are sent to it");
}

const b64 = (bytes: Uint8Array): string => {
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += A[(n >> 18) & 63]! + A[(n >> 12) & 63]! + (i + 1 < bytes.length ? A[(n >> 6) & 63]! : "=") + (i + 2 < bytes.length ? A[n & 63]! : "=");
  }
  return out;
};

/** `OK-ACCESS-SIGN` for one request. */
export async function okxSignature(secret: string, timestamp: string, method: "GET" | "POST", requestPath: string, body = ""): Promise<string> {
  const enc = new TextEncoder();
  const key = await globalThis.crypto.subtle.importKey("raw", enc.encode(secret), {name: "HMAC", hash: "SHA-256"}, false, ["sign"]);
  const mac = await globalThis.crypto.subtle.sign("HMAC", key, enc.encode(timestamp + method + requestPath + body));
  return b64(new Uint8Array(mac));
}

/** The signed headers of a GET to `requestPath` (path and query). */
export async function okxHeaders(creds: {key: string; secret: string; passphrase: string}, requestPath: string, now = new Date()): Promise<Record<string, string>> {
  const timestamp = now.toISOString();
  return {
    "OK-ACCESS-KEY": creds.key,
    "OK-ACCESS-PASSPHRASE": creds.passphrase,
    "OK-ACCESS-TIMESTAMP": timestamp,
    "OK-ACCESS-SIGN": await okxSignature(creds.secret, timestamp, "GET", requestPath),
    accept: "application/json",
  };
}
