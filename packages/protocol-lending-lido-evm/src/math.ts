// The arithmetic the module does itself, in bigint until the last display figure: the core's
// share accounting (virtual shares, rounding in the protocol's favour), interest accrual, what a
// given amount of collateral can back, and the state of a collateral activation timer.
import { bigintToNumber } from '@anywalletkit/core'
import { encodeAbiParameters, keccak256, type Hex } from 'viem'
import type { LidoLendMarketParams } from './pins.js'

export const WAD = 10n ** 18n
/** Virtual shares and assets of the core's share accounting (a share is 1e-6 of an asset unit at the start). */
export const VIRTUAL_SHARES = 10n ** 6n
export const VIRTUAL_ASSETS = 1n
/** Scale of the oracle price: loan base units per collateral base unit, times 1e36. */
export const ORACLE_PRICE_SCALE = 10n ** 36n
export const SECONDS_PER_YEAR = 31_536_000

/** The core's market totals. */
export interface MarketState {
  totalSupplyAssets: bigint
  totalSupplyShares: bigint
  totalBorrowAssets: bigint
  totalBorrowShares: bigint
  lastUpdate: bigint
  fee: bigint
}

const mulDivDown = (x: bigint, y: bigint, d: bigint): bigint => (x * y) / d
const mulDivUp = (x: bigint, y: bigint, d: bigint): bigint => (x * y + (d - 1n)) / d

export const toSharesDown = (assets: bigint, totalAssets: bigint, totalShares: bigint): bigint => mulDivDown(assets, totalShares + VIRTUAL_SHARES, totalAssets + VIRTUAL_ASSETS)
export const toSharesUp = (assets: bigint, totalAssets: bigint, totalShares: bigint): bigint => mulDivUp(assets, totalShares + VIRTUAL_SHARES, totalAssets + VIRTUAL_ASSETS)
export const toAssetsDown = (shares: bigint, totalAssets: bigint, totalShares: bigint): bigint => mulDivDown(shares, totalAssets + VIRTUAL_ASSETS, totalShares + VIRTUAL_SHARES)
export const toAssetsUp = (shares: bigint, totalAssets: bigint, totalShares: bigint): bigint => mulDivUp(shares, totalAssets + VIRTUAL_ASSETS, totalShares + VIRTUAL_SHARES)

/** The market id: keccak256 of the five parameters, ABI-encoded. */
export function marketIdOf(p: LidoLendMarketParams): Hex {
  return keccak256(encodeAbiParameters(
    [{ type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'uint256' }],
    [p.loanToken, p.collateralToken, p.oracle, p.irm, p.lltv],
  ))
}

/** e^(x·n) − 1 to the third order, the way the core compounds a per-second rate over `n` seconds. */
export function compounded(ratePerSecond: bigint, seconds: bigint): bigint {
  const first = ratePerSecond * seconds
  const second = mulDivDown(first, first, 2n * WAD)
  const third = mulDivDown(second, first, 3n * WAD)
  return first + second + third
}

/**
 * The market totals after the interest the core would book at `now`: debt and supply grow by the
 * compounded borrow rate, and the fee's part of the interest becomes supply shares of the fee
 * recipient. `position` values computed from the result match the next on-chain touch.
 */
export function accrue(m: MarketState, borrowRate: bigint, now: bigint): MarketState {
  const elapsed = now - m.lastUpdate
  if (elapsed <= 0n) return { ...m }
  if (borrowRate === 0n || m.totalBorrowAssets === 0n) return { ...m, lastUpdate: now }
  const interest = mulDivDown(m.totalBorrowAssets, compounded(borrowRate, elapsed), WAD)
  const totalBorrowAssets = m.totalBorrowAssets + interest
  const totalSupplyAssets = m.totalSupplyAssets + interest
  let totalSupplyShares = m.totalSupplyShares
  if (m.fee !== 0n) {
    const feeAmount = mulDivDown(interest, m.fee, WAD)
    totalSupplyShares += toSharesDown(feeAmount, totalSupplyAssets - feeAmount, totalSupplyShares)
  }
  return { totalSupplyAssets, totalSupplyShares, totalBorrowAssets, totalBorrowShares: m.totalBorrowShares, lastUpdate: now, fee: m.fee }
}

/** Per-second WAD rate → APY in percent, continuously compounded (display only). */
export function rateToApyPct(ratePerSecond: bigint): number {
  return (Math.exp((bigintToNumber(ratePerSecond) / 1e18) * SECONDS_PER_YEAR) - 1) * 100
}

/** Lender APY in percent: borrow APY × utilisation × (1 − fee) (display only). */
export function supplyApyPct(borrowApyPct: number, m: MarketState): number {
  if (m.totalSupplyAssets === 0n) return 0
  return borrowApyPct * (bigintToNumber(m.totalBorrowAssets) / bigintToNumber(m.totalSupplyAssets)) * (1 - bigintToNumber(m.fee) / 1e18)
}

/** Loan-token value of `collateral` at the oracle price, rounded down. */
export const collateralValue = (collateral: bigint, price: bigint): bigint => mulDivDown(collateral, price, ORACLE_PRICE_SCALE)

/** The most debt `collateral` can back at the market's LLTV, rounded down. */
export const maxDebt = (collateral: bigint, price: bigint, lltv: bigint): bigint => mulDivDown(collateralValue(collateral, price), lltv, WAD)

/**
 * The most debt `active` collateral can back under the controller's rule: nothing at all below
 * `minActivationAmount`, otherwise value × LLTV.
 */
export function borrowCapacity(active: bigint, price: bigint, lltv: bigint, minActivationAmount: bigint): bigint {
  return active < minActivationAmount ? 0n : maxDebt(active, price, lltv)
}

/** The least collateral whose {@link maxDebt} covers `debt` (0 for no debt). Exact for the two roundings. */
export function minCollateralFor(debt: bigint, price: bigint, lltv: bigint): bigint {
  if (debt === 0n) return 0n
  if (price === 0n || lltv === 0n) throw new RangeError('minCollateralFor needs a price and an LLTV above zero')
  const value = mulDivUp(debt, WAD, lltv)
  return mulDivUp(value, ORACLE_PRICE_SCALE, price)
}

/** The oracle price at which `collateral` stops covering `debt`; null without debt or collateral. */
export function liquidationPrice(collateral: bigint, debt: bigint, lltv: bigint): bigint | null {
  if (debt === 0n || collateral === 0n || lltv === 0n) return null
  return mulDivUp(mulDivUp(debt, WAD, lltv), ORACLE_PRICE_SCALE, collateral)
}

/** A ratio of two base-unit amounts as a number (display only); `whenZero` for a zero denominator. */
export function ratio(numerator: bigint, denominator: bigint, whenZero: number): number {
  if (denominator === 0n) return whenZero
  return bigintToNumber((numerator * 1_000_000_000n) / denominator) / 1e9
}

/**
 * Whether activating collateral has become borrowable. The controller applies maturity lazily, on
 * the borrower's next action, so the amount it stores as "activating" can be long matured.
 * - `none`: nothing is activating.
 * - `matured`: the next action of the borrower counts it as active.
 * - `waiting-time`: the unlock time has not come.
 * - `waiting-guardians`: the unlock time has passed, but the guardians have not scanned past it
 *   and the fallback delay since the timer's start has not passed.
 * - `frozen`: the market is frozen, which defers every maturation.
 * - `banned`: the account is banned; its collateral never matures.
 * - `unknown`: only the guardian fallback could mature it, and the timer's start could not be read.
 */
export type MaturityState = 'none' | 'matured' | 'waiting-time' | 'waiting-guardians' | 'frozen' | 'banned' | 'unknown'

export interface MaturityInput {
  /** Collateral inside the timer, as the controller stores it. */
  activating: bigint
  /** Unlock time the controller reports (start + delay + guardian surcharge); 0 without a timer. */
  unlockTime: bigint
  banned: boolean
  frozen: boolean
  /** Timestamp of the block the position was read at. */
  now: bigint
  /** How far the guardian quorum has scanned (a timestamp). */
  frontier: bigint
  /** Seconds after the timer's start at which maturity no longer needs the guardians; 0 = no guardian gate. */
  maxGuardiansQuorumDelay: bigint
  /** Start of the timer, when it could be read; null otherwise. */
  start: bigint | null
}

/** The maturity rule, as the controller applies it on the borrower's next action. */
export function maturityOf(i: MaturityInput): MaturityState {
  if (i.activating === 0n || i.unlockTime === 0n) return 'none'
  if (i.banned) return 'banned'
  if (i.frozen) return 'frozen'
  if (i.now < i.unlockTime) return 'waiting-time'
  if (i.unlockTime <= i.frontier) return 'matured'
  if (i.maxGuardiansQuorumDelay === 0n) return 'matured'
  if (i.start === null) return 'unknown'
  return i.now >= i.start + i.maxGuardiansQuorumDelay ? 'matured' : 'waiting-guardians'
}

/** True when a read of the timer's start is the only thing that can decide {@link maturityOf}. */
export function maturityNeedsStart(i: Omit<MaturityInput, 'start'>): boolean {
  return maturityOf({ ...i, start: null }) === 'unknown'
}

/** Where a collateral deposit lands. */
export type DepositBucket = 'active' | 'dust' | 'activating'

export interface DepositInput {
  amount: bigint
  /** Dust the position holds now. */
  dust: bigint
  /** Collateral still inside a running timer after maturity is applied (0 when it has matured). */
  activating: bigint
  /** Unlock time of that running timer, guardian surcharge included; 0 when none runs. */
  unlockTime: bigint
  minDepositAmount: bigint
  minActivationAmount: bigint
  /** The caller's deposits skip the timer (`hasInstantActivation`). */
  instant: boolean
  now: bigint
  /** `currentActivationDelay(amount + dust)`: the delay the market's recent inflow gives this deposit. */
  baseDelay: bigint
  /** Seconds the guardians' flags and suspect reports on the account add to a timer that starts now. */
  surcharge: bigint
}

export type DepositOutcome =
  | { ok: false; rule: 'DepositTooSmall' | 'DustNotResolved' }
  | {
    ok: true
    bucket: DepositBucket
    dustAfter: bigint
    activatingAfter: bigint
    /** When the activating collateral can mature at the earliest; null when nothing is activating afterwards. */
    unlockTime: bigint | null
    /** The deposit pushes the unlock time of collateral that was already activating. */
    restartsTimer: boolean
  }

/**
 * What the controller does with a collateral deposit: refuses it (under the minimum deposit, or
 * onto dust without reaching the activation threshold), holds it as dust, or puts it, together
 * with any dust, into the activation timer. All activating collateral shares one timer: a deposit
 * whose own delay ends later than the running timer restarts it for the whole amount.
 */
export function depositOutcome(i: DepositInput): DepositOutcome {
  if (i.instant) return { ok: true, bucket: 'active', dustAfter: i.dust, activatingAfter: i.activating, unlockTime: i.activating > 0n ? i.unlockTime : null, restartsTimer: false }
  if (i.amount < i.minDepositAmount) return { ok: false, rule: 'DepositTooSmall' }
  const withDust = i.amount + i.dust
  if (withDust < i.minActivationAmount) {
    if (i.dust !== 0n) return { ok: false, rule: 'DustNotResolved' }
    return { ok: true, bucket: 'dust', dustAfter: withDust, activatingAfter: i.activating, unlockTime: i.activating > 0n ? i.unlockTime : null, restartsTimer: false }
  }
  const fresh = i.now + i.baseDelay + i.surcharge
  const running = i.activating > 0n ? i.unlockTime : 0n
  const restarts = fresh > running
  return { ok: true, bucket: 'activating', dustAfter: 0n, activatingAfter: i.activating + withDust, unlockTime: restarts ? fresh : running, restartsTimer: restarts && i.activating > 0n }
}

export interface WithdrawCollateralInput {
  amount: bigint
  /** The position's whole collateral on the core. */
  collateral: bigint
  dust: bigint
  /** Collateral still inside a running timer after maturity is applied. */
  activating: bigint
  /** True while `activatingLockDuration` since the timer's start has not passed. */
  locked: boolean
  /** Debt in loan base units, rounded up. */
  debt: bigint
  price: bigint
  lltv: bigint
  minActivationAmount: bigint
}

export type WithdrawCollateralOutcome =
  | { ok: false; rule: 'ExceedsCollateral' | 'ActivatingCollateralLocked' | 'InactiveCollateralNotCleared' | 'BelowActivationFloor' | 'InsufficientCollateral' }
  | { ok: true; inactiveCleared: bigint; activeAfter: bigint; collateralAfter: bigint }

/**
 * The controller's rules for a collateral withdrawal. Collateral that is not active yet (dust and
 * activating) leaves whole or not at all: while the activating lock runs only active collateral
 * can leave; after it, a withdrawal must take at least all of the inactive collateral. With debt,
 * the active collateral left must be at least `minActivationAmount` and cover the debt at LLTV.
 */
export function withdrawCollateralOutcome(i: WithdrawCollateralInput): WithdrawCollateralOutcome {
  if (i.amount > i.collateral) return { ok: false, rule: 'ExceedsCollateral' }
  const inactive = i.dust + i.activating
  const active = i.collateral - inactive
  let inactiveAfter = inactive
  if (inactive > 0n) {
    if (i.activating > 0n && i.locked) {
      if (i.amount > active) return { ok: false, rule: 'ActivatingCollateralLocked' }
    } else {
      if (i.amount < inactive) return { ok: false, rule: 'InactiveCollateralNotCleared' }
      inactiveAfter = 0n
    }
  }
  const collateralAfter = i.collateral - i.amount
  const activeAfter = collateralAfter - inactiveAfter
  if (i.debt > 0n) {
    if (activeAfter < i.minActivationAmount) return { ok: false, rule: 'BelowActivationFloor' }
    if (i.debt > maxDebt(activeAfter, i.price, i.lltv)) return { ok: false, rule: 'InsufficientCollateral' }
  }
  return { ok: true, inactiveCleared: inactive - inactiveAfter, activeAfter, collateralAfter }
}

/**
 * The most collateral a position can withdraw now under {@link withdrawCollateralOutcome}, and
 * the least (above zero) a withdrawal must take; `max` is 0 when nothing can leave.
 */
export function withdrawCollateralBounds(i: Omit<WithdrawCollateralInput, 'amount'>): { min: bigint; max: bigint } {
  const inactive = i.dust + i.activating
  const active = i.collateral - inactive
  const lockedNow = i.activating > 0n && i.locked
  // Active collateral that has to stay behind for the debt.
  let keep = 0n
  if (i.debt > 0n) {
    keep = minCollateralFor(i.debt, i.price, i.lltv)
    if (keep < i.minActivationAmount) keep = i.minActivationAmount
  }
  if (active < keep) return { min: 0n, max: 0n }
  const fromActive = active - keep
  if (inactive === 0n) return { min: fromActive > 0n ? 1n : 0n, max: fromActive }
  if (lockedNow) return { min: fromActive > 0n ? 1n : 0n, max: fromActive }
  return { min: inactive, max: inactive + fromActive }
}
