// The router calldata this module writes, held to two transactions trueo.com's own users sent on
// Base (tests/fixtures/trueo-buy.json, trueo-sell.json: 2026-12-06, the Universal Router 2.0 build
// at 0x6fF5…9b43). Decoding each and encoding the decoded values again must give the same bytes;
// the pinned 2.1.2 router takes the same plan with one more word in the swap struct.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { decodeAbiParameters, decodeFunctionData, encodeAbiParameters, parseAbiParameters, toFunctionSelector, type Hex } from 'viem'
import {
  TRUEO_HOOKS, TRUEO_LEGACY_ROUTER, TRUEO_UNISWAP, TYD, UNIVERSAL_ROUTER_ABI, UR_COMMANDS, UR_EXECUTE_SELECTOR, V4_ACTIONS,
  decodeTrade, encodePermitInput, encodeTrade, encodeV4SwapInput, poolIdOf, sortCurrencies, swapPoolKeyOf, type PoolKey,
} from '../src/index.js'

interface RealTrade { note: string; hash: Hex; block: number; from: Hex; to: Hex; input: Hex; market: Hex; outcome: 'yes' | 'no'; outcomeToken: Hex; poolId: Hex; received: { token: Hex; amount: string } }
const load = (name: string): RealTrade => JSON.parse(readFileSync(fileURLToPath(new URL(`./fixtures/${name}.json`, import.meta.url)), 'utf8')) as RealTrade
const buy = load('trueo-buy'), sell = load('trueo-sell')
const lc = (s: string): string => s.toLowerCase()

describe('the two real trades decode as the plan this module writes', () => {
  it('a buy: PERMIT2_PERMIT + V4_SWAP[SWAP_EXACT_IN_SINGLE, SETTLE_ALL, TAKE_ALL], TYD in, YES out', () => {
    expect(lc(buy.to)).toBe(lc(TRUEO_LEGACY_ROUTER))
    const t = decodeTrade(buy.input)!
    expect(t).not.toBeNull()
    expect(t).toMatchObject({
      commands: '0x0a10', layout: '2.0', zeroForOne: false, amountIn: 4_480_000n, minAmountOut: 4_905_717_596_465_557_098n, hookData: '0x', deadline: 1_796_725_460n,
      poolKey: { currency0: buy.outcomeToken, currency1: TYD, fee: 1, tickSpacing: 60, hooks: TRUEO_HOOKS[0]!.address },
      tokenIn: TYD, tokenOut: buy.outcomeToken, settle: { currency: TYD, maxAmount: 4_480_000n }, take: { currency: buy.outcomeToken, minAmount: 4_905_717_596_465_557_098n },
    })
    // The permit: exactly the input, to the router called, expiring with the trade.
    expect(t.permit!.permitSingle).toEqual({ details: { token: TYD, amount: 4_480_000n, expiration: 1_796_725_460, nonce: 422 }, spender: TRUEO_LEGACY_ROUTER, sigDeadline: 1_796_725_460n })
    expect((t.permit!.signature.length - 2) / 2).toBe(65)
    // The key hashes to the pool the market reports, and the trade paid at least its minimum.
    expect(poolIdOf(t.poolKey)).toBe(buy.poolId)
    expect(BigInt(buy.received.amount)).toBeGreaterThanOrEqual(t.minAmountOut)
    expect(lc(buy.received.token)).toBe(lc(buy.outcomeToken))
  })

  it('a sell: the same plan with the outcome token in and TYD out', () => {
    const t = decodeTrade(sell.input)!
    expect(t).toMatchObject({
      commands: '0x0a10', layout: '2.0', zeroForOne: true, amountIn: 9n * 10n ** 18n, minAmountOut: 883_325n,
      poolKey: { currency0: sell.outcomeToken, currency1: TYD, fee: 1, tickSpacing: 60, hooks: TRUEO_HOOKS[0]!.address },
      tokenIn: sell.outcomeToken, tokenOut: TYD, settle: { currency: sell.outcomeToken, maxAmount: 9n * 10n ** 18n }, take: { currency: TYD, minAmount: 883_325n },
    })
    expect(t.permit!.permitSingle.details).toEqual({ token: sell.outcomeToken, amount: 9n * 10n ** 18n, expiration: 1_796_727_148, nonce: 48 })
    expect(poolIdOf(t.poolKey)).toBe(sell.poolId)
    expect(BigInt(sell.received.amount)).toBeGreaterThanOrEqual(t.minAmountOut)
  })
})

describe('the encoder reproduces them', () => {
  for (const [name, real] of [['buy', buy], ['sell', sell]] as const) {
    it(`${name}: the same inputs in the 2.0 layout give the transaction's calldata, byte for byte`, () => {
      const t = decodeTrade(real.input)!
      const again = encodeTrade({ poolKey: t.poolKey, tokenIn: t.tokenIn, amountIn: t.amountIn, minAmountOut: t.minAmountOut, deadline: t.deadline, permit: t.permit!, layout: '2.0' })
      expect(again).toBe(real.input.toLowerCase())
    })

    it(`${name}: for the pinned router only the swap struct differs, by the minHopPriceX36 word`, () => {
      const t = decodeTrade(real.input)!
      const request = { poolKey: t.poolKey, tokenIn: t.tokenIn, amountIn: t.amountIn, minAmountOut: t.minAmountOut, deadline: t.deadline, permit: t.permit! }
      const ours = encodeTrade(request) // the default layout: 2.1
      expect(ours).not.toBe(real.input.toLowerCase())
      const a = decodeFunctionData({ abi: UNIVERSAL_ROUTER_ABI, data: real.input }).args as [Hex, Hex[], bigint]
      const b = decodeFunctionData({ abi: UNIVERSAL_ROUTER_ABI, data: ours }).args as [Hex, Hex[], bigint]
      expect(b[0]).toBe(a[0]) // commands 0x0a10
      expect(b[2]).toBe(a[2]) // deadline
      expect(b[1][0]).toBe(a[1][0]!.toLowerCase()) // the permit input, signature included
      const [actionsA, paramsA] = decodeAbiParameters(parseAbiParameters('bytes actions, bytes[] params'), a[1][1]!)
      const [actionsB, paramsB] = decodeAbiParameters(parseAbiParameters('bytes actions, bytes[] params'), b[1][1]!)
      expect(actionsB).toBe(actionsA) // 0x060c0f
      expect(paramsB[1]).toBe(paramsA[1]) // SETTLE_ALL
      expect(paramsB[2]).toBe(paramsA[2]) // TAKE_ALL
      // SWAP_EXACT_IN_SINGLE: 352 bytes in 2.0, 384 in 2.1. Words 0–8 (offset, pool key, direction, amounts) are equal;
      // 2.1 then carries minHopPriceX36 = 0 and its hookData offset is one word further.
      const wordsA = paramsA[0]!.slice(2).match(/.{64}/g)!, wordsB = paramsB[0]!.slice(2).match(/.{64}/g)!
      expect([wordsA.length, wordsB.length]).toEqual([11, 12])
      expect(wordsB.slice(0, 9)).toEqual(wordsA.slice(0, 9))
      expect(BigInt(`0x${wordsB[9]}`)).toBe(0n) // minHopPriceX36
      expect([BigInt(`0x${wordsA[9]}`), BigInt(`0x${wordsB[10]}`)]).toEqual([0x120n, 0x140n]) // hookData offsets
      expect([BigInt(`0x${wordsA[10]}`), BigInt(`0x${wordsB[11]}`)]).toEqual([0n, 0n]) // empty hookData
      // And it reads back as the same trade.
      expect(decodeTrade(ours)).toMatchObject({ ...decodeTrade(real.input)!, layout: '2.1' })
    })
  }

  it('without a permit the plan is the swap alone', () => {
    const t = decodeTrade(buy.input)!
    const data = encodeTrade({ poolKey: t.poolKey, tokenIn: t.tokenIn, amountIn: t.amountIn, minAmountOut: t.minAmountOut, deadline: t.deadline })
    const args = decodeFunctionData({ abi: UNIVERSAL_ROUTER_ABI, data }).args as [Hex, Hex[], bigint]
    expect(args[0]).toBe('0x10')
    expect(args[1]).toHaveLength(1)
    expect(decodeTrade(data)).toMatchObject({ commands: '0x10', layout: '2.1', amountIn: t.amountIn })
    expect(decodeTrade(data)!.permit).toBeUndefined()
  })
})

describe('what the encoder refuses to write, and the decoder to read', () => {
  const key: PoolKey = decodeTrade(buy.input)!.poolKey
  const base = { poolKey: key, tokenIn: TYD, amountIn: 1_000_000n, minAmountOut: 1n, deadline: 1_800_000_000n }

  it('a token the pool does not hold, unordered currencies, zero or oversized amounts, no deadline', () => {
    expect(() => encodeTrade({ ...base, tokenIn: TRUEO_UNISWAP.permit2 })).toThrow(/does not hold/)
    expect(() => encodeTrade({ ...base, poolKey: { ...key, currency0: key.currency1, currency1: key.currency0 } })).toThrow(/not in order/)
    expect(() => encodeTrade({ ...base, amountIn: 0n })).toThrow(/amountIn/)
    expect(() => encodeTrade({ ...base, amountIn: 1n << 128n })).toThrow(/amountIn/)
    expect(() => encodeTrade({ ...base, minAmountOut: 0n })).toThrow(/minAmountOut/)
    expect(() => encodeTrade({ ...base, deadline: 0n })).toThrow(/deadline/)
    expect(() => sortCurrencies(TYD, TYD)).toThrow(/two different/)
  })

  it('other selectors, other commands or actions, an allow-revert flag, a non-zero hop price', () => {
    const good = encodeTrade(base)
    expect(decodeTrade(good)).not.toBeNull()
    expect(decodeTrade(`0x24856bc3${good.slice(10)}`)).toBeNull() // execute(bytes,bytes[]) without a deadline
    expect(decodeTrade('0x')).toBeNull()
    const [commands, inputs, deadline] = decodeFunctionData({ abi: UNIVERSAL_ROUTER_ABI, data: good }).args as [Hex, Hex[], bigint]
    const withCommands = (c: Hex, i: readonly Hex[] = inputs): Hex => encodeFn(c, i, deadline)
    expect(commands).toBe('0x10')
    expect(decodeTrade(withCommands('0x90'))).toBeNull() // V4_SWAP with the allow-revert bit
    expect(decodeTrade(withCommands('0x00'))).toBeNull() // V3_SWAP_EXACT_IN
    expect(decodeTrade(withCommands('0x1010', [inputs[0]!, inputs[0]!]))).toBeNull() // two swaps
    const [, params] = decodeAbiParameters(parseAbiParameters('bytes actions, bytes[] params'), inputs[0]!)
    const reAct = (actions: Hex, p: readonly Hex[] = params): Hex => withCommands('0x10', [encodeSwapInput(actions, p)])
    expect(decodeTrade(reAct('0x060c0f'))).not.toBeNull()
    expect(decodeTrade(reAct('0x060b0e'))).toBeNull() // SETTLE / TAKE: another plan
    expect(decodeTrade(reAct('0x080c0f'))).toBeNull() // exact output
    // minHopPriceX36 set: not a trade this module writes.
    const words = params[0]!.slice(2).match(/.{64}/g)!
    words[9] = '1'.padStart(64, '0')
    expect(decodeTrade(reAct('0x060c0f', [`0x${words.join('')}`, params[1]!, params[2]!]))).toBeNull()
  })

  it('swapPoolKeyOf reads the pool of any single-pool swap in either layout, and nothing else', () => {
    expect(swapPoolKeyOf(buy.input)).toEqual({ poolKey: decodeTrade(buy.input)!.poolKey, zeroForOne: false })
    expect(swapPoolKeyOf(sell.input)).toEqual({ poolKey: decodeTrade(sell.input)!.poolKey, zeroForOne: true })
    expect(swapPoolKeyOf(encodeTrade(base))).toEqual({ poolKey: key, zeroForOne: false })
    expect(swapPoolKeyOf('0x3593564c')).toBeNull()
    expect(swapPoolKeyOf(`0xa9059cbb${'00'.repeat(64)}`)).toBeNull()
  })

  it('the byte values are Uniswap\'s', () => {
    expect(UR_EXECUTE_SELECTOR).toBe(toFunctionSelector('execute(bytes,bytes[],uint256)'))
    expect([UR_COMMANDS.PERMIT2_PERMIT, UR_COMMANDS.V4_SWAP]).toEqual([0x0a, 0x10])
    expect([V4_ACTIONS.SWAP_EXACT_IN_SINGLE, V4_ACTIONS.SWAP_EXACT_OUT_SINGLE, V4_ACTIONS.SETTLE_ALL, V4_ACTIONS.TAKE_ALL]).toEqual([0x06, 0x08, 0x0c, 0x0f])
    expect(encodeV4SwapInput(base).length).toBeGreaterThan(0)
    expect(encodePermitInput({ details: { token: TYD, amount: 1n, expiration: 1, nonce: 0 }, spender: TRUEO_UNISWAP.universalRouter, sigDeadline: 1n }, '0x00').startsWith('0x')).toBe(true)
  })
})

/** `execute(commands, inputs, deadline)` calldata from arbitrary commands and inputs. */
function encodeFn(commands: Hex, inputs: readonly Hex[], deadline: bigint): Hex {
  return `${UR_EXECUTE_SELECTOR}${encodeAbiParameters(parseAbiParameters('bytes commands, bytes[] inputs, uint256 deadline'), [commands, inputs, deadline]).slice(2)}`
}
/** A `V4_SWAP` input from arbitrary actions and params. */
function encodeSwapInput(actions: Hex, params: readonly Hex[]): Hex {
  return encodeAbiParameters(parseAbiParameters('bytes actions, bytes[] params'), [actions, params])
}
