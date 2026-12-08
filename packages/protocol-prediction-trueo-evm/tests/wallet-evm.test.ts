// The permit as a real `wallet-evm` account signs it. The other tests sign with a viem key; an
// app signs through `WalletAccountEvm.signTypedData`, which hashes the typed data itself. Here an
// account derived from a throwaway seed (made for the run, never stored) signs the module's
// permit, and the fake Permit2, which computes its digest by hand, must recover that account.
import { describe, expect, it } from 'vitest'
import { recoverAddress, type Hex } from 'viem'
import { getRandomSeedPhrase } from '@anywalletkit/core'
import { createMockAccount } from '@anywalletkit/conformance'
import { ChainMismatchError, WalletManagerEvm, describeTypedData, permit2KnownSpender, typedDataHash } from '@anywalletkit/wallet-evm'
import { TRUEO_LEGACY_ROUTER, TRUEO_UNISWAP, TYD, TrueoPredictionProtocolEvm, decodeTrade, permitFor, permitTypedData } from '../src/index.js'
import { E6, FakeTrueo, M, NOW, permit2Digest } from './fake-trueo.js'

describe('a wallet-evm account', () => {
  it('signs the permit Permit2 checks', async () => {
    const manager = new WalletManagerEvm(getRandomSeedPhrase(12), { chainId: 8453 })
    const account = await manager.getAccount(0)
    const permit = permitFor({ token: TYD, amount: 5n * E6, nonce: 3, deadline: NOW + 600n })
    const typed = permitTypedData(permit)
    // wallet-evm's own hash of the typed data is Permit2's digest, and its signature recovers to the account.
    expect(typedDataHash(typed)).toBe(permit2Digest(8453, permit))
    const signature = await account.signTypedData(typed)
    expect(await recoverAddress({ hash: permit2Digest(8453, permit), signature: signature as Hex })).toBe(await account.getAddress())
    manager.dispose()
  })

  it('buys on the fake chain with its signature: the router accepts the permit', async () => {
    const manager = new WalletManagerEvm(getRandomSeedPhrase(12), { chainId: 8453 })
    const real = await manager.getAccount(0)
    const address = await real.getAddress()
    const chain = new FakeTrueo()
    chain.fund(TYD, address as Hex, 10n * E6)
    // Reads, receipts and the broadcast come from the recording mock; the signature is wallet-evm's.
    const account = createMockAccount({ chain: 'eip155:8453', address, signTypedData: (typed) => real.signTypedData(typed as never) })
    const record = account.sendTransaction
    account.sendTransaction = async (tx, o) => { await chain.execute(address as Hex, tx as { to: string; data?: string }); return record(tx, o) }
    const res = await new TrueoPredictionProtocolEvm(account, { provider: chain.provider }).buy({ market: M.open, outcome: 'yes', amount: 10n * E6 })
    expect(chain.balance(chain.market(M.open).yes, address as Hex)).toBe(res.shares)
    expect(decodeTrade((account.sent[1] as { data: string }).data)!.permit!.permitSingle.details).toMatchObject({ token: TYD, amount: 10n * E6, nonce: 0 })
    manager.dispose()
  })

  it('refuses to sign the permit on another chain', async () => {
    const manager = new WalletManagerEvm(getRandomSeedPhrase(12), { chainId: 1 })
    const account = await manager.getAccount(0)
    await expect(account.signTypedData(permitTypedData(permitFor({ token: TYD, amount: 1n, nonce: 0, deadline: NOW })))).rejects.toBeInstanceOf(ChainMismatchError)
    manager.dispose()
  })

  it('describes the permit for a review screen: Permit2, the pinned router as a known spender, the exact amount', () => {
    const typed = permitTypedData(permitFor({ token: TYD, amount: 5n * E6, nonce: 0, deadline: NOW + 600n }))
    const described = describeTypedData(typed, { chainId: 8453 }) as unknown as { kind: string; warnings?: Array<{ code: string }> }
    expect(described.kind).toBe('permit2')
    expect((described.warnings ?? []).map((w) => w.code)).not.toContain('spender-unknown')
    expect(JSON.stringify(described, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))).toContain('5000000')
    expect(permit2KnownSpender(8453, TRUEO_UNISWAP.universalRouter)).toBe('Uniswap Universal Router')
    expect(permit2KnownSpender(8453, TRUEO_LEGACY_ROUTER)).toBe('Uniswap Universal Router')
    expect(permit2KnownSpender(8453, TYD)).toBeUndefined()
  })
})
