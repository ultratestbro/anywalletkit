// The small part of Uniswap v4 a Trueo trade needs, written here so the module does not depend on
// the swap packages at runtime: one pool, exact input, the Universal Router's
// `PERMIT2_PERMIT` + `V4_SWAP[SWAP_EXACT_IN_SINGLE, SETTLE_ALL, TAKE_ALL]`. This is the call
// trueo.com's own front end sends (decoded from mainnet transactions, see tests/encode.test.ts).
//
// Sources: Universal Router `Commands.sol` and v4-periphery `Actions.sol`, `IV4Router.sol`,
// `V4Router.sol` at the UniversalRouter#v2.1.2 pin; Permit2 `IAllowanceTransfer.sol`.
import { concatHex, decodeAbiParameters, decodeFunctionData, encodeAbiParameters, encodeFunctionData, getAddress, keccak256, parseAbiParameters, type Address, type Hex } from 'viem'
import { UNIVERSAL_ROUTER_ABI } from './abi.js'

/** A Uniswap v4 pool key: `currency0 < currency1` by numeric address, `fee` in pips (1e-6). */
export interface PoolKey {
  /** The lower of the pool's two token addresses. */
  currency0: Address
  /** The higher of the two. */
  currency1: Address
  /** The pool's LP fee in pips (1 = 0.0001 %). */
  fee: number
  /** Tick spacing of the pool. */
  tickSpacing: number
  /** The pool's hook contract. */
  hooks: Address
}

/** Universal Router command bytes this module writes. */
export const UR_COMMANDS = Object.freeze({ PERMIT2_PERMIT: 0x0a, V4_SWAP: 0x10 } as const)
/** V4Router action bytes this module writes, plus the exact-output swap `describeActivity` also reads. */
export const V4_ACTIONS = Object.freeze({ SWAP_EXACT_IN_SINGLE: 0x06, SWAP_EXACT_OUT_SINGLE: 0x08, SETTLE_ALL: 0x0c, TAKE_ALL: 0x0f } as const)
/** `execute(bytes commands, bytes[] inputs, uint256 deadline)`. */
export const UR_EXECUTE_SELECTOR = '0x3593564c'
/** The largest static LP fee (100 %); a key above it is the dynamic-fee flag, which Trueo's pools do not use. */
export const V4_MAX_LP_FEE = 1_000_000

/**
 * Which `ExactInputSingleParams` struct a router build reads. Universal Router 2.1.x added
 * `uint256 minHopPriceX36` before `hookData`; the two layouts are not compatible: each router
 * reverts on the other's (checked on Base, 2026-12-08). The pinned router is 2.1.2; `2.0` exists
 * for decoding the router trueo.com calls.
 */
export type RouterLayout = '2.1' | '2.0'

const POOL_KEY_ABI = parseAbiParameters('address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks')
const EXACT_IN_SINGLE_21 = parseAbiParameters('((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) poolKey, bool zeroForOne, uint128 amountIn, uint128 amountOutMinimum, uint256 minHopPriceX36, bytes hookData)')
const EXACT_IN_SINGLE_20 = parseAbiParameters('((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) poolKey, bool zeroForOne, uint128 amountIn, uint128 amountOutMinimum, bytes hookData)')
const CURRENCY_AMOUNT = parseAbiParameters('address currency, uint256 amount')
const V4_SWAP_INPUT = parseAbiParameters('bytes actions, bytes[] params')
const PERMIT_INPUT = parseAbiParameters('((address token, uint160 amount, uint48 expiration, uint48 nonce) details, address spender, uint256 sigDeadline) permitSingle, bytes signature')

const UINT128_MAX = (1n << 128n) - 1n
const byteHex = (b: number): Hex => `0x${b.toString(16).padStart(2, '0')}`

/** The two currencies in pool-key order. Throws on equal addresses. */
export function sortCurrencies(a: string, b: string): [Address, Address] {
  const x = getAddress(a), y = getAddress(b)
  if (x === y) throw new Error('a pool needs two different currencies')
  return BigInt(x) < BigInt(y) ? [x, y] : [y, x]
}

/** `PoolId = keccak256(abi.encode(key))`, lower-case. */
export function poolIdOf(key: PoolKey): Hex {
  return keccak256(encodeAbiParameters(POOL_KEY_ABI, [getAddress(key.currency0), getAddress(key.currency1), key.fee, key.tickSpacing, getAddress(key.hooks)])).toLowerCase() as Hex
}

/** A Permit2 `PermitSingle`: lets `spender` pull `amount` of `token` until `expiration`. */
export interface PermitSingle {
  /** The token, the amount (uint160), when the allowance expires (unix seconds) and Permit2's nonce for (owner, token, spender). */
  details: { token: Address; amount: bigint; expiration: number; nonce: number }
  /** Who may pull the token. */
  spender: Address
  /** Unix seconds after which the signature itself is refused. */
  sigDeadline: bigint
}

/** One exact-input trade through one pool. */
export interface TradeRequest {
  /** The pool traded in. */
  poolKey: PoolKey
  /** The currency paid; must be one of the key's two. */
  tokenIn: Address
  /** Exactly this much is paid, base units. */
  amountIn: bigint
  /** The trade reverts below this much of the other currency. */
  minAmountOut: bigint
  /** Unix seconds; the router reverts after it. */
  deadline: bigint
  /** The signed Permit2 allowance for the router, when the trade carries one. */
  permit?: { permitSingle: PermitSingle; signature: Hex }
  /** The router build's struct layout (default: the pinned router's, `2.1`). */
  layout?: RouterLayout
}

/**
 * The `V4_SWAP` input: `SWAP_EXACT_IN_SINGLE` (empty `hookData`, no per-hop price limit), then
 * `SETTLE_ALL(tokenIn, amountIn)` (the payer is the caller, through Permit2; more than `amountIn`
 * owed reverts) and `TAKE_ALL(tokenOut, minAmountOut)` (everything bought goes to the caller; less
 * than the minimum reverts).
 */
export function encodeV4SwapInput(req: Pick<TradeRequest, 'poolKey' | 'tokenIn' | 'amountIn' | 'minAmountOut' | 'layout'>): Hex {
  const key: PoolKey = { currency0: getAddress(req.poolKey.currency0), currency1: getAddress(req.poolKey.currency1), fee: req.poolKey.fee, tickSpacing: req.poolKey.tickSpacing, hooks: getAddress(req.poolKey.hooks) }
  const tokenIn = getAddress(req.tokenIn)
  if (tokenIn !== key.currency0 && tokenIn !== key.currency1) throw new Error('the pool does not hold the token paid in')
  if (!(BigInt(key.currency0) < BigInt(key.currency1))) throw new Error('the pool key currencies are not in order')
  if (req.amountIn <= 0n || req.amountIn > UINT128_MAX) throw new Error('amountIn must be in (0, 2^128)')
  if (req.minAmountOut <= 0n || req.minAmountOut > UINT128_MAX) throw new Error('minAmountOut must be in (0, 2^128)')
  const zeroForOne = tokenIn === key.currency0
  const tokenOut = zeroForOne ? key.currency1 : key.currency0
  const swap = (req.layout ?? '2.1') === '2.1'
    ? encodeAbiParameters(EXACT_IN_SINGLE_21, [{ poolKey: key, zeroForOne, amountIn: req.amountIn, amountOutMinimum: req.minAmountOut, minHopPriceX36: 0n, hookData: '0x' }])
    : encodeAbiParameters(EXACT_IN_SINGLE_20, [{ poolKey: key, zeroForOne, amountIn: req.amountIn, amountOutMinimum: req.minAmountOut, hookData: '0x' }])
  const settle = encodeAbiParameters(CURRENCY_AMOUNT, [tokenIn, req.amountIn])
  const take = encodeAbiParameters(CURRENCY_AMOUNT, [tokenOut, req.minAmountOut])
  const actions = concatHex([byteHex(V4_ACTIONS.SWAP_EXACT_IN_SINGLE), byteHex(V4_ACTIONS.SETTLE_ALL), byteHex(V4_ACTIONS.TAKE_ALL)])
  return encodeAbiParameters(V4_SWAP_INPUT, [actions, [swap, settle, take]])
}

/** The `PERMIT2_PERMIT` input: `abi.encode(PermitSingle, bytes signature)`. */
export function encodePermitInput(permitSingle: PermitSingle, signature: Hex): Hex {
  return encodeAbiParameters(PERMIT_INPUT, [{ details: { ...permitSingle.details, token: getAddress(permitSingle.details.token) }, spender: getAddress(permitSingle.spender), sigDeadline: permitSingle.sigDeadline }, signature])
}

/**
 * Calldata of `UniversalRouter.execute` for one trade: commands `0x0a10` (`PERMIT2_PERMIT`,
 * `V4_SWAP`) with a signed permit, `0x10` without one (the router already holds a Permit2
 * allowance). No command carries the allow-revert flag.
 */
export function encodeTrade(req: TradeRequest): Hex {
  if (req.deadline <= 0n) throw new Error('the deadline must be a unix time')
  const swap = encodeV4SwapInput(req)
  const commands = req.permit ? concatHex([byteHex(UR_COMMANDS.PERMIT2_PERMIT), byteHex(UR_COMMANDS.V4_SWAP)]) : byteHex(UR_COMMANDS.V4_SWAP)
  const inputs = req.permit ? [encodePermitInput(req.permit.permitSingle, req.permit.signature), swap] : [swap]
  return encodeFunctionData({ abi: UNIVERSAL_ROUTER_ABI, functionName: 'execute', args: [commands, inputs, req.deadline] })
}

/** A trade read back from router calldata. */
export interface DecodedTrade {
  /** The router's command bytes: `0x0a10` with a permit, `0x10` without. */
  commands: Hex
  /** Unix seconds after which the router reverts. */
  deadline: bigint
  /** The Permit2 permit the call carries, when it carries one. */
  permit?: { permitSingle: PermitSingle; signature: Hex }
  /** Which router build's struct the swap is written in. */
  layout: RouterLayout
  /** The pool traded in. */
  poolKey: PoolKey
  /** True when `currency0` is paid in. */
  zeroForOne: boolean
  /** The currency paid in. */
  tokenIn: Address
  /** The currency received. */
  tokenOut: Address
  /** Exactly this much is paid, base units. */
  amountIn: bigint
  /** The swap reverts below this much out. */
  minAmountOut: bigint
  /** Bytes handed to the hook (empty in every trade this module writes). */
  hookData: Hex
  /** `SETTLE_ALL`'s currency and maximum, `TAKE_ALL`'s currency and minimum. */
  settle: { currency: Address; maxAmount: bigint }
  take: { currency: Address; minAmount: bigint }
}

const same = (a: Hex, b: Hex): boolean => a.toLowerCase() === b.toLowerCase()

/**
 * Reads `execute` calldata of the exact shape {@link encodeTrade} writes, in either router layout:
 * commands `0x0a10` or `0x10`, actions `0x060c0f`, every input canonical (re-encoding the decoded
 * values gives the same bytes). Returns null for anything else.
 */
export function decodeTrade(data: string): DecodedTrade | null {
  try {
    if (typeof data !== 'string' || data.slice(0, 10).toLowerCase() !== UR_EXECUTE_SELECTOR) return null
    const { args } = decodeFunctionData({ abi: UNIVERSAL_ROUTER_ABI, data: data as Hex })
    const [commands, inputs, deadline] = args as [Hex, readonly Hex[], bigint]
    const withPermit = commands.toLowerCase() === '0x0a10'
    if (!withPermit && commands.toLowerCase() !== '0x10') return null
    if (inputs.length !== (withPermit ? 2 : 1)) return null
    let permit: DecodedTrade['permit']
    if (withPermit) {
      const [p, signature] = decodeAbiParameters(PERMIT_INPUT, inputs[0]!)
      permit = { permitSingle: { details: { token: p.details.token, amount: p.details.amount, expiration: p.details.expiration, nonce: p.details.nonce }, spender: p.spender, sigDeadline: p.sigDeadline }, signature }
      if (!same(encodePermitInput(permit.permitSingle, signature), inputs[0]!)) return null
    }
    const swapInput = inputs[withPermit ? 1 : 0]!
    const [actions, params] = decodeAbiParameters(V4_SWAP_INPUT, swapInput)
    if (actions.toLowerCase() !== '0x060c0f' || params.length !== 3) return null
    let layout: RouterLayout | undefined
    let swap: { poolKey: PoolKey; zeroForOne: boolean; amountIn: bigint; amountOutMinimum: bigint; hookData: Hex } | undefined
    for (const candidate of ['2.1', '2.0'] as const) {
      try {
        if (candidate === '2.1') {
          const [s] = decodeAbiParameters(EXACT_IN_SINGLE_21, params[0]!)
          if (s.minHopPriceX36 !== 0n || !same(encodeAbiParameters(EXACT_IN_SINGLE_21, [s]), params[0]!)) continue
          swap = s
        } else {
          const [s] = decodeAbiParameters(EXACT_IN_SINGLE_20, params[0]!)
          if (!same(encodeAbiParameters(EXACT_IN_SINGLE_20, [s]), params[0]!)) continue
          swap = s
        }
        layout = candidate
        break
      } catch { /* not this layout */ }
    }
    if (!swap || !layout) return null
    const [settleCurrency, maxAmount] = decodeAbiParameters(CURRENCY_AMOUNT, params[1]!)
    const [takeCurrency, minAmount] = decodeAbiParameters(CURRENCY_AMOUNT, params[2]!)
    const tokenIn = swap.zeroForOne ? swap.poolKey.currency0 : swap.poolKey.currency1
    const tokenOut = swap.zeroForOne ? swap.poolKey.currency1 : swap.poolKey.currency0
    return {
      commands, deadline, ...(permit ? { permit } : {}), layout, poolKey: swap.poolKey, zeroForOne: swap.zeroForOne, tokenIn, tokenOut,
      amountIn: swap.amountIn, minAmountOut: swap.amountOutMinimum, hookData: swap.hookData,
      settle: { currency: settleCurrency, maxAmount }, take: { currency: takeCurrency, minAmount },
    }
  } catch {
    return null
  }
}

/**
 * The pool key and direction of the first single-pool swap (exact input or exact output) inside a
 * Universal Router `execute`, without checking the rest of the plan: what `describeActivity` needs
 * to tell a Trueo trade from any other router call. Null when there is none.
 */
export function swapPoolKeyOf(data: string): { poolKey: PoolKey; zeroForOne: boolean } | null {
  try {
    if (typeof data !== 'string' || data.slice(0, 10).toLowerCase() !== UR_EXECUTE_SELECTOR) return null
    const { args } = decodeFunctionData({ abi: UNIVERSAL_ROUTER_ABI, data: data as Hex })
    const [commands, inputs] = args as [Hex, readonly Hex[], bigint]
    const bytes = commands.slice(2)
    for (let i = 0; i < bytes.length / 2 && i < inputs.length; i++) {
      if ((Number.parseInt(bytes.slice(i * 2, i * 2 + 2), 16) & 0x3f) !== UR_COMMANDS.V4_SWAP) continue
      const [actions, params] = decodeAbiParameters(V4_SWAP_INPUT, inputs[i]!)
      const acts = actions.slice(2)
      for (let j = 0; j < acts.length / 2 && j < params.length; j++) {
        const action = Number.parseInt(acts.slice(j * 2, j * 2 + 2), 16)
        if (action !== V4_ACTIONS.SWAP_EXACT_IN_SINGLE && action !== V4_ACTIONS.SWAP_EXACT_OUT_SINGLE) continue
        // Both single-swap structs start the same way in both layouts: offset word, PoolKey (5 words), zeroForOne.
        const body = params[j]!.slice(2)
        if (body.length < 64 * 7) return null
        const [currency0, currency1, fee, tickSpacing, hooks] = decodeAbiParameters(POOL_KEY_ABI, `0x${body.slice(64, 64 * 6)}`)
        const flag = BigInt(`0x${body.slice(64 * 6, 64 * 7)}`)
        if (flag > 1n) return null
        return { poolKey: { currency0, currency1, fee, tickSpacing, hooks }, zeroForOne: flag === 1n }
      }
    }
    return null
  } catch {
    return null
  }
}
