// The module's reads, its lender side and its plumbing on the fake chain: what each call reads, sends and returns.
import { describe, expect, it, vi } from 'vitest'
import { InsufficientFundsError, NetworkError, ReadOnlyAccountError } from '@anywalletkit/core'
import { decodeFunctionData, type Hex } from 'viem'
import { ERC20_ABI, VAULT_ABI } from '../src/abi.js'
import { LidoLendError, LidoLendProtocolEvm, maxDebt } from '../src/index.js'
import { ADDR, FAKE_DEPLOYMENT, FAKE_MARKET_ID } from './fake-chain.js'
import { E18, LENDER, PARAMS, USER, WHALE, act, fakeAccount, makeWorld } from './fixture.js'

const decoded = (abi: readonly unknown[], data: Hex) => decodeFunctionData({ abi, data } as never) as { functionName: string; args: readonly unknown[] }
/**
 * A result carries the numbers of the plan and of the proof made right before the transaction is
 * sent; the transaction is mined a block or two later, after a little more interest. `near` holds
 * the two within a millionth.
 */
const near = (actual: bigint, planned: bigint): void => {
  const diff = actual > planned ? actual - planned : planned - actual
  expect(diff * 1_000_000n, `${actual} vs ${planned}`).toBeLessThanOrEqual(planned)
}

describe('reads', () => {
  it('getMarket: totals accrued to the block, rates, limits and state flags', async () => {
    const { lend, chain } = makeWorld()
    chain.advance(3600n)
    const m = await lend.getMarket()
    expect(m).toMatchObject({ key: 'fake-weth-wsteth', chainId: chain.chainId, id: FAKE_MARKET_ID, lltv: 0.98, fee: 0.1, isPaused: false, pausedUntil: null, pausedIndefinitely: false, isFrozen: false, hasBadDebt: false, pinIssues: [] })
    expect(m.loan.symbol).toBe('WETH')
    expect(m.collateral.symbol).toBe('wstETH')
    expect(m.params).toEqual(PARAMS)
    // The stored totals are an hour old: the module accrues them the way the core will.
    expect(m.state.totalBorrowAssets).toBeGreaterThan(chain.s.market.totalBorrowAssets)
    expect(m.state.totalBorrowAssets - chain.s.market.totalBorrowAssets).toBe(m.state.totalSupplyAssets - chain.s.market.totalSupplyAssets)
    expect(m.state.lastUpdate).toBe(chain.s.timestamp)
    expect(m.liquidity).toBe(m.state.totalSupplyAssets - m.state.totalBorrowAssets)
    expect(m.utilization).toBeCloseTo(0.7, 3)
    expect(m.borrowRate).toBe(chain.s.borrowRate)
    expect(m.borrowApy).toBeCloseTo(1.29, 2)
    expect(m.supplyApy).toBeCloseTo(m.borrowApy * 0.7 * 0.9, 3)
    expect(m.supplyCap).toBe(5000n * E18)
    expect(m.supplyRoom).toBe(5000n * E18 - m.state.totalSupplyAssets)
    expect(m.activation).toMatchObject({ minActivationDelay: 7200n, maxActivationDelay: 28_800n, minDepositAmount: E18, minActivationAmount: 10n * E18, maxGuardiansQuorumDelay: 172_800n, activatingLockDuration: 0n })
    expect(m.settlement).toEqual({ sliceFloorBps: 100, sliceFloorAssets: 10n * E18, fullCutBelowCollateral: 10n * E18, ltvStepBps: 100 })
    expect(m.guardians).toEqual({ count: 1, quorum: 1, frontier: chain.s.frontier })
    expect(m.block).toEqual({ number: chain.s.number, timestamp: chain.s.timestamp })
    expect(m.vault).toMatchObject({ address: ADDR.vault, symbol: 'lendWETHwstETH', totalSupply: chain.s.shareSupply })
  })

  it('getMarket: a pause, a freeze, bad debt and no cap are all reported', async () => {
    const { lend, chain } = makeWorld()
    chain.pauseFor(3600n)
    chain.s.frozen = true
    expect(await lend.getMarket()).toMatchObject({ isPaused: true, pausedUntil: chain.s.timestamp + 3600n, pausedIndefinitely: false, isFrozen: true, supplyRoom: 0n })
    chain.pauseFor('forever')
    expect(await lend.getMarket()).toMatchObject({ isPaused: true, pausedUntil: null, pausedIndefinitely: true })
    chain.s.resumeSince = 0n
    chain.s.supplyCap = 0n
    expect((await lend.getMarket()).supplyRoom).toBeNull()
    chain.s.rate = chain.s.rate / 2n // a slashing that halves wstETH: the whale now owes more than its collateral is worth
    expect((await lend.getMarket()).hasBadDebt).toBe(true)
  })

  it('getLendPosition: shares, their worth, what is withdrawable now and what only the fallback exit can service', async () => {
    const { lend, chain, make } = makeWorld()
    expect(await lend.getLendPosition()).toMatchObject({ address: USER, shares: 0n, assets: 0n, withdrawable: 0n, fallbackOnly: 0n, walletBalance: 100n * E18 })
    const lender = await make(fakeAccount(chain, LENDER)).getLendPosition()
    expect(lender.shares).toBe(chain.balance('shares', LENDER))
    expect(lender.assets).toBeGreaterThanOrEqual(1000n * E18)
    // 700 of the 1,000 WETH are lent out: about 300 can be withdrawn, the rest only through fallbackExit.
    expect(lender.withdrawable).toBeGreaterThan(299n * E18)
    expect(lender.withdrawable).toBeLessThan(301n * E18)
    expect(lender.fallbackOnly).toBe(lender.assets - lender.withdrawable)
    expect(lender.redeemableShares).toBeLessThan(lender.shares)
    // Another address can be read from any account.
    expect((await lend.getLendPosition(LENDER)).shares).toBe(lender.shares)
    await expect(lend.getLendPosition('nope')).rejects.toThrow(/must be an EVM address/)
  })

  it('getBorrowPosition: debt, health and the settlement cut of a borrower', async () => {
    const { lend, chain } = makeWorld()
    const p = await lend.getBorrowPosition(WHALE)
    expect(p).toMatchObject({ address: WHALE, collateral: 900n * E18, active: 900n * E18, activating: 0n, dust: 0n, maturity: 'none', unlockTime: null, banned: false, isNextToSettle: true })
    expect(p.debt).toBeGreaterThanOrEqual(700n * E18)
    expect(p.ltv).toBeCloseTo(0.6215, 3)
    expect(p.healthFactor).toBeCloseTo(0.98 / p.ltv, 3)
    expect(p.liquidationPrice).not.toBeNull()
    expect(p.settlementCut).toBe(10n * E18) // max(1 % of the debt, 10 WETH)
    const capacity = maxDebt(900n * E18, (10n ** 36n * chain.s.rate) / 10n ** 18n, PARAMS.lltv)
    expect(p.maxBorrow).toBe((await lend.getMarket()).liquidity) // capped by the 300 WETH of liquidity, not by the collateral
    expect(capacity - p.debt).toBeGreaterThan(p.maxBorrow)
    expect(p.maxWithdrawCollateral).toBeGreaterThan(300n * E18)
    expect(p.minWithdrawCollateral).toBe(1n)
  })
})

describe('lender', () => {
  it('supply: an exact approval to the vault, then deposit(amount, account); nothing is left approved', async () => {
    const { lend, chain, account } = makeWorld()
    const quote = await lend.quoteSupply({ amount: 5n * E18 })
    expect(quote).toMatchObject({ amount: 5n * E18, approvals: 1, proven: 'simulated' })
    expect(quote.shares).toBeGreaterThan(0n)
    expect(account.sent).toHaveLength(0)
    const res = await lend.supply({ token: ADDR.weth, amount: 5n * E18 })
    expect(account.sent).toHaveLength(2)
    expect(account.sent[0]!.to).toBe(ADDR.weth)
    expect(decoded(ERC20_ABI, account.sent[0]!.data)).toMatchObject({ functionName: 'approve', args: [ADDR.vault, 5n * E18] })
    expect(account.sent[1]).toMatchObject({ to: ADDR.vault, value: 0n, chainId: chain.chainId })
    expect(decoded(VAULT_ABI, account.sent[1]!.data)).toMatchObject({ functionName: 'deposit', args: [5n * E18, USER] })
    expect(res.approveHashes).toHaveLength(1)
    expect(res.amount).toBe(5n * E18)
    near(chain.balance('shares', USER), res.shares)
    expect(chain.balance('shares', USER)).toBeLessThanOrEqual(res.shares) // the share price only rises between the plan and the block
    expect(chain.balance('weth', USER)).toBe(95n * E18)
    expect(chain.allowance('weth', USER, ADDR.vault)).toBe(0n)
  })

  it('supply: an allowance that already covers the amount sends no approval, and the quote is proven by eth_call', async () => {
    const { lend, chain, account } = makeWorld()
    act.approve(chain, USER, ADDR.weth, ADDR.vault, 50n * E18)
    expect(await lend.quoteSupply({ amount: 5n * E18 })).toMatchObject({ approvals: 0, proven: 'call' })
    await lend.supply({ amount: 5n * E18 })
    expect(account.sent).toHaveLength(1)
    expect(chain.allowance('weth', USER, ADDR.vault)).toBe(45n * E18)
  })

  it('supply: with the allowance in place the quote runs the deposit in eth_call, and says what the chain would answer', async () => {
    const { lend, chain, account } = makeWorld()
    act.approve(chain, USER, ADDR.weth, ADDR.vault, 50n * E18)
    chain.revertOn.add(`${ADDR.vault.toLowerCase()}:deposit`) // a refusal no rule of the module foresees
    await expect(lend.quoteSupply({ amount: 5n * E18 })).rejects.toThrow(/^The deposit would revert without a reason/)
    await expect(lend.supply({ amount: 5n * E18 })).rejects.toThrow(/^The deposit would revert without a reason/)
    expect(account.sent).toHaveLength(0)
  })

  it('supply: a node without eth_simulateV1 leaves the quote on the rules, and the deposit is still proven after the approval', async () => {
    const { lend, chain, account } = makeWorld()
    chain.simulateUnsupported = true
    expect((await lend.quoteSupply({ amount: 5n * E18 })).proven).toBe('rules')
    chain.requests.length = 0
    await lend.supply({ amount: 5n * E18 })
    expect(account.sent).toHaveLength(2)
    // The eth_call proof of the deposit runs after the approval is mined, from the account.
    const proofs = chain.requests.filter((r) => r.method === 'eth_call' && (r.params as [{ from?: string; to: string }])[0].from?.toLowerCase() === USER.toLowerCase() && (r.params as [{ to: string }])[0].to === ADDR.vault)
    expect(proofs).toHaveLength(1)
  })

  it('supply: an account that does not hold the amount gets a quote marked unfunded, and the write names the shortfall', async () => {
    const { lend, account } = makeWorld()
    expect(await lend.quoteSupply({ amount: 500n * E18 })).toMatchObject({ amount: 500n * E18, proven: 'unfunded' })
    await expect(lend.supply({ amount: 500n * E18 })).rejects.toBeInstanceOf(InsufficientFundsError)
    expect(account.sent).toHaveLength(0)
  })

  it('withdraw: an amount goes by withdraw(), max by redeem() of every share; both proven first', async () => {
    const { lend, chain, account } = makeWorld()
    await lend.supply({ amount: 20n * E18 })
    account.sent.length = 0
    const quote = await lend.quoteWithdraw({ amount: 4n * E18 })
    expect(quote).toMatchObject({ assets: 4n * E18, complete: false, warnings: [] })
    const part = await lend.withdraw({ amount: 4n * E18 })
    expect(decoded(VAULT_ABI, account.sent[0]!.data)).toMatchObject({ functionName: 'withdraw', args: [4n * E18, USER, USER] })
    expect(part.shares).toBe(quote.shares)
    expect(chain.balance('weth', USER)).toBe(84n * E18)
    const left = chain.balance('shares', USER)
    const all = await lend.withdraw({ amount: 'max' })
    expect(decoded(VAULT_ABI, account.sent[1]!.data)).toMatchObject({ functionName: 'redeem', args: [left, USER, USER] })
    expect(all).toMatchObject({ shares: left, complete: true })
    expect(chain.balance('shares', USER)).toBe(0n)
    near(chain.balance('weth', USER) - 84n * E18, all.assets)
    expect(chain.balance('weth', USER) - 84n * E18).toBeGreaterThanOrEqual(all.assets)
  })

  it('withdraw: the quote and the write both run the call in eth_call first, and a revert stops them with nothing sent', async () => {
    const { lend, chain, account } = makeWorld()
    await lend.supply({ amount: 20n * E18 })
    account.sent.length = 0
    for (const [fn, amount] of [['withdraw', 4n * E18], ['redeem', 'max']] as const) {
      chain.revertOn.add(`${ADDR.vault.toLowerCase()}:${fn}`) // a refusal no rule of the module foresees
      await expect(lend.quoteWithdraw({ amount })).rejects.toThrow(/^The withdrawal would revert without a reason/)
      await expect(lend.withdraw({ amount })).rejects.toThrow(/^The withdrawal would revert without a reason/)
      chain.revertOn.clear()
    }
    expect(account.sent).toHaveLength(0)
  })

  it('fallbackExit with liquidity to spare pays only WETH, and reports what the vault itself answered', async () => {
    const { lend, chain, account } = makeWorld()
    await lend.supply({ amount: 20n * E18 })
    account.sent.length = 0
    const shares = chain.balance('shares', USER)
    const quote = await lend.quoteFallbackExit({ shares: 'max' })
    expect(quote).toMatchObject({ shares, sharesBurned: shares, collateralSeized: 0n, collateralValue: 0n, debtCanceled: 0n, complete: true, warnings: [] })
    expect(account.sent).toHaveLength(0)
    const res = await lend.fallbackExit({ shares: 'max', minLoanAssets: quote.loanAssets, minSharesBurned: shares })
    expect(decoded(VAULT_ABI, account.sent[0]!.data)).toMatchObject({ functionName: 'fallbackExit', args: [shares, USER, USER, 0n] })
    expect(res.loanAssets).toBeGreaterThanOrEqual(quote.loanAssets)
    expect(chain.balance('shares', USER)).toBe(0n)
    expect(chain.balance('wsteth', USER)).toBe(100n * E18)
  })

  it('fallbackExit in a market without liquidity pays WETH for what is free and wstETH for the rest', async () => {
    const { chain, make } = makeWorld()
    const lender = fakeAccount(chain, LENDER)
    const lend = make(lender)
    const before = await lend.getLendPosition()
    const quote = await lend.quoteFallbackExit({ shares: 400n * E18, maxIterations: 20 })
    // About 300 WETH is free; the other 100 is settled against the whale, 10 WETH of debt per step.
    expect(quote.loanAssets).toBe(before.withdrawable)
    expect(quote.collateralSeized).toBeGreaterThan(0n)
    expect(quote.debtCanceled).toBeGreaterThan(99n * E18)
    expect(quote.collateralValue).toBeGreaterThan(quote.debtCanceled - 1000n)
    expect(quote.collateralValue).toBeLessThanOrEqual(quote.debtCanceled)
    expect(quote.sharesBurned).toBe(400n * E18)
    expect(quote.complete).toBe(true)
    const res = await lend.fallbackExit({ shares: 400n * E18, maxIterations: 20, minLoanAssets: 299n * E18 })
    expect(decoded(VAULT_ABI, lender.sent[0]!.data)).toMatchObject({ functionName: 'fallbackExit', args: [400n * E18, LENDER, LENDER, 20n] })
    near(chain.balance('wsteth', LENDER), res.collateralSeized)
    near(chain.balance('weth', LENDER), res.loanAssets)
    expect(chain.balance('shares', LENDER)).toBe(before.shares - 400n * E18)
  })

  it('fallbackExit can be partial: the iteration cap ends it early and only the serviced shares burn', async () => {
    const { chain, make } = makeWorld()
    const lend = make(fakeAccount(chain, LENDER))
    const quote = await lend.quoteFallbackExit({ shares: 400n * E18, maxIterations: 2 })
    expect(quote.complete).toBe(false)
    expect(quote.sharesBurned).toBeLessThan(400n * E18)
    expect(quote.debtCanceled).toBeLessThan(21n * E18)
  })
})

describe('accounts and plumbing', () => {
  it('a read-only account quotes and reads, and every write refuses before anything is read', async () => {
    const { chain, make, account } = makeWorld()
    const ro = make(account.toReadOnlyAccount())
    await ro.quoteSupply({ amount: E18 })
    await ro.getBorrowPosition()
    chain.requests.length = 0
    for (const write of [() => ro.supply({ amount: E18 }), () => ro.withdraw({ amount: E18 }), () => ro.fallbackExit({ shares: E18 })]) await expect(write()).rejects.toBeInstanceOf(ReadOnlyAccountError)
    expect(chain.requests).toHaveLength(0)
  })

  it('amounts must be positive base-unit integers', async () => {
    const { lend } = makeWorld()
    for (const bad of [0n, -1n, 1.5, '5', undefined, null]) {
      await expect(lend.quoteSupply({ amount: bad as never })).rejects.toBeInstanceOf(LidoLendError)
      await expect(lend.quoteWithdraw({ amount: bad as never })).rejects.toBeInstanceOf(LidoLendError)
      await expect(lend.quoteFallbackExit({ shares: bad as never })).rejects.toBeInstanceOf(LidoLendError)
      await expect(lend.getActivationDelay(bad as never)).rejects.toBeInstanceOf(LidoLendError)
    }
    await expect(lend.quoteFallbackExit({ shares: E18, maxIterations: 1.5 })).rejects.toThrow(/maxIterations/)
    await expect(lend.quoteFallbackExit({ shares: E18, maxIterations: 201 })).rejects.toThrow(/maxIterations/)
  })

  it('without a provider the module says so instead of guessing', async () => {
    const { chain, account } = makeWorld()
    const bare = new LidoLendProtocolEvm(account, { deployment: FAKE_DEPLOYMENT })
    await expect(bare.getMarket()).rejects.toBeInstanceOf(NetworkError)
    // The account's own provider is used when the config names none.
    const withOwn = new LidoLendProtocolEvm(Object.assign(fakeAccount(chain, USER), { _config: { provider: chain.provider } }), { deployment: FAKE_DEPLOYMENT })
    expect((await withOwn.getMarket()).id).toBe(FAKE_MARKET_ID)
  })

  it('a read the node does not answer is a failure, never a zero', async () => {
    const { lend, chain } = makeWorld()
    chain.failOn.add('fn:borrowRateView')
    await expect(lend.getMarket()).rejects.toThrow(/upstream timeout/)
    chain.failOn.clear()
    chain.failOn.add('eth_getStorageAt')
    await expect(lend.quoteSupply({ amount: E18 })).rejects.toThrow(/upstream timeout/)
  })

  it('an approval that was mined and reverted stops the deposit', async () => {
    const { lend, account } = makeWorld()
    account.receiptStatus = 0
    await expect(lend.supply({ amount: 5n * E18 })).rejects.toThrow(/^Transaction 0x0+1 reverted\.$/)
    expect(account.sent).toHaveLength(1) // the approval only
  })

  it('an account that answers no transaction hash is an error, not a success', async () => {
    const { lend, account } = makeWorld()
    account.sendTransaction = async () => ({ fee: 0n }) as never
    await expect(lend.supply({ amount: 5n * E18 })).rejects.toThrow(/returned no transaction hash/)
  })

  it('a receipt read that fails is asked again: the approval is not left without its deposit', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] })
    try {
      const { lend, account } = makeWorld()
      account.failReceipts = 2
      account.pendingReceipts = 1
      let settled = false
      const supplying = lend.supply({ amount: 5n * E18 }).finally(() => { settled = true })
      while (!settled) await vi.advanceTimersByTimeAsync(2000)
      const res = await supplying
      expect(res.approveHashes).toHaveLength(1)
      expect(account.sent).toHaveLength(2)
      expect(account.calls.filter((c) => c === 'getTransactionReceipt')).toHaveLength(4)
    } finally {
      vi.useRealTimers()
    }
  })

  it('receipt reads that keep failing end at the timeout with the node’s reason, and the deposit is not sent', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] })
    try {
      const { lend, account } = makeWorld()
      account.failReceipts = 1000
      let settled = false
      const supplying = lend.supply({ amount: 5n * E18 }).finally(() => { settled = true })
      const failed = expect(supplying).rejects.toThrow(/was not mined within 5000 ms\. The last receipt read failed: HTTP 429: rate limited$/)
      while (!settled) await vi.advanceTimersByTimeAsync(2000)
      await failed
      expect(account.sent).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })
})
