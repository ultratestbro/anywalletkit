import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { PqVerify } from '@anywalletkit/core'
import { keccak256, leanSphincsVerify } from '@anywalletkit/pq-hash'
import { nativeLeanSphincsSelfTest, nativeLeanSphincsSigner } from '../../src/index.js'
import { describeNativeLeanSphincsSigner, frame, publicKey, secretSeed, txHash } from '../native-signer.js'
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

/** The TypeScript verifier and the C verifier, which have to agree on every answer. */
const verify: PqVerify = (key, message, signature) => {
  const inTypeScript = leanSphincsVerify(key, message, signature)
  const inC = hostVerify(binary)(key, message, signature)
  if (inTypeScript !== inC) throw new Error(`The verifiers disagree: TypeScript says ${inTypeScript}, C says ${inC}.`)
  return inC
}

describeNativeLeanSphincsSigner('nativeLeanSphincsSigner over the C core', { module: () => host.module(), verify })

describe('nativeLeanSphincsSigner over the C core: the native side', () => {
  /** SK.prf of a seed: the other secret the C core holds while it signs. */
  const skPrf = (seed: Uint8Array): Uint8Array => keccak256('leanSPHINCS', seed, Uint8Array.of(1))

  it('the tests above were answered by the C process: it was asked for their keys and their signatures', () => {
    const asked = host.asked()
    expect(asked.keygen).toBeGreaterThan(0)
    expect(asked.sign).toBeGreaterThan(0)
  })

  it('passes the self-test: the reference bytes, three ways', async () => {
    await expect(nativeLeanSphincsSelfTest({ native: host.module().native })).resolves.toBeUndefined()
  })

  it('leaves neither the seed nor SK.prf on the stack of the native process, after a signature and after dispose()', async () => {
    const signer = nativeLeanSphincsSigner({ publicKey, family: 'evm', secretSeed: () => Uint8Array.from(secretSeed), native: host.module().native })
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
