// What a Trueo market is to this module, and the checks that decide what may be done with one.
// Everything here is pure: the protocol class reads the chain and hands the answers in, so each
// check can be tested on its own.
import { NetworkError, bigintToNumber, type PredictionMarket, type PredictionMarketStatus } from '@anywalletkit/core'
import { getAddress, type Address, type Hex } from 'viem'
import type { TrueoRefusalCode } from './errors.js'
import { OUTCOME_DECIMALS, TRUEO_MANAGER, collateralAt, hookAt, mastercopyOfCode, type TrueoCollateral, type TrueoMastercopy } from './pins.js'
import { V4_MAX_LP_FEE, poolIdOf, sortCurrencies, type PoolKey } from './v4.js'

/** The two outcomes of every Trueo market. */
export type TrueoOutcome = 'yes' | 'no'

/** `MarketStatus` as `getCurrentStatus()` returns it (MarketEnums.sol). */
export const TRUEO_STATUS = Object.freeze({
  Created: 0, OpenForResolution: 1, ResolutionProposed: 2, DisputeRaised: 3, SetByCouncil: 4, ResetByCouncil: 5, EscalatedDisputeRaised: 6, Finalized: 7,
} as const)
/** `winningPosition()`: 0 unresolved, 1 YES, 2 NO, 3 CANCELED. */
export const TRUEO_POSITION = Object.freeze({ None: 0, Yes: 1, No: 2, Canceled: 3 } as const)

/** One outcome token's Uniswap v4 pool, as a V2 market names it and as it is now. */
export interface TrueoPool {
  /** The pool key the market reports for this outcome. */
  key: PoolKey
  /** `keccak256(abi.encode(key))`. */
  id: Hex
  /** The pinned hook generation of the key, or null when the key names another hook. */
  hook: '2.0.0' | '1.1.0' | null
  /** The hook's fee on a swap's output, basis points (`feeNumerator()`), or null when it could not be read. */
  hookFeeBps: number | null
  /** The pool has a price (`sqrtPriceX96` is not 0). */
  initialized: boolean
  /** The hook has paused the pool. */
  paused: boolean
  /** `sqrtPriceX96` of the pool; 0n when it has none. */
  sqrtPriceX96: bigint
}

/** A Trueo market: the shared {@link PredictionMarket} plus what is specific to the protocol. */
export interface TrueoMarket extends PredictionMarket {
  /** The market contract (checksummed); the same as `id`. */
  address: Address
  /** `VERSION()` of the implementation the market clones. */
  version: TrueoMastercopy['version']
  /** `v2`: tradable in Uniswap v4 pools. `v1`: positions, merge and redeem only. */
  kind: TrueoMastercopy['kind']
  /** `getCurrentStatus()`, 0 to 7 ({@link TRUEO_STATUS}). */
  rawStatus: number
  /** `winningPosition()`, 0 to 3 ({@link TRUEO_POSITION}). */
  winningPosition: number
  /** The market itself is paused (`paused()`): no split, merge or redeem. */
  paused: boolean
  /** The manager is paused: no market accepts a split, merge or redeem. */
  managerPaused: boolean
  /** Unix seconds the market was created. */
  createdAt: number
  /** Where the result will be read from, as the market states it. */
  source: string
  /** Free text the market carries (resolution rules). */
  additionalInfo: string
  /** Most YES (and most NO) tokens that may exist, base units. */
  cap: bigint
  /** The YES and NO token contracts. */
  tokens: Record<TrueoOutcome, Address>
  /** The outcome pools of a V2 market; absent for V1. */
  pools?: Record<TrueoOutcome, TrueoPool>
  /**
   * Why `buy` / `sell` would be refused right now, or absent when the market trades. The clock is
   * not part of it: a market past its end of trading already reports status `closed`.
   */
  notTradable?: { code: TrueoRefusalCode; message: string }
}

/** What one market answered, before any check. `undefined` marks a read that reverted. */
export interface RawMarket {
  address: Address
  /** Runtime code at the address. */
  code: Hex | undefined
  /** `manager.isActiveMarket(address)`. */
  active: boolean | undefined
  managerPaused: boolean | undefined
  marketManager: Address | undefined
  rawStatus: number | undefined
  winningPosition: bigint | undefined
  paymentToken: Address | undefined
  yesToken: Address | undefined
  noToken: Address | undefined
  question: string | undefined
  source: string | undefined
  additionalInfo: string | undefined
  endOfTrading: bigint | undefined
  createdAt: bigint | undefined
  paused: boolean | undefined
  cap: bigint | undefined
  /** V2 only. */
  poolKeys: readonly [PoolKey, PoolKey] | undefined
  poolIds: readonly [Hex, Hex] | undefined
  hookAddress: Address | undefined
}

/** What the two pools of a V2 market answered. */
export interface RawPools {
  yes: { sqrtPriceX96: bigint | undefined; paused: boolean | undefined; hookFeeBps: bigint | undefined }
  no: { sqrtPriceX96: bigint | undefined; paused: boolean | undefined; hookFeeBps: bigint | undefined }
}

/** A failed check: the refusal's name, a sentence, and the two values compared. */
export interface Problem { code: TrueoRefusalCode; message: string; expected?: string; observed?: string }

const lc = (a: string): string => a.toLowerCase()
const sameAddr = (a: string | undefined, b: string | undefined): boolean => !!a && !!b && lc(a) === lc(b)

/** The neutral status of a market from its raw status and winning position. */
export function statusOf(rawStatus: number, winningPosition: number): PredictionMarketStatus {
  switch (rawStatus) {
    case TRUEO_STATUS.Created: return 'trading'
    case TRUEO_STATUS.OpenForResolution: return 'closed'
    case TRUEO_STATUS.ResolutionProposed: case TRUEO_STATUS.SetByCouncil: return 'resolving'
    case TRUEO_STATUS.DisputeRaised: case TRUEO_STATUS.ResetByCouncil: case TRUEO_STATUS.EscalatedDisputeRaised: return 'disputed'
    case TRUEO_STATUS.Finalized: return winningPosition === TRUEO_POSITION.Canceled ? 'cancelled' : 'resolved'
    default: return 'closed'
  }
}

/**
 * Identity of a market, in the order the checks run: (a) the pinned manager lists it, (b) its code
 * is the EIP-1167 clone of a pinned implementation, its `marketManager()` is the pinned manager,
 * (c) it is paid in TYD, or in USDC when it is a V1 market. Returns the mastercopy and collateral,
 * or the first failed check. A read that did not answer fails its check: it never passes.
 */
export function identify(raw: RawMarket): { mastercopy: TrueoMastercopy; collateral: TrueoCollateral } | Problem {
  if (raw.active !== true) {
    return { code: 'NotAMarket', message: `${raw.address} is not a market of the Trueo manager ${TRUEO_MANAGER} (isActiveMarket is not true).`, expected: 'true', observed: String(raw.active) }
  }
  const mastercopy = mastercopyOfCode(raw.code)
  if (!mastercopy) {
    const size = raw.code && raw.code !== '0x' ? `${(raw.code.length - 2) / 2} bytes of other code` : 'no code'
    return { code: 'UnknownMarketCode', message: `${raw.address} is not an EIP-1167 clone of a pinned Trueo market implementation (${size}).`, expected: 'a clone of a pinned implementation', observed: size }
  }
  if (!sameAddr(raw.marketManager, TRUEO_MANAGER)) {
    return { code: 'ForeignManager', message: `${raw.address} names ${String(raw.marketManager)} as its manager, not ${TRUEO_MANAGER}.`, expected: TRUEO_MANAGER, observed: String(raw.marketManager) }
  }
  const collateral = raw.paymentToken ? collateralAt(raw.paymentToken) : undefined
  if (!collateral || (collateral.symbol === 'USDC' && mastercopy.kind !== 'v1')) {
    return {
      code: 'UnsupportedCollateral',
      message: `${raw.address} is paid in ${String(raw.paymentToken)}: only markets in TYD (or USDC for V1 markets) are supported. Markets collateralised by another market's YES / NO token are out of scope.`,
      expected: 'TYD, or USDC for a V1 market', observed: String(raw.paymentToken),
    }
  }
  return { mastercopy, collateral }
}

/** True for the answer of a failed check. */
export const isProblem = (x: unknown): x is Problem => typeof x === 'object' && x !== null && typeof (x as Problem).code === 'string' && typeof (x as Problem).message === 'string'

/**
 * Why a pool key is not the pool of `token` against `collateral` under a pinned hook, or null:
 * the hook is one of the two pinned ones and the one the market names; the currencies are exactly
 * {token, collateral} in order; the fee is static and the tick spacing in range; the id computed
 * from the key is the id the market reports.
 */
export function poolKeyProblem(key: PoolKey, reportedId: Hex | undefined, token: Address, collateral: Address, marketHook: Address | undefined): Problem | null {
  const hook = hookAt(key.hooks)
  if (!hook) return { code: 'UnknownHook', message: `The pool's hook ${key.hooks} is not a pinned Trueo hook.`, expected: 'a pinned hook', observed: key.hooks }
  if (!sameAddr(marketHook, key.hooks)) return { code: 'UnknownHook', message: `The pool's hook ${key.hooks} is not the hook the market names (${String(marketHook)}).`, expected: String(marketHook), observed: key.hooks }
  let sorted: [Address, Address]
  try { sorted = sortCurrencies(token, collateral) } catch { return { code: 'PoolKeyMismatch', message: 'The outcome token and the collateral are the same address.' } }
  if (!sameAddr(key.currency0, sorted[0]) || !sameAddr(key.currency1, sorted[1])) {
    return { code: 'PoolKeyMismatch', message: `The pool trades ${key.currency0} / ${key.currency1}, not the outcome token and the collateral.`, expected: `${sorted[0]} / ${sorted[1]}`, observed: `${key.currency0} / ${key.currency1}` }
  }
  if (!Number.isInteger(key.fee) || key.fee < 0 || key.fee > V4_MAX_LP_FEE) {
    return { code: 'PoolKeyMismatch', message: `The pool's fee ${key.fee} is not a static fee.`, expected: `0..${V4_MAX_LP_FEE}`, observed: String(key.fee) }
  }
  if (!Number.isInteger(key.tickSpacing) || key.tickSpacing < 1 || key.tickSpacing > 32_767) {
    return { code: 'PoolKeyMismatch', message: `The pool's tick spacing ${key.tickSpacing} is out of range.`, expected: '1..32767', observed: String(key.tickSpacing) }
  }
  const id = poolIdOf(key)
  if (!reportedId || lc(reportedId) !== id) {
    return { code: 'PoolKeyMismatch', message: `The pool key hashes to ${id}, the market reports pool ${String(reportedId)}.`, expected: String(reportedId), observed: id }
  }
  return null
}

/** The pool's fee in basis points (a pip is a hundredth of a basis point). */
export const poolFeeBps = (key: PoolKey): number => key.fee / 100

/**
 * Collateral per share from a pool's `sqrtPriceX96`, as a decimal number: the pool's mid price
 * before fees. Display only.
 */
export function priceFromSqrt(sqrtPriceX96: bigint, key: PoolKey, collateral: TrueoCollateral): number | undefined {
  if (sqrtPriceX96 <= 0n) return undefined
  // price = currency1 per currency0 in base units = sqrtP² / 2^192; scaled by 1e36 so a ratio near 1e-13 keeps its digits.
  const oneForZero = (sqrtPriceX96 * sqrtPriceX96 * 10n ** 36n) >> 192n
  if (oneForZero === 0n) return undefined
  const ratio = bigintToNumber(oneForZero) / 1e36
  const shift = 10 ** (OUTCOME_DECIMALS - collateral.decimals)
  return (lc(key.currency1) === lc(collateral.token) ? ratio : 1 / ratio) * shift
}

const UNIT = (collateral: TrueoCollateral): bigint => 10n ** BigInt(OUTCOME_DECIMALS - collateral.decimals)

/** Shares of each outcome `mint(amount)` creates: the collateral amount scaled to 18 decimals. */
export const sharesForCollateral = (amount: bigint, collateral: TrueoCollateral): bigint => amount * UNIT(collateral)
/** Collateral `burn(shares)` and `redeem(shares)` pay: shares scaled down to the collateral's decimals, rounded down. */
export const collateralForShares = (shares: bigint, collateral: TrueoCollateral): bigint => shares / UNIT(collateral)
/**
 * Collateral `withdrawFromCanceledMarket()` pays for every YES and NO token the account holds:
 * half a unit per token, computed as the contract does (`total × 5·10^(d−1) / 10^18`).
 */
export const cancelledRefund = (yes: bigint, no: bigint, collateral: TrueoCollateral): bigint => ((yes + no) * 5n * 10n ** BigInt(collateral.decimals - 1)) / 10n ** BigInt(OUTCOME_DECIMALS)

/**
 * What `redeem` pays `yes` / `no` shares of a market right now: 0 before the result is final, the
 * winning side at par once it is, half a unit per token of a cancelled market.
 */
export function claimableOf(market: Pick<TrueoMarket, 'rawStatus' | 'winningPosition' | 'collateral'>, yes: bigint, no: bigint): bigint {
  if (market.rawStatus !== TRUEO_STATUS.Finalized) return 0n
  const collateral = collateralAt(market.collateral.token)
  if (!collateral) return 0n
  if (market.winningPosition === TRUEO_POSITION.Yes) return collateralForShares(yes, collateral)
  if (market.winningPosition === TRUEO_POSITION.No) return collateralForShares(no, collateral)
  if (market.winningPosition === TRUEO_POSITION.Canceled) return cancelledRefund(yes, no, collateral)
  return 0n
}

/**
 * Builds the market from its raw answers, or returns the identity check that failed. What stops
 * trading (a V1 market, a closed or paused market, a pool that fails a check) does not fail the
 * market: it is recorded in `notTradable`, since positions, merge and redeem do not use the pools.
 */
export function buildMarket(raw: RawMarket, pools: RawPools | undefined): TrueoMarket | Problem {
  const id = identify(raw)
  if (isProblem(id)) return id
  const { mastercopy, collateral } = id
  // A pinned clone answers every one of these views: a missing answer is the RPC's, not the market's.
  const missing = (['rawStatus', 'winningPosition', 'yesToken', 'noToken', 'question', 'endOfTrading', 'createdAt', 'paused', 'cap'] as const).filter((k) => raw[k] === undefined)
  if (missing.length > 0) throw new NetworkError(`${raw.address} did not answer ${missing.join(', ')}.`)
  const rawStatus = raw.rawStatus!
  const winningPosition = bigintToNumber(raw.winningPosition!)
  const status = statusOf(rawStatus, winningPosition)
  const tokens = { yes: getAddress(raw.yesToken!), no: getAddress(raw.noToken!) }

  // Why the market does not trade, most general reason first.
  const reasons: Problem[] = []
  if (mastercopy.kind !== 'v2') reasons.push({ code: 'V1NotTradable', message: `${raw.address} is a V1 market (Uniswap v3 pools): this module does not trade it.` })
  if (rawStatus !== TRUEO_STATUS.Created) reasons.push({ code: 'TradingClosed', message: `${raw.address} is not in its trading phase (status ${status}).` })
  // A pause flag that could not be read is treated as set: an unanswered check never passes.
  if (raw.paused !== false) reasons.push({ code: 'MarketPaused', message: `${raw.address} is paused.` })
  else if (raw.managerPaused !== false) reasons.push({ code: 'MarketPaused', message: 'The Trueo manager is paused.' })

  let builtPools: Record<TrueoOutcome, TrueoPool> | undefined
  if (mastercopy.kind === 'v2') {
    if (!raw.poolKeys) {
      reasons.push({ code: 'PoolKeyMismatch', message: `${raw.address} did not answer getPoolKeys().` })
    } else {
      const one = (which: TrueoOutcome, i: 0 | 1): TrueoPool => {
        const key = raw.poolKeys![i]
        const normalized: PoolKey = { currency0: getAddress(key.currency0), currency1: getAddress(key.currency1), fee: key.fee, tickSpacing: key.tickSpacing, hooks: getAddress(key.hooks) }
        const state = pools?.[which]
        const problem = poolKeyProblem(normalized, raw.poolIds?.[i], tokens[which], collateral.token, raw.hookAddress)
        const sqrtPriceX96 = state?.sqrtPriceX96 ?? 0n
        const paused = state?.paused !== false
        if (problem) reasons.push(problem)
        else if (sqrtPriceX96 === 0n) reasons.push({ code: 'PoolNotInitialized', message: `The ${which.toUpperCase()} pool of ${raw.address} has no price.` })
        else if (paused) reasons.push({ code: 'PoolPaused', message: `The ${which.toUpperCase()} pool of ${raw.address} is paused by its hook.` })
        return {
          key: normalized, id: poolIdOf(normalized), hook: hookAt(normalized.hooks)?.version ?? null,
          hookFeeBps: state?.hookFeeBps === undefined ? null : bigintToNumber(state.hookFeeBps), initialized: sqrtPriceX96 > 0n, paused, sqrtPriceX96,
        }
      }
      builtPools = { yes: one('yes', 0), no: one('no', 1) }
    }
  }
  const notTradable: TrueoMarket['notTradable'] = reasons[0] ? { code: reasons[0].code, message: reasons[0].message } : undefined

  const price = (which: TrueoOutcome): number | undefined => {
    if (status === 'resolved') return winningPosition === (which === 'yes' ? TRUEO_POSITION.Yes : TRUEO_POSITION.No) ? 1 : 0
    if (status === 'cancelled') return 0.5
    const pool = builtPools?.[which]
    // A price only from a pool whose key passed every check.
    if (!pool || !pool.initialized || poolKeyProblem(pool.key, raw.poolIds?.[which === 'yes' ? 0 : 1], tokens[which], collateral.token, raw.hookAddress)) return undefined
    return priceFromSqrt(pool.sqrtPriceX96, pool.key, collateral)
  }
  const outcome = (which: TrueoOutcome) => {
    const p = price(which)
    return { id: which, name: which === 'yes' ? 'Yes' : 'No', token: tokens[which], ...(p !== undefined ? { price: p } : {}) }
  }
  const market: TrueoMarket = {
    id: raw.address, address: raw.address, question: raw.question!, status, closesAt: bigintToNumber(raw.endOfTrading!),
    collateral: { token: collateral.token, symbol: collateral.symbol, decimals: collateral.decimals }, shareDecimals: OUTCOME_DECIMALS,
    outcomes: [outcome('yes'), outcome('no')],
    version: mastercopy.version, kind: mastercopy.kind, rawStatus, winningPosition, paused: raw.paused !== false, managerPaused: raw.managerPaused !== false,
    createdAt: bigintToNumber(raw.createdAt!), source: raw.source ?? '', additionalInfo: raw.additionalInfo ?? '', cap: raw.cap!, tokens,
  }
  if (winningPosition === TRUEO_POSITION.Yes) market.winningOutcome = 'yes'
  if (winningPosition === TRUEO_POSITION.No) market.winningOutcome = 'no'
  if (builtPools) market.pools = builtPools
  if (notTradable) market.notTradable = notTradable
  return market
}
