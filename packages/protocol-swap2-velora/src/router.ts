/**
 * Velora (formerly ParaSwap) Augustus v6.2 — the only contract a Velora swap may settle through. This file pins it per
 * chain and checks the transaction Velora's `POST /transactions/{chainId}` encoded against the request before anything is
 * approved or sent.
 *
 * Accepted: the generic `swapExactAmountIn(executor, swapData, partnerAndFee, permit, executorData)` (verified source,
 * AugustusV6 on Sourcify, full match on all five chains, 2026-12-14). Augustus pulls exactly `fromAmount` from the account
 * to the executor, calls it, and reverts when its own balance of `destToken` is under `toAmount`; then it takes the fees
 * `partnerAndFee` names and pays `beneficiary` (the sender when zero), keeping 1 wei. The executor and its data are opaque:
 * they can only spend the input. Requests ask for this method only (`includeContractMethods`).
 *
 * The minimum is checked before the fees, so the fees are held here: `partnerAndFee` must be one of the two forms Velora's
 * API encodes — Velora's anonymous partner with a fee of at most `maxFeeBps` (the default, 1 bp: the user keeps any
 * output above the quote), or no partner and no fee with Velora's capped surplus (a `partner` named with
 * `partnerFeeBps=0`: Velora keeps the output above the quote, at most 1 % of the quote). Either way the account is paid
 * at least the minimum this check computes, and the quote shows that minimum. Refused: the direct pool entry points
 * (`swapExactAmountInOn*`: they trust the pools they name), the exact-output and RFQ entry points, a permit, and any
 * other partner or fee flag.
 */
import {decodeFunctionData, encodeFunctionData, getAddress, parseAbi, toFunctionSelector, type Hex} from "viem";
import type {Quote, QuoteParams, RemotePins} from "@anywalletkit/protocol-swap2-core/types";
import {sourceAssetOf} from "@anywalletkit/protocol-swap2-core/util";
import {refusalNotes, refusalOf, withReason, type Swap2RefusalReason} from "@anywalletkit/protocol-swap2-core/errors";
import {slippageFloor} from "@anywalletkit/protocol-swap2-core/validate";

export const VELORA_NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
const ZERO = "0x0000000000000000000000000000000000000000";
/** Augustus v6.2: the same address on every chain; also the account's spender (its `tokenTransferProxy`). */
export const VELORA_AUGUSTUS_V6_2 = "0x6A000F20005980200259B80c5102003040001068";

export interface VeloraChain {
  name: string;
  /** keccak256 of Augustus v6.2's runtime code on this chain, read on 2026-12-14 (24,562 bytes). */
  codeHash: string;
}

/**
 * The five chains of the first version. Augustus v6.2 is verified on Sourcify (AugustusV6, solc 0.8.22, full match) on
 * each; its code hash, read from two RPC operators per chain, is pinned here and read again before an execution.
 */
export const VELORA_CHAINS: Readonly<Record<number, Readonly<VeloraChain>>> = Object.freeze({
  1: Object.freeze({name: "Ethereum", codeHash: "0x4cab3b67517db4f72f0915830b95a55f87bd2a2e3e11821c34abbdc3969ea60e"}),
  56: Object.freeze({name: "BNB Chain", codeHash: "0xdea5e0e836527de273edf896765f026ec69f88186c143ab0a76a8c83df3e2841"}),
  137: Object.freeze({name: "Polygon", codeHash: "0x70eae094d6c0e10ddf3b648da18319a7c555f606a9f7d5eeee257d256b6e25d3"}),
  8453: Object.freeze({name: "Base", codeHash: "0xf426dc70e1797c6ec393d6d1a5386940b3f96739554003d89c4fe42b265ede26"}),
  42161: Object.freeze({name: "Arbitrum", codeHash: "0xb202e29593b0b6ae356d1c074aab9133f99fbb94b0ddc304b12b4c9619f0a381"}),
});

export function veloraChain(chainId: number): Readonly<VeloraChain> | undefined {
  return Object.prototype.hasOwnProperty.call(VELORA_CHAINS, chainId) ? VELORA_CHAINS[chainId] : undefined;
}

/** The partner Velora's API names when the request names none ("anon"; every live answer, 2026-12-14). */
export const VELORA_ANON_PARTNER = "0x45a6e007c874ffc6321d6fb90eac272dd6864bfa";
/** The anonymous partner's fee in every live answer: 1 bp of the output. */
export const VELORA_DEFAULT_MAX_FEE_BPS = 1;
/** Augustus's own cap on a partner fee (`MAX_FEE_PERCENT`, bps). */
const AUGUSTUS_MAX_FEE_BPS = 200;

export const VELORA_ABI = parseAbi([
  "function swapExactAmountIn(address executor, (address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, address beneficiary) swapData, uint256 partnerAndFee, bytes permit, bytes executorData) payable returns (uint256 receivedAmount, uint256 paraswapShare, uint256 partnerShare)",
]);
export const VELORA_SWAP_SELECTOR = toFunctionSelector(VELORA_ABI[0]);

/** Entry points this module names when it refuses them. */
export const VELORA_REFUSED_SELECTORS: Readonly<Record<string, string>> = Object.freeze({
  "0xd85ca173": "swapExactAmountInOnBalancerV2",
  "0x1a01c532": "swapExactAmountInOnCurveV1",
  "0xe37ed256": "swapExactAmountInOnCurveV2",
  "0xe8bb3b6c": "swapExactAmountInOnUniswapV2",
  "0x876a02f6": "swapExactAmountInOnUniswapV3",
  "0x7f457675": "swapExactAmountOut",
  "0xd6ed22e6": "swapExactAmountOutOnBalancerV2",
  "0xa76f4eb6": "swapExactAmountOutOnUniswapV2",
  "0x5e94e28d": "swapExactAmountOutOnUniswapV3",
  "0xda35bb0d": "swapOnAugustusRFQTryBatchFill",
});

/** Velora's exchange names that fill from a market maker's signed quote; a route naming one is refused (`excludeRFQ` is also sent). */
export const VELORA_RFQ_EXCHANGES: readonly string[] = Object.freeze(["augustusrfq", "bebop", "dexalot", "hashflow", "native", "swaapv2", "paraswappool"]);
export const isVeloraRfqExchange = (name: string): boolean => VELORA_RFQ_EXCHANGES.some((x) => name.toLowerCase().startsWith(x));

const FEE_BPS_MASK = 0x3fffn;
const CAP_SURPLUS = 1n << 92n;
/** Every flag of `partnerAndFee` but the fee and the surplus cap: user surplus, direct transfer, skip blacklist, referral, take surplus. */
const OTHER_FLAGS = (1n << 90n) | (1n << 91n) | (1n << 93n) | (1n << 94n) | (1n << 95n);
const FEE_DATA_MASK = (1n << 96n) - 1n;

export class VeloraTransactionError extends Error {
  constructor(message: string) {
    super(`velora: ${message}`);
    this.name = "VeloraTransactionError";
  }
}
const fail = (message: string, reason: Swap2RefusalReason): VeloraTransactionError => withReason(new VeloraTransactionError(message), reason);
const notes = refusalNotes();

export interface ExpectedVeloraSwap {
  chainId: number;
  /** ERC-20 address, or the zero address for the native coin. */
  tokenIn: string;
  tokenOut: string;
  amountIn: bigint;
  /** The account that sends the transaction (paid when `beneficiary` is zero). */
  sender: string;
  receiver: string;
  /** The least the account must be paid: the minimum after Velora's fee and the 1 wei Augustus keeps. */
  minAmountOut: bigint;
  /** The output the user is shown before fees: Velora's surplus may only take what the swap gives above it. */
  quotedAmountOut: bigint;
  /** The highest partner fee accepted (bps, default {@link VELORA_DEFAULT_MAX_FEE_BPS}). */
  maxFeeBps?: number;
}

export interface EncodedTx {
  to: string;
  value: bigint;
  data: string;
}

export interface DecodedVeloraSwap {
  executor: string;
  srcToken: string;
  destToken: string;
  fromAmount: bigint;
  toAmount: bigint;
  quotedAmount: bigint;
  receiver: string;
  /** "anon-fee": Velora's anonymous partner takes `feeBps` of the output; "capped-surplus": no fee, Velora keeps the output above the quote (≤ 1 %). */
  feeModel: "anon-fee" | "capped-surplus";
  feeBps: number;
  /** The least the account is paid: `toAmount` less the fee on it and the 1 wei Augustus keeps. */
  paidAtLeast: bigint;
  /** The ERC-8021 attribution suffix after the arguments, when there is one. */
  attribution?: string;
}

const isAddr = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
const same = (a: string, b: string): boolean => isAddr(a) && isAddr(b) && a.toLowerCase() === b.toLowerCase();
const routerToken = (t: string): string => (same(t, ZERO) ? VELORA_NATIVE : t);
const named = (a: unknown): string => (isAddr(a) ? a : "something that is not an address");
const MAX_CALLDATA_BYTES = 64 * 1024;

/**
 * What may follow the arguments: nothing, or one ERC-8021 transaction-attribution suffix — printable codes, their
 * length byte, schema 0, and the 16-byte `0x8021…8021` marker (Velora appends `bc_…` on Base). Augustus never reads it.
 */
function readSuffix(tail: string): string | undefined {
  if (tail.length === 0) return undefined;
  const m = /^((?:[0-9a-f]{2}){1,64})([0-9a-f]{2})00(?:8021){8}$/i.exec(tail);
  const codes = m ? m[1]! : "";
  if (!m || codes.length / 2 !== parseInt(m[2]!, 16) || !/^(?:(?:2[0-9a-f]|[3-6][0-9a-f]|7[0-9a-e]))+$/i.test(codes)) {
    throw fail(`the transaction carries ${tail.length / 2} unknown bytes after its arguments`, "policy_refused");
  }
  return String.fromCharCode(...codes.match(/../g)!.map((h) => parseInt(h, 16)));
}

/**
 * Refuses (throws {@link VeloraTransactionError}) unless `tx` is exactly the swap the wallet asked for, as far as its
 * calldata says: Augustus v6.2, `swapExactAmountIn` in its canonical encoding (plus at most an attribution suffix), the
 * request's tokens, amount and receiver, no permit, the right value, one of Velora's two fee forms, and a minimum that
 * still pays the account at least `minAmountOut` after the fee.
 */
export function checkVeloraTransaction(tx: EncodedTx, expected: ExpectedVeloraSwap): DecodedVeloraSwap {
  const chain = veloraChain(expected.chainId);
  if (!chain) throw fail(`chain ${expected.chainId} has no pinned Augustus`, "unsupported_pair");
  if (!same(tx.to, VELORA_AUGUSTUS_V6_2)) throw fail(`the transaction targets ${named(tx.to)}, not Augustus v6.2`, "vault_mismatch");
  if (!isAddr(expected.receiver) || same(expected.receiver, ZERO) || same(expected.receiver, VELORA_AUGUSTUS_V6_2)) throw fail("invalid receiver", "recipient_mismatch");
  if (!isAddr(expected.sender) || same(expected.sender, ZERO)) throw fail("invalid sender", "policy_refused");
  if (same(expected.tokenIn, expected.tokenOut)) throw fail("same token in and out", "unsupported_pair");
  if (expected.amountIn <= 0n || expected.minAmountOut <= 0n) throw fail("invalid quote amounts", "price_check_failed");
  if (typeof tx.data !== "string" || !/^0x(?:[0-9a-fA-F]{2}){4,}$/.test(tx.data)) throw fail("malformed calldata", "policy_refused");
  if (tx.data.length > 2 + 2 * MAX_CALLDATA_BYTES) throw fail("calldata is larger than any routed swap", "policy_refused");
  const selector = tx.data.slice(0, 10).toLowerCase();
  const refused = Object.prototype.hasOwnProperty.call(VELORA_REFUSED_SELECTORS, selector) ? VELORA_REFUSED_SELECTORS[selector] : undefined;
  if (refused) throw fail(`the transaction calls ${refused}, which this module does not accept`, "policy_refused");
  if (selector !== VELORA_SWAP_SELECTOR) throw fail("not an Augustus swapExactAmountIn call", "policy_refused");

  type SwapData = {srcToken: string; destToken: string; fromAmount: bigint; toAmount: bigint; quotedAmount: bigint; metadata: string; beneficiary: string};
  let executor: string, d: SwapData, partnerAndFee: bigint, permit: string, canonical: string;
  try {
    const call = decodeFunctionData({abi: VELORA_ABI, data: tx.data as Hex});
    [executor, d, partnerAndFee, permit] = call.args as unknown as [string, SwapData, bigint, string, string];
    canonical = encodeFunctionData({abi: VELORA_ABI, functionName: "swapExactAmountIn", args: call.args});
  } catch {
    throw fail("the calldata does not decode", "policy_refused");
  }
  if (!tx.data.toLowerCase().startsWith(canonical.toLowerCase())) throw fail("the calldata is not in its canonical encoding", "policy_refused");
  const attribution = readSuffix(tx.data.slice(canonical.length));

  if (!same(d.srcToken, routerToken(expected.tokenIn))) throw fail(`the transaction sells ${named(d.srcToken)}, not ${routerToken(expected.tokenIn)}`, "policy_refused");
  if (!same(d.destToken, routerToken(expected.tokenOut))) throw fail(`the transaction buys ${named(d.destToken)}, not ${routerToken(expected.tokenOut)}`, "policy_refused");
  if (d.fromAmount !== expected.amountIn) throw fail(`the transaction sells ${d.fromAmount}, not ${expected.amountIn}`, "price_check_failed");
  const receiver = same(d.beneficiary, ZERO) ? expected.sender : d.beneficiary;
  if (!same(receiver, expected.receiver)) throw fail(`the transaction pays ${named(receiver)}, not ${expected.receiver}`, "recipient_mismatch");
  if (permit !== "0x") throw fail("the transaction carries a permit", "policy_refused");
  if (same(executor, ZERO) || same(executor, VELORA_AUGUSTUS_V6_2)) throw fail("invalid executor", "policy_refused");
  const nativeIn = same(expected.tokenIn, ZERO);
  if (tx.value !== (nativeIn ? expected.amountIn : 0n)) throw fail(`the transaction sends ${tx.value} of the native coin, not ${nativeIn ? expected.amountIn : 0n}`, "policy_refused");

  // The fee: one of the two forms Velora's API encodes, nothing else.
  const partner = `0x${(partnerAndFee >> 96n).toString(16).padStart(40, "0")}`;
  const feeData = partnerAndFee & FEE_DATA_MASK;
  if ((feeData & OTHER_FLAGS) !== 0n) throw fail("the transaction takes the surplus, a referral share or skips the fee rules", "policy_refused");
  if ((feeData & ~(OTHER_FLAGS | CAP_SURPLUS | FEE_BPS_MASK)) !== 0n) throw fail("the fee field carries unknown bits", "policy_refused");
  // At most 0x3fff: exact as a Number.
  let feeBps = Number((feeData & FEE_BPS_MASK).toString());
  if (feeBps > AUGUSTUS_MAX_FEE_BPS) feeBps = AUGUSTUS_MAX_FEE_BPS;
  let feeModel: DecodedVeloraSwap["feeModel"];
  if (same(partner, VELORA_ANON_PARTNER)) {
    if (feeBps === 0) throw fail("Velora's anonymous partner with no fee: an unknown fee form", "policy_refused");
    if (feeBps > (expected.maxFeeBps ?? VELORA_DEFAULT_MAX_FEE_BPS)) throw fail(`the transaction charges a ${feeBps} bp fee, above ${expected.maxFeeBps ?? VELORA_DEFAULT_MAX_FEE_BPS} bp`, "policy_refused");
    feeModel = "anon-fee";
  } else if (same(partner, ZERO)) {
    // No partner: Augustus sends every unit above `quotedAmount` to Velora; the cap holds it to 1 % of the quote.
    if (feeBps !== 0 || (feeData & CAP_SURPLUS) === 0n) throw fail("the transaction gives Velora the surplus without its cap", "policy_refused");
    feeModel = "capped-surplus";
  } else {
    throw fail(`the transaction pays a partner fee to ${partner}`, "policy_refused");
  }
  // Augustus checks `toAmount` before the fee and keeps 1 wei: what the account is paid at least.
  const paidAtLeast = d.toAmount - (d.toAmount * BigInt(feeModel === "anon-fee" ? feeBps : 0)) / 10_000n - 1n;
  if (d.toAmount <= 0n || paidAtLeast < expected.minAmountOut) throw fail(`the minimum ${d.toAmount} pays ${paidAtLeast} after the fee, under ${expected.minAmountOut}`, "price_check_failed");
  if (d.quotedAmount < expected.quotedAmountOut) throw fail("the transaction's quote is under the quote shown: the surplus would take part of it", "price_check_failed");
  return {
    executor: getAddress(executor), srcToken: getAddress(d.srcToken), destToken: getAddress(d.destToken), fromAmount: d.fromAmount, toAmount: d.toAmount, quotedAmount: d.quotedAmount,
    receiver: getAddress(receiver), feeModel, feeBps: feeModel === "anon-fee" ? feeBps : 0, paidAtLeast, ...(attribution !== undefined ? {attribution} : {}),
  };
}

/** What the account is paid for `amount` of output under the fee: less `feeBps` and the 1 wei Augustus keeps. */
export function veloraNetOut(amount: bigint, feeBps: number): bigint {
  const net = amount - (amount * BigInt(feeBps)) / 10_000n - 1n;
  return net > 0n ? net : 0n;
}

export const VELORA_DEFAULT_SLIPPAGE_BPS = 50;
export const VELORA_MAX_SLIPPAGE_BPS = 2_000;

const chainIdOf = (caip2: string): number => (/^eip155:[0-9]+$/.test(caip2) ? Number(caip2.slice(7)) : NaN);

/**
 * The app's own check of a Velora quote (behind `remoteProvider`, or on any quote): one chain, the exact input, a minimum
 * at or under the expected output and at or above the slippage floor and the caller's floor; an execution quote's
 * transaction must pass {@link checkVeloraTransaction}, paying the quote's own minimum. The reason it fails, or null.
 */
export function veloraVerifyQuote(params: QuoteParams, quote: Quote, opts: {defaultSlippageBps?: number; maxFeeBps?: number} = {}): string | null {
  if (params.sourceChain !== params.destChain) return notes.note("same-chain swaps only", "unsupported_pair");
  try {
    const chainId = chainIdOf(params.sourceChain);
    if (!veloraChain(chainId)) return notes.note(`no pinned Augustus on ${params.sourceChain}`, "unsupported_pair");
    const src = sourceAssetOf(params);
    if (!src) return notes.note(`unknown source token ${params.sourceToken}`, "unsupported_pair");
    if (quote.sourceAmount !== params.amountIn) return notes.note("the quote prices another amount", "price_check_failed");
    const min = BigInt(quote.minDestAmount), out = BigInt(quote.destAmount);
    if (min <= 0n || min > out) return notes.note("invalid quote amounts", "price_check_failed");
    if (params.minAmountOut !== undefined && min < BigInt(params.minAmountOut)) return notes.note("the quote's minimum is under the floor", "price_check_failed");
    const bps = params.slippageBps ?? opts.defaultSlippageBps ?? VELORA_DEFAULT_SLIPPAGE_BPS;
    if (!Number.isInteger(bps) || bps <= 0 || bps >= VELORA_MAX_SLIPPAGE_BPS) return notes.note("invalid slippage", "price_check_failed");
    if (min < slippageFloor(out, bps)) return notes.note("the quote's minimum allows more slippage than requested", "price_check_failed");
    const tx = quote.txRequest;
    if (!tx) return params.dry === false ? notes.note("the quote carries no Augustus transaction", "policy_refused") : null;
    if (!tx.to || !tx.data) return notes.note("the quote carries no Augustus transaction", "policy_refused");
    if (tx.approvalAddress !== undefined && !same(tx.approvalAddress, VELORA_AUGUSTUS_V6_2)) return notes.note("the quote asks to approve another spender", "vault_mismatch");
    if (params.dry === false && !isAddr(params.sender)) return notes.note("the signing account is not known", "policy_refused");
    const sender = params.sender;
    const quotedGross = quote.providerData?.quotedAmount;
    if (typeof quotedGross !== "string" || !/^\d{1,78}$/.test(quotedGross)) return notes.note("the quote does not state Velora's own quote", "policy_refused");
    const d = checkVeloraTransaction({to: tx.to, data: tx.data, value: BigInt(tx.value ?? "0")}, {
      chainId,
      tokenIn: src.contract ? getAddress(src.contract) : ZERO,
      tokenOut: /^0x0+$/.test(params.destToken) || same(params.destToken, VELORA_NATIVE) ? ZERO : getAddress(params.destToken),
      amountIn: BigInt(params.amountIn),
      sender: isAddr(sender) ? sender : params.destAddress,
      receiver: getAddress(params.destAddress),
      minAmountOut: min,
      quotedAmountOut: BigInt(quotedGross),
      ...(opts.maxFeeBps !== undefined ? {maxFeeBps: opts.maxFeeBps} : {}),
    });
    // What is shown is what the account is paid at the quote: never above Velora's quote net of the fee.
    if (out > veloraNetOut(d.quotedAmount, d.feeBps)) return notes.note("the quote shows more than the transaction pays", "price_check_failed");
    return null;
  } catch (e) {
    const text = e instanceof Error ? e.message.replace(/^velora: /, "") : String(e);
    const info = refusalOf(e);
    return info ? notes.note(text, info) : text;
  }
}

const augustusFor = (chain: string): readonly string[] => (veloraChain(chainIdOf(chain)) ? [VELORA_AUGUSTUS_V6_2] : []);

/**
 * The provider's `exactAllowanceOnly`: true on every chain. Augustus v6.2 is a diamond whose owner can add facets: no
 * allowance may outlive the swap.
 */
export function veloraExactAllowanceOnly(_chain: string): boolean {
  return true;
}

/**
 * The app's side of `remoteProvider({name: "velora", baseUrl, ...veloraPins})`: Augustus as the only call target and
 * spender, and {@link veloraVerifyQuote}. Velora's API needs no key, so the provider can also run in the app.
 */
export const veloraPins: RemotePins = Object.freeze({
  ownGasEstimate: true,
  callTargets: augustusFor,
  spenders: augustusFor,
  exactAllowanceOnly: veloraExactAllowanceOnly,
  verifyQuote: (params: QuoteParams, quote: Quote) => veloraVerifyQuote(params, quote),
  reasonOf: (refusal: string) => notes.reasonOf(refusal),
});

/** {@link veloraPins} for a backend whose `defaultSlippageBps` or `maxFeeBps` differs from the defaults. */
export function veloraRemotePins(opts: {defaultSlippageBps?: number; maxFeeBps?: number} = {}): RemotePins {
  return Object.freeze({...veloraPins, verifyQuote: (params: QuoteParams, quote: Quote) => veloraVerifyQuote(params, quote, opts)});
}
