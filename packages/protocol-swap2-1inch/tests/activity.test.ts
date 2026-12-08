// describeOneInchActivity: a swap entry point of Aggregation Router V6 on a served chain is labeled; other contracts,
// Limit Order Protocol fills and chains are not a 1inch swap.
import {describe, expect, it} from "vitest";
import type {ChainTx} from "@anywalletkit/core";
import {describeOneInchActivity} from "../src/activity.js";
import {ONEINCH_REFUSED_SELECTORS, ONEINCH_ROUTER_ARC, ONEINCH_ROUTER_HYPEREVM, ONEINCH_ROUTER_ROBINHOOD, ONEINCH_ROUTER_V6} from "../src/router.js";
import {ME, USDC, WETH, swapData, unoswapCall} from "./helpers.js";

const own = new Set([ME.toLowerCase()]);
const data = swapData({srcToken: USDC, dstToken: WETH, dstReceiver: ME, amount: 1_000_000n, minReturnAmount: 39n * 10n ** 13n});
const selectorOf = (name: string) => Object.entries(ONEINCH_REFUSED_SELECTORS).find(([, n]) => n === name)![0];

function tx(to: string, calldata: string = data, chain = "eip155:8453"): ChainTx {
  return {
    chain, hash: "0xabc", time: 1, status: "confirmed", address: ME, from: ME, to, nativeValue: 0n,
    transfers: [
      {token: USDC.toLowerCase(), from: ME, to, amount: 1_000_000n, standard: "erc20"},
      {token: WETH.toLowerCase(), from: to, to: ME, amount: 4n * 10n ** 14n, standard: "erc20"},
    ],
    call: {to, selector: calldata.slice(0, 10), data: calldata},
  };
}

describe("describeOneInchActivity", () => {
  it("labels a swap() through the router", () => {
    expect(describeOneInchActivity(tx(ONEINCH_ROUTER_V6), {own})).toMatchObject({kind: "swap", title: "Swapped USDC → WETH", subtitle: "1inch · Base", protocol: "@anywalletkit/protocol-swap2-1inch"});
  });
  it("labels the unoswap family too (a swap made on 1inch elsewhere), on every pinned chain", () => {
    expect(describeOneInchActivity(tx(ONEINCH_ROUTER_V6, unoswapCall("unoswapTo", [BigInt(ME), BigInt(USDC), 1_000_000n, 1n, 0x1234n])), {own})).toMatchObject({kind: "swap"});
    expect(describeOneInchActivity(tx(ONEINCH_ROUTER_V6, data, "eip155:1"), {own})).toMatchObject({kind: "swap"});
    expect(describeOneInchActivity(tx(ONEINCH_ROUTER_ROBINHOOD, data, "eip155:4663"), {own})).toMatchObject({kind: "swap", subtitle: "1inch · Robinhood"});
    for (const [chain, label] of [["eip155:42161", "Arbitrum"], ["eip155:10", "Optimism"], ["eip155:100", "Gnosis"], ["eip155:59144", "Linea"], ["eip155:43114", "Avalanche"], ["eip155:146", "Sonic"], ["eip155:130", "Unichain"], ["eip155:143", "Monad"]] as const) {
      expect(describeOneInchActivity(tx(ONEINCH_ROUTER_V6, data, chain), {own})).toMatchObject({kind: "swap", subtitle: `1inch · ${label}`});
      expect(describeOneInchActivity(tx(ONEINCH_ROUTER_ROBINHOOD, data, chain), {own})).toBeNull();
    }
    // HyperEVM and Arc have a router of their own; the canonical address has no code there.
    for (const [chain, label, router] of [["eip155:999", "HyperEVM", ONEINCH_ROUTER_HYPEREVM], ["eip155:5042", "Arc", ONEINCH_ROUTER_ARC]] as const) {
      expect(describeOneInchActivity(tx(router, data, chain), {own})).toMatchObject({kind: "swap", subtitle: `1inch · ${label}`});
      expect(describeOneInchActivity(tx(ONEINCH_ROUTER_V6, data, chain), {own})).toBeNull();
    }
    // Only the chain's pinned router: on Robinhood Chain the canonical address holds another owner's contract.
    expect(describeOneInchActivity(tx(ONEINCH_ROUTER_V6, data, "eip155:4663"), {own})).toBeNull();
    expect(describeOneInchActivity(tx(ONEINCH_ROUTER_ROBINHOOD, data, "eip155:8453"), {own})).toBeNull();
  });
  it("ignores other contracts, Limit Order Protocol fills and chains 1inch is not pinned on", () => {
    expect(describeOneInchActivity(tx("0x1111111111111111111111111111111111111111"), {own})).toBeNull();
    expect(describeOneInchActivity(tx(ONEINCH_ROUTER_V6, `${selectorOf("fillOrderArgs")}${data.slice(10)}`), {own})).toBeNull();
    expect(describeOneInchActivity(tx(ONEINCH_ROUTER_V6, data, "eip155:324"), {own})).toBeNull();
    expect(describeOneInchActivity({...tx(ONEINCH_ROUTER_V6), chain: "solana:mainnet"}, {own})).toBeNull();
  });
});
