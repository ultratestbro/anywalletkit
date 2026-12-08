// One test per refusal of the borrower side: what the controller would refuse, refused by the
// module before any approval is sent, under the name of the rule. Each test also shows that the
// fake core refuses the same call, so the module's rule and the model's agree. If a check is
// removed from the module, the operation goes through (or fails later, under another name) and
// its test fails.
import { describe, expect, it } from 'vitest'
import { InsufficientFundsError } from '@anywalletkit/core'
import { encodeFunctionData, type Hex } from 'viem'
import { CORE_ABI } from '../src/abi.js'
import { LidoLendError, LidoLendRefusalError, decodeLidoLendRevert } from '../src/index.js'
import { ADDR, Revert } from './fake-chain.js'
import { E18, OTHER, PARAMS, USER, act, makeWorld, refuses, type FakeAccount, type World } from './fixture.js'

const idle = (account: FakeAccount): boolean => account.sent.length === 0 && !account.calls.some((c) => /^(sign|send|transfer)/.test(c))

/** What the fake core answers to a call from USER, as the name of its error; null when it goes through. Nothing is kept. */
function coreSays(w: World, fn: string, args: readonly unknown[]): string | null {
  const saved = w.chain.s
  const sent = w.chain.sent.length
  try {
    w.chain.send(USER, ADDR.core, encodeFunctionData({ abi: CORE_ABI, functionName: fn, args } as never) as Hex)
    return null
  } catch (e) {
    if (!(e instanceof Revert)) throw e
    return decodeLidoLendRevert(e.data).code ?? 'unknown'
  } finally {
    w.chain.s = saved
    w.chain.sent.length = sent
  }
}
const borrowArgs = (amount: bigint) => [PARAMS, amount, 0n, USER, USER] as const
const withdrawArgs = (amount: bigint) => [PARAMS, amount, USER, USER] as const

/** USER with `collateral` wstETH active and `debt` WETH borrowed, and an unlimited wstETH allowance to the core for `coreSays`. */
function borrower(collateral: bigint, debt: bigint): World {
  const w = makeWorld()
  act.supplyCollateral(w.chain, USER, collateral)
  act.mature(w.chain)
  if (debt > 0n) act.borrow(w.chain, USER, debt)
  act.approve(w.chain, USER, ADDR.wsteth, ADDR.core, 1000n * E18)
  w.chain.sent.length = 0
  w.chain.requests.length = 0
  return w
}

describe('the control: the untouched fixture works', () => {
  it('every entry point the refusals below use succeeds', async () => {
    const w = makeWorld()
    await w.lend.quoteSupplyCollateral({ amount: 30n * E18 })
    await w.lend.supplyCollateral({ token: ADDR.wsteth, amount: 30n * E18 })
    act.mature(w.chain)
    await w.lend.quoteBorrow({ amount: 10n * E18 })
    await w.lend.borrow({ token: ADDR.weth, amount: 10n * E18, onBehalfOf: USER })
    await w.lend.quoteRepay({ amount: E18 })
    await w.lend.repay({ token: ADDR.weth, amount: E18, onBehalfOf: USER })
    await w.lend.quoteWithdrawCollateral({ amount: 5n * E18 })
    await w.lend.withdrawCollateral({ token: ADDR.wsteth, amount: 5n * E18 })
    await w.lend.repay({ amount: 'max' })
    await w.lend.withdrawCollateral({ amount: 'max' })
    expect(w.account.sent).toHaveLength(10) // approvals for the collateral and both repayments, and the revoke after the full one
  })
})

describe('options and chain', () => {
  it('WrongChain: every borrower call of an account on another chain', async () => {
    const w = makeWorld()
    const lend = w.make({ ...w.account, chain: 'eip155:1' })
    await refuses([
      () => lend.quoteSupplyCollateral({ amount: E18 }), () => lend.supplyCollateral({ amount: E18 }), () => lend.quoteBorrow({ amount: E18 }), () => lend.borrow({ amount: E18 }),
      () => lend.quoteRepay({ amount: E18 }), () => lend.repay({ amount: 'max' }), () => lend.quoteWithdrawCollateral({ amount: E18 }), () => lend.withdrawCollateral({ amount: 'max' }),
    ], 'WrongChain')
    expect(w.chain.requests).toHaveLength(0)
    expect(idle(w.account)).toBe(true)
  })

  it('WrongToken: collateral calls take the collateral token, borrow and repay the loan token', async () => {
    const w = makeWorld()
    await refuses([
      () => w.lend.quoteSupplyCollateral({ token: ADDR.weth, amount: E18 }), () => w.lend.supplyCollateral({ token: ADDR.weth, amount: E18 }),
      () => w.lend.quoteWithdrawCollateral({ token: ADDR.weth, amount: E18 }), () => w.lend.withdrawCollateral({ token: OTHER, amount: E18 }),
      () => w.lend.quoteBorrow({ token: ADDR.wsteth, amount: E18 }), () => w.lend.borrow({ token: ADDR.wsteth, amount: E18 }),
      () => w.lend.quoteRepay({ token: ADDR.wsteth, amount: E18 }), () => w.lend.repay({ token: 'ETH', amount: E18 }),
    ], 'WrongToken')
    expect(w.chain.requests).toHaveLength(0)
    expect(idle(w.account)).toBe(true)
  })

  it('Unsupported: borrowing or repaying for another address', async () => {
    const w = borrower(20n * E18, 5n * E18)
    await refuses([
      () => w.lend.quoteBorrow({ amount: E18, onBehalfOf: OTHER }), () => w.lend.borrow({ amount: E18, onBehalfOf: OTHER }),
      () => w.lend.quoteRepay({ amount: E18, onBehalfOf: OTHER }), () => w.lend.repay({ amount: E18, onBehalfOf: OTHER }),
    ], 'Unsupported')
    expect(idle(w.account)).toBe(true)
  })
})

describe('pins', () => {
  it('PinMismatch: an upgraded core refuses new collateral and new borrowing; repaying and withdrawing collateral go on with a warning', async () => {
    const w = borrower(30n * E18, 5n * E18)
    w.chain.implementations.set(ADDR.core.toLowerCase(), OTHER)
    const e = await refuses([
      () => w.lend.quoteSupplyCollateral({ amount: 20n * E18 }), () => w.lend.supplyCollateral({ amount: 20n * E18 }),
      () => w.lend.quoteBorrow({ amount: E18 }), () => w.lend.borrow({ amount: E18 }),
    ], 'PinMismatch')
    expect(e.issues).toHaveLength(1)
    expect(e.issues![0]).toMatchObject({ check: 'implementation', observed: OTHER })
    expect(idle(w.account)).toBe(true)
    const repay = await w.lend.quoteRepay({ amount: E18 })
    expect(repay.warnings).toHaveLength(1)
    expect(repay.warnings[0]).toMatch(/the implementation of core .* is 0x0000000000000000000000000000000000000bad/i)
    expect((await w.lend.quoteWithdrawCollateral({ amount: 5n * E18 })).warnings).toHaveLength(1)
    expect((await w.lend.repay({ amount: 'max' })).warnings).toHaveLength(1)
    expect((await w.lend.withdrawCollateral({ amount: 'max' })).warnings).toHaveLength(1)
    expect(w.chain.position(USER)).toMatchObject({ borrowShares: 0n, collateral: 0n })
  })
})

describe('market state', () => {
  it('MarketPaused: every borrower call, repayment included', async () => {
    const w = borrower(30n * E18, 5n * E18)
    w.chain.pauseFor(7200n)
    const e = await refuses([
      () => w.lend.quoteSupplyCollateral({ amount: 20n * E18 }), () => w.lend.supplyCollateral({ amount: 20n * E18 }), () => w.lend.quoteBorrow({ amount: E18 }), () => w.lend.borrow({ amount: E18 }),
      () => w.lend.quoteRepay({ amount: E18 }), () => w.lend.repay({ amount: 'max' }), () => w.lend.quoteWithdrawCollateral({ amount: E18 }), () => w.lend.withdrawCollateral({ amount: 'max' }),
    ], 'MarketPaused')
    expect(e.until).toBe(w.chain.s.timestamp + 7200n)
    expect(idle(w.account)).toBe(true)
    expect(coreSays(w, 'repay', [PARAMS, E18, 0n, USER, '0x'])).toBe('ResumedExpected')
    expect((await w.lend.getBorrowPosition()).maxBorrow).toBe(0n)
    expect((await w.lend.getBorrowPosition()).maxWithdrawCollateral).toBe(0n)
  })

  it('MarketFrozen: no new borrowing', async () => {
    const w = borrower(30n * E18, 5n * E18)
    w.chain.s.frozen = true
    await refuses([() => w.lend.quoteBorrow({ amount: E18 }), () => w.lend.borrow({ amount: E18 })], 'MarketFrozen')
    expect(coreSays(w, 'borrow', borrowArgs(E18))).toBe('MarketIsFrozen')
    expect((await w.lend.getBorrowPosition()).maxBorrow).toBe(0n)
    expect(idle(w.account)).toBe(true)
    // Repaying stays open.
    await w.lend.repay({ amount: E18 })
  })

  it('MarketFrozen: no collateral withdrawal while debt remains; without debt it goes', async () => {
    const w = borrower(30n * E18, 5n * E18)
    w.chain.s.frozen = true
    await refuses([() => w.lend.quoteWithdrawCollateral({ amount: E18 }), () => w.lend.withdrawCollateral({ amount: 'max' })], 'MarketFrozen')
    expect(coreSays(w, 'withdrawCollateral', withdrawArgs(E18))).toBe('MarketIsFrozen')
    expect((await w.lend.getBorrowPosition()).maxWithdrawCollateral).toBe(0n)
    expect(idle(w.account)).toBe(true)
    await w.lend.repay({ amount: 'max' })
    expect((await w.lend.quoteWithdrawCollateral({ amount: 'max' })).amount).toBe(30n * E18)
    expect(coreSays(w, 'withdrawCollateral', withdrawArgs(30n * E18))).toBeNull()
  })

  it('AddressBanned: a banned account cannot borrow (the latch, or flags at the quorum)', async () => {
    for (const ban of [(w: World) => { w.chain.signal(USER).banned = true }, (w: World) => { w.chain.signal(USER).strikes = 1n }]) {
      const w = borrower(30n * E18, 5n * E18)
      ban(w)
      await refuses([() => w.lend.quoteBorrow({ amount: E18 }), () => w.lend.borrow({ amount: E18 })], 'AddressBanned')
      expect(coreSays(w, 'borrow', borrowArgs(E18))).toBe('AddressBanned')
      expect(await w.lend.getBorrowPosition()).toMatchObject({ banned: true, maxBorrow: 0n })
      expect(idle(w.account)).toBe(true)
      // The way out stays open: repay and take the collateral.
      await w.lend.repay({ amount: 'max' })
      await w.lend.withdrawCollateral({ amount: 'max' })
    }
  })

  it('a banned or frozen account is told that new collateral will not activate', async () => {
    const w = makeWorld()
    w.chain.signal(USER).banned = true
    const banned = await w.lend.quoteSupplyCollateral({ amount: 20n * E18 })
    expect(banned.warnings.join(' ')).toMatch(/banned this account: its collateral does not activate/)
    expect(banned).toMatchObject({ bucket: 'activating', unlockTime: null, delay: null }) // no unlock time is promised
    w.chain.signal(USER).banned = false
    w.chain.s.frozen = true
    const frozen = await w.lend.quoteSupplyCollateral({ amount: 20n * E18 })
    expect(frozen.warnings.join(' ')).toMatch(/frozen: collateral does not activate/)
    expect(frozen.unlockTime).not.toBeNull()
  })
})

describe('collateral deposits', () => {
  it('DepositTooSmall: under the minimum deposit, with the minimum', async () => {
    const w = borrower(20n * E18, 0n)
    const e = await refuses([() => w.lend.quoteSupplyCollateral({ amount: E18 - 1n }), () => w.lend.supplyCollateral({ amount: E18 / 2n })], 'DepositTooSmall')
    expect(e).toMatchObject({ limit: E18, requested: E18 / 2n })
    expect(coreSays(w, 'supplyCollateral', [PARAMS, E18 / 2n, USER, '0x'])).toBe('DepositTooSmall')
    expect(idle(w.account)).toBe(true)
    expect(coreSays(w, 'supplyCollateral', [PARAMS, E18, USER, '0x'])).toBeNull()
  })

  it('DustNotResolved: onto dust, a deposit that does not reach the threshold, with what would', async () => {
    const w = makeWorld()
    act.supplyCollateral(w.chain, USER, 4n * E18)
    act.approve(w.chain, USER, ADDR.wsteth, ADDR.core, 1000n * E18)
    w.chain.sent.length = 0
    const e = await refuses([() => w.lend.quoteSupplyCollateral({ amount: 5n * E18 }), () => w.lend.supplyCollateral({ amount: 6n * E18 - 1n })], 'DustNotResolved')
    expect(e).toMatchObject({ limit: 6n * E18, requested: 6n * E18 - 1n })
    expect(coreSays(w, 'supplyCollateral', [PARAMS, 5n * E18, USER, '0x'])).toBe('DustNotResolved')
    expect(idle(w.account)).toBe(true)
    expect(coreSays(w, 'supplyCollateral', [PARAMS, 6n * E18, USER, '0x'])).toBeNull()
  })

  it('an instantly activated caller skips the deposit rules, as on chain', async () => {
    const w = makeWorld()
    w.chain.s.instant.add(USER.toLowerCase())
    expect(await w.lend.quoteSupplyCollateral({ amount: E18 / 2n })).toMatchObject({ bucket: 'active', delay: null, warnings: [] })
  })

  it('more than the wallet holds is an InsufficientFundsError; the quote is marked unfunded', async () => {
    const w = makeWorld()
    expect((await w.lend.quoteSupplyCollateral({ amount: 500n * E18 })).proven).toBe('unfunded')
    await expect(w.lend.supplyCollateral({ amount: 500n * E18 })).rejects.toBeInstanceOf(InsufficientFundsError)
    expect(idle(w.account)).toBe(true)
  })
})

describe('borrowing', () => {
  it('CollateralNotMatured: the activation delay has not passed, with the unlock time', async () => {
    const w = makeWorld()
    await w.lend.supplyCollateral({ amount: 30n * E18 })
    w.account.sent.length = 0
    w.account.calls.length = 0
    const unlock = (await w.lend.getBorrowPosition()).unlockTime!
    const e = await refuses([() => w.lend.quoteBorrow({ amount: E18 }), () => w.lend.borrow({ amount: E18 })], 'CollateralNotMatured')
    expect(e).toMatchObject({ until: unlock, limit: 0n, requested: E18 })
    expect(e.message).toMatch(/its activation delay has not passed/)
    expect(coreSays(w, 'borrow', borrowArgs(E18))).toBe('InsufficientActiveCollateral')
    expect(idle(w.account)).toBe(true)
  })

  it('CollateralNotMatured: the delay has passed but the guardians have not scanned past it, with the fallback time', async () => {
    const w = makeWorld()
    await w.lend.supplyCollateral({ amount: 30n * E18 })
    w.account.sent.length = 0
    w.account.calls.length = 0
    w.chain.advance(9n * 3600n) // no heartbeat
    const p = await w.lend.getBorrowPosition()
    expect(p).toMatchObject({ maturity: 'waiting-guardians', active: 0n, activating: 30n * E18 })
    expect(p.guardianFallbackTime).toBe(w.chain.activation(USER).start + 172_800n)
    const e = await refuses([() => w.lend.quoteBorrow({ amount: E18 }), () => w.lend.borrow({ amount: E18 })], 'CollateralNotMatured')
    expect(e.until).toBe(p.guardianFallbackTime)
    expect(e.message).toMatch(/guardians have not scanned past it/)
    expect(coreSays(w, 'borrow', borrowArgs(E18))).toBe('InsufficientActiveCollateral')
    expect(idle(w.account)).toBe(true)
    // After the fallback delay the collateral is active without any heartbeat, for the module and for the core.
    w.chain.advance(172_800n)
    expect((await w.lend.getBorrowPosition()).maturity).toBe('matured')
    expect(coreSays(w, 'borrow', borrowArgs(E18))).toBeNull()
    await w.lend.borrow({ amount: E18 })
  })

  it('when the timer cannot be read the module does not guess: the proof decides, with the core\'s own error', async () => {
    const w = makeWorld()
    await w.lend.supplyCollateral({ amount: 30n * E18 })
    w.account.sent.length = 0
    w.account.calls.length = 0
    w.chain.advance(9n * 3600n) // no heartbeat: only the timer's start can tell
    expect(await w.lend.getActivationTimer()).toEqual({ start: w.chain.activation(USER).start, delay: w.chain.activation(USER).delay })
    // A record whose amounts are not what the controller reports is not this position's timer, whatever its second word says.
    w.chain.amountsSlotShift = 1n
    expect(await w.lend.getActivationTimer()).toBeNull()
    expect((await w.lend.getBorrowPosition()).maturity).toBe('unknown')
    w.chain.amountsSlotShift = 0n
    w.chain.timerSlotShift = 1n // the stored start and delay no longer give the unlock time the controller reports
    expect(await w.lend.getActivationTimer()).toBeNull()
    expect(await w.lend.getBorrowPosition()).toMatchObject({ maturity: 'unknown', active: 0n, guardianFallbackTime: null, maxBorrow: 0n })
    for (const run of [() => w.lend.quoteBorrow({ amount: E18 }), () => w.lend.borrow({ amount: E18 })]) {
      const e = await run().then(() => null, (x: unknown) => x)
      expect(e).toBeInstanceOf(LidoLendError)
      expect(e).not.toBeInstanceOf(LidoLendRefusalError)
      expect((e as LidoLendError).code).toBe('InsufficientActiveCollateral')
    }
    expect(idle(w.account)).toBe(true)
    // An amount that even all 30 wstETH could not back is refused by the rules, for that reason and not for the floor.
    const tooMuch = 30n * E18 * 2n
    for (const run of [() => w.lend.quoteBorrow({ amount: tooMuch }), () => w.lend.borrow({ amount: tooMuch })]) {
      const e = await run().then(() => null, (x: unknown) => x)
      expect(e).toBeInstanceOf(LidoLendRefusalError)
      expect((e as LidoLendRefusalError).code).toBe('InsufficientCollateral')
      expect((e as LidoLendRefusalError).message).toMatch(/still stored as activating included/)
    }
    expect(idle(w.account)).toBe(true)
    // Once the fallback has in fact passed, the same undecided state lets the borrow through.
    w.chain.advance(172_800n)
    expect((await w.lend.getBorrowPosition()).maturity).toBe('unknown')
    await w.lend.borrow({ amount: E18 })
    expect(w.account.sent).toHaveLength(1)
  })

  it('BelowActivationFloor: active collateral under the threshold backs no borrow', async () => {
    const w = makeWorld()
    act.supplyCollateral(w.chain, USER, 5n * E18) // dust only
    const e = await refuses([() => w.lend.quoteBorrow({ amount: E18 }), () => w.lend.borrow({ amount: E18 })], 'BelowActivationFloor')
    expect(e).toMatchObject({ limit: 10n * E18, observed: '0' })
    expect(coreSays(w, 'borrow', borrowArgs(E18))).toBe('InsufficientActiveCollateral')
    expect(idle(w.account)).toBe(true)
  })

  it('InsufficientCollateral: more than the active collateral backs at the LLTV, with what it does back', async () => {
    const w = borrower(20n * E18, 10n * E18)
    const p = await w.lend.getBorrowPosition()
    const e = await refuses([() => w.lend.quoteBorrow({ amount: p.maxBorrow + E18 }), () => w.lend.borrow({ amount: 20n * E18 })], 'InsufficientCollateral')
    expect(e.requested).toBe(20n * E18)
    expect(e.limit! - p.maxBorrow >= 0n && e.limit! - p.maxBorrow < E18 / 1000n).toBe(true)
    expect(coreSays(w, 'borrow', borrowArgs(20n * E18))).toBe('InsufficientActiveCollateral')
    expect(idle(w.account)).toBe(true)
    // What the module calls the most is accepted by the core, also an hour of interest later; a little more is not.
    expect(coreSays(w, 'borrow', borrowArgs(p.maxBorrow))).toBeNull()
    await w.lend.quoteBorrow({ amount: p.maxBorrow })
    w.chain.advance(3500n)
    expect(coreSays(w, 'borrow', borrowArgs(p.maxBorrow))).toBeNull()
    expect(coreSays(w, 'borrow', borrowArgs(p.maxBorrow + E18 / 10_000n))).toBe('InsufficientActiveCollateral')
  })

  it('InsufficientLiquidity: more than the market holds', async () => {
    const w = borrower(900n * E18, 0n) // collateral for far more than the 300 WETH that are free
    const liquidity = (await w.lend.getMarket()).liquidity
    const e = await refuses([() => w.lend.quoteBorrow({ amount: liquidity + 1n }), () => w.lend.borrow({ amount: 400n * E18 })], 'InsufficientLiquidity')
    expect(e.requested).toBe(400n * E18)
    expect(coreSays(w, 'borrow', borrowArgs(400n * E18))).toBe('insufficient liquidity')
    expect(idle(w.account)).toBe(true)
    expect((await w.lend.getBorrowPosition()).maxBorrow).toBe(liquidity)
  })
})

describe('collateral withdrawals', () => {
  it('InactiveCollateralNotCleared: collateral that is not active yet leaves whole, with how much that is', async () => {
    const w = borrower(20n * E18, 0n)
    act.supplyCollateral(w.chain, USER, 15n * E18) // activating, on top of 20 active
    w.chain.sent.length = 0
    expect(await w.lend.getBorrowPosition()).toMatchObject({ active: 20n * E18, activating: 15n * E18, minWithdrawCollateral: 15n * E18, maxWithdrawCollateral: 35n * E18 })
    const e = await refuses([() => w.lend.quoteWithdrawCollateral({ amount: 5n * E18 }), () => w.lend.withdrawCollateral({ amount: 15n * E18 - 1n })], 'InactiveCollateralNotCleared')
    expect(e).toMatchObject({ limit: 15n * E18, requested: 15n * E18 - 1n })
    expect(coreSays(w, 'withdrawCollateral', withdrawArgs(5n * E18))).toBe('InactiveCollateralNotCleared')
    expect(idle(w.account)).toBe(true)
    // At exactly the inactive amount it goes, and that amount is what leaves the timer.
    const q = await w.lend.quoteWithdrawCollateral({ amount: 15n * E18 })
    expect(q.inactiveCleared).toBe(15n * E18)
    expect(coreSays(w, 'withdrawCollateral', withdrawArgs(15n * E18))).toBeNull()
  })

  it('InactiveCollateralNotCleared: dust counts too', async () => {
    const w = borrower(20n * E18, 0n)
    act.supplyCollateral(w.chain, USER, 3n * E18) // dust
    const e = await refuses([() => w.lend.quoteWithdrawCollateral({ amount: E18 })], 'InactiveCollateralNotCleared')
    expect(e.limit).toBe(3n * E18)
    expect(coreSays(w, 'withdrawCollateral', withdrawArgs(E18))).toBe('InactiveCollateralNotCleared')
  })

  it('ActivatingCollateralLocked: while the lock runs only active collateral can leave', async () => {
    const w = borrower(20n * E18, 0n)
    w.chain.s.cfg.activatingLockDuration = 86_400n
    act.supplyCollateral(w.chain, USER, 15n * E18)
    w.chain.sent.length = 0
    expect(await w.lend.getBorrowPosition()).toMatchObject({ active: 20n * E18, activating: 15n * E18, minWithdrawCollateral: 1n, maxWithdrawCollateral: 20n * E18 })
    const e = await refuses([() => w.lend.quoteWithdrawCollateral({ amount: 21n * E18 }), () => w.lend.withdrawCollateral({ amount: 35n * E18 })], 'ActivatingCollateralLocked')
    expect(e.limit).toBe(20n * E18)
    expect(coreSays(w, 'withdrawCollateral', withdrawArgs(21n * E18))).toBe('ActivatingCollateralLocked')
    expect(idle(w.account)).toBe(true)
    // From the active part it goes, and the activating collateral stays in its timer.
    expect((await w.lend.quoteWithdrawCollateral({ amount: 5n * E18 })).inactiveCleared).toBe(0n)
    expect((await w.lend.quoteWithdrawCollateral({ amount: 'max' })).amount).toBe(20n * E18)
    expect(coreSays(w, 'withdrawCollateral', withdrawArgs(5n * E18))).toBeNull()
    // Once the lock has passed the other rule applies.
    w.chain.advance(86_400n)
    await refuses([() => w.lend.quoteWithdrawCollateral({ amount: 5n * E18 })], 'InactiveCollateralNotCleared')
  })

  it('when the lock cannot be read the module refuses only what fails either way; the proof decides the rest', async () => {
    const w = borrower(20n * E18, 0n)
    w.chain.s.cfg.activatingLockDuration = 86_400n
    act.supplyCollateral(w.chain, USER, 15n * E18)
    w.chain.timerSlotShift = 1n
    w.chain.sent.length = 0
    // 21 would fail if locked (above the active 20) and pass if not: undecided, so the core's own answer comes back.
    const e = await w.lend.quoteWithdrawCollateral({ amount: 21n * E18 }).then(() => null, (x: unknown) => x)
    expect(e).toBeInstanceOf(LidoLendError)
    expect(e).not.toBeInstanceOf(LidoLendRefusalError)
    expect((e as LidoLendError).code).toBe('ActivatingCollateralLocked')
    expect(idle(w.account)).toBe(true)
  })

  it('BelowActivationFloor: with debt, the active collateral left must stay at the threshold', async () => {
    const w = borrower(30n * E18, 5n * E18) // 5 WETH needs about 4.1 wstETH: the 10 wstETH threshold is what binds
    const p = await w.lend.getBorrowPosition()
    expect(p.maxWithdrawCollateral).toBe(20n * E18)
    const e = await refuses([() => w.lend.quoteWithdrawCollateral({ amount: 20n * E18 + 1n }), () => w.lend.withdrawCollateral({ amount: 25n * E18 })], 'BelowActivationFloor')
    expect(e).toMatchObject({ limit: 20n * E18, requested: 25n * E18 })
    expect(coreSays(w, 'withdrawCollateral', withdrawArgs(25n * E18))).toBe('InsufficientActiveCollateral')
    expect(idle(w.account)).toBe(true)
    expect(coreSays(w, 'withdrawCollateral', withdrawArgs(20n * E18))).toBeNull()
  })

  it('InsufficientCollateral: with debt, the active collateral left must cover it at the LLTV', async () => {
    const w = borrower(40n * E18, 30n * E18) // 30 WETH needs about 24.5 wstETH
    const p = await w.lend.getBorrowPosition()
    expect(p.maxWithdrawCollateral).toBeGreaterThan(15n * E18)
    expect(p.maxWithdrawCollateral).toBeLessThan(16n * E18)
    const e = await refuses([() => w.lend.quoteWithdrawCollateral({ amount: 16n * E18 }), () => w.lend.withdrawCollateral({ amount: 20n * E18 })], 'InsufficientCollateral')
    expect(e).toMatchObject({ limit: p.maxWithdrawCollateral, requested: 20n * E18 })
    expect(coreSays(w, 'withdrawCollateral', withdrawArgs(16n * E18))).toBe('InsufficientActiveCollateral')
    expect(idle(w.account)).toBe(true)
    // What the module calls the most is accepted by the core, also an hour of interest later.
    expect(coreSays(w, 'withdrawCollateral', withdrawArgs(p.maxWithdrawCollateral))).toBeNull()
    w.chain.advance(3500n)
    expect(coreSays(w, 'withdrawCollateral', withdrawArgs(p.maxWithdrawCollateral))).toBeNull()
    const q = await w.lend.quoteWithdrawCollateral({ amount: 'max' })
    expect(q.healthAfter).toBeGreaterThan(1)
    expect(q.healthAfter).toBeLessThan(1.0001)
  })

  it('NoPosition: no collateral to withdraw; more than is there is an InsufficientFundsError', async () => {
    const w = makeWorld()
    await refuses([() => w.lend.quoteWithdrawCollateral({ amount: E18 }), () => w.lend.withdrawCollateral({ amount: 'max' })], 'NoPosition')
    const b = borrower(20n * E18, 0n)
    await expect(b.lend.quoteWithdrawCollateral({ amount: 21n * E18 })).rejects.toBeInstanceOf(InsufficientFundsError)
    expect(idle(b.account)).toBe(true)
  })
})

describe('repaying', () => {
  it('NoPosition: no debt to repay', async () => {
    const w = borrower(20n * E18, 0n)
    await refuses([() => w.lend.quoteRepay({ amount: E18 }), () => w.lend.repay({ amount: 'max' })], 'NoPosition')
    expect(idle(w.account)).toBe(true)
  })

  it('ExceedsDebt: an amount above the debt, with the debt', async () => {
    const w = borrower(20n * E18, 5n * E18)
    const debt = (await w.lend.getBorrowPosition()).debt
    const e = await refuses([() => w.lend.quoteRepay({ amount: 6n * E18 }), () => w.lend.repay({ amount: debt + E18 / 100n })], 'ExceedsDebt')
    expect(e.limit! - debt >= 0n && e.limit! - debt < E18 / 1_000_000n).toBe(true)
    expect(e.message).toMatch(/use 'max'/)
    expect(coreSays(w, 'repay', [PARAMS, 6n * E18, 0n, USER, '0x'])).toBe('PositionAccountingMismatch')
    expect(idle(w.account)).toBe(true)
  })

  it('more than the wallet holds is an InsufficientFundsError; the quote is marked unfunded', async () => {
    const w = borrower(200n * E18, 150n * E18)
    w.chain.s.weth.balances.set(USER.toLowerCase(), 10n * E18)
    expect((await w.lend.quoteRepay({ amount: 'max' })).proven).toBe('unfunded')
    expect((await w.lend.quoteRepay({ amount: 50n * E18 })).proven).toBe('unfunded')
    await expect(w.lend.repay({ amount: 'max' })).rejects.toBeInstanceOf(InsufficientFundsError)
    await expect(w.lend.repay({ amount: 50n * E18 })).rejects.toBeInstanceOf(InsufficientFundsError)
    expect(idle(w.account)).toBe(true)
  })

  it('a refusal the module does not foresee is found by simulating approval and action, before the approval is sent', async () => {
    const w = borrower(20n * E18, 5n * E18)
    // The core rejects the repayment for a reason the module's rules do not cover.
    w.chain.revertOn.add(`${ADDR.core.toLowerCase()}:repay`)
    for (const run of [() => w.lend.quoteRepay({ amount: E18 }), () => w.lend.repay({ amount: E18 })]) {
      await expect(run()).rejects.toThrow(/^The repayment would revert without a reason/)
    }
    expect(idle(w.account)).toBe(true)
    // A node without eth_simulateV1 cannot give that warning: the approval is sent, and the proof after it stops the repayment.
    w.chain.simulateUnsupported = true
    await expect(w.lend.repay({ amount: E18 })).rejects.toThrow(/^The repayment would revert without a reason/)
    expect(w.account.sent).toHaveLength(1)
    expect(w.chain.sentOf('repay')).toHaveLength(0)
  })
})
