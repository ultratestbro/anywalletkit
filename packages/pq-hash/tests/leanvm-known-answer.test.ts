// Known answers of leanVM (leanEthereum/leanVM at tag bindings-v0.23.0), an independent Rust implementation of the
// n = 18 set: a key, its signature, and 21 signatures to refuse. Copied byte for byte (vectors/leanvm/SOURCE.md).
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { LEAN_SPHINCS_SETS, leanSphincsKeygen, leanSphincsSign, leanSphincsVerify } from '../src/lean-sphincs.js'

const SET = 'e03316d'
const read = (file: string) => readFileSync(new URL(`../vectors/leanvm/${file}`, import.meta.url))
const unhex = (s: string) => Uint8Array.from(Buffer.from(s, 'hex'))
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
const PINNED: Record<string, string> = {
  'known_answer.hex': '0a74b0ba492a2f158146ff23e907eccb3a83d1f8a46331f355f1d541c5fe2ad9',
  'known_answer_rejects.hex': '0ab03addfab46c24b4f25390f05145c27e5961a92375d0675882b3e4c138762c',
}

const [pkLine, sigLine] = read('known_answer.hex').toString('utf8').trim().split('\n')
const publicKey = unhex(pkLine!)
const signature = unhex(sigLine!)
const seed = Uint8Array.from({ length: 32 }, (_, i) => (37 * i + 11) & 0xff)
const message = Uint8Array.from({ length: 36 }, (_, i) => (7 * i + 3) & 0xff)

describe('leanVM bindings-v0.23.0 known answers (lean-sphincs/e03316d, standard profile)', () => {
  it('reads the files as published', () => {
    for (const [file, sha256] of Object.entries(PINNED)) expect(createHash('sha256').update(read(file)).digest('hex'), file).toBe(sha256)
    expect(LEAN_SPHINCS_SETS[SET]!.context).toBe('leanSPHINCS:n18:h5.5.18:k16a10w16v36T340')
    expect([publicKey.length, signature.length]).toEqual([36, LEAN_SPHINCS_SETS[SET]!.signatureBytes])
  })

  it('gives the same public key and the same signature', () => {
    const key = leanSphincsKeygen(seed, { set: SET, profile: 'standard' })
    expect(hex(key.publicKey)).toBe(hex(publicKey))
    expect(hex(leanSphincsSign(seed, message, { set: SET, profile: 'standard', topTree: key.topTree }))).toBe(hex(signature))
    expect(leanSphincsVerify(publicKey, message, signature, undefined, SET)).toBe(true)
  }, 60_000)

  it('refuses all 21 cases', () => {
    const known = Uint8Array.from([...publicKey, ...message, ...signature])
    const cases = read('known_answer_rejects.hex').toString('utf8').trim().split('\n')
    expect(cases).toHaveLength(21)
    const names: string[] = []
    for (const line of cases) {
      const at = line.indexOf(' ')
      const name = line.slice(0, at)
      const all = unhex(line.slice(at + 1).replaceAll(' ', ''))
      expect(all.length, name).toBe(known.length)
      const [casePk, caseMessage, caseSignature] = [all.subarray(0, 36), all.subarray(36, 72), all.subarray(72)]
      if (name.startsWith('digit_sum')) {
        // The key and the message of the known answer; only a layer's counter and chains differ.
        expect(hex(casePk), name).toBe(hex(publicKey))
        expect(hex(caseMessage), name).toBe(hex(message))
      } else {
        const changed = [...all].map((x, i) => x ^ known[i]!).filter((d) => d !== 0)
        expect(changed, name).toEqual([1])
      }
      expect(leanSphincsVerify(casePk, caseMessage, caseSignature, undefined, SET), name).toBe(false)
      names.push(name)
    }
    expect(names.filter((n) => n.startsWith('digit_sum'))).toHaveLength(6)
  })
})
