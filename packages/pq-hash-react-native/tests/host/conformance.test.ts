import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { PqVerify } from '@anywalletkit/core'
import { leanSphincsHashMessage, leanSphincsVerifyHash } from '@anywalletkit/pq-hash'
import { nativeLeanSphincsSelfTest, nativeLeanSphincsSigner } from '../../src/index.js'
import { describeNativeLeanSphincsSigner, frame, publicKey, secretSeed, txHash } from '../native-signer.js'
import { hex, memoryCounter, reference } from '../support.js'
import { buildHarness } from './build.mjs'
import { hostVerify, startHostModule, type HostModule } from './module.js'

// The suite every PqSigner runs, against `nativeLeanSphincsSigner` with the compiled C core
// (cpp/lean_sphincs.c) making every key and every signature: the same checks as
// tests/conformance.test.ts, where TypeScript stands in for it. Needs a C compiler (`$CC`, or
// clang); part of `pnpm test:host`.
let out: string
let binary: string
let host: HostModule

beforeAll(() => {
  out = mkdtempSync(join(tmpdir(), 'awk-pq-conformance-'))
  binary = buildHarness(out, 'harness-o2', ['-O2'])
  host = startHostModule(binary)
})

afterAll(async () => {
  await host?.close()
  if (out) rmSync(out, { recursive: true, force: true })
})

/** The TypeScript verifier and the C verifier, which have to agree on every answer: of a 32-byte hash, signed with four zero bytes after it. */
const verify: PqVerify = (key, hash, signature) => {
  const inTypeScript = leanSphincsVerifyHash(key, hash, signature)
  let message: Uint8Array
  try {
    message = leanSphincsHashMessage(hash)
  } catch {
    return false
  }
  const inC = hostVerify(binary)(key, message, signature)
  if (inTypeScript !== inC) throw new Error(`The verifiers disagree: TypeScript says ${inTypeScript}, C says ${inC}.`)
  return inC
}

describeNativeLeanSphincsSigner('nativeLeanSphincsSigner over the C core', { module: () => host.module(), verify })

describe('nativeLeanSphincsSigner over the C core: the native side', () => {
  /**
   * SK.prf of a seed, standard profile: the other secret the C core holds while it signs. Bytes n
   * to n + 32 of SHAKE256('leanSPHINCS', zeros, b = 10 (n bytes), the address of type 9 (22 bytes), seed).
   */
  const skPrf = (seed: Uint8Array): Uint8Array => {
    const input = new Uint8Array(18 + 22 + 32)
    input.set(new TextEncoder().encode('leanSPHINCS'), 0)
    input[17] = 10
    input[18 + 9] = 9
    input.set(seed, 18 + 22)
    return Uint8Array.from(createHash('shake256', { outputLength: 50 }).update(input).digest().subarray(18))
  }

  it('computes SK.prf the way the reference does', () => {
    expect(`0x${hex(skPrf(secretSeed))}`).toBe(reference.parts.prf)
  })

  it('the tests above were answered by the C process: it was asked for their keys and their signatures', () => {
    const asked = host.asked()
    expect(asked.keygen).toBeGreaterThan(0)
    expect(asked.sign).toBeGreaterThan(0)
  })

  it('passes the self-test: the reference bytes, three ways', async () => {
    await expect(nativeLeanSphincsSelfTest({ native: host.module().native })).resolves.toBeUndefined()
  })

  it('leaves neither the seed nor SK.prf on the stack of the native process, after a signature and after dispose()', async () => {
    const signer = nativeLeanSphincsSigner({ publicKey, family: 'evm', counter: memoryCounter(), secretSeed: () => Uint8Array.from(secretSeed), native: host.module().native })
    expect(verify(publicKey, txHash, await signer.sign(txHash, { ...frame }))).toBe(true)
    expect(await host.stackHolds([secretSeed, skPrf(secretSeed)]), 'after a signature').toBe(false)
    signer.dispose()
    expect(await host.stackHolds([secretSeed, skPrf(secretSeed)]), 'after dispose()').toBe(false)
  })

  it('the stack check finds a seed that was left there on purpose', async () => {
    // In a process of its own, so that nothing of it is in the one the other tests use.
    const control = startHostModule(binary)
    try {
      expect(await control.stackHolds([secretSeed])).toBe(false)
      await control.leak(secretSeed)
      expect(await control.stackHolds([secretSeed])).toBe(true)
    } finally {
      await control.close()
    }
  })
})
