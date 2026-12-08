// Refusals the module makes itself, each with a name an app can branch on, and the reverts of
// the contracts it calls turned into readable errors: the controller's and the vault's custom
// errors, the core's `require` strings, OpenZeppelin's ERC-20 / ERC-4626 errors.
import { BaseError, ContractFunctionRevertedError, decodeErrorResult, isHex, toFunctionSelector, type Hex } from 'viem'

/** Every error this module throws on purpose. `code` names the cause when there is one. */
export class LidoLendError extends Error {
  /** Machine-readable cause: a {@link LidoLendRefusalCode}, or the name of the contract error that would revert the call. */
  readonly code: string | undefined
  constructor(message: string, code?: string) {
    super(message)
    this.name = 'LidoLendError'
    this.code = code
  }
}

/**
 * Why the module refused before anything was approved, signed or sent:
 * - `WrongChain`: the account or the read RPC is not on the market's chain.
 * - `UnknownMarket`: the `market` key is not a shipped preset, or the custom deployment is not usable.
 * - `PinMismatch`: the chain reports something other than a pin (a proxy's code, the implementation behind
 *   it, that implementation's code, the rate model, the market's parameters or wiring, the oracle's rate).
 *   Refuses `supply`, `supplyCollateral` and `borrow`; exits go on with a warning. See {@link LidoLendPinIssue}.
 * - `WrongToken`: the `token` given is not the market's loan token (collateral token for the collateral calls).
 * - `Unsupported`: an option this version does not act on (`onBehalfOf` / `to` other than the account).
 * - `MarketPaused`: the controller is paused; every action reverts until it resumes.
 * - `MarketFrozen`: the market is frozen: no new borrowing, and no collateral withdrawal while debt remains.
 * - `AddressBanned`: the guardians have banned the account from borrowing.
 * - `SupplyCapExceeded`: the deposit would push the market above its supply cap.
 * - `AmountTooSmall`: the amount mints or pays nothing after rounding.
 * - `ExceedsWithdrawable`: more than the market's free liquidity can pay now; `withdrawable` says how much
 *   can leave, and the rest can only leave through `fallbackExit`.
 * - `NothingToExit`: a fallback exit that would burn no shares.
 * - `BadDebt`: the riskiest borrower's debt exceeds its collateral, which blocks every settlement.
 * - `FloorNotMet`: the fallback exit's proof pays less WETH, or burns fewer shares, than the caller's floors.
 * - `ValueShortfall`: the fallback exit's proof pays less, at the oracle rate, than the burned shares are worth.
 * - `DepositTooSmall`: a collateral deposit under the controller's minimum.
 * - `DustNotResolved`: a deposit onto collateral held as dust that still does not reach the activation threshold.
 * - `CollateralNotMatured`: the borrow needs collateral that is still activating.
 * - `BelowActivationFloor`: with debt, the active collateral must stay at or above the activation threshold;
 *   below it nothing can be borrowed.
 * - `InsufficientCollateral`: the active collateral does not cover the debt at the market's LLTV.
 * - `InsufficientLiquidity`: the market does not hold that much of the loan token right now.
 * - `InactiveCollateralNotCleared`: a withdrawal must take all collateral that is not active yet, or (while
 *   the activating lock runs) none of it.
 * - `ActivatingCollateralLocked`: the activating lock still runs; only active collateral can leave.
 * - `NoPosition`: nothing to withdraw or repay.
 * - `ExceedsDebt`: a repayment above the debt (use `'max'`).
 */
export type LidoLendRefusalCode =
  | 'WrongChain' | 'UnknownMarket' | 'PinMismatch' | 'WrongToken' | 'Unsupported'
  | 'MarketPaused' | 'MarketFrozen' | 'AddressBanned' | 'SupplyCapExceeded' | 'AmountTooSmall'
  | 'ExceedsWithdrawable' | 'NothingToExit' | 'BadDebt' | 'FloorNotMet' | 'ValueShortfall'
  | 'DepositTooSmall' | 'DustNotResolved' | 'CollateralNotMatured' | 'BelowActivationFloor' | 'InsufficientCollateral'
  | 'InsufficientLiquidity' | 'InactiveCollateralNotCleared' | 'ActivatingCollateralLocked' | 'NoPosition' | 'ExceedsDebt'

/** Numbers and names a refusal carries, all optional; amounts in base units, times in Unix seconds. */
export interface LidoLendRefusalDetails {
  /** What the check expected, when it compares two values. */
  expected?: string
  /** What it read instead. */
  observed?: string
  /** The limit the amount broke (a minimum or a maximum, per the code). */
  limit?: bigint
  /** The amount asked for. */
  requested?: bigint
  /** `ExceedsWithdrawable`: loan tokens that can be withdrawn now. */
  withdrawable?: bigint
  /** `ExceedsWithdrawable`: the method that can exit the rest. */
  alternative?: 'fallbackExit'
  /** `MarketPaused`: when the pause ends; `CollateralNotMatured`: when the collateral unlocks. Absent when unknown or never. */
  until?: bigint
  /** `PinMismatch`: every difference found. */
  issues?: readonly LidoLendPinIssue[]
}

/** A refusal: the module stopped before any approval, signature or transaction. */
export class LidoLendRefusalError extends LidoLendError {
  declare readonly code: LidoLendRefusalCode
  readonly expected: string | undefined
  readonly observed: string | undefined
  readonly limit: bigint | undefined
  readonly requested: bigint | undefined
  readonly withdrawable: bigint | undefined
  readonly alternative: 'fallbackExit' | undefined
  readonly until: bigint | undefined
  readonly issues: readonly LidoLendPinIssue[] | undefined
  constructor(code: LidoLendRefusalCode, message: string, details: LidoLendRefusalDetails = {}) {
    super(message, code)
    this.name = 'LidoLendRefusalError'
    this.expected = details.expected
    this.observed = details.observed
    this.limit = details.limit
    this.requested = details.requested
    this.withdrawable = details.withdrawable
    this.alternative = details.alternative
    this.until = details.until
    this.issues = details.issues
  }
}

/** Which comparison with a pin failed. */
export type LidoLendPinCheck =
  /** The proxy's own runtime code is not the pinned proxy code. */
  | 'proxy-code'
  /** The proxy's EIP-1967 implementation slot names another implementation (an upgrade). */
  | 'implementation'
  /** The implementation's runtime code is not the pinned one. */
  | 'implementation-code'
  /** The rate router names another model for the market. */
  | 'rate-model'
  /** The rate model's runtime code is not the pinned one. */
  | 'rate-model-code'
  /** `core.idToMarketParams(id)` is not the pinned parameters. */
  | 'market-params'
  /** `core.marketController(id)` is not the pinned controller. */
  | 'market-controller'
  /** `core.isSettlementEnabled(id)` is false. */
  | 'settlement'
  /** The vault's core, market id, controller or asset is not the pinned one. */
  | 'vault-wiring'
  /** The controller's core, market id or guardian registry is not the pinned one. */
  | 'controller-wiring'
  /** The rate router's core is not the pinned one. */
  | 'irm-wiring'
  /** The oracle reads another token than the collateral. */
  | 'oracle-wiring'
  /** The oracle's price is zero or is not the rate the collateral token reports. */
  | 'oracle-price'

/** One difference between what the chain reports and what the module pins. */
export interface LidoLendPinIssue {
  check: LidoLendPinCheck
  /** The contract the check is about. */
  contract: string
  /** What was read, as `name()` or a role. */
  what: string
  expected: string
  observed: string
}

/** One sentence per issue, for messages and warnings. */
export const describePinIssue = (i: LidoLendPinIssue): string => `${i.what} of ${i.contract} is ${i.observed}, not the pinned ${i.expected} (${i.check})`

/** `require` strings of the core → what they mean for a wallet. */
export const REVERT_STRINGS: Readonly<Record<string, string>> = Object.freeze({
  'insufficient collateral': 'The collateral would not cover the debt at the market’s LLTV',
  'insufficient liquidity': 'The market does not hold that much of the loan token right now',
  'market not created': 'The market does not exist on the core',
  'inconsistent input': 'Exactly one of assets and shares must be zero',
  'zero assets': 'Amount must be greater than 0',
  'zero address': 'An address argument is the zero address',
  unauthorized: 'The account is not authorized to manage this position',
  'transfer reverted': 'The token transfer out of the core reverted',
  'transfer returned false': 'The token transfer out of the core failed',
  'transferFrom reverted': 'The core could not pull the tokens (allowance or balance)',
  'transferFrom returned false': 'The core could not pull the tokens (allowance or balance)',
  'max uint128 exceeded': 'The amount is too large',
  'settlement disabled': 'Settlement is not enabled on this market',
  'settlement exceeds supply': 'The settlement would burn more supply than the vault holds',
  'settlement slice too small': 'The settlement cut is too small to seize any collateral',
  'settlement exceeds collateral': 'The settlement would seize more collateral than the borrower has',
  'settlement exceeds debt': 'The settlement would cancel more debt than the borrower has',
  'hook reentrancy': 'The core was re-entered during a controller hook',
})

/** Custom errors (signature → message); selectors are computed from the signatures. */
const CUSTOM_ERRORS: ReadonlyArray<readonly [signature: string, message: string]> = [
  // Controller: pause, freeze, bans, cap
  ['ResumedExpected()', 'The market is paused'],
  ['MarketIsFrozen()', 'The market is frozen: no new borrowing, and no collateral withdrawal while debt remains'],
  ['AddressBanned()', 'The guardians have banned this address from borrowing'],
  ['SupplyCapExceeded(uint256,uint256)', 'The deposit would push the market above its supply cap'],
  ['InsufficientActiveCollateral()', 'The active (matured) collateral does not cover the debt at the market’s LLTV'],
  ['ZeroBorrowAssets()', 'The borrow rounds to zero assets'],
  ['BorrowShareRateExceeded()', 'The action would push the market’s borrow-share rate over its ceiling'],
  ['PositionAccountingMismatch()', 'The amount exceeds the position (more shares or collateral than it holds)'],
  ['SettlementBadDebt()', 'The riskiest borrower has bad debt, which blocks settlement'],
  ['SettlementExceedsAllowed()', 'The settlement cut exceeds what the policy allows'],
  ['SettlementExceedsSettleableSupply()', 'The settlement cut exceeds the lender’s illiquid supply'],
  ['Unauthorized()', 'The caller is not allowed to do this'],
  ['InvalidMarketId()', 'The controller is not bound to this market'],
  ['UnknownHookEvent()', 'The controller does not know this action'],
  // Controller: collateral activation
  ['DepositTooSmall(uint256,uint256)', 'The collateral deposit is under the minimum deposit'],
  ['DustNotResolved(uint256,uint256,uint256)', 'A deposit onto collateral held as dust must bring it to the activation threshold'],
  ['InactiveCollateralNotCleared(uint256,uint256)', 'A withdrawal must take all of the collateral that is not active yet'],
  ['ActivatingCollateralLocked(uint256,uint256)', 'The activating collateral is still locked'],
  // Vault
  ['ZeroShares()', 'Amount must be greater than 0'],
  ['ZeroAddress()', 'An address argument is the zero address'],
  ['ZeroSharesMinted(uint256)', 'Amount too small: it mints no vault shares'],
  ['ZeroCoreSupplySharesMinted(uint256)', 'Amount too small: it mints no supply shares on the core'],
  ['ZeroMorphoSupplyShares()', 'The shares left to settle are worth no supply shares on the core'],
  ['NothingSettled()', 'The exit would burn no shares: no liquidity and no settlement is available'],
  ['ExceededBalance(address,uint256,uint256)', 'The account holds fewer vault shares than the amount'],
  // OpenZeppelin ERC-4626 / ERC-20 / SafeERC20 (the vault)
  ['ERC4626ExceededMaxDeposit(address,uint256,uint256)', 'The deposit exceeds what the market accepts now (supply cap, or paused)'],
  ['ERC4626ExceededMaxMint(address,uint256,uint256)', 'The deposit exceeds what the market accepts now (supply cap, or paused)'],
  ['ERC4626ExceededMaxWithdraw(address,uint256,uint256)', 'The withdrawal exceeds what the market’s liquidity can pay now'],
  ['ERC4626ExceededMaxRedeem(address,uint256,uint256)', 'The redemption exceeds what the market’s liquidity can pay now'],
  ['ERC20InsufficientBalance(address,uint256,uint256)', 'The balance is below the amount'],
  ['ERC20InsufficientAllowance(address,uint256,uint256)', 'The allowance is below the amount'],
  ['SafeERC20FailedOperation(address)', 'The token transfer failed (allowance or balance)'],
]
const SELECTORS: ReadonlyMap<string, { name: string; message: string }> = new Map(
  CUSTOM_ERRORS.map(([sig, message]) => [toFunctionSelector(sig).toLowerCase(), { name: sig.slice(0, sig.indexOf('(')), message }]),
)
/** Names of the contract errors the module decodes. */
export const KNOWN_CONTRACT_ERRORS: readonly string[] = Object.freeze(CUSTOM_ERRORS.map(([sig]) => sig.slice(0, sig.indexOf('('))))

const ERROR_STRING_ABI = [{ type: 'error', name: 'Error', inputs: [{ type: 'string', name: 'message' }] }] as const
const PANIC_ABI = [{ type: 'error', name: 'Panic', inputs: [{ type: 'uint256', name: 'code' }] }] as const

/** Revert data → a sentence and, when the error is known, its name. */
export function decodeLidoLendRevert(data: Hex): { message: string; code?: string } {
  const selector = data.slice(0, 10).toLowerCase()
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

/** A viem call failure → `LidoLendError` when it is a revert; anything else (network, RPC) is rethrown as it is. */
export function toLidoLendError(e: unknown, action: string): never {
  const data = revertDataOf(e)
  if (data && data !== '0x') {
    const { message, code } = decodeLidoLendRevert(data)
    throw new LidoLendError(`${action} would revert: ${message}`, code)
  }
  const text = e instanceof BaseError ? e.shortMessage || e.message : e instanceof Error ? e.message : String(e)
  if (data === '0x' || /revert|execution reverted/i.test(text)) throw new LidoLendError(`${action} would revert${data === '0x' ? ' without a reason' : `: ${text.split('\n')[0]}`}`)
  throw e
}
