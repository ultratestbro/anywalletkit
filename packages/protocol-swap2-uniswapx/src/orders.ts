/**
 * UniswapX orders as the reactors read them: the three types this module signs (Dutch V2, Dutch V3, Priority), their
 * ABI encoding (the API's `encodedOrder`), the Permit2 witness each is signed as, and the check that holds an order to
 * a swap request before it is shown. Types and encodings follow UniswapX's `*OrderLib.sol` and `@uniswap/uniswapx-sdk`
 * (vectors in the tests).
 *
 * What the swapper's signature does NOT cover: the cosigner's data. The reactors bound it: a cosigner may lower the
 * input (never above the signed start) and raise the outputs (never under the signed start). A V3 gas adjustment may
 * raise the input up to `maxAmount` and lower an output down to its `minAmount`; a V2 output decays to its `endAmount`;
 * a Priority output only grows. So the check pins the input's every bound to the swap's exact input and the output's
 * floor (V2 `endAmount`, V3 `minAmount`, Priority `amount`) to at least the swap's minimum.
 */
import {decodeAbiParameters, encodeAbiParameters, hashTypedData, type Hex} from "viem";
import {PERMIT2_ADDRESS} from "@anywalletkit/protocol-swap2-core";
import {refusal} from "@anywalletkit/protocol-swap2-core/errors";

export type UniswapXOrderType = "Dutch_V2" | "Dutch_V3" | "Priority";

export interface UniswapXOrderInfo {
  reactor: string;
  swapper: string;
  nonce: bigint;
  deadline: bigint;
  additionalValidationContract: string;
  additionalValidationData: Hex;
}
export interface V2DutchOrder {
  type: "Dutch_V2";
  info: UniswapXOrderInfo;
  cosigner: string;
  input: {token: string; startAmount: bigint; endAmount: bigint};
  outputs: {token: string; startAmount: bigint; endAmount: bigint; recipient: string}[];
  cosignerData: {decayStartTime: bigint; decayEndTime: bigint; exclusiveFiller: string; exclusivityOverrideBps: bigint; inputAmount: bigint; outputAmounts: bigint[]};
  cosignature: Hex;
}
export interface NonlinearDutchDecay {
  /** Packed: block i in bits 16·i … 16·i+15 (the SDK's `encodeRelativeBlocks`). */
  relativeBlocks: bigint;
  relativeAmounts: bigint[];
}
export interface V3DutchOrder {
  type: "Dutch_V3";
  info: UniswapXOrderInfo;
  cosigner: string;
  startingBaseFee: bigint;
  input: {token: string; startAmount: bigint; curve: NonlinearDutchDecay; maxAmount: bigint; adjustmentPerGweiBaseFee: bigint};
  outputs: {token: string; startAmount: bigint; curve: NonlinearDutchDecay; recipient: string; minAmount: bigint; adjustmentPerGweiBaseFee: bigint}[];
  cosignerData: {decayStartBlock: bigint; exclusiveFiller: string; exclusivityOverrideBps: bigint; inputAmount: bigint; outputAmounts: bigint[]};
  cosignature: Hex;
}
export interface PriorityOrder {
  type: "Priority";
  info: UniswapXOrderInfo;
  cosigner: string;
  auctionStartBlock: bigint;
  baselinePriorityFeeWei: bigint;
  input: {token: string; amount: bigint; mpsPerPriorityFeeWei: bigint};
  outputs: {token: string; amount: bigint; mpsPerPriorityFeeWei: bigint; recipient: string}[];
  cosignerData: {auctionTargetBlock: bigint};
  cosignature: Hex;
}
export type UniswapXOrder = V2DutchOrder | V3DutchOrder | PriorityOrder;

const ORDER_INFO_ABI = {type: "tuple", components: [
  {name: "reactor", type: "address"}, {name: "swapper", type: "address"}, {name: "nonce", type: "uint256"}, {name: "deadline", type: "uint256"},
  {name: "additionalValidationContract", type: "address"}, {name: "additionalValidationData", type: "bytes"},
]} as const;
const CURVE_ABI = {type: "tuple", components: [{name: "relativeBlocks", type: "uint256"}, {name: "relativeAmounts", type: "int256[]"}]} as const;

const V2_ABI = [{type: "tuple", components: [
  {name: "info", ...ORDER_INFO_ABI},
  {name: "cosigner", type: "address"},
  {name: "input", type: "tuple", components: [{name: "token", type: "address"}, {name: "startAmount", type: "uint256"}, {name: "endAmount", type: "uint256"}]},
  {name: "outputs", type: "tuple[]", components: [{name: "token", type: "address"}, {name: "startAmount", type: "uint256"}, {name: "endAmount", type: "uint256"}, {name: "recipient", type: "address"}]},
  {name: "cosignerData", type: "tuple", components: [
    {name: "decayStartTime", type: "uint256"}, {name: "decayEndTime", type: "uint256"}, {name: "exclusiveFiller", type: "address"},
    {name: "exclusivityOverrideBps", type: "uint256"}, {name: "inputAmount", type: "uint256"}, {name: "outputAmounts", type: "uint256[]"},
  ]},
  {name: "cosignature", type: "bytes"},
]}] as const;
const V3_ABI = [{type: "tuple", components: [
  {name: "info", ...ORDER_INFO_ABI},
  {name: "cosigner", type: "address"},
  {name: "startingBaseFee", type: "uint256"},
  {name: "input", type: "tuple", components: [{name: "token", type: "address"}, {name: "startAmount", type: "uint256"}, {name: "curve", ...CURVE_ABI}, {name: "maxAmount", type: "uint256"}, {name: "adjustmentPerGweiBaseFee", type: "uint256"}]},
  {name: "outputs", type: "tuple[]", components: [
    {name: "token", type: "address"}, {name: "startAmount", type: "uint256"}, {name: "curve", ...CURVE_ABI}, {name: "recipient", type: "address"},
    {name: "minAmount", type: "uint256"}, {name: "adjustmentPerGweiBaseFee", type: "uint256"},
  ]},
  {name: "cosignerData", type: "tuple", components: [
    {name: "decayStartBlock", type: "uint256"}, {name: "exclusiveFiller", type: "address"}, {name: "exclusivityOverrideBps", type: "uint256"},
    {name: "inputAmount", type: "uint256"}, {name: "outputAmounts", type: "uint256[]"},
  ]},
  {name: "cosignature", type: "bytes"},
]}] as const;
const PRIORITY_ABI = [{type: "tuple", components: [
  {name: "info", ...ORDER_INFO_ABI},
  {name: "cosigner", type: "address"},
  {name: "auctionStartBlock", type: "uint256"},
  {name: "baselinePriorityFeeWei", type: "uint256"},
  {name: "input", type: "tuple", components: [{name: "token", type: "address"}, {name: "amount", type: "uint256"}, {name: "mpsPerPriorityFeeWei", type: "uint256"}]},
  {name: "outputs", type: "tuple[]", components: [{name: "token", type: "address"}, {name: "amount", type: "uint256"}, {name: "mpsPerPriorityFeeWei", type: "uint256"}, {name: "recipient", type: "address"}]},
  {name: "cosignerData", type: "tuple", components: [{name: "auctionTargetBlock", type: "uint256"}]},
  {name: "cosignature", type: "bytes"},
]}] as const;

/** Decode the API's `encodedOrder` as the given type. Throws on anything that is not exactly that encoding. */
export function decodeUniswapXOrder(type: UniswapXOrderType, encoded: string): UniswapXOrder {
  if (typeof encoded !== "string" || !/^0x(?:[0-9a-fA-F]{2})+$/.test(encoded) || encoded.length > 40_000) throw refusal("policy_refused", "uniswapx: the encoded order is not hex bytes");
  let order: UniswapXOrder;
  try {
    if (type === "Dutch_V2") order = {type, ...(decodeAbiParameters(V2_ABI, encoded as Hex)[0] as Omit<V2DutchOrder, "type">)};
    else if (type === "Dutch_V3") order = {type, ...(decodeAbiParameters(V3_ABI, encoded as Hex)[0] as Omit<V3DutchOrder, "type">)};
    else order = {type, ...(decodeAbiParameters(PRIORITY_ABI, encoded as Hex)[0] as Omit<PriorityOrder, "type">)};
  } catch {
    throw refusal("policy_refused", `uniswapx: the encoded order is not a ${type} order`);
  }
  // Canonical only: the same bytes come back out, so nothing rides past what was decoded.
  if (encodeUniswapXOrder(order).toLowerCase() !== encoded.toLowerCase()) throw refusal("policy_refused", `uniswapx: the encoded order is not a canonical ${type} encoding`);
  return order;
}

export function encodeUniswapXOrder(order: UniswapXOrder): Hex {
  const {type: _type, ...o} = order;
  if (order.type === "Dutch_V2") return encodeAbiParameters(V2_ABI, [o as never]);
  if (order.type === "Dutch_V3") return encodeAbiParameters(V3_ABI, [o as never]);
  return encodeAbiParameters(PRIORITY_ABI, [o as never]);
}

const ORDER_INFO_TYPE = [
  {name: "reactor", type: "address"}, {name: "swapper", type: "address"}, {name: "nonce", type: "uint256"}, {name: "deadline", type: "uint256"},
  {name: "additionalValidationContract", type: "address"}, {name: "additionalValidationData", type: "bytes"},
];
const DECAY_TYPE = [{name: "relativeBlocks", type: "uint256"}, {name: "relativeAmounts", type: "int256[]"}];
/** The witness struct types per order type (V2DutchOrderLib, V3DutchOrderLib, PriorityOrderLib). */
export const UNISWAPX_WITNESS_TYPES = {
  Dutch_V2: {name: "V2DutchOrder", types: {
    V2DutchOrder: [
      {name: "info", type: "OrderInfo"}, {name: "cosigner", type: "address"}, {name: "baseInputToken", type: "address"},
      {name: "baseInputStartAmount", type: "uint256"}, {name: "baseInputEndAmount", type: "uint256"}, {name: "baseOutputs", type: "DutchOutput[]"},
    ],
    OrderInfo: ORDER_INFO_TYPE,
    DutchOutput: [{name: "token", type: "address"}, {name: "startAmount", type: "uint256"}, {name: "endAmount", type: "uint256"}, {name: "recipient", type: "address"}],
  }},
  Dutch_V3: {name: "V3DutchOrder", types: {
    V3DutchOrder: [
      {name: "info", type: "OrderInfo"}, {name: "cosigner", type: "address"}, {name: "startingBaseFee", type: "uint256"},
      {name: "baseInput", type: "V3DutchInput"}, {name: "baseOutputs", type: "V3DutchOutput[]"},
    ],
    OrderInfo: ORDER_INFO_TYPE,
    V3DutchInput: [
      {name: "token", type: "address"}, {name: "startAmount", type: "uint256"}, {name: "curve", type: "NonlinearDutchDecay"},
      {name: "maxAmount", type: "uint256"}, {name: "adjustmentPerGweiBaseFee", type: "uint256"},
    ],
    V3DutchOutput: [
      {name: "token", type: "address"}, {name: "startAmount", type: "uint256"}, {name: "curve", type: "NonlinearDutchDecay"},
      {name: "recipient", type: "address"}, {name: "minAmount", type: "uint256"}, {name: "adjustmentPerGweiBaseFee", type: "uint256"},
    ],
    NonlinearDutchDecay: DECAY_TYPE,
  }},
  Priority: {name: "PriorityOrder", types: {
    PriorityOrder: [
      {name: "info", type: "OrderInfo"}, {name: "cosigner", type: "address"}, {name: "auctionStartBlock", type: "uint256"},
      {name: "baselinePriorityFeeWei", type: "uint256"}, {name: "input", type: "PriorityInput"}, {name: "outputs", type: "PriorityOutput[]"},
    ],
    OrderInfo: ORDER_INFO_TYPE,
    PriorityInput: [{name: "token", type: "address"}, {name: "amount", type: "uint256"}, {name: "mpsPerPriorityFeeWei", type: "uint256"}],
    PriorityOutput: [{name: "token", type: "address"}, {name: "amount", type: "uint256"}, {name: "mpsPerPriorityFeeWei", type: "uint256"}, {name: "recipient", type: "address"}],
  }},
} as const;

const s = (v: bigint) => v.toString();
const infoMessage = (i: UniswapXOrderInfo) => ({
  reactor: i.reactor, swapper: i.swapper, nonce: s(i.nonce), deadline: s(i.deadline),
  additionalValidationContract: i.additionalValidationContract, additionalValidationData: i.additionalValidationData,
});
const curveMessage = (c: NonlinearDutchDecay) => ({relativeBlocks: s(c.relativeBlocks), relativeAmounts: c.relativeAmounts.map(s)});

function witnessOf(order: UniswapXOrder): Record<string, unknown> {
  if (order.type === "Dutch_V2") {
    return {
      info: infoMessage(order.info), cosigner: order.cosigner, baseInputToken: order.input.token,
      baseInputStartAmount: s(order.input.startAmount), baseInputEndAmount: s(order.input.endAmount),
      baseOutputs: order.outputs.map((o) => ({token: o.token, startAmount: s(o.startAmount), endAmount: s(o.endAmount), recipient: o.recipient})),
    };
  }
  if (order.type === "Dutch_V3") {
    const i = order.input;
    return {
      info: infoMessage(order.info), cosigner: order.cosigner, startingBaseFee: s(order.startingBaseFee),
      baseInput: {token: i.token, startAmount: s(i.startAmount), curve: curveMessage(i.curve), maxAmount: s(i.maxAmount), adjustmentPerGweiBaseFee: s(i.adjustmentPerGweiBaseFee)},
      baseOutputs: order.outputs.map((o) => ({
        token: o.token, startAmount: s(o.startAmount), curve: curveMessage(o.curve), recipient: o.recipient, minAmount: s(o.minAmount), adjustmentPerGweiBaseFee: s(o.adjustmentPerGweiBaseFee),
      })),
    };
  }
  return {
    info: infoMessage(order.info), cosigner: order.cosigner, auctionStartBlock: s(order.auctionStartBlock), baselinePriorityFeeWei: s(order.baselinePriorityFeeWei),
    input: {token: order.input.token, amount: s(order.input.amount), mpsPerPriorityFeeWei: s(order.input.mpsPerPriorityFeeWei)},
    outputs: order.outputs.map((o) => ({token: o.token, amount: s(o.amount), mpsPerPriorityFeeWei: s(o.mpsPerPriorityFeeWei), recipient: o.recipient})),
  };
}

/** The most Permit2 lets the reactor pull for this order (each reactor's `toPermit`). */
export function uniswapXPermittedAmount(order: UniswapXOrder): bigint {
  if (order.type === "Dutch_V2") return order.input.startAmount > order.input.endAmount ? order.input.startAmount : order.input.endAmount;
  if (order.type === "Dutch_V3") return order.input.maxAmount;
  return order.input.amount;
}

/** The order as the swapper signs it: Permit2's `PermitWitnessTransferFrom` with the order as its witness (JSON-safe). */
export function uniswapXTypedData(order: UniswapXOrder, chainId: number) {
  const w = UNISWAPX_WITNESS_TYPES[order.type];
  return {
    domain: {name: "Permit2", chainId, verifyingContract: PERMIT2_ADDRESS},
    types: {
      PermitWitnessTransferFrom: [
        {name: "permitted", type: "TokenPermissions"}, {name: "spender", type: "address"}, {name: "nonce", type: "uint256"},
        {name: "deadline", type: "uint256"}, {name: "witness", type: w.name},
      ],
      TokenPermissions: [{name: "token", type: "address"}, {name: "amount", type: "uint256"}],
      ...w.types,
    },
    primaryType: "PermitWitnessTransferFrom" as const,
    message: {
      permitted: {token: order.input.token, amount: s(uniswapXPermittedAmount(order))},
      spender: order.info.reactor,
      nonce: s(order.info.nonce),
      deadline: s(order.info.deadline),
      witness: witnessOf(order),
    },
  };
}

/** The digest the swapper signs (what Permit2 recovers against). */
export function uniswapXSigningHash(order: UniswapXOrder, chainId: number): Hex {
  return hashTypedData(uniswapXTypedData(order, chainId) as never);
}

export interface UniswapXOrderExpectation {
  chainId: number;
  /** The reactor pinned for this chain and order type. */
  reactor: string;
  swapper: string;
  tokenIn: string;
  amountIn: bigint;
  /** ERC-20 bought, or the zero address for the native coin. */
  tokenOut: string;
  recipient: string;
  /** The least the recipient may be paid. */
  minAmountOut: bigint;
  /** Unix seconds. */
  now: number;
  /** The furthest deadline accepted, seconds from `now`. */
  maxLifetime: number;
}

const ZERO = "0x0000000000000000000000000000000000000000";
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Hold a decoded order to the swap; throws a refusal naming the first field that does not match. Returns the floor the
 * recipient is paid at worst.
 */
export function checkUniswapXOrder(order: UniswapXOrder, e: UniswapXOrderExpectation): {floor: bigint} {
  const fail = (why: string, reason: "policy_refused" | "price_check_failed" | "vault_mismatch" | "recipient_mismatch" = "policy_refused") => refusal(reason, `uniswapx: ${why}`);
  const i = order.info;
  if (!same(i.reactor, e.reactor)) throw fail(`the order names reactor ${i.reactor}, not the pinned ${order.type} reactor`, "vault_mismatch");
  if (!same(i.swapper, e.swapper)) throw fail("the swapper is not the signing account");
  if (!same(i.additionalValidationContract, ZERO) || i.additionalValidationData !== "0x") throw fail("the order calls an additional validation contract");
  if (i.deadline <= BigInt(e.now)) throw fail("the order's deadline has passed");
  if (i.deadline > BigInt(e.now + e.maxLifetime)) throw fail(`the order stays valid more than ${e.maxLifetime} s`);
  if (!same(order.input.token, e.tokenIn)) throw fail("the order sells another token", "price_check_failed");
  if (order.outputs.length !== 1) throw fail(`the order has ${order.outputs.length} outputs (a fee or a second payee); only the recipient's is accepted`);
  const out = order.outputs[0]!;
  if (!same(out.token, e.tokenOut)) throw fail("the order buys another token", "price_check_failed");
  if (!same(out.recipient, e.recipient)) throw fail("the order pays another recipient", "recipient_mismatch");

  let floor: bigint;
  if (order.type === "Dutch_V2") {
    if (order.input.startAmount !== e.amountIn || order.input.endAmount !== e.amountIn) throw fail("the order's input is not exactly the swap's (an input that decays)", "price_check_failed");
    const o = order.outputs[0]!;
    if (o.startAmount < o.endAmount) throw fail("the output grows over the auction (the reactor rejects it)");
    floor = o.endAmount;
  } else if (order.type === "Dutch_V3") {
    const inp = order.input;
    if (inp.startAmount !== e.amountIn || inp.maxAmount !== e.amountIn) throw fail("the order's input is not exactly the swap's (a gas adjustment or a decay may raise it)", "price_check_failed");
    if (inp.curve.relativeAmounts.some((a) => a !== 0n)) throw fail("the order's input decays");
    const o = order.outputs[0]!;
    if (o.curve.relativeAmounts.length > 16) throw fail("the output curve is longer than the reactor allows");
    if (o.startAmount < o.minAmount) throw fail("the output starts under its own minimum");
    floor = o.minAmount;
  } else {
    if (order.input.amount !== e.amountIn) throw fail("the order's input is not exactly the swap's", "price_check_failed");
    floor = order.outputs[0]!.amount;
  }
  if (uniswapXPermittedAmount(order) !== e.amountIn) throw fail("the permit lets the reactor pull more than the swap's input", "price_check_failed");
  if (floor < e.minAmountOut) throw fail(`the order pays at worst ${floor}, under the minimum ${e.minAmountOut}`, "price_check_failed");
  if (floor <= 0n) throw fail("the order pays nothing", "price_check_failed");
  return {floor};
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const UINT = /^(?:0|[1-9][0-9]{0,77})$/;
const INT = /^-?(?:0|[1-9][0-9]{0,76})$/;

/**
 * Read an order back from the witness of its typed data (a backend's build, checked on the device). The cosigner's
 * data is not in the witness: it comes back empty. Throws unless the typed data is exactly
 * {@link uniswapXTypedData} of the order it describes.
 */
export function uniswapXOrderFromTypedData(json: string, chainId: number): UniswapXOrder {
  const fail = (why: string) => refusal("policy_refused", `uniswapx: ${why}`);
  let td: {types?: Record<string, unknown>; message?: {witness?: unknown}};
  try { td = JSON.parse(json) as typeof td; } catch { throw fail("the typed data is not JSON"); }
  const witnessName = (td.types?.PermitWitnessTransferFrom as {name: string; type: string}[] | undefined)?.[4]?.type;
  const type = (Object.keys(UNISWAPX_WITNESS_TYPES) as UniswapXOrderType[]).find((t) => UNISWAPX_WITNESS_TYPES[t].name === witnessName);
  if (!type) throw fail("the typed data is not a UniswapX order this module signs");
  const w = td.message?.witness as Record<string, unknown> | undefined;
  if (!w || typeof w !== "object") throw fail("the typed data carries no order");
  const addr = (v: unknown): string => { if (typeof v !== "string" || !ADDRESS.test(v)) throw fail("the order has a malformed address"); return v; };
  const uint = (v: unknown): bigint => { if (typeof v !== "string" || !UINT.test(v)) throw fail("the order has a malformed amount"); return BigInt(v); };
  const int = (v: unknown): bigint => { if (typeof v !== "string" || !INT.test(v)) throw fail("the order has a malformed curve"); return BigInt(v); };
  const obj = (v: unknown) => { if (!v || typeof v !== "object" || Array.isArray(v)) throw fail("the order is malformed"); return v as Record<string, unknown>; };
  const list = (v: unknown) => { if (!Array.isArray(v) || v.length > 16) throw fail("the order has a malformed list"); return v as unknown[]; };
  const curve = (v: unknown): NonlinearDutchDecay => { const c = obj(v); return {relativeBlocks: uint(c.relativeBlocks), relativeAmounts: list(c.relativeAmounts).map(int)}; };
  const i = obj(w.info);
  if (typeof i.additionalValidationData !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(i.additionalValidationData)) throw fail("the order has malformed validation data");
  const info: UniswapXOrderInfo = {
    reactor: addr(i.reactor), swapper: addr(i.swapper), nonce: uint(i.nonce), deadline: uint(i.deadline),
    additionalValidationContract: addr(i.additionalValidationContract), additionalValidationData: i.additionalValidationData as Hex,
  };
  let order: UniswapXOrder;
  if (type === "Dutch_V2") {
    order = {
      type, info, cosigner: addr(w.cosigner),
      input: {token: addr(w.baseInputToken), startAmount: uint(w.baseInputStartAmount), endAmount: uint(w.baseInputEndAmount)},
      outputs: list(w.baseOutputs).map(obj).map((o) => ({token: addr(o.token), startAmount: uint(o.startAmount), endAmount: uint(o.endAmount), recipient: addr(o.recipient)})),
      cosignerData: {decayStartTime: 0n, decayEndTime: 0n, exclusiveFiller: ZERO, exclusivityOverrideBps: 0n, inputAmount: 0n, outputAmounts: []},
      cosignature: "0x",
    };
  } else if (type === "Dutch_V3") {
    const inp = obj(w.baseInput);
    order = {
      type, info, cosigner: addr(w.cosigner), startingBaseFee: uint(w.startingBaseFee),
      input: {token: addr(inp.token), startAmount: uint(inp.startAmount), curve: curve(inp.curve), maxAmount: uint(inp.maxAmount), adjustmentPerGweiBaseFee: uint(inp.adjustmentPerGweiBaseFee)},
      outputs: list(w.baseOutputs).map(obj).map((o) => ({
        token: addr(o.token), startAmount: uint(o.startAmount), curve: curve(o.curve), recipient: addr(o.recipient), minAmount: uint(o.minAmount), adjustmentPerGweiBaseFee: uint(o.adjustmentPerGweiBaseFee),
      })),
      cosignerData: {decayStartBlock: 0n, exclusiveFiller: ZERO, exclusivityOverrideBps: 0n, inputAmount: 0n, outputAmounts: []},
      cosignature: "0x",
    };
  } else {
    const inp = obj(w.input);
    order = {
      type, info, cosigner: addr(w.cosigner), auctionStartBlock: uint(w.auctionStartBlock), baselinePriorityFeeWei: uint(w.baselinePriorityFeeWei),
      input: {token: addr(inp.token), amount: uint(inp.amount), mpsPerPriorityFeeWei: uint(inp.mpsPerPriorityFeeWei)},
      outputs: list(w.outputs).map(obj).map((o) => ({token: addr(o.token), amount: uint(o.amount), mpsPerPriorityFeeWei: uint(o.mpsPerPriorityFeeWei), recipient: addr(o.recipient)})),
      cosignerData: {auctionTargetBlock: 0n},
      cosignature: "0x",
    };
  }
  // Nothing beyond the order: the whole payload must be the one this module would build for it.
  const want = uniswapXTypedData(order, chainId);
  const {EIP712Domain: _d, ...types} = (td.types ?? {}) as Record<string, unknown>;
  const norm = (v: unknown) => JSON.stringify(v, (_k, x: unknown) => (typeof x === "string" && ADDRESS.test(x) ? x.toLowerCase() : x));
  const got = JSON.parse(json) as {domain?: {name?: unknown; chainId?: unknown; verifyingContract?: unknown}; primaryType?: unknown; message?: unknown};
  const d = got.domain ?? {};
  if (d.name !== "Permit2" || Number(d.chainId) !== chainId || typeof d.verifyingContract !== "string" || !same(d.verifyingContract, PERMIT2_ADDRESS)) throw fail("the typed data is not in this chain's Permit2 domain");
  if (got.primaryType !== want.primaryType || norm(types) !== norm(want.types) || norm(got.message) !== norm(want.message)) throw fail("the typed data is not exactly the order it describes");
  return order;
}
