// The compiled C core as the native module the signer is given: `harness module` (harness.c) in a
// child process, behind the `NativePqHash` surface. What the Expo module does on a phone, on the host.
import { spawn, spawnSync } from 'node:child_process'
import type { PqVerify } from '@anywalletkit/core'
import type { NativePqHash } from '../../src/index.js'
import { newLog, type NativeUnderTest } from '../support.js'

const toHex = (b: Uint8Array): string => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('hex')
const fromHex = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, 'hex'))

/** One `harness module` process. Commands are answered in the order they were written. */
export interface HostModule {
  /** A `NativePqHash` over this process, with a log of its own. Any number may share the process. */
  module(): NativeUnderTest
  /** True when the dead stack of the process holds 8 bytes in a row of any of `needles` (8 to 32 bytes each, up to four). */
  stackHolds(needles: Uint8Array[]): Promise<boolean>
  /** Makes the process leave `seed` on its stack on purpose: the control of {@link HostModule.stackHolds}. */
  leak(seed: Uint8Array): Promise<void>
  /** How often the process has been asked for a key and for a signature so far, by every module over it. */
  asked(): { keygen: number; sign: number }
  close(): Promise<void>
}

/** A native failure as Expo delivers it: an `Error` with a `code`. */
function coded(answer: string): Error {
  const [, code = 'ERR_PQ_INTERNAL', reason = answer] = /^! (\S+) (.*)$/.exec(answer) ?? []
  return Object.assign(new Error(reason), { code })
}

export function startHostModule(binary: string): HostModule {
  const child = spawn(binary, ['module'], { stdio: ['pipe', 'pipe', 'pipe'] })
  const waiting: Array<{ done: (answer: string) => void; fail: (err: Error) => void }> = []
  let buffered = ''
  let stderr = ''
  let ended: Error | undefined
  const asked = { keygen: 0, sign: 0 }
  const end = (err: Error): void => {
    ended ??= err
    for (const w of waiting.splice(0)) w.fail(ended)
  }
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    buffered += chunk
    for (let at = buffered.indexOf('\n'); at >= 0; at = buffered.indexOf('\n')) {
      const answer = buffered.slice(0, at)
      buffered = buffered.slice(at + 1)
      waiting.shift()?.done(answer)
    }
  })
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')))
  child.stdin.on('error', (err) => end(err))
  child.on('error', (err) => end(err))
  const closed = new Promise<void>((done) => {
    child.on('close', (code, signal) => {
      end(new Error(`harness module ended (${code ?? signal})${stderr ? `: ${stderr.trim()}` : ''}`))
      done()
    })
  })

  const ask = (line: string): Promise<string> =>
    new Promise((done, fail) => {
      if (ended) return fail(ended)
      waiting.push({ done, fail })
      if (line.startsWith('k ')) asked.keygen++
      if (line.startsWith('s ')) asked.sign++
      child.stdin.write(`${line}\n`)
    })
  /** The answer as bytes, or the module's refusal as a rejection. */
  const answerBytes = async (line: string): Promise<Uint8Array> => {
    const answer = await ask(line)
    if (answer.startsWith('!')) throw coded(answer)
    return fromHex(answer)
  }

  return {
    module() {
      const log = newLog()
      // Like the bridge: every argument is read (here: written out as hex) when the call is made,
      // and every answer is a new array.
      const native: NativePqHash = {
        async version() {
          log.version++
          log.calls++
          return ask('v')
        },
        keygen(secretSeed) {
          log.keygen++
          log.calls++
          log.seeds.push(secretSeed)
          return answerBytes(`k ${toHex(secretSeed)}`)
        },
        async sign(secretSeed, message, topTree, checked) {
          log.calls++
          log.seeds.push(secretSeed)
          log.sign.push({ message: Uint8Array.from(message), topTree: Uint8Array.from(topTree), checked })
          const signature = await answerBytes(`s ${toHex(secretSeed)} ${toHex(message)} ${checked ? 1 : 0} ${topTree.length ? toHex(topTree) : '-'}`)
          log.returned.push(signature)
          return signature
        },
      }
      return { native, log }
    },
    async stackHolds(needles) {
      return (await ask(`r ${needles.map(toHex).join(' ')}`)) === '1'
    },
    async leak(seed) {
      await ask(`l ${toHex(seed)}`)
    },
    asked: () => ({ ...asked }),
    async close() {
      child.stdin.end()
      await closed
    },
  }
}

/**
 * `lean_sphincs_verify` of the compiled C core as a `PqVerify`: one short-lived `harness batch`
 * per call, because a verifier answers at once and a child process does not.
 */
export function hostVerify(binary: string): PqVerify {
  return (publicKey, message, signature) => {
    const run = spawnSync(binary, ['batch'], { input: `V ${toHex(publicKey)} ${toHex(message)} ${toHex(signature)}\n`, encoding: 'utf8', maxBuffer: 1 << 20 })
    const answer = run.stdout.trim()
    if (run.status !== 0 || (answer !== '1' && answer !== '0')) throw new Error(`harness batch V: exit ${run.status ?? run.signal}: ${run.stderr.trim()}`)
    return answer === '1'
  }
}
