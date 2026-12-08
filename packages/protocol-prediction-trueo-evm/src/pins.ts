// Every address this module reads or calls, as a constant. No address comes from a server or
// from a registry lookup at runtime: the only addresses read from the chain are the markets the
// pinned manager lists and the two outcome tokens and pool keys each verified market names.
//
// All pins were read on Base (chain 8453) on 2026-12-08 at block 67,766,413 through two RPC
// operators (base-rpc.publicnode.com, mainnet.base.org) and compared with the protocol's own
// `network_config.json` (github.com/trueo-protocol/trueo-contracts, commit a00730bf) and with
// Sourcify (sourcify.dev, chain 8453). `scripts/verify-live.mjs` repeats every check below.
import type { Address, Hex } from 'viem'

/** Base mainnet: the only chain Trueo is deployed on. */
export const TRUEO_CHAIN_ID = 8453
/** CAIP-2 id of Base. */
export const TRUEO_CHAIN = 'eip155:8453'

/**
 * TruthMarketManager: the registry of markets (`isActiveMarket`, `getActiveMarketAddress`) and the
 * owner of every market it created. An EIP-1967 (UUPS) proxy: its implementation slot named
 * {@link TRUEO_MANAGER_IMPLEMENTATION} on 2026-12-08. Its `owner()` is {@link TRUEO_OWNER_SAFE},
 * which can replace the implementation without a delay.
 */
export const TRUEO_MANAGER: Address = '0x61A98Bef11867c69489B91f340fE545eEfc695d7'
/**
 * The manager's implementation on 2026-12-08: 23,403 bytes, Sourcify exact match
 * (TruthMarketManager, solc 0.8.26). Not checked at runtime (an upgrade does not stop the
 * module); `verify-live` and the module watch report a change.
 */
export const TRUEO_MANAGER_IMPLEMENTATION: Address = '0x7BDaE0709F2ecd07E176822B79206b0B67275999'
/** keccak256 of the implementation's runtime code. */
export const TRUEO_MANAGER_IMPLEMENTATION_CODEHASH: Hex = '0x8f76a4e7aca42954dbf70a406d620b2475434bf49af3d6743cf96041bd2aafa3'
/** `owner()` of the manager: a Safe with threshold 3 of 5 owners (read 2026-12-08), no timelock in front of it. */
export const TRUEO_OWNER_SAFE: Address = '0x303A5c7f55cD8477CAB1A84519638f68344cEA79'

/** One market implementation the manager clones (EIP-1167). */
export interface TrueoMastercopy {
  /** The implementation every clone delegates to. */
  address: Address
  /** `VERSION()` of the implementation. */
  version: '2.0.0' | '1.2.0' | '1.1.0'
  /** `v2`: outcome tokens trade in Uniswap v4 pools. `v1`: Uniswap v3 pools (not traded by this module). */
  kind: 'v2' | 'v1'
  /** keccak256 of the implementation's runtime code. */
  codeHash: Hex
}

/**
 * The market implementations. A market is accepted only when its runtime code is exactly the
 * 45-byte EIP-1167 clone of one of them. None is a proxy: a market's own code cannot change.
 * - 2.0.0 `TruthMarketV2` (20,441 bytes, Sourcify exact match): the manager's current V2 mastercopy.
 * - 1.2.0 `TruthMarket` (20,223 bytes, Sourcify match): the manager's current V1 mastercopy.
 * - 1.1.0 `TruthMarket` (19,997 bytes, Sourcify exact match): the earlier V1 mastercopy; 397 of the
 *   1,512 markets clone it.
 * On 2026-12-08 the 1,512 markets were 759 clones of 2.0.0, 356 of 1.2.0 and 397 of 1.1.0.
 */
export const TRUEO_MASTERCOPIES: readonly TrueoMastercopy[] = Object.freeze([
  Object.freeze({ address: '0x2CA897F98F6a45729968f0057F1fBf88DB3e3409', version: '2.0.0', kind: 'v2', codeHash: '0x0a53a578a12f2b95bc1f4cc63628868dbe728e17253b40041ed2b1fa35687700' }),
  Object.freeze({ address: '0xB7b53c6B219A29aFD8F2EbBeD1ea2B8867eef3d1', version: '1.2.0', kind: 'v1', codeHash: '0x39f4a99116783da98b9990fdc0defca86a5f0c6b08fbb92bb695cb5cde683ef3' }),
  Object.freeze({ address: '0xd511918D3ab9813005ee44F76dA3Bbf1Bc7720e2', version: '1.1.0', kind: 'v1', codeHash: '0xaeec2405f2a43be977b86e13b7d0271039c2e2ba58301bea443a2ac2f797cba4' }),
] as const)

/** One Uniswap v4 hook Trueo's V2 pools use. */
export interface TrueoHook {
  /** The hook contract (not a proxy). */
  address: Address
  /** Trueo's name for the generation (`network_config.json`, `hookGenerations`). */
  version: '2.0.0' | '1.1.0'
  /** keccak256 of the hook's runtime code. */
  codeHash: Hex
  /** `feeNumerator()` on 2026-12-08, in basis points of the swap's output. Read live for every quote. */
  feeBpsAtPin: number
}

/**
 * The `TruthMarketHook` generations (both Sourcify exact match, solc 0.8.26, `poolManager()` =
 * the pinned PoolManager). A pool is traded only when its key names one of them.
 * - 2.0.0 (6,959 bytes): the active one, 77 of the 80 open markets, `feeNumerator()` 80 (0.80 %).
 * - 1.1.0 (6,179 bytes): 3 open markets, `feeNumerator()` 20 (0.20 %).
 * The hook takes its fee from the output of a swap in `afterSwap`, calls its order manager and a
 * swap validator that bounds the tick, and can pause a pool. `DEFAULT_ADMIN_ROLE` of both hooks is
 * held by `0xa9d19Dd30540fB39C8e058E81DaA21FfCcfB4a57`, an address without code (read 2026-12-08):
 * that key can change the fee rate (no cap in the contract), the validator, the order manager and
 * the fee collector at once. The module reads the fee for every quote and refuses above
 * `maxFeeBps`.
 */
export const TRUEO_HOOKS: readonly TrueoHook[] = Object.freeze([
  Object.freeze({ address: '0x3E83479B2276EcFb7C7181F67b5d092d3511e0C4', version: '2.0.0', codeHash: '0x12d18db5b1e6936cbc9f4f09ebd9a1fd4caa1e210826fc0f654060d70d9d60d5', feeBpsAtPin: 80 }),
  Object.freeze({ address: '0x1cFeAD8E66cebC5E51093Dfd247Ad34f841740c4', version: '1.1.0', codeHash: '0x961ef7401b6be9902d85300f8821d42416337d0260bdedc157c1f635eb741a44', feeBpsAtPin: 20 }),
] as const)

/** USDC on Base (Circle's FiatTokenProxy): the asset of TYD and the collateral of 557 V1 markets. 6 decimals. */
export const USDC: Address = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'

/**
 * TYD, "True Yield Dollar": the collateral of 951 markets (76 of the 80 open ones) and the
 * manager's `paymentToken()`. A Yearn V3 vault over USDC, 6 decimals: its runtime code is the
 * 45-byte EIP-1167 clone of {@link YEARN_VAULT_V3}, `apiVersion()` "3.0.4", `asset()` USDC.
 * On 2026-12-08 one TYD was worth 1.051344 USDC, `totalAssets` 1,140,411 USDC, all of it lent to
 * one strategy (`totalIdle` 4 base units; default queue: `0xF115C134…0D9f`, a Yearn strategy over a
 * Morpho vault), `deposit_limit` 100,000,000 USDC, not shut down.
 */
export const TYD: Address = '0xb13CF163d916917d9cD6E836905cA5f12a1dEF4B'
/**
 * Yearn's VaultV3 3.0.4 implementation (VaultV3.vy, 23,754 bytes, Sourcify match), the same
 * address and code hash as on Ethereum, where `protocol-lending-curve-evm` pins it for scrvUSD.
 */
export const YEARN_VAULT_V3: Address = '0xd8063123BBA3B480569244AE66BFE72B6c84b00d'
/** keccak256 of the VaultV3 3.0.4 runtime code. */
export const YEARN_VAULT_V3_CODEHASH: Hex = '0xcf95c532cb05bdfdbcfcb5ade8957e84b69091d0260b667ebc5627ca9efbfd65'
/** `apiVersion()` TYD must answer. */
export const TYD_API_VERSION = '3.0.4'

/** A collateral token this module accepts. */
export interface TrueoCollateral {
  /** The token. */
  token: Address
  /** Symbol the token reports. */
  symbol: 'TYD' | 'USDC'
  /** Base-unit decimals. */
  decimals: 6
}
/** The two collaterals: TYD for any market, USDC only for V1 markets (no V2 market uses it). */
export const TRUEO_COLLATERALS: readonly TrueoCollateral[] = Object.freeze([
  Object.freeze({ token: TYD, symbol: 'TYD', decimals: 6 }),
  Object.freeze({ token: USDC, symbol: 'USDC', decimals: 6 }),
] as const)
/** Decimals of every YES / NO token (`YesNoToken`: OpenZeppelin ERC20 + ERC20Burnable, 18 decimals). */
export const OUTCOME_DECIMALS = 18

/**
 * The Uniswap v4 deployment on Base the module trades through: the same addresses
 * `@anywalletkit/protocol-swap2-uniswap` pins for chain 8453 (`UNISWAP_V4[8453]`, checked there
 * against Uniswap's deployments.json; a test here holds the two tables equal). `poolManager()` of
 * the router, the quoter and the StateView is the PoolManager; the router is the
 * `UniversalRouter#v2.1.2` build (24,380 bytes).
 */
export const TRUEO_UNISWAP = Object.freeze({
  /** Uniswap v4 PoolManager: holds every pool; both hooks are bound to it. */
  poolManager: '0x498581fF718922c3f8e6A244956aF099B2652b2b' as Address,
  /** V4Quoter: `quoteExactInputSingle` through `eth_call`; its answer includes the hook's fee. */
  quoter: '0xE1A6C5803e3c44368b171BD680c7D32dfc92CA47' as Address,
  /** StateView: `getSlot0` of a pool (price, tick). */
  stateView: '0xA3c0c9b65baD0b08107Aa264b0f3dB444b867A71' as Address,
  /** Universal Router 2.1.2: the only contract a trade is sent to. */
  universalRouter: '0xd6145b2D3F379919E8CdEda7B97e37c4b2Ca9c40' as Address,
  /** keccak256 of the router's runtime code on Base. */
  routerCodehash: '0x816c75fe7f6ccf8fe8b14825091e8dff301fe7ffd4b962f89b2981a747facc08' as Hex,
  /** Canonical Permit2: holds the token allowance a trade spends through the router. */
  permit2: '0x000000000022D473030F116dDEE9F6B43aC78BA3' as Address,
})

/**
 * The Universal Router 2.0 build (19,499 bytes, Sourcify match) that trueo.com's own front end
 * calls (seen in mainnet transactions on 2026-12-06). Never called by this module: pinned so
 * `describeActivity` labels a wallet's earlier trades made there. It takes the 2.0 parameter
 * layout, which the 2.1.2 router rejects.
 */
export const TRUEO_LEGACY_ROUTER: Address = '0x6fF5693b99212Da76ad316178A184AB56D299b43'
/** The routers whose `execute` calls `describeActivity` reads: the one this module calls and trueo.com's. */
export const TRUEO_ACTIVITY_ROUTERS: readonly Address[] = Object.freeze([TRUEO_UNISWAP.universalRouter, TRUEO_LEGACY_ROUTER])

/** Multicall3 (canonical address, present on Base): batches the module's reads. */
export const MULTICALL3: Address = '0xcA11bde05977b3631167028862bE2a173976CA11'

/** EIP-1167 runtime code of a clone of `implementation` (45 bytes). */
export const eip1167Code = (implementation: Address): Hex => `0x363d3d373d3d3d363d73${implementation.slice(2).toLowerCase()}5af43d82803e903d91602b57fd5bf3`

/** The mastercopy a 45-byte EIP-1167 clone delegates to, or undefined when `code` is anything else or names an unpinned implementation. */
export function mastercopyOfCode(code: string | undefined | null): TrueoMastercopy | undefined {
  if (typeof code !== 'string') return undefined
  const lower = code.toLowerCase()
  return TRUEO_MASTERCOPIES.find((m) => eip1167Code(m.address) === lower)
}

const lc = (a: string): string => a.toLowerCase()
/** The pinned hook at `address`, or undefined. */
export const hookAt = (address: string): TrueoHook | undefined => TRUEO_HOOKS.find((h) => lc(h.address) === lc(address))
/** The accepted collateral at `token`, or undefined. */
export const collateralAt = (token: string): TrueoCollateral | undefined => TRUEO_COLLATERALS.find((c) => lc(c.token) === lc(token))
