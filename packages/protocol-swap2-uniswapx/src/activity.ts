/**
 * Activity recognition for UniswapX. The account sends no transaction for a swap (it signs an order); what shows up
 * in its history is the filler's fill: a call to one of the pinned reactors (`execute`, `executeWithCallback`,
 * `executeBatch`, `executeBatchWithCallback`) in which this account paid the input and was paid the output →
 * `swap`, "Swapped A → B" from the account's own net transfers. A fill that moved none of the account's tokens is
 * not labelled (it is another swapper's order in the same batch, or failed).
 *
 * The Permit2 approval the swap needed is not labelled here: Permit2 allowances are shared with 0x and other apps, so
 * an approval to Permit2 does not say which of them it was for (the approvals module names it as a Permit2 approval).
 */
import type {ActivityItem, ChainTx, DescribeActivityContext} from "@anywalletkit/core";
import {chainLabel, describeSwapLike, matchesCall, ownerAssets} from "@anywalletkit/protocol-swap2-core/activity";
import {evmRef, isEvm} from "@anywalletkit/protocol-swap2-core/util";
import {UNISWAPX_REACTORS} from "./reactors.js";

export const UNISWAPX_MODULE = "@anywalletkit/protocol-swap2-uniswapx";
/** The reactors' fill entry points (BaseReactor): `execute`, `executeWithCallback`, `executeBatch`, `executeBatchWithCallback`. */
export const UNISWAPX_FILL_SELECTORS = Object.freeze(["0x3f62192e", "0x0d335884", "0x0d7a16c3", "0x13fb72c7"]);

export function describeUniswapXActivity(tx: ChainTx, ctx: DescribeActivityContext): ActivityItem | null {
  if (!isEvm(tx.chain)) return null;
  const reactors = Object.values(UNISWAPX_REACTORS[evmRef(tx.chain)] ?? {});
  if (!reactors.length || !matchesCall(tx, reactors, UNISWAPX_FILL_SELECTORS)) return null;
  const {assetsIn, assetsOut} = ownerAssets(tx, ctx);
  if (!assetsIn.length && !assetsOut.length) return null;
  return describeSwapLike(tx, ctx, {protocol: UNISWAPX_MODULE, subtitle: `UniswapX · ${chainLabel(tx.chain)}`, kind: "swap"});
}
