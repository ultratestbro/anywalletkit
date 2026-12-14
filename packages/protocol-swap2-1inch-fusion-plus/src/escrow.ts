/**
 * The escrows of a filled Fusion+ order, proven on chain before the maker's secret leaves: the source escrow from the
 * pinned factory's own `SrcEscrowCreated` event, the destination escrow from the destination factory's
 * `DstEscrowCreated` event, its address derived here from the immutables the events carry (CREATE2 over the immutables'
 * hash, as `BaseEscrowFactory` deploys it and the SDK's `EscrowFactory.getDstEscrowAddress` computes it), and the funds
 * it holds. The resolver deploys the destination escrow through its own contract, so nothing here reads its calldata:
 * only what the factories emit and the chain's state.
 */
import {decodeAbiParameters, encodeAbiParameters, encodeFunctionData, getAddress, getContractAddress, keccak256, stringToHex, type Hex} from "viem";
import {stagesOf, unpackTimelocks} from "./order.js";

const UINT160 = (1n << 160n) - 1n;
const ZERO = "0x0000000000000000000000000000000000000000";

/** The factory's events (the escrow `Address` type is a uint256 on the wire). */
export const SRC_ESCROW_CREATED_TOPIC = keccak256(stringToHex("SrcEscrowCreated((bytes32,bytes32,uint256,uint256,uint256,uint256,uint256,uint256,bytes),(uint256,uint256,uint256,uint256,uint256,bytes))"));
export const DST_ESCROW_CREATED_TOPIC = keccak256(stringToHex("DstEscrowCreated(address,bytes32,uint256)"));

/** An escrow's immutables, every address-typed field as the uint256 word the contracts hash. */
export interface EscrowImmutables {
  orderHash: Hex;
  hashlock: Hex;
  maker: bigint;
  taker: bigint;
  token: bigint;
  amount: bigint;
  safetyDeposit: bigint;
  timelocks: bigint;
  parameters: Hex;
}

/** `ImmutablesLib.hash`: the eight static words and the keccak of `parameters`. */
export function escrowImmutablesHash(i: EscrowImmutables): Hex {
  return keccak256(encodeAbiParameters(
    [{type: "bytes32"}, {type: "bytes32"}, {type: "uint256"}, {type: "uint256"}, {type: "uint256"}, {type: "uint256"}, {type: "uint256"}, {type: "uint256"}, {type: "bytes32"}],
    [i.orderHash, i.hashlock, i.maker, i.taker, i.token, i.amount, i.safetyDeposit, i.timelocks, keccak256(i.parameters)],
  ));
}

/** The minimal proxy the factory clones to an implementation (`ProxyHashLib`): its init code's hash. */
export function escrowProxyBytecodeHash(implementation: string): Hex {
  return keccak256(`0x3d602d80600a3d3981f3363d3d373d3d3d363d73${implementation.slice(2).toLowerCase()}5af43d82803e903d91602b57fd5bf3`);
}

/** Where `factory` deploys the escrow with these immutables. */
export function escrowAddress(factory: string, implementation: string, immutables: EscrowImmutables): string {
  return getContractAddress({opcode: "CREATE2", from: getAddress(factory), salt: escrowImmutablesHash(immutables), bytecodeHash: escrowProxyBytecodeHash(implementation)});
}

export interface DstComplement {
  maker: bigint;
  amount: bigint;
  token: bigint;
  safetyDeposit: bigint;
  chainId: bigint;
  parameters: Hex;
}

export function decodeSrcEscrowCreated(data: Hex): {src: EscrowImmutables; dst: DstComplement} {
  const [s, c] = decodeAbiParameters([
    {type: "tuple", components: [{type: "bytes32"}, {type: "bytes32"}, {type: "uint256"}, {type: "uint256"}, {type: "uint256"}, {type: "uint256"}, {type: "uint256"}, {type: "uint256"}, {type: "bytes"}]},
    {type: "tuple", components: [{type: "uint256"}, {type: "uint256"}, {type: "uint256"}, {type: "uint256"}, {type: "uint256"}, {type: "bytes"}]},
  ], data) as unknown as [[Hex, Hex, bigint, bigint, bigint, bigint, bigint, bigint, Hex], [bigint, bigint, bigint, bigint, bigint, Hex]];
  return {
    src: {orderHash: s[0], hashlock: s[1], maker: s[2], taker: s[3], token: s[4], amount: s[5], safetyDeposit: s[6], timelocks: s[7], parameters: s[8]},
    dst: {maker: c[0], amount: c[1], token: c[2], safetyDeposit: c[3], chainId: c[4], parameters: c[5]},
  };
}

export function decodeDstEscrowCreated(data: Hex): {escrow: string; hashlock: Hex; taker: bigint} {
  const [escrow, hashlock, taker] = decodeAbiParameters([{type: "address"}, {type: "bytes32"}, {type: "uint256"}], data);
  return {escrow: getAddress(escrow), hashlock, taker};
}

/** The fees a destination escrow pays out of its amount (`EscrowDst._withdraw`), or null for another layout. */
export function decodeDstFees(parameters: Hex): {protocolFee: bigint; integratorFee: bigint; protocolFeeRecipient: bigint; integratorFeeRecipient: bigint} | null {
  if (parameters.length !== 2 + 2 * 128) return null;
  const [protocolFee, integratorFee, protocolFeeRecipient, integratorFeeRecipient] = decodeAbiParameters([{type: "uint256"}, {type: "uint256"}, {type: "uint256"}, {type: "uint256"}], parameters);
  return {protocolFee, integratorFee, protocolFeeRecipient, integratorFeeRecipient};
}

/** One JSON-RPC request to a chain (`chainId`), answering the result or throwing. */
export type FusionPlusRpc = (chainId: number, method: string, params: unknown[]) => Promise<unknown>;

/** What the maker's order promised, as the provider kept it. */
export interface FusionPlusEscrowExpectation {
  srcChainId: number;
  dstChainId: number;
  orderHash: Hex;
  hashlock: Hex;
  maker: string;
  makerAsset: string;
  makingAmount: bigint;
  receiver: string;
  /** The destination token, the zero address for the native coin. */
  dstToken: string;
  /** The order's `takingAmount`: the least the receiver is paid. */
  minAmountOut: bigint;
  srcSafetyDeposit: bigint;
  dstSafetyDeposit: bigint;
  /** The order's packed timelocks (no deployment time). */
  timelocks: bigint;
}

export interface FusionPlusEscrowPins {
  srcFactory: string;
  srcImplementation: string;
  dstFactory: string;
  dstImplementation: string;
  /** Confirmations an escrow's deployment needs on each chain. */
  srcConfirmations: number;
  dstConfirmations: number;
}

export type FusionPlusEscrowCheck =
  | {ok: true; srcEscrow: string; dstEscrow: string; dstDeployedAt: bigint}
  | {ok: false; reason: string; details?: Record<string, string>; retry: boolean};

interface RpcLog {address: string; topics: string[]; data: Hex}
interface RpcReceipt {status: string; blockNumber: string; logs: RpcLog[]}

const word = (a: string): bigint => BigInt(a);

/**
 * Proves the fill `{srcTx, dstTx}` the relayer named before the secret is handed out. True only when, on the chain's
 * own state:
 * - the source transaction succeeded, is `srcConfirmations` deep, and the pinned source factory emitted
 *   `SrcEscrowCreated` in it for this order and hashlock, holding exactly the maker's input with the order's deposit and
 *   timelocks, and promising the receiver the destination token on the destination chain, with the order's deposit, an
 *   amount that leaves at least the order's minimum after the fees it names, and no integrator fee;
 * - the destination transaction succeeded, is `dstConfirmations` deep, and the pinned destination factory emitted
 *   `DstEscrowCreated` in it for this hashlock, at the address derived here from the source event's immutables, the
 *   taker it names and the block's time — so the escrow is the one the promise describes, and pays the receiver;
 * - that escrow holds the amount (and the safety deposit), and its cancellation is more than `marginSeconds` away.
 * `retry` tells a fill that may still pass (not deep enough yet, a node that did not answer) from one that never will.
 */
export async function checkFusionPlusEscrows(rpc: FusionPlusRpc, fill: {srcTx: string; dstTx: string}, e: FusionPlusEscrowExpectation, pins: FusionPlusEscrowPins, now: number, marginSeconds: number): Promise<FusionPlusEscrowCheck> {
  const no = (reason: string, retry: boolean, details?: Record<string, string>): FusionPlusEscrowCheck => ({ok: false, reason, retry, ...(details ? {details} : {})});
  if (!/^0x[0-9a-fA-F]{64}$/.test(fill.srcTx) || !/^0x[0-9a-fA-F]{64}$/.test(fill.dstTx)) return no("fill-shape", false);
  let srcReceipt: RpcReceipt | null, dstReceipt: RpcReceipt | null, srcHead: bigint, dstHead: bigint;
  try {
    [srcReceipt, dstReceipt, srcHead, dstHead] = await Promise.all([
      rpc(e.srcChainId, "eth_getTransactionReceipt", [fill.srcTx]) as Promise<RpcReceipt | null>,
      rpc(e.dstChainId, "eth_getTransactionReceipt", [fill.dstTx]) as Promise<RpcReceipt | null>,
      rpc(e.srcChainId, "eth_blockNumber", []).then((v) => BigInt(v as string)),
      rpc(e.dstChainId, "eth_blockNumber", []).then((v) => BigInt(v as string)),
    ]);
  } catch {
    return no("rpc-unavailable", true);
  }
  if (!srcReceipt || !dstReceipt) return no("receipt-missing", true);
  if (srcReceipt.status !== "0x1" || dstReceipt.status !== "0x1") return no("receipt-reverted", false);
  if (srcHead - BigInt(srcReceipt.blockNumber) < BigInt(pins.srcConfirmations)) return no("src-confirmations", true, {block: String(BigInt(srcReceipt.blockNumber)), head: String(srcHead)});
  if (dstHead - BigInt(dstReceipt.blockNumber) < BigInt(pins.dstConfirmations)) return no("dst-confirmations", true, {block: String(BigInt(dstReceipt.blockNumber)), head: String(dstHead)});

  // The source escrow, as the pinned factory itself announced it.
  let created: ReturnType<typeof decodeSrcEscrowCreated> | undefined;
  for (const log of srcReceipt.logs ?? []) {
    if (!same(log.address, pins.srcFactory) || log.topics?.[0]?.toLowerCase() !== SRC_ESCROW_CREATED_TOPIC) continue;
    try {
      const c = decodeSrcEscrowCreated(log.data);
      if (same(c.src.orderHash, e.orderHash) && same(c.src.hashlock, e.hashlock)) { created = c; break; }
    } catch { /* another layout: not this order's */ }
  }
  if (!created) return no("no-src-escrow-event", false);
  const {src, dst} = created;
  if (src.maker !== word(e.maker) || src.token !== word(e.makerAsset) || src.amount !== e.makingAmount || src.safetyDeposit !== e.srcSafetyDeposit || stagesOf(src.timelocks) !== e.timelocks) {
    return no("src-escrow-terms", false, {amount: String(src.amount), safetyDeposit: String(src.safetyDeposit)});
  }
  if (dst.maker !== word(e.receiver) || dst.token !== word(e.dstToken) || dst.safetyDeposit !== e.dstSafetyDeposit || dst.chainId !== BigInt(e.dstChainId)) {
    return no("dst-promise-terms", false, {chainId: String(dst.chainId), safetyDeposit: String(dst.safetyDeposit)});
  }
  const fees = decodeDstFees(dst.parameters);
  if (!fees) return no("dst-fee-parameters", false);
  if (fees.integratorFee !== 0n) return no("dst-integrator-fee", false, {integratorFee: String(fees.integratorFee)});
  if (fees.protocolFeeRecipient > UINT160 || fees.protocolFee >= dst.amount || dst.amount - fees.protocolFee < e.minAmountOut) {
    return no("dst-amount", false, {amount: String(dst.amount), protocolFee: String(fees.protocolFee), minAmountOut: String(e.minAmountOut)});
  }

  // The destination escrow: an event of the pinned factory for this hashlock at the address the promise derives.
  let block: {timestamp: string} | null;
  try {
    block = await rpc(e.dstChainId, "eth_getBlockByNumber", [dstReceipt.blockNumber, false]) as {timestamp: string} | null;
  } catch {
    return no("rpc-unavailable", true);
  }
  if (!block) return no("block-missing", true);
  const dstDeployedAt = BigInt(block.timestamp);
  let announced: ReturnType<typeof decodeDstEscrowCreated> | undefined;
  let seen = false;
  for (const log of dstReceipt.logs ?? []) {
    if (!same(log.address, pins.dstFactory) || log.topics?.[0]?.toLowerCase() !== DST_ESCROW_CREATED_TOPIC) continue;
    let a: ReturnType<typeof decodeDstEscrowCreated>;
    try { a = decodeDstEscrowCreated(log.data); } catch { continue; }
    if (!same(a.hashlock, e.hashlock)) continue;
    seen = true;
    const derived = escrowAddress(pins.dstFactory, pins.dstImplementation, {
      orderHash: src.orderHash, hashlock: src.hashlock, maker: dst.maker, taker: a.taker, token: dst.token, amount: dst.amount, safetyDeposit: dst.safetyDeposit,
      timelocks: stagesOf(src.timelocks) | (dstDeployedAt << 224n), parameters: dst.parameters,
    });
    if (same(derived, a.escrow)) { announced = a; break; }
  }
  if (!announced) return no(seen ? "dst-escrow-address" : "no-dst-escrow-event", false);

  // The maker must be able to be paid: the resolver may take the funds back from the escrow's cancellation on.
  const {timelocks} = unpackTimelocks(e.timelocks);
  const cancellation = dstDeployedAt + timelocks.dstCancellation;
  if (BigInt(now) + BigInt(marginSeconds) >= cancellation) return no("dst-cancellation-near", false, {now: String(now), cancellation: String(cancellation)});

  // The source escrow: where the factory put the input (its immutables carry the deployment time), holding it.
  const srcEscrow = escrowAddress(pins.srcFactory, pins.srcImplementation, src);
  const srcHeld = await holds(rpc, e.srcChainId, srcEscrow, src.token, src.amount, src.safetyDeposit);
  if (srcHeld !== true) return srcHeld === null ? no("rpc-unavailable", true) : no("src-escrow-" + srcHeld.what, false, srcHeld.details);
  const dstHeld = await holds(rpc, e.dstChainId, announced.escrow, dst.token, dst.amount, dst.safetyDeposit);
  if (dstHeld !== true) return dstHeld === null ? no("rpc-unavailable", true) : no("dst-escrow-" + dstHeld.what, false, dstHeld.details);
  return {ok: true, srcEscrow, dstEscrow: announced.escrow, dstDeployedAt};
}

/** Whether `escrow` has code and holds `amount` of `token` (0 = the native coin) and the native safety deposit; null when a node did not answer. */
async function holds(rpc: FusionPlusRpc, chainId: number, escrow: string, token: bigint, amount: bigint, safetyDeposit: bigint): Promise<true | null | {what: "code" | "balance"; details?: Record<string, string>}> {
  const native = token === 0n;
  let code: string, nativeBalance: bigint, tokenBalance: bigint;
  try {
    const tokenAddress = native ? ZERO : getAddress(`0x${token.toString(16).padStart(40, "0")}`);
    [code, nativeBalance, tokenBalance] = await Promise.all([
      rpc(chainId, "eth_getCode", [escrow, "latest"]) as Promise<string>,
      rpc(chainId, "eth_getBalance", [escrow, "latest"]).then((v) => BigInt(v as string)),
      native ? Promise.resolve(0n) : rpc(chainId, "eth_call", [{to: tokenAddress, data: encodeFunctionData({abi: BALANCE_OF, functionName: "balanceOf", args: [escrow as Hex]})}, "latest"]).then((v) => BigInt(v as string)),
    ]);
  } catch {
    return null;
  }
  if (typeof code !== "string" || code === "0x" || !code) return {what: "code"};
  if (nativeBalance < safetyDeposit + (native ? amount : 0n) || (!native && tokenBalance < amount)) {
    return {what: "balance", details: {native: String(nativeBalance), token: String(tokenBalance), amount: String(amount), safetyDeposit: String(safetyDeposit)}};
  }
  return true;
}

const BALANCE_OF = [{type: "function", name: "balanceOf", stateMutability: "view", inputs: [{name: "account", type: "address"}], outputs: [{type: "uint256"}]}] as const;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
