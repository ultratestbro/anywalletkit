// describeNordsternActivity on recorded real transactions (fixtures/activity, read from public RPCs 2026-12-09): direct
// swaps on Base, Ethereum, Polygon and Robinhood Chain (builds A, B and C) are labelled from the owner's own transfers;
// the approval before a swap, a swap that reaches the router through LI.FI, the earlier Ethereum router, another
// selector, the same address on a chain where it is not the router, and an unpinned chain are not Nordstern's.
// The same files also check the header decoder against what the chain recorded (the router's AggregatedTrade event).
import {readdirSync, readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {describe, expect, it} from "vitest";
import {keccak256, toHex} from "viem";
import {parseActivityFixture, type ActivityFixtureJson} from "@anywalletkit/conformance";
import {NORDSTERN_MODULE, describeNordsternActivity} from "../src/activity.js";
import {NORDSTERN_CHAINS, NORDSTERN_NATIVE, NORDSTERN_SWAP_SELECTOR, NORDSTERN_TRADE_TOPIC} from "../src/pins.js";
import {decodeNordsternHeader} from "../src/router.js";

type Trade = {id: number; user: string; tokenIn: string; tokenOut: string; executor: string; amountIn: string; amountOut: string; minAmountOut: string};
type Fixture = ActivityFixtureJson & {trades?: Trade[]};
const dir = fileURLToPath(new URL("../fixtures/activity/", import.meta.url));
const all = readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((f) => ({name: f.slice(0, -5), ...(JSON.parse(readFileSync(dir + f, "utf8")) as Fixture)}));
const swaps = all.filter((f) => !f.name.startsWith("negative-"));
const negatives = all.filter((f) => f.name.startsWith("negative-"));
const describeIt = (f: Fixture) => {
  const {tx, own} = parseActivityFixture(f);
  return describeNordsternActivity(tx, {own});
};

describe("describeNordsternActivity — real swaps", () => {
  it("has recorded swaps on three router builds: native in, token in and native out", () => {
    const chains = new Set(swaps.map((f) => f.tx.chain));
    expect([...chains].sort()).toEqual(["eip155:1", "eip155:137", "eip155:4663", "eip155:8453"]);
    expect(new Set(swaps.map((f) => NORDSTERN_CHAINS[Number(f.tx.chain.slice(7))]!.build))).toEqual(new Set(["A", "B", "C"]));
    expect(swaps.some((f) => f.tx.nativeValue !== "0")).toBe(true);
    expect(swaps.some((f) => f.trades![0]!.tokenOut === NORDSTERN_NATIVE)).toBe(true);
    expect(swaps).toHaveLength(9);
  });

  it.each(swaps)("$name: a swap with the owner's own legs, the chain's router as counterparty", (f) => {
    const item = describeIt(f)!;
    expect(item).toMatchObject({kind: "swap", protocol: NORDSTERN_MODULE, status: "confirmed", counterparty: f.tx.to});
    expect(item.title).toMatch(/^Swapped .+ → .+$/);
    expect(item.subtitle).toMatch(/^Nordstern · /);
    expect(item.assetsOut).toHaveLength(1);
    expect(item.assetsIn).toHaveLength(1);
    // What left and what arrived are the router's own figures for this swap.
    const trade = f.trades![0]!;
    expect(item.assetsOut[0]!.amount.toString()).toBe(trade.amountIn);
    expect(item.assetsIn[0]!.amount.toString()).toBe(trade.amountOut);
    expect(item.assetsOut[0]!.token).toBe(trade.tokenIn === NORDSTERN_NATIVE ? null : trade.tokenIn.toLowerCase());
    expect(item.assetsIn[0]!.token).toBe(trade.tokenOut === NORDSTERN_NATIVE ? null : trade.tokenOut.toLowerCase());
  });

  it("names catalog tokens by their symbols", () => {
    const title = (name: string) => describeIt(swaps.find((f) => f.name === name)!)!.title;
    expect(title("base-eth-cbbtc")).toBe("Swapped ETH → cbBTC");
    expect(title("polygon-native-out")).toBe("Swapped USDT → POL");
    expect(title("polygon-native-in")).toBe("Swapped POL → USDT");
    expect(describeIt(swaps.find((f) => f.name === "base-eth-cbbtc")!)!.subtitle).toBe("Nordstern · Base");
  });

  it("describes a swap that reverted as a failed swap, never as a completed one", () => {
    const f = structuredClone(swaps.find((x) => x.name === "base-usdc-in")!);
    f.tx.status = "failed";
    f.tx.transfers = [];
    expect(describeIt(f)).toMatchObject({kind: "swap", status: "failed", title: "Failed swap"});
  });

  it("ignores somebody else's swap: none of the owner's addresses moved anything", () => {
    const f = swaps.find((x) => x.name === "ethereum-usdt")!;
    expect(describeIt({...f, own: ["0x000000000000000000000000000000000000dEaD"]})).toBeNull();
  });
});

describe("describeNordsternActivity — not Nordstern's", () => {
  it.each(negatives)("$name", (f) => {
    expect(describeIt(f)).toBeNull();
  });
  it("covers the approval, LI.FI in the middle, the earlier router, another selector, an address reused on another chain and an unpinned chain", () => {
    expect(negatives.map((f) => f.name)).toEqual(["negative-approval", "negative-lifi", "negative-old-ethereum-router", "negative-other-selector", "negative-router-address-on-another-chain", "negative-unpinned-chain"]);
    // The LI.FI one did go through the pinned router — as LI.FI's call, with the Diamond as the header's recipient.
    const lifi = negatives.find((f) => f.name === "negative-lifi")!;
    expect(lifi.tx.to).toBe("0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae");
    expect(lifi.trades![0]!.user).toBe(lifi.tx.to);
  });
  it("ignores other chain families", () => {
    const f = swaps[0]!;
    expect(describeIt({...f, tx: {...f.tx, chain: "solana:mainnet"}})).toBeNull();
    expect(describeIt({...f, tx: {...f.tx, chain: "eip155:constructor"}})).toBeNull();
  });
});

describe("the header decoder against mainnet transactions", () => {
  it("the selector and the event topic are the hashes of their signatures", () => {
    expect(keccak256(toHex("IceCreamSwap()")).slice(0, 10)).toBe(NORDSTERN_SWAP_SELECTOR);
    expect(keccak256(toHex("AggregatedTrade(uint16,address,address,address,address,uint256,uint256,uint256)"))).toBe(NORDSTERN_TRADE_TOPIC);
  });

  it.each(swaps)("$name: every header field is what the router's event recorded", (f) => {
    const h = decodeNordsternHeader(f.tx.call!.data);
    const trade = f.trades![0]!;
    expect(f.tx.to).toBe(NORDSTERN_CHAINS[Number(f.tx.chain.slice(7))]!.router.toLowerCase());
    expect(h.id).toBe(trade.id);
    expect(h.executor).toBe(trade.executor);
    expect(h.amountIn.toString()).toBe(trade.amountIn);
    expect(h.minAmountOut.toString()).toBe(trade.minAmountOut);
    expect(h.recipient.toLowerCase()).toBe(trade.user);
    expect(h.tokenIn).toBe(trade.tokenIn);
    expect(h.tokenOut).toBe(trade.tokenOut);
    // The chain enforced the minimum: what the recipient got is at least it.
    expect(BigInt(trade.amountOut)).toBeGreaterThanOrEqual(h.minAmountOut);
    // Native in: the transaction's value is the header's input.
    if (trade.tokenIn === NORDSTERN_NATIVE) expect(f.tx.nativeValue).toBe(trade.amountIn);
    else expect(f.tx.nativeValue).toBe("0");
  });

  it("the LI.FI transaction's own calldata is not a router call, though the router ran inside it", () => {
    const lifi = negatives.find((f) => f.name === "negative-lifi")!;
    expect(() => decodeNordsternHeader(lifi.tx.call!.data)).toThrow(/\[selector\]$/);
    expect(lifi.tx.call!.data).toContain(NORDSTERN_SWAP_SELECTOR.slice(2));
  });
});
