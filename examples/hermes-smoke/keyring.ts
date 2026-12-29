/**
 * @anywalletkit/keyring in the Hermes VM, with post-quantum records in its state (RFC 0001): a
 * stored state that carries them loads and lists without a write, a record that is not well-formed
 * is left out and the wallet still opens, and the keyring derives a key's 32-byte secret from the
 * seed as the conformance vectors pin it.
 *
 * No leanSPHINCS key generation and no signature runs here: in TypeScript they take tens of seconds
 * on Hermes (RFC 0001, section 5.5), which is why a phone gives the keyring the native provider.
 * The provider of this check generates nothing: it answers a pinned secret with its pinned key.
 */
import { derivationVectors } from '@anywalletkit/conformance'
import { Keyring, type ChainKey, type KeyringPqProvider, type KeyringState, type PqKeyMeta } from '@anywalletkit/keyring'
import { WalletManagerEvm } from '@anywalletkit/wallet-evm'

type Check = (what: string, ok: boolean, detail?: string) => void
const bytes = (hex: string) => Uint8Array.from(hex.match(/../g)!.map((b) => parseInt(b, 16)))
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

const SEED = 'bip39-abandon-12'
const { pq } = derivationVectors
const vector = (family: ChainKey, index: number) => pq.vectors[family][SEED]!.accounts[index]!
const record = (family: ChainKey, index: number): PqKeyMeta => ({ algorithm: 'lean-sphincs', version: pq.version, profile: 'standard', derivation: 'HBKD/v1', keyType: pq.keyTypes[family], account: index, publicKey: vector(family, index).publicKey })

export async function smokeKeyring(check: Check): Promise<void> {
  const evm = derivationVectors.vectors.evm[SEED]!.accounts
  // A state as an app stored it: account 0 with two records, account 1 with one that was damaged and one that is whole.
  let stored: KeyringState = {
    version: 1,
    sources: [{ id: 'main', type: 'mnemonic', label: 'Wallet 1', fingerprint: 'bip32:hermes-smoke', createdAt: 1 }],
    accounts: [
      { id: 'main/0', sourceId: 'main', index: 0, name: 'Account 1', hidden: false, addresses: { evm: evm[0]!.address }, pq: { evm: record('evm', 0), tron: record('tron', 0) } },
      { id: 'main/1', sourceId: 'main', index: 1, name: 'Account 2', hidden: false, addresses: { evm: evm[1]!.address }, pq: { evm: { ...record('evm', 1), publicKey: 'not a key' }, solana: record('solana', 1) } },
    ],
    activeAccountId: 'main/0',
  }
  let saves = 0
  const options = {
    storage: { load: async () => stored, save: async (next: KeyringState) => { saves++; stored = next } },
    secrets: { get: async (id: string) => (id === 'main' ? JSON.stringify({ type: 'mnemonic', mnemonic: derivationVectors.seeds[SEED] }) : null), set: async () => undefined, delete: async () => undefined },
    chains: { evm: { Manager: WalletManagerEvm, config: {} } },
  }

  const keyring = await Keyring.load(options)
  check('keyring: a version 1 state with post-quantum records loads, without a write', keyring.state.version === 1 && saves === 0)
  const [first, second] = keyring.listAccounts()
  check('keyring: lists the records of account 0', same(first?.pq, { evm: record('evm', 0), tron: record('tron', 0) }), JSON.stringify(first?.pq))
  check('keyring: a record that is not well-formed is left out, the one beside it stays', same(second?.pq, { solana: record('solana', 1) }), JSON.stringify(second?.pq))
  check('keyring: getAccountMeta shows the same', same(keyring.getAccountMeta('main/0').pq, first?.pq))
  check('keyring: the wallet still signs with its secp256k1 key', (await keyring.withAccount('main/1', 'evm', (account) => account.getAddress())) === evm[1]!.address)
  const refused = (await keyring.getPqSigner('main/0', 'evm').catch((e: unknown) => e)) as { code?: string }
  check('keyring: without a provider the post-quantum methods refuse', refused.code === 'unsupported', String(refused.code))

  // The keyring's own derivation (HKDF-SHA512 over the BIP-39 seed) in this VM, held to the pinned secrets.
  const handed: string[] = []
  const lookup: KeyringPqProvider = {
    algorithm: 'lean-sphincs',
    version: pq.version,
    profile: 'standard',
    limit: 340_000,
    publicKeyBytes: 36,
    derivation: pq.derivation,
    keyType: (family) => pq.keyTypes[family],
    publicKey: async (secretSeed) => {
      handed.push(hex(secretSeed))
      for (const family of Object.keys(pq.vectors) as ChainKey[]) for (const account of pq.vectors[family][SEED]!.accounts) if (account.secretSeed === hex(secretSeed)) return bytes(account.publicKey)
      throw new Error('not the secret of a pinned key')
    },
    signer: async () => { throw new Error('no TypeScript signer in the Hermes smoke') },
  }
  const withProvider = await Keyring.load({ ...options, pq: lookup })
  check('keyring: nothing is asked of the provider by a load or a list', withProvider.listAccounts().length === 2 && handed.length === 0)
  const near = await withProvider.addPqKey('main/1', 'near')
  check('keyring: derives the pinned secret of account 1 in the NEAR family', handed.length === 1 && handed[0] === vector('near', 1).secretSeed, handed[0])
  check('keyring: stores the record of that key', same(near, record('near', 1)) && saves === 1 && same(stored.accounts[1]!.pq, { solana: record('solana', 1), near: record('near', 1) }), JSON.stringify(stored.accounts[1]!.pq))
  // An imported phrase: the key's signing count starts at 0, not known (it may have signed on another device).
  const status = await withProvider.pqKeyStatus('main/1', 'near')
  check('keyring: the key of an imported phrase counts from 0, not known', status.count === 0 && status.known === false && status.limit === 340_000 && status.refuseAt === 170_000, JSON.stringify(status))
  const evmKey = await withProvider.addPqKey('main/0', 'evm')
  check('keyring: derives the pinned secret of account 0 in the EVM family', handed[1] === vector('evm', 0).secretSeed && same(evmKey, record('evm', 0)))
  const noSigner = (await withProvider.getPqSigner('main/0', 'evm').catch((e: unknown) => e)) as Error
  check('keyring: a provider that cannot sign is passed on as it failed', /no TypeScript signer/.test(noSigner.message), noSigner.message)
}
