/**
 * The backend's side of Fusion+: a proxy that adds the 1inch API key to the five requests the device's provider makes,
 * and nothing else. The order, its secret and every check stay on the device; the backend sees the secret only when the
 * device hands it out, which is when the relayer sees it too. Never import this into the app.
 *
 * ```ts
 * const proxy = oneInchFusionPlusProxy({apiKey: () => process.env.ONEINCH_API_KEY})
 * // GET|POST /1inch/fusion-plus/* → proxy(method, path + search, body)
 * ```
 * and in the app: `oneInchFusionPlusProvider({baseUrl: `${API}/1inch`, store, rpcUrls})`.
 */
import {timeoutSignal} from "@anywalletkit/protocol-swap2-core/util";

export type OneInchFusionPlusProxyKey = string | (() => string | undefined);

export interface OneInchFusionPlusProxyConfig {
  apiKey: OneInchFusionPlusProxyKey;
  /** The 1inch API origin (default https://api.1inch.com). */
  baseUrl?: string;
  /** How long a request to 1inch may take (default 10 000 ms). */
  timeoutMs?: number;
}

export interface OneInchFusionPlusProxyAnswer {
  status: number;
  /** The answer's body as 1inch sent it (JSON text), or an error. */
  body: string;
}

const HASH = "0x[0-9a-fA-F]{64}";
/** The only requests the proxy forwards: `[method, path pattern]` (path with the `/fusion-plus` prefix, search included). */
const ALLOWED: readonly (readonly ["GET" | "POST", RegExp])[] = [
  ["GET", /^\/fusion-plus\/quoter\/v1\.2\/quote\/receive\?[A-Za-z0-9=&._%-]{1,1000}$/],
  ["POST", /^\/fusion-plus\/relayer\/v1\.2\/submit$/],
  ["POST", /^\/fusion-plus\/relayer\/v1\.2\/submit\/secret$/],
  ["GET", new RegExp(`^/fusion-plus/orders/v1\\.2/order/status/${HASH}$`)],
  ["GET", new RegExp(`^/fusion-plus/orders/v1\\.2/order/ready-to-accept-secret-fills/${HASH}$`)],
];

/** Whether the proxy forwards this request. */
export function oneInchFusionPlusProxyAllows(method: string, path: string): boolean {
  return ALLOWED.some(([m, re]) => m === method && re.test(path));
}

const MAX_BODY = 64 * 1024;

export function oneInchFusionPlusProxy(config: OneInchFusionPlusProxyConfig): (method: string, path: string, body?: string) => Promise<OneInchFusionPlusProxyAnswer> {
  const origin = (config.baseUrl ?? "https://api.1inch.com").replace(/\/+$/, "");
  if (!/^https:\/\/[^\s/?#@]+$/i.test(origin)) throw new Error("1inch fusion+ proxy: baseUrl must be an https:// origin");
  const timeoutMs = config.timeoutMs ?? 10_000;
  return async (method, path, body) => {
    if (!oneInchFusionPlusProxyAllows(method, path)) return {status: 404, body: JSON.stringify({error: "not a Fusion+ request this proxy forwards"})};
    if (method === "POST" && (typeof body !== "string" || body.length > MAX_BODY)) return {status: 400, body: JSON.stringify({error: "a JSON body is required"})};
    if (method === "POST") {
      try { JSON.parse(body!); } catch { return {status: 400, body: JSON.stringify({error: "the body is not JSON"})}; }
    }
    let key: string | undefined;
    try { key = typeof config.apiKey === "function" ? config.apiKey() : config.apiKey; } catch { key = undefined; }
    if (!key || !/^[\x21-\x7e]{1,200}$/.test(key)) return {status: 503, body: JSON.stringify({error: "no 1inch API key configured"})};
    try {
      const res = await fetch(`${origin}${path}`, {
        method, redirect: "error", signal: timeoutSignal(timeoutMs),
        headers: {authorization: `Bearer ${key}`, accept: "application/json", ...(method === "POST" ? {"content-type": "application/json"} : {})},
        ...(method === "POST" && body !== undefined ? {body} : {}),
      });
      return {status: res.status, body: await res.text()};
    } catch {
      // No answer: the device treats a 504 as "maybe sent" and asks the order's status.
      return {status: 504, body: JSON.stringify({error: "1inch did not answer"})};
    }
  };
}
