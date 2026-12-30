import {describe, expect, it} from "vitest";
import {encodeAbiParameters, type Hex} from "viem";
import {checkFusionPlusEscrows, decodeDstFees, DST_ESCROW_CREATED_TOPIC, escrowAddress, escrowImmutablesHash, SRC_ESCROW_CREATED_TOPIC, type EscrowImmutables, type FusionPlusEscrowExpectation, type FusionPlusRpc} from "../src/escrow.js";
import {FUSION_PLUS_CHAINS} from "../src/provider.js";
import vectors from "./vectors/sdk-orders.json" with {type: "json"};

const E = vectors.escrows, V = vectors.fees;
const PIN = FUSION_PLUS_CHAINS[42161]!, DST = FUSION_PLUS_CHAINS[8453]!;
const ME = V.request.walletAddress, OTHER = V.receiver!, TAKER = E.taker;
const USDC_ARB = V.request.srcTokenAddress;
const SRC_TX = `0x${"a1".repeat(32)}` as const, DST_TX = `0x${"b2".repeat(32)}` as const;
const word = (a: string) => BigInt(a);

const src: EscrowImmutables = {
  orderHash: V.orderHash as Hex, hashlock: V.hashlock as Hex, maker: word(ME), taker: word(TAKER), token: word(USDC_ARB), amount: 1_000_000n,
  safetyDeposit: BigInt(V.quote.srcSafetyDeposit), timelocks: BigInt(E.srcImmutables.timelocks), parameters: "0x",
};
const complement = {maker: word(OTHER), amount: BigInt(E.complement.amount), token: 0n, safetyDeposit: BigInt(V.quote.dstSafetyDeposit), chainId: 8453n, parameters: E.dstFees as Hex};

const expectation: FusionPlusEscrowExpectation = {
  srcChainId: 42161, dstChainId: 8453, orderHash: V.orderHash as Hex, hashlock: V.hashlock as Hex, maker: ME, makerAsset: USDC_ARB, makingAmount: 1_000_000n,
  receiver: OTHER, dstToken: "0x0000000000000000000000000000000000000000", minAmountOut: BigInt(V.order.takingAmount),
  srcSafetyDeposit: src.safetyDeposit, dstSafetyDeposit: complement.safetyDeposit, timelocks: BigInt(E.timelocks),
};
const pins = {srcFactory: PIN.factory, srcImplementation: PIN.srcImplementation, dstFactory: DST.factory, dstImplementation: DST.dstImplementation, srcConfirmations: 20, dstConfirmations: 20};
const NOW = Number(E.dstDeployedAt) + 100;

const srcEventData = (s = src, c = complement): Hex => encodeAbiParameters([
  {type: "tuple", components: [{type: "bytes32"}, {type: "bytes32"}, {type: "uint256"}, {type: "uint256"}, {type: "uint256"}, {type: "uint256"}, {type: "uint256"}, {type: "uint256"}, {type: "bytes"}]},
  {type: "tuple", components: [{type: "uint256"}, {type: "uint256"}, {type: "uint256"}, {type: "uint256"}, {type: "uint256"}, {type: "bytes"}]},
], [[s.orderHash, s.hashlock, s.maker, s.taker, s.token, s.amount, s.safetyDeposit, s.timelocks, s.parameters], [c.maker, c.amount, c.token, c.safetyDeposit, c.chainId, c.parameters]]);
const dstEventData = (escrow: string, hashlock: Hex = V.hashlock as Hex, taker = word(TAKER)): Hex =>
  encodeAbiParameters([{type: "address"}, {type: "bytes32"}, {type: "uint256"}], [escrow as Hex, hashlock, taker]);

interface World {
  srcLogs: {address: string; topics: string[]; data: Hex}[];
  dstLogs: {address: string; topics: string[]; data: Hex}[];
  srcHead: bigint; dstHead: bigint;
  balances: Record<string, bigint>;
  tokens: Record<string, bigint>;
  code: Record<string, string>;
  status: string;
  down?: boolean;
}
function world(over: Partial<World> = {}): World {
  return {
    srcLogs: [{address: PIN.factory, topics: [SRC_ESCROW_CREATED_TOPIC], data: srcEventData()}],
    dstLogs: [{address: DST.factory, topics: [DST_ESCROW_CREATED_TOPIC], data: dstEventData(E.dstEscrow)}],
    srcHead: 1100n, dstHead: 2000n,
    balances: {[E.srcEscrow]: src.safetyDeposit, [E.dstEscrow]: complement.safetyDeposit + complement.amount},
    tokens: {[E.srcEscrow]: 1_000_000n},
    code: {[E.srcEscrow]: "0x3d", [E.dstEscrow]: "0x3d"},
    status: "0x1",
    ...over,
  };
}
function rpcOf(w: World): FusionPlusRpc {
  return async (chainId, method, params) => {
    if (w.down) throw new Error("down");
    const isSrc = chainId === 42161;
    const p = params as [unknown, ...unknown[]];
    switch (method) {
      case "eth_blockNumber": return `0x${(isSrc ? w.srcHead : w.dstHead).toString(16)}`;
      case "eth_getTransactionReceipt": return {status: w.status, blockNumber: isSrc ? "0x3e8" : "0x7a8", logs: isSrc ? w.srcLogs : w.dstLogs};
      case "eth_getBlockByNumber": return {timestamp: `0x${BigInt(E.dstDeployedAt).toString(16)}`};
      case "eth_getCode": return w.code[(p[0] as string).toLowerCase()] ?? "0x";
      case "eth_getBalance": return `0x${(w.balances[(p[0] as string).toLowerCase()] ?? 0n).toString(16)}`;
      case "eth_call": {
        const holder = `0x${((p[0] as {data: string}).data).slice(-40)}`;
        return `0x${(w.tokens[holder] ?? 0n).toString(16).padStart(64, "0")}`;
      }
      default: throw new Error(method);
    }
  };
}
const run = (w: World, now = NOW, e = expectation) => checkFusionPlusEscrows(rpcOf(w), {srcTx: SRC_TX, dstTx: DST_TX}, e, pins, now, 60);

describe("Fusion+ escrow addresses (SDK vectors)", () => {
  it("hashes the immutables and derives both escrow addresses as the SDK does", () => {
    expect(escrowImmutablesHash(src)).toBe(E.srcHash);
    expect(escrowAddress(PIN.factory, PIN.srcImplementation, src).toLowerCase()).toBe(E.srcEscrow);
    expect(escrowAddress(DST.factory, DST.dstImplementation, {
      ...src, maker: complement.maker, token: 0n, amount: complement.amount, safetyDeposit: complement.safetyDeposit,
      timelocks: BigInt(E.timelocks) | (BigInt(E.dstDeployedAt) << 224n), parameters: complement.parameters,
    }).toLowerCase()).toBe(E.dstEscrow);
    expect(SRC_ESCROW_CREATED_TOPIC).toBe(E.topics.src);
    expect(DST_ESCROW_CREATED_TOPIC).toBe(E.topics.dst);
    expect(decodeDstFees(E.dstFees as Hex)?.protocolFee).toBe(2_000_000_000_000n);
  });
});

describe("Fusion+ escrows before the secret leaves", () => {
  it("accepts both escrows when the chain holds what the order promised", async () => {
    const r = await run(world());
    expect(r).toEqual({ok: true, srcEscrow: expect.stringMatching(new RegExp(E.srcEscrow, "i")), dstEscrow: expect.stringMatching(new RegExp(E.dstEscrow, "i")), dstDeployedAt: BigInt(E.dstDeployedAt)});
  });
  const refused = async (w: World, reason: string, retry = false, now = NOW, e = expectation) => {
    const r = await run(w, now, e);
    expect(r).toMatchObject({ok: false, reason, retry});
  };
  it("a destination escrow that is underfunded", () => refused(world({balances: {[E.srcEscrow]: src.safetyDeposit, [E.dstEscrow]: complement.safetyDeposit + complement.amount - 1n}}), "dst-escrow-balance"));
  it("a destination escrow with no code", () => refused(world({code: {[E.srcEscrow]: "0x3d"}}), "dst-escrow-code"));
  it("a source escrow that does not hold the input", () => refused(world({tokens: {[E.srcEscrow]: 999_999n}}), "src-escrow-balance"));
  it("a source escrow without its safety deposit", () => refused(world({balances: {[E.srcEscrow]: 0n, [E.dstEscrow]: complement.safetyDeposit + complement.amount}}), "src-escrow-balance"));
  it("a destination escrow announced at another address", () => refused(world({dstLogs: [{address: DST.factory, topics: [DST_ESCROW_CREATED_TOPIC], data: dstEventData("0x000000000000000000000000000000000000dead")}]}), "dst-escrow-address"));
  it("a destination escrow with another taker than its address commits to", () => refused(world({dstLogs: [{address: DST.factory, topics: [DST_ESCROW_CREATED_TOPIC], data: dstEventData(E.dstEscrow, V.hashlock as Hex, 1n)}]}), "dst-escrow-address"));
  it("a destination event from a factory that is not pinned", () => refused(world({dstLogs: [{address: "0x000000000000000000000000000000000000bEEF", topics: [DST_ESCROW_CREATED_TOPIC], data: dstEventData(E.dstEscrow)}]}), "no-dst-escrow-event"));
  it("a destination escrow for another hashlock", () => refused(world({dstLogs: [{address: DST.factory, topics: [DST_ESCROW_CREATED_TOPIC], data: dstEventData(E.dstEscrow, `0x${"22".repeat(32)}`)}]}), "no-dst-escrow-event"));
  it("no source escrow event for this order", () => refused(world({srcLogs: []}), "no-src-escrow-event"));
  it("a promise to another receiver", () => refused(world({srcLogs: [{address: PIN.factory, topics: [SRC_ESCROW_CREATED_TOPIC], data: srcEventData(src, {...complement, maker: word(ME)})}]}), "dst-promise-terms"));
  it("a promise on another chain", () => refused(world({srcLogs: [{address: PIN.factory, topics: [SRC_ESCROW_CREATED_TOPIC], data: srcEventData(src, {...complement, chainId: 1n})}]}), "dst-promise-terms"));
  it("an amount that leaves less than the minimum after fees", () => refused(world({srcLogs: [{address: PIN.factory, topics: [SRC_ESCROW_CREATED_TOPIC], data: srcEventData(src, {...complement, amount: complement.amount - 1n})}]}), "dst-amount"));
  it("a source escrow holding another amount", () => refused(world({srcLogs: [{address: PIN.factory, topics: [SRC_ESCROW_CREATED_TOPIC], data: srcEventData({...src, amount: 1n})}]}), "src-escrow-terms"));
  it("a reverted deployment", () => refused(world({status: "0x0"}), "receipt-reverted"));
  it("too few confirmations, to try again later", () => refused(world({srcHead: 1005n}), "src-confirmations", true));
  it("too few destination confirmations, to try again later", () => refused(world({dstHead: 1965n}), "dst-confirmations", true));
  it("a node that does not answer, to try again later", () => refused(world({down: true}), "rpc-unavailable", true));
  it("a destination cancellation too close", () => refused(world(), "dst-cancellation-near", false, Number(E.dstDeployedAt) + 456 - 60));
});
