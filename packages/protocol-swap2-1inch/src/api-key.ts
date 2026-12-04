/** What both 1inch providers (Classic and Fusion) share about the API key and the origin it is sent to. */

export const ONEINCH_DEFAULT_BASE_URL = "https://api.1inch.com";

export type OneInchApiKey = string | (() => string | undefined) | undefined;

/** The key for one request: printable ASCII without spaces, or nothing. A throwing getter is "no key". */
export function readKey(source: OneInchApiKey): string | undefined {
  let key: unknown = source;
  if (typeof source === "function") {
    try {
      key = source();
    } catch {
      return undefined;
    }
  }
  return typeof key === "string" && /^[\x21-\x7e]{1,200}$/.test(key) ? key : undefined;
}

/** React Native (Hermes or JSC): an app bundle keeps no secret, and its fetch follows redirects with the key attached. */
export function onReactNative(): boolean {
  const g = globalThis as {HermesInternal?: unknown; navigator?: {product?: unknown}};
  return g.HermesInternal !== undefined || g.navigator?.product === "ReactNative";
}

/** The API origin, refused unless https (or http on this machine): the key rides on every request to it. */
export function apiOrigin(baseUrl: string | undefined, label: string): string {
  const url = (baseUrl ?? ONEINCH_DEFAULT_BASE_URL).trim().replace(/\/+$/, "");
  if (/^https:\/\/[^\s/?#@]+(?:\/[^\s?#]*)?$/i.test(url)) return url;
  if (/^http:\/\/(?:localhost|127\.0\.0\.1)(?::[0-9]{1,5})?(?:\/[^\s?#]*)?$/i.test(url)) return url;
  throw new Error(`${label}: baseUrl must be an https:// origin (http only for localhost) — the API key is sent to it`);
}
