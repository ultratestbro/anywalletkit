import { describe, expect, it, vi } from 'vitest'
import { ABANDON } from './helpers.js'
import { freshPq, pinned, record, vector, watched, zero } from './pq-helpers.js'

// The 64-byte BIP-39 seed controls every key of the wallet. The post-quantum methods compute it,
// derive one key's 32-byte secret from it, and must leave neither behind: not after a call that
// worked, and not after one that failed. This file watches every seed the keyring computes.
const made = vi.hoisted(() => ({ seeds: [] as Uint8Array[] }))
vi.mock('@anywalletkit/core', async (importOriginal) => {
  const core = await importOriginal<typeof import('@anywalletkit/core')>()
  return {
    ...core,
    seedFromMnemonic: async (mnemonic: string, passphrase?: string) => {
      const seed = await core.seedFromMnemonic(mnemonic, passphrase)
      made.seeds.push(seed)
      return seed
    },
  }
})

const SEPOLIA = 'eip155:11155111'

describe('the BIP-39 seed and the secrets derived from it do not outlive the call', () => {
  it('addPqKey, getPqSigner and pqBindings compute the seed once each and wipe it; the provider never sees it', async () => {
    const watch = watched(pinned())
    const { keyring } = await freshPq(watch.provider)
    const { source, accounts } = await keyring.importMnemonic(ABANDON)
    const id = accounts[0]!.id
    expect(made.seeds.length, 'the watch is in place').toBeGreaterThan(0)
    made.seeds.length = 0

    await keyring.addPqKey(id, 'evm')
    expect(made.seeds).toHaveLength(1)
    const handle = await keyring.getPqSigner(id, 'evm')
    expect(made.seeds).toHaveLength(2)
    // Wiped while the signer is still live: the signer was made from the 32-byte secret, not from the seed.
    expect(made.seeds.every((seed) => seed.length === 64 && zero(seed))).toBe(true)
    await keyring.pqBindings(source.id, 'evm', [SEPOLIA])
    expect(made.seeds).toHaveLength(3)
    expect(made.seeds.every((seed) => zero(seed))).toBe(true)
    handle.dispose()

    // What the provider was handed: 32 bytes each time, the secret of that one key, wiped afterwards.
    expect(watch.seen).toEqual([vector('evm', 0).secretSeed, vector('evm', 0).secretSeed, vector('evm', 0).secretSeed])
    expect(watch.handed.every((array) => array.length === 32 && zero(array))).toBe(true)
  })

  it('a call that fails wipes them too: a provider that throws, a stored key that is not the seed\'s, a failed save', async () => {
    const failing = watched({ ...pinned(), publicKey: async () => { throw new Error('key generation failed') }, signer: async () => { throw new Error('the native module is missing') } })
    const { keyring, storage, open } = await freshPq(failing.provider)
    const { source, accounts } = await keyring.importMnemonic(ABANDON)
    const id = accounts[0]!.id
    made.seeds.length = 0

    await expect(keyring.addPqKey(id, 'evm')).rejects.toThrow(/key generation failed/)
    storage.state!.accounts[0]!.pq = { evm: record('evm', 0) }
    const broken = await open()
    await expect(broken.getPqSigner(id, 'evm')).rejects.toThrow(/the native module is missing/)
    await expect(broken.pqBindings(source.id, 'evm', [SEPOLIA])).rejects.toThrow(/key generation failed/)
    expect(made.seeds).toHaveLength(3)

    // A stored key that is not the key of the seed.
    storage.state!.accounts[0]!.pq = { evm: { ...record('evm', 0), publicKey: vector('evm', 1).publicKey } }
    const swapped = await open(pinned())
    await expect(swapped.getPqSigner(id, 'evm')).rejects.toThrow(/not the key of its seed/)
    await expect(swapped.pqBindings(source.id, 'evm', [SEPOLIA])).rejects.toThrow(/not the key of its seed/)
    expect(made.seeds).toHaveLength(5)

    // A save that fails after the key was made.
    storage.failNext = true
    await expect(swapped.addPqKey(id, 'evm')).rejects.toThrow(/disk full/)
    expect(made.seeds).toHaveLength(6)

    expect(made.seeds.every((seed) => seed.length === 64 && zero(seed))).toBe(true)
    expect(failing.handed.every((array) => zero(array))).toBe(true)
  })
})
