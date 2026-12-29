import { seedFromMnemonicSync } from '@anywalletkit/core'
import { describePqSigner, type PqSignerRefusal } from '@anywalletkit/conformance'
import { LEAN_SPHINCS, leanSphincsVerifyHash, pqDigest } from '@anywalletkit/pq-hash'
import type { Keyring } from '../src/index.js'
import { ABANDON } from './helpers.js'
import { PQ, bytes, freshPq, vector } from './pq-helpers.js'

// The suite every PqSigner runs, against the signer an app really gets: the one the keyring makes
// for account 0 of the abandon seed in the EVM family, through the TypeScript provider. Each test
// asks the keyring for a new signer, as the suite requires, so each one is a read of the secret, a
// derivation and a key generation.
const txHash = new Uint8Array(32).fill(0xab)
const frame = { context: 'evm-frame', chain: 'eip155:11155111' }
const ACCOUNT = '0x9858effd232b4033e47d90003d41ec34ecaeda94'
const refuses: PqSignerRefusal[] = [
  { name: 'a mainnet', message: txHash, options: { context: 'evm-frame', chain: 'eip155:1' } },
  { name: 'a network the signer does not list', message: txHash, options: { context: 'evm-frame', chain: 'eip155:999999' } },
  { name: 'a transaction hash that does not say its chain', message: txHash, options: { context: 'evm-frame' } },
  { name: 'a testnet of another chain family', message: txHash, options: { context: 'evm-frame', chain: 'tron:nile' } },
  { name: 'a context its chain family does not have', message: pqDigest({ domain: 'vault', chain: 'tron:nile', account: 'TXYZ', nonce: 0n, payload: Uint8Array.of(1) }), options: { context: 'vault' } },
  { name: 'a digest for a mainnet', message: pqDigest({ domain: 'pq-message', chain: 'eip155:1', account: ACCOUNT, nonce: 0n, payload: Uint8Array.of(1) }), options: { context: 'pq-message' } },
  { name: 'a digest for a testnet of another chain family', message: pqDigest({ domain: 'pq-message', chain: 'near:testnet', account: 'alice.testnet', nonce: 0n, payload: Uint8Array.of(1) }), options: { context: 'pq-message' } },
]

let wallet: Promise<{ keyring: Keyring; id: string }> | undefined
/** One keyring for the whole suite, as an app has one; made on first use. */
const opened = (): Promise<{ keyring: Keyring; id: string }> =>
  (wallet ??= (async () => {
    const { keyring } = await freshPq()
    const { accounts } = await keyring.importMnemonic(ABANDON)
    await keyring.addPqKey(accounts[0]!.id, 'evm')
    return { keyring, id: accounts[0]!.id }
  })())

describePqSigner('the signer Keyring.getPqSigner hands out', {
  create: async () => {
    const { keyring, id } = await opened()
    return (await keyring.getPqSigner(id, 'evm')).signer
  },
  verify: leanSphincsVerifyHash,
  signOptions: frame,
  expected: { kind: 'seed', algorithm: 'lean-sphincs', version: PQ.version, profile: 'standard', limit: LEAN_SPHINCS.limits.standard, publicKey: bytes(vector('evm', 0).publicKey), signatureBytes: LEAN_SPHINCS.signatureBytes },
  // The count the keyring keeps in its state.
  counted: async () => {
    const { keyring, id } = await opened()
    return (await keyring.pqKeyStatus(id, 'evm')).count
  },
  deterministic: true,
  refuses,
  // The secret of the key, and the seed of the wallet it was derived from.
  secrets: [bytes(vector('evm', 0).secretSeed), seedFromMnemonicSync(ABANDON)],
})
