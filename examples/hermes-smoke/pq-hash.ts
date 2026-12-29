/**
 * @anywalletkit/pq-hash in the Hermes VM: leanSPHINCS VERIFICATION against the known answers of the
 * pinned set (`lean-sphincs/e03316d`, the Lean specification's tests and the upstream EVM cases), of
 * signatures of hashes as the signers make them (the hash and four zero bytes, as EIP-8141 checks
 * them), the digest helper and the seed derivation. Signing is not run here: it takes tens of seconds
 * on Hermes (RFC 0001, section 5.5), which is why phones sign through a native module and verify in
 * TypeScript. The verification time is printed: it is what every signature on a phone pays before release.
 */
import { derivationVectors } from '@anywalletkit/conformance'
import { LEAN_SPHINCS_VERSION, PQ_TESTNET_ONLY, derivePqSecretSeed, isPqChainAllowed, leanSphincsVerify, leanSphincsVerifyHash, pqDigest } from '@anywalletkit/pq-hash'
import vectors from '../../packages/pq-hash/vectors/lean-sphincs.json'
import hashVectors from '../../packages/pq-hash/vectors/lean-sphincs-hash-signer.json'

type Check = (what: string, ok: boolean, detail?: string) => void
const bytes = (hex: string) => Uint8Array.from(hex.replace(/^0x/, '').match(/../g)!.map((b) => parseInt(b, 16)))
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
/** Keccak-f calls of one verification that succeeds, as the specification states it for the pinned set. */
const VERIFY_PERMUTATIONS = 829

export function smokePqHash(check: Check, note: (line: string) => void): void {
  check('pq-hash: the vectors are of the pinned set', vectors.scheme === LEAN_SPHINCS_VERSION && hashVectors.scheme === LEAN_SPHINCS_VERSION, `${vectors.scheme} / ${LEAN_SPHINCS_VERSION}`)
  let valid = 0
  let ms = 0
  const wrong: string[] = []
  for (const v of vectors.verify) {
    const stats = { permutations: 0 }
    const t = Date.now()
    const ok = leanSphincsVerify(bytes(v.publicKey), bytes(v.message), bytes(v.signature), stats)
    if (v.valid) {
      ms += Date.now() - t
      valid++
      if (stats.permutations !== VERIFY_PERMUTATIONS) wrong.push(`${v.name}: ${stats.permutations} permutations`)
    }
    if (ok !== v.valid) wrong.push(`${v.name}: ${ok}, expected ${v.valid}`)
  }
  check(`pq-hash: leanSPHINCS answers every verification vector (${vectors.verify.length}, ${valid} valid, ${VERIFY_PERMUTATIONS} permutations each)`, wrong.length === 0 && valid >= 10, wrong.slice(0, 3).join('; '))
  const first = vectors.verify.find((v) => v.valid)!
  const bad = bytes(first.signature)
  bad[100] = bad[100]! ^ 1
  check('pq-hash: leanSPHINCS refuses a flipped bit', !leanSphincsVerify(bytes(first.publicKey), bytes(first.message), bad))
  for (const v of hashVectors.signatures) {
    check(`pq-hash: a signature of a hash verifies (${v.name})`, leanSphincsVerifyHash(bytes(v.publicKey), bytes(v.hash), bytes(v.signature)))
  }
  const seed = bytes('5eb00bbddcf069084889a8ab9155568165f5c453ccb85e70811aaed6f6da5fc19a5ac40b389cd370d086206dec8aa6c43daea6690f20ad3d8d48b2d2ce9e38e4')
  const pinned = (family: 'evm' | 'tron') => derivationVectors.pq.vectors[family]['bip39-abandon-12']!.accounts[0]!.secretSeed
  check('pq-hash: ERC-8499 derivation from the BIP-39 seed, EVM family', hex(derivePqSecretSeed(seed, 'lean-sphincs', 0, 'evm')) === pinned('evm'))
  check('pq-hash: ERC-8499 derivation from the BIP-39 seed, Tron family', hex(derivePqSecretSeed(seed, 'lean-sphincs', 0, 'tron')) === pinned('tron'))
  check('pq-hash: locked to testnets', PQ_TESTNET_ONLY && isPqChainAllowed('eip155:11155111') && isPqChainAllowed('eip155:705632405') && !isPqChainAllowed('eip155:1'))
  const digest = pqDigest({ domain: 'vault', chain: 'eip155:1', account: '0x000000000000000000000000000000000000dEaD', nonce: 7n, payload: Uint8Array.of(1, 2, 3) })
  check('pq-hash: vault digest is 32 bytes', digest.length === 32)
  note(`[pq-hash] leanSPHINCS verify: ${Math.round(ms / valid)} ms per signature`)
}
