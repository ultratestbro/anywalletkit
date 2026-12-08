import {
  InsufficientFundsError, NetworkError, bigintToNumber, bigintToUnits, canSign,
  type GetPredictionMarketsOptions, type GetPredictionPositionsOptions, type IWalletAccount, type IWalletAccountReadOnly,
  type PredictionBuyOptions, type PredictionBuyQuote, type PredictionBuyResult, type PredictionMarketStatus, type PredictionMergeOptions,
  type PredictionMergeQuote, type PredictionMergeResult, type PredictionPosition, type PredictionRedeemOptions, type PredictionRedeemQuote,
  type PredictionRedeemResult, type PredictionSellOptions, type PredictionSellQuote, type PredictionSellResult, type PredictionSplitOptions,
  type PredictionSplitQuote, type PredictionSplitResult, type PredictionTradeFee,
} from '@anywalletkit/core'
import { getAddress, isAddress, keccak256, type Address, type Hex } from 'viem'
import { ERC20_ABI, HOOK_ABI, MANAGER_ABI, MARKET_ABI, PERMIT2_ABI, QUOTER_ABI, STATE_VIEW_ABI, TYD_ABI } from './abi.js'
import { FALLBACK_GAS, TrueoBase, toAmount, type Read, type TrueoConfig, type Tx } from './base.js'
import { TrueoError, TrueoRefusalError, TydVerificationError, decodeTrueoRevert, revertDataOf, toTrueoError } from './errors.js'
import {
  TRUEO_POSITION, TRUEO_STATUS, buildMarket, cancelledRefund, claimableOf, collateralForShares, isProblem, poolFeeBps, priceFromSqrt, sharesForCollateral, statusOf,
  type RawMarket, type RawPools, type TrueoMarket, type TrueoOutcome, type TrueoPool,
} from './market.js'
import { permitFor, permitTypedData } from './permit2.js'
import {
  OUTCOME_DECIMALS, TRUEO_MANAGER, TRUEO_UNISWAP, TYD, TYD_API_VERSION, USDC, YEARN_VAULT_V3, YEARN_VAULT_V3_CODEHASH,
  collateralAt, eip1167Code, hookAt, mastercopyOfCode,
} from './pins.js'
import { encodeTrade, poolIdOf, type PermitSingle, type PoolKey } from './v4.js'

/** The default slippage of a trade: 50 basis points, as in the SDK's swap providers. */
export const DEFAULT_SLIPPAGE_BPS = 50
/** The default cap on the hook's fee plus the pool's fee: 200 basis points. */
export const DEFAULT_MAX_FEE_BPS = 200
/** The default validity of a trade and of its Permit2 signature: 600 seconds. */
export const DEFAULT_DEADLINE_SECONDS = 600
/** A trade is refused when the market's trading ends within this many seconds. */
export const MIN_TRADING_WINDOW_SECONDS = 30
/** `getMarkets` page size when `limit` is not given. */
export const DEFAULT_MARKETS_LIMIT = 20
/** The most markets one `getMarkets` call returns. */
export const MAX_MARKETS_LIMIT = 100

/** How the router gets its Permit2 allowance for a trade. */
export type TrueoPermitMode =
  /** One EIP-712 signature (no gas), carried inside the trade. */
  | 'signature'
  /** One `Permit2.approve` transaction first: the account cannot sign typed data. */
  | 'transaction'
  /** Nothing: the router already holds a sufficient allowance. */
  | 'none'

/** What a trade asks of the account besides the trade itself, and the price the pool showed before it. */
export interface TrueoTradeSteps {
  /**
   * The pool's mid price before the trade, collateral per share, without fees. `averagePrice`
   * against it shows what the trade's own size and the fees cost: Trueo's pools are small, and a
   * buy of a few units of collateral can move the price by tens of percent.
   */
  spotPrice: number
  /** Approval transactions sent before the trade (the ERC-20 approval to Permit2, and `Permit2.approve` in `transaction` mode). */
  approvals: number
  /** How the router gets its Permit2 allowance. */
  permit: TrueoPermitMode
}
/** A buy quote with the steps it takes. */
export interface TrueoBuyQuote extends PredictionBuyQuote, TrueoTradeSteps {}
/** A sell quote with the steps it takes. */
export interface TrueoSellQuote extends PredictionSellQuote, TrueoTradeSteps {}
/** A buy as sent. */
export interface TrueoBuyResult extends PredictionBuyResult, TrueoTradeSteps {}
/** A sell as sent. */
export interface TrueoSellResult extends PredictionSellResult, TrueoTradeSteps {}
/** A split quote with the number of approval transactions it needs first (0 or 1). */
export interface TrueoSplitQuote extends PredictionSplitQuote { approvals: number }
/** A merge quote with the number of approval transactions it needs first (0 to 2: the YES and the NO token). */
export interface TrueoMergeQuote extends PredictionMergeQuote { approvals: number }
/** A redeem quote with the number of approval transactions it needs first (0 to 2). */
export interface TrueoRedeemQuote extends PredictionRedeemQuote { approvals: number }

/** A position with the Trueo market it is in. */
export interface TrueoPosition extends PredictionPosition { market: TrueoMarket }

/** The account's collateral and the state of the TYD vault. Amounts in base units (6 decimals). */
export interface TrueoCollateralView {
  /** USDC the account holds. */
  usdc: bigint
  /** TYD the account holds. */
  tyd: bigint
  /** USDC the account's TYD is worth now (`convertToAssets`). */
  tydInUsdc: bigint
  /** USDC per TYD as a decimal number (1.051344 on 2026-12-08). It moves with the vault's strategy. */
  usdcPerTyd: number
  /** TYD the account can redeem now with zero loss: all of it while the vault can pay, else `maxRedeem(account, 0)`. */
  redeemable: bigint
  /** USDC the vault accepts from the account now (`maxDeposit`). */
  maxDeposit: bigint
  /** The vault: total USDC, how much sits idle and how much is lent to its strategy, and whether deposits are closed. */
  vault: { totalAssets: bigint; totalIdle: bigint; totalDebt: bigint; isShutdown: boolean }
}

/** `depositCollateral`: USDC into TYD. */
export interface TrueoDepositOptions {
  /** USDC to deposit, base units (6 decimals). */
  amount: bigint | number
}
/** What a deposit would do; nothing is signed. */
export interface TrueoDepositQuote {
  /** Network fee of the approval (when one is needed) and the deposit, wei. */
  fee: bigint
  /** USDC paid in, base units. */
  amount: bigint
  /** TYD minted (`previewDeposit`), base units. */
  shares: bigint
  /** Approval transactions sent first (0 or 1). */
  approvals: number
}
/** The deposit transaction. */
export interface TrueoDepositResult extends TrueoDepositQuote {
  /** Hash of the deposit. */
  hash: string
  /** Hash of the approval sent first; empty when none was needed. */
  approveHashes: string[]
}
/** `redeemCollateral`: TYD back into USDC. */
export interface TrueoRedeemCollateralOptions {
  /** TYD to redeem, base units (6 decimals), or `'max'` for everything redeemable now. */
  shares: bigint | number | 'max'
}
/** What a redemption would do; nothing is signed. */
export interface TrueoRedeemCollateralQuote {
  /** Network fee of the redemption, wei. */
  fee: bigint
  /** TYD given up, base units. */
  shares: bigint
  /** USDC paid out (`previewRedeem`), base units. */
  amount: bigint
  /** False when `'max'` could not take the whole balance (the vault cannot pay it all now). */
  complete: boolean
}
/** The redemption transaction. */
export interface TrueoRedeemCollateralResult extends TrueoRedeemCollateralQuote {
  /** Hash of the redemption. */
  hash: string
}

/** Reads per market in a full read; the last entry of a batch is the manager's pause flag. */
const MARKET_READS = ['marketManager', 'getCurrentStatus', 'winningPosition', 'paymentToken', 'yesToken', 'noToken', 'marketQuestion', 'marketSource', 'additionalInfo', 'endOfTrading', 'createdAt', 'paused', 'yesNoTokenCap', 'getPoolKeys', 'getPoolIds', 'hookAddress'] as const
const CODE_READS_AT_ONCE = 20
const MAX_LOSS = 0n
const PLACEHOLDER_SIGNATURE = `0x${'00'.repeat(65)}` as Hex

interface TradePlan {
  side: 'buy' | 'sell'
  market: TrueoMarket
  outcome: TrueoOutcome
  pool: TrueoPool
  tokenIn: Address
  tokenOut: Address
  amountIn: bigint
  amountOut: bigint
  minOut: bigint
  slippageBps: number
  tradeFees: PredictionTradeFee[]
  /** Chain time the plan was made at. */
  now: bigint
}

/**
 * Trueo (trueo.com) on Base: binary prediction markets held entirely by contracts. A market mints
 * one YES and one NO token per unit of collateral and pays the winning token back at par; each
 * outcome token trades against the collateral in a Uniswap v4 pool behind Trueo's hook.
 *
 * - `buy` / `sell`: one exact-input swap through the pinned Universal Router, with the minimum
 *   taken from Uniswap's quoter and the caller's slippage.
 * - `split` / `merge`: `mint` / `burn` on the market, at par.
 * - `redeem`: `redeem` on a final market, `withdrawFromCanceledMarket` on a cancelled one.
 * - `depositCollateral` / `redeemCollateral`: USDC ↔ TYD on the TYD vault.
 *
 * Every address is pinned in `pins.ts`. A market is used only when the pinned manager lists it,
 * its code is the clone of a pinned implementation, its manager is the pinned one and its
 * collateral is TYD (USDC for V1); a trade also needs a V2 market in its trading phase whose pool
 * key names a pinned hook and exactly the outcome token and the collateral. Each failed check is a
 * {@link TrueoRefusalError} with its own `code`. Approvals are exact, every transaction is proven
 * with `eth_call` before it is sent, and a read-only account can quote but not write.
 */
export class TrueoPredictionProtocolEvm extends TrueoBase {
  private readonly _slippageBps: number
  private readonly _maxFeeBps: number
  private readonly _deadlineSeconds: number
  /** The manager's market list by index: it only grows, so what was read stays valid. */
  private readonly _addresses: Address[] = []
  /** Runtime code of addresses already seen to be clones of a pinned implementation (a clone's code cannot change). */
  private readonly _cloneCode = new Map<string, Hex>()
  private _tyd: Promise<void> | null = null

  constructor(account: IWalletAccountReadOnly | IWalletAccount, config: TrueoConfig = {}) {
    super(account, config)
    const c = this._config
    this._slippageBps = c.defaultSlippageBps ?? DEFAULT_SLIPPAGE_BPS
    if (!Number.isInteger(this._slippageBps) || this._slippageBps < 1 || this._slippageBps > 4999) throw new TrueoError('defaultSlippageBps must be an integer from 1 to 4999.')
    this._maxFeeBps = c.maxFeeBps ?? DEFAULT_MAX_FEE_BPS
    if (!(this._maxFeeBps >= 0 && this._maxFeeBps <= 10_000)) throw new TrueoError('maxFeeBps must be between 0 and 10000.')
    this._deadlineSeconds = c.deadlineSeconds ?? DEFAULT_DEADLINE_SECONDS
    if (!Number.isInteger(this._deadlineSeconds) || this._deadlineSeconds < 60 || this._deadlineSeconds > 3600) throw new TrueoError('deadlineSeconds must be an integer from 60 to 3600.')
  }

  // ── Markets ────────────────────────────────────────────────────────────────────────────────

  /** How many markets the manager lists. */
  async getMarketCount(): Promise<number> {
    await this.onBase()
    return bigintToNumber(await this.read<bigint>(TRUEO_MANAGER, MANAGER_ABI, 'numberOfActiveMarkets'))
  }

  /** The manager's markets at `indexes`, read once and kept. */
  private async addressesAt(indexes: readonly number[]): Promise<Address[]> {
    const missing = indexes.filter((i) => this._addresses[i] === undefined)
    if (missing.length > 0) {
      const got = await this.aggregate(missing.map((i) => ({ address: TRUEO_MANAGER, abi: MANAGER_ABI, functionName: 'getActiveMarketAddress', args: [BigInt(i)] })))
      missing.forEach((i, k) => {
        const a = got[k]
        if (typeof a !== 'string' || !isAddress(a)) throw new NetworkError(`The Trueo manager did not answer getActiveMarketAddress(${i}).`)
        this._addresses[i] = getAddress(a)
      })
    }
    return indexes.map((i) => this._addresses[i]!)
  }

  /** Runtime code at `address`; kept once it is a clone of a pinned implementation. */
  private async codeOf(address: Address): Promise<Hex | undefined> {
    const known = this._cloneCode.get(address)
    if (known) return known
    const code = await this.client.getCode({ address })
    if (code && mastercopyOfCode(code)) this._cloneCode.set(address, code)
    return code
  }

  /** Every answer the checks need, for each address, in a few batched calls. */
  private async readRaw(addresses: readonly Address[]): Promise<RawMarket[]> {
    if (addresses.length === 0) return []
    const codes: Array<Hex | undefined> = []
    for (let i = 0; i < addresses.length; i += CODE_READS_AT_ONCE) {
      codes.push(...await Promise.all(addresses.slice(i, i + CODE_READS_AT_ONCE).map((a) => this.codeOf(a))))
    }
    const reads: Read[] = []
    for (const a of addresses) {
      reads.push({ address: TRUEO_MANAGER, abi: MANAGER_ABI, functionName: 'isActiveMarket', args: [a] })
      for (const fn of MARKET_READS) reads.push({ address: a, abi: MARKET_ABI, functionName: fn })
    }
    reads.push({ address: TRUEO_MANAGER, abi: MANAGER_ABI, functionName: 'paused' })
    const got = await this.aggregate(reads)
    const managerPaused = got[got.length - 1] as boolean | undefined
    const per = MARKET_READS.length + 1
    return addresses.map((address, i) => {
      const at = (k: number): unknown => got[i * per + k]
      const keys = at(14) as readonly [PoolKey, PoolKey] | undefined
      return {
        address, code: codes[i], active: at(0) as boolean | undefined, managerPaused,
        marketManager: at(1) as Address | undefined, rawStatus: at(2) as number | undefined, winningPosition: at(3) as bigint | undefined,
        paymentToken: at(4) as Address | undefined, yesToken: at(5) as Address | undefined, noToken: at(6) as Address | undefined,
        question: at(7) as string | undefined, source: at(8) as string | undefined, additionalInfo: at(9) as string | undefined,
        endOfTrading: at(10) as bigint | undefined, createdAt: at(11) as bigint | undefined, paused: at(12) as boolean | undefined, cap: at(13) as bigint | undefined,
        poolKeys: keys, poolIds: at(15) as readonly [Hex, Hex] | undefined, hookAddress: at(16) as Address | undefined,
      }
    })
  }

  /** The state of the pools of the V2 markets among `raws`: price, pause flag and the hook's fee. Only pinned hooks are asked. */
  private async readPools(raws: readonly RawMarket[]): Promise<Array<RawPools | undefined>> {
    const reads: Read[] = []
    const slots: Array<{ i: number; which: TrueoOutcome; hook: boolean } | null> = []
    raws.forEach((raw, i) => {
      if (!raw.poolKeys) return
      for (const [k, which] of [[0, 'yes'], [1, 'no']] as const) {
        const key = raw.poolKeys[k]
        let id: Hex
        try { id = poolIdOf(key) } catch { continue }
        reads.push({ address: TRUEO_UNISWAP.stateView, abi: STATE_VIEW_ABI, functionName: 'getSlot0', args: [id] })
        slots.push({ i, which, hook: false })
        if (hookAt(key.hooks)) {
          reads.push({ address: getAddress(key.hooks), abi: HOOK_ABI, functionName: 'poolPaused', args: [id] }, { address: getAddress(key.hooks), abi: HOOK_ABI, functionName: 'feeNumerator' })
          slots.push({ i, which, hook: true }, null)
        }
      }
    })
    const got = reads.length > 0 ? await this.aggregate(reads) : []
    const out: Array<RawPools | undefined> = raws.map((r) => (r.poolKeys ? { yes: { sqrtPriceX96: undefined, paused: undefined, hookFeeBps: undefined }, no: { sqrtPriceX96: undefined, paused: undefined, hookFeeBps: undefined } } : undefined))
    slots.forEach((slot, k) => {
      if (!slot) return
      const target = out[slot.i]![slot.which]
      if (!slot.hook) {
        const slot0 = got[k] as readonly [bigint, number, number, number] | undefined
        target.sqrtPriceX96 = slot0?.[0]
      } else {
        target.paused = got[k] as boolean | undefined
        target.hookFeeBps = got[k + 1] as bigint | undefined
      }
    })
    return out
  }

  /** Markets built from their addresses; an address that fails an identity check comes back as the problem. */
  private async load(addresses: readonly Address[]): Promise<Array<TrueoMarket | ReturnType<typeof buildMarket>>> {
    const raws = await this.readRaw(addresses)
    const pools = await this.readPools(raws)
    return raws.map((raw, i) => {
      const built = buildMarket(raw, pools[i])
      if (!isProblem(built)) this._verifiedMarkets.add(built.address.toLowerCase())
      return built
    })
  }

  /**
   * One market by its address, checked: the pinned manager lists it, its code is the clone of a
   * pinned implementation, its manager is the pinned one, its collateral is TYD (USDC for V1).
   * Anything else is a {@link TrueoRefusalError}. `notTradable` says why it cannot be traded now.
   */
  override async getMarket(id: string): Promise<TrueoMarket> {
    if (typeof id !== 'string' || !isAddress(id)) throw new TrueoError("'market' must be the market's address.")
    await this.onBase()
    const [built] = await this.load([getAddress(id)])
    if (isProblem(built)) throw new TrueoRefusalError(built.code, built.message, { market: getAddress(id), ...(built.expected !== undefined ? { expected: built.expected } : {}), ...(built.observed !== undefined ? { observed: built.observed } : {}) })
    return built!
  }

  /**
   * The manager's markets, newest first, in TYD or USDC only (a market paid in another market's
   * token is left out). `status` filters, `offset` and `limit` page (20 by default, 100 at most).
   * A listed market that fails the code or manager check is left out of its page.
   */
  override async getMarkets(options: GetPredictionMarketsOptions = {}): Promise<TrueoMarket[]> {
    const limit = options.limit ?? DEFAULT_MARKETS_LIMIT
    const offset = options.offset ?? 0
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_MARKETS_LIMIT) throw new TrueoError(`'limit' must be an integer from 1 to ${MAX_MARKETS_LIMIT}.`)
    if (!Number.isInteger(offset) || offset < 0) throw new TrueoError("'offset' must be a non-negative integer.")
    const wanted = options.status === undefined ? null : new Set<PredictionMarketStatus>(Array.isArray(options.status) ? options.status : [options.status])
    const count = await this.getMarketCount()
    const page: Address[] = []
    let skipped = 0
    for (let top = count - 1; top >= 0 && page.length < limit; top -= 100) {
      const indexes: number[] = []
      for (let i = top; i > top - 100 && i >= 0; i--) indexes.push(i)
      const addresses = await this.addressesAt(indexes)
      const got = await this.aggregate(addresses.flatMap((a) => [
        { address: a, abi: MARKET_ABI, functionName: 'getCurrentStatus' }, { address: a, abi: MARKET_ABI, functionName: 'winningPosition' }, { address: a, abi: MARKET_ABI, functionName: 'paymentToken' },
      ]))
      for (let k = 0; k < addresses.length && page.length < limit; k++) {
        const rawStatus = got[k * 3] as number | undefined, win = got[k * 3 + 1] as bigint | undefined, token = got[k * 3 + 2] as Address | undefined
        if (rawStatus === undefined || win === undefined || token === undefined || !collateralAt(token)) continue
        if (wanted && !wanted.has(statusOf(rawStatus, bigintToNumber(win)))) continue
        if (skipped < offset) { skipped++; continue }
        page.push(addresses[k]!)
      }
    }
    const built = await this.load(page)
    return built.filter((m): m is TrueoMarket => !isProblem(m))
  }

  // ── Trading ────────────────────────────────────────────────────────────────────────────────

  private outcome(id: unknown): TrueoOutcome {
    if (id !== 'yes' && id !== 'no') throw new TrueoRefusalError('UnknownOutcome', `'outcome' must be 'yes' or 'no', not ${JSON.stringify(id)?.slice(0, 40)}.`)
    return id
  }

  private slippage(bps: number | undefined): number {
    const value = bps ?? this._slippageBps
    if (!Number.isInteger(value) || value < 1 || value > 4999) throw new TrueoError("'slippageBps' must be an integer from 1 to 4999.")
    return value
  }

  private async chainNow(): Promise<bigint> {
    return (await this.client.getBlock({ blockTag: 'latest' })).timestamp
  }

  /** When a trade built at chain time `now` stops being valid: after `deadlineSeconds`, and never after the end of trading. */
  private deadlineFor(market: TrueoMarket, now: bigint): bigint {
    const closes = BigInt(market.closesAt)
    if (closes - now < BigInt(MIN_TRADING_WINDOW_SECONDS)) {
      throw new TrueoRefusalError('TradingClosed', `${market.address}: trading ends at ${market.closesAt} (chain time ${now}): too close to trade.`, { market: market.address })
    }
    const own = now + BigInt(this._deadlineSeconds)
    return own < closes ? own : closes
  }

  /** The market, the pool and the price of a trade, every check passed. Nothing is signed or sent. */
  private async planTrade(side: 'buy' | 'sell', o: { market: string; outcome: string; slippageBps?: number }, rawAmount: unknown, amountName: string, rawFloor: bigint | number | undefined, floorName: string): Promise<TradePlan> {
    const amountIn = toAmount(rawAmount, amountName)
    const outcome = this.outcome(o.outcome)
    const slippageBps = this.slippage(o.slippageBps)
    const floor = rawFloor === undefined ? undefined : toAmount(rawFloor, floorName)
    const market = await this.getMarket(o.market)
    if (market.notTradable) throw new TrueoRefusalError(market.notTradable.code, market.notTradable.message, { market: market.address })
    const pool = market.pools![outcome]
    const now = await this.chainNow()
    this.deadlineFor(market, now)

    if (pool.hookFeeBps === null) throw new NetworkError(`The hook ${pool.key.hooks} did not answer feeNumerator().`)
    const lpBps = poolFeeBps(pool.key)
    const totalBps = pool.hookFeeBps + lpBps
    if (totalBps > this._maxFeeBps) {
      throw new TrueoRefusalError('FeeAboveCap', `${market.address}: the hook takes ${pool.hookFeeBps / 100} % and the pool ${lpBps / 100} %, above the ${this._maxFeeBps / 100} % cap (maxFeeBps).`, { market: market.address, expected: `at most ${this._maxFeeBps} bps`, observed: `${totalBps} bps` })
    }

    const collateral = getAddress(market.collateral.token)
    const share = market.tokens[outcome]
    const tokenIn = side === 'buy' ? collateral : share
    const tokenOut = side === 'buy' ? share : collateral
    if (amountIn >= 1n << 128n) throw new TrueoError(`'${amountName}' does not fit a uint128.`)
    let amountOut: bigint
    try {
      const { result } = await this.client.simulateContract({
        address: TRUEO_UNISWAP.quoter, abi: QUOTER_ABI, functionName: 'quoteExactInputSingle',
        args: [{ poolKey: pool.key, zeroForOne: tokenIn === pool.key.currency0, exactAmount: amountIn, hookData: '0x' }],
      })
      amountOut = result[0]
    } catch (e) {
      const data = revertDataOf(e)
      if (data && data !== '0x' && decodeTrueoRevert(data).code === 'NotEnoughLiquidity') {
        throw new TrueoRefusalError('InsufficientLiquidity', `${market.address}: the ${outcome.toUpperCase()} pool cannot fill ${amountIn} base units. Trueo's pools are small: try a smaller amount.`, { market: market.address })
      }
      toTrueoError(e, 'The quote')
    }
    let minOut = (amountOut * BigInt(10_000 - slippageBps)) / 10_000n
    if (floor !== undefined) {
      if (amountOut < floor) {
        throw new TrueoRefusalError('PriceMoved', `${market.address}: the trade would now return ${amountOut} base units, below the ${floor} confirmed (${floorName}).`, { market: market.address, expected: `at least ${floor}`, observed: String(amountOut) })
      }
      if (floor > minOut) minOut = floor
    }
    if (minOut <= 0n) throw new TrueoRefusalError('AmountTooSmall', `${market.address}: ${amountIn} base units buy nothing after slippage.`, { market: market.address })

    const tradeFees: PredictionTradeFee[] = [
      // The hook takes its fee from the output; the quoted output is what is left.
      { kind: 'protocol', bps: pool.hookFeeBps, token: tokenOut, ...(pool.hookFeeBps < 10_000 ? { amount: (amountOut * BigInt(pool.hookFeeBps)) / BigInt(10_000 - pool.hookFeeBps) } : {}) },
      { kind: 'liquidity', bps: lpBps, token: tokenIn, amount: (amountIn * BigInt(pool.key.fee)) / 1_000_000n },
    ]
    return { side, market, outcome, pool, tokenIn, tokenOut, amountIn, amountOut, minOut, slippageBps, tradeFees, now }
  }

  /**
   * How the router gets its Permit2 allowance for a trade valid until `deadline`, and the nonce a
   * permit must carry: nothing when it already holds enough until then, a signature when the
   * account signs typed data, else a `Permit2.approve` transaction.
   */
  private async permitStep(plan: TradePlan, deadline: bigint): Promise<{ mode: TrueoPermitMode; nonce: number }> {
    const [amount, expiration, nonce] = await this.read<readonly [bigint, number, number]>(TRUEO_UNISWAP.permit2, PERMIT2_ABI, 'allowance', [await this.me(), plan.tokenIn, TRUEO_UNISWAP.universalRouter])
    if (amount >= plan.amountIn && BigInt(expiration) >= deadline) return { mode: 'none', nonce }
    // A read-only account stands in for one that signs: wallet-evm accounts sign typed data.
    const signsTyped = !canSign(this._account) || typeof (this._account as { signTypedData?: unknown }).signTypedData === 'function'
    return { mode: signsTyped ? 'signature' : 'transaction', nonce }
  }

  private permit2Approve(plan: TradePlan, deadline: bigint): Tx {
    return this.tx(TRUEO_UNISWAP.permit2, this.encode(PERMIT2_ABI, 'approve', [plan.tokenIn, TRUEO_UNISWAP.universalRouter, plan.amountIn, bigintToNumber(deadline)]), FALLBACK_GAS.permit2Approve)
  }

  private tradeTx(plan: TradePlan, deadline: bigint, permit?: { permitSingle: PermitSingle; signature: Hex }, gasLimit?: bigint): Tx {
    return this.tx(TRUEO_UNISWAP.universalRouter, encodeTrade({ poolKey: plan.pool.key, tokenIn: plan.tokenIn, amountIn: plan.amountIn, minAmountOut: plan.minOut, deadline, ...(permit ? { permit } : {}) }), gasLimit)
  }

  private averagePrice(plan: TradePlan): number {
    const collateral = plan.side === 'buy' ? plan.amountIn : plan.amountOut
    const shares = plan.side === 'buy' ? plan.amountOut : plan.amountIn
    return shares === 0n ? 0 : bigintToUnits(collateral, plan.market.collateral.decimals) / bigintToUnits(shares, OUTCOME_DECIMALS)
  }

  private spotPrice(plan: TradePlan): number {
    return priceFromSqrt(plan.pool.sqrtPriceX96, plan.pool.key, collateralAt(plan.market.collateral.token)!) ?? 0
  }

  private async quoteTrade(plan: TradePlan): Promise<{ fee: bigint; steps: TrueoTradeSteps }> {
    const deadline = this.deadlineFor(plan.market, plan.now)
    const [approvals, { mode, nonce }] = await Promise.all([this.approvalFor(plan.tokenIn, TRUEO_UNISWAP.permit2, plan.amountIn), this.permitStep(plan, deadline)])
    const pre = mode === 'transaction' ? [...approvals, this.permit2Approve(plan, deadline)] : approvals
    // The trade itself cannot be estimated without its signature: a fixed gas limit prices it.
    const permit = mode === 'signature' ? { permitSingle: permitFor({ token: plan.tokenIn, amount: plan.amountIn, nonce, deadline }), signature: PLACEHOLDER_SIGNATURE } : undefined
    const fee = await this.quoteFee([...pre, this.tradeTx(plan, deadline, permit, FALLBACK_GAS.trade)])
    return { fee, steps: { spotPrice: this.spotPrice(plan), approvals: pre.length, permit: mode } }
  }

  private async executeTrade(plan: TradePlan, account: IWalletAccount): Promise<{ hash: string; fee: bigint; approveHashes: string[]; steps: TrueoTradeSteps }> {
    const me = await this.me()
    const balance = await this.read<bigint>(plan.tokenIn, ERC20_ABI, 'balanceOf', [me])
    if (balance < plan.amountIn) throw new InsufficientFundsError(plan.amountIn, balance, plan.side === 'buy' ? plan.market.collateral.symbol : `${plan.outcome.toUpperCase()} shares`)

    // 1. The exact ERC-20 allowance Permit2 needs, mined before anything else.
    const approved = await this.sendAll(await this.approvalFor(plan.tokenIn, TRUEO_UNISWAP.permit2, plan.amountIn))
    const approveHashes = [...approved.hashes]
    let fee = approved.fee

    // 2. The router's Permit2 allowance for exactly this trade, with the clock read after the approval.
    const deadline = this.deadlineFor(plan.market, approved.hashes.length > 0 ? await this.chainNow() : plan.now)
    const { mode, nonce } = await this.permitStep(plan, deadline)
    let permit: { permitSingle: PermitSingle; signature: Hex } | undefined
    if (mode === 'signature') {
      const sign = (account as { signTypedData?: (typed: unknown) => Promise<string> }).signTypedData
      if (typeof sign !== 'function') throw new TrueoError('The account cannot sign typed data.')
      const permitSingle = permitFor({ token: plan.tokenIn, amount: plan.amountIn, nonce, deadline })
      const signature = await sign.call(account, permitTypedData(permitSingle))
      if (typeof signature !== 'string' || !/^0x(?:[0-9a-fA-F]{2}){64,}$/.test(signature)) throw new TrueoError('The account returned no usable signature for the Permit2 permit.')
      permit = { permitSingle, signature: signature as Hex }
    } else if (mode === 'transaction') {
      const sent = await this.sendAll([this.permit2Approve(plan, deadline)])
      approveHashes.push(...sent.hashes)
      fee += sent.fee
    }

    // 3. The trade, proven from the account before it is sent.
    const tx = this.tradeTx(plan, deadline, permit)
    await this.prove(tx, plan.side === 'buy' ? 'The buy' : 'The sell')
    const sent = await this.send(tx)
    return { hash: sent.hash, fee: fee + sent.fee, approveHashes, steps: { spotPrice: this.spotPrice(plan), approvals: approveHashes.length, permit: mode } }
  }

  /**
   * What `buy` would do: shares out by Uniswap's quoter (the hook's fee already taken), the minimum
   * after `slippageBps` (default 50), the average price, the fees and the network fee.
   */
  override async quoteBuy(o: PredictionBuyOptions): Promise<TrueoBuyQuote> {
    const plan = await this.planTrade('buy', o, o.amount, 'amount', o.minShares, 'minShares')
    const { fee, steps } = await this.quoteTrade(plan)
    return { fee, amount: plan.amountIn, shares: plan.amountOut, minShares: plan.minOut, averagePrice: this.averagePrice(plan), tradeFees: plan.tradeFees, slippageBps: plan.slippageBps, ...steps }
  }

  /**
   * Buys shares of `outcome` with exactly `amount` of the market's collateral: an exact approval of
   * the collateral to Permit2 when its allowance is short, a signed Permit2 permit for the pinned
   * router (or a `Permit2.approve` transaction when the account cannot sign typed data), then one
   * Universal Router call. The shares go to the account; fewer than `minShares` reverts.
   */
  override async buy(o: PredictionBuyOptions): Promise<TrueoBuyResult> {
    const account = this.writable('buy')
    const plan = await this.planTrade('buy', o, o.amount, 'amount', o.minShares, 'minShares')
    const done = await this.executeTrade(plan, account)
    return { hash: done.hash, fee: done.fee, approveHashes: done.approveHashes, amount: plan.amountIn, shares: plan.amountOut, minShares: plan.minOut, averagePrice: this.averagePrice(plan), tradeFees: plan.tradeFees, slippageBps: plan.slippageBps, ...done.steps }
  }

  /** What `sell` would do: collateral out, the minimum after slippage, the average price, the fees and the network fee. */
  override async quoteSell(o: PredictionSellOptions): Promise<TrueoSellQuote> {
    const plan = await this.planTrade('sell', o, o.shares, 'shares', o.minAmount, 'minAmount')
    const { fee, steps } = await this.quoteTrade(plan)
    return { fee, shares: plan.amountIn, amount: plan.amountOut, minAmount: plan.minOut, averagePrice: this.averagePrice(plan), tradeFees: plan.tradeFees, slippageBps: plan.slippageBps, ...steps }
  }

  /** Sells exactly `shares` of `outcome` for the market's collateral, the same way `buy` pays in. */
  override async sell(o: PredictionSellOptions): Promise<TrueoSellResult> {
    const account = this.writable('sell')
    const plan = await this.planTrade('sell', o, o.shares, 'shares', o.minAmount, 'minAmount')
    const done = await this.executeTrade(plan, account)
    return { hash: done.hash, fee: done.fee, approveHashes: done.approveHashes, shares: plan.amountIn, amount: plan.amountOut, minAmount: plan.minOut, averagePrice: this.averagePrice(plan), tradeFees: plan.tradeFees, slippageBps: plan.slippageBps, ...done.steps }
  }

  // ── Complete sets ──────────────────────────────────────────────────────────────────────────

  /** A market that accepts `mint` / `burn`: not final, not paused. */
  private async open(id: string): Promise<TrueoMarket> {
    const market = await this.getMarket(id)
    if (market.rawStatus === TRUEO_STATUS.Finalized) throw new TrueoRefusalError('MarketFinalized', `${market.address} is final: use redeem.`, { market: market.address })
    this.assertNotPaused(market)
    return market
  }

  private assertNotPaused(market: TrueoMarket): void {
    if (market.paused || market.managerPaused) throw new TrueoRefusalError('MarketPaused', market.paused ? `${market.address} is paused.` : 'The Trueo manager is paused.', { market: market.address })
  }

  private async assertBalance(token: Address, needed: bigint, label: string): Promise<void> {
    const balance = await this.read<bigint>(token, ERC20_ABI, 'balanceOf', [await this.me()])
    if (balance < needed) throw new InsufficientFundsError(needed, balance, label)
  }

  /** @internal */
  async planSplit(o: PredictionSplitOptions): Promise<{ market: TrueoMarket; amount: bigint; shares: bigint; approvals: Tx[]; tx: Tx }> {
    const amount = toAmount(o.amount)
    const market = await this.open(o.market)
    const collateral = collateralAt(market.collateral.token)!
    const shares = sharesForCollateral(amount, collateral)
    const [yesSupply, noSupply] = await Promise.all([this.read<bigint>(market.tokens.yes, ERC20_ABI, 'totalSupply'), this.read<bigint>(market.tokens.no, ERC20_ABI, 'totalSupply')])
    if (yesSupply + shares > market.cap || noSupply + shares > market.cap) {
      throw new TrueoRefusalError('TokenCapExceeded', `${market.address}: minting ${shares} of each outcome would pass the market's cap of ${market.cap}.`, { market: market.address, expected: `at most ${market.cap}`, observed: String((yesSupply > noSupply ? yesSupply : noSupply) + shares) })
    }
    const approvals = await this.approvalFor(collateral.token, market.address, amount)
    const tx = this.tx(market.address, this.encode(MARKET_ABI, 'mint', [amount]), approvals.length > 0 ? FALLBACK_GAS.market : undefined)
    return { market, amount, shares, approvals, tx }
  }

  /** What `split` would do: the shares of each outcome minted and the network fee. Proven with `eth_call` when no approval is pending. */
  override async quoteSplit(o: PredictionSplitOptions): Promise<TrueoSplitQuote> {
    const plan = await this.planSplit(o)
    if (plan.approvals.length === 0) await this.prove(plan.tx, 'The split')
    return { fee: await this.quoteFee([...plan.approvals, plan.tx]), amount: plan.amount, shares: plan.shares, approvals: plan.approvals.length }
  }

  /** Turns `amount` of collateral into the same number of YES and NO shares (`mint`), after an exact approval to the market. */
  override async split(o: PredictionSplitOptions): Promise<PredictionSplitResult> {
    this.writable('split')
    const plan = await this.planSplit(o)
    await this.assertBalance(getAddress(plan.market.collateral.token), plan.amount, plan.market.collateral.symbol)
    return { ...(await this.execute(plan, 'The split')), amount: plan.amount, shares: plan.shares }
  }

  /** @internal */
  async planMerge(o: PredictionMergeOptions): Promise<{ market: TrueoMarket; shares: bigint; amount: bigint; approvals: Tx[]; tx: Tx }> {
    const shares = toAmount(o.shares, 'shares')
    const market = await this.open(o.market)
    const amount = collateralForShares(shares, collateralAt(market.collateral.token)!)
    if (amount === 0n) throw new TrueoRefusalError('AmountTooSmall', `${market.address}: ${shares} share base units pay no ${market.collateral.symbol} (one base unit of it is 10^${OUTCOME_DECIMALS - market.collateral.decimals} share units).`, { market: market.address })
    const approvals = [...await this.approvalFor(market.tokens.yes, market.address, shares), ...await this.approvalFor(market.tokens.no, market.address, shares)]
    const tx = this.tx(market.address, this.encode(MARKET_ABI, 'burn', [shares]), approvals.length > 0 ? FALLBACK_GAS.market : undefined)
    return { market, shares, amount, approvals, tx }
  }

  /** What `merge` would do: the collateral returned and the network fee. */
  override async quoteMerge(o: PredictionMergeOptions): Promise<TrueoMergeQuote> {
    const plan = await this.planMerge(o)
    if (plan.approvals.length === 0) await this.prove(plan.tx, 'The merge')
    return { fee: await this.quoteFee([...plan.approvals, plan.tx]), shares: plan.shares, amount: plan.amount, approvals: plan.approvals.length }
  }

  /** Burns `shares` of YES and of NO for collateral at par (`burn`), after exact approvals of both tokens to the market. */
  override async merge(o: PredictionMergeOptions): Promise<PredictionMergeResult> {
    this.writable('merge')
    const plan = await this.planMerge(o)
    await this.assertBalance(plan.market.tokens.yes, plan.shares, 'YES shares')
    await this.assertBalance(plan.market.tokens.no, plan.shares, 'NO shares')
    return { ...(await this.execute(plan, 'The merge')), shares: plan.shares, amount: plan.amount }
  }

  // ── After the result ───────────────────────────────────────────────────────────────────────

  /** @internal */
  async planRedeem(o: PredictionRedeemOptions): Promise<{ market: TrueoMarket; amount: bigint; burned: Array<{ outcome: TrueoOutcome; shares: bigint }>; approvals: Tx[]; tx: Tx }> {
    const market = await this.getMarket(o.market)
    if (market.rawStatus !== TRUEO_STATUS.Finalized) throw new TrueoRefusalError('MarketNotFinalized', `${market.address}: the result is not final yet (status ${market.status}).`, { market: market.address })
    this.assertNotPaused(market)
    const collateral = collateralAt(market.collateral.token)!
    const [yes, no] = await this.read<readonly [bigint, bigint]>(market.address, MARKET_ABI, 'getUserPosition', [await this.me()])
    if (market.winningPosition === TRUEO_POSITION.Canceled) {
      if (o.shares !== undefined) throw new TrueoRefusalError('CancelledRedeemsAll', `${market.address} was cancelled: its refund takes every YES and NO share of the account at once, so no amount can be named.`, { market: market.address })
      const amount = cancelledRefund(yes, no, collateral)
      if (amount === 0n) throw new TrueoRefusalError('NothingToRedeem', `${market.address}: the account holds no shares that pay anything.`, { market: market.address })
      const approvals = [...await this.approvalFor(market.tokens.yes, market.address, yes), ...await this.approvalFor(market.tokens.no, market.address, no)]
      const tx = this.tx(market.address, this.encode(MARKET_ABI, 'withdrawFromCanceledMarket', []), approvals.length > 0 ? FALLBACK_GAS.market : undefined)
      return { market, amount, burned: [{ outcome: 'yes', shares: yes }, { outcome: 'no', shares: no }], approvals, tx }
    }
    if (market.winningPosition !== TRUEO_POSITION.Yes && market.winningPosition !== TRUEO_POSITION.No) {
      throw new TrueoRefusalError('NothingToRedeem', `${market.address} is final without a YES / NO result.`, { market: market.address })
    }
    const outcome: TrueoOutcome = market.winningPosition === TRUEO_POSITION.Yes ? 'yes' : 'no'
    const balance = outcome === 'yes' ? yes : no
    const shares = o.shares === undefined ? balance : toAmount(o.shares, 'shares')
    if (shares > balance) throw new InsufficientFundsError(shares, balance, `${outcome.toUpperCase()} shares`)
    const amount = collateralForShares(shares, collateral)
    if (amount === 0n) throw new TrueoRefusalError('NothingToRedeem', `${market.address}: the account holds no ${outcome.toUpperCase()} shares that pay anything.`, { market: market.address })
    const approvals = await this.approvalFor(market.tokens[outcome], market.address, shares)
    const tx = this.tx(market.address, this.encode(MARKET_ABI, 'redeem', [shares]), approvals.length > 0 ? FALLBACK_GAS.market : undefined)
    return { market, amount, burned: [{ outcome, shares }], approvals, tx }
  }

  /** What `redeem` would do: the collateral paid, the shares given up and the network fee. */
  override async quoteRedeem(o: PredictionRedeemOptions): Promise<TrueoRedeemQuote> {
    const plan = await this.planRedeem(o)
    if (plan.approvals.length === 0) await this.prove(plan.tx, 'The redeem')
    return { fee: await this.quoteFee([...plan.approvals, plan.tx]), amount: plan.amount, burned: plan.burned, approvals: plan.approvals.length }
  }

  /**
   * Collects a final market's payout: the winning shares at par (`redeem`, all of them unless
   * `shares` names fewer), or half a unit of collateral per YES and NO share of a cancelled market
   * (`withdrawFromCanceledMarket`, always every share). Exact approvals of the burned tokens to
   * the market come first.
   */
  override async redeem(o: PredictionRedeemOptions): Promise<PredictionRedeemResult> {
    this.writable('redeem')
    const plan = await this.planRedeem(o)
    return { ...(await this.execute(plan, 'The redeem')), amount: plan.amount, burned: plan.burned }
  }

  /**
   * The account's positions: every market where it holds YES or NO shares, with what `redeem`
   * would pay now. Without `markets` the manager's whole list is read (two batched reads per 250
   * markets); with it only those markets are read, and each must pass the market checks.
   */
  override async getPositions(options: GetPredictionPositionsOptions = {}): Promise<TrueoPosition[]> {
    await this.onBase()
    const me = await this.me()
    let addresses: Address[]
    if (options.markets !== undefined) {
      if (!Array.isArray(options.markets) || options.markets.some((m) => typeof m !== 'string' || !isAddress(m))) throw new TrueoError("'markets' must be a list of market addresses.")
      addresses = [...new Set(options.markets.map((m) => getAddress(m)))]
    } else {
      const count = await this.getMarketCount()
      addresses = await this.addressesAt(Array.from({ length: count }, (_, i) => count - 1 - i))
    }
    const got = await this.aggregate(addresses.map((a) => ({ address: a, abi: MARKET_ABI, functionName: 'getUserPosition', args: [me] })))
    const held: Array<{ address: Address; yes: bigint; no: bigint }> = []
    addresses.forEach((address, i) => {
      const p = got[i] as readonly [bigint, bigint] | undefined
      if (p && (p[0] > 0n || p[1] > 0n)) held.push({ address, yes: p[0], no: p[1] })
    })
    // A named market must be one of ours even when the account holds nothing in it.
    const toLoad = options.markets !== undefined ? addresses : held.map((h) => h.address)
    const built = await this.load(toLoad)
    const byAddress = new Map<string, TrueoMarket>()
    built.forEach((m, i) => {
      if (isProblem(m)) {
        if (options.markets !== undefined) throw new TrueoRefusalError(m.code, m.message, { market: toLoad[i]! })
        return // the scan leaves out what the module does not support
      }
      byAddress.set(m.address, m)
    })
    const out: TrueoPosition[] = []
    for (const h of held) {
      const market = byAddress.get(h.address)
      if (!market) continue
      out.push({ market, balances: [{ outcome: 'yes', shares: h.yes }, { outcome: 'no', shares: h.no }], claimable: claimableOf(market, h.yes, h.no) })
    }
    return out
  }

  // ── Collateral: USDC ↔ TYD ─────────────────────────────────────────────────────────────────

  /**
   * The TYD vault is the one pinned (checked once per instance; a failure is retried): its code
   * is exactly the EIP-1167 clone of the pinned Yearn VaultV3 implementation, that
   * implementation's code hash is the pinned one, `apiVersion()` is "3.0.4", `asset()` is USDC.
   */
  verifyTyd(): Promise<void> {
    if (!this._tyd) {
      this._tyd = (async () => {
        await this.onBase()
        const fail = (check: TydVerificationError['check'], expected: string, observed: string): never => { throw new TydVerificationError({ vault: TYD, check, expected, observed }) }
        const [clone, impl] = await Promise.all([this.client.getCode({ address: TYD }), this.client.getCode({ address: YEARN_VAULT_V3 })])
        if ((clone ?? '0x').toLowerCase() !== eip1167Code(YEARN_VAULT_V3)) fail('clone', `EIP-1167 clone of ${YEARN_VAULT_V3}`, clone && clone !== '0x' ? `${(clone.length - 2) / 2} bytes of other code` : 'no code')
        const implHash = impl && impl !== '0x' ? keccak256(impl) : '0x'
        if (implHash.toLowerCase() !== YEARN_VAULT_V3_CODEHASH) fail('implementation', YEARN_VAULT_V3_CODEHASH, implHash)
        const [apiVersion, asset] = await Promise.all([this.read<string>(TYD, TYD_ABI, 'apiVersion'), this.read<Address>(TYD, TYD_ABI, 'asset')])
        if (apiVersion !== TYD_API_VERSION) fail('apiVersion', TYD_API_VERSION, apiVersion)
        if (getAddress(asset) !== USDC) fail('asset', USDC, asset)
      })().catch((e) => { this._tyd = null; throw e })
    }
    return this._tyd
  }

  /**
   * TYD `owner` can redeem now with zero loss. VaultV3's `maxRedeem` is `convertToShares(maxWithdraw)`
   * rounded down, which can be one unit short of the balance even when the vault can pay
   * everything: when `maxWithdraw` covers what all the shares are worth, the whole balance is
   * redeemable; otherwise `maxRedeem` stands.
   */
  private async redeemableTyd(owner: Address, shares: bigint): Promise<bigint> {
    if (shares === 0n) return 0n
    const [worth, withdrawable, maxRedeem] = await Promise.all([
      this.read<bigint>(TYD, TYD_ABI, 'previewRedeem', [shares]),
      this.read<bigint>(TYD, TYD_ABI, 'maxWithdraw', [owner, MAX_LOSS]),
      this.read<bigint>(TYD, TYD_ABI, 'maxRedeem', [owner, MAX_LOSS]),
    ])
    if (withdrawable >= worth) return shares
    return maxRedeem < shares ? maxRedeem : shares
  }

  /** The account's USDC and TYD, the TYD rate and the vault's state. */
  async getCollateral(): Promise<TrueoCollateralView> {
    await this.verifyTyd()
    const me = await this.me()
    const got = await this.aggregate([
      { address: USDC, abi: ERC20_ABI, functionName: 'balanceOf', args: [me] },
      { address: TYD, abi: TYD_ABI, functionName: 'balanceOf', args: [me] },
      { address: TYD, abi: TYD_ABI, functionName: 'convertToAssets', args: [10n ** 6n] },
      { address: TYD, abi: TYD_ABI, functionName: 'maxDeposit', args: [me] },
      { address: TYD, abi: TYD_ABI, functionName: 'totalAssets' },
      { address: TYD, abi: TYD_ABI, functionName: 'totalIdle' },
      { address: TYD, abi: TYD_ABI, functionName: 'totalDebt' },
      { address: TYD, abi: TYD_ABI, functionName: 'isShutdown' },
    ])
    if (got.some((x) => x === undefined)) throw new NetworkError('USDC or the TYD vault did not answer a balance or state read.')
    const [usdc, tyd, perOne, maxDeposit, totalAssets, totalIdle, totalDebt, isShutdown] = got as [bigint, bigint, bigint, bigint, bigint, bigint, bigint, boolean]
    const [tydInUsdc, redeemable] = await Promise.all([tyd > 0n ? this.read<bigint>(TYD, TYD_ABI, 'convertToAssets', [tyd]) : 0n, this.redeemableTyd(me, tyd)])
    return { usdc, tyd, tydInUsdc, usdcPerTyd: bigintToUnits(perOne, 6), redeemable, maxDeposit, vault: { totalAssets, totalIdle, totalDebt, isShutdown } }
  }

  /** @internal */
  async planDeposit(o: TrueoDepositOptions): Promise<{ amount: bigint; shares: bigint; approvals: Tx[]; tx: Tx }> {
    const amount = toAmount(o.amount)
    await this.verifyTyd()
    const me = await this.me()
    const [isShutdown, maxDeposit] = await Promise.all([this.read<boolean>(TYD, TYD_ABI, 'isShutdown'), this.read<bigint>(TYD, TYD_ABI, 'maxDeposit', [me])])
    if (isShutdown) throw new TrueoRefusalError('VaultShutdown', 'TYD is shut down: it takes no deposits (redemptions stay open).')
    if (maxDeposit < amount) throw new TrueoRefusalError('ExceededMaxDeposit', maxDeposit === 0n ? 'TYD: deposits are closed right now (deposit limit reached).' : `TYD: at most ${maxDeposit} USDC base units can be deposited right now.`, { expected: `at most ${maxDeposit}`, observed: String(amount) })
    const [approvals, shares] = await Promise.all([this.approvalFor(USDC, TYD, amount), this.read<bigint>(TYD, TYD_ABI, 'previewDeposit', [amount])])
    if (shares === 0n) throw new TrueoRefusalError('AmountTooSmall', `${amount} USDC base units mint no TYD.`)
    const tx = this.tx(TYD, this.encode(TYD_ABI, 'deposit', [amount, me]), approvals.length > 0 ? FALLBACK_GAS.vault : undefined)
    return { amount, shares, approvals, tx }
  }

  /** What `depositCollateral` would do: TYD out (`previewDeposit`) and the network fee. */
  async quoteDepositCollateral(o: TrueoDepositOptions): Promise<TrueoDepositQuote> {
    const plan = await this.planDeposit(o)
    if (plan.approvals.length === 0) await this.prove(plan.tx, 'The deposit')
    return { fee: await this.quoteFee([...plan.approvals, plan.tx]), amount: plan.amount, shares: plan.shares, approvals: plan.approvals.length }
  }

  /** USDC → TYD: an exact approval of USDC to the vault, then `deposit(amount, account)`. */
  async depositCollateral(o: TrueoDepositOptions): Promise<TrueoDepositResult> {
    this.writable('depositCollateral')
    const plan = await this.planDeposit(o)
    await this.assertBalance(USDC, plan.amount, 'USDC')
    return { ...(await this.execute(plan, 'The deposit')), amount: plan.amount, shares: plan.shares, approvals: plan.approvals.length }
  }

  /** @internal */
  async planRedeemCollateral(o: TrueoRedeemCollateralOptions): Promise<{ shares: bigint; amount: bigint; complete: boolean; tx: Tx }> {
    await this.verifyTyd()
    const me = await this.me()
    const balance = await this.read<bigint>(TYD, TYD_ABI, 'balanceOf', [me])
    const redeemable = await this.redeemableTyd(me, balance)
    let shares: bigint
    if (o?.shares === 'max') {
      if (balance === 0n) throw new InsufficientFundsError(1n, 0n, 'TYD')
      if (redeemable === 0n) throw new TrueoRefusalError('ExceededMaxRedeem', 'TYD: nothing can be redeemed right now (the vault\'s strategy cannot pay out).', { expected: 'more than 0', observed: '0' })
      shares = redeemable
    } else {
      shares = toAmount(o?.shares, 'shares')
      if (shares > balance) throw new InsufficientFundsError(shares, balance, 'TYD')
      if (shares > redeemable) throw new TrueoRefusalError('ExceededMaxRedeem', `TYD: only ${redeemable} base units can be redeemed right now (the vault pays out of its strategy).`, { expected: `at most ${redeemable}`, observed: String(shares) })
    }
    const amount = await this.read<bigint>(TYD, TYD_ABI, 'previewRedeem', [shares])
    if (amount === 0n) throw new TrueoRefusalError('AmountTooSmall', `${shares} TYD base units redeem no USDC.`)
    // max_loss 0, always explicit: VaultV3's three-argument redeem would accept any loss.
    return { shares, amount, complete: shares === balance, tx: this.tx(TYD, this.encode(TYD_ABI, 'redeem', [shares, me, me, MAX_LOSS])) }
  }

  /** What `redeemCollateral` would do: USDC out (`previewRedeem`) and the network fee, proven with `eth_call`. */
  async quoteRedeemCollateral(o: TrueoRedeemCollateralOptions): Promise<TrueoRedeemCollateralQuote> {
    const plan = await this.planRedeemCollateral(o)
    await this.prove(plan.tx, 'The redemption')
    return { fee: await this.quoteFee([plan.tx]), shares: plan.shares, amount: plan.amount, complete: plan.complete }
  }

  /** TYD → USDC: `redeem(shares, account, account, max_loss = 0)` on the vault. No approval is needed. */
  async redeemCollateral(o: TrueoRedeemCollateralOptions): Promise<TrueoRedeemCollateralResult> {
    this.writable('redeemCollateral')
    const plan = await this.planRedeemCollateral(o)
    await this.prove(plan.tx, 'The redemption')
    const sent = await this.send(plan.tx)
    return { ...sent, shares: plan.shares, amount: plan.amount, complete: plan.complete }
  }
}

