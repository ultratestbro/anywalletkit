// describeActivity beyond the recorded fixtures (tests/conformance.test.ts runs those): each
// structural rule on its own, what a verified market adds, and what the module must leave alone.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { encodeFunctionData, getAddress, type Hex } from 'viem'
import type { ChainTx } from '@anywalletkit/core'
import { createMockAccount, parseActivityFixture, type ActivityFixtureJson } from '@anywalletkit/conformance'
import {
  MARKET_ABI, MARKET_SELECTORS, MODULE_NAME, TRUEO_HOOKS, TRUEO_LEGACY_ROUTER, TRUEO_UNISWAP, TYD, TYD_ACTIONS, TrueoPredictionProtocolEvm, USDC,
  describeTrueoActivity, encodeTrade, type PoolKey,
} from '../src/index.js'
import { E18, E6, FakeTrueo, M, OTHER } from './fake-trueo.js'

const fixture = (name: string) => parseActivityFixture(JSON.parse(readFileSync(fileURLToPath(new URL(`../fixtures/activity/${name}.json`, import.meta.url)), 'utf8')) as ActivityFixtureJson)
const ME = getAddress('0x00000000000000000000000000000000000000B0')
const own = new Set([ME, ME.toLowerCase()])
const ZERO = '0x0000000000000000000000000000000000000000'
const MARKET = getAddress('0x3000000000000000000000000000000000000001')
const YES = getAddress('0x1100000000000000000000000000000000000011'), NO = getAddress('0xD100000000000000000000000000000000000011')
const tx = (to: string, data: Hex, transfers: ChainTx['transfers'] = [], chain = 'eip155:8453'): ChainTx => ({
  chain, hash: `0x${'ab'.repeat(32)}`, time: 1_800_000_000, status: 'confirmed', address: ME, from: ME, to, nativeValue: 0n, transfers, call: { to, selector: data.slice(0, 10), data },
})
const t = (token: string, from: string, to: string, amount: bigint): ChainTx['transfers'][number] => ({ token, from, to, amount, standard: 'erc20' })
const market = (fn: 'mint' | 'burn' | 'redeem' | 'withdrawFromCanceledMarket', arg?: bigint): Hex => encodeFunctionData({ abi: MARKET_ABI, functionName: fn, args: (arg === undefined ? [] : [arg]) as never })

describe('recorded transactions', () => {
  it('names the collateral, the direction of a trade and the package', () => {
    const buy = fixture('base-buy-yes')
    expect(describeTrueoActivity(buy.tx, { own: buy.own })).toMatchObject({ kind: 'swap', title: 'Bought Yes shares', subtitle: 'Trueo · Base', protocol: MODULE_NAME, counterparty: TRUEO_LEGACY_ROUTER.toLowerCase() })
    const sell = fixture('base-sell-no')
    expect(describeTrueoActivity(sell.tx, { own: sell.own })?.title).toBe('Sold No shares')
    const redeem = fixture('base-redeem')
    expect(describeTrueoActivity(redeem.tx, { own: redeem.own })).toMatchObject({ kind: 'claim', title: 'Redeemed winning shares for TYD' })
    const viaOther = fixture('base-tyd-deposit-via-other')
    expect(describeTrueoActivity(viaOther.tx, { own: viaOther.own })).toMatchObject({ kind: 'supply', title: 'Deposited USDC for TYD' })
  })

  it('a trade seen from another address, or on another chain, is not this wallet\'s Trueo activity', () => {
    const buy = fixture('base-buy-yes')
    expect(describeTrueoActivity({ ...buy.tx, chain: 'eip155:1' }, { own: buy.own })).toBeNull()
    // Without the wallet's transfers the trade is still a Trueo trade (the calldata says so), with no assets.
    expect(describeTrueoActivity(buy.tx, { own })).toMatchObject({ kind: 'swap', assetsIn: [], assetsOut: [] })
    const split = fixture('base-split')
    expect(describeTrueoActivity(split.tx, { own })).toBeNull() // the structural rule needs the wallet's own movements
  })
})

describe('trades', () => {
  const key: PoolKey = { currency0: YES, currency1: TYD, fee: 1, tickSpacing: 60, hooks: TRUEO_HOOKS[0]!.address }
  const trade = (k: PoolKey, tokenIn: string, layout: '2.1' | '2.0' = '2.1') => encodeTrade({ poolKey: k, tokenIn: tokenIn as never, amountIn: 5n * E6, minAmountOut: 1n, deadline: 1_800_000_600n, layout })

  it('both pinned routers and both layouts, by the pool key\'s hook', () => {
    expect(describeTrueoActivity(tx(TRUEO_UNISWAP.universalRouter, trade(key, TYD)), { own })).toMatchObject({ kind: 'swap', title: 'Bought shares' })
    expect(describeTrueoActivity(tx(TRUEO_LEGACY_ROUTER, trade(key, TYD, '2.0')), { own })?.title).toBe('Bought shares')
    expect(describeTrueoActivity(tx(TRUEO_UNISWAP.universalRouter, trade(key, YES)), { own })?.title).toBe('Sold shares')
    expect(describeTrueoActivity(tx(TRUEO_UNISWAP.universalRouter, trade({ ...key, hooks: TRUEO_HOOKS[1]!.address }, TYD)), { own })?.title).toBe('Bought shares')
    // The symbol comes from the history source when it has one.
    const withSymbol = tx(TRUEO_UNISWAP.universalRouter, trade(key, TYD), [{ ...t(YES, OTHER, ME, E18), symbol: 'YES' }, t(TYD, ME, OTHER, 5n * E6)])
    expect(describeTrueoActivity(withSymbol, { own })).toMatchObject({ title: 'Bought YES shares', assetsIn: [{ token: YES, amount: E18, symbol: 'YES' }], assetsOut: [{ token: TYD, amount: 5n * E6, symbol: 'TYD', decimals: 6 }] })
    // A market paid in another market's token: neither currency is a known collateral.
    expect(describeTrueoActivity(tx(TRUEO_UNISWAP.universalRouter, trade({ ...key, currency1: NO }, YES)), { own })?.title).toBe('Traded outcome shares')
  })

  it('not a trade: another hook, no hook, another router, another selector', () => {
    expect(describeTrueoActivity(tx(TRUEO_UNISWAP.universalRouter, trade({ ...key, hooks: OTHER }, TYD)), { own })).toBeNull()
    expect(describeTrueoActivity(tx(TRUEO_UNISWAP.universalRouter, trade({ ...key, hooks: ZERO }, TYD)), { own })).toBeNull()
    expect(describeTrueoActivity(tx(OTHER, trade(key, TYD)), { own })).toBeNull()
    expect(describeTrueoActivity(tx(TRUEO_UNISWAP.universalRouter, `0x24856bc3${trade(key, TYD).slice(10)}`), { own })).toBeNull()
    expect(describeTrueoActivity(tx(TRUEO_UNISWAP.universalRouter, '0x3593564c'), { own })).toBeNull()
  })
})

describe('market calls', () => {
  const mint = (amount: bigint, yes = amount * 10n ** 12n, no = yes) => tx(MARKET, market('mint', amount), [t(TYD, ME, MARKET, amount), t(YES, ZERO, ME, yes), t(NO, ZERO, ME, no)])

  it('mint: collateral in, two tokens minted at 10^12 per unit', () => {
    expect(describeTrueoActivity(mint(7n * E6), { own })).toMatchObject({ kind: 'swap', title: 'Split TYD into YES and NO shares', counterparty: MARKET })
    expect(describeTrueoActivity(tx(MARKET, market('mint', 7n * E6), [t(USDC, ME, MARKET, 7n * E6), t(YES, ZERO, ME, 7n * E18), t(NO, ZERO, ME, 7n * E18)]), { own })?.title).toBe('Split USDC into YES and NO shares')
    // Each of these breaks one part of the rule.
    expect(describeTrueoActivity(mint(7n * E6, 7n * E18, 6n * E18), { own })).toBeNull() // unequal amounts
    expect(describeTrueoActivity(mint(7n * E6, 7n * E18 + 1n), { own })).toBeNull() // not 10^12 per unit
    expect(describeTrueoActivity(tx(MARKET, market('mint', 7n * E6), [t(TYD, ME, MARKET, 7n * E6), t(YES, ZERO, ME, 7n * E18)]), { own })).toBeNull() // one token
    expect(describeTrueoActivity(tx(MARKET, market('mint', 7n * E6), [t(OTHER, ME, MARKET, 7n * E6), t(YES, ZERO, ME, 7n * E18), t(NO, ZERO, ME, 7n * E18)]), { own })).toBeNull() // not a collateral
    expect(describeTrueoActivity(tx(MARKET, market('mint', 7n * E6), [t(TYD, ME, OTHER, 7n * E6), t(YES, ZERO, ME, 7n * E18), t(NO, ZERO, ME, 7n * E18)]), { own })).toBeNull() // paid to another address
    expect(describeTrueoActivity(tx(MARKET, market('mint', 7n * E6), [t(TYD, ME, MARKET, 7n * E6), t(MARKET, ZERO, ME, 7n * E18), t(NO, ZERO, ME, 7n * E18)]), { own })).toBeNull() // the called contract mints itself
    expect(describeTrueoActivity(tx(MARKET, `${market('mint', 7n * E6)}00`, mint(7n * E6).transfers), { own })).toBeNull() // longer calldata: another function
  })

  it('burn, redeem and the cancelled refund, each by its own amounts', () => {
    const burn = (shares: bigint, paid = shares / 10n ** 12n) => tx(MARKET, market('burn', shares), [t(YES, ME, ZERO, shares), t(NO, ME, ZERO, shares), t(TYD, MARKET, ME, paid)])
    expect(describeTrueoActivity(burn(3n * E18 + 5n), { own })).toMatchObject({ kind: 'swap', title: 'Merged YES and NO shares into TYD' })
    expect(describeTrueoActivity(burn(3n * E18, 3n * E6 + 1n), { own })).toBeNull()
    const redeem = (shares: bigint, paid = shares / 10n ** 12n, token = YES) => tx(MARKET, market('redeem', shares), [t(token, ME, ZERO, shares), t(TYD, MARKET, ME, paid)])
    expect(describeTrueoActivity(redeem(2n * E18), { own })).toMatchObject({ kind: 'claim', title: 'Redeemed winning shares for TYD' })
    expect(describeTrueoActivity(redeem(2n * E18, 2n * E6 - 1n), { own })).toBeNull()
    expect(describeTrueoActivity(redeem(2n * E18, 2n * E6, MARKET), { own })).toBeNull() // a token that redeems itself (Compound-style)
    expect(describeTrueoActivity(tx(MARKET, market('redeem', 2n * E18), [t(YES, ME, MARKET, 2n * E18), t(TYD, MARKET, ME, 2n * E6)]), { own })).toBeNull() // moved, not burned
    const refund = (yes: bigint, no: bigint, paid = ((yes + no) * 500_000n) / E18) => tx(MARKET, market('withdrawFromCanceledMarket'), [...(yes ? [t(YES, ME, ZERO, yes)] : []), ...(no ? [t(NO, ME, ZERO, no)] : []), t(USDC, MARKET, ME, paid)])
    expect(describeTrueoActivity(refund(10n * E18, 4n * E18), { own })).toMatchObject({ kind: 'claim', title: 'Withdrew USDC from a cancelled market' })
    expect(describeTrueoActivity(refund(0n, 4n * E18), { own })?.assetsIn).toEqual([{ token: USDC, amount: 2n * E6, symbol: 'USDC', decimals: 6 }])
    expect(describeTrueoActivity(refund(10n * E18, 4n * E18, 14n * E6), { own })).toBeNull() // paid at par: not the refund rule
    expect(Object.values(MARKET_SELECTORS)).toEqual(['0xa0712d68', '0x42966c68', '0xdb006a75', '0x3415a4cf'])
  })

  it('a market the instance has verified is labelled by address even when the receipt shows nothing (a failed call)', async () => {
    const chain = new FakeTrueo()
    const p = new TrueoPredictionProtocolEvm(createMockAccount({ chain: 'eip155:8453', address: ME }), { provider: chain.provider })
    const failed = { ...tx(M.open, market('mint', E6)), status: 'failed' as const }
    expect(p.describeActivity(failed, { own })).toBeNull()
    await p.getMarket(M.open)
    expect(p.describeActivity(failed, { own })).toMatchObject({ kind: 'swap', title: 'Split collateral into YES and NO shares', status: 'failed' })
    expect(p.describeActivity({ ...tx(M.open, market('redeem', E18)), status: 'failed' }, { own })?.title).toBe('Redeemed winning shares')
    expect(p.describeActivity(tx(M.open, '0xa9059cbb'), { own })).toBeNull() // not a market entry point
    expect(p.describeActivity(tx(M.resolved, market('mint', E6)), { own })).toBeNull() // a market it has not read
  })
})

describe('the TYD vault and the approvals', () => {
  it('every VaultV3 entry point on TYD, and nothing else on it', () => {
    expect(Object.keys(TYD_ACTIONS)).toHaveLength(8)
    for (const [selector, action] of Object.entries(TYD_ACTIONS)) {
      expect(describeTrueoActivity(tx(TYD, `${selector}${'00'.repeat(64)}` as Hex), { own })).toMatchObject({ kind: action === 'deposit' ? 'supply' : 'withdraw', counterparty: TYD })
    }
    expect(describeTrueoActivity(tx(TYD, `0xa9059cbb${'00'.repeat(64)}`), { own })).toBeNull()
    expect(describeTrueoActivity(tx(USDC, `0x6e553f65${'00'.repeat(64)}`), { own })).toBeNull()
  })

  it('TYD minted to or burned from the wallet against USDC through another contract', () => {
    const viaOther = (transfers: ChainTx['transfers']) => tx(OTHER, '0xac9650d8', transfers)
    expect(describeTrueoActivity(viaOther([t(USDC, ME, OTHER, 105n * E6), t(TYD, ZERO, ME, 100n * E6)]), { own })?.title).toBe('Deposited USDC for TYD')
    expect(describeTrueoActivity(viaOther([t(TYD, ME, ZERO, 100n * E6), t(USDC, OTHER, ME, 105n * E6)]), { own })?.title).toBe('Redeemed TYD for USDC')
    expect(describeTrueoActivity(viaOther([t(TYD, ZERO, ME, 100n * E6)]), { own })).toBeNull() // no USDC paid: not a deposit by this wallet
    expect(describeTrueoActivity(viaOther([t(USDC, ME, OTHER, 105n * E6), t(TYD, OTHER, ME, 100n * E6)]), { own })).toBeNull() // bought, not minted
    expect(describeTrueoActivity(viaOther([t(USDC, ME, OTHER, 105n * E6), t(TYD, ZERO, OTHER, 100n * E6)]), { own })).toBeNull() // minted to someone else
  })

  it('approvals: TYD to Permit2 and USDC to the vault; any other spender is left to other modules', () => {
    const approve = (token: string, spender: string, amount: bigint) => tx(token, `0x095ea7b3${spender.slice(2).toLowerCase().padStart(64, '0')}${amount.toString(16).padStart(64, '0')}`)
    expect(describeTrueoActivity(approve(TYD, TRUEO_UNISWAP.permit2, 5n), { own })).toMatchObject({ kind: 'approve', title: 'Approved TYD for Trueo trading', counterparty: TRUEO_UNISWAP.permit2 })
    expect(describeTrueoActivity(approve(TYD, TRUEO_UNISWAP.permit2, 0n), { own })).toMatchObject({ kind: 'revoke', title: 'Revoked TYD for Trueo trading' })
    expect(describeTrueoActivity(approve(USDC, TYD, 5n), { own })?.title).toBe('Approved USDC for TYD')
    expect(describeTrueoActivity(approve(USDC, TRUEO_UNISWAP.permit2, 5n), { own })).toBeNull()
    expect(describeTrueoActivity(approve(TYD, OTHER, 5n), { own })).toBeNull()
    expect(describeTrueoActivity(approve(YES, TRUEO_UNISWAP.permit2, 5n), { own })).toBeNull()
    expect(describeTrueoActivity(tx(TYD, '0x095ea7b3'), { own })).toBeNull()
  })

  it('a plain transfer and a transaction without a call are nobody\'s', () => {
    const plain: ChainTx = { chain: 'eip155:8453', hash: `0x${'cd'.repeat(32)}`, time: 1, status: 'confirmed', address: ME, from: ME, to: OTHER, nativeValue: 1n, transfers: [{ token: null, from: ME, to: OTHER, amount: 1n }] }
    expect(describeTrueoActivity(plain, { own })).toBeNull()
    expect(describeTrueoActivity({ ...plain, transfers: [t(TYD, ME, OTHER, E6)] }, { own })).toBeNull()
  })
})
