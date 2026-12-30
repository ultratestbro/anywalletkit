/**
 * OKX DEX Router (`DexRouter` v1.0.10, okxlabs/Web3-DEX-Router-EVM-V1) — the only contract an OKX swap may settle
 * through. This file pins the router and its token spender per chain and checks the transaction OKX's
 * `GET /api/v6/dex/aggregator/swap` encoded against the request before anything is approved or sent.
 *
 * Accepted entry points: `dagSwapByOrderId`, `dagSwapTo`, `smartSwapByOrderId`, `smartSwapTo`. Each names its input
 * and output tokens, the amount, the minimum and a deadline in a `BaseRequest`, and the router itself measures the
 * receiver's balance of the output token before and after and reverts under the minimum (`DagRouter.dagSwapTo`,
 * `SmartSwapRouter._smartSwapTo`). The adapters and pools in the route are opaque: they can only spend the input.
 *
 * Refused: the pool-direct `unxswap*` and `uniswapV3SwapTo*` (their calldata names pools, not the output token, and the
 * router trusts the pools), `swapWrap*` (the Wrap provider's), any market-maker (PMM) leg, and any transfer mode but the
 * plain approval (`_MODE_LEGACY`).
 *
 * The router reads optional data appended after the ABI encoding, from the end: a referrer commission, a "trim", a
 * Permit2 signature and a refund address (`ExtraDataLib`). Only the trim is accepted, and only OKX's own: on a key
 * without a partner fee OKX keeps any output above its quote, at most 10 % of the output, as its fee (OKX Trade API
 * Fee, Trial and Start-up tiers). It is held here to the pinned receiver, at most 10 %, and to an expected amount no
 * lower than the quote shown, so the user is paid at least the quote whenever the swap gives that much, and at least
 * the minimum always (the router checks the minimum after the trim). Anything else after the encoding is refused.
 */
import {decodeFunctionData, encodeFunctionData, getAddress, parseAbi, toFunctionSelector, type Hex} from "viem";
import type {Quote, QuoteParams, RemotePins} from "@anywalletkit/protocol-swap2-core/types";
import {sourceAssetOf} from "@anywalletkit/protocol-swap2-core/util";
import {refusalNotes, refusalOf, withReason, type Swap2RefusalReason} from "@anywalletkit/protocol-swap2-core/errors";
import {slippageFloor} from "@anywalletkit/protocol-swap2-core/validate";

export const OKX_NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
const ZERO = "0x0000000000000000000000000000000000000000";

export interface OkxChain {
  name: string;
  /** The DexRouter the API settles through. */
  router: string;
  /** keccak256 of the router's runtime code, as read on 2026-12-14. */
  routerCodeHash: string;
  /** The account's spender: `TokenApprove`, which the router draws the input through (its `TokenApproveProxy`). */
  tokenApprove: string;
  tokenApproveProxy: string;
}

/**
 * The five chains of the first version. Read on 2026-12-14 from two RPC operators per chain: each router answers
 * `version()` "v1.0.10-rfq-anti-arbitrage" and has the code hash pinned here; the spender is the one the API names
 * (`/aggregator/approve-transaction`), its `tokenApproveProxy()` is the proxy pinned here, that proxy's
 * `tokenApprove()` names the spender back, and its `allowedApprove(router)` is true. The routers are the ones in the
 * repository's DEPLOYMENT.md; its TokenApproveProxy column is wrong for Base (it names 0x70cB…2F58, which has no
 * `tokenApprove()` there).
 */
export const OKX_CHAINS: Readonly<Record<number, Readonly<OkxChain>>> = Object.freeze({
  1: Object.freeze({name: "Ethereum", router: "0x8feAB81D36E7576107D5dE0758c1b839Be31B4F6", routerCodeHash: "0xf5a69e4fc3789e006ed07598693488e3ab76c1106f698c054c6365565957c735", tokenApprove: "0x40aA958dd87FC8305b97f2BA922CDdCa374bcD7f", tokenApproveProxy: "0x70cBb871E8f30Fc8Ce23609E9E0Ea87B6b222F58"}),
  56: Object.freeze({name: "BNB Chain", router: "0x5994814f2C4040b863A0125A45DE152a8c2A4DEc", routerCodeHash: "0x281df27171714da102e62d164aad2e9770be72bacfde1025d2de4b6822e38700", tokenApprove: "0x2c34A2Fb1d0b4f55de51E1d0bDEfaDDce6b7cDD6", tokenApproveProxy: "0xd99cAE3FAC551f6b6Ba7B9f19bDD316951eeEE98"}),
  137: Object.freeze({name: "Polygon", router: "0x3C4829196BFadFF4394726b45159aeaAC6FCd41c", routerCodeHash: "0xb4ec76b6b012b8be7b40c92cd0a740f8c97bb458aacb918cf6efe2d66e23f978", tokenApprove: "0x3B86917369B83a6892f553609F3c2F439C184e31", tokenApproveProxy: "0x40aA958dd87FC8305b97f2BA922CDdCa374bcD7f"}),
  8453: Object.freeze({name: "Base", router: "0x67d03631FE51B741C0C00c4E16eb662AC84381df", routerCodeHash: "0x6fad50114eb664a3d6b8aaffcff875f5c5e12697869fa6ff278ee65cafce865f", tokenApprove: "0x57df6092665eb6058DE53939612413ff4B09114E", tokenApproveProxy: "0x1b5d39419C268b76Db06DE49e38B010fbFB5e226"}),
  42161: Object.freeze({name: "Arbitrum", router: "0x09f94b5Fc68e227C323A6FbaE3Bd98C97fD8c849", routerCodeHash: "0x5ec8b71bc1ef18cea420413ca1831395370a2f0f44d5abf5d246a86da60ad941", tokenApprove: "0x70cBb871E8f30Fc8Ce23609E9E0Ea87B6b222F58", tokenApproveProxy: "0xE9BBD6eC0c9Ca71d3DcCD1282EE9de4F811E50aF"}),
});

export function okxChain(chainId: number): Readonly<OkxChain> | undefined {
  return Object.prototype.hasOwnProperty.call(OKX_CHAINS, chainId) ? OKX_CHAINS[chainId] : undefined;
}

/** Where OKX's API sends the trim on every chain (live answers 2026-12-14; DefiLlama's okx-swap adapter counts it as OKX's). */
export const OKX_TRIM_RECEIVER = "0x7fc8fd8bb3192e2d62a3d8d97d9a7924d4bae58b";
/** The router's own cap on a trim (`TRIM_RATE_LIMIT`, per mille of the output). */
export const OKX_MAX_TRIM_RATE = 100n;

const BASE_REQUEST = "(uint256 fromToken, address toToken, uint256 fromTokenAmount, uint256 minReturnAmount, uint256 deadLine)";
const ROUTER_PATH = "(address[] mixAdapters, address[] assetTo, uint256[] rawData, bytes[] extraData, uint256 fromToken)";
const PMM_REQUEST = "(uint256 pathIndex, address payer, address fromToken, address toToken, uint256 fromTokenAmountMax, uint256 toTokenAmountMax, uint256 salt, uint256 deadLine, bool isPushOrder, bytes extension)";
export const OKX_ROUTER_ABI = parseAbi([
  `function dagSwapByOrderId(uint256 orderId, ${BASE_REQUEST} baseRequest, ${ROUTER_PATH}[] paths) payable returns (uint256)`,
  `function dagSwapTo(uint256 orderId, address receiver, ${BASE_REQUEST} baseRequest, ${ROUTER_PATH}[] paths) payable returns (uint256)`,
  `function smartSwapByOrderId(uint256 orderId, ${BASE_REQUEST} baseRequest, uint256[] batchesAmount, ${ROUTER_PATH}[][] batches, ${PMM_REQUEST}[] pmmRequests) payable returns (uint256)`,
  `function smartSwapTo(uint256 orderId, address receiver, ${BASE_REQUEST} baseRequest, uint256[] batchesAmount, ${ROUTER_PATH}[][] batches, ${PMM_REQUEST}[] pmmRequests) payable returns (uint256)`,
]);
const ACCEPTED = new Set(OKX_ROUTER_ABI.map((f) => toFunctionSelector(f)));

/** Entry points this module names when it refuses them. */
export const OKX_REFUSED_SELECTORS: Readonly<Record<string, string>> = Object.freeze(Object.fromEntries([
  "unxswapByOrderId(uint256,uint256,uint256,bytes32[])",
  "unxswapTo(uint256,uint256,uint256,address,bytes32[])",
  "unxswapToWithBaseRequest(uint256,address,(uint256,address,uint256,uint256,uint256),bytes32[])",
  "uniswapV3SwapTo(uint256,uint256,uint256,uint256[])",
  "uniswapV3SwapToWithBaseRequest(uint256,address,(uint256,address,uint256,uint256,uint256),uint256[])",
  "swapWrap(uint256,uint256)",
  "swapWrapToWithBaseRequest(uint256,address,(uint256,address,uint256,uint256,uint256))",
].map((sig) => [toFunctionSelector(`function ${sig}`), sig.slice(0, sig.indexOf("("))])));

/** The router's `Min return not reached` revert text. */
export const OKX_MIN_RETURN_TEXT = "Min return not reached";

const UINT160 = (1n << 160n) - 1n;
const MODE_MASK = 0x0en << 248n;
const FLAG_MASK = 0xffffffffffffn << 208n;
const TRIM_FLAG = 0x777777771111n << 208n;
const TRIM_RATE_MASK = 0xffffffffffffn << 160n;
/** The flags of every other appended block (`Constants.sol`): commission (single, dual, multiple), dual trim, Permit2, refundTo. */
const OTHER_FLAGS = [0x3ca20afc2aaan, 0x3ca20afc2bbbn, 0x22220afc2aaan, 0x22220afc2bbbn, 0x88880afc2aaan, 0x88880afc2bbbn, 0x777777772222n].map((f) => f << 208n);

export class OkxTransactionError extends Error {
  constructor(message: string) {
    super(`okx: ${message}`);
    this.name = "OkxTransactionError";
  }
}
const fail = (message: string, reason: Swap2RefusalReason): OkxTransactionError => withReason(new OkxTransactionError(message), reason);
const notes = refusalNotes();

export interface ExpectedOkxSwap {
  chainId: number;
  /** ERC-20 address, or the zero address for the native coin. */
  tokenIn: string;
  tokenOut: string;
  amountIn: bigint;
  /** The account that sends the transaction (paid by the `…ByOrderId` entry points). */
  sender: string;
  /** Who must receive the output (the request's recipient). */
  receiver: string;
  /** The least `minReturnAmount` the calldata may name. */
  minAmountOut: bigint;
  /** The output the user is shown: OKX's trim may keep only what the swap gives above it. */
  quotedAmountOut: bigint;
  /** Unix seconds now, and the latest deadline accepted. */
  now: number;
  maxDeadlineSeconds?: number;
}

export interface EncodedTx {
  to: string;
  value: bigint;
  data: string;
}

export interface OkxTrim {
  receiver: string;
  /** Per mille of the output: the most the trim may keep. */
  rate: bigint;
  /** OKX keeps what the swap gives above this. */
  expectAmountOut: bigint;
}

export interface DecodedOkxSwap {
  entry: "dagSwapByOrderId" | "dagSwapTo" | "smartSwapByOrderId" | "smartSwapTo";
  orderId: bigint;
  receiver: string;
  fromToken: string;
  toToken: string;
  amount: bigint;
  minReturnAmount: bigint;
  deadline: bigint;
  trim: OkxTrim | null;
}

const isAddr = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
const same = (a: string, b: string): boolean => isAddr(a) && isAddr(b) && a.toLowerCase() === b.toLowerCase();
const routerToken = (t: string): string => (same(t, ZERO) ? OKX_NATIVE : t);
const named = (a: unknown): string => (isAddr(a) ? a : "something that is not an address");
const addrOf = (word: bigint): string => getAddress(`0x${(word & UINT160).toString(16).padStart(40, "0")}`);
/** At most this much calldata is decoded (a routed swap is a few KB). */
const MAX_CALLDATA_BYTES = 64 * 1024;
/** The latest deadline accepted by default: OKX names about three hours. */
export const OKX_MAX_DEADLINE_SECONDS = 24 * 3600;

/** What follows the ABI encoding: nothing, or exactly OKX's own trim. The reason otherwise. */
function readTail(tail: string): OkxTrim | null {
  if (tail.length === 0) return null;
  if (tail.length !== 128) throw fail(`the transaction carries ${tail.length / 2} bytes after its arguments; only OKX's 64-byte trim is accepted`, "policy_refused");
  const first = BigInt(`0x${tail.slice(0, 64)}`), last = BigInt(`0x${tail.slice(64)}`);
  for (const w of [first, last]) if (OTHER_FLAGS.includes(w & FLAG_MASK)) throw fail("the transaction carries a commission, a Permit2 signature or a refund address after its arguments", "policy_refused");
  if ((last & FLAG_MASK) !== TRIM_FLAG || (first & FLAG_MASK) !== TRIM_FLAG) throw fail("the transaction carries unknown data after its arguments", "policy_refused");
  // Word order as the router reads it from the end: the last word is rate | trim address, the one before it the
  // to-B bit | expected amount out (`ExtraDataLib._parseTrimInfo`).
  const rate = (last & TRIM_RATE_MASK) >> 160n;
  const receiver = addrOf(last);
  const expectAmountOut = first & UINT160;
  // Bits other than the flag, the to-B bit (bit 207) and the amount are unused: refused, so the trim is read one way only.
  if ((first & ~(FLAG_MASK | (1n << 207n) | UINT160)) !== 0n) throw fail("the trim carries unknown bits", "policy_refused");
  if ((last & ~(FLAG_MASK | TRIM_RATE_MASK | UINT160)) !== 0n) throw fail("the trim carries unknown bits", "policy_refused");
  return {receiver, rate, expectAmountOut};
}

/**
 * Refuses (throws {@link OkxTransactionError}) unless `tx` is exactly the swap the wallet asked for, as far as its
 * calldata says: the pinned router, an accepted entry point in its canonical encoding, the request's tokens, amount,
 * receiver and minimum, the plain approval mode, no market-maker leg, a deadline ahead, the right value, and at most
 * OKX's own trim after the arguments.
 */
export function checkOkxTransaction(tx: EncodedTx, expected: ExpectedOkxSwap): DecodedOkxSwap {
  const chain = okxChain(expected.chainId);
  if (!chain) throw fail(`chain ${expected.chainId} has no pinned OKX router`, "unsupported_pair");
  if (!same(tx.to, chain.router)) throw fail(`the transaction targets ${named(tx.to)}, not the OKX router on ${chain.name}`, "vault_mismatch");
  if (!isAddr(expected.receiver) || same(expected.receiver, ZERO) || same(expected.receiver, chain.router)) throw fail("invalid receiver", "recipient_mismatch");
  if (!isAddr(expected.sender) || same(expected.sender, ZERO)) throw fail("invalid sender", "policy_refused");
  if (same(expected.tokenIn, expected.tokenOut)) throw fail("same token in and out", "unsupported_pair");
  if (expected.amountIn <= 0n || expected.minAmountOut <= 0n) throw fail("invalid quote amounts", "price_check_failed");
  if (typeof tx.data !== "string" || !/^0x(?:[0-9a-fA-F]{2}){4,}$/.test(tx.data)) throw fail("malformed calldata", "policy_refused");
  if (tx.data.length > 2 + 2 * MAX_CALLDATA_BYTES) throw fail("calldata is larger than any routed swap", "policy_refused");
  const selector = tx.data.slice(0, 10).toLowerCase();
  const refused = Object.prototype.hasOwnProperty.call(OKX_REFUSED_SELECTORS, selector) ? OKX_REFUSED_SELECTORS[selector] : undefined;
  if (refused) throw fail(`the transaction calls ${refused}, which this module does not accept`, "policy_refused");
  if (!ACCEPTED.has(selector as Hex)) throw fail("not an OKX router swap call", "policy_refused");

  let call: ReturnType<typeof decodeFunctionData<typeof OKX_ROUTER_ABI>>;
  let canonical: string;
  try {
    call = decodeFunctionData({abi: OKX_ROUTER_ABI, data: tx.data as Hex});
    canonical = encodeFunctionData({abi: OKX_ROUTER_ABI, functionName: call.functionName, args: call.args} as never);
  } catch {
    throw fail("the calldata does not decode", "policy_refused");
  }
  // The arguments must be the canonical encoding (no second reading of the same bytes), and what follows them is read
  // as the router reads it.
  if (!tx.data.toLowerCase().startsWith(canonical.toLowerCase())) throw fail("the calldata is not in its canonical encoding", "policy_refused");
  const trim = readTail(tx.data.slice(canonical.length));

  type Base = {fromToken: bigint; toToken: string; fromTokenAmount: bigint; minReturnAmount: bigint; deadLine: bigint};
  type Path = {fromToken: bigint};
  let orderId: bigint, receiver: string, base: Base, firstPath: Path | undefined;
  switch (call.functionName) {
    case "dagSwapByOrderId": {
      const [id, b, paths] = call.args as unknown as [bigint, Base, Path[]];
      [orderId, receiver, base, firstPath] = [id, expected.sender, b, paths[0]];
      break;
    }
    case "dagSwapTo": {
      const [id, r, b, paths] = call.args as unknown as [bigint, string, Base, Path[]];
      [orderId, receiver, base, firstPath] = [id, same(r, ZERO) ? expected.sender : r, b, paths[0]];
      break;
    }
    case "smartSwapByOrderId": {
      const [id, b, , batches, pmm] = call.args as unknown as [bigint, Base, bigint[], Path[][], unknown[]];
      if (pmm.length) throw fail("the route has a market-maker (RFQ) leg", "policy_refused");
      [orderId, receiver, base, firstPath] = [id, expected.sender, b, batches[0]?.[0]];
      break;
    }
    case "smartSwapTo": {
      const [id, r, b, , batches, pmm] = call.args as unknown as [bigint, string, Base, bigint[], Path[][], unknown[]];
      if (pmm.length) throw fail("the route has a market-maker (RFQ) leg", "policy_refused");
      [orderId, receiver, base, firstPath] = [id, same(r, ZERO) ? expected.sender : r, b, batches[0]?.[0]];
      break;
    }
    default:
      throw fail("not an OKX router swap call", "policy_refused");
  }
  if (!firstPath) throw fail("the route is empty", "policy_refused");
  // The transfer mode rides in the first path's input word: only the plain approval through TokenApprove.
  if ((firstPath.fromToken & MODE_MASK) !== 0n) throw fail("the route pulls the input another way than the plain approval (Permit2, invest or direct mode)", "policy_refused");
  if (base.fromToken >> 160n !== 0n) throw fail("the request's input word carries flags", "policy_refused");
  const fromToken = addrOf(base.fromToken);
  if (!same(fromToken, routerToken(expected.tokenIn))) throw fail(`the transaction sells ${fromToken}, not ${routerToken(expected.tokenIn)}`, "policy_refused");
  if (!same(base.toToken, routerToken(expected.tokenOut))) throw fail(`the transaction buys ${named(base.toToken)}, not ${routerToken(expected.tokenOut)}`, "policy_refused");
  if (base.fromTokenAmount !== expected.amountIn) throw fail(`the transaction sells ${base.fromTokenAmount}, not ${expected.amountIn}`, "price_check_failed");
  if (!same(receiver, expected.receiver)) throw fail(`the transaction pays ${named(receiver)}, not ${expected.receiver}`, "recipient_mismatch");
  if (base.minReturnAmount < expected.minAmountOut) throw fail(`the minimum ${base.minReturnAmount} is under ${expected.minAmountOut}`, "price_check_failed");
  const now = BigInt(expected.now);
  if (base.deadLine <= now) throw fail("the transaction's deadline has passed", "quote_expired");
  if (base.deadLine > now + BigInt(expected.maxDeadlineSeconds ?? OKX_MAX_DEADLINE_SECONDS)) throw fail("the transaction's deadline is too far ahead", "policy_refused");
  const nativeIn = same(expected.tokenIn, ZERO);
  if (tx.value !== (nativeIn ? expected.amountIn : 0n)) throw fail(`the transaction sends ${tx.value} of the native coin, not ${nativeIn ? expected.amountIn : 0n}`, "policy_refused");
  if (trim) {
    if (!same(trim.receiver, OKX_TRIM_RECEIVER)) throw fail(`the trim pays ${trim.receiver}, not OKX's fee address`, "policy_refused");
    if (trim.rate > OKX_MAX_TRIM_RATE) throw fail(`the trim may keep ${trim.rate}‰ of the output, above ${OKX_MAX_TRIM_RATE}‰`, "policy_refused");
    if (trim.expectAmountOut < expected.quotedAmountOut) throw fail("the trim keeps part of the quoted output", "price_check_failed");
  }
  return {entry: call.functionName, orderId, receiver: getAddress(receiver), fromToken, toToken: getAddress(base.toToken), amount: base.fromTokenAmount, minReturnAmount: base.minReturnAmount, deadline: base.deadLine, trim};
}

/** The slippage a quote is asked for and held to when the request names none. */
export const OKX_DEFAULT_SLIPPAGE_BPS = 50;
/** As the other aggregators: under 20 %. */
export const OKX_MAX_SLIPPAGE_BPS = 2_000;

const chainIdOf = (caip2: string): number => (/^eip155:[0-9]+$/.test(caip2) ? Number(caip2.slice(7)) : NaN);

/**
 * The app's own check of an OKX quote (behind `remoteProvider`, or on any quote): one chain, the exact input, a minimum
 * at or under the expected output and at or above the slippage floor and the caller's floor; an execution quote's
 * transaction must pass {@link checkOkxTransaction} against this app's request. The reason it fails, or null.
 */
export function okxVerifyQuote(params: QuoteParams, quote: Quote, opts: {defaultSlippageBps?: number} = {}): string | null {
  if (params.sourceChain !== params.destChain) return notes.note("same-chain swaps only", "unsupported_pair");
  try {
    const chainId = chainIdOf(params.sourceChain);
    const chain = okxChain(chainId);
    if (!chain) return notes.note(`no pinned OKX router on ${params.sourceChain}`, "unsupported_pair");
    const src = sourceAssetOf(params);
    if (!src) return notes.note(`unknown source token ${params.sourceToken}`, "unsupported_pair");
    if (quote.sourceAmount !== params.amountIn) return notes.note("the quote prices another amount", "price_check_failed");
    const min = BigInt(quote.minDestAmount), out = BigInt(quote.destAmount);
    if (min <= 0n || min > out) return notes.note("invalid quote amounts", "price_check_failed");
    if (params.minAmountOut !== undefined && min < BigInt(params.minAmountOut)) return notes.note("the quote's minimum is under the floor", "price_check_failed");
    const bps = params.slippageBps ?? opts.defaultSlippageBps ?? OKX_DEFAULT_SLIPPAGE_BPS;
    if (!Number.isInteger(bps) || bps <= 0 || bps >= OKX_MAX_SLIPPAGE_BPS) return notes.note("invalid slippage", "price_check_failed");
    if (min < slippageFloor(out, bps)) return notes.note("the quote's minimum allows more slippage than requested", "price_check_failed");
    const tx = quote.txRequest;
    if (!tx) return params.dry === false ? notes.note("the quote carries no router transaction", "policy_refused") : null;
    if (!tx.to || !tx.data) return notes.note("the quote carries no router transaction", "policy_refused");
    if (tx.approvalAddress !== undefined && !same(tx.approvalAddress, chain.tokenApprove)) return notes.note("the quote asks to approve another spender", "vault_mismatch");
    if (params.dry === false && !isAddr(params.sender)) return notes.note("the signing account is not known", "policy_refused");
    const sender = params.sender;
    checkOkxTransaction({to: tx.to, data: tx.data, value: BigInt(tx.value ?? "0")}, {
      chainId,
      tokenIn: src.contract ? getAddress(src.contract) : ZERO,
      tokenOut: /^0x0+$/.test(params.destToken) || same(params.destToken, OKX_NATIVE) ? ZERO : getAddress(params.destToken),
      amountIn: BigInt(params.amountIn),
      sender: isAddr(sender) ? sender : params.destAddress,
      receiver: getAddress(params.destAddress),
      minAmountOut: min,
      quotedAmountOut: out,
      now: Math.floor(Date.now() / 1000),
    });
    return null;
  } catch (e) {
    const text = e instanceof Error ? e.message.replace(/^okx: /, "") : String(e);
    const info = refusalOf(e);
    return info ? notes.note(text, info) : text;
  }
}

const routerFor = (chain: string): readonly string[] => {
  const c = okxChain(chainIdOf(chain));
  return c ? [c.router] : [];
};
const spenderFor = (chain: string): readonly string[] => {
  const c = okxChain(chainIdOf(chain));
  return c ? [c.tokenApprove] : [];
};

/**
 * The provider's `exactAllowanceOnly`: true on every chain. The spender is OKX's `TokenApprove`, which any proxy its
 * owner allows may draw from: no allowance may outlive the swap.
 */
export function okxExactAllowanceOnly(_chain: string): boolean {
  return true;
}

/**
 * The app's side of `remoteProvider({name: "okx", baseUrl, ...okxPins})`: the router the swap calls, the spender it
 * approves, and {@link okxVerifyQuote}, so a backend's quote is checked against the pinned contracts and the app's own
 * request. The API credentials stay on the backend.
 */
export const okxPins: RemotePins = Object.freeze({
  ownGasEstimate: true,
  callTargets: routerFor,
  spenders: spenderFor,
  exactAllowanceOnly: okxExactAllowanceOnly,
  verifyQuote: (params: QuoteParams, quote: Quote) => okxVerifyQuote(params, quote),
  reasonOf: (refusal: string) => notes.reasonOf(refusal),
});

/** {@link okxPins} for a backend whose `defaultSlippageBps` differs from {@link OKX_DEFAULT_SLIPPAGE_BPS}. */
export function okxRemotePins(opts: {defaultSlippageBps?: number} = {}): RemotePins {
  return Object.freeze({...okxPins, verifyQuote: (params: QuoteParams, quote: Quote) => okxVerifyQuote(params, quote, opts)});
}
