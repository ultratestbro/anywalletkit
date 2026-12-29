// A keyring for the tests of the provider: `Keyring` of @anywalletkit/keyring over storage in
// memory, with the EVM chain registered and the abandon phrase imported. tests/keyring-provider.test.ts
// runs it over the TypeScript stand-in, tests/host/keyring.test.ts over the compiled C core.
import { derivationVectors } from '@anywalletkit/conformance'
import { Keyring, type ChainKey, type KeyringPqProvider, type KeyringState, type PqKeyMeta } from '@anywalletkit/keyring'
import { WalletManagerEvm } from '@anywalletkit/wallet-evm'

export const PQ = derivationVectors.pq
export const ABANDON = derivationVectors.seeds['bip39-abandon-12']!
export const FAMILIES = Object.keys(PQ.vectors) as ChainKey[]
/** The pinned key of account `index` in `family`, for the abandon phrase without a passphrase. */
export const vector = (family: ChainKey, index: number) => PQ.vectors[family]['bip39-abandon-12']!.accounts[index]!
/** The record the keyring stores for that key. */
export const record = (family: ChainKey, index: number): PqKeyMeta => ({
  algorithm: 'lean-sphincs',
  version: PQ.version,
  profile: 'standard',
  derivation: 'HBKD/v1',
  keyType: PQ.keyTypes[family],
  account: index,
  publicKey: vector(family, index).publicKey,
})

/** A keyring with `pq` as its post-quantum provider and accounts 0 and 1 of the abandon phrase. */
export async function keyringWith(pq: KeyringPqProvider) {
  let state: KeyringState | null = null
  const secrets = new Map<string, string>()
  const options = {
    storage: { load: async () => (state ? structuredClone(state) : null), save: async (next: KeyringState) => void (state = structuredClone(next)) },
    secrets: { get: async (id: string) => secrets.get(id) ?? null, set: async (id: string, value: string) => void secrets.set(id, value), delete: async (id: string) => void secrets.delete(id) },
    chains: { evm: { Manager: WalletManagerEvm, config: {} } },
    pq,
  }
  const keyring = await Keyring.load(options)
  const { source, accounts } = await keyring.importMnemonic(ABANDON)
  const second = await keyring.addAccount(source.id)
  return {
    keyring,
    source,
    first: accounts[0]!,
    second,
    /** Change the stored state as someone with access to the storage could, and open it again. */
    reopen: (edit: (stored: KeyringState) => void) => {
      edit(state!)
      return Keyring.load(options)
    },
  }
}
