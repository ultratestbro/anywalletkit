import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { KeyringError } from '@anywalletkit/keyring'
import { leanSphincsHashMessage, leanSphincsVerifyHash } from '@anywalletkit/pq-hash'
import { nativeLeanSphincsKeyringProvider } from '../../src/index.js'
import { FAMILIES, PQ, keyringWith, record, vector } from '../keyring-support.js'
import { bytes, hex, zero } from '../support.js'
import { buildHarness } from './build.mjs'
import { hostVerify, startHostModule, type HostModule } from './module.js'

// The keyring's provider with the compiled C core (cpp/lean_sphincs.c) making every key and every
// signature: the `pq` section of the conformance vectors held to the C code, and a keyring that
// runs over it. tests/keyring-provider.test.ts makes the same checks with TypeScript standing in.
// Needs a C compiler (`$CC`, or clang); part of `pnpm test:host`.
let out: string
let binary: string
let host: HostModule

beforeAll(() => {
  out = mkdtempSync(join(tmpdir(), 'awk-pq-keyring-'))
  binary = buildHarness(out, 'harness-o2', ['-O2'])
  host = startHostModule(binary)
})

afterAll(async () => {
  await host?.close()
  if (out) rmSync(out, { recursive: true, force: true })
})

const TX = new Uint8Array(32).fill(0xab)
const FRAME = { context: 'evm-frame', chain: 'eip155:11155111' }

describe('the keyring provider over the C core', () => {
  it('the C core gives the 35 pinned public keys: accounts 0–4 of the abandon phrase in each of the seven chain families', async () => {
    const module = host.module()
    const provider = nativeLeanSphincsKeyringProvider({ native: module.native })
    let rows = 0
    for (const family of FAMILIES) {
      const accounts = PQ.vectors[family]['bip39-abandon-12']!.accounts
      expect(accounts.map((a) => a.index)).toEqual([0, 1, 2, 3, 4])
      for (const account of accounts) {
        // Key generation in C, then a C signature of a fixed message that the TypeScript verifier must accept.
        expect(hex(await provider.publicKey(bytes(account.secretSeed))), `${family} ${account.index}`).toBe(account.publicKey)
        rows++
      }
    }
    expect(rows).toBe(35)
    expect(module.log.keygen).toBe(35)
    expect(module.log.sign).toHaveLength(35)
    expect(module.log.seeds.every(zero)).toBe(true)
  })

  it('a keyring over the C core makes the pinned keys and signs; TypeScript and C both accept the signature', async () => {
    const module = host.module()
    const w = await keyringWith(nativeLeanSphincsKeyringProvider({ native: module.native }))
    expect(module.log.calls, 'nothing is asked of the module before a key is asked for').toBe(0)
    expect(await w.keyring.addPqKey(w.first.id, 'evm')).toEqual(record('evm', 0))
    expect(await w.keyring.addPqKey(w.second.id, 'evm')).toEqual(record('evm', 1))
    const key = bytes(vector('evm', 0).publicKey)
    const signature = await w.keyring.withPqSigner(w.first.id, 'evm', async (signer) => {
      await expect(signer.sign(TX, { context: 'evm-frame', chain: 'eip155:1' })).rejects.toThrow(/locked to testnets/)
      return signer.sign(TX, FRAME)
    })
    expect(signature).toHaveLength(5646)
    expect(leanSphincsVerifyHash(key, TX, signature)).toBe(true)
    // The C verifier takes the scheme message: the hash and four zero bytes, as EIP-8141 extends it.
    expect(hostVerify(binary)(key, leanSphincsHashMessage(TX), signature)).toBe(true)
    expect(hostVerify(binary)(key, TX, signature)).toBe(false)
    expect(hostVerify(binary)(bytes(vector('evm', 1).publicKey), leanSphincsHashMessage(TX), signature)).toBe(false)
    // Computed twice in C, counted once.
    expect(await w.keyring.pqKeyStatus(w.first.id, 'evm')).toMatchObject({ count: 1, known: false })
    expect(module.log.seeds.every((seed) => seed.length === 32 && zero(seed))).toBe(true)

    const bindings = await w.keyring.pqBindings(w.source.id, 'evm', ['eip155:11155111'])
    expect(bindings.map((b) => hex(b.publicKey))).toEqual([vector('evm', 0).publicKey, vector('evm', 1).publicKey])
  })

  it('a stored public key swapped for another gives no signer over the C core either', async () => {
    const module = host.module()
    const w = await keyringWith(nativeLeanSphincsKeyringProvider({ native: module.native }))
    const keyring = await w.reopen((stored) => {
      stored.accounts[0]!.pq = { evm: { ...record('evm', 0), publicKey: vector('evm', 1).publicKey } }
    })
    const refused = await keyring.getPqSigner(w.first.id, 'evm').catch((e: unknown) => e)
    expect(refused).toBeInstanceOf(KeyringError)
    expect((refused as Error).message).toMatch(/not the key of its seed/)
    // The C core was asked for the key of the seed (to check, and once more to say what was wrong), and for no signature that was released.
    expect(module.log.returned.every(zero)).toBe(true)
    expect(module.log.seeds.every(zero)).toBe(true)
  })
})
