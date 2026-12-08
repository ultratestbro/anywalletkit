// The module's arithmetic: the core's share accounting and interest against figures the deployed
// contracts computed on mainnet, and the activation and withdrawal rules as pure functions.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  LIDO_LEND_WETH_WSTETH, ORACLE_PRICE_SCALE, WAD, accrue, borrowCapacity, collateralValue, compounded, depositOutcome, liquidationPrice, marketIdOf, maturityNeedsStart, maturityOf,
  maxDebt, minCollateralFor, rateToApyPct, supplyApyPct, toAssetsDown, toAssetsUp, toSharesDown, toSharesUp, withdrawCollateralBounds, withdrawCollateralOutcome,
  type DepositInput, type MarketState, type MaturityInput, type WithdrawCollateralInput,
} from '../src/index.js'

const E18 = 10n ** 18n
const recorded = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/mainnet-accrual.json', import.meta.url)), 'utf8')) as {
  timestamp: string; market: Record<keyof MarketState, string>; borrowRate: string; price: string
  borrowers: Array<{ address: string; borrowShares: string; collateral: string; debtAssets: string }>; vault: { managedSupplyShares: string; totalAssets: string }
}
const PRICE = BigInt(recorded.price)
const LLTV = LIDO_LEND_WETH_WSTETH.marketParams.lltv

describe('against mainnet', () => {
  const raw = Object.fromEntries(Object.entries(recorded.market).map(([k, v]) => [k, BigInt(v)])) as unknown as MarketState
  const state = accrue(raw, BigInt(recorded.borrowRate), BigInt(recorded.timestamp))

  it('accrue + toAssetsUp give the debt the controller computed for each recorded borrower', () => {
    expect(recorded.borrowers.length).toBeGreaterThan(0)
    expect(BigInt(recorded.timestamp)).toBeGreaterThan(raw.lastUpdate) // interest was pending: the stored totals alone would be short
    for (const b of recorded.borrowers) {
      expect(toAssetsUp(BigInt(b.borrowShares), state.totalBorrowAssets, state.totalBorrowShares), b.address).toBe(BigInt(b.debtAssets))
      expect(toAssetsUp(BigInt(b.borrowShares), raw.totalBorrowAssets, raw.totalBorrowShares)).toBeLessThan(BigInt(b.debtAssets))
    }
  })

  it('accrue + toAssetsDown give the vault\'s totalAssets (the fee\'s supply shares included)', () => {
    expect(toAssetsDown(BigInt(recorded.vault.managedSupplyShares), state.totalSupplyAssets, state.totalSupplyShares)).toBe(BigInt(recorded.vault.totalAssets))
    expect(state.totalSupplyShares).toBeGreaterThan(raw.totalSupplyShares)
    expect(state.totalSupplyAssets - raw.totalSupplyAssets).toBe(state.totalBorrowAssets - raw.totalBorrowAssets)
    expect(state.totalBorrowShares).toBe(raw.totalBorrowShares)
    expect(state.lastUpdate).toBe(BigInt(recorded.timestamp))
  })

  it('the recorded borrowers are healthy at the recorded price, as the chain holds them', () => {
    for (const b of recorded.borrowers) expect(maxDebt(BigInt(b.collateral), PRICE, LLTV)).toBeGreaterThanOrEqual(BigInt(b.debtAssets))
  })

  it('the market id is keccak256 of the ABI-encoded parameters', () => {
    expect(marketIdOf(LIDO_LEND_WETH_WSTETH.marketParams)).toBe('0xe4af8961b4e5a779b85d8c461be1007e4b78a7933976e0a5f23121682020de29')
    expect(marketIdOf({ ...LIDO_LEND_WETH_WSTETH.marketParams, lltv: LLTV - 1n })).not.toBe(LIDO_LEND_WETH_WSTETH.marketId)
  })
})

describe('shares and interest', () => {
  it('conversions round in the protocol\'s favour, with virtual shares', () => {
    // An empty market: one asset is a million shares.
    expect(toSharesDown(1n, 0n, 0n)).toBe(1_000_000n)
    expect(toAssetsDown(1_000_000n, 0n, 0n)).toBe(1n)
    expect(toAssetsDown(999_999n, 0n, 0n)).toBe(0n)
    expect(toAssetsUp(1n, 0n, 0n)).toBe(1n)
    for (const [assets, totalAssets, totalShares] of [[7n * E18 + 3n, 905n * E18, 905n * E18 * 999_740n], [1n, 10n ** 30n, 3n], [123_456_789n, 1n, 10n ** 40n]] as const) {
      const down = toSharesDown(assets, totalAssets, totalShares), up = toSharesUp(assets, totalAssets, totalShares)
      expect(up - down === 0n || up - down === 1n).toBe(true)
      expect(toAssetsDown(down, totalAssets, totalShares)).toBeLessThanOrEqual(assets)
      expect(toAssetsUp(up, totalAssets, totalShares)).toBeGreaterThanOrEqual(assets)
    }
  })

  it('compounded is the third-order expansion of e^(rate·t) − 1', () => {
    const rate = 406_497_299n // 1.28 % a year
    const year = 31_536_000n
    const x = Number(rate * year) / 1e18
    expect(Number(compounded(rate, year)) / 1e18).toBeCloseTo(x + x ** 2 / 2 + x ** 3 / 6, 12)
    expect(compounded(rate, 0n)).toBe(0n)
    expect(compounded(0n, year)).toBe(0n)
  })

  it('accrue leaves the totals alone without time, without debt or without a rate, and never goes back in time', () => {
    const m: MarketState = { totalSupplyAssets: 1000n * E18, totalSupplyShares: 1000n * E18 * 1_000_000n, totalBorrowAssets: 700n * E18, totalBorrowShares: 700n * E18 * 1_000_000n, lastUpdate: 1000n, fee: WAD / 10n }
    expect(accrue(m, 406_497_299n, 1000n)).toEqual(m)
    expect(accrue(m, 406_497_299n, 900n)).toEqual(m)
    expect(accrue(m, 0n, 5000n)).toEqual({ ...m, lastUpdate: 5000n })
    expect(accrue({ ...m, totalBorrowAssets: 0n }, 406_497_299n, 5000n)).toEqual({ ...m, totalBorrowAssets: 0n, lastUpdate: 5000n })
    const later = accrue(m, 406_497_299n, 1000n + 86_400n)
    const interest = later.totalBorrowAssets - m.totalBorrowAssets
    expect(interest).toBe((700n * E18 * compounded(406_497_299n, 86_400n)) / WAD)
    expect(later.totalSupplyAssets - m.totalSupplyAssets).toBe(interest)
    // A tenth of the interest belongs to the fee recipient, as new supply shares.
    const feeAssets = toAssetsDown(later.totalSupplyShares - m.totalSupplyShares, later.totalSupplyAssets, later.totalSupplyShares)
    expect(Number(feeAssets) / Number(interest)).toBeCloseTo(0.1, 6)
    // Without a fee no shares are minted.
    expect(accrue({ ...m, fee: 0n }, 406_497_299n, 90_000n).totalSupplyShares).toBe(m.totalSupplyShares)
  })

  it('rates for display', () => {
    expect(rateToApyPct(406_497_299n)).toBeCloseTo(1.2902, 3)
    expect(rateToApyPct(0n)).toBe(0)
    const m: MarketState = { totalSupplyAssets: 1000n * E18, totalSupplyShares: 1n, totalBorrowAssets: 900n * E18, totalBorrowShares: 1n, lastUpdate: 0n, fee: WAD / 10n }
    expect(supplyApyPct(1.29, m)).toBeCloseTo(1.29 * 0.9 * 0.9, 9)
    expect(supplyApyPct(1.29, { ...m, totalSupplyAssets: 0n })).toBe(0)
  })
})

describe('collateral and debt', () => {
  it('maxDebt is value × LLTV, both rounded down; borrowCapacity is nothing under the threshold', () => {
    expect(collateralValue(E18, PRICE)).toBe((E18 * PRICE) / ORACLE_PRICE_SCALE)
    expect(maxDebt(10n * E18, PRICE, LLTV)).toBe((collateralValue(10n * E18, PRICE) * LLTV) / WAD)
    expect(borrowCapacity(10n * E18 - 1n, PRICE, LLTV, 10n * E18)).toBe(0n)
    expect(borrowCapacity(10n * E18, PRICE, LLTV, 10n * E18)).toBe(maxDebt(10n * E18, PRICE, LLTV))
    expect(borrowCapacity(0n, PRICE, LLTV, 0n)).toBe(0n)
  })

  it('minCollateralFor is the exact inverse of maxDebt', () => {
    for (const debt of [1n, 7n, E18, 73_986_760_307_329_611_159n, 10n ** 27n + 13n]) {
      const c = minCollateralFor(debt, PRICE, LLTV)
      expect(maxDebt(c, PRICE, LLTV), String(debt)).toBeGreaterThanOrEqual(debt)
      expect(maxDebt(c - 1n, PRICE, LLTV), String(debt)).toBeLessThan(debt)
    }
    expect(minCollateralFor(0n, PRICE, LLTV)).toBe(0n)
    expect(() => minCollateralFor(1n, 0n, LLTV)).toThrow(RangeError)
  })

  it('liquidationPrice is where the collateral stops covering the debt', () => {
    const collateral = 61_071_551_625_687_430_560n, debt = 73_986_760_307_329_611_159n
    const p = liquidationPrice(collateral, debt, LLTV)!
    expect(maxDebt(collateral, p, LLTV)).toBeGreaterThanOrEqual(debt)
    expect(maxDebt(collateral, p - 10n ** 18n, LLTV)).toBeLessThan(debt)
    expect(p).toBeLessThan(PRICE) // the recorded position is healthy
    expect(liquidationPrice(collateral, 0n, LLTV)).toBeNull()
    expect(liquidationPrice(0n, debt, LLTV)).toBeNull()
  })
})

describe('maturity of activating collateral', () => {
  const base: MaturityInput = { activating: 20n * E18, unlockTime: 10_000n, banned: false, frozen: false, now: 9_999n, frontier: 0n, maxGuardiansQuorumDelay: 172_800n, start: 2_000n }
  const cases: Array<[string, Partial<MaturityInput>, ReturnType<typeof maturityOf>]> = [
    ['nothing activating', { activating: 0n }, 'none'],
    ['no timer', { unlockTime: 0n }, 'none'],
    ['a banned account never matures', { banned: true, now: 10n ** 12n, frontier: 10n ** 12n }, 'banned'],
    ['a freeze defers maturity', { frozen: true, now: 20_000n, frontier: 20_000n }, 'frozen'],
    ['a second before the unlock time', { frontier: 20_000n }, 'waiting-time'],
    ['at the unlock time, scanned by the guardians', { now: 10_000n, frontier: 10_000n }, 'matured'],
    ['past the unlock time, the frontier a second short', { now: 50_000n, frontier: 9_999n }, 'waiting-guardians'],
    ['a second before the fallback since the start', { now: 2_000n + 172_799n, frontier: 9_999n }, 'waiting-guardians'],
    ['at the fallback since the start', { now: 2_000n + 172_800n, frontier: 9_999n }, 'matured'],
    ['no guardian gate configured', { now: 10_000n, maxGuardiansQuorumDelay: 0n }, 'matured'],
    ['only the fallback could tell and the start is unknown', { now: 50_000n, frontier: 9_999n, start: null }, 'unknown'],
    ['the start is unknown but not needed: the frontier covers', { now: 50_000n, frontier: 10_000n, start: null }, 'matured'],
    ['the start is unknown but not needed: too early anyway', { start: null }, 'waiting-time'],
  ]
  for (const [name, patch, expected] of cases) {
    it(`${name} → ${expected}`, () => {
      const input = { ...base, ...patch }
      expect(maturityOf(input)).toBe(expected)
      const { start: _start, ...rest } = input
      expect(maturityNeedsStart(rest)).toBe(expected === 'unknown' || expected === 'waiting-guardians' || (expected === 'matured' && input.now >= input.unlockTime && input.unlockTime > input.frontier && input.maxGuardiansQuorumDelay > 0n))
    })
  }
})

describe('where a collateral deposit lands', () => {
  const base: DepositInput = { amount: 20n * E18, dust: 0n, activating: 0n, unlockTime: 0n, minDepositAmount: E18, minActivationAmount: 10n * E18, instant: false, now: 1_000_000n, baseDelay: 7_500n, surcharge: 0n }
  it('under the minimum deposit: refused', () => expect(depositOutcome({ ...base, amount: E18 - 1n })).toEqual({ ok: false, rule: 'DepositTooSmall' }))
  it('at the minimum, under the threshold, no dust yet: held as dust', () => expect(depositOutcome({ ...base, amount: E18 })).toMatchObject({ ok: true, bucket: 'dust', dustAfter: E18, activatingAfter: 0n, unlockTime: null, restartsTimer: false }))
  it('onto dust, still under the threshold: refused', () => expect(depositOutcome({ ...base, amount: 5n * E18, dust: 4n * E18 })).toEqual({ ok: false, rule: 'DustNotResolved' }))
  it('onto dust, reaching the threshold: dust and deposit activate together', () => expect(depositOutcome({ ...base, amount: 6n * E18, dust: 4n * E18 })).toMatchObject({ ok: true, bucket: 'activating', dustAfter: 0n, activatingAfter: 10n * E18, unlockTime: 1_007_500n, restartsTimer: false }))
  it('the threshold is compared with deposit plus dust only: other collateral does not help', () => expect(depositOutcome({ ...base, amount: 5n * E18, activating: 100n * E18, unlockTime: 1_003_000n })).toMatchObject({ ok: true, bucket: 'dust', activatingAfter: 100n * E18, unlockTime: 1_003_000n }))
  it('a deposit whose delay ends later restarts the running timer for everything', () => expect(depositOutcome({ ...base, activating: 30n * E18, unlockTime: 1_003_000n })).toMatchObject({ ok: true, bucket: 'activating', activatingAfter: 50n * E18, unlockTime: 1_007_500n, restartsTimer: true }))
  it('a deposit whose delay ends earlier keeps the running timer', () => expect(depositOutcome({ ...base, activating: 30n * E18, unlockTime: 1_020_000n })).toMatchObject({ ok: true, activatingAfter: 50n * E18, unlockTime: 1_020_000n, restartsTimer: false }))
  it('the guardians\' surcharge is added to a fresh timer', () => expect(depositOutcome({ ...base, surcharge: 43_200n })).toMatchObject({ ok: true, unlockTime: 1_050_700n }))
  it('an instantly activated caller skips every rule', () => expect(depositOutcome({ ...base, amount: 1n, dust: 4n * E18, instant: true })).toMatchObject({ ok: true, bucket: 'active', dustAfter: 4n * E18, unlockTime: null }))
})

describe('what a collateral withdrawal may take', () => {
  const base: WithdrawCollateralInput = { amount: E18, collateral: 40n * E18, dust: 0n, activating: 0n, locked: false, debt: 0n, price: PRICE, lltv: LLTV, minActivationAmount: 10n * E18 }
  const rule = (patch: Partial<WithdrawCollateralInput>) => { const o = withdrawCollateralOutcome({ ...base, ...patch }); return o.ok ? 'ok' : o.rule }

  it('without debt and without inactive collateral anything up to the whole goes', () => {
    expect(rule({ amount: 40n * E18 })).toBe('ok')
    expect(rule({ amount: 40n * E18 + 1n })).toBe('ExceedsCollateral')
    expect(withdrawCollateralBounds(base)).toEqual({ min: 1n, max: 40n * E18 })
  })

  it('inactive collateral, not locked: all of it or more, never a part', () => {
    const p = { activating: 15n * E18, dust: 2n * E18 }
    expect(rule({ ...p, amount: 17n * E18 - 1n })).toBe('InactiveCollateralNotCleared')
    expect(withdrawCollateralOutcome({ ...base, ...p, amount: 17n * E18 })).toEqual({ ok: true, inactiveCleared: 17n * E18, activeAfter: 23n * E18, collateralAfter: 23n * E18 })
    expect(withdrawCollateralOutcome({ ...base, ...p, amount: 20n * E18 })).toEqual({ ok: true, inactiveCleared: 17n * E18, activeAfter: 20n * E18, collateralAfter: 20n * E18 })
    expect(withdrawCollateralBounds({ ...base, ...p })).toEqual({ min: 17n * E18, max: 40n * E18 })
  })

  it('activating collateral, locked: only the active part, and the timer is left alone', () => {
    const p = { activating: 15n * E18, locked: true }
    expect(rule({ ...p, amount: 25n * E18 + 1n })).toBe('ActivatingCollateralLocked')
    expect(withdrawCollateralOutcome({ ...base, ...p, amount: 25n * E18 })).toEqual({ ok: true, inactiveCleared: 0n, activeAfter: 0n, collateralAfter: 15n * E18 })
    expect(withdrawCollateralBounds({ ...base, ...p })).toEqual({ min: 1n, max: 25n * E18 })
  })

  it('dust is never locked: with only dust the lock flag changes nothing', () => {
    expect(rule({ dust: 3n * E18, locked: true, amount: E18 })).toBe('InactiveCollateralNotCleared')
    expect(rule({ dust: 3n * E18, locked: true, amount: 3n * E18 })).toBe('ok')
  })

  it('with debt the active collateral left stays at the threshold and covers the debt', () => {
    const small = 5n * E18 // needs about 4.1 wstETH: the threshold binds
    expect(rule({ debt: small, amount: 30n * E18 })).toBe('ok')
    expect(rule({ debt: small, amount: 30n * E18 + 1n })).toBe('BelowActivationFloor')
    expect(withdrawCollateralBounds({ ...base, debt: small })).toEqual({ min: 1n, max: 30n * E18 })
    const large = 30n * E18 // needs about 24.46 wstETH
    const keep = minCollateralFor(large, PRICE, LLTV)
    expect(rule({ debt: large, amount: 40n * E18 - keep })).toBe('ok')
    expect(rule({ debt: large, amount: 40n * E18 - keep + 1n })).toBe('InsufficientCollateral')
    expect(withdrawCollateralBounds({ ...base, debt: large })).toEqual({ min: 1n, max: 40n * E18 - keep })
  })

  it('with debt, inactive collateral does not count as cover: nothing can leave when the active part is short', () => {
    // 12 active, 28 activating, debt that needs more than 12 active.
    const p = { activating: 28n * E18, debt: 20n * E18 }
    expect(withdrawCollateralBounds({ ...base, ...p })).toEqual({ min: 0n, max: 0n })
    expect(rule({ ...p, amount: 28n * E18 })).toBe('InsufficientCollateral')
    // With enough active collateral the inactive part can go, whole.
    const q = { activating: 10n * E18, debt: 20n * E18 }
    const keep = minCollateralFor(20n * E18, PRICE, LLTV)
    expect(withdrawCollateralBounds({ ...base, ...q })).toEqual({ min: 10n * E18, max: 10n * E18 + (30n * E18 - keep) })
  })
})
