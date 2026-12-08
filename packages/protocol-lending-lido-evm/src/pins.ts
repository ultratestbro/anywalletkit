// Every address this module reads or calls, as a constant. No address comes from a server, an
// indexer or a registry lookup at runtime: the market is chosen by a preset key, and what the
// chain reports is only ever compared with these pins.
//
// All pins were read on Ethereum (chain 1) on 2026-12-08 at block 26,587,131 through three RPC
// operators (ethereum-rpc.publicnode.com, ethereum.reth.rs, rpc.mevblocker.io), which agreed on
// every value, and compared with Lido's own list at docs.lido.fi/lend/deployed-contracts (fetched
// the same day: every address below except the tokens, Multicall3 and the DAO Agent is on it; the
// Agent, wstETH and stETH are on docs.lido.fi/deployed-contracts). Source verification was read
// from Sourcify (sourcify.dev, chain 1) the same day and is stated per contract.
// `scripts/verify-live.mjs` repeats every check below.
import type { Address, Hex } from 'viem'

/** Ethereum mainnet: the only chain with a shipped Lido Lend preset. */
export const LIDO_LEND_CHAIN_ID = 1

/**
 * Runtime code hash of Lido's `OssifiableProxy` (2,018 bytes): all six Lido Lend proxies below
 * carry exactly this code. An EIP-1967 proxy whose admin can replace the implementation, change
 * the admin, or "ossify" the proxy (give the admin up for good). None was ossified on 2026-12-08.
 */
export const LIDO_LEND_PROXY_CODEHASH: Hex = '0x489816a1b58525daf440b9ea0e39235cbee14f6647a47285dad65bda0c0fe056'

/**
 * The Lido DAO Agent (an Aragon app): the EIP-1967 admin of all six proxies on 2026-12-08, so the
 * one account that can replace their code. Never called by the module; pinned so `verify-live` and
 * the module watch report a change of admin.
 */
export const LIDO_DAO_AGENT: Address = '0x3e40D73EB977Dc6a537aF587D48316feE66E9C8c'

/**
 * `LidoLend`, the core: holds every token and every position of every market. A Morpho Blue fork
 * (same user-facing functions and structs) that calls a per-market controller before each action
 * and adds `settle`. Borrower calls (`supplyCollateral`, `borrow`, `repay`, `withdrawCollateral`)
 * go here. `owner()` was `0x85378a1073E8f338e11A97E090E47e2F0FdD3D5a` (`LidoLendOwner`) on the pin date.
 */
export const LIDO_LEND_CORE: Address = '0x026a770badc7126c7252Ef8d407E5b9C56147491'
/** The core's implementation on 2026-12-08: 20,548 bytes, Sourcify `match` (`LidoLend`, solc 0.8.36). */
export const LIDO_LEND_CORE_IMPLEMENTATION: Address = '0xa40Bd2281F54A2D3845F9535b74D2abD946E1911'
/** keccak256 of the core implementation's runtime code. */
export const LIDO_LEND_CORE_IMPLEMENTATION_CODEHASH: Hex = '0xf882bc080060c8f2a619c2cd6a18798243fdc8cec893f757fdf33be6ee253123'

/**
 * `LidoLendERC4626` "Lido Lend WETH (wstETH)", symbol `lendWETHwstETH`, 18 decimals: the ERC-4626
 * vault over the market. Lender calls (`deposit`, `withdraw`, `redeem`, `fallbackExit`) go here.
 * `LIDO_LEND()`, `marketId()`, `controller()` and `asset()` answered the core, the market id, the
 * controller and WETH on the pin date; the module reads them again before every write.
 */
export const LIDO_LEND_VAULT: Address = '0xd8765FA896be3D30A49B9a7d95453E34E2c7A056'
/** The vault's implementation on 2026-12-08: 13,311 bytes, Sourcify `match` (`LidoLendERC4626`). */
export const LIDO_LEND_VAULT_IMPLEMENTATION: Address = '0x8549736900BF3e643D7660E6DfDd09B0FBa2E286'
/** keccak256 of the vault implementation's runtime code. */
export const LIDO_LEND_VAULT_IMPLEMENTATION_CODEHASH: Hex = '0xa62d4eb77ce4b31fcd493c129347ceb31adcb8d7cdc14ffe3c0783cd5bc25d17'

/**
 * `LidoLendMarketController`: the policy the core calls on every action of the market: the supply
 * cap, delayed collateral activation, guardian bans, freeze, pause, and the settlement queue. Only
 * read by the module (`core.marketController(id)` answered it on the pin date).
 */
export const LIDO_LEND_CONTROLLER: Address = '0xCF1B266d320CA9c0d4e13eF2C46465962F040e88'
/**
 * The controller's implementation on 2026-12-08: 24,482 bytes. Not on Sourcify; Blockscout lists
 * it as partially verified (the published source compiles to this code, metadata unconfirmed).
 */
export const LIDO_LEND_CONTROLLER_IMPLEMENTATION: Address = '0x69136Ab2be05194C0b2773f6E2Cb944bCeb1D6b8'
/** keccak256 of the controller implementation's runtime code. */
export const LIDO_LEND_CONTROLLER_IMPLEMENTATION_CODEHASH: Hex = '0x3dd65bcface2718985297052fc6c1a8699f65afdff60b90a03045e2d44179a06'

/**
 * `WstEthRateOracle`: the market's oracle. `price()` is `wstETH.getStETHByWstETH(1e36)`: Lido's
 * own accounting rate with 1 stETH counted as 1 ETH; no market price is involved. `WSTETH()`
 * answered the wstETH below on the pin date. The module compares `price()` with the rate read
 * straight from wstETH before every write.
 */
export const LIDO_LEND_ORACLE: Address = '0x20a078F9940dC05C46De4153D1bCbd54D2b5b151'
/** The oracle's implementation on 2026-12-08: 338 bytes. Not on Sourcify; Blockscout partial. */
export const LIDO_LEND_ORACLE_IMPLEMENTATION: Address = '0xEA67847D37069bF385983c6f58e59dD6011A59a0'
/** keccak256 of the oracle implementation's runtime code. */
export const LIDO_LEND_ORACLE_IMPLEMENTATION_CODEHASH: Hex = '0xffd4001480794d11926736ae241463cd4ecf161e3c4fd6c4a8384c80a211df5a'

/**
 * `IrmRouter`: the `irm` field of the market. It forwards `borrowRate` to the model
 * `marketIrm(id)` names, which its owner (the Agent) or manager can change for a live market
 * without replacing any code. `MORPHO()` answered the core on the pin date.
 */
export const LIDO_LEND_IRM_ROUTER: Address = '0x81B7cC9523B30429110282d90db2fa90ff443d91'
/** The router's implementation on 2026-12-08: 3,764 bytes, Sourcify `match` (`IrmRouter`). */
export const LIDO_LEND_IRM_ROUTER_IMPLEMENTATION: Address = '0x683eA34c29658fb6cDeCc92Eb4B4e7f766979868'
/** keccak256 of the router implementation's runtime code. */
export const LIDO_LEND_IRM_ROUTER_IMPLEMENTATION_CODEHASH: Hex = '0x234c06178f1949759a33dd95b351860a2db9ce81509e02ca7444a07ed3e8a97a'

/**
 * `AdaptiveCurveIrm`: the rate model `IrmRouter.marketIrm(id)` named on the pin date. Not a proxy
 * (3,627 bytes, Sourcify `match`); its curve parameters per market can be replaced by its owner
 * or manager (`applyIrmConfig`). The module reads the live rate for every quote.
 */
export const LIDO_LEND_RATE_MODEL: Address = '0xf6f1565F4fD3d29E6bDAb86764A50BCde381422f'
/** keccak256 of the rate model's runtime code. */
export const LIDO_LEND_RATE_MODEL_CODEHASH: Hex = '0x883a7881d3ca49825fdbfd0c85fed8649517b7445705e6417e99f2b2a90ca3d0'

/**
 * `GuardianSignals`: the registry the controller reads on borrow and collateral actions: bans,
 * flags, suspect reports and the "quorum frontier" (how far the guardians have scanned), which
 * gates collateral activation. `controller.guardianSignals()` answered it on the pin date. One
 * guardian, quorum 1, on 2026-12-08.
 */
export const LIDO_LEND_GUARDIAN_SIGNALS: Address = '0xc8a8CBBF4c55980F85332fD8470DF0fC52d690aC'
/** The registry's implementation on 2026-12-08: 12,526 bytes, Sourcify `match` (`GuardianSignals`). */
export const LIDO_LEND_GUARDIAN_SIGNALS_IMPLEMENTATION: Address = '0x66aFC8Bb3aB2f01127fDdEb05425bAD77923091f'
/** keccak256 of the registry implementation's runtime code. */
export const LIDO_LEND_GUARDIAN_SIGNALS_IMPLEMENTATION_CODEHASH: Hex = '0x759b65fd142cd8ed2bb819ff9ab76f81a60a30f18bce79e1bb057fe2b68a24b4'

/** WETH9 (canonical, 3,124 bytes, not a proxy): the loan token. 18 decimals. */
export const WETH: Address = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2'
/**
 * wstETH (Lido's wrapped stETH, 6,492 bytes, not a proxy): the collateral token, and the source
 * of the oracle's rate (`getStETHByWstETH`). 18 decimals. The same address
 * `@anywalletkit/protocol-staking-lido-evm` pins.
 */
export const WSTETH: Address = '0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0'

/**
 * Id of the WETH / wstETH market: keccak256 of the five market parameters below, ABI-encoded.
 * `core.idToMarketParams(id)` returned exactly these parameters on the pin date, and
 * `core.isSettlementEnabled(id)` was true.
 */
export const LIDO_LEND_WETH_WSTETH_MARKET_ID: Hex = '0xe4af8961b4e5a779b85d8c461be1007e4b78a7933976e0a5f23121682020de29'
/** Liquidation LTV of the market: 98 %, WAD-scaled. A position above it can be liquidated. */
export const LIDO_LEND_WETH_WSTETH_LLTV = 980_000_000_000_000_000n

/** Multicall3 (canonical address): batches the module's reads into one block. */
export const MULTICALL3: Address = '0xcA11bde05977b3631167028862bE2a173976CA11'

/**
 * Lido's own Bundler3 instance (1,365 bytes, not a proxy, no owner): what lend.lido.fi sends
 * native-ETH and stETH actions through. Never called, approved or authorized by this module:
 * pinned so `describeActivity` names a wallet's transactions made on lend.lido.fi.
 */
export const LIDO_LEND_BUNDLER3: Address = '0x0056b888E90a1b783311351B54B782dE5de61e87'
/** keccak256 of the Bundler3 runtime code. */
export const LIDO_LEND_BUNDLER3_CODEHASH: Hex = '0x94f57c1dd1fd8a4d8b095693f49bc71c4c926cba9f5ae01d8e6f3d5cdeac7d66'
/** `EthereumGeneralAdapter1` (13,148 bytes): the adapter Bundler3 bundles call. Labelling only. */
export const LIDO_LEND_GENERAL_ADAPTER: Address = '0x0C6151F0205A6Edf143b42C4f7B4E97a8f099260'
/** keccak256 of the general adapter's runtime code. */
export const LIDO_LEND_GENERAL_ADAPTER_CODEHASH: Hex = '0xd55e084bd2b7768c448709be0e6c6291d94f9cc53b189033a9d5a2c6bd049786'
/** `LidoLendVaultAdapter` (2,179 bytes): the adapter of a bundled fallback exit. Labelling only. */
export const LIDO_LEND_VAULT_ADAPTER: Address = '0xb1A64663B5390Ecf1a582df7e19d0a6753d1B84A'
/** keccak256 of the vault adapter's runtime code. */
export const LIDO_LEND_VAULT_ADAPTER_CODEHASH: Hex = '0xb0306c273145c8fa059e3c7bcdb4afe5a8bd68718fc6aa6d7f39b51e70667701'

/**
 * Storage slot of the controller's per-borrower activation records (a mapping borrower →
 * {dust, activating | start, delay}). The controller has no getter for the start of an
 * activation timer; the module reads it from here only when it decides the guardian fallback (see
 * `getBorrowPosition`), and only trusts the read when the record's dust and activating amounts
 * equal what `positionOf` reports and its start plus delay equals the reported unlock time.
 * Checked on 2026-12-08 against two borrowers with running timers.
 */
export const LIDO_LEND_CONTROLLER_ACTIVATION_SLOT: Hex = '0xbd5646491d2b3833437297922aa91f0ff870eb7884d403e12e64d2b6b5fd3207'

/** A proxy the module pins together with the code behind it. */
export interface LidoLendProxy {
  /** The proxy: the address calls go to. */
  address: Address
  /** keccak256 of the proxy's own runtime code. */
  proxyCodehash: Hex
  /** What the EIP-1967 implementation slot named on the pin date. */
  implementation: Address
  /** keccak256 of that implementation's runtime code. */
  implementationCodehash: Hex
}

/** The five parameters that identify a market on the core. */
export interface LidoLendMarketParams {
  loanToken: Address
  collateralToken: Address
  oracle: Address
  irm: Address
  lltv: bigint
}

/** A token of the market. */
export interface LidoLendToken {
  address: Address
  symbol: string
  decimals: number
}

/** Everything the module needs to know about one market and the contracts behind it. */
export interface LidoLendDeployment {
  /** Preset key of the market. */
  key: string
  /** EVM chain id. */
  chainId: number
  /** Chain name for messages. */
  chainName: string
  core: LidoLendProxy
  vault: LidoLendProxy
  controller: LidoLendProxy
  oracle: LidoLendProxy
  irmRouter: LidoLendProxy
  guardianSignals: LidoLendProxy
  /** The rate model the router routes the market to, and its code hash. */
  rateModel: { address: Address; codehash: Hex }
  /** keccak256 of the ABI-encoded {@link marketParams}. */
  marketId: Hex
  marketParams: LidoLendMarketParams
  /** The token lent and borrowed. */
  loan: LidoLendToken
  /** The collateral token; the oracle's rate is read from it (`getStETHByWstETH`). */
  collateral: LidoLendToken
  /** The vault's share token. */
  share: { symbol: string; decimals: number }
  multicall3: Address
  /** Storage slot of the controller's activation records (see {@link LIDO_LEND_CONTROLLER_ACTIVATION_SLOT}). */
  activationSlot: Hex
  /** Lido's bundler and its adapters: recognised by `describeActivity`, never called. */
  bundler?: { bundler3: Address; generalAdapter: Address; vaultAdapter: Address }
}

const proxy = (address: Address, implementation: Address, implementationCodehash: Hex): LidoLendProxy =>
  Object.freeze({ address, proxyCodehash: LIDO_LEND_PROXY_CODEHASH, implementation, implementationCodehash })

/** The WETH / wstETH market on Ethereum: lend WETH, borrow it against wstETH, LLTV 98 %. */
export const LIDO_LEND_WETH_WSTETH: LidoLendDeployment = Object.freeze({
  key: 'weth-wsteth',
  chainId: LIDO_LEND_CHAIN_ID,
  chainName: 'Ethereum',
  core: proxy(LIDO_LEND_CORE, LIDO_LEND_CORE_IMPLEMENTATION, LIDO_LEND_CORE_IMPLEMENTATION_CODEHASH),
  vault: proxy(LIDO_LEND_VAULT, LIDO_LEND_VAULT_IMPLEMENTATION, LIDO_LEND_VAULT_IMPLEMENTATION_CODEHASH),
  controller: proxy(LIDO_LEND_CONTROLLER, LIDO_LEND_CONTROLLER_IMPLEMENTATION, LIDO_LEND_CONTROLLER_IMPLEMENTATION_CODEHASH),
  oracle: proxy(LIDO_LEND_ORACLE, LIDO_LEND_ORACLE_IMPLEMENTATION, LIDO_LEND_ORACLE_IMPLEMENTATION_CODEHASH),
  irmRouter: proxy(LIDO_LEND_IRM_ROUTER, LIDO_LEND_IRM_ROUTER_IMPLEMENTATION, LIDO_LEND_IRM_ROUTER_IMPLEMENTATION_CODEHASH),
  guardianSignals: proxy(LIDO_LEND_GUARDIAN_SIGNALS, LIDO_LEND_GUARDIAN_SIGNALS_IMPLEMENTATION, LIDO_LEND_GUARDIAN_SIGNALS_IMPLEMENTATION_CODEHASH),
  rateModel: Object.freeze({ address: LIDO_LEND_RATE_MODEL, codehash: LIDO_LEND_RATE_MODEL_CODEHASH }),
  marketId: LIDO_LEND_WETH_WSTETH_MARKET_ID,
  marketParams: Object.freeze({ loanToken: WETH, collateralToken: WSTETH, oracle: LIDO_LEND_ORACLE, irm: LIDO_LEND_IRM_ROUTER, lltv: LIDO_LEND_WETH_WSTETH_LLTV }),
  loan: Object.freeze({ address: WETH, symbol: 'WETH', decimals: 18 }),
  collateral: Object.freeze({ address: WSTETH, symbol: 'wstETH', decimals: 18 }),
  share: Object.freeze({ symbol: 'lendWETHwstETH', decimals: 18 }),
  multicall3: MULTICALL3,
  activationSlot: LIDO_LEND_CONTROLLER_ACTIVATION_SLOT,
  bundler: Object.freeze({ bundler3: LIDO_LEND_BUNDLER3, generalAdapter: LIDO_LEND_GENERAL_ADAPTER, vaultAdapter: LIDO_LEND_VAULT_ADAPTER }),
})

/** The shipped markets by preset key. A market is chosen by key, never by an address. */
export const LIDO_LEND_MARKETS = Object.freeze({ 'weth-wsteth': LIDO_LEND_WETH_WSTETH } as const)
/** Preset key of a shipped market. */
export type LidoLendMarketKey = keyof typeof LIDO_LEND_MARKETS
/** The market used when the config names none. */
export const DEFAULT_LIDO_LEND_MARKET: LidoLendMarketKey = 'weth-wsteth'

/** The six proxies of a deployment with the role each plays, in the order they are checked. */
export const proxiesOf = (d: LidoLendDeployment): ReadonlyArray<readonly [role: LidoLendProxyRole, pin: LidoLendProxy]> => [
  ['core', d.core], ['vault', d.vault], ['controller', d.controller], ['oracle', d.oracle], ['irmRouter', d.irmRouter], ['guardianSignals', d.guardianSignals],
]
/** Role of a pinned proxy. */
export type LidoLendProxyRole = 'core' | 'vault' | 'controller' | 'oracle' | 'irmRouter' | 'guardianSignals'

/** EIP-1967: `bytes32(uint256(keccak256('eip1967.proxy.implementation')) - 1)`. */
export const EIP1967_IMPLEMENTATION_SLOT: Hex = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc'
/** EIP-1967: `bytes32(uint256(keccak256('eip1967.proxy.admin')) - 1)`. */
export const EIP1967_ADMIN_SLOT: Hex = '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103'
