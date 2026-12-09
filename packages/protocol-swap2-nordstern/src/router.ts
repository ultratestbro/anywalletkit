/**
 * The Nordstern router ("AggregatorGuard", entry `IceCreamSwap()`) — the only contract a Nordstern quote may settle
 * through. This file reads the packed calldata the API returns and holds it to the request before anything is
 * approved or sent.
 *
 * What the router guarantees on its own: the input is pulled from the caller only, and the transaction reverts unless
 * the recipient's output balance grew by the header's minimum. Everything else is the calldata's word — which
 * recipient, which tokens, which amount, which minimum, which executor — and the router obeys it (a header naming
 * another recipient pays that recipient; shown on all four builds, 2026-12-09). So every header field that can move
 * value is compared with the request. The route program after the header is opaque: it is for an executor whose
 * source is not published, and nothing in it is read here.
 */
import type {Quote, QuoteParams, RemotePins} from "@anywalletkit/protocol-swap2-core/types";
import {sourceAssetOf} from "@anywalletkit/protocol-swap2-core/util";
import {refusalNotes, refusalOf, type Swap2RefusalReason} from "@anywalletkit/protocol-swap2-core/errors";
import {ccAssetByToken} from "@anywalletkit/swap2-assets";
import {getAddress} from "viem";
import {nordsternOnChain, type NordsternRpcUrls} from "./chain.js";
import {NORDSTERN_NATIVE, NORDSTERN_SWAP_SELECTOR, nordsternChain} from "./pins.js";
import {NordsternRefusal, fail, type NordsternRefusalCode} from "./refusal.js";

export {NordsternRefusal, type NordsternRefusalCode, type NordsternRpcUrls};

const ZERO = "0x0000000000000000000000000000000000000000";

/** Bytes of the fixed header, selector included: 4 + 2 + 20 + 16 + 16 + 1 + 20 + 20 + 20 + 20. */
export const NORDSTERN_HEADER_BYTES = 139;
/** At most this much calldata is accepted (the largest route recorded, 24 legs, is 2,339 bytes). */
export const NORDSTERN_MAX_CALLDATA_BYTES = 64 * 1024;
/** `amountIn` and `minAmountOut` are uint128 in the header. */
const UINT128_MAX = (1n << 128n) - 1n;

/**
 * The packed header of `IceCreamSwap()` calldata, as the router reads it (byte offsets from the start of the calldata):
 * `[4–5] id`, `[6–25] executor`, `[26–41] amountIn`, `[42–57] minAmountOut`, `[58]` one byte the router skips,
 * `[59–78] firstTokenReceiver`, `[79–98] recipient`, `[99–118] tokenIn`, `[119–138] tokenOut`, then the executor's
 * route program. The router hands the executor everything from byte 26 on.
 */
export interface NordsternHeader {
  /** The API's 16-bit tag of the quote; it only ends up in the router's event. */
  id: number;
  /** The contract the router calls to run the route. Named by the API, not pinned (see the README). */
  executor: string;
  amountIn: bigint;
  minAmountOut: bigint;
  /** Byte 58, which the router does not read (the executor does; 0x06 to 0x26 in the recordings, growing with the route). */
  skipped: number;
  /** Where the router sends an ERC-20 input first: the executor, or a pool. For a native input the router requires the executor. */
  firstTokenReceiver: string;
  recipient: string;
  /** The router's token ids: an ERC-20 address, or {@link NORDSTERN_NATIVE}. */
  tokenIn: string;
  tokenOut: string;
  /** Bytes of the route program after the header. */
  programBytes: number;
}

const isAddr = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
const same = (a: unknown, b: unknown): boolean => isAddr(a) && isAddr(b) && a.toLowerCase() === b.toLowerCase();
const isNative = (t: unknown): boolean => same(t, ZERO) || same(t, NORDSTERN_NATIVE);
/** The router's id of a token: the sentinel for the native coin (this SDK's zero address), else the address. */
export const nordsternToken = (t: string): string => (isNative(t) ? NORDSTERN_NATIVE : t);
/** Calldata and API fields come from an untrusted source: a refusal names an address only when it is one. */
const named = (a: unknown): string => (isAddr(a) ? a : "something that is not an address");

/** Reads the header. Refuses calldata that is not hex, is shorter than the header or longer than any route, or calls anything but `IceCreamSwap()`. */
export function decodeNordsternHeader(data: unknown): NordsternHeader {
  if (typeof data !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(data)) throw fail("calldata-malformed", "the calldata is not hex", "policy_refused");
  const bytes = (data.length - 2) / 2;
  // A call shorter than the header would be read with zeros in place of what is missing.
  if (bytes < NORDSTERN_HEADER_BYTES) throw fail("calldata-length", `the calldata is ${bytes} bytes, shorter than the router's ${NORDSTERN_HEADER_BYTES}-byte header`, "policy_refused");
  if (bytes > NORDSTERN_MAX_CALLDATA_BYTES) throw fail("calldata-length", "the calldata is larger than any routed swap", "policy_refused");
  // Any other selector reaches the router's payable fallback, which keeps a native input and does nothing.
  if (data.slice(0, 10).toLowerCase() !== NORDSTERN_SWAP_SELECTOR) throw fail("selector", "the calldata does not call the router's IceCreamSwap()", "policy_refused");
  const at = (offset: number, length: number): string => data.slice(2 + offset * 2, 2 + (offset + length) * 2);
  const address = (offset: number): string => getAddress(`0x${at(offset, 20)}`);
  return {
    id: parseInt(at(4, 2), 16),
    executor: address(6),
    amountIn: BigInt(`0x${at(26, 16)}`),
    minAmountOut: BigInt(`0x${at(42, 16)}`),
    skipped: parseInt(at(58, 1), 16),
    firstTokenReceiver: address(59),
    recipient: address(79),
    tokenIn: address(99),
    tokenOut: address(119),
    programBytes: bytes - NORDSTERN_HEADER_BYTES,
  };
}

/**
 * Whether a swap may take or pay the chain's native coin: only where the token catalog lists one. Celo's native coin
 * is listed through its ERC-20 interface alone (and the API has no route for the sentinel there), so on Celo the
 * ERC-20 is what swaps.
 */
export function nordsternNativeSwaps(chainId: number): boolean {
  return !!ccAssetByToken(`eip155:${chainId}`, ZERO);
}

/**
 * The minimum the API encodes for `toAmount` at `bps` slippage: `ceil(toAmount × (10000 − bps) / 10000)` — its
 * documented `ceil(toAmount × (100 − slippage) / 100)`, confirmed on live quotes at 0, 0.5, 1, 37, 50 and 1234 bps
 * (2026-12-09). A header whose minimum is under it allows more slippage than was asked for.
 */
export function nordsternMinimum(toAmount: bigint, bps: number): bigint {
  const keep = BigInt(10_000 - bps);
  return (toAmount * keep + 9_999n) / 10_000n;
}

/** The slippage a Nordstern quote is held to when the request names none, in bps: 0.5 %, the API's own default. */
export const NORDSTERN_DEFAULT_SLIPPAGE_BPS = 50;
/** The most slippage a request may ask for, in bps (50 %). The API takes more (100 % encodes a minimum of zero). */
export const NORDSTERN_MAX_SLIPPAGE_BPS = 5_000;

/** `bps` as the API's `slippage` parameter, a percentage: 50 → "0.50". No float is involved. */
export function nordsternSlippageParam(bps: number): string {
  return `${Math.floor(bps / 100)}.${String(bps % 100).padStart(2, "0")}`;
}

export interface ExpectedNordsternSwap {
  chainId: number;
  /** ERC-20 address, or the zero address for the native coin. */
  tokenIn: string;
  tokenOut: string;
  amountIn: bigint;
  /** Who must receive the output (the request's recipient). */
  recipient: string;
  /** The least the header may guarantee at the requested slippage: {@link nordsternMinimum} of the answer's `toAmount`. */
  slippageMinimum: bigint;
  /** The caller's own floor (`QuoteParams.minAmountOut`), when it named one. */
  floor?: bigint;
  /** The minimum the answer states next to the calldata (`minToAmount`): the header must name exactly this. */
  minToAmount: bigint;
}

export interface EncodedTx {
  to: string;
  value: bigint;
  data: string;
}

/**
 * Refuses (throws {@link NordsternRefusal}) unless `tx` is exactly the swap the wallet asked for: the pinned router,
 * `IceCreamSwap()`, the request's amount, tokens and recipient, a minimum that is positive, within the requested
 * slippage, at or above the caller's floor and the one the answer states, and a value that is the input (native) or
 * zero (ERC-20). Returns the header it read. Nothing is read from the chain here.
 */
export function checkNordsternTransaction(tx: EncodedTx, expected: ExpectedNordsternSwap): NordsternHeader {
  const chain = nordsternChain(expected.chainId);
  if (!chain) throw fail("chain-unpinned", `chain ${expected.chainId} has no pinned Nordstern router`, "unsupported_pair");
  if (!same(tx.to, chain.router)) throw fail("router-mismatch", `the transaction targets ${named(tx.to)}, not the Nordstern router on ${chain.name}`, "vault_mismatch");
  if (!isAddr(expected.recipient) || same(expected.recipient, ZERO)) throw fail("recipient-zero", "the request names no recipient", "recipient_mismatch");
  if (same(expected.recipient, chain.router)) throw fail("recipient-is-router", "the recipient is the router itself", "recipient_mismatch");
  const nativeIn = isNative(expected.tokenIn), nativeOut = isNative(expected.tokenOut);
  if (!isAddr(expected.tokenIn) || !isAddr(expected.tokenOut)) throw fail("request-invalid", "the request's tokens are not addresses", "unsupported_pair");
  if ((nativeIn || nativeOut) && !nordsternNativeSwaps(expected.chainId)) throw fail("native-unsupported", `the native coin on ${chain.name} is not a catalog asset here; swap its ERC-20 instead`, "unsupported_pair");
  if (same(nordsternToken(expected.tokenIn), nordsternToken(expected.tokenOut))) throw fail("same-token", "same token in and out", "unsupported_pair");
  if (expected.amountIn <= 0n) throw fail("request-invalid", "the amount must be positive", "price_check_failed");
  if (expected.amountIn > UINT128_MAX) throw fail("amount-too-large", "the amount does not fit the router's 128-bit field", "amount_too_large");

  const h = decodeNordsternHeader(tx.data);
  if (h.amountIn !== expected.amountIn) throw fail("amount-in", `the calldata spends ${h.amountIn}, not ${expected.amountIn}`, "price_check_failed");
  if (!same(h.tokenIn, nordsternToken(expected.tokenIn))) throw fail("token-in", `the calldata sells ${h.tokenIn}, not the requested token`, "policy_refused");
  if (!same(h.tokenOut, nordsternToken(expected.tokenOut))) throw fail("token-out", `the calldata buys ${h.tokenOut}, not the requested token`, "policy_refused");
  if (!same(h.recipient, expected.recipient)) throw fail("recipient", `the calldata pays ${h.recipient}, not ${expected.recipient}`, "recipient_mismatch");
  if (same(h.recipient, h.executor)) throw fail("recipient-is-executor", "the recipient is the executor the calldata names", "recipient_mismatch");
  // The executor is the API's choice and is not pinned. It can never be one of the other parties of the swap: the
  // router calling itself (its fallback answers every call), a token, or nothing at all.
  if (same(h.executor, ZERO) || same(h.executor, chain.router) || same(h.executor, h.tokenIn) || same(h.executor, h.tokenOut)) throw fail("executor-alias", `the calldata names ${h.executor} as the executor, which is the router, a token of the swap or no address`, "policy_refused");
  if (h.minAmountOut <= 0n) throw fail("minimum-zero", "the calldata guarantees nothing (minimum 0)", "price_check_failed");
  if (h.minAmountOut < expected.slippageMinimum) throw fail("minimum-slippage", `the calldata guarantees ${h.minAmountOut}, less than the requested slippage allows (${expected.slippageMinimum})`, "price_check_failed");
  if (expected.floor !== undefined && h.minAmountOut < expected.floor) throw fail("minimum-floor", `the calldata guarantees ${h.minAmountOut}, under the floor ${expected.floor}`, "price_check_failed");
  if (h.minAmountOut !== expected.minToAmount) throw fail("minimum-mismatch", `the calldata guarantees ${h.minAmountOut}, the quote states ${expected.minToAmount}`, "price_check_failed");
  if (nativeIn && tx.value !== expected.amountIn) throw fail("native-value", `the transaction sends ${tx.value} of the native coin, not the input ${expected.amountIn}`, "price_check_failed");
  // The router requires it on-chain ("Native receiver must be executor"); refused here before anything is simulated.
  if (nativeIn && !same(h.firstTokenReceiver, h.executor)) throw fail("native-receiver", "a native-coin swap names a first receiver that is not the executor", "policy_refused");
  // The router forwards any value to the executor: on a token swap that is the user's coin, on top of the input.
  if (!nativeIn && tx.value !== 0n) throw fail("token-value", `a token swap must not send the native coin (value ${tx.value})`, "price_check_failed");
  return h;
}

const notes = refusalNotes();
/** A refusal as text for the pins' `verifyQuote` / `verifyBuild`, its reason kept for `reasonOf`. */
const noted = (code: NordsternRefusalCode, detail: string, reason: Swap2RefusalReason): string => notes.note(`${detail} [${code}]`, reason);
/** The text of a thrown refusal, without the provider prefix, its reason kept for `reasonOf`. */
export function nordsternRefusalText(e: unknown): string {
  const text = e instanceof Error ? e.message.replace(/^nordstern: /, "") : String(e);
  const info = refusalOf(e);
  return info ? notes.note(text, info) : text;
}

const chainIdOf = (caip2: string): number => (/^eip155:[0-9]+$/.test(caip2) ? Number(caip2.slice(7)) : NaN);
const uint = (v: unknown): bigint | null => (typeof v === "string" && /^\d{1,78}$/.test(v) ? BigInt(v) : null);

/**
 * The app's own check of a Nordstern quote (behind `remoteProvider`, or on any quote): one chain, the exact input,
 * a minimum at or under the expected output, within the slippage (default {@link NORDSTERN_DEFAULT_SLIPPAGE_BPS}) and
 * at or above the caller's floor; an execution quote's transaction must pass {@link checkNordsternTransaction} against
 * this app's request, and its approval spender must be the pinned router. A dry quote carries no transaction. The
 * reason it fails, or null. No network: the router's code hash and the simulation are {@link NordsternRemotePins}'
 * `verifyBuild` and the engine's own dry run.
 */
export function nordsternVerifyQuote(params: QuoteParams, quote: Quote): string | null {
  if (params.sourceChain !== params.destChain) return noted("request-invalid", "same-chain swaps only", "unsupported_pair");
  try {
    const chainId = chainIdOf(params.sourceChain);
    const chain = nordsternChain(chainId);
    if (!chain) return noted("chain-unpinned", `no pinned Nordstern router on ${String(params.sourceChain).slice(0, 40)}`, "unsupported_pair");
    const src = sourceAssetOf(params);
    if (!src) return noted("request-invalid", `unknown source token ${String(params.sourceToken).slice(0, 64)}`, "unsupported_pair");
    if (!isAddr(params.destToken)) return noted("request-invalid", "the destination token is not an EVM address", "unsupported_pair");
    const amountIn = uint(params.amountIn), out = uint(quote.destAmount), min = uint(quote.minDestAmount);
    if (amountIn === null || quote.sourceAmount !== params.amountIn) return noted("quote-amounts", "the quote prices another amount", "price_check_failed");
    if (out === null || min === null || min <= 0n || min > out) return noted("quote-amounts", "invalid quote amounts", "price_check_failed");
    let floor: bigint | undefined;
    if (params.minAmountOut !== undefined) {
      const f = uint(params.minAmountOut);
      if (f === null || f <= 0n) return noted("floor-invalid", "the minimum output is not a positive integer", "policy_refused");
      floor = f;
    }
    if (floor !== undefined && min < floor) return noted("minimum-floor", "the quote's minimum is under the floor", "price_check_failed");
    // The minimum is the expected output less the requested slippage — the provider's default when the request names
    // none — never more slippage than that: without a default, a backend's minimum of one unit would pass.
    const bps = params.slippageBps ?? NORDSTERN_DEFAULT_SLIPPAGE_BPS;
    if (!Number.isInteger(bps) || bps < 0 || bps > NORDSTERN_MAX_SLIPPAGE_BPS) return noted("slippage-invalid", "invalid slippage", "policy_refused");
    const slippageMinimum = nordsternMinimum(out, bps);
    if (min < slippageMinimum) return noted("minimum-slippage", "the quote's minimum allows more slippage than requested", "price_check_failed");
    const tx = quote.txRequest;
    if (!tx) return params.dry === false ? noted("quote-not-executable", "the quote carries no router transaction", "policy_refused") : null;
    if (!tx.to || !tx.data) return noted("quote-not-executable", "the quote carries no router transaction", "policy_refused");
    // The spender is the pinned router, whatever the quote says.
    if (tx.approvalAddress !== undefined && !same(tx.approvalAddress, chain.router)) return noted("approval-spender", "the quote asks to approve another spender than the pinned router", "vault_mismatch");
    const value = uint(tx.value ?? "0");
    if (value === null) return noted("quote-not-executable", "the quote's transaction value is not an integer", "policy_refused");
    checkNordsternTransaction({to: tx.to, data: tx.data, value}, {
      chainId,
      tokenIn: src.contract ? getAddress(src.contract) : ZERO,
      tokenOut: isNative(params.destToken) ? ZERO : getAddress(params.destToken),
      amountIn,
      recipient: params.destAddress,
      slippageMinimum,
      ...(floor !== undefined ? {floor} : {}),
      minToAmount: min,
    });
    return null;
  } catch (e) {
    return nordsternRefusalText(e);
  }
}

function routerFor(chain: string): readonly string[] {
  const pinned = nordsternChain(chainIdOf(chain));
  return pinned ? [pinned.router] : [];
}

/**
 * The provider's `exactAllowanceOnly` (protocol-swap2-core): false on every pinned chain — the router has no owner and
 * pulls the input from `msg.sender` alone, so an allowance left on it can be spent only by a swap its owner sends
 * (another sender's call against it reverts; shown on all four builds). The engine's default is an exact, revoked-
 * when-unspent allowance either way; this only lets an app's `allowanceReuse` apply. True for a chain this module does
 * not know (fail closed).
 */
export function nordsternExactAllowanceOnly(chain: string): boolean {
  return !nordsternChain(chainIdOf(chain));
}

/**
 * The router a Nordstern swap calls and approves, and {@link nordsternVerifyQuote}: the app's side of
 * `remoteProvider({name: "nordstern", baseUrl, ...nordsternPins})`, so a backend's quote is checked against the pinned
 * router and the app's own request, never against itself. These pins read nothing from the chain: the code-hash check
 * of the router is in `nordsternRemotePins({rpcUrls})` (`./provider`), which is what an app with an RPC should use.
 */
export const nordsternPins: RemotePins = Object.freeze({
  callTargets: routerFor,
  spenders: routerFor,
  exactAllowanceOnly: nordsternExactAllowanceOnly,
  // As the provider: the engine dry-runs the call from the account and sends it with a limit built on that estimate
  // (the API's gas figure, `venueGas`, as a floor), never a gas limit a backend quoted. A dry run that reverts refuses
  // the swap, so a remote quote is simulated on the device too.
  ownGasEstimate: true,
  verifyQuote: nordsternVerifyQuote,
  reasonOf: (refusal: string) => notes.reasonOf(refusal),
});

const sameText = (a: unknown, b: unknown): boolean => typeof a === "string" && typeof b === "string" && a.length === b.length && a.toLowerCase() === b.toLowerCase();

/** {@link nordsternRemotePins}' options. */
export interface NordsternRemotePinsOptions {
  /** JSON-RPC endpoints per chain id — the app's own, never the backend's. */
  rpcUrls: NordsternRpcUrls;
}

/**
 * {@link nordsternPins} plus `verifyBuild`: a remote Nordstern build checked on the device before it is approved or
 * signed — {@link nordsternVerifyQuote} on the request it answered, the build held to the quote's transaction byte
 * for byte, and then, over the app's own RPCs, the pinned router's code hash and code at the executor the calldata
 * names. With no RPC answering the build is refused. `remoteProvider({name: "nordstern", baseUrl,
 * ...nordsternRemotePins({rpcUrls})})`.
 */
export function nordsternRemotePins(opts: NordsternRemotePinsOptions): RemotePins & {verifyBuild(quote: Quote, tx: {to: string; value: string; data?: string}, params?: QuoteParams): Promise<string | null>} {
  const chain = nordsternOnChain(opts.rpcUrls);
  return Object.freeze({
    ...nordsternPins,
    async verifyBuild(quote: Quote, tx: {to: string; value: string; data?: string}, params?: QuoteParams): Promise<string | null> {
      if (!params) return noted("request-invalid", "the request this quote answered is unknown", "policy_refused");
      const refused = nordsternVerifyQuote({...params, dry: false}, quote);
      if (refused) return refused;
      try {
        const quoted = quote.txRequest!;
        if (!sameText(tx.to, quoted.to) || !sameText(tx.data ?? "", quoted.data) || uint(tx.value || "0") !== uint(quoted.value ?? "0")) return noted("tx-mismatch", "the build is not the quoted swap", "policy_refused");
        const chainId = chainIdOf(params.sourceChain);
        const header = decodeNordsternHeader(quoted.data);
        await Promise.all([chain.assertRouterCode(chainId), chain.assertExecutorCode(chainId, header.executor)]);
        return null;
      } catch (e) {
        return nordsternRefusalText(e);
      }
    },
  });
}
