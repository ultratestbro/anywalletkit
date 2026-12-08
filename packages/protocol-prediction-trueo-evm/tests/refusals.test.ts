// One test per safety check: each sets up a market or vault that is right in every respect but
// one, and asserts the named refusal and that nothing was signed or sent. If a check is removed
// from the module, the operation goes through and its test fails.
import { describe, expect, it } from 'vitest'
import { getAddress, type Hex } from 'viem'
import { createMockAccount } from '@anywalletkit/conformance'
import { TRUEO_MASTERCOPIES, TYD, TrueoPredictionProtocolEvm, TrueoRefusalError, TydVerificationError, USDC, YEARN_VAULT_V3, eip1167Code, poolIdOf, type TrueoRefusalCode } from '../src/index.js'
import { E18, E6, FakeTrueo, HOOK_V2, M, NOW, OTHER, signer } from './fake-trueo.js'

const V2 = TRUEO_MASTERCOPIES[0]!.address
const setup = (config: ConstructorParameters<typeof TrueoPredictionProtocolEvm>[1] = {}) => {
  const chain = new FakeTrueo()
  const { account, address } = signer(chain)
  chain.fund(TYD, address, 1_000n * E6)
  chain.fund(chain.market(M.open).yes, address, 1_000n * E18)
  chain.fund(chain.market(M.open).no, address, 1_000n * E18)
  const p = new TrueoPredictionProtocolEvm(account, { provider: chain.provider, ...config })
  return { chain, account, me: address, p }
}
type Ctx = ReturnType<typeof setup>
const idle = (c: Ctx): boolean => c.account.sent.length === 0 && !c.account.calls.some((x) => /^sign/.test(x.method))

/** Every trade entry point refuses with `code` and leaves the account untouched. */
async function tradeRefused(c: Ctx, code: TrueoRefusalCode, market = M.open): Promise<void> {
  for (const run of [
    () => c.p.quoteBuy({ market, outcome: 'yes', amount: E6 }), () => c.p.buy({ market, outcome: 'yes', amount: E6 }),
    () => c.p.quoteSell({ market, outcome: 'no', shares: E18 }), () => c.p.sell({ market, outcome: 'no', shares: E18 }),
  ]) {
    const e = await run().then(() => null, (x: unknown) => x)
    expect(e, `expected ${code}`).toBeInstanceOf(TrueoRefusalError)
    expect((e as TrueoRefusalError).code).toBe(code)
    expect((e as TrueoRefusalError).market).toBe(market)
  }
  expect(idle(c)).toBe(true)
}
/** Every operation on the market, trades and complete sets alike, refuses with `code`. */
async function marketRefused(c: Ctx, code: TrueoRefusalCode, market: Hex): Promise<void> {
  await tradeRefused(c, code, market as never)
  for (const run of [
    () => c.p.getMarket(market), () => c.p.quoteSplit({ market, amount: E6 }), () => c.p.split({ market, amount: E6 }), () => c.p.quoteMerge({ market, shares: E18 }),
    () => c.p.merge({ market, shares: E18 }), () => c.p.quoteRedeem({ market }), () => c.p.redeem({ market }), () => c.p.getPositions({ markets: [market] }),
  ]) await expect(run()).rejects.toMatchObject({ code, market })
  expect(idle(c)).toBe(true)
}

describe('the control: the untouched fixture trades', () => {
  it('every entry point the refusals below use succeeds on the open market', async () => {
    const c = setup()
    await c.p.quoteBuy({ market: M.open, outcome: 'yes', amount: E6 })
    await c.p.quoteSell({ market: M.open, outcome: 'no', shares: E18 })
    await c.p.buy({ market: M.open, outcome: 'yes', amount: E6 })
    await c.p.sell({ market: M.open, outcome: 'no', shares: E18 })
    await c.p.split({ market: M.open, amount: E6 })
    await c.p.merge({ market: M.open, shares: E18 })
    expect(c.account.sent.length).toBeGreaterThan(6)
  })
})

describe('chain', () => {
  it('WrongChain: an account on another EVM chain', async () => {
    const chain = new FakeTrueo()
    const p = new TrueoPredictionProtocolEvm(createMockAccount({ chain: 'eip155:1' }), { provider: chain.provider })
    await expect(p.getMarkets()).rejects.toMatchObject({ code: 'WrongChain', expected: 'eip155:8453', observed: 'eip155:1' })
    await expect(p.quoteBuy({ market: M.open, outcome: 'yes', amount: E6 })).rejects.toMatchObject({ code: 'WrongChain' })
    await expect(p.getCollateral()).rejects.toMatchObject({ code: 'WrongChain' })
    await expect(p.getPositions()).rejects.toMatchObject({ code: 'WrongChain' })
    expect(chain.requests).toEqual([]) // refused before the RPC is asked anything
  })

  it('WrongChain: a read RPC that answers another chain id', async () => {
    const c = setup()
    c.chain.state.chainId = 1
    await expect(c.p.getMarket(M.open)).rejects.toMatchObject({ code: 'WrongChain', observed: 'eip155:1' })
    await expect(c.p.buy({ market: M.open, outcome: 'yes', amount: E6 })).rejects.toMatchObject({ code: 'WrongChain' })
    await expect(c.p.depositCollateral({ amount: E6 })).rejects.toMatchObject({ code: 'WrongChain' })
    expect(c.chain.requests.every((r) => r === 'eth_chainId')).toBe(true)
    expect(idle(c)).toBe(true)
    // The check is not cached while it fails.
    c.chain.state.chainId = 8453
    expect((await c.p.getMarket(M.open)).status).toBe('trading')
  })
})

describe('market identity', () => {
  it('NotAMarket: a perfect clone the manager does not list', async () => {
    const c = setup()
    const rogue = getAddress('0x2000000000000000000000000000000000000001')
    const m = c.chain.addMarket(rogue, { mastercopy: V2, paymentToken: TYD, status: 0, question: 'Rogue?', endOfTrading: NOW + 86_400n, hook: HOOK_V2, listed: false })
    c.chain.fund(m.yes, c.me, E18); c.chain.fund(m.no, c.me, E18)
    await marketRefused(c, 'NotAMarket', rogue)
  })

  it('UnknownMarketCode: a listed address whose code is not the clone of a pinned implementation', async () => {
    const c = setup()
    c.chain.state.code.set(M.open.toLowerCase(), eip1167Code(OTHER)) // a clone, of something else
    await marketRefused(c, 'UnknownMarketCode', M.open)
    c.chain.state.code.set(M.open.toLowerCase(), '0x6080604052') // other code
    await marketRefused(c, 'UnknownMarketCode', M.open)
    c.chain.state.code.delete(M.open.toLowerCase()) // no code
    await marketRefused(c, 'UnknownMarketCode', M.open)
    // The clone code plus one byte is not the clone.
    c.chain.state.code.set(M.open.toLowerCase(), `${eip1167Code(V2)}00`)
    await marketRefused(c, 'UnknownMarketCode', M.open)
  })

  it('ForeignManager: a listed clone initialised by another manager', async () => {
    const c = setup()
    c.chain.market(M.open).manager = OTHER
    await marketRefused(c, 'ForeignManager', M.open)
  })

  it('UnsupportedCollateral: a market paid in another market\'s token, and a V2 market paid in USDC', async () => {
    const c = setup()
    await marketRefused(c, 'UnsupportedCollateral', M.nested)
    c.chain.market(M.open).paymentToken = USDC
    await marketRefused(c, 'UnsupportedCollateral', M.open)
    // USDC is accepted for a V1 market only.
    expect((await c.p.getMarket(M.v1Usdc)).collateral.symbol).toBe('USDC')
  })
})

describe('trading', () => {
  it('V1NotTradable: buy and sell on a V1 market; its other operations stay open', async () => {
    const c = setup()
    c.chain.market(M.v1Tyd).status = 0
    c.chain.market(M.v1Tyd).endOfTrading = NOW + 86_400n
    await tradeRefused(c, 'V1NotTradable', M.v1Tyd)
    expect((await c.p.quoteSplit({ market: M.v1Tyd, amount: E6 })).shares).toBe(E18)
  })

  it('UnknownHook: a pool key that names a hook that is not pinned, or not the one the market names', async () => {
    const c = setup()
    const m = c.chain.market(M.open)
    for (const i of [0, 1] as const) { m.poolKeys![i] = { ...m.poolKeys![i], hooks: OTHER }; m.poolIds![i] = poolIdOf(m.poolKeys![i]); c.chain.state.pools.set(m.poolIds![i], { price: 400_000n, maxIn: 10n ** 30n }) }
    m.hook = OTHER
    await tradeRefused(c, 'UnknownHook')
    const d = setup()
    d.chain.market(M.open).hook = OTHER // the key names a pinned hook, hookAddress() another
    await tradeRefused(d, 'UnknownHook')
  })

  it('PoolKeyMismatch: currencies that are not the outcome token and the collateral', async () => {
    const c = setup()
    const m = c.chain.market(M.open)
    // The YES pool key points at the NO token: a real pool, but not this outcome's.
    m.poolKeys![0] = { ...m.poolKeys![1] }
    m.poolIds![0] = m.poolIds![1]
    await tradeRefused(c, 'PoolKeyMismatch')
    const d = setup()
    const n = d.chain.market(M.open)
    n.poolKeys![1] = { ...n.poolKeys![1], currency0: USDC } // NO against USDC instead of TYD
    n.poolIds![1] = poolIdOf(n.poolKeys![1])
    d.chain.state.pools.set(n.poolIds![1], { price: 600_000n, maxIn: 10n ** 30n })
    await tradeRefused(d, 'PoolKeyMismatch')
  })

  it('PoolKeyMismatch: a dynamic fee, a tick spacing out of range, an id that is not the key\'s hash', async () => {
    for (const change of [{ fee: 0x800000 }, { fee: 1_000_001 }, { tickSpacing: 0 }, { tickSpacing: 32_768 }]) {
      const c = setup()
      const m = c.chain.market(M.open)
      for (const i of [0, 1] as const) { m.poolKeys![i] = { ...m.poolKeys![i], ...change }; m.poolIds![i] = poolIdOf(m.poolKeys![i]); c.chain.state.pools.set(m.poolIds![i], { price: 500_000n, maxIn: 10n ** 30n }) }
      await tradeRefused(c, 'PoolKeyMismatch')
    }
    const c = setup()
    c.chain.market(M.open).poolIds = [`0x${'ab'.repeat(32)}`, `0x${'cd'.repeat(32)}`]
    await tradeRefused(c, 'PoolKeyMismatch')
  })

  it('PoolNotInitialized: a pool without a price', async () => {
    const c = setup()
    for (const id of c.chain.market(M.open).poolIds!) c.chain.pool(id).price = 0n
    await tradeRefused(c, 'PoolNotInitialized')
    expect((await c.p.getMarket(M.open)).outcomes.every((o) => o.price === undefined)).toBe(true)
  })

  it('PoolPaused: the hook has paused the pool', async () => {
    const c = setup()
    for (const id of c.chain.market(M.open).poolIds!) c.chain.state.hooks.get(HOOK_V2.toLowerCase())!.paused.add(id)
    await tradeRefused(c, 'PoolPaused')
    // One paused pool stops the whole market's trading: the two outcomes price each other.
    const d = setup()
    d.chain.state.hooks.get(HOOK_V2.toLowerCase())!.paused.add(d.chain.market(M.open).poolIds![1])
    await expect(d.p.quoteBuy({ market: M.open, outcome: 'yes', amount: E6 })).rejects.toMatchObject({ code: 'PoolPaused' })
  })

  it('MarketPaused: the market, or the manager, is paused: no trade, split, merge or redeem', async () => {
    for (const pause of [(x: FakeTrueo) => { x.market(M.open).paused = true; x.market(M.resolved).paused = true }, (x: FakeTrueo) => { x.state.manager.paused = true }]) {
      const c = setup()
      pause(c.chain)
      c.chain.fund(c.chain.market(M.resolved).yes, c.me, E18)
      await tradeRefused(c, 'MarketPaused')
      for (const run of [
        () => c.p.quoteSplit({ market: M.open, amount: E6 }), () => c.p.split({ market: M.open, amount: E6 }), () => c.p.quoteMerge({ market: M.open, shares: E18 }),
        () => c.p.merge({ market: M.open, shares: E18 }), () => c.p.quoteRedeem({ market: M.resolved }), () => c.p.redeem({ market: M.resolved }),
      ]) await expect(run()).rejects.toMatchObject({ code: 'MarketPaused' })
      expect(idle(c)).toBe(true)
      expect((await c.p.getMarket(M.open)).notTradable?.code).toBe('MarketPaused') // still readable
    }
  })

  it('TradingClosed: any status but Created, an end of trading that has passed, or one less than 30 s away', async () => {
    for (const status of [1, 2, 3, 4, 5, 6, 7]) {
      const c = setup()
      Object.assign(c.chain.market(M.open), { status, win: status >= 2 ? 1n : 0n })
      await tradeRefused(c, 'TradingClosed')
    }
    const passed = setup()
    passed.chain.state.now = NOW + 86_400n * 30n + 1n // the contract's own status flips at the end of trading
    await tradeRefused(passed, 'TradingClosed')
    const close = setup()
    close.chain.market(M.open).endOfTrading = NOW + 29n // status is still Created
    expect((await close.p.getMarket(M.open)).status).toBe('trading')
    await tradeRefused(close, 'TradingClosed')
    close.chain.market(M.open).endOfTrading = NOW + 30n
    expect((await close.p.quoteBuy({ market: M.open, outcome: 'yes', amount: E6 })).shares).toBeGreaterThan(0n)
  })

  it('FeeAboveCap: the hook raises its fee past maxFeeBps (default 2 %)', async () => {
    const c = setup()
    c.chain.state.hooks.get(HOOK_V2.toLowerCase())!.fee = 200n // 2.00 % + 0.0001 % pool fee
    await tradeRefused(c, 'FeeAboveCap')
    c.chain.state.hooks.get(HOOK_V2.toLowerCase())!.fee = 199n
    expect((await c.p.quoteBuy({ market: M.open, outcome: 'yes', amount: E6 })).tradeFees[0]).toMatchObject({ bps: 199 })
    // The cap is the integrator's: a lower one refuses today's fee, a higher one lets a larger fee through.
    const strict = setup({ maxFeeBps: 50 })
    await tradeRefused(strict, 'FeeAboveCap')
    const loose = setup({ maxFeeBps: 5000 })
    loose.chain.state.hooks.get(HOOK_V2.toLowerCase())!.fee = 3000n
    expect((await loose.p.quoteBuy({ market: M.open, outcome: 'yes', amount: E6 })).tradeFees[0]).toMatchObject({ bps: 3000 })
  })

  it('InsufficientLiquidity: the pool cannot fill the amount', async () => {
    const c = setup()
    for (const id of c.chain.market(M.open).poolIds!) c.chain.pool(id).maxIn = 1n
    await tradeRefused(c, 'InsufficientLiquidity')
  })

  it('a swap the validator would refuse is reported by name, before anything is sent', async () => {
    const c = setup()
    c.chain.pool(c.chain.market(M.open).poolIds![0]).validatorMaxIn = 1n
    await expect(c.p.quoteBuy({ market: M.open, outcome: 'yes', amount: E6 })).rejects.toMatchObject({ code: 'TickOutOfBounds', message: expect.stringMatching(/The quote would revert: .*outside the bounds/) })
    expect(idle(c)).toBe(true)
  })

  it('AmountTooSmall: an input that buys nothing after slippage', async () => {
    const c = setup()
    // One share base unit sells for less than one collateral base unit.
    await expect(c.p.quoteSell({ market: M.open, outcome: 'no', shares: 1n })).rejects.toMatchObject({ code: 'AmountTooSmall' })
    await expect(c.p.sell({ market: M.open, outcome: 'no', shares: 1n })).rejects.toMatchObject({ code: 'AmountTooSmall' })
    expect(idle(c)).toBe(true)
  })

  it('UnknownOutcome: anything but yes / no', async () => {
    const c = setup()
    for (const outcome of ['YES', 'maybe', '', '0']) await expect(c.p.quoteBuy({ market: M.open, outcome, amount: E6 })).rejects.toMatchObject({ code: 'UnknownOutcome' })
    await expect(c.p.sell({ market: M.open, outcome: 'Yes', shares: E18 })).rejects.toMatchObject({ code: 'UnknownOutcome' })
    expect(idle(c)).toBe(true)
  })
})

describe('a check whose read does not answer never passes', () => {
  it('the hook\'s pause flag: unread counts as paused', async () => {
    const c = setup()
    c.chain.state.unanswered.add('poolPaused')
    await tradeRefused(c, 'PoolPaused')
    expect((await c.p.getMarket(M.open)).pools!.yes.paused).toBe(true)
  })

  it('the manager\'s pause flag: unread counts as paused, for trades and for complete sets', async () => {
    const c = setup()
    c.chain.state.unanswered.add('manager.paused')
    await tradeRefused(c, 'MarketPaused')
    await expect(c.p.split({ market: M.open, amount: E6 })).rejects.toMatchObject({ code: 'MarketPaused' })
    await expect(c.p.quoteMerge({ market: M.open, shares: E18 })).rejects.toMatchObject({ code: 'MarketPaused' })
    expect((await c.p.getMarket(M.open)).managerPaused).toBe(true)
    expect(idle(c)).toBe(true)
  })

  it('the pool\'s price: unread counts as no price', async () => {
    const c = setup()
    c.chain.state.unanswered.add('getSlot0')
    await tradeRefused(c, 'PoolNotInitialized')
  })

  it('the hook\'s fee: unread stops the trade (it is not read as zero)', async () => {
    const c = setup()
    c.chain.state.unanswered.add('feeNumerator')
    expect((await c.p.getMarket(M.open)).pools!.yes.hookFeeBps).toBeNull()
    for (const run of [() => c.p.quoteBuy({ market: M.open, outcome: 'yes', amount: E6 }), () => c.p.buy({ market: M.open, outcome: 'yes', amount: E6 }), () => c.p.sell({ market: M.open, outcome: 'no', shares: E18 })]) {
      await expect(run()).rejects.toThrow(/did not answer feeNumerator/)
    }
    expect(idle(c)).toBe(true)
  })

  it('the market\'s own views: a listed clone that does not answer is an RPC failure, not a market', async () => {
    const c = setup()
    c.chain.state.revertOn.set('getCurrentStatus', 'x')
    await expect(c.p.getMarket(M.open)).rejects.toThrow(/did not answer rawStatus/)
    await expect(c.p.buy({ market: M.open, outcome: 'yes', amount: E6 })).rejects.toThrow(/did not answer/)
    expect(idle(c)).toBe(true)
  })
})

describe('complete sets and the result', () => {
  it('MarketFinalized: split and merge on a final market', async () => {
    const c = setup()
    for (const market of [M.resolved, M.cancelled, M.v1Usdc]) {
      for (const run of [() => c.p.quoteSplit({ market, amount: E6 }), () => c.p.split({ market, amount: E6 }), () => c.p.quoteMerge({ market, shares: E18 }), () => c.p.merge({ market, shares: E18 })]) {
        await expect(run()).rejects.toMatchObject({ code: 'MarketFinalized', market })
      }
    }
    expect(idle(c)).toBe(true)
  })

  it('MarketNotFinalized: redeem before the result is final, even with a proposed winner', async () => {
    const c = setup()
    await expect(c.p.quoteRedeem({ market: M.open })).rejects.toMatchObject({ code: 'MarketNotFinalized' })
    Object.assign(c.chain.market(M.open), { status: 2, win: 1n })
    await expect(c.p.redeem({ market: M.open })).rejects.toMatchObject({ code: 'MarketNotFinalized' })
    Object.assign(c.chain.market(M.open), { status: 4, win: 1n })
    await expect(c.p.redeem({ market: M.open })).rejects.toMatchObject({ code: 'MarketNotFinalized' })
    expect(idle(c)).toBe(true)
  })

  it('NothingToRedeem: no winning shares, only losing ones, or dust that pays nothing', async () => {
    const c = setup()
    await expect(c.p.quoteRedeem({ market: M.resolved })).rejects.toMatchObject({ code: 'NothingToRedeem' })
    c.chain.fund(c.chain.market(M.resolved).no, c.me, 100n * E18) // NO lost
    await expect(c.p.redeem({ market: M.resolved })).rejects.toMatchObject({ code: 'NothingToRedeem' })
    c.chain.fund(c.chain.market(M.resolved).yes, c.me, 10n ** 12n - 1n) // below one collateral base unit
    await expect(c.p.redeem({ market: M.resolved })).rejects.toMatchObject({ code: 'NothingToRedeem' })
    await expect(c.p.redeem({ market: M.cancelled })).rejects.toMatchObject({ code: 'NothingToRedeem' })
    c.chain.fund(c.chain.market(M.cancelled).yes, c.me, 1n) // half of one share unit pays nothing
    await expect(c.p.redeem({ market: M.cancelled })).rejects.toMatchObject({ code: 'NothingToRedeem' })
    expect(idle(c)).toBe(true)
  })

  it('CancelledRedeemsAll: a share amount on a cancelled market', async () => {
    const c = setup()
    c.chain.fund(c.chain.market(M.cancelled).yes, c.me, 10n * E18)
    await expect(c.p.quoteRedeem({ market: M.cancelled, shares: E18 })).rejects.toMatchObject({ code: 'CancelledRedeemsAll' })
    await expect(c.p.redeem({ market: M.cancelled, shares: E18 })).rejects.toMatchObject({ code: 'CancelledRedeemsAll' })
    expect(idle(c)).toBe(true)
  })

  it('AmountTooSmall: a merge that pays no collateral', async () => {
    const c = setup()
    await expect(c.p.quoteMerge({ market: M.open, shares: 10n ** 12n - 1n })).rejects.toMatchObject({ code: 'AmountTooSmall' })
    await expect(c.p.merge({ market: M.open, shares: 1n })).rejects.toMatchObject({ code: 'AmountTooSmall' })
    expect((await c.p.quoteMerge({ market: M.open, shares: 10n ** 12n })).amount).toBe(1n)
    expect(idle(c)).toBe(true)
  })

  it('TokenCapExceeded: a split above the market\'s cap for either outcome', async () => {
    const c = setup()
    const m = c.chain.market(M.open)
    m.cap = 1_000n * E18 + 5n * E18 // 1 000 of each already exist
    expect((await c.p.quoteSplit({ market: M.open, amount: 5n * E6 })).shares).toBe(5n * E18)
    await expect(c.p.quoteSplit({ market: M.open, amount: 5n * E6 + 1n })).rejects.toMatchObject({ code: 'TokenCapExceeded' })
    c.chain.fund(m.no, OTHER, E18) // the NO supply alone reaches the cap
    await expect(c.p.split({ market: M.open, amount: 5n * E6 })).rejects.toMatchObject({ code: 'TokenCapExceeded' })
    expect(idle(c)).toBe(true)
  })
})

describe('the TYD vault', () => {
  const vaultRefused = async (c: Ctx, check: string): Promise<void> => {
    for (const run of [() => c.p.verifyTyd(), () => c.p.getCollateral(), () => c.p.quoteDepositCollateral({ amount: E6 }), () => c.p.depositCollateral({ amount: E6 }), () => c.p.quoteRedeemCollateral({ shares: E6 }), () => c.p.redeemCollateral({ shares: 'max' })]) {
      const e = await run().then(() => null, (x: unknown) => x)
      expect(e).toBeInstanceOf(TydVerificationError)
      expect(e).toMatchObject({ code: 'TydVerificationFailed', check })
    }
    expect(idle(c)).toBe(true)
  }
  const funded = (): Ctx => { const c = setup(); c.chain.fund(USDC, c.me, 100n * E6); return c }

  it('TydVerificationFailed (clone): the vault\'s code is not the clone of the pinned Yearn implementation', async () => {
    const c = funded()
    c.chain.state.code.set(TYD.toLowerCase(), eip1167Code(OTHER))
    await vaultRefused(c, 'clone')
    c.chain.state.code.delete(TYD.toLowerCase())
    await vaultRefused(c, 'clone')
  })

  it('TydVerificationFailed (implementation): other code at the implementation address', async () => {
    const c = funded()
    c.chain.state.code.set(YEARN_VAULT_V3.toLowerCase(), '0x6080604052')
    await vaultRefused(c, 'implementation')
    c.chain.state.code.delete(YEARN_VAULT_V3.toLowerCase())
    await vaultRefused(c, 'implementation')
  })

  it('TydVerificationFailed (apiVersion, asset)', async () => {
    const c = funded()
    c.chain.state.vault.apiVersion = '3.0.3'
    await vaultRefused(c, 'apiVersion')
    c.chain.state.vault.apiVersion = '3.0.4'
    c.chain.state.vault.asset = OTHER
    await vaultRefused(c, 'asset')
    // Once the vault is right again the check passes (a failure is not cached).
    c.chain.state.vault.asset = USDC
    expect((await c.p.quoteDepositCollateral({ amount: E6 })).shares).toBeGreaterThan(0n)
  })

  it('VaultShutdown and ExceededMaxDeposit: deposits refused, redemptions stay open', async () => {
    const c = funded()
    c.chain.state.vault.isShutdown = true
    await expect(c.p.quoteDepositCollateral({ amount: E6 })).rejects.toMatchObject({ code: 'VaultShutdown' })
    await expect(c.p.depositCollateral({ amount: E6 })).rejects.toMatchObject({ code: 'VaultShutdown' })
    expect((await c.p.quoteRedeemCollateral({ shares: E6 })).amount).toBe(1_050_000n)
    c.chain.state.vault.isShutdown = false
    c.chain.state.vault.depositLimit = c.chain.state.vault.totalAssets + 10n * E6
    await expect(c.p.depositCollateral({ amount: 10n * E6 + 1n })).rejects.toMatchObject({ code: 'ExceededMaxDeposit' })
    expect((await c.p.quoteDepositCollateral({ amount: 10n * E6 })).amount).toBe(10n * E6)
    expect(idle(c)).toBe(true)
  })

  it('ExceededMaxRedeem: the strategy cannot pay; max takes what it can and says so', async () => {
    const c = funded()
    c.chain.state.vault.liquid = 105n * E6 // pays 100 TYD of the account's 1 000
    await expect(c.p.quoteRedeemCollateral({ shares: 101n * E6 })).rejects.toMatchObject({ code: 'ExceededMaxRedeem' })
    await expect(c.p.redeemCollateral({ shares: 500n * E6 })).rejects.toMatchObject({ code: 'ExceededMaxRedeem' })
    expect(await c.p.quoteRedeemCollateral({ shares: 'max' })).toMatchObject({ shares: 100n * E6, amount: 105n * E6, complete: false })
    expect((await c.p.getCollateral()).redeemable).toBe(100n * E6)
    c.chain.state.vault.liquid = 0n
    await expect(c.p.redeemCollateral({ shares: 'max' })).rejects.toMatchObject({ code: 'ExceededMaxRedeem' })
    expect(idle(c)).toBe(true)
  })
})
