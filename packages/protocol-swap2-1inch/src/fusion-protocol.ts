import {SingleProviderSwap2} from "@anywalletkit/protocol-swap2-core/swap2/single";
import type {Swap2Account, Swap2EngineConfig} from "@anywalletkit/protocol-swap2-core/swap2/base";
import {evmRef, isEvm} from "@anywalletkit/protocol-swap2-core/util";
import {FUSION_SETTLEMENTS, oneInchFusionProvider, type OneInchFusionProviderConfig} from "./fusion-provider.js";
import {oneInchChain} from "./router.js";

export interface OneInchFusionSwap2Config extends Swap2EngineConfig, OneInchFusionProviderConfig {}

/** 1inch Fusion as a standalone swap2 protocol: gasless same-chain orders on one account (it needs `signTypedData`). */
export class OneInchFusionSwap2Protocol extends SingleProviderSwap2 {
  protected readonly provider;
  private readonly _fusion: OneInchFusionProviderConfig;
  constructor(account: Swap2Account | undefined, config: OneInchFusionSwap2Config) {
    super(account, config);
    this.provider = oneInchFusionProvider(config);
    this._fusion = config;
  }
  protected override chainSupported(caip2: string): boolean {
    if (!isEvm(caip2)) return false;
    const id = evmRef(caip2);
    return !!oneInchChain(id) && !!FUSION_SETTLEMENTS[id]?.length && (!this._fusion.enabledChains || this._fusion.enabledChains.includes(id));
  }
  protected override pairSupported(fromChain: string, toChain: string): boolean {
    return fromChain === toChain && this.chainSupported(fromChain);
  }
}
