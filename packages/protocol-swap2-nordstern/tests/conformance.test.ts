// The SDK's conformance suites: the module contract (constructor, quotes that never sign, writes that refuse a read-only
// account), activity recognition on recorded real transactions, and behaviour — what the engine would sign for a
// recorded-shape quote, read at the review gate (pays only own addresses, exact approval to the pinned router).
import {readdirSync, readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {describeProtocolBehaviour, describeProtocolModule} from "@anywalletkit/conformance";
import type {ActivityFixtureJson} from "@anywalletkit/conformance";
import {NordsternSwap2Protocol} from "../src/protocol.js";
import {ME, ROUTER, RPC, USDC, WETH, ZERO, stub} from "./helpers.js";

// Recorded real transactions (fixtures/activity/*.json); `negative-*` must come back null.
const dir = fileURLToPath(new URL("../fixtures/activity/", import.meta.url));
const load = (pick: (file: string) => boolean): ActivityFixtureJson[] =>
  readdirSync(dir).filter((f) => f.endsWith(".json") && pick(f)).sort().map((f) => JSON.parse(readFileSync(dir + f, "utf8")) as ActivityFixtureJson);
const activity = {fixtures: load((f) => !f.startsWith("negative-")), negatives: load((f) => f.startsWith("negative-"))};

describeProtocolModule("protocol-swap2-nordstern", {
  type: "swap2",
  activity,
  Protocol: NordsternSwap2Protocol,
  config: {fromChain: "eip155:8453", skipAccountChainCheck: true, enabled: true, rpcUrls: RPC},
  samples: {getSupportedChains: []}, mustResolve: ["getSupportedChains"],
});

// The fixture's own reading of the calldata: who the header pays.
const paid = (source: {kind: string; data?: string}): string[] => [`0x${(source.data ?? "").slice(2 + 79 * 2, 2 + 99 * 2)}`];
describeProtocolBehaviour("protocol-swap2-nordstern", {
  type: "swap2",
  Protocol: NordsternSwap2Protocol,
  config: {fromChain: "eip155:8453", enabled: true, rpcUrls: RPC},
  fixtures: [
    {name: "USDC → WETH (exact approve to the router, then swap)", options: {fromToken: "USDC", toToken: WETH, toChain: 8453, recipient: ME, fromTokenAmount: 1_000_000_000n, minAmountOut: 390_000_000_000_000_000n}, fetch: stub(), account: {address: ME, chain: "eip155:8453"}, own: [ME], spender: ROUTER, sourceToken: USDC, decode: paid},
    {name: "ETH → USDC (native value, no approval)", options: {fromToken: "ETH", toToken: USDC, toChain: 8453, recipient: ME, fromTokenAmount: 10n ** 18n, minAmountOut: 2_900_000_000n}, fetch: stub({out: 3_000_000_000n}), account: {address: ME, chain: "eip155:8453"}, own: [ME], callTargets: [ROUTER], decode: paid},
    // An account that reports its estimate (as wallet-evm does): the swap goes out with an explicit gas limit.
    {name: "USDC → ETH, account reports its gas estimate (explicit limit)", options: {fromToken: "USDC", toToken: ZERO, toChain: 8453, recipient: ME, fromTokenAmount: 1_000_000_000n, minAmountOut: 390_000_000_000_000_000n}, fetch: stub(), account: {address: ME, chain: "eip155:8453", gas: 600_000n}, own: [ME], spender: ROUTER, sourceToken: USDC, decode: paid},
  ],
});
