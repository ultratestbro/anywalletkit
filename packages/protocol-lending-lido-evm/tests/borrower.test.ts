// The borrower side on the fake chain: collateral, the activation timer, borrow, repay, and what each call sends.
import { describe, expect, it } from 'vitest'
import { ReadOnlyAccountError } from '@anywalletkit/core'
import { decodeFunctionData, type Hex } from 'viem'
import { CORE_ABI, ERC20_ABI } from '../src/abi.js'
import { LidoLendError } from '../src/index.js'
import { ADDR } from './fake-chain.js'
import { E18, PARAMS, USER, act, makeWorld } from './fixture.js'

const decoded = (abi: readonly unknown[], data: Hex) => decodeFunctionData({ abi, data } as never) as { functionName: string; args: readonly unknown[] }

describe('borrower', () => {
  it('the whole path: collateral in, wait for activation, borrow, repay everything, collateral out', async () => {
    const { lend, chain, account } = makeWorld()
    // 1. Collateral: an exact approval to the core, then supplyCollateral.
    const cq = await lend.quoteSupplyCollateral({ amount: 20n * E18 })
    expect(cq).toMatchObject({ amount: 20n * E18, bucket: 'activating', restartsTimer: false, approvals: 1, proven: 'simulated', warnings: [] })
    expect(cq.delay).toBeGreaterThanOrEqual(7200n)
    const supplied = await lend.supplyCollateral({ token: ADDR.wsteth, amount: 20n * E18 })
    expect(decoded(ERC20_ABI, account.sent[0]!.data)).toMatchObject({ functionName: 'approve', args: [ADDR.core, 20n * E18] })
    expect(account.sent[1]!.to).toBe(ADDR.core)
    expect(decoded(CORE_ABI, account.sent[1]!.data)).toMatchObject({ functionName: 'supplyCollateral', args: [PARAMS, 20n * E18, USER, '0x'] })
    expect(supplied.bucket).toBe('activating')
    expect(chain.allowance('wsteth', USER, ADDR.core)).toBe(0n)
    let p = await lend.getBorrowPosition()
    expect(p).toMatchObject({ collateral: 20n * E18, active: 0n, activating: 20n * E18, dust: 0n, maturity: 'waiting-time', maxBorrow: 0n })
    expect(p.unlockTime).toBe(chain.activation(USER).start + chain.activation(USER).delay)

    // 2. The delay passes and the guardians scan past it: the collateral is active for the module
    //    although the controller still stores it as activating.
    act.mature(chain)
    p = await lend.getBorrowPosition()
    expect(p).toMatchObject({ active: 20n * E18, activating: 0n, maturity: 'matured' })
    expect(p.stored).toEqual({ active: 0n, activating: 20n * E18, dust: 0n })
    expect(p.maxBorrow).toBeGreaterThan(24n * E18)

    // 3. Borrow.
    account.sent.length = 0
    const bq = await lend.quoteBorrow({ amount: 10n * E18 })
    expect(bq.healthAfter).toBeCloseTo(2.4527, 3)
    expect(bq.ltvAfter).toBeCloseTo(0.39955, 4)
    const borrowed = await lend.borrow({ amount: 10n * E18 })
    expect(decoded(CORE_ABI, account.sent[0]!.data)).toMatchObject({ functionName: 'borrow', args: [PARAMS, 10n * E18, 0n, USER, USER] })
    // The core rounds the new borrow shares up, and their value up again: a wei above the amount at most.
    expect(borrowed.debtAfter - 10n * E18 === 0n || borrowed.debtAfter - 10n * E18 === 1n).toBe(true)
    expect(chain.balance('weth', USER)).toBe(110n * E18)
    p = await lend.getBorrowPosition()
    expect(p.debt).toBeGreaterThanOrEqual(10n * E18)
    expect(p.stored.activating).toBe(0n) // the borrow applied the maturity on chain

    // 4. Repay everything: approval for the debt plus an hour of interest, repay by shares, then the rest of the allowance revoked.
    chain.advance(86_400n)
    account.sent.length = 0
    const rq = await lend.quoteRepay({ amount: 'max' })
    expect(rq).toMatchObject({ approvals: 1, revokes: 1, proven: 'simulated', warnings: [] })
    expect(rq.debt).toBeGreaterThan(10n * E18)
    const shares = chain.position(USER).borrowShares
    const repaid = await lend.repay({ amount: 'max' })
    expect(account.sent).toHaveLength(3)
    const approve = decoded(ERC20_ABI, account.sent[0]!.data)
    expect(approve).toMatchObject({ functionName: 'approve' })
    expect(approve.args[0]).toBe(ADDR.core)
    expect(approve.args[1] as bigint).toBeGreaterThan(rq.debt)
    expect(decoded(CORE_ABI, account.sent[1]!.data)).toMatchObject({ functionName: 'repay', args: [PARAMS, 0n, shares, USER, '0x'] })
    expect(decoded(ERC20_ABI, account.sent[2]!.data)).toMatchObject({ functionName: 'approve', args: [ADDR.core, 0n] })
    expect(repaid.revokeHash).toBeDefined()
    expect(chain.position(USER).borrowShares).toBe(0n)
    expect(chain.allowance('weth', USER, ADDR.core)).toBe(0n)

    // 5. Collateral out: everything, now that there is no debt.
    account.sent.length = 0
    const wq = await lend.quoteWithdrawCollateral({ amount: 'max' })
    expect(wq).toMatchObject({ amount: 20n * E18, inactiveCleared: 0n, healthAfter: Number.POSITIVE_INFINITY, ltvAfter: 0 })
    await lend.withdrawCollateral({ amount: 'max' })
    expect(decoded(CORE_ABI, account.sent[0]!.data)).toMatchObject({ functionName: 'withdrawCollateral', args: [PARAMS, 20n * E18, USER, USER] })
    expect(chain.balance('wsteth', USER)).toBe(100n * E18)
  })

  it('repay of an amount is exact: approval and repayment of that amount, no revoke', async () => {
    const { lend, chain, account } = makeWorld()
    await lend.supplyCollateral({ amount: 20n * E18 })
    act.mature(chain)
    await lend.borrow({ amount: 10n * E18 })
    account.sent.length = 0
    expect(await lend.quoteRepay({ amount: 4n * E18 })).toMatchObject({ repaid: 4n * E18, approvals: 1, revokes: 0, proven: 'simulated' })
    const res = await lend.repay({ amount: 4n * E18 })
    expect(account.sent).toHaveLength(2)
    expect(decoded(ERC20_ABI, account.sent[0]!.data)).toMatchObject({ functionName: 'approve', args: [ADDR.core, 4n * E18] })
    expect(decoded(CORE_ABI, account.sent[1]!.data)).toMatchObject({ functionName: 'repay', args: [PARAMS, 4n * E18, 0n, USER, '0x'] })
    expect(res.revokeHash).toBeUndefined()
    expect(chain.allowance('weth', USER, ADDR.core)).toBe(0n)
    expect((await lend.getBorrowPosition()).debt).toBeLessThan(6n * E18 + E18 / 1000n)
  })

  it('repay max: when the revoke cannot be sent the repayment still returns its hash, with a warning', async () => {
    const { lend, chain, account } = makeWorld()
    await lend.supplyCollateral({ amount: 20n * E18 })
    act.mature(chain)
    await lend.borrow({ amount: 10n * E18 })
    const send = account.sendTransaction.bind(account)
    let n = 0
    account.sendTransaction = async (tx) => { if (++n === 3) throw new Error('user closed the wallet'); return send(tx) }
    const res = await lend.repay({ amount: 'max' })
    expect(res.hash).toBeDefined()
    expect(res.revokeHash).toBeUndefined()
    expect(res.warnings.join(' ')).toMatch(/could not be set back to 0 \(user closed the wallet\)/)
    expect(chain.position(USER).borrowShares).toBe(0n)
  })

  it('supplyCollateral under the activation threshold is held as dust, and the next deposit must resolve it', async () => {
    const { lend, chain } = makeWorld()
    const q = await lend.quoteSupplyCollateral({ amount: 2n * E18 })
    expect(q).toMatchObject({ bucket: 'dust', delay: null, unlockTime: null, restartsTimer: false })
    expect(q.warnings.join(' ')).toMatch(/held as dust/)
    await lend.supplyCollateral({ amount: 2n * E18 })
    expect(await lend.getBorrowPosition()).toMatchObject({ collateral: 2n * E18, dust: 2n * E18, active: 0n, activating: 0n, maturity: 'none', minWithdrawCollateral: 2n * E18, maxWithdrawCollateral: 2n * E18 })
    // 8 more brings the position to the threshold: dust and deposit enter the timer together.
    expect(await lend.getActivationDelay(8n * E18)).toMatchObject({ bucket: 'activating' })
    await lend.supplyCollateral({ amount: 8n * E18 })
    expect(chain.activation(USER)).toMatchObject({ dust: 0n, activating: 10n * E18 })
  })

  it('a top-up restarts the timer of collateral that is still activating, and the quote says so', async () => {
    const { lend, chain } = makeWorld()
    await lend.supplyCollateral({ amount: 20n * E18 })
    chain.advance(3600n)
    const first = (await lend.getBorrowPosition()).unlockTime!
    const q = await lend.quoteSupplyCollateral({ amount: 15n * E18 })
    expect(q).toMatchObject({ bucket: 'activating', restartsTimer: true })
    expect(q.unlockTime!).toBeGreaterThan(first)
    expect(q.warnings.join(' ')).toMatch(/restarts the activation timer of the 20000000000000000000/)
    await lend.supplyCollateral({ amount: 15n * E18 })
    const after = await lend.getBorrowPosition()
    expect(after.activating).toBe(35n * E18)
    // The estimate was made one block before the deposit was mined.
    expect(after.unlockTime! - q.unlockTime!).toBeLessThanOrEqual(36n)
  })

  it('a top-up under the activation threshold is held as dust whatever the position already holds', async () => {
    const { lend, chain } = makeWorld()
    await lend.supplyCollateral({ amount: 20n * E18 })
    act.mature(chain)
    await lend.borrow({ amount: E18 })
    // 20 wstETH are active; 5 more do not join them: the controller compares only the deposit plus the dust with the threshold.
    expect(await lend.quoteSupplyCollateral({ amount: 5n * E18 })).toMatchObject({ bucket: 'dust', restartsTimer: false })
    await lend.supplyCollateral({ amount: 5n * E18 })
    expect(chain.activation(USER)).toMatchObject({ dust: 5n * E18, activating: 0n })
    expect(await lend.getBorrowPosition()).toMatchObject({ collateral: 25n * E18, active: 20n * E18, dust: 5n * E18 })
  })

  it('withdrawCollateral with debt keeps what the debt needs: max leaves the larger of the threshold and the cover', async () => {
    const { lend, chain } = makeWorld()
    await lend.supplyCollateral({ amount: 40n * E18 })
    act.mature(chain)
    await lend.borrow({ amount: 10n * E18 })
    const p = await lend.getBorrowPosition()
    // 10 WETH of debt needs about 8.15 wstETH at 98 %, under the 10 wstETH threshold: the threshold binds.
    expect(p.maxWithdrawCollateral).toBe(30n * E18)
    const q = await lend.quoteWithdrawCollateral({ amount: 'max' })
    expect(q.amount).toBe(30n * E18)
    expect(q.healthAfter).toBeCloseTo(1.2264, 3)
    await lend.withdrawCollateral({ amount: 'max' })
    expect(chain.position(USER).collateral).toBe(10n * E18)
  })

  it('borrow and withdrawCollateral: quote and write both run the call in eth_call first, and a revert stops them with nothing sent', async () => {
    const { lend, chain, account } = makeWorld()
    await lend.supplyCollateral({ amount: 40n * E18 })
    act.mature(chain)
    await lend.borrow({ amount: 5n * E18 })
    account.sent.length = 0
    chain.revertOn.add(`${ADDR.core.toLowerCase()}:borrow`) // refusals no rule of the module foresees
    chain.revertOn.add(`${ADDR.core.toLowerCase()}:withdrawCollateral`)
    await expect(lend.quoteBorrow({ amount: E18 })).rejects.toThrow(/^The borrow would revert without a reason/)
    await expect(lend.borrow({ amount: E18 })).rejects.toThrow(/^The borrow would revert without a reason/)
    await expect(lend.quoteWithdrawCollateral({ amount: E18 })).rejects.toThrow(/^The collateral withdrawal would revert without a reason/)
    await expect(lend.withdrawCollateral({ amount: E18 })).rejects.toThrow(/^The collateral withdrawal would revert without a reason/)
    expect(account.sent).toHaveLength(0)
  })

  it('a read-only account quotes, and every borrower write refuses before anything is read', async () => {
    const { chain, make, account } = makeWorld()
    const ro = make(account.toReadOnlyAccount())
    await ro.quoteSupplyCollateral({ amount: 20n * E18 })
    chain.requests.length = 0
    for (const write of [() => ro.supplyCollateral({ amount: E18 }), () => ro.withdrawCollateral({ amount: E18 }), () => ro.borrow({ amount: E18 }), () => ro.repay({ amount: E18 })]) await expect(write()).rejects.toBeInstanceOf(ReadOnlyAccountError)
    expect(chain.requests).toHaveLength(0)
  })

  it('amounts must be positive base-unit integers', async () => {
    const { lend } = makeWorld()
    for (const bad of [0n, -1n, 1.5, '5', undefined, null]) {
      for (const run of [() => lend.quoteSupplyCollateral({ amount: bad as never }), () => lend.quoteWithdrawCollateral({ amount: bad as never }), () => lend.quoteBorrow({ amount: bad as never }), () => lend.quoteRepay({ amount: bad as never })]) {
        await expect(run()).rejects.toBeInstanceOf(LidoLendError)
      }
    }
  })
})
