import {SingleProviderSwap2} from "@anywalletkit/protocol-swap2-core/swap2/single";
import type {Swap2Account, Swap2EngineConfig} from "@anywalletkit/protocol-swap2-core/swap2/base";
import {evmRef, isEvm} from "@anywalletkit/protocol-swap2-core/util";
import {FUSION_PLUS_CHAINS, oneInchFusionPlusProvider, type OneInchFusionPlusProviderConfig} from "./provider.js";

export interface OneInchFusionPlusSwap2Config extends Swap2EngineConfig, OneInchFusionPlusProviderConfig {}

/**
 * 1inch Fusion+ as a standalone swap2 protocol: gasless EVM → EVM orders from one account (it needs `signTypedData`).
 * The secret is drawn on the device and kept in `store` (the app's secure storage); `getSwap2Status` hands it out once
 * both escrows are proven over `rpcUrls`, so keep polling until the swap is final, after an app restart too.
 */
export class OneInchFusionPlusSwap2Protocol extends SingleProviderSwap2 {
  protected readonly provider;
  private readonly _fusionPlus: OneInchFusionPlusProviderConfig;
  constructor(account: Swap2Account | undefined, config: OneInchFusionPlusSwap2Config) {
    super(account, config);
    this.provider = oneInchFusionPlusProvider(config);
    this._fusionPlus = config;
  }
  protected override chainSupported(caip2: string): boolean {
    if (!isEvm(caip2)) return false;
    const id = evmRef(caip2);
    return !!FUSION_PLUS_CHAINS[id] && (!this._fusionPlus.enabledChains || this._fusionPlus.enabledChains.includes(id));
  }
  protected override pairSupported(fromChain: string, toChain: string): boolean {
    return fromChain !== toChain && this.chainSupported(fromChain) && this.chainSupported(toChain);
  }
}
