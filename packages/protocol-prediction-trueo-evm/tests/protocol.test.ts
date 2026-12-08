import { describe, expect, it, vi } from 'vitest'
import { decodeFunctionData, encodeFunctionResult, getAddress, hashTypedData, multicall3Abi, type Hex } from 'viem'
import { InsufficientFundsError, ReadOnlyAccountError } from '@anywalletkit/core'
import { createMockAccount } from '@anywalletkit/conformance'
import {
  DEFAULT_SLIPPAGE_BPS, MULTICALL3, TRUEO_MANAGER, TYD, USDC, TrueoError, TrueoPredictionProtocolEvm, decodeTrade, decodeTrueoRevert, poolIdOf, statusOf,
} from '../src/index.js'
import { ERC20_ABI, MARKET_ABI, PERMIT2_ABI, TYD_ABI } from '../src/abi.js'
import { E18, E6, FakeTrueo, HOOK_V1, HOOK_V2, M, NOW, PERMIT2, ROUTER, permit2Digest, signer } from './fake-trueo.js'

const setup = (options: { typedData?: boolean; config?: ConstructorParameters<typeof TrueoPredictionProtocolEvm>[1] } = {}) => {
  const chain = new FakeTrueo()
  const { account, address } = signer(chain, options)
  const p = new TrueoPredictionProtocolEvm(account, { provider: chain.provider, ...options.config })
  return { chain, account, me: address, p }
}
const sentTo = (account: { sent: unknown[] }) => (account.sent as Array<{ to: string; data: Hex; value: bigint; chainId: number }>)
const typedSigned = (account: { calls: Array<{ method: string; args: unknown[] }> }) => account.calls.filter((c) => c.method === 'signTypedData').map((c) => c.args[0] as { domain: Record<string, unknown>; types: never; primaryType: string; message: { details: { token: string; amount: string; expiration: string; nonce: string }; spender: string; sigDeadline: string } })

describe('markets', () => {
  it('lists the manager\'s markets newest first, without the one paid in another market\'s token', async () => {
    const { p } = setup()
    expect(await p.getMarketCount()).toBe(7)
    const all = await p.getMarkets()
    expect(all.map((m) => m.id)).toEqual([M.open, M.oldHook, M.resolved, M.cancelled, M.v1Tyd, M.v1Usdc])
    expect(all.map((m) => m.status)).toEqual(['trading', 'trading', 'resolved', 'cancelled', 'closed', 'resolved'])
    expect((await p.getMarkets({ status: 'trading' })).map((m) => m.id)).toEqual([M.open, M.oldHook])
    expect((await p.getMarkets({ status: ['resolved', 'cancelled'], limit: 2, offset: 1 })).map((m) => m.id)).toEqual([M.cancelled, M.v1Usdc])
    expect((await p.getMarkets({ limit: 1 })).map((m) => m.id)).toEqual([M.open])
    await expect(p.getMarkets({ limit: 0 })).rejects.toThrow(/'limit'/)
    await expect(p.getMarkets({ limit: 101 })).rejects.toThrow(/'limit'/)
    await expect(p.getMarkets({ offset: -1 })).rejects.toThrow(/'offset'/)
  })

  it('describes an open V2 market: collateral, outcomes with pool prices, pools, nothing in the way of a trade', async () => {
    const { p, chain } = setup()
    const m = await p.getMarket(M.open.toLowerCase())
    const fake = chain.market(M.open)
    expect(m).toMatchObject({
      id: M.open, address: M.open, question: 'Will it happen?', status: 'trading', closesAt: Number(NOW + 86_400n * 30n), shareDecimals: 18,
      collateral: { token: TYD, symbol: 'TYD', decimals: 6 }, version: '2.0.0', kind: 'v2', rawStatus: 0, winningPosition: 0, paused: false, managerPaused: false,
      tokens: { yes: fake.yes, no: fake.no }, source: 'https://example.org/source', cap: 100_000_000n * E18,
    })
    expect(m.winningOutcome).toBeUndefined()
    expect(m.notTradable).toBeUndefined()
    expect(m.outcomes.map((o) => [o.id, o.name, o.token])).toEqual([['yes', 'Yes', fake.yes], ['no', 'No', fake.no]])
    // The fixture trades YES at 0.40 and NO at 0.60 TYD; the YES token sorts below TYD, the NO token above it.
    expect(m.outcomes[0]!.price).toBeCloseTo(0.4, 9)
    expect(m.outcomes[1]!.price).toBeCloseTo(0.6, 9)
    expect(BigInt(m.pools!.yes.key.currency0) < BigInt(TYD) && BigInt(m.pools!.no.key.currency1) > BigInt(TYD)).toBe(true)
    expect(m.pools!.yes).toMatchObject({ id: poolIdOf(fake.poolKeys![0]), hook: '2.0.0', hookFeeBps: 80, initialized: true, paused: false })
    expect(m.pools!.yes.key).toEqual({ currency0: fake.yes, currency1: TYD, fee: 1, tickSpacing: 60, hooks: HOOK_V2 })
    expect(m.pools!.no.key).toEqual({ currency0: TYD, currency1: fake.no, fee: 1, tickSpacing: 60, hooks: HOOK_V2 })
  })

  it('reads final, cancelled and V1 markets: winner, fixed prices, and why they do not trade', async () => {
    const { p } = setup()
    const resolved = await p.getMarket(M.resolved)
    expect(resolved).toMatchObject({ status: 'resolved', winningOutcome: 'yes', rawStatus: 7, notTradable: { code: 'TradingClosed' } })
    expect(resolved.outcomes.map((o) => o.price)).toEqual([1, 0])
    const cancelled = await p.getMarket(M.cancelled)
    expect(cancelled).toMatchObject({ status: 'cancelled', notTradable: { code: 'TradingClosed' } })
    expect(cancelled.winningOutcome).toBeUndefined()
    expect(cancelled.outcomes.map((o) => o.price)).toEqual([0.5, 0.5])
    const v1 = await p.getMarket(M.v1Usdc)
    expect(v1).toMatchObject({ kind: 'v1', version: '1.1.0', status: 'resolved', winningOutcome: 'no', collateral: { token: USDC, symbol: 'USDC', decimals: 6 }, notTradable: { code: 'V1NotTradable' } })
    expect(v1.pools).toBeUndefined()
    const closed = await p.getMarket(M.v1Tyd)
    expect(closed).toMatchObject({ kind: 'v1', version: '1.2.0', status: 'closed', collateral: { symbol: 'TYD' } })
    expect(closed.outcomes.every((o) => o.price === undefined)).toBe(true)
  })

  it('maps every raw status', () => {
    expect([0, 1, 2, 3, 4, 5, 6].map((s) => statusOf(s, 0))).toEqual(['trading', 'closed', 'resolving', 'disputed', 'resolving', 'disputed', 'disputed'])
    expect([1, 2, 3].map((w) => statusOf(7, w))).toEqual(['resolved', 'resolved', 'cancelled'])
  })

  it('a market past its end of trading reads as closed, with the proposed winner while it resolves', async () => {
    const { p, chain } = setup()
    chain.state.now = NOW + 86_400n * 31n
    expect((await p.getMarket(M.open)).status).toBe('closed')
    Object.assign(chain.market(M.open), { status: 2, win: 2n })
    const m = await p.getMarket(M.open)
    expect(m).toMatchObject({ status: 'resolving', winningOutcome: 'no', notTradable: { code: 'TradingClosed' } })
  })
})

describe('buy', () => {
  it('quotes: shares from the quoter, minimum after slippage, price, fees, steps; signs and sends nothing', async () => {
    const { p, account } = setup()
    const q = await p.quoteBuy({ market: M.open, outcome: 'yes', amount: 10n * E6 })
    // 10 TYD, pool fee 1 pip on the input, price 0.40, hook fee 0.80 % on the output.
    const afterLp = (10n * E6 * 999_999n) / 1_000_000n
    const gross = (afterLp * E18) / 400_000n
    const shares = gross - (gross * 80n) / 10_000n
    expect(q).toMatchObject({ amount: 10n * E6, shares, minShares: (shares * 9950n) / 10_000n, slippageBps: DEFAULT_SLIPPAGE_BPS, approvals: 1, permit: 'signature' })
    expect(q.averagePrice).toBeCloseTo(0.4 / (0.999999 * 0.992), 6)
    expect(q.tradeFees).toEqual([
      { kind: 'protocol', bps: 80, token: (await p.getMarket(M.open)).tokens.yes, amount: (shares * 80n) / 9920n },
      { kind: 'liquidity', bps: 0.01, token: TYD, amount: 10n },
    ])
    expect(q.fee).toBe(42_000n) // the mock prices each transaction at 21 000: the approval and the trade
    expect(account.sent).toHaveLength(0)
    expect(typedSigned(account)).toHaveLength(0)
    expect((await p.quoteBuy({ market: M.open, outcome: 'yes', amount: 10n * E6, slippageBps: 100 })).minShares).toBe((shares * 9900n) / 10_000n)
  })

  it('buys: exact approval to Permit2, one signed permit for the pinned router, one router call; balances and allowances end exact', async () => {
    const { p, chain, account, me } = setup()
    chain.fund(TYD, me, 25n * E6)
    const yes = chain.market(M.open).yes
    const res = await p.buy({ market: M.open, outcome: 'yes', amount: 10n * E6 })
    const sent = sentTo(account)
    expect(sent).toHaveLength(2)
    expect(sent.every((t) => t.value === 0n && t.chainId === 8453)).toBe(true)
    expect(sent[0]!.to).toBe(TYD)
    expect(decodeFunctionData({ abi: ERC20_ABI, data: sent[0]!.data })).toMatchObject({ functionName: 'approve', args: [PERMIT2, 10n * E6] })
    expect(sent[1]!.to).toBe(ROUTER)
    const trade = decodeTrade(sent[1]!.data)!
    expect(trade).toMatchObject({
      commands: '0x0a10', layout: '2.1', tokenIn: TYD, tokenOut: yes, amountIn: 10n * E6, minAmountOut: res.minShares, hookData: '0x', zeroForOne: false,
      deadline: NOW + 600n, settle: { currency: TYD, maxAmount: 10n * E6 }, take: { currency: yes, minAmount: res.minShares },
    })
    expect(trade.permit!.permitSingle).toEqual({ details: { token: TYD, amount: 10n * E6, expiration: Number(NOW + 600n), nonce: 0 }, spender: ROUTER, sigDeadline: NOW + 600n })

    // One typed-data signature, on Permit2's domain on Base, for exactly the trade.
    const [typed] = typedSigned(account)
    expect(typedSigned(account)).toHaveLength(1)
    expect(typed).toMatchObject({
      domain: { name: 'Permit2', chainId: 8453, verifyingContract: PERMIT2 }, primaryType: 'PermitSingle',
      message: { details: { token: TYD, amount: '10000000', expiration: String(NOW + 600n), nonce: '0' }, spender: ROUTER, sigDeadline: String(NOW + 600n) },
    })
    // The digest the account signed is the one Permit2 computes (written out by hand in the fake).
    expect(hashTypedData(typed as never)).toBe(permit2Digest(8453, trade.permit!.permitSingle))

    expect(res).toMatchObject({ amount: 10n * E6, approvals: 1, permit: 'signature', slippageBps: 50, fee: 42_000n })
    expect(res.approveHashes).toHaveLength(1)
    expect(res.hash).not.toBe(res.approveHashes[0])
    expect(chain.balance(TYD, me)).toBe(15n * E6)
    expect(chain.balance(yes, me)).toBe(res.shares)
    expect(res.shares).toBeGreaterThanOrEqual(res.minShares)
    // Nothing is left to spend: the ERC-20 allowance and Permit2's allowance for the router are both used up.
    expect(chain.allowance(TYD, me, PERMIT2)).toBe(0n)
    expect(chain.permit2Allowance(me, TYD, ROUTER)).toEqual({ amount: 0n, expiration: NOW + 600n, nonce: 1n })

    // A second buy carries the next nonce; an allowance already in place is not approved again.
    chain.setAllowance(TYD, me, PERMIT2, 5n * E6)
    await p.buy({ market: M.open, outcome: 'no', amount: 5n * E6 })
    expect(sentTo(account)).toHaveLength(3)
    expect(decodeTrade(sentTo(account)[2]!.data)!.permit!.permitSingle.details.nonce).toBe(1)
    expect(decodeTrade(sentTo(account)[2]!.data)).toMatchObject({ tokenIn: TYD, tokenOut: chain.market(M.open).no, zeroForOne: true })
  })

  it('an account that cannot sign typed data approves the router in Permit2 by transaction, for the exact amount', async () => {
    const { p, chain, account, me } = setup({ typedData: false })
    chain.fund(TYD, me, 10n * E6)
    expect(await p.quoteBuy({ market: M.open, outcome: 'yes', amount: 10n * E6 })).toMatchObject({ approvals: 2, permit: 'transaction', fee: 63_000n })
    const res = await p.buy({ market: M.open, outcome: 'yes', amount: 10n * E6 })
    const sent = sentTo(account)
    expect(sent.map((t) => t.to)).toEqual([TYD, PERMIT2, ROUTER])
    expect(decodeFunctionData({ abi: PERMIT2_ABI, data: sent[1]!.data })).toMatchObject({ functionName: 'approve', args: [TYD, ROUTER, 10n * E6, Number(NOW + 600n)] })
    expect(decodeTrade(sent[2]!.data)).toMatchObject({ commands: '0x10', amountIn: 10n * E6 })
    expect(decodeTrade(sent[2]!.data)!.permit).toBeUndefined()
    expect(res).toMatchObject({ approvals: 2, permit: 'transaction' })
    expect(res.approveHashes).toHaveLength(2)
    expect(chain.balance(chain.market(M.open).yes, me)).toBe(res.shares)
    expect(chain.permit2Allowance(me, TYD, ROUTER).amount).toBe(0n)
  })

  it('uses a Permit2 allowance the router already holds until the deadline, and replaces one that expires before it', async () => {
    const { p, chain, account, me } = setup()
    chain.fund(TYD, me, 20n * E6)
    chain.setAllowance(TYD, me, PERMIT2, 20n * E6)
    chain.state.permit2.set(`${me}:${TYD}:${ROUTER}`.toLowerCase(), { amount: 10n * E6, expiration: NOW + 600n, nonce: 4n })
    expect(await p.quoteBuy({ market: M.open, outcome: 'yes', amount: 10n * E6 })).toMatchObject({ approvals: 0, permit: 'none', fee: 21_000n })
    await p.buy({ market: M.open, outcome: 'yes', amount: 10n * E6 })
    expect(sentTo(account)).toHaveLength(1)
    expect(decodeTrade(sentTo(account)[0]!.data)!.commands).toBe('0x10')
    expect(typedSigned(account)).toHaveLength(0)
    // One second short of the deadline: a new permit, with the allowance's own nonce.
    chain.state.permit2.set(`${me}:${TYD}:${ROUTER}`.toLowerCase(), { amount: 10n * E6, expiration: NOW + 599n, nonce: 4n })
    await p.buy({ market: M.open, outcome: 'yes', amount: 10n * E6 })
    expect(decodeTrade(sentTo(account)[1]!.data)!.permit!.permitSingle.details).toMatchObject({ amount: 10n * E6, nonce: 4 })
  })

  it('the deadline is deadlineSeconds after chain time and never after the end of trading', async () => {
    const { p, chain, account, me } = setup({ config: { deadlineSeconds: 120 } })
    chain.fund(TYD, me, 20n * E6)
    await p.buy({ market: M.open, outcome: 'yes', amount: E6 })
    expect(decodeTrade(sentTo(account)[1]!.data)!.deadline).toBe(NOW + 120n)
    chain.market(M.open).endOfTrading = NOW + 60n
    await p.buy({ market: M.open, outcome: 'yes', amount: E6 })
    const trade = decodeTrade(sentTo(account)[3]!.data)!
    expect(trade.deadline).toBe(NOW + 60n)
    expect(trade.permit!.permitSingle).toMatchObject({ sigDeadline: NOW + 60n, details: { expiration: Number(NOW + 60n) } })
    expect(() => new TrueoPredictionProtocolEvm(account, { deadlineSeconds: 30 })).toThrow(/deadlineSeconds/)
    expect(() => new TrueoPredictionProtocolEvm(account, { defaultSlippageBps: 0 })).toThrow(/defaultSlippageBps/)
    expect(() => new TrueoPredictionProtocolEvm(account, { maxFeeBps: -1 })).toThrow(/maxFeeBps/)
  })

  it('minShares binds the trade to the quote the user confirmed', async () => {
    const { p, chain, account, me } = setup()
    chain.fund(TYD, me, 20n * E6)
    const q = await p.quoteBuy({ market: M.open, outcome: 'yes', amount: 10n * E6 })
    // Between the quote and the buy the price rises by 0.25 %: still above the confirmed minimum.
    chain.pool(poolIdOf((await p.getMarket(M.open)).pools!.yes.key)).price = 401_000n
    const res = await p.buy({ market: M.open, outcome: 'yes', amount: 10n * E6, minShares: q.minShares })
    expect(res.shares).toBeLessThan(q.shares)
    expect(res.minShares).toBe(q.minShares) // the confirmed minimum, not the fresh quote's lower one
    expect(decodeTrade(sentTo(account)[1]!.data)!.minAmountOut).toBe(q.minShares)
    // A rise past the confirmed minimum is refused before anything is sent.
    chain.pool(poolIdOf((await p.getMarket(M.open)).pools!.yes.key)).price = 410_000n
    const before = account.sent.length
    await expect(p.buy({ market: M.open, outcome: 'yes', amount: 10n * E6, minShares: q.minShares })).rejects.toMatchObject({ code: 'PriceMoved' })
    expect(account.sent).toHaveLength(before)
  })

  it('a price that moves after the approval stops at the eth_call proof: the trade is not sent', async () => {
    const { p, chain, account, me } = setup()
    chain.fund(TYD, me, 10n * E6)
    const id = poolIdOf((await p.getMarket(M.open)).pools!.yes.key)
    const send = account.sendTransaction
    account.sendTransaction = async (tx, o) => { const r = await send(tx, o); chain.pool(id).price = 500_000n; return r } // moves once the approval is mined
    await expect(p.buy({ market: M.open, outcome: 'yes', amount: 10n * E6 })).rejects.toThrow(/The buy would revert: The price moved.*V4TooLittleReceived/)
    expect(sentTo(account).map((t) => t.to)).toEqual([TYD]) // the approval only
    expect(chain.balance(TYD, me)).toBe(10n * E6)
  })

  it('a receipt read that fails is asked again: the approval is not left without its trade', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] })
    try {
      const { p, chain, account, me } = setup()
      chain.fund(TYD, me, 10n * E6)
      const read = account.getTransactionReceipt
      let refusals = 2
      account.getTransactionReceipt = async (hash) => { if (refusals-- > 0) throw new Error('HTTP request failed.\nStatus: 403'); return read(hash) }
      const buying = p.buy({ market: M.open, outcome: 'yes', amount: 10n * E6 })
      let settled = false
      void buying.finally(() => { settled = true }).catch(() => {})
      while (!settled) await vi.advanceTimersByTimeAsync(2000)
      const res = await buying
      expect(res.approveHashes).toHaveLength(1)
      expect(sentTo(account).map((t) => t.to)).toEqual([TYD, ROUTER])
      expect(chain.balance(chain.market(M.open).yes, me)).toBe(res.shares)
    } finally {
      vi.useRealTimers()
    }
  })

  it('receipt reads that keep failing end at the timeout with the node\'s reason; a reverted approval ends at once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] })
    try {
      const { p, chain, account, me } = setup({ config: { waitTimeoutMs: 5000 } })
      chain.fund(TYD, me, 10n * E6)
      account.getTransactionReceipt = async () => { throw new Error('HTTP request failed.\nStatus: 403') }
      const buying = p.buy({ market: M.open, outcome: 'yes', amount: 10n * E6 })
      const failed = expect(buying).rejects.toThrow(/was not mined within 5000 ms\. The last receipt read failed: HTTP request failed\.$/)
      let settled = false
      void buying.catch(() => {}).finally(() => { settled = true })
      while (!settled) await vi.advanceTimersByTimeAsync(2000)
      await failed
      expect(sentTo(account).map((t) => t.to)).toEqual([TYD]) // the approval only: the trade was never sent
    } finally {
      vi.useRealTimers()
    }
    const { p, chain, account, me } = setup()
    chain.fund(TYD, me, 10n * E6)
    account.getTransactionReceipt = async (hash) => ({ hash, status: 0 }) as never
    await expect(p.buy({ market: M.open, outcome: 'yes', amount: 10n * E6 })).rejects.toThrow(/reverted\./)
    expect(sentTo(account).map((t) => t.to)).toEqual([TYD])
  })

  it('refuses without the collateral, and for bad arguments', async () => {
    const { p, chain, account, me } = setup()
    chain.fund(TYD, me, 5n * E6)
    const e = await p.buy({ market: M.open, outcome: 'yes', amount: 10n * E6 }).catch((x: unknown) => x)
    expect(e).toBeInstanceOf(InsufficientFundsError)
    expect(e).toMatchObject({ required: 10n * E6, available: 5n * E6 })
    await expect(p.quoteBuy({ market: M.open, outcome: 'yes', amount: 0n })).rejects.toThrow(/'amount' should be greater than zero/)
    await expect(p.quoteBuy({ market: M.open, outcome: 'yes', amount: 1.5 })).rejects.toThrow(/'amount' must be a bigint/)
    await expect(p.quoteBuy({ market: M.open, outcome: 'yes', amount: E6, slippageBps: 5000 })).rejects.toThrow(/'slippageBps'/)
    await expect(p.quoteBuy({ market: 'trueo', outcome: 'yes', amount: E6 })).rejects.toThrow(/market's address/)
    expect(account.sent).toHaveLength(0)
  })

  it('the older hook generation: 0.20 % hook fee and a 0.80 % pool', async () => {
    const { p } = setup()
    const q = await p.quoteBuy({ market: M.oldHook, outcome: 'no', amount: 100n * E6 })
    expect(q.tradeFees.map((f) => [f.kind, f.bps])).toEqual([['protocol', 20], ['liquidity', 80]])
    expect((await p.getMarket(M.oldHook)).pools!.no).toMatchObject({ hook: '1.1.0', hookFeeBps: 20 })
    expect((await p.getMarket(M.oldHook)).pools!.no.key).toMatchObject({ fee: 8000, hooks: HOOK_V1 })
  })
})

describe('sell', () => {
  it('quotes and sells exact shares for collateral through the same router path', async () => {
    const { p, chain, account, me } = setup()
    const no = chain.market(M.open).no
    chain.fund(no, me, 30n * E18)
    const q = await p.quoteSell({ market: M.open, outcome: 'no', shares: 20n * E18 })
    const afterLp = (20n * E18 * 999_999n) / 1_000_000n
    const gross = (afterLp * 600_000n) / E18
    const amount = gross - (gross * 80n) / 10_000n
    expect(q).toMatchObject({ shares: 20n * E18, amount, minAmount: (amount * 9950n) / 10_000n, approvals: 1, permit: 'signature' })
    expect(q.averagePrice).toBeCloseTo(0.6 * 0.999999 * 0.992, 6)
    expect(q.tradeFees.map((f) => [f.kind, f.token])).toEqual([['protocol', TYD], ['liquidity', no]])
    expect(account.sent).toHaveLength(0)

    const res = await p.sell({ market: M.open, outcome: 'no', shares: 20n * E18, minAmount: q.minAmount })
    const sent = sentTo(account)
    expect(sent.map((t) => t.to)).toEqual([no, ROUTER])
    expect(decodeFunctionData({ abi: ERC20_ABI, data: sent[0]!.data })).toMatchObject({ functionName: 'approve', args: [PERMIT2, 20n * E18] })
    expect(decodeTrade(sent[1]!.data)).toMatchObject({ tokenIn: no, tokenOut: TYD, amountIn: 20n * E18, minAmountOut: q.minAmount, zeroForOne: false, settle: { currency: no, maxAmount: 20n * E18 }, take: { currency: TYD, minAmount: q.minAmount } })
    expect(typedSigned(account)[0]!.message.details).toMatchObject({ token: no, amount: String(20n * E18) })
    expect(res.amount).toBe(amount)
    expect(chain.balance(no, me)).toBe(10n * E18)
    expect(chain.balance(TYD, me)).toBe(amount)
    expect(chain.allowance(no, me, PERMIT2)).toBe(0n)
    await expect(p.sell({ market: M.open, outcome: 'yes', shares: E18 })).rejects.toBeInstanceOf(InsufficientFundsError)
  })
})

describe('split, merge, redeem', () => {
  it('split: exact approval of the collateral to the market, then mint; 10^12 shares per collateral unit', async () => {
    const { p, chain, account, me } = setup()
    chain.fund(TYD, me, 50n * E6)
    expect(await p.quoteSplit({ market: M.open, amount: 20n * E6 })).toEqual({ fee: 42_000n, amount: 20n * E6, shares: 20n * E18, approvals: 1 })
    expect(account.sent).toHaveLength(0)
    const res = await p.split({ market: M.open, amount: 20n * E6 })
    const sent = sentTo(account)
    expect(sent.map((t) => t.to)).toEqual([TYD, M.open])
    expect(decodeFunctionData({ abi: ERC20_ABI, data: sent[0]!.data })).toMatchObject({ functionName: 'approve', args: [M.open, 20n * E6] })
    expect(decodeFunctionData({ abi: MARKET_ABI, data: sent[1]!.data })).toMatchObject({ functionName: 'mint', args: [20n * E6] })
    expect(res).toMatchObject({ amount: 20n * E6, shares: 20n * E18, fee: 42_000n })
    expect(res.approveHashes).toHaveLength(1)
    const m = chain.market(M.open)
    expect([chain.balance(TYD, me), chain.balance(m.yes, me), chain.balance(m.no, me), chain.allowance(TYD, me, M.open)]).toEqual([30n * E6, 20n * E18, 20n * E18, 0n])
    // With the allowance in place the quote proves the mint: without the balance it says why.
    chain.setAllowance(TYD, me, M.open, 100n * E6)
    await expect(p.quoteSplit({ market: M.open, amount: 40n * E6 })).rejects.toThrow(/The split would revert: The balance is below the amount/)
    await expect(p.split({ market: M.open, amount: 40n * E6 })).rejects.toBeInstanceOf(InsufficientFundsError)
    // A split stays open after trading ends, until the market is final.
    expect((await p.quoteSplit({ market: M.v1Tyd, amount: E6 })).shares).toBe(E18)
  })

  it('merge: exact approvals of both tokens, then burn; the payout rounds down to a collateral unit', async () => {
    const { p, chain, account, me } = setup()
    const m = chain.market(M.open)
    chain.fund(m.yes, me, 12n * E18); chain.fund(m.no, me, 9n * E18); chain.fund(TYD, M.open, 100n * E6)
    const shares = 7n * E18 + 123_456_789n // dust below 10^12 pays nothing
    expect(await p.quoteMerge({ market: M.open, shares })).toEqual({ fee: 63_000n, shares, amount: 7n * E6, approvals: 2 })
    const res = await p.merge({ market: M.open, shares })
    const sent = sentTo(account)
    expect(sent.map((t) => t.to)).toEqual([m.yes, m.no, M.open])
    expect(decodeFunctionData({ abi: ERC20_ABI, data: sent[0]!.data }).args).toEqual([M.open, shares])
    expect(decodeFunctionData({ abi: ERC20_ABI, data: sent[1]!.data }).args).toEqual([M.open, shares])
    expect(decodeFunctionData({ abi: MARKET_ABI, data: sent[2]!.data })).toMatchObject({ functionName: 'burn', args: [shares] })
    expect(res).toMatchObject({ shares, amount: 7n * E6 })
    expect(res.approveHashes).toHaveLength(2)
    expect([chain.balance(TYD, me), chain.balance(m.yes, me), chain.balance(m.no, me)]).toEqual([7n * E6, 12n * E18 - shares, 9n * E18 - shares])
    await expect(p.merge({ market: M.open, shares: 3n * E18 })).rejects.toBeInstanceOf(InsufficientFundsError) // NO is short
  })

  it('redeem: the winning shares at par, all of them by default', async () => {
    const { p, chain, account, me } = setup()
    const m = chain.market(M.resolved)
    chain.fund(m.yes, me, 40n * E18 + 5n); chain.fund(m.no, me, 3n * E18); chain.fund(TYD, M.resolved, 1000n * E6)
    expect(await p.quoteRedeem({ market: M.resolved })).toEqual({ fee: 42_000n, amount: 40n * E6, burned: [{ outcome: 'yes', shares: 40n * E18 + 5n }], approvals: 1 })
    const res = await p.redeem({ market: M.resolved })
    const sent = sentTo(account)
    expect(sent.map((t) => t.to)).toEqual([m.yes, M.resolved])
    expect(decodeFunctionData({ abi: ERC20_ABI, data: sent[0]!.data }).args).toEqual([M.resolved, 40n * E18 + 5n])
    expect(decodeFunctionData({ abi: MARKET_ABI, data: sent[1]!.data })).toMatchObject({ functionName: 'redeem', args: [40n * E18 + 5n] })
    expect(res).toMatchObject({ amount: 40n * E6, burned: [{ outcome: 'yes', shares: 40n * E18 + 5n }] })
    expect([chain.balance(TYD, me), chain.balance(m.yes, me), chain.balance(m.no, me)]).toEqual([40n * E6, 0n, 3n * E18]) // the losing shares stay
    // A named amount redeems that much; more than the balance is refused.
    chain.fund(m.yes, me, 10n * E18)
    expect((await p.redeem({ market: M.resolved, shares: 4n * E18 })).amount).toBe(4n * E6)
    await expect(p.redeem({ market: M.resolved, shares: 7n * E18 })).rejects.toBeInstanceOf(InsufficientFundsError)
    // A V1 market in USDC redeems the same way (NO won there).
    const v1 = chain.market(M.v1Usdc)
    chain.fund(v1.no, me, 2n * E18); chain.fund(USDC, M.v1Usdc, 100n * E6)
    expect(await p.redeem({ market: M.v1Usdc })).toMatchObject({ amount: 2n * E6, burned: [{ outcome: 'no', shares: 2n * E18 }] })
    expect(chain.balance(USDC, me)).toBe(2n * E6)
  })

  it('redeem on a cancelled market: both tokens approved for their whole balance, half a unit of collateral per token', async () => {
    const { p, chain, account, me } = setup()
    const m = chain.market(M.cancelled)
    chain.fund(m.yes, me, 10n * E18); chain.fund(m.no, me, 4n * E18 + 1_000_000_000_001n); chain.fund(TYD, M.cancelled, 1000n * E6)
    const refund = ((14n * E18 + 1_000_000_000_001n) * 500_000n) / E18
    expect(refund).toBe(7_000_000n)
    expect(await p.quoteRedeem({ market: M.cancelled })).toMatchObject({ amount: refund, approvals: 2, burned: [{ outcome: 'yes', shares: 10n * E18 }, { outcome: 'no', shares: 4n * E18 + 1_000_000_000_001n }] })
    const res = await p.redeem({ market: M.cancelled })
    const sent = sentTo(account)
    expect(sent.map((t) => t.to)).toEqual([m.yes, m.no, M.cancelled])
    expect(decodeFunctionData({ abi: ERC20_ABI, data: sent[0]!.data }).args).toEqual([M.cancelled, 10n * E18])
    expect(decodeFunctionData({ abi: ERC20_ABI, data: sent[1]!.data }).args).toEqual([M.cancelled, 4n * E18 + 1_000_000_000_001n])
    expect(decodeFunctionData({ abi: MARKET_ABI, data: sent[2]!.data }).functionName).toBe('withdrawFromCanceledMarket')
    expect(res.amount).toBe(refund)
    expect([chain.balance(TYD, me), chain.balance(m.yes, me), chain.balance(m.no, me)]).toEqual([refund, 0n, 0n])
    // One side only: one approval.
    chain.fund(m.yes, me, 2n * E18)
    expect(await p.quoteRedeem({ market: M.cancelled })).toMatchObject({ amount: E6, approvals: 1 })
  })

  it('a contract-side failure the checks do not predict is decoded, and stops before the main transaction', async () => {
    const { p, chain, account, me } = setup()
    const m = chain.market(M.resolved)
    chain.fund(m.yes, me, E18); chain.fund(TYD, M.resolved, E6)
    chain.state.revertOn.set('redeem', 'bond settlement failed')
    await expect(p.redeem({ market: M.resolved })).rejects.toThrow(/The redeem would revert: bond settlement failed/)
    expect(sentTo(account).map((t) => t.to)).toEqual([m.yes]) // the approval only
    expect(decodeTrueoRevert('0xdeadbeef').message).toBe('reverted with 0xdeadbeef')
    expect(decodeTrueoRevert('0x').message).toBe('reverted without a reason')
  })
})

describe('positions', () => {
  it('scans the manager\'s markets and returns the ones with shares, with what redeem pays now', async () => {
    const { p, chain, me } = setup()
    const open = chain.market(M.open), resolved = chain.market(M.resolved), cancelled = chain.market(M.cancelled), nested = chain.market(M.nested)
    chain.fund(open.yes, me, 5n * E18)
    chain.fund(resolved.yes, me, 3n * E18); chain.fund(resolved.no, me, 9n * E18)
    chain.fund(cancelled.no, me, 4n * E18)
    chain.fund(nested.yes, me, E18) // out of scope: left out of the scan
    const positions = await p.getPositions()
    expect(positions.map((x) => [x.market.id, x.balances, x.claimable])).toEqual([
      [M.open, [{ outcome: 'yes', shares: 5n * E18 }, { outcome: 'no', shares: 0n }], 0n],
      [M.resolved, [{ outcome: 'yes', shares: 3n * E18 }, { outcome: 'no', shares: 9n * E18 }], 3n * E6],
      [M.cancelled, [{ outcome: 'yes', shares: 0n }, { outcome: 'no', shares: 4n * E18 }], 2n * E6],
    ])
    // The scan is batched: one request for the count, a few through Multicall3, code per held market.
    expect(chain.requests.filter((r) => r === 'eth_call').length).toBeLessThanOrEqual(8)
  })

  it('reads only the named markets, each checked; nothing is claimable before the result is final', async () => {
    const { p, chain, me } = setup()
    const open = chain.market(M.open)
    chain.fund(open.no, me, 2n * E18)
    Object.assign(open, { status: 2, win: 2n }) // a NO result is proposed, not final
    const positions = await p.getPositions({ markets: [M.open, M.resolved] })
    expect(positions).toHaveLength(1)
    expect(positions[0]).toMatchObject({ claimable: 0n, market: { id: M.open, status: 'resolving', winningOutcome: 'no' } })
    await expect(p.getPositions({ markets: [M.nested] })).rejects.toMatchObject({ code: 'UnsupportedCollateral' })
    await expect(p.getPositions({ markets: ['nope'] })).rejects.toThrow(/'markets'/)
  })
})

describe('collateral: USDC and TYD', () => {
  it('reads balances, the rate and the vault', async () => {
    const { p, chain, me } = setup()
    chain.fund(USDC, me, 100n * E6); chain.fund(TYD, me, 20n * E6)
    expect(await p.getCollateral()).toEqual({
      usdc: 100n * E6, tyd: 20n * E6, tydInUsdc: 21n * E6, usdcPerTyd: 1.05, redeemable: 20n * E6, maxDeposit: 100_000_000n * E6 - 1_050_000n * E6,
      vault: { totalAssets: 1_050_000n * E6, totalIdle: 0n, totalDebt: 1_050_000n * E6, isShutdown: false },
    })
  })

  it('deposits USDC for TYD: exact approval to the vault, then deposit to the account', async () => {
    const { p, chain, account, me } = setup()
    chain.fund(USDC, me, 105n * E6)
    expect(await p.quoteDepositCollateral({ amount: 105n * E6 })).toEqual({ fee: 42_000n, amount: 105n * E6, shares: 100n * E6, approvals: 1 })
    const res = await p.depositCollateral({ amount: 105n * E6 })
    const sent = sentTo(account)
    expect(sent.map((t) => t.to)).toEqual([USDC, TYD])
    expect(decodeFunctionData({ abi: ERC20_ABI, data: sent[0]!.data }).args).toEqual([TYD, 105n * E6])
    expect(decodeFunctionData({ abi: TYD_ABI, data: sent[1]!.data })).toMatchObject({ functionName: 'deposit', args: [105n * E6, getAddress(me)] })
    expect(res).toMatchObject({ amount: 105n * E6, shares: 100n * E6 })
    expect([chain.balance(USDC, me), chain.balance(TYD, me), chain.allowance(USDC, me, TYD)]).toEqual([0n, 100n * E6, 0n])
    await expect(p.depositCollateral({ amount: E6 })).rejects.toBeInstanceOf(InsufficientFundsError)
  })

  it('redeems TYD for USDC with max_loss 0; \'max\' takes the whole balance although maxRedeem is one unit short', async () => {
    const { p, chain, account, me } = setup()
    chain.fund(TYD, me, 33_333_333n)
    // VaultV3's maxRedeem rounds down: one base unit short of a balance the vault can pay in full.
    expect((await chain.provider.request({ method: 'eth_call', params: [{ to: TYD, data: '0x4abe4137' + me.slice(2).padStart(64, '0') + '0'.repeat(64) }] } as never))).toBe(`0x${(33_333_332n).toString(16).padStart(64, '0')}`)
    const q = await p.quoteRedeemCollateral({ shares: 'max' })
    expect(q).toEqual({ fee: 21_000n, shares: 33_333_333n, amount: (33_333_333n * 105n) / 100n, complete: true })
    await p.redeemCollateral({ shares: 10n * E6 })
    expect(decodeFunctionData({ abi: TYD_ABI, data: sentTo(account)[0]!.data })).toMatchObject({ functionName: 'redeem', args: [10n * E6, getAddress(me), getAddress(me), 0n] })
    expect(chain.balance(USDC, me)).toBe(10_500_000n)
    // A realised loss fails the proof: max_loss is 0.
    chain.state.vault.loss = true
    await expect(p.redeemCollateral({ shares: E6 })).rejects.toThrow(/The redemption would revert: The redemption would realise a loss above max_loss/)
    expect(account.sent).toHaveLength(1)
  })
})

describe('reads that fail', () => {
  const failing = (chain: FakeTrueo, answer: (tx: { to: string }) => unknown) => ({
    request: async (a: { method: string; params?: unknown }) => {
      if (a.method === 'eth_call') { const out = answer((a.params as [{ to: string }])[0]); if (out !== undefined) { if (out instanceof Error) throw out; return out } }
      return chain.provider.request(a as never)
    },
  })

  it('a node that does not answer a batched read is an error, never "no markets" or "no positions"', async () => {
    const chain = new FakeTrueo()
    const { account, address } = signer(chain)
    chain.fund(chain.market(M.open).yes, address, E18)
    const down = new TrueoPredictionProtocolEvm(account, { provider: failing(chain, (tx) => (tx.to.toLowerCase() === MULTICALL3.toLowerCase() ? new Error('503 Service Unavailable') : undefined)) as never })
    await expect(down.getPositions()).rejects.toThrow(/503|Service Unavailable|HTTP|request/i)
    await expect(down.getMarkets()).rejects.toThrow()
    await expect(down.getMarket(M.open)).rejects.toThrow()
    await expect(down.getPositions({ markets: [M.open] })).rejects.toThrow()
  })

  it('a Multicall3 answer with the wrong number of results is refused', async () => {
    const chain = new FakeTrueo()
    const { account } = signer(chain)
    const empty = encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result: [] })
    const short = new TrueoPredictionProtocolEvm(account, { provider: failing(chain, (tx) => (tx.to.toLowerCase() === MULTICALL3.toLowerCase() ? empty : undefined)) as never })
    await expect(short.getMarket(M.open)).rejects.toThrow(/Multicall3 answered 0 results/)
    await expect(short.getPositions()).rejects.toThrow(/Multicall3 answered 0 results/)
  })
})

describe('accounts', () => {
  it('a read-only account quotes and reads; every write refuses before any network call', async () => {
    const chain = new FakeTrueo()
    const { account, address } = signer(chain)
    chain.fund(TYD, address, 10n * E6)
    const p = new TrueoPredictionProtocolEvm(account.toReadOnlyAccount(), { provider: chain.provider })
    expect((await p.quoteBuy({ market: M.open, outcome: 'yes', amount: E6 })).permit).toBe('signature')
    expect((await p.quoteSplit({ market: M.open, amount: E6 })).shares).toBe(E18)
    const before = chain.requests.length
    for (const write of [
      () => p.buy({ market: M.open, outcome: 'yes', amount: E6 }), () => p.sell({ market: M.open, outcome: 'yes', shares: E18 }), () => p.split({ market: M.open, amount: E6 }),
      () => p.merge({ market: M.open, shares: E18 }), () => p.redeem({ market: M.resolved }), () => p.depositCollateral({ amount: E6 }), () => p.redeemCollateral({ shares: 'max' }),
    ]) await expect(write()).rejects.toBeInstanceOf(ReadOnlyAccountError)
    expect(chain.requests.length).toBe(before)
    expect(account.sent).toHaveLength(0)
  })

  it('needs a provider, and every transaction it builds is for Base', async () => {
    const bare = new TrueoPredictionProtocolEvm(createMockAccount({ chain: 'eip155:8453' }))
    await expect(bare.getMarkets()).rejects.toThrow(/initialized with a provider/)
    expect(bare.chainId).toBe(8453)
    expect(TRUEO_MANAGER).toBe('0x61A98Bef11867c69489B91f340fE545eEfc695d7')
    expect(new TrueoError('x', 'Y').code).toBe('Y')
  })
})
