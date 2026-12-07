import {SingleProviderSwap2} from "@anywalletkit/protocol-swap2-core/swap2/single";
import type {Swap2Account, Swap2EngineConfig} from "@anywalletkit/protocol-swap2-core/swap2/base";
import {evmRef, isEvm} from "@anywalletkit/protocol-swap2-core/util";
import {oneInchProvider, type OneInchProviderConfig} from "./provider.js";
import {oneInchChain} from "./router.js";

export interface OneInchSwap2Config extends Swap2EngineConfig, OneInchProviderConfig {}

/** 1inch Classic Swap as a standalone swap2 protocol (same-chain swaps on one account). */
export class OneInchSwap2Protocol extends SingleProviderSwap2 {
  protected readonly provider;
  private readonly _oneInch: OneInchProviderConfig;
  constructor(account: Swap2Account | undefined, config: OneInchSwap2Config) {
    super(account, config);
    this.provider = oneInchProvider(config);
    this._oneInch = config;
  }
  protected override chainSupported(caip2: string): boolean {
    if (!isEvm(caip2)) return false;
    const id = evmRef(caip2);
    return !!oneInchChain(id) && (!this._oneInch.enabledChains || this._oneInch.enabledChains.includes(id)) && !!this._oneInch.rpcUrls?.[id]?.length;
  }
  protected override pairSupported(fromChain: string, toChain: string): boolean {
    return fromChain === toChain && this.chainSupported(fromChain);
  }
}
