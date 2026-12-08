// The ABI fragments this module uses, written by hand from the deployed contracts' interfaces
// (function and error signatures as the verified ABIs list them). Only what the module reads,
// calls or decodes is here.
import { parseAbi } from 'viem'

const MARKET_PARAMS = 'struct MarketParams { address loanToken; address collateralToken; address oracle; address irm; uint256 lltv; }'

/** The core (`LidoLend`): the Morpho Blue surface the module uses, plus the fork's two getters. */
export const CORE_ABI = parseAbi([
  MARKET_PARAMS,
  'function supply(MarketParams marketParams, uint256 assets, uint256 shares, address onBehalf, bytes data) returns (uint256 assetsSupplied, uint256 sharesSupplied)',
  'function withdraw(MarketParams marketParams, uint256 assets, uint256 shares, address onBehalf, address receiver) returns (uint256 assetsWithdrawn, uint256 sharesWithdrawn)',
  'function borrow(MarketParams marketParams, uint256 assets, uint256 shares, address onBehalf, address receiver) returns (uint256 assetsBorrowed, uint256 sharesBorrowed)',
  'function repay(MarketParams marketParams, uint256 assets, uint256 shares, address onBehalf, bytes data) returns (uint256 assetsRepaid, uint256 sharesRepaid)',
  'function supplyCollateral(MarketParams marketParams, uint256 assets, address onBehalf, bytes data)',
  'function withdrawCollateral(MarketParams marketParams, uint256 assets, address onBehalf, address receiver)',
  'function setAuthorization(address authorized, bool newIsAuthorized)',
  'function position(bytes32 id, address user) view returns (uint256 supplyShares, uint128 borrowShares, uint128 collateral)',
  'function market(bytes32 id) view returns (uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee)',
  'function idToMarketParams(bytes32 id) view returns (address loanToken, address collateralToken, address oracle, address irm, uint256 lltv)',
  'function marketController(bytes32 id) view returns (address)',
  'function isSettlementEnabled(bytes32 id) view returns (bool)',
])

/** The vault (`LidoLendERC4626`): ERC-4626, its wiring getters and the fallback exit. */
export const VAULT_ABI = parseAbi([
  'function LIDO_LEND() view returns (address)',
  'function marketId() view returns (bytes32)',
  'function controller() view returns (address)',
  'function asset() view returns (address)',
  'function totalAssets() view returns (uint256)',
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address account) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 value) returns (bool)',
  'function convertToAssets(uint256 shares) view returns (uint256)',
  'function maxDeposit(address receiver) view returns (uint256)',
  'function maxWithdraw(address owner) view returns (uint256)',
  'function maxRedeem(address owner) view returns (uint256)',
  'function previewDeposit(uint256 assets) view returns (uint256)',
  'function previewWithdraw(uint256 assets) view returns (uint256)',
  'function previewRedeem(uint256 shares) view returns (uint256)',
  'function deposit(uint256 assets, address receiver) returns (uint256 shares)',
  'function mint(uint256 shares, address receiver) returns (uint256 assets)',
  'function withdraw(uint256 assets, address receiver, address owner) returns (uint256 shares)',
  'function redeem(uint256 shares, address receiver, address owner) returns (uint256 assets)',
  'function fallbackExit(uint256 shares, address receiver, address owner, uint256 maxIterations) returns (uint256 sharesBurned, uint256 loanAssets, uint256 collateralSeized, uint256 debtCanceled)',
])

/** The controller (`LidoLendMarketController`): read only. */
export const CONTROLLER_ABI = parseAbi([
  'struct ActivationConfig { uint40 minActivationDelay; uint40 maxActivationDelay; uint128 maxDelayInflow; uint128 minDepositAmount; uint40 activatingLockDuration; uint128 minActivationAmount; uint40 maxGuardiansQuorumDelay; uint40 delayPerStrike; uint40 delayPerSuspect; }',
  'struct SettlementConfig { uint16 sliceFloorBps; uint96 sliceFloorAssets; uint96 fullCutBelowCollateral; uint16 ltvStepBps; }',
  'struct BorrowerPosition { uint256 active; uint256 activating; uint256 dust; uint256 unlockTime; uint256 flagCount; bool banned; uint256 debtAssets; uint256 settlementLtv; bool isNextToSettle; uint256 personalSliceAssets; uint256 queueRootSliceAssets; }',
  'function LIDO_LEND() view returns (address)',
  'function marketId() view returns (bytes32)',
  'function guardianSignals() view returns (address)',
  'function supplyCap() view returns (uint256)',
  'function isFrozen() view returns (bool)',
  'function isPaused() view returns (bool)',
  'function getResumeSinceTimestamp() view returns (uint256)',
  'function hasBadDebt() view returns (bool)',
  'function maxDeposit() view returns (uint256)',
  'function maxWithdrawableAssets(address supplier) view returns (uint256)',
  'function collateralActivationConfig() view returns (ActivationConfig)',
  'function settlementConfig() view returns (SettlementConfig)',
  'function currentInflow() view returns (uint256)',
  'function currentActivationDelay(uint256 inflowIncrement) view returns (uint256)',
  'function hasInstantActivation(address caller) view returns (bool)',
  'function positionOf(address borrower) view returns (BorrowerPosition)',
])

/** The guardian registry (`GuardianSignals`): read only. */
export const GUARDIAN_SIGNALS_ABI = parseAbi([
  'struct GuardiansOpinion { bool banned; uint256 strikeCount; uint256 suspectCount; uint256 suspectExpiryTimestamp; uint256 quorumFrontierTimestamp; }',
  'function getOpinion(bytes32 marketId, address account) view returns (GuardiansOpinion)',
  'function isBanned(bytes32 marketId, address account) view returns (bool)',
  'function getQuorum() view returns (uint256)',
  'function getGuardianCount() view returns (uint256)',
  'function getQuorumFrontier() view returns (uint40)',
])

/** The oracle (`WstEthRateOracle`) and the rate it must equal on the collateral token. */
export const ORACLE_ABI = parseAbi([
  'function price() view returns (uint256)',
  'function WSTETH() view returns (address)',
])
export const WSTETH_RATE_ABI = parseAbi(['function getStETHByWstETH(uint256 wstETHAmount) view returns (uint256)'])

/** The rate router (`IrmRouter`) and the model behind it. */
export const IRM_ABI = parseAbi([
  MARKET_PARAMS,
  'struct Market { uint128 totalSupplyAssets; uint128 totalSupplyShares; uint128 totalBorrowAssets; uint128 totalBorrowShares; uint128 lastUpdate; uint128 fee; }',
  'function MORPHO() view returns (address)',
  'function marketIrm(bytes32 id) view returns (address)',
  'function borrowRateView(MarketParams marketParams, Market market) view returns (uint256)',
])

/** ERC-20 calls on WETH and wstETH. */
export const ERC20_ABI = parseAbi([
  'function balanceOf(address account) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
])

/** Multicall3 block reads, so every batch knows the block it was answered at. */
export const MULTICALL3_BLOCK_ABI = parseAbi([
  'function getCurrentBlockTimestamp() view returns (uint256 timestamp)',
  'function getBlockNumber() view returns (uint256 blockNumber)',
])

/**
 * Lido's Bundler3 and the adapter calls lend.lido.fi puts into a bundle. Decoded by
 * `describeActivity` only; the module never builds these calls.
 */
export const BUNDLER3_ABI = parseAbi([
  'struct Call { address to; bytes data; uint256 value; bool skipRevert; bytes32 callbackHash; }',
  'function multicall(Call[] bundle) payable',
])
export const ADAPTER_ABI = parseAbi([
  MARKET_PARAMS,
  'function erc4626Deposit(address vault, uint256 assets, uint256 maxSharePriceE27, address receiver)',
  'function erc4626Mint(address vault, uint256 shares, uint256 maxSharePriceE27, address receiver)',
  'function erc4626Redeem(address vault, uint256 shares, uint256 minSharePriceE27, address receiver, address owner)',
  'function erc4626Withdraw(address vault, uint256 assets, uint256 minSharePriceE27, address receiver, address owner)',
  'function morphoSupplyCollateral(MarketParams marketParams, uint256 assets, address onBehalf, bytes data)',
  'function morphoBorrow(MarketParams marketParams, uint256 assets, uint256 shares, uint256 minSharePriceE27, address receiver)',
  'function morphoRepay(MarketParams marketParams, uint256 assets, uint256 shares, uint256 maxSharePriceE27, address onBehalf, bytes data)',
  'function morphoWithdrawCollateral(MarketParams marketParams, uint256 assets, address receiver)',
  'function fallbackExit(address vault, uint256 shares, uint256 maxIterations, address receiver, uint256 minExitAssets, uint256 minSharesBurned)',
  'function wrapNative(uint256 amount, address receiver)',
  'function unwrapNative(uint256 amount, address receiver)',
  'function wrapStEth(uint256 amount, address receiver)',
  'function unwrapStEth(uint256 amount, address receiver)',
])
