import {SingleProviderSwap2} from "@anywalletkit/protocol-swap2-core/swap2/single";
import type {Swap2Account, Swap2EngineConfig} from "@anywalletkit/protocol-swap2-core/swap2/base";
import {evmRef, isEvm} from "@anywalletkit/protocol-swap2-core/util";
import {nordsternChain} from "./pins.js";
import {nordsternProvider, type NordsternProviderConfig} from "./provider.js";

export interface NordsternSwap2Config extends Swap2EngineConfig, NordsternProviderConfig {}

/**
 * Nordstern as a standalone swap2 protocol (same-chain swaps on one account). On its own it has no second opinion on
 * the price: hold every swap to a `minAmountOut` from a source you trust, or run it inside the router next to other
 * providers (see the README, "What this module trusts").
 */
export class NordsternSwap2Protocol extends SingleProviderSwap2 {
  protected readonly provider;
  private readonly _nordstern: NordsternProviderConfig;
  constructor(account: Swap2Account | undefined, config: NordsternSwap2Config) {
    super(account, config);
    this.provider = nordsternProvider(config);
    this._nordstern = config;
  }
  protected override chainSupported(caip2: string): boolean {
    if (!isEvm(caip2)) return false;
    const id = evmRef(caip2);
    return !!nordsternChain(id) && (!this._nordstern.enabledChains || this._nordstern.enabledChains.includes(id)) && !!this._nordstern.rpcUrls?.[id]?.length;
  }
  protected override pairSupported(fromChain: string, toChain: string): boolean {
    return fromChain === toChain && this.chainSupported(fromChain);
  }
}
