import { HDKey } from '@scure/bip32'
import { hex } from '@scure/base'
import { sha256 } from '@noble/hashes/sha2.js'
import {
  LocalSigner,
  deriveEd25519,
  deriveSecp256k1,
  getRandomSeedPhrase,
  isValidSeedPhrase,
  normalizeMnemonic,
  pqSignCounter,
  pqSignKeyId,
  privateKeySigner,
  seedFromMnemonic,
  zeroize,
  type IWalletAccount,
  type PqSignCounter,
  type PqSignStatus,
  type PqSigner,
  type Signer,
  type WalletManager,
} from '@anywalletkit/core'
import { CHAIN_KEYS, CHAIN_SPECS, isChainKey, type ChainKey } from './chains.js'
import { KeyringError } from './errors.js'
import { formatPrivateKey, keyFingerprint, parsePrivateKey, publicKeyOf, type PrivateKeyFormat } from './keys.js'
import { equalBytes, pqKeyFacts, pqPublicKeyBytes, pqSecretSeed, requirePqProvider, validPqCounts, validPqKeys, type KeyringPqBinding, type KeyringPqProvider, type PqCountRecord, type PqKeyMeta, type PqSignerHandle } from './pq.js'

// ---- Storage adapters (the app implements both) ----

/** Public keyring metadata — names, addresses, flags. Never a secret. Plain storage is fine. */
export interface KeyringStorage {
  /** The stored state, or `null` on first run. */
  load(): Promise<KeyringState | null>
  /** Persist the state after every change. */
  save(state: KeyringState): Promise<void>
}

/**
 * One secret per source, kept by the app in secure storage (Keychain / Keystore
 * behind biometrics). The keyring reads a secret only for the call that needs
 * it and drops it right after; it never caches one.
 */
export interface SecretStorage {
  /**
   * The source's secret, or `null` when it is missing (the keyring then throws `secret-missing`).
   */
  get(sourceId: string): Promise<string | null>
  /** Store a new source's secret. Called once, when the source is created or imported. */
  set(sourceId: string, secret: string): Promise<void>
  /**
   * Delete the secret when the source is removed. Must be idempotent: deleting an id that is not
   * there resolves. The keyring retries a delete that failed (or was cut short) on the next load.
   */
  delete(sourceId: string): Promise<void>
}

// ---- State ----

/** What a source holds: a BIP-39 seed phrase, one imported private key, or TON-native 24 words. */
export type SourceType = 'mnemonic' | 'privateKey' | 'tonMnemonic'

/** One key source as stored in public metadata. Never contains the secret. */
export interface SourceMeta {
  /** Stable id, also the key of the source's secret in `SecretStorage`. */
  id: string
  /** What the source holds. */
  type: SourceType
  /** Name shown to the user. */
  label: string
  /** Duplicate check: BIP-32 master fingerprint (+ passphrase) for a seed, chain + public-key hash for a key. */
  fingerprint: string
  /** privateKey / tonMnemonic: the one chain it signs on. */
  chain?: ChainKey
  /** mnemonic: a BIP-39 passphrase is part of the secret (the flag only, never the value). */
  hasPassphrase?: boolean
  /**
   * mnemonic: the phrase was generated here ({@link Keyring.createMnemonic}), not imported. Only
   * then are the signing counts of its post-quantum keys known from their start: a phrase that was
   * imported may have signed in another wallet (ERC-8499, "Signature counts").
   */
  generated?: true
  /** Unix milliseconds when it was created or imported. */
  createdAt: number
}

/**
 * One account as stored in public metadata: its name, flags and addresses on every chain. Reading
 * it never touches a secret.
 */
export interface AccountMeta {
  /** `<sourceId>/<index>` for a seed account, `<sourceId>` for a single-key one. */
  id: string
  /** Source the account belongs to. */
  sourceId: string
  /** BIP-44 account index; null for a single-key account. */
  index: number | null
  /** Name shown to the user (1–64 characters). */
  name: string
  /** Hidden accounts are left out of `listAccounts()` unless `includeHidden` is set. */
  hidden: boolean
  /** Public addresses per registered chain, computed once at creation. */
  addresses: Partial<Record<ChainKey, string>>
  /**
   * The account's post-quantum keys, one per chain family, each made by an explicit
   * {@link Keyring.addPqKey} (experimental, testnets only). Seed accounts only. Public values for
   * listing a key while the keyring is locked: a signer or a binding is always computed from the
   * seed, and these are only compared with it. The field is optional and the state stays version 1:
   * a build that does not know it leaves it alone, and losing it costs one key generation.
   */
  pq?: Partial<Record<ChainKey, PqKeyMeta>>
}

/**
 * Everything the keyring stores through `KeyringStorage`: sources, accounts and the active account.
 * Contains no secrets.
 */
export interface KeyringState {
  /** Format version; `Keyring.load` refuses any other. */
  version: 1
  /** Every key source. */
  sources: SourceMeta[]
  /** Every account, hidden ones included. */
  accounts: AccountMeta[]
  /** The account the app shows, or `null` when there is none. */
  activeAccountId: string | null
  /**
   * Removed sources whose secret is not deleted yet. `removeSource` writes the id here first, so
   * a failed or interrupted delete is finished on the next `Keyring.load`.
   */
  pendingSecretDeletes?: string[]
  /**
   * The signing counts of post-quantum keys, by key id (`<version>:<public key in hex>`). Written
   * before every post-quantum signature; removed only with the key's source, so removing a key or
   * an account and making it again does not reset a count. A count that is missing is not known.
   */
  pqCounts?: Record<string, PqCountRecord>
}

// ---- Chains ----

/** A chain package's manager class, as the kit registers it. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type KeyringManagerClass = new (seedOrSigner: string | Uint8Array | Signer, config: any) => WalletManager<IWalletAccount, object>

/** One chain registered with the keyring: the chain package's manager class and its config. */
export interface KeyringChain {
  /** The chain package's manager class, for example `WalletManagerEvm`. */
  Manager: KeyringManagerClass
  /** Passed to the manager as is (RPC endpoints, network). */
  config?: object
}

/** Options for {@link Keyring.load}. */
export interface KeyringOptions {
  /** Where public metadata is kept. */
  storage: KeyringStorage
  /** Where each source's secret is kept: secure storage behind biometrics. */
  secrets: SecretStorage
  /** Chains every seed account spans, e.g. `{ evm: { Manager: WalletManagerEvm, config } }`. */
  chains: Partial<Record<ChainKey, KeyringChain>>
  /**
   * The post-quantum implementation, for {@link Keyring.addPqKey}, {@link Keyring.getPqSigner} and
   * {@link Keyring.pqBindings} (experimental, testnets only). Without one those methods throw
   * `unsupported` and everything else works as before. Nothing calls it until one of them is called.
   */
  pq?: KeyringPqProvider
  /**
   * How the post-quantum signers of this keyring count (see `pqSignCounter` of
   * `@anywalletkit/core`). The counts themselves live in the keyring's state
   * ({@link KeyringState.pqCounts}), written before every signature.
   */
  pqSigning?: {
    /** The share of a key's limit after which signing is refused: more than 0, at most 1. Default 0.5. */
    refuseAt?: number
    /**
     * Called before a request of a key whose count is not known (a key of an imported phrase).
     * Throw to refuse it; the default lets it go on. Show the user {@link Keyring.pqKeyStatus}
     * and offer a new key: ERC-8499 asks a wallet that may reach the limit to sign with such a
     * key only what replaces it.
     */
    onUnknown?: (key: string, status: PqSignStatus) => void | Promise<void>
  }
}

/** An account on one chain, live until `dispose()` — which zeroizes the key material it holds. */
export interface AccountHandle<A extends IWalletAccount = IWalletAccount> {
  /** The live account. Do not use it after `dispose()`. */
  account: A
  /** Zeroize the key material behind the account. */
  dispose(): void
}

type MnemonicSecret = { type: 'mnemonic'; mnemonic: string; passphrase?: string }
type Secret =
  | MnemonicSecret
  | { type: 'privateKey'; chain: ChainKey; key: string }
  | { type: 'tonMnemonic'; words: string }

const EMPTY: KeyringState = { version: 1, sources: [], accounts: [], activeAccountId: null }

/** A stored secret as untrusted JSON: null when missing or unreadable. */
function parseStored(raw: string | null): { type?: unknown; mnemonic?: unknown; passphrase?: unknown } | null {
  if (raw === null) return null
  try {
    const v: unknown = JSON.parse(raw)
    return v !== null && typeof v === 'object' ? (v as { type?: unknown; mnemonic?: unknown; passphrase?: unknown }) : null
  } catch {
    return null
  }
}

/**
 * Inside a serialized change: the source must still exist. addAccount / discovery /
 * completeAddresses read the secret and derive before their change runs; a removeSource that ran
 * in between would otherwise get an orphan account added back (round 3, L4).
 */
function requireLiveSource(state: KeyringState, sourceId: string): void {
  if (!state.sources.some((s) => s.id === sourceId)) throw new KeyringError(`The key source ${sourceId} was removed meanwhile; nothing was added.`, 'not-found')
}

/**
 * Many accounts from many key sources:
 * - a BIP-39 seed (generated or imported, optional passphrase) → accounts 0, 1, 2… on every chain;
 * - an imported private key → exactly one account on one chain;
 * - a TON-native 24-word mnemonic (Tonkeeper) → one TON account.
 *
 * Metadata goes through `KeyringStorage`, each source's secret through
 * `SecretStorage` (one entry per source). Listing accounts never touches a
 * secret; signing reads one, hands back an {@link AccountHandle}, and the caller
 * disposes it.
 */
export class Keyring {
  private _state: KeyringState
  private readonly _storage: KeyringStorage
  private readonly _secrets: SecretStorage
  private readonly _chains: Partial<Record<ChainKey, KeyringChain>>
  private readonly _pq: KeyringPqProvider | undefined
  /** One counter for every post-quantum signer of this keyring, over {@link KeyringState.pqCounts}. */
  private readonly _pqCounter: PqSignCounter
  private _queue: Promise<unknown> = Promise.resolve()

  private constructor(options: KeyringOptions, state: KeyringState) {
    this._storage = options.storage
    this._secrets = options.secrets
    this._chains = options.chains
    this._pq = options.pq
    this._state = state
    const { refuseAt, onUnknown } = options.pqSigning ?? {}
    this._pqCounter = pqSignCounter({
      ...(refuseAt !== undefined ? { refuseAt } : {}),
      ...(onUnknown !== undefined ? { onUnknown } : {}),
      storage: {
        load: async (key) => {
          const counts = this._state.pqCounts
          const record = counts && Object.prototype.hasOwnProperty.call(counts, key) ? counts[key] : undefined
          return record ? { count: record.count, known: record.known } : null
        },
        save: (key, count) =>
          this.mutate(async (next) => {
            const counts = (next.pqCounts ??= {})
            const before = Object.prototype.hasOwnProperty.call(counts, key) ? counts[key] : undefined
            const sourceId = before?.sourceId ?? pqSourceOfKey(next, key)
            // The wallet of the key was removed while the request waited: nothing is signed, and no
            // count is left that removeSource would not find.
            if (sourceId === undefined || !next.sources.some((s) => s.id === sourceId)) {
              throw new KeyringError('The wallet of this post-quantum key was removed.', 'not-found')
            }
            counts[key] = { sourceId, count: count.count, known: count.known }
          }),
      },
    })
  }

  /**
   * Open the keyring: read the stored state (or start empty) and remember the chains.
   *
   * Post-quantum records ({@link AccountMeta.pq}) are read as untrusted data: one that is not
   * well-formed is left out, and never stops the keyring from opening. Nothing post-quantum is
   * derived or generated here.
   *
   * @throws {@link KeyringError} `invalid-input` when no chain is registered, `unsupported` for a
   * stored state of an unknown version.
   */
  static async load(options: KeyringOptions): Promise<Keyring> {
    if (Object.keys(options.chains).length === 0) throw new KeyringError('Register at least one chain.')
    const stored = await options.storage.load()
    if (stored && stored.version !== 1) throw new KeyringError(`Unknown keyring state version ${String(stored.version)}.`, 'unsupported')
    checkPqSigning(options.pqSigning) // a bad option is refused here, not at the first signature
    const keyring = new Keyring(options, keepValidPqKeys(stored ? clone(stored) : clone(EMPTY)))
    await keyring.purgeSecrets() // finish deletes a removeSource left behind
    return keyring
  }

  // ---- Reads (no secrets) ----

  /** A copy of the whole state. */
  get state(): KeyringState {
    return clone(this._state)
  }

  /** The chains registered in {@link KeyringOptions.chains}. */
  get chains(): ChainKey[] {
    return Object.keys(this._chains) as ChainKey[]
  }

  /** Every key source, without secrets. */
  listSources(): SourceMeta[] {
    return clone(this._state.sources)
  }

  /**
   * Accounts in creation order, without secrets. Hidden ones only with `includeHidden`; pass
   * `sourceId` for one source's accounts.
   */
  listAccounts(options: { includeHidden?: boolean; sourceId?: string } = {}): AccountMeta[] {
    return clone(
      this._state.accounts.filter((a) => (options.includeHidden || !a.hidden) && (options.sourceId === undefined || a.sourceId === options.sourceId)),
    )
  }

  /**
   * One account's metadata.
   *
   * @throws {@link KeyringError} `not-found` for an unknown id.
   */
  getAccountMeta(accountId: string): AccountMeta {
    return clone(this.account(accountId))
  }

  /** The account the app shows, or `null` when the keyring is empty. */
  get activeAccount(): AccountMeta | null {
    const a = this._state.accounts.find((x) => x.id === this._state.activeAccountId)
    return a ? clone(a) : null
  }

  // ---- Sources ----

  /**
   * Generate a new seed and its account 0. Returns the phrase once so the app can show the backup
   * screen. The source is marked {@link SourceMeta.generated}: the signing counts of its
   * post-quantum keys are known from their start.
   */
  async createMnemonic(options: { label?: string; words?: 12 | 24 } = {}): Promise<{ source: SourceMeta; account: AccountMeta; mnemonic: string }> {
    const mnemonic = getRandomSeedPhrase(options.words ?? 12)
    // One save stores the source with its mark: the app gets the phrase or nothing is stored.
    const { source, accounts } = await this.addMnemonic(mnemonic, options.label !== undefined ? { label: options.label } : {}, true)
    return { source, account: accounts[0]!, mnemonic }
  }

  /**
   * Import a BIP-39 seed. Adds account 0, then — with `discover` — every further
   * account `isUsed` reports, stopping after `gapLimit` unused ones in a row.
   */
  async importMnemonic(
    mnemonic: string,
    options: {
      label?: string
      passphrase?: string
      discover?: DiscoverOptions
      /**
       * Adopt a seed the app ALREADY keeps in SecretStorage under this id (a wallet
       * that predates the keyring): the source takes this id and nothing is
       * written to SecretStorage — or deleted from it if the import fails. The id
       * is read once (one prompt) and must hold this phrase and passphrase, as
       * `{"type":"mnemonic","mnemonic":…}`; anything else is refused.
       */
      adoptId?: string
    } = {},
  ): Promise<{ source: SourceMeta; accounts: AccountMeta[] }> {
    return this.addMnemonic(mnemonic, options, false)
  }

  /** {@link importMnemonic}, and for {@link createMnemonic} with the source marked `generated`. */
  private async addMnemonic(mnemonic: string, options: NonNullable<Parameters<Keyring['importMnemonic']>[1]>, generated: boolean): Promise<{ source: SourceMeta; accounts: AccountMeta[] }> {
    const phrase = normalizeMnemonic(mnemonic)
    if (!isValidSeedPhrase(phrase)) throw new KeyringError(mnemonicProblem(phrase))
    const passphrase = options.passphrase ?? ''
    const seed = await seedFromMnemonic(phrase, passphrase)
    let fingerprint: string
    const master = HDKey.fromMasterSeed(seed)
    try {
      // A hash of the master PUBLIC key: stable per seed + passphrase, reveals nothing about the secret.
      fingerprint = `bip32:${hex.encode(sha256(master.publicKey!)).slice(0, 32)}`
    } finally {
      master.wipePrivateData() // the master private key must not outlive the fingerprint
      zeroize(seed)
    }
    const secret: Secret = passphrase ? { type: 'mnemonic', mnemonic: phrase, passphrase } : { type: 'mnemonic', mnemonic: phrase }
    const meta = { type: 'mnemonic' as const, label: options.label ?? this.nextLabel('Wallet'), fingerprint, ...(passphrase ? { hasPassphrase: true } : {}), ...(generated ? { generated: true as const } : {}) }
    if (options.adoptId !== undefined) {
      this.assertCanAdd(this._state, meta, options.adoptId) // refusals that need no secure-storage read (no prompt) first
      await this.assertAdoptable(options.adoptId, phrase, passphrase)
    }
    const result = await this.addSource(meta, secret, [0], options.adoptId)
    if (!options.discover) return result
    // The phrase is still in hand: discovery reuses it (no second secure-storage read / biometric prompt).
    const found = await this.discover(this.source(result.source.id), secret, options.discover)
    return { source: result.source, accounts: [...result.accounts, ...found] }
  }

  /** The address a private key would import as — shown to the user before `importPrivateKey`. Stores nothing. */
  async previewPrivateKey(chain: ChainKey, key: string): Promise<string> {
    const parsed = parsePrivateKey(chain, key)
    return this.withKeyAccount(chain, parsed.privateKey, (a) => a.getAddress())
  }

  /** Import one private key as a single account on `chain`. */
  async importPrivateKey(chain: ChainKey, key: string, options: { label?: string } = {}): Promise<{ source: SourceMeta; account: AccountMeta }> {
    this.chain(chain)
    const parsed = parsePrivateKey(chain, key)
    const fingerprint = keyFingerprint(chain, publicKeyOf(parsed))
    const canonical = hex.encode(parsed.privateKey)
    zeroize(parsed.privateKey)
    const { source, accounts } = await this.addSource({ type: 'privateKey', label: options.label ?? this.nextLabel('Imported'), fingerprint, chain }, { type: 'privateKey', chain, key: canonical }, [null])
    return { source, account: accounts[0]! }
  }

  /**
   * Import a TON-native 24-word mnemonic (Tonkeeper, Tonhub, MyTonWallet): one
   * TON account with the address those wallets show. Needs the TON chain
   * registered with `WalletManagerTon` (it carries `fromTonMnemonic`).
   */
  async importTonMnemonic(words: string, options: { label?: string } = {}): Promise<{ source: SourceMeta; account: AccountMeta }> {
    const list = normalizeMnemonic(words)
    if (list.split(' ').length !== 24) throw new KeyringError('A TON mnemonic has 24 words.')
    const fingerprint = await this.withTonMnemonicAccount(list, async (a) => keyFingerprint('ton', (a as unknown as { publicKey: Uint8Array }).publicKey))
    const { source, accounts } = await this.addSource({ type: 'tonMnemonic', label: options.label ?? this.nextLabel('Imported'), fingerprint, chain: 'ton' }, { type: 'tonMnemonic', words: list }, [null])
    return { source, account: accounts[0]! }
  }

  /**
   * Remove a source, its accounts and its secret. The metadata goes first, with the id written
   * down as a pending delete; only then is the secret deleted. A failed save leaves everything as
   * it was; a failed (or interrupted) delete is retried on the next `Keyring.load`.
   */
  async removeSource(sourceId: string): Promise<void> {
    await this.mutate(async (state) => {
      this.source(sourceId)
      state.sources = state.sources.filter((s) => s.id !== sourceId)
      state.accounts = state.accounts.filter((a) => a.sourceId !== sourceId)
      state.pendingSecretDeletes = [...new Set([...(state.pendingSecretDeletes ?? []), sourceId])]
      if (!state.accounts.some((a) => a.id === state.activeAccountId)) state.activeAccountId = firstVisible(state)
      // The signing counts of the source's post-quantum keys go with it: imported again, its keys count as not known.
      if (state.pqCounts) {
        for (const key of Object.keys(state.pqCounts)) if (state.pqCounts[key]!.sourceId === sourceId) delete state.pqCounts[key]
        if (Object.keys(state.pqCounts).length === 0) delete state.pqCounts
      }
    })
    await this.purgeSecrets()
  }

  /** The source's secret for a backup screen — gate it behind biometrics in the app. */
  async exportSecret(sourceId: string): Promise<{ type: SourceType; secret: string; passphrase?: string; chain?: ChainKey }> {
    const source = this.source(sourceId)
    const secret = await this.secret(sourceId)
    switch (secret.type) {
      case 'mnemonic':
        return { type: 'mnemonic', secret: secret.mnemonic, ...(secret.passphrase ? { passphrase: secret.passphrase } : {}) }
      case 'privateKey':
        return { type: 'privateKey', secret: secret.key, chain: secret.chain }
      case 'tonMnemonic':
        return { type: 'tonMnemonic', secret: secret.words, chain: source.chain ?? 'ton' }
    }
  }

  /**
   * One account's private key on one chain, in the format that chain's wallets import
   * (see {@link formatPrivateKey}) — for "Export private key" behind biometrics, like the phrase.
   *
   * - Seed account: derived at the account's own path (as the chain manager derives it).
   * - Imported key: the key itself, on its chain only.
   * - TON-native 24 words: refused — export the words ({@link exportSecret}); TON wallets import only those.
   *
   * Before returning, a wallet is built from the exported key and its address must equal the
   * account's address on that chain; otherwise nothing is returned. Reads the secret once.
   */
  async exportPrivateKey(accountId: string, chain: ChainKey): Promise<{ chain: ChainKey; address: string; format: PrivateKeyFormat; privateKey: string; path?: string; compatibleWith: string }> {
    const account = this.account(accountId)
    const source = this.source(account.sourceId)
    const address = account.addresses[chain]
    if (!address) throw new KeyringError(`This account has no ${chain} address.`, 'unsupported')
    const { config } = this.chain(chain)
    const testnet = chain === 'btc' && typeof (config as { network?: unknown } | undefined)?.network === 'string' && (config as { network: string }).network !== 'bitcoin'
    const secret = await this.secret(account.sourceId)
    let key: Uint8Array
    let path: string | undefined
    if (secret.type === 'privateKey') {
      if (secret.chain !== chain) throw new KeyringError(`This imported key belongs to ${secret.chain}, not ${chain}.`, 'unsupported')
      key = hex.decode(secret.key)
    } else if (secret.type === 'tonMnemonic') {
      throw new KeyringError('This wallet was imported from TON 24 words — export the words instead; TON wallets import only those.', 'unsupported')
    } else {
      if (account.index === null) throw new KeyringError('A seed account has an index.', 'invalid-input')
      const manager = await this.seedManager(secret, chain)
      try {
        path = (await manager.getAccount(account.index) as IWalletAccount & { path?: string }).path ?? CHAIN_SPECS[chain].accountPath(account.index)
      } finally {
        manager.dispose()
      }
      const seed = await seedFromMnemonic(secret.mnemonic, secret.passphrase ?? '')
      try {
        const derived = CHAIN_SPECS[chain].curve === 'secp256k1' ? deriveSecp256k1(seed, path) : deriveEd25519(seed, path)
        key = derived.privateKey.slice()
        zeroize(derived.privateKey)
      } finally {
        zeroize(seed)
      }
    }
    try {
      // The exported key must control exactly this account's address — never hand out a wrong key.
      const check = await this.withKeyAccount(chain, key.slice(), (a) => a.getAddress())
      if (check !== address) throw new KeyringError(`The derived ${chain} key does not match this account's address; nothing was exported.`, 'unsupported')
      const out = formatPrivateKey(chain, key, { testnet })
      return { chain, address, format: out.format, privateKey: out.value, ...(path ? { path } : {}), compatibleWith: source.type === 'mnemonic' ? CHAIN_SPECS[chain].compatibleWith : 'wallets that import this key format' }
    } finally {
      zeroize(key)
    }
  }

  // ---- Accounts ----

  /** Next account of a seed: the lowest index above every one it has (hidden included). */
  async addAccount(sourceId: string, options: { name?: string } = {}): Promise<AccountMeta> {
    const source = this.source(sourceId)
    if (source.type !== 'mnemonic') throw new KeyringError('An imported key has exactly one account — import a seed phrase to add more.', 'unsupported')
    const secret = await this.secret(sourceId) // the prompt, outside the queue
    // Index, derivation and save in one serialized change: two calls at once cannot pick one index (audit #1.2).
    let account: AccountMeta | undefined
    await this.mutate(async (state) => {
      requireLiveSource(state, sourceId)
      const index = nextIndex(state, sourceId)
      const addresses = await this.deriveAddresses(secret, index)
      requireLiveSource(state, sourceId)
      ;[account] = addAccounts(state, source, [{ index, addresses }], options.name)
    })
    return clone(account!)
  }

  /**
   * Registered chains a seed account has no stored address for — a chain that
   * joined the keyring after the account was created. Empty for an imported
   * key (one chain by construction). No secret is read.
   */
  missingChains(accountId: string): ChainKey[] {
    const meta = this.account(accountId)
    if (meta.index === null) return []
    return this.chains.filter((c) => !meta.addresses[c])
  }

  /**
   * Derive the addresses every seed account of `sourceId` lacks (see
   * {@link missingChains}) and store them. One secret read for the whole
   * source; accounts that are complete are untouched. Returns the accounts
   * that changed.
   */
  async completeAddresses(sourceId: string): Promise<AccountMeta[]> {
    const source = this.source(sourceId)
    if (source.type !== 'mnemonic') return []
    const todo = this._state.accounts.filter((a) => a.sourceId === sourceId && a.index !== null && this.missingChains(a.id).length > 0)
    if (todo.length === 0) return []
    const secret = await this.secret(sourceId)
    const derived = new Map<string, Partial<Record<ChainKey, string>>>()
    for (const a of todo) derived.set(a.id, await this.deriveAddresses(secret, a.index!, this.missingChains(a.id)))
    await this.mutate(async (state) => {
      requireLiveSource(state, sourceId)
      for (const a of state.accounts) {
        const add = derived.get(a.id)
        if (add) a.addresses = { ...a.addresses, ...add }
      }
    })
    return todo.map((a) => this.getAccountMeta(a.id))
  }

  /**
   * Re-derive every stored address from its key and report the ones that differ — the stored
   * addresses are public metadata in the app's storage, which may not be authenticated (an address
   * shown on a Receive screen must come from the key, not from that file). With `repair`, the
   * metadata is overwritten with the derived addresses; an address with nothing behind it (no secret
   * for the source, or a chain a single key does not sign on) is removed. Reads each source's secret
   * once. A secret store that fails (locked, say) aborts the whole check and changes nothing; only a
   * secret that is missing counts as "nothing behind it". Chains not registered here are skipped.
   */
  async verifyAddresses(options: { repair?: boolean } = {}): Promise<AddressMismatch[]> {
    const mismatches: AddressMismatch[] = []
    for (const source of clone(this._state.sources)) {
      const accounts = this._state.accounts.filter((a) => a.sourceId === source.id)
      if (accounts.length === 0) continue
      let secret: Secret | null
      try {
        secret = await this.secret(source.id)
      } catch (e) {
        if (!(e instanceof KeyringError && e.code === 'secret-missing')) throw e
        secret = null
      }
      for (const meta of accounts) {
        const stored = Object.entries(meta.addresses).filter(([chain]) => chain in this._chains) as [ChainKey, string][]
        if (stored.length === 0) continue
        let derived: Partial<Record<ChainKey, string>> = {}
        if (secret?.type === 'mnemonic') derived = await this.deriveAddresses(secret, meta.index ?? 0, stored.map(([chain]) => chain))
        else if (secret?.type === 'privateKey') derived = secret.chain in this._chains ? await this.singleAddress(secret, secret.chain) : {}
        else if (secret?.type === 'tonMnemonic') derived = 'ton' in this._chains ? await this.singleAddress(secret, 'ton') : {}
        for (const [chain, address] of stored) {
          const want = derived[chain] ?? null
          if (address !== want) mismatches.push({ accountId: meta.id, chain, stored: address, derived: want })
        }
      }
    }
    if (options.repair && mismatches.length > 0) {
      await this.mutate(async (state) => {
        for (const m of mismatches) {
          const a = state.accounts.find((x) => x.id === m.accountId)
          if (!a || a.addresses[m.chain] !== m.stored) continue // changed meanwhile: leave it to the next check
          if (m.derived === null) delete a.addresses[m.chain]
          else a.addresses[m.chain] = m.derived
        }
      })
    }
    return mismatches
  }

  /**
   * Restore-time discovery: walk indexes above the source's highest one, add
   * every account `isUsed` says has activity, stop after `gapLimit` (default 1,
   * as MetaMask / Phantom do) unused accounts in a row or at `maxIndex`.
   */
  async discoverAccounts(sourceId: string, options: DiscoverOptions): Promise<AccountMeta[]> {
    const source = this.source(sourceId)
    if (source.type !== 'mnemonic') return []
    return this.discover(source, await this.secret(sourceId), options)
  }

  /** Discovery with the secret already read — one secure-storage read per call, not per index. */
  private async discover(source: SourceMeta, secret: Secret, options: DiscoverOptions): Promise<AccountMeta[]> {
    const gap = options.gapLimit ?? 1
    const max = options.maxIndex ?? 20
    if (!Number.isInteger(gap) || gap < 1) throw new KeyringError('gapLimit must be a positive integer.')
    const found: { index: number; addresses: Partial<Record<ChainKey, string>> }[] = []
    let misses = 0
    for (let index = nextIndex(this._state, source.id); index <= max && misses < gap; index++) {
      const addresses = await this.deriveAddresses(secret, index)
      if (await options.isUsed(addresses, index)) {
        found.push({ index, addresses })
        misses = 0
      } else misses++
    }
    return found.length ? this.store(source, found) : []
  }

  /**
   * Rename an account. The name is trimmed.
   *
   * @throws {@link KeyringError} `invalid-input` when the name is empty or longer than 64
   * characters.
   */
  async renameAccount(accountId: string, name: string): Promise<void> {
    const trimmed = name.trim()
    if (!trimmed || trimmed.length > 64) throw new KeyringError('An account name is 1–64 characters.')
    await this.mutate(async (state) => {
      state.accounts.find((a) => a.id === this.account(accountId).id)!.name = trimmed
    })
  }

  /** Hide or show an account. Hiding the active one moves "active" to the first visible account. */
  async setHidden(accountId: string, hidden: boolean): Promise<void> {
    await this.mutate(async (state) => {
      const a = state.accounts.find((x) => x.id === this.account(accountId).id)!
      if (hidden && state.accounts.filter((x) => !x.hidden).length === 1 && !a.hidden) throw new KeyringError('Keep at least one account visible.', 'unsupported')
      a.hidden = hidden
      if (hidden && state.activeAccountId === a.id) state.activeAccountId = firstVisible(state)
    })
  }

  /**
   * Make an account the active one.
   *
   * @throws {@link KeyringError} `unsupported` when the account is hidden.
   */
  async setActiveAccount(accountId: string): Promise<void> {
    await this.mutate(async (state) => {
      const a = this.account(accountId)
      if (a.hidden) throw new KeyringError('Show the account before making it active.', 'unsupported')
      state.activeAccountId = a.id
    })
  }

  // ---- Signing ----

  /**
   * The live account for `accountId` on `chain`. Reads the source's secret,
   * builds the chain manager, returns the account; `dispose()` zeroizes it.
   * Prefer {@link withAccount}, which disposes for you.
   */
  async getAccount<A extends IWalletAccount = IWalletAccount>(accountId: string, chain: ChainKey): Promise<AccountHandle<A>> {
    const meta = this.account(accountId)
    const source = this.source(meta.sourceId)
    const { Manager, config } = this.chain(chain)
    if (source.type !== 'mnemonic' && source.chain !== chain) throw new KeyringError(`This account is a ${source.chain} key; it has no ${chain} address.`, 'unsupported')
    const secret = await this.secret(source.id)
    let manager: WalletManager<IWalletAccount, object>
    if (secret.type === 'mnemonic') {
      manager = await this.seedManager(secret, chain)
    } else if (secret.type === 'privateKey') {
      manager = new Manager(privateKeySigner(CHAIN_SPECS[chain].curve, hex.decode(secret.key)), config ?? {})
    } else {
      manager = await this.tonManager(secret.words)
    }
    try {
      const account = (await manager.getAccount(meta.index ?? 0)) as A
      const expected = meta.addresses[chain]
      if (expected && (await account.getAddress()) !== expected) throw new KeyringError(`The ${chain} address no longer matches the stored one — the chain config or the secret changed.`, 'unsupported')
      return { account, dispose: () => manager.dispose() }
    } catch (err) {
      manager.dispose()
      throw err
    }
  }

  /** Run `fn` with the live account and dispose it afterwards, whatever happens. */
  async withAccount<T, A extends IWalletAccount = IWalletAccount>(accountId: string, chain: ChainKey, fn: (account: A) => Promise<T>): Promise<T> {
    const handle = await this.getAccount<A>(accountId, chain)
    try {
      return await fn(handle.account)
    } finally {
      handle.dispose()
    }
  }

  // ---- Post-quantum keys (experimental, testnets only) ----

  /**
   * Make the post-quantum key of one account in one chain family, and store its public record in
   * {@link AccountMeta.pq}. The key is derived from the account's BIP-39 seed as ERC-8499 does, with
   * the account's BIP-44 index as the ERC's account, so it needs no backup of its own.
   *
   * Nothing makes a key but this call: not `load`, not `addAccount`. Reads the source's secret once
   * and runs one key generation (0.3–0.5 s in TypeScript on V8; native code on a phone). Calling it
   * again computes the key again and replaces the record, which is how a record that was lost or
   * changed in storage is put right.
   *
   * @throws {@link KeyringError} `unsupported` without a post-quantum provider
   * ({@link KeyringOptions.pq}), and for an account of an imported private key or of TON-native
   * words, which have no BIP-39 seed; `not-found` for an unknown account; `invalid-input` for a
   * chain family the keyring does not have.
   */
  async addPqKey(accountId: string, family: ChainKey): Promise<PqKeyMeta> {
    const provider = requirePqProvider(this._pq)
    const { meta, source } = this.pqSeedAccount(accountId, family)
    const facts = pqKeyFacts(provider, family, meta.index)
    const secret = this.pqSeedSecret(await this.secret(source.id)) // the prompt, outside the queue
    let key: PqKeyMeta
    const seed = await seedFromMnemonic(secret.mnemonic, secret.passphrase ?? '')
    try {
      key = { ...facts, publicKey: hex.encode(await this.pqPublicKey(provider, seed, facts)) }
    } finally {
      zeroize(seed)
    }
    const keyId = pqSignKeyId(key.version, hex.decode(key.publicKey))
    await this.mutate(async (state) => {
      requireLiveSource(state, source.id)
      const live = state.sources.find((s) => s.id === source.id)!
      const account = state.accounts.find((a) => a.id === meta.id)
      if (!account) throw new KeyringError(`The account ${meta.id} was removed meanwhile; nothing was stored.`, 'not-found')
      const earlier = account.pq?.[family]
      account.pq = { ...account.pq, [family]: key }
      // A key's count is made once and kept: making the key again keeps it. Known from the start
      // only for a key new to a phrase generated here. An imported phrase may have signed
      // elsewhere, and a key that was stored before without a count has lost its count.
      const counts = (state.pqCounts ??= {})
      if (!Object.prototype.hasOwnProperty.call(counts, keyId)) {
        const storedBefore = earlier !== undefined && earlier.version === key.version && earlier.publicKey === key.publicKey
        counts[keyId] = { sourceId: source.id, count: 0, known: live.generated === true && !storedBefore }
      }
    })
    return clone(key)
  }

  /**
   * The signing count of one post-quantum key against its limit, without reading a secret: what
   * the app shows, and where it learns that a key should be replaced. `known` is false for a key
   * of an imported phrase (it may have signed in another wallet): warn the user and offer a new
   * key. `remaining` is what is left before the signers refuse (`refuseAt`, half the limit by default).
   *
   * @throws {@link KeyringError} `unsupported` without a provider and for a record of another
   * version, profile or key type than the provider's; `not-found` for an unknown account and for
   * a family whose key was never made.
   */
  async pqKeyStatus(accountId: string, family: ChainKey): Promise<PqSignStatus & { key: string }> {
    const provider = requirePqProvider(this._pq)
    const { meta } = this.pqSeedAccount(accountId, family)
    const stored = this.pqStoredKey(meta, family, provider)
    const key = pqSignKeyId(stored.version, hex.decode(stored.publicKey))
    return { ...(await this._pqCounter.status(key, provider.limit)), key }
  }

  /**
   * Forget the stored record of one post-quantum key. No secret is read. The key itself is not
   * gone: {@link addPqKey} derives the same one from the seed again.
   *
   * @throws {@link KeyringError} `not-found` for an unknown account.
   */
  async removePqKey(accountId: string, family: ChainKey): Promise<void> {
    if (!this.account(accountId).pq?.[family]) return
    await this.mutate(async (state) => {
      const account = state.accounts.find((a) => a.id === accountId)
      if (!account?.pq) return
      delete account.pq[family]
      if (Object.keys(account.pq).length === 0) delete account.pq
    })
  }

  /**
   * The live post-quantum signer of one account in one chain family. Reads the source's secret
   * once, derives the key's secret from the seed, and has the provider make the signer from it;
   * `dispose()` zeroizes it. Prefer {@link withPqSigner}, which disposes for you.
   *
   * The signer is always made from the seed. The stored public key is only compared with the one
   * the seed gives: when they differ there is no signer, and the error says how to put the record
   * right. The signer signs for testnets of its own chain family and refuses everything else.
   *
   * @throws {@link KeyringError} `unsupported` without a provider, for an account that has no
   * BIP-39 seed, for a record made under another version or key type than the provider's, and when
   * the stored public key is not the key of the seed; `not-found` for an unknown account and for a
   * family whose key was never made ({@link addPqKey}).
   */
  async getPqSigner(accountId: string, family: ChainKey): Promise<PqSignerHandle> {
    const provider = requirePqProvider(this._pq)
    const { meta, source } = this.pqSeedAccount(accountId, family)
    const key = this.pqStoredKey(meta, family, provider)
    const expected = hex.decode(key.publicKey)
    const secret = this.pqSeedSecret(await this.secret(source.id))
    let secretSeed: Uint8Array
    const seed = await seedFromMnemonic(secret.mnemonic, secret.passphrase ?? '')
    try {
      secretSeed = pqSecretSeed(seed, key.account, key.keyType)
    } finally {
      zeroize(seed)
    }
    let signer: PqSigner | undefined
    try {
      try {
        signer = await provider.signer({ secretSeed, family, expectedPublicKey: new Uint8Array(expected), counter: this._pqCounter })
      } catch (err) {
        // Was it the stored key? Ask the seed: only then is the advice to replace the record right.
        let computed: Uint8Array | undefined
        try {
          computed = pqPublicKeyBytes(await provider.publicKey(secretSeed), provider.publicKeyBytes)
        } catch { /* the provider's own failure stands */ }
        if (computed && !equalBytes(computed, expected)) throw pqMismatch(meta.id, family)
        throw err
      }
      // The signer's own word for its key, too: one that answers with another key is not handed out.
      if (!equalBytes(pqPublicKeyBytes(await signer.getPublicKey(), provider.publicKeyBytes), expected)) throw pqMismatch(meta.id, family)
    } catch (err) {
      signer?.dispose()
      throw err
    } finally {
      zeroize(secretSeed)
    }
    const live = signer
    return { signer: live, key: clone(key), dispose: () => live.dispose() }
  }

  /** Run `fn` with the live post-quantum signer and dispose it afterwards, whatever happens. */
  async withPqSigner<T>(accountId: string, family: ChainKey, fn: (signer: PqSigner, key: PqKeyMeta) => Promise<T>): Promise<T> {
    const handle = await this.getPqSigner(accountId, family)
    try {
      return await fn(handle.signer, handle.key)
    } finally {
      handle.dispose()
    }
  }

  /**
   * The bindings of one seed's accounts in one chain family: for every account of `sourceId` that
   * has a post-quantum key of `family` (hidden ones included, in creation order) and every chain in
   * `chains`, the account's legacy address and the key that takes it over. They are what
   * `commitBindings` of `@anywalletkit/pq-hash` builds a commitment from; it refuses a chain that
   * is not a testnet or not of this family. A binding's place in the list is its leaf in the tree.
   *
   * Nothing in a binding is read from storage. In this call the legacy address is derived again by
   * the chain's manager and the public key is generated again from the seed; the stored values are
   * only compared, and one that differs ends the call with no bindings at all. Reads the source's
   * secret once; costs one key generation per account.
   *
   * @throws {@link KeyringError} `unsupported` without a provider, for a source that has no BIP-39
   * seed, when `family` is not registered with the keyring, for an account that has no address of
   * `family` yet, and when a stored address or public key is not what the seed gives; `not-found`
   * for an unknown source; `invalid-input` for a chain id that is empty or named twice.
   */
  async pqBindings(sourceId: string, family: ChainKey, chains: readonly string[]): Promise<KeyringPqBinding[]> {
    const provider = requirePqProvider(this._pq)
    requireFamily(family)
    const source = this.source(sourceId)
    if (source.type !== 'mnemonic') throw noSeed(source.type)
    this.chain(family)
    const ids = [...chains]
    if (ids.some((id) => typeof id !== 'string' || id === '') || new Set(ids).size !== ids.length) throw new KeyringError('Name each chain of a binding once, by its CAIP-2 id.')
    const accounts = this._state.accounts.filter((a) => a.sourceId === sourceId && a.index !== null && a.pq?.[family] !== undefined)
    if (accounts.length === 0 || ids.length === 0) return []
    // Every record is checked before the secret is read: a refusal that needs no prompt comes first.
    const keys = accounts.map((meta) => {
      if (!meta.addresses[family]) throw new KeyringError(`Account ${meta.id} has no ${family} address yet, so there is nothing to bind; no binding was made. Call completeAddresses('${sourceId}') first.`, 'unsupported')
      return { meta, key: this.pqStoredKey(meta, family, provider) }
    })
    const secret = this.pqSeedSecret(await this.secret(sourceId))
    const out: KeyringPqBinding[] = []
    const seed = await seedFromMnemonic(secret.mnemonic, secret.passphrase ?? '')
    try {
      for (const { meta, key } of keys) {
        const address = (await this.addressesFromSeed(seed, meta.index!, [family]))[family]
        if (!address || address !== meta.addresses[family]) {
          throw new KeyringError(`The stored ${family} address of account ${meta.id} is not the one its seed gives; no binding was made. Run verifyAddresses({ repair: true }), then ask again.`, 'unsupported')
        }
        const publicKey = await this.pqPublicKey(provider, seed, key)
        if (!equalBytes(publicKey, hex.decode(key.publicKey))) throw pqMismatch(meta.id, family)
        for (const chain of ids) out.push({ chain, address, version: key.version, publicKey: new Uint8Array(publicKey) })
      }
    } finally {
      zeroize(seed)
    }
    return out
  }

  /** The seed account a post-quantum call is for, with its source; the refusal for any other. */
  private pqSeedAccount(accountId: string, family: ChainKey): { meta: AccountMeta & { index: number }; source: SourceMeta } {
    requireFamily(family)
    const meta = this.account(accountId)
    const source = this.source(meta.sourceId)
    if (source.type !== 'mnemonic' || meta.index === null) throw noSeed(source.type)
    return { meta: meta as AccountMeta & { index: number }, source }
  }

  /** The secret of a seed source as a mnemonic; the refusal when secure storage holds something else under its id. */
  private pqSeedSecret(secret: Secret): MnemonicSecret {
    if (secret.type !== 'mnemonic') throw noSeed(secret.type)
    return secret
  }

  /**
   * The stored record of the key of `family`, when it is one the provider can make a signer for:
   * the same scheme version and key type. Another version is another key, so its record is refused.
   */
  private pqStoredKey(meta: AccountMeta, family: ChainKey, provider: KeyringPqProvider): PqKeyMeta {
    const key = meta.pq?.[family]
    if (!key || meta.index === null) throw new KeyringError(`This account has no post-quantum key for the ${family} family yet: call addPqKey('${meta.id}', '${family}') first.`, 'not-found')
    const facts = pqKeyFacts(provider, family, meta.index)
    if (key.version !== facts.version || key.keyType !== facts.keyType || key.profile !== facts.profile) {
      throw new KeyringError(
        `The stored ${family} post-quantum key of this account was made as '${key.version}'${key.profile ? ` (${key.profile})` : ''} under the key type '${key.keyType}'; the provider makes '${facts.version}' (${facts.profile}) under '${facts.keyType}'. That is another key: call addPqKey('${meta.id}', '${family}') to make it.`,
        'unsupported',
      )
    }
    if (key.publicKey.length !== 2 * provider.publicKeyBytes) throw pqMismatch(meta.id, family)
    return key
  }

  /**
   * The public key of one post-quantum key, computed from the BIP-39 seed: the keyring derives the
   * key's secret, the provider generates the key from it, and the secret is zeroized whatever happens.
   */
  private async pqPublicKey(provider: KeyringPqProvider, seed: Uint8Array, key: { account: number; keyType: string }): Promise<Uint8Array> {
    const secretSeed = pqSecretSeed(seed, key.account, key.keyType)
    try {
      return pqPublicKeyBytes(await provider.publicKey(secretSeed), provider.publicKeyBytes)
    } finally {
      zeroize(secretSeed)
    }
  }

  // ---- Internals ----

  /**
   * An adopted id must already hold THIS seed and passphrase: the accounts' addresses come from the
   * phrase passed in, every signature from what the id holds. One secure-storage read (one prompt).
   */
  private async assertAdoptable(adoptId: string, phrase: string, passphrase: string): Promise<void> {
    const stored = parseStored(await this._secrets.get(adoptId))
    const same = stored !== null && stored.type === 'mnemonic' && typeof stored.mnemonic === 'string' && normalizeMnemonic(stored.mnemonic) === phrase && (stored.passphrase ?? '') === passphrase
    if (!same) throw new KeyringError(`The secret under id "${adoptId}" is missing or is not this seed phrase and passphrase; nothing was adopted.`, 'invalid-input')
  }

  /** Refusals before a source is added: the same secret again, or an id that cannot be adopted. */
  private assertCanAdd(state: KeyringState, meta: Omit<SourceMeta, 'id' | 'createdAt'>, adoptId?: string): void {
    const dupe = state.sources.find((s) => s.fingerprint === meta.fingerprint)
    if (dupe) throw new KeyringError(`This ${meta.type === 'mnemonic' ? 'seed phrase' : 'key'} is already in the wallet as "${dupe.label}".`, 'duplicate')
    // A pending delete would wipe a secret adopted under the same id.
    if (adoptId !== undefined && (!/^[A-Za-z0-9_-]{1,64}$/.test(adoptId) || state.sources.some((s) => s.id === adoptId) || (state.pendingSecretDeletes ?? []).includes(adoptId))) {
      throw new KeyringError(`Cannot adopt the secret under id "${adoptId}".`, 'invalid-input')
    }
  }

  private async addSource(meta: Omit<SourceMeta, 'id' | 'createdAt'>, secret: Secret, indexes: (number | null)[], adoptId?: string): Promise<{ source: SourceMeta; accounts: AccountMeta[] }> {
    this.assertCanAdd(this._state, meta, adoptId) // early answer, before the derivation work
    const source: SourceMeta = { ...meta, id: adoptId ?? newId(), createdAt: Date.now() }
    const prepared: { index: number | null; addresses: Partial<Record<ChainKey, string>> }[] = []
    for (const index of indexes) prepared.push({ index, addresses: index === null ? await this.singleAddress(secret, source.chain!) : await this.deriveAddresses(secret, index) })
    let wrote = false
    let created: AccountMeta[] = []
    try {
      // The duplicate check and the secret write run inside the serialized change, so two
      // imports of one phrase at once cannot both pass the check.
      await this.mutate(async (state) => {
        this.assertCanAdd(state, meta, adoptId)
        if (adoptId === undefined) { await this._secrets.set(source.id, JSON.stringify(secret)); wrote = true }
        state.sources.push(source)
        created = addAccounts(state, source, prepared)
      })
    } catch (err) {
      if (wrote) await this._secrets.delete(source.id).catch(() => undefined)
      throw err
    }
    return { source: clone(source), accounts: clone(created) }
  }

  /** Persist prepared accounts of an existing source. */
  private async store(source: SourceMeta, prepared: { index: number | null; addresses: Partial<Record<ChainKey, string>> }[], name?: string): Promise<AccountMeta[]> {
    let created: AccountMeta[] = []
    await this.mutate(async (state) => {
      requireLiveSource(state, source.id)
      created = addAccounts(state, source, prepared, name)
    })
    return clone(created)
  }

  /**
   * Delete the secrets of removed sources (`pendingSecretDeletes`), then drop the ids that went.
   * Never throws: what fails stays pending for the next load.
   */
  private async purgeSecrets(): Promise<void> {
    const pending = this._state.pendingSecretDeletes ?? []
    if (pending.length === 0) return
    const done: string[] = []
    for (const id of pending) {
      try {
        await this._secrets.delete(id)
        done.push(id)
      } catch { /* stays pending */ }
    }
    if (done.length === 0) return
    await this.mutate(async (state) => {
      const left = (state.pendingSecretDeletes ?? []).filter((id) => !done.includes(id))
      if (left.length > 0) state.pendingSecretDeletes = left
      else delete state.pendingSecretDeletes
    }).catch(() => undefined)
  }

  /** Addresses of seed account `index` on every registered chain (or just `chains`). */
  private async deriveAddresses(secret: Secret, index: number, chains: ChainKey[] = this.chains): Promise<Partial<Record<ChainKey, string>>> {
    if (secret.type !== 'mnemonic') throw new KeyringError('Only a seed phrase derives indexed accounts.', 'unsupported')
    const seed = await seedFromMnemonic(secret.mnemonic, secret.passphrase ?? '')
    try {
      return await this.addressesFromSeed(seed, index, chains)
    } finally {
      zeroize(seed)
    }
  }

  /** Addresses of seed account `index` on `chains`, from the 64-byte BIP-39 seed. The caller zeroizes the seed. */
  private async addressesFromSeed(seed: Uint8Array, index: number, chains: ChainKey[]): Promise<Partial<Record<ChainKey, string>>> {
    const out: Partial<Record<ChainKey, string>> = {}
    for (const chain of chains) {
      const { Manager, config } = this.chain(chain)
      const manager = new Manager(LocalSigner.fromSeed(seed, CHAIN_SPECS[chain].curve, CHAIN_SPECS[chain].root), config ?? {})
      try {
        out[chain] = await (await manager.getAccount(index)).getAddress()
      } finally {
        manager.dispose()
      }
    }
    return out
  }

  private async singleAddress(secret: Secret, chain: ChainKey): Promise<Partial<Record<ChainKey, string>>> {
    if (secret.type === 'privateKey') return { [chain]: await this.withKeyAccount(chain, hex.decode(secret.key), (a) => a.getAddress()) }
    if (secret.type === 'tonMnemonic') return { ton: await this.withTonMnemonicAccount(secret.words, (a) => a.getAddress()) }
    throw new KeyringError('A seed phrase has indexed accounts.', 'unsupported')
  }

  private async seedManager(secret: Extract<Secret, { type: 'mnemonic' }>, chain: ChainKey): Promise<WalletManager<IWalletAccount, object>> {
    const { Manager, config } = this.chain(chain)
    const seed = await seedFromMnemonic(secret.mnemonic, secret.passphrase ?? '')
    try {
      return new Manager(LocalSigner.fromSeed(seed, CHAIN_SPECS[chain].curve, CHAIN_SPECS[chain].root), config ?? {})
    } finally {
      zeroize(seed)
    }
  }

  private async withKeyAccount<T>(chain: ChainKey, privateKey: Uint8Array, fn: (a: IWalletAccount) => Promise<T>): Promise<T> {
    const { Manager, config } = this.chain(chain)
    const manager = new Manager(privateKeySigner(CHAIN_SPECS[chain].curve, privateKey), config ?? {})
    try {
      return await fn(await manager.getAccount(0))
    } finally {
      manager.dispose()
    }
  }

  private async tonManager(words: string): Promise<WalletManager<IWalletAccount, object>> {
    const { Manager, config } = this.chain('ton')
    const fromTonMnemonic = (Manager as unknown as { fromTonMnemonic?: (w: string, c: object) => Promise<WalletManager<IWalletAccount, object>> }).fromTonMnemonic
    if (typeof fromTonMnemonic !== 'function') throw new KeyringError('The registered TON manager cannot import TON-native mnemonics.', 'unsupported')
    try {
      return await fromTonMnemonic.call(Manager, words, config ?? {})
    } catch (err) {
      throw new KeyringError(`Not a valid TON mnemonic: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  private async withTonMnemonicAccount<T>(words: string, fn: (a: IWalletAccount) => Promise<T>): Promise<T> {
    const manager = await this.tonManager(words)
    try {
      return await fn(await manager.getAccount(0))
    } finally {
      manager.dispose()
    }
  }

  private async secret(sourceId: string): Promise<Secret> {
    const raw = await this._secrets.get(sourceId)
    if (raw === null) throw new KeyringError('The secret for this wallet is missing from secure storage.', 'secret-missing')
    return JSON.parse(raw) as Secret
  }

  private nextLabel(prefix: string): string {
    return `${prefix} ${this._state.sources.length + 1}`
  }

  private source(id: string): SourceMeta {
    const s = this._state.sources.find((x) => x.id === id)
    if (!s) throw new KeyringError(`No key source ${id}.`, 'not-found')
    return s
  }

  private account(id: string): AccountMeta {
    const a = this._state.accounts.find((x) => x.id === id)
    if (!a) throw new KeyringError(`No account ${id}.`, 'not-found')
    return a
  }

  private chain(chain: ChainKey): KeyringChain {
    const c = this._chains[chain]
    if (!c) throw new KeyringError(`The ${chain} chain is not registered with this keyring.`, 'unsupported')
    return c
  }

  /** Serialize state changes: apply to a copy, persist, then swap in. A failed save leaves memory unchanged. */
  private mutate(change: (state: KeyringState) => Promise<void>): Promise<void> {
    const run = this._queue.then(async () => {
      const next = clone(this._state)
      await change(next)
      await this._storage.save(next)
      this._state = next
    })
    this._queue = run.catch(() => undefined)
    return run
  }
}

/** One stored address that does not match its key ({@link Keyring.verifyAddresses}). */
export interface AddressMismatch {
  accountId: string
  chain: ChainKey
  /** What the metadata says. */
  stored: string
  /** What the key derives; `null` when nothing stands behind the address (no secret, or a chain the key does not sign on). */
  derived: string | null
}

/**
 * Options for {@link Keyring.discoverAccounts}: how to tell a used account and when to stop
 * probing.
 */
export interface DiscoverOptions {
  /** Whether account `index` (its addresses per chain) has balance or history. The app supplies it — the SDK has no indexer. */
  isUsed: (addresses: Partial<Record<ChainKey, string>>, index: number) => Promise<boolean>
  /** Unused accounts in a row before stopping. Default 1 (MetaMask / Phantom); BIP-44 says 20 for addresses. */
  gapLimit?: number
  /** Highest index probed. Default 20. */
  maxIndex?: number
}

/** Deep copy of JSON-safe state (Hermes has no structuredClone). */
function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

/**
 * A loaded state with only the well-formed post-quantum records left in it (see `validPqKeys`).
 * An account without a `pq` field is not touched, and nothing here throws: whatever is wrong with
 * a record, the wallet opens.
 */
function keepValidPqKeys(state: KeyringState): KeyringState {
  const sources: unknown = state.sources
  const accounts: unknown = state.accounts
  const seeds = new Set<unknown>()
  if (Array.isArray(sources)) for (const s of sources as Partial<SourceMeta>[]) if (s !== null && typeof s === 'object' && s.type === 'mnemonic') seeds.add(s.id)
  if (Array.isArray(accounts)) {
    for (const account of accounts as (AccountMeta | null)[]) {
      if (account === null || typeof account !== 'object' || !('pq' in account)) continue
      const keys = validPqKeys(account, seeds.has(account.sourceId))
      if (keys) account.pq = keys
      else delete account.pq
    }
  }
  if ('pqCounts' in state) {
    const raw: unknown = state.pqCounts
    const counts = validPqCounts(raw) ?? {}
    // A stored count that is not well-formed is a lost count. It stays, as not known, when its
    // key is one of a stored account. When its key cannot be named, no key of any phrase counts as
    // new any more: a key made later may be that one.
    let unnamed = raw === null || typeof raw !== 'object' || Array.isArray(raw)
    if (!unnamed) {
      for (const key of Object.keys(raw as object)) {
        if (Object.prototype.hasOwnProperty.call(counts, key)) continue
        const owner = Array.isArray(accounts) ? pqSourceOfKey(state, key) : undefined
        if (owner === undefined) {
          unnamed = true
          continue
        }
        const entry: unknown = (raw as Record<string, unknown>)[key]
        const count: unknown = entry !== null && typeof entry === 'object' ? (entry as Record<string, unknown>).count : undefined
        counts[key] = { sourceId: owner, count: typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : 0, known: false }
      }
    }
    if (unnamed && Array.isArray(sources)) for (const s of sources as Partial<SourceMeta>[]) if (s !== null && typeof s === 'object') delete s.generated
    if (Object.keys(counts).length > 0) state.pqCounts = counts
    else delete state.pqCounts
  }
  return state
}

/** @throws {@link KeyringError} `invalid-input` for {@link KeyringOptions.pqSigning} that is not what it says. */
function checkPqSigning(options: unknown): void {
  if (options === undefined) return
  if (options === null || typeof options !== 'object') throw new KeyringError('pqSigning is an object: { refuseAt?, onUnknown? }.')
  const { refuseAt, onUnknown } = options as Record<string, unknown>
  if (onUnknown !== undefined && typeof onUnknown !== 'function') throw new KeyringError('pqSigning.onUnknown is a function.')
  if (refuseAt !== undefined && !(typeof refuseAt === 'number' && refuseAt > 0 && refuseAt <= 1)) {
    throw new KeyringError(`pqSigning.refuseAt is a share of the limit, more than 0 and at most 1; got ${String(refuseAt)}.`)
  }
}

/** The source of the seed account whose stored post-quantum key has the id `key`, if one has it. */
function pqSourceOfKey(state: KeyringState, key: string): string | undefined {
  for (const account of state.accounts) {
    for (const record of Object.values(account.pq ?? {})) {
      if (record && `${record.version}:${record.publicKey}` === key) return account.sourceId
    }
  }
  return undefined
}

/** @throws {@link KeyringError} `invalid-input` unless `family` is one of the keyring's chain families. */
function requireFamily(family: ChainKey): void {
  if (typeof family !== 'string' || !isChainKey(family)) throw new KeyringError(`A post-quantum key belongs to one chain family (${CHAIN_KEYS.join(', ')}); got '${String(family)}'.`)
}

/** The refusal for a source that has no BIP-39 seed: a post-quantum key is derived from one. */
function noSeed(type: SourceType): KeyringError {
  const why = type === 'tonMnemonic' ? 'This wallet holds TON-native 24 words, which are not a BIP-39 seed' : type === 'privateKey' ? 'This account is one imported private key, with no seed behind it' : 'This source holds no seed phrase'
  return new KeyringError(`A post-quantum key is derived from a BIP-39 seed (ERC-8499). ${why}. Import or create a seed phrase to get post-quantum keys.`, 'unsupported')
}

/** The refusal when a stored post-quantum public key is not the key of the seed. */
function pqMismatch(accountId: string, family: ChainKey): KeyringError {
  return new KeyringError(
    `The stored ${family} post-quantum public key of account ${accountId} is not the key of its seed: the record was changed in storage, or it was made for another seed. Nothing was signed or bound. Do not use the stored key, or an address or a commitment built from it; call addPqKey('${accountId}', '${family}') to compute the key from the seed again and replace the record.`,
    'unsupported',
  )
}

/** Add a source's prepared accounts to `state` (ids already there are skipped); the ones it made. */
/** The next unused index of a seed source in `state` (a hidden index is never reused). */
function nextIndex(state: KeyringState, sourceId: string): number {
  const used = state.accounts.filter((a) => a.sourceId === sourceId && a.index !== null).map((a) => a.index!)
  return used.length ? Math.max(...used) + 1 : 0
}

/** Add prepared accounts to `state`; returns the entries as stored (an id already present keeps its own). */
function addAccounts(state: KeyringState, source: SourceMeta, prepared: { index: number | null; addresses: Partial<Record<ChainKey, string>> }[], name?: string): AccountMeta[] {
  const created: AccountMeta[] = prepared.map(({ index, addresses }) => ({
    id: index === null ? source.id : `${source.id}/${index}`,
    sourceId: source.id,
    index,
    name: name ?? '',
    hidden: false,
    addresses,
  }))
  const stored = created.map((a) => {
    const existing = state.accounts.find((x) => x.id === a.id)
    if (existing) return existing
    a.name ||= `Account ${state.accounts.length + 1}`
    state.accounts.push(a)
    return a
  })
  state.activeAccountId ??= stored[0]?.id ?? null
  return stored
}

function firstVisible(state: KeyringState): string | null {
  return state.accounts.find((a) => !a.hidden)?.id ?? null
}

function newId(): string {
  const b = new Uint8Array(8)
  globalThis.crypto.getRandomValues(b)
  return hex.encode(b)
}

/** A user-facing reason a phrase failed BIP-39 validation (never echoes the words). */
function mnemonicProblem(phrase: string): string {
  const n = phrase ? phrase.split(' ').length : 0
  if (![12, 15, 18, 21, 24].includes(n)) return `A seed phrase has 12, 15, 18, 21 or 24 words; this one has ${n}.`
  return 'This seed phrase is not valid — a word is misspelled, not in the English BIP-39 list, or the checksum does not match.'
}
