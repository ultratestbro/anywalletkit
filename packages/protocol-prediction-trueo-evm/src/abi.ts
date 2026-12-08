// ABIs hand-written from the protocol's sources (github.com/trueo-protocol/trueo-contracts at
// a00730bf: TruthMarketManager.sol, TruthMarket.sol, TruthMarketV2.sol, TruthMarketHook.sol), from
// Yearn's VaultV3.vy 3.0.4 (TYD) and from Uniswap's v4-periphery and Permit2. Only what the
// module reads or calls is listed.
import { parseAbi } from 'viem'

/** TruthMarketManager: the registry views. */
export const MANAGER_ABI = parseAbi([
  'function numberOfActiveMarkets() view returns (uint256)',
  'function getActiveMarketAddress(uint256 index) view returns (address)',
  'function isActiveMarket(address market) view returns (bool)',
  'function paymentToken() view returns (address)',
  'function paused() view returns (bool)',
  'function owner() view returns (address)',
])

/**
 * A market, V1 (`TruthMarket`) or V2 (`TruthMarketV2`): the two share everything but the pool
 * getters. `mint` takes collateral units; `burn` and `redeem` take YES / NO units (18 decimals).
 */
export const MARKET_ABI = parseAbi([
  'struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }',
  'function VERSION() view returns (string)',
  'function getCurrentStatus() view returns (uint8)',
  'function winningPosition() view returns (uint256)',
  'function paymentToken() view returns (address)',
  'function yesToken() view returns (address)',
  'function noToken() view returns (address)',
  'function marketManager() view returns (address)',
  'function marketQuestion() view returns (string)',
  'function marketSource() view returns (string)',
  'function additionalInfo() view returns (string)',
  'function endOfTrading() view returns (uint256)',
  'function createdAt() view returns (uint256)',
  'function paused() view returns (bool)',
  'function yesNoTokenCap() view returns (uint256)',
  'function getUserPosition(address user) view returns (uint256 yesAmount, uint256 noAmount)',
  'function getUserClaimableAmount(address account) view returns (uint256)',
  // V2 only
  'function getPoolKeys() view returns (PoolKey yesPoolKey, PoolKey noPoolKey)',
  'function getPoolIds() view returns (bytes32 yesPoolId, bytes32 noPoolId)',
  'function hookAddress() view returns (address)',
  // V1 only
  'function getPoolAddresses() view returns (address yesPool, address noPool)',
  // writes
  'function mint(uint256 paymentTokenAmount)',
  'function burn(uint256 amount)',
  'function redeem(uint256 amount)',
  'function withdrawFromCanceledMarket()',
])

/** The ERC-20 surface the module uses on USDC, TYD and the YES / NO tokens. */
export const ERC20_ABI = parseAbi([
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function balanceOf(address account) view returns (uint256)',
  'function totalSupply() view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
])

/**
 * TYD: Yearn VaultV3 3.0.4. Vyper compiles one selector per arity; the module always passes
 * `max_loss` explicitly (0), so only the four-argument `redeem` and the two-argument `maxRedeem` /
 * `maxWithdraw` are listed. The three-argument `redeem` would allow any loss.
 */
export const TYD_ABI = parseAbi([
  'function asset() view returns (address)',
  'function apiVersion() view returns (string)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
  'function balanceOf(address account) view returns (uint256)',
  'function totalAssets() view returns (uint256)',
  'function totalSupply() view returns (uint256)',
  'function totalIdle() view returns (uint256)',
  'function totalDebt() view returns (uint256)',
  'function isShutdown() view returns (bool)',
  'function pricePerShare() view returns (uint256)',
  'function convertToAssets(uint256 shares) view returns (uint256)',
  'function previewDeposit(uint256 assets) view returns (uint256)',
  'function previewRedeem(uint256 shares) view returns (uint256)',
  'function maxDeposit(address receiver) view returns (uint256)',
  'function maxWithdraw(address owner, uint256 max_loss) view returns (uint256)',
  'function maxRedeem(address owner, uint256 max_loss) view returns (uint256)',
  'function deposit(uint256 assets, address receiver) returns (uint256)',
  'function redeem(uint256 shares, address receiver, address owner, uint256 max_loss) returns (uint256)',
])

/** Uniswap v4 V4Quoter (not `view`: called through `eth_call`). */
export const QUOTER_ABI = parseAbi([
  'struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }',
  'struct QuoteExactSingleParams { PoolKey poolKey; bool zeroForOne; uint128 exactAmount; bytes hookData; }',
  'function quoteExactInputSingle(QuoteExactSingleParams params) returns (uint256 amountOut, uint256 gasEstimate)',
  'function poolManager() view returns (address)',
])

/** Uniswap v4 StateView. */
export const STATE_VIEW_ABI = parseAbi([
  'function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)',
  'function getLiquidity(bytes32 poolId) view returns (uint128)',
  'function poolManager() view returns (address)',
])

/** TruthMarketHook: the fee rate, the pause flag of a pool and the contracts it calls on a swap. */
export const HOOK_ABI = parseAbi([
  'function feeNumerator() view returns (uint256)',
  'function poolPaused(bytes32 poolId) view returns (bool)',
  'function poolManager() view returns (address)',
  'function swapValidator() view returns (address)',
  'function orderManager() view returns (address)',
  'function feeCollector() view returns (address)',
])

/** Universal Router: the one entry point the module writes (with a deadline) and the linkage getter. */
export const UNIVERSAL_ROUTER_ABI = parseAbi([
  'function execute(bytes commands, bytes[] inputs, uint256 deadline) payable',
  'function poolManager() view returns (address)',
])

/** Permit2 (AllowanceTransfer): the allowance a router spends, and the on-chain way to grant it. */
export const PERMIT2_ABI = parseAbi([
  'function allowance(address owner, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)',
  'function approve(address token, address spender, uint160 amount, uint48 expiration)',
])
