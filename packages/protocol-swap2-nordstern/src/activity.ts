/**
 * Activity recognition for Nordstern: an `IceCreamSwap()` call sent straight to the chain's pinned router → `swap`,
 * "Swapped A → B" from the owner's net transfers. A swap that reaches the router through another protocol's contract
 * (LI.FI, Relay, a CoW settlement) is that protocol's transaction, not this module's.
 */
import type {ActivityItem, ChainTx, DescribeActivityContext} from "@anywalletkit/core";
import {chainLabel, describeSwapLike, matchesCall} from "@anywalletkit/protocol-swap2-core/activity";
import {evmRef, isEvm} from "@anywalletkit/protocol-swap2-core/util";
import {NORDSTERN_SWAP_SELECTOR, nordsternChain} from "./pins.js";

export const NORDSTERN_MODULE = "@anywalletkit/protocol-swap2-nordstern";

export function describeNordsternActivity(tx: ChainTx, ctx: DescribeActivityContext): ActivityItem | null {
  if (!isEvm(tx.chain)) return null;
  // The router of this chain only: the same address is another contract elsewhere.
  const chain = nordsternChain(evmRef(tx.chain));
  if (!chain) return null;
  if (!matchesCall(tx, [chain.router], [NORDSTERN_SWAP_SELECTOR])) return null;
  return describeSwapLike(tx, ctx, {protocol: NORDSTERN_MODULE, subtitle: `Nordstern · ${chainLabel(tx.chain)}`, kind: "swap"});
}
