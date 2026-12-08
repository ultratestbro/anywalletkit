// Refusals the module makes itself, each with a name an app can branch on, and the reverts of the
// contracts it calls turned into readable errors: Trueo's markets and hook (custom errors and
// `require` strings), Uniswap's Universal Router, V4Router, PoolManager and V4Quoter, Permit2,
// OpenZeppelin's ERC-20 and Yearn's VaultV3.
import { BaseError, ContractFunctionRevertedError, decodeAbiParameters, decodeErrorResult, isHex, parseAbiParameters, toFunctionSelector, type Hex } from 'viem'

/** Every error this module throws on purpose. `code` names the cause when there is one. */
export class TrueoError extends Error {
  /** Machine-readable cause: a {@link TrueoRefusalCode}, or the name of the contract error that would revert the call. */
  readonly code: string | undefined
  constructor(message: string, code?: string) {
    super(message)
    this.name = 'TrueoError'
    this.code = code
  }
}

/**
 * Why the module refused before anything was signed:
 * - `WrongChain`: the account or the read RPC is not on Base (8453).
 * - `NotAMarket`: the pinned manager does not list the address (`isActiveMarket` is false).
 * - `UnknownMarketCode`: the address's code is not the EIP-1167 clone of a pinned market implementation.
 * - `ForeignManager`: the market's `marketManager()` is not the pinned manager.
 * - `UnsupportedCollateral`: the market is paid in something other than TYD (or USDC for a V1 market), for
 *   example in the YES / NO token of another market.
 * - `V1NotTradable`: `buy` / `sell` on a V1 market (Uniswap v3 pools; no V1 market is open).
 * - `UnknownHook`: the market's pool key names a hook that is not pinned.
 * - `PoolKeyMismatch`: the pool key is not {outcome token, collateral} in order with a static fee, or its id
 *   is not the one the market reports.
 * - `PoolNotInitialized`: the pool has no price.
 * - `PoolPaused`: the hook has paused the pool.
 * - `MarketPaused`: the market or the manager is paused.
 * - `TradingClosed`: the market is not in its trading phase, or its end of trading has passed.
 * - `MarketFinalized`: `split` / `merge` on a final market (use `redeem`).
 * - `MarketNotFinalized`: `redeem` before the result is final.
 * - `NothingToRedeem`: the account holds no share that pays anything.
 * - `CancelledRedeemsAll`: a share amount was given for a cancelled market, whose refund always takes every share.
 * - `AmountTooSmall`: the amount pays or buys nothing after rounding.
 * - `TokenCapExceeded`: the split would mint above the market's per-outcome cap.
 * - `FeeAboveCap`: the hook's fee plus the pool's fee is above `maxFeeBps`.
 * - `InsufficientLiquidity`: the pool cannot fill the whole trade.
 * - `PriceMoved`: a fresh quote no longer reaches the minimum the caller confirmed (`minShares` / `minAmount`).
 * - `UnknownOutcome`: the outcome id is not `yes` or `no`.
 * - `TydVerificationFailed`: the TYD vault is not the pinned Yearn V3 clone (see {@link TydVerificationError}).
 * - `VaultShutdown`: TYD takes no deposits.
 * - `ExceededMaxDeposit` / `ExceededMaxRedeem`: the vault's deposit limit, or what it can pay out now.
 */
export type TrueoRefusalCode =
  | 'WrongChain' | 'NotAMarket' | 'UnknownMarketCode' | 'ForeignManager' | 'UnsupportedCollateral'
  | 'V1NotTradable' | 'UnknownHook' | 'PoolKeyMismatch' | 'PoolNotInitialized' | 'PoolPaused'
  | 'MarketPaused' | 'TradingClosed' | 'MarketFinalized' | 'MarketNotFinalized' | 'NothingToRedeem'
  | 'CancelledRedeemsAll' | 'AmountTooSmall' | 'TokenCapExceeded' | 'FeeAboveCap' | 'InsufficientLiquidity' | 'PriceMoved'
  | 'UnknownOutcome' | 'TydVerificationFailed' | 'VaultShutdown' | 'ExceededMaxDeposit' | 'ExceededMaxRedeem'

/** A refusal: the module stopped before any approval, signature or transaction. */
export class TrueoRefusalError extends TrueoError {
  declare readonly code: TrueoRefusalCode
  /** The market the refusal is about, when there is one. */
  readonly market: string | undefined
  /** What the check expected, when the refusal compares two values. */
  readonly expected: string | undefined
  /** What the check read instead. */
  readonly observed: string | undefined
  constructor(code: TrueoRefusalCode, message: string, details: { market?: string; expected?: string; observed?: string } = {}) {
    super(message, code)
    this.name = 'TrueoRefusalError'
    this.market = details.market
    this.expected = details.expected
    this.observed = details.observed
  }
}

/** Which identity check of the TYD vault failed. */
export type TydCheck = 'clone' | 'implementation' | 'apiVersion' | 'asset'

/**
 * What the read RPC reports at the TYD address is not the vault this module pins: the code is not
 * the EIP-1167 clone of the pinned Yearn VaultV3 implementation, that implementation's code hash
 * differs, or the vault answers another `apiVersion()` / `asset()`. Nothing is approved or sent.
 */
export class TydVerificationError extends TrueoRefusalError {
  /** The identity check that failed. */
  readonly check: TydCheck
  constructor(p: { vault: string; check: TydCheck; expected: string; observed: string }) {
    super('TydVerificationFailed', `${p.vault} failed the TYD ${p.check} check (expected ${p.expected}, got ${p.observed}): refusing to use it.`, { expected: p.expected, observed: p.observed })
    this.name = 'TydVerificationError'
    this.check = p.check
  }
}

/** `require` strings of the contracts the module calls → what they mean for a wallet. */
export const REVERT_STRINGS: Readonly<Record<string, string>> = Object.freeze({
  // OraclePausable (every market)
  'Manager paused.': 'The Trueo manager is paused',
  'Contract is paused': 'The market is paused',
  // OpenZeppelin ERC-20 4.x (YES / NO tokens)
  'ERC20: insufficient allowance': 'The market has no allowance to burn that many shares',
  'ERC20: burn amount exceeds balance': 'The account holds fewer shares than the amount',
  'ERC20: transfer amount exceeds balance': 'The balance is below the amount',
  'ERC20: transfer amount exceeds allowance': 'The allowance is below the amount',
  // Yearn VaultV3 3.0.4 (TYD)
  'exceed deposit limit': 'The deposit exceeds the vault’s deposit limit',
  'cannot deposit zero': 'Amount must be greater than 0',
  'cannot mint zero': 'Amount too small: it mints no TYD',
  'insufficient shares to redeem': 'Not enough TYD for this redemption',
  'no shares to redeem': 'Amount too small: it redeems nothing',
  'insufficient assets in vault': 'The vault cannot pay that much USDC out of its strategies right now',
  'too much loss': 'The redemption would realise a loss above max_loss (0)',
  'insufficient allowance': 'Insufficient allowance',
  'transfer failed': 'Token transfer failed (allowance or balance)',
})

/** Custom errors (signature → message); selectors are computed from the signatures. */
const CUSTOM_ERRORS: ReadonlyArray<[signature: string, message: string]> = [
  // TruthMarket / TruthMarketV2
  ['TokenCapExceeded()', 'The split would mint above the market’s cap for an outcome'],
  ['MarketNotInTradingPhase()', 'The market is not in its trading phase'],
  ['MarketNotFinalized()', 'The market’s result is not final yet'],
  ['MarketNotCanceled()', 'The market was not cancelled'],
  ['MarketFinalized()', 'The market is final: redeem instead'],
  ['InvalidOutcome(uint256)', 'The market has no YES / NO result to redeem against'],
  ['NoTokensToWithdraw()', 'The account holds no shares of this market'],
  ['BondsAlreadySettled()', 'The market’s bonds are already settled'],
  // TruthMarketHook and its swap validator
  ['PoolIsPaused(bytes32)', 'The hook has paused this pool'],
  ['TickOutOfBounds(int24,int24,int24)', 'The trade would move the price outside the bounds the swap validator allows'],
  // Uniswap v4 PoolManager / V4Quoter
  ['NotEnoughLiquidity(bytes32)', 'The pool cannot fill the whole trade'],
  ['PoolNotInitialized()', 'The pool is not initialized'],
  ['SwapAmountCannotBeZero()', 'Amount must be greater than 0'],
  // Universal Router / V4Router
  ['V4TooLittleReceived(uint256,uint256)', 'The price moved: the trade would return less than the minimum'],
  ['V4TooMuchRequested(uint256,uint256)', 'The trade would take more than the amount'],
  ['TransactionDeadlinePassed()', 'The trade’s deadline has passed'],
  ['CurrencyNotSettled()', 'The trade did not settle'],
  // Permit2
  ['AllowanceExpired(uint256)', 'The Permit2 allowance for the router has expired'],
  ['InsufficientAllowance(uint256)', 'The Permit2 allowance for the router is below the amount'],
  ['InvalidNonce()', 'The Permit2 nonce was already used'],
  ['SignatureExpired(uint256)', 'The Permit2 signature has expired'],
  ['InvalidSigner()', 'The Permit2 signature is not this account’s'],
  ['InvalidSignature()', 'The Permit2 signature is malformed'],
]
const SELECTORS: ReadonlyMap<string, { name: string; message: string }> = new Map(
  CUSTOM_ERRORS.map(([sig, message]) => [toFunctionSelector(sig).toLowerCase(), { name: sig.slice(0, sig.indexOf('(')), message }]),
)

/** Errors that only wrap another revert: the inner bytes are decoded instead. */
const EXECUTION_FAILED = toFunctionSelector('ExecutionFailed(uint256,bytes)').toLowerCase() // Universal Router
const WRAPPED_ERROR = toFunctionSelector('WrappedError(address,bytes4,bytes,bytes)').toLowerCase() // PoolManager around a hook
const UNEXPECTED_REVERT_BYTES = toFunctionSelector('UnexpectedRevertBytes(bytes)').toLowerCase() // V4Quoter

const ERROR_STRING_ABI = [{ type: 'error', name: 'Error', inputs: [{ type: 'string', name: 'message' }] }] as const
const PANIC_ABI = [{ type: 'error', name: 'Panic', inputs: [{ type: 'uint256', name: 'code' }] }] as const

/** Revert data → a sentence and, when the error is known, its name. Wrappers are opened (at most four deep). */
export function decodeTrueoRevert(data: Hex, depth = 0): { message: string; code?: string } {
  const selector = data.slice(0, 10).toLowerCase()
  const body = `0x${data.slice(10)}` as Hex
  if (depth < 4) {
    try {
      if (selector === EXECUTION_FAILED) return decodeTrueoRevert(decodeAbiParameters(parseAbiParameters('uint256, bytes'), body)[1], depth + 1)
      if (selector === WRAPPED_ERROR) return decodeTrueoRevert(decodeAbiParameters(parseAbiParameters('address, bytes4, bytes, bytes'), body)[2], depth + 1)
      if (selector === UNEXPECTED_REVERT_BYTES) return decodeTrueoRevert(decodeAbiParameters(parseAbiParameters('bytes'), body)[0], depth + 1)
    } catch { /* not the wrapper's shape: fall through to the generic answer */ }
  }
  if (selector === '0x08c379a0') {
    try {
      const text = String(decodeErrorResult({ abi: ERROR_STRING_ABI, data }).args?.[0] ?? '')
      const known = REVERT_STRINGS[text]
      return known ? { message: `${known} ("${text}")`, code: text } : { message: text || 'reverted' }
    } catch { /* fall through */ }
  }
  if (selector === '0x4e487b71') {
    try { return { message: `panic 0x${BigInt(decodeErrorResult({ abi: PANIC_ABI, data }).args?.[0] ?? 0).toString(16)}` } } catch { /* fall through */ }
  }
  const custom = SELECTORS.get(selector)
  if (custom) return { message: `${custom.message} (${custom.name})`, code: custom.name }
  return { message: selector.length === 10 ? `reverted with ${selector}` : 'reverted without a reason' }
}

/** The revert data inside a viem call failure, when the node returned any. */
export function revertDataOf(e: unknown): Hex | undefined {
  if (e instanceof BaseError) {
    const reverted = e.walk((err) => err instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null
    if (reverted?.raw) return reverted.raw
  }
  let cur: unknown = e
  for (let i = 0; i < 8 && cur && typeof cur === 'object'; i++) {
    const bag = cur as { data?: unknown; cause?: unknown }
    if (typeof bag.data === 'string' && isHex(bag.data)) return bag.data
    if (bag.data && typeof bag.data === 'object' && typeof (bag.data as { data?: unknown }).data === 'string') return (bag.data as { data: Hex }).data
    cur = bag.cause
  }
  return undefined
}

/** A viem call failure → `TrueoError` when it is a revert; anything else (network, RPC) is rethrown as it is. */
export function toTrueoError(e: unknown, action: string): never {
  const data = revertDataOf(e)
  if (data && data !== '0x') {
    const { message, code } = decodeTrueoRevert(data)
    throw new TrueoError(`${action} would revert: ${message}`, code)
  }
  const text = e instanceof BaseError ? e.shortMessage || e.message : e instanceof Error ? e.message : String(e)
  if (/revert|execution reverted/i.test(text)) throw new TrueoError(`${action} would revert: ${text.split('\n')[0]}`)
  throw e
}
