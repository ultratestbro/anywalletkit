/**
 * Activity recognition for 1inch: a swap call to Aggregation Router V6 on a chain the module serves → `swap`,
 * "Swapped A → B" from the owner's net transfers. Every router swap entry point is labeled (`swap`, `unoswap*`,
 * `ethUnoswap*`, `clipperSwap*`), also those this module never builds itself: a swap the user made on 1inch elsewhere
 * is still a 1inch swap in the history. Limit Order Protocol fills are not swaps of this account's making.
 */
import type {ActivityItem, ChainTx, DescribeActivityContext} from "@anywalletkit/core";
import {chainLabel, describeSwapLike, matchesCall} from "@anywalletkit/protocol-swap2-core/activity";
import {evmRef, isEvm} from "@anywalletkit/protocol-swap2-core/util";
import {ONEINCH_REFUSED_SELECTORS, ONEINCH_SWAP_SELECTOR, ONEINCH_UNOSWAP_SELECTORS, oneInchChain, oneInchRouter} from "./router.js";

export const ONEINCH_MODULE = "@anywalletkit/protocol-swap2-1inch";

/** The router's swap entry points: `swap()` and the unoswap / clipper families. */
export const ONEINCH_SWAP_SELECTORS: readonly string[] = Object.freeze([
  ONEINCH_SWAP_SELECTOR,
  ...Object.keys(ONEINCH_UNOSWAP_SELECTORS),
  ...Object.entries(ONEINCH_REFUSED_SELECTORS).filter(([, name]) => /^clipperSwap/.test(name)).map(([sel]) => sel),
]);

export function describeOneInchActivity(tx: ChainTx, ctx: DescribeActivityContext): ActivityItem | null {
  if (!isEvm(tx.chain) || !oneInchChain(evmRef(tx.chain))) return null;
  // Only the chain's pinned router: on Robinhood Chain, which this module pins, the canonical address holds another
  // owner's contract.
  if (!matchesCall(tx, [oneInchRouter(evmRef(tx.chain))!], ONEINCH_SWAP_SELECTORS)) return null;
  return describeSwapLike(tx, ctx, {protocol: ONEINCH_MODULE, subtitle: `1inch · ${chainLabel(tx.chain)}`, kind: "swap"});
}
