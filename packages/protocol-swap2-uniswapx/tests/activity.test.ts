// describeActivity: a filler's fill through a pinned reactor that moved this account's tokens is its swap; anything
// else on the reactors, the same selectors elsewhere, or a fill of someone else's order is not.
import {describe, expect, it} from "vitest";
import type {ChainTransfer, ChainTx} from "@anywalletkit/core";
import {UNISWAPX_FILL_SELECTORS, UNISWAPX_MODULE, UNISWAPX_REACTORS, describeUniswapXActivity, uniswapXProvider} from "../src/provider.js";

const ME = "0x4444444444444444444444444444444444444444";
const FILLER = "0x7777777777777777777777777777777777777777";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const WETH = "0x4200000000000000000000000000000000000006";
const own = new Set([ME.toLowerCase()]);
const paid: ChainTransfer[] = [
  {token: USDC, from: ME, to: FILLER, amount: 1_000_000n, standard: "erc20", symbol: "USDC", decimals: 6},
  {token: WETH, from: FILLER, to: ME, amount: 396_000_000_000_000n, standard: "erc20", symbol: "WETH", decimals: 18},
];
function tx(chain: string, to: string, selector: string, transfers: ChainTransfer[] = paid): ChainTx {
  return {chain, hash: "0xabc", time: 1, status: "confirmed", address: ME, from: FILLER, to, nativeValue: 0n, transfers, call: {to, selector, data: `${selector}${"00".repeat(64)}`}};
}

describe("describeUniswapXActivity", () => {
  it("names a fill through each pinned reactor, by each fill entry point, as the account's swap", () => {
    for (const [id, reactors] of Object.entries(UNISWAPX_REACTORS)) {
      for (const reactor of Object.values(reactors)) {
        for (const selector of UNISWAPX_FILL_SELECTORS) {
          expect(describeUniswapXActivity(tx(`eip155:${id}`, reactor, selector), {own})).toMatchObject({kind: "swap", title: "Swapped USDC → WETH", protocol: UNISWAPX_MODULE, counterparty: reactor});
        }
      }
    }
    expect(describeUniswapXActivity(tx("eip155:8453", UNISWAPX_REACTORS[8453]!.Dutch_V3!, UNISWAPX_FILL_SELECTORS[0]!), {own})!.subtitle).toBe("UniswapX · Base");
    // The provider describes its own fills (the protocol classes and the router delegate to it).
    expect(uniswapXProvider().describeActivity!(tx("eip155:1", UNISWAPX_REACTORS[1]!.Dutch_V2!, UNISWAPX_FILL_SELECTORS[2]!), {own})).toMatchObject({kind: "swap"});
  });

  it("not a UniswapX swap: another contract, another selector, a chain without a reactor, a fill that moved none of the account's tokens", () => {
    const reactor = UNISWAPX_REACTORS[8453]!.Dutch_V3!;
    expect(describeUniswapXActivity(tx("eip155:8453", FILLER, UNISWAPX_FILL_SELECTORS[0]!), {own})).toBeNull();
    expect(describeUniswapXActivity(tx("eip155:8453", reactor, "0x095ea7b3"), {own})).toBeNull();
    expect(describeUniswapXActivity(tx("eip155:137", "0x00000000bAB6E234db8AD638B6A6395b7c499Bc4", UNISWAPX_FILL_SELECTORS[0]!), {own})).toBeNull();
    expect(describeUniswapXActivity(tx("eip155:8453", reactor, UNISWAPX_FILL_SELECTORS[0]!, [{...paid[0]!, from: FILLER, to: "0x5555555555555555555555555555555555555555"}]), {own})).toBeNull();
    expect(describeUniswapXActivity(tx("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", reactor, UNISWAPX_FILL_SELECTORS[0]!), {own})).toBeNull();
  });
});
