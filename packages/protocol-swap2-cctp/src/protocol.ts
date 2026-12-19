import {SingleProviderSwap2} from "@anywalletkit/protocol-swap2-core/swap2/single";
import type {Swap2Account, Swap2EngineConfig} from "@anywalletkit/protocol-swap2-core/swap2/base";
import {SOLANA_MAINNET, cctp as cctpCfg} from "./config.js";
import {cctpProvider, type CctpProviderConfig} from "./provider.js";

export interface CctpSwap2Config extends Swap2EngineConfig, CctpProviderConfig {}

/** Standalone CCTP swap2: USDC burn-and-mint between EVM chains and Solana (with its RPC), claim via `claimSwap2`. */
export class CctpSwap2Protocol extends SingleProviderSwap2 {
  protected readonly provider;
  private readonly solana: boolean;
  constructor(account: Swap2Account | undefined, config: CctpSwap2Config) {
    super(account, config);
    this.provider = cctpProvider(config);
    this.solana = typeof config.rpcUrls?.[SOLANA_MAINNET] === "string";
  }
  protected override chainSupported(caip2: string): boolean {
    return cctpCfg.supportsChain(caip2, {solana: this.solana});
  }
  protected override pairSupported(fromChain: string, toChain: string): boolean {
    return cctpCfg.supports(fromChain, toChain, {solana: this.solana});
  }
}
