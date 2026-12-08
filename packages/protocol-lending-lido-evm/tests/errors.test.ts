// Reverts of the contracts the module calls, turned into sentences and names.
import { describe, expect, it } from 'vitest'
import { BaseError, encodeAbiParameters, encodeErrorResult, parseAbi, toFunctionSelector, type Hex } from 'viem'
import { KNOWN_CONTRACT_ERRORS, LidoLendError, LidoLendRefusalError, REVERT_STRINGS, decodeLidoLendRevert, describePinIssue, revertDataOf } from '../src/index.js'
import { toLidoLendError } from '../src/errors.js'

const custom = (signature: string, types: string[] = [], values: unknown[] = []): Hex => `${toFunctionSelector(signature)}${encodeAbiParameters(types.map((type) => ({ type })), values).slice(2)}` as Hex
const errorString = (message: string): Hex => encodeErrorResult({ abi: parseAbi(['error Error(string)']), errorName: 'Error', args: [message] })

describe('decodeLidoLendRevert', () => {
  it('names the controller\'s, the vault\'s and OpenZeppelin\'s custom errors, with or without arguments', () => {
    expect(decodeLidoLendRevert(custom('ResumedExpected()'))).toEqual({ message: 'The market is paused (ResumedExpected)', code: 'ResumedExpected' })
    expect(decodeLidoLendRevert(custom('DepositTooSmall(uint256,uint256)', ['uint256', 'uint256'], [1n, 2n])).code).toBe('DepositTooSmall')
    expect(decodeLidoLendRevert(custom('InactiveCollateralNotCleared(uint256,uint256)', ['uint256', 'uint256'], [1n, 2n])).code).toBe('InactiveCollateralNotCleared')
    expect(decodeLidoLendRevert(custom('ERC4626ExceededMaxWithdraw(address,uint256,uint256)', ['address', 'uint256', 'uint256'], ['0x000000000000000000000000000000000000dEaD', 5n, 3n]))).toMatchObject({ code: 'ERC4626ExceededMaxWithdraw' })
    expect(decodeLidoLendRevert(custom('SafeERC20FailedOperation(address)', ['address'], ['0x000000000000000000000000000000000000dEaD'])).message).toMatch(/allowance or balance/)
  })

  it('knows every error the controller raises on a user\'s action and every one the vault raises', () => {
    for (const name of [
      'ResumedExpected', 'MarketIsFrozen', 'AddressBanned', 'SupplyCapExceeded', 'InsufficientActiveCollateral', 'ZeroBorrowAssets', 'BorrowShareRateExceeded', 'PositionAccountingMismatch',
      'SettlementBadDebt', 'SettlementExceedsAllowed', 'SettlementExceedsSettleableSupply', 'DepositTooSmall', 'DustNotResolved', 'InactiveCollateralNotCleared', 'ActivatingCollateralLocked',
      'ZeroShares', 'ZeroSharesMinted', 'ZeroCoreSupplySharesMinted', 'ZeroMorphoSupplyShares', 'NothingSettled', 'ExceededBalance',
      'ERC4626ExceededMaxDeposit', 'ERC4626ExceededMaxMint', 'ERC4626ExceededMaxWithdraw', 'ERC4626ExceededMaxRedeem', 'ERC20InsufficientBalance', 'ERC20InsufficientAllowance', 'SafeERC20FailedOperation',
    ]) expect(KNOWN_CONTRACT_ERRORS, name).toContain(name)
    expect(new Set(KNOWN_CONTRACT_ERRORS).size).toBe(KNOWN_CONTRACT_ERRORS.length)
  })

  it('translates the core\'s require strings and keeps the string as the code', () => {
    expect(decodeLidoLendRevert(errorString('insufficient liquidity'))).toEqual({ message: 'The market does not hold that much of the loan token right now ("insufficient liquidity")', code: 'insufficient liquidity' })
    expect(decodeLidoLendRevert(errorString('transferFrom reverted')).message).toMatch(/could not pull the tokens/)
    for (const text of ['insufficient collateral', 'insufficient liquidity', 'unauthorized', 'zero assets', 'transferFrom reverted', 'settlement disabled', 'settlement slice too small']) expect(REVERT_STRINGS[text], text).toBeDefined()
    expect(decodeLidoLendRevert(errorString('something new'))).toEqual({ message: 'something new' })
  })

  it('a panic, an unknown selector and empty data stay honest', () => {
    expect(decodeLidoLendRevert(encodeErrorResult({ abi: parseAbi(['error Panic(uint256)']), errorName: 'Panic', args: [0x11n] }))).toEqual({ message: 'panic 0x11' })
    expect(decodeLidoLendRevert('0xdeadbeef')).toEqual({ message: 'reverted with 0xdeadbeef' })
    expect(decodeLidoLendRevert('0x')).toEqual({ message: 'reverted without a reason' })
  })
})

describe('toLidoLendError', () => {
  const thrown = (e: unknown): unknown => { try { toLidoLendError(e, 'The deposit') } catch (x) { return x } }

  it('a revert with data becomes a LidoLendError that names the action and the error', () => {
    const e = thrown(Object.assign(new Error('execution reverted'), { code: 3, data: custom('MarketIsFrozen()') })) as LidoLendError
    expect(e).toBeInstanceOf(LidoLendError)
    expect(e).not.toBeInstanceOf(LidoLendRefusalError)
    expect(e.code).toBe('MarketIsFrozen')
    expect(e.message).toMatch(/^The deposit would revert: The market is frozen/)
  })

  it('revert data nested in a wallet\'s or a node\'s error is found', () => {
    const data = custom('AddressBanned()')
    expect(revertDataOf({ cause: { data: { data } } })).toBe(data)
    expect(revertDataOf({ cause: { cause: { data } } })).toBe(data)
    expect(revertDataOf(new Error('nope'))).toBeUndefined()
    expect((thrown({ cause: { data: { data } } }) as LidoLendError).code).toBe('AddressBanned')
  })

  it('a revert without data says so; a network failure is rethrown as it is', () => {
    expect((thrown(Object.assign(new Error('execution reverted'), { data: '0x' })) as Error).message).toBe('The deposit would revert without a reason')
    expect((thrown(new Error('execution reverted: out of gas')) as Error).message).toBe('The deposit would revert: execution reverted: out of gas')
    const network = new Error('fetch failed')
    expect(thrown(network)).toBe(network)
    const viemError = new BaseError('HTTP request failed.')
    expect(thrown(viemError)).toBe(viemError)
  })
})

describe('pin issues', () => {
  it('describePinIssue is one sentence with both values', () => {
    expect(describePinIssue({ check: 'implementation', contract: 'core 0x01', what: 'the implementation', expected: '0xaa', observed: '0xbb' })).toBe('the implementation of core 0x01 is 0xbb, not the pinned 0xaa (implementation)')
  })
})
