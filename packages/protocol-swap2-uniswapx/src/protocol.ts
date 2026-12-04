import {SingleProviderSwap2} from "@anywalletkit/protocol-swap2-core/swap2/single";
import type {Swap2Account, Swap2EngineConfig} from "@anywalletkit/protocol-swap2-core/swap2/base";
import {evmRef, isEvm} from "@anywalletkit/protocol-swap2-core/util";
import {UNISWAPX_REACTORS, uniswapXProvider, type UniswapXProviderConfig} from "./provider.js";

export interface UniswapXSwap2Config extends Swap2EngineConfig, UniswapXProviderConfig {}

/** UniswapX as a standalone swap2 protocol: gasless same-chain orders on one account (it needs `signTypedData`). */
export class UniswapXSwap2Protocol extends SingleProviderSwap2 {
  protected readonly provider;
  private readonly _uniswapx: UniswapXProviderConfig;
  constructor(account: Swap2Account | undefined, config: UniswapXSwap2Config) {
    super(account, config);
    this.provider = uniswapXProvider(config);
    this._uniswapx = config;
  }
  protected override chainSupported(caip2: string): boolean {
    if (!isEvm(caip2)) return false;
    const id = evmRef(caip2);
    return !!UNISWAPX_REACTORS[id] && (!this._uniswapx.enabledChains || this._uniswapx.enabledChains.includes(id));
  }
  protected override pairSupported(fromChain: string, toChain: string): boolean {
    return fromChain === toChain && this.chainSupported(fromChain);
  }
}

