import {SingleProviderSwap2} from "@anywalletkit/protocol-swap2-core/swap2/single";
import type {Swap2Account, Swap2EngineConfig} from "@anywalletkit/protocol-swap2-core/swap2/base";
import {evmRef, isEvm} from "@anywalletkit/protocol-swap2-core/util";
import {veloraProvider, type VeloraProviderConfig} from "./provider.js";
import {veloraChain} from "./router.js";

export interface VeloraSwap2Config extends Swap2EngineConfig, VeloraProviderConfig {}

/** Velora (formerly ParaSwap) as a standalone swap2 protocol (same-chain swaps on one account). */
export class VeloraSwap2Protocol extends SingleProviderSwap2 {
  protected readonly provider;
  private readonly _velora: VeloraProviderConfig;
  constructor(account: Swap2Account | undefined, config: VeloraSwap2Config) {
    super(account, config);
    this.provider = veloraProvider(config);
    this._velora = config;
  }
  protected override chainSupported(caip2: string): boolean {
    if (!isEvm(caip2)) return false;
    const id = evmRef(caip2);
    return !!veloraChain(id) && (!this._velora.enabledChains || this._velora.enabledChains.includes(id)) && !!this._velora.rpcUrls?.[id]?.length;
  }
  protected override pairSupported(fromChain: string, toChain: string): boolean {
    return fromChain === toChain && this.chainSupported(fromChain);
  }
}
