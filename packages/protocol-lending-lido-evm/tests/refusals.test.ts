// One test per refusal of the lender side and of the reads: each sets up a market that is right
// in every respect but one, and asserts the named refusal and that nothing was approved, signed or
// sent. If a check is removed from the module, the operation goes through and its test fails.
import { describe, expect, it } from 'vitest'
import { InsufficientFundsError } from '@anywalletkit/core'
import { LidoLendError, LidoLendRefusalError, type LidoLendProtocolEvm } from '../src/index.js'
import { ADDR } from './fake-chain.js'
import { E18, LENDER, OTHER, USER, act, fakeAccount, makeWorld, refuses, type FakeAccount, type World } from './fixture.js'

const idle = (account: FakeAccount): boolean => account.sent.length === 0 && !account.calls.some((c) => /^(sign|send|transfer)/.test(c))

/** The LENDER's module: 1,000 WETH in a vault of which about 300 are free. */
const lender = (w: World): { lend: LidoLendProtocolEvm; account: FakeAccount } => {
  const account = fakeAccount(w.chain, LENDER)
  return { lend: w.make(account), account }
}

describe('the control: the untouched fixture works', () => {
  it('every entry point the refusals below use succeeds', async () => {
    const w = makeWorld()
    await w.lend.quoteSupply({ amount: E18 })
    await w.lend.supply({ token: ADDR.weth, amount: 2n * E18, onBehalfOf: USER })
    await w.lend.quoteWithdraw({ amount: E18 })
    await w.lend.withdraw({ token: ADDR.weth, amount: E18 / 2n, to: USER })
    await w.lend.quoteFallbackExit({ shares: E18 / 2n })
    await w.lend.fallbackExit({ shares: E18 / 2n })
    await w.lend.withdraw({ amount: 'max' })
    expect(w.account.sent).toHaveLength(5)
    expect((await w.lend.getActivationDelay(20n * E18)).bucket).toBe('activating')
  })
})

describe('chain', () => {
  it('WrongChain: an account on another EVM chain is refused before anything is read', async () => {
    const w = makeWorld()
    const account = fakeAccount(w.chain, USER, { chain: 'eip155:1' })
    const lend = w.make(account)
    const e = await refuses([
      () => lend.getMarket(), () => lend.getLendPosition(), () => lend.getBorrowPosition(), () => lend.getActivationDelay(E18), () => lend.getActivationTimer(), () => lend.checkPins(),
      () => lend.quoteSupply({ amount: E18 }), () => lend.supply({ amount: E18 }), () => lend.quoteWithdraw({ amount: E18 }), () => lend.withdraw({ amount: E18 }),
      () => lend.quoteFallbackExit({ shares: E18 }), () => lend.fallbackExit({ shares: E18 }),
    ], 'WrongChain')
    expect(e).toMatchObject({ expected: `eip155:${w.chain.chainId}`, observed: 'eip155:1' })
    expect(w.chain.requests).toHaveLength(0)
    expect(idle(account)).toBe(true)
  })

  it('WrongChain: a read RPC that answers another chain id', async () => {
    const w = makeWorld()
    w.chain.chainId = 8453
    const account = fakeAccount(w.chain, USER, { chain: 'eip155:560048' })
    const lend = w.make(account)
    const e = await refuses([() => lend.getMarket(), () => lend.quoteSupply({ amount: E18 }), () => lend.supply({ amount: E18 }), () => lend.withdraw({ amount: E18 })], 'WrongChain')
    expect(e).toMatchObject({ expected: 'eip155:560048', observed: 'eip155:8453' })
    expect(w.chain.requests.every((r) => r.method === 'eth_chainId')).toBe(true)
    expect(idle(account)).toBe(true)
  })
})

describe('options', () => {
  it('WrongToken: the lender calls take only the loan token', async () => {
    const w = makeWorld()
    const e = await refuses([
      () => w.lend.quoteSupply({ token: ADDR.wsteth, amount: E18 }), () => w.lend.supply({ token: ADDR.wsteth, amount: E18 }),
      () => w.lend.quoteWithdraw({ token: OTHER, amount: E18 }), () => w.lend.withdraw({ token: 'WETH', amount: E18 }),
    ], 'WrongToken')
    expect(e.expected).toBe(ADDR.weth)
    expect(w.chain.requests).toHaveLength(0)
    expect(idle(w.account)).toBe(true)
  })

  it('Unsupported: a deposit for, or a withdrawal to, another address', async () => {
    const w = makeWorld()
    await refuses([
      () => w.lend.quoteSupply({ amount: E18, onBehalfOf: OTHER }), () => w.lend.supply({ amount: E18, onBehalfOf: OTHER }),
      () => w.lend.quoteWithdraw({ amount: E18, to: OTHER }), () => w.lend.withdraw({ amount: E18, to: OTHER }),
    ], 'Unsupported')
    expect(idle(w.account)).toBe(true)
  })
})

describe('market state', () => {
  it('MarketPaused: every lender call, with the time the pause ends', async () => {
    const w = makeWorld()
    await w.lend.supply({ amount: 5n * E18 })
    w.account.sent.length = 0
    w.account.calls.length = 0
    w.chain.pauseFor(3600n)
    const e = await refuses([
      () => w.lend.quoteSupply({ amount: E18 }), () => w.lend.supply({ amount: E18 }), () => w.lend.quoteWithdraw({ amount: E18 }), () => w.lend.withdraw({ amount: 'max' }),
      () => w.lend.quoteFallbackExit({ shares: 'max' }), () => w.lend.fallbackExit({ shares: E18 }),
    ], 'MarketPaused')
    expect(e.until).toBe(w.chain.s.timestamp + 3600n)
    expect(idle(w.account)).toBe(true)
    w.chain.pauseFor('forever')
    const forever = await refuses([() => w.lend.quoteWithdraw({ amount: E18 })], 'MarketPaused')
    expect(forever.until).toBeUndefined()
    expect(forever.message).toMatch(/no end set/)
    // The pause ends by itself: the same call works again.
    w.chain.s.resumeSince = w.chain.s.timestamp
    expect((await w.lend.quoteWithdraw({ amount: E18 })).assets).toBe(E18)
  })

  it('SupplyCapExceeded: a deposit above the room under the cap, with the room', async () => {
    const w = makeWorld()
    w.chain.advance(86_400n) // a day of interest on the 700 WETH lent out
    w.chain.s.supplyCap = 1002n * E18 // a little under 2 WETH of room
    const room = (await w.lend.getMarket()).supplyRoom!
    expect(room).toBeLessThan(2n * E18)
    const e = await refuses([() => w.lend.quoteSupply({ amount: 2n * E18 }), () => w.lend.supply({ amount: 2n * E18 })], 'SupplyCapExceeded')
    expect(e).toMatchObject({ limit: room, requested: 2n * E18 })
    expect(idle(w.account)).toBe(true)
    await w.lend.supply({ amount: E18 }) // under the room it goes
    w.chain.s.supplyCap = 1000n * E18
    expect((await refuses([() => w.lend.quoteSupply({ amount: 1n })], 'SupplyCapExceeded')).message).toMatch(/takes no deposits now/)
  })

  it('AmountTooSmall: a deposit that mints no share', async () => {
    const w = makeWorld()
    w.chain.advance(86_400n) // once interest has accrued, a share is worth more than one base unit of WETH
    await refuses([() => w.lend.quoteSupply({ amount: 1n }), () => w.lend.supply({ amount: 1n })], 'AmountTooSmall')
    expect(idle(w.account)).toBe(true)
  })
})

describe('withdrawing', () => {
  it('ExceedsWithdrawable: above the free liquidity, with what can leave now and the name of the other exit; never a fallback exit by itself', async () => {
    const w = makeWorld()
    const { lend, account } = lender(w)
    const position = await lend.getLendPosition()
    expect(position.withdrawable).toBeLessThan(position.assets)
    for (const amount of ['max', 400n * E18] as const) {
      const e = await refuses([() => lend.quoteWithdraw({ amount }), () => lend.withdraw({ amount })], 'ExceedsWithdrawable')
      expect(e).toMatchObject({ withdrawable: position.withdrawable, limit: position.withdrawable, alternative: 'fallbackExit' })
      expect(e.requested).toBe(amount === 'max' ? position.assets : amount)
      expect(e.message).toMatch(/call fallbackExit/)
    }
    expect(idle(account)).toBe(true)
    expect(w.chain.sentOf('fallbackExit')).toHaveLength(0)
    // What it names is exact: that amount goes through.
    await lend.withdraw({ amount: position.withdrawable })
    expect(account.sent).toHaveLength(1)
  })

  it('NoPosition: no shares to withdraw or to exit with', async () => {
    const w = makeWorld()
    await refuses([() => w.lend.quoteWithdraw({ amount: E18 }), () => w.lend.withdraw({ amount: 'max' }), () => w.lend.quoteFallbackExit({ shares: 'max' }), () => w.lend.fallbackExit({ shares: E18 })], 'NoPosition')
    expect(idle(w.account)).toBe(true)
  })

  it('more than the position holds is an InsufficientFundsError', async () => {
    const w = makeWorld()
    await w.lend.supply({ amount: 5n * E18 })
    w.account.sent.length = 0
    for (const run of [() => w.lend.quoteWithdraw({ amount: 6n * E18 }), () => w.lend.withdraw({ amount: 6n * E18 }), () => w.lend.quoteFallbackExit({ shares: 6n * E18 }), () => w.lend.fallbackExit({ shares: 6n * E18 })]) {
      await expect(run()).rejects.toBeInstanceOf(InsufficientFundsError)
    }
    expect(w.account.sent).toHaveLength(0)
  })
})

describe('the fallback exit', () => {
  it('BadDebt: an exit that needs settlement is refused while the riskiest borrower has bad debt; a fully liquid one is not', async () => {
    const w = makeWorld()
    await w.lend.supply({ amount: 5n * E18 })
    const { lend, account } = lender(w)
    w.chain.s.rate = w.chain.s.rate / 2n
    expect((await lend.getMarket()).hasBadDebt).toBe(true)
    const e = await refuses([() => lend.quoteFallbackExit({ shares: 'max' }), () => lend.fallbackExit({ shares: 400n * E18 })], 'BadDebt')
    expect(e.withdrawable).toBe((await lend.getLendPosition()).withdrawable)
    expect(idle(account)).toBe(true)
    // 5 WETH fit in the free liquidity: no settlement, so the bad debt does not stand in the way.
    expect((await w.lend.quoteFallbackExit({ shares: 'max' })).collateralSeized).toBe(0n)
  })

  it('FloorNotMet: the proof pays less WETH than minLoanAssets', async () => {
    const w = makeWorld()
    const { lend, account } = lender(w)
    const quote = await lend.quoteFallbackExit({ shares: 400n * E18 })
    const e = await refuses([
      () => lend.quoteFallbackExit({ shares: 400n * E18, minLoanAssets: quote.loanAssets + E18 }),
      () => lend.fallbackExit({ shares: 400n * E18, minLoanAssets: 400n * E18 }),
    ], 'FloorNotMet')
    expect(e.limit).toBe(400n * E18)
    expect(e.message).toMatch(/under the floor of 400000000000000000000/)
    expect(idle(account)).toBe(true)
    // At the proof's own figure it goes.
    await lend.fallbackExit({ shares: 400n * E18, minLoanAssets: quote.loanAssets })
    expect(account.sent).toHaveLength(1)
  })

  it('FloorNotMet: the proof burns fewer shares than minSharesBurned (a partial exit)', async () => {
    const w = makeWorld()
    const { lend, account } = lender(w)
    const partial = await lend.quoteFallbackExit({ shares: 400n * E18, maxIterations: 2 })
    expect(partial.complete).toBe(false)
    const e = await refuses([
      () => lend.quoteFallbackExit({ shares: 400n * E18, maxIterations: 2, minSharesBurned: 400n * E18 }),
      () => lend.fallbackExit({ shares: 400n * E18, maxIterations: 2, minSharesBurned: partial.sharesBurned + 1n }),
    ], 'FloorNotMet')
    expect(e.message).toMatch(/only be serviced in part/)
    expect(idle(account)).toBe(true)
  })

  it('ValueShortfall: a vault that answers a payout worth less than the shares', async () => {
    const w = makeWorld()
    const { lend, account } = lender(w)
    const honest = await lend.quoteFallbackExit({ shares: 100n * E18 })
    // The same exit, paid half: what a changed vault could answer.
    w.chain.fallbackExitAnswer = [100n * E18, honest.loanAssets / 2n, 0n, 0n]
    await refuses([() => lend.quoteFallbackExit({ shares: 100n * E18 }), () => lend.fallbackExit({ shares: 100n * E18 })], 'ValueShortfall')
    // Collateral counts at the oracle rate: half in WETH plus too little wstETH is still short.
    w.chain.fallbackExitAnswer = [100n * E18, honest.loanAssets / 2n, 10n * E18, 50n * E18]
    await refuses([() => lend.quoteFallbackExit({ shares: 100n * E18 })], 'ValueShortfall')
    expect(idle(account)).toBe(true)
    // A wei of rounding is not a shortfall.
    w.chain.fallbackExitAnswer = [100n * E18, honest.loanAssets - 1n, 0n, 0n]
    expect((await lend.quoteFallbackExit({ shares: 100n * E18 })).loanAssets).toBe(honest.loanAssets - 1n)
  })

  it('NothingToExit: a vault that answers zero shares burned', async () => {
    const w = makeWorld()
    const { lend, account } = lender(w)
    w.chain.fallbackExitAnswer = [0n, 0n, 0n, 0n]
    await refuses([() => lend.quoteFallbackExit({ shares: E18 }), () => lend.fallbackExit({ shares: E18 })], 'NothingToExit')
    expect(idle(account)).toBe(true)
  })

  it('a vault revert reaches the caller decoded, and nothing is sent', async () => {
    const w = makeWorld()
    const { lend, account } = lender(w)
    w.chain.fallbackExitRevert = 'NothingSettled'
    for (const run of [() => lend.quoteFallbackExit({ shares: 400n * E18 }), () => lend.fallbackExit({ shares: 400n * E18 })]) {
      const e = await run().then(() => null, (x: unknown) => x)
      expect(e).toBeInstanceOf(LidoLendError)
      expect(e).not.toBeInstanceOf(LidoLendRefusalError)
      expect((e as LidoLendError).code).toBe('NothingSettled')
      expect((e as LidoLendError).message).toMatch(/^The fallback exit would revert: The exit would burn no shares/)
    }
    expect(idle(account)).toBe(true)
  })
})

describe('collateral rules, as the reads report them', () => {
  it('DepositTooSmall: getActivationDelay for a deposit under the minimum', async () => {
    const w = makeWorld()
    const e = await refuses([() => w.lend.getActivationDelay(E18 / 2n)], 'DepositTooSmall')
    expect(e).toMatchObject({ limit: E18, requested: E18 / 2n })
  })

  it('DustNotResolved: getActivationDelay for a deposit that leaves dust under the threshold', async () => {
    const w = makeWorld()
    act.supplyCollateral(w.chain, USER, 2n * E18)
    const e = await refuses([() => w.lend.getActivationDelay(3n * E18)], 'DustNotResolved')
    expect(e).toMatchObject({ limit: 8n * E18, requested: 3n * E18 })
    expect(await w.lend.getActivationDelay(8n * E18)).toMatchObject({ bucket: 'activating', restartsTimer: false })
  })
})
