/**
 * Post-quantum keys from the BIP-39 seed the wallet already has (RFC 0001, section 5.3).
 *
 * The derivation is ERC-8499, "Hash-Based Key Derivation from BIP-39" (status Draft), as of its text
 * of 2026-11-27 (ethereum/ERCs e4f5340; the same up to the revision of 2026-12-11): HMAC-SHA512
 * only, no BIP-32, no path and no purpose number. The ERC has since moved to the SLIP-0028 path
 * (2026-12-18) and recovers `HBKD/v1` keys under their original label; this package's draft testnet
 * keys stay on `HBKD/v1` until the release that takes a final derivation (RFC 0001, 5.3). A key is
 * named by an account and a key type:
 *
 *   R    = HKDF-Extract(salt = "HBKD/v1", IKM = bip39Seed)                         64 bytes
 *   seed = HKDF-Expand(R, 0x01 ‖ be32(account) ‖ be16(L) ‖ len8(t) ‖ t, L)         SHA-512
 *
 * `t` is the key type, a string that fixes the scheme, its parameters and how a seed becomes a key
 * pair. Nothing new has to be backed up: the mnemonic covers every key, and a stateless scheme is
 * safe to restore any number of times.
 *
 * WHAT IS NOT SETTLED. ERC-8499 defines the key types of SLH-DSA and no other. A key type for
 * leanSPHINCS has to come from the proposal that defines it (`eip-N/…` or `erc-N/…`), and none
 * exists yet (RFC 0001, open question Q2). Until one does, this package derives leanSPHINCS keys
 * under key types of its own ({@link leanSphincsKeyType}). ERC-8499 asks a key type to name the
 * parameter set, the signature limit and every option that changes the public key: ours name the
 * set (`e03316d`), the profile (`std` or `auto`, which fixes both the pruning and the limit) and the
 * chain family, and say `testnet`:
 *
 * - ERC-8499 requires another string for another procedure, so the final key type is a different
 *   string and no key derived here is ever a key of the final scheme. A change to this draft is a
 *   new string, never an edit.
 * - The signers and the commitment act only for testnets (`testnets.ts`). The derivation itself and
 *   the scheme functions take no chain and are not behind that lock: whoever calls them with a seed
 *   is outside the SDK's signers.
 *
 * One key per account and chain family. ERC-8499 has no chain in a key's name, and a key type may
 * not name two procedures, but two key types may name the same one. So each chain family has its
 * own key type string ({@link leanSphincsKeyType}), and account `n` has one leanSPHINCS key for the
 * EVM networks, another for Tron, another for Solana, and so on. The same public key never appears
 * in two families, so nothing on-chain links an account's addresses across them. Inside a family
 * the key is one: an EVM account has the same key, and the same address, on every EVM network.
 * What a signature is valid for is still fixed by the signed bytes (a transaction hash, or
 * `pqDigest`, which names the chain); the signers add that a key signs only for its own family.
 */
import { expand, extract } from '@noble/hashes/hkdf.js'
import { sha512 } from '@noble/hashes/sha2.js'
import type { PqAlgorithm } from '@anywalletkit/core'
import { LEAN_SPHINCS_PINNED, LEAN_SPHINCS_PROFILES, type LeanSphincsProfile } from './lean-sphincs.js'

/** The derivation's version: the HKDF salt of ERC-8499. Stored with every derived key. */
export const HBKD_VERSION = 'HBKD/v1'

/**
 * The chain families of the SDK (`NetworkFamily` in `@anywalletkit/networks`; a test keeps the two
 * equal). A leanSPHINCS key belongs to exactly one.
 */
export type PqChainFamily = 'evm' | 'solana' | 'ton' | 'tron' | 'btc' | 'near' | 'zcash'

/** Every chain family, in the order of the SDK's own table. */
export const PQ_CHAIN_FAMILIES: readonly PqChainFamily[] = Object.freeze(['evm', 'solana', 'ton', 'tron', 'btc', 'near', 'zcash'])

const FAMILY_OF_NAMESPACE = new Map<string, PqChainFamily>([
  ['eip155', 'evm'],
  ['solana', 'solana'],
  ['ton', 'ton'],
  ['tron', 'tron'],
  ['bip122', 'btc'],
  ['bitcoin', 'btc'],
  ['near', 'near'],
  ['zcash', 'zcash'],
])

/** The family of a CAIP-2 chain id, by its namespace; `undefined` for a namespace the SDK has no family for. */
export function pqFamilyOf(chain: string): PqChainFamily | undefined {
  // A whole CAIP-2 id, not a bare namespace and not `eip155:1:2`.
  if (typeof chain !== 'string' || !/^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}$/.test(chain)) return undefined
  return FAMILY_OF_NAMESPACE.get(chain.slice(0, chain.indexOf(':')))
}

/**
 * The one spelling of an account that is hashed into a digest or a commitment leaf. An EVM address
 * is written in lowercase, so its EIP-55 checksum spelling and its lowercase spelling give the
 * same bytes. For every other family the string is taken as it is: a TON address has a raw and a
 * friendly form and a Tron address a base58 and a hex form, and the vault specification of each
 * chain fixes which one is signed (RFC 0001, section 7).
 *
 * @throws RangeError for an EVM account that is not `0x` and 40 hex digits, and for an empty one.
 */
export function canonicalAccount(chain: string, account: string): string {
  if (typeof account !== 'string' || account === '') throw new RangeError('An account is a non-empty string.')
  if (pqFamilyOf(chain) !== 'evm') return account
  if (!/^0x[0-9a-fA-F]{40}$/.test(account)) throw new RangeError(`An EVM account is 0x and 40 hex digits; got '${account}'.`)
  return account.toLowerCase()
}

/**
 * The start of every draft key type of leanSPHINCS: named by its definer (the project's root
 * domain), as ERC-8499 asks of a key type the ERC does not define. It names the pinned parameter
 * set (`e03316d`, the set of `hegota-devnet-0`) and says `testnet`.
 *
 * Earlier drafts (`anywallet.tech/lean-sphincs/draft-0-testnet/<family>`, the set
 * `lean-sphincs/v0+c4474ed`) are dead with their parameter set; their keys are not keys of this one.
 */
export const LEAN_SPHINCS_KEY_TYPE_DRAFT = `anywallet.tech/lean-sphincs/${LEAN_SPHINCS_PINNED.id}-testnet`

/** How a profile is spelled in a key type. */
const PROFILE_IN_KEY_TYPE: Readonly<Record<LeanSphincsProfile, string>> = Object.freeze({ standard: 'std', automated: 'auto' })

/**
 * The draft key type of leanSPHINCS for one profile and one chain family:
 * {@link LEAN_SPHINCS_KEY_TYPE_DRAFT}, `/`, `std` or `auto`, `/`, the family. For example
 * `anywallet.tech/lean-sphincs/e03316d-testnet/std/evm`. A stateless key type with a 32-byte seed
 * (leanSPHINCS's `SK.seed`). The profile fixes the pruning of the top tree, so the public key, and
 * the signature limit: 340,000 requests per key (`std`) or 32,610,000 (`auto`). The fourteen strings
 * of one set name two procedures from a seed to a key pair; the families differ so that the keys of
 * an account differ.
 *
 * @throws RangeError for a family the SDK does not have and for an unknown profile.
 */
export function leanSphincsKeyType(family: PqChainFamily, profile: LeanSphincsProfile = 'standard'): string {
  if (!PQ_CHAIN_FAMILIES.includes(family)) throw new RangeError(`A leanSPHINCS key belongs to one chain family (${PQ_CHAIN_FAMILIES.join(', ')}); got '${String(family)}'.`)
  if (!LEAN_SPHINCS_PROFILES.includes(profile)) throw new RangeError(`A leanSPHINCS profile is 'standard' or 'automated'; got '${String(profile)}'.`)
  return `${LEAN_SPHINCS_KEY_TYPE_DRAFT}/${PROFILE_IN_KEY_TYPE[profile]}/${family}`
}

/** The ERC-8499 key type and seed length of each SLH-DSA set this package can derive: defined by the ERC itself. */
const KEY_TYPES = new Map<string, { keyType: string; length: number }>([
  // The seed is SK.seed ‖ SK.prf ‖ PK.seed, n = 16 bytes each.
  ['slh-dsa-sha2-128s', { keyType: 'SLH-DSA-SHA2-128s', length: 48 }],
  ['slh-dsa-sha2-128f', { keyType: 'SLH-DSA-SHA2-128f', length: 48 }],
  ['slh-dsa-shake-128s', { keyType: 'SLH-DSA-SHAKE-128s', length: 48 }],
])

/** Seed lengths of the key types ERC-8499 defines itself (the only ones without a `/`). */
const ERC_KEY_TYPES = /^SLH-DSA-(SHA2|SHAKE)-(128|192|256)[sf]$/
const ERC_SEED_BYTES: Record<string, number> = { '128': 48, '192': 72, '256': 96 }

/**
 * The key type and seed length ERC-8499 derives `algorithm` under. leanSPHINCS has one key type
 * per profile and chain family and needs `family` (the profile defaults to `standard`); the SLH-DSA
 * sets have the ERC's one key type and take neither.
 *
 * @throws RangeError for a lattice scheme (ERC-8499 derives hash-based keys only), for leanSPHINCS
 * without a family, and for an SLH-DSA set with a family or a profile.
 */
export function pqKeyType(algorithm: PqAlgorithm, family?: PqChainFamily, profile?: LeanSphincsProfile): { keyType: string; length: number } {
  if (algorithm === 'lean-sphincs') {
    if (family === undefined) throw new RangeError('A leanSPHINCS key is derived for one chain family: name it.')
    return { keyType: leanSphincsKeyType(family, profile ?? 'standard'), length: 32 }
  }
  const found = KEY_TYPES.get(algorithm)
  if (!found) throw new RangeError(`No hash-based key type for '${algorithm}': ERC-8499 derives hash-based keys only.`)
  if (family !== undefined) throw new RangeError(`ERC-8499 defines one key type for '${algorithm}', with no chain family in it.`)
  if (profile !== undefined) throw new RangeError(`'${algorithm}' has no profiles.`)
  return { ...found }
}

/**
 * The root secret of ERC-8499: `HKDF-Extract("HBKD/v1", ikm)`, 64 bytes. `ikm` is the 64-byte
 * BIP-39 seed, or at least 32 random bytes for a holder without a phrase. The caller zeroizes it.
 */
export function hbkdRoot(ikm: Uint8Array): Uint8Array {
  if (!(ikm instanceof Uint8Array) || ikm.length < 32) throw new RangeError('The input of a root is the 64-byte BIP-39 seed, or at least 32 random bytes.')
  return extract(sha512, ikm, new TextEncoder().encode(HBKD_VERSION))
}

/**
 * The seed of the stateless key of type `keyType` for `account`, `length` bytes (ERC-8499,
 * "Stateless keys"). The caller owns the result and zeroizes it.
 *
 * @throws RangeError for a root that is not 64 bytes, an account outside 0 … 2^32 − 1, a length
 * outside 32 … 16320, a key type that is not 1 to 255 printable ASCII characters without a space,
 * a key type with an empty definer before its `/`,
 * and a key type without `/` that ERC-8499 does not define or whose length is not the ERC's.
 */
export function hbkdStatelessSeed(root: Uint8Array, account: number, keyType: string, length: number): Uint8Array {
  if (!(root instanceof Uint8Array) || root.length !== 64) throw new RangeError('A root secret is 64 bytes.')
  if (!Number.isInteger(account) || account < 0 || account > 0xffffffff) throw new RangeError(`Bad account ${account}.`)
  if (!Number.isInteger(length) || length < 32 || length > 16320) throw new RangeError(`A seed is 32 to 16320 bytes; got ${length}.`)
  if (typeof keyType !== 'string' || !/^[\x21-\x7e]{1,255}$/.test(keyType)) throw new RangeError('A key type is 1 to 255 printable ASCII characters, without a space.')
  if (keyType.startsWith('/')) throw new RangeError('A key type that is not of ERC-8499 starts with the name of its definer, then `/`.')
  if (!keyType.includes('/')) {
    const erc = ERC_KEY_TYPES.exec(keyType)
    if (!erc) throw new RangeError(`'${keyType}' is not a key type of ERC-8499; any other key type starts with its definer and '/'.`)
    if (length !== ERC_SEED_BYTES[erc[2]!]) throw new RangeError(`The seed of ${keyType} is ${ERC_SEED_BYTES[erc[2]!]} bytes.`)
  }
  const info = new Uint8Array(8 + keyType.length)
  const view = new DataView(info.buffer)
  info[0] = 0x01 // a stateless key
  view.setUint32(1, account, false)
  view.setUint16(5, length, false)
  info[7] = keyType.length
  for (let i = 0; i < keyType.length; i++) info[8 + i] = keyType.charCodeAt(i)
  return expand(sha512, root, info, length)
}

/**
 * The secret seed of `algorithm` for `account`, from the 64-byte BIP-39 seed: 32 bytes for
 * leanSPHINCS (a testnet key of the draft key type of `family` and `profile`), 48 for the SLH-DSA
 * sets (no family, no profile). The caller owns the result and zeroizes it; the root is wiped here.
 *
 * @throws RangeError for a seed that is not 64 bytes, and as {@link pqKeyType} and
 * {@link hbkdStatelessSeed} do.
 */
export function derivePqSecretSeed(seed: Uint8Array, algorithm: PqAlgorithm, account = 0, family?: PqChainFamily, profile?: LeanSphincsProfile): Uint8Array {
  if (!(seed instanceof Uint8Array) || seed.length !== 64) throw new RangeError('A BIP-39 seed is 64 bytes.')
  const { keyType, length } = pqKeyType(algorithm, family, profile)
  const root = hbkdRoot(seed)
  try {
    return hbkdStatelessSeed(root, account, keyType, length)
  } finally {
    root.fill(0)
  }
}
