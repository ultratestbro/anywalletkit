import raw from '../vectors/derivation.json'

export type ChainKey = 'evm' | 'btc' | 'ton' | 'tron' | 'solana' | 'near' | 'zcash'

export interface VectorAccount {
  index: number
  path: string
  address: string
  /** Hex. Compressed secp256k1 (33 bytes) or ed25519 (32 bytes). */
  publicKey: string
  /** Chain-conventional encoding of `sign(message)`. */
  signMessage: string
  /** EVM only. */
  signTransaction?: string
  signTypedData?: string
}

/** One post-quantum key of the `pq` section: the key of seed account `index` in one chain family. */
export interface PqVectorAccount {
  /** The account's BIP-44 index, which is the key's ERC-8499 account. */
  index: number
  /** Hex, 32 bytes: the key's secret, derived from the BIP-39 seed as ERC-8499 does under the family's key type. */
  secretSeed: string
  /** Hex, 36 bytes in `lean-sphincs/e03316d`: leanSPHINCS key generation of `secretSeed` under the vectors' profile. */
  publicKey: string
}

/**
 * Post-quantum keys from the BIP-39 seed (RFC 0001, section 5.3): one leanSPHINCS key per account
 * and chain family. The key types are drafts, so these are testnet keys.
 */
export interface PqDerivationVectors {
  /** The day the vectors were recorded. */
  recordedAt: string
  /** The derivation in words, and the implementations the values were recorded from. */
  source: string
  /** The signature scheme: `lean-sphincs`. */
  algorithm: string
  /** The pinned parameter set, e.g. `lean-sphincs/e03316d`. */
  version: string
  /** The keys' profile: `standard`. The profile is part of the key type and of the key. */
  profile: string
  /** The derivation's version: `HBKD/v1` (ERC-8499). */
  derivation: string
  /** The ERC-8499 key type of each chain family. */
  keyTypes: Record<ChainKey, string>
  /** Per chain family and seed name (a key of `seeds`, empty passphrase): the keys of accounts 0 to 4. */
  vectors: Record<ChainKey, Record<string, { accounts: PqVectorAccount[] }>>
}

export interface DerivationVectors {
  generatedAt: string
  message: string
  evmTx: Record<string, unknown>
  evmTypedData: Record<string, unknown>
  seeds: Record<string, string>
  vectors: Record<ChainKey, Record<string, { accounts: VectorAccount[] }>>
  /** Post-quantum keys of the same seeds (RFC 0001). */
  pq: PqDerivationVectors
}

/** Pinned derivation vectors: addresses, public keys and signatures per chain for three test seeds. */
export const derivationVectors = raw as unknown as DerivationVectors
