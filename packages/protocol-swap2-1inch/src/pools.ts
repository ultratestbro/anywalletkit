/**
 * The on-chain half of an `unoswap*` check: every pool of the route is a genuine pool of a factory pinned in
 * `ONEINCH_CHAINS`, and the pools chain from the input token to the output token.
 *
 * Why it is needed (UnoswapRouter, verified source): the calldata of `unoswap*` names no output token, and the router
 * trusts the pools. For a UniswapV2 pool it asks the pool for its reserves, computes the output itself, checks it
 * against the minimum and calls `pool.swap` — a contract that only pretends to be a pool takes the input and pays
 * nothing, and the router does not notice. For a UniswapV3 pool it checks the pool's factory only on the step the user
 * pays. So a route is accepted only when each pool is proven:
 *
 * - its `token0()` / `token1()` (and `fee()` for UniswapV3) are read from it, and its address must be the CREATE2
 *   address a pinned factory gives a pool of exactly those tokens (and fee) with the factory's creation-code hash. A
 *   contract the factory did not deploy cannot sit at that address, whatever it answers;
 * - the direction bit picks the pool's input and output token; the first input is the swap's input (the wrapped native
 *   coin for `ethUnoswap*`), each output is the next input, and the last output is the swap's output (the wrapped native
 *   coin when the last pool unwraps it).
 */
import {encodeAbiParameters, encodePacked, getAddress, getCreate2Address, keccak256, type Hex} from "viem";
import type {Quote, QuoteParams, RemotePins, UnsignedTx} from "@anywalletkit/protocol-swap2-core/types";
import {refusalNotes, refusalOf} from "@anywalletkit/protocol-swap2-core/errors";
import {sourceAssetOf, timeoutSignal} from "@anywalletkit/protocol-swap2-core/util";
import {
  checkOneInchTransaction, oneInchChain, oneInchExactAllowanceOnly, oneInchRefusal, oneInchRouter, verifyOneInchQuote,
  type DecodedOneInchUnoswap, type OneInchPoolFactory, type OneInchPoolProtocol,
} from "./router.js";

/** One `eth_call` at the latest block: the raw return data. */
export type OneInchEthCall = (to: string, data: Hex) => Promise<unknown>;

export interface OneInchVerifiedPool {
  protocol: OneInchPoolProtocol;
  pool: string;
  /** The pinned factory that deployed it. */
  factory: string;
  factoryName: string;
  tokenIn: string;
  tokenOut: string;
}

const ZERO = "0x0000000000000000000000000000000000000000";
const TOKEN0 = "0x0dfe1681" as Hex, TOKEN1 = "0xd21220a7" as Hex, FEE = "0xddca3f43" as Hex;
const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

function word(raw: unknown, what: string): bigint {
  if (typeof raw !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(raw)) throw oneInchRefusal(`${what} is not one word`, "policy_refused");
  return BigInt(raw);
}
function addressOf(raw: unknown, what: string): string {
  const w = word(raw, what);
  if (w >> 160n !== 0n) throw oneInchRefusal(`${what} is not an address`, "policy_refused");
  return getAddress(`0x${w.toString(16).padStart(40, "0")}`);
}

function genuine(protocol: OneInchPoolProtocol, factories: readonly OneInchPoolFactory[], pool: string, token0: string, token1: string, fee: bigint | undefined): OneInchPoolFactory | undefined {
  // fee is below 2^24 (checked by the caller), so Number is exact.
  const salt = protocol === "uniswap-v3"
    ? keccak256(encodeAbiParameters([{type: "address"}, {type: "address"}, {type: "uint24"}], [token0 as Hex, token1 as Hex, Number(String(fee))]))
    : keccak256(encodePacked(["address", "address"], [token0 as Hex, token1 as Hex]));
  return factories.find((f) => same(getCreate2Address({from: f.factory as Hex, salt, bytecodeHash: f.initCodeHash as Hex}), pool));
}

/**
 * Prove every pool of `decoded` genuine and chained from `tokenIn` to `tokenOut` (zero address for the native coin).
 * Throws a classified refusal otherwise; an RPC that does not answer throws too (nothing unproven is accepted).
 */
export async function verifyOneInchPools(call: OneInchEthCall, chainId: number, decoded: DecodedOneInchUnoswap, tokenIn: string, tokenOut: string): Promise<OneInchVerifiedPool[]> {
  const chain = oneInchChain(chainId);
  if (!chain) throw oneInchRefusal(`chain ${chainId} has no pinned 1inch router`, "unsupported_pair");
  const pools = await Promise.all(decoded.hops.map(async (hop, i) => {
    const v3 = hop.protocol === "uniswap-v3";
    const [r0, r1, rf] = await Promise.all([call(hop.pool, TOKEN0), call(hop.pool, TOKEN1), v3 ? call(hop.pool, FEE) : Promise.resolve(undefined)]);
    const token0 = addressOf(r0, `pool ${i + 1} token0()`), token1 = addressOf(r1, `pool ${i + 1} token1()`);
    let fee: bigint | undefined;
    if (v3) {
      fee = word(rf, `pool ${i + 1} fee()`);
      if (fee >= 1n << 24n) throw oneInchRefusal(`pool ${i + 1} fee() is not a uint24`, "policy_refused");
    }
    const factories = v3 ? (chain.uniswapV3 ? [chain.uniswapV3] : []) : chain.uniswapV2;
    const factory = genuine(hop.protocol, factories, hop.pool, token0, token1, fee);
    if (!factory) throw oneInchRefusal(`pool ${i + 1} (${hop.pool}) is not a pool of a pinned ${v3 ? "UniswapV3" : "UniswapV2"} factory on ${chain.name}`, "vault_mismatch");
    const [inToken, outToken] = hop.zeroForOne ? [token0, token1] : [token1, token0];
    return {protocol: hop.protocol, pool: hop.pool, factory: factory.factory, factoryName: factory.name, tokenIn: inToken, tokenOut: outToken};
  }));
  let current = decoded.entry.eth ? chain.wrappedNative : tokenIn;
  for (const [i, p] of pools.entries()) {
    if (!same(p.tokenIn, current)) throw oneInchRefusal(`pool ${i + 1} takes ${p.tokenIn}, but the route holds ${current} there`, "policy_refused");
    current = p.tokenOut;
  }
  const wanted = same(tokenOut, ZERO) ? chain.wrappedNative : tokenOut;
  if (!same(current, wanted)) throw oneInchRefusal(`the route pays ${current}, not the requested ${wanted}`, "policy_refused");
  return pools;
}

/** An `eth_call` over the first of `urls` that answers (a revert is an answer). */
export function oneInchEthCall(urls: readonly string[], timeoutMs = 12_000): OneInchEthCall {
  return async (to, data) => {
    let last: unknown;
    for (const url of urls) {
      try {
        const res = await fetch(url, {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({jsonrpc: "2.0", id: 1, method: "eth_call", params: [{to, data}, "latest"]}), signal: timeoutSignal(timeoutMs)});
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as {result?: unknown; error?: {message?: string}};
        if (body.error) throw Object.assign(new Error(body.error.message ?? "rpc error"), {rpc: true});
        return body.result;
      } catch (e) {
        if ((e as {rpc?: boolean}).rpc) throw oneInchRefusal(`a pool read reverted (${String((e as Error).message).slice(0, 80)})`, "policy_refused");
        last = e;
      }
    }
    throw oneInchRefusal(`no RPC answered to verify the route's pools (${last instanceof Error ? last.message : "none configured"})`, "upstream_unavailable");
  };
}

const notes = refusalNotes();
const chainIdOf = (caip2: string): number => (/^eip155:[0-9]+$/.test(caip2) ? Number(caip2.slice(7)) : NaN);
function routerFor(chain: string): readonly string[] {
  const router = oneInchRouter(chainIdOf(chain));
  return router ? [router] : [];
}

export interface OneInchRemotePinsOptions {
  /** The app's own JSON-RPC endpoints per chain id, to prove an `unoswap*` route's pools on the device. */
  rpcUrls: Readonly<Record<number, readonly string[]>>;
  /**
   * The slippage a quote's minimum is held to when the request names none (default `ONEINCH_DEFAULT_SLIPPAGE_BPS`, the
   * provider's own default). Set it to the backend's `defaultSlippageBps` when that differs, or pass a slippage. Under
   * `ONEINCH_MAX_SLIPPAGE_BPS`, as the provider accepts.
   */
  defaultSlippageBps?: number;
}

/**
 * The app's side of 1inch behind a backend that also accepts `unoswap*` routes:
 * `remoteProvider({name: "oneinch", baseUrl, ...oneInchRemotePins({rpcUrls})})`. Quotes are checked as by
 * `oneInchPins`; the build of an `unoswap*` route is accepted only once its pools are proven through the app's own RPC
 * (`verifyBuild`, run again right before signing). Without an RPC for the chain such a build is refused.
 */
export function oneInchRemotePins(opts: OneInchRemotePinsOptions): RemotePins & {verifyBuild(quote: Quote, tx: UnsignedTx, params?: QuoteParams): Promise<string | null>} {
  return Object.freeze({
    // As the provider: the engine dry-runs the exact call from the account and sends its own gas limit, never the backend's.
    ownGasEstimate: true,
    callTargets: routerFor,
    spenders: routerFor,
    exactAllowanceOnly: oneInchExactAllowanceOnly,
    verifyQuote: (params: QuoteParams, quote: Quote) => verifyOneInchQuote(params, quote, {unoswap: true, ...(opts.defaultSlippageBps !== undefined ? {defaultSlippageBps: opts.defaultSlippageBps} : {})}),
    reasonOf: (refusal: string) => notes.reasonOf(refusal),
    async verifyBuild(quote: Quote, tx: UnsignedTx, params?: QuoteParams): Promise<string | null> {
      if (!params) return notes.note("the build cannot be matched to this app's request", "policy_refused");
      try {
        const chainId = chainIdOf(params.sourceChain);
        const src = sourceAssetOf(params);
        if (!src || !oneInchChain(chainId)) return notes.note("unsupported request", "unsupported_pair");
        const tokenIn = src.contract ? getAddress(src.contract) : ZERO;
        const tokenOut = /^0x0+$/.test(params.destToken) ? ZERO : getAddress(params.destToken);
        const sender = params.sender;
        if (typeof sender !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(sender)) return notes.note("the signing account is not known", "policy_refused");
        const decoded = checkOneInchTransaction({to: tx.to, data: tx.data ?? "", value: BigInt(tx.value || "0")}, {
          chainId, tokenIn, tokenOut, amountIn: BigInt(params.amountIn), receiver: getAddress(params.destAddress),
          sender,
          minAmountOut: BigInt(quote.minDestAmount),
        });
        if (decoded.kind !== "unoswap") return null;
        const urls = opts.rpcUrls[chainId] ?? [];
        if (!urls.length) return notes.note(`no RPC for ${params.sourceChain}: an unoswap route's pools cannot be verified`, "upstream_unavailable");
        await verifyOneInchPools(oneInchEthCall(urls), chainId, decoded, tokenIn, tokenOut);
        return null;
      } catch (e) {
        const text = e instanceof Error ? e.message.replace(/^1inch: /, "") : String(e);
        const info = refusalOf(e);
        return info ? notes.note(text, info) : text;
      }
    },
  });
}
