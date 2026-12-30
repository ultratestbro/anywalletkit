import {SingleProviderSwap2} from "@anywalletkit/protocol-swap2-core/swap2/single";
import type {Swap2Account, Swap2EngineConfig} from "@anywalletkit/protocol-swap2-core/swap2/base";
import {evmRef, isEvm} from "@anywalletkit/protocol-swap2-core/util";
import {okxProvider, type OkxProviderConfig} from "./provider.js";
import {okxChain} from "./router.js";

export interface OkxSwap2Config extends Swap2EngineConfig, OkxProviderConfig {}

/** OKX DEX aggregator as a standalone swap2 protocol (same-chain swaps on one account). */
export class OkxSwap2Protocol extends SingleProviderSwap2 {
  protected readonly provider;
  private readonly _okx: OkxProviderConfig;
  constructor(account: Swap2Account | undefined, config: OkxSwap2Config) {
    super(account, config);
    this.provider = okxProvider(config);
    this._okx = config;
  }
  protected override chainSupported(caip2: string): boolean {
    if (!isEvm(caip2)) return false;
    const id = evmRef(caip2);
    return !!okxChain(id) && (!this._okx.enabledChains || this._okx.enabledChains.includes(id)) && !!this._okx.rpcUrls?.[id]?.length;
  }
  protected override pairSupported(fromChain: string, toChain: string): boolean {
    return fromChain === toChain && this.chainSupported(fromChain);
  }
}
