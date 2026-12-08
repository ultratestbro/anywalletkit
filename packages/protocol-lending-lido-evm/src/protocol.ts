import {
  InsufficientFundsError, NetworkError, bigintToNumber,
  type BorrowOptions, type IWalletAccount, type IWalletAccountReadOnly, type LendingQuote, type LendingResult, type RepayOptions, type SupplyOptions, type WithdrawOptions,
} from '@anywalletkit/core'
import { decodeFunctionResult, encodeAbiParameters, getAddress, hexToBigInt, isAddress, keccak256, toHex, type Address, type Hex } from 'viem'
import { CONTROLLER_ABI, CORE_ABI, ERC20_ABI, GUARDIAN_SIGNALS_ABI, IRM_ABI, ORACLE_ABI, VAULT_ABI } from './abi.js'
import { FALLBACK_GAS, LidoLendBase, toAmount, type LidoLendConfig, type LidoLendProof, type Read, type ReadBlock, type Tx } from './base.js'
import { LidoLendError, LidoLendRefusalError, type LidoLendPinIssue } from './errors.js'
import {
  WAD, accrue, borrowCapacity, collateralValue, compounded, depositOutcome, liquidationPrice, maturityNeedsStart, maturityOf, maxDebt, rateToApyPct, ratio,
  supplyApyPct, toAssetsUp, toSharesDown, toSharesUp, withdrawCollateralBounds, withdrawCollateralOutcome,
  type DepositBucket, type MarketState, type MaturityState,
} from './math.js'
import type { LidoLendMarketParams, LidoLendToken } from './pins.js'

/** `repay({ amount: 'max' })` approves the debt plus the interest of this many seconds, then revokes what is left. */
export const REPAY_MAX_HEADROOM_SECONDS = 3600n
/** `maxBorrow`, `maxWithdrawCollateral` and a collateral withdrawal from a position with debt leave room for this many seconds of interest. */
export const INTEREST_HEADROOM_SECONDS = 3600n
/** A fallback exit is refused when its proof pays, at the oracle rate, less than the burned shares' worth minus this many basis points. */
export const FALLBACK_EXIT_VALUE_TOLERANCE_BPS = 1n
/** The most settlement steps a caller may ask of one fallback exit (0 = the vault's default of 50). */
export const MAX_FALLBACK_ITERATIONS = 200
const MAX_UINT256 = (1n << 256n) - 1n
const MASK_128 = (1n << 128n) - 1n

/** The controller's collateral activation parameters. Amounts in collateral base units, durations in seconds. */
export interface LidoLendActivationConfig {
  /** Activation delay when the market saw no recent collateral inflow. */
  minActivationDelay: bigint
  /** Activation delay when recent inflow reaches `maxDelayInflow`. */
  maxActivationDelay: bigint
  maxDelayInflow: bigint
  /** The least a single collateral deposit may be. */
  minDepositAmount: bigint
  /** How long, from the timer's start, activating collateral cannot be withdrawn (0 = never locked). */
  activatingLockDuration: bigint
  /** Below this a position's collateral is "dust": not timed, not borrowable. Also the least active collateral a position with debt may keep. */
  minActivationAmount: bigint
  /** After this long since the timer's start, maturity no longer needs the guardians (0 = it never does). */
  maxGuardiansQuorumDelay: bigint
  /** Extra delay per guardian flag on the account. */
  delayPerStrike: bigint
  /** Extra delay per active suspect report on the account. */
  delayPerSuspect: bigint
  /** The market's recent collateral inflow, decayed to now. */
  currentInflow: bigint
}

/** How much of the riskiest borrower's debt one settlement step may cancel. */
export interface LidoLendSettlementConfig {
  sliceFloorBps: number
  sliceFloorAssets: bigint
  fullCutBelowCollateral: bigint
  ltvStepBps: number
}

/** The market now. Amounts in base units; times in Unix seconds. */
export interface LidoLendMarket {
  /** Preset key. */
  key: string
  chainId: number
  id: Hex
  params: LidoLendMarketParams
  loan: LidoLendToken
  collateral: LidoLendToken
  /** The lenders' vault and its totals. */
  vault: { address: Address; symbol: string; decimals: number; totalAssets: bigint; totalSupply: bigint }
  /** Liquidation LTV as a fraction (0.98). */
  lltv: number
  /** Oracle price: loan base units per collateral base unit, times 1e36. */
  price: bigint
  /** The core's totals with interest accrued to the block's timestamp. */
  state: MarketState
  /** Loan tokens free to withdraw or borrow. */
  liquidity: bigint
  utilization: number
  /** Per-second borrow rate, WAD. */
  borrowRate: bigint
  /** Borrow APY in percent. */
  borrowApy: number
  /** Lender APY in percent, after the market fee. */
  supplyApy: number
  /** The market's fee on interest, as a fraction. */
  fee: number
  /** Ceiling on the total supplied; 0 = none. */
  supplyCap: bigint
  /** Loan tokens the market still accepts; null without a cap; 0 while paused. */
  supplyRoom: bigint | null
  /** Every action reverts while paused, repayment and withdrawal included. */
  isPaused: boolean
  /** When the pause ends; null when not paused or paused without an end. */
  pausedUntil: bigint | null
  pausedIndefinitely: boolean
  /** Frozen: no new borrowing, no collateral maturation, no collateral withdrawal while debt remains. */
  isFrozen: boolean
  /** The riskiest borrower owes more than its collateral is worth: settlement (the fallback exit's second leg) reverts. */
  hasBadDebt: boolean
  activation: LidoLendActivationConfig
  settlement: LidoLendSettlementConfig
  /** The guardians whose scan gates collateral activation: how many, their quorum, and the timestamp they have scanned to. */
  guardians: { count: number; quorum: number; frontier: bigint }
  /** The block the market was read at. */
  block: ReadBlock
  /** Differences between the chain and this module's pins; empty when there are none. */
  pinIssues: LidoLendPinIssue[]
}

/** A lender's position in the vault. */
export interface LidoLendLendPosition {
  address: Address
  /** Vault shares held. */
  shares: bigint
  /** What the shares are worth in the loan token (`previewRedeem`). */
  assets: bigint
  /** Loan tokens `withdraw` can pay now (`maxWithdraw`): the position, capped by the market's free liquidity; 0 while paused. */
  withdrawable: bigint
  /** Shares `withdraw({ amount: 'max' })` can redeem now (`maxRedeem`). */
  redeemableShares: bigint
  /** The part of `assets` only `fallbackExit` can service now (it may be paid in the collateral token). */
  fallbackOnly: bigint
  /** Loan tokens in the wallet. */
  walletBalance: bigint
  block: ReadBlock
}

/** A borrower's position. Amounts in base units; times in Unix seconds. */
export interface LidoLendBorrowPosition {
  address: Address
  /** All collateral the position holds on the core. */
  collateral: bigint
  /** Collateral that counts for borrowing on the borrower's next action (activating collateral that has matured included). */
  active: bigint
  /** Collateral still inside the activation timer. */
  activating: bigint
  /** Collateral under the activation threshold: withdrawable, not borrowable. */
  dust: bigint
  /** What the controller has stored; `activating` stays there after it has matured, until the borrower's next action. */
  stored: { active: bigint; activating: bigint; dust: bigint }
  /** State of the activation timer (see {@link MaturityState}). */
  maturity: MaturityState
  /** When activating collateral can mature at the earliest; null without a timer or for a banned account. */
  unlockTime: bigint | null
  /** When it matures even if the guardians never scan past `unlockTime`; null when that time could not be read or does not apply. */
  guardianFallbackTime: bigint | null
  /** Debt in loan base units with interest to the block, rounded up. */
  debt: bigint
  borrowShares: bigint
  /** Loan-token value of all collateral at the oracle price. */
  collateralValue: bigint
  /** debt / collateralValue; 0 without debt. */
  ltv: number
  /** (collateralValue × LLTV) / debt; Infinity without debt. At 1.0 the position can be liquidated. */
  healthFactor: number
  /** Oracle price (1e36 scale) at which the position can be liquidated; null without debt. */
  liquidationPrice: bigint | null
  /** The guardians have banned the account: it cannot borrow and its collateral does not mature. */
  banned: boolean
  /** Guardian flags on the account. */
  flagCount: number
  /** A lender's fallback exit would cut this position first. */
  isNextToSettle: boolean
  /** The most debt one such cut may cancel now (collateral of equal oracle value is taken). */
  settlementCut: bigint
  /** The borrower's own settlement target LTV (WAD), 0 when unset. */
  settlementLtv: bigint
  /** The most that can be borrowed now: active collateral × LLTV less the debt (with room for an hour of its interest), capped by liquidity; 0 while paused, frozen or banned. Borrowing all of it puts the position at the liquidation threshold. */
  maxBorrow: bigint
  /** The most collateral a withdrawal can take now (with debt: leaving room for an hour of interest). */
  maxWithdrawCollateral: bigint
  /** The least a withdrawal must take: all collateral that is not active yet, when there is any and it is not locked. */
  minWithdrawCollateral: bigint
  /** Collateral tokens in the wallet. */
  walletCollateral: bigint
  /** Loan tokens in the wallet. */
  walletLoan: bigint
  block: ReadBlock
}

/** What a collateral deposit of some amount would wait. */
export interface LidoLendActivationEstimate {
  /** Where the deposit lands: `dust` (not timed), `activating` (timed) or `active` (an instantly activated caller). */
  bucket: DepositBucket
  /** Seconds from now until the activating collateral can mature; null when the deposit starts no timer, or the account is banned (its collateral never matures). */
  delay: bigint | null
  /** The same as a time; null in the same cases. */
  unlockTime: bigint | null
  /** The deposit pushes out the unlock time of collateral that is already activating. */
  restartsTimer: boolean
}

export interface LidoLendSupplyOptions extends Omit<SupplyOptions, 'token'> { token?: string }
export interface LidoLendWithdrawOptions extends Omit<WithdrawOptions, 'token' | 'amount'> { token?: string; amount: bigint | number | 'max' }
export interface LidoLendBorrowOptions extends Omit<BorrowOptions, 'token'> { token?: string }
export interface LidoLendRepayOptions extends Omit<RepayOptions, 'token' | 'amount'> { token?: string; amount: bigint | number | 'max' }
export interface LidoLendSupplyCollateralOptions { token?: string; amount: bigint | number }
export interface LidoLendWithdrawCollateralOptions { token?: string; amount: bigint | number | 'max' }
export interface LidoLendFallbackExitOptions {
  /** Vault shares to exit with, or `'max'` for all of them. */
  shares: bigint | number | 'max'
  /** Refuse when the proof pays less of the loan token than this. */
  minLoanAssets?: bigint | number
  /** Refuse when the proof burns fewer shares than this (a partial exit). */
  minSharesBurned?: bigint | number
  /** Settlement steps at most (default 0 = the vault's own default, 50). */
  maxIterations?: number
}

/** What `supply` would do; nothing is signed. */
export interface LidoLendSupplyQuote extends LendingQuote {
  /** Loan tokens deposited. */
  amount: bigint
  /** Vault shares minted (`previewDeposit`). */
  shares: bigint
  /** Approval transactions sent first (0 or 1). */
  approvals: number
  proven: LidoLendProof
}
export interface LidoLendSupplyResult extends LendingResult { amount: bigint; shares: bigint; approveHashes: string[] }

/** What `withdraw` would do, proven with `eth_call`. */
export interface LidoLendWithdrawQuote extends LendingQuote {
  /** Loan tokens paid out. */
  assets: bigint
  /** Vault shares burned. */
  shares: bigint
  /** False when shares remain in the vault afterwards. */
  complete: boolean
  /** Differences between the chain and the pins, when there are any. */
  warnings: string[]
}
export interface LidoLendWithdrawResult extends LidoLendWithdrawQuote { hash: string }

/** What `fallbackExit` would do, as the vault itself answered in `eth_call`. */
export interface LidoLendFallbackExitQuote extends LendingQuote {
  /** Shares asked for. */
  shares: bigint
  /** Shares the exit burns; fewer than `shares` when it can only be serviced in part. */
  sharesBurned: bigint
  /** Loan tokens paid from the market's liquidity. */
  loanAssets: bigint
  /** Collateral tokens paid for the rest: taken from borrowers whose debt the exit cancels, at the oracle rate. */
  collateralSeized: bigint
  /** Loan-token value of `collateralSeized` at the oracle price. */
  collateralValue: bigint
  /** Borrower debt cancelled against the vault's supply. */
  debtCanceled: bigint
  /** True when every share asked for is burned. */
  complete: boolean
  warnings: string[]
}
export interface LidoLendFallbackExitResult extends LidoLendFallbackExitQuote { hash: string }

export interface LidoLendSupplyCollateralQuote extends LendingQuote, LidoLendActivationEstimate {
  amount: bigint
  approvals: number
  proven: LidoLendProof
  /** What the wallet should tell the user: a restarted timer, dust, a ban or a freeze that keeps the collateral from activating. */
  warnings: string[]
}
export interface LidoLendSupplyCollateralResult extends LendingResult, LidoLendActivationEstimate { amount: bigint; approveHashes: string[]; warnings: string[] }

export interface LidoLendWithdrawCollateralQuote extends LendingQuote {
  amount: bigint
  /** Collateral that was not active yet and leaves with this withdrawal. */
  inactiveCleared: bigint
  healthAfter: number
  ltvAfter: number
  warnings: string[]
}
export interface LidoLendWithdrawCollateralResult extends LidoLendWithdrawCollateralQuote { hash: string }

export interface LidoLendBorrowQuote extends LendingQuote {
  amount: bigint
  /** Borrow APY in percent at the time of the quote. */
  borrowApy: number
  healthAfter: number
  ltvAfter: number
  debtAfter: bigint
}
export interface LidoLendBorrowResult extends LidoLendBorrowQuote { hash: string }

export interface LidoLendRepayQuote extends LendingQuote {
  /** Debt before the repayment. */
  debt: bigint
  /** Loan tokens repaid: the amount, or for `'max'` the debt at the time of the quote (interest accrues until the transaction is mined). */
  repaid: bigint
  /** Approval transactions sent first (0 or 1). */
  approvals: number
  /** Transactions sent afterwards to set the allowance back to 0 (`'max'` only: 0 or 1). */
  revokes: number
  proven: LidoLendProof
  warnings: string[]
}
export interface LidoLendRepayResult extends LendingResult {
  debt: bigint
  repaid: bigint
  approveHashes: string[]
  /** Hash of the transaction that set the allowance back to 0 after a `'max'` repayment; absent when none was needed. */
  revokeHash?: string
  warnings: string[]
}

interface AccountReads {
  address: Address
  shares: bigint
  maxWithdraw: bigint
  maxRedeem: bigint
  vaultMaxDeposit: bigint
  loanBalance: bigint
  collateralBalance: bigint
  loanAllowanceVault: bigint
  loanAllowanceCore: bigint
  collateralAllowanceCore: bigint
  borrowShares: bigint
  collateral: bigint
  stored: { active: bigint; activating: bigint; dust: bigint; unlockTime: bigint; flagCount: bigint; banned: boolean; debtAssets: bigint; settlementLtv: bigint; isNextToSettle: boolean; personalSliceAssets: bigint; queueRootSliceAssets: bigint }
  opinion: { banned: boolean; strikeCount: bigint; suspectCount: bigint; suspectExpiryTimestamp: bigint; quorumFrontierTimestamp: bigint }
  instant: boolean
}

interface Snapshot {
  block: ReadBlock
  raw: MarketState
  state: MarketState
  borrowRate: bigint
  price: bigint
  supplyCap: bigint
  controllerMaxDeposit: bigint
  isFrozen: boolean
  isPaused: boolean
  resumeSince: bigint
  hasBadDebt: boolean
  activation: LidoLendActivationConfig
  settlement: LidoLendSettlementConfig
  guardians: { count: number; quorum: number; frontier: bigint }
  vaultTotalAssets: bigint
  vaultTotalSupply: bigint
  /** Loan tokens the vault can pull out of the core now. */
  vaultLiquid: bigint
  liquidity: bigint
  account: AccountReads | null
  /** Answers of the caller's extra reads, in order. */
  extra: unknown[]
}

const big = (v: unknown): bigint => BigInt(v as bigint | number)

/**
 * Lido Lend (lend.lido.fi): the WETH / wstETH market on Ethereum, held entirely by contracts.
 *
 * - Lender: `supply` deposits WETH into the market's ERC-4626 vault, `withdraw` takes it back
 *   while the market has free liquidity, and `fallbackExit` is the exit for when it has not: it
 *   pays what liquidity covers in WETH and the rest in wstETH taken from borrowers at the oracle
 *   rate. `fallbackExit` is only ever run by its own explicit call.
 * - Borrower: `supplyCollateral` posts wstETH on the core, `borrow` takes WETH against the
 *   collateral that has become active, `repay` returns it, `withdrawCollateral` takes wstETH back.
 * - Reads: `getMarket`, `getLendPosition`, `getBorrowPosition`, `getActivationDelay`.
 *
 * Every address is pinned in `pins.ts` and compared with the chain before every write (see
 * `checkPins`): a difference refuses `supply`, `supplyCollateral` and `borrow`, and becomes a
 * warning on the calls that take money out or reduce debt. The controller's rules are checked
 * before any approval is sent, each as a {@link LidoLendRefusalError} with its own `code`.
 * Approvals are exact, every transaction is proven with `eth_call` from the account before it is
 * sent, and a read-only account can quote but not write.
 */
export class LidoLendProtocolEvm extends LidoLendBase {
  constructor(account: IWalletAccountReadOnly | IWalletAccount, config: LidoLendConfig = {}) {
    super(account, config)
  }

  // ── Reads ──────────────────────────────────────────────────────────────────────────────────

  /** One batched read of the market, and of `account` when given, at one block; then the rate and the caller's dependent reads. */
  private async snapshot(account: Address | null, extra: readonly Read[] = []): Promise<Snapshot> {
    const d = this.deployment
    const id = d.marketId
    const core = d.core.address, vault = d.vault.address, controller = d.controller.address, signals = d.guardianSignals.address
    const reads: Read[] = [
      { address: core, abi: CORE_ABI, functionName: 'market', args: [id] },
      { address: controller, abi: CONTROLLER_ABI, functionName: 'supplyCap' },
      { address: controller, abi: CONTROLLER_ABI, functionName: 'maxDeposit' },
      { address: controller, abi: CONTROLLER_ABI, functionName: 'isFrozen' },
      { address: controller, abi: CONTROLLER_ABI, functionName: 'isPaused' },
      { address: controller, abi: CONTROLLER_ABI, functionName: 'getResumeSinceTimestamp' },
      { address: controller, abi: CONTROLLER_ABI, functionName: 'hasBadDebt' },
      { address: controller, abi: CONTROLLER_ABI, functionName: 'collateralActivationConfig' },
      { address: controller, abi: CONTROLLER_ABI, functionName: 'settlementConfig' },
      { address: controller, abi: CONTROLLER_ABI, functionName: 'currentInflow' },
      { address: controller, abi: CONTROLLER_ABI, functionName: 'maxWithdrawableAssets', args: [vault] },
      { address: signals, abi: GUARDIAN_SIGNALS_ABI, functionName: 'getGuardianCount' },
      { address: signals, abi: GUARDIAN_SIGNALS_ABI, functionName: 'getQuorum' },
      { address: signals, abi: GUARDIAN_SIGNALS_ABI, functionName: 'getQuorumFrontier' },
      { address: d.oracle.address, abi: ORACLE_ABI, functionName: 'price' },
      { address: vault, abi: VAULT_ABI, functionName: 'totalAssets' },
      { address: vault, abi: VAULT_ABI, functionName: 'totalSupply' },
    ]
    const marketReads = reads.length
    if (account) {
      reads.push(
        { address: vault, abi: VAULT_ABI, functionName: 'balanceOf', args: [account] },
        { address: vault, abi: VAULT_ABI, functionName: 'maxWithdraw', args: [account] },
        { address: vault, abi: VAULT_ABI, functionName: 'maxRedeem', args: [account] },
        { address: vault, abi: VAULT_ABI, functionName: 'maxDeposit', args: [account] },
        { address: d.loan.address, abi: ERC20_ABI, functionName: 'balanceOf', args: [account] },
        { address: d.collateral.address, abi: ERC20_ABI, functionName: 'balanceOf', args: [account] },
        { address: d.loan.address, abi: ERC20_ABI, functionName: 'allowance', args: [account, vault] },
        { address: d.loan.address, abi: ERC20_ABI, functionName: 'allowance', args: [account, core] },
        { address: d.collateral.address, abi: ERC20_ABI, functionName: 'allowance', args: [account, core] },
        { address: core, abi: CORE_ABI, functionName: 'position', args: [id, account] },
        { address: controller, abi: CONTROLLER_ABI, functionName: 'positionOf', args: [account] },
        { address: signals, abi: GUARDIAN_SIGNALS_ABI, functionName: 'getOpinion', args: [id, account] },
        { address: controller, abi: CONTROLLER_ABI, functionName: 'hasInstantActivation', args: [account] },
      )
    }
    const accountReads = reads.length - marketReads
    reads.push(...extra)
    const { results: r, block } = await this.aggregate(reads)
    const need = <T>(i: number): T => {
      if (r[i] === undefined) throw new NetworkError(`Lido Lend: ${reads[i]!.functionName}() on ${reads[i]!.address} did not answer.`)
      return r[i] as T
    }
    const m = need<readonly bigint[]>(0)
    const raw: MarketState = { totalSupplyAssets: m[0]!, totalSupplyShares: m[1]!, totalBorrowAssets: m[2]!, totalBorrowShares: m[3]!, lastUpdate: m[4]!, fee: m[5]! }
    const cfg = need<Record<string, bigint | number>>(7)
    const set = need<Record<string, bigint | number>>(8)
    const activation: LidoLendActivationConfig = {
      minActivationDelay: big(cfg.minActivationDelay), maxActivationDelay: big(cfg.maxActivationDelay), maxDelayInflow: big(cfg.maxDelayInflow),
      minDepositAmount: big(cfg.minDepositAmount), activatingLockDuration: big(cfg.activatingLockDuration), minActivationAmount: big(cfg.minActivationAmount),
      maxGuardiansQuorumDelay: big(cfg.maxGuardiansQuorumDelay), delayPerStrike: big(cfg.delayPerStrike), delayPerSuspect: big(cfg.delayPerSuspect), currentInflow: need<bigint>(9),
    }
    const settlement: LidoLendSettlementConfig = {
      sliceFloorBps: bigintToNumber(big(set.sliceFloorBps)), sliceFloorAssets: big(set.sliceFloorAssets), fullCutBelowCollateral: big(set.fullCutBelowCollateral), ltvStepBps: bigintToNumber(big(set.ltvStepBps)),
    }
    let acct: AccountReads | null = null
    if (account) {
      const a = marketReads
      const pos = need<readonly bigint[]>(a + 9)
      const s = need<Record<string, bigint | boolean>>(a + 10)
      const o = need<Record<string, bigint | boolean>>(a + 11)
      acct = {
        address: account, shares: need<bigint>(a), maxWithdraw: need<bigint>(a + 1), maxRedeem: need<bigint>(a + 2), vaultMaxDeposit: need<bigint>(a + 3),
        loanBalance: need<bigint>(a + 4), collateralBalance: need<bigint>(a + 5), loanAllowanceVault: need<bigint>(a + 6), loanAllowanceCore: need<bigint>(a + 7), collateralAllowanceCore: need<bigint>(a + 8),
        borrowShares: pos[1]!, collateral: pos[2]!,
        stored: {
          active: s.active as bigint, activating: s.activating as bigint, dust: s.dust as bigint, unlockTime: s.unlockTime as bigint, flagCount: s.flagCount as bigint, banned: s.banned as boolean,
          debtAssets: s.debtAssets as bigint, settlementLtv: s.settlementLtv as bigint, isNextToSettle: s.isNextToSettle as boolean, personalSliceAssets: s.personalSliceAssets as bigint, queueRootSliceAssets: s.queueRootSliceAssets as bigint,
        },
        opinion: { banned: o.banned as boolean, strikeCount: o.strikeCount as bigint, suspectCount: o.suspectCount as bigint, suspectExpiryTimestamp: o.suspectExpiryTimestamp as bigint, quorumFrontierTimestamp: o.quorumFrontierTimestamp as bigint },
        instant: need<boolean>(a + 12),
      }
    }
    const extraAnswers = extra.map((_, i) => need<unknown>(marketReads + accountReads + i))
    // The rate needs the totals just read. A model that does not answer is a failure, never a zero rate.
    const borrowRate = await this.client.readContract({ address: d.irmRouter.address, abi: IRM_ABI, functionName: 'borrowRateView', args: [d.marketParams, raw] })
    const state = accrue(raw, borrowRate, block.timestamp)
    return {
      block, raw, state, borrowRate, price: need<bigint>(14), supplyCap: need<bigint>(1), controllerMaxDeposit: need<bigint>(2), isFrozen: need<boolean>(3), isPaused: need<boolean>(4),
      resumeSince: need<bigint>(5), hasBadDebt: need<boolean>(6), activation, settlement,
      guardians: { count: bigintToNumber(need<bigint>(11)), quorum: bigintToNumber(need<bigint>(12)), frontier: big(need<bigint | number>(13)) },
      vaultTotalAssets: need<bigint>(15), vaultTotalSupply: need<bigint>(16), vaultLiquid: need<bigint>(10),
      liquidity: state.totalSupplyAssets > state.totalBorrowAssets ? state.totalSupplyAssets - state.totalBorrowAssets : 0n,
      account: acct, extra: extraAnswers,
    }
  }

  private async target(address?: string): Promise<Address> {
    if (address === undefined) return this.me()
    if (typeof address !== 'string' || !isAddress(address)) throw new LidoLendError("'address' must be an EVM address.")
    return getAddress(address)
  }

  /** The market with interest accrued to the block, its rates, limits, and whether it is paused, frozen or carries bad debt. */
  async getMarket(): Promise<LidoLendMarket> {
    const pinIssues = await this.checkPins()
    const s = await this.snapshot(null)
    const d = this.deployment
    const borrowApy = rateToApyPct(s.borrowRate)
    const indefinitely = s.isPaused && s.resumeSince === MAX_UINT256
    return {
      key: d.key, chainId: d.chainId, id: d.marketId, params: d.marketParams, loan: d.loan, collateral: d.collateral,
      vault: { address: d.vault.address, symbol: d.share.symbol, decimals: d.share.decimals, totalAssets: s.vaultTotalAssets, totalSupply: s.vaultTotalSupply },
      lltv: bigintToNumber(d.marketParams.lltv) / 1e18, price: s.price, state: s.state, liquidity: s.liquidity,
      utilization: ratio(s.state.totalBorrowAssets, s.state.totalSupplyAssets, 0),
      borrowRate: s.borrowRate, borrowApy, supplyApy: supplyApyPct(borrowApy, s.state), fee: bigintToNumber(s.state.fee) / 1e18,
      supplyCap: s.supplyCap, supplyRoom: s.supplyCap === 0n && !s.isPaused ? null : s.controllerMaxDeposit,
      isPaused: s.isPaused, pausedUntil: s.isPaused && !indefinitely ? s.resumeSince : null, pausedIndefinitely: indefinitely,
      isFrozen: s.isFrozen, hasBadDebt: s.hasBadDebt, activation: s.activation, settlement: s.settlement, guardians: s.guardians, block: s.block, pinIssues,
    }
  }

  /** A lender's vault position (default: the account's): its worth, what can be withdrawn now, and what only `fallbackExit` can service. */
  async getLendPosition(address?: string): Promise<LidoLendLendPosition> {
    await this.onChain()
    const who = await this.target(address)
    const s = await this.snapshot(who)
    const a = s.account!
    const assets = a.shares === 0n ? 0n : await this.client.readContract({ address: this.deployment.vault.address, abi: VAULT_ABI, functionName: 'previewRedeem', args: [a.shares] })
    return {
      address: who, shares: a.shares, assets, withdrawable: a.maxWithdraw, redeemableShares: a.maxRedeem,
      fallbackOnly: assets > a.maxWithdraw ? assets - a.maxWithdraw : 0n, walletBalance: a.loanBalance, block: s.block,
    }
  }

  /** Seconds the guardians' signals add to an activation timer that started at `start`. */
  private surcharge(a: AccountReads, cfg: LidoLendActivationConfig, start: bigint): bigint {
    let extra = a.opinion.strikeCount * cfg.delayPerStrike
    if (start < a.opinion.suspectExpiryTimestamp) extra += a.opinion.suspectCount * cfg.delayPerSuspect
    return extra
  }

  /**
   * The start and base delay of the account's activation timer, read from the controller's
   * storage at the snapshot's block. Null unless the record agrees with what `positionOf`
   * reported at that block (dust, activating, and start + delay + surcharge = unlock time): a
   * layout that has moved, or a node that cannot answer, is never read as a timer.
   */
  private async readTimer(s: Snapshot): Promise<{ start: bigint; delay: bigint } | null> {
    const a = s.account!
    try {
      const base = hexToBigInt(keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [a.address, hexToBigInt(this.deployment.activationSlot)])))
      const at = (slot: bigint) => this.client.getStorageAt({ address: this.deployment.controller.address, slot: toHex(slot, { size: 32 }), blockNumber: s.block.number })
      const [w0, w1] = await Promise.all([at(base), at(base + 1n)])
      if (!w0 || !w1) return null
      const amounts = hexToBigInt(w0), timer = hexToBigInt(w1)
      const dust = amounts & MASK_128, activating = amounts >> 128n
      const start = timer & ((1n << 40n) - 1n), delay = (timer >> 40n) & ((1n << 32n) - 1n)
      if (dust !== a.stored.dust || activating !== a.stored.activating || start === 0n) return null
      if (!a.opinion.banned && start + delay + this.surcharge(a, s.activation, start) !== a.stored.unlockTime) return null
      return { start, delay }
    } catch {
      return null
    }
  }

  /**
   * The start and base delay of an address's activation timer (default: the account's), or null
   * when it has none or the controller's record could not be read and matched (see
   * `LIDO_LEND_CONTROLLER_ACTIVATION_SLOT`). `getBorrowPosition` reads it only when it has to.
   */
  async getActivationTimer(address?: string): Promise<{ start: bigint; delay: bigint } | null> {
    await this.onChain()
    const s = await this.snapshot(await this.target(address))
    return s.account!.stored.activating > 0n ? this.readTimer(s) : null
  }

  /** The account's borrower position from a snapshot, with maturity applied the way the controller would on its next action. */
  private async position(s: Snapshot): Promise<LidoLendBorrowPosition & { locked: boolean | null; debtAhead: bigint }> {
    const a = s.account!
    const cfg = s.activation
    const lltv = this.deployment.marketParams.lltv
    const now = s.block.timestamp
    const hasTimer = a.stored.activating > 0n && a.stored.unlockTime > 0n
    const input = { activating: a.stored.activating, unlockTime: a.stored.unlockTime, banned: a.opinion.banned, frozen: s.isFrozen, now, frontier: a.opinion.quorumFrontierTimestamp, maxGuardiansQuorumDelay: cfg.maxGuardiansQuorumDelay }
    const needsTimer = hasTimer && (maturityNeedsStart(input) || cfg.activatingLockDuration > 0n)
    const timer = needsTimer ? await this.readTimer(s) : null
    const maturity = maturityOf({ ...input, start: timer?.start ?? null })
    const activating = maturity === 'matured' ? 0n : a.stored.activating
    const dust = a.stored.dust
    const active = a.collateral - activating - dust
    // The lock on activating collateral runs from the timer's start; unknown when that could not be read.
    const locked = activating === 0n || cfg.activatingLockDuration === 0n ? false : timer ? now < timer.start + cfg.activatingLockDuration : null
    const debt = a.stored.debtAssets
    const value = collateralValue(a.collateral, s.price)
    const blocked = s.isPaused || s.isFrozen || a.opinion.banned
    const capacity = borrowCapacity(active, s.price, lltv, cfg.minActivationAmount)
    // Interest accrues between this read and the block of a transaction: the limits leave room for an hour of it.
    const debtAhead = debt === 0n ? 0n : debt + (debt * compounded(s.borrowRate, INTEREST_HEADROOM_SECONDS)) / WAD + 1n
    const room = capacity > debtAhead ? capacity - debtAhead : 0n
    const rules = { collateral: a.collateral, dust, activating, debt: debtAhead, price: s.price, lltv, minActivationAmount: cfg.minActivationAmount }
    let bounds = withdrawCollateralBounds({ ...rules, locked: locked ?? false })
    if (locked === null) {
      const other = withdrawCollateralBounds({ ...rules, locked: true })
      const min = bounds.min > other.min ? bounds.min : other.min, max = bounds.max < other.max ? bounds.max : other.max
      bounds = max >= min && max > 0n ? { min, max } : { min: 0n, max: 0n }
    }
    if (s.isPaused || (s.isFrozen && a.borrowShares > 0n)) bounds = { min: 0n, max: 0n }
    const banned = a.opinion.banned
    return {
      address: a.address, collateral: a.collateral, active, activating, dust,
      stored: { active: a.stored.active, activating: a.stored.activating, dust: a.stored.dust },
      maturity, unlockTime: hasTimer && !banned ? a.stored.unlockTime : null,
      guardianFallbackTime: hasTimer && !banned && timer && cfg.maxGuardiansQuorumDelay > 0n ? (a.stored.unlockTime > timer.start + cfg.maxGuardiansQuorumDelay ? a.stored.unlockTime : timer.start + cfg.maxGuardiansQuorumDelay) : null,
      debt, borrowShares: a.borrowShares, collateralValue: value, ltv: ratio(debt, value, debt === 0n ? 0 : Number.POSITIVE_INFINITY),
      healthFactor: debt === 0n ? Number.POSITIVE_INFINITY : ratio(maxDebt(a.collateral, s.price, lltv), debt, 0),
      liquidationPrice: liquidationPrice(a.collateral, debt, lltv),
      banned, flagCount: bigintToNumber(a.stored.flagCount), isNextToSettle: a.stored.isNextToSettle,
      settlementCut: a.stored.queueRootSliceAssets > a.stored.personalSliceAssets ? a.stored.queueRootSliceAssets : a.stored.personalSliceAssets,
      settlementLtv: a.stored.settlementLtv,
      maxBorrow: blocked ? 0n : room < s.liquidity ? room : s.liquidity,
      maxWithdrawCollateral: bounds.max, minWithdrawCollateral: bounds.min,
      walletCollateral: a.collateralBalance, walletLoan: a.loanBalance, block: s.block, locked, debtAhead,
    }
  }

  /**
   * A borrower's position (default: the account's): collateral split into active, activating and
   * dust with the maturity the module computes itself, debt, health, the settlement cut a lender's
   * exit could take, and what can be borrowed or withdrawn now.
   */
  async getBorrowPosition(address?: string): Promise<LidoLendBorrowPosition> {
    await this.onChain()
    const { locked: _locked, debtAhead: _debtAhead, ...position } = await this.position(await this.snapshot(await this.target(address)))
    return position
  }

  private estimate(s: Snapshot, pos: LidoLendBorrowPosition, amount: bigint, baseDelay: bigint): ReturnType<typeof depositOutcome> {
    const a = s.account!
    const cfg = s.activation
    return depositOutcome({
      amount, dust: pos.dust, activating: pos.activating, unlockTime: pos.activating > 0n ? a.stored.unlockTime : 0n,
      minDepositAmount: cfg.minDepositAmount, minActivationAmount: cfg.minActivationAmount, instant: a.instant, now: s.block.timestamp,
      baseDelay, surcharge: this.surcharge(a, cfg, s.block.timestamp),
    })
  }

  private delayRead(inflowIncrement: bigint): Read {
    return { address: this.deployment.controller.address, abi: CONTROLLER_ABI, functionName: 'currentActivationDelay', args: [inflowIncrement] }
  }

  /** The deposit rules for `amount` on the account's position, and the estimate when they pass. */
  private async collateralDeposit(me: Address, amount: bigint): Promise<{ s: Snapshot; pos: LidoLendBorrowPosition; estimate: LidoLendActivationEstimate }> {
    const d = this.deployment
    const s = await this.snapshot(me)
    const pos = await this.position(s)
    const cfg = s.activation
    // The controller folds the position's dust into the deposit before it sizes the delay.
    const { results } = await this.aggregate([this.delayRead(amount + pos.dust)])
    const baseDelay = results[0]
    if (typeof baseDelay !== 'bigint') throw new NetworkError('Lido Lend: the controller did not answer currentActivationDelay().')
    const outcome = this.estimate(s, pos, amount, baseDelay)
    if (!outcome.ok) {
      if (outcome.rule === 'DepositTooSmall') {
        throw new LidoLendRefusalError('DepositTooSmall', `A collateral deposit must be at least ${cfg.minDepositAmount} ${d.collateral.symbol} base units; got ${amount}.`, { limit: cfg.minDepositAmount, requested: amount })
      }
      const needed = cfg.minActivationAmount - pos.dust
      throw new LidoLendRefusalError('DustNotResolved', `The position holds ${pos.dust} ${d.collateral.symbol} base units as dust (under the activation threshold of ${cfg.minActivationAmount}): the next deposit must be at least ${needed} to reach the threshold; got ${amount}.`, { limit: needed, requested: amount })
    }
    // A banned account's collateral never unlocks: no time is promised.
    const unlockTime = outcome.bucket === 'activating' && !pos.banned ? outcome.unlockTime : null
    return { s, pos, estimate: { bucket: outcome.bucket, delay: unlockTime === null ? null : unlockTime > s.block.timestamp ? unlockTime - s.block.timestamp : 0n, unlockTime, restartsTimer: outcome.restartsTimer } }
  }

  /**
   * What a collateral deposit of `amount` by the account would wait before it can back a borrow:
   * the controller's delay for the market's recent inflow (`currentActivationDelay`, with the
   * position's dust folded in as the controller does), plus the guardians' surcharge on the
   * account, against a timer that may already be running. An estimate: the inflow moves with
   * every deposit, and maturity also needs the guardians to scan past the unlock time. Throws the
   * same refusals `supplyCollateral` would for the amount.
   */
  async getActivationDelay(amount: bigint | number): Promise<LidoLendActivationEstimate> {
    const value = toAmount(amount)
    await this.onChain()
    const plan = await this.collateralDeposit(await this.me(), value)
    return plan.estimate
  }

  // ── Checks shared by the writes ────────────────────────────────────────────────────────────

  private assertToken(token: string | undefined, want: LidoLendToken, role: string): void {
    if (token === undefined) return
    if (typeof token !== 'string' || !isAddress(token) || getAddress(token) !== getAddress(want.address)) {
      throw new LidoLendRefusalError('WrongToken', `This market's ${role} is ${want.symbol} (${want.address}); got '${String(token)}'.`, { expected: want.address, observed: String(token) })
    }
  }

  private assertSelf(other: string | undefined, me: Address, option: string): void {
    if (other === undefined) return
    if (typeof other !== 'string' || !isAddress(other) || getAddress(other) !== me) {
      throw new LidoLendRefusalError('Unsupported', `'${option}' other than the account itself is not supported in this version.`, { expected: me, observed: String(other) })
    }
  }

  private assertNotPaused(s: Snapshot): void {
    if (!s.isPaused) return
    const forever = s.resumeSince === MAX_UINT256
    throw new LidoLendRefusalError('MarketPaused', `The Lido Lend market is paused ${forever ? 'with no end set' : `until ${new Date(bigintToNumber(s.resumeSince) * 1000).toISOString()}`}: every action reverts until it resumes, repayments and withdrawals included.`, forever ? {} : { until: s.resumeSince })
  }

  private async proveQuote(plan: { approvals: readonly Tx[]; tx: Tx }, funded: boolean, action: string): Promise<LidoLendProof> {
    if (!funded) return 'unfunded'
    if (plan.approvals.length === 0) {
      await this.prove(plan.tx, action)
      return 'call'
    }
    return (await this.proveAfterApprovals(plan.approvals, plan.tx, action)) ? 'simulated' : 'rules'
  }

  // ── Lender ─────────────────────────────────────────────────────────────────────────────────

  /** @internal */
  async planSupply(o: LidoLendSupplyOptions): Promise<{ amount: bigint; shares: bigint; balance: bigint; approvals: Tx[]; tx: Tx }> {
    const amount = toAmount(o?.amount)
    const d = this.deployment
    this.assertToken(o.token, d.loan, 'loan token')
    const me = await this.me()
    this.assertSelf(o.onBehalfOf, me, 'onBehalfOf')
    await this.requirePins('The deposit')
    const s = await this.snapshot(me, [{ address: d.vault.address, abi: VAULT_ABI, functionName: 'previewDeposit', args: [amount] }])
    const a = s.account!
    this.assertNotPaused(s)
    if (amount > a.vaultMaxDeposit) {
      throw new LidoLendRefusalError('SupplyCapExceeded', a.vaultMaxDeposit === 0n ? `The market is at its supply cap of ${s.supplyCap} ${d.loan.symbol} base units: it takes no deposits now.` : `The market takes at most ${a.vaultMaxDeposit} more ${d.loan.symbol} base units (supply cap ${s.supplyCap}).`, { limit: a.vaultMaxDeposit, requested: amount })
    }
    const shares = s.extra[0] as bigint
    if (shares === 0n) throw new LidoLendRefusalError('AmountTooSmall', `${amount} ${d.loan.symbol} base units mint no vault shares.`, { requested: amount })
    const approvals = this.approvalFor(d.loan.address, d.vault.address, amount, a.loanAllowanceVault)
    const tx = this.tx(d.vault.address, this.encode(VAULT_ABI, 'deposit', [amount, me]), approvals.length > 0 ? FALLBACK_GAS.deposit : undefined)
    return { amount, shares, balance: a.loanBalance, approvals, tx }
  }

  /** What `supply` would do: the shares minted (`previewDeposit`) and the network fee. Signs nothing. */
  override async quoteSupply(o: LidoLendSupplyOptions): Promise<LidoLendSupplyQuote> {
    const plan = await this.planSupply(o)
    const proven = await this.proveQuote(plan, plan.balance >= plan.amount, 'The deposit')
    return { fee: await this.quoteFee([...plan.approvals, plan.tx]), amount: plan.amount, shares: plan.shares, approvals: plan.approvals.length, proven }
  }

  /** Lends WETH: an exact approval of WETH to the vault when one is needed, then `deposit(amount, account)` on the vault. */
  override async supply(o: LidoLendSupplyOptions): Promise<LidoLendSupplyResult> {
    this.writable('supply')
    const plan = await this.planSupply(o)
    if (plan.balance < plan.amount) throw new InsufficientFundsError(plan.amount, plan.balance, this.deployment.loan.symbol)
    return { ...(await this.execute(plan, 'The deposit')), amount: plan.amount, shares: plan.shares }
  }

  /** @internal */
  async planWithdraw(o: LidoLendWithdrawOptions): Promise<{ assets: bigint; shares: bigint; complete: boolean; warnings: string[]; tx: Tx }> {
    const d = this.deployment
    const max = o?.amount === 'max'
    const amount = max ? 0n : toAmount(o?.amount)
    this.assertToken(o.token, d.loan, 'loan token')
    const me = await this.me()
    this.assertSelf(o.to, me, 'to')
    const warnings = await this.pinWarnings()
    const s = await this.snapshot(me, max ? [] : [{ address: d.vault.address, abi: VAULT_ABI, functionName: 'previewWithdraw', args: [amount] }])
    const a = s.account!
    this.assertNotPaused(s)
    if (a.shares === 0n) throw new LidoLendRefusalError('NoPosition', 'The account holds no shares of the Lido Lend vault.')
    const worth = await this.client.readContract({ address: d.vault.address, abi: VAULT_ABI, functionName: 'previewRedeem', args: [a.shares] })
    const short = (requested: bigint): LidoLendRefusalError => new LidoLendRefusalError(
      'ExceedsWithdrawable',
      `Only ${a.maxWithdraw} of ${requested} ${d.loan.symbol} base units can be withdrawn now: the rest of the market's ${d.loan.symbol} is lent out. Withdraw up to ${a.maxWithdraw}, wait for borrowers to repay, or call fallbackExit, which pays the rest in ${d.collateral.symbol} taken from borrowers at the oracle rate.`,
      { withdrawable: a.maxWithdraw, requested, limit: a.maxWithdraw, alternative: 'fallbackExit' },
    )
    if (max) {
      if (a.maxRedeem < a.shares) throw short(worth)
      return { assets: worth, shares: a.shares, complete: true, warnings, tx: this.tx(d.vault.address, this.encode(VAULT_ABI, 'redeem', [a.shares, me, me])) }
    }
    if (amount > worth) throw new InsufficientFundsError(amount, worth, `${d.loan.symbol} in the Lido Lend vault`)
    if (amount > a.maxWithdraw) throw short(amount)
    const shares = s.extra[0] as bigint
    return { assets: amount, shares, complete: shares >= a.shares, warnings, tx: this.tx(d.vault.address, this.encode(VAULT_ABI, 'withdraw', [amount, me, me])) }
  }

  /** What `withdraw` would do, proven with `eth_call`: the WETH paid out, the shares burned and the network fee. */
  override async quoteWithdraw(o: LidoLendWithdrawOptions): Promise<LidoLendWithdrawQuote> {
    const plan = await this.planWithdraw(o)
    await this.prove(plan.tx, 'The withdrawal')
    return { fee: await this.quoteFee([plan.tx]), assets: plan.assets, shares: plan.shares, complete: plan.complete, warnings: plan.warnings }
  }

  /**
   * Takes WETH back from the vault: `withdraw(amount)` or, for `'max'`, `redeem` of every share.
   * It pays only out of the market's free liquidity. Above that it refuses with
   * `ExceedsWithdrawable`, which says how much can leave now; it never turns into a fallback exit.
   */
  override async withdraw(o: LidoLendWithdrawOptions): Promise<LidoLendWithdrawResult> {
    this.writable('withdraw')
    const plan = await this.planWithdraw(o)
    await this.prove(plan.tx, 'The withdrawal')
    return { ...(await this.send(plan.tx)), assets: plan.assets, shares: plan.shares, complete: plan.complete, warnings: plan.warnings }
  }

  /** @internal */
  async planFallbackExit(o: LidoLendFallbackExitOptions): Promise<Omit<LidoLendFallbackExitQuote, 'fee'> & { tx: Tx }> {
    const d = this.deployment
    const max = o?.shares === 'max'
    const asked = max ? 0n : toAmount(o?.shares, 'shares')
    const floor = (v: bigint | number | undefined, name: string): bigint => (v === undefined ? 0n : v === 0 || v === 0n ? 0n : toAmount(v, name))
    const minLoanAssets = floor(o.minLoanAssets, 'minLoanAssets'), minSharesBurned = floor(o.minSharesBurned, 'minSharesBurned')
    const iterations = o.maxIterations ?? 0
    if (!Number.isInteger(iterations) || iterations < 0 || iterations > MAX_FALLBACK_ITERATIONS) throw new LidoLendError(`'maxIterations' must be an integer from 0 to ${MAX_FALLBACK_ITERATIONS}.`)
    const me = await this.me()
    const warnings = await this.pinWarnings()
    const s = await this.snapshot(me)
    const a = s.account!
    this.assertNotPaused(s)
    if (a.shares === 0n) throw new LidoLendRefusalError('NoPosition', 'The account holds no shares of the Lido Lend vault.')
    const shares = max ? a.shares : asked
    if (shares > a.shares) throw new InsufficientFundsError(shares, a.shares, `${d.share.symbol} shares`)
    const worth = await this.client.readContract({ address: d.vault.address, abi: VAULT_ABI, functionName: 'previewRedeem', args: [shares] })
    // Liquidity pays first; anything beyond it is settled against borrowers, which bad debt blocks.
    const settles = s.vaultLiquid === 0n || worth > s.vaultLiquid
    if (settles && s.hasBadDebt) {
      throw new LidoLendRefusalError('BadDebt', `The riskiest borrower of the market owes more than its collateral is worth, which blocks every settlement: only ${a.maxWithdraw} ${d.loan.symbol} base units can leave now, through withdraw, until the bad debt is liquidated.`, { withdrawable: a.maxWithdraw, requested: worth })
    }
    const tx = this.tx(d.vault.address, this.encode(VAULT_ABI, 'fallbackExit', [shares, me, me, BigInt(iterations)]))
    const out = await this.prove(tx, 'The fallback exit')
    const [sharesBurned, loanAssets, collateralSeized, debtCanceled] = decodeFunctionResult({ abi: VAULT_ABI, functionName: 'fallbackExit', data: out })
    if (sharesBurned === 0n) throw new LidoLendRefusalError('NothingToExit', 'The fallback exit would burn no shares.')
    if (loanAssets < minLoanAssets) {
      throw new LidoLendRefusalError('FloorNotMet', `The fallback exit would pay ${loanAssets} ${d.loan.symbol} base units, under the floor of ${minLoanAssets} (and ${collateralSeized} ${d.collateral.symbol} base units for the rest).`, { limit: minLoanAssets, observed: String(loanAssets), expected: `at least ${minLoanAssets}` })
    }
    if (sharesBurned < minSharesBurned) {
      throw new LidoLendRefusalError('FloorNotMet', `The fallback exit would burn ${sharesBurned} of ${shares} shares, under the floor of ${minSharesBurned}: it can only be serviced in part now.`, { limit: minSharesBurned, observed: String(sharesBurned), expected: `at least ${minSharesBurned}` })
    }
    // The vault pays liquidity plus collateral of the cancelled debt's value at the oracle rate; a proof that pays visibly less is refused.
    const seizedValue = collateralValue(collateralSeized, s.price)
    const burnedWorth = sharesBurned === shares ? worth : (worth * sharesBurned) / shares
    const tolerance = (burnedWorth * FALLBACK_EXIT_VALUE_TOLERANCE_BPS) / 10_000n + 1_000n
    if (loanAssets + seizedValue + tolerance < burnedWorth) {
      throw new LidoLendRefusalError('ValueShortfall', `The fallback exit would pay ${loanAssets} ${d.loan.symbol} and ${collateralSeized} ${d.collateral.symbol} base units (worth ${seizedValue} at the oracle rate) for shares worth ${burnedWorth}: less than the vault's rules pay.`, { expected: `about ${burnedWorth}`, observed: String(loanAssets + seizedValue) })
    }
    return { shares, sharesBurned, loanAssets, collateralSeized, collateralValue: seizedValue, debtCanceled, complete: sharesBurned === shares, warnings, tx }
  }

  /**
   * What `fallbackExit` would pay right now, taken from the vault's own answer in `eth_call`: WETH
   * out of liquidity, wstETH for the rest, and how many shares that burns. The floors
   * `minLoanAssets` and `minSharesBurned` refuse a proof that is worse.
   */
  async quoteFallbackExit(o: LidoLendFallbackExitOptions): Promise<LidoLendFallbackExitQuote> {
    const { tx, ...plan } = await this.planFallbackExit(o)
    return { fee: await this.quoteFee([tx]), ...plan }
  }

  /**
   * The exit for a market without enough free liquidity: `fallbackExit(shares, account, account,
   * maxIterations)` on the vault. It pays what liquidity covers in WETH and settles the rest: it
   * cancels the debt of the riskiest borrowers against the vault's supply and pays their wstETH,
   * at the oracle rate (1 stETH counted as 1 ETH), to the account. It can burn fewer shares than
   * asked. The direct vault call has no minimum on chain: the floors are checked against the
   * `eth_call` proof made right before the transaction is sent, and the result reports that proof.
   */
  async fallbackExit(o: LidoLendFallbackExitOptions): Promise<LidoLendFallbackExitResult> {
    this.writable('fallbackExit')
    const { tx, ...plan } = await this.planFallbackExit(o)
    return { ...(await this.send(tx)), ...plan }
  }

  // ── Borrower ───────────────────────────────────────────────────────────────────────────────

  /** @internal */
  async planSupplyCollateral(o: LidoLendSupplyCollateralOptions): Promise<{ amount: bigint; balance: bigint; estimate: LidoLendActivationEstimate; warnings: string[]; approvals: Tx[]; tx: Tx }> {
    const amount = toAmount(o?.amount)
    const d = this.deployment
    this.assertToken(o.token, d.collateral, 'collateral token')
    const me = await this.me()
    await this.requirePins('The collateral deposit')
    const { s, pos, estimate } = await this.collateralDeposit(me, amount)
    const a = s.account!
    this.assertNotPaused(s)
    const cfg = s.activation
    const warnings: string[] = []
    if (estimate.bucket === 'dust') warnings.push(`The deposit is under the activation threshold of ${cfg.minActivationAmount} ${d.collateral.symbol} base units: it is held as dust, which can be withdrawn but backs no borrow. The next deposit must bring the position to the threshold.`)
    if (estimate.restartsTimer) warnings.push(`The deposit restarts the activation timer of the ${pos.activating} ${d.collateral.symbol} base units that are already activating: all of it unlocks together.`)
    if (estimate.bucket === 'activating' && pos.banned) warnings.push('The guardians have banned this account: its collateral does not activate and cannot back a borrow.')
    if (estimate.bucket === 'activating' && s.isFrozen) warnings.push('The market is frozen: collateral does not activate until it is unfrozen.')
    const approvals = this.approvalFor(d.collateral.address, d.core.address, amount, a.collateralAllowanceCore)
    const tx = this.tx(d.core.address, this.encode(CORE_ABI, 'supplyCollateral', [d.marketParams, amount, me, '0x']), approvals.length > 0 ? FALLBACK_GAS.supplyCollateral : undefined)
    return { amount, balance: a.collateralBalance, estimate, warnings, approvals, tx }
  }

  /** What `supplyCollateral` would do: where the deposit lands, how long it would activate, and the network fee. Signs nothing. */
  async quoteSupplyCollateral(o: LidoLendSupplyCollateralOptions): Promise<LidoLendSupplyCollateralQuote> {
    const plan = await this.planSupplyCollateral(o)
    const proven = await this.proveQuote(plan, plan.balance >= plan.amount, 'The collateral deposit')
    return { fee: await this.quoteFee([...plan.approvals, plan.tx]), amount: plan.amount, ...plan.estimate, approvals: plan.approvals.length, proven, warnings: plan.warnings }
  }

  /**
   * Posts wstETH as collateral: an exact approval of wstETH to the core when one is needed, then
   * `supplyCollateral` on the core. New collateral cannot back a borrow at once: under the
   * activation threshold it is held as dust, and above it it activates after a delay (see
   * `getActivationDelay`). Refused up front under the minimum deposit, or onto dust that the
   * deposit does not bring to the threshold.
   */
  async supplyCollateral(o: LidoLendSupplyCollateralOptions): Promise<LidoLendSupplyCollateralResult> {
    this.writable('supplyCollateral')
    const plan = await this.planSupplyCollateral(o)
    if (plan.balance < plan.amount) throw new InsufficientFundsError(plan.amount, plan.balance, this.deployment.collateral.symbol)
    return { ...(await this.execute(plan, 'The collateral deposit')), amount: plan.amount, ...plan.estimate, warnings: plan.warnings }
  }

  /** @internal */
  async planWithdrawCollateral(o: LidoLendWithdrawCollateralOptions): Promise<Omit<LidoLendWithdrawCollateralQuote, 'fee'> & { tx: Tx }> {
    const d = this.deployment
    const max = o?.amount === 'max'
    const asked = max ? 0n : toAmount(o?.amount)
    this.assertToken(o.token, d.collateral, 'collateral token')
    const me = await this.me()
    const warnings = await this.pinWarnings()
    const s = await this.snapshot(me)
    const pos = await this.position(s)
    const cfg = s.activation
    const symbol = d.collateral.symbol
    this.assertNotPaused(s)
    if (pos.collateral === 0n) throw new LidoLendRefusalError('NoPosition', 'The account has no collateral on this market.')
    if (s.isFrozen && pos.borrowShares > 0n) throw new LidoLendRefusalError('MarketFrozen', 'The market is frozen: collateral cannot be withdrawn while the position has debt. Repaying stays possible.')
    const amount = max ? pos.maxWithdrawCollateral : asked
    if (amount > pos.collateral) throw new InsufficientFundsError(amount, pos.collateral, `${symbol} collateral`)
    const lltv = d.marketParams.lltv
    // With debt, the rules run against the debt an hour of interest ahead, as `maxWithdrawCollateral` does: the withdrawal is mined later than it is planned.
    const rules = { amount: amount === 0n ? 1n : amount, collateral: pos.collateral, dust: pos.dust, activating: pos.activating, debt: pos.debtAhead, price: s.price, lltv, minActivationAmount: cfg.minActivationAmount }
    // When the lock's state could not be read, a rule is refused here only if it fails either way; the proof decides the rest.
    const outcomes = pos.locked === null ? [withdrawCollateralOutcome({ ...rules, locked: false }), withdrawCollateralOutcome({ ...rules, locked: true })] : [withdrawCollateralOutcome({ ...rules, locked: pos.locked })]
    const outcome = outcomes.find((x) => x.ok) ?? outcomes[0]!
    if (!outcome.ok || amount === 0n) {
      const rule = outcome.ok ? 'InsufficientCollateral' : outcome.rule
      const inactive = pos.dust + pos.activating
      switch (rule) {
        case 'ActivatingCollateralLocked':
          throw new LidoLendRefusalError('ActivatingCollateralLocked', `${pos.activating} ${symbol} base units are still activating and locked: only the ${pos.active} active ones can be withdrawn now.`, { limit: pos.active, requested: amount })
        case 'InactiveCollateralNotCleared':
          throw new LidoLendRefusalError('InactiveCollateralNotCleared', `The position holds ${inactive} ${symbol} base units that are not active yet (${pos.activating} activating, ${pos.dust} dust): a withdrawal must take all of them, so at least ${inactive}; got ${amount}.`, { limit: inactive, requested: amount })
        case 'BelowActivationFloor':
          throw new LidoLendRefusalError('BelowActivationFloor', `A position with debt must keep at least ${cfg.minActivationAmount} ${symbol} base units of active collateral: at most ${pos.maxWithdrawCollateral} can be withdrawn now. Repay the whole debt to take everything.`, { limit: pos.maxWithdrawCollateral, requested: amount })
        default:
          throw new LidoLendRefusalError('InsufficientCollateral', `The active collateral left would not cover the debt of ${pos.debt} ${d.loan.symbol} base units at the market's LLTV: at most ${pos.maxWithdrawCollateral} ${symbol} base units can be withdrawn now.`, { limit: pos.maxWithdrawCollateral, requested: amount })
      }
    }
    const after = outcome.collateralAfter
    const tx = this.tx(d.core.address, this.encode(CORE_ABI, 'withdrawCollateral', [d.marketParams, amount, me, me]))
    return {
      amount, inactiveCleared: outcome.inactiveCleared,
      healthAfter: pos.debt === 0n ? Number.POSITIVE_INFINITY : ratio(maxDebt(after, s.price, lltv), pos.debt, 0),
      ltvAfter: ratio(pos.debt, collateralValue(after, s.price), pos.debt === 0n ? 0 : Number.POSITIVE_INFINITY), warnings, tx,
    }
  }

  /** What `withdrawCollateral` would do, proven with `eth_call`: the health afterwards and the network fee. */
  async quoteWithdrawCollateral(o: LidoLendWithdrawCollateralOptions): Promise<LidoLendWithdrawCollateralQuote> {
    const { tx, ...plan } = await this.planWithdrawCollateral(o)
    await this.prove(tx, 'The collateral withdrawal')
    return { fee: await this.quoteFee([tx]), ...plan }
  }

  /**
   * Takes wstETH collateral back (`amount`, or `'max'` for everything the rules allow). Refused up
   * front when the controller would refuse: collateral that is not active yet leaves whole or not
   * at all, a position with debt keeps the activation threshold of active collateral and enough to
   * cover the debt, and a frozen market lets no collateral out while debt remains.
   */
  async withdrawCollateral(o: LidoLendWithdrawCollateralOptions): Promise<LidoLendWithdrawCollateralResult> {
    this.writable('withdrawCollateral')
    const { tx, ...plan } = await this.planWithdrawCollateral(o)
    await this.prove(tx, 'The collateral withdrawal')
    return { ...(await this.send(tx)), ...plan }
  }

  /** @internal */
  async planBorrow(o: LidoLendBorrowOptions): Promise<Omit<LidoLendBorrowQuote, 'fee'> & { tx: Tx }> {
    const amount = toAmount(o?.amount)
    const d = this.deployment
    this.assertToken(o.token, d.loan, 'loan token')
    const me = await this.me()
    this.assertSelf(o.onBehalfOf, me, 'onBehalfOf')
    await this.requirePins('The borrow')
    const s = await this.snapshot(me)
    const pos = await this.position(s)
    const cfg = s.activation
    const lltv = d.marketParams.lltv
    const loan = d.loan.symbol, symbol = d.collateral.symbol
    this.assertNotPaused(s)
    if (s.isFrozen) throw new LidoLendRefusalError('MarketFrozen', 'The market is frozen: it takes no new borrowing. Repaying stays possible.')
    if (pos.banned) throw new LidoLendRefusalError('AddressBanned', 'The guardians of the market have banned this account from borrowing. Repaying and withdrawing collateral stay possible.')
    const debtAfter = pos.debt + amount
    const capacity = borrowCapacity(pos.active, s.price, lltv, cfg.minActivationAmount)
    if (debtAfter > capacity) {
      // Would the collateral still inside the timer make the difference? `unknown`: only the chain can say, so the proof decides.
      const pending = pos.activating > 0n
      const withPending = borrowCapacity(pos.active + pos.activating, s.price, lltv, cfg.minActivationAmount)
      const undecided = pending && pos.maturity === 'unknown' && debtAfter <= withPending
      if (!undecided) {
        if (pending && debtAfter <= withPending) {
          const why = pos.maturity === 'waiting-guardians' ? 'its unlock time has passed, but the guardians have not scanned past it yet' : pos.maturity === 'frozen' ? 'the market is frozen' : 'its activation delay has not passed'
          throw new LidoLendRefusalError('CollateralNotMatured', `The borrow needs the ${pos.activating} ${symbol} base units that are still activating (${why}); the ${pos.active} active ones back at most ${capacity > pos.debt ? capacity - pos.debt : 0n} more ${loan} base units.`, { limit: capacity > pos.debt ? capacity - pos.debt : 0n, requested: amount, ...(pos.maturity === 'waiting-time' && pos.unlockTime !== null ? { until: pos.unlockTime } : pos.maturity === 'waiting-guardians' && pos.guardianFallbackTime !== null ? { until: pos.guardianFallbackTime } : {}) })
        }
        // The timer could not be read, so the collateral still stored as activating may already count. What is
        // certain is that even all of it does not back this amount: that is the reason to give, not the floor.
        if (pending && pos.maturity === 'unknown' && pos.active + pos.activating >= cfg.minActivationAmount) {
          throw new LidoLendRefusalError('InsufficientCollateral', `Borrowing ${amount} would bring the debt to ${debtAfter} ${loan} base units; all the collateral, the ${pos.activating} ${symbol} base units still stored as activating included, backs at most ${withPending} at the market's LLTV (${withPending > pos.debt ? withPending - pos.debt : 0n} more).`, { limit: withPending > pos.debt ? withPending - pos.debt : 0n, requested: amount })
        }
        if (pos.active < cfg.minActivationAmount) {
          throw new LidoLendRefusalError('BelowActivationFloor', `Borrowing needs at least ${cfg.minActivationAmount} ${symbol} base units of active collateral; the position has ${pos.active} (${pos.activating} activating, ${pos.dust} dust).`, { limit: cfg.minActivationAmount, observed: String(pos.active), requested: amount })
        }
        throw new LidoLendRefusalError('InsufficientCollateral', `Borrowing ${amount} would bring the debt to ${debtAfter} ${loan} base units; the active collateral backs at most ${capacity} at the market's LLTV (${capacity > pos.debt ? capacity - pos.debt : 0n} more).`, { limit: capacity > pos.debt ? capacity - pos.debt : 0n, requested: amount })
      }
    }
    if (amount > s.liquidity) throw new LidoLendRefusalError('InsufficientLiquidity', `The market holds only ${s.liquidity} ${loan} base units to borrow right now.`, { limit: s.liquidity, requested: amount })
    const tx = this.tx(d.core.address, this.encode(CORE_ABI, 'borrow', [d.marketParams, amount, 0n, me, me]))
    // The debt as the core will count it: the new shares round up, and so does their value (a wei above debt + amount at most).
    const newShares = toSharesUp(amount, s.state.totalBorrowAssets, s.state.totalBorrowShares)
    const owed = toAssetsUp(pos.borrowShares + newShares, s.state.totalBorrowAssets + amount, s.state.totalBorrowShares + newShares)
    return {
      amount, borrowApy: rateToApyPct(s.borrowRate), debtAfter: owed,
      healthAfter: ratio(maxDebt(pos.collateral, s.price, lltv), owed, 0), ltvAfter: ratio(owed, pos.collateralValue, Number.POSITIVE_INFINITY), tx,
    }
  }

  /** What `borrow` would do, proven with `eth_call`: the health afterwards, the rate and the network fee. */
  override async quoteBorrow(o: LidoLendBorrowOptions): Promise<LidoLendBorrowQuote> {
    const { tx, ...plan } = await this.planBorrow(o)
    await this.prove(tx, 'The borrow')
    return { fee: await this.quoteFee([tx]), ...plan }
  }

  /**
   * Borrows WETH against the account's active wstETH: `borrow(params, amount, 0, account,
   * account)` on the core. Refused up front when the controller would refuse: a paused or frozen
   * market, a banned account, collateral that has not matured, active collateral under the
   * activation threshold or short of the debt at LLTV, or more than the market's liquidity.
   */
  override async borrow(o: LidoLendBorrowOptions): Promise<LidoLendBorrowResult> {
    this.writable('borrow')
    const { tx, ...plan } = await this.planBorrow(o)
    await this.prove(tx, 'The borrow')
    return { ...(await this.send(tx)), ...plan }
  }

  /** @internal */
  async planRepay(o: LidoLendRepayOptions): Promise<{ debt: bigint; repaid: bigint; needed: bigint; balance: bigint; all: boolean; warnings: string[]; approvals: Tx[]; tx: Tx; revoke: Tx[] }> {
    const d = this.deployment
    const all = o?.amount === 'max'
    const asked = all ? 0n : toAmount(o?.amount)
    this.assertToken(o.token, d.loan, 'loan token')
    const me = await this.me()
    this.assertSelf(o.onBehalfOf, me, 'onBehalfOf')
    const warnings = await this.pinWarnings()
    const s = await this.snapshot(me)
    const a = s.account!
    this.assertNotPaused(s)
    if (a.borrowShares === 0n) throw new LidoLendRefusalError('NoPosition', 'The account has no debt on this market.')
    const debt = a.stored.debtAssets
    const core = d.core.address
    if (all) {
      // By shares, so no debt is left behind. Interest accrues until the block that mines it: the
      // allowance covers an hour of it, and what is not used is revoked afterwards.
      const bound = debt + (debt * compounded(s.borrowRate, REPAY_MAX_HEADROOM_SECONDS)) / WAD + 1n
      const approvals = this.approvalFor(d.loan.address, core, bound, a.loanAllowanceCore)
      const tx = this.tx(core, this.encode(CORE_ABI, 'repay', [d.marketParams, 0n, a.borrowShares, me, '0x']), approvals.length > 0 ? FALLBACK_GAS.repay : undefined)
      const revoke = approvals.length > 0 ? [this.tx(d.loan.address, this.encode(ERC20_ABI, 'approve', [core, 0n]), FALLBACK_GAS.approve)] : []
      return { debt, repaid: debt, needed: debt, balance: a.loanBalance, all, warnings, approvals, tx, revoke }
    }
    // By assets. The core turns them into shares rounded down; more shares than the position holds reverts.
    if (toSharesDown(asked, s.state.totalBorrowAssets, s.state.totalBorrowShares) > a.borrowShares) {
      throw new LidoLendRefusalError('ExceedsDebt', `The amount is above the debt of ${debt} ${d.loan.symbol} base units: use 'max' to repay everything.`, { limit: debt, requested: asked })
    }
    const approvals = this.approvalFor(d.loan.address, core, asked, a.loanAllowanceCore)
    const tx = this.tx(core, this.encode(CORE_ABI, 'repay', [d.marketParams, asked, 0n, me, '0x']), approvals.length > 0 ? FALLBACK_GAS.repay : undefined)
    return { debt, repaid: asked, needed: asked, balance: a.loanBalance, all, warnings, approvals, tx, revoke: [] }
  }

  /** What `repay` would do: the debt, what is repaid, the transactions it takes and the network fee. Signs nothing. */
  override async quoteRepay(o: LidoLendRepayOptions): Promise<LidoLendRepayQuote> {
    const plan = await this.planRepay(o)
    const proven = await this.proveQuote(plan, plan.balance >= plan.needed, 'The repayment')
    return { fee: await this.quoteFee([...plan.approvals, plan.tx, ...plan.revoke]), debt: plan.debt, repaid: plan.repaid, approvals: plan.approvals.length, revokes: plan.revoke.length, proven, warnings: plan.warnings }
  }

  /**
   * Repays WETH debt on the core. An amount repays exactly that, after an exact approval.
   * `'max'` repays every borrow share, so nothing is left: because interest accrues until the
   * transaction is mined, its approval covers the debt plus an hour of interest, and once the
   * repayment is mined the module sets what is left of that allowance back to 0 with one more
   * transaction (`revokeHash`). Stays available, with a warning, when the pins no longer match.
   */
  override async repay(o: LidoLendRepayOptions): Promise<LidoLendRepayResult> {
    this.writable('repay')
    const plan = await this.planRepay(o)
    if (plan.balance < plan.needed) throw new InsufficientFundsError(plan.needed, plan.balance, this.deployment.loan.symbol)
    const sent = await this.execute(plan, 'The repayment')
    const result: LidoLendRepayResult = { ...sent, debt: plan.debt, repaid: plan.repaid, warnings: [...plan.warnings] }
    if (plan.revoke.length > 0) {
      // The repayment is sent: nothing below may lose its hash.
      try {
        await this.wait(sent.hash)
        const d = this.deployment
        const left = await this.client.readContract({ address: d.loan.address, abi: ERC20_ABI, functionName: 'allowance', args: [await this.me(), d.core.address] })
        if (left > 0n) {
          const revoked = await this.send(plan.revoke[0]!)
          result.revokeHash = revoked.hash
          result.fee += revoked.fee
        }
      } catch (e) {
        result.warnings.push(`The repayment was sent, but the unused part of the ${this.deployment.loan.symbol} allowance to the core could not be set back to 0 (${String((e as Error)?.message ?? e).split('\n')[0]!.slice(0, 160)}): revoke it once the repayment is mined.`)
      }
    }
    return result
  }
}
