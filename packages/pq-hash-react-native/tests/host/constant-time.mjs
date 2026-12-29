#!/usr/bin/env node
/**
 * Does the time cpp/lean_sphincs.c takes depend on a secret?
 *
 * In leanSPHINCS every secret value (the seed, SK.prf, the chain starts, the FORS secrets, the
 * surrogates) goes through Keccak-f only, and Keccak-f has no branch and no table indexed by its
 * input. What decides a branch, a loop bound or a memory index is public: the message digest, the
 * FORS indexes, the hypertree index, the WOTS+C digits and counters, all in the signature or
 * computed from it. The C core walks every chain to its end and picks the revealed values with
 * masks, so even those public values do not change the work, with two exceptions the scheme
 * defines: the randomizer is counted up until the hypertree index lands in a kept leaf of the top
 * tree, and each layer's WOTS+C counter is counted up until the digits sum to the target. The
 * counters are in the signature. The randomizer attempts are the distance from
 * Keccak-256(SK.prf || P || frame || message) to the R in the signature: an output of a keyed hash,
 * which tells nothing about SK.prf, the same in every implementation of the specification.
 *
 *   1. Keccak-f calls (the core built with LEAN_SPHINCS_TEST_HOOKS): key generation makes the same
 *      number for every seed, verification for every signature that verifies, and a signature makes
 *      one fixed number plus exactly one call per randomizer attempt and per counter attempt, on
 *      random seeds and messages. So nothing else changes the amount of work.
 *   2. Timing of key generation, which reads nothing but the seed (dudect: one fixed seed against
 *      random seeds, drawn at random per measurement; Welch's t on the whole set and on sets
 *      cropped at the 50th to 99th percentile). |t| below 4.5 everywhere passes. A control runs
 *      the same statistics on a difference that is there (verification of a signature against
 *      one refused early), and must find it.
 *
 * Needs a C compiler (CC, default clang) and the built packages: `pnpm build` first.
 *
 *   node tests/host/constant-time.mjs [--count 200] [--measurements 600] [--jobs N] [--seed <16 hex digits>]
 */
import { execFile, execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { buildHarness, cc } from './build.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const run = promisify(execFile)
const hex = (bytes) => Buffer.from(bytes).toString('hex')
const unhex = (text) => Uint8Array.from(Buffer.from(text, 'hex'))
/** Welch's t of two samples. */
function welch(a, b) {
  const mean = (x) => x.reduce((s, v) => s + v, 0) / x.length
  const variance = (x, m) => x.reduce((s, v) => s + (v - m) ** 2, 0) / (x.length - 1)
  const ma = mean(a)
  const mb = mean(b)
  return (ma - mb) / Math.sqrt(variance(a, ma) / a.length + variance(b, mb) / b.length)
}

function parseArgs(argv) {
  const args = { count: 200, measurements: 600, jobs: Math.max(1, Math.min(availableParallelism(), 12)), seed: randomBytes(8).toString('hex') }
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i].replace(/^--/, '')
    if (!(name in args) || argv[i + 1] === undefined) throw new Error(`Unknown or incomplete option ${argv[i]}`)
    args[name] = name === 'seed' ? argv[++i] : Number(argv[++i])
  }
  if (!/^[0-9a-f]{16}$/.test(args.seed)) throw new Error('--seed is 16 hex digits')
  return args
}

/** Runs `fn` over `items`, `jobs` at a time. */
async function pool(items, jobs, fn) {
  const out = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(jobs, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i], i)
    }
  }))
  return out
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const { LEAN_SPHINCS_PINNED: set, keccak256 } = await import('@anywalletkit/pq-hash')
  const n = set.n
  const out = mkdtempSync(join(tmpdir(), 'lean-sphincs-ct-'))
  let failed = false
  const check = (ok, line) => {
    console.log(`     ${ok ? 'ok  ' : 'FAIL'} ${line}`)
    if (!ok) failed = true
  }
  console.log(`leanSPHINCS constant time (${set.version})`)
  console.log(`  seed       ${args.seed} (rerun with --seed to repeat)`)
  try {
    const hooked = buildHarness(out, 'harness-hooks-o2', ['-O2', '-DLEAN_SPHINCS_TEST_HOOKS'])
    buildHarness(out, 'harness-o2', ['-O2'])
    const ct = join(out, 'ct')
    execFileSync(cc, ['-std=c99', '-O2', '-D_POSIX_C_SOURCE=200809L', '-Wall', '-Wextra', '-Wpedantic', '-Wshadow', '-Wconversion', '-Werror', join(here, 'ct.c'), join(out, 'harness-o2.o'), '-o', ct], { stdio: 'inherit' })

    // 1. Keccak-f calls.
    const cases = Array.from({ length: args.count }, (_, i) => {
      const bytes = createHash('sha512').update(`${args.seed}/${i}`).digest()
      return { seed: hex(bytes.subarray(0, 32)), message: hex(createHash('sha512').update(bytes).digest().subarray(0, set.messageBytes)) }
    })
    const started = performance.now()
    const measured = await pool(cases, args.jobs, async ({ seed, message }) => {
      const perms = JSON.parse((await run(hooked, ['perms', seed, message])).stdout)
      const child = execFile(hooked, ['batch'])
      const answer = new Promise((done, fail) => {
        let text = ''
        child.stdout.on('data', (c) => (text += c))
        child.on('error', fail)
        child.on('close', (code) => (code === 0 ? done(text.trim().split('\n')) : fail(new Error(`batch exit ${code}`))))
      })
      child.stdin.end(`K ${seed}\nC ${seed} ${message}\n`)
      const [keyLine, signatureLine] = await answer
      return { seed, message, perms, publicKey: unhex(keyLine.split(' ')[0]), signature: unhex(signatureLine) }
    })

    const frame = Uint8Array.from([0, set.context.length, ...Buffer.from(set.context, 'ascii')])
    const skPrf = (seed) => {
      const input = new Uint8Array(n + 22 + 32)
      input.set(Buffer.from('leanSPHINCS', 'ascii'), 0)
      input[n - 1] = set.profiles.standard.b
      input[n + 9] = 9
      input.set(seed, n + 22)
      return Uint8Array.from(createHash('shake256', { outputLength: n + 32 }).update(input).digest().subarray(n))
    }
    const big = (bytes) => BigInt(`0x${hex(bytes)}`)
    const layerStart = n + set.k * (set.a + 1) * n
    const constants = { keygen: new Set(), verify: new Set(), signFixed: new Set(), topTree: new Set() }
    let attemptsMin = Infinity
    let attemptsMax = 0
    for (const c of measured) {
      if (!c.perms.ok) throw new Error(`perms failed for seed ${c.seed}`)
      const seed = unhex(c.seed)
      const message = unhex(c.message)
      const start = keccak256(skPrf(seed), c.publicKey.subarray(0, n), frame, message).subarray(0, n)
      const randomizer = Number((big(c.signature.subarray(0, n)) - big(start) + (1n << BigInt(8 * n))) % (1n << BigInt(8 * n))) + 1
      let counters = 0
      for (let layer = 0, at = layerStart; layer < set.layers.length; at += 4 + set.v * n + set.layers[layer] * n, layer++) {
        counters += new DataView(c.signature.buffer, c.signature.byteOffset + at, 4).getUint32(0, false) + 1
      }
      attemptsMin = Math.min(attemptsMin, randomizer + counters)
      attemptsMax = Math.max(attemptsMax, randomizer + counters)
      constants.keygen.add(c.perms.keygen)
      constants.verify.add(c.perms.verify)
      constants.signFixed.add(c.perms.signCached - randomizer - counters)
      constants.topTree.add(c.perms.sign - c.perms.signCached)
    }
    const one = (s) => (s.size === 1 ? `${[...s][0]}` : `${s.size} different values: ${[...s].slice(0, 5).join(', ')}…`)
    console.log(`1. Keccak-f calls, ${measured.length} random seeds and messages (${((performance.now() - started) / 1000).toFixed(1)} s)`)
    check(constants.keygen.size === 1, `key generation: ${one(constants.keygen)} for every seed`)
    check(constants.verify.size === 1, `verification: ${one(constants.verify)} for every signature`)
    check(constants.signFixed.size === 1, `signature with the top tree kept: ${one(constants.signFixed)} + one per randomizer attempt + one per counter attempt (attempts here ${attemptsMin} to ${attemptsMax})`)
    check(constants.topTree.size === 1, `rebuilding the top tree adds ${one(constants.topTree)}`)
    check(attemptsMax > attemptsMin, 'the attempts differ from case to case, so the count above is a real check')

    // 2. Timing.
    const statistics = (label, data, expectLeak) => {
      const all = [...data.fixed, ...data.random].sort((x, y) => x - y)
      const rows = [['all', Infinity], ...[0.5, 0.75, 0.9, 0.99].map((p) => [`below p${p * 100}`, all[Math.floor(p * (all.length - 1))]])]
      let worst = 0
      const parts = rows.map(([name, limit]) => {
        const t = welch(data.fixed.filter((v) => v <= limit), data.random.filter((v) => v <= limit))
        worst = Math.max(worst, Math.abs(t))
        return `${name} ${t.toFixed(2)}`
      })
      const median = (x) => [...x].sort((p, q) => p - q)[Math.floor(x.length / 2)]
      const medians = `median ${(median(data.fixed) / 1e6).toFixed(3)} ms fixed, ${(median(data.random) / 1e6).toFixed(3)} ms random`
      if (expectLeak) check(worst > 10, `${label}: the difference that is there is found, |t| up to ${worst.toFixed(1)} (${medians})`)
      else check(worst < 4.5, `${label}: |t| at most ${worst.toFixed(2)} (${parts.join(', ')}; ${medians}; ${data.fixed.length} + ${data.random.length} measurements)`)
    }
    console.log('2. Timing (dudect, Welch\'s t)')
    statistics('control, verification of a good and of an early-refused signature', JSON.parse(execFileSync(ct, ['control', '4000', args.seed], { encoding: 'utf8', maxBuffer: 1 << 26 })), true)
    const timed = performance.now()
    statistics('key generation, one fixed seed against random seeds', JSON.parse(execFileSync(ct, ['keygen', String(args.measurements), args.seed], { encoding: 'utf8', maxBuffer: 1 << 26 })), false)
    console.log(`     (${((performance.now() - timed) / 1000).toFixed(1)} s)`)
  } catch (err) {
    failed = true
    console.log(`FAILED: ${err.message}`)
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
  console.log(failed ? 'FAILED' : 'PASSED')
  process.exitCode = failed ? 1 : 0
}

await main()
