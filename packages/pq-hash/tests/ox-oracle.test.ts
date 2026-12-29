// An independent implementation as an oracle: ox's LeanSphincs (wevm/ox, pinned exactly, a test
// dependency only), written by other people from the same Lean specification of ethereum/lean-sphincs.
// Its TypeScript engine is used, not its WASM or Node binding: the code that runs is the code that was
// read. The two must agree byte for byte: signing is deterministic, so one seed and one message give one
// public key and one signature in every implementation of the set, and each must refuse what the other
// refuses.
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import * as OxLeanSphincs from 'ox/LeanSphincs'
import { LEAN_SPHINCS_PINNED, leanSphincsKeygen, leanSphincsSign, leanSphincsVerify } from '../src/lean-sphincs.js'
import { leanSphincsHashMessage } from '../src/signer.js'

const SEEDS = 6
const sha = (text: string, length: number) => Uint8Array.from(createHash('sha512').update(text).digest().subarray(0, length))
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')

describe('ox LeanSphincs agrees with this package (lean-sphincs/e03316d, standard profile)', () => {
  it('describes the same set', () => {
    expect(OxLeanSphincs.privateKeySize).toBe(32)
    expect(OxLeanSphincs.publicKeySize).toBe(2 * LEAN_SPHINCS_PINNED.n)
    expect(OxLeanSphincs.payloadSize).toBe(LEAN_SPHINCS_PINNED.messageBytes)
    expect(OxLeanSphincs.signatureSize).toBe(LEAN_SPHINCS_PINNED.signatureBytes)
    expect(OxLeanSphincs.signatureLimits.standard).toBe(LEAN_SPHINCS_PINNED.profiles.standard.limit)
    expect(OxLeanSphincs.signatureLimits.automated).toBe(LEAN_SPHINCS_PINNED.profiles.automated.limit)
  })

  it.each(Array.from({ length: SEEDS }, (_, i) => i))('seed %i: same public key, same signatures, same refusals', (i) => {
    const seed = sha(`ox-oracle/seed/${i}`, 32)
    const ours = leanSphincsKeygen(seed)
    const theirs = OxLeanSphincs.getPublicKey({ privateKey: seed, as: 'Bytes' })
    expect(hex(theirs)).toBe(hex(ours.publicKey))
    const signingKey = OxLeanSphincs.getSigningKey({ privateKey: seed, as: 'Bytes' })

    // What the signers sign (a 32-byte hash and four zero bytes), and two 36-byte messages of any kind.
    const messages = [leanSphincsHashMessage(sha(`ox-oracle/hash/${i}`, 32)), sha(`ox-oracle/m1/${i}`, 36), sha(`ox-oracle/m2/${i}`, 36)]
    for (const [j, message] of messages.entries()) {
      const signature = leanSphincsSign(seed, message, { topTree: ours.topTree })
      const oxSignature = OxLeanSphincs.sign({ payload: message, signingKey, as: 'Bytes' })
      expect(hex(oxSignature), `message ${j}`).toBe(hex(signature))
      expect(OxLeanSphincs.verify({ payload: message, publicKey: ours.publicKey, signature })).toBe(true)
      expect(leanSphincsVerify(ours.publicKey, message, oxSignature)).toBe(true)

      // Changed signatures in every part of the layout (the randomizer, FORS, and each layer's counter,
      // first chain and last path node), and at 16 bytes drawn from the seed and the message.
      const { n, k, a, v, layers } = LEAN_SPHINCS_PINNED
      const fixed = [0, n - 1, n, n + k * (a + 1) * n - 1]
      for (let layer = 0, at = n + k * (a + 1) * n; layer < layers.length; at += 4 + v * n + layers[layer]! * n, layer++) {
        fixed.push(at, at + 3, at + 4, at + 4 + v * n + layers[layer]! * n - 1)
      }
      const drawn = sha(`ox-oracle/positions/${i}/${j}`, 32)
      const positions = [...fixed, ...Array.from({ length: 16 }, (_, x) => ((drawn[2 * x]! << 8) | drawn[2 * x + 1]!) % signature.length)]
      expect(fixed.at(-1)).toBe(signature.length - 1)
      for (const position of positions) {
        for (const bit of [0x01, 0x80]) {
          const changed = signature.slice()
          changed[position]! ^= bit
          const oxAnswer = OxLeanSphincs.verify({ payload: message, publicKey: ours.publicKey, signature: changed })
          expect(leanSphincsVerify(ours.publicKey, message, changed), `byte ${position} bit ${bit}`).toBe(oxAnswer)
          expect(oxAnswer, `byte ${position} bit ${bit}`).toBe(false)
        }
      }
      // Another message, another key, a short signature.
      const other = message.slice()
      other[35]! ^= 1
      expect(OxLeanSphincs.verify({ payload: other, publicKey: ours.publicKey, signature })).toBe(false)
      expect(leanSphincsVerify(ours.publicKey, other, signature)).toBe(false)
      const otherKey = ours.publicKey.slice()
      otherKey[2 * LEAN_SPHINCS_PINNED.n - 1]! ^= 1
      expect(OxLeanSphincs.verify({ payload: message, publicKey: otherKey, signature })).toBe(false)
      expect(leanSphincsVerify(otherKey, message, signature)).toBe(false)
      expect(OxLeanSphincs.verify({ payload: message, publicKey: ours.publicKey, signature: signature.subarray(1) })).toBe(false)
      expect(leanSphincsVerify(ours.publicKey, message, signature.subarray(1))).toBe(false)
    }
  }, 120_000)
})
